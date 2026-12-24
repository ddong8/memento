// Knowledge graph auto-extraction from conversations & notes (server/server/services/graph_service.py).
import { createHash, randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix } from "../cache";
import type { Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { logServerDiagIfUnexpected } from "../diag-log";
import { CACHE_KEY_PREFIXES } from "./cache-keys";
import {
  conversationMessages,
  documents,
  knowledgeEntities,
  knowledgeObservations,
  knowledgeRelations,
  machines,
  users,
} from "../db/pulled/schema";
import { pgToIso } from "../pytime";
import { callPlainChat, getAiProviders } from "./ai-provider";
import { cluster } from "./cluster";
import { safeJsonLoads } from "./dreaming-core";
import { findEntity, isGone, summaryUpdate } from "./entity-canon";

export const GRAPH_MIN_INTERVAL = 600;
export const GRAPH_HEAD_MESSAGES = 120;
export const GRAPH_TAIL_MESSAGES = 280;
export const MAX_GRAPH_CHARS = 12000;
export const GRAPH_HEAD_CHARS = 4000;
export const GRAPH_TAIL_CHARS = 8000;
const GRAPH_OMIT_MARKER = "\n\n... [省略部分中间交互，保留开头意图与最终技术决策结论] ...\n\n";
const GRAPH_CATEGORIES = new Set(["conversation", "memory", "learning", "plan", "identity"]);

export interface GraphMessageRow {
  lineNumber: number;
  role: string | null;
  content: string | null;
}

function isSubstantiveGraphMessage(text: string): boolean {
  return Boolean(text) && !text.startsWith("[Result]") && !text.startsWith("[Tool:") && !text.startsWith('{"tool_use_id"');
}

/**
 * Assemble conversation text for knowledge graph extraction from head (ASC) and tail (DESC or ASC) rows.
 * Guarantees that long conversations (> 400 messages) keep the true opening intent and true final conclusion.
 */
export function assembleGraphConversationText(
  headRows: GraphMessageRow[],
  tailRows: GraphMessageRow[],
  opts: { maxChars?: number; headChars?: number; tailChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? MAX_GRAPH_CHARS;
  const headChars = opts.headChars ?? GRAPH_HEAD_CHARS;
  const tailChars = opts.tailChars ?? GRAPH_TAIL_CHARS;

  const clean = (rows: GraphMessageRow[]) =>
    rows
      .map((r) => ({ lineNumber: r.lineNumber, role: r.role || "assistant", text: (r.content || "").trim() }))
      .filter((r) => isSubstantiveGraphMessage(r.text));

  const head = clean(headRows).sort((a, b) => a.lineNumber - b.lineNumber);
  const tail = clean(tailRows).sort((a, b) => a.lineNumber - b.lineNumber);
  if (!head.length && !tail.length) return "";

  const headEndLine = head.length ? head[head.length - 1]!.lineNumber : -1;
  const tailStartLine = tail.length ? tail[0]!.lineNumber : Infinity;
  const hasGap = head.length > 0 && tail.length > 0 && tailStartLine > headEndLine;

  if (!hasGap) {
    const byLine = new Map<number, { lineNumber: number; role: string; text: string }>();
    for (const r of head) byLine.set(r.lineNumber, r);
    for (const r of tail) byLine.set(r.lineNumber, r);
    const merged = [...byLine.values()].sort((a, b) => a.lineNumber - b.lineNumber);
    const fullChat = merged.map((r) => `[${r.role}] ${r.text}\n`).join("");
    if (fullChat.length <= maxChars) return fullChat;
    return `${fullChat.slice(0, headChars)}${GRAPH_OMIT_MARKER}${fullChat.slice(-tailChars)}`;
  }

  const headText = head.map((r) => `[${r.role}] ${r.text}\n`).join("");
  const tailText = tail.map((r) => `[${r.role}] ${r.text}\n`).join("");
  return `${headText.slice(0, headChars)}${GRAPH_OMIT_MARKER}${tailText.slice(-tailChars)}`;
}

const EXTRACTION_TEMPLATE =
  "分析以下 AI 编程对话，提取结构化知识。用中文回复。\n\n" +
  "返回 JSON 对象：\n" +
  '{"entities": [{"name": "实体名", "type": "project|tool|technology|concept|person|file", "summary": "简要描述"}],\n' +
  ' "relations": [{"source": "实体1", "target": "实体2", "type": "uses|creates|depends_on|fixes|discussed"}],\n' +
  ' "observations": [{"entity": "实体名", "content": "学到了什么、做了什么决定"}]}\n\n' +
  "规则：\n" +
  "- 提取具体的、可复用的知识（不要泛泛而谈）\n" +
  "- 实体名用标准名称（如 PostgreSQL 而非 postgres 数据库）\n" +
  "- summary 和 observations 的 content 用中文\n" +
  "- 最多 10 个实体、10 个关系、10 个观察\n" +
  "- 重点关注：使用的技术、解决的问题、做出的决定\n\n" +
  "对话内容：\n";

export function extractedRecently(doc: { metadata?: unknown }): boolean {
  const m = doc.metadata && typeof doc.metadata === "object" ? (doc.metadata as Record<string, unknown>) : {};
  const at = m._graph_at;
  return typeof at === "number" && Date.now() / 1000 - at < GRAPH_MIN_INTERVAL;
}

export type GraphDocumentInput = Pick<
  typeof documents.$inferSelect,
  "id" | "category" | "metadata" | "machineId" | "knowledgeAttempts" | "sourceModifiedAt" | "syncedAt"
> & {
  content?: string | null;
  contentLen?: number | null;
  contentHead?: string | null;
  contentTail?: string | null;
};

export function resolveGraphDocumentContent(
  doc: Pick<GraphDocumentInput, "content" | "contentLen" | "contentHead" | "contentTail">,
): {
  length: number;
  hashHead: string;
  hashTail: string;
  fallbackContent: string;
} {
  if (typeof doc.content === "string") {
    const raw = doc.content;
    return {
      length: raw.length,
      hashHead: raw.slice(0, 2000),
      hashTail: raw.slice(-2000),
      fallbackContent:
        raw.length <= MAX_GRAPH_CHARS
          ? raw
          : `${raw.slice(0, GRAPH_HEAD_CHARS)}\n\n...\n\n${raw.slice(-GRAPH_TAIL_CHARS)}`,
    };
  }
  const length = Math.max(0, Number(doc.contentLen ?? 0));
  const head = typeof doc.contentHead === "string" ? doc.contentHead : "";
  const tail = typeof doc.contentTail === "string" ? doc.contentTail : null;
  if (!length || !head) {
    return { length: 0, hashHead: "", hashTail: "", fallbackContent: "" };
  }
  const hashHead = head.slice(0, 2000);
  const hashTail = (tail ?? head).slice(-2000);
  let fallbackContent: string;
  if (tail === null || length <= head.length) {
    fallbackContent = head;
  } else if (head.length + tail.length >= length) {
    const overlap = head.length + tail.length - length;
    fallbackContent = `${head}${tail.slice(overlap)}`;
  } else {
    fallbackContent = `${head}\n\n...\n\n${tail}`;
  }
  return { length, hashHead, hashTail, fallbackContent };
}

export async function extractKnowledgeFromDocument(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  doc: GraphDocumentInput,
  explicitUserId?: string | null,
): Promise<number> {
  const resolved = resolveGraphDocumentContent(doc);
  if (resolved.length < 200 || !GRAPH_CATEGORIES.has(doc.category)) {
    await db.update(documents).set({ knowledgeStatus: "skipped" }).where(eq(documents.id, doc.id));
    return 0;
  }

  const hashSeed = `${resolved.length}:${resolved.hashHead}:${resolved.hashTail}`;
  const contentHash = createHash("md5").update(hashSeed, "utf8").digest("hex");
  const docMeta = doc.metadata && typeof doc.metadata === "object" ? (doc.metadata as Record<string, unknown>) : {};

  const [existingObs] = await db
    .select({ id: knowledgeObservations.id })
    .from(knowledgeObservations)
    .where(eq(knowledgeObservations.sourceDocumentId, doc.id))
    .limit(1);
  if (existingObs && docMeta._graph_hash === contentHash) {
    await db.update(documents).set({ knowledgeStatus: "ok" }).where(eq(documents.id, doc.id));
    return 0;
  }

  let content = "";
  if (doc.category === "conversation") {
    const msgCond = and(
      eq(conversationMessages.documentId, doc.id),
      inArray(conversationMessages.role, ["user", "assistant"]),
      sql`btrim(coalesce(${conversationMessages.content}, '')) <> ''`,
      sql`${conversationMessages.content} NOT LIKE '[Result]%'`,
      sql`${conversationMessages.content} NOT LIKE '[Tool:%'`,
      sql`${conversationMessages.content} NOT LIKE '{"tool_use_id"%'`,
    );
    const [headRows, tailRows] = await Promise.all([
      db
        .select({
          lineNumber: conversationMessages.lineNumber,
          role: conversationMessages.role,
          content: conversationMessages.content,
        })
        .from(conversationMessages)
        .where(msgCond)
        .orderBy(asc(conversationMessages.lineNumber))
        .limit(GRAPH_HEAD_MESSAGES),
      db
        .select({
          lineNumber: conversationMessages.lineNumber,
          role: conversationMessages.role,
          content: conversationMessages.content,
        })
        .from(conversationMessages)
        .where(msgCond)
        .orderBy(desc(conversationMessages.lineNumber))
        .limit(GRAPH_TAIL_MESSAGES),
    ]);
    content = assembleGraphConversationText(headRows, tailRows);
  }
  if (!content) {
    content = resolved.fallbackContent;
  }

  let userId = explicitUserId ?? null;
  if (!userId && doc.machineId) {
    const [m] = await db.select({ userId: machines.userId }).from(machines).where(eq(machines.id, doc.machineId)).limit(1);
    userId = m?.userId ?? null;
  }
  const [userObj] = userId ? await db.select().from(users).where(eq(users.id, userId)).limit(1) : [];

  const lock = await cluster.mutex(`graph-extract:${doc.id}`, 120);
  if (!lock) return 0;

  try {
    await db
      .update(documents)
      .set({ knowledgeAttempts: (doc.knowledgeAttempts ?? 0) + 1 })
      .where(eq(documents.id, doc.id));

    if (!getAiProviders(settings, { background: true, user: userObj ?? null }).length) {
      await db.update(documents).set({ knowledgeStatus: "failed" }).where(eq(documents.id, doc.id));
      return 0;
    }

    const raw = await callPlainChat(
      settings,
      redis,
      [{ role: "user", content: `${EXTRACTION_TEMPLATE}${content}\n\nRespond with JSON only.` }],
      { maxTokens: 2000, background: true, user: userObj ?? null },
    );
    const parsed = raw ? safeJsonLoads(raw) : {};
    if (!raw || !Object.keys(parsed).length) {
      await db.update(documents).set({ knowledgeStatus: "failed" }).where(eq(documents.id, doc.id));
      return 0;
    }

    const extractedCount = await db.transaction(async (tx) => {
      const tdb = tx as unknown as Db;
      await tdb.delete(knowledgeObservations).where(eq(knowledgeObservations.sourceDocumentId, doc.id));
      let count = 0;
      const entityMap = new Map<string, typeof knowledgeEntities.$inferSelect>();
      const goneNotes: [typeof knowledgeEntities.$inferSelect, string][] = [];
      const nowIso = new Date().toISOString();
      const observedAtIso = pgToIso(doc.sourceModifiedAt || doc.syncedAt) ?? nowIso;

      const entities = Array.isArray(parsed.entities) ? (parsed.entities as Record<string, unknown>[]) : [];
      for (const e of entities) {
        if (!e || typeof e !== "object") continue;
        const name = String(e.name ?? "").trim();
        const etype = String(e.type ?? "concept").trim() || "concept";
        const sum = e.summary ? String(e.summary).trim() : null;
        if (!name) continue;
        const existing = userId ? await findEntity(tdb, userId, name, etype) : null;
        if (existing) {
          const nextSum = summaryUpdate(existing.summary, sum, Boolean(existing.staleAt));
          if (nextSum) {
            await tdb
              .update(knowledgeEntities)
              .set({ summary: nextSum, staleAt: null, staleReason: null, updatedAt: nowIso })
              .where(eq(knowledgeEntities.id, existing.id));
            existing.summary = nextSum;
          } else if (sum && isGone(sum) && !isGone(existing.summary)) {
            goneNotes.push([existing, sum]);
          }
          entityMap.set(name, existing);
        } else {
          const [created] = await tdb
            .insert(knowledgeEntities)
            .values(
              withoutNul({
                id: randomUUID(),
                userId,
                name,
                entityType: etype,
                summary: sum,
                aliases: [],
                createdAt: nowIso,
                updatedAt: nowIso,
              }),
            )
            .onConflictDoNothing()
            .returning();
          if (created) {
            entityMap.set(name, created);
            count++;
          } else if (userId) {
            const refetched = await findEntity(tdb, userId, name, etype);
            if (refetched) entityMap.set(name, refetched);
          }
        }
      }

      const relations = Array.isArray(parsed.relations) ? (parsed.relations as Record<string, unknown>[]) : [];
      for (const r of relations) {
        if (!r || typeof r !== "object") continue;
        const source = entityMap.get(String(r.source ?? ""));
        const target = entityMap.get(String(r.target ?? ""));
        const relType = String(r.type ?? "related").trim() || "related";
        if (!source || !target || source.id === target.id) continue;
        const [existingRel] = await tdb
          .select()
          .from(knowledgeRelations)
          .where(
            and(
              eq(knowledgeRelations.sourceId, source.id),
              eq(knowledgeRelations.targetId, target.id),
              eq(knowledgeRelations.relationType, relType),
            ),
          )
          .limit(1);
        if (existingRel) {
          await tdb
            .update(knowledgeRelations)
            .set({ strength: (existingRel.strength ?? 1) + 1 })
            .where(eq(knowledgeRelations.id, existingRel.id));
        } else {
          const inserted = await tdb
            .insert(knowledgeRelations)
            .values({
              id: randomUUID(),
              sourceId: source.id,
              targetId: target.id,
              relationType: relType,
              strength: 1.0,
            })
            .onConflictDoNothing()
            .returning({ id: knowledgeRelations.id });
          if (inserted.length) count++;
        }
      }

      const observations = Array.isArray(parsed.observations) ? (parsed.observations as Record<string, unknown>[]) : [];
      const obsValues: (typeof knowledgeObservations.$inferInsert)[] = [];
      for (const o of observations) {
        if (!o || typeof o !== "object") continue;
        const entity = entityMap.get(String(o.entity ?? ""));
        const obsText = String(o.content ?? "").trim();
        if (!entity || !obsText) continue;
        obsValues.push(
          withoutNul({
            id: randomUUID(),
            entityId: entity.id,
            content: obsText,
            sourceDocumentId: doc.id,
            observedAt: observedAtIso,
          }),
        );
      }
      for (const [entity, note] of goneNotes) {
        obsValues.push(
          withoutNul({
            id: randomUUID(),
            entityId: entity.id,
            content: note,
            sourceDocumentId: doc.id,
            observedAt: observedAtIso,
          }),
        );
      }
      if (obsValues.length) {
        const insertedObs = await tdb
          .insert(knowledgeObservations)
          .values(obsValues)
          .onConflictDoNothing()
          .returning({ id: knowledgeObservations.id });
        count += insertedObs.length;
      }

      const [fresh] = await tdb.select({ metadata: documents.metadata }).from(documents).where(eq(documents.id, doc.id)).limit(1);
      const mergedMeta = {
        ...(fresh?.metadata && typeof fresh.metadata === "object" ? (fresh.metadata as Record<string, unknown>) : {}),
        _graph_hash: contentHash,
        _graph_at: Date.now() / 1000,
      };
      await tdb
        .update(documents)
        .set({ metadata: mergedMeta, knowledgeStatus: "ok", knowledgeAttempts: 0 })
        .where(eq(documents.id, doc.id));
      return count;
    });
    if (extractedCount > 0) {
      await cacheDeletePrefix(redis, CACHE_KEY_PREFIXES.memoryStats).catch((diagErr) => {
        logServerDiagIfUnexpected("graph-service.extractKnowledgeFromDocument.cacheBust", diagErr);
      });
    }
    return extractedCount;
  } finally {
    await lock.release();
  }
}

/**
 * Nightly knowledge graph hygiene:
 * 1) Merge exact case-insensitive duplicate entities (lower(trim(name))) per user,
 *    preserving all observations, relations (summing colliding edge strengths), and aliases on the canonical row.
 * 2) Soft-mark stale orphan `concept` entities (> orphanDays old, 0 observations, 0 relations) with `stale_at`
 *    instead of hard deleting, keeping the audit trail intact.
 */
export async function deduplicateAndPruneGraph(
  db: Db,
  userId: string,
  opts: { maxGroups?: number; orphanDays?: number; maxOrphans?: number; nowMs?: number } = {},
): Promise<{ groups_merged: number; duplicates_removed: number; orphans_marked_stale: number }> {
  const maxGroups = opts.maxGroups ?? 200;
  const orphanDays = opts.orphanDays ?? 60;
  const maxOrphans = opts.maxOrphans ?? 500;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // 1) Single batched CTE fetch for case-insensitive duplicate entity groups + observation counts
  //    using `idx_knowledge_entities_norm_name` (eliminates up to 200 sequential per-group scans).
  type DupMemberRow = {
    norm_name: string;
    id: string;
    name: string;
    summary: string | null;
    aliases: unknown;
    created_at: string;
    obs_cnt: number;
  };
  const dupMemberRows = (await db.execute(sql`
    WITH dup_groups AS (
      SELECT lower(btrim(name)) AS norm_name,
             array_agg(DISTINCT regexp_replace(lower(name), '[-_\\s]+', '', 'g')) AS idx_keys,
             count(*)::int AS cnt
      FROM knowledge_entities
      WHERE user_id = ${userId}::uuid
      GROUP BY lower(btrim(name))
      HAVING count(*) > 1
      ORDER BY count(*) DESC
      LIMIT ${maxGroups}
    ),
    target_keys AS (
      SELECT DISTINCT unnest(idx_keys) AS k FROM dup_groups
    ),
    candidate_entities AS (
      SELECT e.id, e.name, e.summary, e.aliases, e.created_at, lower(btrim(e.name)) AS norm_name
      FROM knowledge_entities e
      JOIN dup_groups g ON lower(btrim(e.name)) = g.norm_name
      WHERE e.user_id = ${userId}::uuid
        AND regexp_replace(lower(e.name), '[-_\\s]+', '', 'g') = ANY(SELECT k FROM target_keys)
    ),
    obs_counts AS (
      SELECT entity_id, count(*)::int AS obs_cnt
      FROM knowledge_observations
      WHERE entity_id IN (SELECT id FROM candidate_entities)
      GROUP BY entity_id
    )
    SELECT c.norm_name, c.id, c.name, c.summary, c.aliases, c.created_at,
           coalesce(oc.obs_cnt, 0)::int AS obs_cnt
    FROM candidate_entities c
    LEFT JOIN obs_counts oc ON oc.entity_id = c.id
    ORDER BY c.norm_name, obs_cnt DESC, c.created_at ASC
  `)) as unknown as DupMemberRow[];

  const membersByNorm = new Map<string, DupMemberRow[]>();
  for (const row of dupMemberRows) {
    const list = membersByNorm.get(row.norm_name) ?? [];
    list.push(row);
    membersByNorm.set(row.norm_name, list);
  }

  let groupsMerged = 0;
  let duplicatesRemoved = 0;

  for (const members of membersByNorm.values()) {
    if (members.length < 2) continue;

    const canonical = members[0]!;
    const dupes = members.slice(1);
    const dupeIds = dupes.map((d) => d.id);

    const aliasSet = new Set<string>(
      Array.isArray(canonical.aliases) ? canonical.aliases.map((a) => String(a).trim()).filter(Boolean) : [],
    );
    let bestSummary = canonical.summary || null;
    for (const d of dupes) {
      if (d.name && d.name !== canonical.name) aliasSet.add(d.name);
      if (Array.isArray(d.aliases)) {
        for (const a of d.aliases) {
          const s = String(a).trim();
          if (s && s !== canonical.name) aliasSet.add(s);
        }
      }
      if (!bestSummary && d.summary) bestSummary = d.summary;
    }

    await db.transaction(async (tx) => {
      // Re-point observations to canonical entity
      await tx
        .update(knowledgeObservations)
        .set({ entityId: canonical.id })
        .where(inArray(knowledgeObservations.entityId, dupeIds));

      // Re-point relations while collapsing duplicate edges & eliminating self-loops
      const rels = await tx
        .select()
        .from(knowledgeRelations)
        .where(inArray(knowledgeRelations.sourceId, dupeIds));
      for (const rel of rels) {
        const nextSource = canonical.id;
        const nextTarget = dupeIds.includes(rel.targetId) ? canonical.id : rel.targetId;
        if (nextSource === nextTarget) {
          await tx.delete(knowledgeRelations).where(eq(knowledgeRelations.id, rel.id));
          continue;
        }
        const [existing] = await tx
          .select()
          .from(knowledgeRelations)
          .where(
            and(
              eq(knowledgeRelations.sourceId, nextSource),
              eq(knowledgeRelations.targetId, nextTarget),
              eq(knowledgeRelations.relationType, rel.relationType),
            ),
          )
          .limit(1);
        if (existing && existing.id !== rel.id) {
          await tx
            .update(knowledgeRelations)
            .set({ strength: (existing.strength ?? 1) + (rel.strength ?? 1) })
            .where(eq(knowledgeRelations.id, existing.id));
          await tx.delete(knowledgeRelations).where(eq(knowledgeRelations.id, rel.id));
        } else {
          await tx
            .update(knowledgeRelations)
            .set({ sourceId: nextSource, targetId: nextTarget })
            .where(eq(knowledgeRelations.id, rel.id));
        }
      }

      const incomingRels = await tx
        .select()
        .from(knowledgeRelations)
        .where(inArray(knowledgeRelations.targetId, dupeIds));
      for (const rel of incomingRels) {
        const nextSource = dupeIds.includes(rel.sourceId) ? canonical.id : rel.sourceId;
        const nextTarget = canonical.id;
        if (nextSource === nextTarget) {
          await tx.delete(knowledgeRelations).where(eq(knowledgeRelations.id, rel.id));
          continue;
        }
        const [existing] = await tx
          .select()
          .from(knowledgeRelations)
          .where(
            and(
              eq(knowledgeRelations.sourceId, nextSource),
              eq(knowledgeRelations.targetId, nextTarget),
              eq(knowledgeRelations.relationType, rel.relationType),
            ),
          )
          .limit(1);
        if (existing && existing.id !== rel.id) {
          await tx
            .update(knowledgeRelations)
            .set({ strength: (existing.strength ?? 1) + (rel.strength ?? 1) })
            .where(eq(knowledgeRelations.id, existing.id));
          await tx.delete(knowledgeRelations).where(eq(knowledgeRelations.id, rel.id));
        } else {
          await tx
            .update(knowledgeRelations)
            .set({ sourceId: nextSource, targetId: nextTarget })
            .where(eq(knowledgeRelations.id, rel.id));
        }
      }

      await tx
        .update(knowledgeEntities)
        .set({ summary: bestSummary, aliases: [...aliasSet], updatedAt: nowIso })
        .where(eq(knowledgeEntities.id, canonical.id));

      await tx.delete(knowledgeEntities).where(inArray(knowledgeEntities.id, dupeIds));
    });
    groupsMerged++;
    duplicatesRemoved += dupeIds.length;
  }

  // 2) Soft-mark orphan concept entities older than orphanDays with 0 observations & 0 relations
  const cutoffIso = new Date(nowMs - orphanDays * 86400_000).toISOString();
  const orphans = (await db.execute(sql`
    UPDATE knowledge_entities e
    SET stale_at = ${nowIso}::timestamptz,
        stale_reason = ${`孤立概念超过 ${orphanDays} 天无观察与关联`}
    WHERE e.id IN (
      SELECT ke.id
      FROM knowledge_entities ke
      WHERE ke.user_id = ${userId}::uuid
        AND ke.entity_type = 'concept'
        AND ke.stale_at IS NULL
        AND coalesce(ke.updated_at, ke.created_at) < ${cutoffIso}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM knowledge_observations o WHERE o.entity_id = ke.id)
        AND NOT EXISTS (SELECT 1 FROM knowledge_relations r WHERE r.source_id = ke.id OR r.target_id = ke.id)
      LIMIT ${maxOrphans}
    )
    RETURNING e.id
  `)) as unknown as { id: string }[];

  return {
    groups_merged: groupsMerged,
    duplicates_removed: duplicatesRemoved,
    orphans_marked_stale: orphans.length,
  };
}
