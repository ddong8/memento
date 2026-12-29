import { type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

import {
  AgentEventLog,
  AgyCliStreamParser,
  ClaudeStreamParser,
  CodexStreamParser,
  UniversalStreamParser,
  cleanSessionId,
  type AgentEvent,
} from "./agent-stream.js";
import {
  discoverAntigravityEnv,
  ensureOfficialAgyCli,
  extractUserTitleFromText,
  selectAntigravityAppDataDir,
  type AntigravityAppDataDir,
} from "./antigravity.js";
import { ensureProjectBlueprint } from "./blueprint-auto.js";
import { isModelLimited, nextModel, type LimitAgent, type ModelChoice } from "./model-limits.js";
import { invalidateCodexRateLimitsCache, probeAllQuotas } from "./quotas.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { executionEnvironment, killProcessTree, withExeDirOnPath } from "./exec-env.js";
import { HookBridge, type ToolUse } from "./hook-bridge.js";
import { syncWorkbuddySessionToDesktop, type WorkbuddyGatewayHandle } from "./workbuddy.js";
import { IdleCompactor } from "./claude-cache.js";
import { CodexIdleCompactor } from "./codex-compact.js";
import { fetchCodexSession, fetchWorkbuddySession, findClaudeSession } from "./session-sync.js";
import { executorDenyReason, executorOnlyEdits, SourceExecBridge } from "./source-exec.js";
import { TaskWorktree } from "./worktree.js";
import { TurnCheckpoint } from "./git-checkpoint.js";
import { taskRefusal } from "./managed-policy.js";
import { finishWorkspace, toSourcePaths, type Relay, type WorkspaceRun, type WorkspaceSpec } from "./workspace-sync.js";

export * from "./task-adapters.js";
export { MAX_TASK_OUTPUT_CHARS, appendCappedOutput, resolveAgentExecutable, type ResolvedAgentExecutable } from "./task-runner-process.js";
export {
  cleanupExpiredImageDirs,
  localAttachmentPaths,
  localImagePaths,
  materializeTaskImagesWithPaths,
  resolveAttachmentBaseDir,
  resolveImageBaseDir,
} from "./task-runner-attachments.js";

import {
  SESSION_UNAVAILABLE,
  antigravityAcpArgs,
  antigravityArgs,
  claudeClientEnv,
  claudeUserMessage,
  normalizePermissionMode,
  smartTruncateOutput,
  taskFinishedMessage,
  type RunSpec,
  type Send,
  type TaskChunkMessage,
  type TaskDispatch,
} from "./task-adapters.js";
import { appendCappedOutput, runTaskProcess } from "./task-runner-process.js";
import { materializeTaskAttachments, materializeTaskImagesWithPaths } from "./task-runner-attachments.js";
import {
  ANTIGRAVITY_CLI_INSTALL_HELP,
  evaluateTaskOutcome,
  runAgentRecoveryRetries,
  type RetryState,
} from "./task-runner-retries.js";
import {
  buildFinalTaskFinishedMessage,
  prepareOfficialAgyCliLaunch,
  resolveTaskLaunchSpec,
} from "./task-runner/agent-launch.js";
import { createWorkbuddyDesktopSync, syncAntigravityDesktopSession, type WorkbuddyDesktopSyncHandle } from "./task-runner/desktop-sync.js";
import { WorkbuddyGatewayPool, type TaskSessionEntry } from "./task-runner/gateway-pool.js";
import { formatInputEcho, TaskLogBuffer } from "./task-runner/log-buffer.js";
import {
  cleanupUnfinishedIsolation,
  finalizeTurnCheckpointAndWorktree,
  prepareTaskPromptAndEnv,
  prepareTaskWorkspace,
} from "./task-runner/workspace-prep.js";

/** Coalesce rapid streaming task_chunk frames per (taskId, stream) before sending over WS. */
const CHUNK_FLUSH_MS = 40;
const CHUNK_FLUSH_BYTES = 16 * 1024;

export interface TaskInputMediaOptions {
  displayText?: string;
  conversationId?: string;
  images?: string[];
  imageNames?: string[];
  attachments?: unknown[];
  displayImages?: string[];
  displayAttachments?: unknown[];
}

export class TaskRunner {
  private readonly running = new Map<string, ChildProcess>();
  private readonly taskPids = new Map<string, number>();
  private readonly outputs = new Map<string, { stdout: string; stderr: string }>();
  /** Claude tasks keep stdin open for follow-up instructions until their run ends. */
  private readonly steerInputs = new Map<string, NodeJS.WritableStream & { writable: boolean }>();
  private readonly claudeTasks = new Set<string>();
  /** Claude tasks: answers one of the questions Claude asked; false when none is waiting. */
  private readonly answerers = new Map<string, (questionId: string | undefined, text: string) => boolean>();
  /** Tasks run by memento's own runners (Codex, Antigravity, WorkBuddy), which take answers as memento_answer lines. */
  private readonly runnerTasks = new Set<string>();
  /** Agents that don't read stdin while they run (Google's agy CLI, the native CodeBuddy CLI, others): follow-ups wait for the next message. */
  private readonly noSteerTasks = new Set<string>();
  private readonly eventLogs = new Map<string, AgentEventLog>();
  /** Per running task: its agent, the session it runs and, for WorkBuddy, the file of the gateway it is on. */
  private readonly taskSessions = new Map<string, TaskSessionEntry>();
  /** Post-task delayed cleanup timers, unref'd and cleared on dispose. */
  private readonly cleanupTimers = new Set<NodeJS.Timeout>();
  private readonly cancelledTasks = new Set<string>();
  /** Task-level AbortControllers covering both pre-run preparation (workspace/session/attachment downloads) and execution. */
  private readonly taskControllers = new Map<string, AbortController>();
  private readonly processControllers = new Map<string, AbortController>();
  private readonly logBuffer = new TaskLogBuffer();
  private readonly pendingChunks = new Map<
    string,
    { taskId: string; stream: "stdout" | "stderr"; text: string; timer?: NodeJS.Timeout }
  >();
  private readonly gatewayPool: WorkbuddyGatewayPool;
  private hookBridge: HookBridge | undefined;
  /** The agent's `memento-source`: its commands run on the device the code is on. */
  private sourceExec: SourceExecBridge | undefined;
  /** Tasks whose code is on another device: this one only edits it (the command to use instead, the device's name). */
  private readonly editOnly = new Map<string, { command: string; source: string }>();
  /** Compacts the Claude sessions memento ran once they sit idle, before their cache runs out (as Claude Code's terminal does). */
  private readonly idleCompactor: IdleCompactor;
  /** Compacts the Codex sessions memento ran once they sit idle with a large context. */
  private readonly codexIdleCompactor: CodexIdleCompactor;
  /** Tasks taken and not over yet, from receipt (preparing a workspace, waiting to start) to the end. */
  private readonly accepted = new Set<string>();
  /** Requests to the server over this device's connection: fetching code that lives on another device. */
  relay: Relay | undefined;
  /** Downloads a server-hosted file (e.g. signed `/api/media/file/...` chat attachment) over the configured server route. */
  fetchServerFile: ((urlPath: string, signal?: AbortSignal) => Promise<Buffer>) | undefined;
  /** Streams a server-hosted file straight to `destPath` on disk (preferred for large attachments up to 500 MB+). */
  downloadServerFile: ((urlPath: string, destPath: string, signal?: AbortSignal) => Promise<number>) | undefined;

  constructor(
    private readonly send: Send,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.gatewayPool = new WorkbuddyGatewayPool((m) => this.log(m));
    this.idleCompactor = new IdleCompactor((m) => this.log(m), { findSession: (id) => findClaudeSession(id) });
    this.codexIdleCompactor = new CodexIdleCompactor((m) => this.log(m));
  }

  private emitChunkNow(taskId: string, stream: "stdout" | "stderr", text: string): TaskChunkMessage {
    const cancelled = this.cancelledTasks.has(taskId);
    const msg = this.logBuffer.nextChunk(taskId, stream, text, !cancelled);
    if (!cancelled) this.send(msg as unknown as Record<string, unknown>);
    return msg;
  }

  private flushChunkKey(key: string): void {
    const entry = this.pendingChunks.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pendingChunks.delete(key);
    if (!entry.text) return;
    this.emitChunkNow(entry.taskId, entry.stream, entry.text);
  }

  /** Flushes pending batched chunks for a task (or one stream) immediately, preserving arrival order. */
  flushTaskChunks(taskId: string, stream?: "stdout" | "stderr"): void {
    if (stream) {
      this.flushChunkKey(`${taskId}\0${stream}`);
      return;
    }
    const prefix = `${taskId}\0`;
    for (const key of [...this.pendingChunks.keys()]) {
      if (key.startsWith(prefix)) this.flushChunkKey(key);
    }
  }

  private clearPendingChunks(taskId?: string): void {
    if (!taskId) {
      for (const entry of this.pendingChunks.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      this.pendingChunks.clear();
      return;
    }
    const prefix = `${taskId}\0`;
    for (const [key, entry] of [...this.pendingChunks.entries()]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pendingChunks.delete(key);
    }
  }

  /** Coalesces rapid streaming output chunks per `(taskId, stream)` behind a 40ms / 16KB buffer. */
  enqueueChunk(taskId: string, stream: "stdout" | "stderr", text: string): void {
    if (!text || this.cancelledTasks.has(taskId)) return;
    const key = `${taskId}\0${stream}`;
    let entry = this.pendingChunks.get(key);
    if (!entry) {
      entry = { taskId, stream, text: "" };
      this.pendingChunks.set(key, entry);
    }
    entry.text += text;
    if (entry.text.length >= CHUNK_FLUSH_BYTES) {
      this.flushChunkKey(key);
    } else if (!entry.timer) {
      entry.timer = setTimeout(() => this.flushChunkKey(key), CHUNK_FLUSH_MS);
      entry.timer.unref?.();
    }
  }

  sendChunk(taskId: string, stream: "stdout" | "stderr", text: string): TaskChunkMessage {
    this.flushTaskChunks(taskId, stream);
    return this.emitChunkNow(taskId, stream, text);
  }

  getBufferedChunks(taskId: string, fromSeq = 1): TaskChunkMessage[] {
    return this.logBuffer.getBuffered(taskId, fromSeq);
  }

  resendBufferedChunks(taskId: string, fromSeq = 1): number {
    const toResend = this.getBufferedChunks(taskId, fromSeq);
    for (const msg of toResend) this.send(msg as unknown as Record<string, unknown>);
    return toResend.length;
  }

  clearTaskLogBuffer(taskId: string): void {
    this.clearPendingChunks(taskId);
    this.logBuffer.clear(taskId);
  }

  get runningTaskIds(): string[] {
    return [...this.running.keys()];
  }

  /** Every task this daemon has on hand: started, or taken and still getting ready. */
  get activeTaskIds(): string[] {
    return [...new Set([...this.accepted, ...this.running.keys()])];
  }

  /**
   * The gateway memento serves for a WorkBuddy task in `workDir` (null: none, the runner looks for the app's).
   * A session to resume that ran in another directory is copied over first, since a gateway only finds its own.
   */
  private workbuddyGateway(
    taskId: string,
    workDir: string | undefined,
    sessionId: string,
  ): Promise<{ gateway: WorkbuddyGatewayHandle | null; error?: string }> {
    return this.gatewayPool.acquire(taskId, workDir, sessionId, this.taskSessions);
  }

  /** Stops WorkBuddy gateways no task has used for a while (the daemon runs this every few minutes too). */
  sweepIdleGateways(): void {
    this.gatewayPool.sweepIdle(this.taskSessions);
  }

  emitEvent(taskId: string, event: AgentEvent): void {
    if (this.cancelledTasks.has(taskId)) return;
    this.flushTaskChunks(taskId);
    const row = this.eventLogs.get(taskId)?.add(event) ?? { ...event, at: new Date().toISOString() };
    this.send({ type: "agent_event", task_id: taskId, event: row });
  }

  cancel(taskId: string): boolean {
    if (this.cancelledTasks.has(taskId)) return true;
    // Flush buffered stream chunks into logBuffer before marking cancelled so stdoutSoFar is complete
    // and no chunk timer can ever fire after task_finished.
    this.flushTaskChunks(taskId);
    const proc = this.running.get(taskId);
    const pid = this.taskPids.get(taskId) ?? proc?.pid;
    this.log(`Cancelling task ${taskId} (proc running: ${Boolean(proc)}, pid: ${pid})`);
    this.cancelledTasks.add(taskId);
    this.taskControllers.get(taskId)?.abort(new Error("任务已由用户手动停止"));
    const controller = this.processControllers.get(taskId);
    controller?.abort();
    this.answerers.delete(taskId);
    this.running.delete(taskId);
    this.taskPids.delete(taskId);
    this.steerInputs.delete(taskId);
    this.claudeTasks.delete(taskId);
    this.noSteerTasks.delete(taskId);

    this.gatewayPool.cancelTaskSession(taskId, this.taskSessions);

    if (!controller && (proc || pid)) {
      killProcessTree(proc ?? pid);
    }
    const sessionInfo = this.taskSessions.get(taskId);
    const soFar = this.logBuffer.stdoutSoFar(taskId);
    const events = this.eventLogs.get(taskId)?.events;
    this.send(
      taskFinishedMessage({
        taskId,
        status: "cancelled",
        exitCode: 130,
        error: "任务已由用户手动停止",
        ...(soFar ? { stdout: smartTruncateOutput(soFar) } : {}),
        ...(events?.length ? { events: [...events] } : {}),
        ...(sessionInfo?.sessionId ? { sessionId: sessionInfo.sessionId } : {}),
      }),
    );
    return true;
  }

  private tryInvokeAnswerer(taskId: string, questionId: string | undefined, text: string): boolean {
    const fn = this.answerers.get(taskId);
    if (typeof fn !== "function") return false;
    return Boolean(fn(questionId, text));
  }

  /**
   * A reply from the user. When it answers a question the agent asked (by id, or the one waiting), it goes
   * back the way that agent takes answers: Claude Code over its control channel, memento's runners as a
   * memento_answer line. Anything else steers the running task (with optional materialized images/attachments).
   */
  input(taskId: string, text: string, questionId?: string, media?: TaskInputMediaOptions): void {
    if (this.cancelledTasks.has(taskId)) return;
    const displayText = media?.displayText || text;
    const hasImages = Boolean(media?.images?.length);
    const hasAttachments = Boolean(media?.attachments?.length);
    const displayMedia =
      media?.displayImages?.length || media?.displayAttachments?.length
        ? {
            ...(media.displayImages?.length ? { images: media.displayImages } : {}),
            ...(media.displayAttachments?.length ? { attachments: media.displayAttachments } : {}),
          }
        : undefined;
    if (!hasImages && !hasAttachments) {
      if (this.tryInvokeAnswerer(taskId, questionId, text)) return this.echoInput(taskId, displayText);
    }
    if (this.noSteerTasks.has(taskId)) {
      this.emitEvent(taskId, { kind: "steer", text: displayText, status: "unsupported", ...displayMedia });
      return;
    }
    const sink = this.steerInputs.get(taskId) ?? this.running.get(taskId)?.stdin;
    if (!sink?.writable) {
      this.emitEvent(taskId, { kind: "steer", text: displayText, status: "late", ...displayMedia });
      return;
    }
    const convId = media?.conversationId || taskId;
    const materializedSteerImages = hasImages
      ? materializeTaskImagesWithPaths({
          payload: { images: media!.images, image_names: media!.imageNames },
          prompt: text,
          taskId,
          conversationId: convId,
          log: this.log,
        })
      : { prompt: text, imagePaths: [] as string[] };
    const textAfterImages = materializedSteerImages.prompt;
    const steerImagePaths = materializedSteerImages.imagePaths;

    if (hasAttachments) {
      void materializeTaskAttachments({
        payload: { attachments: media!.attachments },
        prompt: textAfterImages,
        taskId,
        conversationId: convId,
        downloadServerFile: this.downloadServerFile,
        fetchServerFile: this.fetchServerFile,
        signal: this.taskControllers.get(taskId)?.signal,
        log: this.log,
      })
        .then((finalText) => {
          if (this.cancelledTasks.has(taskId)) return;
          if (this.tryInvokeAnswerer(taskId, questionId, finalText)) {
            this.echoInput(taskId, displayText);
            return;
          }
          const liveSink = this.steerInputs.get(taskId) ?? this.running.get(taskId)?.stdin;
          if (!liveSink?.writable) {
            this.emitEvent(taskId, { kind: "steer", text: displayText, status: "late", ...displayMedia });
            return;
          }
          this.writeSteerInput(taskId, liveSink, finalText, displayText, questionId, displayMedia, steerImagePaths);
        })
        .catch((err) => {
          if (this.cancelledTasks.has(taskId)) return;
          this.log(`Failed to materialize mid-run steer attachments for ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
          this.emitEvent(taskId, { kind: "steer", text: displayText, status: "late", ...displayMedia });
        });
      return;
    }

    if (hasImages && this.tryInvokeAnswerer(taskId, questionId, textAfterImages)) {
      return this.echoInput(taskId, displayText);
    }
    this.writeSteerInput(taskId, sink, textAfterImages, displayText, questionId, displayMedia, steerImagePaths);
  }

  private writeSteerInput(
    taskId: string,
    sink: NodeJS.WritableStream & { writable: boolean },
    finalText: string,
    displayText: string,
    questionId?: string,
    displayMedia?: { images?: string[]; attachments?: unknown[] },
    steerImagePaths: string[] = [],
  ): void {
    if (this.cancelledTasks.has(taskId)) return;
    if (!sink.writable) {
      this.emitEvent(taskId, { kind: "steer", text: displayText, status: "late", ...displayMedia });
      return;
    }
    const waiting = this.eventLogs
      .get(taskId)
      ?.events.find((e) => e.kind === "question" && (questionId ? e.id === questionId : e.status === "waiting" || !e.status));
    if (waiting?.id && this.runnerTasks.has(taskId)) {
      sink.write(`${JSON.stringify({ type: "memento_answer", question_id: waiting.id, answer: finalText })}\n`);
      this.emitEvent(taskId, { kind: "question", id: waiting.id, status: "answered", answer: displayText });
    } else {
      let wireLine: string;
      if (this.claudeTasks.has(taskId)) {
        wireLine = `${JSON.stringify(claudeUserMessage(finalText))}\n`;
      } else if (this.runnerTasks.has(taskId) && (steerImagePaths.length > 0 || finalText.includes("\n") || finalText.includes("\r"))) {
        const steerPayload = {
          type: "memento_steer",
          text: finalText,
          ...(displayText !== finalText ? { display_text: displayText } : {}),
          ...(steerImagePaths.length ? { images: steerImagePaths } : {}),
        };
        wireLine = `${JSON.stringify(steerPayload)}\n`;
      } else {
        wireLine = `${finalText}\n`;
      }
      sink.write(wireLine);
      if (waiting?.id) this.emitEvent(taskId, { kind: "question", id: waiting.id, status: "answered", answer: displayText });
      this.emitEvent(taskId, { kind: "steer", text: displayText, status: "sent", ...displayMedia });
    }
    this.echoInput(taskId, displayText);
  }

  private echoInput(taskId: string, text: string): void {
    const out = this.outputs.get(taskId);
    const echo = formatInputEcho(out?.stdout ?? "", text);
    if (out) out.stdout = appendCappedOutput(out.stdout, echo);
    this.sendChunk(taskId, "stdout", echo);
  }

  dispose(): void {
    this.clearPendingChunks();
    for (const [taskId, controller] of this.taskControllers) {
      this.cancelledTasks.add(taskId);
      controller.abort(new Error("守护进程正在退出"));
    }
    this.taskControllers.clear();
    for (const [taskId, controller] of this.processControllers) {
      this.cancelledTasks.add(taskId);
      controller.abort();
    }
    const killedPids = new Set<number>();
    for (const [taskId, proc] of this.running) {
      if (proc.pid) killedPids.add(proc.pid);
      if (!this.processControllers.has(taskId)) killProcessTree(proc);
    }
    this.processControllers.clear();
    for (const pid of this.taskPids.values()) {
      if (!killedPids.has(pid)) {
        killedPids.add(pid);
        killProcessTree(pid);
      }
    }
    for (const timer of this.cleanupTimers) clearTimeout(timer);
    this.cleanupTimers.clear();
    this.gatewayPool.disposeAll(this.taskSessions);
    this.running.clear();
    this.taskPids.clear();
    this.outputs.clear();
    this.eventLogs.clear();
    this.claudeTasks.clear();
    this.answerers.clear();
    this.runnerTasks.clear();
    this.noSteerTasks.clear();
    for (const sink of this.steerInputs.values()) {
      try {
        sink.end();
      } catch (err) {
        logDaemonDiagIfUnexpected("task-runner.dispose.endSteer", err);
      }
    }
    this.steerInputs.clear();
    this.taskSessions.clear();
    this.editOnly.clear();
    this.logBuffer.clearAll();
    void this.hookBridge?.stop();
    this.hookBridge = undefined;
    this.sourceExec?.dispose();
    this.sourceExec = undefined;
    this.idleCompactor.dispose();
    this.codexIdleCompactor.dispose();
  }

  /** Starts one process for the task and resolves with its exit code (TIMED_OUT on timeout). */
  private runOnce(taskId: string, spec: RunSpec, timeoutSeconds: number): Promise<number> {
    if (this.cancelledTasks.has(taskId)) return Promise.resolve(130);
    const out = this.outputs.get(taskId)!;
    const controller = new AbortController();
    this.processControllers.set(taskId, controller);
    return runTaskProcess(spec, timeoutSeconds, {
      signal: controller.signal,
      out,
      onSpawn: (proc) => {
        this.running.set(taskId, proc);
        if (proc.pid) this.taskPids.set(taskId, proc.pid);
      },
      onChunk: (stream, text) => this.enqueueChunk(taskId, stream, text),
      onEvent: (event) => this.emitEvent(taskId, event),
      onProgress: (status) => this.send({ type: "task_progress", task_id: taskId, status }),
      onSessionId: (sid, overwrite) => {
        const sess = this.taskSessions.get(taskId);
        if (sess && (overwrite || !sess.sessionId)) sess.sessionId = sid;
      },
      hasWaitingQuestion: () => {
        const el = this.eventLogs.get(taskId);
        return el?.events.some((e) => e.kind === "question" && (e.status === "waiting" || !e.status)) ?? false;
      },
      registerSteer: (stdin) => this.steerInputs.set(taskId, stdin),
      closeSteerIfMatch: (stdin) => {
        const sink = this.steerInputs.get(taskId);
        if (sink !== stdin) return;
        this.steerInputs.delete(taskId);
        sink.end();
      },
      registerAnswerer: (fn) => this.answerers.set(taskId, fn),
    }).finally(() => {
      this.flushTaskChunks(taskId);
      if (this.processControllers.get(taskId) === controller) this.processControllers.delete(taskId);
    });
  }

  private notice(taskId: string, text: string): void {
    const out = this.outputs.get(taskId);
    if (out) out.stderr = appendCappedOutput(out.stderr, text);
    this.sendChunk(taskId, "stderr", text);
  }

  /** A model ran out: the server's model picker learns it now rather than at the next quota report. */
  private reportModelLimits(): void {
    void probeAllQuotas(undefined, { force: true, nonBlocking: true })
      .then((quotas) => this.send({ type: "agent_quotas", quotas }))
      .catch(() => {});
  }

  /** A command the agent runs here that belongs on the device the code is on (tests, builds, commits): why it is turned down. */
  private executorDeny(taskId: string, use: ToolUse): string | undefined {
    const at = this.editOnly.get(taskId);
    if (!at || use.tool !== "Bash") return undefined;
    const what = executorOnlyEdits(use.input.command ?? "");
    return what ? executorDenyReason(what, at.command, at.source) : undefined;
  }

  /** The model asked for (or the agent's default) ran out in an earlier task and hasn't reset: one that has quota. */
  private skipLimitedModel(taskId: string, agent: LimitAgent, model: string, models: ModelChoice[], effort: string): string {
    if (!isModelLimited(agent, model)) return model;
    const next = nextModel(agent, models, model, effort);
    if (!next) return model;
    this.notice(taskId, `\n⚡ [模型切换] ${model || "默认模型"} 的额度还没恢复，这次改用 ${next.label}。\n\n`);
    return next.id;
  }

  /** Shared helper to emit session_sync status or raise a consistent SESSION_UNAVAILABLE error. */
  private async runCrossDeviceSessionFetch(
    taskId: string,
    label: string,
    sessionId: string,
    sessionHome: string,
    fetcher: (relay: Relay) => Promise<{ status: string; bytes?: number; direct?: number }>,
  ): Promise<void> {
    try {
      if (!this.relay) throw new Error("和服务器的连接还没建立");
      const got = await fetcher(this.relay);
      this.emitEvent(
        taskId,
        {
          kind: "session_sync",
          status: got.status,
          ...(got.bytes ? { bytes: got.bytes } : {}),
          ...(got.direct ? { direct_bytes: got.direct } : {}),
        } as unknown as AgentEvent,
      );
      this.log(`${label} ${sessionId} from ${sessionHome}: ${got.status}${got.bytes ? ` (${got.bytes} bytes)` : ""}`);
    } catch (e) {
      throw new Error(
        `${SESSION_UNAVAILABLE} ${sessionId.slice(0, 8)}：${e instanceof Error ? e.message : e}。可以点「瘦身后重试」，用它的核心记忆快照在这台设备上接着做`,
      );
    }
  }

  async execute(task: TaskDispatch): Promise<void> {
    this.accepted.add(task.id);
    try {
      await this.executeTask(task);
    } finally {
      this.accepted.delete(task.id);
    }
  }

  private async executeTask(task: TaskDispatch): Promise<void> {
    const taskId = task.id;
    const { action, payload } = task;
    const text = (key: string) => (payload[key] == null ? "" : String(payload[key]));
    const notAllowed = taskRefusal(action);
    if (notAllowed) {
      this.log(`Refused task ${taskId}: ${notAllowed}`);
      this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: notAllowed, errorType: "policy" }));
      return;
    }

    const taskController = new AbortController();
    this.taskControllers.set(taskId, taskController);
    const taskSignal = taskController.signal;
    if (this.cancelledTasks.has(taskId)) {
      taskController.abort(new Error("任务已由用户手动停止"));
      this.taskControllers.delete(taskId);
      return;
    }

    let wsSpec: WorkspaceSpec | undefined;
    let wsRun: WorkspaceRun | undefined;
    let workDir: string | undefined;
    let worktree: TaskWorktree | undefined;
    let worktreeFinished = false;
    let turnCheckpoint: TurnCheckpoint | null = null;
    let checkpointFinished = false;
    let wbDesktopSync: WorkbuddyDesktopSyncHandle | undefined;
    let codexDevInstructionsFile: string | undefined;
    let runStarted = false;
    let isCodexTask = false;

    try {
      const prepared = await prepareTaskWorkspace({
        taskId,
        action,
        payload,
        cwdText: text("cwd"),
        relay: this.relay,
        eventLogs: this.eventLogs,
        emitEvent: (tid, ev) => this.emitEvent(tid, ev),
        signal: taskSignal,
        log: this.log,
      });
      if (taskSignal.aborted || this.cancelledTasks.has(taskId)) return;
      if (!prepared.ok) {
        this.flushTaskChunks(taskId);
        this.send(prepared.finishedMessage);
        return;
      }
      ({ wsSpec, wsRun, workDir } = prepared);

      const startedAt = Date.now();
      const binary = (text("binary") || "claude").toLowerCase();
      isCodexTask = binary.includes("codex");
      const convEnvId = text("conversation_id");
      const askedSession = text("session_id").trim();
      let sessionId = cleanSessionId(askedSession) ?? "";
      this.taskSessions.set(taskId, { binary, sessionId: sessionId || undefined });
      const effort = text("effort");
      const permissionMode = normalizePermissionMode(text("permission_mode"));

      const initialPrep = await prepareTaskPromptAndEnv({
        taskId,
        action,
        payload,
        binary,
        workDir,
        sessionId,
        convEnvId,
        rawSysAppend: text("system_prompt_append"),
        initialPrompt: text("prompt"),
        wsRun,
        ensureSourceExec: () => {
          this.sourceExec ??= new SourceExecBridge(() => this.relay, (tid, e) => this.emitEvent(tid, e));
          return this.sourceExec;
        },
        setEditOnly: (info) => this.editOnly.set(taskId, info),
        downloadServerFile: this.downloadServerFile,
        fetchServerFile: this.fetchServerFile,
        signal: taskSignal,
        log: this.log,
      });
      if (taskSignal.aborted || this.cancelledTasks.has(taskId)) return;
      const { env0, sysAppend, imagePaths } = initialPrep;
      let { prompt } = initialPrep;

      const sessionHome = text("session_home");
      const launch = await resolveTaskLaunchSpec({
        task,
        binary,
        workDir,
        sessionId,
        sessionHome,
        convEnvId,
        model: text("model"),
        effort,
        permissionMode,
        sysAppend,
        prompt,
        imagePaths,
        titleText: text("title"),
        userQuestionText: text("user_question"),
        commandText: text("command"),
        worktreePath: text("worktree_path"),
        worktreeBranch: text("worktree_branch"),
        wsRun,
        env0,
        eventLogs: this.eventLogs,
        claudeEnv: claudeClientEnv(payload.claude_entrypoint),
        ensureHookBridge: () => {
          this.hookBridge ??= new HookBridge(
            (tid, use) => this.send({ type: "agent_tool_use", task_id: tid, ...use }),
            (tid, use) => this.executorDeny(tid, use),
          );
          return this.hookBridge;
        },
        idleCompactor: this.idleCompactor,
        codexIdleCompactor: this.codexIdleCompactor,
        skipLimitedModel: (tid, agent, m, models, eff) => this.skipLimitedModel(tid, agent, m, models, eff),
        runCrossDeviceFetch: (tid, label, sid, home, fn) => this.runCrossDeviceSessionFetch(tid, label, sid, home, fn),
        fetchCodexRemote: (targetDir) =>
          this.runCrossDeviceSessionFetch(taskId, "Codex session", sessionId, sessionHome, (relay) =>
            fetchCodexSession({ sessionId, sourceDeviceId: sessionHome, workDir: targetDir, relay, signal: taskSignal }),
          ),
        fetchWorkbuddyRemote: (targetDir, isNativeCodebuddy) =>
          this.runCrossDeviceSessionFetch(taskId, "WorkBuddy session", sessionId, sessionHome, (relay) =>
            fetchWorkbuddySession({
              sessionId,
              sourceDeviceId: sessionHome,
              workDir: targetDir,
              relay,
              title: text("title").trim() || extractUserTitleFromText(text("user_question") || prompt),
              targetRoot: isNativeCodebuddy ? join(homeDir(), ".codebuddy", "projects") : undefined,
              signal: taskSignal,
            }),
          ),
        acquireWorkbuddyGateway: (dir) => this.workbuddyGateway(taskId, dir, sessionId),
        onWorkbuddyGatewayError: (gatewayError) => {
          env0.MEMENTO_WORKBUDDY_GATEWAY_ERROR = gatewayError;
        },
        emitEvent: (tid, ev) => this.emitEvent(tid, ev),
        signal: taskSignal,
        log: this.log,
      });
      if (taskSignal.aborted || this.cancelledTasks.has(taskId)) return;
      if (!launch.ok) {
        this.flushTaskChunks(taskId);
        this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: launch.missingError }));
        wsRun?.release();
        wsRun = undefined;
        return;
      }

      let { exe, args, model, agyRunner, parser } = launch;
      const { wbRunner, codex, acpExe, workbuddyManagedCwd, isAntigravity, stdinPrompt, claudeSettings, consoleEncoding, shellVerbatim } = launch;
      codexDevInstructionsFile = launch.codexDevInstructionsFile;
      if (codex) isCodexTask = true;
      ({ workDir, worktree, turnCheckpoint } = launch);
      if (launch.steeringMode === "claude") this.claudeTasks.add(taskId);
      else if (launch.steeringMode === "runner") this.runnerTasks.add(taskId);
      else if (launch.steeringMode === "no_steer") this.noSteerTasks.add(taskId);

      let officialAgy = false;
      let agyAcp: { runner: string; agy: string; appDataDir: AntigravityAppDataDir } | undefined;

      this.send({ type: "task_progress", task_id: taskId, status: "running" });
      const out = { stdout: "", stderr: "" };
      this.outputs.set(taskId, out);
      runStarted = true;
      if (askedSession && !sessionId) {
        this.log(`Task ${taskId}: session id ${JSON.stringify(askedSession.slice(0, 60))} isn't one, starting a new session`);
        this.notice(taskId, "\n⚡ [自动自愈] 这个对话记下的会话号无效（不是智能体生成的会话号），已改为新开会话执行，之后的追问会接着这个新会话。\n\n");
      }

      const env = { ...withExeDirOnPath(await executionEnvironment(), codex?.codex ?? agyRunner ?? wbRunner ?? acpExe ?? exe), ...env0 };
      if (codex || agyRunner || wbRunner) env.ELECTRON_RUN_AS_NODE = "1";

      const toOfficialCli = async (cli: string) => {
        agyRunner = undefined;
        officialAgy = true;
        const launched = await prepareOfficialAgyCliLaunch({
          taskId,
          cli,
          env,
          workDir,
          sessionId,
          model,
          effort,
          timeoutSeconds: task.timeoutSeconds,
          permissionMode,
          sysAppend,
          prompt,
          selectAppDataDir: (sid) => selectAntigravityAppDataDir(sid),
          notice: (msg) => this.notice(taskId, msg),
          log: this.log,
        });
        ({ exe, model, sessionId, prompt, agyAcp } = launched);
        if (launched.isRunnerTask) {
          this.runnerTasks.add(taskId);
          this.noSteerTasks.delete(taskId);
        } else {
          this.runnerTasks.delete(taskId);
          this.noSteerTasks.add(taskId);
        }
        return { args: launched.args, parser: launched.parser };
      };

      if (isAntigravity) {
        const ag = await discoverAntigravityEnv();
        if (taskSignal.aborted || this.cancelledTasks.has(taskId)) return;
        const cli = ag ? undefined : await ensureOfficialAgyCli();
        if (taskSignal.aborted || this.cancelledTasks.has(taskId)) return;
        if (ag) {
          Object.assign(env, ag);
        } else if (cli) {
          this.log(`Task ${taskId}: Antigravity app not reachable, using Google's agy CLI at ${cli}`);
          ({ args, parser } = await toOfficialCli(cli));
          if (taskSignal.aborted || this.cancelledTasks.has(taskId)) return;
        } else {
          this.flushTaskChunks(taskId);
          this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: ANTIGRAVITY_CLI_INSTALL_HELP }));
          return;
        }
      }

      const agyRun = (o: Omit<Parameters<typeof antigravityArgs>[0], "official">) => {
        if (agyAcp) {
          parser = new UniversalStreamParser({ sessionFromStdout: false });
          return { args: antigravityAcpArgs({ ...agyAcp, workDir, permissionMode, ...o }), parser };
        }
        parser = officialAgy ? new AgyCliStreamParser() : new UniversalStreamParser({ sessionFromStdout: false });
        return { args: antigravityArgs({ ...o, official: officialAgy }), parser };
      };

      let runFrom = 0;
      const run = (spec: Omit<RunSpec, "exe" | "cwd" | "env">) => {
        runFrom = out.stderr.length;
        const runnerPrefix = agyRunner ? [agyRunner] : wbRunner ? [wbRunner] : [];
        return this.runOnce(
          taskId,
          { exe, cwd: workDir, env, verbatim: shellVerbatim, ...spec, args: [...runnerPrefix, ...spec.args] },
          task.timeoutSeconds,
        );
      };

      wbDesktopSync = createWorkbuddyDesktopSync({
        workDir,
        managedCwd: workbuddyManagedCwd,
        titleText: text("title"),
        userQuestionText: text("user_question"),
        prompt,
        isCancelled: () => this.cancelledTasks.has(taskId),
        getLiveSessionId: () => cleanSessionId(parser?.sessionId) ?? (sessionId || null),
        syncToDesktop: (sid, syncOpts) => syncWorkbuddySessionToDesktop(sid, syncOpts),
        log: this.log,
      });

      const syncLocalDesktopFinal = async (wasCancelled: boolean, finalExitCode: number, resolvedSid?: string | null) => {
        syncAntigravityDesktopSession({
          officialAgy,
          wasCancelled,
          finalExitCode,
          parserSessionId: parser?.sessionId,
          resolvedSessionId: resolvedSid,
          appDataDir: agyAcp?.appDataDir,
          workDir,
          titleText: text("title"),
          userQuestionText: text("user_question"),
          prompt,
        });
        await wbDesktopSync?.syncFinal(resolvedSid ?? null);
      };

      let exitCode = await run({ args, parser, stdinPrompt, consoleEncoding });
      if (this.cancelledTasks.has(taskId)) {
        await syncLocalDesktopFinal(true, exitCode);
        this.log(`Task ${taskId} was cancelled by user; skipping retries`);
        return;
      }

      const retryState: RetryState = {
        exitCode,
        exe,
        args,
        env,
        parser,
        model,
        agyModel: model,
        prompt,
        officialAgy,
        agyAcp,
      };
      await runAgentRecoveryRetries(retryState, {
        taskId,
        action,
        binary,
        isAntigravity,
        wbRunner,
        codex,
        workDir,
        sessionId,
        effort,
        permissionMode,
        sysAppend,
        imagePaths,
        codexDevInstructionsFile,
        claudeSettings,
        stdinPrompt,
        consoleEncoding,
        timeoutSeconds: task.timeoutSeconds,
        forkRequested: payload.fork === true,
        titleText: text("title"),
        userQuestionText: text("user_question"),
        out,
        getRunFrom: () => runFrom,
        isCancelled: () => this.cancelledTasks.has(taskId),
        log: this.log,
        notice: (msg) => this.notice(taskId, msg),
        reportModelLimits: () => this.reportModelLimits(),
        toOfficialCli: async (cli) => {
          const res = await toOfficialCli(cli);
          retryState.exe = exe;
          retryState.officialAgy = officialAgy;
          retryState.agyAcp = agyAcp;
          retryState.model = model;
          retryState.prompt = prompt;
          return res;
        },
        agyRun,
        resetAgyAcpAppDataDir: () => {
          if (agyAcp) {
            agyAcp = { ...agyAcp, appDataDir: selectAntigravityAppDataDir(undefined) };
            retryState.agyAcp = agyAcp;
          }
        },
        run,
      });
      ({ exitCode, parser, model, prompt, officialAgy, agyAcp } = retryState);

      const outcome = evaluateTaskOutcome({
        taskId,
        action,
        binary,
        isAntigravity,
        officialAgy,
        isAgyAcp: Boolean(agyAcp),
        agyAcpAppDataDir: agyAcp?.appDataDir,
        isRunnerTask: this.runnerTasks.has(taskId),
        startedAt,
        exitCode,
        out,
        runFrom,
        parser,
        log: this.log,
        notice: (msg) => this.notice(taskId, msg),
      });
      let { fullOut } = outcome;
      const { timedOut, isStillRunning, sid, sessionFailedFinal, usageLimit, effectiveExitCode } = outcome;

      const gatewayFile = this.taskSessions.get(taskId)?.gatewayFile;
      ({ checkpointFinished, worktreeFinished } = await finalizeTurnCheckpointAndWorktree({
        taskId,
        turnCheckpoint,
        checkpointFinished,
        worktree,
        worktreeFinished,
        gatewayFile,
        gatewayInUse: Boolean(gatewayFile && this.gatewayPool.gatewaysInUse(this.taskSessions, taskId).has(gatewayFile)),
        ownedGateways: this.gatewayPool.ownedGateways,
        emitEvent: (tid, ev) => this.emitEvent(tid, ev),
        log: this.log,
      }));

      if (wsRun) fullOut = toSourcePaths(fullOut, wsRun.mirror.workDir, wsRun.spec.sourcePath);
      if (wsRun && this.relay) {
        const ok = !this.cancelledTasks.has(taskId) && !usageLimit && !timedOut && !isStillRunning && effectiveExitCode === 0;
        const activeWsRun = wsRun;
        wsRun = undefined;
        const done = await finishWorkspace(activeWsRun, taskId, ok ? "apply" : "save", this.relay, { env: await executionEnvironment() });
        this.emitEvent(taskId, done);
        if (done.status !== "unchanged") this.log(`Workspace changes of ${taskId} -> ${activeWsRun.spec.sourceDeviceId}: ${done.status}`);
      }

      const wasCancelled = this.cancelledTasks.has(taskId);
      const finalSessionId = cleanSessionId(parser?.sessionId) ?? sid ?? (sessionFailedFinal ? null : (sessionId || null));
      await syncLocalDesktopFinal(wasCancelled, effectiveExitCode, finalSessionId);

      if (wasCancelled || this.cancelledTasks.has(taskId)) {
        this.log(`Task ${taskId} was cancelled by user; skipping final task_finished overwrite`);
        return;
      }

      if (parser instanceof ClaudeStreamParser && parser.sessionId && workDir && !usageLimit && !timedOut) {
        void this.idleCompactor
          .schedule({ sessionId: parser.sessionId, cwd: workDir, exe, model: parser.model || model || undefined, env, contextTokens: parser.contextTokens })
          .catch(() => {});
      }
      if (parser instanceof CodexStreamParser && parser.sessionId && workDir && codex && !usageLimit && !timedOut) {
        void this.codexIdleCompactor
          .schedule({
            sessionId: parser.sessionId,
            cwd: workDir,
            codexBin: codex.codex,
            runnerPath: codex.runner,
            model: parser.model || model || undefined,
            env,
            contextTokens: parser.contextTokens,
          })
          .catch(() => {});
      }

      this.flushTaskChunks(taskId);
      this.send(
        buildFinalTaskFinishedMessage({
          taskId,
          timeoutSeconds: task.timeoutSeconds,
          outcome,
          fullOut,
          finalSessionId,
          events: this.eventLogs.get(taskId)?.events,
        }),
      );
    } catch (e) {
      if (!this.cancelledTasks.has(taskId)) {
        this.flushTaskChunks(taskId);
        const message = e instanceof Error ? e.message : String(e);
        this.send(
          taskFinishedMessage({
            taskId,
            status: "failed",
            exitCode: 1,
            error: runStarted ? `Execution failed to start: ${message}` : message,
            events: this.eventLogs.get(taskId)?.events,
          }),
        );
      }
    } finally {
      this.clearPendingChunks(taskId);
      if (codexDevInstructionsFile) {
        try {
          rmSync(codexDevInstructionsFile, { force: true });
        } catch {
          /* ignore */
        }
      }
      if (this.taskControllers.get(taskId) === taskController) this.taskControllers.delete(taskId);
      if (runStarted && isCodexTask) {
        invalidateCodexRateLimitsCache();
      }
      this.outputs.delete(taskId);
      this.eventLogs.delete(taskId);
      this.claudeTasks.delete(taskId);
      this.answerers.delete(taskId);
      this.runnerTasks.delete(taskId);
      this.noSteerTasks.delete(taskId);
      wbDesktopSync?.stop();
      this.steerInputs.get(taskId)?.end();
      this.steerInputs.delete(taskId);
      this.running.delete(taskId);
      this.taskPids.delete(taskId);
      this.sourceExec?.unregister(taskId);
      this.editOnly.delete(taskId);
      const gatewayFile = this.taskSessions.get(taskId)?.gatewayFile;
      this.taskSessions.delete(taskId);
      this.gatewayPool.touchOnFinish(gatewayFile);
      cleanupUnfinishedIsolation({
        taskId,
        turnCheckpoint,
        checkpointFinished,
        worktree,
        worktreeFinished,
        wsRun,
        relay: this.relay,
        gatewayFile,
        gatewayInUse: Boolean(gatewayFile && this.gatewayPool.gatewaysInUse(this.taskSessions, taskId).has(gatewayFile)),
        ownedGateways: this.gatewayPool.ownedGateways,
        log: this.log,
      });
      if (runStarted && workDir && !payload.worktree && !wsSpec && action === "agent") {
        void ensureProjectBlueprint(workDir, { log: this.log }).catch(() => {});
      }
      const cleanupTimer = setTimeout(() => {
        this.cleanupTimers.delete(cleanupTimer);
        this.cancelledTasks.delete(taskId);
        this.logBuffer.clear(taskId);
      }, 30_000);
      cleanupTimer.unref?.();
      this.cleanupTimers.add(cleanupTimer);
    }
  }
}
