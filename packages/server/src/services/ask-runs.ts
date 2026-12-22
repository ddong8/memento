// Background Ask runs, SSE replay, cross-replica Redis Stream mirror & rolling handover
// (server/server/services/ask_runs.py).
// Uses the exact same Redis keys/channels ("memento:cl:askrun-*") as Python so mixed replicas interoperate.
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { AUTH_USER_COLUMNS, hydrateAuthUser, type UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { users } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { isServerDraining } from "../routes/health";
import { peekFollowups, popFollowups } from "./ask-followups";
import * as rm from "./ask-run-remote";
import { ADOPT_SWEEP_MS, nowSec, RemoteRun, type AskRunInit, type AskRunResumeSpec, type AskRunStartOpts, type HandoverPayload, type RunResumer, type RunStreamFactory, type RunSummary } from "./ask-run-remote";
import { signTurnAttachments, type ChatAttachment } from "./chat-attachments";
import { cluster, OWN_TTL } from "./cluster";
import { DETACH_DEVICE_TASK } from "./detach";
import { metrics } from "./metrics";
import { normalizeLiveActivityEngine, pushLiveActivityEvent } from "./notify";
import { mediaUrlEpoch, signMediaUrl } from "./storage";
import { logServerDiagIfUnexpected } from "../diag-log";

export { isPingFrame, parseSseData, reconstructHandoverState, RemoteRun, shouldDeferSiblingAdopt } from "./ask-run-remote";
export type { AskRunInit, AskRunResumeSpec, AskRunStartOpts, HandoverPayload, ReconstructedHandoverState, RemoteRunState, RunResumer, RunStreamFactory, RunSummary, SiblingAdoptCheck } from "./ask-run-remote";

export class RunConflict extends Error {
  constructor(msg = "run already active") {
    super(msg);
    this.name = "RunConflict";
  }
}

export const PROCESS_STARTED_AT = Date.now();

/** A run that hasn't sent even a ping for this long is stuck (one waiting on a device pings every 15 s): it is ended. */
export let STALL_SECONDS = 900;
export const STALLED = "这次回答超过 15 分钟没有任何进展，已停止";

/** For tests */
export function setStallSeconds(v: number): void {
  STALL_SECONDS = v;
}

interface Waiter {
  resolve: () => void;
  timer?: ReturnType<typeof setTimeout>;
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
  readonly attachments: ChatAttachment[];
  readonly startedAt: number;
  finishedAt: number | null = null;
  lastActiveAt: number;
  status: "running" | "done" | "error" | "cancelled" | "handed_over" = "running";
  error: string | null = null;
  currentStep = "正在启动任务...";
  stepType = "init";
  private readonly replay: string[] = [];
  private oldest = 0;

  get frames(): string[] {
    return this.replay.slice(this.oldest).concat(this.replay.slice(0, this.oldest));
  }
  readonly abortController = new AbortController();
  checkpoint: Record<string, unknown> = {};
  resumeSpec: AskRunResumeSpec | null = null;
  /** Its claim on the conversation (`<replica>/<run id>`), released at its end; empty when it holds none. */
  claimValue = "";
  private waiters = new Set<Waiter>();
  private donePromise: Promise<void> = Promise.resolve();
  private lastIslandPushMs = 0;
  private stepCount = 1;
  private lastToolName: string | null = null;
  private doneResolve!: () => void;
  private finalized = false;
  private lastStepEventMs = 0;
  private lastIndexRefreshMs = 0;
  private lastMetaMirrorMs = 0;
  private signedMediaEpoch = -1;
  private signedImagesCache: string[] = [];
  private signedAttachmentsCache: ChatAttachment[] | undefined;
  private frameBase = 0;
  anchorToolCallFrame: string | null = null;
  private anchorMirrored = false;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private islandStartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly startedPerfMs = performance.now();
  private firstChunkRecorded = false;

  constructor(
    private readonly deps: Deps,
    private readonly registry: AskRunRegistry,
    opts: AskRunInit,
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
    this.attachments = opts.attachments ?? [];
    this.startedAt = typeof opts.startedAt === "number" && Number.isFinite(opts.startedAt) && opts.startedAt > 0 ? opts.startedAt : nowSec();
    this.lastActiveAt = nowSec();
    if (typeof opts.stepCount === "number" && opts.stepCount > 0) this.stepCount = opts.stepCount;
    if (opts.currentStep) this.currentStep = opts.currentStep;
    if (opts.stepType) this.stepType = opts.stepType;
    if (opts.lastToolName !== undefined) this.lastToolName = opts.lastToolName;
    this.frameBase = Math.max(0, Math.floor(opts.frameOffset ?? 0));
    this.firstChunkRecorded = this.frameBase > 0;
    this.resumeSpec = opts.resume ?? null;
    if (opts.resume?.checkpoint) this.checkpoint = { ...opts.resume.checkpoint };
    this.anchorToolCallFrame = opts.anchorToolCallFrame ? rm.stripFrameIdPrefix(opts.anchorToolCallFrame) : rm.buildAnchorToolCallFrame(this.checkpoint);
    this.donePromise = new Promise((res) => {
      this.doneResolve = res;
    });
  }

  get done(): boolean {
    return this.status !== "running";
  }

  /** Monotonic 1-based sequence number of the last emitted frame (or frameBase before any local frame). */
  get nextFrameSeq(): number {
    return this.frameBase + this.replay.length;
  }

  get currentStepCount(): number {
    return this.stepCount;
  }

  get currentToolName(): string | null {
    return this.lastToolName;
  }

  private liveActivityPayload(status: string, currentStep: string) {
    return {
      status,
      currentStep,
      stepCount: this.stepCount,
      toolName: this.lastToolName || null,
      elapsedSeconds: Math.max(0, Math.round(nowSec() - this.startedAt)),
      title: this.title || this.question.slice(0, 40),
      engine: normalizeLiveActivityEngine(this.executionMode, this.model),
      model: this.model,
      deviceName: this.deviceName || "云端",
      startedAtEpoch: this.startedAt,
    };
  }

  private signedMedia(): { images: string[]; attachments: ChatAttachment[] | undefined } {
    const ep = mediaUrlEpoch();
    if (ep !== this.signedMediaEpoch) {
      this.signedMediaEpoch = ep;
      this.signedImagesCache = this.images.map((i) => signMediaUrl(i, this.deps.settings.secretKey));
      this.signedAttachmentsCache = this.attachments.length
        ? signTurnAttachments(this.attachments, this.deps.settings.secretKey)
        : undefined;
    }
    return { images: this.signedImagesCache, attachments: this.signedAttachmentsCache };
  }

  summary(): RunSummary {
    const elapsed = Math.round(((this.finishedAt ?? nowSec()) - this.startedAt) * 10) / 10;
    const { images, attachments } = this.signedMedia();
    return {
      conversation_id: this.conversationId,
      title: this.title || (this.question ? this.question.slice(0, 40) : ""),
      question: this.question,
      images,
      ...(attachments ? { attachments } : {}),
      execution_mode: this.executionMode,
      model: this.model,
      device_name: this.deviceName,
      started_at: this.startedAt,
      finished_at: this.finishedAt,
      elapsed_seconds: elapsed,
      done: this.status !== "running" && this.status !== "handed_over",
      cancelled: this.status === "cancelled",
      failed: this.status === "error",
      current_step: this.status === "handed_over" ? rm.HANDING_OVER_STEP : this.currentStep,
      step_type: this.stepType,
      tool_name: this.lastToolName,
      step_count: this.stepCount,
      events: this.nextFrameSeq,
    };
  }

  private notifyWaiters(): void {
    for (const w of this.waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.resolve();
    }
    this.waiters.clear();
  }

  private waitForUpdate(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.waiters.delete(w);
        if (w.timer) clearTimeout(w.timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const w: Waiter = { resolve: finish };
      w.timer = setTimeout(finish, timeoutMs);
      this.waiters.add(w);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  private pushFrame(frame: string): void {
    this.lastActiveAt = nowSec();
    if (this.replay.length >= rm.MAX_FRAMES) {
      this.replay[this.oldest] = frame;
      this.oldest = (this.oldest + 1) % rm.MAX_FRAMES;
      this.frameBase++;
    } else this.replay.push(frame);
    const seq = this.frameBase + this.replay.length;
    const before = `${this.stepType}|${this.currentStep}`;
    const state = { title: this.title, checkpoint: this.checkpoint, stepType: this.stepType, currentStep: this.currentStep, stepCount: this.stepCount, lastToolName: this.lastToolName };
    const inspected = rm.inspectRunFrame(state, frame);
    Object.assign(this, { title: state.title, checkpoint: state.checkpoint, stepType: state.stepType, currentStep: state.currentStep, stepCount: state.stepCount, lastToolName: state.lastToolName });
    if (!this.anchorToolCallFrame) {
      this.anchorToolCallFrame = rm.isToolCallFrame(frame) ? rm.stripFrameIdPrefix(frame) : rm.buildAnchorToolCallFrame(this.checkpoint);
    }
    const anchorToMirror = this.anchorToolCallFrame && !this.anchorMirrored ? this.anchorToolCallFrame : null;
    if (anchorToMirror) this.anchorMirrored = true;

    if (!this.firstChunkRecorded && inspected.isContentChunk) {
      this.firstChunkRecorded = true;
      metrics.recordSseFirstChunk(performance.now() - this.startedPerfMs);
    }
    const nowMs = Date.now();
    if (inspected.liveActivityStatus && (inspected.liveActivityForce || nowMs - this.lastIslandPushMs >= 5000)) {
      this.lastIslandPushMs = nowMs;
      void pushLiveActivityEvent(this.deps, this.userId, this.conversationId, "update", this.liveActivityPayload(inspected.liveActivityStatus, this.currentStep));
    }
    const stateChanged = `${this.stepType}|${this.currentStep}` !== before;
    if (!this.done && stateChanged && (nowMs - this.lastStepEventMs >= 1800 || ["tool", "background", "error"].includes(this.stepType))) {
      this.lastStepEventMs = nowMs;
      rm.publishStepSummary(this.userId, this.summary());
    }
    const shouldRefreshIndex = this.status === "running" && nowMs - this.lastIndexRefreshMs >= rm.INDEX_REFRESH_MS;
    if (shouldRefreshIndex) this.lastIndexRefreshMs = nowMs;
    const shouldMirrorMeta = stateChanged || Boolean(anchorToMirror) || shouldRefreshIndex || this.done || nowMs - this.lastMetaMirrorMs >= 1000;
    if (shouldMirrorMeta) this.lastMetaMirrorMs = nowMs;
    rm.mirrorRunFrame({
      runId: this.runId, conversationId: this.conversationId, userId: this.userId, requestId: this.requestId,
      startedAt: this.startedAt, lastActiveAt: this.lastActiveAt, seq, frame,
      summaryJson: shouldMirrorMeta ? JSON.stringify(this.summary()) : null,
      shouldRefreshIndex, isCurrentLocal: shouldRefreshIndex && this.registry.getLocalForConv(this.conversationId) === this,
      anchorToolCall: anchorToMirror,
    });
    this.notifyWaiters();
  }

  private mirrorMeta(refreshFramesTtl = false): void {
    const nowMs = Date.now();
    this.lastMetaMirrorMs = nowMs;
    if (this.status === "running") this.lastIndexRefreshMs = nowMs;
    rm.mirrorRunMeta({
      runId: this.runId, conversationId: this.conversationId, userId: this.userId, requestId: this.requestId,
      startedAt: this.startedAt, lastActiveAt: this.lastActiveAt, status: this.status, done: this.done,
      summaryJson: JSON.stringify(this.summary()),
      isCurrentLocal: this.registry.getLocalForConv(this.conversationId) === this,
      refreshFramesTtl, anchorToolCall: this.anchorToolCallFrame,
    });
  }

  /** Renew all cross-replica lookup keys while a run is still alive (even if quiet past 30 min). */
  refreshMirrorIndexes(): void {
    if (this.status !== "running") return;
    this.mirrorMeta(true);
  }

  start(factory: RunStreamFactory, user: UserRow): void {
    this.mirrorMeta();
    rm.publishRunSummary(this.userId, this.summary());
    this.islandStartTimer = setTimeout(() => {
      this.islandStartTimer = null;
      if (this.finalized || this.done) return;
      void pushLiveActivityEvent(
        this.deps,
        this.userId,
        this.conversationId,
        "start",
        this.liveActivityPayload(this.stepType === "init" ? "running" : this.stepType, this.currentStep || "正在启动任务..."),
      );
    }, 1800);
    this.islandStartTimer.unref?.();

    this.stallTimer = setInterval(() => this.checkStall(), Math.min(60_000, Math.max(50, STALL_SECONDS * 250)));
    this.stallTimer.unref?.();
    void (async () => {
      try {
        for await (const frame of factory(this.deps, user, this.abortController.signal)) {
          if (this.finalized) break;
          if (this.abortController.signal.aborted && this.status === "handed_over") break;
          if (rm.isPingFrame(frame)) {
            this.lastActiveAt = nowSec();
            continue;
          }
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

  /** The run's end, once: mirrored, announced, the island closed, readers released. */
  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.islandStartTimer) clearTimeout(this.islandStartTimer);
    this.islandStartTimer = null;
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
    this.finishedAt = nowSec();
    if (this.status !== "handed_over" && this.claimValue) {
      void cluster.disown(`${rm.CLAIM_PREFIX}${this.conversationId}`, this.claimValue).catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.finalize.L355", diagErr); });
    }
    if (this.status !== "handed_over") {
      this.mirrorMeta();
      rm.mirrorRunEnd(this.runId);
      rm.publishRunSummary(this.userId, this.summary());
      const endStatus = this.status === "done" ? "done" : this.status === "cancelled" ? "cancelled" : "error";
      rm.notifyRunEnded(
        this.deps,
        {
          userId: this.userId, conversationId: this.conversationId, status: endStatus,
          stepCount: this.stepCount, lastToolName: this.lastToolName, startedAt: this.startedAt, finishedAt: this.finishedAt,
          title: this.title, question: this.question, executionMode: this.executionMode, model: this.model, deviceName: this.deviceName,
        },
        () => void this.registry.drainFollowupsIfAny(this.conversationId, this.userId),
      );
    }
    this.notifyWaiters();
    this.doneResolve();
    this.registry.schedulePrune(this.runId);
  }

  /** Ends a run silent past STALL_SECONDS: failed, said so to its readers, and the generator told to stop. */
  checkStall(nowS = nowSec()): boolean {
    if (this.done) return false;
    if (nowS - this.lastActiveAt <= STALL_SECONDS) {
      if (Date.now() - this.lastIndexRefreshMs >= rm.INDEX_REFRESH_MS) this.refreshMirrorIndexes();
      return false;
    }
    this.status = "error";
    this.error = STALLED;
    this.pushFrame(`data: ${JSON.stringify({ type: "error", message: STALLED })}\n\n`);
    this.stepType = "error";
    this.currentStep = STALLED;
    this.abortController.abort();
    void this.registry.cancelConversationDeviceTasks(this.conversationId, this.userId).catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.checkStall.L399", diagErr); });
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
    metrics.addActiveRunStream(1);
    try {
      let seq = Math.max(0, Math.floor(fromIndex));
      const anchorFor = rm.createReplayAnchorTracker(fromIndex, this.anchorToolCallFrame);
      if (seq < this.frameBase) {
        for await (const item of rm.replayFramesFromRedis(this.runId, seq, this.frameBase, signal)) {
          const anchor = anchorFor(item.seq, item.frame);
          if (anchor) yield anchor;
          seq = Math.max(seq, item.seq);
          yield item.frame;
        }
        if (seq < this.frameBase) seq = this.frameBase;
      }
      while (true) {
        if (signal?.aborted) return;
        while (seq < this.frameBase + this.replay.length) {
          const localIdx = seq - this.frameBase;
          if (localIdx < 0) {
            seq = this.frameBase;
            continue;
          }
          const raw = this.replay[(this.oldest + localIdx) % rm.MAX_FRAMES]!;
          seq++;
          const anchor = anchorFor(seq, raw);
          if (anchor) yield anchor;
          yield raw.startsWith("id: ") ? raw : `id: ${seq}\n${raw}`;
        }
        if (this.done) return;
        const before = this.frameBase + this.replay.length;
        await this.waitForUpdate(rm.IDLE_HEARTBEAT_MS, signal);
        if (signal?.aborted) return;
        if (this.frameBase + this.replay.length === before && !this.done) {
          yield ": heartbeat\n\n";
        }
      }
    } finally {
      metrics.addActiveRunStream(-1);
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
  private draining = false;
  private adoptSweepTimer: ReturnType<typeof setInterval> | null = null;
  private followupRunner: ((deps: Deps, convId: string, userId: string, text: string) => Promise<void>) | null = null;

  isDraining(): boolean {
    return this.draining || isServerDraining();
  }

  resetDrainingForTests(): void {
    this.draining = false;
  }

  /** Number of non-terminal Ask runs currently active on this replica. */
  localActiveCount(): number {
    let n = 0;
    for (const r of this.byId.values()) {
      const s = r.summary();
      if (!r.done && !s.cancelled) n++;
    }
    return n;
  }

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
    cluster.on(rm.CH_HANDOVER, async (_ch, msg) => {
      if (this.isDraining() || msg.origin === cluster.podId) return;
      const runId = String(msg.run_id ?? "");
      if (!runId) return;
      const deferred = rm.shouldDeferSiblingAdopt({
        myBuildSha: this.depsRef?.settings.buildSha ?? "",
        myStartedAt: PROCESS_STARTED_AT,
        sourceBuildSha: typeof msg.source_build_sha === "string" ? msg.source_build_sha : null,
        sourceStartedAt: typeof msg.source_started_at === "number" ? msg.source_started_at : null,
      });
      if (deferred) {
        await new Promise<void>((res) => {
          const t = setTimeout(res, rm.SIBLING_ADOPT_DEFER_MS);
          t.unref?.();
        });
        if (this.isDraining()) return;
      }
      await this.tryAdopt(runId, { deferred });
    });
    cluster.onStart(async () => {
      await this.adoptPendingHandovers();
    });
    this.adoptSweepTimer = setInterval(() => void this.adoptPendingHandovers(), ADOPT_SWEEP_MS);
    this.adoptSweepTimer.unref?.();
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
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-runs.drainFollowupsIfAny.L544", diagErr);
    }
  }

  schedulePrune(runId: string): void {
    const t = setTimeout(() => {
      const run = this.byId.get(runId);
      if (!run || !run.done) return;
      this.byId.delete(runId);
      if (this.byConv.get(run.conversationId) === run) this.byConv.delete(run.conversationId);
      if (run.requestId && this.byReq.get(run.requestId) === run) this.byReq.delete(run.requestId);
    }, rm.RETENTION_MS);
    t.unref?.();
  }

  private async isRemoteAlive(remote: RemoteRun): Promise<boolean> {
    if (remote.podId === cluster.podId) {
      const local = this.byConv.get(remote.conversationId);
      return Boolean(local && local.runId === remote.runId);
    }
    const holder = await cluster.owner(`${rm.CLAIM_PREFIX}${remote.conversationId}`).catch(() => null);
    if (holder === `${remote.podId}/${remote.runId}`) return true;
    const suffix = `/${remote.runId}`;
    if (holder && holder.endsWith(suffix)) {
      const holderPod = holder.slice(0, -suffix.length);
      if (holderPod === cluster.podId) {
        const local = this.byId.get(remote.runId);
        return Boolean(local && !local.done);
      }
      if (holderPod) {
        remote.podId = holderPod;
        return true;
      }
    }
    if (!remote.podId) return false;
    return cluster.alive(remote.podId, 800).catch(() => false);
  }

  private createRemoteRun(runId: string, meta: Record<string, string>): RemoteRun {
    return new RemoteRun(
      runId,
      meta,
      async (remote) => {
        if (await this.isRemoteAlive(remote)) return "running";
        const r = cluster.redis;
        if (r && (await r.exists(rm.K_HANDOVER + remote.runId).catch(() => 0))) return "handing_over";
        return "lost";
      },
      () => {
        const blocking = cluster.blockingClient();
        return blocking;
      },
    );
  }

  private async resolveRemoteRunId(convId: string): Promise<string | null> {
    const r = cluster.redis;
    if (!r) return null;
    try {
      const curId = await r.get(rm.K_CUR + convId);
      if (curId) return curId;
      const holder = await cluster.owner(`${rm.CLAIM_PREFIX}${convId}`).catch(() => null);
      if (holder) {
        const slash = holder.indexOf("/");
        const runId = slash >= 0 ? holder.slice(slash + 1) : "";
        if (runId) return runId;
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-runs.resolveRemoteRunId.L612", diagErr);
    }
    return null;
  }

  private async readRemoteMeta(runId: string): Promise<RemoteRun | null> {
    const r = cluster.redis;
    if (!r) return null;
    try {
      const meta = await r.hgetall(rm.K_META + runId);
      if (!meta || !meta.summary || !meta.user_id) return null;
      const remote = this.createRemoteRun(runId, meta);
      if (!remote.done && !(await this.isRemoteAlive(remote))) {
        if (await r.exists(rm.K_HANDOVER + runId)) remote.markHandingOver();
        else remote.markLost();
      } else if (!remote.done && remote.conversationId) {
        void r.set(rm.K_CUR + remote.conversationId, remote.runId, "EX", rm.MIRROR_TTL_S, "NX").catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.readRemoteMeta.L629", diagErr); });
      }
      return remote;
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-runs.readRemoteMeta", diagErr, { runId });
      return null;
    }
  }

  start(deps: Deps, convId: string, user: UserRow, question: string, factory: RunStreamFactory, opts: AskRunStartOpts & { requestId: string | null | undefined }): Promise<AskRun | RemoteRun>;
  start(deps: Deps, convId: string, user: UserRow, question: string, factory: RunStreamFactory, opts?: AskRunStartOpts & { requestId?: undefined }): Promise<AskRun>;
  async start(deps: Deps, convId: string, user: UserRow, question: string, factory: RunStreamFactory, opts: AskRunStartOpts = {}): Promise<AskRun | RemoteRun> {
    this.bindDeps(deps);
    if (opts.requestId) {
      const existingReq = this.byReq.get(opts.requestId);
      if (existingReq && existingReq.userId === user.id) return existingReq;
      const r = cluster.redis;
      if (r) {
        try {
          const remoteRunId = await r.get(`${rm.K_REQ}${user.id}:${opts.requestId}`);
          if (remoteRunId) {
            const localById = this.byId.get(remoteRunId);
            if (localById && localById.userId === user.id) return localById;
            const remote = await this.readRemoteMeta(remoteRunId);
            if (remote && remote.userId === user.id) return remote;
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("ask-runs.start.L654", diagErr);
        }
      }
    }
    const existing = this.byConv.get(convId);
    if (existing && !existing.done) throw new RunConflict();

    if (cluster.available && cluster.redis) {
      try {
        const curId = await this.resolveRemoteRunId(convId);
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
      attachments: opts.attachments,
      resume: opts.resume,
    });
    const claimValue = `${cluster.podId}/${run.runId}`;
    if (!(await this.claimConversation(convId, claimValue))) throw new RunConflict();
    const raced = this.byConv.get(convId);
    if (raced && !raced.done) {
      await cluster.disown(`${rm.CLAIM_PREFIX}${convId}`, claimValue).catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.start.L691", diagErr); });
      throw new RunConflict();
    }
    run.claimValue = claimValue;
    this.byId.set(run.runId, run);
    this.byConv.set(convId, run);
    if (run.requestId) this.byReq.set(run.requestId, run);
    run.start(factory, user);
    return run;
  }

  private async claimConversation(convId: string, value: string): Promise<boolean> {
    const key = `${rm.CLAIM_PREFIX}${convId}`;
    if (await cluster.claim(key, OWN_TTL, value)) return true;
    const holder = (await cluster.owner(key)) ?? "";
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
    return cluster.transfer(key, holder, value, OWN_TTL);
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
        const curId = await this.resolveRemoteRunId(convId);
        if (curId && (curId !== local?.runId || local.status === "handed_over")) {
          const remote = await this.readRemoteMeta(curId);
          if (remote) return remote;
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask-runs.getForConversation.L744", diagErr);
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
        const remotes = await rm.loadRemoteRunsForUser(
          r,
          userId,
          (id) => {
            const existing = byIdMap.get(id);
            return Boolean(existing && (!(existing instanceof AskRun) || existing.status !== "handed_over"));
          },
          (id, rec) => this.createRemoteRun(id, rec),
          (remote) => this.isRemoteAlive(remote),
        );
        for (const remote of remotes) byIdMap.set(remote.runId, remote);
      } catch (err) {
        logWarnThrottled("ask-runs:remote-cancel", "Remote ask-run list via Redis failed", { err: formatErr(err) });
      }
    }
    const newest = new Map<string, AskRun | RemoteRun>();
    for (const item of byIdMap.values()) {
      const cur = newest.get(item.conversationId);
      if (!cur || item.startedAt > cur.startedAt) newest.set(item.conversationId, item);
    }
    const out: RunSummary[] = [];
    for (const item of newest.values()) {
      const sum = item.summary();
      if (onlyActive && sum.done) continue;
      out.push(sum);
    }
    return out.sort((a, b) => a.started_at - b.started_at);
  }

  /** R-STOP-ALL-AGENTS: cancel both local/remote AskRun and any underlying DeviceTask for this conversation. */
  async cancelConversationDeviceTasks(convId: string, userId: string): Promise<string[]> {
    if (!this.depsRef) return [];
    return rm.cancelDeviceTasksInDb(this.depsRef, convId, userId);
  }

  async cancel(runIdOrConvId: string, userId: string): Promise<{ cancelled: boolean; run_id?: string; cancelled_tasks: string[] }> {
    const local = this.byId.get(runIdOrConvId) ?? this.byConv.get(runIdOrConvId) ?? null;
    if (local && local.userId === userId && !local.done) {
      await local.cancel();
      return { cancelled: true, run_id: local.runId, cancelled_tasks: [] };
    }

    let remoteCancelled = false;
    let resolvedConvId = normalizeUuid(runIdOrConvId) ? runIdOrConvId : null;
    let resolvedRunId: string | undefined;
    const r = cluster.redis;
    if (r) {
      try {
        let rid = runIdOrConvId;
        if (resolvedConvId) {
          const cur = await this.resolveRemoteRunId(resolvedConvId);
          if (cur) rid = cur;
        }
        const remote = await this.readRemoteMeta(rid);
        if (remote && remote.userId === userId) {
          resolvedConvId = remote.conversationId;
          resolvedRunId = remote.runId;
          remoteCancelled = await rm.cancelRemoteRunInRedis(r, remote, userId);
        }
      } catch (err) {
        logWarnThrottled("ask-runs:remote-cancel", "Remote ask-run cancel via Redis failed", { err: formatErr(err) });
      }
    }

    const cancelledTasks = resolvedConvId ? await this.cancelConversationDeviceTasks(resolvedConvId, userId) : [];
    if (resolvedConvId && this.depsRef) {
      void pushLiveActivityEvent(this.depsRef, userId, resolvedConvId, "end", { status: "cancelled", currentStep: "已停止" });
      void popFollowups(userId, resolvedConvId);
    }
    return { cancelled: remoteCancelled || cancelledTasks.length > 0, run_id: resolvedRunId, cancelled_tasks: cancelledTasks };
  }

  /** Rolling deployment graceful drain: hand over resumable runs to surviving replicas. */
  async drain(): Promise<void> {
    this.draining = true;
    if (this.adoptSweepTimer) {
      clearInterval(this.adoptSweepTimer);
      this.adoptSweepTimer = null;
    }
    const running = [...this.byId.values()].filter((r) => !r.done);
    if (!running.length) return;
    const r = cluster.redis;
    const sourceBuildSha = this.depsRef?.settings.buildSha ?? "";
    const toHandOver: { run: AskRun; resumeSpec: AskRunResumeSpec }[] = [];
    for (const run of running) {
      if (run.resumeSpec && r) {
        run.status = "handed_over";
        run.abortController.abort(DETACH_DEVICE_TASK);
        metrics.recordHandoverDrain();
        toHandOver.push({ run, resumeSpec: run.resumeSpec });
      } else if (run.resumeSpec) {
        run.status = "handed_over";
        run.abortController.abort(DETACH_DEVICE_TASK);
      } else {
        await run.cancel("服务重启，任务已中断").catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.drain.L852", diagErr); });
      }
    }
    // Flush any queued frame/meta writes BEFORE publishing CH_HANDOVER so the adopting replica
    // never reads K_FRAMES ahead of trailing unflushed frames.
    await cluster.flush().catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.drain.preHandoverFlush", diagErr); });
    for (const { run, resumeSpec } of toHandOver) {
      await rm.writeHandoverToRedis(r!, rm.buildHandoverPayload(run, resumeSpec, sourceBuildSha, PROCESS_STARTED_AT));
    }
    await cluster.flush().catch((diagErr) => { logServerDiagIfUnexpected("ask-runs.drain.L855", diagErr); });
    await Promise.allSettled(running.map((item) => item.waitDone(4000)));
  }

  async adoptPendingHandovers(): Promise<void> {
    if (this.isDraining()) return;
    const r = cluster.redis;
    if (!r || !this.depsRef) return;
    try {
      const ids = await r.smembers(rm.K_HANDOVERS);
      for (const id of ids) {
        if (this.isDraining()) return;
        if (!(await r.exists(rm.K_HANDOVER + id))) {
          await r.srem(rm.K_HANDOVERS, id);
          continue;
        }
        await this.tryAdopt(id);
      }
    } catch (err) {
      logWarnThrottled("ask-runs:adopt-sweep", "Pending handover sweep failed", { err: formatErr(err) });
    }
  }

  async tryAdopt(runId: string, opts?: { deferred?: boolean }): Promise<boolean> {
    if (this.isDraining()) return false;
    const r = cluster.redis;
    if (!r || !this.depsRef) return false;
    const lock = await cluster.tryLock(`adopt:${runId}`, 30);
    if (!lock) return false;
    const adoptStarted = performance.now();
    try {
      if (this.isDraining()) return false;
      const raw = await r.get(rm.K_HANDOVER + runId);
      if (!raw) return false;
      const h = JSON.parse(raw) as HandoverPayload;
      const resumer = this.resumers[h.kind];
      if (!resumer) return false;
      const [userRow] = await this.depsRef.db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, h.user_id)).limit(1);
      if (!userRow) return false;
      const user = hydrateAuthUser(userRow);
      if (this.isDraining()) return false;

      const { frameOffset, prevSummary, mergedCheckpoint, anchorToolCallFrame } = await rm.loadAdoptContext(r, runId, h);
      if (this.isDraining()) return false;

      const factory = resumer(h.kwargs, mergedCheckpoint);
      const run = new AskRun(this.depsRef, this, rm.buildAdoptedRunInit(h, prevSummary, frameOffset, mergedCheckpoint, anchorToolCallFrame));
      run.claimValue = `${cluster.podId}/${run.runId}`;
      const claimKey = rm.CLAIM_PREFIX + run.conversationId;
      const holder = await cluster.owner(claimKey);
      if (holder && !holder.endsWith("/" + run.runId)) return false;
      if (holder ? !(await cluster.transfer(claimKey, holder, run.claimValue))
        : !(await cluster.claim(claimKey, OWN_TTL, run.claimValue))) return false;
      await rm.commitAdoptedMeta(r, {
        runId: run.runId,
        conversationId: run.conversationId,
        userId: run.userId,
        requestId: run.requestId,
        lastActiveAt: run.lastActiveAt,
        summary: run.summary(),
        anchorToolCall: run.anchorToolCallFrame,
      });

      this.byId.set(run.runId, run);
      this.byConv.set(run.conversationId, run);
      if (run.requestId) this.byReq.set(run.requestId, run);
      run.start(factory, user);

      await r.del(rm.K_HANDOVER + runId);
      await r.srem(rm.K_HANDOVERS, runId);
      const isDeferred =
        opts?.deferred ??
        rm.shouldDeferSiblingAdopt({
          myBuildSha: this.depsRef.settings.buildSha ?? "",
          myStartedAt: PROCESS_STARTED_AT,
          sourceBuildSha: h.source_build_sha ?? null,
          sourceStartedAt: h.source_started_at ?? null,
        });
      metrics.recordHandoverAdopt(performance.now() - adoptStarted, isDeferred);
      return true;
    } catch (err) {
      metrics.recordHandoverFailure();
      logWarnThrottled("ask-runs:try-adopt", "Failed to adopt handed-over ask run", { run_id: runId, err: formatErr(err) });
      return false;
    } finally {
      await cluster.unlock(`adopt:${runId}`, lock);
    }
  }
}

export const askRuns = new AskRunRegistry();
