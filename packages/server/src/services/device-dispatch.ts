// Handing a device_tasks row to its device over WebSocket (server/server/services/device_dispatch.py).
// Strict invariant (pitfall_d6464e9470): devices only receive tasks via WS; immediately mark running if sent,
// or failed with explicit reason if offline / send failed, only transitioning rows still in "queued".
import { pgMs } from "../pytime";
import { and, eq } from "drizzle-orm";

import type { Db } from "../db/client";
import { deviceTasks } from "../db/pulled/schema";
import type { MachineRow } from "./device-merge";
import { normalizeDeviceName } from "./user-filter";
import { wsManager } from "./ws-manager";

export type DeviceTaskRow = typeof deviceTasks.$inferSelect;

export const OFFLINE_ERROR = "设备当前不在线，任务没有发出去。等设备连上后再派发";
export const SEND_FAILED_ERROR = "设备连接刚断开，任务没有发出去。等设备重新连上后再派发";

export function wsAlias(deviceId: string | null | undefined, machine?: MachineRow | null): string | null {
  const candidates: (string | null | undefined)[] = [deviceId];
  if (machine) {
    candidates.push(machine.collectorTokenHash, machine.name, normalizeDeviceName(machine.name), String(machine.id));
  }
  for (const c of candidates) {
    if (c && wsManager.hasDevice(c)) return c;
  }
  return null;
}

/** A device seen this recently (heartbeat) is taken to be restarting, not gone */
export const RECENTLY_SEEN_MS = 180_000;
/** How long to wait for such a device to connect again */
export const RECONNECT_WAIT_MS = 20_000;

/**
 * The alias the device is connected under; one that was online moments ago (its app restarting for an update, the
 * daemon brought back by the desktop's watchdog) gets a few seconds to reconnect. The Python orchestrator waited
 * (orchestrator._wait_device_alias); the TS port failed the task at once as offline (found 2026-12-04).
 */
export async function waitDeviceAlias(
  deviceId: string | null | undefined,
  machine: MachineRow | null | undefined,
  opts: { waitMs?: number; recentMs?: number; sleep?: (ms: number) => Promise<void>; nowMs?: () => number } = {},
): Promise<string | null> {
  let alias = wsAlias(deviceId, machine);
  const beat = pgMs(machine?.lastHeartbeat ?? null);
  const now = opts.nowMs ?? Date.now;
  if (alias || beat === null || now() - beat > (opts.recentMs ?? RECENTLY_SEEN_MS)) return alias;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = now() + (opts.waitMs ?? RECONNECT_WAIT_MS);
  while (!alias && now() < until) {
    await sleep(500);
    alias = wsAlias(deviceId, machine);
  }
  return alias;
}

export async function deliverTask(
  db: Db,
  task: DeviceTaskRow,
  machine?: MachineRow | null,
  opts: { waitForReconnect?: boolean } = {},
): Promise<{ sent: boolean; task: DeviceTaskRow }> {
  // Only the orchestrator waits: a task sent from the page fails at once and says why (Python did the same)
  const alias = opts.waitForReconnect ? await waitDeviceAlias(task.deviceId, machine) : wsAlias(task.deviceId, machine);
  let sent = false;
  if (alias) {
    sent = await wsManager.sendTask(alias, {
      id: String(task.id),
      action: task.action,
      payload: (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>,
      timeout_seconds: task.timeoutSeconds,
    });
  }
  const nowIso = new Date().toISOString();
  const patch: Partial<typeof deviceTasks.$inferInsert> = sent
    ? { status: "running", dispatchedAt: nowIso }
    : { status: "failed", error: alias ? SEND_FAILED_ERROR : OFFLINE_ERROR, finishedAt: nowIso };

  const [updated] = await db
    .update(deviceTasks)
    .set(patch)
    .where(and(eq(deviceTasks.id, task.id), eq(deviceTasks.status, "queued")))
    .returning();
  if (updated) {
    return { sent, task: updated.id ? updated : { ...task, ...updated } };
  }

  const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, task.id)).limit(1);
  return { sent, task: fresh ?? { ...task, ...patch } };
}
