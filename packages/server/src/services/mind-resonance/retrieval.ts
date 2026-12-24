// Retrieval & scoring helpers for Mind Resonance: scoped/general rules, knowledge graph entities,
// pitfalls, stubborn rules, project resolution, and online graph observations.
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix, cacheGet, cacheSet } from "../../cache";
import type { Settings } from "../../config";
import zhCommonWords from "../../data/zh-common-words.json";
import type { Db } from "../../db/client";
import {
  knowledgeEntities,
  knowledgeObservations,
  knowledgeRelations,
  learningEvals,
  projects,
  userMemories,
} from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { normalizeUuid } from "../../http";
import { pgMs } from "../../pytime";
import { findEntity, normName } from "../entity-canon";
import { cosineVecSim, feedbackMultiplier, score, termsFor, touchRecalled, trackInjectedMemories } from "../guidance-service";
import { getPublishedProfile } from "../profile-read";
import { splitProfileScopes } from "../profile-scopes";
import { isRerankConfigured, rerankPassages, resolveUserRerankSettings } from "../rerank";
import { segment, STOPWORDS } from "../tokenize";
import type { DomainScenario } from "./scenarios";

const ENTITY_CANDIDATES = 200;
const FILLER_EN = new Set(
  (
    "test testing code user users request session http https com www ok okay hi hello hey yes no please help run " +
    "use new add fix get set out ran being continued summary ping echo true false none null this that with from " +
    "have what when where which will would should could your about into just like make more only some than them " +
    "then there these they very want work also back been both each even here how its many most much must other " +
    "over same such sure take thing those through upon well were while who why year"
  ).split(" "),
);
// How common a Chinese word is, from jieba's IDF table as the Python server read it (filler < 6 ≤ common < 8).
const COMMON_ZH_LOW = new Set<string>(zhCommonWords.low);
const COMMON_ZH_MID = new Set<string>(zhCommonWords.mid);
const CJK_RE = /[\u4e00-\u9fff]/;
const PARTICLES_RE = /[了吗呢吧啊呀么的嘛哦]+$/;

export function termSpecificity(term: string): number {
  if (STOPWORDS.has(term) || !/[a-z\u4e00-\u9fff]/.test(term)) return 0;
  if (CJK_RE.test(term)) {
    const base = term.replace(PARTICLES_RE, "");
    if (base.length < 2) return 0;
    if (COMMON_ZH_LOW.has(base)) return 0;
    if (COMMON_ZH_MID.has(base)) return 0.5;
    return 1.0;
  }
  const w = term.replace(/^[:.]+|[:.]+$/g, "");
  if (FILLER_EN.has(w) || w.length < 2) return 0;
  return w.length === 2 ? 0.5 : 1.0;
}

export function pitfallTerms(query: string, action?: string | null): string[] {
  const low = (query || "").toLowerCase();
  const raw = new Set(low.split(/[\s_\-/,，;；]+/).filter(Boolean));
  const tokens = new Set(segment(query || "").map((t) => t.toLowerCase().trim()));
  return termsFor(action, query).filter((t) => t.length >= 2 && !(raw.has(t) && CJK_RE.test(t) && !tokens.has(t)));
}

const PITFALL_MIN_SHARE = 0.94;
const PITFALL_KEEP_SHARE = 0.6;
const PITFALL_MIN_CORPUS = 50;
const PITFALL_SEM_MIN = 0.48;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function fetchScopedAndGeneralRules(
  db: Db,
  user: { id: string },
  terms: string[],
  scenario: DomainScenario,
  project: string | null,
  queryVector?: number[] | null,
): Promise<{ scopedRules: string[]; generalRules: string[]; knownProjects: string[]; recalledRuleIds: string[] }> {
  let scopedRules: string[] = [];
  let generalRules: string[] = [];
  let knownProjects: string[] = [];
  const recalledRuleIds: string[] = [];
  try {
    const prof = await getPublishedProfile(db, user);
    if (prof?.content) {
      const scopes = splitProfileScopes(prof.content);
      knownProjects = Object.keys(scopes.projects).filter(Boolean);
      const targetProj = (project || "").trim().toLowerCase() || (scenario.target_project || "").trim().toLowerCase();
      if (targetProj) {
        for (const [pName, lines] of Object.entries(scopes.projects)) {
          if (pName.toLowerCase().includes(targetProj) || targetProj.includes(pName.toLowerCase())) {
            scopedRules.push(...lines);
          }
        }
        if (!scopedRules.length) {
          let inTarget = false;
          for (const line of prof.content.split("\n")) {
            const hm = /^#{2,4}\s+([a-zA-Z0-9_\-\u4e00-\u9fa5]+)/.exec(line.trim());
            if (hm) {
              const hName = hm[1]!.toLowerCase();
              inTarget = hName.includes(targetProj) || targetProj.includes(hName);
              continue;
            }
            if (inTarget) {
              const st = line.trim();
              if (st.startsWith("-")) scopedRules.push(st.replace(/^[-* \t]+/, ""));
              else if (st.startsWith("#")) inTarget = false;
            }
          }
        }
      }
      scopedRules = scopedRules
        .map((line, i) => ({ line, i, sc: score(line, terms) }))
        .sort((a, b) => b.sc - a.sc || a.i - b.i)
        .map((x) => x.line);

      const genLines = scopes.general
        .split("\n")
        .filter((l) => l.trim().startsWith("-"))
        .map((l) => l.trim().replace(/^[-* \t]+/, "").replace(/[-* \t]+$/, ""))
        .filter(Boolean);
      generalRules = genLines.sort((a, b) => score(b, terms) - score(a, terms)).slice(0, 4);
    }

    const ruleMems = await db
      .select({
        id: userMemories.id,
        content: userMemories.content,
        source: userMemories.source,
        feedbackPos: userMemories.feedbackPos,
        feedbackNeg: userMemories.feedbackNeg,
        treePath: userMemories.treePath,
        embedding: userMemories.embedding,
      })
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, user.id),
          eq(userMemories.status, "active"),
          eq(userMemories.isFolder, false),
          inArray(userMemories.category, ["rule", "rules", "preference"]),
        ),
      )
      .orderBy(desc(userMemories.updatedAt))
      .limit(100);
    if (ruleMems.length) {
      const existingNorm = new Set(
        [...scopedRules, ...generalRules].map((s) => s.replace(/[\s，,。.；;：:！!？?、\-*]+/g, "").toLowerCase()),
      );
      const scoredAuto = ruleMems
        .filter((m) => m.source === "correction" || (m.feedbackPos ?? 0) > 0)
        .map((m) => {
          const clean = (m.content || "").trim();
          const norm = clean.replace(/[\s，,。.；;：:！!？?、\-*]+/g, "").toLowerCase();
          const lex = score(clean, terms);
          const emb = Array.isArray(m.embedding) ? (m.embedding as number[]) : null;
          const sim = queryVector?.length && emb?.length ? cosineVecSim(queryVector, emb) : 0;
          const semBoost = sim >= 0.45 ? (sim - 0.35) * 6 : 0;
          const base = Math.max(0.5, lex + semBoost);
          const mult = feedbackMultiplier(m.feedbackPos, m.feedbackNeg);
          return { id: m.id, clean, norm, sc: base * mult };
        })
        .filter((x) => x.clean.length >= 4 && !existingNorm.has(x.norm))
        .sort((a, b) => b.sc - a.sc)
        .slice(0, 3);
      for (const x of scoredAuto) {
        if (!existingNorm.has(x.norm)) {
          existingNorm.add(x.norm);
          generalRules.unshift(x.clean);
          recalledRuleIds.push(x.id);
        }
      }
      generalRules = generalRules.slice(0, 5);
    }
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.fetchScopedAndGeneralRules", err);
  }
  return { scopedRules, generalRules, knownProjects, recalledRuleIds };
}

export function isNonEmptyGraphEntity(ent: {
  summary?: string | null;
  observations?: readonly string[] | null;
  relations?: readonly string[] | null;
}): boolean {
  return Boolean(
    (ent.summary && ent.summary.trim().length > 0) ||
      (ent.observations && ent.observations.length > 0) ||
      (ent.relations && ent.relations.length > 0),
  );
}

// pg_trgm extracts trigrams for unanchored `~*` only from contiguous runs of >= 3 word chars;
// any shorter branch inside an alternation (`|`) disables idx_knowledge_entities_search_trgm and forces a full scan.
const TRGM_SAFE_TERM_RE = /[\p{L}\p{N}]{3,}/u;
const MAX_TRGM_TERMS = 8;
const GRAPH_ENTITY_L1_TTL_MS = 30_000;
const GRAPH_ENTITY_L1_MAX = 256;

type GraphEntityResult = { name: string; type: string; summary: string; observations: string[]; relations: string[] };
let graphEntityL1ByDb = new WeakMap<object, Map<string, { value: GraphEntityResult[]; expiresAt: number }>>();

export function clearGraphEntityCacheForTests(): void {
  graphEntityL1ByDb = new WeakMap();
}

function writeGraphEntityL1(db: Db, l1Key: string, out: GraphEntityResult[]): void {
  if (!db || typeof db !== "object") return;
  const dbKey = db as unknown as object;
  let dbMap = graphEntityL1ByDb.get(dbKey);
  if (!dbMap) {
    dbMap = new Map();
    graphEntityL1ByDb.set(dbKey, dbMap);
  }
  const now = Date.now();
  dbMap.delete(l1Key);
  if (dbMap.size >= GRAPH_ENTITY_L1_MAX) {
    for (const [k, v] of dbMap) {
      if (v.expiresAt <= now) dbMap.delete(k);
    }
    while (dbMap.size >= GRAPH_ENTITY_L1_MAX) {
      const oldest = dbMap.keys().next().value;
      if (oldest === undefined) break;
      dbMap.delete(oldest);
    }
  }
  dbMap.set(l1Key, {
    value: out.map((e) => ({ ...e, observations: [...e.observations], relations: [...e.relations] })),
    expiresAt: now + GRAPH_ENTITY_L1_TTL_MS,
  });
}

export function splitGraphSearchTerms(
  terms: string[],
  targetProject?: string | null,
): { trgmTerms: string[]; shortTerms: string[] } {
  const valid = terms.slice(0, 12).map((t) => t.trim()).filter(Boolean);
  const raw = valid.length ? valid : targetProject?.trim() ? [targetProject.trim()] : [];
  const trgmTerms: string[] = [];
  const shortTerms: string[] = [];
  for (const t of raw) {
    if (TRGM_SAFE_TERM_RE.test(t)) trgmTerms.push(t);
    else shortTerms.push(t);
  }
  // Keep up to MAX_TRGM_TERMS longest/most specific terms to prevent 12-way GIN bitmap explosion.
  if (trgmTerms.length > MAX_TRGM_TERMS) {
    trgmTerms.sort((a, b) => b.length - a.length);
    trgmTerms.length = MAX_TRGM_TERMS;
  }
  return { trgmTerms, shortTerms };
}

function toPgTextArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

export async function fetchGraphEntities(
  db: Db,
  user: { id: string; llmSettings?: unknown },
  terms: string[],
  limitEntities: number,
  targetProject?: string | null,
  rankTerms?: string[],
  opts?: { query?: string; settings?: Settings },
) {
  const rk = rankTerms ?? terms;
  const out: GraphEntityResult[] = [];
  const { trgmTerms, shortTerms } = splitGraphSearchTerms(terms, targetProject);
  if (!trgmTerms.length && !shortTerms.length) return out;
  const l1Key = `${user.id}:${limitEntities}:${targetProject || ""}:${trgmTerms.join("\0")}|${shortTerms.join("\0")}|${rk.slice(0, 8).join("\0")}`;
  if (db && typeof db === "object") {
    const dbMap = graphEntityL1ByDb.get(db as unknown as object);
    const hit = dbMap?.get(l1Key);
    if (hit && hit.expiresAt > Date.now()) {
      dbMap!.delete(l1Key);
      dbMap!.set(l1Key, hit);
      return hit.value.map((e) => ({ ...e, observations: [...e.observations], relations: [...e.relations] }));
    }
    if (hit) dbMap?.delete(l1Key);
  }
  try {
    const trgmPattern = trgmTerms.length ? trgmTerms.map(escapeRegex).join("|") : "";
    const shortNorms = [...new Set(shortTerms.map((t) => normName(t)).filter(Boolean))];

    const [trgmRows, shortNormRows] = await Promise.all([
      trgmPattern
        ? db
            .select()
            .from(knowledgeEntities)
            .where(
              and(
                eq(knowledgeEntities.userId, user.id),
                isNull(knowledgeEntities.staleAt),
                sql`(knowledge_entities.name || ' ' || coalesce(knowledge_entities.summary, '')) ~* ${trgmPattern}`,
              ),
            )
            .orderBy(
              sql`CASE WHEN ${knowledgeEntities.name} ~* ${trgmPattern} THEN 0 ELSE 1 END`,
              desc(knowledgeEntities.updatedAt),
            )
            .limit(ENTITY_CANDIDATES)
        : Promise.resolve([] as (typeof knowledgeEntities.$inferSelect)[]),
      shortNorms.length
        ? db
            .select()
            .from(knowledgeEntities)
            .where(
              and(
                eq(knowledgeEntities.userId, user.id),
                isNull(knowledgeEntities.staleAt),
                sql`regexp_replace(lower(${knowledgeEntities.name}), '[-_\\s]+', '', 'g') = ANY(${toPgTextArray(shortNorms)}::text[])`,
              ),
            )
            .orderBy(desc(knowledgeEntities.updatedAt))
            .limit(Math.max(limitEntities * 3, 24))
        : Promise.resolve([] as (typeof knowledgeEntities.$inferSelect)[]),
    ]);

    let fallbackRows: (typeof knowledgeEntities.$inferSelect)[] = [];
    if (shortTerms.length && trgmRows.length === 0 && shortNormRows.length < limitEntities) {
      const shortPattern = shortTerms.map(escapeRegex).join("|");
      // Bound 2-char fallback regex scan to user's top 500 most recently updated entities
      // using idx_knowledge_entities_user_updated (user_id, updated_at DESC).
      fallbackRows = (await db.execute(sql`
        WITH recent AS (
          SELECT id, user_id, name, entity_type, summary, aliases, stale_at, stale_reason, created_at, updated_at
          FROM knowledge_entities
          WHERE user_id = ${user.id}::uuid
          ORDER BY updated_at DESC
          LIMIT 500
        )
        SELECT id, user_id AS "userId", name, entity_type AS "entityType", summary, aliases,
               stale_at AS "staleAt", stale_reason AS "staleReason",
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM recent
        WHERE stale_at IS NULL
          AND (name || ' ' || coalesce(summary, '')) ~* ${shortPattern}
        ORDER BY CASE WHEN name ~* ${shortPattern} THEN 0 ELSE 1 END, updated_at DESC
        LIMIT ${ENTITY_CANDIDATES}
      `)) as unknown as (typeof knowledgeEntities.$inferSelect)[];
    }

    const seenIds = new Set<string>();
    const entRows: (typeof knowledgeEntities.$inferSelect)[] = [];
    for (const row of [...shortNormRows, ...trgmRows, ...fallbackRows]) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        entRows.push(row);
      }
    }

    const nowMs = Date.now();
    const affinity = (ent: typeof knowledgeEntities.$inferSelect) => {
      const hasSummary = Boolean(!ent.staleAt && ent.summary && ent.summary.trim().length > 0);
      const base = score(`${ent.name} ${ent.summary || ""}`, rk) + 2 * score(ent.name, rk);
      const tMs = pgMs(ent.updatedAt || ent.createdAt) ?? Number.NaN;
      const temporal = Number.isFinite(tMs) ? 1 / (1 + Math.max(0, (nowMs - tMs) / 86_400_000) / 7) : 0.5;
      let decayed = base * (0.4 + 0.6 * temporal) + (hasSummary ? 1.5 : 0);
      if (targetProject) {
        const lp = targetProject.toLowerCase();
        if (ent.name.toLowerCase().includes(lp) || (ent.summary || "").toLowerCase().includes(lp)) decayed += 15;
      }
      return decayed;
    };

    const candidateCap = Math.min(20, Math.max(limitEntities * 3, 12));
    const sortedEnts = [...entRows].sort((a, b) => affinity(b) - affinity(a)).slice(0, candidateCap);
    if (!sortedEnts.length) {
      writeGraphEntityL1(db, l1Key, out);
      return out;
    }

    const entIds = sortedEnts.map((e) => e.id);
    const obsMap = new Map<string, string[]>(entIds.map((id) => [id, []]));
    const entIdsLit = `{${entIds.join(",")}}`;
    const obsRows = (await db.execute(sql`
      SELECT o.entity_id, o.content, o.observed_at
      FROM unnest(${entIdsLit}::uuid[]) AS e(id)
      CROSS JOIN LATERAL (
        SELECT entity_id, content, observed_at
        FROM knowledge_observations
        WHERE entity_id = e.id
        ORDER BY observed_at DESC
        LIMIT 2
      ) o
    `)) as unknown as { entity_id: string; content: string | null; observed_at: string | null }[];
    for (const r of obsRows) {
      const list = obsMap.get(String(r.entity_id));
      if (list && list.length < 2 && r.content?.trim()) list.push(r.content.trim());
    }

    const relMap = new Map<string, { rel: string; targetId: string; targetName: string }[]>(entIds.map((id) => [id, []]));
    const relRows = await db
      .select({
        sid: knowledgeRelations.sourceId,
        rtype: knowledgeRelations.relationType,
        tid: knowledgeEntities.id,
        tname: knowledgeEntities.name,
      })
      .from(knowledgeRelations)
      .innerJoin(knowledgeEntities, eq(knowledgeRelations.targetId, knowledgeEntities.id))
      .where(inArray(knowledgeRelations.sourceId, entIds));
    const targetIds: string[] = [];
    for (const r of relRows) {
      const list = relMap.get(r.sid);
      if (list && list.length < 2) {
        list.push({ rel: r.rtype, targetId: r.tid, targetName: r.tname });
        targetIds.push(r.tid);
      }
    }

    const secondHopMap = new Map<string, string[]>();
    if (targetIds.length) {
      const hop2Rows = await db
        .select({
          sid: knowledgeRelations.sourceId,
          rtype: knowledgeRelations.relationType,
          name: knowledgeEntities.name,
        })
        .from(knowledgeRelations)
        .innerJoin(knowledgeEntities, eq(knowledgeRelations.targetId, knowledgeEntities.id))
        .where(inArray(knowledgeRelations.sourceId, targetIds.slice(0, 6)));
      for (const r of hop2Rows) {
        const list = secondHopMap.get(r.sid) ?? [];
        if (list.length < 1) {
          list.push(`${r.rtype} → ${r.name}`);
          secondHopMap.set(r.sid, list);
        }
      }
    }

    const enriched: { name: string; type: string; summary: string; observations: string[]; relations: string[]; text: string }[] = [];
    for (const ent of sortedEnts) {
      const rels = (relMap.get(ent.id) ?? []).map((r) => {
        const h2 = secondHopMap.get(r.targetId);
        return h2?.length ? `${r.rel} → ${r.targetName} (${h2[0]})` : `${r.rel} → ${r.targetName}`;
      });
      const item = {
        name: ent.name,
        type: ent.entityType,
        summary: ent.staleAt ? "" : (ent.summary || "").trim(),
        observations: obsMap.get(ent.id) ?? [],
        relations: rels,
      };
      if (!isNonEmptyGraphEntity(item)) continue;
      enriched.push({
        ...item,
        text: `${item.name} (${item.type}) ${item.summary} ${item.observations.join(" ")} ${item.relations.join(" ")}`.slice(0, 600),
      });
    }

    let ordered = enriched;
    const cleanQ = (opts?.query || "").trim();
    if (ordered.length > limitEntities && cleanQ && opts?.settings) {
      const rrSettings = resolveUserRerankSettings(opts.settings, user);
      if (isRerankConfigured(rrSettings)) {
        const cap = Math.min(10, ordered.length);
        const rr = await rerankPassages(rrSettings, cleanQ, ordered.slice(0, cap), {
          maxCandidates: cap,
          timeoutMs: Math.min(rrSettings.rerankTimeoutMs, 2200),
        }).catch(() => null);
        if (rr?.used) {
          ordered = [...rr.items, ...ordered.slice(cap)];
        }
      }
    }

    for (const e of ordered.slice(0, limitEntities)) {
      out.push({
        name: e.name,
        type: e.type,
        summary: e.summary,
        observations: e.observations,
        relations: e.relations,
      });
    }
    writeGraphEntityL1(db, l1Key, out);
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.fetchGraphEntities", err);
  }
  return out;
}

export async function fetchPitfalls(
  db: Db,
  redis: Redis | null,
  user: { id: string; llmSettings?: unknown },
  terms: string[],
  limitPitfalls: number,
  targetProject?: string | null,
  opts?: { query?: string; queryVector?: number[] | null; settings?: Settings },
) {
  const out: { id?: string; key: string; category: string; content: string }[] = [];
  const hasVec = Boolean(opts?.queryVector?.length);
  if (!terms.length && !hasVec) return out;
  try {
    const baseCols = {
      id: userMemories.id,
      key: userMemories.key,
      category: userMemories.category,
      content: userMemories.content,
      treePath: userMemories.treePath,
      feedbackPos: userMemories.feedbackPos,
      feedbackNeg: userMemories.feedbackNeg,
    };
    const allMems: Array<{
      id: string;
      key: string;
      category: string;
      content: string;
      treePath: string | null;
      feedbackPos: number | null;
      feedbackNeg: number | null;
      embedding?: unknown;
    }> = await db
      .select(hasVec ? { ...baseCols, embedding: userMemories.embedding } : baseCols)
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, user.id),
          eq(userMemories.status, "active"),
          eq(userMemories.isFolder, false),
          inArray(userMemories.category, ["pitfall", "rule", "architecture"]),
        ),
      )
      .orderBy(desc(userMemories.updatedAt))
      .limit(300);
    const texts = allMems.map((m) => `${m.key} ${m.treePath || ""} ${m.content}`.toLowerCase());
    const n = Math.max(texts.length, PITFALL_MIN_CORPUS);
    const weight = new Map<string, number>();
    for (const t of new Set(terms)) {
      const spec = termSpecificity(t);
      if (spec > 0) {
        let df = 0;
        for (const x of texts) if (x.includes(t)) df++;
        weight.set(t, spec * Math.log((n + 1) / (1 + df)));
      }
    }
    const minScore = PITFALL_MIN_SHARE * Math.log((n + 1) / 2);
    const scored: { sc: number; m: (typeof allMems)[number]; text: string }[] = [];
    for (let i = 0; i < allMems.length; i++) {
      const m = allMems[i]!;
      const text = texts[i]!;
      let hit = [...weight.keys()].filter((t) => text.includes(t));
      hit = hit.filter((t) => !hit.some((o) => t !== o && o.includes(t)));
      const lexScore = hit.reduce((acc, t) => acc + (weight.get(t) ?? 0), 0);
      const emb = Array.isArray(m.embedding) ? (m.embedding as number[]) : null;
      const semSim = hasVec && emb?.length ? cosineVecSim(opts!.queryVector!, emb) : 0;
      const semScore = semSim >= PITFALL_SEM_MIN ? (semSim - 0.35) * Math.log((n + 1) / 2) * 3.2 : 0;
      let sc = lexScore + semScore;
      if (sc < minScore) continue;
      if (m.category === "pitfall") sc += 2;
      if (targetProject && (m.treePath || "").toLowerCase().includes(targetProject.toLowerCase())) sc += 2;
      sc *= feedbackMultiplier(m.feedbackPos, m.feedbackNeg);
      scored.push({ sc, m, text: `${m.key}: ${m.content}`.slice(0, 600) });
    }
    scored.sort((a, b) => b.sc - a.sc);

    let ordered = scored;
    const cleanQ = (opts?.query || "").trim();
    if (ordered.length >= 2 && cleanQ && opts?.settings) {
      const rrSettings = resolveUserRerankSettings(opts.settings, user);
      if (isRerankConfigured(rrSettings)) {
        const cap = Math.min(8, ordered.length);
        const rr = await rerankPassages(rrSettings, cleanQ, ordered.slice(0, cap), {
          maxCandidates: cap,
          timeoutMs: Math.min(rrSettings.rerankTimeoutMs, 2200),
        }).catch(() => null);
        if (rr?.used) {
          const boosted = rr.items.map((item) => {
            const rs = rr.scores.get(item) ?? 0;
            return { ...item, sc: item.sc * 0.6 + rs * 6 };
          });
          boosted.sort((a, b) => b.sc - a.sc);
          ordered = [...boosted, ...ordered.slice(cap)];
        }
      }
    }

    const best = ordered[0]?.sc ?? 0;
    const handed: string[] = [];
    for (const { sc, m } of ordered.slice(0, limitPitfalls)) {
      if (sc < PITFALL_KEEP_SHARE * best) break;
      out.push({ id: m.id, key: m.key, category: m.category, content: m.content });
      handed.push(m.id);
    }
    if (handed.length) {
      void touchRecalled(db, handed);
      void trackInjectedMemories(redis, user.id, handed);
    }
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.fetchPitfalls", err);
  }
  return out;
}

const DOMAIN_SCOPED_STUBBORN_PATTERNS: { ruleRe: RegExp; contextRe: RegExp }[] = [
  { ruleRe: /日报|周报|月报|工作汇报/, contextRe: /日报|周报|月报|汇报|总结今天|今天做了什么|daily\s*report/i },
  { ruleRe: /论文|审稿|投稿|消融实验|理论创新|神经模板|baseline/i, contextRe: /论文|审稿|投稿|消融|理论|实验指标|benchmark|paper|arxiv|模型训练/i },
  { ruleRe: /短剧|超分|语音克隆|配音|分镜|成片/, contextRe: /短剧|视频|超分|配音|克隆|分镜|filmkit|演播台|成片|video/i },
  { ruleRe: /逆合成|化合物|试剂|反应式|结构编辑器|\bcas\b|\bsmiles\b/i, contextRe: /逆合成|化合物|化学|试剂|反应|分子|pubchem|cas|smiles|eln/i },
];

export interface StubbornRuleContext {
  project?: string | null;
  scenario?: Pick<DomainScenario, "id" | "name" | "keywords" | "target_project"> | null;
  query?: string | null;
  knownProjects?: readonly string[];
}

/**
 * Determine whether a stubborn rule belongs in the current session context.
 * Universal collaboration rules always pass; domain-specific or other-project rules
 * are filtered out so cross-domain stubborn rules do not pollute unrelated tasks.
 */
export function isStubbornRuleRelevant(statement: string, ctx: StubbornRuleContext): boolean {
  const stmt = (statement || "").trim();
  if (!stmt) return false;
  const lowStmt = stmt.toLowerCase();
  const contextText = [
    ctx.project || "",
    ctx.scenario?.id || "",
    ctx.scenario?.name || "",
    ...(ctx.scenario?.keywords ?? []),
    ctx.scenario?.target_project || "",
    ctx.query || "",
  ]
    .join(" ")
    .toLowerCase();

  for (const group of DOMAIN_SCOPED_STUBBORN_PATTERNS) {
    if (group.ruleRe.test(stmt) && !group.contextRe.test(contextText)) {
      return false;
    }
  }

  const projectNames = [...new Set([...(ctx.knownProjects ?? []), "workbuddy", "pubchem", "filmkit", "easywork", "aiphacas"])]
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length >= 3);
  const currentProj = (ctx.project || ctx.scenario?.target_project || "").trim().toLowerCase();
  for (const pName of projectNames) {
    if (currentProj && (currentProj.includes(pName) || pName.includes(currentProj))) continue;
    const escaped = escapeRegex(pName);
    const mentionsOtherProject = /^[a-z0-9_-]+$/.test(pName)
      ? new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "i").test(lowStmt)
      : lowStmt.includes(pName);
    if (mentionsOtherProject && !contextText.includes(pName)) {
      return false;
    }
  }

  return true;
}

export async function fetchRawStubbornRules(
  db: Db,
  redis: Redis | null,
  userId: string,
): Promise<{ statement: string; times: number }[]> {
  const cacheKey = `stubborn_rules:v2:${userId}`;
  let all: { statement: string; times: number }[] | null = null;
  try {
    const cached = await cacheGet(redis, cacheKey);
    if (Array.isArray(cached)) all = cached as { statement: string; times: number }[];
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.fetchStubbornRules.cacheGet", err);
  }
  if (!all) {
    all = [];
    try {
      const rows = await db
        .select({ metrics: learningEvals.metrics })
        .from(learningEvals)
        .where(eq(learningEvals.userId, userId))
        .orderBy(desc(learningEvals.week))
        .limit(2);
      const byStmt = new Map<string, number>();
      for (const r of rows) {
        const m = r.metrics && typeof r.metrics === "object" ? (r.metrics as Record<string, unknown>) : null;
        const list = Array.isArray(m?.stubborn) ? (m!.stubborn as Record<string, unknown>[]) : [];
        for (const item of list) {
          const stmt = String(item?.statement ?? "").trim();
          const times = Number(item?.times ?? 0);
          if (stmt && times >= 1) byStmt.set(stmt, (byStmt.get(stmt) ?? 0) + times);
        }
      }
      for (const [statement, times] of [...byStmt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
        all.push({ statement, times });
      }
      await cacheSet(redis, cacheKey, all, 300).catch((err) => {
        logServerDiagIfUnexpected("mindResonance.fetchStubbornRules.cacheSet", err);
      });
    } catch (err) {
      logServerDiagIfUnexpected("mindResonance.fetchStubbornRules.db", err);
    }
  }
  return all;
}

export async function resolveProjectName(db: Db, project: string | null | undefined): Promise<string | null> {
  const p = (project || "").trim();
  if (!p) return null;
  const uid = normalizeUuid(p);
  if (!uid) return p.replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() || p;
  try {
    const [row] = await db.select({ title: projects.title }).from(projects).where(eq(projects.id, uid)).limit(1);
    return row?.title ?? null;
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.resolveProjectName", err);
    return null;
  }
}

export async function recordOnlineGraphObservation(
  db: Db,
  redis: Redis | null,
  userId: string,
  entityName: string,
  observationContent: string,
  opts: { entityType?: string; summary?: string | null } = {},
) {
  const cleanName = (entityName || "").trim();
  const cleanObs = (observationContent || "").trim();
  if (!userId || !cleanName || !cleanObs) return null;
  const entityType = opts.entityType ?? "technology";
  try {
    let entity = await findEntity(db, userId, cleanName, entityType);
    const nowIso = new Date().toISOString();
    if (!entity) {
      const id = randomUUID();
      const [inserted] = await db
        .insert(knowledgeEntities)
        .values({
          id,
          userId,
          name: cleanName,
          entityType,
          summary: opts.summary || cleanObs.slice(0, 150),
          aliases: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning();
      entity = inserted ?? null;
    } else {
      await db
        .update(knowledgeEntities)
        .set({ summary: entity.summary || opts.summary || null, updatedAt: nowIso })
        .where(eq(knowledgeEntities.id, entity.id));
    }
    if (!entity) return null;

    const [dup] = await db
      .select()
      .from(knowledgeObservations)
      .where(and(eq(knowledgeObservations.entityId, entity.id), eq(knowledgeObservations.content, cleanObs)))
      .limit(1);
    if (dup) return dup;

    const [obs] = await db
      .insert(knowledgeObservations)
      .values({ id: randomUUID(), entityId: entity.id, content: cleanObs, observedAt: nowIso })
      .returning();
    await cacheDeletePrefix(redis, `memory:resonance:${userId}`).catch((err) => {
      logServerDiagIfUnexpected("mindResonance.recordOnlineGraphObservation.bust", err);
    });
    return obs ?? null;
  } catch (err) {
    logServerDiagIfUnexpected("mindResonance.recordOnlineGraphObservation", err);
    return null;
  }
}
