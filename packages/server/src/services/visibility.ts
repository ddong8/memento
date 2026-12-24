// Whose data a user sees (services/enterprise_policy.py sees_all, services/user_filter.py).
import { eq, inArray, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { machines } from "../db/pulled/schema";
import { cluster, PREFIX } from "./cluster";

export const USER_MACHINE_IDS_CACHE_TTL_MS = 20_000;
export const USER_MACHINE_IDS_CACHE_MAX = 512;
const MACHINE_IDS_BUST_CHANNEL = `${PREFIX}user-machine-ids-bust`;
const MACHINE_IDS_EPOCH_MAX = 10_000;

interface MachineIdsCacheEntry {
  ids: string[];
  expiresAt: number;
  epoch: number;
  globalEpoch: number;
}

// Per-Db bounded L1 cache for userMachineIds() (positive non-empty arrays only; WeakMap isolates mock Dbs in tests).
const machineIdsCacheByDb = new WeakMap<object, Map<string, MachineIdsCacheEntry>>();
const userMachineIdsEpoch = new Map<string, number>();
let globalMachineIdsEpoch = 0;

function bumpLocalMachineIdsEpoch(userId: string): void {
  if (!userId) return;
  const prev = userMachineIdsEpoch.get(userId) ?? 0;
  userMachineIdsEpoch.delete(userId);
  userMachineIdsEpoch.set(userId, prev + 1);
  while (userMachineIdsEpoch.size > MACHINE_IDS_EPOCH_MAX) {
    const oldest = userMachineIdsEpoch.keys().next().value;
    if (oldest === undefined) break;
    userMachineIdsEpoch.delete(oldest);
  }
}

cluster.on(MACHINE_IDS_BUST_CHANNEL, (_ch, msg) => {
  if (msg.all === true) {
    globalMachineIdsEpoch += 1;
    userMachineIdsEpoch.clear();
    return;
  }
  const uid = typeof msg.user_id === "string" ? msg.user_id : "";
  if (uid) bumpLocalMachineIdsEpoch(uid);
});

export function invalidateUserMachineIdsCache(userId?: string | null, opts?: { broadcast?: boolean }): void {
  if (userId) {
    bumpLocalMachineIdsEpoch(userId);
    if (opts?.broadcast !== false) {
      cluster.publish(MACHINE_IDS_BUST_CHANNEL, { user_id: userId });
    }
    return;
  }
  globalMachineIdsEpoch += 1;
  userMachineIdsEpoch.clear();
  if (opts?.broadcast !== false) {
    cluster.publish(MACHINE_IDS_BUST_CHANNEL, { all: true });
  }
}

export function clearUserMachineIdsCacheForTests(): void {
  globalMachineIdsEpoch += 1;
  userMachineIdsEpoch.clear();
}

function getCachedMachineIds(db: Db, userId: string): string[] | null {
  const map = machineIdsCacheByDb.get(db as unknown as object);
  if (!map) return null;
  const entry = map.get(userId);
  if (!entry) return null;
  const curEpoch = userMachineIdsEpoch.get(userId) ?? 0;
  if (entry.globalEpoch !== globalMachineIdsEpoch || entry.epoch !== curEpoch || entry.expiresAt <= Date.now()) {
    map.delete(userId);
    return null;
  }
  map.delete(userId);
  map.set(userId, entry);
  return [...entry.ids];
}

function setCachedMachineIds(db: Db, userId: string, ids: string[], expectedEpoch: number, expectedGlobalEpoch: number): void {
  // Never cache empty arrays so a user's newly registered first device becomes visible immediately.
  if (!ids.length) return;
  if (globalMachineIdsEpoch !== expectedGlobalEpoch || (userMachineIdsEpoch.get(userId) ?? 0) !== expectedEpoch) {
    return;
  }
  const dbKey = db as unknown as object;
  let map = machineIdsCacheByDb.get(dbKey);
  if (!map) {
    map = new Map();
    machineIdsCacheByDb.set(dbKey, map);
  }
  const now = Date.now();
  map.delete(userId);
  if (map.size >= USER_MACHINE_IDS_CACHE_MAX) {
    for (const [k, e] of map) {
      if (e.expiresAt <= now || e.globalEpoch !== globalMachineIdsEpoch || e.epoch !== (userMachineIdsEpoch.get(k) ?? 0)) {
        map.delete(k);
      }
    }
    while (map.size >= USER_MACHINE_IDS_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(userId, {
    ids: [...ids],
    expiresAt: now + USER_MACHINE_IDS_CACHE_TTL_MS,
    epoch: expectedEpoch,
    globalEpoch: expectedGlobalEpoch,
  });
}

export const isAdmin = (u: Pick<UserRow, "role">) => u.role === "admin" || u.role === "owner";

/** Admins and owners see everyone's unless MEMENTO_ADMIN_SCOPE=own. */
export const seesAll = (u: Pick<UserRow, "role">, settings: Settings) => isAdmin(u) && (settings.adminScope || "all").trim().toLowerCase() !== "own";

/** The user's machine ids, or null when they see every machine. */
export async function userMachineIds(db: Db, user: UserRow, settings: Settings): Promise<string[] | null> {
  if (seesAll(user, settings)) return null;
  const cached = getCachedMachineIds(db, user.id);
  if (cached) return cached;
  const epochBefore = userMachineIdsEpoch.get(user.id) ?? 0;
  const globalBefore = globalMachineIdsEpoch;
  const rows = await db.select({ id: machines.id }).from(machines).where(eq(machines.userId, user.id));
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    setCachedMachineIds(db, user.id, ids, epochBefore, globalBefore);
  }
  return ids;
}

/** apply_user_filter: no condition when null; an empty list matches nothing (as SQL `IN ()` would). */
export function machineFilter(ids: string[] | null, col: PgColumn): SQL | undefined {
  if (ids === null) return undefined;
  return ids.length ? inArray(col, ids) : (eq(col, "00000000-0000-0000-0000-000000000000") as SQL);
}
