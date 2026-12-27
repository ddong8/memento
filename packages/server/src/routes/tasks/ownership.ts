// Task ownership L1 cache, single-flight lookup, WS device auth & capabilities deduplication
// extracted from routes/tasks.ts.
import { and, desc, eq, isNull, or, sql, type SQL } from "drizzle-orm";

import { cacheDeletePrefix } from "../../cache";
import type { Settings } from "../../config";
import type { Deps } from "../../context";
import type { Db } from "../../db/client";
import { deviceTasks, machines, users } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { normalizeUuid } from "../../http";
import type { MachineRow } from "../../services/device-merge";
import { getCachedDeviceCapabilities, setDeviceCapabilities } from "../../services/device-reports";
import { publishEventThrottled } from "../../services/sse";
import { normalizeDeviceName } from "../../services/user-filter";
import { seesAll } from "../../services/visibility";
import { safeEqual } from "../../utils/common";

export const TASK_OWNER_CACHE_MAX = 4096;
export const TASK_OWNER_CACHE_TTL_MS = 10 * 60_000;

export type DeviceOwnerIdentity = Pick<MachineRow, "id" | "collectorTokenHash" | "name" | "userId">;

export interface TaskOwnerEntry {
  deviceId: string | null;
  machineId: string | null;
  userId: string | null;
  expiresAt: number;
  epoch: number;
}

export interface SaveFinishedTaskOptions {
  ownerMachine?: DeviceOwnerIdentity;
  ownerDeviceId?: string;
}

// Per-Db bounded L1 cache of positive verified task ownership (`taskId -> owner identity`).
// Strictly positive-only: unknown or unauthorized taskIds are NEVER cached.
const taskOwnerCacheByDb = new WeakMap<object, Map<string, TaskOwnerEntry>>();
const inflightTaskOwnerByDb = new WeakMap<object, Map<string, Promise<TaskOwnerEntry | null>>>();
let taskOwnerCacheEpoch = 0;

export function clearTaskOwnerCacheForTests(): void {
  taskOwnerCacheEpoch += 1;
}

export function getCachedTaskOwner(db: Db, taskId: string): TaskOwnerEntry | null {
  const map = taskOwnerCacheByDb.get(db as unknown as object);
  if (!map) return null;
  const entry = map.get(taskId);
  if (!entry) return null;
  if (entry.epoch !== taskOwnerCacheEpoch || entry.expiresAt <= Date.now()) {
    map.delete(taskId);
    return null;
  }
  map.delete(taskId);
  map.set(taskId, entry);
  return entry;
}

export function setCachedTaskOwner(
  db: Db,
  taskId: string,
  owner: { deviceId: string | null; machineId: string | null; userId: string | null },
): void {
  const dbKey = db as unknown as object;
  let map = taskOwnerCacheByDb.get(dbKey);
  if (!map) {
    map = new Map();
    taskOwnerCacheByDb.set(dbKey, map);
  }
  const now = Date.now();
  map.delete(taskId);
  if (map.size >= TASK_OWNER_CACHE_MAX) {
    for (const [k, v] of map) {
      if (v.epoch !== taskOwnerCacheEpoch || v.expiresAt <= now) map.delete(k);
    }
    while (map.size >= TASK_OWNER_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(taskId, {
    deviceId: owner.deviceId,
    machineId: owner.machineId,
    userId: owner.userId,
    expiresAt: now + TASK_OWNER_CACHE_TTL_MS,
    epoch: taskOwnerCacheEpoch,
  });
}

export function deleteCachedTaskOwner(db: Db, taskId: string): void {
  const uuid = normalizeUuid(taskId);
  if (!uuid) return;
  taskOwnerCacheByDb.get(db as unknown as object)?.delete(uuid);
}

export async function lookupTaskOwner(db: Db, uuid: string, machineIdForDiag?: string): Promise<TaskOwnerEntry | null> {
  const cached = getCachedTaskOwner(db, uuid);
  if (cached) return cached;
  const dbKey = db as unknown as object;
  let inflight = inflightTaskOwnerByDb.get(dbKey);
  if (!inflight) {
    inflight = new Map();
    inflightTaskOwnerByDb.set(dbKey, inflight);
  }
  const existingPromise = inflight.get(uuid);
  if (existingPromise) return existingPromise;
  const promise = (async (): Promise<TaskOwnerEntry | null> => {
    try {
      const [row] = await db
        .select({
          deviceId: deviceTasks.deviceId,
          machineId: deviceTasks.machineId,
          userId: deviceTasks.userId,
        })
        .from(deviceTasks)
        .where(eq(deviceTasks.id, uuid))
        .limit(1);
      if (!row) return null;
      setCachedTaskOwner(db, uuid, {
        deviceId: row.deviceId,
        machineId: row.machineId,
        userId: row.userId,
      });
      return {
        deviceId: row.deviceId,
        machineId: row.machineId,
        userId: row.userId,
        expiresAt: Date.now() + TASK_OWNER_CACHE_TTL_MS,
        epoch: taskOwnerCacheEpoch,
      };
    } catch (diagErr) {
      logServerDiagIfUnexpected("tasks.ws.lookupTaskOwner", diagErr, { taskId: uuid, machineId: machineIdForDiag ?? null });
      return null;
    } finally {
      inflight?.delete(uuid);
    }
  })();
  inflight.set(uuid, promise);
  return promise;
}

export function taskBelongsToMachine(
  task: { deviceId: string | null | undefined; machineId: string | null | undefined; userId?: string | null },
  machine: DeviceOwnerIdentity,
): boolean {
  const realDeviceId = machine.collectorTokenHash;
  if (task.machineId) {
    if (task.machineId === machine.id) return true;
    if (
      realDeviceId &&
      realDeviceId !== "unknown" &&
      task.deviceId === realDeviceId &&
      (!task.userId || !machine.userId || task.userId === machine.userId)
    ) {
      return true;
    }
    return false;
  }
  if (realDeviceId && realDeviceId !== "unknown" && task.deviceId === realDeviceId) {
    return true;
  }
  if (task.deviceId && task.deviceId === String(machine.id)) {
    return true;
  }
  if (
    task.deviceId &&
    machine.name &&
    (task.deviceId === machine.name || task.deviceId === normalizeDeviceName(machine.name))
  ) {
    return !task.userId || !machine.userId || task.userId === machine.userId;
  }
  return false;
}

export function buildTaskOwnerWhere(opts?: SaveFinishedTaskOptions): SQL | undefined {
  if (opts?.ownerMachine) {
    const m = opts.ownerMachine;
    const conds: SQL[] = [eq(deviceTasks.machineId, m.id)];
    if (m.collectorTokenHash && m.collectorTokenHash !== "unknown") {
      conds.push(and(isNull(deviceTasks.machineId), eq(deviceTasks.deviceId, m.collectorTokenHash))!);
      conds.push(
        m.userId
          ? and(eq(deviceTasks.deviceId, m.collectorTokenHash), or(eq(deviceTasks.userId, m.userId), isNull(deviceTasks.userId)))!
          : eq(deviceTasks.deviceId, m.collectorTokenHash),
      );
    }
    conds.push(and(isNull(deviceTasks.machineId), eq(deviceTasks.deviceId, String(m.id)))!);
    if (m.name) {
      const nameCond = or(eq(deviceTasks.deviceId, m.name), eq(deviceTasks.deviceId, normalizeDeviceName(m.name)))!;
      conds.push(
        m.userId
          ? and(isNull(deviceTasks.machineId), nameCond, or(eq(deviceTasks.userId, m.userId), isNull(deviceTasks.userId)))!
          : and(isNull(deviceTasks.machineId), nameCond)!,
      );
    }
    return or(...conds)!;
  }
  if (opts?.ownerDeviceId) {
    return eq(deviceTasks.deviceId, opts.ownerDeviceId);
  }
  return undefined;
}

export function rememberBounded(set: Set<string>, value: string, max: number): void {
  set.delete(value);
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export async function authenticateDeviceWs(
  db: Db,
  settings: Settings,
  deviceId: string,
  collectorToken: string | null,
  remoteExecKey: string | null,
): Promise<MachineRow | null> {
  if (!collectorToken || !remoteExecKey) return null;
  let [user] = await db
    .select({ id: users.id, role: users.role, status: users.status })
    .from(users)
    .where(eq(users.collectorToken, collectorToken))
    .limit(1);
  if (user && user.status !== "active") return null;
  if (!user) {
    if (!settings.collectorToken || !safeEqual(collectorToken, settings.collectorToken)) return null;
    const [owner] = await db
      .select({ id: users.id, role: users.role, status: users.status })
      .from(users)
      .where(and(eq(users.role, "owner"), eq(users.status, "active")))
      .limit(1);
    user = owner;
  }
  const baseDevId = normalizeDeviceName(deviceId);
  const matchCond = or(
    eq(machines.collectorTokenHash, deviceId),
    eq(machines.name, deviceId),
    eq(machines.name, baseDevId),
  )!;
  const whereCond = user && !seesAll(user, settings) ? and(matchCond, eq(machines.userId, user.id)) : matchCond;
  const list = await db
    .select()
    .from(machines)
    .where(whereCond)
    .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`));
  for (const m of list) {
    if (m.remoteExecKey && safeEqual(m.remoteExecKey, remoteExecKey)) return m;
  }
  return null;
}

function stableCanonicalValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(stableCanonicalValue);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = stableCanonicalValue(v);
    }
    return out;
  }
  return val;
}

export function capabilitiesSignature(caps: Record<string, unknown>): string {
  return JSON.stringify(stableCanonicalValue(caps));
}

export async function handleAgentCapabilitiesMessage(
  deps: Pick<Deps, "redis">,
  machine: Pick<MachineRow, "id" | "name" | "userId">,
  realDeviceId: string,
  caps: Record<string, unknown>,
): Promise<boolean> {
  const prevCaps =
    realDeviceId && realDeviceId !== "auto" && realDeviceId !== "ask_only"
      ? getCachedDeviceCapabilities(realDeviceId)
      : null;
  if (prevCaps && capabilitiesSignature(prevCaps) === capabilitiesSignature(caps)) {
    return false;
  }
  setDeviceCapabilities(
    [realDeviceId, machine.name, machine.name ? normalizeDeviceName(machine.name) : null, String(machine.id)],
    caps,
  );
  const bustPrefix = machine.userId ? `devices:list:${machine.userId}:` : "devices:list:";
  await cacheDeletePrefix(deps.redis(), bustPrefix).catch(() => 0);
  publishEventThrottled(
    "device_capabilities",
    {
      device_id: realDeviceId,
      machine_id: String(machine.id),
      name: machine.name,
      tools: Object.keys(caps).filter((k) => k !== "environment"),
    },
    machine.userId ? String(machine.userId) : null,
    2,
  );
  return true;
}
