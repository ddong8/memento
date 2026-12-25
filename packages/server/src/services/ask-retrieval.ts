// Hybrid retrieval & Ebbinghaus core-memory recall for /api/ask (server/server/services/ask_retrieval.py).
import path from "node:path";

import { and, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { documents, documentSearch, projects, userMemories } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { pgMs, pgToIso } from "../pytime";
import { iterJsonObjects, parseConversationLine } from "./conversation-parser";
import {
  callEmbeddingServer,
  CHUNK_SIZE,
  chunkTexts,
  resolveUserEmbeddingSettings,
  semanticChunkHits,
  semanticDocumentHits,
  toVectorLiteral,
} from "./embedding";
import { keywordMatch, useFulltextIndex } from "./fulltext";
import { feedbackMultiplier } from "./guidance-service";
import { isJunkOrUuidTitle } from "./ingest-service";
import { isRerankConfigured, rerankPassages, resolveUserRerankSettings } from "./rerank";
import { queryTerms } from "./tokenize";
import { machineFilter, userMachineIds } from "./visibility";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export const RRF_K = 60;
export const TOP_K = 6;
export const CHARS_PER_DOC = 2000;
export const DEFAULT_SEARCH_MAX_TOKENS = 4000;
export const RETRIEVAL_WEIGHT_MIN = 0.65;
export const RETRIEVAL_WEIGHT_MAX = 1.45;
export const RECENCY_BOOST_MAX = 1.15;
export const RECENCY_BOOST_HALF_LIFE_DAYS = 30;
export const DURABLE_RULE_CATEGORIES = new Set(["iron_rule", "rule", "pitfall"]);
export const DEFAULT_MEMORY_DECAY_LAMBDA = 0.05;
export const DURABLE_RULE_DECAY_LAMBDA = 0.008;
export const DURABLE_RULE_DECAY_FLOOR = 0.45;
const FALLBACK_EXCERPT_LEAD = 300;

function clampRetrievalWeight(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.round(Math.max(RETRIEVAL_WEIGHT_MIN, Math.min(RETRIEVAL_WEIGHT_MAX, v)) * 100) / 100;
}

export function resolveUserRetrievalTuning(user?: Pick<UserRow, "proactiveSettings"> | null): { kwWeight: number; semWeight: number } {
  const s =
    user?.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
      ? (user.proactiveSettings as Record<string, unknown>)
      : {};
  if (s.auto_tune_retrieval === false) return { kwWeight: 1, semWeight: 1 };
  const rt =
    s.retrieval_tuning && typeof s.retrieval_tuning === "object" && !Array.isArray(s.retrieval_tuning)
      ? (s.retrieval_tuning as Record<string, unknown>)
      : null;
  if (!rt) return { kwWeight: 1, semWeight: 1 };
  return {
    kwWeight: clampRetrievalWeight(Number(rt.kwWeight ?? 1)),
    semWeight: clampRetrievalWeight(Number(rt.semWeight ?? 1)),
  };
}

/**
 * Resolve effective keyword & semantic RRF weights for a query.
 * Exact-token queries (CAS numbers, commit hashes, file names, domains) multiply the user's tuned
 * weights by [1.6, 0.7] so exact-match boost is preserved proportionally on top of weekly tuning.
 */
export function effectiveRrfWeights(
  q: string,
  weights?: { kwWeight?: number; semWeight?: number } | null,
): { exact: boolean; kwW: number; semW: number } {
  const exact = EXACT_TOKEN_RES.some((r) => r.test(q));
  const baseKw = typeof weights?.kwWeight === "number" && Number.isFinite(weights.kwWeight) ? weights.kwWeight : 1.0;
  const baseSem = typeof weights?.semWeight === "number" && Number.isFinite(weights.semWeight) ? weights.semWeight : 1.0;
  return exact ? { exact: true, kwW: 1.6 * baseKw, semW: 0.7 * baseSem } : { exact: false, kwW: baseKw, semW: baseSem };
}

const EXACT_TOKEN_RES = [
  /\b\d{2,7}-\d{2}-\d\b/,
  /\b[0-9a-f]{7,40}\b/,
  /\b[\w-]+\.(?:py|tsx?|jsx?|rs|go|ya?ml|json|md)\b/i,
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{2,})*\.(?:com|cn|net|org|io|dev|app|ai|cloud|edu|gov|local|internal)\b/i,
];

export interface DocCandidate {
  id: string;
  toolId: string;
  title: string | null;
  relativePath: string;
  category: string;
  content: string | null;
  syncedAt: string;
  sourceModifiedAt: string | null;
  fileSizeBytes: number;
}

export function documentHappenedAt(doc: { sourceModifiedAt?: string | null; syncedAt?: string | null }): string | null {
  return pgToIso(doc.sourceModifiedAt || doc.syncedAt || null);
}

export async function semanticDocRanks(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  q: string,
  mids: string[] | null,
  tool: string | null,
  category: string | null,
  days: number | null,
  want: number,
): Promise<{ order: string[]; snippets: Record<string, string>; similarities: Record<string, number> }> {
  try {
    const embeds = await callEmbeddingServer(settings, redis, [q], 30);
    if (!embeds || !embeds[0]) return { order: [], snippets: {}, similarities: {} };
    const hits = await semanticDocumentHits(db, embeds[0], want, { mids, tool, category, days });
    const texts = await chunkTexts(db, hits.map((h) => h.chunkId));
    const order = hits.map((h) => h.documentId);
    const snippets: Record<string, string> = {};
    const similarities: Record<string, number> = {};
    for (const h of hits) {
      snippets[h.documentId] = texts.get(h.chunkId) ?? "";
      similarities[h.documentId] = h.similarity;
    }
    return { order, snippets, similarities };
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-retrieval.semanticDocRanks", diagErr);
    return { order: [], snippets: {}, similarities: {} };
  }
}

/**
 * Gentle, bounded recency multiplier in [1.0, RECENCY_BOOST_MAX] for non-exact queries.
 * Fresh documents receive up to 1.15x and decay smoothly toward 1.0 (~1.075 at 30d, ~1.002 at 180d);
 * exact-token queries or docs without timestamps stay strictly at 1.0.
 */
export function recencyBoost(
  doc: { sourceModifiedAt?: string | null; syncedAt?: string | null },
  opts: { exact?: boolean; nowMs?: number } = {},
): number {
  if (opts.exact) return 1.0;
  const rawTs = doc.sourceModifiedAt || doc.syncedAt;
  if (!rawTs) return 1.0;
  const tsMs = pgMs(rawTs);
  if (tsMs === null || !Number.isFinite(tsMs)) return 1.0;
  const ageDays = Math.max(0, ((opts.nowMs ?? Date.now()) - tsMs) / 86_400_000);
  return 1.0 + (RECENCY_BOOST_MAX - 1.0) * Math.exp((-Math.LN2 * ageDays) / RECENCY_BOOST_HALF_LIFE_DAYS);
}

export function computeDocRrfScore(
  d: { id: string; title: string | null; relativePath: string; sourceModifiedAt?: string | null; syncedAt?: string | null },
  kwRank: ReadonlyMap<string, number>,
  semRank: ReadonlyMap<string, number>,
  opts: { exact: boolean; kwW: number; semW: number; qLower: string; nowMs?: number },
): number {
  let s = 0;
  const kr = kwRank.get(d.id);
  const sr = semRank.get(d.id);
  if (kr !== undefined) s += opts.kwW / (RRF_K + kr + 1);
  if (sr !== undefined) s += opts.semW / (RRF_K + sr + 1);
  if (kr !== undefined && sr !== undefined) s *= 1.3;
  if (opts.qLower && ((d.title ?? "").toLowerCase().includes(opts.qLower) || (d.relativePath ?? "").toLowerCase().includes(opts.qLower))) {
    s *= 1.2;
  }
  if (s > 0) {
    s *= recencyBoost(d, { exact: opts.exact, nowMs: opts.nowMs });
  }
  return s;
}

export function fuseRanks<
  T extends { id: string; title: string | null; relativePath: string; sourceModifiedAt?: string | null; syncedAt?: string | null },
>(
  docs: T[],
  kwIds: string[],
  semIds: string[],
  q: string,
  weights?: { kwWeight?: number; semWeight?: number; nowMs?: number } | null,
): T[] {
  const kwRank = new Map<string, number>(kwIds.map((id, i) => [id, i]));
  const semRank = new Map<string, number>(semIds.map((id, i) => [id, i]));
  const { exact, kwW, semW } = effectiveRrfWeights(q, weights);
  const qLower = q.toLowerCase().trim();
  const scoreOpts = { exact, kwW, semW, qLower, nowMs: weights?.nowMs };

  return [...docs].sort((a, b) => computeDocRrfScore(b, kwRank, semRank, scoreOpts) - computeDocRrfScore(a, kwRank, semRank, scoreOpts));
}

const CJK_CHAR_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** Conservative, zero-dependency token estimator for mixed CJK + ASCII/code passages. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (CJK_CHAR_RE.test(text[i]!)) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other * 0.3));
}

/** Trim `text` so its estimated token count fits within `maxTokens` without splitting mid-token arbitrarily. */
export function trimToTokenBudget(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;
  let acc = 0;
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    acc += CJK_CHAR_RE.test(text[i]!) ? 0.75 : 0.3;
    if (acc > maxTokens) break;
    end = i + 1;
  }
  if (end <= 0) return "";
  const slice = text.slice(0, end);
  // Prefer ending on a paragraph or line break near the tail if available
  const cut = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf("\n"), slice.lastIndexOf("。"), slice.lastIndexOf(". "));
  return (cut > Math.floor(end * 0.7) ? slice.slice(0, cut + 1) : slice).trimEnd();
}

/**
 * Build prioritized match terms for locating relevant excerpts: keeps dotted/hyphenated exact tokens
 * (domains, commit hashes, file names) ahead of tokenized words so `mem.ihasy.com` matches whole first.
 */
export function excerptTerms(q: string): string[] {
  const seen = new Set<string>();
  const rawTokens: string[] = [];
  for (const part of (q || "").trim().split(/\s+/)) {
    const clean = part.replace(/^[^a-zA-Z0-9\u4e00-\u9fff]+|[^a-zA-Z0-9\u4e00-\u9fff]+$/g, "").toLowerCase();
    if (clean.length >= 4 && /[.\-_:/]/.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      rawTokens.push(clean);
    }
  }
  for (const t of queryTerms(q)) {
    if (!seen.has(t)) {
      seen.add(t);
      rawTokens.push(t);
    }
  }
  return rawTokens.sort((a, b) => b.length - a.length);
}

/** Extract up to `maxChars` around the longest term present in `text`; null when no term is found. */
export function excerptAround(text: string, terms: string[], maxChars = CHUNK_SIZE, leadChars = FALLBACK_EXCERPT_LEAD): string | null {
  if (!text || !terms.length) return null;
  const low = text.toLowerCase();
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    if (!term) continue;
    const at = low.indexOf(term.toLowerCase());
    if (at >= 0) {
      const start = Math.max(0, at - leadChars);
      return text.slice(start, start + maxChars);
    }
  }
  return null;
}

/** Detect broken mid-line JSONL fragments (e.g. `nt":"claude-vscode","cwd":...`) so raw logs never leak into snippets. */
export function looksLikeRawJsonlFragment(text: string): boolean {
  const s = (text || "").trim();
  if (!s) return false;
  if (s.startsWith('{"') || s.startsWith('{"timestamp"') || s.startsWith('{"type"') || s.startsWith('{"ordinal"')) return true;
  return /"(?:sessionId|parentUuid|tool_use_id|claude-vscode|cwd|messageId)"\s*:/.test(s);
}

/** Trim a mid-file JSONL window to complete lines so `cleanConversationExcerpt` can parse whole JSON objects cleanly. */
function cleanJsonlWindow(raw: string, toolId?: string | null): string {
  const firstNl = raw.indexOf("\n");
  const lastNl = raw.lastIndexOf("\n");
  const aligned = firstNl >= 0 && lastNl > firstNl ? raw.slice(firstNl + 1, lastNl) : raw;
  const cleaned = cleanConversationExcerpt(aligned, toolId) || cleanConversationExcerpt(raw, toolId);
  if (cleaned) return cleaned;
  return looksLikeRawJsonlFragment(raw) ? "" : raw;
}
export interface PassageCandidate {
  documentId: string;
  chunkIndex: number;
  text: string;
  similarity: number | null;
  keywordMatch: boolean;
  priorScore: number;
}

/**
 * Fetch full matching passages for keyword-hit documents without pulling full multi-MB `documents.content` into Node:
 * 1) Matching chunks from `document_embeddings` (full chunk_text, up to `maxChunksPerDoc` per doc).
 * 2) For conversation docs with no chunk hits, matching substantive rows in `conversation_messages`.
 * 3) `excerptAround` on the already-fetched 4000-char prefix `d.content`.
 * 4) For remaining large docs (`fileSizeBytes > 4000`), a batched Postgres-side `substr` around the matched term.
 */
export async function keywordPassagesForDocs(
  db: Db,
  docs: DocCandidate[],
  q: string,
  maxChunksPerDoc = 2,
): Promise<Map<string, { chunkIndex: number; text: string }[]>> {
  const out = new Map<string, { chunkIndex: number; text: string }[]>();
  const terms = excerptTerms(q).slice(0, 12);
  if (!docs.length || !terms.length) return out;

  const docIds = docs.map((d) => d.id);
  const docIdsLit = `{${docIds.join(",")}}`;
  const hitExpr = sql.join(
    terms.map((t) => sql`(CASE WHEN strpos(lc, ${t}) > 0 THEN ${t.length * t.length}::int ELSE 0 END)`),
    sql` + `,
  );

  // 1) Full matching chunks from document_embeddings (single-pass lower() + stable ANY(uuid[]) plan)
  const chunkRows = (await db.execute(sql`
    SELECT document_id, chunk_index, chunk_text FROM (
      SELECT document_id, chunk_index, chunk_text,
             row_number() OVER (PARTITION BY document_id ORDER BY hits DESC, chunk_index ASC) AS rn
      FROM (
        SELECT document_id, chunk_index, chunk_text, (${hitExpr}) AS hits
        FROM (
          SELECT document_id, chunk_index, chunk_text, lower(chunk_text) AS lc
          FROM document_embeddings
          WHERE document_id = ANY(${docIdsLit}::uuid[])
          OFFSET 0
        ) base
      ) scored
      WHERE hits > 0
    ) ranked
    WHERE rn <= ${maxChunksPerDoc}
    ORDER BY document_id, chunk_index ASC
  `)) as unknown as { document_id: string; chunk_index: number; chunk_text: string }[];

  for (const r of chunkRows) {
    const id = String(r.document_id);
    const list = out.get(id) ?? [];
    if (r.chunk_text?.trim()) list.push({ chunkIndex: Number(r.chunk_index ?? 0), text: r.chunk_text.trim() });
    out.set(id, list);
  }

  // 2) Unembedded / non-chunk-matched conversation docs: check conversation_messages directly
  const missingConv = docs.filter((d) => !out.has(d.id) && d.category === "conversation");
  if (missingConv.length) {
    const missingConvLit = `{${missingConv.map((d) => d.id).join(",")}}`;
    const msgHitExpr = sql.join(
      terms.map((t) => sql`(CASE WHEN strpos(lc, ${t}) > 0 THEN ${t.length * t.length}::int ELSE 0 END)`),
      sql` + `,
    );
    const msgRows = (await db.execute(sql`
      SELECT document_id, line_number, role, content FROM (
        SELECT document_id, line_number, role, content,
               row_number() OVER (PARTITION BY document_id ORDER BY hits DESC, line_number ASC) AS rn
        FROM (
          SELECT document_id, line_number, role, content, (${msgHitExpr}) AS hits
          FROM (
            SELECT document_id, line_number, role, content, lower(content) AS lc
            FROM conversation_messages
            WHERE document_id = ANY(${missingConvLit}::uuid[])
              AND role IN ('user', 'assistant')
              AND content NOT LIKE '[Result]%'
              AND content NOT LIKE '[Tool:%'
              AND content NOT LIKE '{"tool_use_id"%'
            OFFSET 0
          ) base
        ) scored
        WHERE hits > 0
      ) ranked
      WHERE rn <= 3
      ORDER BY document_id, line_number ASC
    `)) as unknown as { document_id: string; line_number: number; role: string; content: string }[];

    const byConv = new Map<string, string[]>();
    for (const r of msgRows) {
      const id = String(r.document_id);
      const list = byConv.get(id) ?? [];
      const body = (r.content || "").trim();
      if (body) list.push(`${r.role === "user" ? "用户" : "助手"}: ${body}`);
      byConv.set(id, list);
    }
    for (const [id, lines] of byConv.entries()) {
      const joined = lines.join("\n\n");
      const text = joined.length <= CHUNK_SIZE ? joined : (excerptAround(joined, terms, CHUNK_SIZE) ?? joined.slice(0, CHUNK_SIZE));
      if (text) out.set(id, [{ chunkIndex: 0, text }]);
    }
  }

  // 3) Check already-fetched 4000-char prefix `d.content`
  const needDbWindow: DocCandidate[] = [];
  for (const d of docs) {
    if (out.has(d.id)) continue;
    const hit = excerptAround(d.content ?? "", terms, CHUNK_SIZE);
    if (hit) {
      const cleaned = d.category === "conversation" ? cleanJsonlWindow(hit, d.toolId) : hit;
      if (cleaned) out.set(d.id, [{ chunkIndex: 0, text: cleaned.slice(0, CHUNK_SIZE) }]);
    } else if ((d.fileSizeBytes ?? 0) > 4000 || (d.content?.length ?? 0) >= 4000) {
      needDbWindow.push(d);
    }
  }

  // 4) Targeted Postgres-side window extraction for matches past char 4000 (never pulls full content into Node)
  if (needDbWindow.length) {
    const needDbWindowLit = `{${needDbWindow.map((d) => d.id).join(",")}}`;
    const posExpr =
      terms.length === 1
        ? sql`strpos(lc, ${terms[0]!})`
        : sql`coalesce(${sql.join(
            terms.map((t) => sql`NULLIF(strpos(lc, ${t}), 0)`),
            sql`, `,
          )}, 0)`;
    const windowSize = CHUNK_SIZE + 800;
    const winRows = (await db.execute(sql`
      SELECT id,
             CASE WHEN pos > 0 THEN substr(content, GREATEST(1, pos - ${FALLBACK_EXCERPT_LEAD + 200}), ${windowSize}) ELSE NULL END AS excerpt
      FROM (
        SELECT id, content, (${posExpr}) AS pos
        FROM (
          SELECT id, content, lower(coalesce(content, '')) AS lc
          FROM documents
          WHERE id = ANY(${needDbWindowLit}::uuid[])
          OFFSET 0
        ) base
      ) sub
      WHERE pos > 0
    `)) as unknown as { id: string; excerpt: string | null }[];
    const docById = new Map(needDbWindow.map((d) => [d.id, d]));
    for (const r of winRows) {
      if (!r.excerpt) continue;
      const d = docById.get(String(r.id));
      const cleaned = d?.category === "conversation" ? cleanJsonlWindow(r.excerpt, d.toolId) : r.excerpt;
      if (cleaned) out.set(String(r.id), [{ chunkIndex: 0, text: cleaned.slice(0, CHUNK_SIZE) }]);
    }
  }

  return out;
}

export interface AssembledMemoryHit {
  doc: DocCandidate;
  snippet: string;
  passages: { chunkIndex: number; text: string }[];
  similarity: number | null;
  rerankScore: number | null;
}

function passageFingerprint(text: string): string {
  const norm = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (norm.length <= 360) return norm;
  return `${norm.length}:${norm.slice(0, 200)}::${norm.slice(-160)}`;
}

/**
 * Assemble ranked passages into distinct document results under a strict total token budget.
 * Keeps full chunks (no 400-char slicing), allows up to `maxPassagesPerDoc` high-ranking chunks
 * from the same document (ordered by `chunkIndex`), deduplicates identical cross-device copies
 * so multi-machine clones do not exhaust the budget, and trims only if a new document fits partially.
 */
export function assemblePassagesWithinBudget(
  passages: (PassageCandidate & { rerankScore?: number | null })[],
  docsById: Map<string, DocCandidate>,
  opts: { limit: number; maxTokens?: number; maxPassagesPerDoc?: number; queryTerms?: string[] },
): { items: AssembledMemoryHit[]; estimatedTokens: number } {
  const limit = Math.max(1, opts.limit);
  const maxTokens = Math.max(200, opts.maxTokens ?? DEFAULT_SEARCH_MAX_TOKENS);
  const maxPassagesPerDoc = Math.max(1, opts.maxPassagesPerDoc ?? 2);
  const minPartialTokens = 250;

  type Bucket = {
    doc: DocCandidate;
    passages: { chunkIndex: number; text: string }[];
    seenChunkIdx: Set<number>;
    bestSim: number | null;
    bestRerank: number | null;
  };

  const buckets = new Map<string, Bucket>();
  const docOrder: string[] = [];
  const globalSeenFingerprints = new Set<string>();
  let usedTokens = 0;

  for (const p of passages) {
    const doc = docsById.get(p.documentId);
    if (!doc) continue;
    const text = p.text.trim();
    if (!text) continue;

    const existing = buckets.get(doc.id);
    if (!existing && docOrder.length >= limit) continue;
    if (existing) {
      if (existing.passages.length >= maxPassagesPerDoc) continue;
      if (existing.seenChunkIdx.has(p.chunkIndex)) continue;
    }

    // Cross-device dedup: skip identical passage text synced from another machine
    const fp = passageFingerprint(text);
    if (globalSeenFingerprints.has(fp)) continue;

    const tok = estimateTokens(text);
    const remaining = maxTokens - usedTokens;
    let finalText = text;
    let finalTok = tok;

    if (usedTokens === 0) {
      // Always include the top-1 passage, trimming only if it alone exceeds maxTokens
      if (tok > maxTokens) {
        finalText = trimToTokenBudget(text, maxTokens);
        finalTok = estimateTokens(finalText);
      }
    } else if (tok > remaining) {
      if (!existing && remaining >= minPartialTokens) {
        const centered =
          opts.queryTerms?.length ? (excerptAround(text, opts.queryTerms, Math.floor(remaining * 2.2), 180) ?? text) : text;
        finalText = trimToTokenBudget(centered, remaining);
        finalTok = estimateTokens(finalText);
        if (!finalText) continue;
      } else {
        if (remaining < minPartialTokens && docOrder.length > 0) break;
        continue;
      }
    }

    if (!existing) {
      const b: Bucket = {
        doc,
        passages: [{ chunkIndex: p.chunkIndex, text: finalText }],
        seenChunkIdx: new Set([p.chunkIndex]),
        bestSim: p.similarity,
        bestRerank: p.rerankScore ?? null,
      };
      buckets.set(doc.id, b);
      docOrder.push(doc.id);
    } else {
      existing.passages.push({ chunkIndex: p.chunkIndex, text: finalText });
      existing.seenChunkIdx.add(p.chunkIndex);
      if (p.similarity !== null && (existing.bestSim === null || p.similarity > existing.bestSim)) {
        existing.bestSim = p.similarity;
      }
      if (p.rerankScore != null && (existing.bestRerank === null || p.rerankScore > existing.bestRerank)) {
        existing.bestRerank = p.rerankScore;
      }
    }
    globalSeenFingerprints.add(fp);
    usedTokens += finalTok;
  }

  const items: AssembledMemoryHit[] = docOrder.map((id) => {
    const b = buckets.get(id)!;
    const ordered = [...b.passages].sort((a, c) => a.chunkIndex - c.chunkIndex);
    return {
      doc: b.doc,
      passages: ordered,
      snippet: ordered.map((x) => x.text).join("\n\n...\n\n"),
      similarity: b.bestSim,
      rerankScore: b.bestRerank,
    };
  });

  return { items, estimatedTokens: usedTokens };
}

export interface MemorySearchOutput {
  results: AssembledMemoryHit[];
  allDocIds: string[];
  kwOrder: string[];
  semOrder: string[];
  semanticUsed: boolean;
  rerankUsed: boolean;
  rerankDegraded: boolean;
  tokenBudget: number;
  estimatedTokens: number;
}

/**
 * Unified hybrid memory retrieval (keyword + multi-chunk semantic + optional rerank + full-passage token budget).
 * Powers `/api/memory/semantic` (MCP `memory_search`), `/api/ask` (`retrieveDocuments`), and nightly `eval-service`.
 */
export async function retrieveMemoryPassages(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  q: string,
  opts: {
    limit?: number;
    tool?: string | null;
    days?: number | null;
    maxTokens?: number;
    maxPassagesPerDoc?: number;
    allowRerank?: boolean;
  } = {},
): Promise<MemorySearchOutput> {
  const embSettings = resolveUserEmbeddingSettings(settings, user);
  const rrSettings = resolveUserRerankSettings(embSettings, user);
  const limit = Math.max(1, opts.limit ?? 5);
  const maxTokens = Math.max(200, opts.maxTokens ?? DEFAULT_SEARCH_MAX_TOKENS);
  const maxPassagesPerDoc = opts.maxPassagesPerDoc ?? 2;
  const rerankPoolCap = rrSettings.rerankCandidates;
  const shouldRerank = opts.allowRerank !== false && isRerankConfigured(rrSettings);
  // Keep RRF fusion window tight (matches hybridRank's top-K) so rank #15-#30 dual-channel noise never
  // leaps over rank #1 single-channel hits via the 1.3x synergy bonus; only widen candidate fetch for rerank.
  const rankWindow = Math.max(limit, 10);
  const candidateDocLimit = shouldRerank ? Math.min(30, Math.max(rankWindow * 2, 20)) : rankWindow;

  const mids = await userMachineIds(db, user, settings);
  const terms = queryTerms(q);
  const term = `%${q}%`;
  const happenedExpr = sql`coalesce(${documents.sourceModifiedAt}, ${documents.syncedAt})`;

  const baseConds: SQL[] = [];
  if (opts.tool) baseConds.push(eq(documents.toolId, opts.tool));
  if (opts.days) {
    const cutoff = new Date(Date.now() - opts.days * 86400_000).toISOString();
    baseConds.push(sql`${happenedExpr} >= ${cutoff}::timestamptz`);
  }
  const mf = machineFilter(mids, documents.machineId);
  if (mf) baseConds.push(mf);

  const fetchKw = async (): Promise<DocCandidate[]> => {
    return db.transaction(async (tx) => {
      const conds: SQL[] = [ilike(documents.title, term), ilike(documents.relativePath, term)];
      let orderCols: SQL[] = [sql`${happenedExpr} DESC`];
      if (terms.length) {
        await useFulltextIndex(tx as unknown as Db);
        const { tsquery, rankExpr } = await keywordMatch(tx as unknown as Db, terms);
        conds.push(sql`${documents.id} IN (SELECT document_id FROM document_search WHERE content_tsv @@ to_tsquery('simple', ${tsquery}))`);
        orderCols = [sql`${rankExpr} DESC`, sql`${happenedExpr} DESC`];
      }
      return tx
        .select({
          id: documents.id,
          toolId: documents.toolId,
          title: documents.title,
          relativePath: documents.relativePath,
          category: documents.category,
          content: sql<string | null>`left(${documents.content}, 4000)`,
          syncedAt: documents.syncedAt,
          sourceModifiedAt: documents.sourceModifiedAt,
          fileSizeBytes: documents.fileSizeBytes,
        })
        .from(documents)
        .leftJoin(documentSearch, eq(documentSearch.documentId, documents.id))
        .where(and(...baseConds, or(...conds)!))
        .orderBy(...orderCols)
        .limit(candidateDocLimit);
    });
  };

  const fetchSemChunks = async () => {
    try {
      const embeds = await callEmbeddingServer(embSettings, redis, [q], 30);
      if (!embeds || !embeds[0]) {
        return {
          chunks: [] as { documentId: string; chunkId: string; chunkIndex: number; similarity: number }[],
          docHits: [] as { documentId: string; chunkId: string; similarity: number }[],
          texts: new Map<string, string>(),
        };
      }
      const { chunks, docHits } = await semanticChunkHits(db, embeds[0], rerankPoolCap, {
        mids,
        tool: opts.tool ?? null,
        days: opts.days ?? null,
        maxPerDoc: 3,
        docWant: candidateDocLimit,
      });
      const chunkIds = [...new Set([...chunks.map((c) => c.chunkId), ...docHits.map((d) => d.chunkId)])];
      const texts = await chunkTexts(db, chunkIds);
      return { chunks, docHits, texts };
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-retrieval.retrieveMemoryPassages.fetchSemChunks", diagErr);
      return {
        chunks: [] as { documentId: string; chunkId: string; chunkIndex: number; similarity: number }[],
        docHits: [] as { documentId: string; chunkId: string; similarity: number }[],
        texts: new Map<string, string>(),
      };
    }
  };

  const [semRes, kwDocs] = await Promise.all([fetchSemChunks(), fetchKw()]);

  // Preserve exact doc-level semantic ranking (from rankChunkPool) alongside multi-chunk passages
  const semOrder = semRes.docHits.map((d) => d.documentId);
  const semSimByDoc = new Map<string, number>();
  const semChunksByDoc = new Map<string, { chunkIndex: number; text: string; similarity: number }[]>();
  for (const d of semRes.docHits) {
    semSimByDoc.set(d.documentId, d.similarity);
  }
  for (const ch of semRes.chunks) {
    const prevSim = semSimByDoc.get(ch.documentId);
    if (prevSim === undefined || ch.similarity > prevSim) semSimByDoc.set(ch.documentId, ch.similarity);
    const text = (semRes.texts.get(ch.chunkId) ?? "").trim();
    if (text) {
      const list = semChunksByDoc.get(ch.documentId) ?? [];
      list.push({ chunkIndex: ch.chunkIndex, text, similarity: ch.similarity });
      semChunksByDoc.set(ch.documentId, list);
    }
  }
  // Ensure every doc in docHits has at least its best semantic chunk in semChunksByDoc
  for (const d of semRes.docHits) {
    if (!semChunksByDoc.has(d.documentId)) {
      const text = (semRes.texts.get(d.chunkId) ?? "").trim();
      if (text) semChunksByDoc.set(d.documentId, [{ chunkIndex: 0, text, similarity: d.similarity }]);
    }
  }

  const kwOrder = kwDocs.map((d) => d.id);
  const kwSet = new Set(kwOrder);
  let allDocs: DocCandidate[] = [...kwDocs];
  const docIdPool = new Set<string>([...semOrder, ...semChunksByDoc.keys()]);
  const missingDocIds = [...docIdPool].filter((id) => !kwSet.has(id));
  if (missingDocIds.length) {
    const extraConds: SQL[] = [inArray(documents.id, missingDocIds)];
    if (mf) extraConds.push(mf);
    const extra = await db
      .select({
        id: documents.id,
        toolId: documents.toolId,
        title: documents.title,
        relativePath: documents.relativePath,
        category: documents.category,
        content: sql<string | null>`left(${documents.content}, 4000)`,
        syncedAt: documents.syncedAt,
        sourceModifiedAt: documents.sourceModifiedAt,
        fileSizeBytes: documents.fileSizeBytes,
      })
      .from(documents)
      .where(and(...extraConds));
    allDocs = [...allDocs, ...extra];
  }

  // Only fuse within `rankWindow` for primary ranking so deep tail candidates don't inflate 1.3x synergy
  const tuningWeights = resolveUserRetrievalTuning(user);
  const rankNowMs = Date.now();
  const kwTop = kwOrder.slice(0, rankWindow);
  const semTop = semOrder.slice(0, rankWindow);
  const fusedDocs = fuseRanks(allDocs, kwTop, semTop, q, { ...tuningWeights, nowMs: rankNowMs });
  const docsById = new Map(fusedDocs.map((d) => [d.id, d]));

  // Compute exact same document-level RRF score so passage priors preserve tuned dual-channel, exact-token & recency ranking
  const kwRank = new Map(kwTop.map((id, i) => [id, i]));
  const semRank = new Map(semTop.map((id, i) => [id, i]));
  const { exact, kwW, semW } = effectiveRrfWeights(q, tuningWeights);
  const qLower = q.toLowerCase().trim();
  const docRrfScore = (d: DocCandidate): number =>
    computeDocRrfScore(d, kwRank, semRank, { exact, kwW, semW, qLower, nowMs: rankNowMs });

  // Fetch keyword-matched full passages for top keyword-matched docs (and any docs needing fallback)
  const kwDocsInTop = fusedDocs.filter((d) => kwSet.has(d.id)).slice(0, candidateDocLimit);
  const kwPassages = await keywordPassagesForDocs(db, kwDocsInTop, q, 2);

  // Build deduplicated candidate passage pool (capped at rerankCandidates, default 40)
  const candidates: PassageCandidate[] = [];
  const exTerms = excerptTerms(q);
  for (const doc of fusedDocs) {
    const baseScore = docRrfScore(doc);
    const perDoc: { chunkIndex: number; text: string; similarity: number | null; keywordMatch: boolean }[] = [];
    const seenIdx = new Set<number>();

    const kwList = kwPassages.get(doc.id) ?? [];
    const semList = semChunksByDoc.get(doc.id) ?? [];
    const semByIdx = new Map(semList.map((c) => [c.chunkIndex, c.similarity]));

    const pushKw = () => {
      for (const kp of kwList) {
        if (seenIdx.has(kp.chunkIndex)) continue;
        seenIdx.add(kp.chunkIndex);
        perDoc.push({
          chunkIndex: kp.chunkIndex,
          text: kp.text,
          similarity: semByIdx.get(kp.chunkIndex) ?? semSimByDoc.get(doc.id) ?? null,
          keywordMatch: true,
        });
      }
    };
    const pushSem = () => {
      for (const sp of semList) {
        if (seenIdx.has(sp.chunkIndex)) continue;
        seenIdx.add(sp.chunkIndex);
        perDoc.push({
          chunkIndex: sp.chunkIndex,
          text: sp.text,
          similarity: sp.similarity,
          keywordMatch: false,
        });
      }
    };

    // Exact-token queries (commit hashes, domains, filenames) prioritize keyword-matched chunks;
    // natural-language queries prioritize highest-similarity semantic chunks so TOC/intro chunks don't shadow answers.
    if (exact || !semList.length) {
      pushKw();
      pushSem();
    } else {
      pushSem();
      pushKw();
    }
    if (!perDoc.length) {
      const rawPrefix = (doc.content ?? "").trim();
      const cleaned =
        doc.category === "conversation"
          ? cleanJsonlWindow(rawPrefix.slice(0, 3000), doc.toolId)
          : rawPrefix.slice(0, CHUNK_SIZE);
      const fallbackText = cleaned.trim() || doc.title || doc.relativePath;
      if (fallbackText) {
        perDoc.push({
          chunkIndex: 0,
          text: fallbackText.slice(0, CHUNK_SIZE),
          similarity: semSimByDoc.get(doc.id) ?? null,
          keywordMatch: kwSet.has(doc.id),
        });
      }
    }

    // Calibrated to RRF_K = 60 (~1.6% step per rank): 0.96 keeps rank #1's 2nd chunk competitive
    // right behind rank #2-#3's primary chunk instead of dropping below rank #10.
    perDoc.slice(0, 3).forEach((p, idx) => {
      const decay = idx === 0 ? 1.0 : idx === 1 ? 0.96 : 0.9;
      candidates.push({
        documentId: doc.id,
        chunkIndex: p.chunkIndex,
        text: p.text,
        similarity: p.similarity,
        keywordMatch: p.keywordMatch,
        priorScore: baseScore * decay,
      });
    });
  }

  candidates.sort((a, b) => b.priorScore - a.priorScore);
  // Deduplicate identical passage text across synced device clones before capping the rerank pool
  const seenCandidateFp = new Set<string>();
  const uniqueCandidates: PassageCandidate[] = [];
  for (const c of candidates) {
    const fp = passageFingerprint(c.text);
    if (seenCandidateFp.has(fp)) continue;
    seenCandidateFp.add(fp);
    uniqueCandidates.push(c);
  }
  const pool = uniqueCandidates.slice(0, Math.max(rerankPoolCap, limit * 2));

  // Optional cross-encoder reranking (default OFF; graceful fallback on timeout / 429 / error)
  let orderedPassages: (PassageCandidate & { rerankScore?: number | null })[] = pool;
  let rerankUsed = false;
  let rerankDegraded = false;
  if (shouldRerank && pool.length > 1) {
    const rr = await rerankPassages(rrSettings, q, pool, { maxCandidates: rerankPoolCap });
    rerankUsed = rr.used;
    rerankDegraded = rr.degraded;
    if (rr.used) {
      orderedPassages = rr.items.map((item) => ({
        ...item,
        rerankScore: rr.scores.get(item) ?? null,
      }));
    }
  }

  // Derive document-level ranking: preserve exact fusedDocs order when reranker is off, or reflect reranker when active
  const allDocIds: string[] = [];
  const docSeen = new Set<string>();
  if (rerankUsed) {
    for (const p of orderedPassages) {
      if (!docSeen.has(p.documentId)) {
        docSeen.add(p.documentId);
        allDocIds.push(p.documentId);
      }
    }
  }
  for (const d of fusedDocs) {
    if (!docSeen.has(d.id)) {
      docSeen.add(d.id);
      allDocIds.push(d.id);
    }
  }

  const assembled = assemblePassagesWithinBudget(orderedPassages, docsById, {
    limit,
    maxTokens,
    maxPassagesPerDoc,
    queryTerms: exTerms,
  });

  return {
    results: assembled.items,
    allDocIds,
    kwOrder: kwTop,
    semOrder: semTop,
    semanticUsed: semOrder.length > 0,
    rerankUsed,
    rerankDegraded,
    tokenBudget: maxTokens,
    estimatedTokens: assembled.estimatedTokens,
  };
}

export function cleanConversationExcerpt(text: string, toolId?: string | null): string {
  if (!text) return "";
  const cleanedParts: string[] = [];
  if (text.includes("{") && text.includes("}")) {
    for (const rawObjStr of iterJsonObjects(text)) {
      const s = rawObjStr.trim();
      if (!s) continue;
      let norm = parseConversationLine(s, toolId || "antigravity");
      if (!norm && toolId !== "codex") norm = parseConversationLine(s, "codex");
      if (!norm && toolId !== "claude_code") norm = parseConversationLine(s, "claude_code");
      if (norm && (norm.role === "user" || norm.role === "assistant")) {
        const label = norm.role === "user" ? "用户" : "助手";
        const body = norm.content
          .trim()
          .replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g, "$1")
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
          .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
          .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, "")
          .trim();
        if (body && body !== "[Request interrupted by user]") cleanedParts.push(`${label}: ${body}`);
      } else if (norm && norm.role === "tool" && norm.toolName) {
        cleanedParts.push(`[调用工具: ${norm.toolName}]`);
      }
    }
  }
  if (cleanedParts.length) return cleanedParts.join("\n\n");
  const plain = text
    .trim()
    .replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g, "用户: $1")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, "")
    .trim();
  if (plain.startsWith("{") || plain.startsWith('{"timestamp"') || plain.startsWith('{"type"') || plain.startsWith('{"ordinal"')) return "";
  return plain;
}

export async function retrieveDocuments(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  q: string,
  tool: string | null = null,
  days: number | null = null,
) {
  const retrieved = await retrieveMemoryPassages(db, settings, redis, user, q, {
    limit: TOP_K,
    tool,
    days,
    maxTokens: DEFAULT_SEARCH_MAX_TOKENS,
  });
  const topHits = retrieved.results.slice(0, TOP_K);
  const preCleaned = new Map<string, string>();
  const initialTitles = new Map<string, string>();
  const needMsgConvIds: string[] = [];
  for (const h of topHits) {
    const d = h.doc;
    const title = d.title || d.relativePath.split("/").pop() || "";
    initialTitles.set(d.id, title);
    if (d.category === "conversation") {
      const cleaned = h.snippet ? (cleanConversationExcerpt(h.snippet, d.toolId) || h.snippet) : "";
      preCleaned.set(d.id, cleaned);
      if (!cleaned.trim() || isJunkOrUuidTitle(title)) {
        needMsgConvIds.push(d.id);
      }
    }
  }
  const cachedMsgs = new Map<string, [string, string][]>();
  if (needMsgConvIds.length) {
    try {
      const convIdsLit = `{${needMsgConvIds.join(",")}}`;
      const rows = (await db.execute(sql`
        SELECT sub.document_id, sub.role, sub.content
        FROM unnest(${convIdsLit}::uuid[]) AS d(id)
        CROSS JOIN LATERAL (
          SELECT document_id, role, left(content, 300) AS content, line_number
          FROM conversation_messages
          WHERE document_id = d.id
            AND role IN ('user', 'assistant')
          ORDER BY line_number ASC
          LIMIT 4
        ) sub
        ORDER BY sub.document_id, sub.line_number
      `)) as unknown as { document_id: string; role: string; content: string }[];
      for (const r of rows) {
        const docId = String(r.document_id);
        const list = cachedMsgs.get(docId) ?? [];
        if (list.length < 4 && r.content?.trim()) list.push([r.role, r.content.trim()]);
        cachedMsgs.set(docId, list);
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-retrieval.retrieveDocuments.L1051", diagErr);
    }
  }

  return topHits.map(({ doc: d, snippet }) => {
    let cleanText = "";
    if (d.category === "conversation") {
      cleanText = preCleaned.get(d.id) ?? "";
      if (!cleanText && cachedMsgs.get(d.id)?.length) {
        cleanText = cachedMsgs
          .get(d.id)!
          .map(([r, c]) => `${r === "user" ? "用户" : "助手"}: ${c}`)
          .join("\n\n");
      }
      if (!cleanText && d.content) cleanText = cleanConversationExcerpt(d.content.slice(0, 3000), d.toolId);
    } else {
      cleanText = (snippet || (d.content ?? "").slice(0, CHARS_PER_DOC))
        .replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g, "$1")
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "");
    }
    if (!cleanText) cleanText = "(无文字摘要)";
    let displayTitle = initialTitles.get(d.id) ?? (d.title || d.relativePath.split("/").pop() || "");
    if (isJunkOrUuidTitle(displayTitle)) {
      const msgs = cachedMsgs.get(d.id) ?? [];
      for (const [r, c] of msgs) {
        if (r === "user" && c) {
          const cand = c.split("\n")[0]!.slice(0, 50).trim();
          if (!isJunkOrUuidTitle(cand)) {
            displayTitle = cand;
            break;
          }
        }
      }
    }
    return {
      id: d.id,
      title: displayTitle,
      relative_path: d.relativePath,
      tool_id: d.toolId,
      category: d.category,
      synced_at: pgToIso(d.syncedAt),
      happened_at: documentHappenedAt(d),
      excerpt: cleanText,
    };
  });
}

export function computeEbbinghausMemoryScore(
  cosineSim: number,
  lastRecalledAt: string | null,
  recallCount: number,
  createdAt: string | null = null,
  lambdaDecay?: number,
  nowMs = Date.now(),
  opts?: { category?: string | null; decayFloor?: number },
): number {
  const sim = Math.max(0.0, cosineSim);
  const ref = lastRecalledAt || createdAt;
  let deltaDays = 0;
  if (ref) {
    const t = pgMs(ref);
    if (t !== null && Number.isFinite(t)) deltaDays = Math.max(0, (nowMs - t) / 86_400_000);
  }
  const isDurable = Boolean(opts?.category && DURABLE_RULE_CATEGORIES.has(opts.category));
  const baseLambda =
    typeof lambdaDecay === "number" && Number.isFinite(lambdaDecay) ? lambdaDecay : DEFAULT_MEMORY_DECAY_LAMBDA;
  const effectiveLambda = isDurable ? Math.min(baseLambda, DURABLE_RULE_DECAY_LAMBDA) : baseLambda;
  const decayFloor =
    typeof opts?.decayFloor === "number" && Number.isFinite(opts.decayFloor)
      ? Math.max(0, Math.min(1, opts.decayFloor))
      : isDurable
        ? DURABLE_RULE_DECAY_FLOOR
        : 0;
  const decayFactor = Math.max(decayFloor, Math.exp(-effectiveLambda * deltaDays));
  return sim * decayFactor * Math.log(2.0 + Math.max(0, Math.trunc(recallCount || 0)));
}

interface CoreMemoryCandidateRaw {
  id: string;
  user_id: string;
  parent_id: string | null;
  category: string;
  key: string;
  content: string;
  confidence: number;
  source: string;
  tree_path: string;
  is_folder: boolean;
  status: string;
  status_reason: string | null;
  superseded_by: string | null;
  recall_count: number;
  last_recalled_at: string | null;
  feedback_pos: number;
  feedback_neg: number;
  created_at: string;
  updated_at: string;
  cosine_sim: number | null;
}

function mapCoreMemoryCandidate(r: CoreMemoryCandidateRaw): { mem: typeof userMemories.$inferSelect; cosineSim: number | null } {
  const sim = r.cosine_sim === null || r.cosine_sim === undefined ? null : Number(r.cosine_sim);
  return {
    mem: {
      id: String(r.id),
      userId: String(r.user_id),
      parentId: r.parent_id ? String(r.parent_id) : null,
      category: String(r.category),
      key: String(r.key),
      content: String(r.content ?? ""),
      confidence: Number(r.confidence ?? 1.0),
      source: String(r.source ?? ""),
      treePath: String(r.tree_path ?? ""),
      isFolder: Boolean(r.is_folder),
      status: String(r.status ?? "active"),
      statusReason: r.status_reason ?? null,
      supersededBy: r.superseded_by ? String(r.superseded_by) : null,
      recallCount: Number(r.recall_count ?? 0),
      lastRecalledAt: r.last_recalled_at ? String(r.last_recalled_at) : null,
      feedbackPos: Number(r.feedback_pos ?? 0),
      feedbackNeg: Number(r.feedback_neg ?? 0),
      embedding: null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    },
    cosineSim: sim !== null && Number.isFinite(sim) ? sim : null,
  };
}

export async function touchRecalled(db: Db, ids: string[]): Promise<void> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return;
  try {
    await db
      .update(userMemories)
      .set({
        lastRecalledAt: sql`now()`,
        recallCount: sql`${userMemories.recallCount} + 1`,
        updatedAt: userMemories.updatedAt,
      })
      .where(inArray(userMemories.id, unique));
  } catch (diagErr) {
    logServerDiag("ask-retrieval.touchRecalled.L1160", diagErr);
  }
}

export async function retrieveCoreMemories(
  db: Db,
  settings: Settings,
  redis: Redis | null,
  user: UserRow,
  question: string,
  opts: { projectId?: string | null; cwd?: string | null; limit?: number } = {},
) {
  const limit = opts.limit ?? 12;
  let projSlug: string | null = null;
  if (opts.projectId) {
    const pUuid = normalizeUuid(opts.projectId);
    if (pUuid) {
      const [p] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, pUuid)).limit(1);
      if (p) projSlug = p.slug;
    } else {
      projSlug = opts.projectId.trim();
    }
  }
  if (!projSlug && opts.cwd) {
    const bname = path.basename(opts.cwd.trim().replace(/[/\\]+$/, ""));
    if (bname) {
      const [p] = await db
        .select({ slug: projects.slug })
        .from(projects)
        .where(or(eq(projects.slug, bname), ilike(projects.sourcePath, `%${bname}%`)))
        .limit(1);
      projSlug = p?.slug ?? bname;
    }
  }

  let qvec: number[] | null = null;
  const cleanQ = (question || "").trim();
  const embSettings = resolveUserEmbeddingSettings(settings, user);
  if (cleanQ) {
    try {
      const embeds = await callEmbeddingServer(embSettings, redis, [cleanQ], 5);
      if (embeds?.[0]) qvec = embeds[0];
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-retrieval.retrieveCoreMemories.L1203", diagErr);
    }
  }

  let rawRows: CoreMemoryCandidateRaw[] = [];
  if (qvec) {
    try {
      const lit = toVectorLiteral(qvec);
      rawRows = (await db.execute(sql`
        WITH vec_top AS (
          SELECT id FROM user_memories
          WHERE user_id = ${user.id}::uuid
            AND is_folder = false
            AND status = 'active'
            AND embedding IS NOT NULL
          ORDER BY embedding <=> ${lit}::vector
          LIMIT 60
        ),
        pri_top AS (
          SELECT id FROM user_memories
          WHERE user_id = ${user.id}::uuid
            AND is_folder = false
            AND status = 'active'
          ORDER BY CASE WHEN category IN ('iron_rule', 'rule', 'pitfall') THEN 1 ELSE 2 END,
                   confidence DESC,
                   updated_at DESC
          LIMIT 160
        ),
        cand_ids AS (
          SELECT id FROM vec_top
          UNION
          SELECT id FROM pri_top
        )
        SELECT
          m.id, m.user_id, m.parent_id, m.category, m.key, m.content, m.confidence, m.source,
          m.tree_path, m.is_folder, m.status, m.status_reason, m.superseded_by,
          m.recall_count, m.last_recalled_at, m.feedback_pos, m.feedback_neg,
          m.created_at, m.updated_at,
          CASE WHEN m.embedding IS NOT NULL THEN (1.0 - (m.embedding <=> ${lit}::vector))::double precision ELSE NULL END AS cosine_sim
        FROM user_memories m
        JOIN cand_ids c ON c.id = m.id
      `)) as unknown as CoreMemoryCandidateRaw[];
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-retrieval.retrieveCoreMemories.L1226", diagErr);
      qvec = null;
    }
  }

  if (!qvec) {
    rawRows = (await db.execute(sql`
      SELECT
        m.id, m.user_id, m.parent_id, m.category, m.key, m.content, m.confidence, m.source,
        m.tree_path, m.is_folder, m.status, m.status_reason, m.superseded_by,
        m.recall_count, m.last_recalled_at, m.feedback_pos, m.feedback_neg,
        m.created_at, m.updated_at,
        NULL::double precision AS cosine_sim
      FROM user_memories m
      WHERE m.user_id = ${user.id}::uuid
        AND m.is_folder = false
        AND m.status = 'active'
      ORDER BY CASE WHEN m.category IN ('iron_rule', 'rule', 'pitfall') THEN 1 ELSE 2 END,
               m.confidence DESC,
               m.updated_at DESC
      LIMIT 160
    `)) as unknown as CoreMemoryCandidateRaw[];
  }

  const nowMs = Date.now();
  const tokens = cleanQ
    ? cleanQ
        .split(/[\s,;，；]+/)
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2)
    : [];
  const slugClean = projSlug ? projSlug.toLowerCase() : null;
  const scored: [number, typeof userMemories.$inferSelect][] = [];

  for (const row of rawRows) {
    const { mem: m, cosineSim } = mapCoreMemoryCandidate(row);
    if (m.isFolder || !m.content?.trim()) continue;
    const isProjectMatch = Boolean(
      slugClean &&
        ((m.treePath ?? "").toLowerCase().includes(slugClean) || m.key.toLowerCase().includes(slugClean) || m.category === "architecture"),
    );
    let sim: number;
    if (cosineSim !== null) {
      sim = cosineSim;
    } else if (cleanQ && tokens.length) {
      const lowC = m.content.toLowerCase();
      const lowK = m.key.toLowerCase();
      const overlap = tokens.filter((tok) => lowC.includes(tok) || lowK.includes(tok)).length;
      sim = overlap > 0 ? Math.min(1.0, 0.35 + 0.25 * overlap) : 0.0;
    } else {
      sim = !cleanQ ? 0.5 : 0.0;
    }
    const ebb = computeEbbinghausMemoryScore(sim, m.lastRecalledAt, m.recallCount, m.createdAt, undefined, nowMs, {
      category: m.category,
    });
    const conf = m.confidence ?? 1.0;
    let score = ebb * conf;
    if (score <= 0) {
      if (DURABLE_RULE_CATEGORIES.has(m.category)) score = 0.15 * conf;
      else if (isProjectMatch) score = 0.12 * conf;
      else if (["preference", "general"].includes(m.category)) score = 0.05 * conf;
      else score = 0.01;
    }
    if (isProjectMatch) score *= 1.4;
    if (DURABLE_RULE_CATEGORIES.has(m.category)) score *= 1.25;
    score *= feedbackMultiplier(m.feedbackPos, m.feedbackNeg);
    scored.push([score, m]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const chosen = scored.slice(0, limit).map(([, m]) => m);
  if (chosen.length) {
    void touchRecalled(db, chosen.map((m) => m.id)).catch((diagErr) => {
      logServerDiag("ask-retrieval.retrieveCoreMemories.touch", diagErr);
    });
  }
  return chosen;
}
