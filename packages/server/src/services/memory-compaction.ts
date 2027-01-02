// Memory compaction: compress old observations (>7 days) into summaries & prune weak relations
// (server/server/services/memory_compaction.py).
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import { loadSettings, type Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { knowledgeEntities, knowledgeObservations, users } from "../db/pulled/schema";
import { callPlainChat, getAiProviders, hasLocalAgentBridgeAvailable } from "./ai-provider";
import { invalidateGraphEntityCache } from "./mind-resonance/retrieval";
import { logServerDiagIfUnexpected } from "../diag-log";

const COMPACTION_AGE_DAYS = loadSettings().compactionAgeDays;
const MIN_OBSERVATIONS_TO_COMPACT = 5;
export const MAX_OBS_PER_COMPACT = 60;
export const MAX_OBS_ITEM_CHARS = 400;
export const MAX_ENTITIES_PER_COMPACTION_RUN = 50;

async function callCompactionLlm(
  settings: Settings,
  redis: Redis | null,
  prompt: string,
  user?: UserRow | null,
): Promise<{ summary?: unknown; compacted_observations?: unknown } | null> {
  if (!getAiProviders(settings, { background: true, user: user ?? null }).length && !hasLocalAgentBridgeAvailable(user ?? null)) return null;
  try {
    const raw = await callPlainChat(settings, redis, [{ role: "user", content: `${prompt}\n\nRespond with JSON only.` }], {
      maxTokens: 1500,
      background: true,
      user: user ?? null,
    });
    if (!raw) return null;
    let text = raw.trim();
    if (text.startsWith("```")) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : text;
      if (text.trimEnd().endsWith("```")) text = text.trimEnd().slice(0, -3);
    }
    text = text.trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}") + 1;
    if (start >= 0 && end > start) {
      return JSON.parse(text.slice(start, end)) as { summary?: unknown; compacted_observations?: unknown };
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("memory-compaction.callCompactionLlm.L42", diagErr, undefined, { ignoreSyntaxError: true });
  }
  return null;
}

type Observation = Pick<typeof knowledgeObservations.$inferSelect, "content" | "observedAt" | "sourceDocumentId">;

/**
 * The model's merged observations, each dated by the newest of the old ones it came from (`old` is oldest first), or
 * by the newest of all when the model doesn't say. Never by today: that made a fact from months ago the entity's
 * latest, which is what gets injected. The source document is kept only when all of them share it: extracting a
 * document again deletes the observations it is the source of, and must not take other documents' facts with it.
 */
export function mergedObservations(raw: unknown, old: Observation[]): Observation[] {
  const out: Observation[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const o = (item && typeof item === "object" ? item : { content: item }) as { content?: unknown; sources?: unknown };
    const content = typeof o.content === "string" ? o.content.trim() : "";
    if (!content) continue;
    const numbers = new Set((Array.isArray(o.sources) ? o.sources : []).map(Number));
    const named = old.filter((_, i) => numbers.has(i + 1));
    const from = named.length ? named : old;
    const docs = new Set(from.map((f) => f.sourceDocumentId));
    out.push({ content, observedAt: from.at(-1)!.observedAt, sourceDocumentId: docs.size === 1 ? from[0]!.sourceDocumentId : null });
  }
  return out;
}

export async function compactEntity(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  entity: typeof knowledgeEntities.$inferSelect,
  owner?: UserRow | null,
  opts?: { maxObservations?: number },
): Promise<number> {
  const cutoffIso = new Date(Date.now() - COMPACTION_AGE_DAYS * 86400_000).toISOString();
  const obsCap = Math.max(MIN_OBSERVATIONS_TO_COMPACT, Math.trunc(opts?.maxObservations ?? MAX_OBS_PER_COMPACT));
  const oldObs = await db
    .select()
    .from(knowledgeObservations)
    .where(and(eq(knowledgeObservations.entityId, entity.id), lt(knowledgeObservations.observedAt, cutoffIso)))
    .orderBy(asc(knowledgeObservations.observedAt))
    .limit(obsCap);

  if (oldObs.length < MIN_OBSERVATIONS_TO_COMPACT) return 0;

  const obsText = oldObs
    .map((o, i) => `${i + 1}. [${o.observedAt ? String(o.observedAt).slice(0, 10) : "?"}] ${(o.content || "").slice(0, MAX_OBS_ITEM_CHARS)}`)
    .join("\n");
  const prompt =
    `你是一个知识库管理员。以下是关于实体「${entity.name}」(${entity.entityType}) 的多条历史观察记录。\n` +
    "请将它们合并压缩为 1-3 条精炼的摘要，保留关键事实，去掉重复和过时信息。\n" +
    "如果有矛盾信息，保留最新的。用中文回复。\n\n" +
    `当前实体摘要：${entity.summary || "(无)"}\n\n` +
    `历史观察记录：\n${obsText}\n\n` +
    '返回 JSON：\n{"summary": "更新后的实体摘要", "compacted_observations": [{"content": "压缩后的观察1", "sources": [1, 3]}, {"content": "压缩后的观察2", "sources": [2]}]}\n' +
    "sources 是这条摘要所依据的历史观察的编号。\n";

  const result = await callCompactionLlm(settings, redis, prompt, owner);
  const merged = mergedObservations(result?.compacted_observations, oldObs);
  // Nothing to put in their place: keep the old ones, the next run tries again
  if (!result || !merged.length) return 0;

  const newSummary = typeof result.summary === "string" ? result.summary.trim() : "";
  const oldIds = oldObs.map((o) => o.id);
  await db.transaction(async (tx) => {
    if (newSummary) {
      await tx
        .update(knowledgeEntities)
        .set(withoutNul({ summary: newSummary, updatedAt: new Date().toISOString() }))
        .where(eq(knowledgeEntities.id, entity.id));
    }
    await tx.delete(knowledgeObservations).where(inArray(knowledgeObservations.id, oldIds));
    await tx.insert(knowledgeObservations).values(merged.map((m) => withoutNul({ id: randomUUID(), entityId: entity.id, ...m })));
  });
  invalidateGraphEntityCache(entity.userId ?? undefined, db);
  return oldIds.length - merged.length;
}

export const STALE_RELATION_MIN_AGE_DAYS = 30;
export const STALE_RELATION_STRENGTH_THRESHOLD = 1.5;

export async function compactStaleRelations(
  db: Db,
  opts?: { batchSize?: number; maxBatches?: number; minAgeDays?: number; nowMs?: number },
): Promise<number> {
  const batchSize = Math.max(100, Math.min(20_000, Math.trunc(opts?.batchSize ?? 2000)));
  const maxBatches = Math.max(1, Math.min(50, Math.trunc(opts?.maxBatches ?? 10)));
  const minAgeDays = Math.max(1, Math.trunc(opts?.minAgeDays ?? STALE_RELATION_MIN_AGE_DAYS));
  const cutoffIso = new Date((opts?.nowMs ?? Date.now()) - minAgeDays * 86400_000).toISOString();
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const deleted = (await db.execute(sql`
      WITH doomed AS (
        SELECT id FROM knowledge_relations
        WHERE strength < ${STALE_RELATION_STRENGTH_THRESHOLD}
          AND created_at < ${cutoffIso}::timestamptz
        LIMIT ${batchSize}
      )
      DELETE FROM knowledge_relations kr
      USING doomed
      WHERE kr.id = doomed.id
      RETURNING kr.id
    `)) as unknown as { id: string }[];
    const count = Array.isArray(deleted) ? deleted.length : 0;
    total += count;
    if (count < batchSize) break;
  }
  if (total > 0) invalidateGraphEntityCache(undefined, db);
  return total;
}

export async function runCompaction(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  opts?: { maxEntities?: number },
) {
  const cutoffIso = new Date(Date.now() - COMPACTION_AGE_DAYS * 86400_000).toISOString();
  const entityCap = Math.max(1, Math.min(500, Math.trunc(opts?.maxEntities ?? MAX_ENTITIES_PER_COMPACTION_RUN)));
  const candidateRows = (await db.execute(sql`
    SELECT entity_id
    FROM knowledge_observations
    WHERE observed_at < ${cutoffIso}::timestamptz
    GROUP BY entity_id
    HAVING count(*) >= ${MIN_OBSERVATIONS_TO_COMPACT}
    ORDER BY count(*) DESC
    LIMIT ${entityCap}
  `)) as unknown as { entity_id: string }[];
  const candidateIds = candidateRows.map((r) => String(r.entity_id)).filter(Boolean);

  let totalRemoved = 0;
  let entitiesCompacted = 0;
  if (candidateIds.length) {
    const entities = await db
      .select()
      .from(knowledgeEntities)
      .where(inArray(knowledgeEntities.id, candidateIds))
      .orderBy(asc(knowledgeEntities.updatedAt));
    const ownerIds = [...new Set(entities.map((e) => e.userId).filter((id): id is string => Boolean(id)))];
    const ownerRows = ownerIds.length
      ? await db.select().from(users).where(inArray(users.id, ownerIds))
      : [];
    const owners = new Map(ownerRows.map((u) => [u.id, u]));

    for (const entity of entities) {
      const owner = entity.userId ? owners.get(entity.userId) ?? null : null;
      const removed = await compactEntity(db, settings, redis, entity, owner);
      if (removed > 0) {
        totalRemoved += removed;
        entitiesCompacted++;
      }
    }
  }
  const weakRemoved = await compactStaleRelations(db);
  return {
    entities_compacted: entitiesCompacted,
    observations_removed: totalRemoved,
    weak_relations_removed: weakRemoved,
  };
}
