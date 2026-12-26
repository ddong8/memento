// Unified L1 cache + in-flight coalescing for active user_memories (including optional 1024-dim embeddings)
// shared by Mind Resonance rule & pitfall retrieval to avoid duplicate scans and repeated vector deserialization.
import { and, desc, eq, inArray } from "drizzle-orm";

import type { Db } from "../../db/client";
import { userMemories } from "../../db/pulled/schema";

export const ACTIVE_USER_MEMORIES_L1_TTL_MS = 60_000;
export const ACTIVE_USER_MEMORIES_L1_MAX_USERS = 256;
export const ACTIVE_USER_MEMORIES_LIMIT = 300;
const GLOBAL_USER_EPOCH_MAX = 4096;

export const ACTIVE_USER_MEMORY_CATEGORIES = [
  "rule",
  "rules",
  "preference",
  "pitfall",
  "architecture",
] as const;

export interface ActiveUserMemoryRow {
  id: string;
  key: string;
  category: string;
  content: string;
  source: string;
  treePath: string | null;
  feedbackPos: number | null;
  feedbackNeg: number | null;
  embedding?: number[] | null;
}

interface CacheEpochSnapshot {
  globalEpoch: number;
  dbEpoch: number;
  dbUserEpoch: number;
  globalUserEpoch: number;
}

interface ActiveUserMemoriesCacheEntry {
  expiresAt: number;
  rows: ActiveUserMemoryRow[];
  hasEmbeddings: boolean;
  epochs: CacheEpochSnapshot;
}

interface ActiveUserMemoriesInflightEntry {
  includeEmbedding: boolean;
  epochs: CacheEpochSnapshot;
  promise: Promise<ActiveUserMemoryRow[]>;
}

const ACTIVE_MEMORY_BASE_COLS = {
  id: userMemories.id,
  key: userMemories.key,
  category: userMemories.category,
  content: userMemories.content,
  source: userMemories.source,
  treePath: userMemories.treePath,
  feedbackPos: userMemories.feedbackPos,
  feedbackNeg: userMemories.feedbackNeg,
};

let activeUserMemoriesL1ByDb = new WeakMap<Db, Map<string, ActiveUserMemoriesCacheEntry>>();
let activeUserMemoriesInflightByDb = new WeakMap<Db, Map<string, ActiveUserMemoriesInflightEntry>>();
let activeUserMemoriesDbEpoch = new WeakMap<Db, number>();
let activeUserMemoriesUserEpochByDb = new WeakMap<Db, Map<string, number>>();
const globalUserInvalidationEpoch = new Map<string, number>();
let globalCacheEpoch = 0;
let epochSeq = 0;

function nextEpoch(): number {
  epochSeq += 1;
  return epochSeq;
}

function isCacheableDb(db: Db): boolean {
  return Boolean(db && (typeof db === "object" || typeof db === "function"));
}

function getEpochSnapshot(db: Db, userId: string): CacheEpochSnapshot {
  const dbEpoch = isCacheableDb(db) ? (activeUserMemoriesDbEpoch.get(db) ?? 0) : 0;
  const dbUserEpoch = isCacheableDb(db) ? (activeUserMemoriesUserEpochByDb.get(db)?.get(userId) ?? 0) : 0;
  const globalUserEpoch = globalUserInvalidationEpoch.get(userId) ?? 0;
  return {
    globalEpoch: globalCacheEpoch,
    dbEpoch,
    dbUserEpoch,
    globalUserEpoch,
  };
}

function epochsMatch(a: CacheEpochSnapshot, b: CacheEpochSnapshot): boolean {
  return (
    a.globalEpoch === b.globalEpoch &&
    a.dbEpoch === b.dbEpoch &&
    a.dbUserEpoch === b.dbUserEpoch &&
    a.globalUserEpoch === b.globalUserEpoch
  );
}

function bumpGlobalUserEpoch(userId: string): void {
  globalUserInvalidationEpoch.delete(userId);
  if (globalUserInvalidationEpoch.size >= GLOBAL_USER_EPOCH_MAX) {
    const oldest = globalUserInvalidationEpoch.keys().next().value;
    if (oldest !== undefined) globalUserInvalidationEpoch.delete(oldest);
  }
  globalUserInvalidationEpoch.set(userId, nextEpoch());
}

function bumpDbUserEpoch(db: Db, userId: string): void {
  let userMap = activeUserMemoriesUserEpochByDb.get(db);
  if (!userMap) {
    userMap = new Map();
    activeUserMemoriesUserEpochByDb.set(db, userMap);
  }
  userMap.delete(userId);
  if (userMap.size >= ACTIVE_USER_MEMORIES_L1_MAX_USERS * 4) {
    const oldest = userMap.keys().next().value;
    if (oldest !== undefined) userMap.delete(oldest);
  }
  userMap.set(userId, nextEpoch());
}

function normalizeEmbeddingVector(raw: unknown): number[] | null {
  if (Array.isArray(raw)) {
    return raw.length > 0 ? (raw as number[]) : null;
  }
  if (typeof raw === "string" && raw.length >= 2 && raw[0] === "[" && raw[raw.length - 1] === "]") {
    const body = raw.slice(1, -1).trim();
    if (!body) return null;
    const parts = body.split(",");
    const out = new Array<number>(parts.length);
    for (let i = 0; i < parts.length; i++) {
      const n = Number(parts[i]);
      if (!Number.isFinite(n)) return null;
      out[i] = n;
    }
    return out;
  }
  return null;
}

function writeL1Cache(
  db: Db,
  userId: string,
  rows: ActiveUserMemoryRow[],
  hasEmbeddings: boolean,
  epochs: CacheEpochSnapshot,
  now: number,
): void {
  let dbMap = activeUserMemoriesL1ByDb.get(db);
  if (!dbMap) {
    dbMap = new Map();
    activeUserMemoriesL1ByDb.set(db, dbMap);
  }
  const existing = dbMap.get(userId);
  if (
    existing &&
    !hasEmbeddings &&
    existing.hasEmbeddings &&
    existing.expiresAt > now &&
    epochsMatch(existing.epochs, epochs)
  ) {
    // Do not downgrade an existing valid embedding-enriched cache entry.
    return;
  }
  dbMap.delete(userId);
  if (dbMap.size >= ACTIVE_USER_MEMORIES_L1_MAX_USERS) {
    for (const [k, v] of dbMap) {
      if (v.expiresAt <= now) dbMap.delete(k);
    }
    while (dbMap.size >= ACTIVE_USER_MEMORIES_L1_MAX_USERS) {
      const oldest = dbMap.keys().next().value;
      if (oldest === undefined) break;
      dbMap.delete(oldest);
    }
  }
  dbMap.set(userId, {
    expiresAt: now + ACTIVE_USER_MEMORIES_L1_TTL_MS,
    rows,
    hasEmbeddings,
    epochs,
  });
}

/**
 * Load active `user_memories` rows for Mind Resonance (rules/preferences/pitfalls/architecture)
 * with per-(db, userId) bounded 60s LRU caching and in-flight coalescing so rule & pitfall
 * retrieval within the same activation issue only 1 DB query and deserialize 1024-dim vectors once.
 */
export async function loadActiveUserMemoriesWithEmbeddings(
  db: Db,
  userId: string,
  opts?: { includeEmbedding?: boolean },
): Promise<ActiveUserMemoryRow[]> {
  const includeEmbedding = opts?.includeEmbedding ?? true;
  if (!userId) return [];

  const cacheable = isCacheableDb(db);
  const now = Date.now();
  const startEpochs = getEpochSnapshot(db, userId);

  if (cacheable) {
    const dbMap = activeUserMemoriesL1ByDb.get(db);
    const hit = dbMap?.get(userId);
    if (hit) {
      if (hit.expiresAt <= now || !epochsMatch(hit.epochs, startEpochs)) {
        dbMap!.delete(userId);
      } else if (!includeEmbedding || hit.hasEmbeddings) {
        // Refresh LRU recency and return a shallow copy so callers cannot mutate cached rows order.
        dbMap!.delete(userId);
        dbMap!.set(userId, hit);
        return hit.rows.slice();
      }
    }

    const inflightMap = activeUserMemoriesInflightByDb.get(db);
    const inflight = inflightMap?.get(userId);
    if (
      inflight &&
      epochsMatch(inflight.epochs, startEpochs) &&
      (!includeEmbedding || inflight.includeEmbedding)
    ) {
      const shared = await inflight.promise;
      return shared.slice();
    }
  }

  const reqPromise = (async (): Promise<ActiveUserMemoryRow[]> => {
    const rawRows = (await db
      .select(includeEmbedding ? { ...ACTIVE_MEMORY_BASE_COLS, embedding: userMemories.embedding } : ACTIVE_MEMORY_BASE_COLS)
      .from(userMemories)
      .where(
        and(
          eq(userMemories.userId, userId),
          eq(userMemories.status, "active"),
          eq(userMemories.isFolder, false),
          inArray(userMemories.category, [...ACTIVE_USER_MEMORY_CATEGORIES]),
        ),
      )
      .orderBy(desc(userMemories.updatedAt))
      .limit(ACTIVE_USER_MEMORIES_LIMIT)) as Array<ActiveUserMemoryRow & { embedding?: unknown }>;

    const rows: ActiveUserMemoryRow[] = includeEmbedding
      ? rawRows.map((r) => ({
          ...r,
          embedding: normalizeEmbeddingVector(r.embedding),
        }))
      : rawRows.map((r) => ({ ...r }));

    if (cacheable && epochsMatch(getEpochSnapshot(db, userId), startEpochs)) {
      writeL1Cache(db, userId, rows, includeEmbedding, startEpochs, Date.now());
    }
    return rows;
  })();

  if (cacheable) {
    let inflightMap = activeUserMemoriesInflightByDb.get(db);
    if (!inflightMap) {
      inflightMap = new Map();
      activeUserMemoriesInflightByDb.set(db, inflightMap);
    }
    const entry: ActiveUserMemoriesInflightEntry = {
      includeEmbedding,
      epochs: startEpochs,
      promise: reqPromise,
    };
    inflightMap.set(userId, entry);
    void reqPromise.then(
      () => {
        if (inflightMap!.get(userId) === entry) inflightMap!.delete(userId);
      },
      () => {
        if (inflightMap!.get(userId) === entry) inflightMap!.delete(userId);
      },
    );
  }

  const resolved = await reqPromise;
  return resolved.slice();
}

/**
 * Invalidate cached active user_memories so newly created/updated/superseded/feedback-adjusted
 * memories become visible immediately.
 */
export function invalidateActiveUserMemoriesCache(userId?: string, db?: Db): void {
  if (db !== undefined && isCacheableDb(db)) {
    if (userId) {
      activeUserMemoriesL1ByDb.get(db)?.delete(userId);
      activeUserMemoriesInflightByDb.get(db)?.delete(userId);
      bumpDbUserEpoch(db, userId);
      return;
    }
    activeUserMemoriesL1ByDb.delete(db);
    activeUserMemoriesInflightByDb.delete(db);
    activeUserMemoriesDbEpoch.set(db, nextEpoch());
    return;
  }

  if (userId) {
    bumpGlobalUserEpoch(userId);
    return;
  }

  activeUserMemoriesL1ByDb = new WeakMap();
  activeUserMemoriesInflightByDb = new WeakMap();
  activeUserMemoriesDbEpoch = new WeakMap();
  activeUserMemoriesUserEpochByDb = new WeakMap();
  globalUserInvalidationEpoch.clear();
  globalCacheEpoch = nextEpoch();
}

export function getActiveUserMemoriesCacheSizeForTests(db: Db): number {
  if (!isCacheableDb(db)) return 0;
  return activeUserMemoriesL1ByDb.get(db)?.size ?? 0;
}
