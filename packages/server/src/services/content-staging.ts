// Content staging for large conversations (server/server/services/content_staging.py).
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { Db } from "../db/client";
import { documentPendingDeltas, documents } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { cluster } from "./cluster";
import { MAX_INPUT_CHARS, tokenizeForIndex } from "./tokenize";

export const STAGE_MIN_BYTES = 1 << 20;
export const STAGE_MIN_CHARS = 16_384;
export const QUIET_SECONDS = 3600;
export const MAX_WAIT_SECONDS = 21_600;
export const MAX_CONTENT_CHARS = 10_000_000;
export const HEAD_CHARS = 1_000_000;

export const STAGED_DOCS_REDIS_KEY = "memento:staging:doc_ids";
const STAGED_DOCS_READY_KEY = "memento:staging:ready";
const STAGED_DOCS_MAX_LOCAL = 2048;
const STAGED_READY_TTL_SEC = 600;
const STAGED_REDIS_SET_TTL_SEC = 86_400;
const REDIS_READY_CHECK_TTL_MS = 30_000;

const localStagedDocs = new Set<string>();
let localStagedOverflow = false;
let localStagedBootstrapped = false;
let redisReadyVerifiedAt = 0;
let lastMergeDueDbSweepAt = 0;
const MERGE_DUE_SAFETY_SWEEP_MS = 5 * 60_000;

export function resetStagingHintForTests(): void {
  localStagedDocs.clear();
  localStagedOverflow = false;
  localStagedBootstrapped = false;
  redisReadyVerifiedAt = 0;
  lastMergeDueDbSweepAt = 0;
}

function trackLocalStaged(docId: string): void {
  if (localStagedOverflow) return;
  localStagedDocs.delete(docId);
  localStagedDocs.add(docId);
  if (localStagedDocs.size > STAGED_DOCS_MAX_LOCAL) {
    localStagedOverflow = true;
    localStagedDocs.clear();
  }
}

async function ensureRedisStagingBootstrapped(db: Db, redis: Redis): Promise<boolean> {
  const nowMs = Date.now();
  if (redisReadyVerifiedAt > 0 && nowMs - redisReadyVerifiedAt < REDIS_READY_CHECK_TTL_MS) {
    return true;
  }
  try {
    const ready = await redis.get(STAGED_DOCS_READY_KEY);
    if (ready === "1") {
      redisReadyVerifiedAt = nowMs;
      return true;
    }
    const rows = (await db
      .selectDistinct({ documentId: documentPendingDeltas.documentId })
      .from(documentPendingDeltas)
      .limit(STAGED_DOCS_MAX_LOCAL)) as { documentId: string }[];
    if (rows.length >= STAGED_DOCS_MAX_LOCAL) {
      return false;
    }
    if (rows.length > 0 && typeof redis.sadd === "function") {
      await redis.sadd(STAGED_DOCS_REDIS_KEY, ...rows.map((r) => r.documentId));
      if (typeof redis.expire === "function") {
        await redis.expire(STAGED_DOCS_REDIS_KEY, STAGED_REDIS_SET_TTL_SEC).catch((diagErr) => {
          logServerDiagIfUnexpected("content-staging.ensureRedisStagingBootstrapped.expire", diagErr);
        });
      }
    }
    await redis.set(STAGED_DOCS_READY_KEY, "1", "EX", STAGED_READY_TTL_SEC);
    redisReadyVerifiedAt = nowMs;
    return true;
  } catch {
    return false;
  }
}

async function ensureLocalStagingBootstrapped(db: Db): Promise<boolean> {
  if (localStagedOverflow) return false;
  if (localStagedBootstrapped) return true;
  try {
    const rows = (await db
      .selectDistinct({ documentId: documentPendingDeltas.documentId })
      .from(documentPendingDeltas)
      .limit(STAGED_DOCS_MAX_LOCAL)) as { documentId: string }[];
    if (rows.length >= STAGED_DOCS_MAX_LOCAL) {
      localStagedOverflow = true;
      localStagedDocs.clear();
      return false;
    }
    for (const r of rows) localStagedDocs.add(r.documentId);
    localStagedBootstrapped = true;
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely conservative check: returns `false` ONLY when the hint proves `docId` has zero pending deltas
 * across all replicas; on any uncertainty (Redis error, overflow, cold start failure) returns `true`
 * so freshly staged docs are never missed.
 */
async function mightHavePendingDeltas(db: Db, docId: string, redis?: Redis | null): Promise<boolean> {
  if (redis && typeof redis.sismember === "function") {
    const ready = await ensureRedisStagingBootstrapped(db, redis);
    if (!ready) return true;
    try {
      const hit = await redis.sismember(STAGED_DOCS_REDIS_KEY, docId);
      return Number(hit) > 0;
    } catch {
      return true;
    }
  }
  const ok = await ensureLocalStagingBootstrapped(db);
  if (!ok) return true;
  return localStagedDocs.has(docId);
}

export function pastIndex(content: string | null | undefined): boolean {
  return !!content && content.length >= MAX_INPUT_CHARS;
}

export function pastStageThreshold(content: string | null | undefined): boolean {
  return !!content && content.length >= STAGE_MIN_CHARS;
}

export async function shouldStage(
  db: Db,
  docId: string,
  redis?: Redis | null,
  opts?: { contentOctetLen?: number | null },
): Promise<boolean> {
  const octetLen = opts?.contentOctetLen;
  if (typeof octetLen === "number" && Number.isFinite(octetLen)) {
    // >= 4 * STAGE_MIN_CHARS UTF-8 bytes guarantees char_length >= STAGE_MIN_CHARS (0 DB & 0 Redis calls).
    if (octetLen >= STAGE_MIN_CHARS * 4) return true;
    if (octetLen < STAGE_MIN_CHARS) {
      const hintSaysPending = await mightHavePendingDeltas(db, docId, redis);
      if (!hintSaysPending) return false;
      const [pRow] = await db
        .select({ id: documentPendingDeltas.id })
        .from(documentPendingDeltas)
        .where(eq(documentPendingDeltas.documentId, docId))
        .limit(1);
      return Boolean(pRow);
    }
  }

  const hintSaysPending = await mightHavePendingDeltas(db, docId, redis);
  const hasPendingExpr = hintSaysPending
    ? sql<boolean>`exists(select 1 from document_pending_deltas where document_id = ${docId})`
    : sql<boolean>`false`;
  // Short-circuit at STAGE_MIN_CHARS (16,384) before ingest fetches full TOAST `documents.content`:
  // O(1) TOAST header `octet_length` bounds skip decompression for <16KB and >=64KB docs.
  const pastThresholdExpr = sql<boolean>`(
    CASE
      WHEN coalesce(octet_length(${documents.content}), 0) < ${STAGE_MIN_CHARS} THEN false
      WHEN octet_length(${documents.content}) >= ${STAGE_MIN_CHARS * 4} THEN true
      ELSE char_length(${documents.content}) >= ${STAGE_MIN_CHARS}
    END
  )`;
  const [row] = await db
    .select({
      pastThreshold: pastThresholdExpr,
      hasPending: hasPendingExpr,
    })
    .from(documents)
    .where(eq(documents.id, docId))
    .limit(1);
  if (!row) return false;
  return Boolean(row.hasPending) || Boolean(row.pastThreshold);
}

export async function stageDelta(db: Db, docId: string, delta: string, redis?: Redis | null): Promise<void> {
  await db.insert(documentPendingDeltas).values({ documentId: docId, content: delta });
  trackLocalStaged(docId);
  if (redis && typeof redis.sadd === "function") {
    await redis
      .sadd(STAGED_DOCS_REDIS_KEY, docId)
      .then(() => (typeof redis.expire === "function" ? redis.expire(STAGED_DOCS_REDIS_KEY, STAGED_REDIS_SET_TTL_SEC) : undefined))
      .catch((diagErr) => {
        logServerDiagIfUnexpected("content-staging.stageDelta.redisHint", diagErr);
      });
  }
}

export async function dropPending(
  db: Db,
  docId: string,
  opts?: { category?: string | null; redis?: Redis | null },
): Promise<void> {
  if (opts?.category && opts.category !== "conversation") return;
  if (!(await mightHavePendingDeltas(db, docId, opts?.redis))) return;
  await db.delete(documentPendingDeltas).where(eq(documentPendingDeltas.documentId, docId));
  localStagedDocs.delete(docId);
  if (opts?.redis && typeof opts.redis.srem === "function") {
    await opts.redis.srem(STAGED_DOCS_REDIS_KEY, docId).catch((diagErr) => {
      logServerDiagIfUnexpected("content-staging.dropPending.redisHint", diagErr);
    });
  }
}

export function capContent(content: string): string {
  if (content.length <= MAX_CONTENT_CHARS) return content;
  let headEnd = content.lastIndexOf("\n", HEAD_CHARS - 1);
  if (headEnd <= 0) headEnd = HEAD_CHARS;
  let tailFrom = content.length - (MAX_CONTENT_CHARS - headEnd - 1);
  const nl = content.indexOf("\n", tailFrom);
  const lineStart = nl >= 0 ? nl + 1 : 0;
  if (lineStart > 0 && lineStart < content.length) tailFrom = lineStart;
  return `${content.slice(0, headEnd)}\n${content.slice(tailFrom)}`;
}

export function appendContent(content: string | null | undefined, delta: string): string {
  return content ? capContent(`${content}\n${delta}`) : delta;
}

async function pendingSizes(db: Db, docId: string): Promise<[bigint, number][]> {
  const rows = await db
    .select({
      id: documentPendingDeltas.id,
      len: sql<number>`char_length(${documentPendingDeltas.content})`,
    })
    .from(documentPendingDeltas)
    .where(eq(documentPendingDeltas.documentId, docId))
    .orderBy(asc(documentPendingDeltas.id));
  return rows.map((r) => [r.id, Number(r.len)]);
}

function fetcher(db: Db): (ids: bigint[]) => Promise<string[]> {
  return async (ids: bigint[]) => {
    if (!ids.length) return [];
    const rows = await db
      .select({ id: documentPendingDeltas.id, content: documentPendingDeltas.content })
      .from(documentPendingDeltas)
      .where(inArray(documentPendingDeltas.id, ids));
    const map = new Map(rows.map((r) => [r.id, r.content]));
    return ids.map((id) => map.get(id) ?? "");
  };
}

async function joined(
  rawContent: string | null | undefined,
  deltas: [bigint, number][],
  fetch: (ids: bigint[]) => Promise<string[]>,
): Promise<string> {
  const content = rawContent ?? "";
  const sizes = deltas.map(([, n]) => n + 1);
  if (!content && sizes.length) sizes[0] = sizes[0]! - 1;

  const join = (texts: string[], first: number): string => {
    const j = texts.map((t) => `\n${t}`).join("");
    return first === 0 && !content ? j.slice(1) : j;
  };

  const totalExtra = sizes.reduce((a, b) => a + b, 0);
  if (content.length + totalExtra <= MAX_CONTENT_CHARS) {
    return content + join(await fetch(deltas.map(([id]) => id)), 0);
  }

  let head = content.slice(0, HEAD_CHARS);
  let k = 0;
  if (head.length < HEAD_CHARS) {
    let size = content.length;
    while (k < deltas.length && size < HEAD_CHARS) {
      size += sizes[k]!;
      k++;
    }
    head = (content + join(await fetch(deltas.slice(0, k).map(([id]) => id)), 0)).slice(0, HEAD_CHARS);
  }
  let headEnd = head.lastIndexOf("\n", HEAD_CHARS - 1);
  if (headEnd <= 0) headEnd = HEAD_CHARS;

  const keep = MAX_CONTENT_CHARS - headEnd - 1;
  let j = deltas.length;
  let size = 0;
  while (j > 0 && size < keep) {
    j--;
    size += sizes[j]!;
  }
  let tail = join(await fetch(deltas.slice(j).map(([id]) => id)), j);
  if (size < keep) tail = content.slice(Math.max(0, content.length - (keep - size))) + tail;
  tail = tail.slice(Math.max(0, tail.length - keep));
  const nl = tail.indexOf("\n");
  if (nl !== -1 && nl + 1 < tail.length) tail = tail.slice(nl + 1);
  return `${head.slice(0, headEnd)}\n${tail}`;
}

export async function withPending(
  db: Db,
  docId: string,
  content: string | null | undefined,
  opts?: { category?: string | null; redis?: Redis | null; skipHint?: boolean },
): Promise<string | null> {
  if (opts?.category && opts.category !== "conversation") return content ?? null;
  if (!opts?.skipHint && !(await mightHavePendingDeltas(db, docId, opts?.redis))) return content ?? null;
  const deltas = await pendingSizes(db, docId);
  if (!deltas.length) {
    localStagedDocs.delete(docId);
    if (opts?.redis && typeof opts.redis.srem === "function") {
      await opts.redis.srem(STAGED_DOCS_REDIS_KEY, docId).catch((diagErr) => {
        logServerDiagIfUnexpected("content-staging.withPending.redisHint", diagErr);
      });
    }
    return content ?? null;
  }
  return joined(content, deltas, fetcher(db));
}

function joinedSize(contentLen: number, deltas: [bigint, number][]): number {
  let total = contentLen;
  for (let i = 0; i < deltas.length; i++) {
    total += deltas[i]![1] + (i === 0 && !contentLen ? 0 : 1);
  }
  return total;
}

export async function mergePending(db: Db, docId: string, redis?: Redis | null): Promise<number> {
  const merged = await db.transaction(async (tx) => {
    const locked = (await tx.execute(sql`SELECT id FROM documents WHERE id = ${docId}::uuid FOR UPDATE SKIP LOCKED`)) as unknown as {
      id: string;
    }[];
    if (!locked.length) return 0;
    const tdb = tx as unknown as Db;
    const deltas = await pendingSizes(tdb, docId);
    if (!deltas.length) return 0;
    const ids = deltas.map(([id]) => id);
    const [lenRow] = await tx
      .select({
        len: sql<number>`coalesce(char_length(${documents.content}), 0)`,
        title: documents.title,
      })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);
    const length = Number(lenRow?.len ?? 0);
    const nowIso = new Date().toISOString();
    let indexBody: string | null = null;
    if (length > 0 && joinedSize(length, deltas) <= MAX_CONTENT_CHARS) {
      const texts = await fetcher(tdb)(ids);
      const tail = texts.map((t) => `\n${t}`).join("");
      await tx
        .update(documents)
        .set({ content: sql`${documents.content} || ${tail}`, syncedAt: nowIso })
        .where(eq(documents.id, docId));
    } else {
      let current: string | null = null;
      if (length > 0) {
        const [curRow] = await tx.select({ content: documents.content }).from(documents).where(eq(documents.id, docId)).limit(1);
        current = curRow?.content ?? null;
      }
      const nextContent = await joined(current, deltas, fetcher(tdb));
      await tx.update(documents).set({ content: nextContent, syncedAt: nowIso }).where(eq(documents.id, docId));
      indexBody = nextContent.slice(0, MAX_INPUT_CHARS);
    }
    if (indexBody === null) {
      const [sub] = await tx
        .select({ body: sql<string>`substr(${documents.content}, 1, ${MAX_INPUT_CHARS})` })
        .from(documents)
        .where(eq(documents.id, docId))
        .limit(1);
      indexBody = sub?.body ?? "";
    }
    const tsvInput = tokenizeForIndex(`${lenRow?.title || ""} ${indexBody}`);
    await tx.execute(sql`
      INSERT INTO document_search (document_id, content_tsv)
      VALUES (${docId}::uuid, to_tsvector('simple', ${tsvInput}))
      ON CONFLICT (document_id) DO UPDATE SET content_tsv = EXCLUDED.content_tsv
      WHERE document_search.content_tsv IS DISTINCT FROM EXCLUDED.content_tsv
    `);
    await tx.delete(documentPendingDeltas).where(inArray(documentPendingDeltas.id, ids));
    return deltas.length;
  });
  if (merged > 0) {
    localStagedDocs.delete(docId);
    if (redis && typeof redis.srem === "function") {
      await redis.srem(STAGED_DOCS_REDIS_KEY, docId).catch((diagErr) => {
        logServerDiagIfUnexpected("content-staging.mergePending.redisHint", diagErr);
      });
    }
  }
  return merged;
}

export async function mergeDue(db: Db, budgetSeconds = 50, redis?: Redis | null): Promise<Record<string, unknown>> {
  const deadline = performance.now() + budgetSeconds * 1000;
  const stats: Record<string, unknown> = { documents: 0, deltas: 0 };
  // Use Redis/local cluster mutex instead of session-level pg_try_advisory_lock on a pooled connection
  // (pooled db.execute can acquire on conn A and unlock on conn B, leaking the advisory lock).
  const lock = await cluster.mutex("content-staging:merge-due", Math.max(60, budgetSeconds + 15));
  if (!lock) return { ...stats, busy: true };
  try {
    // Fast-path: when Redis tracks staged doc IDs and reports an empty set within the 5-minute DB safety sweep window,
    // skip the periodic GROUP BY scan entirely (0 DB queries when idle; still sweeps DB every 5 minutes as a crash-safe backstop).
    const nowMs = Date.now();
    if (
      redis &&
      typeof redis.scard === "function" &&
      lastMergeDueDbSweepAt > 0 &&
      nowMs - lastMergeDueDbSweepAt < MERGE_DUE_SAFETY_SWEEP_MS &&
      (await ensureRedisStagingBootstrapped(db, redis))
    ) {
      try {
        const count = await redis.scard(STAGED_DOCS_REDIS_KEY);
        if (count === 0) {
          return { ...stats, skipped: true };
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("content-staging.mergeDue.scard", diagErr);
      }
    }
    const due = (await db.execute(sql`
      SELECT document_id FROM document_pending_deltas
      GROUP BY document_id
      HAVING max(created_at) <= now() - (${QUIET_SECONDS} * interval '1 second')
          OR min(created_at) <= now() - (${MAX_WAIT_SECONDS} * interval '1 second')
    `)) as unknown as { document_id: string }[];
    lastMergeDueDbSweepAt = nowMs;
    for (const row of due) {
      if (performance.now() >= deadline) break;
      try {
        const n = await mergePending(db, String(row.document_id), redis);
        if (n > 0) {
          stats.documents = Number(stats.documents) + 1;
          stats.deltas = Number(stats.deltas) + n;
        }
      } catch (e) {
        console.warn("[content-staging] merge failed for", row.document_id, (e as Error).message);
      }
    }
  } finally {
    await lock.release();
  }
  return stats;
}
