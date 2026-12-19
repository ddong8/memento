// Helper builders for direct agent run arguments, live SSE frame coalescing, DB row results & resumer wiring.
import type { deviceTasks } from "../../db/pulled/schema";
import { cleanSessionId } from "../agent-ids";
import { CHUNK_COALESCE_MS, MAX_COALESCE_CHARS, mergeLiveEvent, stripImagesAndSystemPrompt } from "./formatting";
import type { WorkspaceSpec } from "./session-prep";

export function buildDirectRunArgs(opts: {
  action: "agent" | "shell";
  deviceId: string;
  cwd?: string | null;
  timeoutSeconds?: number;
  convId: string;
  question: string;
  agentPrompt: string;
  binary: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  sessionId: string | null;
  sessionHomeId: string | null;
  parentSessionId: string | null;
  compactReason: string | null;
  workspace: WorkspaceSpec | null;
  projectId?: string | null;
  fork?: boolean | null;
  worktree?: boolean;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  convTitle?: string | null;
}): Record<string, unknown> {
  const { action } = opts;
  return {
    action,
    device_id: opts.deviceId,
    cwd: opts.cwd || "",
    timeout_seconds: Math.min(86400, Math.max(0, opts.timeoutSeconds ?? (action === "agent" ? 7200 : 60))),
    conversation_id: opts.convId,
    user_question: opts.question,
    ...(action === "shell" ? { command: opts.question } : { prompt: opts.agentPrompt, binary: opts.binary }),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(action === "agent" && opts.permissionMode && opts.permissionMode !== "full" ? { permission_mode: opts.permissionMode } : {}),
    ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
    ...(opts.sessionHomeId ? { session_home: opts.sessionHomeId } : {}),
    ...(opts.parentSessionId ? { compact_mode: true, parent_session_id: opts.parentSessionId } : {}),
    ...(opts.compactReason ? { compact_reason: opts.compactReason } : {}),
    ...(opts.workspace ? { workspace: opts.workspace } : {}),
    ...(opts.projectId ? { project_id: opts.projectId } : {}),
    ...(opts.fork != null ? { fork: opts.fork } : {}),
    ...(opts.worktree && action === "agent" ? { worktree: true } : {}),
    ...(opts.worktree && opts.worktreePath && action === "agent" ? { worktree_path: opts.worktreePath } : {}),
    ...(opts.worktree && opts.worktreeBranch && action === "agent" ? { worktree_branch: opts.worktreeBranch } : {}),
    ...(opts.convTitle && action === "agent" ? { title: opts.convTitle } : {}),
  };
}

export function buildDirectToolCallItem(opts: {
  ckpt: Record<string, unknown>;
  callId: string;
  deviceName: string;
  runArgs: Record<string, unknown>;
  action: "agent" | "shell";
  binary: string;
  question: string;
}): Record<string, unknown> {
  if (opts.ckpt.call && typeof opts.ckpt.call === "object") {
    return { ...(opts.ckpt.call as Record<string, unknown>) };
  }
  return {
    id: opts.callId,
    tool_call_id: opts.callId,
    name: "run_on_device",
    device_name: opts.deviceName,
    args: stripImagesAndSystemPrompt(opts.runArgs),
    command: opts.action === "shell" ? opts.question : `[${opts.binary}] ${opts.question.slice(0, 80)}`,
    action: opts.action,
    ...(opts.action === "agent" ? { binary: opts.binary } : {}),
    status: "running",
  };
}

export function rawResultFromTaskRow(row: typeof deviceTasks.$inferSelect): Record<string, unknown> {
  return {
    status: row.status,
    exit_code: row.exitCode,
    stdout: row.stdout || "",
    stderr: row.stderr || "",
    error: row.error,
    session_id: row.sessionId,
    alerts: row.alerts,
    events: row.events,
  };
}

export function formatDirectTimeoutMessage(action: "agent" | "shell", timeoutMs: number, hitWallCap: boolean, wallCapMs: number): string {
  if (hitWallCap) {
    return `智能体持续运行已达 ${Math.round(wallCapMs / 3600_000)} 小时跟踪上限，服务端已暂停跟踪；若设备仍在执行，完成后会自动补写结果。`;
  }
  return action === "agent"
    ? `超过 ${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟未收到设备任何新进展，服务端已暂停跟踪；请发送“继续”查看最新状态。`
    : `命令执行超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒未返回结果，已超时。`;
}

export interface DirectStreamEventState {
  sessionId: string | null;
  streamedText: string;
  liveEvents: Record<string, unknown>[];
  thinkingBuf: string[];
  activeWorktree: { path?: string; branch?: string; repo?: string } | null;
  pendingChunk: { stream: string; text: string } | null;
  lastChunkFlush: number;
  pendingThinking: string;
  lastThinkingFlush: number;
}

export function createDirectStreamEventState(init: {
  sessionId: string | null;
  streamedText: string;
  liveEvents: Record<string, unknown>[];
  thinkingBuf: string[];
  activeWorktree: { path?: string; branch?: string; repo?: string } | null;
}): DirectStreamEventState {
  const now = Date.now();
  return {
    ...init,
    pendingChunk: null,
    lastChunkFlush: now,
    pendingThinking: "",
    lastThinkingFlush: now,
  };
}

export function processDirectStreamEvent(
  ev: Record<string, unknown>,
  state: DirectStreamEventState,
  ctx: {
    taskId: string;
    callId: string;
    deviceId: string;
    deviceName: string;
    action: "agent" | "shell";
    binary: string;
    touchDeadline: () => void;
    flushChunk: () => string | null;
    flushThinking: () => string | null;
    buildResultFromRaw: (raw: Record<string, unknown>, fallbackEvents: Record<string, unknown>[]) => Record<string, unknown>;
  },
): { frames: string[]; finishedResult?: Record<string, unknown> } {
  const frames: string[] = [];
  const push = (f: string | null) => {
    if (f) frames.push(f);
  };

  const t = String(ev.type ?? "");
  if (typeof ev.session_id === "string" && cleanSessionId(ev.session_id, ctx.binary)) {
    state.sessionId = cleanSessionId(ev.session_id, ctx.binary);
    frames.push(`data: ${JSON.stringify({ type: "checkpoint", data: { task_id: ctx.taskId, session_id: state.sessionId } })}\n\n`);
  }

  if (t === "task_chunk") {
    const streamName = String(ev.stream || "stdout");
    const chunkText = typeof ev.text === "string" ? ev.text : "";
    if (!chunkText) return { frames };
    ctx.touchDeadline();
    push(ctx.flushThinking());
    if (streamName !== "stderr") state.streamedText += chunkText;
    if (state.pendingChunk && state.pendingChunk.stream === streamName && state.pendingChunk.text.length + chunkText.length < MAX_COALESCE_CHARS) {
      state.pendingChunk.text += chunkText;
    } else {
      push(ctx.flushChunk());
      state.pendingChunk = { stream: streamName, text: chunkText };
      state.lastChunkFlush = Date.now();
    }
    if (Date.now() - state.lastChunkFlush >= CHUNK_COALESCE_MS) push(ctx.flushChunk());
    return { frames };
  }

  const thinkChunk =
    t === "thinking" && typeof ev.text === "string"
      ? ev.text
      : t === "task_event" && ev.event && typeof ev.event === "object" && (ev.event as Record<string, unknown>).kind === "thinking"
        ? String((ev.event as Record<string, unknown>).text ?? "")
        : null;
  if (thinkChunk !== null) {
    if (thinkChunk) {
      ctx.touchDeadline();
      if (t === "task_event") mergeLiveEvent(state.liveEvents, ev.event as Record<string, unknown>);
      state.thinkingBuf.push(thinkChunk);
      push(ctx.flushChunk());
      if (state.pendingThinking && state.pendingThinking.length + thinkChunk.length >= MAX_COALESCE_CHARS) push(ctx.flushThinking());
      if (!state.pendingThinking) state.lastThinkingFlush = Date.now();
      state.pendingThinking += thinkChunk;
      if (Date.now() - state.lastThinkingFlush >= CHUNK_COALESCE_MS) push(ctx.flushThinking());
    }
    return { frames };
  }

  push(ctx.flushThinking());
  push(ctx.flushChunk());

  if (t === "task_finished" || t === "task_result") {
    const raw = t === "task_finished" && ev.result && typeof ev.result === "object" ? (ev.result as Record<string, unknown>) : ev;
    const finishedResult = ctx.buildResultFromRaw(raw, state.liveEvents);
    frames.push(`data: ${JSON.stringify({ type: "tool_result", task_id: ctx.taskId, tool_call_id: ctx.callId, result: finishedResult })}\n\n`);
    return { frames, finishedResult };
  }
  if (t === "task_progress") {
    ctx.touchDeadline();
    frames.push(`data: ${JSON.stringify({ type: "task_progress", task_id: ctx.taskId, tool_call_id: ctx.callId, device_name: ctx.deviceName, device_id: ctx.deviceId, action: ctx.action, ...(ctx.action === "agent" ? { binary: ctx.binary } : {}), status: ev.status ?? "running" })}\n\n`);
  } else if (t === "task_alert") {
    ctx.touchDeadline();
    frames.push(`data: ${JSON.stringify({ type: "task_alert", task_id: ctx.taskId, tool_call_id: ctx.callId, device_name: ctx.deviceName, alert: ev.alert })}\n\n`);
  } else if (t === "task_event" && ev.event && typeof ev.event === "object") {
    ctx.touchDeadline();
    const inner = ev.event as Record<string, unknown>;
    mergeLiveEvent(state.liveEvents, inner);
    if (inner.kind === "worktree" && (inner.status === "created" || inner.status === "reused" || inner.status === "kept")) {
      state.activeWorktree = {
        path: typeof inner.path === "string" ? inner.path : state.activeWorktree?.path,
        branch: typeof inner.branch === "string" ? inner.branch : state.activeWorktree?.branch,
        repo: typeof inner.repo === "string" ? inner.repo : state.activeWorktree?.repo,
      };
    }
    if (inner.kind === "session" && typeof inner.session_id === "string" && cleanSessionId(inner.session_id, ctx.binary)) {
      state.sessionId = cleanSessionId(inner.session_id, ctx.binary);
      frames.push(`data: ${JSON.stringify({ type: "checkpoint", data: { task_id: ctx.taskId, session_id: state.sessionId } })}\n\n`);
    }
    frames.push(`data: ${JSON.stringify({ type: "task_event", task_id: ctx.taskId, tool_call_id: ctx.callId, device_name: ctx.deviceName, action: ctx.action, ...(ctx.action === "agent" ? { binary: ctx.binary } : {}), event: inner })}\n\n`);
  }
  return { frames };
}

export function buildResumerOpts(kwargs: Record<string, unknown>, ckpt: Record<string, unknown>) {
  return {
    convId: String(kwargs.conv_id ?? kwargs.convId),
    convTitle: typeof kwargs.conv_title === "string" ? kwargs.conv_title : null,
    question: String(kwargs.question ?? ""),
    device: String(kwargs.device ?? ""),
    executionMode: String(kwargs.execution_mode ?? kwargs.executionMode ?? "claude"),
    cwd: typeof kwargs.cwd === "string" ? kwargs.cwd : null,
    sessionId: typeof ckpt.session_id === "string" ? ckpt.session_id : typeof kwargs.session_id === "string" ? kwargs.session_id : null,
    permissionMode: typeof kwargs.permission_mode === "string" ? kwargs.permission_mode : null,
    model: typeof kwargs.model === "string" ? kwargs.model : null,
    effort: typeof kwargs.effort === "string" ? kwargs.effort : null,
    projectId: typeof kwargs.project_id === "string" ? kwargs.project_id : null,
    timeoutSeconds:
      typeof kwargs.timeout_seconds === "number"
        ? kwargs.timeout_seconds
        : typeof kwargs.timeoutSeconds === "number"
          ? kwargs.timeoutSeconds
          : undefined,
    compactedFrom: typeof ckpt.compacted_from === "string" ? ckpt.compacted_from : typeof kwargs.compacted_from === "string" ? kwargs.compacted_from : null,
    checkpoint: ckpt,
    resume: true as const,
  };
}
