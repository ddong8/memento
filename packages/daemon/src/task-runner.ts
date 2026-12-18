import { type ChildProcess } from "node:child_process";
import { join } from "node:path";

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
  agyAcpRunner,
  antigravityExecutable,
  bindAntigravitySessionProject,
  discoverAntigravityEnv,
  ensureOfficialAgyCli,
  extractUserTitleFromText,
  officialAgySupportsAcp,
  resolveAntigravityDesktopProjectId,
  selectAntigravityAppDataDir,
  updateAntigravitySessionTitle,
  type AntigravityAppDataDir,
} from "./antigravity.js";
import { isExhausted, listAgyModels, nextAgyModel } from "./agy-models.js";
import { ensureProjectBlueprint } from "./blueprint-auto.js";
import {
  CLAUDE_MODELS,
  codexModels,
  isModelLimited,
  nextModel,
  type LimitAgent,
  type ModelChoice,
} from "./model-limits.js";
import { probeAllQuotas } from "./quotas.js";
import { homeDir, loadConfig } from "./config.js";
import { windowsConsoleEncoding } from "./console-text.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { executionEnvironment, findExecutable, killProcessTree, shellInvocation, withExeDirOnPath } from "./exec-env.js";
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
export { MAX_TASK_OUTPUT_CHARS, appendCappedOutput } from "./task-runner-process.js";
export {
  cleanupExpiredImageDirs,
  localAttachmentPaths,
  localImagePaths,
  resolveAttachmentBaseDir,
  resolveImageBaseDir,
} from "./task-runner-attachments.js";

import {
  SESSION_UNAVAILABLE,
  antigravityAcpArgs,
  antigravityArgs,
  claudeArgs,
  claudeClientEnv,
  claudeSessionName,
  claudeUserMessage,
  codexArgs,
  failureText,
  normalizePermissionMode,
  resolveWorkingDirStrict,
  smartTruncateOutput,
  taskFinishedMessage,
  type RunSpec,
  type Send,
  type TaskChunkMessage,
  type TaskDispatch,
} from "./task-adapters.js";
import { wrapMementoContext } from "./memento-context.js";
import { materializeTaskAttachments, materializeTaskImages } from "./task-runner-attachments.js";
import { appendCappedOutput, runTaskProcess } from "./task-runner-process.js";
import {
  ANTIGRAVITY_CLI_INSTALL_HELP,
  appendRepoBlueprintGuidance,
  bridgeLegacyDesktopAgySession,
  evaluateTaskOutcome,
  missingAgentCliTip,
  refreshRepoBlueprintBeforeRun,
  runAgentRecoveryRetries,
  type RetryState,
} from "./task-runner-retries.js";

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
      } catch (err) {
        logDaemonDiagIfUnexpected("task-runner.dispose.endSteer", err);
      }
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
  private runOnce(taskId: string, spec: RunSpec, timeoutSeconds: number): Promise<number> {
    const out = this.outputs.get(taskId)!;
    return runTaskProcess(spec, timeoutSeconds, {
      out,
      onSpawn: (proc) => {
        this.running.set(taskId, proc);
        if (proc.pid) this.taskPids.set(taskId, proc.pid);
      },
      onChunk: (stream, text) => this.sendChunk(taskId, stream, text),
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
        !wsRun && managedPolicy().allowedRoots.length && !(workDir && pathAllowed(workDir))
          ? `这台电脑的管理员策略只允许在 ${managedPolicy().allowedRoots.join("、")} 里运行任务${workDir ? `，${workDir} 不在其中` : ""}`
          : null;
      if (refusal) {
        this.log(`Refused task ${taskId}: ${refusal}`);
        this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: refusal, errorType: "policy" }));
        return;
      }

      if (workDir && !payload.worktree && !wsRun) {
        await refreshRepoBlueprintBeforeRun(workDir, this.log);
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
        sysAppend = appendRepoBlueprintGuidance(workDir, sysAppend);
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
          if (binary.includes("claude") || binary.includes("workbuddy") || binary.includes("codebuddy")) {
            sysAppend = sysAppend ? `${sysAppend}\n\n${hint}` : hint;
          } else {
            prompt = `${hint}\n\n---\n\n${prompt}`;
          }
        }
      }

      prompt = materializeTaskImages({ payload, prompt, taskId, conversationId: convEnvId, log: this.log });
      prompt = await materializeTaskAttachments({
        payload,
        prompt,
        taskId,
        conversationId: convEnvId,
        downloadServerFile: this.downloadServerFile,
        fetchServerFile: this.fetchServerFile,
        log: this.log,
      });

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
        } catch (err) {
          logDaemonDiagIfUnexpected("task-runner.loadCustomAcpAgents", err);
        }
        const acp = acpAgent(binary, customAcpAgents);
        const candidates = binary === "workbuddy" ? ["workbuddy_cli.mjs", "workbuddy.cmd", "workbuddy", "codebuddy"] : acp ? acp.bins : [binary];
        const wbExtraDirs = isWorkbuddy
          ? [join(homeDir(), ".workbuddy", "bin"), join(homeDir(), "AppData", "Local", "workbuddy", "bin"), join(homeDir(), ".local", "bin")]
          : undefined;
        const resolved = isAntigravity ? await antigravityExecutable() : await findExecutable(candidates, undefined, undefined, wbExtraDirs);
        if (!resolved) {
          const tip = missingAgentCliTip(binary, isAntigravity, isWorkbuddy, acp);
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
            conversationId: isolated ? undefined : convEnvId || undefined,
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

        const sessionHome = text("session_home");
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
          if (sessionId && sessionHome && workDir) {
            const targetDir = workDir;
            await this.runCrossDeviceSessionFetch(taskId, "Session", sessionId, sessionHome, (relay) =>
              fetchClaudeSession({ sessionId, sourceDeviceId: sessionHome, workDir: targetDir, relay }),
            );
          }
          if (sessionId) {
            this.idleCompactor.cancel(sessionId);
            // Goes on with the Claude Code build that ran the session last (the terminal's, an editor's): another
            // build starts its requests differently and the whole history is written to the cache again
            try {
              const build = await matchingBuild(exe, await findClaudeSession(sessionId), await executionEnvironment());
              if (build) {
                exe = build.path;
                this.log(
                  `Session ${sessionId} goes on with Claude Code ${build.version} (${build.source}), the build that ran it last${build.had ? `, not ${build.had}` : ""}: its cache still applies`,
                );
              }
            } catch (err) {
              logDaemonDiagIfUnexpected("task-runner.matchingClaudeBuild", err, { sessionId });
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
          args = acpRunnerArgs({
            runner,
            agent: acp,
            agentExe,
            workDir,
            sessionId,
            model,
            permissionMode,
            prompt: sysAppend ? wrapMementoContext(sysAppend, prompt) : prompt,
          });
          parser = new UniversalStreamParser({ sessionFromStdout: false });
          this.runnerTasks.add(taskId);
        } else if (binary.includes("codex")) {
          codex = { runner: await codexRunner(), codex: exe };
          exe = process.execPath;
          model = this.skipLimitedModel(taskId, "codex", model, await codexModels(), effort);
          if (sessionId && sessionHome && workDir) {
            const targetDir = workDir;
            await this.runCrossDeviceSessionFetch(taskId, "Codex session", sessionId, sessionHome, (relay) =>
              fetchCodexSession({ sessionId, sourceDeviceId: sessionHome, workDir: targetDir, relay }),
            );
          }
          args = codexArgs({ ...codex, workDir, sessionId, fork: payload.fork === true, effort, model, permissionMode, prompt });
          parser = new CodexStreamParser();
          this.runnerTasks.add(taskId);
        } else if (isWorkbuddy) {
          const isNativeCodebuddy = exe.toLowerCase().includes("codebuddy");
          if (sessionId && sessionHome && workDir) {
            const targetDir = workDir;
            await this.runCrossDeviceSessionFetch(taskId, "WorkBuddy session", sessionId, sessionHome, (relay) =>
              fetchWorkbuddySession({
                sessionId,
                sourceDeviceId: sessionHome,
                workDir: targetDir,
                relay,
                title: text("title").trim() || extractUserTitleFromText(text("user_question") || prompt),
                targetRoot: isNativeCodebuddy ? join(homeDir(), ".codebuddy", "projects") : undefined,
              }),
            );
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
        const bridged = bridgeLegacyDesktopAgySession({
          taskId,
          sessionId,
          prompt,
          log: this.log,
          notice: (msg) => this.notice(taskId, msg),
        });
        sessionId = bridged.sessionId;
        prompt = bridged.prompt;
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
          this.send(taskFinishedMessage({ taskId, status: "failed", exitCode: 1, error: ANTIGRAVITY_CLI_INSTALL_HELP }));
          return;
        }
      }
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
            } catch (err) {
              logDaemonDiagIfUnexpected("task-runner.syncAgyTitle", err, { sessionId: finalAgySid });
            }
          }
          if (agyAcp?.appDataDir === "antigravity" && workDir) {
            try {
              const projectId = resolveAntigravityDesktopProjectId(workDir);
              if (projectId) bindAntigravitySessionProject(finalAgySid, projectId, "antigravity");
            } catch (err) {
              logDaemonDiagIfUnexpected("task-runner.bindAgyProject", err, { sessionId: finalAgySid });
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
      exitCode = retryState.exitCode;
      parser = retryState.parser;
      model = retryState.model;
      prompt = retryState.prompt;
      officialAgy = retryState.officialAgy;
      agyAcp = retryState.agyAcp;

      const outcome = evaluateTaskOutcome({
        taskId,
        action,
        binary,
        isAntigravity,
        officialAgy,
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
      const { fullErr, safeErr, streamErrors, timedOut, isStillRunning, promptTooLong, loginHint, sid, sessionFailedFinal, usageLimit, effectiveExitCode } =
        outcome;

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

      if (wsRun) fullOut = toSourcePaths(fullOut, wsRun.mirror.workDir, wsRun.spec.sourcePath);
      if (wsRun && this.relay) {
        // Back to the device the code is on: into its files when the run finished well, else only kept there
        const ok = !this.cancelledTasks.has(taskId) && !usageLimit && !timedOut && effectiveExitCode === 0;
        const activeWsRun = wsRun;
        wsRun = undefined;
        const done = await finishWorkspace(activeWsRun, taskId, ok ? "apply" : "save", this.relay, { env: await executionEnvironment() });
        this.emitEvent(taskId, done);
        if (done.status !== "unchanged") this.log(`Workspace changes of ${taskId} -> ${activeWsRun.spec.sourceDeviceId}: ${done.status}`);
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
        const activeWsRun = wsRun;
        wsRun = undefined;
        if (this.relay) {
          void executionEnvironment()
            .then((env) => finishWorkspace(activeWsRun, taskId, "save", this.relay!, { env }))
            .then((done) => this.log(`Workspace changes of ${taskId} kept on ${activeWsRun.spec.sourceDeviceId}: ${done.status}`))
            .catch(() => activeWsRun.release());
        } else activeWsRun.release();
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
