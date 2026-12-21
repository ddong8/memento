// Asynchronous device task dispatch, multi-task wait aggregator, agent diagnosis & orphan task cleanup.
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { withoutNul } from "../../db/client";
import { deviceTasks } from "../../db/pulled/schema";
import { normalizeUuid } from "../../http";
import { cleanSessionId } from "../agent-ids";
import { buildRecoveryHandoff, classifyAgentFailure, extractWorktreeFromEvents, findWaitingQuestion } from "../agent-limits";
import { deliverTask } from "../device-dispatch";
import { getCachedDeviceQuotas, getDeviceEnvironmentSummary } from "../device-reports";
import { validateShellCommandAgainstIronRules } from "../mind-resonance-service";
import { seesAll } from "../visibility";
import { wsManager } from "../ws-manager";
import { deviceCwd, lookupUserDevice, summarizeTaskRow } from "./device-helpers";
import { ORPHAN_STOPPED, resolveAgentBinary, TERMINAL_TASK_STATUSES } from "./schemas";

export async function startTaskOnDevice(
  deps: Deps,
  user: UserRow,
  opts: {
    device: string;
    agent: string;
    prompt: string;
    cwd?: string | null;
    model?: string | null;
    useWorktree?: boolean;
    permissionMode?: string | null;
    sessionId?: string | null;
    conversationId?: string | null;
    recoverFromTaskId?: string | null;
    timeoutSeconds?: number;
    onEvent?: (ev: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  if (!settings.remoteExec) {
    return { status: "failed", error: "远程执行未开启（MEMENTO_REMOTE_EXEC=0）" };
  }
  const machine = await lookupUserDevice(deps, user, opts.device);
  if (!machine) return { status: "failed", error: `未找到设备「${opts.device}」` };

  const agentNorm = (opts.agent || "claude").trim().toLowerCase();
  const action: "shell" | "agent" = agentNorm === "shell" ? "shell" : "agent";
  const resolvedBinary = action === "agent" ? resolveAgentBinary(agentNorm) : undefined;
  let effectivePrompt = (opts.prompt || "").trim();
  let inheritedCwd = opts.cwd ?? null;
  let recoveredFrom: string | null = null;

  if (opts.recoverFromTaskId) {
    const prevUuid = normalizeUuid(opts.recoverFromTaskId);
    if (prevUuid) {
      const [prev] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, prevUuid)).limit(1);
      if (prev && (seesAll(user, settings) || prev.userId === user.id)) {
        recoveredFrom = String(prev.id);
        const prevPl = prev.payload && typeof prev.payload === "object" && !Array.isArray(prev.payload) ? (prev.payload as Record<string, unknown>) : {};
        if (!inheritedCwd) {
          const prevWt = extractWorktreeFromEvents(prev.events);
          inheritedCwd = prevWt?.path || (typeof prevPl.cwd === "string" ? prevPl.cwd : null);
        }
        if (action === "agent") {
          effectivePrompt = buildRecoveryHandoff(
            {
              id: String(prev.id),
              action: prev.action,
              status: prev.status,
              error: prev.error,
              stderr: prev.stderr,
              stdout: prev.stdout,
              payload: prevPl,
              events: prev.events,
            },
            effectivePrompt,
          );
        }
      }
    }
  }

  if (action === "shell") {
    const [allowed, warning] = validateShellCommandAgainstIronRules(effectivePrompt, machine.name);
    if (!allowed) return { status: "failed", error: warning || "命令被安全策略拦截" };
  }

  const deviceId = machine.collectorTokenHash || machine.name;
  const effectiveCwd = deviceCwd(machine.name, inheritedCwd);
  const cleanSid = cleanSessionId(opts.sessionId, resolvedBinary);
  let sysAppend = "";
  if (action === "agent" && !cleanSid) {
    const envSummary =
      getDeviceEnvironmentSummary(deviceId, user, settings) ??
      getDeviceEnvironmentSummary(machine.name, user, settings);
    if (envSummary) {
      sysAppend = `【目标设备就绪环境指纹画像】\n${envSummary}`;
    }
  }
  const maxTimeoutSec = action === "agent" ? 86400 : 3600;
  const timeoutSec = Math.min(maxTimeoutSec, Math.max(30, opts.timeoutSeconds ?? (action === "shell" ? 300 : 7200)));
  const taskId = randomUUID();
  const payload: Record<string, unknown> = {
    ...(action === "shell"
      ? { command: effectivePrompt }
      : {
          prompt: effectivePrompt,
          user_question: (opts.prompt || "").slice(0, 600),
          title: (opts.prompt || "").split("\n")[0]!.slice(0, 60),
          binary: resolvedBinary || "claude",
        }),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(cleanSid ? { session_id: cleanSid } : {}),
    ...(opts.permissionMode ? { permission_mode: opts.permissionMode } : {}),
    ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    ...(sysAppend ? { system_prompt_append: sysAppend } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.useWorktree ? { worktree: true, isolated_worktree: true } : {}),
    ...(recoveredFrom ? { recovered_from_task_id: recoveredFrom } : {}),
  };

  const nowIso = new Date().toISOString();
  const [task] = await db
    .insert(deviceTasks)
    .values(
      withoutNul({
        id: taskId,
        deviceId,
        machineId: machine.id,
        userId: user.id,
        action,
        payload,
        status: "queued",
        alerts: [],
        events: [],
        sessionId: cleanSid,
        timeoutSeconds: timeoutSec,
        createdAt: nowIso,
      }),
    )
    .returning();

  const { sent: delivered } = await deliverTask(db, task!, machine, { waitForReconnect: true });
  if (!delivered) {
    return {
      status: "failed",
      task_id: taskId,
      device_id: deviceId,
      device_name: machine.name,
      action,
      ...(resolvedBinary ? { binary: resolvedBinary } : {}),
      error: `设备「${machine.name}」当前离线或无法连接。`,
    };
  }
  opts.onEvent?.({
    type: "task_progress",
    task_id: taskId,
    device_id: deviceId,
    device_name: machine.name,
    action,
    status: "running",
  });
  return {
    status: "running",
    task_id: taskId,
    device_id: deviceId,
    device_name: machine.name,
    action,
    ...(resolvedBinary ? { binary: resolvedBinary } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(opts.useWorktree ? { worktree_requested: true } : {}),
    ...(recoveredFrom ? { recovered_from_task_id: recoveredFrom } : {}),
  };
}

export async function waitForTasks(
  deps: Deps,
  user: UserRow,
  opts: {
    taskIds: string[];
    mode?: "all" | "any";
    waitSeconds?: number;
    signal?: AbortSignal;
    onEvent?: (ev: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  const validIds = [...new Set(opts.taskIds.map((id) => normalizeUuid(id)).filter((x): x is string => Boolean(x)))];
  if (!validIds.length) return { error: "没有提供有效的 task_id", tasks: [] };

  const mode = opts.mode === "any" ? "any" : "all";
  const waitSec = Math.min(600, Math.max(1, opts.waitSeconds ?? 120));
  const deadline = Date.now() + waitSec * 1000;

  const loadMetaRows = async () => {
    const rows = await db
      .select({
        id: deviceTasks.id,
        userId: deviceTasks.userId,
        status: deviceTasks.status,
        finishedAt: deviceTasks.finishedAt,
        hasWaitingQuestion: sql<boolean>`EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(${deviceTasks.events}, '[]'::jsonb)) ev WHERE ev->>'kind' = 'question' AND (ev->>'status' IS NULL OR ev->>'status' = 'waiting'))`,
      })
      .from(deviceTasks)
      .where(inArray(deviceTasks.id, validIds));
    return rows.filter((r) => seesAll(user, settings) || r.userId === user.id);
  };

  const loadFullRows = async (ids: string[]) => {
    if (!ids.length) return [];
    const rows = await db.select().from(deviceTasks).where(inArray(deviceTasks.id, ids));
    return rows.filter((r) => seesAll(user, settings) || r.userId === user.id);
  };

  const subs = new Map<string, Awaited<ReturnType<typeof wsManager.subscribeTask>>>();
  const liveQuestions = new Map<string, { id: string; question: string; options: string[] }>();
  const finishedLive = new Set<string>();
  const stopPumps: boolean[] = [false];
  let wakeLoop: (() => void) | null = null;
  const triggerWake = () => {
    const fn = wakeLoop;
    wakeLoop = null;
    fn?.();
  };

  for (const tid of validIds) {
    const q = await wsManager.subscribeTask(tid);
    subs.set(tid, q);
    void (async () => {
      while (!stopPumps[0] && !opts.signal?.aborted) {
        const ev = await q.get(1500);
        if (!ev) continue;
        const t = String(ev.type ?? "");
        if (t === "task_event" && ev.event && typeof ev.event === "object") {
          const inner = ev.event as Record<string, unknown>;
          if (inner.kind === "question" && (inner.status === "waiting" || inner.status === undefined || inner.status === null)) {
            const qObj = findWaitingQuestion([inner]);
            if (qObj) {
              liveQuestions.set(tid, qObj);
              triggerWake();
            }
          }
          opts.onEvent?.({ type: "task_event", task_id: tid, event: inner });
        } else if (t === "task_chunk") {
          opts.onEvent?.({ type: "task_chunk", task_id: tid, stream: ev.stream ?? "stdout", text: ev.text ?? "" });
        } else if (t === "task_progress") {
          opts.onEvent?.({ type: "task_progress", task_id: tid, status: ev.status ?? "running" });
        } else if (t === "task_alert") {
          opts.onEvent?.({ type: "task_alert", task_id: tid, alert: ev.alert });
        } else if (t === "task_finished" || t === "task_result") {
          finishedLive.add(tid);
          triggerWake();
          break;
        }
      }
    })();
  }

  try {
    for (;;) {
      const metaRows = await loadMetaRows();
      const doneCount = metaRows.filter((r) => TERMINAL_TASK_STATUSES.has(r.status) || Boolean(r.finishedAt) || finishedLive.has(r.id)).length;
      const waitingCount = metaRows.filter(
        (r) =>
          !TERMINAL_TASK_STATUSES.has(r.status) &&
          !r.finishedAt &&
          (liveQuestions.has(r.id) || Boolean(r.hasWaitingQuestion)),
      ).length;
      const ready =
        opts.signal?.aborted ||
        waitingCount > 0 ||
        (mode === "any" && doneCount > 0) ||
        (mode === "all" && metaRows.length > 0 && doneCount >= metaRows.length) ||
        Date.now() >= deadline;
      if (ready) {
        const rows = await loadFullRows(metaRows.map((r) => r.id));
        const summaries = rows.map((r) => {
          const s = summarizeTaskRow(r);
          if (!s.waiting_question && liveQuestions.has(s.task_id) && !TERMINAL_TASK_STATUSES.has(s.status)) {
            s.waiting_question = liveQuestions.get(s.task_id)!;
            s.diagnosis = classifyAgentFailure({
              action: r.action,
              status: s.status,
              events: [{ kind: "question", status: "waiting", ...s.waiting_question }],
            });
          }
          return s;
        });
        const finalDone = summaries.filter((s) => TERMINAL_TASK_STATUSES.has(s.status) || finishedLive.has(s.task_id)).length;
        const finalWaiting = summaries.filter((s) => Boolean(s.waiting_question) && !TERMINAL_TASK_STATUSES.has(s.status)).length;
        return {
          mode,
          done_count: finalDone,
          pending_count: Math.max(0, summaries.length - finalDone),
          waiting_question_count: finalWaiting,
          timed_out_waiting: Date.now() >= deadline && finalDone < summaries.length && finalWaiting === 0,
          tasks: summaries,
        };
      }
      await new Promise<void>((resolve) => {
        const ms = Math.min(1500, Math.max(250, deadline - Date.now()));
        const timer = setTimeout(() => {
          if (wakeLoop === onWake) wakeLoop = null;
          resolve();
        }, ms);
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        wakeLoop = onWake;
      });
    }
  } finally {
    stopPumps[0] = true;
    for (const tid of subs.keys()) wsManager.unsubscribeTask(tid);
  }
}

export async function diagnoseAgent(
  deps: Deps,
  user: UserRow,
  opts: { taskId?: string | null; device?: string | null; agent?: string | null },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  const planMod = await import("../plan-service");
  const snapshot = await planMod.capabilitySnapshot(deps, user, true);

  let taskSummary: ReturnType<typeof summarizeTaskRow> | null = null;
  let targetDeviceId = opts.device ?? null;
  let targetAgent = opts.agent ? opts.agent.trim().toLowerCase() : null;
  let targetModel: string | null = null;
  let failureCategory: string | null = null;

  if (opts.taskId) {
    const tid = normalizeUuid(opts.taskId);
    if (!tid) return { error: `无效的 task_id：${opts.taskId}` };
    const [row] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
    if (!row || (!seesAll(user, settings) && row.userId !== user.id)) {
      return { error: `未找到任务 ${opts.taskId}` };
    }
    taskSummary = summarizeTaskRow(row);
    targetDeviceId = targetDeviceId || row.deviceId;
    const bin = String(taskSummary.binary || "");
    targetAgent = targetAgent || (bin === "agy" ? "antigravity" : bin.toLowerCase());
    targetModel = taskSummary.model;
    failureCategory = taskSummary.diagnosis.category;
  }

  const resolvedMachine = targetDeviceId ? await lookupUserDevice(deps, user, targetDeviceId) : null;
  const resolvedDevId = resolvedMachine ? resolvedMachine.collectorTokenHash || resolvedMachine.name : targetDeviceId;
  const wsOnline = resolvedDevId
    ? wsManager.isOnline(resolvedDevId) || (resolvedMachine ? wsManager.isOnline(resolvedMachine.name) || wsManager.isOnline(resolvedMachine.id) : false)
    : false;
  const snapDev = snapshot.devices.find((d) => d.device_id === resolvedDevId || (resolvedMachine && d.name === resolvedMachine.name)) ?? null;
  const agentInfo = targetAgent && snapDev ? snapDev.agents[targetAgent] ?? null : null;
  const rawQuotas = resolvedDevId ? getCachedDeviceQuotas(resolvedDevId, user, settings) : null;

  const recoveryCandidates = planMod.suggestRecoveryCandidates(snapshot, {
    failedDeviceId: resolvedDevId,
    failedAgent: targetAgent,
    failedModel: targetModel,
    failureCategory,
    limit: 5,
  });

  let recentTasks: ReturnType<typeof summarizeTaskRow>[] = [];
  if (!taskSummary && resolvedDevId) {
    const conds = [eq(deviceTasks.deviceId, resolvedDevId)];
    if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
    const rows = await db.select().from(deviceTasks).where(and(...conds)).orderBy(desc(deviceTasks.createdAt)).limit(6);
    recentTasks = rows.map(summarizeTaskRow);
  }

  return {
    ...(taskSummary ? { task: taskSummary } : {}),
    device_health: resolvedDevId
      ? {
          device_id: resolvedDevId,
          device_name: resolvedMachine?.name || snapDev?.name || resolvedDevId,
          ws_online: wsOnline,
          in_capability_snapshot: Boolean(snapDev),
          running_tasks: snapDev?.running ?? 0,
          target_agent: targetAgent,
          target_agent_status: agentInfo,
          quota_updated_at: snapDev?.quota_at ?? rawQuotas?.updated_at ?? null,
        }
      : null,
    online_devices_summary: snapshot.devices.map((d) => ({
      device_id: d.device_id,
      name: d.name,
      running: d.running,
      usable_agents: Object.entries(d.agents)
        .filter(([, info]) => info.usable !== false)
        .map(([a, info]) => ({ agent: a, model: info.model || "", remaining_percent: info.remaining_percent ?? null })),
    })),
    recovery_candidates: recoveryCandidates,
    ...(recentTasks.length ? { recent_device_tasks: recentTasks } : {}),
  };
}

export async function stopOrphanedAgentTasks(deps: Deps, userId: string, convId: string): Promise<(typeof deviceTasks.$inferSelect)[]> {
  const { db } = deps;
  const rows = await db
    .select()
    .from(deviceTasks)
    .where(
      and(
        eq(deviceTasks.userId, userId),
        eq(deviceTasks.action, "agent"),
        sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`,
        inArray(deviceTasks.status, ["queued", "pending", "dispatched", "running"]),
        isNull(deviceTasks.finishedAt),
      ),
    );
  const nowIso = new Date().toISOString();
  for (const r of rows) {
    await wsManager.cancelWhenBack(r.deviceId, r.id).catch(() => false);
    await db.update(deviceTasks).set({ status: "cancelled", error: ORPHAN_STOPPED, finishedAt: nowIso }).where(eq(deviceTasks.id, r.id));
  }
  return rows;
}
