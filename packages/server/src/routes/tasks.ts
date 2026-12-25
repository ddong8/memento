// Remote task dispatch API & device WebSocket channel (server/server/api/tasks.py).
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

import { and, desc, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";

import { logLine } from "../access-log";
import { record as recordAudit } from "../audit";
import { currentUser, type UserRow } from "../auth/current-user";
import { cacheDeletePrefix } from "../cache";
import { loadSettings, type Settings } from "../config";
import { auditRequest, type AppEnv, type Deps } from "../context";
import { safeEqual } from "../utils/common";
import { withoutNul, type Db } from "../db/client";
import { deviceTasks, machines, users } from "../db/pulled/schema";
import { HttpError, normalizeUuid, parseJsonObject, pathUuid, queryInt } from "../http";
import { optionalNullableString, parseJsonBody, z, zodIssuesToFieldErrors } from "../lib/validate";
import { pgToIso } from "../pytime";
import { cleanSessionId, reportedSessionId } from "../services/agent-ids";
import { classifyAgentFailure, extractWorktreeFromEvents, markUsageLimit, usageLimitMessage } from "../services/agent-limits";
import { addFollowup, noteSteer } from "../services/ask-followups";
import { fillStoppedTurn, signSteerEventMedia, signSteerEventsMedia, storeImages } from "../services/ask-store";
import { normalizeTurnAttachments, prepareAgentAttachments, resolveMaxAttachmentBytes, signTurnAttachments } from "../services/chat-attachments";
import { prepareAgentImages } from "../services/chat-images";
import { enrichFinishedSteerEvents, enrichLiveSteerEvent, rememberSteerMedia } from "../services/steer-media";
import { signMediaUrl } from "../services/storage";
import { cluster } from "../services/cluster";
import { deliverTask, type DeviceTaskRow } from "../services/device-dispatch";
import type { MachineRow } from "../services/device-merge";
import { deviceHasFeature, getCachedDeviceCapabilities, recordOwner, setCachedDeviceQuotas, setDeviceCapabilities } from "../services/device-reports";
import { HEARTBEAT_WRITE_EVERY_MS, notifyDeviceStatusChange } from "../services/device-service";
import { publishEventThrottled } from "../services/sse";
import { handleAgentToolUse, handleTaskFinished, handleWaitingQuestion } from "../services/task-alerts";
import { normalizeDeviceName } from "../services/user-filter";
import { seesAll } from "../services/visibility";
import { handleWorkspaceRelay } from "../services/workspace-relay";
import { wsManager } from "../services/ws-manager";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export const EXEC_ACTIONS = new Set(["shell", "agent"]);
export const MAX_OUTPUT_CHARS = 200_000;
export const MAX_TASK_EVENTS = 800;
export const MAX_DELEGATION_DEPTH = loadSettings().maxDelegationDepth;
export const LOST_TASK_MARGIN_SECONDS = 10;
export const LOST_TASK_ERROR =
  "设备上的 Memento 在任务运行中重启了（升级或退出），这个任务的进程和它断开了，结果回不来。会话本身还在：重新发送，或说“继续”接着做。";

const LIST_PAYLOAD_DROP = new Set(["system_prompt_append"]);
const LIST_PAYLOAD_CHARS = 500;
const FINISH_ATTEMPTS = ["full", "no_events", "reason_only"] as const;
export const DEVICE_WS_PING_INTERVAL_MS = 25_000;
export const DEVICE_WS_IDLE_TIMEOUT_MS = 65_000;

const lastWsHeartbeat = new Map<string, number>();

const TASK_OWNER_CACHE_MAX = 4096;
const TASK_OWNER_CACHE_TTL_MS = 10 * 60_000;

export type DeviceOwnerIdentity = Pick<MachineRow, "id" | "collectorTokenHash" | "name" | "userId">;

interface TaskOwnerEntry {
  deviceId: string | null;
  machineId: string | null;
  userId: string | null;
  expiresAt: number;
  epoch: number;
}

// Per-Db bounded L1 cache of positive verified task ownership (`taskId -> owner identity`).
// Strictly positive-only: unknown or unauthorized taskIds are NEVER cached.
const taskOwnerCacheByDb = new WeakMap<object, Map<string, TaskOwnerEntry>>();
const inflightTaskOwnerByDb = new WeakMap<object, Map<string, Promise<TaskOwnerEntry | null>>>();
let taskOwnerCacheEpoch = 0;

export function clearTaskOwnerCacheForTests(): void {
  taskOwnerCacheEpoch += 1;
}

function getCachedTaskOwner(db: Db, taskId: string): TaskOwnerEntry | null {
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

function setCachedTaskOwner(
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

function deleteCachedTaskOwner(db: Db, taskId: string): void {
  const uuid = normalizeUuid(taskId);
  if (!uuid) return;
  taskOwnerCacheByDb.get(db as unknown as object)?.delete(uuid);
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

export interface SaveFinishedTaskOptions {
  ownerMachine?: DeviceOwnerIdentity;
  ownerDeviceId?: string;
}

function buildTaskOwnerWhere(opts?: SaveFinishedTaskOptions): SQL | undefined {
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

function rememberBounded(set: Set<string>, value: string, max: number): void {
  set.delete(value);
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

type TaskFinishedHook = (deps: Deps, taskId: string, watched: boolean) => Promise<void>;
const taskFinishedHooks: TaskFinishedHook[] = [];
export function registerTaskFinishedHook(fn: TaskFinishedHook): void {
  taskFinishedHooks.push(fn);
}

type MindResonanceInjector = (db: Db, user: UserRow, query: string, project: string | null) => Promise<string>;
let mindResonanceInjector: MindResonanceInjector | null = null;
export function registerMindResonanceInjector(fn: MindResonanceInjector): void {
  mindResonanceInjector = fn;
}

function requireExecEnabled(settings: Settings, action: string): void {
  if (!EXEC_ACTIONS.has(action)) return;
  if (!settings.remoteExec) {
    throw new HttpError(403, "remote execution disabled (set MEMENTO_REMOTE_EXEC=1 to enable)");
  }
}

async function authorizeDevice(db: Db, settings: Settings, deviceId: string, user: UserRow): Promise<MachineRow | null> {
  const [machine] = await db
    .select()
    .from(machines)
    .where(or(eq(machines.collectorTokenHash, deviceId), eq(machines.name, deviceId)))
    .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`))
    .limit(1);

  if (!seesAll(user, settings)) {
    if (!machine || machine.userId !== user.id) throw new HttpError(404, "Device not found");
  }
  if (machine && machine.isArchived) throw new HttpError(400, "Device is unlinked/archived");
  return machine ?? null;
}

function listPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (LIST_PAYLOAD_DROP.has(k)) continue;
    out[k] = typeof v === "string" && v.length > LIST_PAYLOAD_CHARS ? `${v.slice(0, LIST_PAYLOAD_CHARS)}…` : v;
  }
  return out;
}

export function serializeTask(t: DeviceTaskRow, opts: { truncateOutput?: boolean; includeEvents?: boolean; secretKey?: string } = {}) {
  let stdout = t.stdout;
  let stderr = t.stderr;
  let payload: unknown = t.payload;
  const rawPayload = t.payload && typeof t.payload === "object" && !Array.isArray(t.payload) ? (t.payload as Record<string, unknown>) : null;
  if (opts.truncateOutput) {
    if (stdout && stdout.length > 2000) stdout = `${stdout.slice(0, 1000)}\n...[truncated]...\n${stdout.slice(-1000)}`;
    if (stderr && stderr.length > 2000) stderr = `${stderr.slice(0, 1000)}\n...[truncated]...\n${stderr.slice(-1000)}`;
    payload = listPayload(payload);
  }
  // An agent task carries its images as data (the device writes them out); callers only need to know they're there
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>;
    let next: Record<string, unknown> | null = null;
    if (Array.isArray(rec.images)) {
      next = { ...(next ?? rec), images: rec.images.map((v, i) => (typeof v === "string" && v.startsWith("data:") ? `<image ${i + 1}>` : v)) };
    }
    if (Array.isArray(rec.attachments)) {
      next = {
        ...(next ?? rec),
        attachments: rec.attachments.map((item) => {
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
        }),
      };
    }
    if (next) payload = next;
  }
  const eventsArr = Array.isArray(t.events) ? t.events : [];
  const limitHit = usageLimitMessage({ action: t.action, status: t.status, error: t.error, stderr: t.stderr });
  const diag = classifyAgentFailure({
    action: t.action,
    status: t.status,
    exit_code: t.exitCode,
    error: t.error,
    stderr: t.stderr,
    events: eventsArr,
    ...(limitHit ? { error_type: "usage_limit" } : {}),
  });
  const worktree = extractWorktreeFromEvents(eventsArr);
  return {
    id: String(t.id),
    device_id: t.deviceId,
    action: t.action,
    payload,
    status: t.status,
    exit_code: t.exitCode,
    stdout,
    stderr,
    error: t.error,
    ...(limitHit ? { error_type: "usage_limit" } : {}),
    ...(diag.category !== "none" ? { failure_category: diag.category } : {}),
    ...(worktree ? { worktree } : {}),
    ...(typeof rawPayload?.parent_task_id === "string" && rawPayload.parent_task_id ? { parent_task_id: rawPayload.parent_task_id } : {}),
    ...(typeof rawPayload?.delegation_depth === "number" ? { delegation_depth: rawPayload.delegation_depth } : {}),
    timeout_seconds: t.timeoutSeconds,
    created_at: pgToIso(t.createdAt),
    dispatched_at: pgToIso(t.dispatchedAt),
    finished_at: pgToIso(t.finishedAt),
    alerts: Array.isArray(t.alerts) ? t.alerts : [],
    events: opts.includeEvents === false ? [] : opts.secretKey ? signSteerEventsMedia(eventsArr, opts.secretKey) : eventsArr,
    session_id: t.sessionId,
  };
}

/** Validates and computes parent/root/depth delegation metadata to prevent infinite agent recursion loops. */
export async function resolveDelegationMeta(
  db: Db,
  user: UserRow,
  settings: Settings,
  payload: Record<string, unknown>,
  maxDepth = MAX_DELEGATION_DEPTH,
): Promise<{ parent_task_id?: string; root_task_id?: string; delegation_depth?: number }> {
  const rawParent = typeof payload.parent_task_id === "string" ? payload.parent_task_id.trim() : "";
  const claimedDepth = Number.isFinite(Number(payload.delegation_depth)) ? Math.max(0, Math.floor(Number(payload.delegation_depth))) : 0;

  if (!rawParent) {
    if (claimedDepth > maxDepth) {
      throw new HttpError(400, `跨 Agent 嵌套委派深度超过上限（当前 ${claimedDepth}，最大允许 ${maxDepth} 层），已拦截以防止循环调用`);
    }
    return claimedDepth > 0 ? { delegation_depth: claimedDepth } : {};
  }

  const parentUuid = normalizeUuid(rawParent);
  if (!parentUuid) {
    if (claimedDepth + 1 > maxDepth) {
      throw new HttpError(400, `跨 Agent 嵌套委派深度超过上限（最大允许 ${maxDepth} 层），已拦截以防止循环调用`);
    }
    return { parent_task_id: rawParent.slice(0, 128), delegation_depth: claimedDepth + 1 };
  }

  let curId: string | null = parentUuid;
  let rootId: string = parentUuid;
  let hops = 0;
  let storedDepth: number | null = null;
  const visited = new Set<string>();

  while (curId && hops <= maxDepth + 4) {
    const lookupId: string = curId;
    if (visited.has(lookupId)) {
      throw new HttpError(400, "检测到跨 Agent 委派祖先环路，已拒绝派发");
    }
    visited.add(lookupId);
    const rows: { id: string; userId: string | null; payload: unknown }[] = await db
      .select({ id: deviceTasks.id, userId: deviceTasks.userId, payload: deviceTasks.payload })
      .from(deviceTasks)
      .where(eq(deviceTasks.id, lookupId))
      .limit(1);
    const row = rows[0];
    if (!row || (!seesAll(user, settings) && row.userId !== user.id)) break;
    const pl: Record<string, unknown> = row.payload && typeof row.payload === "object" && !Array.isArray(row.payload) ? (row.payload as Record<string, unknown>) : {};
    if (hops === 0 && typeof pl.delegation_depth === "number" && Number.isFinite(pl.delegation_depth)) {
      storedDepth = Math.max(0, Math.floor(pl.delegation_depth));
    }
    if (typeof pl.root_task_id === "string" && pl.root_task_id) {
      rootId = pl.root_task_id;
    } else {
      rootId = String(row.id);
    }
    const nextParent: string | null = typeof pl.parent_task_id === "string" ? normalizeUuid(pl.parent_task_id) : null;
    hops += 1;
    curId = nextParent;
  }

  const computedDepth = Math.max(hops, storedDepth !== null ? storedDepth + 1 : 0, claimedDepth > 0 ? claimedDepth : 1);
  if (computedDepth > maxDepth) {
    throw new HttpError(400, `跨 Agent 嵌套委派深度达到第 ${computedDepth} 层（最大允许 ${maxDepth} 层），已拦截以防止 Agent 互相递归调用`);
  }
  return {
    parent_task_id: parentUuid,
    root_task_id: rootId,
    delegation_depth: computedDepth,
  };
}

/** Recursively cancels all active child/descendant tasks spawned under `parentTaskId`. */
export async function cancelDescendantTasks(db: Db, user: UserRow, settings: Settings, parentTaskId: string): Promise<string[]> {
  const activeStatuses = ["queued", "running", "still_running", "pending", "dispatched"];
  const cancelled: string[] = [];
  const queue = [parentTaskId];
  const seen = new Set<string>([parentTaskId]);
  const nowIso = new Date().toISOString();

  while (queue.length > 0 && cancelled.length < 100) {
    const cur = queue.shift()!;
    const conds = [
      sql`(${deviceTasks.payload}->>'parent_task_id' = ${cur} OR ${deviceTasks.payload}->>'root_task_id' = ${cur})`,
      inArray(deviceTasks.status, activeStatuses),
      isNull(deviceTasks.finishedAt),
    ];
    if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
    const children = await db
      .select({ id: deviceTasks.id, deviceId: deviceTasks.deviceId, finishedAt: deviceTasks.finishedAt })
      .from(deviceTasks)
      .where(and(...conds))
      .limit(50);

    for (const ch of children) {
      if (ch.finishedAt) continue;
      const cid = String(ch.id);
      if (seen.has(cid)) continue;
      seen.add(cid);
      await wsManager.sendCancel(ch.deviceId, cid).catch((diagErr) => { logServerDiagIfUnexpected("tasks.cancelDescendantTasks.L266", diagErr); });
      await db
        .update(deviceTasks)
        .set({ status: "cancelled", error: "Parent task cancelled", finishedAt: nowIso })
        .where(and(eq(deviceTasks.id, ch.id), isNull(deviceTasks.finishedAt)));
      cancelled.push(cid);
      queue.push(cid);
    }
  }
  return cancelled;
}

async function noteTaskSession(db: Db, taskId: string, sessionId: string): Promise<void> {
  if (!cleanSessionId(sessionId)) return;
  const tid = normalizeUuid(taskId);
  if (!tid) return;
  try {
    await db
      .update(deviceTasks)
      .set({ sessionId: sessionId.slice(0, 128) })
      .where(and(eq(deviceTasks.id, tid), isNull(deviceTasks.finishedAt)));
  } catch (diagErr) {
    logServerDiag("tasks.noteTaskSession.L287", diagErr);
  }
}

export async function saveFinishedTask(
  db: Db,
  tidStr: string,
  data: Record<string, unknown>,
  opts?: SaveFinishedTaskOptions,
): Promise<boolean> {
  const tid = normalizeUuid(tidStr);
  if (!tid) return false;
  const ownerWhere = buildTaskOwnerWhere(opts);
  const taskWhere = ownerWhere ? and(eq(deviceTasks.id, tid), ownerWhere)! : eq(deviceTasks.id, tid);
  let lastErr: unknown = null;
  for (const attempt of FINISH_ATTEMPTS) {
    try {
      const [t] = await db.select().from(deviceTasks).where(taskWhere).limit(1);
      if (!t) {
        if (opts?.ownerMachine || opts?.ownerDeviceId) {
          logServerDiag("tasks.saveFinishedTask.unauthorized", new Error("task not owned by reporting device"), {
            taskId: tid,
            machineId: opts.ownerMachine?.id ?? null,
            deviceId: opts.ownerMachine?.collectorTokenHash ?? opts.ownerDeviceId ?? null,
          });
        }
        return false;
      }
      if (opts?.ownerMachine && !taskBelongsToMachine(t, opts.ownerMachine)) {
        logServerDiag("tasks.saveFinishedTask.unauthorized", new Error("task ownership mismatch"), {
          taskId: tid,
          machineId: opts.ownerMachine.id,
          taskMachineId: t.machineId,
          taskDeviceId: t.deviceId,
        });
        return false;
      }
      if (!opts?.ownerMachine && opts?.ownerDeviceId && t.deviceId !== opts.ownerDeviceId) {
        logServerDiag("tasks.saveFinishedTask.unauthorized", new Error("task deviceId mismatch"), {
          taskId: tid,
          deviceId: opts.ownerDeviceId,
          taskDeviceId: t.deviceId,
        });
        return false;
      }
      if (t.status === "cancelled") {
        // Stopped here first, then the device's result arrived: keep what the agent said and did (it used to be
        // dropped, leaving the conversation with only "⏹ 任务已被用户停止" after 70 minutes of work, 2026-12-03)
        await saveCancelledOutput(db, t, data, attempt === "full", taskWhere);
        return false;
      }
      const patch: Partial<typeof deviceTasks.$inferInsert> = {
        exitCode: typeof data.exit_code === "number" ? data.exit_code : null,
        finishedAt: new Date().toISOString(),
      };
      if (attempt === "reason_only") {
        patch.status = "failed";
        const errName = lastErr instanceof Error ? lastErr.name : "Error";
        const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "");
        patch.error = `设备已执行完，但结果没能存进数据库（${errName}: ${errMsg.slice(0, 300)}）`;
      } else {
        const done: Record<string, unknown> = markUsageLimit({ ...data, action: t.action });
        patch.status = String(done.status || "succeeded");
        const rawOut = typeof data.stdout === "string" ? data.stdout.slice(0, MAX_OUTPUT_CHARS) : "";
        const rawErr = typeof data.stderr === "string" ? data.stderr.slice(0, MAX_OUTPUT_CHARS) : "";
        patch.stdout = rawOut || null;
        patch.stderr = rawErr || null;
        patch.error = done.error ? String(done.error) : null;
        const pl = t.payload && typeof t.payload === "object" ? (t.payload as Record<string, unknown>) : null;
        const runBinary = typeof pl?.binary === "string" ? pl.binary : null;
        patch.sessionId = cleanSessionId(data.session_id, runBinary) ?? reportedSessionId(typeof data.stderr === "string" ? data.stderr : null, runBinary);
        if (attempt === "full" && Array.isArray(data.events)) {
          const enrichedEvents = await enrichFinishedSteerEvents(tidStr, data.events);
          patch.events = withoutNul((Array.isArray(enrichedEvents) ? enrichedEvents : data.events).slice(-MAX_TASK_EVENTS));
        }
      }
      await db.update(deviceTasks).set(withoutNul(patch)).where(taskWhere);
      return true;
    } catch (e) {
      lastErr = e;
    }
  }
  return false;
}

async function saveCancelledOutput(
  db: Db,
  t: DeviceTaskRow,
  data: Record<string, unknown>,
  withEvents: boolean,
  updateWhere: SQL = eq(deviceTasks.id, t.id),
): Promise<void> {
  if (t.stdout || (Array.isArray(t.events) && t.events.length)) return;
  const pl = t.payload && typeof t.payload === "object" ? (t.payload as Record<string, unknown>) : null;
  const runBinary = typeof pl?.binary === "string" ? pl.binary : null;
  const patch: Partial<typeof deviceTasks.$inferInsert> = {
    stdout: typeof data.stdout === "string" && data.stdout ? data.stdout.slice(0, MAX_OUTPUT_CHARS) : null,
    stderr: typeof data.stderr === "string" && data.stderr ? data.stderr.slice(0, MAX_OUTPUT_CHARS) : null,
    sessionId: t.sessionId ?? cleanSessionId(data.session_id, runBinary),
  };
  if (withEvents && Array.isArray(data.events)) {
    const enrichedEvents = await enrichFinishedSteerEvents(String(t.id), data.events);
    patch.events = withoutNul((Array.isArray(enrichedEvents) ? enrichedEvents : data.events).slice(-MAX_TASK_EVENTS));
  }
  await db.update(deviceTasks).set(withoutNul(patch)).where(updateWhere);
}

export async function settleLostTasks(
  deps: Deps,
  deviceId: string,
  data: Record<string, unknown>,
  ownerMachine?: DeviceOwnerIdentity,
): Promise<string[]> {
  const uptimeMs = Number(data.uptime_ms);
  if (!Number.isFinite(uptimeMs)) return [];
  const uptime = uptimeMs / 1000;
  if (uptime < 0 || uptime >= 365 * 86400) return [];
  const sinceIso = new Date(Date.now() - (uptime + LOST_TASK_MARGIN_SECONDS) * 1000).toISOString();
  const keep = new Set(Array.isArray(data.task_ids) ? data.task_ids.filter(Boolean).map(String) : []);

  let rows: { id: string }[];
  try {
    rows = await deps.db
      .select({ id: deviceTasks.id })
      .from(deviceTasks)
      .where(
        and(
          eq(deviceTasks.deviceId, deviceId),
          eq(deviceTasks.status, "running"),
          sql`coalesce(${deviceTasks.dispatchedAt}, ${deviceTasks.createdAt}) < ${sinceIso}::timestamptz`,
        ),
      );
  } catch (diagErr) {
    logServerDiagIfUnexpected("tasks.settleLostTasks.select", diagErr, { deviceId });
    return [];
  }

  const ended: string[] = [];
  for (const r of rows) {
    const tidStr = String(r.id);
    if (keep.has(tidStr)) continue;
    const result: Record<string, unknown> = {
      type: "task_finished",
      task_id: tidStr,
      status: "failed",
      exit_code: null,
      stdout: "",
      stderr: LOST_TASK_ERROR,
      error: LOST_TASK_ERROR,
    };
    const watched = await wsManager.isWatched(tidStr);
    wsManager.pushFinished(tidStr, result);
    const saveOpts: SaveFinishedTaskOptions = ownerMachine ? { ownerMachine } : { ownerDeviceId: deviceId };
    if (await saveFinishedTask(deps.db, tidStr, result, saveOpts)) {
      for (const hook of taskFinishedHooks) void hook(deps, tidStr, watched).catch((diagErr) => { logServerDiagIfUnexpected("tasks.settleLostTasks.L392", diagErr); });
    }
    ended.push(tidStr);
  }
  return ended;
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

const FILE_RESP_TYPES = new Set([
  "file_stat_resp",
  "file_chunk_resp",
  "p2p_answer",
  "workspace_resp",
  "agent_login_resp",
  "git_resp",
  "term_open_resp",
  "preview_resp",
  "fs_resp",
]);

export async function handleDeviceWsConnection(
  ws: WebSocket,
  deviceId: string,
  reqUrl: string,
  headers: IncomingMessage["headers"],
  deps: Deps,
): Promise<void> {
  const parsed = new URL(reqUrl, "http://localhost");
  const collectorToken = parsed.searchParams.get("token") || (typeof headers["x-collector-token"] === "string" ? headers["x-collector-token"] : null);
  const execKey = parsed.searchParams.get("key") || (typeof headers["x-remote-exec-key"] === "string" ? headers["x-remote-exec-key"] : null);

  const machine = await authenticateDeviceWs(deps.db, deps.settings, deviceId, collectorToken, execKey).catch(() => null);
  if (!machine) {
    logLine("device_ws", { ev: "refused", dev: deviceId, why: !collectorToken ? "no token" : !execKey ? "no exec key" : "token or exec key not this server's", ver: headers["x-collector-version"] });
    ws.close(4003, "unauthorized");
    return;
  }
  logLine("device_ws", { ev: "connected", dev: deviceId, name: machine.name });
  ws.on("close", (code) => logLine("device_ws", { ev: "closed", dev: deviceId, code }));

  const realDeviceId = machine.collectorTokenHash;
  const dispatchedEphemeralIds = new Set<string>();

  // Observe outbound `task_dispatch` (gitrpc-*) and `term_open` (term-*) sent over this authenticated
  // device socket so ephemeral non-DB task/terminal ids can be bound strictly to this device connection.
  if (typeof ws.send === "function") {
    const origSend = ws.send.bind(ws);
    (ws as unknown as { send: typeof ws.send }).send = ((payload: unknown, ...rest: unknown[]) => {
      if (typeof payload === "string" && (payload.includes('"task_dispatch"') || payload.includes('"term_open"'))) {
        try {
          const parsedOut = JSON.parse(payload) as Record<string, unknown>;
          if (parsedOut.type === "task_dispatch" && parsedOut.task && typeof parsedOut.task === "object") {
            const outTid = String((parsedOut.task as Record<string, unknown>).id ?? "").trim();
            if (outTid.startsWith("gitrpc-")) {
              rememberBounded(dispatchedEphemeralIds, outTid, 512);
            }
          } else if (parsedOut.type === "term_open" && typeof parsedOut.term_id === "string") {
            const outTermId = parsedOut.term_id.trim();
            if (outTermId.startsWith("term-")) {
              rememberBounded(dispatchedEphemeralIds, outTermId, 512);
            }
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("tasks.ws.observeOutbound", diagErr, undefined, { ignoreSyntaxError: true });
        }
      }
      return (origSend as (...args: unknown[]) => unknown)(payload, ...rest);
    }) as typeof ws.send;
  }

  const lookupTaskOwner = async (uuid: string): Promise<TaskOwnerEntry | null> => {
    const cached = getCachedTaskOwner(deps.db, uuid);
    if (cached) return cached;
    const dbKey = deps.db as unknown as object;
    let inflight = inflightTaskOwnerByDb.get(dbKey);
    if (!inflight) {
      inflight = new Map();
      inflightTaskOwnerByDb.set(dbKey, inflight);
    }
    const existingPromise = inflight.get(uuid);
    if (existingPromise) return existingPromise;
    const promise = (async (): Promise<TaskOwnerEntry | null> => {
      try {
        const [row] = await deps.db
          .select({
            deviceId: deviceTasks.deviceId,
            machineId: deviceTasks.machineId,
            userId: deviceTasks.userId,
          })
          .from(deviceTasks)
          .where(eq(deviceTasks.id, uuid))
          .limit(1);
        if (!row) return null;
        setCachedTaskOwner(deps.db, uuid, {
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
        logServerDiagIfUnexpected("tasks.ws.lookupTaskOwner", diagErr, { taskId: uuid, machineId: machine.id });
        return null;
      } finally {
        inflight?.delete(uuid);
      }
    })();
    inflight.set(uuid, promise);
    return promise;
  };

  const verifyWsTaskOwnership = async (
    tid: string,
    kind: "task_progress" | "task_chunk" | "agent_event" | "task_finished" | "term_exit",
  ): Promise<boolean> => {
    if (!tid) return false;
    if (tid.startsWith("term-")) {
      if (dispatchedEphemeralIds.has(tid)) return true;
      const r = cluster.redis ?? deps.redis();
      if (r) {
        try {
          const raw = await r.get(`memento:term:${tid}`);
          if (raw) {
            const info = JSON.parse(raw) as { user?: string; devices?: string[] };
            const devs = Array.isArray(info.devices) ? info.devices : [];
            const sameUser = !info.user || !machine.userId || info.user === String(machine.userId);
            const devMatch =
              devs.includes(realDeviceId) ||
              devs.includes(String(machine.id)) ||
              (sameUser && Boolean(machine.name) && (devs.includes(machine.name) || devs.includes(normalizeDeviceName(machine.name))));
            if (devMatch) {
              rememberBounded(dispatchedEphemeralIds, tid, 512);
              return true;
            }
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("tasks.ws.verifyTermOwner", diagErr, { termId: tid, machineId: machine.id });
        }
      }
      logServerDiag("tasks.ws.unauthorizedTask", new Error(`unauthorized ${kind} for term_id`), {
        kind,
        taskId: tid,
        machineId: machine.id,
        deviceId: realDeviceId,
      });
      return false;
    }
    if (tid.startsWith("gitrpc-")) {
      if (dispatchedEphemeralIds.has(tid)) return true;
      logServerDiag("tasks.ws.unauthorizedTask", new Error(`unauthorized ${kind} for gitrpc task`), {
        kind,
        taskId: tid,
        machineId: machine.id,
        deviceId: realDeviceId,
      });
      return false;
    }
    const uuid = normalizeUuid(tid);
    if (!uuid) {
      logServerDiag("tasks.ws.unauthorizedTask", new Error(`invalid task_id for ${kind}`), {
        kind,
        taskId: tid.slice(0, 80),
        machineId: machine.id,
        deviceId: realDeviceId,
      });
      return false;
    }
    const owner = await lookupTaskOwner(uuid);
    if (owner && taskBelongsToMachine(owner, machine)) {
      return true;
    }
    logServerDiag("tasks.ws.unauthorizedTask", new Error(`unauthorized ${kind} for foreign or unknown task_id`), {
      kind,
      taskId: uuid,
      machineId: machine.id,
      deviceId: realDeviceId,
      ownerMachineId: owner?.machineId ?? null,
      ownerDeviceId: owner?.deviceId ?? null,
    });
    return false;
  };

  const aliases = [realDeviceId, deviceId, machine.name, machine.name ? normalizeDeviceName(machine.name) : null, String(machine.id)];
  await wsManager.register(realDeviceId, ws, ...aliases);
  recordOwner(aliases, machine.userId ? String(machine.userId) : null);
  await wsManager.sendKeptCancels(...aliases);

  try {
    await deps.db.update(machines).set({ lastHeartbeat: new Date().toISOString() }).where(eq(machines.id, machine.id));
    lastWsHeartbeat.set(machine.id, performance.now());
  } catch (diagErr) {
    logServerDiag("tasks.handleDeviceWsConnection.L481", diagErr);
  }
  await notifyDeviceStatusChange(deps, machine, { online: true, ws: true }).catch((diagErr) => { logServerDiagIfUnexpected("tasks.handleDeviceWsConnection.L484", diagErr); });

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "connected", device_id: realDeviceId, device_name: machine.name }));
  }

  let lastActivityAt = Date.now();
  ws.on("pong", () => {
    lastActivityAt = Date.now();
  });

  ws.on("message", (raw) => {
    lastActivityAt = Date.now();
    void (async () => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      const msgType = String(data.type ?? "");
      if (msgType === "ping") {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong" }));
        if (Array.isArray(data.running_task_ids)) {
          for (const rawTid of data.running_task_ids.slice(0, 64)) {
            const tid = typeof rawTid === "string" ? rawTid.trim() : "";
            if (tid) wsManager.touchTaskActivity(tid);
          }
        }
        const nowMono = performance.now();
        if (nowMono - (lastWsHeartbeat.get(machine.id) ?? 0) >= HEARTBEAT_WRITE_EVERY_MS) {
          lastWsHeartbeat.set(machine.id, nowMono);
          const nowIso = new Date().toISOString();
          const cutoffIso = new Date(Date.now() - HEARTBEAT_WRITE_EVERY_MS).toISOString();
          await deps.db
            .update(machines)
            .set({ lastHeartbeat: nowIso })
            .where(and(eq(machines.id, machine.id), or(isNull(machines.lastHeartbeat), lt(machines.lastHeartbeat, cutoffIso))))
            .catch((diagErr) => { logServerDiag("tasks.handleDeviceWsConnection.L512", diagErr); });
        }
      } else if (msgType === "agent_capabilities") {
        const caps = data.capabilities && typeof data.capabilities === "object" ? (data.capabilities as Record<string, unknown>) : {};
        await handleAgentCapabilitiesMessage(deps, machine, realDeviceId, caps);
      } else if (msgType === "agent_quotas") {
        const quotas = data.quotas && typeof data.quotas === "object" ? (data.quotas as Record<string, unknown>) : {};
        setCachedDeviceQuotas(realDeviceId, quotas, machine.name, String(machine.id));
        publishEventThrottled(
          "device_quotas",
          { device_id: realDeviceId, machine_id: String(machine.id), name: machine.name },
          machine.userId ? String(machine.userId) : null,
          3,
        );
      } else if (msgType === "task_progress") {
        const tid = data.task_id ? String(data.task_id) : "";
        if (tid && (await verifyWsTaskOwnership(tid, "task_progress"))) {
          wsManager.pushProgress(tid, String(data.status || "running"));
        }
      } else if (msgType === "task_chunk") {
        const tid = data.task_id ? String(data.task_id) : "";
        if (tid && (await verifyWsTaskOwnership(tid, "task_chunk"))) {
          wsManager.pushChunk(
            tid,
            String(data.stream || "stdout"),
            String(data.text ?? ""),
            typeof data.seq === "number" ? data.seq : null,
          );
        }
      } else if (msgType === "agent_event") {
        const tid = data.task_id ? String(data.task_id) : "";
        if (tid && data.event && typeof data.event === "object" && (await verifyWsTaskOwnership(tid, "agent_event"))) {
          const ev = data.event as Record<string, unknown>;
          if (ev.kind === "steer") {
            const enriched = await enrichLiveSteerEvent(tid, ev);
            const liveEv = signSteerEventMedia(enriched, deps.settings.secretKey) as Record<string, unknown>;
            wsManager.pushEvent(tid, liveEv);
            cluster.spawn(() => noteSteer(deps.db, tid, enriched));
          } else {
            wsManager.pushEvent(tid, ev);
            if (ev.kind === "question" && (ev.status === undefined || ev.status === null || ev.status === "waiting")) {
              cluster.spawn(() => handleWaitingQuestion(deps, machine.userId, tid, ev));
            }
            if (ev.kind === "session" && ev.session_id) cluster.spawn(() => noteTaskSession(deps.db, tid, String(ev.session_id)));
          }
        }
      } else if (msgType === "agent_tool_use") {
        cluster.spawn(() => handleAgentToolUse(deps, machine.id, machine.name, data));
      } else if (msgType === "ws_relay") {
        cluster.spawn(() => handleWorkspaceRelay(deps, data, realDeviceId, machine.userId));
      } else if (msgType === "term_exit") {
        const tid = String(data.term_id ?? "");
        if (tid.startsWith("term-") && (await verifyWsTaskOwnership(tid, "term_exit"))) {
          dispatchedEphemeralIds.delete(tid);
          wsManager.pushEvent(tid, { kind: "term_exit", exit_code: data.exit_code ?? null });
        }
      } else if (FILE_RESP_TYPES.has(msgType)) {
        wsManager.handleFileResponse(data);
      } else if (msgType === "running_tasks") {
        if (Array.isArray(data.task_ids)) {
          for (const rawTid of data.task_ids.slice(0, 64)) {
            const tid = typeof rawTid === "string" ? rawTid.trim() : "";
            if (tid) wsManager.touchTaskActivity(tid);
          }
        }
        cluster.spawn(async () => {
          await settleLostTasks(deps, realDeviceId, data, machine);
        });
      } else if (msgType === "task_finished") {
        const tidStr = data.task_id ? String(data.task_id) : "";
        if (tidStr && (await verifyWsTaskOwnership(tidStr, "task_finished"))) {
          if (tidStr.startsWith("gitrpc-")) {
            dispatchedEphemeralIds.delete(tidStr);
            wsManager.pushFinished(tidStr, data);
          } else {
            const watched = await wsManager.isWatched(tidStr);
            const canonicalEvents = Array.isArray(data.events)
              ? await enrichFinishedSteerEvents(tidStr, data.events, { cleanup: true })
              : data.events;
            const canonicalData = canonicalEvents === data.events ? data : { ...data, events: canonicalEvents };
            const signedEvents = Array.isArray(canonicalEvents)
              ? signSteerEventsMedia(canonicalEvents, deps.settings.secretKey)
              : canonicalEvents;
            const liveData = signedEvents === canonicalData.events ? canonicalData : { ...canonicalData, events: signedEvents };
            wsManager.pushFinished(tidStr, liveData);
            const saved = await saveFinishedTask(deps.db, tidStr, canonicalData, { ownerMachine: machine });
            deleteCachedTaskOwner(deps.db, tidStr);
            if (saved) {
              for (const hook of taskFinishedHooks) cluster.spawn(() => hook(deps, tidStr, watched));
            } else {
              // A stopped run's placeholder turn gets the reply the agent had given by then
              cluster.spawn(async () => {
                await fillStoppedTurn(deps.db, tidStr);
              });
            }
            cluster.spawn(() => handleTaskFinished(deps, tidStr, typeof data.status === "string" ? data.status : null, machine.name, watched));
          }
        }
      }
    })();
  });

  let cleaned = false;
  let pingTimer: NodeJS.Timeout | null = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    lastWsHeartbeat.delete(machine.id);
    if (lastWsHeartbeat.size > 2000) {
      const cutoff = performance.now() - 600_000;
      for (const [k, ts] of [...lastWsHeartbeat.entries()]) if (ts < cutoff) lastWsHeartbeat.delete(k);
    }
    void wsManager.unregister(realDeviceId, ws).then(() => {
      if (!wsManager.hasDevice(realDeviceId)) {
        return notifyDeviceStatusChange(deps, machine, { online: false, ws: false });
      }
      return undefined;
    }).catch((diagErr) => { logServerDiagIfUnexpected("tasks.cleanup.L617", diagErr); });
  };

  pingTimer = setInterval(() => {
    if (cleaned) return;
    if (ws.readyState !== WebSocket.OPEN || Date.now() - lastActivityAt > DEVICE_WS_IDLE_TIMEOUT_MS) {
      try {
        (ws as unknown as { terminate?: () => void }).terminate?.();
      } catch {
        try {
          ws.close(4008, "ping timeout");
        } catch (diagErr) {
          logServerDiagIfUnexpected("tasks.handleDeviceWsConnection.L633", diagErr);
        }
      }
      cleanup();
      return;
    }
    try {
      (ws as unknown as { ping?: () => void }).ping?.();
    } catch (diagErr) {
      logServerDiagIfUnexpected("tasks.handleDeviceWsConnection.L642", diagErr);
    }
  }, DEVICE_WS_PING_INTERVAL_MS);
  pingTimer.unref?.();

  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

/** Attach the /api/tasks/ws/:device_id WebSocket upgrade handler onto a Node HTTP server. */
export function attachDeviceWebSocket(server: HttpServer, deps: Deps): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || "/";
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    if (pathname === "/api/relay/connect") {
      // Handled by attachRelayWebSocket
      return;
    }
    const m = /^\/api\/tasks\/ws\/(.+)$/.exec(pathname);
    if (!m) {
      socket.destroy();
      return;
    }
    let deviceId: string;
    try {
      deviceId = decodeURIComponent(m[1]!);
    } catch {
      deviceId = m[1]!;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleDeviceWsConnection(ws, deviceId, rawUrl, req.headers, deps);
    });
  });
  return wss;
}

// ---------------------------------------------------------------------------
// HTTP routes (/api/tasks)
// ---------------------------------------------------------------------------
export const taskRoutes = new Hono<AppEnv>();

const dispatchTaskBodySchema = z.object({
  action: z.string().min(1),
  timeout_seconds: z.union([z.number(), z.string()]).optional().transform((val, ctx) => {
    if (val === undefined) return 7200;
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0 || n > 86400) {
      ctx.addIssue({
        code: "custom",
        message: "timeout_seconds must be 0..86400",
        params: { errorType: "int_parsing" },
      });
      return z.NEVER;
    }
    return n;
  }),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
});

const TASK_INPUT_JSON_MAX_BYTES = 16 * 1024 * 1024;

const chatAttachmentSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  mime: z.string().nullable().optional(),
  size: z.number().nonnegative().optional(),
  kind: z.enum(["image", "audio", "video", "document", "text", "archive", "file"]).optional(),
  url: z.string().min(1),
  local_path: z.string().nullable().optional(),
});

const taskInputBodySchema = z.object({
  input: z.string(),
  question_id: optionalNullableString,
  images: z.array(z.string()).max(10).nullable().optional(),
  attachments: z.array(chatAttachmentSchema).max(10).nullable().optional(),
});

async function checkDeviceMediaSteer(
  db: Db,
  task: Pick<DeviceTaskRow, "deviceId" | "machineId">,
  pl: Record<string, unknown>,
  user: UserRow,
  settings: Settings,
): Promise<{ supported: boolean; deviceKeys: string[] }> {
  const keys = new Set<string>();
  const addKey = (val: unknown) => {
    if (typeof val === "string" && val.trim()) keys.add(val.trim());
  };
  addKey(task.deviceId);
  addKey(pl.device_name);
  if (task.machineId) addKey(String(task.machineId));
  const initialKeys = [...keys];
  if (initialKeys.some((k) => deviceHasFeature(k, "media_steer", user, settings))) {
    return { supported: true, deviceKeys: initialKeys };
  }
  try {
    const cond = task.machineId
      ? or(eq(machines.id, task.machineId), eq(machines.collectorTokenHash, task.deviceId), eq(machines.name, task.deviceId))
      : or(eq(machines.collectorTokenHash, task.deviceId), eq(machines.name, task.deviceId));
    const rows = await db
      .select({ id: machines.id, name: machines.name, collectorTokenHash: machines.collectorTokenHash })
      .from(machines)
      .where(cond)
      .limit(2);
    for (const m of rows) {
      addKey(m.collectorTokenHash);
      addKey(m.name);
      if (m.name) addKey(normalizeDeviceName(m.name));
      if (m.id) addKey(String(m.id));
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("tasks.checkDeviceMediaSteer", diagErr);
  }
  const allKeys = [...keys];
  return {
    supported: allKeys.some((k) => deviceHasFeature(k, "media_steer", user, settings)),
    deviceKeys: allKeys,
  };
}

taskRoutes.post("/dispatch/:device_id", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const deviceId = c.req.param("device_id");
  const body = await parseJsonBody(c, dispatchTaskBodySchema);
  const action = body.action;
  if (!EXEC_ACTIONS.has(action)) throw new HttpError(400, `unknown action: ${action}`);
  const timeoutRaw = body.timeout_seconds;

  requireExecEnabled(settings, action);
  const machine = await authorizeDevice(db, settings, deviceId, user);
  const targetDeviceId = machine ? machine.collectorTokenHash : deviceId;

  const taskPayload: Record<string, unknown> = body.payload ? { ...body.payload } : {};

  // Server-enforced cross-agent delegation depth & loop guard
  const delegationMeta = await resolveDelegationMeta(db, user, settings, taskPayload);
  Object.assign(taskPayload, delegationMeta);

  if (action === "agent" && mindResonanceInjector) {
    try {
      const curAppend = String(taskPayload.system_prompt_append ?? "").trim();
      if (!curAppend.includes("【心领神会·")) {
        const subProj = String(taskPayload.project_id ?? taskPayload.cwd ?? "");
        const subQuery = String(taskPayload.user_question ?? taskPayload.prompt ?? "");
        const mindMd = (await mindResonanceInjector(db, user, subQuery, subProj || null)).trim();
        if (mindMd) {
          taskPayload.system_prompt_append = curAppend ? `${curAppend}\n\n${mindMd}` : mindMd;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("tasks.top.L738", diagErr);
    }
  }

  const [inserted] = await db
    .insert(deviceTasks)
    .values({
      id: randomUUID(),
      deviceId: targetDeviceId,
      machineId: machine ? machine.id : null,
      userId: user.id,
      action,
      payload: withoutNul(taskPayload),
      timeoutSeconds: timeoutRaw,
      status: "queued",
    })
    .returning();

  const { task } = await deliverTask(db, inserted!, machine);
  const preview = String(taskPayload.command ?? taskPayload.prompt ?? taskPayload.user_question ?? "");
  await recordAudit(db, user, "device_task.dispatch", auditRequest(c), {
    targetUserId: machine?.userId ?? undefined,
    detail: {
      task_id: String(task.id),
      task_action: action,
      device: machine ? machine.name : deviceId,
      other_users_device: Boolean(machine && machine.userId !== user.id),
      preview: preview.slice(0, 300),
    },
  });
  return c.json(serializeTask(task));
});

taskRoutes.get("", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const deviceId = c.req.query("device_id");
  const status = c.req.query("status");
  const parentTaskId = c.req.query("parent_task_id");
  const runningOnly = c.req.query("running_only") === "1" || c.req.query("running_only") === "true";
  const limit = queryInt(c, "limit", 50, { ge: 1, le: 200 });

  const conds = [];
  if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
  if (deviceId) conds.push(eq(deviceTasks.deviceId, deviceId));
  if (runningOnly) {
    conds.push(
      and(
        inArray(deviceTasks.status, ["queued", "running", "still_running", "pending", "dispatched"]),
        isNull(deviceTasks.finishedAt),
      )!,
    );
  } else if (status) conds.push(eq(deviceTasks.status, status));
  if (parentTaskId) conds.push(sql`${deviceTasks.payload}->>'parent_task_id' = ${parentTaskId}`);

  const rows = await db
    .select({
      id: deviceTasks.id,
      deviceId: deviceTasks.deviceId,
      machineId: deviceTasks.machineId,
      userId: deviceTasks.userId,
      action: deviceTasks.action,
      payload: sql<unknown>`CASE WHEN jsonb_typeof(${deviceTasks.payload}) = 'object' THEN ${deviceTasks.payload} - 'images' - 'system_prompt_append' ELSE ${deviceTasks.payload} END`,
      status: deviceTasks.status,
      exitCode: deviceTasks.exitCode,
      stdout: sql<string | null>`CASE WHEN length(${deviceTasks.stdout}) > 2200 THEN left(${deviceTasks.stdout}, 1000) || E'\n...\n' || right(${deviceTasks.stdout}, 1000) ELSE ${deviceTasks.stdout} END`,
      stderr: deviceTasks.stderr,
      error: deviceTasks.error,
      alerts: deviceTasks.alerts,
      sessionId: deviceTasks.sessionId,
      timeoutSeconds: deviceTasks.timeoutSeconds,
      createdAt: deviceTasks.createdAt,
      dispatchedAt: deviceTasks.dispatchedAt,
      finishedAt: deviceTasks.finishedAt,
    })
    .from(deviceTasks)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(deviceTasks.createdAt))
    .limit(limit);

  return c.json(rows.map((r) => serializeTask({ ...r, events: [] }, { truncateOutput: true, includeEvents: false })));
});

const TASK_BATCH_MAX_IDS = 50;

// Must be registered BEFORE /:task_id so "batch" is not parsed as a UUID task_id.
taskRoutes.get("/batch", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const rawIdsParam = (c.req.query("ids") ?? "").trim();
  if (!rawIdsParam) {
    return c.json({ tasks: {}, missing: [] });
  }
  const requested: string[] = [];
  const seenRaw = new Set<string>();
  for (const part of rawIdsParam.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seenRaw.has(trimmed)) continue;
    seenRaw.add(trimmed);
    requested.push(trimmed);
  }
  if (requested.length > TASK_BATCH_MAX_IDS) {
    throw new HttpError(400, `too many task ids: max ${TASK_BATCH_MAX_IDS}`);
  }

  const validUuids: string[] = [];
  const validSet = new Set<string>();
  const normByRaw = new Map<string, string | null>();
  for (const rawId of requested) {
    const norm = normalizeUuid(rawId);
    normByRaw.set(rawId, norm);
    if (norm && !validSet.has(norm)) {
      validSet.add(norm);
      validUuids.push(norm);
    }
  }

  const byId = new Map<string, DeviceTaskRow>();
  if (validUuids.length) {
    const conds = [inArray(deviceTasks.id, validUuids)];
    if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
    const rows = await db
      .select()
      .from(deviceTasks)
      .where(and(...conds));
    for (const row of rows) {
      byId.set(String(row.id).toLowerCase(), row);
    }
  }

  const tasks: Record<string, Record<string, unknown>> = {};
  const missing: string[] = [];
  for (const rawId of requested) {
    const norm = normByRaw.get(rawId);
    const task = norm ? byId.get(norm) : undefined;
    if (!task) {
      missing.push(rawId);
    } else {
      tasks[rawId] = serializeTask(task, { secretKey: settings.secretKey });
    }
  }
  return c.json({ tasks, missing });
});

taskRoutes.get("/:task_id", async (c) => {
  const user = await currentUser(c);
  const tid = pathUuid(c, "task_id");
  const [task] = await c.var.deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || (!seesAll(user, c.var.deps.settings) && task.userId !== user.id)) {
    throw new HttpError(404, "Not Found");
  }
  return c.json(serializeTask(task, { secretKey: c.var.deps.settings.secretKey }));
});

taskRoutes.post("/:task_id/cancel", async (c) => {
  const user = await currentUser(c);
  const rawId = c.req.param("task_id");
  const tid = normalizeUuid(rawId);
  if (!tid) throw new HttpError(400, `invalid task id format: ${rawId}`);

  const [task] = await c.var.deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || (!seesAll(user, c.var.deps.settings) && task.userId !== user.id)) {
    throw new HttpError(404, "Not Found");
  }
  if (["succeeded", "failed", "timeout", "cancelled"].includes(task.status) || Boolean(task.finishedAt)) {
    const cancelledChildren = await cancelDescendantTasks(c.var.deps.db, user, c.var.deps.settings, String(task.id));
    return c.json({ ...serializeTask(task), ...(cancelledChildren.length ? { cancelled_children: cancelledChildren } : {}) });
  }
  await wsManager.sendCancel(task.deviceId, String(task.id));
  const [updated] = await c.var.deps.db
    .update(deviceTasks)
    .set({ status: "cancelled", finishedAt: new Date().toISOString() })
    .where(and(eq(deviceTasks.id, tid), isNull(deviceTasks.finishedAt)))
    .returning();
  const cancelledChildren = await cancelDescendantTasks(c.var.deps.db, user, c.var.deps.settings, String(task.id));
  return c.json({ ...serializeTask(updated ?? task), ...(cancelledChildren.length ? { cancelled_children: cancelledChildren } : {}) });
});

taskRoutes.post("/:task_id/input", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const rawId = c.req.param("task_id");
  const rawBody = await parseJsonObject(c, { maxBytes: TASK_INPUT_JSON_MAX_BYTES });
  const parsedBody = taskInputBodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    throw new HttpError(422, zodIssuesToFieldErrors(parsedBody.error.issues, "body", rawBody));
  }
  const body = parsedBody.data;
  const inputText = body.input;
  const questionId = body.question_id ? body.question_id : null;
  const images = body.images ?? [];
  const rawAttachments = body.attachments ?? [];
  const hasMedia = images.length > 0 || rawAttachments.length > 0;

  const tid = normalizeUuid(rawId);
  if (!tid) return c.json({ ok: false, reason: `invalid task id format: ${rawId}` });

  const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || (!seesAll(user, settings) && task.userId !== user.id)) {
    throw new HttpError(404, "Not Found");
  }
  const pl = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const convId = String(pl.conversation_id ?? "").trim();

  if (!hasMedia) {
    if (task.status !== "queued" && task.status !== "running") {
      const queued = Boolean(convId && !questionId && (await addFollowup(task.userId ?? user.id, convId, inputText)));
      return c.json({ ok: false, queued, reason: `task status is ${task.status}, not running` });
    }
    const sent = await wsManager.sendInput(task.deviceId, String(task.id), inputText, questionId);
    if (!sent && convId && !questionId) {
      return c.json({ ok: false, queued: await addFollowup(task.userId ?? user.id, convId, inputText) });
    }
    return c.json({ ok: sent });
  }

  if (task.status !== "queued" && task.status !== "running") {
    return c.json({ ok: false, queued: false, reason: `task status is ${task.status}, not running` });
  }

  const { supported, deviceKeys } = await checkDeviceMediaSteer(db, task, pl, user, settings);
  if (!supported) {
    return c.json({ ok: false, queued: false, reason: "device does not support mid-run media steer" });
  }

  const normalizedAtts = rawAttachments.length > 0
    ? normalizeTurnAttachments(rawAttachments, user.id, resolveMaxAttachmentBytes(settings))
    : [];
  const mediaConvId = convId || tid;
  const preparedImages = images.length > 0
    ? await prepareAgentImages(settings, db, user.id, mediaConvId, task.deviceId, images).catch(() => null)
    : null;
  const preparedAtts = normalizedAtts.length > 0
    ? await prepareAgentAttachments(settings, user, mediaConvId, deviceKeys, normalizedAtts).catch(() => null)
    : null;

  const preparedImgCount = preparedImages?.data.length ?? 0;
  const preparedAttCount = preparedAtts?.dispatch.length ?? 0;
  if (preparedImgCount === 0 && preparedAttCount === 0) {
    return c.json({ ok: false, queued: false, reason: "failed to prepare media" });
  }

  const agentInput = [preparedImages?.note, preparedAtts?.note, inputText.trim()].filter(Boolean).join("\n\n") || inputText;
  const displayAtts = preparedAtts?.updated.length ? preparedAtts.updated : normalizedAtts;
  const storedDisplayImages = preparedImgCount > 0 ? await storeImages(settings, images).catch(() => []) : [];
  const signedDisplayImages = storedDisplayImages.map((u) => signMediaUrl(u, settings.secretKey));
  const signedDisplayAtts = displayAtts.length > 0 ? signTurnAttachments(displayAtts, settings.secretKey) : [];
  const displayText =
    inputText.trim() ||
    [
      preparedImgCount ? (preparedImgCount > 1 ? `[图片 ×${preparedImgCount}]` : "[图片]") : "",
      displayAtts.length
        ? displayAtts.length > 1
          ? `[附件 ×${displayAtts.length}]`
          : `[附件: ${displayAtts[0]?.name || "文件"}]`
        : "",
    ]
      .filter(Boolean)
      .join(" ");

  if (storedDisplayImages.length > 0 || displayAtts.length > 0) {
    await rememberSteerMedia(String(task.id), {
      text: displayText,
      ...(storedDisplayImages.length > 0 ? { images: storedDisplayImages } : {}),
      ...(displayAtts.length > 0 ? { attachments: displayAtts } : {}),
    });
  }

  const sent = await wsManager.sendInput(task.deviceId, String(task.id), agentInput, questionId, {
    displayText,
    conversationId: mediaConvId,
    ...(preparedImgCount > 0 && preparedImages ? { images: preparedImages.data, imageNames: preparedImages.names } : {}),
    ...(preparedAttCount > 0 && preparedAtts ? { attachments: preparedAtts.dispatch } : {}),
    ...(storedDisplayImages.length > 0 ? { displayImages: storedDisplayImages } : {}),
    ...(displayAtts.length > 0 ? { displayAttachments: displayAtts } : {}),
  });
  if (!sent) {
    return c.json({ ok: false, queued: false });
  }
  return c.json({
    ok: true,
    ...(signedDisplayImages.length > 0 ? { images: signedDisplayImages } : {}),
    ...(signedDisplayAtts.length > 0 ? { attachments: signedDisplayAtts } : {}),
  });
});
