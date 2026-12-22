// Multi-tool Agent Orchestrator facade: device resolution, activity-based task deadlines,
// synchronous device dispatch & multi-turn agent tool loop (server/server/services/orchestrator.py).
// Submodules live under `./orchestrator/` (schemas, device-helpers, task-ops, tool-executor, loop-helpers).
import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { withoutNul } from "../db/client";
import { deviceTasks, machines } from "../db/pulled/schema";
import { pgMs } from "../pytime";
import { cleanSessionId } from "./agent-ids";
import { markUsageLimit } from "./agent-limits";
import { splitThinking } from "./ai-provider";
import { analyzeContinuation, deviceContextSection, followUpPrompt } from "./ask-prompt";
import { isDetached } from "./detach";
import { deliverTask } from "./device-dispatch";
import { getCachedDeviceCapabilities } from "./device-reports";
import { HEARTBEAT_WRITE_EVERY_MS } from "./device-service";
import { guardEnabled } from "./guard-service";
import { termsFor } from "./guidance-service";
import { cleanGuardrailOutput, detectScenario, enrichDeviceListing, validateShellCommandAgainstIronRules } from "./mind-resonance-service";
import { prepareAiHistory, type CompactState, type HistoryTurn } from "./orchestrator-context";
import { KNOWLEDGE_TOOLS_SCHEMA } from "./orchestrator-tools";
import { normalizeDeviceName } from "./user-filter";
import { seesAll } from "./visibility";
import { wsManager } from "./ws-manager";

import { AUTO_DEVICE_IDS, deviceCwd, deviceEnvBlock, pickAutoDevice } from "./orchestrator/device-helpers";
import {
  buildOrchestratorSystemParts,
  buildUserTurnMessage,
  callLoopWithOverflowRetry,
  checkOrchestratorCompletionGuard,
  parseModelToolCalls,
  streamFallbackSynthesis,
} from "./orchestrator/loop-helpers";
import {
  ASK_ONLY_REFUSAL,
  DEVICE_TOOL_NAMES,
  DEVICE_TOOLS_SCHEMA,
  MAX_AGENT_ITERATIONS,
  MAX_AGENT_WALL_MS,
  ORCHESTRATOR_SYSTEM_PROMPT,
  ORPHAN_STOPPED,
  resolveAgentBinary,
  type AgentLoopEvent,
} from "./orchestrator/schemas";
import { diagnoseAgent, startTaskOnDevice, stopOrphanedAgentTasks, waitForTasks } from "./orchestrator/task-ops";
import { executeOrchestratorToolCall, executeToolBatchWithLiveStreaming, type ParsedToolCall, type ToolExecutionOutcome } from "./orchestrator/tool-executor";

export const ORCHESTRATOR_DB_POLL_INTERVAL_MS = 10_000;

export {
  ASK_ONLY_REFUSAL,
  AUTO_DEVICE_IDS,
  deviceCwd,
  deviceEnvBlock,
  diagnoseAgent,
  MAX_AGENT_WALL_MS,
  ORCHESTRATOR_SYSTEM_PROMPT,
  ORPHAN_STOPPED,
  pickAutoDevice,
  resolveAgentBinary,
  startTaskOnDevice,
  stopOrphanedAgentTasks,
  waitForTasks,
};
export type { AgentLoopEvent };

/**
 * Activity-based deadline for server-side task tracking:
 * - For `agent` tasks: `timeoutMs` is the inactivity (silence) budget; every device activity frame
 *   refreshes `idleDeadline`, capped at `startedAtMs + Math.max(maxWallMs, timeoutMs)` (24h by default).
 * - For `shell` tasks: fixed wall-clock `nowMs + timeoutMs` so runaway commands still respect timeout.
 */
export function createTaskDeadline(opts: {
  action: string;
  timeoutMs: number;
  startedAtMs?: number;
  nowMs?: number;
  maxWallMs?: number;
}) {
  const now = opts.nowMs ?? Date.now();
  const startedAt = opts.startedAtMs ?? now;
  const isAgent = opts.action === "agent";
  const wallCapMs = isAgent ? Math.max(opts.maxWallMs ?? MAX_AGENT_WALL_MS, opts.timeoutMs) : opts.timeoutMs;
  const maxWallDeadline = isAgent ? startedAt + wallCapMs : now + opts.timeoutMs;
  let idleDeadline = isAgent ? Math.min(maxWallDeadline, now + opts.timeoutMs) : maxWallDeadline;

  return {
    wallCapMs,
    maxWallDeadline,
    touch(t = Date.now()): void {
      if (isAgent) {
        idleDeadline = Math.min(maxWallDeadline, t + opts.timeoutMs);
      }
    },
    remainingMs(t = Date.now()): number {
      return idleDeadline - t;
    },
    expired(t = Date.now()): boolean {
      return t >= idleDeadline;
    },
    hitWallCap(t = Date.now()): boolean {
      return isAgent && t >= maxWallDeadline;
    },
    get idleDeadline(): number {
      return idleDeadline;
    },
  };
}

export async function listUserDevices(deps: Deps, user: UserRow, queryHint = ""): Promise<Record<string, unknown>[]> {
  const { db, settings } = deps;
  const rows = seesAll(user, settings)
    ? await db.select().from(machines).where(eq(machines.isArchived, false)).orderBy(desc(machines.lastHeartbeat))
    : await db
        .select()
        .from(machines)
        .where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)))
        .orderBy(desc(machines.lastHeartbeat));

  const onlineIds = new Set(wsManager.connectedIds());
  const nowMs = Date.now();
  const rawList = rows.map((m) => {
    const devKey = m.collectorTokenHash || m.name;
    const wsConnected = onlineIds.has(m.collectorTokenHash) || onlineIds.has(m.name) || onlineIds.has(m.id);
    const hbMs = pgMs(m.lastHeartbeat) ?? Number.NaN;
    const online = wsConnected || (Number.isFinite(hbMs) && nowMs - hbMs <= HEARTBEAT_WRITE_EVERY_MS * 3);
    const caps =
      getCachedDeviceCapabilities(m.collectorTokenHash, null, user, settings) ??
      getCachedDeviceCapabilities(m.name, null, user, settings) ??
      null;
    return { id: m.id, device_id: devKey, name: m.name, online, ws_connected: wsConnected, capabilities: caps };
  });
  const scen = detectScenario(termsFor(queryHint), queryHint);
  return enrichDeviceListing(rawList, scen);
}

export async function resolveDeviceForUser(deps: Deps, user: UserRow, target: string, opts: { pickAuto?: boolean } = {}) {
  const { db, settings } = deps;
  const rows = seesAll(user, settings)
    ? await db.select().from(machines).where(eq(machines.isArchived, false))
    : await db.select().from(machines).where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)));
  const raw = (target ?? "").trim();
  if (AUTO_DEVICE_IDS.has(raw)) {
    if (opts.pickAuto === false) return null;
    const own = rows.filter((m) => m.userId === user.id);
    return pickAutoDevice(own.length ? own : rows);
  }
  const norm = normalizeDeviceName(raw);
  return (
    rows.find((m) => m.id === raw || m.collectorTokenHash === raw || m.name === raw || normalizeDeviceName(m.name) === norm) ??
    rows.find((m) => m.name.toLowerCase().includes(raw.toLowerCase())) ??
    null
  );
}

export async function runOnDevice(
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
    systemPromptAppend?: string | null;
    model?: string | null;
    worktree?: boolean;
    isolatedWorktree?: boolean;
    parentTaskId?: string | null;
    delegationDepth?: number;
    signal?: AbortSignal;
    onEvent?: (ev: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  if (!settings.remoteExec) {
    return { status: "failed", error: "远程执行未开启（MEMENTO_REMOTE_EXEC=0）" };
  }
  const machine = await resolveDeviceForUser(deps, user, opts.device);
  if (!machine) return { status: "failed", error: `未找到设备「${opts.device}」` };

  if (opts.action === "shell" && opts.command) {
    const [allowed, warning] = validateShellCommandAgainstIronRules(opts.command, machine.name);
    if (!allowed) return { status: "failed", error: warning || "命令被安全策略拦截" };
  }

  const deviceId = machine.collectorTokenHash || machine.name;
  const resolvedBinary = opts.action === "agent" ? resolveAgentBinary(opts.binary) : undefined;
  const effectiveCwd = deviceCwd(machine.name, opts.cwd);
  const cleanSid = cleanSessionId(opts.sessionId, resolvedBinary);
  let sysAppend = (opts.systemPromptAppend ?? "").trim();
  if (opts.action === "agent" && !cleanSid) {
    const envBlock = deviceEnvBlock(machine, user, settings);
    if (envBlock) sysAppend = sysAppend ? `${sysAppend}\n\n${envBlock}` : envBlock;
  }
  const maxTimeoutSec = opts.action === "agent" ? 86400 : 3600;
  const timeoutSec = Math.min(maxTimeoutSec, Math.max(30, opts.timeoutSeconds ?? 600));
  const taskId = randomUUID();
  const payload: Record<string, unknown> = {
    ...(opts.action === "shell" ? { command: opts.command || "" } : { prompt: opts.prompt || "", binary: resolvedBinary || "claude" }),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(cleanSid ? { session_id: cleanSid } : {}),
    ...(opts.permissionMode ? { permission_mode: opts.permissionMode } : {}),
    ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    ...(sysAppend ? { system_prompt_append: sysAppend } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.worktree ? { worktree: true } : {}),
    ...(opts.isolatedWorktree ? { isolated_worktree: true } : {}),
    ...(opts.parentTaskId ? { parent_task_id: opts.parentTaskId } : {}),
    ...(typeof opts.delegationDepth === "number" ? { delegation_depth: opts.delegationDepth } : {}),
  };

  const [task] = await db
    .insert(deviceTasks)
    .values(withoutNul({
      id: taskId, deviceId, machineId: machine.id, userId: user.id, action: opts.action, payload,
      status: "queued", alerts: [], events: [], sessionId: cleanSessionId(opts.sessionId, opts.binary),
      timeoutSeconds: timeoutSec, createdAt: new Date().toISOString(),
    }))
    .returning();

  const streamQ = await wsManager.subscribeTask(taskId);
  const onAbort = () => {
    streamQ.putNowait({ type: "_abort" });
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  let detached = false;
  try {
    const { sent: delivered } = await deliverTask(db, task!, machine, { waitForReconnect: true });
    if (!delivered) return { status: "failed", task_id: taskId, error: `设备「${machine.name}」当前离线或无法连接。` };
    opts.onEvent?.({ type: "task_progress", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action, status: "running" });

    const liveEvents: Record<string, unknown>[] = [];
    const deadline = createTaskDeadline({ action: opts.action, timeoutMs: timeoutSec * 1000 });
    let lastDbPollAt = Date.now();
    while (!deadline.expired()) {
      if (isDetached(opts.signal)) {
        detached = true;
        return { status: "detached", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action, events: liveEvents.slice(-800) };
      }
      if (opts.signal?.aborted) {
        await wsManager.sendCancel(deviceId, taskId);
        await db
          .update(deviceTasks)
          .set({ status: "cancelled", error: "Cancelled by user", finishedAt: new Date().toISOString() })
          .where(and(eq(deviceTasks.id, taskId), isNull(deviceTasks.finishedAt)));
        return { status: "cancelled", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action, error: "Cancelled by user", events: liveEvents.slice(-800) };
      }
      const remainingMs = deadline.remainingMs();
      if (remainingMs <= 0) break;
      const ev = await streamQ.get(Math.max(20, Math.min(3000, remainingMs)));
      if (ev) {
        const t = String(ev.type ?? "");
        if (t === "_abort") continue;
        if (t === "task_event" && ev.event && typeof ev.event === "object") {
          deadline.touch();
          liveEvents.push(ev.event as Record<string, unknown>);
          if (liveEvents.length > 800) liveEvents.shift();
          opts.onEvent?.({ type: "task_event", task_id: taskId, event: ev.event });
        } else if (t === "task_chunk") {
          if (ev.text) deadline.touch();
          opts.onEvent?.({ type: "task_chunk", task_id: taskId, device_name: machine.name, stream: ev.stream ?? "stdout", text: ev.text ?? "" });
        } else if (t === "task_progress") {
          deadline.touch();
          opts.onEvent?.({ type: "task_progress", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action, status: ev.status ?? "running" });
        } else if (t === "task_alert") {
          deadline.touch();
          opts.onEvent?.({ type: "task_alert", task_id: taskId, device_name: machine.name, alert: ev.alert });
        } else if (t === "task_finished" || t === "task_result") {
          const raw = t === "task_finished" && ev.result && typeof ev.result === "object" ? (ev.result as Record<string, unknown>) : ev;
          const events = Array.isArray(raw.events) && raw.events.length ? raw.events.slice(-800) : liveEvents.slice(-800);
          return markUsageLimit({
            ...raw, task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action,
            ...(opts.binary ? { binary: opts.binary } : {}), alerts: Array.isArray(raw.alerts) ? raw.alerts : [], events,
          });
        }
      } else {
        const nowMs = Date.now();
        if (nowMs - lastDbPollAt >= ORCHESTRATOR_DB_POLL_INTERVAL_MS) {
          lastDbPollAt = nowMs;
          const [probe] = await db
            .select({ id: deviceTasks.id, status: deviceTasks.status, finishedAt: deviceTasks.finishedAt })
            .from(deviceTasks)
            .where(eq(deviceTasks.id, taskId))
            .limit(1);
          if (probe?.finishedAt) {
            const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
            if (fresh?.finishedAt) {
              const events = Array.isArray(fresh.events) && fresh.events.length ? fresh.events.slice(-800) : liveEvents.slice(-800);
              return markUsageLimit({
                task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action,
                ...(opts.binary ? { binary: opts.binary } : {}), status: fresh.status, exit_code: fresh.exitCode,
                stdout: fresh.stdout || "", stderr: fresh.stderr || "", error: fresh.error, session_id: fresh.sessionId,
                alerts: Array.isArray(fresh.alerts) ? fresh.alerts : [], events,
              });
            }
          }
        }
      }
    }
    const hitWallCap = deadline.hitWallCap();
    return {
      status: "timeout", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action,
      error: hitWallCap
        ? `智能体持续运行超过 ${Math.round(deadline.wallCapMs / 3600_000)} 小时跟踪上限`
        : opts.action === "agent"
          ? `超过 ${timeoutSec} 秒未收到设备任何新进展，等待超时`
          : `任务执行超过 ${timeoutSec} 秒超时`,
      events: liveEvents.slice(-800),
    };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    await wsManager.unsubscribeTask(taskId, { keepClusterClaim: detached });
  }
}

export async function* runAgentLoop(
  deps: Deps,
  user: UserRow,
  opts: {
    question: string;
    history?: HistoryTurn[];
    compactState?: CompactState | null;
    images?: string[];
    attachmentContext?: string | null;
    model?: string | null;
    project?: string | null;
    conversationId?: string | null;
    liveRules?: string[] | null;
    enableDeviceTools?: boolean;
    deviceId?: string | null;
    cwd?: string | null;
    signal?: AbortSignal;
    onCompactUpdate?: (state: CompactState) => Promise<void>;
  },
): AsyncGenerator<
  AgentLoopEvent,
  { answer: string; thinking: string; toolCalls: Record<string, unknown>[]; steps: Record<string, unknown>[]; sources: Record<string, unknown>[] },
  void
> {
  const { settings } = deps;
  const redis = deps.redis();
  const sysParts = await buildOrchestratorSystemParts(deps, user, { question: opts.question, project: opts.project, liveRules: opts.liveRules });

  const [isCont, isAction, contCtx] = analyzeContinuation(opts.question, opts.history ?? []);
  let chosen: { name: string; deviceId: string } | null = null;
  const pageDevice = (opts.deviceId ?? "").trim();
  if (opts.enableDeviceTools !== false && pageDevice && !AUTO_DEVICE_IDS.has(pageDevice)) {
    const mach = await resolveDeviceForUser(deps, user, pageDevice).catch(() => null);
    chosen = { name: mach?.name || pageDevice, deviceId: mach?.collectorTokenHash || pageDevice };
  }
  const deviceSection = opts.enableDeviceTools === false ? "" : deviceContextSection({ chosen, previous: contCtx, cwd: opts.cwd ?? null });
  if (deviceSection) sysParts.push(deviceSection);
  const rawQuestionText = opts.enableDeviceTools === false ? opts.question : followUpPrompt(opts.question, isCont, isAction, contCtx);
  const attCtx = opts.attachmentContext?.trim() || "";
  const questionText = attCtx ? `${attCtx}\n\n${rawQuestionText}` : rawQuestionText;

  const prep = await prepareAiHistory(settings, redis, opts.history ?? [], { user, compactState: opts.compactState, autoCompact: true });
  if (prep.autoCompacted && prep.newCompactState) {
    await opts.onCompactUpdate?.(prep.newCompactState);
    yield { type: "context_compacted", scope: "history", mode: "auto", compacted_turns: prep.newCompactState.covered_turns, summary: prep.newCompactState.summary };
  }

  let messages: Record<string, unknown>[] = [{ role: "system", content: sysParts.join("\n") }, ...prep.messages, buildUserTurnMessage(questionText, opts.images)];
  const tools = opts.enableDeviceTools !== false && settings.remoteExec ? [...KNOWLEDGE_TOOLS_SCHEMA, ...DEVICE_TOOLS_SCHEMA] : KNOWLEDGE_TOOLS_SCHEMA;
  const offeredTools = new Set(tools.map((t) => String((t.function as { name?: string } | undefined)?.name ?? "")));
  const steps: Record<string, unknown>[] = [];
  const toolCallsSaved: Record<string, unknown>[] = [];
  const allSources: Record<string, unknown>[] = [];
  const thinkingParts: string[] = [];
  const callCounts = new Map<string, number>();
  const completionGuardOn = guardEnabled(user);
  let guardRetried = false;
  let finalAnswer = "";

  const toolCtx = {
    deps, user, question: opts.question, project: opts.project, conversationId: opts.conversationId,
    signal: opts.signal, callCounts, thinkingParts, listUserDevices, runOnDevice,
  };

  for (let iter = 0; iter < MAX_AGENT_ITERATIONS; iter++) {
    if (opts.signal?.aborted) break;
    const llmRes = await callLoopWithOverflowRetry(deps, user, messages, tools, opts.model);
    messages = llmRes.messages;
    const choice = ((llmRes.data.choices as Record<string, unknown>[] | undefined) ?? [])[0] ?? {};
    const msg = (choice.message as Record<string, unknown> | undefined) ?? {};
    const [thinking, clean] = splitThinking(msg.content as string | undefined, msg.reasoning_content as string | undefined);
    if (thinking) {
      thinkingParts.push(thinking);
      yield { type: "thinking", text: thinking };
    }

    const toolCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Record<string, unknown>[]) : [];
    if (!toolCalls.length) {
      const candidate = cleanGuardrailOutput(clean || String(msg.content || ""));
      const guard = checkOrchestratorCompletionGuard(deps, user, {
        candidate, toolCallsSaved, completionGuardOn, guardRetried,
        canRetry: iter < MAX_AGENT_ITERATIONS - 1, conversationId: opts.conversationId, project: opts.project, messages,
      });
      if (guard.retry) {
        guardRetried = true;
        continue;
      }
      finalAnswer = candidate;
      if (finalAnswer) yield { type: "delta", text: finalAnswer };
      break;
    }

    messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: toolCalls });
    const parsedCalls = parseModelToolCalls(toolCalls);
    for (const c of parsedCalls) {
      const devHint = typeof c.args.device === "string" ? c.args.device : typeof c.args.device_id === "string" ? c.args.device_id : undefined;
      yield { type: "tool_call", id: c.id, tool_call_id: c.id, name: c.name, args: c.args, ...(devHint ? { device_name: devHint } : {}) };
    }

    const runOne = async (c: ParsedToolCall, onLive?: (ev: AgentLoopEvent) => void): Promise<ToolExecutionOutcome> => {
      if (!offeredTools.has(c.name)) {
        const msgTxt = DEVICE_TOOL_NAMES.has(c.name) ? ASK_ONLY_REFUSAL : `没有提供工具 ${c.name}，请只用可用的工具`;
        return { id: c.id, name: c.name, args: c.args, output: msgTxt, resultObj: { error: msgTxt } };
      }
      return executeOrchestratorToolCall(c, toolCtx, onLive);
    };

    const batchGen = executeToolBatchWithLiveStreaming(parsedCalls, runOne);
    let results: ToolExecutionOutcome[] = [];
    for (;;) {
      const step = await batchGen.next();
      if (step.done) {
        results = step.value;
        break;
      }
      yield step.value;
    }

    for (const r of results) {
      if (r.sources?.length) {
        allSources.push(...r.sources);
        yield { type: "sources", sources: r.sources };
      }
      steps.push({ type: "tool_call", tool: r.name, name: r.name, args: r.args, output: r.output.slice(0, 500) });
      const devName = r.deviceName || (typeof r.args.device === "string" ? r.args.device : undefined);
      toolCallsSaved.push({
        id: r.id, tool_call_id: r.id, name: r.name, args: r.args, ...(devName ? { device_name: devName } : {}),
        status: r.resultObj.error || r.resultObj.status === "failed" ? "failed" : "executed", result: r.resultObj,
      });
      yield { type: "tool_result", id: r.id, tool_call_id: r.id, name: r.name, result: r.resultObj };
      messages.push({ role: "tool", tool_call_id: r.id, content: r.output.slice(0, 12_000) });
    }
  }

  if (!finalAnswer && !opts.signal?.aborted) {
    const synthGen = streamFallbackSynthesis(deps, user, messages, { model: opts.model, signal: opts.signal, thinkingParts });
    for (;;) {
      const step = await synthGen.next();
      if (step.done) {
        finalAnswer = step.value;
        break;
      }
      yield step.value;
    }
  }

  return { answer: finalAnswer, thinking: thinkingParts.join("\n\n").trim(), toolCalls: toolCallsSaved, steps, sources: allSources };
}
