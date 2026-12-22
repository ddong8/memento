// Core `ask_conversation_turns` table storage, lazy JSONB->table migration, slicing, backfill, and learning turn queries.
import { and, asc, desc, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";

import { withoutNul, type Db } from "../../db/client";
import { askConversations, askConversationTurns } from "../../db/pulled/schema";
import { pgToIso } from "../../pytime";
import type { TimelineTurn } from "../session-timeline";

export type AskConversationRow = typeof askConversations.$inferSelect;
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | DbTx;

export const TURNS_STORAGE_TABLE = "table";
export const TURNS_STORAGE_JSONB = "jsonb";
const TURN_INSERT_CHUNK_SIZE = 500;

export const ASK_CONV_META_COLUMNS = {
  id: askConversations.id,
  userId: askConversations.userId,
  title: askConversations.title,
  turnsStorage: askConversations.turnsStorage,
  messageCount: askConversations.messageCount,
  deviceId: askConversations.deviceId,
  cwd: askConversations.cwd,
  config: askConversations.config,
  createdAt: askConversations.createdAt,
  updatedAt: askConversations.updatedAt,
};

export type AskConversationMeta = Pick<
  AskConversationRow,
  "id" | "userId" | "title" | "turnsStorage" | "messageCount" | "deviceId" | "cwd" | "config" | "createdAt" | "updatedAt"
> & { turns?: unknown };

/** Unified predicate for whether a conversation stores turns in `ask_conversation_turns`. */
export function isTableBackedTurns(storage: string | null | undefined): boolean {
  return storage === TURNS_STORAGE_TABLE;
}

/** Partitions conversation metadata rows into table-backed vs legacy JSONB ID buckets. */
export function partitionByTurnsStorage<T extends { id: string }>(
  rows: readonly T[],
  getStorage: (row: T) => string | null | undefined,
): { tableIds: string[]; legacyIds: string[] } {
  const tableIds: string[] = [];
  const legacyIds: string[] = [];
  for (const row of rows) {
    if (isTableBackedTurns(getStorage(row))) tableIds.push(row.id);
    else legacyIds.push(row.id);
  }
  return { tableIds, legacyIds };
}

export function normalizeTurnObj(turn: unknown): Record<string, unknown> {
  if (turn && typeof turn === "object" && !Array.isArray(turn)) {
    return turn as Record<string, unknown>;
  }
  return { role: "", content: String(turn ?? "") };
}

function normalizeTurnRole(turn: Record<string, unknown>): string {
  const raw = turn.role;
  return typeof raw === "string" ? raw.slice(0, 32) : "";
}

function normalizeTurnCreatedAt(turn: Record<string, unknown>, fallbackIso: string): string {
  const raw = turn.created_at;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return fallbackIso;
}

export function buildTurnInsertRow(
  convId: string,
  turnIndex: number,
  turn: unknown,
  fallbackIso: string,
): typeof askConversationTurns.$inferInsert {
  const obj = normalizeTurnObj(turn);
  return {
    conversationId: convId,
    turnIndex,
    role: normalizeTurnRole(obj),
    payload: withoutNul(obj),
    createdAt: normalizeTurnCreatedAt(obj, fallbackIso),
  };
}

async function resolveTurnsStorage(db: DbOrTx, convId: string, knownStorage?: string | null): Promise<string | null> {
  if (knownStorage === TURNS_STORAGE_TABLE || knownStorage === TURNS_STORAGE_JSONB) {
    return knownStorage;
  }
  const [meta] = await db
    .select({ turnsStorage: askConversations.turnsStorage })
    .from(askConversations)
    .where(eq(askConversations.id, convId))
    .limit(1);
  if (!meta) return null;
  return meta.turnsStorage || TURNS_STORAGE_JSONB;
}

async function dispatchByTurnsStorage<T>(
  db: DbOrTx,
  convId: string,
  knownStorage: string | null | undefined,
  handlers: {
    onTable: () => Promise<T>;
    onLegacy: () => Promise<T>;
    onMissing: () => T;
  },
): Promise<T> {
  const storage = await resolveTurnsStorage(db, convId, knownStorage);
  if (!storage) return handlers.onMissing();
  return isTableBackedTurns(storage) ? handlers.onTable() : handlers.onLegacy();
}

/** Updates `ask_conversations` metadata after writing to `ask_conversation_turns`. */
export async function markConversationTableBackedTx(
  tx: DbOrTx,
  convId: string,
  messageCount: number,
  metaPatch?: Partial<typeof askConversations.$inferInsert>,
): Promise<void> {
  await tx
    .update(askConversations)
    .set({
      ...metaPatch,
      turnsStorage: TURNS_STORAGE_TABLE,
      turns: [],
      messageCount,
    })
    .where(eq(askConversations.id, convId));
}

/** Appends turns to a table-backed conversation inside a row-locked transaction and updates its counters. */
export async function appendTurnRowsTx(
  tx: DbOrTx,
  convId: string,
  appended: TimelineTurn[],
  metaPatch?: Partial<typeof askConversations.$inferInsert>,
): Promise<{ totalAfter: number; startIdx: number }> {
  const [cntRow] = await tx
    .select({
      cnt: sql<number>`count(*)::int`,
      maxIdx: sql<number>`coalesce(max(${askConversationTurns.turnIndex}), -1)::int`,
    })
    .from(askConversationTurns)
    .where(eq(askConversationTurns.conversationId, convId));
  const existingCount = Number(cntRow?.cnt ?? 0);
  const startIdx = Math.max(existingCount, Number(cntRow?.maxIdx ?? -1) + 1);
  const nowIso = new Date().toISOString();
  await tx
    .insert(askConversationTurns)
    .values(appended.map((turn, offset) => buildTurnInsertRow(convId, startIdx + offset, turn, nowIso)));
  const totalAfter = existingCount + appended.length;
  await markConversationTableBackedTx(tx, convId, totalAfter, {
    updatedAt: nowIso,
    ...metaPatch,
  });
  return { totalAfter, startIdx };
}

async function migrateLegacyTurnsTx(
  tx: DbOrTx,
  convId: string,
): Promise<{ transitioned: boolean; migratedTurns: number }> {
  const [meta] = await tx
    .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
    .from(askConversations)
    .where(eq(askConversations.id, convId))
    .for("update")
    .limit(1);
  if (!meta || isTableBackedTurns(meta.turnsStorage)) {
    return { transitioned: false, migratedTurns: 0 };
  }

  const [legacy] = await tx
    .select({ turns: askConversations.turns })
    .from(askConversations)
    .where(eq(askConversations.id, convId))
    .limit(1);
  const rawTurns = Array.isArray(legacy?.turns) ? (legacy.turns as Record<string, unknown>[]) : [];
  const fallbackIso = new Date().toISOString();

  for (let i = 0; i < rawTurns.length; i += TURN_INSERT_CHUNK_SIZE) {
    const chunk = rawTurns.slice(i, i + TURN_INSERT_CHUNK_SIZE);
    const rows = chunk.map((turn, offset) => buildTurnInsertRow(convId, i + offset, turn, fallbackIso));
    await tx
      .insert(askConversationTurns)
      .values(rows)
      .onConflictDoNothing({ target: [askConversationTurns.conversationId, askConversationTurns.turnIndex] });
  }

  // Never touch updated_at during storage migration so conversation sidebar ordering & ETags remain intact.
  await markConversationTableBackedTx(tx, convId, rawTurns.length);

  return { transitioned: true, migratedTurns: rawTurns.length };
}

/**
 * Inside a row-locked transaction on `ask_conversations`, lazily migrates a legacy JSONB conversation's
 * turns into `ask_conversation_turns` in chunks of 500 and clears `ask_conversations.turns`.
 * If already `'table'`, performs zero work and touches zero TOAST blobs.
 */
export async function ensureTurnsInTableTx(tx: DbOrTx, convId: string): Promise<number> {
  const res = await migrateLegacyTurnsTx(tx, convId);
  return res.migratedTurns;
}

/** Ensures a row-locked conversation is table-backed, performing zero work when already migrated. */
export async function ensureConvTableBackedTx(
  tx: DbOrTx,
  convId: string,
  currentStorage?: string | null,
): Promise<number> {
  if (isTableBackedTurns(currentStorage)) return 0;
  return ensureTurnsInTableTx(tx, convId);
}

export async function loadConversationTurns(
  db: DbOrTx,
  convId: string,
  knownStorage?: string | null,
): Promise<Record<string, unknown>[]> {
  return dispatchByTurnsStorage(db, convId, knownStorage, {
    onMissing: () => [],
    onTable: async () => {
      const rows = await db
        .select({ payload: askConversationTurns.payload })
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, convId))
        .orderBy(asc(askConversationTurns.turnIndex));
      return rows.map((r) => normalizeTurnObj(r.payload));
    },
    onLegacy: async () => {
      const [row] = await db
        .select({ turns: askConversations.turns })
        .from(askConversations)
        .where(eq(askConversations.id, convId))
        .limit(1);
      return Array.isArray(row?.turns) ? (row.turns as Record<string, unknown>[]) : [];
    },
  });
}

/**
 * Batch-loads turns for a set of conversations from both `ask_conversation_turns` and legacy `ask_conversations.turns`
 * without N+1 queries (used by account export, user deletion media GC, etc.).
 */
export async function loadTurnsMapForConversations(
  db: DbOrTx,
  convs: { id: string; turnsStorage?: string | null }[],
): Promise<Map<string, Record<string, unknown>[]>> {
  const byConv = new Map<string, Record<string, unknown>[]>();
  if (!convs.length) return byConv;

  const { tableIds, legacyIds } = partitionByTurnsStorage(convs, (c) => c.turnsStorage);

  for (let i = 0; i < tableIds.length; i += TURN_INSERT_CHUNK_SIZE) {
    const batch = tableIds.slice(i, i + TURN_INSERT_CHUNK_SIZE);
    const rows = await db
      .select({
        conversationId: askConversationTurns.conversationId,
        payload: askConversationTurns.payload,
      })
      .from(askConversationTurns)
      .where(inArray(askConversationTurns.conversationId, batch))
      .orderBy(asc(askConversationTurns.conversationId), asc(askConversationTurns.turnIndex));
    for (const r of rows) {
      const list = byConv.get(r.conversationId) ?? [];
      list.push(normalizeTurnObj(r.payload));
      byConv.set(r.conversationId, list);
    }
  }

  for (let i = 0; i < legacyIds.length; i += TURN_INSERT_CHUNK_SIZE) {
    const batch = legacyIds.slice(i, i + TURN_INSERT_CHUNK_SIZE);
    const rows = await db
      .select({ id: askConversations.id, turns: askConversations.turns })
      .from(askConversations)
      .where(inArray(askConversations.id, batch));
    for (const r of rows) {
      if (Array.isArray(r.turns)) {
        byConv.set(r.id, r.turns as Record<string, unknown>[]);
      }
    }
  }

  return byConv;
}

/**
 * Collects all turns across a user's conversations (both table-backed and legacy JSONB) BEFORE
 * cascading `DELETE FROM ask_conversations` removes `ask_conversation_turns` rows.
 */
export async function loadAllUserConversationTurns(db: DbOrTx, userId: string): Promise<Record<string, unknown>[][]> {
  const convs = await db
    .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
    .from(askConversations)
    .where(eq(askConversations.userId, userId));
  if (!convs.length) return [];
  const map = await loadTurnsMapForConversations(db, convs);
  return [...map.values()].filter((turns) => turns.length > 0);
}

export function storedTurnCount(conv: { messageCount?: number | null; turns?: unknown }): number {
  if (typeof conv.messageCount === "number" && conv.messageCount > 0) return conv.messageCount;
  return Array.isArray(conv.turns) ? conv.turns.length : 0;
}

export async function turnCount(db: DbOrTx, convId: string, knownStorage?: string | null): Promise<number> {
  return dispatchByTurnsStorage(db, convId, knownStorage, {
    onMissing: () => 0,
    onTable: async () => {
      const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, convId));
      return Number(row?.n ?? 0);
    },
    onLegacy: async () => {
      const [row] = await db
        .select({ n: sql<number>`jsonb_array_length(coalesce(${askConversations.turns}, '[]'::jsonb))::int` })
        .from(askConversations)
        .where(eq(askConversations.id, convId))
        .limit(1);
      return Number(row?.n ?? 0);
    },
  });
}

export async function tailTurns(
  db: DbOrTx,
  convId: string,
  limit: number,
  knownStorage?: string | null,
): Promise<TimelineTurn[]> {
  if (limit <= 0) return [];
  return dispatchByTurnsStorage(db, convId, knownStorage, {
    onMissing: () => [],
    onTable: async () => {
      const rows = await db
        .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, convId))
        .orderBy(desc(askConversationTurns.turnIndex))
        .limit(limit);
      rows.reverse();
      return rows.map((r) => normalizeTurnObj(r.payload) as TimelineTurn);
    },
    onLegacy: async () => {
      const rows = (await db.execute(sql`
        SELECT jsonb_path_query_array(coalesce(turns, '[]'::jsonb), '$[last - $n + 1 to last]', jsonb_build_object('n', ${limit}::int)) AS turns
        FROM ask_conversations
        WHERE id = ${convId}::uuid
      `)) as unknown as { turns: TimelineTurn[] | null }[];
      return rows[0]?.turns ?? [];
    },
  });
}

export async function sliceTurns(
  db: DbOrTx,
  convId: string,
  before: number | null,
  limit: number,
  knownStorage?: string | null,
): Promise<{ turns: TimelineTurn[]; total: number; hasMore: boolean; nextBefore: number | null }> {
  const storage = await resolveTurnsStorage(db, convId, knownStorage);
  if (!storage) return { turns: [], total: 0, hasMore: false, nextBefore: null };
  const total = await turnCount(db, convId, storage);
  const end = before !== null ? Math.min(Math.max(0, before), total) : total;
  const start = Math.max(0, end - limit);
  if (end <= start) return { turns: [], total, hasMore: false, nextBefore: null };

  const turns = await dispatchByTurnsStorage(db, convId, storage, {
    onMissing: () => [],
    onTable: async () => {
      const rows = await db
        .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
        .from(askConversationTurns)
        .where(
          and(
            eq(askConversationTurns.conversationId, convId),
            gte(askConversationTurns.turnIndex, start),
            lt(askConversationTurns.turnIndex, end),
          ),
        )
        .orderBy(asc(askConversationTurns.turnIndex));
      return rows.map((r) => normalizeTurnObj(r.payload) as TimelineTurn);
    },
    onLegacy: async () => {
      const rows = (await db.execute(sql`
        SELECT jsonb_path_query_array(coalesce(turns, '[]'::jsonb), '$[$s to $e]', jsonb_build_object('s', ${start}::int, 'e', ${end - 1}::int)) AS turns
        FROM ask_conversations
        WHERE id = ${convId}::uuid
      `)) as unknown as { turns: TimelineTurn[] | null }[];
      return rows[0]?.turns ?? [];
    },
  });
  return {
    turns,
    total,
    hasMore: start > 0,
    nextBefore: start > 0 ? start : null,
  };
}

export interface ReplaceTurnsOptions {
  /** Skip unchanged prefix turns `[0 .. startIndex - 1]` when conversation is already table-backed. */
  startIndex?: number;
  /** Previous turn count when known; skips trailing DELETE when `nextTurns.length >= previousCount`. */
  previousCount?: number;
  /** True when the conversation is already persisted in `ask_conversation_turns` (`turns_storage = 'table'`). */
  alreadyInTable?: boolean;
}

export async function replaceConversationTurnsTx(
  tx: DbOrTx,
  convId: string,
  nextTurns: Record<string, unknown>[],
  metaPatch?: Partial<typeof askConversations.$inferInsert>,
  opts?: ReplaceTurnsOptions,
): Promise<number> {
  const startIndex =
    opts?.alreadyInTable && typeof opts.startIndex === "number" && opts.startIndex > 0
      ? Math.min(Math.floor(opts.startIndex), nextTurns.length)
      : 0;
  const needsTailDelete =
    !opts?.alreadyInTable ||
    typeof opts.previousCount !== "number" ||
    nextTurns.length < opts.previousCount;

  if (needsTailDelete) {
    await tx
      .delete(askConversationTurns)
      .where(and(eq(askConversationTurns.conversationId, convId), gte(askConversationTurns.turnIndex, nextTurns.length)));
  }

  const fallbackIso = new Date().toISOString();
  for (let i = startIndex; i < nextTurns.length; i += TURN_INSERT_CHUNK_SIZE) {
    const chunk = nextTurns.slice(i, i + TURN_INSERT_CHUNK_SIZE);
    const rows = chunk.map((turn, offset) => buildTurnInsertRow(convId, i + offset, turn, fallbackIso));
    await tx
      .insert(askConversationTurns)
      .values(rows)
      .onConflictDoUpdate({
        target: [askConversationTurns.conversationId, askConversationTurns.turnIndex],
        set: {
          role: sql`excluded.role`,
          payload: sql`excluded.payload`,
          createdAt: sql`excluded.created_at`,
        },
        setWhere: sql`${askConversationTurns.payload} IS DISTINCT FROM excluded.payload OR ${askConversationTurns.role} IS DISTINCT FROM excluded.role`,
      });
  }

  await markConversationTableBackedTx(tx, convId, nextTurns.length, metaPatch);

  return nextTurns.length;
}

export interface ReplaceTailTurnsOptions {
  /** Index within `nextTail` from which rows changed (skip unchanged prefix of the tail). */
  startIndex?: number;
  /** Length of the tail slice prior to merge; triggers trailing DELETE only when tail shrunk. */
  previousTailLen?: number;
}

/**
 * Persists an incremental tail merge `[baseIndex .. baseIndex + nextTail.length - 1]` into
 * `ask_conversation_turns` without loading or rewriting historical prefix turns `[0 .. baseIndex - 1]`.
 */
export async function replaceTailTurnsTx(
  tx: DbOrTx,
  convId: string,
  baseIndex: number,
  nextTail: Record<string, unknown>[],
  metaPatch?: Partial<typeof askConversations.$inferInsert>,
  opts?: ReplaceTailTurnsOptions,
): Promise<number> {
  const safeBase = Math.max(0, Math.floor(baseIndex));
  const localStart =
    typeof opts?.startIndex === "number" && opts.startIndex > 0
      ? Math.min(Math.floor(opts.startIndex), nextTail.length)
      : 0;
  const totalAfter = safeBase + nextTail.length;
  const needsTailDelete =
    typeof opts?.previousTailLen !== "number" || nextTail.length < opts.previousTailLen;

  if (needsTailDelete) {
    await tx
      .delete(askConversationTurns)
      .where(and(eq(askConversationTurns.conversationId, convId), gte(askConversationTurns.turnIndex, totalAfter)));
  }

  const fallbackIso = new Date().toISOString();
  for (let i = localStart; i < nextTail.length; i += TURN_INSERT_CHUNK_SIZE) {
    const chunk = nextTail.slice(i, i + TURN_INSERT_CHUNK_SIZE);
    const rows = chunk.map((turn, offset) => buildTurnInsertRow(convId, safeBase + i + offset, turn, fallbackIso));
    await tx
      .insert(askConversationTurns)
      .values(rows)
      .onConflictDoUpdate({
        target: [askConversationTurns.conversationId, askConversationTurns.turnIndex],
        set: {
          role: sql`excluded.role`,
          payload: sql`excluded.payload`,
          createdAt: sql`excluded.created_at`,
        },
        setWhere: sql`${askConversationTurns.payload} IS DISTINCT FROM excluded.payload OR ${askConversationTurns.role} IS DISTINCT FROM excluded.role`,
      });
  }

  await markConversationTableBackedTx(tx, convId, totalAfter, metaPatch);
  return totalAfter;
}

export async function truncateConversationTurnsTx(
  tx: DbOrTx,
  convId: string,
  keepCount: number,
  metaPatch?: Partial<typeof askConversations.$inferInsert>,
): Promise<{ totalBefore: number; keptCount: number; removedTurns: Record<string, unknown>[] }> {
  await ensureTurnsInTableTx(tx, convId);
  const totalBefore = await turnCount(tx, convId, TURNS_STORAGE_TABLE);
  const safeKeep = Math.max(0, Math.min(Math.trunc(keepCount), totalBefore));
  const removedRows =
    safeKeep < totalBefore
      ? await tx
          .select({ payload: askConversationTurns.payload })
          .from(askConversationTurns)
          .where(and(eq(askConversationTurns.conversationId, convId), gte(askConversationTurns.turnIndex, safeKeep)))
          .orderBy(asc(askConversationTurns.turnIndex))
      : [];
  if (safeKeep < totalBefore) {
    await tx
      .delete(askConversationTurns)
      .where(and(eq(askConversationTurns.conversationId, convId), gte(askConversationTurns.turnIndex, safeKeep)));
  }
  await markConversationTableBackedTx(tx, convId, safeKeep, metaPatch);
  return {
    totalBefore,
    keptCount: safeKeep,
    removedTurns: removedRows.map((r) => normalizeTurnObj(r.payload)),
  };
}

export async function backfillAskConversationTurns(
  db: Db,
  opts: { batchSize?: number } = {},
): Promise<{ migrated: number; remaining: number }> {
  const batchSize = Math.max(1, Math.min(Math.trunc(opts.batchSize ?? 20), 200));
  const candidates = await db
    .select({ id: askConversations.id })
    .from(askConversations)
    .where(ne(askConversations.turnsStorage, TURNS_STORAGE_TABLE))
    .orderBy(desc(askConversations.updatedAt))
    .limit(batchSize);

  if (!candidates.length) {
    return { migrated: 0, remaining: 0 };
  }

  let migrated = 0;
  for (const row of candidates) {
    const transitioned = await db.transaction(async (tx) => {
      const res = await migrateLegacyTurnsTx(tx, row.id);
      return res.transitioned;
    });
    if (transitioned) migrated++;
  }

  const [remRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(askConversations)
    .where(ne(askConversations.turnsStorage, TURNS_STORAGE_TABLE));
  return { migrated, remaining: Number(remRow?.n ?? 0) };
}

export const ASK_TURNS_BACKFILL_EMPTY_STREAK = 2;
export const ASK_TURNS_BACKFILL_SKIP_WINDOW_MS = 6 * 3600_000;

const askTurnsBackfillCache = {
  consecutiveEmpty: 0,
  skipUntilMs: 0,
};

export function resetAskTurnsBackfillCache(): void {
  askTurnsBackfillCache.consecutiveEmpty = 0;
  askTurnsBackfillCache.skipUntilMs = 0;
}

export async function backfillAskConversationTurnsWithFastPath(
  db: Db,
  opts: { batchSize?: number; nowMs?: number; skipWindowMs?: number; emptyStreakThreshold?: number } = {},
): Promise<{ migrated: number; remaining: number; skipped?: boolean }> {
  const nowMs = opts.nowMs ?? Date.now();
  if (askTurnsBackfillCache.skipUntilMs > 0 && nowMs < askTurnsBackfillCache.skipUntilMs) {
    return { migrated: 0, remaining: 0, skipped: true };
  }

  const res = await backfillAskConversationTurns(db, { batchSize: opts.batchSize });
  const threshold = Math.max(1, Math.trunc(opts.emptyStreakThreshold ?? ASK_TURNS_BACKFILL_EMPTY_STREAK));
  const skipWindowMs = Math.max(1000, Math.trunc(opts.skipWindowMs ?? ASK_TURNS_BACKFILL_SKIP_WINDOW_MS));

  if (res.migrated === 0 && res.remaining === 0) {
    askTurnsBackfillCache.consecutiveEmpty += 1;
    if (askTurnsBackfillCache.consecutiveEmpty >= threshold) {
      askTurnsBackfillCache.skipUntilMs = nowMs + skipWindowMs;
    }
  } else {
    askTurnsBackfillCache.consecutiveEmpty = 0;
    askTurnsBackfillCache.skipUntilMs = 0;
  }
  return res;
}

export interface AskUserTurnSnippet {
  convId: string;
  title: string;
  projectId: string | null;
  updatedAt: string;
  turnIdx: number;
  content: string;
  createdAt: string | null;
}

export async function fetchAskUserTurnsSince(
  db: Db,
  userId: string,
  sinceIso: string,
  opts: { untilIso?: string | null; maxConvs?: number; maxTurnsPerConv?: number } = {},
): Promise<{ turns: AskUserTurnSnippet[]; convCount: number; latestUpdatedAt: string | null }> {
  const maxConvs = opts.maxConvs ?? 30;
  const maxTurnsPerConv = opts.maxTurnsPerConv ?? 200;
  const untilCond = opts.untilIso ? sql`AND updated_at <= ${opts.untilIso}::timestamptz` : sql``;

  const metaRows = (await db.execute(sql`
    SELECT id::text AS id, title, config->>'project_id' AS project_id, updated_at, turns_storage
    FROM ask_conversations
    WHERE user_id = ${userId}::uuid
      AND updated_at > ${sinceIso}::timestamptz
      ${untilCond}
    ORDER BY updated_at ASC
    LIMIT ${maxConvs}
  `)) as unknown as { id: string; title: string; project_id: string | null; updated_at: string; turns_storage: string | null }[];

  if (!metaRows.length) {
    return { turns: [], convCount: 0, latestUpdatedAt: null };
  }

  const latestUpdatedAt = pgToIso(String(metaRows[metaRows.length - 1]!.updated_at)) ?? String(metaRows[metaRows.length - 1]!.updated_at);
  const metaMap = new Map(metaRows.map((m) => [m.id, m]));
  const { tableIds, legacyIds } = partitionByTurnsStorage(metaRows, (m) => m.turns_storage);

  type RawUserTurnRow = { conv_id: string; turn_idx: number; content: string; created_at: string | null };
  const turnRows: RawUserTurnRow[] = [];

  if (tableIds.length) {
    const tableRows = (await db.execute(sql`
      SELECT conv_id, turn_idx, content, created_at
      FROM (
        SELECT
          t.conversation_id::text AS conv_id,
          t.turn_index AS turn_idx,
          left(t.payload->>'content', 2000) AS content,
          t.payload->>'created_at' AS created_at,
          row_number() OVER (PARTITION BY t.conversation_id ORDER BY t.turn_index DESC) AS rn
        FROM ask_conversation_turns t
        WHERE t.conversation_id IN (${sql.join(tableIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND t.role = 'user'
          AND coalesce(t.payload->>'origin', '') = ''
          AND length(coalesce(t.payload->>'content', '')) > 0
      ) sub
      WHERE rn <= ${maxTurnsPerConv}
      ORDER BY conv_id, turn_idx ASC
    `)) as unknown as RawUserTurnRow[];
    turnRows.push(...tableRows);
  }

  if (legacyIds.length) {
    const legacyRows = (await db.execute(sql`
      SELECT conv_id, turn_idx, content, created_at
      FROM (
        SELECT
          ac.id::text AS conv_id,
          (t.ord - 1)::int AS turn_idx,
          left(t.elem->>'content', 2000) AS content,
          t.elem->>'created_at' AS created_at,
          row_number() OVER (PARTITION BY ac.id ORDER BY t.ord DESC) AS rn
        FROM ask_conversations ac
        CROSS JOIN LATERAL jsonb_array_elements(coalesce(ac.turns, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
        WHERE ac.id IN (${sql.join(legacyIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND t.elem->>'role' = 'user'
          AND coalesce(t.elem->>'origin', '') = ''
          AND length(coalesce(t.elem->>'content', '')) > 0
      ) sub
      WHERE rn <= ${maxTurnsPerConv}
      ORDER BY conv_id, turn_idx ASC
    `)) as unknown as RawUserTurnRow[];
    turnRows.push(...legacyRows);
  }

  if (tableIds.length && legacyIds.length) {
    turnRows.sort((a, b) => a.conv_id.localeCompare(b.conv_id) || Number(a.turn_idx) - Number(b.turn_idx));
  }

  const turns: AskUserTurnSnippet[] = [];
  for (const r of turnRows) {
    const m = metaMap.get(r.conv_id);
    if (!m) continue;
    turns.push({
      convId: r.conv_id,
      title: m.title || "",
      projectId: m.project_id ? String(m.project_id) : null,
      updatedAt: pgToIso(String(m.updated_at)) ?? String(m.updated_at),
      turnIdx: Number(r.turn_idx),
      content: String(r.content ?? ""),
      createdAt: r.created_at ? String(r.created_at) : null,
    });
  }

  return { turns, convCount: metaRows.length, latestUpdatedAt };
}
