// Collaborative multi-agent plans facade: step execution, DAG scheduling & cluster runner lifecycle
// (server/server/services/plan_service.py).
// Submodules live under `./plan-service/` (types, roster, steps, store).
import { eq, inArray } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import type { Db } from "../db/client";
import { agentPlans, deviceTasks, users } from "../db/pulled/schema";
import { logServerDiag } from "../diag-log";
import { normalizeUuid } from "../http";
import { markUsageLimit } from "./agent-limits";
import { cluster } from "./cluster";
import { DETACH_DEVICE_TASK } from "./detach";
import { runOnDevice } from "./orchestrator";
import { getRuntimeSystemSettings } from "./system-settings";
import { displayDeviceName } from "./task-alerts";

import {
  agentPenalty,
  agentUsable,
  canRun,
  capabilitySnapshot,
  chooseAssignment,
  excludedModels,
  modelRoster,
  pickFallbackModel,
  refreshQuotas,
  stepModel,
  suggestRecoveryCandidates,
} from "./plan-service/roster";
import {
  assignSteps,
  buildStepPrompt,
  newStep,
  normalizeSteps,
  parsePlanJson,
  planOut,
  planProgress,
  planRoster,
} from "./plan-service/steps";
import {
  cancelPlan,
  cancelStep,
  createPlanRow,
  editSteps,
  finalizePlan,
  finishStep,
  makePlan,
  mutatePlan,
  replanRow,
  retryStepRow,
  startPlanRow,
} from "./plan-service/store";
import {
  agentBinary,
  agentDisplayName,
  DEFAULT_PARALLEL,
  findDevice,
  IDLE_TICK_MAX_MS,
  LOST_DISPATCH_MS,
  modelFamily,
  nowIso,
  OPEN,
  parseMs,
  PLAN_WAKE_CHANNEL,
  STEP_TIMEOUT,
  TICK_MS,
  WAIT_FOR_DEVICE_MS,
  type AgentPlanRow,
  type CapabilitySnapshot,
  type PlanStep,
  type RecoveryCandidate,
  type SnapshotDevice,
} from "./plan-service/types";

export {
  agentBinary,
  agentDisplayName,
  agentPenalty,
  agentUsable,
  assignSteps,
  buildStepPrompt,
  cancelPlan,
  cancelStep,
  canRun,
  capabilitySnapshot,
  chooseAssignment,
  editSteps,
  excludedModels,
  finishStep,
  makePlan,
  modelFamily,
  modelRoster,
  newStep,
  normalizeSteps,
  parsePlanJson,
  pickFallbackModel,
  PLAN_WAKE_CHANNEL,
  planOut,
  planProgress,
  planRoster,
  refreshQuotas,
  stepModel,
  suggestRecoveryCandidates,
};
export type { AgentPlanRow, CapabilitySnapshot, PlanStep, RecoveryCandidate, SnapshotDevice };

const activeLocal = new Map<string, AbortController>();
let runnerTimer: ReturnType<typeof setTimeout> | null = null;
let runnerActive = false;
let runnerDeps: Deps | null = null;
let idleTicks = 0;
let wakeListenerRegistered = false;

/** @internal exported for tests */
export async function runStep(deps: Deps, planId: string, sid: string, attempt: number, signal: AbortSignal): Promise<void> {
  const [plan] = await deps.db.select().from(agentPlans).where(eq(agentPlans.id, planId)).limit(1);
  const [user] = plan ? await deps.db.select().from(users).where(eq(users.id, plan.userId)).limit(1) : [];
  const steps = Array.isArray(plan?.steps) ? (plan.steps as PlanStep[]) : [];
  const step = steps.find((x) => x.id === sid);
  if (!plan || !user || !step || step.status !== "running" || step.attempts !== attempt) return;

  const opts = (plan.options && typeof plan.options === "object" ? plan.options : {}) as Record<string, unknown>;
  const runtimeCfg = await getRuntimeSystemSettings(deps.db, deps.settings, deps.redis());
  const timeoutCeiling = runtimeCfg.plan_step_timeout_s || STEP_TIMEOUT;
  const requestedTimeout = Number(opts.step_timeout || timeoutCeiling);
  const effectiveTimeout = Math.max(60, Math.min(timeoutCeiling, Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : timeoutCeiling));
  let result: Record<string, unknown> | null = null;
  let recorded: Promise<unknown> | null = null;
  try {
    result = await runOnDevice(deps, user, {
      device: step.device_id,
      action: "agent",
      binary: agentBinary(step.agent || "claude"),
      prompt: buildStepPrompt(plan, step, steps),
      cwd: plan.cwd,
      model: step.model || null,
      timeoutSeconds: effectiveTimeout,
      signal,
      onEvent: (ev) => {
        if (!recorded && (ev.type === "task_progress" || ev.type === "task_started") && typeof ev.task_id === "string") {
          const tid = ev.task_id;
          const name = typeof ev.device_name === "string" ? ev.device_name : typeof ev.device === "string" ? ev.device : "";
          recorded = mutatePlan(deps.db, planId, (_p, st) => {
            const x = st.find((i) => i.id === sid);
            if (!x || x.status !== "running" || x.attempts !== attempt) return false;
            x.task_id = tid;
            if (name) x.device_name = displayDeviceName(name) || name;
            return {};
          }).catch(() => null);
        }
      },
    });
  } catch (e) {
    if (signal.aborted) return;
    result = { status: "failed", error: `派发出错：${(e as Error).message}` };
  }
  await recorded;
  if (signal.aborted && signal.reason === DETACH_DEVICE_TASK) return;
  await finishStep(deps.db, planId, sid, attempt, result);
}

async function watchTask(deps: Deps, planId: string, sid: string, attempt: number, taskId: string, signal: AbortSignal): Promise<void> {
  const tid = normalizeUuid(taskId);
  if (!tid) {
    await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "任务号无效" });
    return;
  }
  while (!signal.aborted) {
    const [t] = await deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
    if (!t) {
      await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "设备任务不见了" });
      return;
    }
    if (["succeeded", "failed", "timeout", "cancelled", "still_running"].includes(t.status)) {
      await finishStep(
        deps.db,
        planId,
        sid,
        attempt,
        markUsageLimit({ action: "agent", status: t.status, exit_code: t.exitCode, stdout: t.stdout, stderr: t.stderr, error: t.error, events: t.events ?? [], session_id: t.sessionId }),
      );
      return;
    }
    const createdMs = parseMs(t.createdAt) ?? Date.now();
    if (t.status === "queued" && !t.dispatchedAt && Date.now() - createdMs > LOST_DISPATCH_MS) {
      await finishStep(deps.db, planId, sid, attempt, { status: "failed", error: "任务没有送到设备" });
      return;
    }
    const limitMs = ((t.timeoutSeconds || 0) + 900) * 1000;
    if (t.timeoutSeconds && Date.now() - createdMs > limitMs) {
      await finishStep(deps.db, planId, sid, attempt, { status: "timeout", error: "设备超过时限没有回报结果" });
      return;
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

function spawnLocal(key: string, fn: (signal: AbortSignal) => Promise<void>): void {
  if (activeLocal.has(key)) return;
  const ac = new AbortController();
  activeLocal.set(key, ac);
  void fn(ac.signal)
    .catch((e: unknown) => {
      if (!ac.signal.aborted) console.warn(`[plan] ${key} failed:`, (e as Error).message ?? e);
    })
    .finally(() => {
      if (activeLocal.get(key) === ac) activeLocal.delete(key);
    });
}

/** @internal exported for tests (snapshot: the devices and agents to plan with, read live when not given) */
export async function advancePlan(deps: Deps, planId: string, given?: { snapshot?: CapabilitySnapshot }): Promise<void> {
  const [plan] = await deps.db.select().from(agentPlans).where(eq(agentPlans.id, planId)).limit(1);
  if (!plan || plan.status !== "running") return;
  const [user] = await deps.db.select().from(users).where(eq(users.id, plan.userId)).limit(1);
  if (!user) return;
  const steps = structuredClone(Array.isArray(plan.steps) ? (plan.steps as PlanStep[]) : []);
  const nowMs = Date.now();

  for (const s of steps) {
    const key = `${planId}/${s.id}`;
    if (s.status !== "running" || activeLocal.has(key)) continue;
    if (s.task_id) {
      spawnLocal(key, (sig) => watchTask(deps, planId, s.id, s.attempts, s.task_id!, sig));
    } else {
      const startedMs = parseMs(s.started_at);
      if (startedMs && nowMs - startedMs > LOST_DISPATCH_MS) {
        await mutatePlan(deps.db, planId, (_p, st) => {
          const x = st.find((i) => i.id === s.id);
          if (!x || x.status !== "running" || x.attempts !== s.attempts || x.task_id) return false;
          x.status = "pending";
          x.attempts = Math.max(0, s.attempts - 1);
          return {};
        });
      }
    }
  }

  const prog = planProgress(steps);
  if (prog.blocked.length) {
    await mutatePlan(deps.db, planId, (_p, st) => {
      for (const x of st) {
        if (prog.blocked.includes(x.id) && x.status === "pending") {
          x.status = "skipped";
          x.error = "前置子任务没有完成";
        }
      }
      return {};
    });
    return;
  }
  if (prog.over) {
    const closing = await mutatePlan(deps.db, planId, (p) => (p.status === "running" ? { status: "integrating" } : false));
    if (closing?.status === "integrating") spawnLocal(planId, () => finalizePlan(deps, planId));
    return;
  }
  if (!prog.ready.length) return;

  const opts = (plan.options && typeof plan.options === "object" ? plan.options : {}) as Record<string, unknown>;
  const runtimeCfg = await getRuntimeSystemSettings(deps.db, deps.settings, deps.redis());
  const maxConcurrent = runtimeCfg.plan_max_concurrent_steps || DEFAULT_PARALLEL;
  const requestedParallel = Number(opts.max_parallel || maxConcurrent);
  const parallel = Math.max(1, Math.min(maxConcurrent, Number.isFinite(requestedParallel) && requestedParallel > 0 ? requestedParallel : maxConcurrent));
  const curRunning = steps.filter((s) => s.status === "running").length;
  if (curRunning >= parallel) return;

  const snapshot = given?.snapshot ?? (await capabilitySnapshot(deps, user, true));
  let directBusy = steps.some((s) => s.status === "running" && plan.cwd && s.device_id === plan.sourceDeviceId);
  const load: Record<string, number> = {};
  const penalty = agentPenalty(steps);
  const starts: [string, string, string, string, string][] = [];
  const waiting: string[] = [];

  for (const sid of prog.ready) {
    if (curRunning + starts.length >= parallel) break;
    const s = steps.find((x) => x.id === sid)!;
    let pick: [string, string] | null = null;
    let forcedModel: string | null = null;
    const dev = findDevice(snapshot, s.device_id);
    const triedHas = (s.tried ?? []).some((e) => e[0] === dev?.device_id && e[1] === s.agent);

    const lastFailure = s.history?.length ? s.history[s.history.length - 1] : null;
    if (dev && s.agent && !triedHas && lastFailure && lastFailure.status !== "timeout" && canRun(snapshot, dev, s.agent, { sourceDeviceId: plan.sourceDeviceId, code: Boolean(plan.cwd) })) {
      const triedForPair = (s.tried_models ?? [])
        .filter((e) => e[0] === dev.device_id && e[1] === s.agent)
        .map((e) => e[2]);
      const altModel = pickFallbackModel(dev.agents[s.agent], triedForPair, String(lastFailure.model ?? ""));
      if (altModel) {
        pick = [dev.device_id, s.agent];
        forcedModel = altModel;
      } else {
        s.tried = [...(s.tried ?? []), [dev.device_id, s.agent]];
      }
    } else if (dev && s.agent && !triedHas && !penalty[s.agent] && canRun(snapshot, dev, s.agent, { sourceDeviceId: plan.sourceDeviceId, code: Boolean(plan.cwd) })) {
      pick = [dev.device_id, s.agent];
    }
    if (!pick) {
      pick = chooseAssignment(snapshot, {
        preferAgent: s.agent || (s.kind === "review" ? "claude" : null),
        exclude: s.tried,
        sourceDeviceId: plan.sourceDeviceId,
        code: Boolean(plan.cwd),
        load,
        penalty,
      });
    }
    if (!pick) {
      waiting.push(sid);
      continue;
    }
    if (plan.cwd && pick[0] === plan.sourceDeviceId) {
      if (directBusy) continue;
      directBusy = true;
    }
    load[pick[0]] = (load[pick[0]] ?? 0) + 1;
    const picked = findDevice(snapshot, pick[0]);
    const same = pick[0] === s.device_id && pick[1] === s.agent;
    const model = forcedModel ?? stepModel(picked?.agents[pick[1]], same ? s.model : null);
    starts.push([sid, pick[0], pick[1], picked?.name ?? "", model]);
  }

  if (waiting.length) {
    await mutatePlan(deps.db, planId, (_p, st) => {
      let changed = false;
      for (const x of st) {
        if (!waiting.includes(x.id) || x.status !== "pending") continue;
        const since = parseMs(x.waiting_since);
        if (!since) {
          x.waiting_since = nowIso();
          x.error = "暂时没有可用的设备和智能体，等它们上线或额度恢复";
          changed = true;
        } else if (Date.now() - since > WAIT_FOR_DEVICE_MS) {
          x.status = "failed";
          x.error = "等了 30 分钟仍没有可用的设备和智能体（离线或额度用完）";
          changed = true;
        }
      }
      return changed ? {} : false;
    });
  }

  for (const [sid, deviceId, agent, name, model] of starts) {
    const localStep = steps.find((i) => i.id === sid);
    const p = await mutatePlan(deps.db, planId, (pl, st) => {
      const x = st.find((i) => i.id === sid);
      if (pl.status !== "running" || !x || x.status !== "pending") return false;
      x.status = "running";
      x.device_id = deviceId;
      x.agent = agent;
      x.device_name = name;
      x.model = model;
      if (localStep?.tried?.length) x.tried = localStep.tried;
      x.task_id = null;
      x.attempts = (x.attempts ?? 0) + 1;
      x.started_at = nowIso();
      x.finished_at = null;
      x.error = null;
      delete x.waiting_since;
      return {};
    });
    const x = p && Array.isArray(p.steps) ? (p.steps as PlanStep[]).find((i) => i.id === sid) : null;
    if (x && x.status === "running" && x.device_id === deviceId && !x.task_id) {
      spawnLocal(`${planId}/${sid}`, (sig) => runStep(deps, planId, sid, x.attempts, sig));
    }
  }
}

function wakeLocalPlanRunner(): void {
  if (!runnerActive || !runnerDeps) return;
  idleTicks = 0;
  if (runnerTimer) {
    clearTimeout(runnerTimer);
    runnerTimer = null;
  }
  scheduleNextPlanTick(runnerDeps, 0);
}

/**
 * Wake the plan runner immediately when a plan is created/started/retried so idle backoff adds zero latency.
 * Publishes across replicas via Redis Pub/Sub so whichever replica holds the `plans` lease wakes immediately.
 */
export function wakePlanRunner(opts?: { broadcast?: boolean }): void {
  wakeLocalPlanRunner();
  if (opts?.broadcast !== false && cluster.available) {
    cluster.publish(PLAN_WAKE_CHANNEL, { kind: "wake", at: Date.now() });
  }
}

function scheduleNextPlanTick(deps: Deps, delayMs: number): void {
  if (!runnerActive) return;
  runnerTimer = setTimeout(async () => {
    runnerTimer = null;
    let hadOpen = false;
    try {
      if (await cluster.holdLease("plans", 60)) {
        hadOpen = await tickPlans(deps);
      }
    } catch (diagErr) {
      logServerDiag("plan-service.scheduleNextPlanTick.L1414", diagErr);
    } finally {
      if (runnerActive) {
        idleTicks = hadOpen ? 0 : Math.min(idleTicks + 1, 6);
        const nextDelay = hadOpen ? TICK_MS : Math.min(IDLE_TICK_MAX_MS, TICK_MS * 2 ** Math.min(idleTicks, 4));
        scheduleNextPlanTick(deps, nextDelay);
      }
    }
  }, delayMs);
  runnerTimer.unref?.();
}

export async function tickPlans(deps: Deps): Promise<boolean> {
  const rows = await deps.db
    .select({ id: agentPlans.id, status: agentPlans.status })
    .from(agentPlans)
    .where(inArray(agentPlans.status, [...OPEN]));
  for (const r of rows) {
    try {
      if (r.status === "planning") {
        spawnLocal(r.id, () => makePlan(deps, r.id));
      } else if (r.status === "integrating") {
        spawnLocal(r.id, () => finalizePlan(deps, r.id));
      } else {
        await advancePlan(deps, r.id);
      }
    } catch (diagErr) {
      logServerDiag("plan-service.tickPlans.L1445", diagErr);
    }
  }
  return rows.length > 0;
}

export function startPlanRunner(deps: Deps): void {
  if (runnerActive || !deps.settings.enableScheduler) return;
  runnerActive = true;
  runnerDeps = deps;
  idleTicks = 0;
  if (!wakeListenerRegistered) {
    wakeListenerRegistered = true;
    cluster.on(PLAN_WAKE_CHANNEL, (_ch, msg) => {
      if (msg.origin === cluster.podId) return;
      wakeLocalPlanRunner();
    });
  }
  scheduleNextPlanTick(deps, TICK_MS);
}

export async function stopPlanRunner(): Promise<void> {
  runnerActive = false;
  runnerDeps = null;
  idleTicks = 0;
  if (runnerTimer) {
    clearTimeout(runnerTimer);
    runnerTimer = null;
  }
  for (const ac of activeLocal.values()) ac.abort(DETACH_DEVICE_TASK);
  activeLocal.clear();
  await cluster.releaseLease("plans", 0).catch((diagErr) => {
    logServerDiag("plan-service.stopPlanRunner.L1478", diagErr);
  });
}

export async function createPlan(
  deps: Deps,
  user: UserRow,
  goal: string,
  opts: { cwd?: string | null; sourceDeviceId?: string | null; projectId?: string | null; autoStart?: boolean; title?: string; options?: Record<string, unknown> } = {},
): Promise<AgentPlanRow> {
  const plan = await createPlanRow(deps, user, goal, opts);
  wakePlanRunner();
  return plan;
}

export async function retryStep(db: Db, planId: string, sid: string): Promise<AgentPlanRow | null> {
  const res = await retryStepRow(db, planId, sid);
  if (res) wakePlanRunner();
  return res;
}

export async function startPlan(db: Db, planId: string): Promise<AgentPlanRow | null> {
  const res = await startPlanRow(db, planId);
  if (res) wakePlanRunner();
  return res;
}

export async function replan(db: Db, planId: string): Promise<AgentPlanRow | null> {
  const res = await replanRow(db, planId);
  if (res) wakePlanRunner();
  return res;
}
