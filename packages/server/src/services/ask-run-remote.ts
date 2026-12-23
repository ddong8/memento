// Shared constants, types, pure handover helpers, Redis mirror/replay/handover utilities, and RemoteRun
// extracted from ask-runs.ts so rolling handover and cross-replica streaming stay modular and testable.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { deviceTasks } from "../db/pulled/schema";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { popFollowups } from "./ask-followups";
import { recordStoppedOrphans } from "./ask-store";
import type { ChatAttachment } from "./chat-attachments";
import { cluster, PREFIX } from "./cluster";
import { metrics } from "./metrics";
import { normalizeLiveActivityEngine, notifyUser, pushLiveActivityEvent, sanitizeLiveActivityStep } from "./notify";
import { publishEvent } from "./sse";
import { wsManager } from "./ws-manager";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export const MAX_FRAMES = 4000;
export const RETENTION_MS = 10 * 60 * 1000;
export const MIRROR_TTL_S = 1800;
export const RETAIN_AFTER_DONE_S = 600;
export const HANDOVER_TTL_S = 900;
/** How often each replica looks for runs handed over that nobody took (a missed announcement) */
export const ADOPT_SWEEP_MS = 15_000;
/** Match Python's KEEPALIVE_SECONDS (8 s) so the web 15 s / 16 s silent-socket watchdog never trips on healthy quiet runs. */
export const IDLE_HEARTBEAT_MS = 8_000;
/** Renew K_CUR / K_USER / K_REQ at least this often while frames flow (and on every stall check) so >30 min runs never lose cross-replica lookup. */
export const INDEX_REFRESH_MS = 30_000;
/** Wait window for same-generation sibling pods so newer ReplicaSet pods win the adopt lock at 0 ms (single hop). */
export const SIBLING_ADOPT_DEFER_MS = 600;
export const LOST_MESSAGE = "运行这次回答的服务实例已退出，回答中断；设备上的任务完成后结果会自动保存到对话";
export const HANDING_OVER_STEP = "服务更新中，正在交给新的服务副本继续…";

/** Cluster claim, one per conversation: `<replica>/<run id>` of the run going on it (ask_runs.py CLAIM). */
export const CLAIM_PREFIX = "askrun:";

export const K_CUR = `${PREFIX}askrun-cur:`;
export const K_META = `${PREFIX}askrun-meta:`;
export const K_FRAMES = `${PREFIX}askrun-frames:`;
export const K_USER = `${PREFIX}askrun-user:`;
export const K_REQ = `${PREFIX}askrun-req:`;
export const K_HANDOVER = `${PREFIX}askrun-handover:`;
export const K_HANDOVERS = `${PREFIX}askrun-handovers`;
export const CH_HANDOVER = `${PREFIX}askrun-handover`;

const ACTIVE_TASK_STATUSES = ["queued", "running", "still_running", "pending", "dispatched"];

export type RunStreamFactory = (deps: Deps, user: UserRow, signal: AbortSignal) => AsyncGenerator<string, void, void>;
export type RunResumer = (kwargs: Record<string, unknown>, checkpoint: Record<string, unknown>) => RunStreamFactory;
export type RemoteRunState = "running" | "handing_over" | "lost";

export interface AskRunResumeSpec {
  kind: string;
  kwargs: Record<string, unknown>;
  checkpoint?: Record<string, unknown>;
}

export interface RunSummary {
  conversation_id: string;
  title: string;
  question: string;
  images: string[];
  attachments?: ChatAttachment[];
  execution_mode: string | null;
  model: string | null;
  device_name: string | null;
  started_at: number;
  finished_at: number | null;
  elapsed_seconds: number;
  done: boolean;
  cancelled: boolean;
  failed: boolean;
  current_step: string;
  step_type: string;
  tool_name: string | null;
  step_count: number;
  events: number;
}

export interface AskRunInit {
  runId?: string;
  conversationId: string;
  userId: string;
  requestId?: string | null;
  question: string;
  title?: string | null;
  executionMode?: string | null;
  model?: string | null;
  deviceName?: string | null;
  images?: string[];
  attachments?: ChatAttachment[];
  startedAt?: number;
  stepCount?: number;
  currentStep?: string;
  stepType?: string;
  lastToolName?: string | null;
  frameOffset?: number;
  anchorToolCallFrame?: string | null;
  resume?: AskRunResumeSpec | null;
}

export interface AskRunStartOpts {
  requestId?: string | null;
  executionMode?: string | null;
  model?: string | null;
  deviceName?: string | null;
  title?: string | null;
  images?: string[];
  attachments?: ChatAttachment[];
  resume?: AskRunResumeSpec | null;
}

export interface HandoverPayload {
  run_id: string;
  conversation_id: string;
  user_id: string;
  request_id?: string | null;
  question: string;
  title?: string | null;
  execution_mode?: string | null;
  model?: string | null;
  device_name?: string | null;
  images?: string[];
  attachments?: ChatAttachment[];
  started_at?: number;
  step_count?: number;
  current_step?: string;
  step_type?: string;
  last_tool_name?: string | null;
  frame_offset?: number;
  source_build_sha?: string;
  source_started_at?: number;
  kind: string;
  kwargs: Record<string, unknown>;
  checkpoint?: Record<string, unknown>;
}

export interface SiblingAdoptCheck {
  myBuildSha: string;
  myStartedAt: number;
  sourceBuildSha?: string | null;
  sourceStartedAt?: number | null;
}

export interface ReconstructedHandoverState {
  streamedText: string;
  thinking: string[];
  liveEvents: Record<string, unknown>[];
}

export function nowSec(): number {
  return Date.now() / 1000;
}

export function parseSseData(frame: string): Record<string, unknown> | null {
  const m = /^data:\s*(.+)$/m.exec(frame);
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]!.trim());
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A keep-alive frame of a run's stream: an SSE comment or a {"type":"ping"} event. */
export function isPingFrame(frame: string): boolean {
  if (frame.startsWith(":")) return true;
  if (!frame.includes('"ping"')) return false;
  const ev = parseSseData(frame);
  return Boolean(ev && ev.type === "ping");
}

/** Strips any leading `id: N\n` SSE cursor line so synthetic anchor frames never perturb resume cursors. */
export function stripFrameIdPrefix(frame: string): string {
  return frame.replace(/^id:\s*\d+\r?\n/, "");
}

export function isToolCallFrame(frame: string): boolean {
  if (!frame.includes('"tool_call"')) return false;
  return parseSseData(frame)?.type === "tool_call";
}

const ANCHOR_REQUIRED_TYPES = new Set(["task_progress", "task_chunk", "task_event", "tool_result", "task_alert"]);

export function needsAnchorBeforeFrame(frame: string): boolean {
  const ev = parseSseData(frame);
  return Boolean(ev && typeof ev.type === "string" && ANCHOR_REQUIRED_TYPES.has(ev.type));
}

/**
 * Tracks whether a `fromIndex === 0` stream replay missed the initial `tool_call` frame (due to `MAX_FRAMES`
 * eviction or handover resume) and returns the pure anchor `tool_call` frame once, right before dependent events.
 */
export function createReplayAnchorTracker(
  fromIndex: number,
  anchorFrame: string | null | undefined,
): (frameSeq: number, rawFrame: string) => string | null {
  let pending = fromIndex === 0 && anchorFrame ? stripFrameIdPrefix(anchorFrame) : null;
  let checkedFirst = false;
  return (frameSeq: number, rawFrame: string): string | null => {
    if (!pending) return null;
    if (isToolCallFrame(rawFrame)) {
      pending = null;
      return null;
    }
    const truncatedAtStart = !checkedFirst && Number.isFinite(frameSeq) && frameSeq > 1;
    checkedFirst = true;
    if (truncatedAtStart || needsAnchorBeforeFrame(rawFrame)) {
      const out = pending;
      pending = null;
      return out;
    }
    return null;
  };
}

/** Rebuilds a pure `tool_call` SSE frame from run checkpoint metadata when frame #2 was evicted or handed over. */
export function buildAnchorToolCallFrame(checkpoint: Record<string, unknown> | null | undefined): string | null {
  if (!checkpoint || typeof checkpoint !== "object") return null;
  const call = checkpoint.call;
  if (!call || typeof call !== "object" || Array.isArray(call)) return null;
  const c = call as Record<string, unknown>;
  const callId =
    (typeof c.id === "string" && c.id) ||
    (typeof c.tool_call_id === "string" && c.tool_call_id) ||
    (typeof checkpoint.call_id === "string" && checkpoint.call_id) ||
    "";
  const name = typeof c.name === "string" && c.name ? c.name : "";
  if (!callId || !name) return null;
  return `data: ${JSON.stringify({
    type: "tool_call",
    id: callId,
    tool_call_id: callId,
    name,
    args: c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : {},
    ...(typeof c.device_name === "string" && c.device_name ? { device_name: c.device_name } : {}),
    call: c,
  })}\n\n`;
}

/**
 * Returns true when this replica looks like a same-generation sibling pod in the old ReplicaSet,
 * so it should briefly defer handover adoption and let any newer pod win the adopt lock in a single hop.
 */
export function shouldDeferSiblingAdopt(opts: SiblingAdoptCheck): boolean {
  const srcSha = typeof opts.sourceBuildSha === "string" ? opts.sourceBuildSha.trim() : "";
  if (!srcSha) return false;
  if (opts.myBuildSha.trim() !== srcSha) return false;
  if (typeof opts.sourceStartedAt !== "number" || !Number.isFinite(opts.sourceStartedAt)) return false;
  return opts.myStartedAt <= opts.sourceStartedAt + 10_000;
}

function sliceUtf8Bytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(str.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo--;
  }
  return str.slice(0, lo);
}

/**
 * Reconstruct pre-handover streamedText, thinking chunks, and merged liveEvents from Redis stream frames
 * so adopted runs preserve partial output/thinking/tool events even if the task later times out or fails abnormally.
 */
export function reconstructHandoverState(
  entries: [string, string[]][],
  taskId?: string | null,
  maxEvents = 500,
  maxTextBytes = 2 * 1024 * 1024,
): ReconstructedHandoverState {
  const textParts: string[] = [];
  let textBytes = 0;
  const thinking: string[] = [];
  let thinkingBytes = 0;
  const liveEvents: Record<string, unknown>[] = [];
  const capEvents = Math.max(0, Math.floor(maxEvents));
  const capBytes = Math.max(0, Math.floor(maxTextBytes));
  const targetTaskId = typeof taskId === "string" && taskId.trim() ? taskId.trim() : null;

  for (const [, kv] of entries) {
    if (!Array.isArray(kv)) continue;
    for (let i = 0; i < kv.length; i += 2) {
      if (kv[i] !== "f" || !kv[i + 1]) continue;
      const ev = parseSseData(kv[i + 1]!);
      if (!ev) continue;
      const evType = String(ev.type ?? "");
      if (targetTaskId) {
        if (ev.task_id !== undefined && ev.task_id !== null && String(ev.task_id) !== targetTaskId) {
          continue;
        }
        if (evType === "task_chunk" && ev.task_id === null) {
          continue;
        }
      }

      if (evType === "task_chunk") {
        if (ev.stream === "stderr") continue;
        const text = typeof ev.text === "string" ? ev.text : "";
        if (!text || textBytes >= capBytes) continue;
        const remaining = capBytes - textBytes;
        const chunkBytes = Buffer.byteLength(text, "utf8");
        if (chunkBytes <= remaining) {
          textParts.push(text);
          textBytes += chunkBytes;
        } else {
          const clipped = sliceUtf8Bytes(text, remaining);
          if (clipped) {
            textParts.push(clipped);
            textBytes += Buffer.byteLength(clipped, "utf8");
          }
        }
      } else if (evType === "thinking") {
        const text = typeof ev.text === "string" ? ev.text : "";
        if (!text || thinkingBytes >= capBytes) continue;
        const remaining = capBytes - thinkingBytes;
        const chunkBytes = Buffer.byteLength(text, "utf8");
        if (chunkBytes <= remaining) {
          thinking.push(text);
          thinkingBytes += chunkBytes;
        } else {
          const clipped = sliceUtf8Bytes(text, remaining);
          if (clipped) {
            thinking.push(clipped);
            thinkingBytes += Buffer.byteLength(clipped, "utf8");
          }
        }
      } else if (evType === "task_event" && ev.event && typeof ev.event === "object" && !Array.isArray(ev.event)) {
        if (capEvents === 0) continue;
        const inner = { ...(ev.event as Record<string, unknown>) };
        if (inner.kind === "tool" && typeof inner.id === "string" && inner.id) {
          let merged = false;
          for (let j = liveEvents.length - 1; j >= 0; j--) {
            if (liveEvents[j]?.kind === "tool" && liveEvents[j]?.id === inner.id) {
              liveEvents[j] = { ...liveEvents[j], ...inner };
              merged = true;
              break;
            }
          }
          if (!merged) liveEvents.push(inner);
        } else if (inner.kind === "thinking" && inner.id == null && typeof inner.text === "string" && inner.text) {
          const prev = liveEvents[liveEvents.length - 1];
          if (prev && prev.kind === "thinking" && prev.id == null && prev.subagent_id === inner.subagent_id && typeof prev.text === "string") {
            liveEvents[liveEvents.length - 1] = { ...prev, text: prev.text + inner.text };
          } else {
            liveEvents.push(inner);
          }
        } else {
          liveEvents.push(inner);
        }
        if (liveEvents.length > capEvents) {
          liveEvents.splice(0, liveEvents.length - capEvents);
        }
      }
    }
  }

  return {
    streamedText: textParts.join(""),
    thinking,
    liveEvents,
  };
}

export function publishRunSummary(userId: string, s: RunSummary): void {
  publishEvent(
    "ask_run",
    {
      conversation_id: s.conversation_id,
      done: s.done,
      failed: s.failed,
      cancelled: s.cancelled,
      title: s.title,
      device_name: s.device_name,
      execution_mode: s.execution_mode,
      started_at: s.started_at,
      finished_at: s.finished_at,
    },
    userId,
  );
}

export function publishStepSummary(userId: string, s: RunSummary): void {
  publishEvent(
    "ask_run_step",
    {
      conversation_id: s.conversation_id,
      current_step: s.current_step,
      step_type: s.step_type,
      tool_name: s.tool_name,
      step_count: s.step_count,
    },
    userId,
  );
}

export interface FrameInspectTarget {
  title: string;
  checkpoint: Record<string, unknown>;
  stepType: string;
  currentStep: string;
  stepCount: number;
  lastToolName: string | null;
}

export interface FrameInspectResult {
  liveActivityStatus: string | null;
  liveActivityForce: boolean;
  isContentChunk: boolean;
}

export function inspectRunFrame(target: FrameInspectTarget, frame: string): FrameInspectResult {
  const ev = parseSseData(frame);
  if (!ev) return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: false };
  const t = String(ev.type ?? "");
  if (t === "conversation_id" && typeof ev.title === "string" && ev.title) {
    target.title = ev.title;
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: false };
  }
  if (t === "checkpoint" && ev.data && typeof ev.data === "object") {
    target.checkpoint = { ...target.checkpoint, ...(ev.data as Record<string, unknown>) };
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: false };
  }
  if (t === "task_started" || t === "device_task" || t === "task_progress") {
    if (typeof ev.task_id === "string" && ev.task_id) target.checkpoint.task_id = ev.task_id;
    if (typeof ev.session_id === "string" && ev.session_id) target.checkpoint.session_id = ev.session_id;
    if (t === "task_progress" && typeof ev.status === "string" && ev.status) {
      target.stepType = "executing";
      target.currentStep = ev.status === "running" ? "正在设备上执行..." : ev.status.slice(0, 60);
    }
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: false };
  }
  if (t === "task_event" && ev.event && typeof ev.event === "object") {
    const inner = ev.event as Record<string, unknown>;
    const kind = String(inner.kind ?? "");
    if (kind === "session" && typeof inner.session_id === "string" && inner.session_id) {
      target.checkpoint.session_id = inner.session_id;
    } else if (kind === "background" && Array.isArray(inner.tasks)) {
      const tasks = (inner.tasks as unknown[]).filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object");
      if (tasks.length) {
        let desc = String(tasks[0]!.description || tasks[0]!.id || "").replace(/\n/g, " ").trim();
        if (desc.length > 30) desc = `${desc.slice(0, 27)}...`;
        target.stepType = "background";
        target.lastToolName = "background";
        target.currentStep = sanitizeLiveActivityStep(
          desc ? `后台运行中（${tasks.length}个）: ${desc}` : `后台任务运行中（${tasks.length} 个）`,
          "background",
          "update",
        );
      } else {
        target.stepType = "thinking";
        target.lastToolName = null;
        target.currentStep = "后台结果已返回，继续推理中...";
      }
      return {
        liveActivityStatus: target.stepType === "background" ? "background" : "thinking",
        liveActivityForce: true,
        isContentChunk: false,
      };
    } else if (kind === "thinking") {
      target.stepType = "thinking";
      target.currentStep = "正在深度思考与推演...";
    } else if (kind === "tool") {
      target.stepCount++;
      target.stepType = "tool";
      const toolName = String(inner.name || target.lastToolName || "tool");
      target.lastToolName = toolName;
      if (inner.subagent_id) {
        const worker = String(inner.subagent_name || "子任务").slice(0, 24);
        target.stepType = "background";
        target.currentStep = sanitizeLiveActivityStep(`后台运行中 · ${worker} · ${toolName}`, "background", "update");
        return { liveActivityStatus: "background", liveActivityForce: false, isContentChunk: false };
      }
      const detail = typeof inner.detail === "string" ? inner.detail.replace(/\s+/g, " ").trim().slice(0, 40) : "";
      target.currentStep = detail ? `${toolName}: ${detail}` : `调用工具: ${toolName}`;
      return { liveActivityStatus: "running", liveActivityForce: false, isContentChunk: false };
    }
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: false };
  }
  if (t === "tool_start" || t === "tool_call" || t === "step") {
    target.stepCount++;
    target.stepType = "tool";
    target.lastToolName = String(ev.tool || ev.name || target.lastToolName || "");
    target.currentStep = String(ev.summary || (ev.name === "run_on_device" ? "正在设备上执行智能体任务..." : ev.tool || ev.name) || "正在执行步骤");
    return { liveActivityStatus: "running", liveActivityForce: false, isContentChunk: false };
  }
  if (t === "thinking") {
    target.stepType = "thinking";
    target.currentStep = "正在深度思考与推演...";
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: true };
  }
  if (t === "delta") {
    target.stepType = "generating";
    target.currentStep = "正在生成回复...";
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: true };
  }
  if (t === "task_chunk") {
    const isContent = ev.stream !== "stderr" && typeof ev.text === "string" && ev.text.length > 0;
    return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: isContent };
  }
  if (t === "error") {
    target.stepType = "error";
    target.currentStep = `发生错误: ${String(ev.message || "出错了").slice(0, 40)}`;
  } else if (t === "done") {
    target.stepType = "done";
    target.currentStep = "任务完成";
  }
  return { liveActivityStatus: null, liveActivityForce: false, isContentChunk: false };
}

export function mirrorRunMeta(args: {
  runId: string;
  conversationId: string;
  userId: string;
  requestId: string | null;
  startedAt: number;
  lastActiveAt: number;
  status: "running" | "done" | "error" | "cancelled" | "handed_over";
  done: boolean;
  summaryJson: string;
  isCurrentLocal: boolean;
  refreshFramesTtl?: boolean;
  anchorToolCall?: string | null;
}): void {
  const ttl = args.done ? RETAIN_AFTER_DONE_S : MIRROR_TTL_S;
  cluster.write(
    async (r) => {
      const pipe = r.pipeline();
      pipe.hset(K_META + args.runId, {
        conv: args.conversationId,
        user_id: args.userId,
        pod: cluster.podId,
        request_id: args.requestId || "",
        active_at: String(args.lastActiveAt),
        summary: args.summaryJson,
        ...(args.anchorToolCall ? { anchor_tool_call: args.anchorToolCall } : {}),
      });
      pipe.expire(K_META + args.runId, ttl);
      if (args.refreshFramesTtl) pipe.expire(K_FRAMES + args.runId, MIRROR_TTL_S);
      pipe.zadd(K_USER + args.userId, String(args.startedAt), args.runId);
      pipe.expire(K_USER + args.userId, MIRROR_TTL_S);
      if (args.status === "running") {
        if (args.isCurrentLocal) pipe.set(K_CUR + args.conversationId, args.runId, "EX", MIRROR_TTL_S);
        if (args.requestId) pipe.set(`${K_REQ}${args.userId}:${args.requestId}`, args.runId, "EX", MIRROR_TTL_S);
      } else if (args.status !== "handed_over" && args.isCurrentLocal) {
        pipe.set(K_CUR + args.conversationId, args.runId, "EX", RETAIN_AFTER_DONE_S);
      }
      await pipe.exec();
    },
    { priority: args.done || args.status !== "running" ? "high" : "normal" },
  );
}

export function mirrorRunFrame(args: {
  runId: string;
  conversationId: string;
  userId: string;
  requestId: string | null;
  startedAt: number;
  lastActiveAt: number;
  seq: number;
  frame: string;
  summaryJson: string | null;
  shouldRefreshIndex: boolean;
  isCurrentLocal: boolean;
  anchorToolCall?: string | null;
}): void {
  cluster.write(async (r) => {
    const pipe = r.pipeline();
    pipe.xadd(K_FRAMES + args.runId, "MAXLEN", "~", String(MAX_FRAMES), `0-${args.seq}`, "f", args.frame);
    if (args.summaryJson !== null || args.anchorToolCall) {
      pipe.hset(K_META + args.runId, {
        pod: cluster.podId,
        ...(args.summaryJson !== null ? { summary: args.summaryJson } : {}),
        active_at: String(args.lastActiveAt),
        ...(args.anchorToolCall ? { anchor_tool_call: args.anchorToolCall } : {}),
      });
      pipe.expire(K_META + args.runId, MIRROR_TTL_S);
      pipe.expire(K_FRAMES + args.runId, MIRROR_TTL_S);
    }
    if (args.shouldRefreshIndex) {
      if (args.isCurrentLocal) pipe.set(K_CUR + args.conversationId, args.runId, "EX", MIRROR_TTL_S);
      pipe.zadd(K_USER + args.userId, String(args.startedAt), args.runId);
      pipe.expire(K_USER + args.userId, MIRROR_TTL_S);
      if (args.requestId) pipe.set(`${K_REQ}${args.userId}:${args.requestId}`, args.runId, "EX", MIRROR_TTL_S);
    }
    await pipe.exec();
  });
}

export function mirrorRunEnd(runId: string): void {
  cluster.write(
    async (r) => {
      const pipe = r.pipeline();
      pipe.xadd(K_FRAMES + runId, "*", "end", "1");
      pipe.expire(K_FRAMES + runId, RETAIN_AFTER_DONE_S);
      await pipe.exec();
    },
    { priority: "high" },
  );
}

export async function* replayFramesFromRedis(
  runId: string,
  fromSeq: number,
  frameBase: number,
  signal?: AbortSignal,
): AsyncGenerator<{ seq: number; frame: string }, void, void> {
  if (fromSeq >= frameBase || !cluster.redis) return;
  try {
    const entries = (await cluster.redis.xrange(K_FRAMES + runId, `0-${fromSeq + 1}`, `0-${frameBase}`)) as
      | [string, string[]][]
      | null;
    if (!entries) return;
    let seq = fromSeq;
    for (const [id, kv] of entries) {
      if (signal?.aborted) return;
      const parsed = /^0-(\d+)$/.exec(id);
      const entrySeq = parsed ? Number(parsed[1]) : seq + 1;
      for (let i = 0; i < kv.length; i += 2) {
        if (kv[i] === "f" && kv[i + 1]) {
          const raw = kv[i + 1]!;
          seq = Math.max(seq, entrySeq);
          yield { seq, frame: raw.startsWith("id: ") ? raw : `id: ${entrySeq}\n${raw}` };
        }
      }
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-run-remote.replayFramesFromRedis.L624", diagErr);
  }
}

export function notifyRunEnded(
  deps: Deps,
  run: {
    userId: string;
    conversationId: string;
    status: "done" | "cancelled" | "error";
    stepCount: number;
    lastToolName: string | null;
    startedAt: number;
    finishedAt: number;
    title: string;
    question: string;
    executionMode: string | null;
    model: string | null;
    deviceName: string | null;
  },
  onDoneFollowups: () => void,
): void {
  // R-ISLAND-CLEANUP: always end Live Activity when run finishes/errors/cancels
  const laStatus = run.status === "done" ? "done" : run.status === "cancelled" ? "cancelled" : "error";
  const laStep = run.status === "done" ? "已完成" : run.status === "cancelled" ? "已停止" : "执行异常";
  void pushLiveActivityEvent(deps, run.userId, run.conversationId, "end", {
    status: laStatus,
    currentStep: laStep,
    stepCount: run.stepCount,
    toolName: run.lastToolName || null,
    elapsedSeconds: Math.max(0, Math.round(run.finishedAt - run.startedAt)),
    title: run.title || run.question.slice(0, 40),
    engine: normalizeLiveActivityEngine(run.executionMode, run.model),
    model: run.model,
    deviceName: run.deviceName || "云端",
    startedAtEpoch: run.startedAt,
  });
  if (run.status === "done" && run.finishedAt - run.startedAt >= 20) {
    void notifyUser(
      deps,
      run.userId,
      "task_done",
      `${run.executionMode || "AI"} 回复完成`,
      `${run.title || run.question.slice(0, 40)}`,
      { url: `/ask?conversation=${run.conversationId}` },
    );
  }
  if (run.status === "done") onDoneFollowups();
  else if (run.status === "cancelled") void popFollowups(run.userId, run.conversationId);
}

export async function cancelDeviceTasksInDb(deps: Deps, convId: string, userId: string): Promise<string[]> {
  const { db } = deps;
  const activeRows = await db
    .select()
    .from(deviceTasks)
    .where(
      and(
        eq(deviceTasks.userId, userId),
        sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`,
        inArray(deviceTasks.status, ACTIVE_TASK_STATUSES),
        isNull(deviceTasks.finishedAt),
      ),
    )
    .orderBy(desc(deviceTasks.createdAt))
    .limit(10);

  const cancelledIds: string[] = [];
  const nowIso = new Date().toISOString();
  for (const task of activeRows) {
    if (task.finishedAt) continue;
    await db
      .update(deviceTasks)
      .set({ status: "cancelled", error: "Cancelled by user", finishedAt: nowIso })
      .where(and(eq(deviceTasks.id, task.id), isNull(deviceTasks.finishedAt)));
    cancelledIds.push(task.id);
    const sent = await wsManager.sendCancel(task.deviceId, task.id);
    if (!sent) wsManager.cancelWhenBack(task.deviceId, task.id);
  }
  if (cancelledIds.length) {
    await recordStoppedOrphans(db, convId, cancelledIds).catch((diagErr) => { logServerDiagIfUnexpected("ask-run-remote.cancelDeviceTasksInDb.L703", diagErr); });
  }
  return cancelledIds;
}

export async function cancelRemoteRunInRedis(r: Redis, remote: RemoteRun, userId: string): Promise<boolean> {
  if (remote.done || !remote.podId || remote.podId === cluster.podId) return false;
  try {
    const res = await cluster.call(
      remote.podId,
      "askrun.cancel",
      { conv: remote.conversationId, conversation_id: remote.conversationId, run_id: remote.runId, user_id: userId },
      5000,
    );
    return typeof res === "boolean" ? res : Boolean((res as { cancelled?: boolean } | null)?.cancelled);
  } catch {
    const sum = remote.summary();
    sum.done = true;
    sum.cancelled = true;
    sum.current_step = "已停止";
    sum.step_type = "cancelled";
    sum.finished_at = nowSec();
    await r.hset(K_META + remote.runId, { summary: JSON.stringify(sum) });
    await r.expire(K_META + remote.runId, RETAIN_AFTER_DONE_S);
    await r.xadd(K_FRAMES + remote.runId, "*", "end", "1");
    return true;
  }
}

export function buildHandoverPayload(
  run: {
    runId: string;
    conversationId: string;
    userId: string;
    requestId: string | null;
    question: string;
    title: string;
    executionMode: string | null;
    model: string | null;
    deviceName: string | null;
    images: string[];
    attachments: ChatAttachment[];
    startedAt: number;
    currentStepCount: number;
    currentStep: string;
    stepType: string;
    currentToolName: string | null;
    nextFrameSeq: number;
    checkpoint: Record<string, unknown>;
  },
  resumeSpec: AskRunResumeSpec,
  sourceBuildSha: string,
  sourceStartedAt: number,
): HandoverPayload {
  return {
    run_id: run.runId,
    conversation_id: run.conversationId,
    user_id: run.userId,
    request_id: run.requestId,
    question: run.question,
    title: run.title,
    execution_mode: run.executionMode,
    model: run.model,
    device_name: run.deviceName,
    images: run.images,
    ...(run.attachments.length ? { attachments: run.attachments } : {}),
    started_at: run.startedAt,
    step_count: run.currentStepCount,
    current_step: run.currentStep,
    step_type: run.stepType,
    last_tool_name: run.currentToolName,
    frame_offset: run.nextFrameSeq,
    source_build_sha: sourceBuildSha,
    source_started_at: sourceStartedAt,
    kind: resumeSpec.kind,
    kwargs: resumeSpec.kwargs,
    checkpoint: run.checkpoint,
  };
}

export function buildAdoptedRunInit(
  h: HandoverPayload,
  prevSummary: Partial<RunSummary> | null,
  frameOffset: number,
  mergedCheckpoint: Record<string, unknown>,
  anchorToolCallFrame?: string | null,
): AskRunInit {
  return {
    runId: h.run_id,
    conversationId: h.conversation_id,
    userId: h.user_id,
    requestId: h.request_id,
    question: h.question,
    title: h.title ?? prevSummary?.title,
    executionMode: h.execution_mode ?? prevSummary?.execution_mode,
    model: h.model ?? prevSummary?.model,
    deviceName: h.device_name ?? prevSummary?.device_name,
    images: h.images,
    attachments: h.attachments,
    startedAt: h.started_at ?? prevSummary?.started_at,
    stepCount: h.step_count ?? prevSummary?.step_count,
    currentStep: h.current_step ?? prevSummary?.current_step,
    stepType: h.step_type ?? prevSummary?.step_type,
    lastToolName: h.last_tool_name !== undefined ? h.last_tool_name : prevSummary?.tool_name,
    frameOffset,
    anchorToolCallFrame: anchorToolCallFrame ?? buildAnchorToolCallFrame(mergedCheckpoint),
    resume: { kind: h.kind, kwargs: h.kwargs, checkpoint: mergedCheckpoint },
  };
}

export async function writeHandoverToRedis(r: Redis, payload: HandoverPayload): Promise<void> {
  await r.set(K_HANDOVER + payload.run_id, JSON.stringify(payload), "EX", HANDOVER_TTL_S).catch((err) => {
    metrics.recordHandoverFailure();
    logWarnThrottled("ask-runs:drain-handover", "Failed to write handover payload to Redis", { run_id: payload.run_id, err: formatErr(err) });
  });
  await r.sadd(K_HANDOVERS, payload.run_id).catch((diagErr) => { logServerDiagIfUnexpected("ask-run-remote.writeHandoverToRedis.L818", diagErr); });
  const pipe = r.pipeline();
  pipe.expire(K_META + payload.run_id, MIRROR_TTL_S);
  pipe.expire(K_FRAMES + payload.run_id, MIRROR_TTL_S);
  pipe.set(K_CUR + payload.conversation_id, payload.run_id, "EX", MIRROR_TTL_S);
  pipe.zadd(K_USER + payload.user_id, String(payload.started_at ?? nowSec()), payload.run_id);
  pipe.expire(K_USER + payload.user_id, MIRROR_TTL_S);
  await pipe.exec().catch((err) => {
    logWarnThrottled("ask-runs:drain-mirror", "Failed to refresh mirror TTLs during drain", { run_id: payload.run_id, err: formatErr(err) });
  });
  cluster.publish(CH_HANDOVER, {
    run_id: payload.run_id,
    source_build_sha: payload.source_build_sha ?? "",
    source_started_at: payload.source_started_at ?? Date.now(),
  });
}

export async function loadAdoptContext(
  r: Redis,
  runId: string,
  h: HandoverPayload,
): Promise<{
  frameOffset: number;
  prevSummary: Partial<RunSummary> | null;
  mergedCheckpoint: Record<string, unknown>;
  anchorToolCallFrame: string | null;
}> {
  let redisLastSeq = 0;
  let prevSummary: Partial<RunSummary> | null = null;
  let anchorToolCallFrame: string | null = null;
  let frameEntries: [string, string[]][] | null = null;
  try {
    const [entries, metaVals] = await Promise.all([
      r.xrange(K_FRAMES + runId, "-", "+") as Promise<[string, string[]][] | null>,
      r.hmget(K_META + runId, "summary", "anchor_tool_call"),
    ]);
    frameEntries = entries;
    if (entries && entries.length) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const m = /^0-(\d+)$/.exec(entries[i]![0]);
        if (m) {
          redisLastSeq = Number(m[1]);
          break;
        }
      }
    }
    const prevSummaryRaw = metaVals?.[0] ?? null;
    const anchorRaw = metaVals?.[1] ?? null;
    if (prevSummaryRaw) prevSummary = JSON.parse(prevSummaryRaw) as Partial<RunSummary>;
    if (anchorRaw) anchorToolCallFrame = stripFrameIdPrefix(anchorRaw);
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-run-remote.loadAdoptContext.L868", diagErr, undefined, { ignoreSyntaxError: true });
  }
  const frameOffset = Math.max(Math.floor(h.frame_offset ?? 0), redisLastSeq);
  const mergedCheckpoint: Record<string, unknown> = { ...(h.checkpoint ?? {}) };
  if (frameEntries && frameEntries.length) {
    const ckptTaskId = typeof mergedCheckpoint.task_id === "string" && mergedCheckpoint.task_id ? mergedCheckpoint.task_id : null;
    const reconstructed = reconstructHandoverState(frameEntries, ckptTaskId);
    if (reconstructed.streamedText && !mergedCheckpoint.streamed_text) {
      mergedCheckpoint.streamed_text = reconstructed.streamedText;
    }
    if (reconstructed.thinking.length && (!Array.isArray(mergedCheckpoint.thinking) || !mergedCheckpoint.thinking.length)) {
      mergedCheckpoint.thinking = reconstructed.thinking;
    }
    if (reconstructed.liveEvents.length && (!Array.isArray(mergedCheckpoint.live_events) || !mergedCheckpoint.live_events.length)) {
      mergedCheckpoint.live_events = reconstructed.liveEvents;
    }
  }
  if (!anchorToolCallFrame) anchorToolCallFrame = buildAnchorToolCallFrame(mergedCheckpoint);
  return { frameOffset, prevSummary, mergedCheckpoint, anchorToolCallFrame };
}

export async function commitAdoptedMeta(
  r: Redis,
  meta: {
    runId: string;
    conversationId: string;
    userId: string;
    requestId: string | null;
    lastActiveAt: number;
    summary: RunSummary;
    anchorToolCall?: string | null;
  },
): Promise<void> {
  const adoptPipe = r.pipeline();
  adoptPipe.hset(K_META + meta.runId, {
    conv: meta.conversationId,
    user_id: meta.userId,
    pod: cluster.podId,
    request_id: meta.requestId || "",
    active_at: String(meta.lastActiveAt),
    summary: JSON.stringify(meta.summary),
    ...(meta.anchorToolCall ? { anchor_tool_call: meta.anchorToolCall } : {}),
  });
  adoptPipe.expire(K_META + meta.runId, MIRROR_TTL_S);
  adoptPipe.set(K_CUR + meta.conversationId, meta.runId, "EX", MIRROR_TTL_S);
  await adoptPipe.exec().catch((diagErr) => { logServerDiagIfUnexpected("ask-run-remote.commitAdoptedMeta.L914", diagErr); });
}

export async function loadRemoteRunsForUser(
  r: Redis,
  userId: string,
  shouldSkipLocal: (id: string) => boolean,
  createRemote: (id: string, rec: Record<string, string>) => RemoteRun,
  isAlive: (remote: RemoteRun) => Promise<boolean>,
): Promise<RemoteRun[]> {
  const out: RemoteRun[] = [];
  const ids = await r.zrange(K_USER + userId, 0, -1);
  if (!ids.length) return out;
  const pipe = r.pipeline();
  for (const id of ids) pipe.hgetall(K_META + id);
  const metas = (await pipe.exec()) ?? [];
  const expired: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    const [err, meta] = metas[i] ?? [];
    const rec = !err && meta && typeof meta === "object" ? (meta as Record<string, string>) : null;
    if (!rec || !rec.summary) {
      expired.push(id);
      continue;
    }
    if (shouldSkipLocal(id)) continue;
    try {
      out.push(createRemote(id, rec));
    } catch (diagErr) {
      logServerDiag("ask-run-remote.loadRemoteRunsForUser.L947", diagErr);
    }
  }

  const activeRemotes = out.filter((rem) => !rem.done);
  if (activeRemotes.length) {
    // Deduplicate remote isAlive() probes per unique podId and execute them concurrently.
    const probeGroups = new Map<string, RemoteRun[]>();
    for (const rem of activeRemotes) {
      const key = rem.podId && rem.podId !== cluster.podId ? `pod:${rem.podId}` : `run:${rem.runId}`;
      const list = probeGroups.get(key) ?? [];
      list.push(rem);
      probeGroups.set(key, list);
    }
    const notAlive: RemoteRun[] = [];
    await Promise.all(
      [...probeGroups.values()].map(async (group) => {
        let alive = false;
        try {
          alive = await isAlive(group[0]!);
        } catch (diagErr) {
          logServerDiag("ask-run-remote.loadRemoteRunsForUser.L947", diagErr);
        }
        if (!alive) {
          for (const rem of group) notAlive.push(rem);
        }
      }),
    );

    // Batch K_HANDOVER existence checks in a single Redis pipeline.
    if (notAlive.length) {
      if (typeof r.pipeline === "function") {
        const hoPipe = r.pipeline();
        for (const rem of notAlive) hoPipe.exists(K_HANDOVER + rem.runId);
        const hoResults = (await hoPipe.exec().catch(() => null)) ?? [];
        for (let i = 0; i < notAlive.length; i++) {
          const [hoErr, existsVal] = hoResults[i] ?? [];
          if (!hoErr && Number(existsVal) > 0) notAlive[i]!.markHandingOver();
          else notAlive[i]!.markLost();
        }
      } else {
        await Promise.all(
          notAlive.map(async (rem) => {
            if (await r.exists(K_HANDOVER + rem.runId).catch(() => 0)) rem.markHandingOver();
            else rem.markLost();
          }),
        );
      }
    }
  }

  if (expired.length) {
    await r.zrem(K_USER + userId, ...expired).catch((diagErr) => { logServerDiagIfUnexpected("ask-run-remote.loadRemoteRunsForUser.L952", diagErr); });
  }
  return out;
}

export class RemoteRun {
  readonly runId: string;
  readonly conversationId: string;
  readonly userId: string;
  readonly requestId: string | null;
  podId: string;
  readonly activeAt: number;
  lost = false;
  private readonly summaryData: RunSummary;
  private readonly anchorToolCallFrame: string | null;
  private readonly checkState?: (remote: RemoteRun) => Promise<RemoteRunState>;
  private readonly openBlocking: () => Redis | null;

  constructor(
    runId: string,
    meta: Record<string, string>,
    checkState?: (remote: RemoteRun) => Promise<RemoteRunState>,
    openBlocking: () => Redis | null = () => cluster.blockingClient(),
  ) {
    this.runId = runId;
    this.summaryData = JSON.parse(meta.summary || "{}") as RunSummary;
    this.anchorToolCallFrame = meta.anchor_tool_call ? stripFrameIdPrefix(meta.anchor_tool_call) : null;
    this.conversationId = meta.conv || this.summaryData.conversation_id || "";
    this.userId = meta.user_id || "";
    this.requestId = meta.request_id || null;
    this.podId = meta.pod || "";
    this.activeAt = Number(meta.active_at || this.summaryData.started_at || 0);
    this.checkState = checkState;
    this.openBlocking = openBlocking;
  }

  get startedAt(): number {
    return Number(this.summaryData.started_at || 0);
  }

  get done(): boolean {
    return Boolean(this.summaryData.done);
  }

  markHandingOver(): void {
    this.summaryData.done = false;
    this.summaryData.current_step = HANDING_OVER_STEP;
  }

  markLost(): void {
    this.lost = true;
    this.summaryData.done = true;
    this.summaryData.failed = true;
    this.summaryData.current_step = "服务端重启，未能继续";
    this.summaryData.step_type = "error";
    this.summaryData.finished_at = this.summaryData.finished_at ?? this.activeAt;
  }

  summary(): RunSummary {
    const out = { ...this.summaryData };
    out.elapsed_seconds = Math.round(((out.finished_at ?? nowSec()) - this.startedAt) * 10) / 10;
    return out;
  }

  async waitDone(timeoutMs = 5000): Promise<void> {
    if (this.done) return;
    const deadline = Date.now() + timeoutMs;
    const r = cluster.redis;
    if (!r) return;
    while (Date.now() < deadline) {
      const raw = await r.hget(K_META + this.runId, "summary").catch(() => null);
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as RunSummary;
        Object.assign(this.summaryData, parsed);
        if (parsed.done) return;
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask-run-remote.waitDone", diagErr, { runId: this.runId }, { ignoreSyntaxError: true });
        return;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
  }

  async *stream(fromIndex = 0, signal?: AbortSignal): AsyncGenerator<string, void, void> {
    const r = cluster.redis;
    if (!r) return;
    // The blocking read on a connection of its own (see blockingClient), dropped the moment the reader leaves
    const blocking = this.openBlocking();
    if (!blocking) return;
    const drop = () => blocking.disconnect();
    signal?.addEventListener("abort", drop, { once: true });
    metrics.addActiveRunStream(1);
    try {
      yield* this.readFrames(r, blocking, fromIndex, signal);
    } finally {
      metrics.addActiveRunStream(-1);
      signal?.removeEventListener("abort", drop);
      drop();
    }
  }

  private async *readFrames(r: Redis, blocking: Redis, fromIndex: number, signal?: AbortSignal): AsyncGenerator<string, void, void> {
    let lastId = fromIndex > 0 ? `0-${fromIndex}` : "0-0";
    let idleLoops = 0;
    const anchorFor = createReplayAnchorTracker(fromIndex, this.anchorToolCallFrame);
    while (!signal?.aborted) {
      try {
        const res = (await blocking.xread("COUNT", 100, "BLOCK", 5000, "STREAMS", K_FRAMES + this.runId, lastId)) as
          | [string, [string, string[]][]][]
          | null;
        if (!res || !res.length) {
          idleLoops++;
          const meta = await r.hgetall(K_META + this.runId);
          if (meta && meta.pod) this.podId = meta.pod;
          if (meta && meta.summary) {
            try {
              const m = JSON.parse(meta.summary) as RunSummary;
              if (m.done) return;
            } catch (diagErr) {
              logServerDiagIfUnexpected("ask-run-remote.readFrames.L1070", diagErr, undefined, { ignoreSyntaxError: true });
            }
          } else if (idleLoops >= 3) {
            return;
          }
          if (this.checkState) {
            const state = await this.checkState(this).catch(() => "running" as const);
            if (state === "lost") {
              this.markLost();
              yield `data: ${JSON.stringify({ type: "error", message: LOST_MESSAGE })}\n\n`;
              yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
              return;
            }
          }
          yield ": keepalive\n\n";
          continue;
        }
        idleLoops = 0;
        for (const [, entries] of res) {
          for (const [id, kv] of entries) {
            lastId = id;
            const seq = id.includes("-") ? id.split("-")[1] : id;
            const seqNum = Number(seq);
            for (let i = 0; i < kv.length; i += 2) {
              const field = kv[i];
              const val = kv[i + 1];
              if (field === "end") return;
              if (field === "f" && val) {
                const anchor = anchorFor(seqNum, val);
                if (anchor) yield anchor;
                yield `id: ${seq}\n${val}`;
              }
            }
          }
        }
      } catch (diagErr) {
        if (!signal?.aborted) {
          logServerDiagIfUnexpected("ask-run-remote.readFrames", diagErr, { runId: this.runId });
        }
        return;
      }
    }
  }
}
