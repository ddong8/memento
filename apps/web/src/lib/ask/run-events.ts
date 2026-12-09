// A run's SSE stream (GET /api/ask/runs/:conv/stream, POST /api/ask): its frames, and how each event changes the
// reply being written (the last turn). Pure, so the page only decides what to show and what else to update.
import { mergeTaskEvent, type TaskEvent } from "@memento/core";

import type { ToolCallItem } from "@/components/ExecutionCard";

import type { Source, Turn } from "./turns";

export interface RunStreamEvent {
  type: string;
  id?: string;
  conversation_id?: string;
  execution_mode?: string;
  tool_call_id?: string;
  text?: string;
  sources?: Source[];
  message?: string;
  name?: string;
  args?: Record<string, unknown>;
  task_id?: string;
  device_id?: string;
  device_name?: string;
  action?: string;
  status?: string;
  stream?: "stdout" | "stderr";
  result?: ToolCallItem["result"];
  call?: ToolCallItem;
  event?: TaskEvent;
  user_created_at?: string;
  assistant_created_at?: string;
  duration_ms?: number;
  cached?: boolean;
  estimated_tokens?: number;
  raw_tokens?: number;
  budget_tokens?: number;
  total_turns?: number;
  active_turns?: number;
  compacted_turns?: number;
  has_checkpoint?: boolean;
  checkpoint_summary?: string;
  compact_recommended?: boolean;
  in_loop?: boolean;
  scope?: string;
  mode?: string;
  before_tokens?: number;
  after_tokens?: number;
  saved_tokens?: number;
  summary?: string;
}

/** One SSE frame ("id: 12\ndata: {...}"): its id (the resume cursor, null without one) and its event. */
export function parseRunFrame(frame: string): { id: number | null; evt: RunStreamEvent | null } {
  const lines = frame.split("\n");
  const idLine = lines.find((l) => l.startsWith("id: "));
  const parsedId = idLine ? Number(idLine.slice(4)) : NaN;
  const id = parsedId > 0 ? parsedId : null;
  const line = lines.find((l) => l.startsWith("data: "));
  if (!line) return { id, evt: null };
  try {
    const evt = JSON.parse(line.slice(6)) as RunStreamEvent;
    return { id, evt: evt && typeof evt === "object" && typeof evt.type === "string" ? evt : null };
  } catch {
    return { id, evt: null };
  }
}

/** Splits what has been read so far into whole frames and the incomplete rest. */
export function splitRunFrames(buffer: string): { frames: string[]; rest: string } {
  const frames = buffer.split("\n\n");
  const rest = frames.pop() ?? "";
  return { frames, rest };
}

const PLACEHOLDER_DEVICES = ["auto", "ask_only", "all"];

/** A device id or name an event names, unless it is a placeholder ("auto"...). */
export function concreteDeviceOf(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return PLACEHOLDER_DEVICES.includes(raw.toLowerCase()) ? null : raw;
}

const isFinished = (status: string | undefined) => status === "succeeded" || status === "failed" || status === "timeout";

/** The newest device call still going (no result or not finished), -1 when none. */
function lastOpenDeviceCall(calls: ToolCallItem[], deviceCallsOnly: boolean): number {
  for (let i = calls.length - 1; i >= 0; i--) {
    const c = calls[i]!;
    if (deviceCallsOnly && c.name !== "run_on_device") continue;
    if (!c.result || !isFinished(c.result.status)) return i;
  }
  return -1;
}

/** Live output kept to its last 250k characters: a chatty build log must not grow the page without bound. */
export const MAX_STREAM_CHARS = 250_000;

/** A new tool call (once per id). */
export function withToolCall(turn: Turn, evt: RunStreamEvent, now = Date.now()): Turn {
  const callObj: Partial<ToolCallItem> = evt.call || {};
  const calls = [...(turn.toolCalls || [])];
  const callId = evt.id || evt.tool_call_id || callObj.id || `call_${now}`;
  if (!calls.some((c) => c.id === callId)) {
    calls.push({
      id: callId,
      name: evt.name || callObj.name || "",
      args: evt.args || callObj.args || {},
      device_name: evt.device_name || callObj.device_name,
    });
  }
  return { ...turn, toolCalls: calls };
}

/** A device task's status (queued, running...): onto its call, found by task, call id, device, or the last open one. */
export function withTaskProgress(turn: Turn, evt: RunStreamEvent): Turn {
  const calls = [...(turn.toolCalls || [])];
  let idx = -1;
  if (evt.task_id) idx = calls.findIndex((c) => c.result?.task_id === evt.task_id);
  if (idx === -1 && evt.tool_call_id) idx = calls.findIndex((c) => c.id === evt.tool_call_id);
  if (idx === -1 && evt.device_name) {
    idx = calls.findIndex(
      (c) =>
        (c.device_name === evt.device_name || c.args?.device_id === evt.device_id) &&
        (!c.result || !c.result.status || c.result.status === "queued" || c.result.status === "running"),
    );
  }
  if (idx === -1) idx = lastOpenDeviceCall(calls, true);
  if (idx >= 0) {
    calls[idx] = {
      ...calls[idx]!,
      device_name: evt.device_name || calls[idx]!.device_name,
      result: {
        ...(calls[idx]!.result || {}),
        task_id: evt.task_id,
        device_id: evt.device_id,
        device_name: evt.device_name || calls[idx]!.device_name,
        action: evt.action || (calls[idx]!.args?.action as string),
        status: evt.status,
      },
    };
  }
  return { ...turn, toolCalls: calls };
}

/** Live stdout / stderr of a device task, appended to its call. */
export function withTaskChunk(turn: Turn, evt: RunStreamEvent): Turn {
  const calls = [...(turn.toolCalls || [])];
  let idx = -1;
  if (evt.task_id) idx = calls.findIndex((c) => c.result?.task_id === evt.task_id);
  if (idx === -1 && evt.tool_call_id) idx = calls.findIndex((c) => c.id === evt.tool_call_id);
  if (idx === -1 && evt.device_name) {
    idx = calls.findIndex(
      (c) => (c.device_name === evt.device_name || c.args?.device_id === evt.device_id) && (!c.result || !isFinished(c.result.status)),
    );
  }
  if (idx === -1) idx = lastOpenDeviceCall(calls, true);
  if (idx >= 0) {
    const target = calls[idx]!;
    const prevRes = target.result || {};
    const chunkText = evt.text || "";
    const field = evt.stream === "stderr" ? "stderr" : "stdout";
    const combined = (prevRes[field] || "") + chunkText;
    calls[idx] = {
      ...target,
      result: {
        ...prevRes,
        task_id: evt.task_id || prevRes.task_id,
        status: "running",
        [field]: combined.length > MAX_STREAM_CHARS ? combined.slice(-MAX_STREAM_CHARS) : combined,
      },
    };
  }
  return { ...turn, toolCalls: calls };
}

/**
 * The stdout to keep when a task's final result arrives: the final one, unless the live stream showed more (a
 * result that only carries the tail): then the live output, or both when neither contains the other.
 */
export function mergeFinalStdout(liveStdout: string | undefined, finalStdout: string | undefined): string | undefined {
  if (!liveStdout || !liveStdout.trim()) return finalStdout;
  if (!finalStdout || !finalStdout.trim()) return liveStdout;
  if (liveStdout.length > finalStdout.length && !finalStdout.includes(liveStdout.trim())) {
    return liveStdout.includes(finalStdout.trim()) ? liveStdout : `${liveStdout}\n\n${finalStdout}`;
  }
  return finalStdout;
}

/** A tool's final result, onto its call (or the last open one, or the last call); keeps the live event log and output. */
export function withToolResult(turn: Turn, evt: RunStreamEvent): Turn {
  const calls = [...(turn.toolCalls || [])];
  const res = evt.result;
  let idx = -1;
  if (res?.task_id) idx = calls.findIndex((c) => c.result?.task_id === res.task_id);
  if (idx === -1 && evt.tool_call_id) idx = calls.findIndex((c) => c.id === evt.tool_call_id);
  if (idx === -1 && res?.device_name) {
    idx = calls.findIndex(
      (c) =>
        (c.device_name === res.device_name || c.args?.device_id === res.device_id) &&
        (!c.result || !c.result.status || c.result.status === "queued" || c.result.status === "running"),
    );
  }
  if (idx === -1) idx = lastOpenDeviceCall(calls, false);
  if (idx >= 0) {
    // The final result carries the whole event log; keep the live one if it doesn't.
    const events = res?.events ?? calls[idx]!.result?.events;
    const finalStdout = mergeFinalStdout(calls[idx]!.result?.stdout, res?.stdout);
    calls[idx] = {
      ...calls[idx]!,
      result: res && {
        ...res,
        ...(finalStdout !== undefined ? { stdout: finalStdout } : {}),
        ...(events ? { events } : {}),
      },
    };
  } else if (calls.length > 0) {
    const lastIdx = calls.length - 1;
    const finalStdout = mergeFinalStdout(calls[lastIdx]!.result?.stdout, res?.stdout);
    calls[lastIdx] = {
      ...calls[lastIdx]!,
      result: res && {
        ...res,
        ...(finalStdout !== undefined ? { stdout: finalStdout } : {}),
      },
    };
  }
  return { ...turn, toolCalls: calls };
}

/** One agent event (tool use, thinking, background tasks...) of a device task: into its call's log; thinking text also to the reply's. */
export function withTaskEvent(turn: Turn, evt: RunStreamEvent & { event: TaskEvent }): Turn {
  const event = evt.event;
  const calls = [...(turn.toolCalls || [])];
  let idx = evt.task_id ? calls.findIndex((c) => c.result?.task_id === evt.task_id) : -1;
  if (idx === -1 && evt.tool_call_id) idx = calls.findIndex((c) => c.id === evt.tool_call_id);
  if (idx >= 0) {
    const prev = calls[idx]!.result || {};
    calls[idx] = {
      ...calls[idx]!,
      result: { ...prev, task_id: prev.task_id || evt.task_id, events: mergeTaskEvent(prev.events ?? [], event) },
    };
  }
  let nextThinking = turn.thinking;
  if (event.kind === "thinking" && event.text && !(turn.thinking || "").endsWith(event.text)) {
    nextThinking =
      (turn.thinking || "") + (turn.thinking && !turn.thinking.endsWith("\n") && !event.text.startsWith("\n") ? "\n" : "") + event.text;
  }
  return { ...turn, toolCalls: calls, thinking: nextThinking };
}
