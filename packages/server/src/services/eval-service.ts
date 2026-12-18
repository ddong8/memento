// Retrieval evaluation against a frozen grounded question set (server/server/services/eval_service.py).
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { documents, evalCases, evalRuns, sessionReviews, skills, userMemories, users } from "../db/pulled/schema";
import { pgToIso, pgMs } from "../pytime";
import { callPlainChat } from "./ai-provider";
import { DEFAULT_SEARCH_MAX_TOKENS, retrieveMemoryPassages, RRF_K, TOP_K } from "./ask-retrieval";
import { safeJsonLoads } from "./dreaming-core";
import { cleanUserVoice, EMBEDDED_CONTEXT_RE, SUBAGENT_PATH_REGEX } from "./dreaming-voice";
import { CHUNK_COUNT_PENALTY, POOL_MIN, POOL_PER_DOC, resolveUserEmbeddingSettings } from "./embedding";
import { COMMON_TERM_SHARE } from "./fulltext";
import { guidanceFor, matchPublishedSkills, termsFor } from "./guidance-service";
import { isNonEmptyGraphEntity, isStubbornRuleRelevant, senseResonance } from "./mind-resonance-service";
import { isRerankConfigured, resolveUserRerankSettings } from "./rerank";

export type EvalRunRow = typeof evalRuns.$inferSelect;

const SET_SIZE = 60;
const PER_PROJECT = 3;
const DOCS_PER_CALL = 6;
const K = 10;
const REGRESSION = 0.08;
const MRR_REGRESSION = 0.15;
const MIN_CHARS = 800;
const EXCERPT_CHARS = 3000;
const MIN_EVIDENCE = 8;
const STALE_REBUILD = 0.2;
export const SET_MAX_AGE_DAYS = 14;
export const NEW_DOCS_REFRESH_MIN = 25;
export const RETRIEVAL_WEIGHT_MIN = 0.65;
export const RETRIEVAL_WEIGHT_MAX = 1.45;
export const RETRIEVAL_WEIGHT_STEP = 0.12;
const GENERATED_CATEGORIES = ["discovery", "history", "config", "extension"];
const SPEAKER_RE = /^\s*(?:用户|AI)[：:]\s*/;

export class NoMaterial extends Error {
  constructor(msg = "还没有可出题的资料") {
    super(msg);
    this.name = "NoMaterial";
  }
}

export function scoreRanks(ranks: (number | null)[]): { hit1: number; hit5: number; hit10: number; mrr: number } {
  const n = ranks.length || 1;
  const hit = (k: number) => Math.round((ranks.filter((r) => r !== null && r <= k).length / n) * 10000) / 10000;
  const mrrSum = ranks.reduce<number>((acc, r) => acc + (r ? 1 / r : 0), 0);
  return {
    hit1: hit(1),
    hit5: hit(5),
    hit10: hit(10),
    mrr: Math.round((mrrSum / n) * 10000) / 10000,
  };
}

export function rankOf(expected: string, ordered: string[]): number | null {
  const idx = ordered.slice(0, K).indexOf(expected);
  return idx >= 0 ? idx + 1 : null;
}

export function firstRank(accepted: Set<string>, ordered: string[]): number | null {
  const top = ordered.slice(0, K);
  for (let i = 0; i < top.length; i++) {
    if (accepted.has(top[i]!)) return i + 1;
  }
  return null;
}

function norm(text: string): string {
  return (text || "").replace(/\s+/g, "").toLowerCase();
}

function grounded(evidence: string, passages: string[]): boolean {
  const e = norm(evidence);
  return e.length >= MIN_EVIDENCE && passages.some((p) => norm(p).includes(e));
}

export interface EvidenceEvalCaseInput {
  evidence: string | null;
  docRank: number | null;
  returnedSnippets: string[];
}

export interface EvidenceEvalScore {
  evidence_hit: number | null;
  evidence_hit1: number | null;
  evidence_cases: number;
  evidence_hits: number;
  doc_hit_passage_miss: number;
}

/**
 * Evaluate whether the actual returned passage text (after chunk selection & token budgeting)
 * contains the ground-truth verbatim `evidence` quote — catches truncation and wrong-chunk bugs
 * that document-ID-only Hit@K misses. Zero LLM calls.
 */
export function scoreEvidencePassages(cases: EvidenceEvalCaseInput[]): EvidenceEvalScore {
  let evidenceCases = 0;
  let evidenceHits = 0;
  let evidenceHit1 = 0;
  let docHitPassageMiss = 0;
  for (const c of cases) {
    const e = norm(c.evidence || "");
    if (e.length < MIN_EVIDENCE) continue;
    evidenceCases++;
    let hitIdx = -1;
    for (let i = 0; i < c.returnedSnippets.length; i++) {
      if (norm(c.returnedSnippets[i] || "").includes(e)) {
        hitIdx = i;
        break;
      }
    }
    if (hitIdx >= 0) {
      evidenceHits++;
      if (hitIdx === 0) evidenceHit1++;
    } else if (c.docRank !== null && c.docRank <= 5) {
      docHitPassageMiss++;
    }
  }
  return {
    evidence_hit: evidenceCases ? Math.round((evidenceHits / evidenceCases) * 10000) / 10000 : null,
    evidence_hit1: evidenceCases ? Math.round((evidenceHit1 / evidenceCases) * 10000) / 10000 : null,
    evidence_cases: evidenceCases,
    evidence_hits: evidenceHits,
    doc_hit_passage_miss: docHitPassageMiss,
  };
}

function ahead(expected: string, ordered: string[]): string[] {
  const top = ordered.slice(0, K);
  const idx = top.indexOf(expected);
  return idx >= 0 ? top.slice(0, idx) : top;
}

export async function currentVersion(db: Db, user: Pick<UserRow, "id">): Promise<number | null> {
  const [row] = await db
    .select({ v: sql<number | null>`max(${evalCases.setVersion})` })
    .from(evalCases)
    .where(eq(evalCases.userId, user.id));
  return row?.v != null ? Number(row.v) : null;
}

interface SampleDoc {
  id: string;
  title: string | null;
  category: string;
  aiSummary: string | null;
}

async function sampleDocuments(db: Db, userId: string, size: number): Promise<SampleDoc[]> {
  // Stratified 50/50 blend: up to half from recent 14-day docs so new projects always enter the benchmark,
  // and the rest from the full archive so long-term recall stays measured.
  const recentQuota = Math.max(1, Math.floor(size / 2));
  const recentCutoffIso = new Date(Date.now() - SET_MAX_AGE_DAYS * 86400_000).toISOString();
  const rows = (await db.execute(sql`
    WITH base AS (
      SELECT id,
             coalesce(project_id::text, tool_id) AS grp,
             coalesce(source_modified_at, synced_at) >= ${recentCutoffIso}::timestamptz AS is_recent
      FROM documents
      WHERE machine_id IN (SELECT id FROM machines WHERE user_id = ${userId}::uuid)
        AND embedding_status = 'ok'
        AND length(content) >= ${MIN_CHARS}
        AND category NOT IN (${sql.join(GENERATED_CATEGORIES.map((c) => sql`${c}`), sql`, `)})
        AND relative_path !~ ${SUBAGENT_PATH_REGEX}
        AND NOT coalesce(metadata ? 'parent_session_id', false)
    ),
    recent_ranked AS (
      SELECT id, row_number() OVER (PARTITION BY grp ORDER BY random()) AS rn
      FROM base WHERE is_recent
    ),
    recent_picked AS (
      SELECT id FROM recent_ranked WHERE rn <= ${PER_PROJECT} ORDER BY random() LIMIT ${recentQuota}
    ),
    archive_ranked AS (
      SELECT id, row_number() OVER (PARTITION BY grp ORDER BY random()) AS rn
      FROM base WHERE id NOT IN (SELECT id FROM recent_picked)
    ),
    archive_picked AS (
      SELECT id FROM archive_ranked WHERE rn <= ${PER_PROJECT} ORDER BY random() LIMIT ${size}
    ),
    picked AS (
      SELECT id FROM (
        SELECT id, 0 AS pri FROM recent_picked
        UNION ALL
        SELECT id, 1 AS pri FROM archive_picked
      ) u
      ORDER BY pri ASC, random()
      LIMIT ${size}
    )
    SELECT d.id, d.title, d.category, d.ai_summary
    FROM documents d JOIN picked p ON p.id = d.id
  `)) as unknown as { id: string; title: string | null; category: string; ai_summary: string | null }[];
  return rows.map((r) => ({ id: String(r.id), title: r.title, category: r.category, aiSummary: r.ai_summary }));
}

async function passagesFor(db: Db, doc: SampleDoc): Promise<string[]> {
  if (doc.category !== "conversation") {
    const rows = (await db.execute(sql`SELECT left(content, ${EXCERPT_CHARS}) AS head FROM documents WHERE id = ${doc.id}::uuid`)) as unknown as {
      head: string | null;
    }[];
    return [rows[0]?.head ?? ""];
  }
  const rows = (await db.execute(sql`
    SELECT role, content FROM conversation_messages
    WHERE document_id = ${doc.id}::uuid
      AND role IN ('user', 'assistant')
      AND content NOT LIKE '[Result]%'
      AND content NOT LIKE '[Tool:%'
      AND timestamp IS NOT NULL
    ORDER BY line_number ASC
    LIMIT 80
  `)) as unknown as { role: string; content: string | null }[];
  const out: string[] = [];
  let used = 0;
  for (const r of rows) {
    let text = (r.content || "").trim();
    if (!text || text.startsWith("[AI 思考")) continue;
    if (r.role === "user") {
      if (cleanUserVoice(text) === null) continue;
      text = text.replace(EMBEDDED_CONTEXT_RE, "").trim();
    }
    const line = `${r.role === "user" ? "用户" : "AI"}：${text.slice(0, EXCERPT_CHARS - used)}`;
    if (out.length && out[out.length - 1] === line) continue;
    out.push(line);
    used += line.length;
    if (used >= EXCERPT_CHARS) break;
  }
  return out;
}

const QUESTION_PROMPT = (docs: string) => `下面是一位开发者资料库里的几篇文档（和 AI 的对话、笔记、计划、记忆）。请为每篇写一个他几周后可能会问自己资料库的问题，这个问题的答案就在这篇文档的原文里。

要求：
- 像真人随手问的一样自然，中文，15-40 字。
- 问的是文档里具体的事（某个决定、某个问题怎么解决的、某个配置/命令/数值、某个结论），问题里带上能认出这件事的具体名词（项目、功能、工具、报错）。
- 不要问换一篇文档也成立的泛泛问题，比如用的什么模型、CLI 版本、权限或沙箱设置、系统提示词、"那次会话做了什么"。
- 不要照抄标题，不要出现文件名、路径、会话 ID。
- e 填这篇文档原文里能回答这个问题的那句话，逐字摘抄 10-80 字，不要改写、不要拼接。
- 如果文档内容太杂或没有值得问的，q 填 null。

${docs}

只输出 JSON：{"questions": [{"n": 1, "q": "...", "e": "..."}]}`;

async function questionsFor(
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  docs: SampleDoc[],
  passages: string[][],
): Promise<Map<number, [string, string]>> {
  const blocks = docs.map((d, i) => {
    const summary = d.aiSummary ? `摘要：${d.aiSummary.trim()}\n` : "";
    return `### 文档 ${i + 1}：${d.title || ""}\n${summary}原文：\n${passages[i]!.join("\n").trim()}`;
  });
  const raw = await callPlainChat(
    settings,
    redis,
    [
      { role: "system", content: "You write evaluation questions for a retrieval system. Respond only with valid JSON." },
      { role: "user", content: QUESTION_PROMPT(blocks.join("\n\n")) },
    ],
    { maxTokens: 2000, background: true, user },
  );
  if (!raw) throw new Error("eval question generation got no answer from any AI provider");
  const out = new Map<number, [string, string]>();
  const items = Array.isArray(safeJsonLoads(raw).questions) ? (safeJsonLoads(raw).questions as Record<string, unknown>[]) : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const q = String(item.q ?? "").trim();
    const e = String(item.e ?? "").replace(SPEAKER_RE, "").trim();
    if (q.length < 6 || q.length > 120 || q.toLowerCase() === "null") continue;
    const holders: number[] = [];
    passages.forEach((parts, idx) => {
      if (grounded(e, parts)) holders.push(idx + 1);
    });
    if (holders.length === 1 && !out.has(holders[0]!)) out.set(holders[0]!, [q, e]);
  }
  return out;
}

const WS_CHARS = " \t\r\n\f\v\u00a0\u3000";
const WS_SPLIT_RE = /[\s\u00a0\u3000]+/;

/** Longest non-whitespace verbatim chunk (>=4 chars) escaped for SQL ILIKE pre-filtering before full normalize. */
export function evidenceAnchor(evidence: string): string | null {
  const tokens = (evidence || "").trim().split(WS_SPLIT_RE).filter(Boolean);
  let longest = "";
  for (const tok of tokens) {
    if (tok.length > longest.length) longest = tok;
  }
  if (longest.length < 4) return null;
  return `%${longest.replace(/[\\%_]/g, "\\$&")}%`;
}

export async function answerStillThere(db: Db, docId: string, category: string, content: string | null, evidence: string): Promise<boolean> {
  const e = norm(evidence);
  if (category !== "conversation") return norm(content || "").includes(e);
  const anchor = evidenceAnchor(evidence);
  const anchorClause = anchor ? sql`AND content ILIKE ${anchor} ESCAPE '\\'` : sql``;
  const rows = (await db.execute(sql`
    SELECT 1 FROM conversation_messages
    WHERE document_id = ${docId}::uuid
      AND role IN ('user', 'assistant')
      AND content NOT LIKE '[Result]%'
      AND content NOT LIKE '[Tool:%'
      AND timestamp IS NOT NULL
      AND length(content) >= ${e.length}
      ${anchorClause}
      AND strpos(lower(translate(content, ${WS_CHARS}, '')), ${e}) > 0
    LIMIT 1
  `)) as unknown as unknown[];
  return rows.length > 0;
}

export async function holdersOf(db: Db, docIds: string[], evidence: string): Promise<Set<string>> {
  const e = norm(evidence || "");
  if (!docIds.length || e.length < MIN_EVIDENCE) return new Set();
  const uniqueIds = [...new Set(docIds)];
  const idsLit = `{${uniqueIds.join(",")}}`;
  const anchor = evidenceAnchor(evidence);
  const docAnchorClause = anchor ? sql`AND coalesce(content, '') ILIKE ${anchor} ESCAPE '\\'` : sql``;
  const cmAnchorClause = anchor ? sql`AND cm.content ILIKE ${anchor} ESCAPE '\\'` : sql``;

  const docRows = (await db.execute(sql`
    SELECT id, category,
      (category != 'conversation'
        AND length(coalesce(content, '')) >= ${e.length}
        ${docAnchorClause}
        AND strpos(lower(translate(coalesce(content, ''), ${WS_CHARS}, '')), ${e}) > 0) AS hit
    FROM documents
    WHERE id = ANY(${idsLit}::uuid[])
  `)) as unknown as { id: string; category: string; hit: boolean }[];

  const matched = new Set<string>();
  const convIds: string[] = [];
  for (const r of docRows) {
    if (r.hit) matched.add(String(r.id));
    else if (r.category === "conversation") convIds.push(String(r.id));
  }

  if (convIds.length) {
    const convLit = `{${convIds.join(",")}}`;
    const msgRows = (await db.execute(sql`
      SELECT d.id AS doc_id
      FROM unnest(${convLit}::uuid[]) AS d(id)
      WHERE EXISTS (
        SELECT 1 FROM conversation_messages cm
        WHERE cm.document_id = d.id
          AND cm.role IN ('user', 'assistant')
          AND cm.content NOT LIKE '[Result]%'
          AND cm.content NOT LIKE '[Tool:%'
          AND cm.timestamp IS NOT NULL
          AND length(cm.content) >= ${e.length}
          ${cmAnchorClause}
          AND strpos(lower(translate(cm.content, ${WS_CHARS}, '')), ${e}) > 0
      )
    `)) as unknown as { doc_id: string }[];
    for (const r of msgRows) matched.add(String(r.doc_id));
  }
  return matched;
}

export async function buildSet(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  size = SET_SIZE,
): Promise<{ set_version: number; cases: number }> {
  const version = ((await currentVersion(db, user)) ?? 0) + 1;
  const rawDocs = await sampleDocuments(db, user.id, size);
  if (!rawDocs.length) throw new NoMaterial();
  const rawPassages = await Promise.all(rawDocs.map((d) => passagesFor(db, d)));
  const docs: SampleDoc[] = [];
  const passages: string[][] = [];
  rawDocs.forEach((d, i) => {
    const len = rawPassages[i]!.reduce((acc, s) => acc + s.length, 0);
    if (len >= 300) {
      docs.push(d);
      passages.push(rawPassages[i]!);
    }
  });

  let created = 0;
  const asked = new Set<string>();
  for (let start = 0; start < docs.length; start += DOCS_PER_CALL) {
    const chunk = docs.slice(start, start + DOCS_PER_CALL);
    let qs: Map<number, [string, string]>;
    try {
      qs = await questionsFor(settings, redis, user, chunk, passages.slice(start, start + DOCS_PER_CALL));
    } catch {
      continue;
    }
    for (const [n, [q, e]] of qs.entries()) {
      const key = norm(e);
      if (asked.has(key)) continue;
      asked.add(key);
      await db.insert(evalCases).values({
        userId: user.id,
        setVersion: version,
        query: q,
        expectedDocId: chunk[n - 1]!.id,
        evidence: e,
        kind: "doc",
      });
      created++;
    }
  }
  if (created === 0) throw new Error("没有生成任何评测问题（资料太少，或 AI 调用失败）");
  return { set_version: version, cases: created };
}

function evalConfig(settings: Settings, user?: UserRow) {
  const emb = resolveUserEmbeddingSettings(settings, user);
  const rr = resolveUserRerankSettings(emb, user);
  return {
    rrf_k: RRF_K,
    top_k: TOP_K,
    k: K,
    token_budget: DEFAULT_SEARCH_MAX_TOKENS,
    semantic_pool: { min: POOL_MIN, per_doc: POOL_PER_DOC },
    chunk_count_penalty: CHUNK_COUNT_PENALTY,
    common_term_share: COMMON_TERM_SHARE,
    scoring: "any_holder",
    embedding: emb.embeddingModel || "bge-m3",
    rerank_enabled: isRerankConfigured(rr),
    rerank_model: isRerankConfigured(rr) ? rr.rerankModel : null,
    build: (settings.buildSha || "").slice(0, 12),
  };
}

export async function runEval(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  trigger = "scheduled",
  setVersion?: number | null,
): Promise<EvalRunRow> {
  let version = setVersion ?? (await currentVersion(db, user));
  if (version === null) version = (await buildSet(db, settings, redis, user)).set_version;

  const allCases = await db
    .select()
    .from(evalCases)
    .where(and(eq(evalCases.userId, user.id), eq(evalCases.setVersion, version)))
    .orderBy(asc(evalCases.id));

  const quotedIds = [...new Set(allCases.filter((c) => c.evidence).map((c) => c.expectedDocId))];
  const textMap = new Map<string, { id: string; category: string; content: string | null }>();
  if (quotedIds.length) {
    const docRows = await db
      .select({
        id: documents.id,
        category: documents.category,
        content: sql<string | null>`CASE WHEN ${documents.category} = 'conversation' THEN NULL ELSE ${documents.content} END`,
      })
      .from(documents)
      .where(inArray(documents.id, quotedIds));
    for (const r of docRows) textMap.set(r.id, r);
  }

  const cases: typeof allCases = [];
  let stale = 0;
  for (const c of allCases) {
    if (c.evidence) {
      const doc = textMap.get(c.expectedDocId);
      if (!doc || !(await answerStillThere(db, doc.id, doc.category, doc.content, c.evidence))) {
        stale++;
        continue;
      }
    }
    cases.push(c);
  }

  const fused: (number | null)[] = [];
  const keyword: (number | null)[] = [];
  const semantic: (number | null)[] = [];
  let semanticEmpty = 0;
  let copies = 0;
  const misses: Record<string, unknown>[] = [];
  const evidenceCasesInput: EvidenceEvalCaseInput[] = [];
  const evidenceMisses: Record<string, unknown>[] = [];

  for (const c of cases) {
    const retrieved = await retrieveMemoryPassages(db, settings, redis, user, c.query, {
      limit: K,
      maxTokens: DEFAULT_SEARCH_MAX_TOKENS,
    });
    const order = retrieved.allDocIds.slice(0, K);
    const kwOrder = retrieved.kwOrder;
    const semOrder = retrieved.semOrder;
    const returnedSnippets = retrieved.results.map((r) => r.snippet);
    const expected = c.expectedDocId;
    const otherSet = new Set<string>();
    for (const ranked of [order, kwOrder, semOrder]) {
      for (const id of ahead(expected, ranked)) if (id !== expected) otherSet.add(id);
    }
    const accepted = new Set<string>([expected]);
    if (c.evidence && otherSet.size) {
      for (const h of await holdersOf(db, [...otherSet], c.evidence)) accepted.add(h);
    }
    const r = firstRank(accepted, order);
    fused.push(r);
    if (r !== null && r !== rankOf(expected, order)) copies++;
    keyword.push(firstRank(accepted, kwOrder));
    semantic.push(firstRank(accepted, semOrder));
    if (!semOrder.length) semanticEmpty++;
    if (r === null && misses.length < 10) {
      misses.push({ query: c.query, expected_doc_id: expected, evidence: c.evidence });
    }
    evidenceCasesInput.push({ evidence: c.evidence, docRank: r, returnedSnippets });
    if (c.evidence && norm(c.evidence).length >= MIN_EVIDENCE && !grounded(c.evidence, returnedSnippets) && evidenceMisses.length < 10) {
      evidenceMisses.push({ query: c.query, expected_doc_id: expected, evidence: c.evidence, doc_rank: r });
    }
  }

  const evidenceMetrics = scoreEvidencePassages(evidenceCasesInput);
  const guidanceMetrics = await evaluateGuidanceQuality(db, settings, redis, user).catch(() => null);
  const metrics = {
    hybrid: scoreRanks(fused),
    keyword: scoreRanks(keyword),
    semantic: scoreRanks(semantic),
    ...evidenceMetrics,
    ...(guidanceMetrics ? { guidance: guidanceMetrics } : {}),
    semantic_unavailable: semanticEmpty,
    stale,
    answered_by_copy: copies,
    grounded: allCases.some((c) => Boolean(c.evidence)),
    misses,
    evidence_misses: evidenceMisses,
  };
  const [run] = await db
    .insert(evalRuns)
    .values({
      id: randomUUID(),
      userId: user.id,
      setVersion: version,
      cases: cases.length,
      metrics,
      config: evalConfig(settings, user),
      trigger,
    })
    .returning();
  return run!;
}

export function needsNewSet(run: EvalRunRow): boolean {
  const m = (run.metrics as Record<string, unknown>) || {};
  if (!m.grounded) return true;
  const stale = Number(m.stale ?? 0);
  const total = run.cases + stale;
  return total > 0 && stale / total >= STALE_REBUILD;
}

/**
 * Rolling freshness check: rebuilds the eval set when the current set is older than `SET_MAX_AGE_DAYS`
 * AND enough newly embedded documents have arrived since it was built.
 */
export async function needsRollingRefresh(
  db: Db,
  user: Pick<UserRow, "id">,
  run: Pick<EvalRunRow, "setVersion">,
  opts: { maxAgeDays?: number; minNewDocs?: number; nowMs?: number } = {},
): Promise<boolean> {
  const maxAgeDays = opts.maxAgeDays ?? SET_MAX_AGE_DAYS;
  const minNewDocs = opts.minNewDocs ?? NEW_DOCS_REFRESH_MIN;
  const nowMs = opts.nowMs ?? Date.now();
  const [setInfo] = await db
    .select({ latestAt: sql<string | null>`max(${evalCases.createdAt})` })
    .from(evalCases)
    .where(and(eq(evalCases.userId, user.id), eq(evalCases.setVersion, run.setVersion)));
  const setMs = pgMs(setInfo?.latestAt);
  if (setMs === null || nowMs - setMs < maxAgeDays * 86400_000) return false;
  const sinceIso = new Date(setMs).toISOString();
  const rows = (await db.execute(sql`
    SELECT count(*)::int AS n
    FROM documents
    WHERE machine_id IN (SELECT id FROM machines WHERE user_id = ${user.id}::uuid)
      AND embedding_status = 'ok'
      AND length(content) >= ${MIN_CHARS}
      AND synced_at > ${sinceIso}::timestamptz
  `)) as unknown as { n: number }[];
  return Number(rows[0]?.n ?? 0) >= minNewDocs;
}

export interface RetrievalTuning {
  kwWeight: number;
  semWeight: number;
  setVersion: number | null;
  baselineMrr: number | null;
  updatedAt: string;
  previous?: { kwWeight: number; semWeight: number; baselineMrr: number | null } | null;
  rolledBack?: boolean;
}

function clampWeight(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.round(Math.max(RETRIEVAL_WEIGHT_MIN, Math.min(RETRIEVAL_WEIGHT_MAX, v)) * 100) / 100;
}

export function autoTuneRetrievalEnabled(user: Pick<UserRow, "proactiveSettings">): boolean {
  const s =
    user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  return s.auto_tune_retrieval !== false;
}

export function resolveUserRetrievalTuning(user?: Pick<UserRow, "proactiveSettings"> | null): { kwWeight: number; semWeight: number } {
  const s =
    user?.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  if (s.auto_tune_retrieval === false) return { kwWeight: 1, semWeight: 1 };
  const rt = s.retrieval_tuning && typeof s.retrieval_tuning === "object" && !Array.isArray(s.retrieval_tuning)
    ? (s.retrieval_tuning as Record<string, unknown>)
    : null;
  if (!rt) return { kwWeight: 1, semWeight: 1 };
  return {
    kwWeight: clampWeight(Number(rt.kwWeight ?? 1)),
    semWeight: clampWeight(Number(rt.semWeight ?? 1)),
  };
}

export function describeRetrievalTuning(user?: Pick<UserRow, "proactiveSettings"> | null): {
  enabled: boolean;
  kwWeight: number;
  semWeight: number;
  setVersion: number | null;
  baselineMrr: number | null;
  updatedAt: string | null;
  rolledBack: boolean;
} {
  const s =
    user?.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  const enabled = s.auto_tune_retrieval !== false;
  const rt =
    s.retrieval_tuning && typeof s.retrieval_tuning === "object" && !Array.isArray(s.retrieval_tuning)
      ? (s.retrieval_tuning as Record<string, unknown>)
      : null;
  const effective = resolveUserRetrievalTuning(user);
  return {
    enabled,
    kwWeight: effective.kwWeight,
    semWeight: effective.semWeight,
    setVersion: typeof rt?.setVersion === "number" ? rt.setVersion : null,
    baselineMrr: typeof rt?.baselineMrr === "number" ? rt.baselineMrr : null,
    updatedAt: typeof rt?.updatedAt === "string" ? rt.updatedAt : null,
    rolledBack: Boolean(rt?.rolledBack),
  };
}

/**
 * Compute bounded, regression-safe RRF weight updates from an eval run:
 * - If regression is detected and a previous tuning snapshot exists, automatically roll back.
 * - Otherwise gently tilt kwWeight / semWeight (<= ±0.12 per run, clamped to [0.65, 1.45]) toward the
 *   stronger retrieval channel whenever keyword vs semantic MRR differs by >= 0.04 on >= 10 cases.
 */
export function computeRetrievalTuning(
  latestRun: EvalRunRow,
  prevTuning: RetrievalTuning | null,
  runs: EvalRunRow[],
  nowIso = new Date().toISOString(),
): { tuning: RetrievalTuning; changed: boolean; action: "rollback" | "tuned" | "unchanged" } {
  const curKw = clampWeight(prevTuning?.kwWeight ?? 1);
  const curSem = clampWeight(prevTuning?.semWeight ?? 1);
  const m = (latestRun.metrics && typeof latestRun.metrics === "object" ? latestRun.metrics : {}) as Record<string, unknown>;
  const hybridMrr = typeof (m.hybrid as Record<string, unknown> | undefined)?.mrr === "number" ? Number((m.hybrid as Record<string, unknown>).mrr) : null;
  const kwMrr = typeof (m.keyword as Record<string, unknown> | undefined)?.mrr === "number" ? Number((m.keyword as Record<string, unknown>).mrr) : null;
  const semMrr = typeof (m.semantic as Record<string, unknown> | undefined)?.mrr === "number" ? Number((m.semantic as Record<string, unknown>).mrr) : null;

  const reg = regression(runs);
  if (reg && prevTuning?.previous && !prevTuning.rolledBack) {
    return {
      tuning: {
        kwWeight: clampWeight(prevTuning.previous.kwWeight),
        semWeight: clampWeight(prevTuning.previous.semWeight),
        setVersion: latestRun.setVersion,
        baselineMrr: hybridMrr,
        updatedAt: nowIso,
        previous: null,
        rolledBack: true,
      },
      changed: true,
      action: "rollback",
    };
  }

  if (latestRun.cases < 10 || kwMrr === null || semMrr === null || Number(m.semantic_unavailable ?? 0) > latestRun.cases / 3) {
    return {
      tuning: prevTuning ?? {
        kwWeight: curKw,
        semWeight: curSem,
        setVersion: latestRun.setVersion,
        baselineMrr: hybridMrr,
        updatedAt: nowIso,
        previous: null,
      },
      changed: false,
      action: "unchanged",
    };
  }

  const diff = kwMrr - semMrr;
  if (Math.abs(diff) < 0.04) {
    return {
      tuning: prevTuning ?? {
        kwWeight: curKw,
        semWeight: curSem,
        setVersion: latestRun.setVersion,
        baselineMrr: hybridMrr,
        updatedAt: nowIso,
        previous: null,
      },
      changed: false,
      action: "unchanged",
    };
  }

  const delta = Math.min(RETRIEVAL_WEIGHT_STEP, Math.max(0.04, Math.abs(diff) * 0.4));
  const nextKw = clampWeight(diff > 0 ? curKw + delta : curKw - delta * 0.5);
  const nextSem = clampWeight(diff < 0 ? curSem + delta : curSem - delta * 0.5);
  if (nextKw === curKw && nextSem === curSem) {
    return {
      tuning: prevTuning ?? {
        kwWeight: curKw,
        semWeight: curSem,
        setVersion: latestRun.setVersion,
        baselineMrr: hybridMrr,
        updatedAt: nowIso,
        previous: null,
      },
      changed: false,
      action: "unchanged",
    };
  }
  return {
    tuning: {
      kwWeight: nextKw,
      semWeight: nextSem,
      setVersion: latestRun.setVersion,
      baselineMrr: hybridMrr,
      updatedAt: nowIso,
      previous: { kwWeight: curKw, semWeight: curSem, baselineMrr: prevTuning?.baselineMrr ?? hybridMrr },
      rolledBack: false,
    },
    changed: true,
    action: "tuned",
  };
}

export async function applyRetrievalTuning(
  db: Db,
  user: Pick<UserRow, "id" | "proactiveSettings">,
  latestRun: EvalRunRow,
  runs: EvalRunRow[],
): Promise<{ action: "disabled" | "rollback" | "tuned" | "unchanged"; kwWeight: number; semWeight: number }> {
  if (!autoTuneRetrievalEnabled(user)) {
    return { action: "disabled", kwWeight: 1, semWeight: 1 };
  }
  const [uRow] = await db.select({ proactiveSettings: users.proactiveSettings }).from(users).where(eq(users.id, user.id)).limit(1);
  const curSettings =
    uRow?.proactiveSettings && typeof uRow.proactiveSettings === "object" && !Array.isArray(uRow.proactiveSettings)
      ? { ...(uRow.proactiveSettings as Record<string, unknown>) }
      : {};
  const prevRaw =
    curSettings.retrieval_tuning && typeof curSettings.retrieval_tuning === "object" && !Array.isArray(curSettings.retrieval_tuning)
      ? (curSettings.retrieval_tuning as RetrievalTuning)
      : null;
  const res = computeRetrievalTuning(latestRun, prevRaw, runs);
  if (res.changed) {
    curSettings.retrieval_tuning = res.tuning;
    await db
      .update(users)
      .set({ proactiveSettings: withoutNul(curSettings), updatedAt: new Date().toISOString() })
      .where(eq(users.id, user.id));
  }
  return { action: res.action, kwWeight: res.tuning.kwWeight, semWeight: res.tuning.semWeight };
}

export function runOut(run: EvalRunRow) {
  return {
    id: run.id,
    set_version: run.setVersion,
    cases: run.cases,
    metrics: run.metrics || {},
    config: run.config || {},
    trigger: run.trigger,
    created_at: pgToIso(run.createdAt),
  };
}

export async function recentRuns(db: Db, user: Pick<UserRow, "id">, limit = 12): Promise<EvalRunRow[]> {
  return db
    .select()
    .from(evalRuns)
    .where(eq(evalRuns.userId, user.id))
    .orderBy(desc(evalRuns.createdAt))
    .limit(limit);
}

export function regression(runs: EvalRunRow[]): Record<string, unknown> | null {
  if (!runs.length) return null;
  const latest = runs[0]!;
  const earlier = runs.slice(1).filter((r) => r.setVersion === latest.setVersion);
  const metric = (run: EvalRunRow, key: string): number | null => {
    const m = (run.metrics as Record<string, unknown>) || {};
    if (key === "evidence_hit") return typeof m.evidence_hit === "number" ? m.evidence_hit : null;
    const h = m.hybrid && typeof m.hybrid === "object" ? (m.hybrid as Record<string, unknown>) : {};
    return typeof h[key] === "number" ? (h[key] as number) : null;
  };
  const checks: [string, (was: number, now: number) => boolean][] = [
    ["hit5", (was, now) => was - now >= REGRESSION],
    ["mrr", (was, now) => was > 0 && (was - now) / was >= MRR_REGRESSION],
    ["evidence_hit", (was, now) => was - now >= REGRESSION],
  ];
  for (const [key, fell] of checks) {
    const now = metric(latest, key);
    const vals = earlier.map((r) => metric(r, key)).filter((v): v is number => v !== null);
    const was = vals.length ? Math.max(...vals) : null;
    if (now !== null && was !== null && fell(was, now)) {
      return { metric: key, now, was, set_version: latest.setVersion };
    }
  }
  return null;
}

export interface GuidanceQualityMetrics {
  pitfall_cases: number;
  pitfall_hit_rate: number | null;
  skill_cases: number;
  skill_hit_rate: number | null;
  resonance_probes: number;
  empty_entity_rate: number | null;
  cross_domain_stubborn_rate: number | null;
  injection_used: number;
  injection_noise: number;
  injection_precision: number | null;
}

/** Extract only the symptom/trigger portion of a pitfall so the probe tests recall without leaking the fix. */
export function buildPitfallProbeQuery(content: string): string {
  const clean = (content || "").replace(/^【[^】]{1,60}】/, "").trim();
  const fixIdx = clean.search(/[；;。]\s*(?:解决|修复|处理|做法)[：:]/);
  const symptomPart = fixIdx > 8 ? clean.slice(0, fixIdx) : clean.slice(0, 120);
  return symptomPart.replace(/(?:现象|原因)[：:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
}

function projectFromTreePath(treePath: string | null | undefined): string | null {
  const parts = (treePath || "").replace(/^\/+|\/+$/g, "").split("/");
  return parts.length >= 3 && (parts[0] === "pitfall" || parts[0] === "project") ? parts[1]! : null;
}

/**
 * Offline evaluation of Mind Resonance & Guidance quality (zero LLM calls):
 * measures pitfall recall hit rate, published skill hit rate, empty-shell graph entity leak rate,
 * cross-domain stubborn rule leak rate, and 30-day causal injection precision from session reviews.
 */
export async function evaluateGuidanceQuality(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
): Promise<GuidanceQualityMetrics> {
  const [pitfallRows, skillRows] = await Promise.all([
    db
      .select({ id: userMemories.id, content: userMemories.content, treePath: userMemories.treePath })
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, user.id),
          eq(userMemories.status, "active"),
          eq(userMemories.isFolder, false),
          eq(userMemories.category, "pitfall"),
        ),
      )
      .orderBy(desc(userMemories.updatedAt))
      .limit(8),
    db
      .select({ slug: skills.slug, title: skills.title, description: skills.description, project: skills.project })
      .from(skills)
      .where(and(eq(skills.userId, user.id), eq(skills.status, "published")))
      .orderBy(desc(skills.updatedAt))
      .limit(8),
  ]);

  let pitfallHits = 0;
  let pitfallCases = 0;
  const probeSamples: { query: string; project: string | null }[] = [];
  for (const p of pitfallRows) {
    const q = buildPitfallProbeQuery(p.content);
    if (q.length < 6) continue;
    pitfallCases++;
    const proj = projectFromTreePath(p.treePath);
    if (probeSamples.length < 3) probeSamples.push({ query: q, project: proj });
    const g = await guidanceFor(db, user, null, proj, q, { settings, redis });
    if (g.pitfalls.some((hit) => hit.id === p.id)) pitfallHits++;
  }

  let skillHits = 0;
  let skillCases = 0;
  for (const s of skillRows) {
    const descHead = (s.description || "").split(/[。；;：:]/)[0] || s.title;
    const q = `${s.title} ${descHead}`.trim().slice(0, 140);
    if (q.length < 4) continue;
    skillCases++;
    if (probeSamples.length < 3) probeSamples.push({ query: q, project: s.project });
    const hits = await matchPublishedSkills(db, user, termsFor(null, q), s.project, 3, {
      query: q,
      settings,
      redis,
    });
    if (hits.some((h) => h.slug === s.slug)) skillHits++;
  }

  let totalEntities = 0;
  let emptyEntities = 0;
  let totalStubborn = 0;
  let crossDomainStubborn = 0;
  for (const probe of probeSamples) {
    const res = await senseResonance(db, redis, user, {
      query: probe.query,
      project: probe.project,
      action: "agent",
      settings,
    });
    for (const ent of res.entities ?? []) {
      totalEntities++;
      if (!isNonEmptyGraphEntity(ent)) emptyEntities++;
    }
    for (const st of res.stubborn_rules ?? []) {
      totalStubborn++;
      if (!isStubbornRuleRelevant(st.statement, { project: probe.project, scenario: res.scenario, query: probe.query })) {
        crossDomainStubborn++;
      }
    }
  }

  const sinceIso = new Date(Date.now() - 30 * 86400_000).toISOString();
  const revRows = await db
    .select({ result: sessionReviews.result })
    .from(sessionReviews)
    .where(and(eq(sessionReviews.userId, user.id), sql`${sessionReviews.reviewedAt} >= ${sinceIso}::timestamptz`))
    .limit(120);
  let injectionUsed = 0;
  let injectionNoise = 0;
  for (const r of revRows) {
    const resObj = r.result && typeof r.result === "object" ? (r.result as Record<string, unknown>) : null;
    const attr = resObj?.attribution && typeof resObj.attribution === "object" ? (resObj.attribution as Record<string, unknown>) : null;
    if (!attr || attr.mode !== "fine_grained") continue;
    injectionUsed += Number(attr.used_memories ?? 0) + Number(attr.used_skills ?? 0);
    injectionNoise += Number(attr.noise_memories ?? 0) + Number(attr.noise_skills ?? 0);
  }

  const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 10000 : null);
  return {
    pitfall_cases: pitfallCases,
    pitfall_hit_rate: rate(pitfallHits, pitfallCases),
    skill_cases: skillCases,
    skill_hit_rate: rate(skillHits, skillCases),
    resonance_probes: probeSamples.length,
    empty_entity_rate: rate(emptyEntities, totalEntities),
    cross_domain_stubborn_rate: rate(crossDomainStubborn, totalStubborn),
    injection_used: injectionUsed,
    injection_noise: injectionNoise,
    injection_precision: rate(injectionUsed, injectionUsed + injectionNoise),
  };
}

export async function evalSummary(db: Db, user: Pick<UserRow, "id">) {
  const runs = await recentRuns(db, user);
  const latest = runs[0] ?? null;
  const latestMs = pgMs(latest?.createdAt) ?? 0;
  return {
    set_version: await currentVersion(db, user),
    latest: latest ? runOut(latest) : null,
    stale: Boolean(latest && latestMs > 0 && Date.now() - latestMs > 10 * 86400_000),
    trend: [...runs].reverse().map((r) => {
      const m = (r.metrics as Record<string, unknown>) || {};
      const h = m.hybrid && typeof m.hybrid === "object" ? (m.hybrid as Record<string, unknown>) : {};
      const g = m.guidance && typeof m.guidance === "object" ? (m.guidance as Record<string, unknown>) : null;
      return {
        at: pgToIso(r.createdAt),
        set_version: r.setVersion,
        hit5: h.hit5 ?? null,
        mrr: h.mrr ?? null,
        evidence_hit: typeof m.evidence_hit === "number" ? m.evidence_hit : null,
        pitfall_hit_rate: typeof g?.pitfall_hit_rate === "number" ? g.pitfall_hit_rate : null,
        skill_hit_rate: typeof g?.skill_hit_rate === "number" ? g.skill_hit_rate : null,
        injection_precision: typeof g?.injection_precision === "number" ? g.injection_precision : null,
      };
    }),
    regression: regression(runs),
  };
}
