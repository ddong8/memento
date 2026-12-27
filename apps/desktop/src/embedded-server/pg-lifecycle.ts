import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import { INITDB_BIN, PG_CTL_BIN, PG_LOG_MAX_BYTES } from "./constants";
import { isPidAlive } from "./process-runtime";
import type { EmbeddedRunFile } from "./types";

/**
 * Build child env for initdb / pg_ctl:
 *   1) LC_MESSAGES=C avoids garbled GBK error text on Chinese Windows and stabilizes output.
 *   2) On Windows, point COMSPEC at bundled cmd-noautorun.exe (which invokes `cmd.exe /d`)
 *      so HKLM/HKCU Command Processor\AutoRun scripts (e.g. `chcp 65001` or conda hooks)
 *      cannot pollute stdout of PostgreSQL's MSVC `_popen("postgres.exe -V")` check.
 *      Strips case-variant `ComSpec`/`COMSPEC` keys first so CreateProcess never sees duplicates.
 */
export function buildPgExecEnv(
  pgNativeDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, LC_MESSAGES: "C" };
  if (platform === "win32") {
    const shim = join(pgNativeDir, "bin", "cmd-noautorun.exe");
    if (existsSync(shim)) {
      for (const k of Object.keys(env)) {
        if (k.toLowerCase() === "comspec") delete env[k];
      }
      env.ComSpec = shim;
    }
  }
  return env;
}

/**
 * Remove a stale postmaster.pid left behind by an unclean power loss / crash, ONLY after verifying
 * the recorded PID is no longer alive.
 */
export function cleanupStalePostmasterPid(
  pgDataDir: string,
  pidAliveCheck: (pid: number) => boolean = isPidAlive,
): boolean {
  const pidPath = join(pgDataDir, "postmaster.pid");
  if (!existsSync(pidPath)) return false;
  try {
    const firstLine = readFileSync(pidPath, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
    const pid = Number.parseInt(firstLine, 10);
    if (Number.isInteger(pid) && pid > 0 && pidAliveCheck(pid)) {
      return false;
    }
    rmSync(pidPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Rotate pg.log to pg.log.1 when it exceeds maxBytes (default 5 MB). */
export function rotateLogIfNeeded(logPath: string, maxBytes = PG_LOG_MAX_BYTES): boolean {
  try {
    if (!existsSync(logPath)) return false;
    const st = statSync(logPath);
    if (st.size <= maxBytes) return false;
    const backup = `${logPath}.1`;
    rmSync(backup, { force: true });
    renameSync(logPath, backup);
    return true;
  } catch {
    return false;
  }
}

export function isPgClusterInitialized(pgDataDir: string): boolean {
  return existsSync(join(pgDataDir, "PG_VERSION"));
}

export async function isEmbeddedPgRunning(
  pgNative: string,
  pgDataDir: string,
  runCmd: EmbeddedRunFile,
): Promise<boolean> {
  if (!isPgClusterInitialized(pgDataDir)) return false;
  const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
  const st = await runCmd(pgCtl, ["-D", pgDataDir, "status"], buildPgExecEnv(pgNative));
  return st.code === 0;
}

/**
 * Initialize embedded PostgreSQL 16 cluster once with UTF8 encoding
 * (default SQL_ASCII breaks Chinese full-text search) and securely wipe temp pwfile.
 */
export async function initEmbeddedPgCluster(opts: {
  pgNative: string;
  pgDataDir: string;
  pgPassFile: string;
  password: string;
  runCmd: EmbeddedRunFile;
}): Promise<{ ok: boolean; error?: string }> {
  const initdb = join(opts.pgNative, "bin", INITDB_BIN);
  const pgEnv = buildPgExecEnv(opts.pgNative);

  // Clear any incomplete leftover files from an earlier failed initdb so retry succeeds cleanly
  if (existsSync(opts.pgDataDir)) {
    rmSync(opts.pgDataDir, { recursive: true, force: true });
  }
  mkdirSync(opts.pgDataDir, { recursive: true, mode: 0o700 });
  writeFileSync(opts.pgPassFile, `${opts.password}\n`, { mode: 0o600 });

  let initRes: { code: number; out: string };
  try {
    initRes = await opts.runCmd(
      initdb,
      [
        "-D",
        opts.pgDataDir,
        "-U",
        "postgres",
        "--auth=scram-sha-256",
        `--pwfile=${opts.pgPassFile}`,
        "--encoding=UTF8",
        "--locale=C",
      ],
      pgEnv,
    );
  } finally {
    try {
      writeFileSync(opts.pgPassFile, "");
    } catch (err) {
      logDesktopDiagIfUnexpected("embedded.pgpass_wipe", err);
    }
    rmSync(opts.pgPassFile, { force: true });
  }

  if (initRes.code !== 0) {
    return { ok: false, error: `内置数据库初始化失败：\n${initRes.out.slice(-400)}` };
  }
  return { ok: true };
}

export async function startEmbeddedPgInstance(opts: {
  pgNative: string;
  pgDataDir: string;
  pgPort: number;
  pgLog: string;
  runCmd: EmbeddedRunFile;
}): Promise<{ ok: boolean; error?: string }> {
  const pgCtl = join(opts.pgNative, "bin", PG_CTL_BIN);
  const pgEnv = buildPgExecEnv(opts.pgNative);
  cleanupStalePostmasterPid(opts.pgDataDir);
  rotateLogIfNeeded(opts.pgLog, PG_LOG_MAX_BYTES);
  const up = await opts.runCmd(
    pgCtl,
    [
      "-D",
      opts.pgDataDir,
      "-o",
      `-p ${opts.pgPort} -h 127.0.0.1 -c client_encoding=UTF8 -c shared_buffers=128MB -c work_mem=8MB -c wal_buffers=8MB -c checkpoint_timeout=15min -c checkpoint_completion_target=0.9 -c max_connections=50`,
      "-w",
      "-l",
      opts.pgLog,
      "start",
    ],
    pgEnv,
  );
  if (up.code !== 0) {
    return { ok: false, error: `内置数据库启动失败：\n${up.out.slice(-400)}` };
  }
  return { ok: true };
}

export async function stopEmbeddedPgInstance(
  pgNative: string,
  pgDataDir: string,
  runCmd: EmbeddedRunFile,
): Promise<void> {
  if (!isPgClusterInitialized(pgDataDir)) return;
  const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
  await runCmd(
    pgCtl,
    ["-D", pgDataDir, "-m", "fast", "-w", "-t", "6", "stop"],
    buildPgExecEnv(pgNative),
    8_000,
  ).catch(() => {});
}
