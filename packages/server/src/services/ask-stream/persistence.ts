// Direct agent result normalization, conversation turn persistence & SSE runResponse wrapper.
import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { HttpError } from "../../http";
import { cleanSessionId, reportedSessionId } from "../agent-ids";
import { markUsageLimit } from "../agent-limits";
import { askRuns, RunConflict, type RunStreamFactory } from "../ask-runs";
import {
  appendConversationTurns,
  extractThinkingFromEvents,
  reconcileSession,
  sanitizeToolCallEntry,
  storeImages,
} from "../ask-store";
import type { ChatAttachment } from "../chat-attachments";
import { formatSummaryText, MAX_TASK_EVENTS, nextSession, SSE_HEADERS } from "./formatting";

export function buildRawTaskResult(opts: {
  raw: Record<string, unknown>;
  fallbackEvents: Record<string, unknown>[];
  taskId: string | null;
  deviceId: string;
  deviceName: string;
  action: "agent" | "shell";
  binary: string;
  streamedText: string;
  sessionId: string | null;
  origSessionId: string | null;
}): Record<string, unknown> {
  const { raw, fallbackEvents, taskId, deviceId, deviceName, action, binary, streamedText, sessionId, origSessionId } = opts;
  const rawEvents = Array.isArray(raw.events) && raw.events.length ? (raw.events as Record<string, unknown>[]) : fallbackEvents;
  const events = rawEvents.slice(-MAX_TASK_EVENTS);
  const stderrStr = typeof raw.stderr === "string" ? raw.stderr : "";
  const sid = cleanSessionId(raw.session_id, binary) ?? reportedSessionId(stderrStr, binary);
  const stdoutStr =
    typeof raw.stdout === "string" && raw.stdout.trim()
      ? raw.stdout
      : streamedText || (typeof raw.stdout === "string" ? raw.stdout : "");
  const res: Record<string, unknown> = markUsageLimit({
    task_id: taskId,
    device_id: deviceId,
    device_name: deviceName,
    action,
    ...(action === "agent" ? { binary } : {}),
    status: raw.status ?? "succeeded",
    exit_code: raw.exit_code ?? null,
    stdout: stdoutStr,
    stderr: stderrStr,
    error: raw.error ?? null,
    error_type: raw.error_type ?? null,
    session_id: sid,
    alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
    events,
  });
  if (action === "agent" && nextSession(res, sessionId, origSessionId, binary) === "") {
    res.session_reset = true;
  }
  return res;
}

export async function persistDirectAgentRun(
  deps: Deps,
  user: UserRow,
  state: {
    convId: string;
    question: string;
    cwd?: string | null;
    model?: string | null;
    permissionMode?: string | null;
    switchedFromMode?: string | null;
    images?: string[] | null;
    persistedAttachments: ChatAttachment[] | null;
    action: "agent" | "shell";
    binary: string;
    deviceId: string;
    deviceName: string;
    taskId: string | null;
    sessionId: string | null;
    origSessionId: string | null;
    compactedFrom: string | null;
    userCreatedAt: string;
    startedAt: number;
    cancelled: boolean;
    streamError: string | null;
    streamedText: string;
    summaryTextFinal: string;
    resultDict: Record<string, unknown> | null;
    toolCallItem: Record<string, unknown>;
    extraToolCalls: Record<string, unknown>[];
    liveEvents: Record<string, unknown>[];
    thinkingBuf: string[];
    activeWorktree: { path?: string; branch?: string; repo?: string } | null;
    cleanSummary?: (text: string) => string;
    formatContinuedNote?: (from?: string | null, next?: string | null) => string;
  },
): Promise<{ assistantCreatedAt: string; durationMs: number }> {
  const { db, settings } = deps;
  const durationMs = Math.max(0, Date.now() - state.startedAt);
  const finalSid = nextSession(state.resultDict, state.sessionId, state.origSessionId, state.binary);
  if (finalSid) {
    await reconcileSession(db, state.convId, finalSid, state.binary).catch((diagErr) => {
      logServerDiagIfUnexpected("ask-stream.persist.L538", diagErr);
    });
  }

  const answer =
    state.summaryTextFinal ||
    (state.cancelled
      ? "⏹ 已停止"
      : formatSummaryText(
          state.resultDict,
          state.streamError,
          state.streamedText,
          state.action,
          state.binary,
          state.compactedFrom,
          finalSid,
          { cleanSummary: state.cleanSummary, formatContinuedNote: state.formatContinuedNote },
        ));

  const savedCall: Record<string, unknown> = sanitizeToolCallEntry({ ...state.toolCallItem });
  if (state.resultDict) {
    savedCall.result = state.resultDict;
    savedCall.status =
      state.resultDict.status === "succeeded" || state.resultDict.status === "still_running"
        ? "executed"
        : String(state.resultDict.status || "executed");
  } else if (state.cancelled) {
    savedCall.status = "failed";
    savedCall.result = {
      task_id: state.taskId,
      device_id: state.deviceId,
      device_name: state.deviceName,
      action: state.action,
      status: "cancelled",
      error: "已手动停止",
      events: state.liveEvents.slice(-MAX_TASK_EVENTS),
    };
  } else if (state.streamError) {
    savedCall.status = "failed";
    savedCall.result = {
      task_id: state.taskId,
      device_id: state.deviceId,
      device_name: state.deviceName,
      action: state.action,
      status: "failed",
      error: state.streamError,
      events: state.liveEvents.slice(-MAX_TASK_EVENTS),
    };
  } else {
    savedCall.status = "executed";
    savedCall.result = {
      task_id: state.taskId,
      device_id: state.deviceId,
      device_name: state.deviceName,
      action: state.action,
      status: "succeeded",
      stdout: answer,
      exit_code: 0,
      events: state.liveEvents.slice(-MAX_TASK_EVENTS),
    };
  }

  const fromBuf = state.thinkingBuf.join("").trim();
  const fromEvents = extractThinkingFromEvents((state.resultDict?.events as unknown[]) ?? state.liveEvents);
  const persistedThinking = (fromBuf.length >= fromEvents.length ? fromBuf : fromEvents) || null;

  const configPatch: Record<string, unknown> = {
    _rewound_at: null,
    ...(state.permissionMode ? { permission_mode: state.permissionMode } : {}),
    ...(state.activeWorktree?.path ? { worktree_path: state.activeWorktree.path } : {}),
    ...(state.activeWorktree?.branch ? { worktree_branch: state.activeWorktree.branch } : {}),
    ...(state.activeWorktree?.repo ? { worktree_repo: state.activeWorktree.repo } : {}),
  };

  const saved = await appendConversationTurns(db, state.convId, {
    settings,
    userId: user.id,
    question: state.question,
    answer,
    thinking: persistedThinking,
    toolCalls: [savedCall, ...state.extraToolCalls],
    images: state.images ?? null,
    attachments: state.persistedAttachments,
    userCreatedAt: state.userCreatedAt,
    startedAt: state.userCreatedAt,
    durationMs,
    taskId: state.taskId,
    agentSessionId: finalSid || null,
    forgetSession: finalSid === "",
    model: state.model ?? null,
    executionMode: state.action === "shell" ? "shell" : state.binary,
    switchedFromMode: state.switchedFromMode ?? null,
    configPatch,
    deviceId: state.deviceId,
    cwd: state.cwd ?? null,
  });

  return { assistantCreatedAt: saved.assistantCreatedAt, durationMs };
}

export const SSE_STREAM_HIGH_WATER_MARK = 32;

/**
 * Wraps an AskRun / RemoteRun async frame generator in a backpressure-aware WHATWG ReadableStream.
 * Links a stream-local AbortController to both `externalSignal` and `ReadableStream.cancel()` so
 * reader cancellation immediately aborts underlying Redis `XREAD BLOCK` / local waits instead of
 * pinning a blocking connection for 5-8s.
 */
export function createSseRunStream(
  run: { stream: (fromIndex?: number, signal?: AbortSignal) => AsyncGenerator<string, void, void> },
  fromIndex = 0,
  externalSignal?: AbortSignal,
  diagTag = "ask-stream.start",
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  let closed = false;
  let iter: AsyncGenerator<string, void, void> | null = null;

  const cleanupExternal = () => {
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };
  const onExternalAbort = () => {
    closed = true;
    if (!streamAbort.signal.aborted) streamAbort.abort(externalSignal?.reason);
    cleanupExternal();
    if (iter) {
      void iter.return(undefined).catch((err) => logServerDiagIfUnexpected(diagTag, err));
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      closed = true;
      streamAbort.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const closeSafe = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return;
    closed = true;
    cleanupExternal();
    try {
      controller.close();
    } catch (diagErr) {
      logServerDiagIfUnexpected(diagTag, diagErr, undefined, {
        extraExpectedCodes: ["ERR_INVALID_STATE"],
      });
    }
  };

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (closed || streamAbort.signal.aborted) {
          closeSafe(controller);
          return;
        }
        if (!iter) {
          iter = run.stream(fromIndex, streamAbort.signal);
        }
        try {
          const next = await iter.next();
          if (closed || streamAbort.signal.aborted || next.done) {
            closeSafe(controller);
            return;
          }
          controller.enqueue(encoder.encode(next.value));
        } catch (diagErr) {
          logServerDiagIfUnexpected(diagTag, diagErr, undefined, {
            extraExpectedCodes: ["ERR_INVALID_STATE"],
          });
          closeSafe(controller);
        }
      },
      cancel(reason) {
        closed = true;
        if (!streamAbort.signal.aborted) streamAbort.abort(reason);
        cleanupExternal();
        if (iter) {
          void iter.return(undefined).catch((err) => logServerDiagIfUnexpected(diagTag, err));
        }
      },
    },
    new CountQueuingStrategy({ highWaterMark: SSE_STREAM_HIGH_WATER_MARK }),
  );
}

export async function runResponse(
  deps: Deps,
  convId: string,
  user: UserRow,
  question: string,
  requestId: string | null | undefined,
  factory: RunStreamFactory,
  opts: {
    executionMode?: string | null;
    model?: string | null;
    deviceName?: string | null;
    title?: string | null;
    images?: string[] | null;
    attachments?: ChatAttachment[] | null;
    resume?: { kind: string; kwargs: Record<string, unknown>; checkpoint?: Record<string, unknown> } | null;
    signal?: AbortSignal;
    storeImagesTimeoutMs?: number;
  } = {},
): Promise<Response> {
  let images = opts.images ?? [];
  if (images.length) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      images = await Promise.race([
        storeImages(deps.settings, images),
        new Promise<string[]>((r) => {
          timer = setTimeout(() => r(images), opts.storeImagesTimeoutMs ?? 5000);
        }),
      ]);
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-stream.runResponse.L1485", diagErr);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  let run;
  try {
    run = await askRuns.start(deps, convId, user, question, factory, {
      requestId: requestId ?? null,
      executionMode: opts.executionMode,
      model: opts.model,
      deviceName: opts.deviceName,
      title: opts.title,
      images,
      attachments: opts.attachments ?? undefined,
      resume: opts.resume,
    });
  } catch (e) {
    if (e instanceof RunConflict) {
      throw new HttpError(409, "这个对话还有任务在运行，请等它结束或先停止");
    }
    throw e;
  }

  const body = createSseRunStream(run, 0, opts.signal, "ask-stream.start.L1517");

  return new Response(body, {
    status: 200,
    headers: {
      ...SSE_HEADERS,
      "X-Ask-Run-Id": run.runId,
      "X-Ask-Conversation-Id": convId,
    },
  });
}
