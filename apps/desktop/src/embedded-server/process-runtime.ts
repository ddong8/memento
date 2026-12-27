import { fork, spawn, type ChildProcess } from "node:child_process";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import { RUN_FILE_MAX_OUTPUT_BYTES } from "./constants";
import type { EmbeddedProcessHandle, ManagedChildRecord } from "./types";

/**
 * Run a short-lived native command (initdb / pg_ctl) without waiting on inherited stdio pipes.
 * On Windows, `pg_ctl.exe -w start` spawns background `postgres.exe` inheriting stdout/stderr;
 * Node's `execFile` waits for pipe EOF ('close') and would hang until timeout even though pg_ctl
 * already exited 0. Resolving shortly after 'exit' and destroying the pipes avoids the hang.
 */
export function runFile(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 60_000,
): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const child = spawn(bin, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdout?.destroy();
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.run_stdout_destroy", err);
      }
      try {
        child.stderr?.destroy();
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.run_stderr_destroy", err);
      }
      done({ code, out });
    };
    const append = (buf: Buffer) => {
      if (out.length < RUN_FILE_MAX_OUTPUT_BYTES) out += buf.toString("utf8");
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", (err) => {
      out += err instanceof Error ? err.message : String(err);
      finish(1);
    });
    child.once("exit", (code) => {
      // Allow any already-buffered stdout/stderr chunks to flush before closing pipes
      setTimeout(() => finish(code ?? 1), 60);
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.run_timeout_kill", err);
      }
      out += `\n[timeout after ${timeoutMs}ms]`;
      finish(1);
    }, timeoutMs);
  });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as { code?: string } | null)?.code === "EPERM";
  }
}

export function defaultSpawnServer(
  entry: string,
  env: NodeJS.ProcessEnv,
  onLog: (line: string) => void,
  cwd?: string,
): EmbeddedProcessHandle {
  const child: ChildProcess = fork(entry, [], {
    cwd,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const forward = (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/[\r\n]+/)) {
      const t = line.trim();
      if (t) onLog(t);
    }
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);
  return {
    kill: () => {
      try {
        child.kill("SIGTERM");
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.child_sigterm", err);
      }
    },
    forceKill: () => {
      try {
        child.kill("SIGKILL");
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.child_sigkill", err);
      }
    },
    onExit: (cb) => {
      child.on("exit", (code) => cb(code));
    },
  };
}

/**
 * Send graceful termination signal and wait up to `timeoutMs` for exit,
 * escalating to `forceKill` (SIGKILL) if the child fails to exit in time.
 */
export async function terminateManagedChild(record: ManagedChildRecord | null, timeoutMs: number): Promise<void> {
  if (!record || record.exited) return;
  record.intentionalStop = true;
  record.handle.kill();
  const waitWithTimeout = (ms: number) =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, ms);
      timer.unref?.();
      void record.exitPromise.then(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      });
    });

  const exitedCleanly = await waitWithTimeout(timeoutMs);
  if (!exitedCleanly && !record.exited && record.handle.forceKill) {
    record.handle.forceKill();
    await waitWithTimeout(Math.min(500, timeoutMs));
  }
}

export async function stopManagedChildren(
  records: Array<ManagedChildRecord | null>,
  timeoutMs: number,
): Promise<void> {
  await Promise.all(records.map((rec) => terminateManagedChild(rec, timeoutMs)));
}
