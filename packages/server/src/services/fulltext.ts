// Keyword matching over document_search through its GIN index with BM25 IDF term weighting (server/server/services/fulltext.py).
import { sql, type SQL } from "drizzle-orm";

import type { Db } from "../db/client";
import { documentSearch } from "../db/pulled/schema";

export const COMMON_TERM_SHARE = 0.05;
export const DF_TTL_MS = 600_000;
export const DF_ZERO_TTL_MS = 60_000;
export const N_TTL_MS = 120_000;
export const DF_MAX = 5000;
const dfCache = new Map<string, [number, number]>();
let nCache: [number, number] | null = null;

/** Clear cached term document frequencies and estimated row count (primarily for tests / invalidation). */
export function clearFulltextCache(): void {
  dfCache.clear();
  nCache = null;
}

/** Expose cache occupancy for diagnostics and unit tests. */
export function getFulltextCacheStats(): { dfSize: number; hasN: boolean; cachedN: number | null } {
  return { dfSize: dfCache.size, hasN: nCache !== null, cachedN: nCache ? nCache[1] : null };
}

function setDfCached(term: string, count: number, now: number): void {
  const ttl = count > 0 ? DF_TTL_MS : DF_ZERO_TTL_MS;
  dfCache.delete(term);
  if (dfCache.size >= DF_MAX) {
    for (const [k, [exp]] of dfCache.entries()) {
      if (exp <= now) dfCache.delete(k);
    }
    while (dfCache.size >= DF_MAX) {
      const oldest = dfCache.keys().next().value;
      if (oldest === undefined) break;
      dfCache.delete(oldest);
    }
  }
  dfCache.set(term, [now + ttl, count]);
}

async function resolveTotalDocCount(db: Db, now: number): Promise<number> {
  if (nCache && nCache[0] > now) return nCache[1];
  let n = 0;
  try {
    const estRows = (await db.execute(
      sql`SELECT greatest(reltuples::bigint, 0)::int AS _n FROM pg_class WHERE oid = 'document_search'::regclass`,
    )) as unknown as { _n?: unknown }[];
    n = Number(estRows[0]?._n ?? 0);
  } catch {
    n = 0;
  }
  // Fallback to exact count only when pg_class.reltuples is uninitialized (e.g. fresh / un-analyzed table)
  if (!Number.isFinite(n) || n <= 0) {
    const exactRows = (await db.execute(sql`SELECT count(*)::int AS _n FROM document_search`)) as unknown as { _n?: unknown }[];
    n = Number(exactRows[0]?._n ?? 0);
  }
  const safeN = Number.isFinite(n) && n >= 0 ? n : 0;
  nCache = [now + N_TTL_MS, safeN];
  return safeN;
}

/** Force GIN index scan on document_search within the current transaction (matches Python use_fulltext_index). */
export async function useFulltextIndex(db: Db): Promise<void> {
  await db.execute(sql`SET LOCAL enable_seqscan = off`);
}

async function docFreq(db: Db, terms: string[], now = performance.now()): Promise<{ n: number; df: Record<string, number> }> {
  const df: Record<string, number> = {};
  const todo: string[] = [];
  const seenTodo = new Set<string>();
  for (const t of terms) {
    const hit = dfCache.get(t);
    if (hit && hit[0] > now) {
      // Refresh LRU position on hit
      dfCache.delete(t);
      dfCache.set(t, hit);
      df[t] = hit[1];
    } else if (!seenTodo.has(t)) {
      seenTodo.add(t);
      todo.push(t);
    }
  }
  const n = await resolveTotalDocCount(db, now);
  if (!todo.length) {
    return { n, df };
  }

  const cols: SQL[] = todo.map(
    (t, idx) =>
      sql`(SELECT count(*)::int FROM document_search WHERE content_tsv @@ to_tsquery('simple', ${t})) AS ${sql.raw(`_t${idx}`)}`,
  );
  const res = (await db.execute(sql`SELECT ${sql.join(cols, sql`, `)}`)) as unknown as Record<string, unknown>[];
  const row = res[0] ?? {};
  todo.forEach((t, idx) => {
    const raw = Number(row[`_t${idx}`] ?? 0);
    const c = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    df[t] = c;
    setDfCached(t, c, now);
  });
  return { n, df };
}

function idf(n: number, df: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

export async function keywordMatch(
  db: Db,
  terms: string[],
  opts?: { nowMs?: number },
): Promise<{ tsquery: string; rankExpr: SQL }> {
  const { n, df } = await docFreq(db, terms, opts?.nowMs);
  const rare = terms.filter((t) => (df[t] ?? 0) > 0 && (df[t] ?? 0) <= n * COMMON_TERM_SHARE);
  if (!rare.length) {
    const everything = terms.join(" | ");
    return {
      tsquery: everything,
      rankExpr: sql`ts_rank(${documentSearch.contentTsv}, to_tsquery('simple', ${everything}), 1)`,
    };
  }
  const parts: SQL[] = [];
  for (const t of terms) {
    if ((df[t] ?? 0) > 0) {
      const w = idf(n, df[t]!);
      parts.push(sql`(${w}::double precision * ts_rank(${documentSearch.contentTsv}, to_tsquery('simple', ${t}), 1))`);
    }
  }
  return {
    tsquery: rare.join(" | "),
    rankExpr: parts.length ? sql`(${sql.join(parts, sql` + `)})` : sql`0::double precision`,
  };
}
