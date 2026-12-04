// Background Ask runs, SSE replay, cross-replica Redis Stream mirror & rolling handover
// (server/server/services/ask_runs.py).
// Uses the exact same Redis keys/channels ("memento:cl:askrun-*") as Python so mixed replicas interoperate.
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { deviceTasks, users } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { peekFollowups, popFollowups } from "./ask-followups";
import { recordStoppedOrphans } from "./ask-store";
import { cluster, OWN_TTL, PREFIX } from "./cluster";
import { DETACH_DEVICE_TASK } from "./detach";
import { notifyUser, pushLiveActivityEvent, sanitizeLiveActivityStep } from "./notify";
import { publishEvent } from "./sse";
import { signMediaUrl } from "./storage";
import { wsManager } from "./ws-manager";

export class RunConflict extends Error {
  constructor(msg = "run already active") {
    super(msg);
    this.name = "RunConflict";
  }
}

const MAX_FRAMES = 4000;
const RETENTION_MS = 10 * 60 * 1000;
const MIRROR_TTL_S = 1800;
const RETAIN_AFTER_DONE_S = 600;
const HANDOVER_TTL_S = 900;
/** How often each replica looks for runs handed over that nobody took (a missed announcement) */
const ADOPT_SWEEP_MS = 15_000;
const IDLE_HEARTBEAT_MS = 15_000;
/** A run that hasn't sent even a ping for this long is stuck (one waiting on a device pings every 15 s): it is ended.
 * The Python server did this (ask_runs.STALL_SECONDS); without it a hung run stayed "running" for good, its stop
 * button and Dynamic Island with it (2026-12-04). */
export let STALL_SECONDS = 900;
export const STALLED = "这次回答超过 15 分钟没有任何进展，已停止";
/** For tests */
export function setStallSeconds(v: number): void {
  STALL_SECONDS = v;
}
/** Cluster claim, one per conversation: `<replica>/<run id>` of the run going on it (ask_runs.py CLAIM). It makes
 * a second run of the conversation on another replica a conflict, and tells other replicas the run is alive without
 * pinging its replica (a ping that missed 800 ms marked a live run lost). Renewed by the cluster heartbeat while held,
 * released at the run's end, expires 60 s after a replica dies. */
const CLAIM_PREFIX = "askrun:";

const K_CUR = `${PREFIX}askrun-cur:`;
const K_META = `${PREFIX}askrun-meta:`;
const K_FRAMES = `${PREFIX}askrun-frames:`;
const K_USER = `${PREFIX}askrun-user:`;
const K_REQ = `${PREFIX}askrun-req:`;
const K_HANDOVER = `${PREFIX}askrun-handover:`;
const HANDING_OVER_STEP = "服务更新中，正在交给新的服务副本继续…";
const K_HANDOVERS = `${PREFIX}askrun-handovers`;
const CH_HANDOVER = `${PREFIX}askrun-handover`;

const ACTIVE_TASK_STATUSES = ["queued", "running", "still_running", "pending", "dispatched"];

export type RunStreamFactory = (deps: Deps, user: UserRow, signal: AbortSignal) => AsyncGenerator<string, void, void>;
export type RunResumer = (kwargs: Record<string, unknown>, checkpoint: Record<string, unknown>) => RunStreamFactory;

export interface RunSummary {
  conversation_id: string;
  title: string;
  question: string;
  images: string[];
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

interface Waiter {
  resolve: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

function nowSec(): number {
  return Date.now() / 1000;
}

function parseSseData(frame: string): Record<string, unknown> | null {
  const m = /^data:\s*(.+)$/m.exec(frame);
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]!.trim());
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A run started or ended, to the user's open pages (event "ask_run": the running monitor, the history drawer and
 * the open conversation refresh on it). The TS port sent "ask_run_started"/"ask_run_finished", which no page listens
 * to, and never "ask_run_step": they fell back to slow polling and showed a run's state late (2026-12-04). */
function publishRun(run: AskRun): void {
  const s = run.summary();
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
    run.userId,
  );
}

/** A running run moved on (event "ask_run_step"): the monitor shows the step without fetching the list */
function publishStep(run: AskRun): void {
  const s = run.summary();
  publishEvent("ask_run_step", { conversation_id: s.conversation_id, current_step: s.current_step, step_type: s.step_type, tool_name: s.tool_name, step_count: s.step_count }, run.userId);
}

export class AskRun {
  readonly runId: string;
  readonly conversationId: string;
  readonly userId: string;
  readonly requestId: string | null;
  readonly question: string;
  title: string;
  readonly executionMode: string | null;
  readonly model: string | null;
  readonly deviceName: string | null;
  readonly images: string[];
  readonly startedAt: number;
  finishedAt: number | null = null;
  lastActiveAt: number;
  status: "running" | "done" | "error" | "cancelled" | "handed_over" = "running";
  error: string | null = null;
  currentStep = "正在启动任务...";
  stepType = "init";
  readonly frames: string[] = [];
  readonly abortController = new AbortController();
  checkpoint: Record<string, unknown> = {};
  resumeSpec: { kind: string; kwargs: Record<string, unknown>; checkpoint?: Record<string, unknown> } | null = null;
  private waiters = new Set<Waiter>();
  private donePromise: Promise<void> = Promise.resolve();
  private lastIslandPushMs = 0;
  private stepCount = 1;
  private lastToolName: string | null = null;
  private doneResolve!: () => void;
  private finalized = false;
  /** Its claim on the conversation (`<replica>/<run id>`), released at its end; empty when it holds none. */
  claimValue = "";
  private lastStepEventMs = 0;
  private stallTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly deps: Deps,
    private readonly registry: AskRunRegistry,
    opts: {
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
      resume?: { kind: string; kwargs: Record<string, unknown>; checkpoint?: Record<string, unknown> } | null;
    },
  ) {
    this.runId = opts.runId || randomUUID().replaceAll("-", "");
    this.conversationId = opts.conversationId;
    this.userId = opts.userId;
    this.requestId = opts.requestId ?? null;
    this.question = opts.question;
    this.title = opts.title || "";
    this.executionMode = opts.executionMode ?? null;
    this.model = opts.model ?? null;
    this.deviceName = opts.deviceName ?? null;
    this.images = opts.images ?? [];
    this.startedAt = nowSec();
    this.lastActiveAt = this.startedAt;
    this.resumeSpec = opts.resume ?? null;
    if (opts.resume?.checkpoint) this.checkpoint = { ...opts.resume.checkpoint };
    this.donePromise = new Promise((res) => {
      this.doneResolve = res;
    });
  }

  get done(): boolean {
    return this.status !== "running";
  }

  summary(): RunSummary {
    const elapsed = Math.round(((this.finishedAt ?? nowSec()) - this.startedAt) * 10) / 10;
    return {
      conversation_id: this.conversationId,
      title: this.title || (this.question ? this.question.slice(0, 40) : ""),
      question: this.question,
      // Signed: the page shows them with <img>, which can't send the login header — a run opened while it went on
      // (the phone, a reconnect) showed the pasted image broken (storage_service.sign_media_url, 2026-12-04)
      images: this.images.map((i) => signMediaUrl(i, this.deps.settings.secretKey)),
      execution_mode: this.executionMode,
      model: this.model,
      device_name: this.deviceName,
      started_at: this.startedAt,
      finished_at: this.finishedAt,
      elapsed_seconds: elapsed,
      // Handed over at a release: still going, on the replica that adopts it. Saying "done" here made the page show
      // the run as finished, then flip back to running once it was adopted ("本来是已经完成的状态，突然就变成任务在
      // 运行中", 2026-12-04)
      done: this.status !== "running" && this.status !== "handed_over",
      cancelled: this.status === "cancelled",
      failed: this.status === "error",
      current_step: this.status === "handed_over" ? HANDING_OVER_STEP : this.currentStep,
      step_type: this.stepType,
      tool_name: this.lastToolName,
      step_count: this.stepCount,
      events: this.frames.length,
    };
  }

  private notifyWaiters(): void {
    for (const w of this.waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.resolve();
    }
    this.waiters.clear();
  }

  private waitForUpdate(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const w: Waiter = {
        resolve: () => {
          this.waiters.delete(w);
          resolve();
        },
      };
      w.timer = setTimeout(() => {
        this.waiters.delete(w);
        resolve();
      }, timeoutMs);
      this.waiters.add(w);
    });
  }

  private pushFrame(frame: string): void {
    this.lastActiveAt = nowSec();
    const idx = this.frames.length;
    if (this.frames.length < MAX_FRAMES) {
      this.frames.push(frame);
    } else {
      this.frames[this.frames.length - 1] = frame;
    }
    const before = `${this.stepType}|${this.currentStep}`;
    this.inspectFrame(frame);
    const nowMs = Date.now();
    if (!this.done && `${this.stepType}|${this.currentStep}` !== before && (nowMs - this.lastStepEventMs >= 1800 || ["tool", "background", "error"].includes(this.stepType))) {
      this.lastStepEventMs = nowMs;
      publishStep(this);
    }
    this.mirrorFrame(idx, frame);
    this.notifyWaiters();
  }

  private inspectFrame(frame: string): void {
    const ev = parseSseData(frame);
    if (!ev) return;
    const t = String(ev.type ?? "");
    if (t === "conversation_id" && typeof ev.title === "string" && ev.title) {
      this.title = ev.title;
      return;
    }
    if (t === "checkpoint" && ev.data && typeof ev.data === "object") {
      this.checkpoint = { ...this.checkpoint, ...(ev.data as Record<string, unknown>) };
      return;
    }
    if (t === "task_started" || t === "device_task" || t === "task_progress") {
      if (typeof ev.task_id === "string" && ev.task_id) this.checkpoint.task_id = ev.task_id;
      if (typeof ev.session_id === "string" && ev.session_id) this.checkpoint.session_id = ev.session_id;
      if (t === "task_progress" && typeof ev.status === "string" && ev.status) {
        this.stepType = "executing";
        this.currentStep = ev.status === "running" ? "正在设备上执行..." : ev.status.slice(0, 60);
      }
    }
    if (t === "task_event" && ev.event && typeof ev.event === "object") {
      const inner = ev.event as Record<string, unknown>;
      const kind = String(inner.kind ?? "");
      if (kind === "session" && typeof inner.session_id === "string" && inner.session_id) {
        this.checkpoint.session_id = inner.session_id;
      } else if (kind === "background" && Array.isArray(inner.tasks)) {
        // What the run still waits on: the reply is written, the agent's background work keeps it going. Said as
        // such (never "完成") to the run list and the island (ask_runs.py in the Python server, 2026-12-04)
        const tasks = (inner.tasks as unknown[]).filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object");
        if (tasks.length) {
          let desc = String(tasks[0]!.description || tasks[0]!.id || "").replace(/\n/g, " ").trim();
          if (desc.length > 30) desc = `${desc.slice(0, 27)}...`;
          this.stepType = "background";
          this.lastToolName = "background";
          this.currentStep = sanitizeLiveActivityStep(desc ? `后台运行中（${tasks.length}个）: ${desc}` : `后台任务运行中（${tasks.length} 个）`, "background", "update");
        } else {
          this.stepType = "thinking";
          this.lastToolName = null;
          this.currentStep = "后台结果已返回，继续推理中...";
        }
        this.lastIslandPushMs = Date.now();
        void pushLiveActivityEvent(this.deps, this.userId, this.conversationId, "update", {
          status: this.stepType === "background" ? "background" : "thinking",
          currentStep: this.currentStep,
          stepCount: this.stepCount,
          toolName: this.lastToolName,
          elapsedSeconds: Math.max(0, Math.round(nowSec() - this.startedAt)),
          title: this.title || this.question.slice(0, 40),
          engine: this.executionMode || "AI",
          deviceName: this.deviceName || "云端",
          startedAtEpoch: this.startedAt,
        });
      } else if (kind === "thinking") {
        this.stepType = "thinking";
        this.currentStep = "正在深度思考与推演...";
      } else if (kind === "tool") {
        this.stepCount++;
        this.stepType = "tool";
        const toolName = String(inner.name || this.lastToolName || "tool");
        this.lastToolName = toolName;
        const detail = typeof inner.detail === "string" ? inner.detail.replace(/\s+/g, " ").trim().slice(0, 40) : "";
        this.currentStep = detail ? `${toolName}: ${detail}` : `调用工具: ${toolName}`;
        const nowMs = Date.now();
        if (nowMs - this.lastIslandPushMs >= 5000) {
          this.lastIslandPushMs = nowMs;
          void pushLiveActivityEvent(this.deps, this.userId, this.conversationId, "update", {
            status: "running",
            currentStep: this.currentStep,
            stepCount: this.stepCount,
            toolName: this.lastToolName || null,
            elapsedSeconds: Math.max(0, Math.round(nowSec() - this.startedAt)),
            title: this.title || this.question.slice(0, 40),
            engine: this.executionMode || "AI",
            deviceName: this.deviceName || "云端",
            startedAtEpoch: this.startedAt,
          });
        }
      }
      return;
    }
    if (t === "tool_start" || t === "tool_call" || t === "step") {
      this.stepCount++;
      this.stepType = "tool";
      this.lastToolName = String(ev.tool || ev.name || this.lastToolName || "");
      this.currentStep = String(ev.summary || (ev.name === "run_on_device" ? "正在设备上执行智能体任务..." : ev.tool || ev.name) || "正在执行步骤");
      const nowMs = Date.now();
      if (nowMs - this.lastIslandPushMs >= 5000) {
        this.lastIslandPushMs = nowMs;
        void pushLiveActivityEvent(this.deps, this.userId, this.conversationId, "update", {
          status: "running",
          currentStep: this.currentStep,
          stepCount: this.stepCount,
          toolName: this.lastToolName || null,
          elapsedSeconds: Math.max(0, Math.round(nowSec() - this.startedAt)),
          title: this.title || this.question.slice(0, 40),
          engine: this.executionMode || "AI",
          deviceName: this.deviceName || "云端",
          startedAtEpoch: this.startedAt,
        });
      }
    } else if (t === "thinking") {
      this.stepType = "thinking";
      this.currentStep = "正在深度思考与推演...";
    } else if (t === "delta") {
      this.stepType = "generating";
      this.currentStep = "正在生成回复...";
    } else if (t === "error") {
      this.stepType = "error";
      this.currentStep = `发生错误: ${String(ev.message || "出错了").slice(0, 40)}`;
    } else if (t === "done") {
      this.stepType = "done";
      this.currentStep = "任务完成";
    }
  }

  private mirrorMeta(): void {
    const summaryJson = JSON.stringify(this.summary());
    const ttl = this.done ? RETAIN_AFTER_DONE_S : MIRROR_TTL_S;
    cluster.write(async (r) => {
      const pipe = r.pipeline();
      pipe.hset(K_META + this.runId, {
        conv: this.conversationId,
        user_id: this.userId,
        pod: cluster.podId,
        request_id: this.requestId || "",
        active_at: String(this.lastActiveAt),
        summary: summaryJson,
      });
      pipe.expire(K_META + this.runId, ttl);
      if (this.status === "running") {
        pipe.set(K_CUR + this.conversationId, this.runId, "EX", MIRROR_TTL_S);
        pipe.zadd(K_USER + this.userId, String(this.startedAt), this.runId);
        pipe.expire(K_USER + this.userId, MIRROR_TTL_S);
        if (this.requestId) pipe.set(`${K_REQ}${this.userId}:${this.requestId}`, this.runId, "EX", MIRROR_TTL_S);
      }
      await pipe.exec();
    });
  }

  private mirrorFrame(idx: number, frame: string): void {
    const summaryJson = JSON.stringify(this.summary());
    cluster.write(async (r) => {
      const pipe = r.pipeline();
      pipe.xadd(K_FRAMES + this.runId, "MAXLEN", "~", String(MAX_FRAMES), `0-${idx + 1}`, "f", frame);
      pipe.hset(K_META + this.runId, { summary: summaryJson, active_at: String(this.lastActiveAt) });
      pipe.expire(K_META + this.runId, MIRROR_TTL_S);
      pipe.expire(K_FRAMES + this.runId, MIRROR_TTL_S);
      await pipe.exec();
    });
  }

  private mirrorEnd(): void {
    this.mirrorMeta();
    cluster.write(async (r) => {
      const pipe = r.pipeline();
      pipe.xadd(K_FRAMES + this.runId, "*", "end", "1");
      pipe.expire(K_FRAMES + this.runId, RETAIN_AFTER_DONE_S);
      await pipe.exec();
    });
  }

  start(factory: RunStreamFactory, user: UserRow): void {
    this.mirrorMeta();
    publishRun(this);
    void pushLiveActivityEvent(this.deps, this.userId, this.conversationId, "start", {
      status: "running",
      currentStep: this.question.slice(0, 60) || "开始执行任务",
      stepCount: 1,
      elapsedSeconds: 0,
      title: this.title || this.question.slice(0, 40),
      engine: this.executionMode || "AI",
      deviceName: this.deviceName || "云端",
      startedAtEpoch: this.startedAt,
    });

    this.stallTimer = setInterval(() => this.checkStall(), Math.min(60_000, Math.max(50, STALL_SECONDS * 250)));
    this.stallTimer.unref?.();
    void (async () => {
      try {
        for await (const frame of factory(this.deps, user, this.abortController.signal)) {
          if (this.finalized) break;
          if (this.abortController.signal.aborted && this.status === "handed_over") break;
          this.pushFrame(frame);
        }
        if (this.status === "running") {
          this.status = this.abortController.signal.aborted ? "cancelled" : "done";
        }
      } catch (e) {
        if (this.status === "running") {
          if (this.abortController.signal.aborted) {
            this.status = "cancelled";
          } else {
            this.status = "error";
            this.error = e instanceof Error ? e.message : String(e);
            this.pushFrame(`data: ${JSON.stringify({ type: "error", message: this.error })}\n\n`);
          }
        }
      } finally {
        this.finalize();
      }
    })();
  }


  /** The run's end, once: mirrored, announced, the island closed, readers released (the generator's own end, or
   * the stall watchdog's when the generator never comes back). */
  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
    this.finishedAt = nowSec();
    // A run handed over keeps the claim until its replica stops; the adopting replica takes it over
    if (this.status !== "handed_over" && this.claimValue) {
      void cluster.disown(`${CLAIM_PREFIX}${this.conversationId}`, this.claimValue).catch(() => {});
    }
    if (this.status !== "handed_over") {
      this.mirrorEnd();
      publishRun(this);
      // R-ISLAND-CLEANUP: always end Live Activity when run finishes/errors/cancels
      const laStatus = this.status === "done" ? "done" : this.status === "cancelled" ? "cancelled" : "error";
      const laStep = this.status === "done" ? "已完成" : this.status === "cancelled" ? "已停止" : "执行异常";
      void pushLiveActivityEvent(this.deps, this.userId, this.conversationId, "end", {
        status: laStatus,
        currentStep: laStep,
        stepCount: this.stepCount,
        toolName: this.lastToolName,
        elapsedSeconds: Math.max(0, Math.round(this.finishedAt - this.startedAt)),
        title: this.title || this.question.slice(0, 40),
        engine: this.executionMode || "AI",
        deviceName: this.deviceName || "云端",
        startedAtEpoch: this.startedAt,
      });
      if (this.status === "done" && this.finishedAt - this.startedAt >= 20) {
        void notifyUser(
          this.deps,
          this.userId,
          "task_done",
          `${this.executionMode || "AI"} 回复完成`,
          `${this.title || this.question.slice(0, 40)}`,
          { url: `/ask?conversation=${this.conversationId}` },
        );
      }
      // Process any queued followups automatically when done
      if (this.status === "done") {
        void this.registry.drainFollowupsIfAny(this.conversationId, this.userId);
      } else if (this.status === "cancelled") {
        void popFollowups(this.userId, this.conversationId);
      }
    }
    this.notifyWaiters();
    this.doneResolve();
    this.registry.schedulePrune(this.runId);
  }

  /** Ends a run silent past STALL_SECONDS: failed, said so to its readers, and the generator told to stop. */
  checkStall(nowS = nowSec()): boolean {
    if (this.done || nowS - this.lastActiveAt <= STALL_SECONDS) return false;
    this.status = "error";
    this.error = STALLED;
    this.pushFrame(`data: ${JSON.stringify({ type: "error", message: STALLED })}\n\n`);
    this.stepType = "error";
    this.currentStep = STALLED;
    this.abortController.abort();
    void this.registry.cancelConversationDeviceTasks(this.conversationId, this.userId).catch(() => {});
    this.finalize();
    return true;
  }

  async cancel(reason = "任务已被用户停止"): Promise<boolean> {
    if (this.done) return false;
    this.status = "cancelled";
    this.error = reason;
    this.abortController.abort();
    await this.registry.cancelConversationDeviceTasks(this.conversationId, this.userId);
    this.pushFrame(`data: ${JSON.stringify({ type: "cancelled", message: reason })}\n\n`);
    this.notifyWaiters();
    return true;
  }

  async waitDone(timeoutMs = 5000): Promise<void> {
    await Promise.race([this.donePromise, new Promise<void>((r) => setTimeout(r, timeoutMs))]);
  }

  async *stream(fromIndex = 0, signal?: AbortSignal): AsyncGenerator<string, void, void> {
    let idx = Math.max(0, fromIndex);
    while (true) {
      if (signal?.aborted) return;
      while (idx < this.frames.length) {
        yield this.frames[idx]!;
        idx++;
      }
      if (this.done) return;
      const before = this.frames.length;
      await this.waitForUpdate(IDLE_HEARTBEAT_MS);
      if (signal?.aborted) return;
      if (this.frames.length === before && !this.done) {
        yield ": heartbeat\n\n";
      }
    }
  }
}

export class RemoteRun {
  readonly runId: string;
  readonly conversationId: string;
  readonly userId: string;
  readonly requestId: string | null;
  readonly podId: string;
  readonly activeAt: number;
  lost = false;
  private readonly summaryData: RunSummary;

  constructor(runId: string, meta: Record<string, string>) {
    this.runId = runId;
    this.summaryData = JSON.parse(meta.summary || "{}") as RunSummary;
    this.conversationId = meta.conv || this.summaryData.conversation_id || "";
    this.userId = meta.user_id || "";
    this.requestId = meta.request_id || null;
    this.podId = meta.pod || "";
    this.activeAt = Number(meta.active_at || this.summaryData.started_at || 0);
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

  async *stream(fromIndex = 0, signal?: AbortSignal): AsyncGenerator<string, void, void> {
    const r = cluster.redis;
    if (!r) return;
    // The blocking read on a connection of its own (see blockingClient), dropped the moment the reader leaves
    const blocking = cluster.blockingClient();
    if (!blocking) return;
    const drop = () => blocking.disconnect();
    signal?.addEventListener("abort", drop, { once: true });
    try {
      yield* this.readFrames(r, blocking, fromIndex, signal);
    } finally {
      signal?.removeEventListener("abort", drop);
      drop();
    }
  }

  private async *readFrames(r: Redis, blocking: Redis, fromIndex: number, signal?: AbortSignal): AsyncGenerator<string, void, void> {
    let lastId = fromIndex > 0 ? `0-${fromIndex}` : "0-0";
    let idleLoops = 0;
    while (!signal?.aborted) {
      try {
        const res = (await blocking.xread("COUNT", 100, "BLOCK", 5000, "STREAMS", K_FRAMES + this.runId, lastId)) as
          | [string, [string, string[]][]][]
          | null;
        if (!res || !res.length) {
          idleLoops++;
          const metaSummary = await r.hget(K_META + this.runId, "summary");
          if (metaSummary) {
            try {
              const m = JSON.parse(metaSummary) as RunSummary;
              if (m.done) return;
            } catch {
              /* ignore */
            }
          } else if (idleLoops >= 3) {
            return;
          }
          yield ": keepalive\n\n";
          continue;
        }
        idleLoops = 0;
        for (const [, entries] of res) {
          for (const [id, kv] of entries) {
            lastId = id;
            const seq = id.includes("-") ? id.split("-")[1] : id;
            for (let i = 0; i < kv.length; i += 2) {
              const field = kv[i];
              const val = kv[i + 1];
              if (field === "end") return;
              if (field === "f" && val) yield `id: ${seq}\n${val}`;
            }
          }
        }
      } catch {
        return;
      }
    }
  }
}

export class AskRunRegistry {
  private readonly byId = new Map<string, AskRun>();
  private readonly byConv = new Map<string, AskRun>();
  private readonly byReq = new Map<string, AskRun>();
  readonly resumers: Record<string, RunResumer> = {};
  private depsRef: Deps | null = null;
  private clusterWired = false;
  private followupRunner: ((deps: Deps, convId: string, userId: string, text: string) => Promise<void>) | null = null;

  bindDeps(deps: Deps): void {
    this.depsRef = deps;
    if (this.clusterWired) return;
    this.clusterWired = true;
    cluster.op("askrun.cancel", async (payload) => {
      const runId = String(payload.run_id ?? "");
      const convId = String(payload.conv ?? payload.conversation_id ?? "");
      const uid = payload.user_id ? String(payload.user_id) : "";
      const run = (runId && this.byId.get(runId)) || (convId && this.byConv.get(convId)) || null;
      if (run && !run.done && (!uid || run.userId === uid)) {
        await run.cancel();
        return { cancelled: true, run_id: run.runId };
      }
      return { cancelled: false };
    });
    cluster.on(CH_HANDOVER, async (_ch, msg) => {
      if (msg.origin === cluster.podId) return;
      const runId = String(msg.run_id ?? "");
      if (runId) await this.tryAdopt(runId);
    });
    cluster.onStart(async () => {
      await this.adoptPendingHandovers();
    });
    // A rolling deploy starts the new replicas first: at their start nothing is handed over yet, and the old one's
    // announcement could go out as its Redis connection closed. Runs left that way showed as ended while their agent
    // went on ("按钮和灵动岛与真实回复状态不同步", 2026-12-04): every replica sweeps for them.
    const sweep = setInterval(() => void this.adoptPendingHandovers(), ADOPT_SWEEP_MS);
    sweep.unref?.();
  }

  registerFollowupRunner(fn: (deps: Deps, convId: string, userId: string, text: string) => Promise<void>): void {
    this.followupRunner = fn;
  }

  async drainFollowupsIfAny(convId: string, userId: string): Promise<void> {
    if (!this.depsRef || !this.followupRunner) return;
    const queued = await peekFollowups(userId, convId);
    if (!queued.length) return;
    const popped = await popFollowups(userId, convId);
    const merged = popped.map((q) => String(q.text ?? "").trim()).filter(Boolean).join("\n\n");
    if (!merged) return;
    try {
      await this.followupRunner(this.depsRef, convId, userId, merged);
    } catch {
      /* ignore */
    }
  }

  schedulePrune(runId: string): void {
    const t = setTimeout(() => {
      const run = this.byId.get(runId);
      if (!run || !run.done) return;
      this.byId.delete(runId);
      if (this.byConv.get(run.conversationId) === run) this.byConv.delete(run.conversationId);
      if (run.requestId && this.byReq.get(run.requestId) === run) this.byReq.delete(run.requestId);
    }, RETENTION_MS);
    t.unref?.();
  }

  private async isRemoteAlive(remote: RemoteRun): Promise<boolean> {
    if (remote.podId === cluster.podId) {
      const local = this.byConv.get(remote.conversationId);
      return Boolean(local && local.runId === remote.runId);
    }
    const holder = await cluster.owner(`${CLAIM_PREFIX}${remote.conversationId}`).catch(() => null);
    if (holder === `${remote.podId}/${remote.runId}`) return true;
    if (!remote.podId) return false;
    return cluster.alive(remote.podId, 800).catch(() => false);
  }

  private async readRemoteMeta(runId: string): Promise<RemoteRun | null> {
    const r = cluster.redis;
    if (!r) return null;
    try {
      const meta = await r.hgetall(K_META + runId);
      if (!meta || !meta.summary || !meta.user_id) return null;
      const remote = new RemoteRun(runId, meta);
      if (!remote.done && !(await this.isRemoteAlive(remote))) {
        // Its replica is gone at a release and the run waits to be adopted: not lost (it was marked failed and
        // finished here, until a replica took it a few seconds later)
        if (await r.exists(K_HANDOVER + runId)) remote.markHandingOver();
        else remote.markLost();
      }
      return remote;
    } catch {
      return null;
    }
  }

  async start(
    deps: Deps,
    convId: string,
    user: UserRow,
    question: string,
    factory: RunStreamFactory,
    opts: {
      requestId?: string | null;
      executionMode?: string | null;
      model?: string | null;
      deviceName?: string | null;
      title?: string | null;
      images?: string[];
      resume?: { kind: string; kwargs: Record<string, unknown>; checkpoint?: Record<string, unknown> } | null;
    } = {},
  ): Promise<AskRun> {
    this.bindDeps(deps);
    if (opts.requestId) {
      const existingReq = this.byReq.get(opts.requestId);
      if (existingReq && existingReq.userId === user.id) return existingReq;
    }
    const existing = this.byConv.get(convId);
    if (existing && !existing.done) throw new RunConflict();

    // Check cross-replica active run
    if (cluster.available && cluster.redis) {
      try {
        const curId = await cluster.redis.get(K_CUR + convId);
        if (curId && !this.byId.has(curId)) {
          const remote = await this.readRemoteMeta(curId);
          if (remote && !remote.done) throw new RunConflict();
        }
      } catch (e) {
        if (e instanceof RunConflict) throw e;
      }
    }

    const run = new AskRun(deps, this, {
      conversationId: convId,
      userId: user.id,
      requestId: opts.requestId,
      question,
      title: opts.title,
      executionMode: opts.executionMode,
      model: opts.model,
      deviceName: opts.deviceName,
      images: opts.images,
      resume: opts.resume,
    });
    // One run per conversation across replicas: the claim is taken atomically, the check above isn't
    const claimValue = `${cluster.podId}/${run.runId}`;
    if (!(await this.claimConversation(convId, claimValue))) throw new RunConflict();
    const raced = this.byConv.get(convId);
    if (raced && !raced.done) {
      // Started on this replica while the claim was on its way
      await cluster.disown(`${CLAIM_PREFIX}${convId}`, claimValue).catch(() => {});
      throw new RunConflict();
    }
    run.claimValue = claimValue;
    this.byId.set(run.runId, run);
    this.byConv.set(convId, run);
    if (run.requestId) this.byReq.set(run.requestId, run);
    run.start(factory, user);
    return run;
  }

  /**
   * Takes the conversation's claim for a new run (ask_runs.py _claim). Held by another replica's run: a conflict,
   * unless that replica is gone (its claim would expire within a minute; a new question needn't wait). Held by this
   * replica: ours to take when the run it names has ended (its release still on the way).
   */
  private async claimConversation(convId: string, value: string): Promise<boolean> {
    const key = `${CLAIM_PREFIX}${convId}`;
    if (await cluster.claim(key, OWN_TTL, value)) return true;
    const holder = (await cluster.owner(key)) ?? "";
    // Expired between the two reads: free again
    if (!holder) return cluster.claim(key, OWN_TTL, value);
    const slash = holder.indexOf("/");
    const pod = slash >= 0 ? holder.slice(0, slash) : holder;
    const heldRun = slash >= 0 ? holder.slice(slash + 1) : "";
    if (pod === cluster.podId) {
      const live = this.byId.get(heldRun);
      if (live && !live.done) return false;
    } else if (await cluster.alive(pod, 800).catch(() => false)) {
      return false;
    }
    await cluster.own(key, OWN_TTL, value);
    return true;
  }

  getLocal(runId: string): AskRun | null {
    return this.byId.get(runId) ?? null;
  }

  getLocalForConv(convId: string): AskRun | null {
    return this.byConv.get(convId) ?? null;
  }

  async get(runId: string): Promise<AskRun | RemoteRun | null> {
    const local = this.byId.get(runId);
    if (local) return local;
    return this.readRemoteMeta(runId);
  }

  async getForConversation(convId: string): Promise<AskRun | RemoteRun | null> {
    const local = this.byConv.get(convId);
    if (local && !local.done) return local;
    const r = cluster.redis;
    if (r) {
      try {
        const curId = await r.get(K_CUR + convId);
        // A run this replica handed over is the adopting replica's now, under the same id
        if (curId && (curId !== local?.runId || local.status === "handed_over")) {
          const remote = await this.readRemoteMeta(curId);
          if (remote) return remote;
        }
      } catch {
        /* ignore */
      }
    }
    return local ?? null;
  }

  async listForUser(userId: string, onlyActive = false): Promise<RunSummary[]> {
    const byIdMap = new Map<string, AskRun | RemoteRun>();
    for (const run of this.byId.values()) {
      if (run.userId === userId) byIdMap.set(run.runId, run);
    }
    const r = cluster.redis;
    if (r) {
      try {
        const ids = await r.zrange(K_USER + userId, 0, -1);
        if (ids.length) {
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
            if (byIdMap.has(id)) continue;
            try {
              const remote = new RemoteRun(id, rec);
              if (!remote.done && !(await this.isRemoteAlive(remote))) {
                remote.markLost();
              }
              byIdMap.set(id, remote);
            } catch {
              /* ignore */
            }
          }
          if (expired.length) {
            await r.zrem(K_USER + userId, ...expired).catch(() => {});
          }
        }
      } catch {
        /* ignore */
      }
    }
    // Keep newest per conversation, matching Python active_for_user
    const newest = new Map<string, AskRun | RemoteRun>();
    for (const item of byIdMap.values()) {
      const cur = newest.get(item.conversationId);
      if (!cur || item.startedAt > cur.startedAt) newest.set(item.conversationId, item);
    }
    const out: RunSummary[] = [];
    for (const item of newest.values()) {
      if (onlyActive && item.done) continue;
      out.push(item.summary());
    }
    return out.sort((a, b) => a.started_at - b.started_at);
  }

  /** R-STOP-ALL-AGENTS: cancel both local/remote AskRun and any underlying DeviceTask for this conversation. */
  async cancelConversationDeviceTasks(convId: string, userId: string): Promise<string[]> {
    if (!this.depsRef) return [];
    const { db } = this.depsRef;
    const activeRows = await db
      .select()
      .from(deviceTasks)
      .where(
        and(
          eq(deviceTasks.userId, userId),
          sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`,
          inArray(deviceTasks.status, ACTIVE_TASK_STATUSES),
        ),
      )
      .orderBy(desc(deviceTasks.createdAt))
      .limit(10);

    const cancelledIds: string[] = [];
    const nowIso = new Date().toISOString();
    for (const task of activeRows) {
      await db
        .update(deviceTasks)
        .set({ status: "cancelled", error: "Cancelled by user", finishedAt: nowIso })
        .where(eq(deviceTasks.id, task.id));
      cancelledIds.push(task.id);
      const sent = await wsManager.sendCancel(task.deviceId, task.id);
      if (!sent) wsManager.cancelWhenBack(task.deviceId, task.id);
    }
    if (cancelledIds.length) {
      await recordStoppedOrphans(db, convId, cancelledIds).catch(() => {});
    }
    return cancelledIds;
  }

  async cancel(runIdOrConvId: string, userId: string): Promise<{ cancelled: boolean; run_id?: string; cancelled_tasks: string[] }> {
    const local = this.byId.get(runIdOrConvId) ?? this.byConv.get(runIdOrConvId) ?? null;
    if (local && local.userId === userId && !local.done) {
      await local.cancel();
      return { cancelled: true, run_id: local.runId, cancelled_tasks: [] };
    }

    // Try remote replica cancel
    let remoteCancelled = false;
    let resolvedConvId = normalizeUuid(runIdOrConvId) ? runIdOrConvId : null;
    let resolvedRunId: string | undefined;
    const r = cluster.redis;
    if (r) {
      try {
        let rid = runIdOrConvId;
        if (resolvedConvId) {
          const cur = await r.get(K_CUR + resolvedConvId);
          if (cur) rid = cur;
        }
        const remote = await this.readRemoteMeta(rid);
        if (remote && remote.userId === userId) {
          resolvedConvId = remote.conversationId;
          resolvedRunId = remote.runId;
          if (!remote.done && remote.podId && remote.podId !== cluster.podId) {
            try {
              const res = await cluster.call(
                remote.podId,
                "askrun.cancel",
                { conv: remote.conversationId, conversation_id: remote.conversationId, run_id: remote.runId, user_id: userId },
                5000,
              );
              remoteCancelled = typeof res === "boolean" ? res : Boolean((res as { cancelled?: boolean } | null)?.cancelled);
            } catch {
              // Pod dead: mark cancelled directly in Redis hash
              const sum = remote.summary();
              sum.done = true;
              sum.cancelled = true;
              sum.current_step = "已停止";
              sum.step_type = "cancelled";
              sum.finished_at = nowSec();
              await r.hset(K_META + remote.runId, { summary: JSON.stringify(sum) });
              await r.expire(K_META + remote.runId, RETAIN_AFTER_DONE_S);
              await r.xadd(K_FRAMES + remote.runId, "*", "end", "1");
              remoteCancelled = true;
            }
          }
        }
      } catch {
        /* ignore */
      }
    }

    const cancelledTasks = resolvedConvId ? await this.cancelConversationDeviceTasks(resolvedConvId, userId) : [];
    if (resolvedConvId && this.depsRef) {
      void pushLiveActivityEvent(this.depsRef, userId, resolvedConvId, "end", {
        status: "cancelled",
        currentStep: "已停止",
      });
      void popFollowups(userId, resolvedConvId);
    }
    return { cancelled: remoteCancelled || cancelledTasks.length > 0, run_id: resolvedRunId, cancelled_tasks: cancelledTasks };
  }

  /** Rolling deployment graceful drain: hand over resumable runs to surviving replicas. */
  async drain(): Promise<void> {
    const running = [...this.byId.values()].filter((r) => !r.done);
    if (!running.length) return;
    const r = cluster.redis;
    for (const run of running) {
      if (run.resumeSpec && r) {
        run.status = "handed_over";
        // Let go of the run, not the work: the device task keeps going and the adopting replica follows it
        run.abortController.abort(DETACH_DEVICE_TASK);
        const payload = {
          run_id: run.runId,
          conversation_id: run.conversationId,
          user_id: run.userId,
          question: run.question,
          title: run.title,
          execution_mode: run.executionMode,
          model: run.model,
          device_name: run.deviceName,
          images: run.images,
          kind: run.resumeSpec.kind,
          kwargs: run.resumeSpec.kwargs,
          checkpoint: run.checkpoint,
        };
        await r.set(K_HANDOVER + run.runId, JSON.stringify(payload), "EX", HANDOVER_TTL_S).catch(() => {});
        await r.sadd(K_HANDOVERS, run.runId).catch(() => {});
        cluster.publish(CH_HANDOVER, { run_id: run.runId });
      } else if (run.resumeSpec) {
        // No other replica to hand it to (one instance, standalone): still only let go. The device finishes the
        // task and its result is filled into the conversation when the device reports it
        run.status = "handed_over";
        run.abortController.abort(DETACH_DEVICE_TASK);
      } else {
        await run.cancel("服务重启，任务已中断").catch(() => {});
      }
    }
    await Promise.allSettled(running.map((r) => r.waitDone(4000)));
  }

  async adoptPendingHandovers(): Promise<void> {
    const r = cluster.redis;
    if (!r || !this.depsRef) return;
    try {
      const ids = await r.smembers(K_HANDOVERS);
      for (const id of ids) {
        // Expired before anyone took it: its device task's result is still saved by the recovery when it ends
        if (!(await r.exists(K_HANDOVER + id))) {
          await r.srem(K_HANDOVERS, id);
          continue;
        }
        await this.tryAdopt(id);
      }
    } catch {
      /* ignore */
    }
  }

  async tryAdopt(runId: string): Promise<boolean> {
    const r = cluster.redis;
    if (!r || !this.depsRef) return false;
    const lock = await cluster.tryLock(`adopt:${runId}`, 30);
    if (!lock) return false;
    try {
      const raw = await r.get(K_HANDOVER + runId);
      if (!raw) return false;
      const h = JSON.parse(raw) as {
        run_id: string;
        conversation_id: string;
        user_id: string;
        question: string;
        title?: string | null;
        execution_mode?: string | null;
        model?: string | null;
        device_name?: string | null;
        images?: string[];
        kind: string;
        kwargs: Record<string, unknown>;
        checkpoint?: Record<string, unknown>;
      };
      const resumer = this.resumers[h.kind];
      if (!resumer) return false;
      const [user] = await this.depsRef.db.select().from(users).where(eq(users.id, h.user_id)).limit(1);
      if (!user) return false;

      await r.del(K_HANDOVER + runId);
      await r.srem(K_HANDOVERS, runId);

      const factory = resumer(h.kwargs, h.checkpoint ?? {});
      const run = new AskRun(this.depsRef, this, {
        runId: h.run_id,
        conversationId: h.conversation_id,
        userId: h.user_id,
        question: h.question,
        title: h.title,
        executionMode: h.execution_mode,
        model: h.model,
        deviceName: h.device_name,
        images: h.images,
        resume: { kind: h.kind, kwargs: h.kwargs, checkpoint: h.checkpoint },
      });
      // The claim moves with the run: the old replica's is replaced (its heartbeat then lets go of it)
      run.claimValue = `${cluster.podId}/${run.runId}`;
      await cluster.own(`${CLAIM_PREFIX}${run.conversationId}`, OWN_TTL, run.claimValue).catch(() => {});
      this.byId.set(run.runId, run);
      this.byConv.set(run.conversationId, run);
      run.start(factory, user);
      return true;
    } catch {
      return false;
    } finally {
      await cluster.unlock(`adopt:${runId}`, lock);
    }
  }
}

export const askRuns = new AskRunRegistry();
