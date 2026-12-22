// Live task watcher for collaborative plan steps: subscribes to WS task events and
// polls with throttled lightweight DB projections before reading full stdout/stderr/events rows.
import { eq } from "drizzle-orm";

import type { Deps } from "../../context";
import { deviceTasks } from "../../db/pulled/schema";
import { normalizeUuid } from "../../http";
import { pgMs } from "../../pytime";
import { markUsageLimit } from "../agent-limits";
import { isDetached } from "../detach";
import { createTaskDeadline } from "../orchestrator";
import { wsManager } from "../ws-manager";
import { finishStep } from "./store";
import { LOST_DISPATCH_MS, parseMs, TICK_MS } from "./types";

const TERMINAL_TASK_STATUSES = new Set(["succeeded", "failed", "timeout", "cancelled", "still_running"]);
const TERMINAL_WS_EVENTS = new Set(["task_finished", "task_result", "task_error"]);
const ACTIVITY_WS_EVENTS = new Set(["task_chunk", "task_event", "agent_event", "task_progress", "task_alert"]);

export const WATCH_DB_POLL_INTERVAL_MS = 10_000;
export const WATCH_TIMEOUT_GRACE_MS = 900_000;

export interface WatchTaskOptions {
  pollIntervalMs?: number;
  timeoutGraceMs?: number;
  maxWallMs?: number;
  tickMs?: number;
}

export async function watchTask(
  deps: Deps,
  planId: string,
  sid: string,
  attempt: number,
  taskId: string,
  signal: AbortSignal,
  opts?: WatchTaskOptions,
): Promise<void> {
  const tid = normalizeUuid(taskId);
  if (!tid) {
    await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "任务号无效" });
    return;
  }
  const pollIntervalMs = opts?.pollIntervalMs ?? WATCH_DB_POLL_INTERVAL_MS;
  const timeoutGraceMs = opts?.timeoutGraceMs ?? WATCH_TIMEOUT_GRACE_MS;
  const tickMs = opts?.tickMs ?? TICK_MS;

  const q = await wsManager.subscribeTask(tid);
  const onAbort = () => {
    q.putNowait({ type: "_abort" });
  };
  signal.addEventListener("abort", onAbort, { once: true });

  let lastDbCheckAt = 0;
  let forceDbCheck = true;
  const watchState: { deadline: ReturnType<typeof createTaskDeadline> | null } = { deadline: null };

  const probeDb = async (): Promise<boolean> => {
    const [probe] = await deps.db
      .select({
        id: deviceTasks.id,
        action: deviceTasks.action,
        status: deviceTasks.status,
        finishedAt: deviceTasks.finishedAt,
        createdAt: deviceTasks.createdAt,
        dispatchedAt: deviceTasks.dispatchedAt,
        timeoutSeconds: deviceTasks.timeoutSeconds,
      })
      .from(deviceTasks)
      .where(eq(deviceTasks.id, tid))
      .limit(1);
    lastDbCheckAt = Date.now();
    forceDbCheck = false;
    if (!probe) {
      await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "设备任务不见了" });
      return true;
    }
    if (TERMINAL_TASK_STATUSES.has(probe.status) || probe.finishedAt) {
      const [t] = await deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
      if (!t) {
        await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "设备任务不见了" });
        return true;
      }
      await finishStep(
        deps.db,
        planId,
        sid,
        attempt,
        markUsageLimit({
          action: t.action || "agent",
          status: t.status,
          exit_code: t.exitCode,
          stdout: t.stdout,
          stderr: t.stderr,
          error: t.error,
          events: t.events ?? [],
          session_id: t.sessionId,
        }),
      );
      return true;
    }
    const createdMs = pgMs(probe.createdAt) ?? parseMs(probe.createdAt) ?? Date.now();
    if (probe.status === "queued" && !probe.dispatchedAt && Date.now() - createdMs > LOST_DISPATCH_MS) {
      await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "任务没有送到设备" });
      return true;
    }
    if (!watchState.deadline && probe.timeoutSeconds && probe.timeoutSeconds > 0) {
      watchState.deadline = createTaskDeadline({
        action: probe.action || "agent",
        timeoutMs: probe.timeoutSeconds * 1000 + timeoutGraceMs,
        startedAtMs: createdMs,
        nowMs: Date.now(),
        ...(opts?.maxWallMs !== undefined ? { maxWallMs: opts.maxWallMs } : {}),
      });
    }
    return false;
  };

  try {
    while (!signal.aborted) {
      if (forceDbCheck || Date.now() - lastDbCheckAt >= pollIntervalMs) {
        if (await probeDb()) return;
        if (signal.aborted) return;
      }

      const activeDeadline = watchState.deadline;
      if (activeDeadline?.expired()) {
        if (await probeDb()) return;
        if (signal.aborted) return;
        if (activeDeadline.expired()) {
          await finishStep(deps.db, planId, sid, attempt, {
            status: "timeout",
            error: activeDeadline.hitWallCap()
              ? `智能体持续运行超过 ${Math.round(activeDeadline.wallCapMs / 3600_000)} 小时跟踪上限`
              : "设备超过时限没有回报结果",
          });
          return;
        }
      }

      const nowMs = Date.now();
      const untilNextPoll = Math.max(20, pollIntervalMs - (nowMs - lastDbCheckAt));
      const untilDeadline = activeDeadline ? Math.max(20, activeDeadline.remainingMs(nowMs)) : tickMs;
      const waitMs = Math.max(20, Math.min(tickMs, untilNextPoll, untilDeadline));

      const ev = await q.get(waitMs);
      if (signal.aborted) return;
      if (!ev) continue;

      const evType = String(ev.type ?? "");
      if (evType === "_abort") continue;

      if (TERMINAL_WS_EVENTS.has(evType)) {
        // Give saveFinishedTask a brief beat if DB write races WS wakeup, then re-probe immediately.
        await new Promise((r) => setTimeout(r, 50));
        if (signal.aborted) return;
        forceDbCheck = true;
      } else if (ACTIVITY_WS_EVENTS.has(evType)) {
        watchState.deadline?.touch();
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await wsManager.unsubscribeTask(tid, { keepClusterClaim: isDetached(signal) });
  }
}
