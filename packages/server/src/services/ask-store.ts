// AskConversation persistence, config inference, session reconciliation & orphaned task recovery
// (server/server/services/ask_store.py).
import { randomUUID } from "node:crypto";
import { slimHistoricalToolCall } from "./turn-slim";

import { and, asc, desc, eq, gte, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { askConversations, askConversationTurns, deviceTasks, documents, machines } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { pgToIso } from "../pytime";
import { cleanSessionId, reportedSessionId } from "./agent-ids";
import { resolveMerged, type MachineRow } from "./device-merge";
import { isJunkOrUuidTitle } from "./ingest-service";
import { dropCopiesOfRun, stepsToToolCalls, type TimelineTurn } from "./session-timeline";
import {
  MEDIA_IMAGE_PREFIX,
  signMediaUrl,
  signVideoLinksInText,
  storeImageB64,
  syncConversationStorageRefs,
} from "./storage";
import { signTurnAttachments, type ChatAttachment } from "./chat-attachments";
import { findMachineByIdOrHash, normalizeDeviceName } from "./user-filter";
import { userMachineIds } from "./visibility";
import { markUsageLimit } from "./agent-limits";
import { asObj as asPlainObj } from "../utils/common";

export type AskConversationRow = typeof askConversations.$inferSelect;
export type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type DbOrTx = Db | DbTx;

export const TURNS_STORAGE_TABLE = "table";
export const TURNS_STORAGE_JSONB = "jsonb";
const TURN_INSERT_CHUNK_SIZE = 500;
const TAIL_DEDUP_WINDOW = 20;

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

/** Resolves a conversation's storage mode once and dispatches to the matching reader without scattering checks. */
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

/** Ensures a row-locked conversation is table-backed, performing zero work when already migrated. */
export async function ensureConvTableBackedTx(
  tx: DbOrTx,
  convId: string,
  currentStorage?: string | null,
): Promise<number> {
  if (isTableBackedTurns(currentStorage)) return 0;
  return ensureTurnsInTableTx(tx, convId);
}

/** Updates `ask_conversations` metadata after writing to `ask_conversation_turns`. */
async function markConversationTableBackedTx(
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
async function appendTurnRowsTx(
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

function normalizeTurnObj(turn: unknown): Record<string, unknown> {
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

function buildTurnInsertRow(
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

const DEFAULT_TITLE = "新对话";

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
      // Legacy JSONB fallback while background backfill migrates older conversations.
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
      // Legacy JSONB fallback for turns [start, end)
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

/**
 * Replaces a conversation's turns inside a row-locked transaction in chunks of 500 (avoiding PG's 65,535 bind
 * parameter limit on giant 18k+ turn conversations and skipping identical rows via `IS DISTINCT FROM`).
 * When `opts.alreadyInTable` and `opts.startIndex` are provided (e.g. tail-only append during session sync),
 * only writes `[startIndex .. nextTurns.length - 1]` and skips untouched historical rows completely.
 */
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

/**
 * Truncates turns `[keepCount .. end)` for rewind inside a row-locked transaction, returning only the removed
 * rows for orphan media cleanup without reading or rewriting the kept prefix.
 */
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

/**
 * Background zero-downtime migration worker: finds up to `batchSize` legacy JSONB conversations using the
 * partial index `idx_ask_conv_turns_storage_legacy`, migrates each in its own short row-locked transaction,
 * and returns `{ migrated, remaining }`.
 */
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

/** Resets the ask-turns backfill fast-path cache so the next tick immediately re-scans (e.g. after ZIP import). */
export function resetAskTurnsBackfillCache(): void {
  askTurnsBackfillCache.consecutiveEmpty = 0;
  askTurnsBackfillCache.skipUntilMs = 0;
}

/**
 * Fast-path wrapper around `backfillAskConversationTurns`: once consecutive empty scans confirm
 * zero legacy JSONB rows remain, skips redundant scans for `skipWindowMs` (default 6h) until either
 * the window expires or `resetAskTurnsBackfillCache()` is called after new data import.
 */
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

const MAX_TASK_EVENTS = 800;
const STORED_TASK_EVENTS = 200;
const STORED_EVENT_FIELD_CHARS = 4_000;
const STORED_OUTPUT_CHARS = 40_000;
const SLIM_OUTPUT_CHARS = 20_000;
const RICH_RECENT_TURNS = 40;

export interface AskUserTurnSnippet {
  convId: string;
  title: string;
  projectId: string | null;
  updatedAt: string;
  turnIdx: number;
  content: string;
  createdAt: string | null;
}

/**
 * Lightweight reader for background learning jobs (todos / corrections / dreaming).
 * Step 1 reads only metadata (no TOAST `turns` column) to find updated conversations.
 * Step 2 reads indexed `ask_conversation_turns` directly for migrated conversations (`turns_storage = 'table'`)
 * and falls back to LATERAL jsonb_array_elements only for legacy JSONB conversations.
 */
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

function capEventRecord(ev: unknown): unknown {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ev;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ev as Record<string, unknown>)) {
    if (typeof v === "string" && v.length > STORED_EVENT_FIELD_CHARS) {
      out[k] = `${v.slice(0, STORED_EVENT_FIELD_CHARS)}…[truncated]`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function compactToolCallForStorage(tc: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeToolCallEntry(tc);
  const res = sanitized.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return sanitized;
  const nextRes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(res as Record<string, unknown>)) {
    if (k === "events" && Array.isArray(v)) {
      nextRes[k] = v.slice(-STORED_TASK_EVENTS).map(capEventRecord);
    } else if ((k === "stdout" || k === "stderr" || k === "content") && typeof v === "string" && v.length > STORED_OUTPUT_CHARS) {
      nextRes[k] = v.slice(-STORED_OUTPUT_CHARS);
    } else {
      nextRes[k] = v;
    }
  }
  return { ...sanitized, result: nextRes };
}

export function extractThinkingFromEvents(events: unknown): string {
  if (!Array.isArray(events) || !events.length) return "";
  const parts: string[] = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const rec = ev as Record<string, unknown>;
    if (rec.kind === "thinking" && typeof rec.text === "string" && rec.text) {
      if (parts.length && parts[parts.length - 1] === rec.text) continue;
      parts.push(rec.text);
    }
  }
  if (!parts.length) return "";
  const allSeparateParagraphs = parts.length > 1 && parts.every((p) => !p.endsWith("\n") && p.length > 24);
  return (allSeparateParagraphs ? parts.join("\n\n") : parts.join("")).trim();
}

export function sanitizeToolCallEntry(tc: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...tc };
  if (copy.args && typeof copy.args === "object" && !Array.isArray(copy.args)) {
    const args = { ...(copy.args as Record<string, unknown>) };
    if ("images" in args) {
      if (Array.isArray(args.images)) {
        args.images = args.images.map((_, i) => `<image attachment ${i + 1}>`);
      } else {
        delete args.images;
      }
    }
    if ("attachments" in args) {
      if (Array.isArray(args.attachments)) {
        args.attachments = args.attachments.map((item) => {
          if (!item || typeof item !== "object") return item;
          const a = item as Record<string, unknown>;
          return {
            ...(a.id ? { id: a.id } : {}),
            ...(a.name ? { name: a.name } : {}),
            ...(a.disk_name ? { disk_name: a.disk_name } : {}),
            ...(a.mime ? { mime: a.mime } : {}),
            ...(typeof a.size === "number" ? { size: a.size } : {}),
            ...(a.kind ? { kind: a.kind } : {}),
          };
        });
      } else {
        delete args.attachments;
      }
    }
    copy.args = args;
  }
  return copy;
}

function slimToolCallEntry(tc: Record<string, unknown>): Record<string, unknown> {
  const res = tc.result;
  if (!res || typeof res !== "object" || Array.isArray(res)) return tc;
  const slimRes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(res as Record<string, unknown>)) {
    if (k === "events") continue;
    if ((k === "stdout" || k === "stderr") && typeof v === "string" && v.length > SLIM_OUTPUT_CHARS) {
      slimRes[k] = v.slice(-SLIM_OUTPUT_CHARS);
    } else {
      slimRes[k] = v;
    }
  }
  return { ...tc, result: slimRes };
}

export function buildToolCallFromDeviceTask(
  task: typeof deviceTasks.$inferSelect,
  deviceName?: string | null,
): { toolCall: Record<string, unknown>; thinking: string } {
  const pl = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const cleanPl: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pl)) {
    if (k === "images" || k === "system_prompt_append") continue;
    cleanPl[k] = v;
  }
  const callId = `direct_${String(task.id).replaceAll("-", "").slice(0, 8)}`;
  const events = Array.isArray(task.events) ? task.events.slice(-MAX_TASK_EVENTS) : [];
  const devDisplay = deviceName || task.deviceId || "auto";
  const result = markUsageLimit({
    task_id: String(task.id),
    device_id: task.deviceId,
    device_name: devDisplay,
    action: task.action,
    ...(typeof pl.binary === "string" && pl.binary ? { binary: pl.binary } : {}),
    status: task.status,
    exit_code: task.exitCode,
    stdout: task.stdout || "",
    stderr: task.stderr || "",
    error: task.error,
    session_id: task.sessionId,
    alerts: Array.isArray(task.alerts) ? task.alerts : [],
    events,
  });
  const toolCall: Record<string, unknown> = {
    id: callId,
    tool_call_id: callId,
    name: "run_on_device",
    device_name: devDisplay,
    args: cleanPl,
    action: task.action,
    ...(typeof pl.binary === "string" && pl.binary ? { binary: pl.binary } : {}),
    status: result.status === "succeeded" || result.status === "still_running" ? "executed" : "failed",
    result,
  };
  return { toolCall, thinking: extractThinkingFromEvents(events) };
}

const RECENT_FULL_TURNS = 6;
const MAX_CHECKED_TASK_IDS = 30;

function mergeCheckedTaskIds(existing: unknown, added: Iterable<string>): string[] {
  const prev = Array.isArray(existing) ? existing.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  const next = [...prev];
  const seen = new Set(prev);
  for (const id of added) {
    if (id && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next.slice(-MAX_CHECKED_TASK_IDS);
}


/** An image still inline (data: URI, storage was down when it was pasted) is kept up to this size: past it, every save of
 *  the conversation rewrote megabytes and every page load / poll carried them (the 10-28 225 KB polls) */
export const MAX_INLINE_IMAGE_CHARS = 512 * 1024;

function keepInline(img: string): boolean {
  return !img.startsWith("data:") || img.length <= MAX_INLINE_IMAGE_CHARS;
}

export function sanitizeTurnsForResponse(turns: unknown, secretKey?: string, opts: { slimOlder?: boolean } = {}): TimelineTurn[] {
  if (!Array.isArray(turns)) return [];
  const valid = turns.filter((t): t is TimelineTurn => Boolean(t && typeof t === "object"));
  const slimBefore = opts.slimOlder ? Math.max(0, valid.length - RECENT_FULL_TURNS) : 0;
  return valid.map((t, idx) => {
    const out: TimelineTurn = { ...t };
    const isOlder = idx < slimBefore;
    if (Array.isArray(out.images)) {
      // Inline images only on the recent turns and only small ones; older turns keep their stored links
      const imgs = out.images
        .filter((img): img is string => typeof img === "string" && (isOlder ? !img.startsWith("data:") : keepInline(img)))
        .slice(0, 12);
      out.images = secretKey ? imgs.map((img) => signMediaUrl(img, secretKey)) : imgs;
    }
    if (Array.isArray(out.attachments) && out.attachments.length) {
      out.attachments = signTurnAttachments(out.attachments, secretKey) as unknown as Record<string, unknown>[];
    }
    if (secretKey && typeof out.content === "string") {
      out.content = signVideoLinksInText(out.content, secretKey);
    }
    if (Array.isArray(out.toolCalls) && out.toolCalls.length) {
      out.toolCalls = out.toolCalls.map((tc) => {
        if (!tc || typeof tc !== "object") return tc;
        const clean = sanitizeToolCallEntry(tc as Record<string, unknown>);
        return isOlder ? slimHistoricalToolCall(clean, typeof out.content === "string" ? out.content : "") : clean;
      });
    } else if (Array.isArray(out.steps) && out.steps.length) {
      // Legacy TS turns saved with `steps` instead of `toolCalls`: normalize on read so ExecutionCard renders them.
      const built = stepsToToolCalls(out.steps, {
        idPrefix: `legacy_${idx}`,
        origin: typeof out.execution_mode === "string" && out.execution_mode ? out.execution_mode : "agent",
        stdout: typeof out.content === "string" ? out.content : "",
      });
      out.toolCalls = isOlder ? built.map((tc) => slimHistoricalToolCall(tc, typeof out.content === "string" ? out.content : "")) : built;
    }
    return out;
  });
}

export function extractRealAssistantContent(rawStdout: string | null | undefined, events?: unknown[]): string {
  const stdout = (rawStdout || "").trim();
  if (stdout) return stdout;
  if (!Array.isArray(events) || !events.length) return "";
  const texts: string[] = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const rec = ev as Record<string, unknown>;
    const t = String(rec.type ?? "");
    if ((t === "text" || t === "delta" || t === "assistant" || t === "message" || t === "result") && typeof rec.text === "string" && rec.text.trim()) {
      texts.push(rec.text.trim());
    } else if (typeof rec.content === "string" && (t === "assistant" || t === "message") && rec.content.trim()) {
      texts.push(rec.content.trim());
    }
  }
  return texts.join("\n\n").trim();
}

/** A saved "" model / effort / project / session is a choice (the CLI's own default): only filled when never saved */
const EMPTY_IS_A_CHOICE = new Set(["model", "effort", "project_id", "session_id", "source_device_id"]);
const NO_DEVICE = new Set(["", "auto", "ask_only", "all"]);

const asObj = (v: unknown): Record<string, unknown> => asPlainObj(v, { parseJsonString: true });

/**
 * A conversation's runtime settings (agent, model, effort, project, session, device, folder), filled from its turns
 * where the saved config lacks them: [config, what the turns said] (ask_store.infer_conversation_config). The TS port
 * kept only the device, folder and session, so an older conversation opened without its agent/project/model in the
 * config came back without them (found comparing against the Python tests, 2026-12-04).
 */
export function inferConversationConfigDetail(
  conv: { deviceId?: string | null; cwd?: string | null; config?: unknown; turns?: unknown },
  sampleTurns?: unknown[] | null,
): [Record<string, unknown>, Record<string, unknown>] {
  const cfg = { ...asObj(conv.config) };
  const turns = (sampleTurns ?? (Array.isArray(conv.turns) ? conv.turns : [])) as Record<string, unknown>[];
  // Older turns carry the agent's own session id there; never override an explicit "" choice
  if ((cfg.session_id === undefined || cfg.session_id === null) && !cfg.agent_session_id) {
    for (let i = turns.length - 1; i >= 0; i--) {
      const sid = cleanSessionId(turns[i]?.agent_session_id);
      if (sid) {
        cfg.session_id = sid;
        break;
      }
    }
  }
  if (conv.cwd && !cfg.cwd) cfg.cwd = conv.cwd;

  const existingMode = cfg.execution_mode;
  let modeNeeded = !existingMode || existingMode === "ai";
  if (!modeNeeded && cfg.session_id && (cfg.device_id || conv.deviceId) && (conv.cwd || cfg.cwd)) {
    if (conv.deviceId && !NO_DEVICE.has(conv.deviceId) && (!cfg.device_id || cfg.device_id === "auto")) cfg.device_id = conv.deviceId;
    return [cfg, {}];
  }

  const inferred: Record<string, unknown> = {};
  // The latest answer that recorded its mode decides it, "ai" included: an AI-orchestrated answer's calls name the
  // agent it dispatched (binary "claude", action "shell"), which isn't the conversation's mode
  const lastSaid = [...turns].reverse().find((t) => t && t.role === "assistant" && (t.execution_mode || t.executionMode));
  if (lastSaid && String(lastSaid.execution_mode || lastSaid.executionMode).toLowerCase().trim() === "ai") modeNeeded = false;

  outer: for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!turn || typeof turn !== "object") continue;
    const tMode = String(turn.execution_mode || turn.executionMode || "").toLowerCase().trim();
    if (tMode && tMode !== "ai" && !("execution_mode" in inferred)) inferred.execution_mode = tMode;
    if (turn.model && !("model" in inferred)) inferred.model = String(turn.model);
    if (turn.effort && !("effort" in inferred)) inferred.effort = String(turn.effort);
    const tcs = (Array.isArray(turn.toolCalls) ? turn.toolCalls : Array.isArray(turn.tool_calls) ? turn.tool_calls : []) as unknown[];
    for (let j = tcs.length - 1; j >= 0; j--) {
      const tc = tcs[j];
      if (!tc || typeof tc !== "object") continue;
      const t = tc as Record<string, unknown>;
      const args = asObj(t.args);
      const call = asObj(t.call);
      const res = asObj(t.result);
      const binary = String(args.binary || t.binary || call.binary || res.binary || "").toLowerCase().trim();
      const action = String(res.action || args.action || t.action || call.action || (t.name === "run_on_device" && "command" in args ? "shell" : "") || "").toLowerCase().trim();
      const name = String(t.name || call.name || "").toLowerCase().trim();
      const cmd = String(args.command || args.prompt || t.command || call.command || "").toLowerCase();
      const tcCmd = String(t.command || "").toLowerCase();
      let detected: string | null = null;
      if (binary.includes("claude") || name === "claude" || cmd.includes("[claude") || tcCmd.includes("[claude")) detected = "claude";
      else if (binary.includes("codex") || name === "codex" || cmd.includes("[codex") || tcCmd.includes("[codex")) detected = "codex";
      else if (binary.includes("agy") || binary.includes("antigravity") || name === "antigravity" || cmd.includes("[antigravity") || cmd.includes("[agy")) detected = "antigravity";
      else if (binary.includes("workbuddy") || binary.includes("codebuddy") || name === "workbuddy" || cmd.includes("[workbuddy") || tcCmd.includes("[workbuddy")) detected = "workbuddy";
      else if (binary === "cursor" || binary.includes("cursor-agent") || name === "cursor" || cmd.includes("[cursor") || tcCmd.includes("[cursor")) detected = "cursor";
      else if (binary === "gemini" || binary.includes("gemini-cli") || name === "gemini" || cmd.includes("[gemini") || tcCmd.includes("[gemini")) detected = "gemini";
      else if (binary === "opencode" || binary.includes("opencode") || name === "opencode" || cmd.includes("[opencode") || tcCmd.includes("[opencode")) detected = "opencode";
      else if (binary === "kiro" || binary.includes("kiro") || name === "kiro" || cmd.includes("[kiro") || tcCmd.includes("[kiro")) detected = "kiro";
      else if (binary === "copilot" || binary.includes("copilot") || name === "copilot" || cmd.includes("[copilot") || tcCmd.includes("[copilot")) detected = "copilot";
      else if (action === "shell" || ["bash", "sh", "zsh"].includes(binary) || cmd.includes("[shell")) detected = "shell";
      if (detected && !("execution_mode" in inferred)) inferred.execution_mode = detected;

      const pid = args.project_id || call.project_id || res.project_id;
      if (pid && !("project_id" in inferred)) inferred.project_id = String(pid);
      // Only an id the agent could have made (an older daemon took `\"\"` out of a reply for one)
      const sid =
        cleanSessionId(res.session_id, binary) ||
        reportedSessionId(typeof res.stderr === "string" ? res.stderr : null, binary) ||
        cleanSessionId(args.session_id, binary) ||
        cleanSessionId(call.session_id, binary);
      if (sid && !("session_id" in inferred)) inferred.session_id = sid;
      const mod = args.model || call.model;
      if (mod && !("model" in inferred)) inferred.model = String(mod);
      const eff = args.effort || call.effort;
      if (eff && !("effort" in inferred)) inferred.effort = String(eff);
      const tcCwd = args.cwd || call.cwd;
      if (tcCwd && !("cwd" in inferred)) inferred.cwd = String(tcCwd);
      for (const cand of [res.device_id, res.device_name, t.device_name, args.device_id, call.device_name]) {
        if (cand && !NO_DEVICE.has(String(cand).trim())) {
          if (!("device_id" in inferred)) inferred.device_id = String(cand).trim();
          break;
        }
      }
      if (detected && inferred.session_id && inferred.project_id && inferred.device_id) break;
    }
    if (inferred.execution_mode && inferred.session_id && inferred.project_id && inferred.device_id) break outer;
  }

  if (conv.deviceId && !NO_DEVICE.has(conv.deviceId) && (!cfg.device_id || cfg.device_id === "auto")) cfg.device_id = conv.deviceId;
  if (modeNeeded && inferred.execution_mode) cfg.execution_mode = inferred.execution_mode;
  for (const k of ["project_id", "session_id", "model", "effort", "cwd", "device_id"]) {
    const cur = cfg[k];
    if (EMPTY_IS_A_CHOICE.has(k) && cur !== undefined && cur !== null) continue;
    if ((!cur || (k === "device_id" && cur === "auto")) && inferred[k]) cfg[k] = inferred[k];
  }
  return [cfg, inferred];
}

export function inferConversationConfig(
  conv: { deviceId?: string | null; cwd?: string | null; config?: unknown; turns?: unknown },
  sampleTurns?: unknown[] | null,
): Record<string, unknown> {
  return inferConversationConfigDetail(conv, sampleTurns)[0];
}

export async function resolveConcreteDeviceForConv(
  db: Db,
  user: UserRow,
  requestedDevice: string | null | undefined,
  conv?: { deviceId?: string | null; config?: unknown } | null,
): Promise<{ deviceId: string | null; machineId: string | null; deviceName: string | null }> {
  // "Auto" on a conversation that already ran somewhere stays on that device (the Python server did the same)
  const isAuto = (v: unknown) => !v || ["auto", "cloud", "ask_only", "all"].includes(String(v).trim());
  const convDevice = [conv?.deviceId, (conv?.config as Record<string, unknown> | undefined)?.device_id].find((v) => !isAuto(v));
  const raw = (!isAuto(requestedDevice) ? requestedDevice : convDevice || "") as string;
  const trimmed = String(raw || "").trim();
  if (isAuto(trimmed)) {
    return { deviceId: null, machineId: null, deviceName: null };
  }
  const userMachines = await db
    .select()
    .from(machines)
    .where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)))
    .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`));

  const normReq = normalizeDeviceName(trimmed);
  for (const m of userMachines) {
    if (
      m.id === trimmed ||
      m.collectorTokenHash === trimmed ||
      m.name === trimmed ||
      normalizeDeviceName(m.name) === normReq
    ) {
      return { deviceId: m.collectorTokenHash || m.name, machineId: m.id, deviceName: m.name };
    }
  }
  return { deviceId: trimmed, machineId: null, deviceName: trimmed };
}

export async function getOrCreateConversation(
  db: Db,
  user: UserRow,
  opts: {
    conversationId?: string | null;
    title?: string | null;
    deviceId?: string | null;
    cwd?: string | null;
    config?: Record<string, unknown> | null;
    includeTurns?: boolean;
  } = {},
): Promise<AskConversationMeta> {
  const cid = normalizeUuid(opts.conversationId);
  if (cid) {
    const [existing] = await db
      .select(ASK_CONV_META_COLUMNS)
      .from(askConversations)
      .where(and(eq(askConversations.id, cid), eq(askConversations.userId, user.id)))
      .limit(1);
    if (existing) {
      const nextCfg = {
        ...((existing.config && typeof existing.config === "object" ? existing.config : {}) as Record<string, unknown>),
        ...(opts.config || {}),
      };
      const patch: Partial<typeof askConversations.$inferInsert> = {};
      if (opts.deviceId && opts.deviceId !== existing.deviceId) patch.deviceId = opts.deviceId.slice(0, 255);
      if (opts.cwd && opts.cwd !== existing.cwd) patch.cwd = opts.cwd.slice(0, 500);
      if (opts.config && Object.keys(opts.config).length) patch.config = withoutNul(nextCfg);
      let row = existing;
      if (Object.keys(patch).length) {
        const [updated] = await db
          .update(askConversations)
          .set(patch)
          .where(eq(askConversations.id, existing.id))
          .returning(ASK_CONV_META_COLUMNS);
        if (updated) row = updated;
      }
      if (opts.includeTurns) {
        const turns = await loadConversationTurns(db, row.id, row.turnsStorage);
        return { ...row, turns };
      }
      return row;
    }
  }

  const rawTitle = (opts.title || "").trim().split("\n")[0]!.slice(0, 80);
  const title = rawTitle && !isJunkOrUuidTitle(rawTitle) ? rawTitle : DEFAULT_TITLE;
  const nowIso = new Date().toISOString();
  const [created] = await db
    .insert(askConversations)
    .values({
      id: cid ?? randomUUID(),
      userId: user.id,
      title,
      turns: [],
      turnsStorage: TURNS_STORAGE_TABLE,
      messageCount: 0,
      deviceId: opts.deviceId?.slice(0, 255) ?? null,
      cwd: opts.cwd?.slice(0, 500) ?? null,
      config: withoutNul(opts.config ?? {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning(ASK_CONV_META_COLUMNS);
  return { ...created!, turns: [] };
}

/**
 * Pasted images as stored /api/media/image links (matching Python ask_store.store_images).
 * One that cannot be stored stays as its original data URI so the caller/UI does not lose it.
 */
export async function storeImages(settings: Settings, images: string[] | null | undefined): Promise<string[]> {
  if (!images?.length) return [];
  const out: string[] = [];
  for (const img of images) {
    if (typeof img !== "string" || !img) continue;
    if (img.startsWith("data:image")) {
      const stored = await storeImageB64(settings, img);
      if (keepInline(stored)) out.push(stored); // storage down and too big to keep inline: dropped, not stored in the turns
    } else if (img.startsWith(MEDIA_IMAGE_PREFIX)) {
      out.push(img.split("?", 1)[0]!);
    } else {
      out.push(img);
    }
  }
  return out;
}

export async function appendConversationTurns(
  db: Db,
  convId: string,
  opts: {
    settings?: Settings;
    userId?: string | null;
    question: string;
    answer: string;
    thinking?: string | null;
    toolCalls?: Record<string, unknown>[] | null;
    steps?: Record<string, unknown>[] | null;
    sources?: Record<string, unknown>[] | null;
    images?: string[] | null;
    attachments?: ChatAttachment[] | null;
    userCreatedAt?: string | null;
    startedAt?: string | null;
    assistantCreatedAt?: string | null;
    durationMs?: number | null;
    taskId?: string | null;
    agentSessionId?: string | null;
    model?: string | null;
    executionMode?: string | null;
    switchedFromMode?: string | null;
    forgetSession?: boolean;
    configPatch?: Record<string, unknown> | null;
    deviceId?: string | null;
    cwd?: string | null;
    titleHint?: string | null;
  },
): Promise<{ assistantCreatedAt: string; messageCount: number }> {
  let storedImgs: string[] | undefined;
  if (opts.images?.length) {
    try {
      storedImgs = opts.settings ? await storeImages(opts.settings, opts.images) : opts.images.filter(keepInline);
    } catch {
      storedImgs = opts.images.filter(keepInline);
    }
  }

  const nowIso = new Date().toISOString();
  const assistantAt = opts.assistantCreatedAt || nowIso;
  const startMs = opts.userCreatedAt ? Date.parse(opts.userCreatedAt) : Date.now();
  const cleanToolCalls = Array.isArray(opts.toolCalls) && opts.toolCalls.length
    ? opts.toolCalls.map((tc) => compactToolCallForStorage(tc))
    : Array.isArray(opts.steps) && opts.steps.length
      ? stepsToToolCalls(opts.steps, {
          idPrefix: `run_${randomUUID().slice(0, 8)}`,
          origin: opts.executionMode || "agent",
          prompt: opts.question,
          stdout: opts.answer,
        }).map((tc) => compactToolCallForStorage(tc))
      : [];

  const storedAttachments = Array.isArray(opts.attachments) && opts.attachments.length
    ? opts.attachments.map((att) => ({
        ...att,
        url: typeof att.url === "string" ? att.url.split("?", 1)[0]! : att.url,
      }))
    : undefined;

  const userAt = opts.userCreatedAt || nowIso;
  const userTurn: TimelineTurn = {
    role: "user",
    content: opts.question,
    created_at: userAt,
    ...(storedImgs?.length ? { images: storedImgs } : {}),
    ...(storedAttachments?.length ? { attachments: storedAttachments as unknown as Record<string, unknown>[] } : {}),
  };
  const buildAssistTurn = (calls: Record<string, unknown>[]): TimelineTurn => ({
    role: "assistant",
    content: opts.answer,
    started_at: opts.startedAt || userAt,
    created_at: assistantAt,
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
    ...(calls.length ? { toolCalls: calls } : {}),
    ...(opts.sources?.length ? { sources: opts.sources } : {}),
    ...(opts.durationMs != null ? { duration_ms: opts.durationMs } : {}),
    ...(opts.taskId ? { task_id: opts.taskId } : {}),
    ...(opts.agentSessionId ? { agent_session_id: opts.agentSessionId } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.executionMode ? { execution_mode: opts.executionMode } : {}),
    ...(opts.switchedFromMode ? { switched_from_mode: opts.switchedFromMode } : {}),
  });

  // Row-level lock inside a transaction prevents concurrent turn appends to the same conversation from clobbering each other.
  let ownerUserId: string | null = opts.userId ?? null;
  const result = await db.transaction(async (tx) => {
    // Lock the conversation row without touching legacy TOAST `turns` column upfront.
    const [conv] = await tx
      .select(ASK_CONV_META_COLUMNS)
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!conv) return { assistantCreatedAt: assistantAt, messageCount: 0 };
    if (!ownerUserId && conv.userId) ownerUserId = conv.userId;

    // Lazily migrate legacy JSONB conversations into `ask_conversation_turns` inside this row-locked tx.
    await ensureConvTableBackedTx(tx, convId, conv.turnsStorage);

    const curCfg = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
    const savedTaskIds: string[] = [];
    if (opts.taskId) savedTaskIds.push(opts.taskId);
    for (const tc of cleanToolCalls) {
      const tid = (tc?.result as Record<string, unknown> | undefined)?.task_id;
      if (typeof tid === "string" && tid) savedTaskIds.push(tid);
    }
    const prevProvSessions =
      curCfg.provider_sessions && typeof curCfg.provider_sessions === "object" && !Array.isArray(curCfg.provider_sessions)
        ? { ...(curCfg.provider_sessions as Record<string, string>) }
        : {};
    if (opts.executionMode && opts.executionMode !== "shell") {
      if (opts.forgetSession) {
        delete prevProvSessions[opts.executionMode];
      } else if (opts.agentSessionId) {
        prevProvSessions[opts.executionMode] = opts.agentSessionId;
      }
    }
    const nextCfg: Record<string, unknown> = {
      ...curCfg,
      ...(opts.configPatch || {}),
      ...(opts.forgetSession
        ? { session_id: "", agent_session_id: "" }
        : opts.agentSessionId
          ? { session_id: opts.agentSessionId, agent_session_id: opts.agentSessionId }
          : {}),
      ...(opts.executionMode ? { last_execution_mode: opts.executionMode } : {}),
      ...(Object.keys(prevProvSessions).length ? { provider_sessions: prevProvSessions } : {}),
      ...(savedTaskIds.length ? { _checked_task_ids: mergeCheckedTaskIds(curCfg._checked_task_ids, savedTaskIds) } : {}),
      _turns_compacted: true,
      compact_mode: false,
    };

    let nextTitle = conv.title;
    if (!nextTitle || nextTitle === DEFAULT_TITLE || isJunkOrUuidTitle(nextTitle)) {
      const cand = (opts.titleHint || opts.question || "").trim().split("\n")[0]!.slice(0, 60);
      if (cand && !isJunkOrUuidTitle(cand)) nextTitle = cand;
    }

    // Read ONLY the recent tail rows via PK `(conversation_id, turn_index)` for session-copy deduplication (O(1), zero TOAST).
    const tailDesc = await tx
      .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
      .from(askConversationTurns)
      .where(eq(askConversationTurns.conversationId, convId))
      .orderBy(desc(askConversationTurns.turnIndex))
      .limit(TAIL_DEDUP_WINDOW);
    tailDesc.reverse();

    let totalTurns = tailDesc.length;
    let maxIdx = tailDesc.length ? tailDesc[tailDesc.length - 1]!.turnIndex : -1;
    if (tailDesc.length === TAIL_DEDUP_WINDOW) {
      const [cntRow] = await tx
        .select({
          cnt: sql<number>`count(*)::int`,
          maxIdx: sql<number>`coalesce(max(${askConversationTurns.turnIndex}), -1)::int`,
        })
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, convId));
      totalTurns = Number(cntRow?.cnt ?? tailDesc.length);
      maxIdx = Number(cntRow?.maxIdx ?? maxIdx);
    }

    const tailPayloads = tailDesc.map((r) => normalizeTurnObj(r.payload) as TimelineTurn);
    const droppedTail = dropCopiesOfRun(tailPayloads, opts.question, opts.answer, Number.isFinite(startMs) ? startMs : null);
    const hadSessionCopy = droppedTail.length < tailPayloads.length;

    const newTotal = hadSessionCopy
      ? tailDesc[0]!.turnIndex + droppedTail.length + 2
      : totalTurns + 2;

    // Slim ONLY the 1..4 boundary turns sliding out of the 40-turn rich window (O(1) PK range lookup).
    const newKeepRichFrom = Math.max(0, newTotal - RICH_RECENT_TURNS);
    const boundaryPatches: { turnIndex: number; slimmed: TimelineTurn }[] = [];
    if (newKeepRichFrom > 0) {
      const boundaryStart = Math.max(0, newKeepRichFrom - 4);
      const boundaryRows = await tx
        .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
        .from(askConversationTurns)
        .where(
          and(
            eq(askConversationTurns.conversationId, convId),
            gte(askConversationTurns.turnIndex, boundaryStart),
            lt(askConversationTurns.turnIndex, newKeepRichFrom),
          ),
        )
        .orderBy(asc(askConversationTurns.turnIndex));

      for (const row of boundaryRows) {
        const turn = normalizeTurnObj(row.payload) as TimelineTurn;
        if (!Array.isArray(turn.toolCalls) || !turn.toolCalls.length) continue;
        const slimmedCalls = turn.toolCalls.map((tc) =>
          tc && typeof tc === "object"
            ? slimHistoricalToolCall(slimToolCallEntry(tc as Record<string, unknown>), typeof turn.content === "string" ? turn.content : "")
            : tc,
        );
        const slimmedTurn: TimelineTurn = { ...turn, toolCalls: slimmedCalls };
        if (JSON.stringify(slimmedTurn) !== JSON.stringify(turn)) {
          boundaryPatches.push({ turnIndex: row.turnIndex, slimmed: slimmedTurn });
        }
      }
    }

    const writeAppend = async (calls: Record<string, unknown>[]) => {
      const assistTurn = buildAssistTurn(calls);
      for (const p of boundaryPatches) {
        await tx
          .update(askConversationTurns)
          .set({ payload: withoutNul(p.slimmed) })
          .where(and(eq(askConversationTurns.conversationId, convId), eq(askConversationTurns.turnIndex, p.turnIndex)));
      }

      if (hadSessionCopy) {
        const tailStartIdx = tailDesc[0]!.turnIndex;
        const nextTail = [...droppedTail, userTurn, assistTurn];
        const nextEndIdx = tailStartIdx + nextTail.length;
        await tx
          .delete(askConversationTurns)
          .where(and(eq(askConversationTurns.conversationId, convId), gte(askConversationTurns.turnIndex, nextEndIdx)));
        const rows = nextTail.map((turn, offset) => buildTurnInsertRow(convId, tailStartIdx + offset, turn, nowIso));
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
      } else {
        const nextIdx = Math.max(totalTurns, maxIdx + 1);
        await tx
          .insert(askConversationTurns)
          .values([
            buildTurnInsertRow(convId, nextIdx, userTurn, nowIso),
            buildTurnInsertRow(convId, nextIdx + 1, assistTurn, nowIso),
          ]);
      }

      await markConversationTableBackedTx(tx, convId, newTotal, {
        title: nextTitle,
        config: withoutNul(nextCfg),
        ...(opts.deviceId ? { deviceId: opts.deviceId.slice(0, 255) } : {}),
        ...(opts.cwd ? { cwd: opts.cwd.slice(0, 500) } : {}),
        updatedAt: nowIso,
      });
      return newTotal;
    };

    await tx.execute(sql`SAVEPOINT sp_append_turns`);
    try {
      const messageCount = await writeAppend(cleanToolCalls);
      await tx.execute(sql`RELEASE SAVEPOINT sp_append_turns`);
      return { assistantCreatedAt: assistantAt, messageCount };
    } catch {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_append_turns`);
      await tx.execute(sql`RELEASE SAVEPOINT sp_append_turns`);
      // Fallback without heavy event logs so the reply itself is never lost.
      const messageCount = await writeAppend(cleanToolCalls.map(slimToolCallEntry));
      return { assistantCreatedAt: assistantAt, messageCount };
    }
  });
  if (result.messageCount > 0) {
    await syncConversationStorageRefs(db, convId, ownerUserId, [userTurn, buildAssistTurn([])]).catch(() => {});
  }
  return result;
}

const MODE_TOOL: Record<string, string> = {
  claude: "claude_code",
  codex: "codex",
  antigravity: "antigravity",
  workbuddy: "workbuddy",
  cursor: "cursor",
  gemini: "gemini",
  opencode: "opencode",
  kiro: "kiro",
  copilot: "copilot",
};
const KNOWN_AGENT_TOOLS = new Set(Object.values(MODE_TOOL));

export async function sessionHome(
  db: Db,
  user: UserRow,
  settings: Settings,
  sessionId: string,
): Promise<[string | null, MachineRow] | null> {
  const mids = await userMachineIds(db, user, settings);
  const conds = [
    isNotNull(documents.machineId),
    or(
      sql`${documents.metadata}->>'session_id' = ${sessionId}`,
      sql`${documents.metadata}->>'cascade_id' = ${sessionId}`,
    ),
  ];
  if (mids !== null) {
    if (!mids.length) return null;
    conds.push(inArray(documents.machineId, mids));
  }
  const [row] = await db
    .select({ toolId: documents.toolId, machineId: documents.machineId })
    .from(documents)
    .where(and(...conds))
    .orderBy(desc(documents.updatedAt))
    .limit(1);
  if (!row?.machineId) return null;
  const [m] = await db.select().from(machines).where(eq(machines.id, row.machineId)).limit(1);
  const live = await resolveMerged(db, m);
  return live ? [row.toolId ?? null, live] : null;
}

/**
 * Make the session to resume and the device to run on belong together (Python ask_store.reconcile_session):
 * - A session belonging to a different tool (e.g. antigravity in claude mode) is never resumed.
 * - With no device picked ("auto"), routes to the machine holding the session.
 * - With a specific different device picked, drops the session when allowCrossDevice is false,
 *   or keeps it when allowCrossDevice is true so directAgentStream can carry/compact it.
 */
export async function reconcileSessionDevice(
  db: Db,
  user: UserRow,
  settings: Settings,
  execMode: string,
  deviceId: string | null | undefined,
  sessionId: string | null | undefined,
  opts: { allowCrossDevice?: boolean } = {},
): Promise<[string | null, string | null]> {
  const tool = MODE_TOOL[execMode];
  const dev = deviceId ?? null;
  const sid = sessionId ?? null;
  if (!sid || !tool) return [sid, dev];
  const home = await sessionHome(db, user, settings, sid);
  if (!home) return [sid, dev];
  const [sessionTool, holder] = home;
  if (sessionTool && KNOWN_AGENT_TOOLS.has(sessionTool) && sessionTool !== tool) {
    return [null, dev];
  }
  if (dev && !["auto", "ask_only", "all"].includes(dev)) {
    if (!opts.allowCrossDevice) {
      const target = await resolveMerged(db, await findMachineByIdOrHash(db, settings, dev, user));
      if (target && target.id !== holder.id) return [null, dev];
    }
    return [sid, dev];
  }
  return [sid, holder.collectorTokenHash || dev];
}

export async function reconcileSession(db: Db, convId: string, sessionId: string | null | undefined, binary?: string | null): Promise<void> {
  const clean = cleanSessionId(sessionId, binary);
  if (!clean) return;
  const delta = JSON.stringify(withoutNul({ session_id: clean, agent_session_id: clean }));
  await db.update(askConversations).set({ config: sql`${askConversations.config} || ${delta}::jsonb` })
    .where(and(eq(askConversations.id, convId), sql`NOT (${askConversations.config} @> ${delta}::jsonb)`));
}

async function findRecordedTaskIdsTx(tx: DbOrTx, convId: string, candidateIds: string[]): Promise<Set<string>> {
  if (!candidateIds.length) return new Set();
  const idList = sql.join(candidateIds.map((id) => sql`${id}`), sql`, `);
  const rows = (await tx.execute(sql`
    SELECT
      payload->>'task_id' AS top_tid,
      ARRAY(
        SELECT elem->'result'->>'task_id'
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(payload->'toolCalls') = 'array' THEN payload->'toolCalls' ELSE '[]'::jsonb END
        ) AS elem
        WHERE elem->'result'->>'task_id' IN (${idList})
      ) AS call_tids
    FROM ask_conversation_turns
    WHERE conversation_id = ${convId}::uuid
      AND (
        payload->>'task_id' IN (${idList})
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(payload->'toolCalls') = 'array' THEN payload->'toolCalls' ELSE '[]'::jsonb END
          ) AS elem
          WHERE elem->'result'->>'task_id' IN (${idList})
        )
      )
  `)) as unknown as { top_tid: string | null; call_tids: string[] | null }[];
  const found = new Set<string>();
  for (const r of rows) {
    if (r.top_tid) found.add(r.top_tid);
    if (Array.isArray(r.call_tids)) {
      for (const cid of r.call_tids) if (cid) found.add(cid);
    }
  }
  return found;
}

export async function recordStoppedOrphans(
  db: Db,
  convId: string,
  taskIds: string[],
  reason = "任务已被用户停止。",
): Promise<void> {
  if (!taskIds.length) return;
  const uniqueIds = [...new Set(taskIds.filter(Boolean))];
  if (!uniqueIds.length) return;
  // Batch fetch candidate tasks upfront to avoid N+1 DB queries inside the transaction loop.
  const taskRows = await db.select().from(deviceTasks).where(inArray(deviceTasks.id, uniqueIds));
  if (!taskRows.length) return;
  const taskById = new Map(taskRows.map((t) => [t.id, t]));

  await db.transaction(async (tx) => {
    const [conv] = await tx
      .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!conv) return;
    await ensureConvTableBackedTx(tx, convId, conv.turnsStorage);

    const recorded = await findRecordedTaskIdsTx(tx, convId, uniqueIds);
    const appended: TimelineTurn[] = [];
    for (const tid of uniqueIds) {
      if (recorded.has(tid)) continue;
      const task = taskById.get(tid);
      if (!task) continue;
      const payload = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
      const prompt = String(payload.user_question || payload.prompt || payload.command || "").trim();
      const out = extractRealAssistantContent(task.stdout, Array.isArray(task.events) ? task.events : []);
      const startIso = pgToIso(task.dispatchedAt || task.createdAt) || new Date().toISOString();
      const endIso = pgToIso(task.finishedAt) || new Date().toISOString();
      const { toolCall, thinking } = buildToolCallFromDeviceTask(task);
      const compactedCall = compactToolCallForStorage(toolCall);
      if (prompt) appended.push({ role: "user", content: prompt, created_at: startIso, task_id: tid });
      appended.push({
        role: "assistant",
        content: out ? `${out}\n\n> ⏹ ${reason}` : `⏹ ${reason}`,
        started_at: startIso,
        created_at: endIso,
        ...(thinking ? { thinking } : {}),
        toolCalls: [compactedCall],
        task_id: tid,
        ...(task.sessionId ? { agent_session_id: task.sessionId } : {}),
        ...(typeof payload.model === "string" && payload.model ? { model: payload.model } : {}),
        execution_mode: typeof payload.execution_mode === "string" ? payload.execution_mode : typeof payload.binary === "string" ? payload.binary : task.action,
      });
      recorded.add(tid);
    }

    if (appended.length) {
      await appendTurnRowsTx(tx, convId, appended);
    }
  });
}

const STOPPED_PLACEHOLDER_RE = /^\s*⏹/;

/**
 * A run stopped from the page is recorded at once as "⏹ 任务已被用户停止。" (recordStoppedOrphans); the device's
 * result comes in after. Put what the agent had said and done into that turn, still marked as stopped.
 */
export async function fillStoppedTurn(db: Db, taskId: string): Promise<boolean> {
  const tid = normalizeUuid(taskId);
  if (!tid) return false;
  const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || task.status !== "cancelled") return false;
  const pl = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const convId = typeof pl.conversation_id === "string" ? pl.conversation_id : "";
  const out = extractRealAssistantContent(task.stdout, Array.isArray(task.events) ? task.events : []);
  if (!convId || !out) return false;
  const { toolCall, thinking } = buildToolCallFromDeviceTask(task);
  const compactedCall = compactToolCallForStorage(toolCall);
  return db.transaction(async (tx) => {
    const [conv] = await tx
      .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!conv) return false;
    await ensureConvTableBackedTx(tx, convId, conv.turnsStorage);

    const candidates = await tx
      .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
      .from(askConversationTurns)
      .where(
        and(
          eq(askConversationTurns.conversationId, convId),
          eq(askConversationTurns.role, "assistant"),
          sql`${askConversationTurns.payload}->>'task_id' = ${tid}`,
        ),
      )
      .orderBy(asc(askConversationTurns.turnIndex));
    const target = candidates.find((row) => {
      const p = normalizeTurnObj(row.payload) as TimelineTurn;
      return STOPPED_PLACEHOLDER_RE.test(String(p.content ?? ""));
    });
    if (!target) return false;

    const prev = normalizeTurnObj(target.payload) as TimelineTurn;
    const patched: TimelineTurn = {
      ...prev,
      content: `${out}\n\n> ⏹ 任务已被用户停止。`,
      toolCalls: [compactedCall],
      ...(thinking && !prev.thinking ? { thinking } : {}),
      ...(task.sessionId ? { agent_session_id: task.sessionId } : {}),
    };
    await tx
      .update(askConversationTurns)
      .set({ payload: withoutNul(patched) })
      .where(and(eq(askConversationTurns.conversationId, convId), eq(askConversationTurns.turnIndex, target.turnIndex)));
    await tx.update(askConversations).set({ updatedAt: new Date().toISOString() }).where(eq(askConversations.id, convId));
    return true;
  });
}

export async function recoverOrphanedTasksForConv(db: Db, convId: string): Promise<number> {
  // Fast zero-TOAST precheck: only query candidate task IDs + lightweight conv.config first.
  const [taskMeta, convMetaRows] = await Promise.all([
    db
      .select({ id: deviceTasks.id })
      .from(deviceTasks)
      .where(
        and(
          sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`,
          inArray(deviceTasks.status, ["succeeded", "failed", "timeout", "cancelled", "still_running"]),
        ),
      )
      .orderBy(desc(deviceTasks.finishedAt))
      .limit(10),
    db.select({ id: askConversations.id, config: askConversations.config }).from(askConversations).where(eq(askConversations.id, convId)).limit(1),
  ]);

  const convMeta = convMetaRows[0];
  if (!convMeta || !taskMeta.length) return 0;

  const cfg = (convMeta.config && typeof convMeta.config === "object" ? convMeta.config : {}) as Record<string, unknown>;
  const checkedSet = new Set(
    Array.isArray(cfg._checked_task_ids) ? cfg._checked_task_ids.filter((x): x is string => typeof x === "string") : [],
  );
  const uncheckedIds = taskMeta.map((t) => t.id).filter((id) => !checkedSet.has(id));
  if (!uncheckedIds.length) return 0;

  // Only when an unchecked task ID exists do we fetch candidate task payloads, then lock the conversation row
  // inside a transaction (SELECT ... FOR UPDATE) so concurrent appendConversationTurns writes are never clobbered.
  const tasks = await db.select().from(deviceTasks).where(inArray(deviceTasks.id, uncheckedIds)).orderBy(desc(deviceTasks.finishedAt));

  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: askConversations.id, config: askConversations.config, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!locked) return 0;

    const latestCfg = (locked.config && typeof locked.config === "object" ? locked.config : {}) as Record<string, unknown>;
    const latestChecked = new Set(
      Array.isArray(latestCfg._checked_task_ids) ? latestCfg._checked_task_ids.filter((x): x is string => typeof x === "string") : [],
    );
    const pendingTasks = tasks.filter((t) => !latestChecked.has(t.id));
    if (!pendingTasks.length) return 0;

    await ensureConvTableBackedTx(tx, convId, locked.turnsStorage);

    const existingTaskIds = await findRecordedTaskIdsTx(
      tx,
      convId,
      pendingTasks.map((t) => t.id),
    );
    const recentTail = await tailTurns(tx, convId, 4, TURNS_STORAGE_TABLE);
    const appended: TimelineTurn[] = [];

    let recovered = 0;
    let nextSession: string | null = null;
    for (const t of [...pendingTasks].reverse()) {
      if (existingTaskIds.has(t.id)) continue;
      const pl = (t.payload && typeof t.payload === "object" ? t.payload : {}) as Record<string, unknown>;
      const prompt = String(pl.user_question || pl.prompt || pl.command || "").trim();
      const answer = extractRealAssistantContent(t.stdout, Array.isArray(t.events) ? t.events : []) || t.error || `任务状态：${t.status}`;
      const startIso = pgToIso(t.dispatchedAt || t.createdAt) || new Date().toISOString();
      const endIso = pgToIso(t.finishedAt) || new Date().toISOString();
      const durMs = Math.max(0, Date.parse(endIso) - Date.parse(startIso));
      const { toolCall, thinking } = buildToolCallFromDeviceTask(t);
      const compactedCall = compactToolCallForStorage(toolCall);
      const tailWindow = [...recentTail, ...appended].slice(-4);
      if (prompt && !tailWindow.some((x) => x.role === "user" && x.content.trim() === prompt)) {
        appended.push({ role: "user", content: prompt, created_at: startIso, task_id: t.id });
      }
      appended.push({
        role: "assistant",
        content: answer,
        started_at: startIso,
        created_at: endIso,
        ...(Number.isFinite(durMs) ? { duration_ms: durMs } : {}),
        ...(thinking ? { thinking } : {}),
        toolCalls: [compactedCall],
        task_id: t.id,
        ...(t.sessionId ? { agent_session_id: t.sessionId } : {}),
        ...(typeof pl.model === "string" && pl.model ? { model: pl.model } : {}),
        execution_mode: typeof pl.execution_mode === "string" ? pl.execution_mode : typeof pl.binary === "string" ? pl.binary : t.action,
      });
      if (t.sessionId) nextSession = t.sessionId;
      existingTaskIds.add(t.id);
      recovered++;
    }

    const nextCfg: Record<string, unknown> = {
      ...latestCfg,
      _checked_task_ids: mergeCheckedTaskIds(
        latestCfg._checked_task_ids,
        pendingTasks.map((t) => t.id),
      ),
    };
    if (recovered > 0) {
      if (nextSession) {
        nextCfg.session_id = nextSession;
        nextCfg.agent_session_id = nextSession;
      }
      await appendTurnRowsTx(tx, convId, appended, { config: withoutNul(nextCfg) });
    } else {
      // Persist checked IDs without changing updatedAt so ETag 304 stays valid and future reads skip TOAST completely.
      await tx.update(askConversations).set({ config: withoutNul(nextCfg) }).where(eq(askConversations.id, convId));
    }
    return recovered;
  });
}

export async function recoverFinishedTaskHook(db: Db, taskId: string, watched: boolean): Promise<void> {
  if (watched) return;
  const tid = normalizeUuid(taskId);
  if (!tid) return;
  const [task] = await db.select({ payload: deviceTasks.payload }).from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  const pl = (task?.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const convId = normalizeUuid(typeof pl.conversation_id === "string" ? pl.conversation_id : null);
  if (convId) await recoverOrphanedTasksForConv(db, convId);
}
