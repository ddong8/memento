import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import type { AcpAgent } from "./acp-runner/protocol.js";
import { defaultToolRegistry, type ToolAdapter, type ToolAdapterRegistry } from "./adapters/tool-adapter.js";
import { AgyCliStreamParser, ClaudeStreamParser, CodexStreamParser, cleanSessionId, type AgentEvent } from "./agent-stream.js";
import { AgyCliTranscriptTailer } from "./antigravity.js";
import { homeDir, loadConfig } from "./config.js";
import { LineDecoder } from "./console-text.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { findExecutable, killProcessTree, prepareCommand } from "./exec-env.js";
import { STEER_AFTER_ANSWER_MS, TIMED_OUT, claudeUserMessage, type RunSpec } from "./task-adapters.js";
import { missingAgentCliTip } from "./task-runner-retries.js";
import { descendantShellGroups, getWindowsDescendantPids, isGroupAlive } from "./process-tree.js";

export const MAX_TASK_OUTPUT_CHARS = 2_500_000;

export interface ResolvedAgentExecutable {
  adapter?: ToolAdapter;
  acp?: AcpAgent;
  isAntigravity: boolean;
  isWorkbuddy: boolean;
  executable?: string;
  missingError?: string;
}

/**
 * Resolves a dispatched agent binary through `ToolAdapterRegistry` (overlaying user-defined
 * `customAcpAgents` from local config), invoking any preparation hook and returning either the
 * resolved executable path or a formatted missing-executable error message.
 */
export async function resolveAgentExecutable(
  binary: string,
  baseRegistry: ToolAdapterRegistry = defaultToolRegistry,
): Promise<ResolvedAgentExecutable> {
  let customAcpAgents: AcpAgent[] | undefined;
  try {
    customAcpAgents = (await loadConfig()).customAcpAgents;
  } catch (err) {
    logDaemonDiagIfUnexpected("task-runner.loadCustomAcpAgents", err);
  }
  const registry = baseRegistry.withCustomAcpAgents(customAcpAgents);
  const adapter = registry.resolveByBinary(binary);
  const isAntigravity = adapter?.id === "antigravity" || binary.includes("agy") || binary.includes("antigravity");
  const isWorkbuddy = adapter?.id === "workbuddy" || binary.includes("workbuddy") || binary.includes("codebuddy");
  const acp = adapter?.acp;

  let executable: string | undefined;
  const isExactRegistered = registry.has(binary) && binary !== "codebuddy";
  if (adapter && (isExactRegistered || isAntigravity)) {
    const probed = await registry.probeExecutable(binary);
    executable = probed?.executable;
  } else {
    if (adapter?.prepareExecutable) await adapter.prepareExecutable();
    const extraDirs = adapter?.extraBinDirs?.({ home: homeDir() });
    executable = await findExecutable([binary], undefined, undefined, extraDirs);
  }

  if (!executable) {
    const tip = adapter?.missingExecutableHint || missingAgentCliTip(binary, isAntigravity, isWorkbuddy, acp);
    return {
      adapter,
      acp,
      isAntigravity,
      isWorkbuddy,
      missingError: `Agent CLI executable not found on device: ${binary}${tip}`,
    };
  }
  return { adapter, acp, isAntigravity, isWorkbuddy, executable };
}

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

export interface CoalescedProbeRunner {
  trigger: () => void;
  waitIdle: () => Promise<void>;
}

/**
 * Serializes async descendant probes with an in-flight reentrancy guard (`probeInFlight` + `probePending`):
 * concurrent triggers (e.g. `t=0` and `t=40ms` follow-up) never spawn overlapping probe processes and
 * coalesce into at most one trailing rerun after the current probe finishes.
 */
export function createCoalescedProbeRunner(
  probeFn: () => Promise<void>,
  isStopped: () => boolean,
): CoalescedProbeRunner {
  let probeInFlight: Promise<void> | null = null;
  let probePending = false;

  const trigger = (): void => {
    if (isStopped()) {
      probePending = false;
      return;
    }
    if (probeInFlight) {
      probePending = true;
      return;
    }
    const run = (async () => {
      try {
        while (!isStopped()) {
          probePending = false;
          try {
            await probeFn();
          } catch (err) {
            if (!isStopped()) logDaemonDiagIfUnexpected("task-runner.probe", err);
          }
          if (!probePending || isStopped()) break;
        }
      } finally {
        probePending = false;
        probeInFlight = null;
      }
    })();
    probeInFlight = run;
  };

  return {
    trigger,
    waitIdle: async () => {
      while (probeInFlight) {
        await probeInFlight;
      }
    },
  };
}

export interface RunTaskProcessHooks {
  signal?: AbortSignal;
  out: { stdout: string; stderr: string };
  onSpawn: (proc: ChildProcess) => void;
  onChunk: (stream: "stdout" | "stderr", text: string) => void;
  onEvent: (event: AgentEvent) => void;
  onProgress: (status: string) => void;
  onSessionId: (sessionId: string, overwrite: boolean) => void;
  hasWaitingQuestion: () => boolean;
  registerSteer: (stdin: NodeJS.WritableStream & { writable: boolean }) => void;
  closeSteerIfMatch: (stdin: NodeJS.WritableStream & { writable: boolean }) => void;
  registerAnswerer: (fn: (questionId: string | undefined, text: string) => boolean) => void;
}

/** Starts one child process for a task, streams stdout/stderr & parsed events, and resolves with its exit code (`TIMED_OUT` on timeout). */
export async function runTaskProcess(spec: RunSpec, timeoutSeconds: number, hooks: RunTaskProcessHooks): Promise<number> {
  const { parser } = spec;
  const { out, signal } = hooks;
  if (signal?.aborted) return 130;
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
  if (signal?.aborted) return 130;
  const proc = spawn(prep.executable, prep.args, {
    cwd: spec.cwd,
    env: parser instanceof CodexStreamParser ? { ...spec.env, MEMENTO_CODEX_DRAIN_CHILDREN: "1" } : spec.env,
    windowsHide: true,
    ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
    // Its own process group, so cancelling reaches everything it started.
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  hooks.onSpawn(proc);

  proc.stdin.on("error", () => {});
  hooks.registerSteer(proc.stdin);
  let steerCap: NodeJS.Timeout | undefined;
  let steerClosed = false;
  const closeSteer = () => {
    if (steerClosed) return;
    steerClosed = true;
    if (steerCap) clearTimeout(steerCap);
    hooks.closeSteerIfMatch(proc.stdin);
  };
  const flushReplies = () => {
    if (!(parser instanceof ClaudeStreamParser)) return;
    for (const reply of parser.takeReplies()) if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify(reply)}\n`);
  };
  if (parser instanceof ClaudeStreamParser) {
    hooks.registerAnswerer((questionId, text) => {
      const events = parser.answer(questionId, text);
      if (!events) return false;
      for (const e of events) hooks.onEvent(e);
      flushReplies();
      return true;
    });
  }
  if (spec.stdinPrompt !== undefined && parser instanceof ClaudeStreamParser) {
    proc.stdin.write(`${JSON.stringify(claudeUserMessage(spec.stdinPrompt))}\n`);
  }

  const stdoutDone = new Promise<void>((resolve) => proc.stdout.once("end", () => resolve()));

  let timedOut = false;
  let exited = false;
  let settled = false;
  let lastActivityAt = Date.now();
  const stopped = () => settled || timedOut || signal?.aborted === true;
  const shellGroups = new Set<number>();
  const windowsChildren = new Set<number>();
  let probeRunner: CoalescedProbeRunner | undefined;
  const probeTimers = new Map<string, NodeJS.Timeout>();
  const probeController = new AbortController();
  const clearProbeTimers = () => {
    for (const t of probeTimers.values()) clearTimeout(t);
    probeTimers.clear();
  };
  if (parser instanceof CodexStreamParser && proc.pid) {
    const root = proc.pid;
    probeRunner = createCoalescedProbeRunner(async () => {
      if (process.platform === "win32") {
        const pids = await getWindowsDescendantPids(root, undefined, probeController.signal);
        if (stopped()) return;
        for (const pid of pids) {
          windowsChildren.add(pid);
          parser.backgroundProcessPids.add(pid);
        }
      } else {
        const groups = await descendantShellGroups(root, probeController.signal);
        if (stopped()) return;
        for (const group of groups) shellGroups.add(group);
      }
    }, stopped);
    const runProbe = () => probeRunner!.trigger();
    parser.onShellLaunch = id => {
      // A command may enter a new session slightly after item.started. Probe immediately
      // and schedule one short follow-up probe while the launch item is still active.
      runProbe();
      const prev = probeTimers.get(id);
      if (prev) clearTimeout(prev);
      const followUp = setTimeout(() => {
        probeTimers.delete(id);
        runProbe();
      }, 40);
      followUp.unref?.();
      probeTimers.set(id, followUp);
    };
    parser.onShellFinish = id => {
      const prev = probeTimers.get(id);
      if (prev) {
        clearTimeout(prev);
        probeTimers.delete(id);
      }
    };
  }
  const stopProcess = () => {
    clearProbeTimers();
    probeController.abort();
    for (const pgid of shellGroups) void killProcessTree(pgid, { groupOnly: true });
    for (const child of windowsChildren) void killProcessTree(child);
    void killProcessTree(proc);
  };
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

  const armStallWatchdog = () => {
    if (stallTimer) clearTimeout(stallTimer);
    // Emit a periodic progress heartbeat every 5 minutes of quiet execution so multi-hour silent
    // background tasks keep server activity timestamps fresh until completion.
    stallTimer = setTimeout(() => {
      if (exited || stopped()) return;
      const bgCount = Math.max(agyIdleBackgroundCount, parser?.activeBackgroundTasks.size ?? 0);
      hooks.onProgress(
        bgCount > 0
          ? `后台任务运行中（当前 ${bgCount} 个），主回复已输出，等待结果后自动继续`
          : "进程正在静默运行中（超过 5 分钟无新输出，可能处于深度计算或等待输入）",
      );
      armStallWatchdog();
    }, 300_000);
    stallTimer.unref?.();
  };

  // Activity-based watchdog: refreshed whenever process produces stdout/stderr, disabled if timeoutSeconds <= 0
  const armTimer = () => {
    if (stopped()) return;
    lastActivityAt = Date.now();
    if (exited) return;
    armStallWatchdog();
    if (effectiveTimeout > 0) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (exited || stopped()) return;
        if (hooks.hasWaitingQuestion()) {
          // User is reviewing an interactive question dialog; defer timeout
          armTimer();
          return;
        }
        timedOut = true;
        stopProcess();
      }, effectiveTimeout * 1000);
    }
  };
  armTimer();

  const dispatchParsedEvents = (events: AgentEvent[]) => {
    if (events.length > 0) lastServerActivityAt = Date.now();
    for (const e of events) {
      if (stopped()) return;
      if (e.kind === "text_delta") {
        const text = String(e.text ?? "");
        if (text) {
          out.stdout = appendCappedOutput(out.stdout, text);
          hooks.onChunk("stdout", text);
        }
      } else if (e.kind === "text") {
        // What the agent says along the way; the final answer replaces it at the end.
        const text = `${String(e.text)}\n\n`;
        out.stdout = appendCappedOutput(out.stdout, text);
        hooks.onChunk("stdout", text);
      } else {
        hooks.onEvent(e);
      }
    }
  };

  const drainAgyTranscript = () => {
    if (stopped() || !agyTailer || !(parser instanceof AgyCliStreamParser)) return;
    if (parser.sessionId) agyTailer.attach(parser.sessionId);
    const steps = agyTailer.poll();
    let hadActivity = false;
    for (const step of steps) {
      if (stopped()) return;
      const at = Date.parse(String(step.created_at ?? ""));
      if (!(at < runStartedAt - 1000)) hadActivity = true;
      const evs = parser.feedTranscriptStep(step, runStartedAt);
      if (evs.length > 0) {
        hadActivity = true;
        dispatchParsedEvents(evs);
      }
    }
    if (agyTailer.attached) {
      const snapshot = agyTailer.backgroundSnapshot(parser.background);
      parser.transcriptOpenIds = snapshot.ids;
      if (snapshot.activity) hadActivity = true;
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
      if (stopped()) return;
      armTimer();
      out.stdout = appendCappedOutput(out.stdout, text);
      hooks.onChunk("stdout", text);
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
      if (stopped()) return;
      armTimer();
      const events = parser.feed(line);
      if (parser instanceof CodexStreamParser && parser.rootFinished && !parser.isStillRunning && proc.stdin.writable) {
        closeSteer();
        if (proc.stdin.writable) proc.stdin.end();
      }
      if (events === null) {
        if (!line.trim()) {
          // Preserve paragraph separation while preventing excessive empty lines
          if (out.stdout.endsWith("\n\n")) return;
          out.stdout = appendCappedOutput(out.stdout, "\n");
          hooks.onChunk("stdout", "\n");
          return;
        }
        out.stdout = appendCappedOutput(out.stdout, `${line}\n`);
        hooks.onChunk("stdout", `${line}\n`);
        return;
      }
      if (events.length === 0) {
        // Silent runner keepalive (e.g. agy_acp waiting on a long background command or slow thinking):
        // armTimer() already refreshed local watchdog; periodically send task_progress so server deadline stays fresh too.
        if (Date.now() - lastServerActivityAt >= 120_000) {
          lastServerActivityAt = Date.now();
          const bgCount = Math.max(agyIdleBackgroundCount, parser.activeBackgroundTasks.size);
          hooks.onProgress(bgCount > 0 ? `后台任务运行中（当前 ${bgCount} 个），等待结果后自动继续` : "running");
        }
        return;
      }
      dispatchParsedEvents(events);
      flushReplies();
      if (parser.sessionId) {
        hooks.onSessionId(parser.sessionId, false);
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
    if (stopped()) return;
    armTimer();
    if (parser instanceof AgyCliStreamParser) {
      const idleBg = /root agent idle;\s*waiting(?:\s+up to\s+\S+)?\s+for\s+(\d+)\s+background task/i.exec(text);
      if (idleBg) {
        agyIdleBackgroundCount = Number(idleBg[1]) || 1;
        drainAgyTranscript();
        hooks.onProgress(`主回复已输出，正在等待 ${agyIdleBackgroundCount} 个后台任务结果`);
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
    if (sid) hooks.onSessionId(sid, true);
    hooks.onChunk("stderr", text);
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

  // The CLI exiting does not start a second timeout. Only new activity extends the
  // original inactivity budget. No process watchdog is rearmed once the CLI has exited.
  const waitForBackground = async () => {
    if (stopped()) return;
    const codex = parser instanceof CodexStreamParser && parser.sawCommand ? parser : undefined;
    const agy = parser instanceof AgyCliStreamParser ? parser : undefined;
    if (!codex && !agy) return;
    if (probeRunner) await probeRunner.waitIdle();
    if (codex && proc.pid && process.platform === "win32" && codex.sawDetachedCommand) {
      for (const pid of await getWindowsDescendantPids(proc.pid, undefined, signal)) {
        windowsChildren.add(pid);
        codex.backgroundProcessPids.add(pid);
      }
    }
    let lastProgressAt = 0;
    while (!stopped()) {
      drainAgyTranscript();
      let count = agy?.transcriptOpenIds?.length ?? agy?.activeBackgroundTaskIds.size ?? 0;
      if (codex) {
        // spawn(detached) created a private POSIX group. Its id survives the leader
        // and covers non-interactive shells which never print a [job] PID.
        for (const pid of codex.backgroundProcessPids) {
          try {
            process.kill(pid, 0);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
              codex.backgroundProcessPids.delete(pid);
              windowsChildren.delete(pid);
            }
          }
        }
        for (const pgid of [...shellGroups]) {
          if (!isGroupAlive(pgid)) shellGroups.delete(pgid);
        }
        const groupAlive = !!proc.pid && isGroupAlive(proc.pid);
        count = Math.max(codex.backgroundProcessPids.size, shellGroups.size + Number(groupAlive));
      }
      if (stopped() || (!count && !agyTailer?.hasUnread)) return;
      const now = Date.now();
      const remaining = effectiveTimeout > 0 ? effectiveTimeout * 1000 - (now - lastActivityAt) : Infinity;
      if (remaining <= 0) {
        timedOut = true;
        if (codex) stopProcess();
        return;
      }
      if (count && now - lastProgressAt >= 120_000) {
        lastProgressAt = now;
        hooks.onProgress(`后台任务运行中（当前 ${count} 个），等待结果后自动继续`);
      }
      await delay(agyTailer?.hasUnread ? 0 : Math.min(400, remaining), undefined, { signal }).catch(err => {
        if (!signal?.aborted) throw err;
      });
    }
  };

  signal?.addEventListener("abort", stopProcess, { once: true });
  if (signal?.aborted) stopProcess();
  try {
    const code = await new Promise<number>((resolve, reject) => {
      proc.once("error", reject);
      proc.once("exit", (code, reason) => {
        exited = true;
        clearRunTimers();
        closeSteer();
        resolve(code ?? (reason ? -1 : 1));
      });
    });
    if (!stopped()) {
      // Drain buffered output without waiting indefinitely on an inherited pipe.
      const drain = new AbortController();
      const abortDrain = () => drain.abort();
      signal?.addEventListener("abort", abortDrain, { once: true });
      try {
        await Promise.race([stdoutDone, delay(3000, undefined, { signal: drain.signal, ref: false }).catch(() => {})]);
      } finally {
        signal?.removeEventListener("abort", abortDrain);
        drain.abort();
      }
      rl?.close();
      await waitForBackground();
    }
    return signal?.aborted ? 130 : timedOut ? TIMED_OUT : code;
  } finally {
    settled = true;
    clearProbeTimers();
    signal?.removeEventListener("abort", stopProcess);
    if (parser instanceof CodexStreamParser) {
      parser.onShellLaunch = undefined;
      parser.onShellFinish = undefined;
    }
    probeController.abort();
    clearRunTimers();
    closeSteer();
    rl?.close();
  }
}
