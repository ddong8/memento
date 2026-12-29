import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AgentEventLog,
  AgyCliStreamParser,
  ClaudeStreamParser,
  CodexStreamParser,
  UniversalStreamParser,
  type AgentEvent,
  type AgentStreamParser,
} from "../agent-stream.js";
import { acpRunnerArgs, acpRunnerScript } from "../acp.js";
import type { AcpAgent } from "../acp-runner/protocol.js";
import { isExhausted, listAgyModels, nextAgyModel } from "../agy-models.js";
import {
  agyAcpRunner,
  officialAgySupportsAcp,
  type AntigravityAppDataDir,
} from "../antigravity.js";
import { IdleCompactor, matchingBuild } from "../claude-cache.js";
import { codexRunner } from "../codex.js";
import { windowsConsoleEncoding } from "../console-text.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, prepareCommand, shellInvocation, withExeDirOnPath } from "../exec-env.js";
import { readSavedGeminiApiKey } from "../gemini-env.js";
import type { HookBridge } from "../hook-bridge.js";
import { wrapMementoContext } from "../memento-context.js";
import { CLAUDE_MODELS, codexModels, type LimitAgent, type ModelChoice } from "../model-limits.js";
import { fetchClaudeSession, findClaudeSession } from "../session-sync.js";
import {
  antigravityAcpArgs,
  antigravityArgs,
  claudeArgs,
  claudeSessionName,
  codexArgs,
  failureText,
  taskFinishedMessage,
  type PermissionMode,
  type TaskDispatch,
} from "../task-adapters.js";
import { resolveAgentExecutable } from "../task-runner-process.js";
import { bridgeLegacyDesktopAgySession, type TaskOutcome } from "../task-runner-retries.js";
import { workbuddyCliDir, type WorkbuddyGatewayHandle } from "../workbuddy.js";
import type { Relay, WorkspaceRun } from "../workspace-sync.js";
import type { TurnCheckpoint } from "../git-checkpoint.js";
import type { TaskWorktree } from "../worktree.js";
import { setupTaskIsolation } from "./workspace-prep.js";

export type CrossDeviceFetchRunner = (
  taskId: string,
  label: string,
  sessionId: string,
  sessionHome: string,
  fetcher: (relay: Relay) => Promise<{ status: string; bytes?: number; direct?: number }>,
) => Promise<void>;

export type SkipLimitedModelFn = (
  taskId: string,
  agent: LimitAgent,
  model: string,
  models: ModelChoice[],
  effort: string,
) => string;

export interface OfficialAgyLaunchResult {
  exe: string;
  args: string[];
  parser: AgentStreamParser;
  model: string;
  sessionId: string;
  prompt: string;
  agyAcp: { runner: string; agy: string; appDataDir: AntigravityAppDataDir } | undefined;
  isRunnerTask: boolean;
}

export async function prepareOfficialAgyCliLaunch(opts: {
  taskId: string;
  cli: string;
  env: NodeJS.ProcessEnv;
  workDir: string | undefined;
  sessionId: string;
  model: string;
  effort: string;
  timeoutSeconds: number;
  permissionMode: PermissionMode;
  sysAppend: string;
  prompt: string;
  selectAppDataDir: (sessionId: string) => AntigravityAppDataDir;
  notice: (msg: string) => void;
  log: (msg: string) => void;
}): Promise<OfficialAgyLaunchResult> {
  let { model, sessionId, prompt } = opts;
  const { cli, env, taskId } = opts;
  if (isExhausted(model)) {
    const next = nextAgyModel(await listAgyModels(cli, env), model, opts.effort);
    if (next) {
      opts.notice(`\n⚡ [模型切换] ${model || "默认模型"} 的额度还没恢复，这次改用 ${next.label}。\n\n`);
      model = next.id;
    }
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  if (await officialAgySupportsAcp(cli, env)) {
    const appDataDir = opts.selectAppDataDir(sessionId);
    const runnerScript = await agyAcpRunner();
    const agyAcp = { runner: runnerScript, agy: cli, appDataDir };
    env.ELECTRON_RUN_AS_NODE = "1";
    Object.assign(env, withExeDirOnPath(env, cli));
    if (opts.sysAppend) env.MEMENTO_AGY_SYSTEM_APPEND = opts.sysAppend;
    opts.log(`Task ${taskId}: using Google's agy CLI via ACP runner (${cli}, appDataDir=${appDataDir})`);
    return {
      exe: process.execPath,
      args: antigravityAcpArgs({
        ...agyAcp,
        workDir: opts.workDir,
        sessionId,
        model,
        effort: opts.effort,
        timeoutSeconds: opts.timeoutSeconds,
        permissionMode: opts.permissionMode,
        prompt,
      }),
      parser: new UniversalStreamParser({ sessionFromStdout: false }),
      model,
      sessionId,
      prompt,
      agyAcp,
      isRunnerTask: true,
    };
  }
  const bridged = bridgeLegacyDesktopAgySession({
    taskId,
    sessionId,
    prompt,
    log: opts.log,
    notice: opts.notice,
  });
  sessionId = bridged.sessionId;
  prompt = bridged.prompt;
  delete env.ELECTRON_RUN_AS_NODE;
  return {
    exe: cli,
    args: antigravityArgs({
      sessionId,
      model,
      effort: opts.effort,
      timeoutSeconds: opts.timeoutSeconds,
      prompt,
      official: true,
    }),
    parser: new AgyCliStreamParser(),
    model,
    sessionId,
    prompt,
    agyAcp: undefined,
    isRunnerTask: false,
  };
}

export async function prepareClaudeAgentLaunch(opts: {
  taskId: string;
  exe: string;
  workDir: string | undefined;
  sessionId: string;
  sessionHome: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  sysAppend: string;
  prompt: string;
  titleText: string;
  userQuestionText: string;
  claudeEnv: NodeJS.ProcessEnv;
  env0: NodeJS.ProcessEnv;
  ensureHookBridge: () => HookBridge;
  idleCompactor: IdleCompactor;
  skipLimitedModel: SkipLimitedModelFn;
  runCrossDeviceFetch: CrossDeviceFetchRunner;
  signal?: AbortSignal;
  log: (message: string) => void;
}): Promise<{
  exe: string;
  args: string[];
  model: string;
  claudeSettings: string | undefined;
  parser: ClaudeStreamParser;
  stdinPrompt: string;
}> {
  let { exe, model } = opts;
  if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("任务已取消");
  const settings: Record<string, unknown> = {};
  if (opts.effort) settings.effortLevel = opts.effort;
  // Background memory consolidation (auto-dream) never runs as sdk-cli but would under memento's own name;
  // it stays with the user's own Claude Code sessions, as before, rather than spending quota on memento's runs.
  settings.autoDreamEnabled = false;
  Object.assign(opts.env0, opts.claudeEnv);
  // Report each tool call to the server, which pushes risky ones to the phone.
  const hooks = await opts.ensureHookBridge().claudeHooks(opts.taskId);
  if (hooks) settings.hooks = hooks;
  const claudeSettings = Object.keys(settings).length ? JSON.stringify(settings) : undefined;
  model = opts.skipLimitedModel(opts.taskId, "claude", model, CLAUDE_MODELS, opts.effort);
  // The session's latest copy is on another device: fetched first, so it goes on here as is
  if (opts.sessionId && opts.sessionHome && opts.workDir) {
    const targetDir = opts.workDir;
    await opts.runCrossDeviceFetch(opts.taskId, "Session", opts.sessionId, opts.sessionHome, (relay) =>
      fetchClaudeSession({ sessionId: opts.sessionId, sourceDeviceId: opts.sessionHome, workDir: targetDir, relay, signal: opts.signal }),
    );
  }
  if (opts.sessionId) {
    opts.idleCompactor.cancel(opts.sessionId);
    // Goes on with the Claude Code build that ran the session last (the terminal's, an editor's): another
    // build starts its requests differently and the whole history is written to the cache again
    try {
      const build = await matchingBuild(exe, await findClaudeSession(opts.sessionId), await executionEnvironment());
      if (build) {
        exe = build.path;
        opts.log(
          `Session ${opts.sessionId} goes on with Claude Code ${build.version} (${build.source}), the build that ran it last${build.had ? `, not ${build.had}` : ""}: its cache still applies`,
        );
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("task-runner.matchingClaudeBuild", err, { sessionId: opts.sessionId });
    }
  }
  const sessionName = claudeSessionName(opts.titleText, opts.userQuestionText, opts.prompt);
  const args = claudeArgs({
    sessionId: opts.sessionId,
    sysAppend: opts.sysAppend,
    model,
    settingsJson: claudeSettings,
    sessionName,
    permissionMode: opts.permissionMode,
  });
  return {
    exe,
    args,
    model,
    claudeSettings,
    parser: new ClaudeStreamParser({ approvals: opts.permissionMode !== "full" }),
    stdinPrompt: opts.prompt,
  };
}

export async function prepareAcpAgentLaunch(opts: {
  agentExe: string;
  acp: AcpAgent;
  workDir: string | undefined;
  sessionId: string;
  model: string;
  permissionMode: PermissionMode;
  sysAppend: string;
  prompt: string;
  env0: NodeJS.ProcessEnv;
}): Promise<{ exe: string; acpExe: string; args: string[]; parser: UniversalStreamParser }> {
  const runner = await acpRunnerScript();
  opts.env0.ELECTRON_RUN_AS_NODE = "1";
  opts.env0.MEMENTO_ACP_AGENT_ID = opts.acp.id;
  if (
    opts.acp.id.trim().toLowerCase() === "gemini" &&
    !opts.env0.GEMINI_API_KEY?.trim() &&
    !opts.env0.GOOGLE_API_KEY?.trim()
  ) {
    const savedKey = readSavedGeminiApiKey();
    if (savedKey) opts.env0.GEMINI_API_KEY = savedKey;
  }
  const args = acpRunnerArgs({
    runner,
    agent: opts.acp,
    agentExe: opts.agentExe,
    workDir: opts.workDir,
    sessionId: opts.sessionId,
    model: opts.model,
    permissionMode: opts.permissionMode,
    prompt: opts.sysAppend ? wrapMementoContext(opts.sysAppend, opts.prompt) : opts.prompt,
  });
  return {
    exe: process.execPath,
    acpExe: opts.agentExe,
    args,
    parser: new UniversalStreamParser({ sessionFromStdout: false }),
  };
}

/**
 * Resolves a Windows `codex.cmd` / `codex.js` npm wrapper directly to its native `codex.exe` binary
 * when available, avoiding `cmd.exe` + `codex.js` intermediate spawns that lack `windowsHide: true`.
 */
export async function resolveCodexBinary(
  exe: string,
  options?: Parameters<typeof prepareCommand>[2],
): Promise<string> {
  const isWin = options?.isWindows ?? process.platform === "win32";
  if (!isWin) return exe;
  const prep = await prepareCommand(exe, [], options);
  return prep.args.length === 0 ? prep.executable : exe;
}

export async function prepareCodexAgentLaunch(opts: {
  taskId: string;
  exe: string;
  workDir: string | undefined;
  sessionId: string;
  model: string;
  effort: string;
  fork: boolean;
  permissionMode: PermissionMode;
  prompt: string;
  sysAppend?: string;
  imagePaths?: string[];
  compactBeforeTurn?: boolean;
  env0?: NodeJS.ProcessEnv;
  codexIdleCompactor?: { cancel: (sessionId: string) => void };
  skipLimitedModel: SkipLimitedModelFn;
  fetchRemoteSession?: () => Promise<void>;
}): Promise<{
  exe: string;
  codex: { runner: string; codex: string };
  model: string;
  args: string[];
  parser: CodexStreamParser;
  codexDevInstructionsFile?: string;
}> {
  if (opts.sessionId) {
    opts.codexIdleCompactor?.cancel(opts.sessionId);
  }
  const codexBin = await resolveCodexBinary(opts.exe);
  const codex = { runner: await codexRunner(), codex: codexBin };
  const model = opts.skipLimitedModel(opts.taskId, "codex", opts.model, await codexModels(), opts.effort);
  if (opts.fetchRemoteSession) await opts.fetchRemoteSession();

  let developerInstructions: string | undefined;
  let developerInstructionsFile: string | undefined;
  if (opts.sysAppend?.trim()) {
    if (opts.sysAppend.length > 24_000) {
      const safeTaskId = opts.taskId.replace(/[^A-Za-z0-9._-]/g, "_") || "task";
      developerInstructionsFile = join(tmpdir(), `memento-codex-dev-${safeTaskId}-${Date.now()}.txt`);
      writeFileSync(developerInstructionsFile, opts.sysAppend, { encoding: "utf8", mode: 0o600 });
    } else if (opts.env0) {
      opts.env0.MEMENTO_CODEX_DEVELOPER_INSTRUCTIONS = opts.sysAppend;
    } else {
      developerInstructions = opts.sysAppend;
    }
  }

  const args = codexArgs({
    ...codex,
    workDir: opts.workDir,
    sessionId: opts.sessionId,
    fork: opts.fork,
    effort: opts.effort,
    model,
    permissionMode: opts.permissionMode,
    developerInstructions,
    developerInstructionsFile,
    images: opts.imagePaths,
    compactBeforeTurn: opts.compactBeforeTurn,
    prompt: opts.prompt,
  });
  return {
    exe: process.execPath,
    codex,
    model,
    args,
    parser: new CodexStreamParser(),
    codexDevInstructionsFile: developerInstructionsFile,
  };
}

export async function prepareWorkbuddyAgentLaunch(opts: {
  exe: string;
  sessionId: string;
  model: string;
  effort: string;
  sysAppend: string;
  prompt: string;
  env0: NodeJS.ProcessEnv;
  fetchRemoteSession?: (isNativeCodebuddy: boolean) => Promise<void>;
  acquireGateway: () => Promise<{ gateway: WorkbuddyGatewayHandle | null; error?: string }>;
  onGatewayError: (error: string) => void;
}): Promise<{
  exe: string;
  wbRunner: string | undefined;
  workbuddyManagedCwd: string | undefined;
  args: string[];
  parser: AgentStreamParser;
  isRunnerTask: boolean;
}> {
  const isNativeCodebuddy = opts.exe.toLowerCase().includes("codebuddy");
  if (opts.fetchRemoteSession) await opts.fetchRemoteSession(isNativeCodebuddy);
  if (!isNativeCodebuddy) {
    let exe = opts.exe;
    let wbRunner: string | undefined;
    if (exe.toLowerCase().endsWith(".mjs")) {
      wbRunner = exe;
      exe = process.execPath;
    }
    let workbuddyManagedCwd: string | undefined;
    const { gateway, error: gatewayError } = await opts.acquireGateway();
    if (gateway) {
      opts.env0.MEMENTO_WORKBUDDY_GATEWAY_FILE = gateway.file;
      workbuddyManagedCwd = gateway.cwd ?? workbuddyCliDir();
    } else if (gatewayError) {
      opts.onGatewayError(gatewayError);
    }
    return {
      exe,
      wbRunner,
      workbuddyManagedCwd,
      args: [
        ...(opts.sessionId ? ["--resume", opts.sessionId] : []),
        ...(opts.model ? ["--model", opts.model] : []),
        ...(opts.effort ? ["--effort", opts.effort] : []),
        ...(opts.sysAppend ? ["--append-system-prompt", opts.sysAppend] : []),
        "-p",
        opts.prompt,
      ],
      parser: new UniversalStreamParser({ sessionFromStdout: false }),
      isRunnerTask: true,
    };
  }
  return {
    exe: opts.exe,
    wbRunner: undefined,
    workbuddyManagedCwd: undefined,
    args: [
      "--output-format",
      "stream-json",
      "-y",
      ...(opts.sessionId ? ["--resume", opts.sessionId] : []),
      ...(opts.model ? ["--model", opts.model] : []),
      ...(opts.effort ? ["--effort", opts.effort] : []),
      ...(opts.sysAppend ? ["--append-system-prompt", opts.sysAppend] : []),
      "-p",
      opts.prompt,
    ],
    parser: new ClaudeStreamParser(),
    isRunnerTask: false,
  };
}

export interface ResolvedLaunchSpec {
  ok: true;
  exe: string;
  args: string[];
  model: string;
  workDir: string | undefined;
  worktree: TaskWorktree | undefined;
  turnCheckpoint: TurnCheckpoint | null;
  isAntigravity: boolean;
  agyRunner: string | undefined;
  wbRunner: string | undefined;
  codex: { runner: string; codex: string } | undefined;
  codexDevInstructionsFile?: string;
  acpExe: string | undefined;
  workbuddyManagedCwd: string | undefined;
  parser: AgentStreamParser | undefined;
  stdinPrompt: string | undefined;
  claudeSettings: string | undefined;
  consoleEncoding: string | null | undefined;
  shellVerbatim: boolean | undefined;
  steeringMode: "claude" | "runner" | "no_steer" | "none";
}

export type ResolveLaunchResult = ResolvedLaunchSpec | { ok: false; missingError: string | undefined };

export async function resolveTaskLaunchSpec(opts: {
  task: TaskDispatch;
  binary: string;
  workDir: string | undefined;
  sessionId: string;
  sessionHome: string;
  convEnvId: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  sysAppend: string;
  prompt: string;
  imagePaths?: string[];
  compactBeforeTurn?: boolean;
  titleText: string;
  userQuestionText: string;
  commandText: string;
  worktreePath: string;
  worktreeBranch: string;
  wsRun: WorkspaceRun | undefined;
  env0: NodeJS.ProcessEnv;
  eventLogs: Map<string, AgentEventLog>;
  claudeEnv: NodeJS.ProcessEnv;
  ensureHookBridge: () => HookBridge;
  idleCompactor: IdleCompactor;
  codexIdleCompactor?: { cancel: (sessionId: string) => void };
  skipLimitedModel: SkipLimitedModelFn;
  runCrossDeviceFetch: CrossDeviceFetchRunner;
  fetchCodexRemote: (targetDir: string) => Promise<void>;
  fetchWorkbuddyRemote: (targetDir: string, isNativeCodebuddy: boolean) => Promise<void>;
  acquireWorkbuddyGateway: (workDir: string | undefined) => Promise<{ gateway: WorkbuddyGatewayHandle | null; error?: string }>;
  onWorkbuddyGatewayError: (error: string) => void;
  emitEvent: (taskId: string, event: AgentEvent) => void;
  signal?: AbortSignal;
  log: (message: string) => void;
}): Promise<ResolveLaunchResult> {
  const { task, binary, env0 } = opts;
  if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("任务已取消");
  const taskId = task.id;
  let { workDir, model } = opts;

  if (task.action === "shell") {
    const shell = shellInvocation(opts.commandText);
    const consoleEncoding = process.platform === "win32" ? await windowsConsoleEncoding() : undefined;
    return {
      ok: true,
      exe: shell.exe,
      args: shell.args,
      model,
      workDir,
      worktree: undefined,
      turnCheckpoint: null,
      isAntigravity: false,
      agyRunner: undefined,
      wbRunner: undefined,
      codex: undefined,
      acpExe: undefined,
      workbuddyManagedCwd: undefined,
      parser: undefined,
      stdinPrompt: undefined,
      claudeSettings: undefined,
      consoleEncoding,
      shellVerbatim: shell.verbatim,
      steeringMode: "none",
    };
  }

  const resolvedAgent = await resolveAgentExecutable(binary);
  if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("任务已取消");
  if (!resolvedAgent.executable) {
    return { ok: false, missingError: resolvedAgent.missingError };
  }
  const { isAntigravity, isWorkbuddy, acp } = resolvedAgent;
  let exe = resolvedAgent.executable;
  let agyRunner: string | undefined;
  if (isAntigravity && exe.toLowerCase().endsWith(".mjs")) {
    agyRunner = exe;
    exe = process.execPath;
  }
  if (!opts.eventLogs.has(taskId)) opts.eventLogs.set(taskId, new AgentEventLog());

  const isolation = await setupTaskIsolation({
    taskId,
    payload: task.payload,
    workDir,
    convEnvId: opts.convEnvId,
    worktreePath: opts.worktreePath,
    worktreeBranch: opts.worktreeBranch,
    wsRun: opts.wsRun,
    emitEvent: opts.emitEvent,
  });
  workDir = isolation.workDir;
  const { worktree, turnCheckpoint } = isolation;

  let args: string[] = [];
  let wbRunner: string | undefined;
  let codex: { runner: string; codex: string } | undefined;
  let codexDevInstructionsFile: string | undefined;
  let acpExe: string | undefined;
  let workbuddyManagedCwd: string | undefined;
  let parser: AgentStreamParser;
  let stdinPrompt: string | undefined;
  let claudeSettings: string | undefined;
  let steeringMode: ResolvedLaunchSpec["steeringMode"] = "no_steer";

  if (binary.includes("claude")) {
    const launched = await prepareClaudeAgentLaunch({
      taskId,
      exe,
      workDir,
      sessionId: opts.sessionId,
      sessionHome: opts.sessionHome,
      model,
      effort: opts.effort,
      permissionMode: opts.permissionMode,
      sysAppend: opts.sysAppend,
      prompt: opts.prompt,
      titleText: opts.titleText,
      userQuestionText: opts.userQuestionText,
      claudeEnv: opts.claudeEnv,
      env0,
      ensureHookBridge: opts.ensureHookBridge,
      idleCompactor: opts.idleCompactor,
      skipLimitedModel: opts.skipLimitedModel,
      runCrossDeviceFetch: opts.runCrossDeviceFetch,
      signal: opts.signal,
      log: opts.log,
    });
    ({ exe, args, model, claudeSettings, parser, stdinPrompt } = launched);
    steeringMode = "claude";
  } else if (acp) {
    const launched = await prepareAcpAgentLaunch({
      agentExe: exe,
      acp,
      workDir,
      sessionId: opts.sessionId,
      model,
      permissionMode: opts.permissionMode,
      sysAppend: opts.sysAppend,
      prompt: opts.prompt,
      env0,
    });
    ({ exe, acpExe, args, parser } = launched);
    steeringMode = "runner";
  } else if (binary.includes("codex")) {
    const launched = await prepareCodexAgentLaunch({
      taskId,
      exe,
      workDir,
      sessionId: opts.sessionId,
      model,
      effort: opts.effort,
      fork: task.payload.fork === true,
      permissionMode: opts.permissionMode,
      prompt: opts.prompt,
      sysAppend: opts.sysAppend,
      imagePaths: opts.imagePaths,
      compactBeforeTurn: opts.compactBeforeTurn ?? task.payload.compact_before_turn === true,
      env0,
      codexIdleCompactor: opts.codexIdleCompactor,
      skipLimitedModel: opts.skipLimitedModel,
      fetchRemoteSession: opts.sessionId && opts.sessionHome && workDir ? () => opts.fetchCodexRemote(workDir!) : undefined,
    });
    ({ exe, codex, model, args, parser, codexDevInstructionsFile } = launched);
    steeringMode = "runner";
  } else if (isWorkbuddy) {
    const launched = await prepareWorkbuddyAgentLaunch({
      exe,
      sessionId: opts.sessionId,
      model,
      effort: opts.effort,
      sysAppend: opts.sysAppend,
      prompt: opts.prompt,
      env0,
      fetchRemoteSession:
        opts.sessionId && opts.sessionHome && workDir
          ? (isNativeCodebuddy) => opts.fetchWorkbuddyRemote(workDir!, isNativeCodebuddy)
          : undefined,
      acquireGateway: () => opts.acquireWorkbuddyGateway(workDir),
      onGatewayError: opts.onWorkbuddyGatewayError,
    });
    ({ exe, wbRunner, workbuddyManagedCwd, args, parser } = launched);
    steeringMode = launched.isRunnerTask ? "runner" : "no_steer";
  } else if (isAntigravity) {
    args = antigravityArgs({
      sessionId: opts.sessionId,
      model,
      effort: opts.effort,
      timeoutSeconds: task.timeoutSeconds,
      prompt: opts.prompt,
    });
    parser = new UniversalStreamParser({ sessionFromStdout: false });
    steeringMode = "runner";
  } else {
    args = [
      ...(opts.sessionId ? ["--resume", opts.sessionId] : []),
      ...(model ? ["--model", model] : []),
      ...(task.timeoutSeconds > 0 ? ["--timeout", String(Math.max(60, task.timeoutSeconds - 15))] : ["--timeout", "0"]),
      "-p",
      opts.prompt,
    ];
    parser = new UniversalStreamParser();
    steeringMode = "no_steer";
  }

  return {
    ok: true,
    exe,
    args,
    model,
    workDir,
    worktree,
    turnCheckpoint,
    isAntigravity,
    agyRunner,
    wbRunner,
    codex,
    codexDevInstructionsFile,
    acpExe,
    workbuddyManagedCwd,
    parser,
    stdinPrompt,
    claudeSettings,
    consoleEncoding: undefined,
    shellVerbatim: undefined,
    steeringMode,
  };
}

export function buildFinalTaskFinishedMessage(opts: {
  taskId: string;
  timeoutSeconds: number;
  outcome: TaskOutcome;
  fullOut: string;
  finalSessionId: string | null;
  events: readonly AgentEvent[] | undefined;
}): Record<string, unknown> {
  const { fullErr, safeErr, streamErrors, timedOut, isStillRunning, promptTooLong, loginHint, sessionFailedFinal, usageLimit, effectiveExitCode } =
    opts.outcome;
  return taskFinishedMessage({
    taskId: opts.taskId,
    status: usageLimit
      ? "failed"
      : timedOut
        ? "timeout"
        : isStillRunning
          ? "still_running"
          : effectiveExitCode === 0
            ? "succeeded"
            : "failed",
    exitCode: effectiveExitCode,
    stdout: opts.fullOut,
    stderr: safeErr,
    error: usageLimit
      ? usageLimit
      : timedOut
        ? `Task timed out after ${opts.timeoutSeconds}s`
        : effectiveExitCode !== 0
          ? loginHint || failureText(fullErr, streamErrors) || (sessionFailedFinal ? "会话未找到或已过期" : `Exit code ${effectiveExitCode}`)
          : null,
    errorType: usageLimit ? "usage_limit" : promptTooLong ? "prompt_too_long" : loginHint ? "agent_login_required" : null,
    sessionId: opts.finalSessionId,
    events: opts.events,
  });
}
