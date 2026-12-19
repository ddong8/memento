import { spawn } from "node:child_process";

import { executionEnvironment, killProcessTree, prepareCommand } from "../exec-env.js";

/** Runs an external CLI command silently (`windowsHide: true`, `.cmd`-safe via `prepareCommand`) with hard timeout and stdout cap. */
export async function runQuotaCommand(
  cmd: string,
  args: string[],
  timeout = 6000,
  env?: NodeJS.ProcessEnv,
  maxBytes = 4 * 1024 * 1024,
): Promise<{ code: number; stdout: string }> {
  const execEnv = env ?? (await executionEnvironment());
  const resolved = await prepareCommand(cmd, args);
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolved.executable, resolved.args, {
        env: execEnv,
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      resolve({ code: 1, stdout: "" });
      return;
    }
    let settled = false;
    let timedOut = false;
    let outLen = 0;
    const chunks: Buffer[] = [];
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks, outLen).toString("utf8") });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child, { graceMs: 300 }).finally(() => done(1));
    }, timeout);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outLen >= maxBytes) return;
      const take = chunk.byteLength > maxBytes - outLen ? chunk.subarray(0, maxBytes - outLen) : chunk;
      chunks.push(take);
      outLen += take.byteLength;
    });
    child.on("error", () => {
      if (!timedOut) done(1);
    });
    child.on("exit", (code) => {
      if (!timedOut) done(code === 0 ? 0 : 1);
    });
  });
}

/** Whether a JWT's exp has passed; false when it can't be read (not evidence of being signed out). */
export function jwtExpired(jwt: string | undefined): boolean {
  if (!jwt || !jwt.includes(".")) return false;
  try {
    const b64 = jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" && claims.exp * 1000 < Date.now();
  } catch {
    return false;
  }
}

let quotasReportCacheResetter: (() => void) | null = null;

/** Registers the top-level aggregated quota report cache resetter so background refreshes can invalidate it cleanly. */
export function registerQuotasReportCacheResetter(fn: () => void): void {
  quotasReportCacheResetter = fn;
}

/** Invalidates the top-level aggregated quota report cache (if registered). */
export function invalidateQuotasReportCache(): void {
  quotasReportCacheResetter?.();
}
