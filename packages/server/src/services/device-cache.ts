// Bounded per-Db L1 cache for active, unmerged machine lookups & active list (device-service, quotas, devices).
import { and, desc, eq, isNull, sql } from "drizzle-orm";

import type { Db } from "../db/client";
import { machines } from "../db/pulled/schema";
import { pgMs } from "../pytime";
import { cluster, PREFIX } from "./cluster";
import type { MachineRow } from "./device-merge";

export const MACHINE_LOOKUP_CACHE_TTL_MS = 30_000;
export const MACHINE_LOOKUP_CACHE_MAX = 256;
export const ACTIVE_MACHINES_LIST_CACHE_TTL_MS = 15_000;

const MACHINE_LOOKUP_BUST_CHANNEL = `${PREFIX}machine-lookup-bust`;
const MACHINE_EPOCH_MAX = 4096;

interface MachineLookupEntry {
  expiresAt: number;
  row: MachineRow;
  dbEpoch: number;
  globalEpoch: number;
  globalKeyEpoch: number;
  globalIdEpoch: number;
  globalHashEpoch: number;
}

interface ActiveMachinesListEntry {
  expiresAt: number;
  rows: MachineRow[];
  dbEpoch: number;
  listEpoch: number;
  globalEpoch: number;
  globalListEpoch: number;
}

interface DbCacheState {
  dbEpoch: number;
  listEpoch: number;
  mutationSeq: number;
  map: Map<string, MachineLookupEntry>;
  activeList: ActiveMachinesListEntry | null;
  activeListInflight: { key: string; promise: Promise<MachineRow[]> } | null;
}

export interface MachineLookupSnapshot {
  dbEpoch: number;
  mutationSeq: number;
  globalEpoch: number;
  globalKeyEpoch: number;
}

const cacheByDb = new WeakMap<object, DbCacheState>();
const globalTargetEpochs = new Map<string, number>();
let globalEpoch = 0;
let globalListEpoch = 0;

function getOrCreateDbState(db: Db): DbCacheState {
  const dbKey = db as unknown as object;
  let state = cacheByDb.get(dbKey);
  if (!state) {
    state = { dbEpoch: 0, listEpoch: 0, mutationSeq: 0, map: new Map(), activeList: null, activeListInflight: null };
    cacheByDb.set(dbKey, state);
  }
  return state;
}

function bumpGlobalTargetEpoch(target: string): void {
  if (!target) return;
  const prev = globalTargetEpochs.get(target) ?? 0;
  globalTargetEpochs.delete(target);
  globalTargetEpochs.set(target, prev + 1);
  while (globalTargetEpochs.size > MACHINE_EPOCH_MAX) {
    const oldest = globalTargetEpochs.keys().next().value;
    if (oldest === undefined) break;
    globalTargetEpochs.delete(oldest);
  }
}

cluster.on(MACHINE_LOOKUP_BUST_CHANNEL, (_ch, msg) => {
  globalListEpoch += 1;
  if (msg.all === true) {
    globalEpoch += 1;
    globalTargetEpochs.clear();
    return;
  }
  const key = typeof msg.key === "string" ? msg.key : "";
  if (key) {
    bumpGlobalTargetEpoch(key);
    if (!key.startsWith("tok:") && !key.startsWith("q:")) {
      bumpGlobalTargetEpoch(machineTokenLookupKey(key));
    }
  }
});

export function machineTokenLookupKey(collectorTokenHash: string): string {
  return `tok:${collectorTokenHash}`;
}

export function machineScopedLookupKey(scope: string, deviceId: string): string {
  return `q:${scope}:${deviceId}`;
}

/** Only cache confirmed active (isArchived === false) and unmerged (mergedInto == null) machines. */
export function isCacheableMachine(row: MachineRow | null | undefined): row is MachineRow {
  return Boolean(row && row.id && row.collectorTokenHash && row.isArchived === false && row.mergedInto == null);
}

export function captureMachineLookupSnapshot(db: Db, key: string): MachineLookupSnapshot {
  const state = getOrCreateDbState(db);
  return {
    dbEpoch: state.dbEpoch,
    mutationSeq: state.mutationSeq,
    globalEpoch,
    globalKeyEpoch: globalTargetEpochs.get(key) ?? 0,
  };
}

function isEntryFresh(key: string, entry: MachineLookupEntry, state: DbCacheState, nowMs: number): boolean {
  if (entry.expiresAt <= nowMs) return false;
  if (entry.dbEpoch !== state.dbEpoch || entry.globalEpoch !== globalEpoch) return false;
  if ((globalTargetEpochs.get(key) ?? 0) !== entry.globalKeyEpoch) return false;
  if ((globalTargetEpochs.get(entry.row.id) ?? 0) !== entry.globalIdEpoch) return false;
  if ((globalTargetEpochs.get(entry.row.collectorTokenHash) ?? 0) !== entry.globalHashEpoch) return false;
  return true;
}

export function getCachedMachine(db: Db, key: string): MachineRow | null {
  const state = cacheByDb.get(db as unknown as object);
  if (!state) return null;
  const entry = state.map.get(key);
  if (!entry) return null;
  const nowMs = Date.now();
  if (!isEntryFresh(key, entry, state, nowMs)) {
    state.map.delete(key);
    return null;
  }
  state.map.delete(key);
  state.map.set(key, entry);
  return { ...entry.row };
}

export function setCachedMachine(
  db: Db,
  key: string,
  row: MachineRow | null | undefined,
  snapshot?: MachineLookupSnapshot,
): void {
  if (!isCacheableMachine(row)) return;
  const state = getOrCreateDbState(db);
  if (snapshot) {
    if (
      state.dbEpoch !== snapshot.dbEpoch ||
      state.mutationSeq !== snapshot.mutationSeq ||
      globalEpoch !== snapshot.globalEpoch ||
      (globalTargetEpochs.get(key) ?? 0) !== snapshot.globalKeyEpoch
    ) {
      return;
    }
  }
  const nowMs = Date.now();
  state.map.delete(key);
  if (state.map.size >= MACHINE_LOOKUP_CACHE_MAX) {
    for (const [k, existing] of state.map) {
      if (!isEntryFresh(k, existing, state, nowMs)) {
        state.map.delete(k);
      }
    }
    while (state.map.size >= MACHINE_LOOKUP_CACHE_MAX) {
      const oldest = state.map.keys().next().value;
      if (oldest === undefined) break;
      state.map.delete(oldest);
    }
  }
  state.map.set(key, {
    expiresAt: nowMs + MACHINE_LOOKUP_CACHE_TTL_MS,
    row: { ...row },
    dbEpoch: state.dbEpoch,
    globalEpoch,
    globalKeyEpoch: globalTargetEpochs.get(key) ?? 0,
    globalIdEpoch: globalTargetEpochs.get(row.id) ?? 0,
    globalHashEpoch: globalTargetEpochs.get(row.collectorTokenHash) ?? 0,
  });
}

function isActiveListFresh(entry: ActiveMachinesListEntry, state: DbCacheState, nowMs: number): boolean {
  return (
    entry.expiresAt > nowMs &&
    entry.dbEpoch === state.dbEpoch &&
    entry.listEpoch === state.listEpoch &&
    entry.globalEpoch === globalEpoch &&
    entry.globalListEpoch === globalListEpoch
  );
}

function heartbeatSortMs(ts: string | null | undefined): number {
  return pgMs(ts) ?? 0;
}

/**
 * Short-lived (15s) per-Db L1 cache for active, unmerged machines (`merged_into IS NULL AND is_archived = false`),
 * ordered by `coalesce(last_heartbeat, '1970-01-01'::timestamptz) DESC`.
 * Always returns a shallow copy of the array and rows so callers cannot mutate cached state.
 * Coalesces concurrent cold misses per Db and invalidates immediately on any `invalidateMachineLookupCache` call.
 */
export async function listActiveMachinesCached(db: Db): Promise<MachineRow[]> {
  const state = getOrCreateDbState(db);
  const nowMs = Date.now();
  if (state.activeList) {
    if (isActiveListFresh(state.activeList, state, nowMs)) {
      return state.activeList.rows.map((r) => ({ ...r }));
    }
    state.activeList = null;
  }

  const dbEpochSnap = state.dbEpoch;
  const listEpochSnap = state.listEpoch;
  const globalEpochSnap = globalEpoch;
  const globalListEpochSnap = globalListEpoch;
  const inflightKey = `${dbEpochSnap}:${listEpochSnap}:${globalEpochSnap}:${globalListEpochSnap}`;

  if (state.activeListInflight && state.activeListInflight.key === inflightKey) {
    const shared = await state.activeListInflight.promise;
    return shared.map((r) => ({ ...r }));
  }

  const promise = (async (): Promise<MachineRow[]> => {
    const rows = await db
      .select()
      .from(machines)
      .where(and(isNull(machines.mergedInto), eq(machines.isArchived, false)))
      .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`));
    const cloned = rows.map((r) => ({ ...r }));
    if (
      state.dbEpoch === dbEpochSnap &&
      state.listEpoch === listEpochSnap &&
      globalEpoch === globalEpochSnap &&
      globalListEpoch === globalListEpochSnap
    ) {
      state.activeList = {
        expiresAt: Date.now() + ACTIVE_MACHINES_LIST_CACHE_TTL_MS,
        rows: cloned,
        dbEpoch: dbEpochSnap,
        listEpoch: listEpochSnap,
        globalEpoch: globalEpochSnap,
        globalListEpoch: globalListEpochSnap,
      };
    }
    return cloned;
  })();

  state.activeListInflight = { key: inflightKey, promise };
  try {
    const rows = await promise;
    return rows.map((r) => ({ ...r }));
  } finally {
    if (state.activeListInflight?.promise === promise) {
      state.activeListInflight = null;
    }
  }
}

/**
 * Refresh cached entries pointing to `row.id` after an in-place heartbeat/collectStatus/version update.
 * If the updated row is no longer active/unmerged, evicts all entries matching that machine instead.
 */
export function refreshCachedMachineById(
  db: Db,
  row: MachineRow,
  opts?: { ensureTokenKey?: boolean },
): void {
  const machineId = row.id;
  if (!isCacheableMachine(row)) {
    invalidateMachineLookupCache(db, machineId, { broadcast: false });
    return;
  }
  const state = getOrCreateDbState(db);
  const nowMs = Date.now();
  for (const [k, entry] of [...state.map.entries()]) {
    if (entry.row.id !== row.id) continue;
    if (!isEntryFresh(k, entry, state, nowMs)) {
      state.map.delete(k);
      continue;
    }
    state.map.delete(k);
    state.map.set(k, {
      ...entry,
      expiresAt: nowMs + MACHINE_LOOKUP_CACHE_TTL_MS,
      row: { ...row },
      globalIdEpoch: globalTargetEpochs.get(row.id) ?? 0,
      globalHashEpoch: globalTargetEpochs.get(row.collectorTokenHash) ?? 0,
    });
  }
  if (state.activeList) {
    if (!isActiveListFresh(state.activeList, state, nowMs)) {
      state.activeList = null;
    } else {
      const idx = state.activeList.rows.findIndex((r) => r.id === row.id);
      if (idx >= 0) {
        const nextRows = state.activeList.rows.map((r, i) => (i === idx ? { ...row } : r));
        nextRows.sort((a, b) => heartbeatSortMs(b.lastHeartbeat) - heartbeatSortMs(a.lastHeartbeat));
        state.activeList = { ...state.activeList, rows: nextRows };
      } else {
        // Machine not present in cached active list (e.g. newly created or unarchived): invalidate list to avoid stale omission.
        state.listEpoch += 1;
        state.activeList = null;
        state.activeListInflight = null;
      }
    }
  }
  if (opts?.ensureTokenKey) {
    setCachedMachine(db, machineTokenLookupKey(row.collectorTokenHash), row);
  }
}

export function invalidateMachineLookupCache(
  db?: Db | null,
  key?: string | null,
  opts?: { broadcast?: boolean },
): void {
  const shouldBroadcast = opts?.broadcast !== false;
  if (db) {
    const state = getOrCreateDbState(db);
    state.mutationSeq += 1;
    state.listEpoch += 1;
    state.activeList = null;
    state.activeListInflight = null;
    if (key) {
      const tokKey = key.startsWith("tok:") || key.startsWith("q:") ? key : machineTokenLookupKey(key);
      for (const [k, entry] of [...state.map.entries()]) {
        if (k === key || k === tokKey || entry.row.id === key || entry.row.collectorTokenHash === key) {
          state.map.delete(k);
        }
      }
      if (shouldBroadcast) {
        cluster.publish(MACHINE_LOOKUP_BUST_CHANNEL, { key });
      }
      return;
    }
    state.dbEpoch += 1;
    state.map.clear();
    if (shouldBroadcast) {
      cluster.publish(MACHINE_LOOKUP_BUST_CHANNEL, { all: true });
    }
    return;
  }

  globalListEpoch += 1;
  if (key) {
    bumpGlobalTargetEpoch(key);
    if (!key.startsWith("tok:") && !key.startsWith("q:")) {
      bumpGlobalTargetEpoch(machineTokenLookupKey(key));
    }
    if (shouldBroadcast) {
      cluster.publish(MACHINE_LOOKUP_BUST_CHANNEL, { key });
    }
    return;
  }

  globalEpoch += 1;
  globalTargetEpochs.clear();
  if (shouldBroadcast) {
    cluster.publish(MACHINE_LOOKUP_BUST_CHANNEL, { all: true });
  }
}

export function clearMachineLookupCacheForTests(db?: Db | null): void {
  invalidateMachineLookupCache(db, undefined, { broadcast: false });
}
