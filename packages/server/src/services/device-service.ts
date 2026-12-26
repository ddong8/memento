// Device registration, online presence transitions & heartbeat throttling (server/server/services/device_service.py).
import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix } from "../cache";
import type { Db } from "../db/client";
import { machines } from "../db/pulled/schema";
import { pgMs } from "../pytime";
import {
  captureMachineLookupSnapshot,
  clearMachineLookupCacheForTests,
  getCachedMachine,
  invalidateMachineLookupCache,
  isCacheableMachine,
  machineTokenLookupKey,
  refreshCachedMachineById,
  setCachedMachine,
  type MachineLookupSnapshot,
} from "./device-cache";
import { resolveMerged, type MachineRow } from "./device-merge";
import { publishEvent } from "./sse";
import { normalizeDeviceName } from "./user-filter";
import { invalidateUserMachineIdsCache } from "./visibility";
import { wsManager } from "./ws-manager";

export { clearMachineLookupCacheForTests, invalidateMachineLookupCache };

export const HEARTBEAT_WRITE_EVERY_MS = 60_000;
export const DEVICE_ONLINE_WINDOW_MS = 180_000;

export function shouldWriteHeartbeat(lastHeartbeat: string | null | undefined, nowMs: number): boolean {
  const t = pgMs(lastHeartbeat);
  if (t === null) return true;
  return nowMs - t >= HEARTBEAT_WRITE_EVERY_MS;
}

function stableCollectDigest(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj)
    .filter(([k]) => k !== "reported_at")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

export function shouldWriteCollectStatus(
  prevStatus: unknown,
  nextCollect: Record<string, unknown>,
  nowMs: number,
): boolean {
  if (!prevStatus || typeof prevStatus !== "object" || Array.isArray(prevStatus)) return true;
  const prevRec = prevStatus as Record<string, unknown>;
  const reportedAt = typeof prevRec.reported_at === "string" ? prevRec.reported_at : null;
  if (stableCollectDigest(prevRec) !== stableCollectDigest(nextCollect)) return true;
  return shouldWriteHeartbeat(reportedAt, nowMs);
}

export function isHeartbeatOnline(lastHeartbeat: string | null | undefined, nowMs: number): boolean {
  const t = pgMs(lastHeartbeat);
  return t !== null && nowMs - t < DEVICE_ONLINE_WINDOW_MS;
}

function isMachineOnlineBeforeHeartbeat(machine: MachineRow, nowMs: number): boolean {
  if (machine.isArchived) return false;
  if (isHeartbeatOnline(machine.lastHeartbeat, nowMs)) return true;
  const candidates = [machine.collectorTokenHash, machine.name, machine.name ? normalizeDeviceName(machine.name) : null, String(machine.id)];
  return candidates.some((cand) => Boolean(cand && wsManager.hasDevice(cand)));
}

/**
 * Drop cached /api/devices snapshots on every replica and push a real-time device_status event
 * so open web/desktop pages flip online/offline immediately without waiting for TTLs or slow polls.
 */
export async function notifyDeviceStatusChange(
  deps: { redis: () => Redis | null },
  machine: Pick<MachineRow, "id" | "collectorTokenHash" | "name" | "userId">,
  opts: { online: boolean; ws?: boolean },
): Promise<void> {
  await cacheDeletePrefix(deps.redis(), "devices:list:");
  publishEvent(
    "device_status",
    {
      device_id: machine.collectorTokenHash,
      machine_id: String(machine.id),
      name: machine.name,
      online: opts.online,
      ...(opts.ws !== undefined ? { ws: opts.ws } : {}),
    },
    machine.userId ? String(machine.userId) : null,
  );
}

export function deviceCreateLockKey(collectorTokenHash: string): string {
  return `device|${collectorTokenHash}`;
}

async function updateMatchedMachine(
  db: Db,
  cacheDb: Db | null,
  machine: MachineRow,
  deviceName: string,
  userId: string | null,
  collectInput: Record<string, unknown> | null,
  nowIso: string,
  nowMs: number,
  makeCollectStatus: (input: Record<string, unknown>) => Record<string, unknown>,
  lookupSnap?: MachineLookupSnapshot,
): Promise<{ machine: MachineRow; becameOnline: boolean; mutatedIdentity: boolean }> {
  if (machine.mergedInto) {
    const resolved = await resolveMerged(db, machine);
    if (resolved) {
      const wasOnline = isMachineOnlineBeforeHeartbeat(resolved, nowMs);
      const patch: Partial<typeof machines.$inferInsert> = {};
      if (shouldWriteHeartbeat(resolved.lastHeartbeat, nowMs)) patch.lastHeartbeat = nowIso;
      if (collectInput && shouldWriteCollectStatus(resolved.collectStatus, collectInput, nowMs)) {
        patch.collectStatus = makeCollectStatus(collectInput);
      }
      if (Object.keys(patch).length) {
        const [updated] = await db
          .update(machines)
          .set(patch)
          .where(eq(machines.id, resolved.id))
          .returning();
        const nextResolved: MachineRow = updated ? { ...resolved, ...updated } : { ...resolved, ...(patch as Partial<MachineRow>) };
        if (cacheDb) refreshCachedMachineById(cacheDb, nextResolved);
        return { machine: updated ?? resolved, becameOnline: !wasOnline, mutatedIdentity: false };
      }
      return { machine: resolved, becameOnline: !wasOnline, mutatedIdentity: false };
    }
  }

  const wasOnline = isMachineOnlineBeforeHeartbeat(machine, nowMs);
  const patch: Partial<typeof machines.$inferInsert> = {};
  if (machine.name !== deviceName) patch.name = deviceName;
  if (shouldWriteHeartbeat(machine.lastHeartbeat, nowMs)) patch.lastHeartbeat = nowIso;
  if (machine.isArchived) {
    patch.isArchived = false;
    patch.archivedAt = null;
  }
  if (userId && !machine.userId) patch.userId = userId;
  if (collectInput && shouldWriteCollectStatus(machine.collectStatus, collectInput, nowMs)) {
    patch.collectStatus = makeCollectStatus(collectInput);
  }
  const mutatedIdentity = Boolean(patch.name !== undefined || patch.userId !== undefined || machine.isArchived);
  if (Object.keys(patch).length) {
    const [updated] = await db.update(machines).set(patch).where(eq(machines.id, machine.id)).returning();
    if ((userId && !machine.userId) || machine.isArchived) {
      invalidateUserMachineIdsCache(userId ?? machine.userId);
    }
    const nextRow: MachineRow = updated ? { ...machine, ...updated } : { ...machine, ...(patch as Partial<MachineRow>) };
    if (cacheDb) {
      if (mutatedIdentity) {
        invalidateMachineLookupCache(cacheDb, machine.id);
        if (isCacheableMachine(nextRow)) {
          setCachedMachine(cacheDb, machineTokenLookupKey(nextRow.collectorTokenHash), nextRow);
        }
      } else {
        refreshCachedMachineById(cacheDb, nextRow, { ensureTokenKey: true });
      }
    }
    return { machine: updated ?? machine, becameOnline: !wasOnline, mutatedIdentity };
  }
  if (cacheDb && lookupSnap && isCacheableMachine(machine)) {
    setCachedMachine(cacheDb, machineTokenLookupKey(machine.collectorTokenHash), machine, lookupSnap);
  }
  return { machine, becameOnline: !wasOnline, mutatedIdentity: false };
}

export async function ensureDeviceWithState(
  db: Db,
  deviceId: string,
  deviceName: string,
  _devicePlatform: string,
  userId: string | null = null,
  opts?: { collectStatus?: Record<string, unknown> | null },
): Promise<{ machine: MachineRow; becameOnline: boolean }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const collectInput = opts?.collectStatus ?? null;
  const makeCollectStatus = (input: Record<string, unknown>) => ({
    ...input,
    reported_at: nowIso.replace("Z", "+00:00"),
  });

  const tokenKey = machineTokenLookupKey(deviceId);
  const cachedMachine = getCachedMachine(db, tokenKey);
  if (cachedMachine) {
    const { machine, becameOnline } = await updateMatchedMachine(
      db,
      db,
      cachedMachine,
      deviceName,
      userId,
      collectInput,
      nowIso,
      nowMs,
      makeCollectStatus,
    );
    return { machine, becameOnline };
  }

  const lookupSnap = captureMachineLookupSnapshot(db, tokenKey);
  const [machine] = await db.select().from(machines).where(eq(machines.collectorTokenHash, deviceId)).limit(1);
  if (machine) {
    const { machine: matched, becameOnline } = await updateMatchedMachine(
      db,
      db,
      machine,
      deviceName,
      userId,
      collectInput,
      nowIso,
      nowMs,
      makeCollectStatus,
      lookupSnap,
    );
    return { machine: matched, becameOnline };
  }

  // Brand-new or re-tokenized device: serialize concurrent boot bursts (heartbeat + discovery + files)
  // via pg_advisory_xact_lock on collectorTokenHash so duplicate `machines` rows are never inserted.
  const runInTx =
    typeof db.transaction === "function"
      ? <T>(fn: (tx: Db) => Promise<T>) => db.transaction((tx) => fn(tx as unknown as Db))
      : <T>(fn: (tx: Db) => Promise<T>) => fn(db);

  const txOut = await runInTx(async (tdb) => {
    if (typeof tdb.execute === "function") {
      await tdb.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${deviceCreateLockKey(deviceId)}, 0))`);
    }

    const matchCond =
      userId && deviceName
        ? or(
            eq(machines.collectorTokenHash, deviceId),
            and(eq(machines.name, deviceName), eq(machines.userId, userId), isNull(machines.mergedInto)),
          )
        : eq(machines.collectorTokenHash, deviceId);

    const [existing] = await tdb
      .select()
      .from(machines)
      .where(matchCond)
      .orderBy(
        sql`CASE WHEN ${machines.collectorTokenHash} = ${deviceId} THEN 0 ELSE 1 END`,
        desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`),
      )
      .limit(1);

    if (existing) {
      if (existing.collectorTokenHash === deviceId) {
        const res = await updateMatchedMachine(tdb, null, existing, deviceName, userId, collectInput, nowIso, nowMs, makeCollectStatus);
        const cacheCandidate: MachineRow | null = existing.mergedInto ? null : { ...existing, ...res.machine };
        return {
          result: { machine: res.machine, becameOnline: res.becameOnline },
          invalidateTarget: res.mutatedIdentity ? existing.id : null,
          cacheCandidate,
        };
      }
      const wasOnline = isMachineOnlineBeforeHeartbeat(existing, nowMs);
      const patch: Partial<typeof machines.$inferInsert> = {
        collectorTokenHash: deviceId,
        lastHeartbeat: nowIso,
        ...(existing.isArchived ? { isArchived: false, archivedAt: null } : {}),
      };
      if (collectInput && shouldWriteCollectStatus(existing.collectStatus, collectInput, nowMs)) {
        patch.collectStatus = makeCollectStatus(collectInput);
      }
      const [updated] = await tdb
        .update(machines)
        .set(patch)
        .where(eq(machines.id, existing.id))
        .returning();
      if (existing.isArchived && userId) invalidateUserMachineIdsCache(userId);
      const nextRow: MachineRow = updated ? { ...existing, ...updated } : { ...existing, ...(patch as Partial<MachineRow>) };
      return {
        result: { machine: updated ?? existing, becameOnline: !wasOnline },
        invalidateTarget: existing.id,
        cacheCandidate: nextRow,
      };
    }

    const [inserted] = await tdb
      .insert(machines)
      .values({
        id: randomUUID(),
        name: deviceName,
        collectorTokenHash: deviceId,
        userId,
        lastHeartbeat: nowIso,
        ...(collectInput ? { collectStatus: makeCollectStatus(collectInput) } : {}),
      })
      .returning();
    if (userId) invalidateUserMachineIdsCache(userId);
    return {
      result: { machine: inserted!, becameOnline: true },
      invalidateTarget: inserted?.id ?? null,
      cacheCandidate: inserted ?? null,
    };
  });

  if (txOut.invalidateTarget) {
    invalidateMachineLookupCache(db, txOut.invalidateTarget);
  }
  if (txOut.cacheCandidate && isCacheableMachine(txOut.cacheCandidate) && txOut.cacheCandidate.collectorTokenHash === deviceId) {
    setCachedMachine(db, tokenKey, txOut.cacheCandidate);
  }
  return txOut.result;
}

export async function ensureDevice(
  db: Db,
  deviceId: string,
  deviceName: string,
  devicePlatform: string,
  userId: string | null = null,
): Promise<MachineRow> {
  const { machine } = await ensureDeviceWithState(db, deviceId, deviceName, devicePlatform, userId);
  return machine;
}
