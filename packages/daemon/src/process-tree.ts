import { execFile, type ChildProcess } from "node:child_process";

import { logDaemonDiagIfUnexpected } from "./diag-log.js";

export interface KillProcessTreeOptions {
  /** Unix grace period between SIGTERM and SIGKILL (default 800ms). */
  graceMs?: number;
  /** Skip SIGTERM grace period on Unix and send SIGKILL immediately. */
  force?: boolean;
  /** A previously observed private Unix group whose shell may already have exited. */
  groupOnly?: boolean;
  /** Override platform (primarily for unit tests). */
  platform?: NodeJS.Platform;
  /** Override execFile (primarily for unit tests). */
  execFileImpl?: typeof execFile;
}

const pendingKills = new Set<Promise<void>>();

/** Wait for all in-flight `killProcessTree` cleanups (up to `timeoutMs`) before process exit. */
export async function waitForPendingProcessKills(timeoutMs = 2_000): Promise<void> {
  if (pendingKills.size === 0) return;
  const all = Promise.allSettled([...pendingKills]).then(() => {});
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    all,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(10, timeoutMs));
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** Recursively collect all descendant PIDs of a process on Unix/macOS. */
export function getUnixDescendantPids(rootPid: number, execImpl: typeof execFile = execFile): Promise<number[]> {
  if (!rootPid || rootPid <= 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    execImpl("pgrep", ["-P", String(rootPid)], { timeout: 2000 }, (err, stdout) => {
      if (err || !stdout || !String(stdout).trim()) {
        resolve([]);
        return;
      }
      const directChildren = String(stdout)
        .trim()
        .split(/\s+/)
        .map((s) => parseInt(s, 10))
        .filter((n) => !isNaN(n) && n > 0);
      if (directChildren.length === 0) {
        resolve([]);
        return;
      }
      Promise.all(directChildren.map((p) => getUnixDescendantPids(p, execImpl))).then((nested) => {
        const all = new Set<number>(directChildren);
        for (const sub of nested) {
          for (const sp of sub) all.add(sp);
        }
        resolve(Array.from(all));
      });
    });
  });
}

function collectDescendants(rootPid: number, parentToChildren: Map<number, number[]>): number[] {
  const result: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = parentToChildren.get(current) || [];
    for (const ch of children) {
      if (!seen.has(ch)) {
        seen.add(ch);
        result.push(ch);
        queue.push(ch);
      }
    }
  }
  return result;
}

/** Codex can put a command into its own session/process group (e.g. PTY or setsid).
 * Record any distinct process group owned by a live descendant of this runner —
 * without relying on shell ucomm whitelists (which miss tail-exec'd commands and
 * login shells) and without reading argv/env or trusting command-printed PIDs. */
export function descendantShellGroups(rootPid: number, signal: AbortSignal): Promise<number[]> {
  if (process.platform === "win32" || !Number.isSafeInteger(rootPid) || rootPid <= 1) return Promise.resolve([]);
  return new Promise(resolve => {
    execFile("ps", ["-ax", "-o", "pid=,ppid=,pgid="], { timeout: 1500, signal }, (err, stdout) => {
      if (err) return resolve([]);
      const tree = new Map<number, number[]>();
      const pgids = new Map<number, number>();
      for (const line of stdout.split("\n")) {
        const row = /^\s*(\d+)\s+(\d+)\s+(\d+)/.exec(line);
        if (!row) continue;
        const pid = Number(row[1]);
        const parent = Number(row[2]);
        const pgid = Number(row[3]);
        const children = tree.get(parent) ?? [];
        children.push(pid);
        tree.set(parent, children);
        if (pid > 0 && pgid > 1) pgids.set(pid, pgid);
      }
      const rootPgid = pgids.get(rootPid) ?? rootPid;
      const groups = new Set<number>();
      for (const pid of collectDescendants(rootPid, tree)) {
        const pgid = pgids.get(pid);
        if (pgid && pgid > 1 && pgid !== rootPgid) groups.add(pgid);
      }
      resolve([...groups]);
    });
  });
}

let wmicUnavailable = false;

/** For tests: reset the cached wmic availability flag. */
export function resetWmicCache(): void {
  wmicUnavailable = false;
}

/** Recursively collect all descendant PIDs of a process on Windows using single-pass process query. */
export function getWindowsDescendantPids(rootPid: number, execImpl: typeof execFile = execFile, signal?: AbortSignal): Promise<number[]> {
  if (!rootPid || rootPid <= 0 || signal?.aborted) return Promise.resolve([]);
  const queryPowerShell = (resolve: (pids: number[]) => void) => {
    const psCmd = `Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId | ForEach-Object { "$($_.ParentProcessId) $($_.ProcessId)" }`;
    execImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
      { windowsHide: true, timeout: 5000, signal },
      (psErr, psStdout) => {
        if (psErr || !psStdout) {
          resolve([]);
          return;
        }
        const map = new Map<number, number[]>();
        for (const line of String(psStdout).split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[0] && parts[1]) {
            const ppid = parseInt(parts[0], 10);
            const pid = parseInt(parts[1], 10);
            if (!isNaN(ppid) && !isNaN(pid) && pid > 0) {
              const list = map.get(ppid) || [];
              list.push(pid);
              map.set(ppid, list);
            }
          }
        }
        resolve(collectDescendants(rootPid, map));
      },
    );
  };
  return new Promise((resolve) => {
    if (wmicUnavailable) {
      queryPowerShell(resolve);
      return;
    }
    // 1. Try wmic to get all (ProcessId, ParentProcessId) pairs in one shot
    execImpl(
      "wmic",
      ["process", "get", "ProcessId,ParentProcessId"],
      { windowsHide: true, timeout: 3000, signal },
      (err, stdout) => {
        if (signal?.aborted) return resolve([]);
        const text = String(stdout || "");
        if (!err && text.includes("ParentProcessId")) {
          const map = new Map<number, number[]>();
          for (const line of text.split(/\r?\n/)) {
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 2 && parts[0] && parts[1]) {
              const ppid = parseInt(parts[0], 10);
              const pid = parseInt(parts[1], 10);
              if (!isNaN(ppid) && !isNaN(pid) && pid > 0) {
                const list = map.get(ppid) || [];
                list.push(pid);
                map.set(ppid, list);
              }
            }
          }
          resolve(collectDescendants(rootPid, map));
          return;
        }
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          wmicUnavailable = true;
        }
        // 2. Fallback to PowerShell Get-CimInstance in one shot
        queryPowerShell(resolve);
      },
    );
  });
}

function execAsync(execImpl: typeof execFile, file: string, args: string[], opts: { windowsHide?: boolean; timeout?: number }): Promise<void> {
  return new Promise((resolve) => {
    try {
      execImpl(file, args, opts, () => resolve());
    } catch {
      resolve();
    }
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

export function isGroupAlive(pgid: number): boolean {
  if (process.platform === "win32" || !Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

/**
 * Stops a task and everything it started (shells, test runners, dev servers, agent sub-processes).
 * Returns an awaitable handle that resolves once the full termination sequence completes (so exit/dispose
 * paths never let SIGTERM-ignoring children or Windows `.cmd` shim grandchildren escape).
 */
export function killProcessTree(proc: ChildProcess | number | undefined, options?: KillProcessTreeOptions): Promise<void> {
  const pid = typeof proc === "number" ? proc : proc?.pid;
  if (!pid || pid <= 0) return Promise.resolve();

  const platform = options?.platform ?? process.platform;
  const execImpl = options?.execFileImpl ?? execFile;

  // While draining a background job the original leader has already exited.
  // Its numeric PID can be reused. Only signal the private group that survived it.
  const exited = () => options?.groupOnly || (typeof proc === "object" && (proc.exitCode != null || proc.signalCode != null));
  if (exited() && (platform === "win32" || !isGroupAlive(pid))) return Promise.resolve();

  const task = (async (): Promise<void> => {
    if (platform === "win32") {
      // Kick off descendant discovery AND immediate root taskkill in parallel:
      // never stall cancellation waiting for PowerShell startup, and never discard the descendant list
      // after an arbitrary 300ms cutoff so grandchildren that detached from a `.cmd` shim still get killed.
      const descendantsPromise = getWindowsDescendantPids(pid, execImpl).catch(() => [] as number[]);
      const rootKill = execAsync(execImpl, "taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 5000 }).then(() => {
        if (typeof proc === "object" && proc?.kill) {
          try {
            proc.kill("SIGKILL");
          } catch (err) {
            logDaemonDiagIfUnexpected("process-tree.winFallbackKill", err);
          }
        }
      });
      const descendantsKill = descendantsPromise.then(async (descendants) => {
        const extras = descendants.filter((d) => d > 0 && d !== pid);
        if (extras.length === 0) return;
        await Promise.all(
          extras.map((d) => execAsync(execImpl, "taskkill", ["/F", "/T", "/PID", String(d)], { windowsHide: true, timeout: 5000 })),
        );
      });
      await Promise.all([rootKill, descendantsKill]);
      return;
    }

    // Unix / macOS: snapshot descendants BEFORE signalling so children aren't reparented to init first,
    // send graceful SIGTERM, poll briefly for early exit, then send hard SIGKILL to any survivors.
    const descendants = exited() ? [] : await getUnixDescendantPids(pid, execImpl).catch(() => [] as number[]);

    const signalTree = (sig: NodeJS.Signals) => {
      for (const d of descendants) {
        try {
          process.kill(d, sig);
        } catch (err) {
          logDaemonDiagIfUnexpected("process-tree.killDescendant", err, { pid: d, sig });
        }
      }
      if (!exited() && typeof proc === "object" && proc?.exitCode === null && proc?.signalCode === null) {
        try {
          proc.kill(sig);
        } catch (err) {
          logDaemonDiagIfUnexpected("process-tree.killProc", err, { sig });
        }
      }
      try {
        process.kill(-pid, sig);
      } catch (err) {
        logDaemonDiagIfUnexpected("process-tree.killGroup", err, { pid, sig }, { extraExpectedCodes: ["EPERM"] });
      }
      if (exited()) return;
      try {
        process.kill(pid, sig);
      } catch (err) {
        logDaemonDiagIfUnexpected("process-tree.killPid", err, { pid, sig });
      }
    };

    const hardKill = async () => {
      signalTree("SIGKILL");
      // Parent-PID match (`-P <pid>`) only; never match by command line pattern.
      if (!exited()) await execAsync(execImpl, "pkill", ["-9", "-P", String(pid)], { timeout: 2000 });
    };

    if (options?.force) {
      await hardKill();
      return;
    }

    signalTree("SIGTERM");

    const graceMs = Math.max(0, options?.graceMs ?? 800);
    const anyAlive = () => {
      if (typeof proc === "object" && proc.exitCode === null && proc.signalCode === null && isPidAlive(pid)) return true;
      if (!exited() && typeof proc === "number" && isPidAlive(pid)) return true;
      if (isGroupAlive(pid)) return true;
      return descendants.some((d) => isPidAlive(d));
    };

    if (graceMs > 0 && anyAlive()) {
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + graceMs;
        const poll = setInterval(() => {
          if (!anyAlive() || Date.now() >= deadline) {
            clearInterval(poll);
            resolve();
          }
        }, 40);
      });
    }

    if (anyAlive()) {
      await hardKill();
    }
  })();

  pendingKills.add(task);
  void task.finally(() => pendingKills.delete(task));
  return task;
}
