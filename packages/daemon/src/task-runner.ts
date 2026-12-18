import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";

import {
  AgentEventLog,
  AgyCliStreamParser,
  ClaudeStreamParser,
  CodexStreamParser,
  UniversalStreamParser,
  cleanSessionId,
  type AgentEvent,
  type AgentStreamParser,
} from "./agent-stream.js";
import { acpRunnerArgs, acpRunnerScript } from "./acp.js";
import { acpAgent } from "./acp-runner/protocol.js";
import {
  AgyCliTranscriptTailer,
  agyAcpRunner,
  agyCliOpenBackgroundTasks,
  antigravityCliHasConversation,
  antigravityDesktopHasConversation,
  antigravityDesktopTranscriptContext,
  antigravityExecutable,
  bindAntigravitySessionProject,
  discoverAntigravityEnv,
  ensureOfficialAgyCli,
  extractUserTitleFromText,
  isAppAuthRejection,
  officialAgySupportsAcp,
  resolveAntigravityDesktopProjectId,
  selectAntigravityAppDataDir,
  updateAntigravitySessionTitle,
  type AntigravityAppDataDir,
} from "./antigravity.js";
import { agyQuotaMessage, isExhausted, listAgyModels, nextAgyModel, noteDefaultModel, noteQuotaExhausted, quotaResetMs } from "./agy-models.js";
import { ensureProjectBlueprint, findGitRoot } from "./blueprint-auto.js";
import {
  CLAUDE_MODELS,
  claudeModelLimit,
  codexModelLimit,
  codexModels,
  isModelLimited,
  nextModel,
  noteDefaultModel as noteAgentDefault,
  noteModelLimit,
  type LimitAgent,
  type ModelChoice,
} from "./model-limits.js";
import { probeAllQuotas } from "./quotas.js";
import { homeDir, loadConfig } from "./config.js";
import { LineDecoder, windowsConsoleEncoding } from "./console-text.js";
import { executionEnvironment, findExecutable, killProcessTree, prepareCommand, shellInvocation, withExeDirOnPath } from "./exec-env.js";
import { HookBridge, type ToolUse } from "./hook-bridge.js";
import { getOfflineMindSnapshot } from "./profile-inject.js";
import { codexRunner } from "./codex.js";
import {
  adoptWorkbuddySession,
  cancelWorkbuddySession,
  ensureWorkbuddyCliInstalled,
  ensureWorkbuddyGateway,
  isWorkbuddyDirGateway,
  reapWorkbuddyGateways,
  stopWorkbuddyGateway,
  syncWorkbuddySessionToDesktop,
  touchWorkbuddyGateway,
  workbuddyCliDir,
  type WorkbuddyGatewayHandle,
} from "./workbuddy.js";
import { IdleCompactor, matchingBuild } from "./claude-cache.js";
import { fetchClaudeSession, fetchCodexSession, fetchWorkbuddySession, findClaudeSession } from "./session-sync.js";
import { executorDenyReason, executorOnlyEdits, SourceExecBridge, sourceExecHint } from "./source-exec.js";
import { TaskWorktree } from "./worktree.js";
import { TurnCheckpoint } from "./git-checkpoint.js";
import { managedPolicy, pathAllowed, taskRefusal } from "./managed-policy.js";
import { finishWorkspace, parseWorkspaceSpec, prepareWorkspace, toSourcePaths, type Relay, type WorkspaceRun } from "./workspace-sync.js";

export * from "./task-adapters.js";
import {
  SESSION_UNAVAILABLE,
  STEER_AFTER_ANSWER_MS,
  TIMED_OUT,
  appQuotaFallbacks,
  claudeArgs,
  claudeClientEnv,
  claudeSessionName,
  claudeUserMessage,
  normalizePermissionMode,
  codexArgs,
  antigravityArgs,
  antigravityAcpArgs,
  isSessionNotFound,
  agentLoginHint,
  usageLimitMessage,
  detectStillRunning,
  resolveWorkingDirStrict,
  smartTruncateOutput,
  stripRuntimeWarnings,
  failureText,
  taskFinishedMessage,
  type RunSpec,
  type Send,
  type TaskChunkMessage,
  type TaskDispatch,
} from "./task-adapters.js";
import { wrapMementoContext } from "./memento-context.js";

export const MAX_TASK_OUTPUT_CHARS = 2_500_000;
const IMAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const IMAGE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastImageSweepAt = 0;

/**
 * Appends `chunk` to `current` while enforcing a memory ceiling (`limit` chars).
 * When exceeded, keeps both the head and the latest tail with a truncation marker so
 * long-running tasks cannot grow memory unboundedly.
 */
export function appendCappedOutput(current: string, chunk: string, limit = MAX_TASK_OUTPUT_CHARS): string {
  if (!chunk) return current;
  const combined = current + chunk;
  if (combined.length <= limit) return combined;
  const marker = "\n[...输出超过上限，已截断保留头尾...]\n";
  const budget = Math.max(200, limit - marker.length);
  // Leave ~10% headroom after compaction so consecutive small chunks don't re-slice on every write.
  const target = Math.max(200, Math.floor(budget * 0.9));
  const headLen = Math.floor(target * 0.4);
  const tailLen = target - headLen;
  return `${combined.slice(0, headLen)}${marker}${combined.slice(-tailLen)}`;
}

/** Resolves the writable directory for materialized conversation image attachments. */
export function resolveImageBaseDir(opts?: { platform?: NodeJS.Platform; tmpRoot?: string; home?: string }): string {
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") {
    const primary = join(opts?.tmpRoot ?? tmpdir(), "memento_images");
    try {
      mkdirSync(primary, { recursive: true });
      return primary;
    } catch {
      const fallback = join(opts?.home ?? homeDir(), ".memento", "tmp_images");
      mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }
  return "/tmp/memento_images";
}

/** Resolves the writable directory for materialized conversation general attachments. */
export function resolveAttachmentBaseDir(opts?: { platform?: NodeJS.Platform; tmpRoot?: string; home?: string }): string {
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") {
    const primary = join(opts?.tmpRoot ?? tmpdir(), "memento_attachments");
    try {
      mkdirSync(primary, { recursive: true });
      return primary;
    } catch {
      const fallback = join(opts?.home ?? homeDir(), ".memento", "tmp_attachments");
      mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }
  return "/tmp/memento_attachments";
}

let lastAttachmentSweepAt = 0;

/** Removes expired image attachment directories older than `maxAgeMs` (never touches `keepDirName`). */
export function cleanupExpiredImageDirs(
  baseDir: string,
  opts?: { maxAgeMs?: number; now?: number; keepDirName?: string },
): number {
  const maxAgeMs = opts?.maxAgeMs ?? IMAGE_CACHE_TTL_MS;
  const now = opts?.now ?? Date.now();
  const keep = opts?.keepDirName;
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(baseDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (keep && name === keep) continue;
    const full = join(baseDir, name);
    try {
      const st = statSync(full);
      if (now - st.mtimeMs >= maxAgeMs) {
        rmSync(full, { recursive: true, force: true });
        removed++;
      }
    } catch {
      // ignore concurrent removal or unreadable entry
    }
  }
  return removed;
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
  private readonly taskSessions = new Map<string, { binary: string; sessionId?: string; gatewayFile?: string }>();
  /** WorkBuddy directory gateways acquired by this runner instance (stopped on dispose). */
  private readonly ownedGateways = new Set<string>();
  /** Post-task delayed cleanup timers, unref'd and cleared on dispose. */
  private readonly cleanupTimers = new Set<NodeJS.Timeout>();
  private readonly cancelledTasks = new Set<string>();
  private readonly taskSeq = new Map<string, number>();
  private readonly taskLogBuffer = new Map<string, TaskChunkMessage[]>();
  private readonly MAX_TASK_LOG_BUFFER = 2000;
  private hookBridge: HookBridge | undefined;
  /** The agent's `memento-source`: its commands run on the device the code is on. */
  private sourceExec: SourceExecBridge | undefined;
  /** Tasks whose code is on another device: this one only edits it (the command to use instead, the device's name). */
  private readonly editOnly = new Map<string, { command: string; source: string }>();
  /** Compacts the Claude sessions memento ran once they sit idle, before their cache runs out (as Claude Code's terminal does). */
  private readonly idleCompactor = new IdleCompactor((m) => this.log(m), { findSession: (id) => findClaudeSession(id) });
  /** Requests to the server over this device's connection: fetching code that lives on another device. */
  relay: Relay | undefined;
  /** Downloads a server-hosted file (e.g. signed `/api/media/file/...` chat attachment) over the configured server route. */
  fetchServerFile: ((urlPath: string) => Promise<Buffer>) | undefined;
  /** Streams a server-hosted file straight to `destPath` on disk (preferred for large attachments up to 500 MB+). */
  downloadServerFile: ((urlPath: string, destPath: string) => Promise<number>) | undefined;

  constructor(
    private readonly send: Send,
    private readonly log: (message: string) => void = () => {},
  ) {}

  sendChunk(taskId: string, stream: "stdout" | "stderr", text: string): TaskChunkMessage {
    const nextSeq = (this.taskSeq.get(taskId) ?? 0) + 1;
    this.taskSeq.set(taskId, nextSeq);
    const msg: TaskChunkMessage = {
      type: "task_chunk",
      task_id: taskId,
      stream,
      text,
      seq: nextSeq,
      timestamp: Date.now(),
    };
    let buf = this.taskLogBuffer.get(taskId);
    if (!buf) {
      buf = [];
      this.taskLogBuffer.set(taskId, buf);
    }
    buf[(nextSeq - 1) % this.MAX_TASK_LOG_BUFFER] = msg;
    this.send(msg as unknown as Record<string, unknown>);
    return msg;
  }

  getBufferedChunks(taskId: string, fromSeq = 1): TaskChunkMessage[] {
    const buf = this.taskLogBuffer.get(taskId);
    if (!buf) return [];
    const end = this.taskSeq.get(taskId) ?? 0;
    const start = Math.max(end - buf.length + 1, Math.ceil(fromSeq));
    const chunks: TaskChunkMessage[] = [];
    for (let seq = start; seq <= end; seq++) chunks.push(buf[(seq - 1) % this.MAX_TASK_LOG_BUFFER]!);
    return chunks;
  }

  resendBufferedChunks(taskId: string, fromSeq = 1): number {
    const toResend = this.getBufferedChunks(taskId, fromSeq);
    for (const msg of toResend) {
      this.send(msg as unknown as Record<string, unknown>);
    }
    return toResend.length;
  }

  clearTaskLogBuffer(taskId: string): void {
    this.taskLogBuffer.delete(taskId);
    this.taskSeq.delete(taskId);
  }

  get runningTaskIds(): string[] {
    return [...this.running.keys()];
  }

  /** The gateways other WorkBuddy tasks are on right now. */
  private gatewaysInUse(exceptTaskId?: string): Set<string> {
    const files = new Set<string>();
    for (const [id, s] of this.taskSessions) if (id !== exceptTaskId && s.gatewayFile) files.add(s.gatewayFile);
    return files;
  }

  /**
   * The gateway memento serves for a WorkBuddy task in `workDir` (null: none, the runner looks for the app's).
   * A session to resume that ran in another directory is copied over first, since a gateway only finds its own.
   */
  private async workbuddyGateway(
    taskId: string,
    workDir: string | undefined,
    sessionId: string,
  ): Promise<{ gateway: WorkbuddyGatewayHandle | null; error?: string }> {
    let error: string | undefined;
    const gateway = await ensureWorkbuddyGateway(undefined, { cwd: workDir, inUse: this.gatewaysInUse(taskId) }).catch((err) => {
      error = err instanceof Error ? err.message : String(err);
      this.log(`WorkBuddy gateway failed to start: ${error}`);
      return null;
    });
    if (!gateway) return { gateway: null, error };
    if (isWorkbuddyDirGateway(gateway.file)) this.ownedGateways.add(gateway.file);
    const sess = this.taskSessions.get(taskId);
    if (sess) sess.gatewayFile = gateway.file;
    if (sessionId) {
      // The shared gateway runs in the CLI dir; the session may have started in a directory gateway.
      const dir = gateway.cwd ?? workbuddyCliDir();
      await adoptWorkbuddySession(sessionId, dir)
        .then((copied) => copied && this.log(`Copied WorkBuddy session ${sessionId} to ${dir}`))
        .catch((err) => this.log(`Failed to copy WorkBuddy session: ${err instanceof Error ? err.message : String(err)}`));
    }
    this.sweepIdleGateways();
    return { gateway };
  }

  /** Stops WorkBuddy gateways no task has used for a while (the daemon runs this every few minutes too). */
  sweepIdleGateways(): void {
    void reapWorkbuddyGateways(undefined, { inUse: this.gatewaysInUse() })
      .then((stopped) => {
        if (stopped.length) this.log(`Stopped ${stopped.length} idle WorkBuddy gateway(s)`);
      })
      .catch((err) => this.log(`WorkBuddy gateway sweep failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  emitEvent(taskId: string, event: AgentEvent): void {
    const row = this.eventLogs.get(taskId)?.add(event) ?? { ...event, at: new Date().toISOString() };
    this.send({ type: "agent_event", task_id: taskId, event: row });
  }

  cancel(taskId: string): boolean {
    const proc = this.running.get(taskId);
    const pid = this.taskPids.get(taskId) ?? proc?.pid;
    this.log(`Cancelling task ${taskId} (proc running: ${Boolean(proc)}, pid: ${pid})`);
    this.cancelledTasks.add(taskId);
    this.running.delete(taskId);
    this.taskPids.delete(taskId);
    this.steerInputs.delete(taskId);
    this.claudeTasks.delete(taskId);
    this.noSteerTasks.delete(taskId);

    // The session runs in memento's gateway, which outlives the runner (and on Windows the runner is
    // killed outright, with no chance to cancel it itself): stop just this task's session there.
    const sessionInfo = this.taskSessions.get(taskId);
    if (sessionInfo?.sessionId && /workbuddy|codebuddy/.test(sessionInfo.binary)) {
      this.log(`Cancelling WorkBuddy session ${sessionInfo.sessionId} for task ${taskId}`);
      void cancelWorkbuddySession(sessionInfo.sessionId, undefined, sessionInfo.gatewayFile).catch((err) =>
        this.log(`Failed to cancel WorkBuddy session: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    // A cancel only reaches the prompt over the connection that sent it, which dies with the runner (killed
    // outright on Windows). A directory gateway with no other task on it is simply stopped; the next task starts
    // a fresh one, which resumes the session.
    const gatewayFile = sessionInfo?.gatewayFile;
    if (process.platform === "win32" && gatewayFile && isWorkbuddyDirGateway(gatewayFile) && !this.gatewaysInUse(taskId).has(gatewayFile)) {
      void stopWorkbuddyGateway(gatewayFile).catch(() => {});
    }

    if (proc || pid) {
      killProcessTree(proc ?? pid);
    }
    // 立即向服务端发送 task_finished (status: cancelled)，防止服务端、灵动岛挂死等待。带上到停止为止的回复和步骤：
    // 服务端那边接着流的运行可能已经换过副本，没有这些，对话里就只剩一句「已停止」(2026-12-03)
    const soFar = this.getBufferedChunks(taskId).filter((m) => m.stream === "stdout").map((m) => m.text).join("").trim();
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

  /** A follow-up from the user: steers a running Claude/Antigravity/WorkBuddy task or goes to process stdin. */
  /**
   * A reply from the user. When it answers a question the agent asked (by id, or the one waiting), it goes
   * back the way that agent takes answers: Claude Code over its control channel, memento's runners as a
   * memento_answer line. Anything else steers the running task.
   */
  input(taskId: string, text: string, questionId?: string): void {
    if (this.answerers.get(taskId)?.(questionId, text)) return this.echoInput(taskId, text);
    if (this.noSteerTasks.has(taskId)) {
      this.emitEvent(taskId, { kind: "steer", text, status: "unsupported" });
      return;
    }
    const sink = this.steerInputs.get(taskId) ?? this.running.get(taskId)?.stdin;
    if (!sink?.writable) {
      this.emitEvent(taskId, { kind: "steer", text, status: "late" });
      return;
    }
    const waiting = this.eventLogs
      .get(taskId)
      ?.events.find((e) => e.kind === "question" && (questionId ? e.id === questionId : e.status === "waiting" || !e.status));
    if (waiting?.id && this.runnerTasks.has(taskId)) {
      sink.write(`${JSON.stringify({ type: "memento_answer", question_id: waiting.id, answer: text })}\n`);
      this.emitEvent(taskId, { kind: "question", id: waiting.id, status: "answered", answer: text });
    } else {
      sink.write(this.claudeTasks.has(taskId) ? `${JSON.stringify(claudeUserMessage(text))}\n` : `${text}\n`);
      if (waiting?.id) this.emitEvent(taskId, { kind: "question", id: waiting.id, status: "answered", answer: text });
      this.emitEvent(taskId, { kind: "steer", text, status: "sent" });
    }
    this.echoInput(taskId, text);
  }

  private echoInput(taskId: string, text: string): void {
    const out = this.outputs.get(taskId);
    const prev = out?.stdout ?? "";
    const prefix = prev.length === 0 ? "" : prev.endsWith("\n\n") ? "" : prev.endsWith("\n") ? "\n" : "\n\n";
    const echo = `${prefix}[输入] ${text}\n\n`;
    if (out) out.stdout = appendCappedOutput(out.stdout, echo);
    this.sendChunk(taskId, "stdout", echo);
  }


  dispose(): void {
    const killedPids = new Set<number>();
    for (const proc of this.running.values()) {
      if (proc.pid) killedPids.add(proc.pid);
      killProcessTree(proc);
    }
    for (const pid of this.taskPids.values()) {
      if (!killedPids.has(pid)) {
        killedPids.add(pid);
        killProcessTree(pid);
      }
    }
    const dirGatewaysToStop = new Set<string>(this.ownedGateways);
    for (const sess of this.taskSessions.values()) {
      if (sess.gatewayFile && isWorkbuddyDirGateway(sess.gatewayFile)) {
        dirGatewaysToStop.add(sess.gatewayFile);
      }
    }
    for (const timer of this.cleanupTimers) clearTimeout(timer);
    this.cleanupTimers.clear();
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
      } catch {}
    }
    this.steerInputs.clear();
    this.taskSessions.clear();
    this.ownedGateways.clear();
    this.editOnly.clear();
    this.cancelledTasks.clear();
    this.taskLogBuffer.clear();
    this.taskSeq.clear();
    for (const gwFile of dirGatewaysToStop) {
      void stopWorkbuddyGateway(gwFile).catch(() => {});
    }
    void reapWorkbuddyGateways(undefined, { inUse: new Set() }).catch(() => {});
    void this.hookBridge?.stop();
    this.hookBridge = undefined;
    this.sourceExec?.dispose();
    this.sourceExec = undefined;
    this.idleCompactor.dispose();
  }

  /** Starts one process for the task and resolves with its exit code (TIMED_OUT on timeout). */
  private async runOnce(taskId: string, spec: RunSpec, timeoutSeconds: number): Promise<number> {
    const { parser } = spec;
    const runStartedAt = Date.now();
    const initialAgySid = (() => {
      if (!(parser instanceof AgyCliStreamParser)) return undefined;
      const idx = spec.args.indexOf("--conversation");
      return idx >= 0 ? spec.args[idx + 1] : undefined;
    })();
    // Snapshot pre-spawn transcript EOF before starting agy so resumed sessions never replay older turns
    // and fast new writes are never missed.
    const agyTailer = parser instanceof AgyCliStreamParser ? new AgyCliTranscriptTailer(homeDir(), initialAgySid) : undefined;
    const prep = await prepareCommand(spec.exe, spec.args);
    const proc = spawn(prep.executable, prep.args, {
      cwd: spec.cwd,
      env: spec.env,
      windowsHide: true,
      ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
      // Its own process group, so cancelling reaches everything it started.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.running.set(taskId, proc);
    if (proc.pid) this.taskPids.set(taskId, proc.pid);
    const out = this.outputs.get(taskId)!;

    proc.stdin.on("error", () => {});
    this.steerInputs.set(taskId, proc.stdin);
    let steerCap: NodeJS.Timeout | undefined;
    const closeSteer = () => {
      if (steerCap) clearTimeout(steerCap);
      const sink = this.steerInputs.get(taskId);
      if (sink !== proc.stdin) return;
      this.steerInputs.delete(taskId);
      sink.end();
    };
    const flushReplies = () => {
      if (!(parser instanceof ClaudeStreamParser)) return;
      for (const reply of parser.takeReplies()) if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify(reply)}\n`);
    };
    if (parser instanceof ClaudeStreamParser) {
      this.answerers.set(taskId, (questionId, text) => {
        const events = parser.answer(questionId, text);
        if (!events) return false;
        for (const e of events) this.emitEvent(taskId, e);
        flushReplies();
        return true;
      });
    }
    if (spec.stdinPrompt !== undefined && parser instanceof ClaudeStreamParser) {
      proc.stdin.write(`${JSON.stringify(claudeUserMessage(spec.stdinPrompt))}\n`);
    }

    const stdoutDone = new Promise<void>((resolve) => proc.stdout.once("end", () => resolve()));

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let stallTimer: NodeJS.Timeout | undefined;
    let agyTranscriptTimer: NodeJS.Timeout | undefined;
    let agyIdleBackgroundCount = 0;
    let lastServerActivityAt = Date.now();

    const cmdLine = `${spec.exe} ${spec.args?.join(" ")} ${spec.stdinPrompt ?? ""}`;
    const isHeavyCommand = /\b(?:cargo\s+build|flutter\s+build|npm\s+run\s+build|docker\s+build|mvn\s+package|gradle\s+build|git\s+clone)\b/i.test(
      cmdLine,
    );
    // Dynamically grant at least 300s (5 minutes) for heavy build/compilation jobs if a small timeout (<300s) was passed
    const effectiveTimeout = isHeavyCommand && timeoutSeconds > 0 && timeoutSeconds < 300 ? 300 : timeoutSeconds;

    const hasWaitingQuestion = () => {
      const el = this.eventLogs.get(taskId);
      return el?.events.some((e) => e.kind === "question" && (e.status === "waiting" || !e.status)) ?? false;
    };

    const armStallWatchdog = () => {
      if (stallTimer) clearTimeout(stallTimer);
      // If process runs for 5 minutes with zero output, send a progress heartbeat alert
      stallTimer = setTimeout(() => {
        const bgCount = Math.max(
          agyIdleBackgroundCount,
          parser?.activeBackgroundTasks.size ?? 0,
        );
        this.send({
          type: "task_progress",
          task_id: taskId,
          status:
            bgCount > 0
              ? `后台任务运行中（当前 ${bgCount} 个），主回复已输出，等待结果后自动继续`
              : "进程正在静默运行中（超过 5 分钟无新输出，可能处于深度计算或等待输入）",
        });
      }, 300_000);
    };

    // Activity-based watchdog: refreshed whenever process produces stdout/stderr, disabled if timeoutSeconds <= 0
    const armTimer = () => {
      armStallWatchdog();
      if (effectiveTimeout > 0) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (hasWaitingQuestion()) {
            // User is reviewing an interactive question dialog; defer timeout
            armTimer();
            return;
          }
          timedOut = true;
          killProcessTree(proc);
        }, effectiveTimeout * 1000);
      }
    };
    armTimer();

    const dispatchParsedEvents = (events: AgentEvent[]) => {
      if (events.length > 0) lastServerActivityAt = Date.now();
      for (const e of events) {
        if (e.kind === "text_delta") {
          const text = String(e.text ?? "");
          if (text) {
            out.stdout = appendCappedOutput(out.stdout, text);
            this.sendChunk(taskId, "stdout", text);
          }
        } else if (e.kind === "text") {
          // What the agent says along the way; the final answer replaces it at the end.
          const text = `${String(e.text)}\n\n`;
          out.stdout = appendCappedOutput(out.stdout, text);
          this.sendChunk(taskId, "stdout", text);
        } else {
          this.emitEvent(taskId, e);
        }
      }
    };

    const drainAgyTranscript = () => {
      if (!agyTailer || !(parser instanceof AgyCliStreamParser)) return;
      if (parser.sessionId) agyTailer.attach(parser.sessionId);
      const steps = agyTailer.poll();
      let hadActivity = false;
      for (const step of steps) {
        const evs = parser.feedTranscriptStep(step, runStartedAt);
        if (evs.length > 0) {
          hadActivity = true;
          dispatchParsedEvents(evs);
        }
      }
      if (parser.activeBackgroundTaskIds.size > 0 && agyTailer.hasBackgroundLogGrowth(parser.activeBackgroundTaskIds.values())) {
        hadActivity = true;
      }
      if (hadActivity) armTimer();
    };

    if (agyTailer) {
      agyTranscriptTimer = setInterval(drainAgyTranscript, 400);
      agyTranscriptTimer.unref();
    }

    // PowerShell writes the console code page (GBK on Chinese Windows) into the pipe, not UTF-8
    const lineText = (stream: NodeJS.ReadableStream, onText: (text: string) => void) => {
      const decoder = new LineDecoder(spec.consoleEncoding ?? null);
      stream.on("data", (bytes: Buffer) => {
        const text = decoder.push(bytes);
        if (text) onText(text);
      });
      stream.on("end", () => {
        const text = decoder.flush();
        if (text) onText(text);
      });
    };
    const consoleText = spec.consoleEncoding !== undefined;

    let rl: ReadlineInterface | undefined;
    if (!parser) {
      const onStdout = (text: string) => {
        armTimer();
        out.stdout = appendCappedOutput(out.stdout, text);
        this.sendChunk(taskId, "stdout", text);
      };
      if (consoleText) {
        lineText(proc.stdout, onStdout);
      } else {
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", onStdout);
      }
    } else {
      rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        armTimer();
        const events = parser.feed(line);
        if (events === null) {
          if (!line.trim()) {
            // Preserve paragraph separation while preventing excessive empty lines
            if (out.stdout.endsWith("\n\n")) return;
            out.stdout = appendCappedOutput(out.stdout, "\n");
            this.sendChunk(taskId, "stdout", "\n");
            return;
          }
          out.stdout = appendCappedOutput(out.stdout, `${line}\n`);
          this.sendChunk(taskId, "stdout", `${line}\n`);
          return;
        }
        if (events.length === 0) {
          // Silent runner keepalive (e.g. agy_acp waiting on a long background command or slow thinking):
          // armTimer() already refreshed local watchdog; periodically send task_progress so server deadline stays fresh too.
          if (Date.now() - lastServerActivityAt >= 120_000) {
            lastServerActivityAt = Date.now();
            const bgCount = Math.max(agyIdleBackgroundCount, parser.activeBackgroundTasks.size);
            this.send({
              type: "task_progress",
              task_id: taskId,
              status: bgCount > 0 ? `后台任务运行中（当前 ${bgCount} 个），等待结果后自动继续` : "running",
            });
          }
          return;
        }
        dispatchParsedEvents(events);
        flushReplies();
        if (parser.sessionId) {
          const sess = this.taskSessions.get(taskId);
          if (sess && !sess.sessionId) sess.sessionId = parser.sessionId;
          agyTailer?.attach(parser.sessionId);
        }
        // Answered and nothing queued: stdin closes so the CLI can exit. Not while it still waits on background
        // tasks (it goes on when they end): a follow-up typed then still reaches the session, as in its TUI.
        // An error answer (quota, API) ends it right away; otherwise at most STEER_AFTER_ANSWER_MS past the
        // answer, in case a task's end never shows in the stream.
        if (parser instanceof ClaudeStreamParser && parser.finished && (parser.queuedTurns ?? 0) === 0) {
          if (parser.activeBackgroundTasks.size === 0 || parser.resultFailed) closeSteer();
          else if (!steerCap) steerCap = setTimeout(closeSteer, STEER_AFTER_ANSWER_MS).unref();
        }
      });
    }
    const onStderr = (text: string) => {
      armTimer();
      if (parser instanceof AgyCliStreamParser) {
        const idleBg = /root agent idle;\s*waiting(?:\s+up to\s+\S+)?\s+for\s+(\d+)\s+background task/i.exec(text);
        if (idleBg) {
          agyIdleBackgroundCount = Number(idleBg[1]) || 1;
          drainAgyTranscript();
          this.send({
            type: "task_progress",
            task_id: taskId,
            status: `主回复已输出，正在等待 ${agyIdleBackgroundCount} 个后台任务结果`,
          });
          // Strip this routine status line so it doesn't clutter user-facing stderr
          const rest = text
            .split(/\r?\n/)
            .filter((l) => !/root agent idle;\s*waiting/i.test(l))
            .join("\n");
          if (!rest.trim()) return;
          text = rest;
        }
      }
      out.stderr = appendCappedOutput(out.stderr, text);
      // workbuddy_cli.mjs reports the session it actually runs (a failed resume opens a new one) as
      // "session id: <id>" on stderr; the reply itself goes to stdout.
      const sid = cleanSessionId(/^session id:\s*(\S+)/m.exec(text)?.[1]);
      const sess = this.taskSessions.get(taskId);
      if (sid && sess) sess.sessionId = sid;
      this.sendChunk(taskId, "stderr", text);
    };
    if (consoleText) {
      lineText(proc.stderr, onStderr);
    } else {
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", onStderr);
    }

    const clearRunTimers = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
      if (agyTranscriptTimer) {
        clearInterval(agyTranscriptTimer);
        agyTranscriptTimer = undefined;
      }
      if (steerCap) {
        clearTimeout(steerCap);
        steerCap = undefined;
      }
    };

    return new Promise<number>((resolve, reject) => {
      proc.once("error", (e) => {
        clearRunTimers();
        closeSteer();
        rl?.close();
        reject(e);
      });
      proc.once("exit", (code, signal) => {
        clearRunTimers();
        closeSteer();
        drainAgyTranscript();
        // Let the last output drain, but don't wait on a pipe some leftover child still holds.
        let drainTimer: NodeJS.Timeout | undefined;
        const drainGuard = new Promise<void>((r) => {
          drainTimer = setTimeout(r, 3000);
          drainTimer.unref?.();
        });
        void Promise.race([stdoutDone, drainGuard]).then(() => {
          if (drainTimer) clearTimeout(drainTimer);
          rl?.close();
          drainAgyTranscript();
          resolve(timedOut ? TIMED_OUT : (code ?? (signal ? -1 : 1)));
        });
      });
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

  /** The model asked for (or the agent's default) ran out in an earlier task and hasn't reset: one that has quota. */
  /** A command the agent runs here that belongs on the device the code is on (tests, builds, commits): why it is turned down. */
  private executorDeny(taskId: string, use: ToolUse): string | undefined {
    const at = this.editOnly.get(taskId);
    if (!at || use.tool !== "Bash") return undefined;
    const what = executorOnlyEdits(use.input.command ?? "");
    return what ? executorDenyReason(what, at.command, at.source) : undefined;
  }

  private skipLimitedModel(taskId: string, agent: LimitAgent, model: string, models: ModelChoice[], effort: string): string {
    if (!isModelLimited(agent, model)) return model;
    const next = nextModel(agent, models, model, effort);
    if (!next) return model;
    this.notice(taskId, `\n⚡ [模型切换] ${model || "默认模型"} 的额度还没恢复，这次改用 ${next.label}。\n\n`);
    return next.id;
  }

  /** Tasks taken and not over yet, from receipt (preparing a workspace, waiting to start) to the end. */
  private readonly accepted = new Set<string>();

  /** Every task this daemon has on hand: started, or taken and still getting ready. */
  get activeTaskIds(): string[] {
    return [...new Set([...this.accepted, ...this.running.keys()])];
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
    const wsSpec = action === "agent" ? parseWorkspaceSpec(payload.workspace) : undefined;
    /** The code is on another device: the agent works in this device's clone of it. */
    let wsRun: WorkspaceRun | undefined;
    let workDir: string | undefined;
    let worktree: TaskWorktree | undefined;
    let worktreeFinished = false;
    let turnCheckpoint: TurnCheckpoint | null = null;
    let checkpointFinished = false;
    let wbLiveSyncTimer: NodeJS.Timeout | undefined;
    let wbLiveSyncInFlight = false;
    let runStarted = false;

    try {
    if (wsSpec) {
      this.eventLogs.set(taskId, new AgentEventLog());
      this.emitEvent(taskId, { kind: "workspace", status: "syncing", source: wsSpec.sourceName, path: wsSpec.sourcePath });
      try {
        if (!this.relay) throw new Error("和服务器的连接还没建立");
        wsRun = await prepareWorkspace(wsSpec, this.relay, { env: await executionEnvironment(), emit: (e) => this.emitEvent(taskId, e) });
        workDir = wsRun.mirror.workDir;
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        this.emitEvent(taskId, { kind: "workspace", status: "failed", source: wsSpec.sourceName, error: reason });
        this.send(
          taskFinishedMessage({
            taskId,
            status: "failed",
            exitCode: 1,
            error: `取不到 ${wsSpec.sourceName} 上 ${wsSpec.sourcePath} 的代码：${reason}`,
            events: this.eventLogs.get(taskId)?.events,
          }),
        );
        return;
      }
    } else {
      const resolvedCwd = resolveWorkingDirStrict(text("cwd"), this.log);
      if (!resolvedCwd.ok) {
        this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: resolvedCwd.error, errorType: "invalid_cwd" }));
        return;
      }
      workDir = resolvedCwd.dir;
    }

    // The company's policy on this computer (managed-policy.ts): which tasks, in which directories
    const refusal =
      (!wsRun && managedPolicy().allowedRoots.length && !(workDir && pathAllowed(workDir))
        ? `这台电脑的管理员策略只允许在 ${managedPolicy().allowedRoots.join("、")} 里运行任务${workDir ? `，${workDir} 不在其中` : ""}`
        : null);
    if (refusal) {
      this.log(`Refused task ${taskId}: ${refusal}`);
      this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: refusal, errorType: "policy" }));
      return;
    }

    // Refresh the living blueprint before the agent starts:
    // - If a blueprint already exists on disk, refresh asynchronously in the background so every agent
    //   turn starts immediately (saves 1.7–3.0 s of cold wait on repos with updated HEAD).
    // - Only wait briefly (up to 800 ms) when the repo has no blueprint yet.
    if (workDir && !payload.worktree && !wsRun) {
      const bpRoot = findGitRoot(workDir) || workDir;
      const hasExistingBlueprint =
        existsSync(join(bpRoot, "CODE_BLUEPRINT.md")) || existsSync(join(bpRoot, "PROJECT_BLUEPRINT.md"));
      const ensuring = ensureProjectBlueprint(workDir, { log: this.log }).catch(() => false);
      if (!hasExistingBlueprint) {
        await Promise.race([ensuring, new Promise((r) => setTimeout(r, 800).unref?.())]);
      }
    }

    let exe = "";
    let args: string[] = [];
    let isAntigravity = false;
    // memento's Antigravity runner (agy_cli.mjs) & WorkBuddy runner (workbuddy_cli.mjs), run on this process's own runtime
    let agyRunner: string | undefined;
    let wbRunner: string | undefined;
    /** Google's own agy CLI runs the task: the Antigravity app isn't running here (or 2.34+ exposes no CSRF). */
    let officialAgy = false;
    /** Set when Google's official agy CLI runs via memento's ACP runner (`agy_acp.mjs` driving `agy acp --stdio`). */
    let agyAcp: { runner: string; agy: string; appDataDir: AntigravityAppDataDir } | undefined;
    /** When the task started: the background tasks Google's agy CLI started in it are the ones after this. */
    const startedAt = Date.now();
    // Structured agents (Claude, Codex) report every step through the parser.
    let parser: AgentStreamParser | undefined;
    let stdinPrompt: string | undefined;
    let claudeSettings: string | undefined;
    let consoleEncoding: string | null | undefined;
    /** Windows shell tasks run by cmd.exe: their args go to it as written (see shellInvocation). */
    let shellVerbatim: boolean | undefined;
    /** Added to the agent's environment (the WorkBuddy gateway, delegation context, etc.). */
    const env0: NodeJS.ProcessEnv = {
      MEMENTO_TASK_ID: taskId,
      MEMENTO_DELEGATION_DEPTH: String(
        Number.isFinite(Number(payload.delegation_depth)) && Number(payload.delegation_depth) >= 0
          ? Math.floor(Number(payload.delegation_depth))
          : 0,
      ),
    };
    const convEnvId = text("conversation_id");
    if (convEnvId) env0.MEMENTO_CONVERSATION_ID = convEnvId;
    /** Set for Codex tasks: memento's runner and the Codex binary it drives. */
    let codex: { runner: string; codex: string } | undefined;
    /** Set for ACP agents (OpenCode, Gemini CLI, ...): the agent's own executable, which memento's runner starts. */
    let acpExe: string | undefined;
    /** Set when a WorkBuddy ≥ 5.8 task runs on memento's managed gateway (used to mirror its session back to Desktop). */
    let workbuddyManagedCwd: string | undefined;

    const binary = (text("binary") || "claude").toLowerCase();
    let prompt = text("prompt");
    const askedSession = text("session_id").trim();
    // Only an id an agent could have made: text taken for one (an older daemon read `\"\"` out of a tool's
    // output) resumes nothing, so the task starts a session of its own and reports that one instead
    let sessionId = cleanSessionId(askedSession) ?? "";
    this.taskSessions.set(taskId, { binary, sessionId: sessionId || undefined });
    let model = text("model");
    const effort = text("effort");
    const permissionMode = normalizePermissionMode(text("permission_mode"));
    const rawSysAppend = text("system_prompt_append");
    const offlineMind = !rawSysAppend ? await getOfflineMindSnapshot() : null;
    let sysAppend = rawSysAppend || offlineMind || "";
    if (workDir && !sessionId) {
      const bpRoot = findGitRoot(workDir) || workDir;
      const bpFile = ["CODE_BLUEPRINT.md", "PROJECT_BLUEPRINT.md"].map((f) => join(bpRoot, f)).find((f) => existsSync(f)) ?? "";
      if (
        bpFile &&
        !sysAppend.includes("CODE_BLUEPRINT.md") &&
        !sysAppend.includes("PROJECT_BLUEPRINT.md") &&
        !sysAppend.includes("[架构心智指引]")
      ) {
        let bpHint = `[架构心智指引] 当前项目根目录有随提交更新的代码蓝图 (${bpFile})。新会话或跨模块排查前先读它开头的「0. 速览与章节索引」，再按索引里的行号只读需要的章节，不要整份读入。`;
        const bizFile = join(bpRoot, "BUSINESS_BLUEPRINT.md");
        if (existsSync(bizFile)) {
          bpHint += `\n[业务心智指引] 同目录的业务蓝图 (${bizFile}) 写着用户定下的业务规则、术语、流程和状态归属，每条挂了代码位置和测试。动手前先看开头索引里和这次改动相关的条目；改了条目「代码」里列的文件，确认这条规则还成立；用户提出新的长期规则时，按文件里的格式补一条并挂上代码和测试。`;
        }
        sysAppend = sysAppend ? `${sysAppend}\n\n${bpHint}` : bpHint;
      }
    }
    // The code is on another device: the agent can run its tests and builds there, on its changes
    if (wsRun && action === "agent") {
      this.sourceExec ??= new SourceExecBridge(() => this.relay, (tid, e) => this.emitEvent(tid, e));
      const cli = await this.sourceExec.register(taskId, wsRun);
      if (cli) {
        env0.MEMENTO_SOURCE_URL = cli.url;
        this.editOnly.set(taskId, { command: cli.command, source: wsRun.spec.sourceName });
        const hint = sourceExecHint(cli.command, wsRun.spec.sourceName);
        // Codex and Antigravity take no appended system prompt here: the rules go at the top of the task instead
        if (binary.includes("claude") || binary.includes("workbuddy") || binary.includes("codebuddy")) sysAppend = sysAppend ? `${sysAppend}\n\n${hint}` : hint;
        else prompt = `${hint}\n\n---\n\n${prompt}`;
      }
    }

    // Materialize uploaded base64 images on the local device so local Agent CLI can view them
    if (Array.isArray(payload.images) && payload.images.length > 0) {
      const convId =
        text("conversation_id") ||
        prompt.match(/\/tmp\/memento_images\/([a-zA-Z0-9_-]+)\//)?.[1] ||
        taskId;
      // On Windows use tmpdir()/memento_images (falling back to ~/.memento/tmp_images) instead of /tmp;
      // on POSIX keep /tmp/memento_images/<conv>/… (linking into /data2 when present & writable).
      const imageBaseDir = resolveImageBaseDir();
      if (Date.now() - lastImageSweepAt >= IMAGE_SWEEP_INTERVAL_MS) {
        lastImageSweepAt = Date.now();
        cleanupExpiredImageDirs(imageBaseDir, { keepDirName: convId });
      }
      const tmpDir = join(imageBaseDir, convId);
      let imgDir = tmpDir;
      if (process.platform !== "win32" && existsSync("/data2")) {
        try {
          const bigDir = join("/data2/memento/images", convId);
          mkdirSync(bigDir, { recursive: true });
          mkdirSync(imageBaseDir, { recursive: true });
          if (!existsSync(tmpDir)) symlinkSync(bigDir, tmpDir);
          if (realpathSync(tmpDir) === realpathSync(bigDir)) imgDir = bigDir;
        } catch {
          // stay on imageBaseDir
        }
      }
      try {
        mkdirSync(imgDir, { recursive: true });
        // The names the prompt gives them (each question its own, so a later one doesn't overwrite this one's);
        // a server that doesn't send them still says image_<n>
        const names = Array.isArray(payload.image_names) ? payload.image_names.map((n) => String(n ?? "")) : [];
        for (let idx = 0; idx < payload.images.length; idx++) {
          const img = String(payload.images[idx] ?? "");
          if (img.startsWith("data:image/")) {
            const commaIdx = img.indexOf(",");
            if (commaIdx > 0) {
              const header = img.slice(0, commaIdx);
              const b64data = img.slice(commaIdx + 1);
              const mime = header.split(";")[0]?.split(":")[1] ?? "image/png";
              let ext = mime.split("/")[1] ?? "png";
              if (ext === "jpeg") ext = "jpg";
              const given = names[idx] ?? "";
              const imgPath = join(imgDir, /^image_[A-Za-z0-9_]{1,40}\.[a-z0-9]{2,5}$/i.test(given) ? given : `image_${idx + 1}.${ext}`);
              writeFileSync(imgPath, Buffer.from(b64data, "base64"));
            }
          }
        }
      } catch (err) {
        this.log(`Failed to materialize local image attachments: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Point /tmp/memento_images/<conv>/… at the actual writable path on Windows (or whenever redirected)
      if (process.platform === "win32") prompt = localImagePaths(prompt, convId, resolve(imgDir));
    }

    // Materialize uploaded general attachments (audio, docs, video, code, archives) on the local device
    if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
      const convId =
        text("conversation_id") ||
        prompt.match(/\/tmp\/memento_attachments\/([a-zA-Z0-9_-]+)\//)?.[1] ||
        taskId;
      const attBaseDir = resolveAttachmentBaseDir();
      if (Date.now() - lastAttachmentSweepAt >= IMAGE_SWEEP_INTERVAL_MS) {
        lastAttachmentSweepAt = Date.now();
        cleanupExpiredImageDirs(attBaseDir, { keepDirName: convId });
      }
      const tmpAttDir = join(attBaseDir, convId);
      let attDir = tmpAttDir;
      if (process.platform !== "win32" && existsSync("/data2")) {
        try {
          const bigDir = join("/data2/memento/attachments", convId);
          mkdirSync(bigDir, { recursive: true });
          mkdirSync(attBaseDir, { recursive: true });
          if (!existsSync(tmpAttDir)) symlinkSync(bigDir, tmpAttDir);
          if (realpathSync(tmpAttDir) === realpathSync(bigDir)) attDir = bigDir;
        } catch {
          // stay on attBaseDir
        }
      }
      const failedNames: string[] = [];
      try {
        mkdirSync(attDir, { recursive: true });
        const rawList = payload.attachments.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
        const concurrency = 3;
        let cursor = 0;
        const worker = async () => {
          while (cursor < rawList.length) {
            const idx = cursor++;
            const item = rawList[idx]!;
            const given = String(item.disk_name ?? "");
            const safeDisk = /^att_[A-Za-z0-9_.-]{1,96}$/i.test(given) && !given.includes("..") ? given : `att_${idx + 1}.bin`;
            const destPath = join(attDir, safeDisk);
            try {
              if (typeof item.data_base64 === "string" && item.data_base64) {
                const bytes = Buffer.from(item.data_base64, "base64");
                if (bytes.length > 0) writeFileSync(destPath, bytes);
                else failedNames.push(String(item.name || safeDisk));
              } else if (typeof item.url === "string" && item.url && this.downloadServerFile) {
                const written = await this.downloadServerFile(item.url, destPath);
                if (written <= 0) failedNames.push(String(item.name || safeDisk));
              } else if (typeof item.url === "string" && item.url && this.fetchServerFile) {
                const bytes = await this.fetchServerFile(item.url);
                if (bytes && bytes.length > 0) writeFileSync(destPath, bytes);
                else failedNames.push(String(item.name || safeDisk));
              } else {
                failedNames.push(String(item.name || safeDisk));
              }
            } catch (err) {
              this.log(`Failed to download attachment ${safeDisk}: ${err instanceof Error ? err.message : String(err)}`);
              failedNames.push(String(item.name || safeDisk));
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, rawList.length) }, () => worker()));
      } catch (err) {
        this.log(`Failed to materialize local file attachments: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (failedNames.length > 0) {
        prompt = `${prompt}\n\n[注意] 以下附件未能下载到本地设备：${failedNames.join("、")}。请告知用户检查网络连接后重试。`;
      }
      if (process.platform === "win32") prompt = localAttachmentPaths(prompt, convId, resolve(attDir));
    }

    if (action === "shell") {
      const shell = shellInvocation(text("command"));
      exe = shell.exe;
      args = shell.args;
      shellVerbatim = shell.verbatim;
      if (process.platform === "win32") consoleEncoding = await windowsConsoleEncoding();
    } else {
      isAntigravity = binary.includes("agy") || binary.includes("antigravity");
      const isWorkbuddy = binary.includes("workbuddy") || binary.includes("codebuddy");
      if (isWorkbuddy) await ensureWorkbuddyCliInstalled();
      let customAcpAgents: import("./acp-runner/protocol.js").AcpAgent[] | undefined;
      try {
        customAcpAgents = (await loadConfig()).customAcpAgents;
      } catch {
        // ignore
      }
      const acp = acpAgent(binary, customAcpAgents);
      const candidates = binary === "workbuddy" ? ["workbuddy_cli.mjs", "workbuddy.cmd", "workbuddy", "codebuddy"] : acp ? acp.bins : [binary];
      const wbExtraDirs = isWorkbuddy
        ? [join(homeDir(), ".workbuddy", "bin"), join(homeDir(), "AppData", "Local", "workbuddy", "bin"), join(homeDir(), ".local", "bin")]
        : undefined;
      const resolved = isAntigravity ? await antigravityExecutable() : await findExecutable(candidates, undefined, undefined, wbExtraDirs);
      if (!resolved) {
        let tip = "";
        if (isAntigravity) {
          tip =
            "\n💡 Antigravity 运行脚本没能写入 ~/.gemini/antigravity/bin（检查该目录的写权限和磁盘空间），并请保持 Antigravity 应用运行；处理后重启 Memento。";
        } else if (isWorkbuddy) {
          tip = "\n💡 未检测到 CodeBuddy/WorkBuddy 命令行工具。请运行 npm install -g @tencent-ai/codebuddy-code 进行安装，并确保腾讯 WorkBuddy 客户端保持启动。";
        } else if (binary.includes("claude")) {
          tip = "\n💡 请运行 npm install -g @anthropic-ai/claude-code 安装 Claude Code CLI";
        } else if (binary.includes("codex")) {
          tip = "\n💡 请运行 npm install -g @openai/codex 或参考 Codex 官方文档安装 Codex CLI";
        } else if (acp) {
          tip = `\n💡 这台设备上没找到 ${acp.label}（${acp.bins.join(" / ")}），装好并登录后再试`;
        }
        this.send(
          taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: `Agent CLI executable not found on device: ${binary}${tip}` }),
        );
        wsRun?.release();
        wsRun = undefined;
        return;
      }
      exe = resolved;
      if (isAntigravity && exe.toLowerCase().endsWith(".mjs")) {
        agyRunner = exe;
        exe = process.execPath;
      }
      if (!this.eventLogs.has(taskId)) this.eventLogs.set(taskId, new AgentEventLog());

      // Persistent conversation-scoped worktree (or isolated per-task worktree when parallel sub-agents run on the same repo).
      if (payload.worktree === true && workDir && !wsRun) {
        const isolated = payload.isolated_worktree === true;
        const made = await TaskWorktree.ensureForConversation(workDir, {
          taskId,
          conversationId: isolated ? undefined : text("conversation_id") || undefined,
          worktreePath: isolated ? undefined : text("worktree_path") || undefined,
          worktreeBranch: isolated ? undefined : text("worktree_branch") || undefined,
          env: await executionEnvironment(),
        });
        if (made.tree) {
          worktree = made.tree;
          workDir = made.tree.workDir;
          this.emitEvent(taskId, {
            kind: "worktree",
            status: made.reused ? "reused" : "created",
            persistent: made.tree.persistent,
            branch: made.tree.branch,
            path: made.tree.path,
            repo: made.tree.repoRoot,
            ...(made.copiedFiles?.length ? { copied_files: made.copiedFiles } : {}),
            ...(made.setup?.ran
              ? {
                  setup_ran: true,
                  setup_ok: made.setup.ok,
                  setup_command: made.setup.command,
                  ...(made.setup.output ? { setup_output: made.setup.output } : {}),
                }
              : {}),
          });
        } else {
          this.emitEvent(taskId, { kind: "worktree", status: "skipped", reason: made.reason });
        }
      }

      // Capture a hidden Git ref snapshot (`refs/memento/checkpoints/<id>/before`) before the agent runs
      // so every code-editing turn gets an isolated diff and safe one-click revert without touching HEAD.
      if (workDir && !wsRun) {
        turnCheckpoint = await TurnCheckpoint.start(workDir, taskId, await executionEnvironment()).catch(() => null);
      }

      if (binary.includes("claude")) {
        const settings: Record<string, unknown> = {};
        if (effort) settings.effortLevel = effort;
        // Background memory consolidation (auto-dream) never runs as sdk-cli but would under memento's own name;
        // it stays with the user's own Claude Code sessions, as before, rather than spending quota on memento's runs.
        settings.autoDreamEnabled = false;
        Object.assign(env0, claudeClientEnv(payload.claude_entrypoint));
        // Report each tool call to the server, which pushes risky ones to the phone.
        this.hookBridge ??= new HookBridge(
          (tid, use) => this.send({ type: "agent_tool_use", task_id: tid, ...use }),
          (tid, use) => this.executorDeny(tid, use),
        );
        const hooks = await this.hookBridge.claudeHooks(taskId);
        if (hooks) settings.hooks = hooks;
        claudeSettings = Object.keys(settings).length ? JSON.stringify(settings) : undefined;
        model = this.skipLimitedModel(taskId, "claude", model, CLAUDE_MODELS, effort);
        // The session's latest copy is on another device: fetched first, so it goes on here as is
        const sessionHome = text("session_home");
        if (sessionId && sessionHome && workDir) {
          try {
            if (!this.relay) throw new Error("和服务器的连接还没建立");
            const got = await fetchClaudeSession({ sessionId, sourceDeviceId: sessionHome, workDir, relay: this.relay });
            this.emitEvent(taskId, { kind: "session_sync", status: got.status, ...(got.bytes ? { bytes: got.bytes } : {}), ...(got.direct ? { direct_bytes: got.direct } : {}) } as unknown as AgentEvent);
            this.log(`Session ${sessionId} from ${sessionHome}: ${got.status}${got.bytes ? ` (${got.bytes} bytes)` : ""}`);
          } catch (e) {
            throw new Error(`${SESSION_UNAVAILABLE} ${sessionId.slice(0, 8)}：${e instanceof Error ? e.message : e}。可以点「瘦身后重试」，用它的核心记忆快照在这台设备上接着做`);
          }
        }
        if (sessionId) {
          this.idleCompactor.cancel(sessionId);
          // Goes on with the Claude Code build that ran the session last (the terminal's, an editor's): another
          // build starts its requests differently and the whole history is written to the cache again
          try {
            const build = await matchingBuild(exe, await findClaudeSession(sessionId), await executionEnvironment());
            if (build) {
              exe = build.path;
              this.log(`Session ${sessionId} goes on with Claude Code ${build.version} (${build.source}), the build that ran it last${build.had ? `, not ${build.had}` : ""}: its cache still applies`);
            }
          } catch {
            // the default build then
          }
        }
        const sessionName = claudeSessionName(text("title"), text("user_question"), prompt);
        args = claudeArgs({ sessionId, sysAppend, model, settingsJson: claudeSettings, sessionName, permissionMode });
        parser = new ClaudeStreamParser({ approvals: permissionMode !== "full" });
        stdinPrompt = prompt;
        this.claudeTasks.add(taskId);
      } else if (acp) {
        // Any Agent Client Protocol agent, through memento's generic runner on this process's own runtime
        const agentExe = exe;
        acpExe = agentExe;
        const runner = await acpRunnerScript();
        exe = process.execPath;
        env0.ELECTRON_RUN_AS_NODE = "1";
        env0.MEMENTO_ACP_AGENT_ID = acp.id;
        args = acpRunnerArgs({ runner, agent: acp, agentExe, workDir, sessionId, model, permissionMode, prompt: sysAppend ? wrapMementoContext(sysAppend, prompt) : prompt });
        parser = new UniversalStreamParser({ sessionFromStdout: false });
        this.runnerTasks.add(taskId);
      } else if (binary.includes("codex")) {
        codex = { runner: await codexRunner(), codex: exe };
        exe = process.execPath;
        model = this.skipLimitedModel(taskId, "codex", model, await codexModels(), effort);
        const sessionHome = text("session_home");
        if (sessionId && sessionHome && workDir) {
          try {
            if (!this.relay) throw new Error("和服务器的连接还没建立");
            const got = await fetchCodexSession({ sessionId, sourceDeviceId: sessionHome, workDir, relay: this.relay });
            this.emitEvent(taskId, { kind: "session_sync", status: got.status, ...(got.bytes ? { bytes: got.bytes } : {}), ...(got.direct ? { direct_bytes: got.direct } : {}) } as unknown as AgentEvent);
            this.log(`Codex session ${sessionId} from ${sessionHome}: ${got.status}${got.bytes ? ` (${got.bytes} bytes)` : ""}`);
          } catch (e) {
            throw new Error(`${SESSION_UNAVAILABLE} ${sessionId.slice(0, 8)}：${e instanceof Error ? e.message : e}。可以点「瘦身后重试」，用它的核心记忆快照在这台设备上接着做`);
          }
        }
        args = codexArgs({ ...codex, workDir, sessionId, fork: payload.fork === true, effort, model, permissionMode, prompt });
        parser = new CodexStreamParser();
        this.runnerTasks.add(taskId);
      } else if (isWorkbuddy) {
        const isNativeCodebuddy = exe.toLowerCase().includes("codebuddy");
        const sessionHome = text("session_home");
        if (sessionId && sessionHome && workDir) {
          try {
            if (!this.relay) throw new Error("和服务器的连接还没建立");
            const got = await fetchWorkbuddySession({
              sessionId,
              sourceDeviceId: sessionHome,
              workDir,
              relay: this.relay,
              title: text("title").trim() || extractUserTitleFromText(text("user_question") || prompt),
              targetRoot: isNativeCodebuddy ? join(homeDir(), ".codebuddy", "projects") : undefined,
            });
            this.emitEvent(taskId, { kind: "session_sync", status: got.status, ...(got.bytes ? { bytes: got.bytes } : {}), ...(got.direct ? { direct_bytes: got.direct } : {}) } as unknown as AgentEvent);
            this.log(`WorkBuddy session ${sessionId} from ${sessionHome}: ${got.status}${got.bytes ? ` (${got.bytes} bytes)` : ""}`);
          } catch (e) {
            throw new Error(`${SESSION_UNAVAILABLE} ${sessionId.slice(0, 8)}：${e instanceof Error ? e.message : e}。可以点「瘦身后重试」，用它的核心记忆快照在这台设备上接着做`);
          }
        }
        if (!isNativeCodebuddy) {
          // Run workbuddy_cli.mjs on Memento's own runtime (Electron as Node in the desktop app) so machines
          // without a global system `node` binary still execute WorkBuddy tasks seamlessly.
          if (exe.toLowerCase().endsWith(".mjs")) {
            wbRunner = exe;
            exe = process.execPath;
          }
          // WorkBuddy ≥ 5.8 has no gateway of its own any more: the runner uses the one memento serves for this
          // directory (after the worktree, which moves it).
          const { gateway, error: gatewayError } = await this.workbuddyGateway(taskId, workDir, sessionId);
          if (gateway) {
            env0.MEMENTO_WORKBUDDY_GATEWAY_FILE = gateway.file;
            workbuddyManagedCwd = gateway.cwd ?? workbuddyCliDir();
          } else if (gatewayError) {
            env0.MEMENTO_WORKBUDDY_GATEWAY_ERROR = gatewayError;
          }
          args = [
            ...(sessionId ? ["--resume", sessionId] : []),
            ...(model ? ["--model", model] : []),
            ...(effort ? ["--effort", effort] : []),
            ...(sysAppend ? ["--append-system-prompt", sysAppend] : []),
            "-p",
            prompt,
          ];
          parser = new UniversalStreamParser({ sessionFromStdout: false });
          this.runnerTasks.add(taskId);
        } else {
          // Native WorkBuddy / CodeBuddy CLI supports Claude-compatible stream-json; headless tool use needs -y.
          // A session missing on this device falls through to the "session not found" retry below.
          args = [
            "--output-format",
            "stream-json",
            "-y",
            ...(sessionId ? ["--resume", sessionId] : []),
            ...(model ? ["--model", model] : []),
            ...(effort ? ["--effort", effort] : []),
            ...(sysAppend ? ["--append-system-prompt", sysAppend] : []),
            "-p",
            prompt,
          ];
          // -y approves everything and there's no channel back for answers: never approval cards here
          parser = new ClaudeStreamParser();
          this.noSteerTasks.add(taskId);
        }
      } else if (isAntigravity) {
        args = antigravityArgs({
          sessionId,
          model,
          effort,
          timeoutSeconds: task.timeoutSeconds,
          prompt,
        });
        parser = new UniversalStreamParser({ sessionFromStdout: false });
        this.runnerTasks.add(taskId);
      } else {
        args = [
          ...(sessionId ? ["--resume", sessionId] : []),
          ...(model ? ["--model", model] : []),
          ...(task.timeoutSeconds > 0 ? ["--timeout", String(Math.max(60, task.timeoutSeconds - 15))] : ["--timeout", "0"]),
          "-p",
          prompt,
        ];
        parser = new UniversalStreamParser();
        this.noSteerTasks.add(taskId);
      }
    }

    this.send({ type: "task_progress", task_id: taskId, status: "running" });
    const out = { stdout: "", stderr: "" };
    this.outputs.set(taskId, out);
    runStarted = true;
    if (askedSession && !sessionId) {
      this.log(`Task ${taskId}: session id ${JSON.stringify(askedSession.slice(0, 60))} isn't one, starting a new session`);
      this.notice(taskId, "\n⚡ [自动自愈] 这个对话记下的会话号无效（不是智能体生成的会话号），已改为新开会话执行，之后的追问会接着这个新会话。\n\n");
    }

      // The Codex, Antigravity and WorkBuddy runners run on this process's own runtime (Electron as Node in the desktop app)
      const env = { ...withExeDirOnPath(await executionEnvironment(), codex?.codex ?? agyRunner ?? wbRunner ?? acpExe ?? exe), ...env0 };
      if (codex || agyRunner || wbRunner) env.ELECTRON_RUN_AS_NODE = "1";
      /** Has this task run on Google's agy CLI from here on: ACP runner when supported, else stream-json print mode. */
      const toOfficialCli = async (cli: string) => {
        agyRunner = undefined;
        officialAgy = true;
        // A model that ran out of quota in an earlier task: straight to one that has some
        if (isExhausted(model)) {
          const next = nextAgyModel(await listAgyModels(cli, env), model, effort);
          if (next) {
            this.notice(taskId, `\n⚡ [模型切换] ${model || "默认模型"} 的额度还没恢复，这次改用 ${next.label}。\n\n`);
            model = next.id;
          }
        }
        env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
        const useAcp = await officialAgySupportsAcp(cli, env);
        if (useAcp) {
          // Google's `agy acp --stdio --app-data-dir antigravity` natively reads & writes the Desktop app's
          // store (`~/.gemini/antigravity`), so Desktop sessions resume IN-PLACE with true bidirectional sync
          // instead of forking into a detached `antigravity-cli` trajectory!
          const appDataDir = selectAntigravityAppDataDir(sessionId);
          const runnerScript = await agyAcpRunner();
          agyAcp = { runner: runnerScript, agy: cli, appDataDir };
          exe = process.execPath;
          env.ELECTRON_RUN_AS_NODE = "1";
          Object.assign(env, withExeDirOnPath(env, cli));
          if (sysAppend) env.MEMENTO_AGY_SYSTEM_APPEND = sysAppend;
          this.runnerTasks.add(taskId);
          this.noSteerTasks.delete(taskId);
          this.log(`Task ${taskId}: using Google's agy CLI via ACP runner (${cli}, appDataDir=${appDataDir})`);
          return {
            args: antigravityAcpArgs({ ...agyAcp, workDir, sessionId, model, effort, timeoutSeconds: task.timeoutSeconds, permissionMode, prompt }),
            parser: new UniversalStreamParser({ sessionFromStdout: false }) as AgentStreamParser,
          };
        }
        // Legacy non-ACP print mode (`agy -p`) cannot pass `--app-data-dir`, so it keeps its own trajectory
        // store (`~/.gemini/antigravity-cli`) separate from the Desktop app (`~/.gemini/antigravity`).
        // Bridge a desktop-only conversation's recent transcript into a fresh CLI session once.
        if (sessionId && !antigravityCliHasConversation(sessionId) && antigravityDesktopHasConversation(sessionId)) {
          const desktopSid = sessionId;
          const alreadyHasHistory = prompt.includes("【前文对话历史") || prompt.includes("【前序会话核心记忆快照");
          const ctx = alreadyHasHistory ? undefined : antigravityDesktopTranscriptContext(desktopSid);
          if (ctx) {
            prompt = `${ctx}\n【当前用户指令】\n${prompt}`;
          }
          this.log(`Task ${taskId}: session ${desktopSid} is in Antigravity desktop store only (non-ACP CLI); starting bridged agy CLI session`);
          this.notice(
            taskId,
            `\n⚡ [会话接续] 原会话 ${desktopSid.slice(0, 8)} 属于 Antigravity 桌面应用，当前 agy 版本不支持 ACP 共享会话库；${ctx ? "已自动携带最近对话上下文" : "已自动"}在 agy 中开启续接会话，后续对话将在新会话里原样继续。\n\n`,
          );
          sessionId = "";
        }
        agyAcp = undefined;
        exe = cli;
        delete env.ELECTRON_RUN_AS_NODE;
        this.runnerTasks.delete(taskId);
        this.noSteerTasks.add(taskId);
        return {
          args: antigravityArgs({ sessionId, model, effort, timeoutSeconds: task.timeoutSeconds, prompt, official: true }),
          parser: new AgyCliStreamParser() as AgentStreamParser,
        };
      };
      if (isAntigravity) {
        const ag = await discoverAntigravityEnv();
        const cli = ag ? undefined : await ensureOfficialAgyCli();
        if (ag) {
          Object.assign(env, ag);
        } else if (cli) {
          // No Antigravity app here, or one that keeps its language server to itself: Google's own CLI in
          // print mode, in its own conversations
          this.log(`Task ${taskId}: Antigravity app not reachable, using Google's agy CLI at ${cli}`);
          ({ args, parser } = await toOfficialCli(cli));
        } else {
          this.send(
            taskFinishedMessage({
              taskId,
              status: "failed",
              exitCode: 1,
              error:
                "💡 本机的 Antigravity 应用不对外开放会话接口（2.34 起不再提供 CSRF 令牌），也没能自动装上 Google 官方 agy 命令行。\n\n" +
                "macOS / Linux：在终端运行 curl -fsSL https://antigravity.google/cli/install.sh | bash\n" +
                "Windows：在 PowerShell 运行 irm https://antigravity.google/cli/install.ps1 | iex\n" +
                "装好后它会沿用 Antigravity 应用的登录（没有桌面的服务器在终端里运行一次 agy 完成登录），之后任务自动改用它。",
            }),
          );
          return;
        }
      }
      /** The model Antigravity retries take: none once Google's CLI turned it down. */
      let agyModel = model;
      /** Antigravity's arguments and parser for a run: ACP runner, official CLI stream-json, or memento's app runner. */
      const agyRun = (o: Omit<Parameters<typeof antigravityArgs>[0], "official">) => {
        if (agyAcp) {
          parser = new UniversalStreamParser({ sessionFromStdout: false });
          return { args: antigravityAcpArgs({ ...agyAcp, workDir, permissionMode, ...o }), parser };
        }
        parser = officialAgy ? new AgyCliStreamParser() : new UniversalStreamParser({ sessionFromStdout: false });
        return { args: antigravityArgs({ ...o, official: officialAgy }), parser };
      };
      /** Where the latest run's stderr starts: a retry that succeeded leaves the earlier errors above it. */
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

      const syncLocalDesktopFinal = async (wasCancelled: boolean, finalExitCode: number, resolvedSid?: string | null) => {
        if (wbLiveSyncTimer) {
          clearInterval(wbLiveSyncTimer);
          wbLiveSyncTimer = undefined;
        }
        // Keep Google agy CLI's local conversation title & Desktop project aligned with Memento (R-TITLE-CONSISTENT, R-BIDIRECTIONAL-SYNC),
        // even when the user stopped a turn mid-flight so the partial session still binds to the right Desktop project.
        const finalAgySid =
          officialAgy && (finalExitCode === 0 || wasCancelled)
            ? (cleanSessionId(parser?.sessionId) ?? (resolvedSid ? cleanSessionId(resolvedSid) : undefined))
            : undefined;
        if (finalAgySid) {
          const desiredTitle = text("title").trim() || extractUserTitleFromText(text("user_question") || prompt);
          if (desiredTitle) {
            try {
              updateAntigravitySessionTitle(finalAgySid, desiredTitle);
            } catch {
              // non-critical title sync
            }
          }
          if (agyAcp?.appDataDir === "antigravity" && workDir) {
            try {
              const projectId = resolveAntigravityDesktopProjectId(workDir);
              if (projectId) bindAntigravitySessionProject(finalAgySid, projectId, "antigravity");
            } catch {
              // non-critical Desktop project binding
            }
          }
        }
        const wbSid = resolvedSid ?? cleanSessionId(parser?.sessionId) ?? (sessionId || null);
        if (workbuddyManagedCwd && wbSid) {
          const wbTitle = text("title").trim() || extractUserTitleFromText(text("user_question") || prompt);
          await syncWorkbuddySessionToDesktop(wbSid, {
            cwd: workDir,
            gatewayCwd: workbuddyManagedCwd,
            title: wbTitle,
            status: "completed",
          })
            .then((r) => {
              if (r.synced) this.log(`Synced WorkBuddy session ${wbSid} to Desktop${r.dbUpdated ? " (+db)" : ""}`);
            })
            .catch((e) => this.log(`WorkBuddy Desktop sync skipped for ${wbSid}: ${e instanceof Error ? e.message : e}`));
        }
      };

      // During long-running WorkBuddy managed gateway tasks, incrementally mirror the active transcript into
      // WorkBuddy Desktop every 6s so the user can watch progress live on the desktop app too.
      if (workbuddyManagedCwd) {
        const wbTitle = text("title").trim() || extractUserTitleFromText(text("user_question") || prompt);
        const managedCwd = workbuddyManagedCwd;
        wbLiveSyncTimer = setInterval(() => {
          if (wbLiveSyncInFlight || this.cancelledTasks.has(taskId)) return;
          const liveSid = cleanSessionId(parser?.sessionId) ?? (sessionId || null);
          if (!liveSid) return;
          wbLiveSyncInFlight = true;
          void syncWorkbuddySessionToDesktop(liveSid, {
            cwd: workDir,
            gatewayCwd: managedCwd,
            title: wbTitle,
            status: "running",
          })
            .catch(() => {})
            .finally(() => {
              wbLiveSyncInFlight = false;
            });
        }, 6_000);
        wbLiveSyncTimer.unref?.();
      }

      let exitCode = await run({ args, parser, stdinPrompt, consoleEncoding });
      if (this.cancelledTasks.has(taskId)) {
        await syncLocalDesktopFinal(true, exitCode);
        this.log(`Task ${taskId} was cancelled by user; skipping retries`);
        return;
      }
      // Errors can come on stderr or inside the JSON stream; retries look at both.
      const errScan = () => `${out.stderr}\n${parser?.errors ?? ""}`;
      const lastErrors = () => `${out.stderr.slice(runFrom)}\n${parser?.errors ?? ""}`;
      if (officialAgy && !model && parser?.model) noteDefaultModel(parser.model);

      // Retry 0.1: the Antigravity app's language server turned the runner away (no CSRF token for other
      // programs since 2.34): the same task on Google's CLI, which shares the app's sign-in
      if (exitCode !== 0 && isAntigravity && !officialAgy && isAppAuthRejection(lastErrors()) && !this.cancelledTasks.has(taskId)) {
        const cli = await ensureOfficialAgyCli();
        if (cli) {
          this.log(`Task ${taskId}: Antigravity app refused agentapi (CSRF), retrying on Google's agy CLI at ${cli}`);
          this.notice(taskId, "\n⚡ [环境自愈] Antigravity 应用不再对外开放会话接口，已自动改用 Google 官方 agy 命令行（沿用同一账号登录）重新执行...\n\n");
          const first = await toOfficialCli(cli);
          parser = first.parser;
          agyModel = model;
          exitCode = await run({ args: first.args, parser, stdinPrompt, consoleEncoding });
        }
      }

      // Retry 0.4: Google's CLI ran out of this model's quota (each model has its own): go on with another
      for (let switches = 0; exitCode !== 0 && officialAgy && switches < 3 && !this.cancelledTasks.has(taskId); switches++) {
        const quota = agyQuotaMessage(lastErrors());
        if (!quota) break;
        const models = await listAgyModels(agyAcp?.agy ?? exe, env);
        // No model asked for and the CLI failed before naming it: its default, which `agy models` lists first
        const failed = agyModel || parser?.model || models[0]?.id || "";
        if (!agyModel) noteDefaultModel(failed);
        noteQuotaExhausted(failed, quota);
        this.reportModelLimits();
        const next = nextAgyModel(models, failed, effort);
        if (!next) break;
        const reset = quotaResetMs(quota);
        this.notice(
          taskId,
          `\n⚡ [模型切换] ${failed || "默认模型"} 的额度用完了${reset ? `（约 ${Math.ceil(reset / 3_600_000)} 小时后恢复）` : ""}，改用 ${next.label} 继续。\n\n`,
        );
        agyModel = next.id;
        exitCode = await run(agyRun({ sessionId, model: agyModel, effort, timeoutSeconds: task.timeoutSeconds, prompt }));
      }

      // Retry 0.42: the Antigravity app's model ran out of quota (each has its own; the default heavy model
      // runs out first, Flash still answers): a new session on the runner's other tiers
      if (exitCode !== 0 && isAntigravity && !officialAgy && !this.cancelledTasks.has(taskId) && agyQuotaMessage(lastErrors())) {
        for (const tier of appQuotaFallbacks(model)) {
          if (this.cancelledTasks.has(taskId)) break;
          const quota = agyQuotaMessage(lastErrors())!;
          const reset = quotaResetMs(quota);
          this.notice(
            taskId,
            `\n⚡ [模型切换] ${model || "默认模型"} 的额度用完了${reset ? `（约 ${Math.ceil(reset / 3_600_000)} 小时后恢复）` : ""}，改用 ${tier.toUpperCase()} 档位继续。\n\n`,
          );
          model = tier;
          exitCode = await run(agyRun({ model, effort, timeoutSeconds: task.timeoutSeconds, prompt }));
          if (exitCode === 0 || !agyQuotaMessage(lastErrors())) break;
        }
      }

      // Retry 0.45: Claude Code's or Codex's model ran out (a limit of the model, not the account's): go on with another
      const limitAgent: LimitAgent | undefined = action !== "agent" ? undefined : binary.includes("claude") ? "claude" : binary.includes("codex") ? "codex" : undefined;
      if (limitAgent && !model) noteAgentDefault(limitAgent, parser?.model);
      for (let switches = 0; limitAgent && switches < 3 && !this.cancelledTasks.has(taskId); switches++) {
        const choices = limitAgent === "claude" ? CLAUDE_MODELS : await codexModels();
        const current = model || parser?.model || "";
        const hit =
          limitAgent === "claude"
            ? claudeModelLimit(lastErrors(), current, parser instanceof ClaudeStreamParser ? parser.rejectedLimit : undefined)
            : codexModelLimit(lastErrors(), current, choices);
        if (!hit) break;
        noteModelLimit(limitAgent, hit.model, hit.message, hit.until);
        this.reportModelLimits();
        const next = nextModel(limitAgent, choices, hit.model || current, effort);
        if (!next) break;
        const hours = hit.until ? Math.ceil((hit.until - Date.now()) / 3_600_000) : 0;
        this.notice(
          taskId,
          hit.unsupported
            ? `\n⚡ [模型切换] 这个账号用不了 ${hit.model || current || "默认模型"}，改用 ${next.label} 继续。\n\n`
            : `\n⚡ [模型切换] ${hit.model || current || "默认模型"} 的额度用完了${hours > 0 ? `（约 ${hours} 小时后恢复）` : ""}，改用 ${next.label} 继续。\n\n`,
        );
        model = next.id;
        if (limitAgent === "claude") {
          parser = new ClaudeStreamParser({ approvals: permissionMode !== "full" });
          const sessionName = claudeSessionName(text("title"), text("user_question"), prompt);
          exitCode = await run({ args: claudeArgs({ sessionId, sysAppend, model, settingsJson: claudeSettings, sessionName, permissionMode }), parser, stdinPrompt: prompt });
        } else {
          parser = new CodexStreamParser();
          exitCode = await run({ args: codexArgs({ ...codex!, workDir, sessionId, fork: payload.fork === true, effort, model, permissionMode, prompt }), parser });
        }
      }

      // Retry 0: Antigravity's language server moved.
      if (exitCode !== 0 && isAntigravity && !this.cancelledTasks.has(taskId) && (out.stderr + out.stdout).includes("ANTIGRAVITY_LS_ADDRESS is not set")) {
        this.notice(taskId, "\n⚡ [环境自愈] 正在重新检测并绑定本地 Antigravity 运行端口...\n\n");
        const ag = await discoverAntigravityEnv(true);
        if (ag && !this.cancelledTasks.has(taskId)) {
          Object.assign(env, ag);
          parser = agyAcp
            ? new UniversalStreamParser({ sessionFromStdout: false })
            : officialAgy
              ? new AgyCliStreamParser()
              : new UniversalStreamParser({ sessionFromStdout: false });
          exitCode = await run({ args, parser });
        }
      }

      // Retry 0.5: Antigravity model capacity unavailable (503 / RESOURCE_EXHAUSTED): fallback tier
      if (
        exitCode !== 0 &&
        isAntigravity &&
        !this.cancelledTasks.has(taskId) &&
        /No capacity available|UNAVAILABLE.*503|RESOURCE_EXHAUSTED|code 503/i.test(lastErrors()) &&
        !agyQuotaMessage(lastErrors())
      ) {
        const currentModel = (model || "").toLowerCase();
        // The runner's tiers; Google's CLI names its models differently, so it falls back to its default
        const fallbackModel = officialAgy ? "" : currentModel.includes("pro") ? "flash_lite" : "pro";
        this.notice(
          taskId,
          `\n⚡ [模型容灾降级] 检测到当前模型容量不足 (503 No capacity)，已自动切换至 ${fallbackModel ? `${fallbackModel.toUpperCase()} 档位` : "默认模型"}全新会话无缝重试...\n\n`,
        );
        exitCode = await run(agyRun({ model: fallbackModel, effort, timeoutSeconds: task.timeoutSeconds, prompt }));
      }

      // Retry 0.6: Google's CLI doesn't know the model (memento's tier names, or one it dropped): its default
      if (exitCode !== 0 && officialAgy && model && !this.cancelledTasks.has(taskId) && /invalid model selection|not recognized as a known model|unknown model id/i.test(errScan())) {
        this.notice(taskId, `\n⚡ [模型自适应] agy 不认识模型 ${model}，已改用它的默认模型重试...\n\n`);
        agyModel = "";
        exitCode = await run(agyRun({ sessionId, effort, timeoutSeconds: task.timeoutSeconds, prompt }));
      }

      // Retry 1: the ChatGPT app holds the Codex session's writer lock, so fork it instead.
      if (exitCode !== 0 && binary.includes("codex") && sessionId && payload.fork !== true && !this.cancelledTasks.has(taskId) && errScan().includes("already has an active writer")) {
        this.notice(taskId, "\n⚡ [自动重试] 该会话当前正被 ChatGPT 客户端占用锁定，已自动无缝切换为 Fork 分支模式重新执行（完整继承上下文记忆）...\n\n");
        parser = new CodexStreamParser();
        exitCode = await run({ args: codexArgs({ ...codex!, workDir, sessionId, fork: true, effort, model, permissionMode, prompt }), parser });
      }

      // Retry 2: the session to resume isn't on this device (common when dispatching across devices): start fresh.
      const sessionNotFoundDetected = isSessionNotFound(errScan());
      if (
        !this.cancelledTasks.has(taskId) &&
        (exitCode !== 0 || (!out.stdout.trim() && !parser?.finalText?.trim())) &&
        action !== "shell" &&
        sessionId &&
        sessionNotFoundDetected
      ) {
        this.notice(taskId, "\n⚡ [自动自愈] 本地未找到历史会话（跨设备远程调度或会话过期常见），已自动重置为全新会话重新执行...\n\n");
        if (binary.includes("claude")) {
          parser = new ClaudeStreamParser({ approvals: permissionMode !== "full" });
          const sessionName = claudeSessionName(text("title"), text("user_question"), prompt);
          exitCode = await run({ args: claudeArgs({ sysAppend, model, settingsJson: claudeSettings, sessionName, permissionMode }), parser, stdinPrompt: prompt });
        } else if (binary.includes("codex")) {
          parser = new CodexStreamParser();
          exitCode = await run({ args: codexArgs({ ...codex!, workDir, effort, model, permissionMode, prompt }), parser });
        } else if (binary.includes("workbuddy") || binary.includes("codebuddy")) {
          const isNativeCodebuddy = !wbRunner && exe.toLowerCase().includes("codebuddy");
          if (!isNativeCodebuddy) {
            parser = new UniversalStreamParser({ sessionFromStdout: false });
            exitCode = await run({
              args: [
                ...(model ? ["--model", model] : []),
                ...(effort ? ["--effort", effort] : []),
                ...(sysAppend ? ["--append-system-prompt", sysAppend] : []),
                "-p",
                prompt,
              ],
              parser,
            });
          } else {
            // Native CodeBuddy runs with -y and has no stdio approval channel: never open approval cards
            parser = new ClaudeStreamParser();
            exitCode = await run({
              args: [
                "--output-format",
                "stream-json",
                "-y",
                ...(model ? ["--model", model] : []),
                ...(effort ? ["--effort", effort] : []),
                ...(sysAppend ? ["--append-system-prompt", sysAppend] : []),
                "-p",
                prompt,
              ],
              parser,
            });
          }
        } else if (isAntigravity) {
          if (agyAcp) {
            agyAcp = { ...agyAcp, appDataDir: selectAntigravityAppDataDir(undefined) };
          }
          if ((officialAgy || agyAcp) && sessionId && !prompt.includes("【前文对话历史") && !prompt.includes("【前序会话核心记忆快照")) {
            const ctx = antigravityDesktopTranscriptContext(sessionId);
            if (ctx) prompt = `${ctx}\n【当前用户指令】\n${prompt}`;
          }
          exitCode = await run(agyRun({ model: agyModel, effort, timeoutSeconds: task.timeoutSeconds, prompt }));
        } else {
          parser = new UniversalStreamParser();
          exitCode = await run({ args: [...(model ? ["--model", model] : []), "-p", prompt], parser });
        }
      }

      if (exitCode !== 0 && process.platform === "darwin" && /Operation not permitted|Permission denied/.test(out.stderr)) {
        this.notice(
          taskId,
          "\n💡 [权限提示] 检测到 macOS 磁盘访问受限。请在「系统设置 -> 隐私与安全性 -> 完全磁盘访问权限」中添加并开启 Memento。\n",
        );
      }
      // Only the agent's errors are scanned, not its answer, which may well discuss logins.
      const loginHint = exitCode !== 0 ? agentLoginHint(binary, errScan()) : undefined;
      if (loginHint) this.notice(taskId, `\n🔑 [登录失效] ${loginHint}\n`);

      let fullOut = out.stdout.trim();
      const fullErr = stripRuntimeWarnings(out.stderr).trim();
      // A structured run's answer includes all intermediate thoughts and final conclusions from the parser
      const answer = parser?.finalText?.trim();
      if (answer) {
        fullOut = answer;
      } else {
        fullOut = smartTruncateOutput(fullOut);
      }
      const safeErr = smartTruncateOutput(fullErr, 80_000, 20_000, 60_000);
      const streamErrors = parser?.errors.trim() ?? "";
      const timedOut = exitCode === TIMED_OUT;
      const hasStillRunningTag = out.stdout.includes("STATUS_STILL_RUNNING") || fullErr.includes("STATUS_STILL_RUNNING");
      // Google's agy CLI: its conversation's transcript says which background tasks ended. Its stream and the
      // agent's words don't (2026-11-19: both tasks of a run on vps3 exited 0 and it still read as left running).
      const agyOpen = officialAgy && parser?.sessionId ? agyCliOpenBackgroundTasks(parser.sessionId, startedAt, undefined, agyAcp?.appDataDir) : undefined;
      const isStillRunning = hasStillRunningTag
        ? true
        : agyOpen
        ? agyOpen.length > 0
        : !timedOut && detectStillRunning(out.stdout, fullErr, parser, exitCode);
      if (agyOpen?.length) this.log(`Task ${taskId}: Antigravity left background tasks running: ${agyOpen.join(", ")}`);
      const promptTooLong = errScan().includes("Prompt is too long") || fullOut.includes("Prompt is too long");

      // memento's runners report the session on stderr, a "session id: <id>" line per run, the last one being
      // the run that counts. Their stdout is the agent's answer and tool output, never read for it: it may
      // quote any id (2026-11-16: a file's `session_id: ""` became the session and no turn after it resumed).
      const reportedSid = [...fullErr.matchAll(/^session id:\s*(\S+)/gim)]
        .map((m) => cleanSessionId(m[1]))
        .filter((s): s is string => !!s)
        .pop();
      const sid = this.runnerTasks.has(taskId)
        ? reportedSid
        : (cleanSessionId(/session id:\s*([0-9a-fA-F-]+)/i.exec(fullOut)?.[1]) ??
          reportedSid ??
          cleanSessionId(/thread[_-]id:\s*([0-9a-fA-F-]+)/i.exec(fullOut)?.[1]));

      if (turnCheckpoint && !checkpointFinished) {
        checkpointFinished = true;
        try {
          const cp = await turnCheckpoint.finish(await executionEnvironment());
          if (cp) this.emitEvent(taskId, cp as unknown as AgentEvent);
        } catch (e) {
          this.log(`Turn checkpoint wrap-up failed for ${taskId}: ${e instanceof Error ? e.message : e}`);
        }
      }

      if (worktree && !worktreeFinished) {
        worktreeFinished = true;
        try {
          const done = await worktree.finish(await executionEnvironment());
          this.emitEvent(taskId, done);
          // Its directory is gone, and with it the reason for its gateway.
          const gatewayFile = this.taskSessions.get(taskId)?.gatewayFile;
          if (done.status === "removed" && gatewayFile && isWorkbuddyDirGateway(gatewayFile) && !this.gatewaysInUse(taskId).has(gatewayFile)) {
            this.ownedGateways.delete(gatewayFile);
            void stopWorkbuddyGateway(gatewayFile).catch(() => {});
          }
        } catch (e) {
          this.log(`Worktree wrap-up failed for ${taskId}: ${e instanceof Error ? e.message : e}`);
        }
      }

      const sessionFailedFinal = !fullOut && (isSessionNotFound(fullErr) || isSessionNotFound(streamErrors));
      // Out of quota: the run stopped there, whatever background work it had open or however it exited
      const usageLimit =
        action !== "agent"
          ? undefined
          : // The last run's: a model that ran out before another one went on doesn't count
            (usageLimitMessage(lastErrors()) ?? (isAntigravity && exitCode !== 0 ? agyQuotaMessage(lastErrors()) : undefined));
      const effectiveExitCode = (sessionFailedFinal || usageLimit) && exitCode === 0 ? 1 : exitCode;

      if (wsRun) fullOut = toSourcePaths(fullOut, wsRun.mirror.workDir, wsRun.spec.sourcePath);
      if (wsRun && this.relay) {
        // Back to the device the code is on: into its files when the run finished well, else only kept there
        const ok = !this.cancelledTasks.has(taskId) && !usageLimit && !timedOut && effectiveExitCode === 0;
        const run = wsRun;
        wsRun = undefined;
        const done = await finishWorkspace(run, taskId, ok ? "apply" : "save", this.relay, { env: await executionEnvironment() });
        this.emitEvent(taskId, done);
        if (done.status !== "unchanged") this.log(`Workspace changes of ${taskId} -> ${run.spec.sourceDeviceId}: ${done.status}`);
      }

      const wasCancelled = this.cancelledTasks.has(taskId);
      const finalSessionId = cleanSessionId(parser?.sessionId) ?? sid ?? (sessionFailedFinal ? null : (sessionId || null));
      await syncLocalDesktopFinal(wasCancelled, effectiveExitCode, finalSessionId);

      if (wasCancelled) {
        this.log(`Task ${taskId} was cancelled by user; skipping final task_finished overwrite`);
        return;
      }

      // Idle from now: compacted before its cache runs out when nobody goes on with it (Claude Code's idle compaction)
      if (parser instanceof ClaudeStreamParser && parser.sessionId && workDir && !usageLimit && !timedOut) {
        void this.idleCompactor
          .schedule({ sessionId: parser.sessionId, cwd: workDir, exe, model: parser.model || model || undefined, env, contextTokens: parser.contextTokens })
          .catch(() => {});
      }

      this.send(
        taskFinishedMessage({
          taskId,
          status: usageLimit
            ? "failed"
            : timedOut && !isStillRunning
              ? "timeout"
              : isStillRunning
                ? "still_running"
                : effectiveExitCode === 0
                  ? "succeeded"
                  : "failed",
          exitCode: effectiveExitCode,
          stdout: fullOut,
          stderr: safeErr,
          error: usageLimit
            ? usageLimit
            : timedOut
              ? `Task timed out after ${task.timeoutSeconds}s`
              : effectiveExitCode !== 0
                ? loginHint || failureText(fullErr, streamErrors) || (sessionFailedFinal ? "会话未找到或已过期" : `Exit code ${effectiveExitCode}`)
                : null,
          errorType: usageLimit ? "usage_limit" : promptTooLong ? "prompt_too_long" : loginHint ? "agent_login_required" : null,
          sessionId: finalSessionId,
          events: this.eventLogs.get(taskId)?.events,
        }),
      );
    } catch (e) {
      if (!this.cancelledTasks.has(taskId)) {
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
      this.outputs.delete(taskId);
      this.eventLogs.delete(taskId);
      this.claudeTasks.delete(taskId);
      this.answerers.delete(taskId);
      this.runnerTasks.delete(taskId);
      this.noSteerTasks.delete(taskId);
      if (wbLiveSyncTimer) {
        clearInterval(wbLiveSyncTimer);
        wbLiveSyncTimer = undefined;
      }
      this.steerInputs.get(taskId)?.end();
      this.steerInputs.delete(taskId);
      this.running.delete(taskId);
      this.taskPids.delete(taskId);
      this.sourceExec?.unregister(taskId);
      this.editOnly.delete(taskId);
      const gatewayFile = this.taskSessions.get(taskId)?.gatewayFile;
      this.taskSessions.delete(taskId);
      // Its idle time starts now.
      if (gatewayFile) void touchWorkbuddyGateway(gatewayFile).catch(() => {});
      if (turnCheckpoint && !checkpointFinished) {
        checkpointFinished = true;
        const cp = turnCheckpoint;
        void executionEnvironment()
          .then((env) => cp.finish(env))
          .catch(() => {});
      }
      if (worktree && !worktreeFinished) {
        worktreeFinished = true;
        const wt = worktree;
        void executionEnvironment()
          .then((env) => wt.finish(env))
          .then((done) => {
            if (done.status === "removed" && gatewayFile && isWorkbuddyDirGateway(gatewayFile) && !this.gatewaysInUse(taskId).has(gatewayFile)) {
              this.ownedGateways.delete(gatewayFile);
              return stopWorkbuddyGateway(gatewayFile).catch(() => {});
            }
          })
          .catch(() => {});
      }
      if (wsRun) {
        // Stopped or broke off before the wrap-up: whatever it changed is still kept on the source
        const run = wsRun;
        wsRun = undefined;
        if (this.relay) {
          void executionEnvironment()
            .then((env) => finishWorkspace(run, taskId, "save", this.relay!, { env }))
            .then((done) => this.log(`Workspace changes of ${taskId} kept on ${run.spec.sourceDeviceId}: ${done.status}`))
            .catch(() => run.release());
        } else run.release();
      }
      if (runStarted && workDir && !payload.worktree && !wsSpec && action === "agent") {
        void ensureProjectBlueprint(workDir, { log: this.log }).catch(() => {});
      }
      const cleanupTimer = setTimeout(() => {
        this.cleanupTimers.delete(cleanupTimer);
        this.cancelledTasks.delete(taskId);
        this.taskLogBuffer.delete(taskId);
        this.taskSeq.delete(taskId);
      }, 30_000);
      cleanupTimer.unref?.();
      this.cleanupTimers.add(cleanupTimer);
    }
  }
}

/** The prompt's /tmp/memento_images/<conv>/ paths pointed at where the images really are on this device. */
export function localImagePaths(prompt: string, convId: string, realDir: string): string {
  const from = `/tmp/memento_images/${convId}/`;
  const to = `${realDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  return from === to ? prompt : prompt.split(from).join(to);
}

/** The prompt's /tmp/memento_attachments/<conv>/ paths pointed at where the attachments really are on this device. */
export function localAttachmentPaths(prompt: string, convId: string, realDir: string): string {
  const from = `/tmp/memento_attachments/${convId}/`;
  const to = `${realDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  return from === to ? prompt : prompt.split(from).join(to);
}
