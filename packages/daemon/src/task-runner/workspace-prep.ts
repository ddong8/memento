import { AgentEventLog, type AgentEvent } from "../agent-stream.js";
import { executionEnvironment } from "../exec-env.js";
import { TurnCheckpoint } from "../git-checkpoint.js";
import { managedPolicy, pathAllowed } from "../managed-policy.js";
import { getOfflineMindSnapshot } from "../profile-inject.js";
import { SourceExecBridge, sourceExecHint } from "../source-exec.js";
import { resolveWorkingDirStrict, taskFinishedMessage, type TaskDispatch } from "../task-adapters.js";
import { materializeTaskAttachments, materializeTaskImagesWithPaths } from "../task-runner-attachments.js";
import { appendRepoBlueprintGuidance, refreshRepoBlueprintBeforeRun } from "../task-runner-retries.js";
import { isWorkbuddyDirGateway, stopWorkbuddyGateway } from "../workbuddy.js";
import {
  finishWorkspace,
  parseWorkspaceSpec,
  prepareWorkspace,
  type Relay,
  type WorkspaceRun,
  type WorkspaceSpec,
} from "../workspace-sync.js";
import { TaskWorktree } from "../worktree.js";

export type PreparedWorkspaceResult =
  | {
      ok: true;
      wsSpec: WorkspaceSpec | undefined;
      wsRun: WorkspaceRun | undefined;
      workDir: string | undefined;
    }
  | {
      ok: false;
      finishedMessage: Record<string, unknown>;
    };

export async function prepareTaskWorkspace(opts: {
  taskId: string;
  action: TaskDispatch["action"];
  payload: Record<string, unknown>;
  cwdText: string;
  relay: Relay | undefined;
  eventLogs: Map<string, AgentEventLog>;
  emitEvent: (taskId: string, event: AgentEvent) => void;
  signal?: AbortSignal;
  log: (message: string) => void;
}): Promise<PreparedWorkspaceResult> {
  const { taskId, action, payload, cwdText, relay, eventLogs, emitEvent, signal, log } = opts;
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("任务已取消");
  const wsSpec = action === "agent" ? parseWorkspaceSpec(payload.workspace) : undefined;
  let wsRun: WorkspaceRun | undefined;
  let workDir: string | undefined;

  if (wsSpec) {
    eventLogs.set(taskId, new AgentEventLog());
    emitEvent(taskId, { kind: "workspace", status: "syncing", source: wsSpec.sourceName, path: wsSpec.sourcePath });
    try {
      if (!relay) throw new Error("和服务器的连接还没建立");
      wsRun = await prepareWorkspace(wsSpec, relay, {
        env: await executionEnvironment(),
        emit: (e) => emitEvent(taskId, e),
        signal,
      });
      workDir = wsRun.mirror.workDir;
    } catch (e) {
      if (signal?.aborted) throw e;
      const reason = e instanceof Error ? e.message : String(e);
      emitEvent(taskId, { kind: "workspace", status: "failed", source: wsSpec.sourceName, error: reason });
      return {
        ok: false,
        finishedMessage: taskFinishedMessage({
          taskId,
          status: "failed",
          exitCode: 1,
          error: `取不到 ${wsSpec.sourceName} 上 ${wsSpec.sourcePath} 的代码：${reason}`,
          events: eventLogs.get(taskId)?.events,
        }),
      };
    }
  } else {
    const resolvedCwd = resolveWorkingDirStrict(cwdText, log);
    if (!resolvedCwd.ok) {
      return {
        ok: false,
        finishedMessage: taskFinishedMessage({
          taskId,
          status: "failed",
          exitCode: 1,
          error: resolvedCwd.error,
          errorType: "invalid_cwd",
        }),
      };
    }
    workDir = resolvedCwd.dir;
  }

  // The company's policy on this computer (managed-policy.ts): which tasks, in which directories
  const refusal =
    !wsRun && managedPolicy().allowedRoots.length && !(workDir && pathAllowed(workDir))
      ? `这台电脑的管理员策略只允许在 ${managedPolicy().allowedRoots.join("、")} 里运行任务${workDir ? `，${workDir} 不在其中` : ""}`
      : null;
  if (refusal) {
    log(`Refused task ${taskId}: ${refusal}`);
    return {
      ok: false,
      finishedMessage: taskFinishedMessage({
        taskId,
        status: "failed",
        exitCode: 1,
        error: refusal,
        errorType: "policy",
      }),
    };
  }

  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("任务已取消");

  if (workDir && !payload.worktree && !wsRun) {
    await refreshRepoBlueprintBeforeRun(workDir, log);
  }

  return { ok: true, wsSpec, wsRun, workDir };
}

export async function prepareTaskPromptAndEnv(opts: {
  taskId: string;
  action: TaskDispatch["action"];
  payload: Record<string, unknown>;
  binary: string;
  workDir: string | undefined;
  sessionId: string;
  convEnvId: string;
  rawSysAppend: string;
  initialPrompt: string;
  wsRun: WorkspaceRun | undefined;
  ensureSourceExec: () => SourceExecBridge;
  setEditOnly: (info: { command: string; source: string }) => void;
  downloadServerFile?: (urlPath: string, destPath: string, signal?: AbortSignal) => Promise<number>;
  fetchServerFile?: (urlPath: string, signal?: AbortSignal) => Promise<Buffer>;
  signal?: AbortSignal;
  log: (message: string) => void;
}): Promise<{ env0: NodeJS.ProcessEnv; prompt: string; sysAppend: string; imagePaths: string[] }> {
  const { taskId, action, payload, binary, workDir, sessionId, convEnvId, rawSysAppend, wsRun, signal, log } = opts;
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("任务已取消");
  const env0: NodeJS.ProcessEnv = {
    MEMENTO_TASK_ID: taskId,
    MEMENTO_DELEGATION_DEPTH: String(
      Number.isFinite(Number(payload.delegation_depth)) && Number(payload.delegation_depth) >= 0
        ? Math.floor(Number(payload.delegation_depth))
        : 0,
    ),
  };
  if (convEnvId) env0.MEMENTO_CONVERSATION_ID = convEnvId;

  let prompt = opts.initialPrompt;
  const offlineMind = !rawSysAppend ? await getOfflineMindSnapshot() : null;
  let sysAppend = rawSysAppend || offlineMind || "";
  if (workDir && !sessionId) {
    sysAppend = appendRepoBlueprintGuidance(workDir, sysAppend);
  }

  // The code is on another device: the agent can run its tests and builds there, on its changes
  if (wsRun && action === "agent") {
    const cli = await opts.ensureSourceExec().register(taskId, wsRun);
    if (cli) {
      env0.MEMENTO_SOURCE_URL = cli.url;
      opts.setEditOnly({ command: cli.command, source: wsRun.spec.sourceName });
      const hint = sourceExecHint(cli.command, wsRun.spec.sourceName);
      // Antigravity takes no appended system prompt here: the rules go at the top of the task instead
      if (binary.includes("claude") || binary.includes("codex") || binary.includes("workbuddy") || binary.includes("codebuddy")) {
        sysAppend = sysAppend ? `${sysAppend}\n\n${hint}` : hint;
      } else {
        prompt = `${hint}\n\n---\n\n${prompt}`;
      }
    }
  }

  const materializedImages = materializeTaskImagesWithPaths({ payload, prompt, taskId, conversationId: convEnvId, log });
  prompt = materializedImages.prompt;
  const imagePaths = materializedImages.imagePaths;
  prompt = await materializeTaskAttachments({
    payload,
    prompt,
    taskId,
    conversationId: convEnvId,
    downloadServerFile: opts.downloadServerFile,
    fetchServerFile: opts.fetchServerFile,
    signal,
    log,
  });

  return { env0, prompt, sysAppend, imagePaths };
}

export async function setupTaskIsolation(opts: {
  taskId: string;
  payload: Record<string, unknown>;
  workDir: string | undefined;
  convEnvId: string;
  worktreePath: string;
  worktreeBranch: string;
  wsRun: WorkspaceRun | undefined;
  emitEvent: (taskId: string, event: AgentEvent) => void;
}): Promise<{ workDir: string | undefined; worktree: TaskWorktree | undefined; turnCheckpoint: TurnCheckpoint | null }> {
  let workDir = opts.workDir;
  let worktree: TaskWorktree | undefined;
  let turnCheckpoint: TurnCheckpoint | null = null;

  // Persistent conversation-scoped worktree (or isolated per-task worktree when parallel sub-agents run on the same repo).
  if (opts.payload.worktree === true && workDir && !opts.wsRun) {
    const isolated = opts.payload.isolated_worktree === true;
    const made = await TaskWorktree.ensureForConversation(workDir, {
      taskId: opts.taskId,
      conversationId: isolated ? undefined : opts.convEnvId || undefined,
      worktreePath: isolated ? undefined : opts.worktreePath || undefined,
      worktreeBranch: isolated ? undefined : opts.worktreeBranch || undefined,
      env: await executionEnvironment(),
    });
    if (made.tree) {
      worktree = made.tree;
      workDir = made.tree.workDir;
      opts.emitEvent(opts.taskId, {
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
      opts.emitEvent(opts.taskId, { kind: "worktree", status: "skipped", reason: made.reason });
    }
  }

  // Capture a hidden Git ref snapshot (`refs/memento/checkpoints/<id>/before`) before the agent runs
  // so every code-editing turn gets an isolated diff and safe one-click revert without touching HEAD.
  if (workDir && !opts.wsRun) {
    turnCheckpoint = await TurnCheckpoint.start(workDir, opts.taskId, await executionEnvironment()).catch(() => null);
  }

  return { workDir, worktree, turnCheckpoint };
}

export async function finalizeTurnCheckpointAndWorktree(opts: {
  taskId: string;
  turnCheckpoint: TurnCheckpoint | null;
  checkpointFinished: boolean;
  worktree: TaskWorktree | undefined;
  worktreeFinished: boolean;
  gatewayFile: string | undefined;
  gatewayInUse: boolean;
  ownedGateways: Set<string>;
  emitEvent: (taskId: string, event: AgentEvent) => void;
  log: (message: string) => void;
}): Promise<{ checkpointFinished: boolean; worktreeFinished: boolean }> {
  let { checkpointFinished, worktreeFinished } = opts;

  if (opts.turnCheckpoint && !checkpointFinished) {
    checkpointFinished = true;
    try {
      const cp = await opts.turnCheckpoint.finish(await executionEnvironment());
      if (cp) opts.emitEvent(opts.taskId, cp as unknown as AgentEvent);
    } catch (e) {
      opts.log(`Turn checkpoint wrap-up failed for ${opts.taskId}: ${e instanceof Error ? e.message : e}`);
    }
  }

  if (opts.worktree && !worktreeFinished) {
    worktreeFinished = true;
    try {
      const done = await opts.worktree.finish(await executionEnvironment());
      opts.emitEvent(opts.taskId, done);
      // Its directory is gone, and with it the reason for its gateway.
      if (done.status === "removed" && opts.gatewayFile && isWorkbuddyDirGateway(opts.gatewayFile) && !opts.gatewayInUse) {
        opts.ownedGateways.delete(opts.gatewayFile);
        void stopWorkbuddyGateway(opts.gatewayFile).catch(() => {});
      }
    } catch (e) {
      opts.log(`Worktree wrap-up failed for ${opts.taskId}: ${e instanceof Error ? e.message : e}`);
    }
  }

  return { checkpointFinished, worktreeFinished };
}

export function cleanupUnfinishedIsolation(opts: {
  taskId: string;
  turnCheckpoint: TurnCheckpoint | null;
  checkpointFinished: boolean;
  worktree: TaskWorktree | undefined;
  worktreeFinished: boolean;
  wsRun: WorkspaceRun | undefined;
  relay: Relay | undefined;
  gatewayFile: string | undefined;
  gatewayInUse: boolean;
  ownedGateways: Set<string>;
  log: (message: string) => void;
}): void {
  if (opts.turnCheckpoint && !opts.checkpointFinished) {
    const cp = opts.turnCheckpoint;
    void executionEnvironment()
      .then((env) => cp.finish(env))
      .catch(() => {});
  }
  if (opts.worktree && !opts.worktreeFinished) {
    const wt = opts.worktree;
    void executionEnvironment()
      .then((env) => wt.finish(env))
      .then((done) => {
        if (done.status === "removed" && opts.gatewayFile && isWorkbuddyDirGateway(opts.gatewayFile) && !opts.gatewayInUse) {
          opts.ownedGateways.delete(opts.gatewayFile);
          return stopWorkbuddyGateway(opts.gatewayFile).catch(() => {});
        }
      })
      .catch(() => {});
  }
  if (opts.wsRun) {
    // Stopped or broke off before the wrap-up: whatever it changed is still kept on the source
    const activeWsRun = opts.wsRun;
    if (opts.relay) {
      void executionEnvironment()
        .then((env) => finishWorkspace(activeWsRun, opts.taskId, "save", opts.relay!, { env }))
        .then((done) => opts.log(`Workspace changes of ${opts.taskId} kept on ${activeWsRun.spec.sourceDeviceId}: ${done.status}`))
        .catch(() => activeWsRun.release());
    } else {
      activeWsRun.release();
    }
  }
}
