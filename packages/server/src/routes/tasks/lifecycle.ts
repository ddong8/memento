// Task serialization, delegation recursion guard, descendant cancellation, finish persistence
// & lost-task settlement extracted from routes/tasks.ts.
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import { loadSettings, type Settings } from "../../config";
import type { Deps } from "../../context";
import { withoutNul, type Db } from "../../db/client";
import { deviceTasks } from "../../db/pulled/schema";
import { logServerDiag, logServerDiagIfUnexpected } from "../../diag-log";
import { HttpError, normalizeUuid } from "../../http";
import { pgToIso } from "../../pytime";
import { cleanSessionId, reportedSessionId } from "../../services/agent-ids";
import { classifyAgentFailure, extractWorktreeFromEvents, markUsageLimit, usageLimitMessage } from "../../services/agent-limits";
import { signSteerEventsMedia } from "../../services/ask-store";
import type { DeviceTaskRow } from "../../services/device-dispatch";
import { enrichFinishedSteerEvents } from "../../services/steer-media";
import { seesAll } from "../../services/visibility";
import { wsManager } from "../../services/ws-manager";
import {
  buildTaskOwnerWhere,
  taskBelongsToMachine,
  type DeviceOwnerIdentity,
  type SaveFinishedTaskOptions,
} from "./ownership";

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

export type TaskFinishedHook = (deps: Deps, taskId: string, watched: boolean) => Promise<void>;
const taskFinishedHooks: TaskFinishedHook[] = [];

export function registerTaskFinishedHook(fn: TaskFinishedHook): void {
  taskFinishedHooks.push(fn);
}

export function getTaskFinishedHooks(): readonly TaskFinishedHook[] {
  return taskFinishedHooks;
}

export type MindResonanceInjector = (db: Db, user: UserRow, query: string, project: string | null) => Promise<string>;
let mindResonanceInjector: MindResonanceInjector | null = null;

export function registerMindResonanceInjector(fn: MindResonanceInjector): void {
  mindResonanceInjector = fn;
}

export function getMindResonanceInjector(): MindResonanceInjector | null {
  return mindResonanceInjector;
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

export async function noteTaskSession(db: Db, taskId: string, sessionId: string): Promise<void> {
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
