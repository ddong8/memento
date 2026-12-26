// Bounded per-Db L1 cache for active, unmerged machine lookups (device-service, quotas, devices).
import type { Db } from "../db/client";
import { cluster, PREFIX } from "./cluster";
import type { MachineRow } from "./device-merge";

export const MACHINE_LOOKUP_CACHE_TTL_MS = 30_000;
export const MACHINE_LOOKUP_CACHE_MAX = 256;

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

interface DbCacheState {
  dbEpoch: number;
  mutationSeq: number;
  map: Map<string, MachineLookupEntry>;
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

function getOrCreateDbState(db: Db): DbCacheState {
  const dbKey = db as unknown as object;
  let state = cacheByDb.get(dbKey);
  if (!state) {
    state = { dbEpoch: 0, mutationSeq: 0, map: new Map() };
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
