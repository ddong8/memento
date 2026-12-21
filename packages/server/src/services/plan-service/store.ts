// Plan persistence, LLM planning/finalization, step completion & user plan actions.
import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { withoutNul, type Db } from "../../db/client";
import { agentPlans, deviceTasks, users } from "../../db/pulled/schema";
import { logServerDiag, logServerDiagIfUnexpected } from "../../diag-log";
import { normalizeUuid } from "../../http";
import { classifyAgentFailure } from "../agent-limits";
import { callPlainChat } from "../ai-provider";
import { notifyUser } from "../notify";
import { displayDeviceName } from "../task-alerts";
import { findMachineByIdOrHash } from "../user-filter";
import { wsManager } from "../ws-manager";
import { capabilitySnapshot, excludedModels, snapshotText } from "./roster";
import { normalizeSteps, parsePlanJson, workspaceNote, workspaceOutcome } from "./steps";
import {
  AGENT_NAMES,
  AGENT_STRENGTHS,
  DONE,
  MAX_ATTEMPTS,
  MAX_STEPS,
  nowIso,
  tail,
  type AgentPlanRow,
  type PlanStep,
} from "./types";

export async function mutatePlan(
  db: Db,
  planId: string,
  fn: (plan: AgentPlanRow, steps: PlanStep[]) => Partial<typeof agentPlans.$inferInsert> | false | null | undefined,
): Promise<AgentPlanRow | null> {
  return db.transaction(async (tx) => {
    const rows = (await tx.execute(sql`SELECT id FROM agent_plans WHERE id = ${planId}::uuid FOR UPDATE`)) as unknown as { id: string }[];
    if (!rows.length) return null;
    const tdb = tx as unknown as Db;
    const [plan] = await tdb.select().from(agentPlans).where(eq(agentPlans.id, planId)).limit(1);
    if (!plan) return null;
    const steps: PlanStep[] = structuredClone(Array.isArray(plan.steps) ? (plan.steps as PlanStep[]) : []);
    const patch = fn(plan, steps);
    if (patch === false) return plan;
    const [updated] = await tdb
      .update(agentPlans)
      .set(withoutNul({ ...(patch ?? {}), steps, updatedAt: nowIso() }))
      .where(eq(agentPlans.id, planId))
      .returning();
    return updated ?? plan;
  });
}

export async function makePlan(deps: Deps, planId: string): Promise<void> {
  const [plan] = await deps.db.select().from(agentPlans).where(eq(agentPlans.id, planId)).limit(1);
  if (!plan || plan.status !== "planning") return;
  const [user] = await deps.db.select().from(users).where(eq(users.id, plan.userId)).limit(1);
  if (!user) return;

  const snapshot = await capabilitySnapshot(deps, user, true);
  let sourceName: string | null = null;
  if (plan.sourceDeviceId) {
    const src = await findMachineByIdOrHash(deps.db, deps.settings, plan.sourceDeviceId, user);
    sourceName = src ? displayDeviceName(src.name) : null;
  }
  const opts = (plan.options && typeof plan.options === "object" ? plan.options : {}) as Record<string, unknown>;
  const review = opts.review !== false;

  const strengths = Object.entries(AGENT_STRENGTHS).map(([a, s]) => `- ${a}（${AGENT_NAMES[a]}）：${s}`).join("\n");
  const where = plan.cwd ? `代码目录：${plan.cwd}（在设备「${sourceName || "未知"}」上；派到别的设备的子任务会在它的副本上改，改完自动合回）` : "没有指定代码目录";
  const system = `你是任务规划器。把用户的大任务拆成可以交给不同 AI 编码智能体并行完成的子任务，输出严格的 JSON，不要输出别的文字。
规则：
1) 子任务之间尽量互不依赖、改的文件不重叠，能并行的就并行；确实有先后的用 depends_on 写明。
2) 每个子任务写清楚 prompt 和 acceptance。
3) 按智能体特点分配 agent，按设备情况分配 device（填设备名）：\n${strengths}
4) 任务本身不大时只输出 1 个子任务；最多 ${MAX_STEPS} 个；不要单独安排汇总/复查。
输出格式：{"title":"短标题","note":"原因","steps":[{"id":"s1","title":"短标题","prompt":"...","acceptance":"...","depends_on":[],"agent":"codex","device":"设备名","model":""}]}`;

  let title = "";
  let note = "";
  let steps: PlanStep[] = [];
  try {
    const text = await callPlainChat(
      deps.settings,
      deps.redis(),
      [
        { role: "system", content: system },
        { role: "user", content: `大任务：\n${plan.goal}\n\n${where}\n\n现在在线的设备和智能体：\n${snapshotText(snapshot)}` },
      ],
      { temperature: 0.2, maxTokens: 4000, timeoutSec: 240, user, background: false },
    );
    const data = parsePlanJson(text);
    if (data && Array.isArray(data.steps)) {
      title = String(data.title ?? "").trim();
      note = String(data.note ?? "").trim();
      steps = normalizeSteps(data.steps, snapshot, { sourceDeviceId: plan.sourceDeviceId, code: Boolean(plan.cwd), review });
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("plan-service.makePlan.L964", diagErr);
  }
  if (!steps.length) {
    note = note || "没能拆分，整个任务交给一个智能体完成";
    steps = normalizeSteps([{ id: "s1", title: plan.goal.slice(0, 60), prompt: plan.goal, acceptance: "任务要求全部做到" }], snapshot, {
      sourceDeviceId: plan.sourceDeviceId,
      code: Boolean(plan.cwd),
      review: false,
    });
  }

  await mutatePlan(deps.db, planId, (p, st) => {
    if (p.status !== "planning") return false;
    st.splice(0, st.length, ...steps);
    const nextOpts = { ...((p.options && typeof p.options === "object" ? p.options : {}) as Record<string, unknown>), excluded_models: excludedModels(snapshot), planned_at: nowIso() };
    return {
      title: p.title || title || p.goal.slice(0, 60),
      planNote: note,
      options: nextOpts,
      status: p.autoStart ? "running" : "ready",
      ...(p.autoStart ? { startedAt: nowIso() } : {}),
    };
  });
}

/** @internal exported for tests */
export async function finishStep(db: Db, planId: string, sid: string, attempt: number, res: Record<string, unknown> | null): Promise<void> {
  const r = res ?? {};
  const status = String(r.status || (r.error ? "failed" : ""));
  const ok = (status === "succeeded" || status === "still_running") && (r.exit_code === null || r.exit_code === undefined || r.exit_code === 0);
  const kept = {
    status: status || "failed",
    result: tail(String(r.stdout ?? ""), 6000) || null,
    error: ok ? null : tail(String(r.error || r.stderr || r.note || "没有结果"), status === "timeout" ? 300 : 2000),
    error_type: r.error_type ?? null,
    workspace: workspaceOutcome(r.events),
    session_id: typeof r.session_id === "string" ? r.session_id : null,
  };

  await mutatePlan(db, planId, (_p, steps) => {
    const s = steps.find((x) => x.id === sid);
    if (!s || s.status !== "running" || s.attempts !== attempt) return false;
    s.finished_at = nowIso();
    s.result = kept.result;
    s.workspace = kept.workspace;
    s.session_id = kept.session_id;
    if (ok) {
      s.status = "succeeded";
      s.error = null;
      return {};
    }
    if (kept.status === "cancelled") {
      s.status = "cancelled";
      s.error = "已停止";
      return {};
    }
    const diag = classifyAgentFailure({
      action: "agent",
      status: kept.status,
      error: kept.error,
      stderr: String(r.stderr ?? ""),
      error_type: kept.error_type,
      events: r.events,
    });
    s.error = kept.error;
    s.history = [
      ...(s.history ?? []),
      {
        attempt,
        device_id: s.device_id,
        device_name: s.device_name,
        agent: s.agent,
        model: s.model || "",
        task_id: s.task_id,
        error: kept.error,
        error_type: kept.error_type,
        failure_category: diag.category,
        status: kept.status,
        at: s.finished_at,
      },
    ];
    s.tried_models = [...(s.tried_models ?? []), [s.device_id, s.agent, s.model || ""]];
    const pairDead = diag.category === "device_offline" || diag.category === "auth_expired" || diag.category === "binary_missing";
    if (pairDead) {
      s.tried = [...(s.tried ?? []), [s.device_id, s.agent]];
    }
    if (attempt < MAX_ATTEMPTS) {
      s.status = "pending";
      s.task_id = null;
      if (pairDead) {
        s.device_id = "";
        s.agent = "";
      }
      s.model = "";
    } else {
      s.status = "failed";
    }
    return {};
  });
}

export async function finalizePlan(deps: Deps, planId: string): Promise<void> {
  const [plan] = await deps.db.select().from(agentPlans).where(eq(agentPlans.id, planId)).limit(1);
  if (!plan || plan.status !== "integrating") return;
  const [user] = await deps.db.select().from(users).where(eq(users.id, plan.userId)).limit(1);
  const steps = Array.isArray(plan.steps) ? (plan.steps as PlanStep[]) : [];
  const allOk = steps.every((s) => s.status === "succeeded");
  const body = steps
    .map(
      (s) =>
        `### ${s.title}（${s.status}，${AGENT_NAMES[s.agent] ?? s.agent}，${s.device_name || ""}）\n${tail(s.result || s.error || "", 2500)}` +
        (s.workspace ? `\n改动：${workspaceNote(s.workspace)}` : ""),
    )
    .join("\n\n");
  let summary: string | null = null;
  try {
    summary = await callPlainChat(
      deps.settings,
      deps.redis(),
      [
        { role: "system", content: "你在给用户汇报一个多智能体协作任务的最终结果。用中文，直接给结论：整体完成了没有、每部分做了什么、改动合到了哪里、测试结果、还剩什么没做或要用户处理的。简洁，不要客套，不用加粗符号，编号用 1) 2)。" },
        { role: "user", content: `总目标：\n${plan.goal}\n\n各子任务结果：\n${body}` },
      ],
      { temperature: 0.2, maxTokens: 1500, timeoutSec: 180, user: user ?? null },
    );
  } catch (diagErr) {
    logServerDiagIfUnexpected("plan-service.finalizePlan.L1192", diagErr);
  }
  if (!summary) {
    summary = steps.map((s, i) => `${i + 1}) ${s.title}：${s.status === "succeeded" ? "完成" : s.error || s.status}`).join("\n");
  }
  const done = await mutatePlan(deps.db, planId, (p, st) => {
    if (p.status !== "integrating") return false;
    const bad = st.filter((s) => s.status !== "succeeded").map((s) => s.title);
    return {
      status: allOk ? "succeeded" : "failed",
      summary,
      finishedAt: nowIso(),
      ...(allOk ? {} : { error: `没完成的子任务：${bad.join("、")}` }),
    };
  });
  if (done) {
    await notifyUser(
      deps,
      plan.userId,
      "task_done",
      `协作任务${allOk ? "完成" : "结束（有子任务没完成）"}：${plan.title || plan.goal.slice(0, 40)}`,
      tail(summary, 300),
      { url: `/plans/${planId}` },
    ).catch((diagErr) => {
      logServerDiag("plan-service.finalizePlan.L1209", diagErr);
    });
  }
}

/** @internal exported for tests */
export async function cancelDeviceTask(db: Db, taskId: string | null | undefined): Promise<void> {
  const tid = normalizeUuid(taskId);
  if (!tid) return;
  const [t] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!t || Boolean(t.finishedAt) || ["succeeded", "failed", "timeout", "cancelled"].includes(t.status)) return;
  await wsManager.sendCancel(t.deviceId, tid);
  await db
    .update(deviceTasks)
    .set({ status: "cancelled", finishedAt: nowIso() })
    .where(and(eq(deviceTasks.id, tid), isNull(deviceTasks.finishedAt), inArray(deviceTasks.status, ["queued", "running", "still_running"])));
}

export async function createPlanRow(
  deps: Deps,
  user: UserRow,
  goal: string,
  opts: { cwd?: string | null; sourceDeviceId?: string | null; projectId?: string | null; autoStart?: boolean; title?: string; options?: Record<string, unknown> } = {},
): Promise<AgentPlanRow> {
  let source: string | null = null;
  if (opts.sourceDeviceId) {
    const m = await findMachineByIdOrHash(deps.db, deps.settings, opts.sourceDeviceId, user);
    source = m ? m.collectorTokenHash : null;
  }
  const now = nowIso();
  const [plan] = await deps.db
    .insert(agentPlans)
    .values(
      withoutNul({
        id: randomUUID(),
        userId: user.id,
        goal: goal.trim(),
        title: (opts.title || "").trim().slice(0, 255),
        cwd: (opts.cwd || "").trim() || null,
        sourceDeviceId: source,
        projectId: opts.projectId ?? null,
        autoStart: opts.autoStart ?? true,
        options: opts.options ?? {},
        status: "planning",
        steps: [],
        createdAt: now,
        updatedAt: now,
      }),
    )
    .returning();
  return plan!;
}

export async function cancelPlan(db: Db, planId: string): Promise<AgentPlanRow | null> {
  const stop: (string | null)[] = [];
  const plan = await mutatePlan(db, planId, (p, st) => {
    if (DONE.has(p.status)) return false;
    for (const x of st) {
      if (x.status === "running") stop.push(x.task_id);
      if (x.status === "pending" || x.status === "running") {
        x.status = "cancelled";
        x.error = "已停止";
        x.finished_at = nowIso();
      }
    }
    return { status: "cancelled", finishedAt: nowIso() };
  });
  for (const tid of stop) await cancelDeviceTask(db, tid);
  return plan;
}

export async function cancelStep(db: Db, planId: string, sid: string): Promise<AgentPlanRow | null> {
  const stop: (string | null)[] = [];
  const plan = await mutatePlan(db, planId, (_p, st) => {
    const x = st.find((i) => i.id === sid);
    if (!x || (x.status !== "pending" && x.status !== "running")) return false;
    if (x.status === "running") stop.push(x.task_id);
    x.status = "cancelled";
    x.error = "已停止";
    x.finished_at = nowIso();
    return {};
  });
  for (const tid of stop) await cancelDeviceTask(db, tid);
  return plan;
}

export async function retryStepRow(db: Db, planId: string, sid: string): Promise<AgentPlanRow | null> {
  return mutatePlan(db, planId, (p, st) => {
    const x = st.find((i) => i.id === sid);
    if (!x || !["failed", "cancelled", "skipped"].includes(x.status)) return false;
    const again = new Set<string>([sid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const y of st) {
        if (!again.has(y.id) && y.status === "skipped" && (y.depends_on ?? []).some((d) => again.has(d))) {
          again.add(y.id);
          changed = true;
        }
      }
    }
    if (x.kind !== "review") {
      const rev = st.find((i) => i.id === "review");
      if (rev && ["succeeded", "skipped", "failed", "cancelled"].includes(rev.status)) again.add("review");
    }
    for (const y of st) {
      if (again.has(y.id)) {
        y.status = "pending";
        y.attempts = 0;
        y.tried = [];
        y.task_id = null;
        y.error = null;
        y.finished_at = null;
        delete y.waiting_since;
      }
    }
    if (DONE.has(p.status) || p.status === "integrating") {
      return { status: "running", finishedAt: null, error: null };
    }
    return {};
  });
}

export async function startPlanRow(db: Db, planId: string): Promise<AgentPlanRow | null> {
  return mutatePlan(db, planId, (p) => (p.status === "ready" ? { status: "running", startedAt: nowIso() } : false));
}

export async function replanRow(db: Db, planId: string): Promise<AgentPlanRow | null> {
  return mutatePlan(db, planId, (p, st) => {
    if (!["ready", "failed", "cancelled"].includes(p.status)) return false;
    st.splice(0, st.length);
    return { status: "planning", planNote: null, summary: null, error: null, finishedAt: null };
  });
}

export async function editSteps(deps: Deps, user: UserRow, planId: string, raw: unknown[]): Promise<AgentPlanRow | null> {
  const [plan] = await deps.db.select().from(agentPlans).where(eq(agentPlans.id, planId)).limit(1);
  if (!plan) return null;
  const snapshot = await capabilitySnapshot(deps, user);
  const opts = (plan.options && typeof plan.options === "object" ? plan.options : {}) as Record<string, unknown>;
  const steps = normalizeSteps(raw, snapshot, {
    sourceDeviceId: plan.sourceDeviceId,
    code: Boolean(plan.cwd),
    review: opts.review !== false,
  });
  return mutatePlan(deps.db, planId, (p, st) => {
    if (p.status !== "ready") return false;
    st.splice(0, st.length, ...steps);
    return {};
  });
}
