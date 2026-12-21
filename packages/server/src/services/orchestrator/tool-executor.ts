// Tool call router & live-streaming batch runner for the orchestrator agent loop.
import { and, desc, eq, inArray, isNull } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { deviceTasks } from "../../db/pulled/schema";
import { normalizeUuid } from "../../http";
import { classifyAgentFailure, extractWorktreeFromEvents } from "../agent-limits";
import { executeKnowledgeTool, READ_ONLY_TOOL_NAMES } from "../orchestrator-tools";
import { seesAll } from "../visibility";
import { wsManager } from "../ws-manager";
import { lookupUserDevice, summarizeTaskRow } from "./device-helpers";
import { REPEAT_TOOL_LIMIT, type AgentLoopEvent } from "./schemas";
import { diagnoseAgent, startTaskOnDevice, waitForTasks } from "./task-ops";

export interface ParsedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolExecutionOutcome {
  id: string;
  name: string;
  args: Record<string, unknown>;
  output: string;
  resultObj: Record<string, unknown>;
  deviceName?: string;
  sources?: Record<string, unknown>[];
}

export interface OrchestratorToolContext {
  deps: Deps;
  user: UserRow;
  question: string;
  project?: string | null;
  conversationId?: string | null;
  signal?: AbortSignal;
  callCounts: Map<string, number>;
  thinkingParts: string[];
  listUserDevices: (deps: Deps, user: UserRow, queryHint?: string) => Promise<Record<string, unknown>[]>;
  runOnDevice: (
    deps: Deps,
    user: UserRow,
    opts: {
      device: string;
      action: "shell" | "agent";
      command?: string;
      prompt?: string;
      binary?: string;
      cwd?: string | null;
      sessionId?: string | null;
      permissionMode?: string | null;
      conversationId?: string | null;
      timeoutSeconds?: number;
      model?: string | null;
      worktree?: boolean;
      isolatedWorktree?: boolean;
      signal?: AbortSignal;
      onEvent?: (ev: Record<string, unknown>) => void;
    },
  ) => Promise<Record<string, unknown>>;
}

export async function executeOrchestratorToolCall(
  c: ParsedToolCall,
  ctx: OrchestratorToolContext,
  onLive?: (ev: AgentLoopEvent) => void,
): Promise<ToolExecutionOutcome> {
  const { deps, user } = ctx;
  const { db, settings } = deps;

  const sig = `${c.name}:${JSON.stringify(c.args)}`;
  const cnt = (ctx.callCounts.get(sig) ?? 0) + 1;
  ctx.callCounts.set(sig, cnt);
  if (cnt > REPEAT_TOOL_LIMIT) {
    const msgTxt = "检测到重复调用同一工具与参数，已熔断。请基于已有信息直接给出结论。";
    return { id: c.id, name: c.name, args: c.args, output: msgTxt, resultObj: { error: msgTxt } };
  }
  if (c.name === "list_devices") {
    const list = await ctx.listUserDevices(deps, user, ctx.question);
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(list, null, 2), resultObj: { devices: list } };
  }
  if (c.name === "get_agent_quotas") {
    const planMod = await import("../plan-service");
    const refresh = c.args.refresh !== false;
    const snap = await planMod.capabilitySnapshot(deps, user, refresh);
    const filterDev = typeof c.args.device === "string" ? c.args.device.trim().toLowerCase() : "";
    const filteredDevices = filterDev
      ? snap.devices.filter((d) => d.device_id.toLowerCase().includes(filterDev) || d.name.toLowerCase().includes(filterDev))
      : snap.devices;
    const resultObj = { devices: filteredDevices, stats: snap.stats };
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(resultObj, null, 2).slice(0, 12_000), resultObj };
  }
  if (c.name === "start_agent_task") {
    const res = await startTaskOnDevice(deps, user, {
      device: String(c.args.device ?? c.args.device_id ?? ""),
      agent: String(c.args.agent ?? c.args.binary ?? "claude"),
      prompt: String(c.args.prompt ?? c.args.command ?? ""),
      cwd: typeof c.args.cwd === "string" ? c.args.cwd : null,
      model: typeof c.args.model === "string" ? c.args.model : null,
      useWorktree: c.args.use_worktree === true,
      permissionMode: typeof c.args.permission_mode === "string" ? c.args.permission_mode : null,
      sessionId: typeof c.args.session_id === "string" ? c.args.session_id : null,
      conversationId: ctx.conversationId ?? null,
      recoverFromTaskId: typeof c.args.recover_from_task_id === "string" ? c.args.recover_from_task_id : null,
      timeoutSeconds: typeof c.args.timeout_seconds === "number" ? c.args.timeout_seconds : undefined,
      onEvent: (rawEv) => {
        onLive?.({ ...(rawEv as AgentLoopEvent), tool_call_id: c.id });
      },
    });
    return {
      id: c.id,
      name: c.name,
      args: c.args,
      output: JSON.stringify(res, null, 2).slice(0, 8_000),
      resultObj: res,
      deviceName: typeof res.device_name === "string" ? res.device_name : undefined,
    };
  }
  if (c.name === "wait_tasks") {
    const rawIds = Array.isArray(c.args.task_ids) ? c.args.task_ids.map(String) : [];
    const res = await waitForTasks(deps, user, {
      taskIds: rawIds,
      mode: c.args.mode === "any" ? "any" : "all",
      waitSeconds: typeof c.args.wait_seconds === "number" ? c.args.wait_seconds : 120,
      signal: ctx.signal,
      onEvent: (rawEv) => {
        if (!onLive) return;
        const rt = String(rawEv.type ?? "");
        if (rt === "task_event" && rawEv.event && typeof rawEv.event === "object") {
          const inner = rawEv.event as Record<string, unknown>;
          if (inner.kind === "thinking" && typeof inner.text === "string" && inner.text) {
            ctx.thinkingParts.push(inner.text);
            onLive({ type: "thinking", text: inner.text });
          }
          onLive({ type: "task_event", task_id: rawEv.task_id, tool_call_id: c.id, event: inner });
        } else if (rt === "task_chunk" || rt === "task_progress" || rt === "task_alert") {
          onLive({ ...(rawEv as AgentLoopEvent), tool_call_id: c.id });
        }
      },
    });
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(res, null, 2).slice(0, 12_000), resultObj: res };
  }
  if (c.name === "list_tasks") {
    const limit = Math.min(50, Math.max(1, typeof c.args.limit === "number" ? c.args.limit : 15));
    const conds = [];
    if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
    if (typeof c.args.device === "string" && c.args.device.trim()) {
      const m = await lookupUserDevice(deps, user, c.args.device.trim(), { pickAuto: false });
      if (m) conds.push(eq(deviceTasks.deviceId, m.collectorTokenHash || m.name));
    }
    if (c.args.running_only === true) {
      conds.push(
        and(
          inArray(deviceTasks.status, ["queued", "running", "still_running", "pending", "dispatched"]),
          isNull(deviceTasks.finishedAt),
        )!,
      );
    } else if (typeof c.args.status === "string" && c.args.status.trim()) {
      conds.push(eq(deviceTasks.status, c.args.status.trim()));
    }
    const rows = await db
      .select()
      .from(deviceTasks)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(deviceTasks.createdAt))
      .limit(limit);
    const tasks = rows.map(summarizeTaskRow);
    const resultObj = { count: tasks.length, tasks };
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(resultObj, null, 2).slice(0, 12_000), resultObj };
  }
  if (c.name === "reply_task") {
    const tid = normalizeUuid(String(c.args.task_id ?? ""));
    if (!tid) {
      const errObj = { ok: false, error: "无效的 task_id" };
      return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
    }
    const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
    if (!task || (!seesAll(user, settings) && task.userId !== user.id)) {
      const errObj = { ok: false, error: `未找到任务 ${tid}` };
      return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
    }
    const textReply = String(c.args.text ?? "");
    const qid = typeof c.args.question_id === "string" && c.args.question_id ? c.args.question_id : null;
    const sent = await wsManager.sendInput(task.deviceId, String(task.id), textReply, qid);
    const resultObj = { ok: sent, task_id: String(task.id), status: task.status };
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(resultObj), resultObj };
  }
  if (c.name === "stop_task") {
    const tid = normalizeUuid(String(c.args.task_id ?? ""));
    if (!tid) {
      const errObj = { ok: false, error: "无效的 task_id" };
      return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
    }
    const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
    if (!task || (!seesAll(user, settings) && task.userId !== user.id)) {
      const errObj = { ok: false, error: `未找到任务 ${tid}` };
      return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
    }
    if (!task.finishedAt && !["succeeded", "failed", "cancelled", "timeout"].includes(task.status)) {
      await wsManager.sendCancel(task.deviceId, String(task.id));
      await db
        .update(deviceTasks)
        .set({ status: "cancelled", error: "Cancelled by orchestrator", finishedAt: new Date().toISOString() })
        .where(and(eq(deviceTasks.id, tid), isNull(deviceTasks.finishedAt)));
    }
    const { cancelDescendantTasks } = await import("../../routes/tasks");
    const cancelledChildren = await cancelDescendantTasks(db, user, settings, String(task.id));
    const resultObj = { ok: true, task_id: String(task.id), cancelled_children: cancelledChildren };
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(resultObj), resultObj };
  }
  if (c.name === "diagnose_agent") {
    const res = await diagnoseAgent(deps, user, {
      taskId: typeof c.args.task_id === "string" ? c.args.task_id : null,
      device: typeof c.args.device === "string" ? c.args.device : null,
      agent: typeof c.args.agent === "string" ? c.args.agent : null,
    });
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(res, null, 2).slice(0, 12_000), resultObj: res };
  }
  if (c.name === "create_plan") {
    const goal = String(c.args.goal ?? "").trim();
    if (!goal) {
      const errObj = { error: "goal 不能为空" };
      return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
    }
    const planMod = await import("../plan-service");
    const plan = await planMod.createPlan(deps, user, goal, {
      cwd: typeof c.args.cwd === "string" ? c.args.cwd : null,
      sourceDeviceId: typeof c.args.source_device === "string" ? c.args.source_device : null,
      title: typeof c.args.title === "string" ? c.args.title : "",
      autoStart: c.args.auto_start !== false,
      options: {
        review: c.args.review !== false,
        ...(typeof c.args.max_parallel === "number" ? { max_parallel: Math.max(1, Math.min(8, Math.floor(c.args.max_parallel))) } : {}),
      },
    });
    const out = planMod.planOut(plan);
    return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(out, null, 2).slice(0, 8_000), resultObj: out };
  }
  if (c.name === "run_on_device") {
    const res = await ctx.runOnDevice(deps, user, {
      device: String(c.args.device ?? c.args.device_id ?? ""),
      action: c.args.action === "agent" ? "agent" : "shell",
      command: typeof c.args.command === "string" ? c.args.command : undefined,
      prompt: typeof c.args.prompt === "string" ? c.args.prompt : undefined,
      binary: typeof c.args.binary === "string" ? c.args.binary : undefined,
      model: typeof c.args.model === "string" ? c.args.model : null,
      worktree: c.args.use_worktree === true,
      isolatedWorktree: c.args.use_worktree === true,
      permissionMode: typeof c.args.permission_mode === "string" ? c.args.permission_mode : null,
      cwd: typeof c.args.cwd === "string" ? c.args.cwd : null,
      sessionId: typeof c.args.session_id === "string" ? c.args.session_id : null,
      conversationId: ctx.conversationId ?? null,
      timeoutSeconds: typeof c.args.timeout_seconds === "number" ? c.args.timeout_seconds : 600,
      signal: ctx.signal,
      onEvent: (rawEv) => {
        if (!onLive) return;
        const rt = String(rawEv.type ?? "");
        if (rt === "task_event" && rawEv.event && typeof rawEv.event === "object") {
          const inner = rawEv.event as Record<string, unknown>;
          if (inner.kind === "thinking" && typeof inner.text === "string" && inner.text) {
            ctx.thinkingParts.push(inner.text);
            onLive({ type: "thinking", text: inner.text });
          }
          onLive({ type: "task_event", task_id: rawEv.task_id, tool_call_id: c.id, event: inner });
        } else if (rt === "task_chunk" || rt === "task_progress" || rt === "task_alert") {
          onLive({ ...(rawEv as AgentLoopEvent), tool_call_id: c.id });
        }
      },
    });
    const forLlm: Record<string, unknown> = { diagnosis: classifyAgentFailure(res) };
    const wt = extractWorktreeFromEvents(res.events);
    if (wt) forLlm.worktree = wt;
    for (const [k, v] of Object.entries(res)) {
      if (k !== "events") forLlm[k] = v;
    }
    return {
      id: c.id,
      name: c.name,
      args: c.args,
      output: JSON.stringify(forLlm, null, 2).slice(0, 12_000),
      resultObj: res,
      deviceName: typeof res.device_name === "string" ? res.device_name : undefined,
    };
  }
  const res = await executeKnowledgeTool(deps, user, c.name, c.args, { userQuestion: ctx.question, projectHint: ctx.project });
  return {
    id: c.id,
    name: c.name,
    args: c.args,
    output: res.output,
    resultObj: {
      content: res.output,
      ...(res.sources?.length ? { results: res.sources } : {}),
    },
    sources: res.sources,
  };
}

export async function* executeToolBatchWithLiveStreaming(
  parsedCalls: ParsedToolCall[],
  runOne: (c: ParsedToolCall, onLive?: (ev: AgentLoopEvent) => void) => Promise<ToolExecutionOutcome>,
): AsyncGenerator<AgentLoopEvent, ToolExecutionOutcome[], void> {
  const allConcurrentSafe = parsedCalls.every((c) => READ_ONLY_TOOL_NAMES.has(c.name) || c.name === "start_agent_task");
  const results: ToolExecutionOutcome[] = [];
  if (allConcurrentSafe) {
    const bufferedEvents: AgentLoopEvent[] = [];
    results.push(...(await Promise.all(parsedCalls.map((c) => runOne(c, (ev) => bufferedEvents.push(ev))))));
    for (const ev of bufferedEvents) yield ev;
    return results;
  }

  for (const c of parsedCalls) {
    if (c.name === "run_on_device" || c.name === "wait_tasks") {
      const liveQ: AgentLoopEvent[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      let callRes!: ToolExecutionOutcome;
      let callErr: unknown = null;
      const p = runOne(c, (ev) => {
        liveQ.push(ev);
        wake?.();
        wake = null;
      })
        .then((r) => {
          callRes = r;
        })
        .catch((e) => {
          callErr = e;
        })
        .finally(() => {
          done = true;
          wake?.();
          wake = null;
        });
      while (!done || liveQ.length > 0) {
        if (liveQ.length > 0) {
          yield liveQ.shift()!;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
      await p;
      if (callErr) throw callErr;
      results.push(callRes);
    } else {
      results.push(await runOne(c));
    }
  }
  return results;
}
