// Live task watcher for collaborative plan steps: subscribes to WS task events and
// polls with lightweight DB projections before reading full stdout/stderr/events rows.
import { eq } from "drizzle-orm";

import type { Deps } from "../../context";
import { deviceTasks } from "../../db/pulled/schema";
import { normalizeUuid } from "../../http";
import { markUsageLimit } from "../agent-limits";
import { wsManager } from "../ws-manager";
import { finishStep } from "./store";
import { LOST_DISPATCH_MS, parseMs, TICK_MS } from "./types";

const TERMINAL_TASK_STATUSES = new Set(["succeeded", "failed", "timeout", "cancelled", "still_running"]);

export async function watchTask(
  deps: Deps,
  planId: string,
  sid: string,
  attempt: number,
  taskId: string,
  signal: AbortSignal,
): Promise<void> {
  const tid = normalizeUuid(taskId);
  if (!tid) {
    await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "任务号无效" });
    return;
  }
  const q = await wsManager.subscribeTask(tid);
  const onAbort = () => {
    q.putNowait({ type: "_abort" });
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const [probe] = await deps.db
        .select({
          id: deviceTasks.id,
          status: deviceTasks.status,
          finishedAt: deviceTasks.finishedAt,
          createdAt: deviceTasks.createdAt,
          dispatchedAt: deviceTasks.dispatchedAt,
          timeoutSeconds: deviceTasks.timeoutSeconds,
        })
        .from(deviceTasks)
        .where(eq(deviceTasks.id, tid))
        .limit(1);
      if (!probe) {
        await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "设备任务不见了" });
        return;
      }
      if (TERMINAL_TASK_STATUSES.has(probe.status) || probe.finishedAt) {
        const [t] = await deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
        if (!t) {
          await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "设备任务不见了" });
          return;
        }
        await finishStep(
          deps.db,
          planId,
          sid,
          attempt,
          markUsageLimit({
            action: "agent",
            status: t.status,
            exit_code: t.exitCode,
            stdout: t.stdout,
            stderr: t.stderr,
            error: t.error,
            events: t.events ?? [],
            session_id: t.sessionId,
          }),
        );
        return;
      }
      const createdMs = parseMs(probe.createdAt) ?? Date.now();
      if (probe.status === "queued" && !probe.dispatchedAt && Date.now() - createdMs > LOST_DISPATCH_MS) {
        await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "任务没有送到设备" });
        return;
      }
      const limitMs = ((probe.timeoutSeconds || 0) + 900) * 1000;
      if (probe.timeoutSeconds && Date.now() - createdMs > limitMs) {
        await finishStep(deps.db, planId, sid, attempt, { status: "timeout", error: "设备超过时限没有回报结果" });
        return;
      }
      const ev = await q.get(TICK_MS);
      if (signal.aborted) return;
      if (ev && (ev.type === "task_finished" || ev.type === "task_result")) {
        // Give saveFinishedTask a brief beat if DB write races WS wakeup, then re-probe immediately.
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await wsManager.unsubscribeTask(tid);
  }
}
