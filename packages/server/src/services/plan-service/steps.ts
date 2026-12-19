// Plan DAG normalization, step assignment, prompt generation, workspace outcome parsing & API serialization.
import { pgToIso } from "../../pytime";
import { canRun, chooseAssignment, stepModel } from "./roster";
import {
  AGENT_NAMES,
  agentDisplayName,
  findDevice,
  KNOWN_AGENTS,
  MAX_STEPS,
  STEP_DONE,
  tail,
  type AgentPlanRow,
  type CapabilitySnapshot,
  type PlanStep,
} from "./types";

export function parsePlanJson(text: string | null | undefined): Record<string, unknown> | null {
  if (!text) return null;
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fence = /```(?:json)?\s*(\{[\s\S]*\})\s*```/.exec(cleaned);
  if (fence) cleaned = fence[1]!;
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    return data && typeof data === "object" && Array.isArray(data.steps) ? data : null;
  } catch {
    return null;
  }
}

function hasCycle(steps: PlanStep[]): boolean {
  const depsMap = new Map(steps.map((s) => [s.id, s.depends_on ?? []]));
  const state = new Map<string, number>();
  const visit = (n: string): boolean => {
    if (state.get(n) === 1) return true;
    if (state.get(n) === 2) return false;
    state.set(n, 1);
    for (const d of depsMap.get(n) ?? []) if (visit(d)) return true;
    state.set(n, 2);
    return false;
  };
  for (const id of depsMap.keys()) if (visit(id)) return true;
  return false;
}

/** @internal exported for tests */
export function newStep(
  sid: string,
  title: string,
  prompt: string,
  opts: { acceptance?: string; dependsOn?: string[]; agent?: string; deviceId?: string; model?: string; kind?: string } = {},
): PlanStep {
  return {
    id: sid,
    kind: opts.kind ?? "work",
    title: title.slice(0, 120) || sid,
    prompt,
    acceptance: opts.acceptance ?? "",
    depends_on: opts.dependsOn ?? [],
    agent: opts.agent ?? "",
    device_id: opts.deviceId ?? "",
    device_name: "",
    model: opts.model ?? "",
    status: "pending",
    attempts: 0,
    tried: [],
    history: [],
    task_id: null,
    result: null,
    error: null,
    workspace: null,
    started_at: null,
    finished_at: null,
  };
}

export function assignSteps(steps: PlanStep[], snapshot: CapabilitySnapshot, opts: { sourceDeviceId?: string | null; code?: boolean }): void {
  const load: Record<string, number> = {};
  for (const s of steps) {
    if (s.status !== "pending") continue;
    let dev = findDevice(snapshot, s.device_id);
    if (!(dev && s.agent && canRun(snapshot, dev, s.agent, opts))) {
      const pick = chooseAssignment(snapshot, {
        preferAgent: s.agent || (s.kind === "review" ? "claude" : null),
        preferDevice: s.device_id || null,
        exclude: s.tried,
        sourceDeviceId: opts.sourceDeviceId,
        code: opts.code,
        load,
      });
      if (!pick) {
        s.device_id = "";
        s.device_name = "";
        s.model = "";
        continue;
      }
      if (pick[1] !== s.agent) s.model = "";
      dev = findDevice(snapshot, pick[0]);
      s.device_id = pick[0];
      s.agent = pick[1];
    }
    if (dev) {
      s.device_name = dev.name;
      s.model = stepModel(dev.agents[s.agent], s.model);
      if (s.kind !== "review") load[dev.device_id] = (load[dev.device_id] ?? 0) + 1;
    }
  }
}

export function normalizeSteps(
  raw: unknown[],
  snapshot: CapabilitySnapshot,
  opts: { sourceDeviceId?: string | null; code?: boolean; review?: boolean },
): PlanStep[] {
  const steps: PlanStep[] = [];
  const seen = new Set<string>();
  const aliases: Record<string, string> = { claude_code: "claude", agy: "antigravity" };
  const availableSnapshotAgents = new Set<string>();
  for (const d of snapshot.devices) {
    for (const a of Object.keys(d.agents)) availableSnapshotAgents.add(a);
  }

  for (let i = 0; i < Math.min(raw.length, MAX_STEPS); i++) {
    const r = raw[i];
    if (!r || typeof r !== "object" || (r as Record<string, unknown>).kind === "review") continue;
    const rec = r as Record<string, unknown>;
    const prompt = String(rec.prompt ?? "").trim();
    if (!prompt) continue;
    let sid = String(rec.id ?? "").replace(/[^A-Za-z0-9_-]/g, "") || `s${i + 1}`;
    while (seen.has(sid)) sid = `${sid}x`;
    seen.add(sid);
    let agent = String(rec.agent ?? "").trim().toLowerCase();
    agent = aliases[agent] ?? agent;
    if (!KNOWN_AGENTS.has(agent) && !availableSnapshotAgents.has(agent)) agent = "";
    const dev = findDevice(snapshot, String(rec.device ?? rec.device_id ?? "").trim());
    let deviceId = dev ? dev.device_id : "";
    if (dev && agent && !canRun(snapshot, dev, agent, opts)) deviceId = "";
    const step = newStep(sid, String(rec.title ?? "").trim(), prompt, {
      acceptance: String(rec.acceptance ?? "").trim(),
      dependsOn: Array.isArray(rec.depends_on) ? rec.depends_on.map(String) : [],
      agent,
      deviceId,
      model: String(rec.model ?? "").trim(),
    });
    const status = String(rec.status ?? "");
    if (STEP_DONE.has(status) || status === "running") {
      step.status = status;
      if (typeof rec.attempts === "number") step.attempts = rec.attempts;
      if (Array.isArray(rec.tried)) step.tried = rec.tried as [string, string][];
      if (Array.isArray(rec.history)) step.history = rec.history as Record<string, unknown>[];
      if (rec.task_id !== undefined) step.task_id = rec.task_id ? String(rec.task_id) : null;
      if (rec.result !== undefined) step.result = rec.result ? String(rec.result) : null;
      if (rec.error !== undefined) step.error = rec.error ? String(rec.error) : null;
      if (rec.workspace !== undefined) step.workspace = rec.workspace as Record<string, unknown> | null;
      if (rec.started_at !== undefined) step.started_at = rec.started_at ? String(rec.started_at) : null;
      if (rec.finished_at !== undefined) step.finished_at = rec.finished_at ? String(rec.finished_at) : null;
    }
    steps.push(step);
  }

  const ids = new Set(steps.map((s) => s.id));
  for (const s of steps) {
    s.depends_on = [...new Set(s.depends_on)].filter((d) => ids.has(d) && d !== s.id);
  }
  if (hasCycle(steps)) {
    const order = new Map(steps.map((s, idx) => [s.id, idx]));
    for (const s of steps) s.depends_on = s.depends_on.filter((d) => (order.get(d) ?? 999) < (order.get(s.id) ?? 0));
  }
  if (opts.review !== false && steps.length >= 2) {
    steps.push(
      newStep("review", "合并检查与交叉复查", "（运行时根据各子任务结果生成）", {
        acceptance: "各子任务的改动完整、相互一致，项目的类型检查和测试通过",
        dependsOn: steps.map((s) => s.id),
        kind: "review",
      }),
    );
  }
  assignSteps(steps, snapshot, opts);
  return steps;
}

export function planRoster(steps: PlanStep[]) {
  const rows = new Map<string, { device_id: string; device_name: string; agent: string; model: string; steps: string[] }>();
  for (const s of steps) {
    if (!s.agent || !s.device_id) continue;
    const key = `${s.device_id}|${s.agent}|${s.model || ""}`;
    let row = rows.get(key);
    if (!row) {
      row = { device_id: s.device_id, device_name: s.device_name || "", agent: s.agent, model: s.model || "", steps: [] };
      rows.set(key, row);
    }
    row.steps.push(s.id);
  }
  return [...rows.values()];
}

export function planProgress(steps: PlanStep[]) {
  const statusMap = new Map(steps.map((s) => [s.id, s.status]));
  const blocked = steps
    .filter((s) => s.status === "pending" && (s.depends_on ?? []).some((d) => ["failed", "cancelled", "skipped"].includes(statusMap.get(d) ?? "")))
    .map((s) => s.id);
  const blockedSet = new Set(blocked);
  const ready = steps
    .filter((s) => s.status === "pending" && !blockedSet.has(s.id) && (s.depends_on ?? []).every((d) => statusMap.get(d) === "succeeded"))
    .map((s) => s.id);
  const over = steps.length > 0 && steps.every((s) => blockedSet.has(s.id) || STEP_DONE.has(s.status));
  return { ready, blocked, over };
}

export function workspaceNote(ws: Record<string, unknown> | null | undefined): string {
  if (!ws) return "";
  const st = String(ws.status ?? "");
  let extra = "";
  if (ws.commits) {
    extra += `，${ws.commits} 个提交${ws.committed === "branch" ? "已接到源目录的分支上" : `放在分支 ${ws.commit_branch || "?"}`}`;
  }
  const push = (ws.push && typeof ws.push === "object" ? ws.push : {}) as Record<string, unknown>;
  if (push.status === "pushed") extra += `，已推送到 ${push.remote || "远端"}/${push.branch || ""}`;
  else if (push.status) extra += `，没有推送：${push.detail || push.status}`;
  if (st === "applied") return `已合回源目录（${ws.files || 0} 个文件）${extra}`;
  if (st === "conflict") return `和源目录有冲突，改动放在分支 ${ws.branch || "?"}${extra}`;
  if (st === "saved") return `改动另存在 ${ws.branch || ws.patch_path || "源设备"}`;
  if (st === "pending") return "源设备离线，改动等它上线后自动送回";
  if (st === "unchanged") return "没有改动文件";
  return `改动没能送回：${ws.error || st}`;
}

export function workspaceOutcome(events: unknown): Record<string, unknown> | null {
  if (!Array.isArray(events)) return null;
  let out: Record<string, unknown> | null = null;
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    const rec = e as Record<string, unknown>;
    if (rec.kind === "workspace" && rec.status !== "syncing" && rec.status !== "synced") {
      out = {
        status: rec.status,
        branch: rec.branch,
        patch_path: rec.patch_path,
        files: Array.isArray(rec.files) ? rec.files.length : 0,
        error: rec.error,
      };
      if (Array.isArray(rec.commits) && rec.commits.length) {
        out.commits = rec.commits.length;
        out.committed = rec.committed;
        out.commit_branch = rec.commit_branch;
      }
      if (rec.push && typeof rec.push === "object") out.push = rec.push;
    }
  }
  return out;
}

export function buildStepPrompt(plan: Pick<AgentPlanRow, "goal">, step: PlanStep, steps: PlanStep[]): string {
  const deps = steps.filter((s) => (step.depends_on ?? []).includes(s.id));
  const others = steps.filter((s) => s.id !== step.id && s.kind !== "review");
  if (step.kind === "review") {
    const done = deps
      .map(
        (s) =>
          `### ${s.title}（${AGENT_NAMES[s.agent] ?? s.agent}，${s.device_name || ""}）\n` +
          `验收标准：${s.acceptance || "无"}\n结果：${tail(s.result || s.error || "无输出", 2500)}` +
          (s.workspace ? `\n改动合并情况：${workspaceNote(s.workspace)}` : ""),
      )
      .join("\n\n");
    return `你是这个协作任务最后的复查人。总目标：\n${plan.goal}\n\n几个智能体已经分头做完了各自的部分（结果在下面），改动都已在当前目录里（合不进来的在提示的分支上）。请：\n1) 通读这些改动，检查是否完整做到总目标、彼此是否一致（接口、命名、调用关系）。\n2) 运行项目里已有的类型检查、lint 和测试，发现问题直接修好。\n3) 不要 git commit / push。\n4) 最后用中文简洁汇报：整体是否完成、你修了什么、测试结果、还剩什么问题。\n\n各子任务结果：\n${done}`;
  }
  const parts = [`这是一个协作任务中的一个子任务。总目标（供理解背景）：\n${plan.goal}\n`, `你负责的子任务：${step.title}\n${step.prompt}`];
  if (step.acceptance) parts.push(`验收标准：${step.acceptance}`);
  if (others.length) parts.push(`其他智能体同时在做这些部分，不要动它们负责的内容：\n${others.map((s) => `- ${s.title}`).join("\n")}`);
  if (deps.length) {
    parts.push(`你依赖的前置子任务已完成，结果如下：\n${deps.map((s) => `### ${s.title}\n${tail(s.result || "", 2000)}`).join("\n\n")}`);
  }
  if (step.history?.length) {
    const last = step.history[step.history.length - 1]!;
    const a = String(last.agent ?? "");
    const m = last.model ? ` / ${String(last.model)}` : "";
    const cat = last.failure_category ? ` [${String(last.failure_category)}]` : "";
    parts.push(
      `上一次尝试（${agentDisplayName(a)}${m}${cat}）没有成功：${tail(String(last.error ?? ""), 1000)}\n请先检查当前工作目录的已有改动（git status / diff），避开上述失败原因并接续完成任务。`,
    );
  }
  parts.push("要求：只做你负责的部分；不要 git commit / push；做完按验收标准自检。最后用中文简洁说明做了什么、改了哪些文件、验收结果。");
  return parts.join("\n\n");
}

export function planOut(plan: AgentPlanRow, full = true) {
  const steps = Array.isArray(plan.steps) ? (plan.steps as PlanStep[]) : [];
  const counts: Record<string, number> = {};
  for (const s of steps) counts[s.status] = (counts[s.status] ?? 0) + 1;
  const out: Record<string, unknown> = {
    id: plan.id,
    title: plan.title || plan.goal.slice(0, 60),
    goal: plan.goal,
    status: plan.status,
    auto_start: plan.autoStart,
    cwd: plan.cwd,
    source_device_id: plan.sourceDeviceId,
    project_id: plan.projectId,
    options: plan.options ?? {},
    plan_note: plan.planNote,
    summary: plan.summary,
    error: plan.error,
    step_counts: counts,
    step_total: steps.length,
    created_at: pgToIso(plan.createdAt),
    updated_at: pgToIso(plan.updatedAt),
    started_at: pgToIso(plan.startedAt),
    finished_at: pgToIso(plan.finishedAt),
    roster: planRoster(steps),
  };
  if (full) out.steps = steps;
  return out;
}
