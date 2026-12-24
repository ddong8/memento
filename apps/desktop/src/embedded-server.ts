// Zero-Docker embedded Memento stack for the single-installer desktop app (docs/ts-server-migration.md P7).
// Runs:
//   1) Embedded PostgreSQL 16 (+ pre-installed pgvector) with UTF8 encoding
//   2) Bundled Next.js standalone web UI (apps/web/server.js) on a local internal port
//   3) Bundled @memento/server on http://127.0.0.1:8770 proxying non-API routes to the local Next.js server
// All persistent data lives under ~/.memento/server-data/ (pg/, storage/, backups/, .env).
// Also provides bidirectional account data migration (standalone <-> cloud/enterprise server) with local backup.
import { extractApiErrorMessage } from "@memento/core";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openAsBlob,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";

import { logDesktopDiagIfUnexpected } from "./diag-log";
import { parseEnv } from "./local-server";

export type EmbeddedSpawner = (
  entry: string,
  env: NodeJS.ProcessEnv,
  onLog: (line: string) => void,
  cwd?: string,
) => EmbeddedProcessHandle;

export type EmbeddedRunFile = (
  bin: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<{ code: number; out: string }>;

export type EmbeddedHealthState = "stopped" | "starting" | "running" | "degraded" | "crashed";

export interface EmbeddedHealthSnapshot {
  state: EmbeddedHealthState;
  lastError: string | null;
  crashedRole: "pg" | "web" | "api" | null;
  restartExhausted: boolean;
  pgRestartAttempts: number;
  webRestartAttempts: number;
  apiRestartAttempts: number;
  updatedAt: number;
}

export interface EmbeddedServerConfig {
  /** Directory containing server/main.mjs, web/apps/web/server.js, embedded-pg/native/ */
  bundleDir: string;
  /** Persistent user data directory (default ~/.memento/server-data) */
  dataDir?: string;
  /** Local HTTP port for the unified single-origin server (default 8770) */
  port?: number;
  /** Require bundled Next.js standalone web UI to mark embedded mode available (default true) */
  requireWeb?: boolean;
  /** Optional custom spawner (e.g., Electron utilityProcess.fork) */
  spawnServer?: EmbeddedSpawner;
  /** Optional command runner override (for tests) */
  runFileFn?: EmbeddedRunFile;
  /** Base backoff delay (ms) before auto-restarting a crashed web/api child (default 1500) */
  restartBaseDelayMs?: number;
  /** Max consecutive crash-restart attempts within a 60s window (default 5) */
  maxRestartAttempts?: number;
  /** Interval (ms) for independent embedded PostgreSQL liveness watchdog (default 30000; 0 disables) */
  pgHealthCheckIntervalMs?: number;
  /** Max time (ms) to wait for web/api children to exit gracefully before stopping PG (default 4000) */
  stopTimeoutMs?: number;
  /** Optional health state change callback for UI/tray alerting */
  onHealthChange?: (health: EmbeddedHealthSnapshot) => void;
}

export interface EmbeddedProcessHandle {
  kill: () => void;
  forceKill?: () => void;
  onExit: (cb: (code: number | null) => void) => void;
}

export interface EmbeddedStatus {
  available: boolean;
  hasEmbeddedPg: boolean;
  hasEmbeddedWeb: boolean;
  hasExternalPg: boolean;
  installed: boolean;
  running: boolean;
  url: string;
  dataDir: string;
  healthState?: EmbeddedHealthState;
  lastError?: string | null;
  restartExhausted?: boolean;
}

export interface MigrationOptions {
  fromUrl: string;
  fromToken: string;
  toUrl: string;
  toToken: string;
  backupDir?: string;
  onProgress?: (line: string) => void;
}

export interface MigrationResult {
  ok: boolean;
  backupPath?: string;
  counts?: Record<string, number>;
  warnings?: string[];
  error?: string;
}

const PG_CTL_BIN = process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl";
const INITDB_BIN = process.platform === "win32" ? "initdb.exe" : "initdb";
export const PG_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_BACKUP_KEEP = 5;
export const EMBEDDED_CHILD_MAX_OLD_SPACE_MB = 512;

/** Short-step backoff for embedded web/api startup readiness polling: 50ms -> 100ms -> 200ms. */
export function embeddedReadinessPollDelayMs(attempt: number): number {
  if (attempt <= 0) return 50;
  if (attempt === 1) return 100;
  return 200;
}

/**
 * Append `--max-old-space-size=<maxMb>` to `NODE_OPTIONS` without clobbering existing flags
 * or overriding a caller-configured `--max-old-space-size` / `--max_old_space_size` setting.
 */
export function withMaxOldSpaceSize(
  existingNodeOptions: string | undefined,
  maxMb: number = EMBEDDED_CHILD_MAX_OLD_SPACE_MB,
): string {
  const trimmed = (existingNodeOptions ?? "").trim();
  if (/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s|$)/i.test(trimmed)) {
    return trimmed;
  }
  const flag = `--max-old-space-size=${maxMb}`;
  return trimmed ? `${trimmed} ${flag}` : flag;
}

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
 * Run a short-lived native command (initdb / pg_ctl) without waiting on inherited stdio pipes.
 * On Windows, `pg_ctl.exe -w start` spawns background `postgres.exe` inheriting stdout/stderr;
 * Node's `execFile` waits for pipe EOF ('close') and would hang until timeout even though pg_ctl
 * already exited 0. Resolving shortly after 'exit' and destroying the pipes avoids the hang.
 */
function runFile(bin: string, args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 60_000): Promise<{ code: number; out: string }> {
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
      if (out.length < 8 * 1024 * 1024) out += buf.toString("utf8");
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

/** Keep only the newest `keep` migration backup ZIP files inside backupDir and delete older ones. */
export function pruneOldBackups(backupDir: string, keep = MAX_BACKUP_KEEP): string[] {
  const removed: string[] = [];
  if (!existsSync(backupDir)) return removed;
  try {
    const files = readdirSync(backupDir)
      .filter((name) => /^migrate-.*\.zip$/i.test(name))
      .map((name) => {
        const full = join(backupDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch (err) {
          logDesktopDiagIfUnexpected("embedded.backup_stat", err);
        }
        return { name, full, mtimeMs };
      })
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));

    for (const item of files.slice(Math.max(0, keep))) {
      try {
        rmSync(item.full, { force: true });
        removed.push(item.full);
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.backup_prune_rm", err);
      }
    }
  } catch (err) {
    logDesktopDiagIfUnexpected("embedded.backup_prune_dir", err);
  }
  return removed;
}

export function isPortFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

export function isAddressInUseError(output: string): boolean {
  return /\bEADDRINUSE\b|address already in use|could not bind|port\s+\d+.*already in use|bind\(\)\s+failed/i.test(output);
}

export async function pickFreePort(preferred: number, excludePorts?: ReadonlySet<number>): Promise<number> {
  const tryPort = (port: number) =>
    new Promise<number | null>((resolve) => {
      const srv = createServer();
      srv.once("error", () => resolve(null));
      srv.listen(port, "127.0.0.1", () => {
        const addr = srv.address();
        const chosen = typeof addr === "object" && addr ? addr.port : port;
        srv.close(() => resolve(chosen));
      });
    });

  if (preferred > 0 && !excludePorts?.has(preferred)) {
    const chosenPreferred = await tryPort(preferred);
    if (chosenPreferred !== null && !excludePorts?.has(chosenPreferred)) {
      return chosenPreferred;
    }
  }
  for (let i = 0; i < 12; i++) {
    const ephemeral = await tryPort(0);
    if (ephemeral !== null && !excludePorts?.has(ephemeral)) {
      return ephemeral;
    }
  }
  return (await tryPort(0)) ?? preferred;
}

/** Generate persistent per-machine secrets and standalone server environment (0600, never leaves the machine). */
export function buildEmbeddedEnv(opts: {
  port: number;
  preferredPort?: number;
  pgPort: number;
  webPort?: number;
  dataDir: string;
  existing?: Map<string, string>;
  rand?: (n: number) => string;
}): string {
  const rand = opts.rand ?? ((n) => randomBytes(n).toString("hex"));
  const prev = opts.existing ?? new Map<string, string>();
  const pgPass = prev.get("POSTGRES_PASSWORD") || rand(24);
  const preferredPort = opts.preferredPort ?? (Number(prev.get("MEMENTO_PREFERRED_PORT")) || opts.port);
  const entries: [string, string][] = [
    ["POSTGRES_PASSWORD", pgPass],
    ["MEMENTO_DATABASE_URL", `postgres://postgres:${pgPass}@127.0.0.1:${opts.pgPort}/postgres`],
    // Use "none" rather than "" because Electron utilityProcess.fork strips empty-string env vars
    ["MEMENTO_REDIS_URL", "none"],
    // Standalone desktop mode has no bundled Docker embedding container; avoid per-minute timeouts to host.docker.internal:8002
    ["MEMENTO_EMBEDDING_SERVER_URL", prev.get("MEMENTO_EMBEDDING_SERVER_URL") || "none"],
    ["MEMENTO_STORAGE_DIR", join(opts.dataDir, "storage")],
    ["MEMENTO_SECRET_KEY", prev.get("MEMENTO_SECRET_KEY") || rand(32)],
    ["MEMENTO_COLLECTOR_TOKEN", prev.get("MEMENTO_COLLECTOR_TOKEN") || rand(32)],
    ["MEMENTO_DATA_KEY", prev.get("MEMENTO_DATA_KEY") || rand(32)],
    ["MEMENTO_HOST", "127.0.0.1"],
    ["MEMENTO_PORT", String(opts.port)],
    ["MEMENTO_PREFERRED_PORT", String(preferredPort)],
    ["MEMENTO_PUBLIC_URL", `http://127.0.0.1:${opts.port}`],
    [
      "MEMENTO_CORS_ALLOW_ORIGIN_REGEX",
      "^https?://(localhost|127\\.0\\.0\\.1|192\\.168\\.\\d+\\.\\d+|10\\.\\d+\\.\\d+\\.\\d+|172\\.(1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+|[a-z0-9-]+\\.local)(:\\d+)?$|^https://([a-z0-9.-]+\\.ts\\.net|mem\\.ihasy\\.com)$",
    ],
    ["MEMENTO_REGISTRATION_MODE", prev.get("MEMENTO_REGISTRATION_MODE") || "closed"],
    ["MEMENTO_ENABLE_SCHEDULER", "true"],
    ["MEMENTO_REMOTE_EXEC", "1"],
    ["MEMENTO_EMBEDDED_PG_PORT", String(opts.pgPort)],
  ];
  if (opts.webPort) {
    entries.push(["MEMENTO_WEB_UPSTREAM", `http://127.0.0.1:${opts.webPort}`]);
  }
  return entries.map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
}

/** Locate bundled native Postgres directory (embedded/embedded-pg/native or node_modules/@embedded-postgres/<plat>/native). */
export function locateEmbeddedPgNative(bundleDir: string): string | null {
  const plat = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  const candidates = [
    join(bundleDir, "embedded-pg", "native"),
    join(bundleDir, "node_modules", `@embedded-postgres/${plat}`, "native"),
    join(bundleDir, "..", "node_modules", `@embedded-postgres/${plat}`, "native"),
    join(bundleDir, "..", "..", "node_modules", `@embedded-postgres/${plat}`, "native"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "bin", PG_CTL_BIN))) return dir;
  }
  return null;
}

/** Locate bundled Next.js standalone server root (contains apps/web/server.js). */
export function locateEmbeddedWebDir(bundleDir: string): string | null {
  const candidates = [join(bundleDir, "web"), join(bundleDir, "..", "web")];
  for (const dir of candidates) {
    if (existsSync(join(dir, "apps", "web", "server.js"))) return dir;
  }
  return null;
}

/** Check whether pgvector extension SQL is already pre-installed in the native Postgres tree. */
export function hasPgvectorInstalled(pgNativeDir: string): boolean {
  return (
    existsSync(join(pgNativeDir, "share", "postgresql", "extension", "vector.control")) ||
    existsSync(join(pgNativeDir, "share", "extension", "vector.control"))
  );
}

/** Copy prebuilt pgvector library & extension SQL into the embedded Postgres native tree when not already installed. */
export function installBundledPgvector(bundleDir: string, pgNativeDir: string): boolean {
  if (hasPgvectorInstalled(pgNativeDir)) return true;
  const plat = `${process.platform}-${process.arch}`;
  const srcCandidates = [join(bundleDir, "pgvector"), join(bundleDir, "pgvector", plat)];
  const src = srcCandidates.find((d) => existsSync(join(d, "lib")) && existsSync(join(d, "extension")));
  if (!src) return false;
  const pkglib = existsSync(join(pgNativeDir, "lib", "postgresql")) ? join(pgNativeDir, "lib", "postgresql") : join(pgNativeDir, "lib");
  const extDir = existsSync(join(pgNativeDir, "share", "postgresql", "extension"))
    ? join(pgNativeDir, "share", "postgresql", "extension")
    : join(pgNativeDir, "share", "extension");
  try {
    for (const f of readdirSync(join(src, "lib"))) {
      const dst = join(pkglib, f);
      if (!existsSync(dst)) cpSync(join(src, "lib", f), dst);
    }
    for (const f of readdirSync(join(src, "extension"))) {
      const dst = join(extDir, f);
      if (!existsSync(dst)) cpSync(join(src, "extension", f), dst);
    }
    return true;
  } catch {
    return false;
  }
}

function defaultSpawnServer(entry: string, env: NodeJS.ProcessEnv, onLog: (line: string) => void, cwd?: string): EmbeddedProcessHandle {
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

interface ManagedChildSpec {
  role: "web" | "api";
  entry: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  onLog: (line: string) => void;
}

interface ManagedChildRecord {
  handle: EmbeddedProcessHandle;
  exited: boolean;
  exitPromise: Promise<void>;
  intentionalStop?: boolean;
}

const MAX_PORT_BIND_RETRIES = 3;
const DEFAULT_PG_HEALTH_CHECK_INTERVAL_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 4_000;

export class EmbeddedServer {
  readonly dataDir: string;
  readonly port: number;
  private readonly requireWeb: boolean;
  private readonly runCmd: EmbeddedRunFile;
  private readonly restartBaseDelayMs: number;
  private readonly maxRestartAttempts: number;
  private readonly pgHealthCheckIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private proc: ManagedChildRecord | null = null;
  private webProc: ManagedChildRecord | null = null;
  private lastApiSpec: ManagedChildSpec | null = null;
  private pgNative: string | null = null;
  private pgPort = 54329;
  private pgDataDir: string;
  private starting: Promise<{ ok: boolean; url?: string; error?: string }> | null = null;
  private stopping = false;
  private ready = false;
  private startedInSession = false;
  private webRestartTimer: NodeJS.Timeout | null = null;
  private apiRestartTimer: NodeJS.Timeout | null = null;
  private pgWatchdogTimer: NodeJS.Timeout | null = null;
  private pgWatchdogInFlight = false;
  private pgRestartAttempts = 0;
  private webRestartAttempts = 0;
  private apiRestartAttempts = 0;
  private webStartedAt = 0;
  private apiStartedAt = 0;
  private healthState: EmbeddedHealthState = "stopped";
  private lastError: string | null = null;
  private crashedRole: "pg" | "web" | "api" | null = null;
  private restartExhausted = false;
  private healthUpdatedAt = Date.now();

  constructor(private readonly opts: EmbeddedServerConfig) {
    this.dataDir = opts.dataDir ?? join(homedir(), ".memento", "server-data");
    this.port = opts.port ?? 8770;
    this.requireWeb = opts.requireWeb ?? true;
    this.runCmd = opts.runFileFn ?? runFile;
    this.restartBaseDelayMs = opts.restartBaseDelayMs ?? 1500;
    this.maxRestartAttempts = opts.maxRestartAttempts ?? 5;
    this.pgHealthCheckIntervalMs = opts.pgHealthCheckIntervalMs ?? DEFAULT_PG_HEALTH_CHECK_INTERVAL_MS;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.pgDataDir = join(this.dataDir, "pg");
  }

  private setHealth(
    state: EmbeddedHealthState,
    patch: { lastError?: string | null; crashedRole?: "pg" | "web" | "api" | null; restartExhausted?: boolean } = {},
  ): void {
    this.healthState = state;
    if ("lastError" in patch) this.lastError = patch.lastError ?? null;
    if ("crashedRole" in patch) this.crashedRole = patch.crashedRole ?? null;
    if ("restartExhausted" in patch) this.restartExhausted = Boolean(patch.restartExhausted);
    this.healthUpdatedAt = Date.now();
    this.opts.onHealthChange?.(this.getHealth());
  }

  /** Structured supervisor health snapshot (exposes degraded/crashed state and restart exhaustion clearly). */
  getHealth(): EmbeddedHealthSnapshot {
    return {
      state: this.healthState,
      lastError: this.lastError,
      crashedRole: this.crashedRole,
      restartExhausted: this.restartExhausted,
      pgRestartAttempts: this.pgRestartAttempts,
      webRestartAttempts: this.webRestartAttempts,
      apiRestartAttempts: this.apiRestartAttempts,
      updatedAt: this.healthUpdatedAt,
    };
  }

  /**
   * Explicitly recover from a crashed / restart-exhausted state by resetting retry counters,
   * stopping any lingering child processes cleanly, and booting the stack fresh.
   */
  async recover(progress: (line: string) => void = () => {}): Promise<{ ok: boolean; url?: string; error?: string }> {
    progress("[supervisor] 正在重置异常状态并恢复本机内置服务…");
    await this.stop().catch(() => {});
    this.pgRestartAttempts = 0;
    this.webRestartAttempts = 0;
    this.apiRestartAttempts = 0;
    this.setHealth("stopped", { lastError: null, crashedRole: null, restartExhausted: false });
    return this.start(progress);
  }

  private envPath(): string {
    return join(this.dataDir, ".env");
  }

  private serverEntry(): string {
    return join(this.opts.bundleDir, "server", "main.mjs");
  }

  url(): string {
    try {
      const env = parseEnv(readFileSync(this.envPath(), "utf8"));
      return (env.get("MEMENTO_PUBLIC_URL") || `http://127.0.0.1:${this.port}`).replace(/\/+$/, "");
    } catch {
      return `http://127.0.0.1:${this.port}`;
    }
  }

  /** Local collector token persisted in the embedded server `.env` (for owner token-exchange during migrations). */
  collectorToken(): string | null {
    try {
      const token = parseEnv(readFileSync(this.envPath(), "utf8")).get("MEMENTO_COLLECTOR_TOKEN")?.trim();
      return token || null;
    } catch {
      return null;
    }
  }

  /** True only when the embedded stack was started or is currently running/starting in this desktop session. */
  isActive(): boolean {
    return this.startedInSession || this.ready || Boolean(this.starting || this.proc || this.webProc);
  }

  isAvailable(): boolean {
    const hasEntry = existsSync(this.serverEntry());
    const hasPg = Boolean(locateEmbeddedPgNative(this.opts.bundleDir));
    const hasWeb = Boolean(locateEmbeddedWebDir(this.opts.bundleDir));
    return hasEntry && hasPg && (!this.requireWeb || hasWeb);
  }

  async healthy(url = this.url()): Promise<boolean> {
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) });
      const body = (await res.json().catch(() => null)) as { status?: string } | null;
      return res.ok && body?.status === "ok";
    } catch {
      return false;
    }
  }

  /**
   * Readiness probe targeting `/health/ready` (honoring 503 `draining` / `not_ready`),
   * falling back to `/health` ONLY when `/health/ready` returns 404 for older server builds.
   */
  async readyCheck(url = this.url()): Promise<boolean> {
    try {
      const res = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(2500) });
      if (res.status === 404) {
        return this.healthy(url);
      }
      const body = (await res.json().catch(() => null)) as { status?: string } | null;
      return res.ok && body?.status === "ok";
    } catch {
      return false;
    }
  }

  private async webReady(url: string): Promise<boolean> {
    try {
      const res = await fetch(`${url}/build-id`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(2500) });
      return res.status > 0 && res.status < 500;
    } catch {
      return false;
    }
  }

  async status(): Promise<EmbeddedStatus> {
    const pgNative = locateEmbeddedPgNative(this.opts.bundleDir);
    const webDir = locateEmbeddedWebDir(this.opts.bundleDir);
    const hasEntry = existsSync(this.serverEntry());
    const running = await this.healthy();
    return {
      available: hasEntry && Boolean(pgNative) && (!this.requireWeb || Boolean(webDir)),
      hasEmbeddedPg: Boolean(pgNative),
      hasEmbeddedWeb: Boolean(webDir),
      hasExternalPg: false,
      installed: existsSync(this.envPath()),
      running,
      url: this.url(),
      dataDir: this.dataDir,
      healthState: this.healthState,
      lastError: this.lastError,
      restartExhausted: this.restartExhausted,
    };
  }

  start(progress: (line: string) => void = () => {}): Promise<{ ok: boolean; url?: string; error?: string }> {
    if (!this.starting) {
      this.starting = this.doStart(progress).finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private clearRestartTimers(): void {
    if (this.webRestartTimer) {
      clearTimeout(this.webRestartTimer);
      this.webRestartTimer = null;
    }
    if (this.apiRestartTimer) {
      clearTimeout(this.apiRestartTimer);
      this.apiRestartTimer = null;
    }
  }

  private clearPgWatchdog(): void {
    if (this.pgWatchdogTimer) {
      clearInterval(this.pgWatchdogTimer);
      this.pgWatchdogTimer = null;
    }
  }

  private startPgWatchdog(onLog: (line: string) => void): void {
    this.clearPgWatchdog();
    if (this.pgHealthCheckIntervalMs <= 0) return;
    this.pgWatchdogTimer = setInterval(() => {
      void this.checkPgLiveness(onLog);
    }, this.pgHealthCheckIntervalMs);
    this.pgWatchdogTimer.unref?.();
  }

  /**
   * Independent periodic liveness probe for embedded PostgreSQL.
   * Detects standalone PG crashes even when the Node API process stays alive returning DB errors,
   * restarts PG cleanly, and reconciles the API process if its DB pool cannot recover.
   */
  private async checkPgLiveness(onLog: (line: string) => void): Promise<void> {
    if (this.stopping || !this.ready || this.pgWatchdogInFlight) return;
    const pgNative = this.pgNative ?? locateEmbeddedPgNative(this.opts.bundleDir);
    if (!pgNative || !existsSync(join(this.pgDataDir, "PG_VERSION"))) return;

    this.pgWatchdogInFlight = true;
    try {
      const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
      const st = await this.runCmd(pgCtl, ["-D", this.pgDataDir, "status"], buildPgExecEnv(pgNative));
      if (st.code === 0 || this.stopping || !this.ready) return;

      this.setHealth("degraded", {
        lastError: "内置 PostgreSQL 异常停止，正在自动恢复…",
        crashedRole: "pg",
        restartExhausted: false,
      });
      onLog("[supervisor] 独立巡检检测到内置 PostgreSQL 已停止，正在尝试自动重启…");

      const pgLog = join(this.dataDir, "pg.log");
      const restarted = await this.startEmbeddedPg(pgNative, this.pgPort, pgLog);
      if (this.stopping || !this.ready) return;

      if (!restarted.ok) {
        this.pgRestartAttempts += 1;
        const errText = restarted.error || "内置 PostgreSQL 重启失败";
        onLog(`[supervisor] ${errText}（第 ${this.pgRestartAttempts}/${this.maxRestartAttempts} 次）`);
        if (this.pgRestartAttempts >= this.maxRestartAttempts) {
          this.ready = false;
          this.clearPgWatchdog();
          this.clearRestartTimers();
          this.setHealth("crashed", {
            lastError: `内置 PostgreSQL 连续恢复失败 ${this.pgRestartAttempts} 次，请调用恢复或重启单机服务`,
            crashedRole: "pg",
            restartExhausted: true,
          });
        }
        return;
      }

      this.pgRestartAttempts = 0;
      onLog("[supervisor] 内置 PostgreSQL 已恢复运行");

      // Reconcile the API child if it crashed or fails /health/ready after PostgreSQL went away
      const apiOk = Boolean(this.proc && !this.proc.exited) && (await this.readyCheck(this.url()));
      if (!apiOk && !this.stopping && this.ready && this.lastApiSpec) {
        onLog("[supervisor] PostgreSQL 恢复后正在重建内置服务端连接…");
        if (this.apiRestartTimer) {
          clearTimeout(this.apiRestartTimer);
          this.apiRestartTimer = null;
        }
        if (this.proc) {
          this.proc.intentionalStop = true;
        }
        await this.terminateManagedChild(this.proc, Math.min(2000, this.stopTimeoutMs));
        if (this.apiRestartTimer) {
          clearTimeout(this.apiRestartTimer);
          this.apiRestartTimer = null;
        }
        if (!this.stopping && this.ready) {
          this.proc = null;
          this.spawnManaged(this.lastApiSpec);
        }
      }
      if (!this.stopping && this.ready) {
        this.setHealth("running", { lastError: null, crashedRole: null, restartExhausted: false });
      }
    } finally {
      this.pgWatchdogInFlight = false;
    }
  }

  private async waitForApiReadyAndMarkRunning(record: ManagedChildRecord): Promise<void> {
    const maxAttempts = 30;
    for (let i = 0; i < maxAttempts; i++) {
      if (this.stopping || !this.ready || record.exited || this.proc !== record) return;
      if (await this.readyCheck(this.url())) {
        if (!this.stopping && this.ready && !record.exited && this.proc === record) {
          this.setHealth("running", { lastError: null, crashedRole: null, restartExhausted: false });
        }
        return;
      }
      const waitMs = i < 3 ? 50 : 250;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs);
        t.unref?.();
      });
    }
  }

  private async terminateManagedChild(record: ManagedChildRecord | null, timeoutMs: number): Promise<void> {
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

  private async stopChildrenGracefully(timeoutMs = this.stopTimeoutMs): Promise<void> {
    const apiRec = this.proc;
    const webRec = this.webProc;
    this.proc = null;
    this.webProc = null;
    await Promise.all([
      this.terminateManagedChild(apiRec, timeoutMs),
      this.terminateManagedChild(webRec, timeoutMs),
    ]);
  }

  private spawnManaged(spec: ManagedChildSpec, onUnexpectedStartupExit?: () => void): ManagedChildRecord {
    const spawner = this.opts.spawnServer ?? defaultSpawnServer;
    const handle = spawner(spec.entry, spec.env, spec.onLog, spec.cwd);
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((res) => {
      resolveExit = res;
    });
    const record: ManagedChildRecord = { handle, exited: false, exitPromise };

    const now = Date.now();
    if (spec.role === "web") {
      this.webProc = record;
      this.webStartedAt = now;
    } else {
      this.proc = record;
      this.lastApiSpec = spec;
      this.apiStartedAt = now;
    }

    handle.onExit((code) => {
      record.exited = true;
      resolveExit();
      if (spec.role === "web") {
        if (this.webProc === record) this.webProc = null;
      } else if (this.proc === record) {
        this.proc = null;
      }

      if (this.stopping || record.intentionalStop) return;
      if (!this.ready) {
        onUnexpectedStartupExit?.();
        return;
      }

      const uptimeMs = Date.now() - (spec.role === "web" ? this.webStartedAt : this.apiStartedAt);
      if (uptimeMs >= 60_000) {
        if (spec.role === "web") this.webRestartAttempts = 0;
        else this.apiRestartAttempts = 0;
      }

      const attempts = spec.role === "web" ? this.webRestartAttempts : this.apiRestartAttempts;
      if (attempts >= this.maxRestartAttempts) {
        const msg = `[supervisor] ${spec.role} 连续异常退出 ${attempts} 次，已停止自动重启，请点击恢复或重新启动单机服务`;
        spec.onLog(msg);
        this.ready = false;
        this.clearPgWatchdog();
        this.clearRestartTimers();
        this.setHealth("crashed", {
          lastError: msg,
          crashedRole: spec.role,
          restartExhausted: true,
        });
        return;
      }

      const delay = Math.min(30_000, this.restartBaseDelayMs * 2 ** attempts);
      if (spec.role === "web") this.webRestartAttempts = attempts + 1;
      else this.apiRestartAttempts = attempts + 1;

      this.setHealth("degraded", {
        lastError: `${spec.role} 异常退出（code=${code ?? "?"}），正在自动重启（第 ${attempts + 1}/${this.maxRestartAttempts} 次）`,
        crashedRole: spec.role,
        restartExhausted: false,
      });
      spec.onLog(`[supervisor] ${spec.role} 异常退出（code=${code ?? "?"}），${delay}ms 后自动重启`);
      const timer = setTimeout(() => {
        if (spec.role === "web") this.webRestartTimer = null;
        else this.apiRestartTimer = null;
        if (this.stopping || !this.ready) return;
        if (spec.role === "api") {
          void this.ensureEmbeddedPgRunning(spec.onLog)
            .catch(() => false)
            .then((pgOk) => {
              if (this.stopping || !this.ready) return;
              if (!pgOk) {
                spec.onLog("[supervisor] 内置 PostgreSQL 恢复失败，已中止本次 API 自动重启");
                this.setHealth("degraded", {
                  lastError: "内置 PostgreSQL 恢复失败，已中止自动重启内置服务端",
                  crashedRole: "pg",
                  restartExhausted: false,
                });
                return;
              }
              if (this.proc && !this.proc.exited) return;
              const spawned = this.spawnManaged(spec);
              void this.waitForApiReadyAndMarkRunning(spawned);
            });
          return;
        }
        this.spawnManaged(spec);
        this.setHealth("running", { lastError: null, crashedRole: null, restartExhausted: false });
      }, delay);
      timer.unref?.();
      if (spec.role === "web") this.webRestartTimer = timer;
      else this.apiRestartTimer = timer;
    });

    return record;
  }

  private async startEmbeddedPg(
    pgNative: string,
    pgPort: number,
    pgLog: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
    const pgEnv = buildPgExecEnv(pgNative);
    cleanupStalePostmasterPid(this.pgDataDir);
    rotateLogIfNeeded(pgLog, PG_LOG_MAX_BYTES);
    const up = await this.runCmd(
      pgCtl,
      [
        "-D",
        this.pgDataDir,
        "-o",
        `-p ${pgPort} -h 127.0.0.1 -c client_encoding=UTF8 -c shared_buffers=128MB -c work_mem=8MB -c wal_buffers=8MB -c checkpoint_timeout=15min -c checkpoint_completion_target=0.9 -c max_connections=50`,
        "-w",
        "-l",
        pgLog,
        "start",
      ],
      pgEnv,
    );
    if (up.code !== 0) {
      return { ok: false, error: `内置数据库启动失败：\n${up.out.slice(-400)}` };
    }
    return { ok: true };
  }

  /**
   * Verify embedded PostgreSQL is still alive before restarting a crashed `api` child;
   * if PostgreSQL stopped unexpectedly, clean any stale `postmaster.pid` and restart it cleanly
   * with explicit UTF8 and cleared Windows AutoRun before bringing `api` back up.
   */
  private async ensureEmbeddedPgRunning(onLog: (line: string) => void): Promise<boolean> {
    if (this.stopping) return false;
    const pgNative = this.pgNative ?? locateEmbeddedPgNative(this.opts.bundleDir);
    if (!pgNative || !existsSync(join(this.pgDataDir, "PG_VERSION"))) {
      return false;
    }
    const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
    const pgEnv = buildPgExecEnv(pgNative);
    const st = await this.runCmd(pgCtl, ["-D", this.pgDataDir, "status"], pgEnv);
    if (st.code === 0) return true;
    if (this.stopping) return false;

    onLog("[supervisor] 检测到内置 PostgreSQL 已异常停止，正在清理残留锁文件并自动重启…");
    const pgLog = join(this.dataDir, "pg.log");
    const started = await this.startEmbeddedPg(pgNative, this.pgPort, pgLog);
    if (!started.ok) {
      onLog(`[supervisor] ${started.error || "内置 PostgreSQL 重启失败"}`);
      return false;
    }
    onLog("[supervisor] 内置 PostgreSQL 已恢复运行");
    return true;
  }

  private async doStart(progress: (line: string) => void): Promise<{ ok: boolean; url?: string; error?: string }> {
    const existingPre = existsSync(this.envPath()) ? parseEnv(readFileSync(this.envPath(), "utf8")) : new Map<string, string>();
    const preferredPort = Number(existingPre.get("MEMENTO_PREFERRED_PORT")) || this.port;
    const preferredUrl = `http://127.0.0.1:${preferredPort}`;
    if (!this.restartExhausted && (await this.healthy(preferredUrl))) {
      return { ok: true, url: preferredUrl };
    }
    const currentUrl = this.url();
    if (!this.restartExhausted && currentUrl !== preferredUrl && (await this.healthy(currentUrl))) {
      return { ok: true, url: currentUrl };
    }
    const entry = this.serverEntry();
    if (!existsSync(entry)) {
      return { ok: false, error: `内置服务端文件缺失：${entry}` };
    }
    const pgNative = locateEmbeddedPgNative(this.opts.bundleDir);
    if (!pgNative) {
      return { ok: false, error: "当前安装包未包含内置 PostgreSQL 二进制，可切换 Docker 单机模式或连接外部服务器" };
    }
    const webDir = locateEmbeddedWebDir(this.opts.bundleDir);
    if (this.requireWeb && !webDir) {
      return { ok: false, error: "当前安装包未包含内置 Web 界面，可切换 Docker 单机模式或连接外部服务器" };
    }
    this.stopping = false;
    this.ready = false;
    this.startedInSession = true;
    this.clearRestartTimers();
    this.clearPgWatchdog();
    this.pgRestartAttempts = 0;
    this.webRestartAttempts = 0;
    this.apiRestartAttempts = 0;
    this.setHealth("starting", { lastError: null, crashedRole: null, restartExhausted: false });
    this.pgNative = pgNative;
    installBundledPgvector(this.opts.bundleDir, pgNative);

    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(this.dataDir, "storage"), { recursive: true, mode: 0o700 });

    const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
    const initdb = join(pgNative, "bin", INITDB_BIN);
    const pgEnv = buildPgExecEnv(pgNative);
    const pgLog = join(this.dataDir, "pg.log");
    const pgPassFile = join(this.dataDir, ".pgpass.tmp");

    const excludedPgPorts = new Set<number>();
    const excludedHttpPorts = new Set<number>();
    const excludedWebPorts = new Set<number>();

    for (let attempt = 1; attempt <= MAX_PORT_BIND_RETRIES; attempt++) {
      const existing = existsSync(this.envPath()) ? parseEnv(readFileSync(this.envPath(), "utf8")) : existingPre;
      const pgClusterExists = existsSync(join(this.pgDataDir, "PG_VERSION"));
      const pgAlreadyRunning = pgClusterExists && (await this.runCmd(pgCtl, ["-D", this.pgDataDir, "status"], pgEnv)).code === 0;

      // Resolve reusable ports, excluding any port that lost a TOCTOU race in a prior attempt
      const savedPgPort = Number(existing.get("MEMENTO_EMBEDDED_PG_PORT")) || 0;
      let pgPort: number;
      if (pgAlreadyRunning && savedPgPort > 0) {
        pgPort = savedPgPort;
      } else if (savedPgPort > 0 && !excludedPgPorts.has(savedPgPort) && (await isPortFree(savedPgPort))) {
        pgPort = savedPgPort;
      } else {
        pgPort = await pickFreePort(54329, excludedPgPorts);
      }
      this.pgPort = pgPort;

      // Always prefer reclaiming the stable preferred port (default 8770) first so a transient
      // collision on an earlier run never causes permanent port drift for LAN/mobile pairing.
      let httpPort: number;
      let preferredFree = !excludedHttpPorts.has(preferredPort) && (await isPortFree(preferredPort));
      if (!preferredFree && !excludedHttpPorts.has(preferredPort) && attempt === 1) {
        // Brief retry in case a stale local Memento instance is still releasing the socket
        await new Promise((r) => setTimeout(r, 150));
        preferredFree = await isPortFree(preferredPort);
      }
      if (preferredFree) {
        httpPort = preferredPort;
      } else {
        const savedHttpPort = Number(existing.get("MEMENTO_PORT")) || 0;
        if (
          savedHttpPort > 0 &&
          savedHttpPort !== preferredPort &&
          !excludedHttpPorts.has(savedHttpPort) &&
          (await isPortFree(savedHttpPort))
        ) {
          httpPort = savedHttpPort;
        } else {
          httpPort = await pickFreePort(preferredPort, excludedHttpPorts);
        }
      }
      const webPort = webDir ? await pickFreePort(38770, excludedWebPorts) : undefined;

      const envText = buildEmbeddedEnv({ port: httpPort, preferredPort, pgPort, webPort, dataDir: this.dataDir, existing });
      writeFileSync(this.envPath(), envText, { mode: 0o600 });
      try {
        chmodSync(this.envPath(), 0o600);
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.chmod_env", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
      }
      const envMap = parseEnv(envText);

      // 1) Initialize embedded PG16 cluster once with UTF8 (default SQL_ASCII breaks Chinese FTS)
      if (!pgClusterExists) {
        progress("初始化本机内置数据库（PostgreSQL 16 · UTF8）…");
        // Clear any incomplete leftover files from an earlier failed initdb so retry succeeds cleanly
        if (existsSync(this.pgDataDir)) {
          rmSync(this.pgDataDir, { recursive: true, force: true });
        }
        mkdirSync(this.pgDataDir, { recursive: true, mode: 0o700 });
        writeFileSync(pgPassFile, `${envMap.get("POSTGRES_PASSWORD") || "memento"}\n`, { mode: 0o600 });
        let initRes: { code: number; out: string };
        try {
          initRes = await this.runCmd(
            initdb,
            [
              "-D",
              this.pgDataDir,
              "-U",
              "postgres",
              "--auth=scram-sha-256",
              `--pwfile=${pgPassFile}`,
              "--encoding=UTF8",
              "--locale=C",
            ],
            pgEnv,
          );
        } finally {
          try {
            writeFileSync(pgPassFile, "");
          } catch (err) {
            logDesktopDiagIfUnexpected("embedded.pgpass_wipe", err);
          }
          rmSync(pgPassFile, { force: true });
        }
        if (initRes.code !== 0) {
          const err = `内置数据库初始化失败：\n${initRes.out.slice(-400)}`;
          this.setHealth("crashed", { lastError: err, crashedRole: "pg", restartExhausted: false });
          return { ok: false, error: err };
        }
      }

      // 2) Launch Next.js standalone Web UI in parallel with embedded PostgreSQL startup
      // (Web UI does not depend on PG; overlapping ~0.8-1.5s of cold boot latency).
      // Only @memento/server waits for PG readiness before launching.
      let webExitedEarly = false;
      let apiExitedEarly = false;
      let startupAborted = false;
      let webStartupLog = "";
      let apiStartupLog = "";

      const waitWeb = (async (): Promise<boolean> => {
        if (!webDir || !webPort) return true;
        progress("启动本机 Web 界面…");
        const webEntry = join(webDir, "apps", "web", "server.js");
        const webEnv: NodeJS.ProcessEnv = {
          ...process.env,
          NODE_ENV: "production",
          HOSTNAME: "127.0.0.1",
          PORT: String(webPort),
          NODE_OPTIONS: withMaxOldSpaceSize(process.env.NODE_OPTIONS),
        };
        this.spawnManaged(
          {
            role: "web",
            entry: webEntry,
            env: webEnv,
            cwd: webDir,
            onLog: (line) => {
              if (webStartupLog.length < 8192) webStartupLog += `${line}\n`;
              progress(`[web] ${line}`);
            },
          },
          () => {
            webExitedEarly = true;
          },
        );
        const webBase = `http://127.0.0.1:${webPort}`;
        const webDeadline = Date.now() + 10_000;
        for (let i = 0; ; i++) {
          if (webExitedEarly || startupAborted || this.stopping) return false;
          if (await this.webReady(webBase)) return true;
          if (Date.now() >= webDeadline) return false;
          await new Promise((r) => setTimeout(r, embeddedReadinessPollDelayMs(i)));
        }
      })();

      // Start embedded PostgreSQL via pg_ctl concurrently while Web UI boots
      progress("启动内置数据库…");
      if (!pgAlreadyRunning) {
        const started = await this.startEmbeddedPg(pgNative, pgPort, pgLog);
        if (!started.ok) {
          startupAborted = true;
          await this.stopChildrenGracefully(Math.min(1500, this.stopTimeoutMs));
          await waitWeb.catch(() => false);
          if (attempt < MAX_PORT_BIND_RETRIES && isAddressInUseError(started.error || "")) {
            excludedPgPorts.add(pgPort);
            progress(`[supervisor] 数据库端口 ${pgPort} 被占用，自动换端口重试（${attempt}/${MAX_PORT_BIND_RETRIES}）…`);
            continue;
          }
          const err = started.error || "内置数据库启动失败";
          this.setHealth("crashed", { lastError: err, crashedRole: "pg", restartExhausted: false });
          return { ok: false, error: err };
        }
      }

      // 3) Start @memento/server once PostgreSQL is ready and wait for both Web + API readiness
      const url = `http://127.0.0.1:${httpPort}`;
      const waitApi = (async (): Promise<boolean> => {
        progress("启动 Memento 内置服务端…");
        const procEnv: NodeJS.ProcessEnv = { ...process.env };
        for (const [k, v] of envMap) procEnv[k] = v;
        procEnv.NODE_OPTIONS = withMaxOldSpaceSize(procEnv.NODE_OPTIONS);
        this.spawnManaged(
          {
            role: "api",
            entry,
            env: procEnv,
            cwd: join(this.opts.bundleDir, "server"),
            onLog: (line) => {
              if (apiStartupLog.length < 8192) apiStartupLog += `${line}\n`;
              progress(line);
            },
          },
          () => {
            apiExitedEarly = true;
          },
        );
        const apiDeadline = Date.now() + 30_000;
        for (let i = 0; ; i++) {
          if (apiExitedEarly || this.stopping) return false;
          if (await this.readyCheck(url)) return true;
          if (Date.now() >= apiDeadline) return false;
          await new Promise((r) => setTimeout(r, embeddedReadinessPollDelayMs(i)));
        }
      })();

      const [webOk, apiOk] = await Promise.all([waitWeb, waitApi]);
      if (webOk && apiOk) {
        this.ready = true;
        this.setHealth("running", { lastError: null, crashedRole: null, restartExhausted: false });
        this.startPgWatchdog(progress);
        progress("本机内置服务已就绪");
        return { ok: true, url };
      }

      // Detect port bind TOCTOU collision on web or api and retry automatically with fresh ports
      const webBindConflict =
        !webOk &&
        webPort !== undefined &&
        (isAddressInUseError(webStartupLog) || (webExitedEarly && !(await isPortFree(webPort))));
      const apiBindConflict =
        !apiOk &&
        (isAddressInUseError(apiStartupLog) || (apiExitedEarly && !(await isPortFree(httpPort))));

      if (attempt < MAX_PORT_BIND_RETRIES && (webBindConflict || apiBindConflict)) {
        if (webBindConflict && webPort !== undefined) excludedWebPorts.add(webPort);
        if (apiBindConflict) excludedHttpPorts.add(httpPort);
        progress(`[supervisor] 检测到端口绑定竞争（TOCTOU），正在自动换端口重试（${attempt}/${MAX_PORT_BIND_RETRIES}）…`);
        await this.stopChildrenGracefully(Math.min(1500, this.stopTimeoutMs));
        continue;
      }

      await this.stop();
      if (!webOk) {
        const err = webExitedEarly ? "本机 Web 界面异常退出" : "本机 Web 界面启动超时";
        this.setHealth("crashed", { lastError: err, crashedRole: "web", restartExhausted: false });
        return { ok: false, error: err };
      }
      const err = apiExitedEarly
        ? "内置服务端异常退出，请检查 ~/.memento/server-data/pg.log"
        : "内置服务端启动超时，请检查 ~/.memento/server-data/pg.log";
      this.setHealth("crashed", { lastError: err, crashedRole: "api", restartExhausted: false });
      return { ok: false, error: err };
    }

    const fallbackErr = "本机内置服务多次尝试分配端口失败，请重试";
    this.setHealth("crashed", { lastError: fallbackErr, crashedRole: "api", restartExhausted: false });
    return { ok: false, error: fallbackErr };
  }

  async stop(): Promise<{ ok: boolean; error?: string }> {
    this.stopping = true;
    this.ready = false;
    this.startedInSession = false;
    this.clearRestartTimers();
    this.clearPgWatchdog();

    // Gracefully wait for API & Web children to terminate (with timeout + SIGKILL fallback)
    // before issuing `pg_ctl stop`, avoiding premature DB shutdown during in-flight writes.
    await this.stopChildrenGracefully(this.stopTimeoutMs);

    const pgNative = this.pgNative ?? locateEmbeddedPgNative(this.opts.bundleDir);
    if (pgNative && existsSync(join(this.pgDataDir, "PG_VERSION"))) {
      const pgCtl = join(pgNative, "bin", PG_CTL_BIN);
      await this.runCmd(pgCtl, ["-D", this.pgDataDir, "-m", "fast", "-w", "-t", "6", "stop"], buildPgExecEnv(pgNative), 8_000).catch(() => {});
    }
    this.setHealth("stopped", { lastError: null, crashedRole: null, restartExhausted: false });
    return { ok: true };
  }
}

/**
 * Bidirectional account data migration between any two Memento servers (standalone <-> self-hosted / cloud).
 * Always saves a timestamped local backup ZIP before importing into the target server.
 */
export async function migrateServerData(opts: MigrationOptions): Promise<MigrationResult> {
  const log = opts.onProgress ?? (() => {});
  const fromBase = opts.fromUrl.trim().replace(/\/+$/, "");
  const toBase = opts.toUrl.trim().replace(/\/+$/, "");
  if (!fromBase || !toBase) return { ok: false, error: "缺少源或目标服务器地址" };
  if (!opts.fromToken || !opts.toToken) return { ok: false, error: "需要分别提供源服务器和目标服务器的登录凭据" };

  let tmpPath: string | null = null;
  try {
    log(`正在从 ${fromBase} 导出完整账号数据…`);
    const expRes = await fetch(`${fromBase}/api/data/export?include_full=1`, {
      headers: { Authorization: `Bearer ${opts.fromToken}` },
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!expRes.ok) {
      const txt = await expRes.text().catch(() => "");
      return { ok: false, error: `源服务器导出失败（HTTP ${expRes.status}）：${txt.slice(0, 200)}` };
    }
    if (!expRes.body) {
      return { ok: false, error: "导出的备份包为空" };
    }

    // Stream export directly to a temporary file on disk to avoid buffering 2-3x ZIP size in RAM.
    const backupDir = opts.backupDir ?? join(homedir(), ".memento", "server-data", "backups");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const stagingPath = join(backupDir, `.migrate-${stamp}-${randomBytes(4).toString("hex")}.zip.tmp`);
    tmpPath = stagingPath;
    await pipeline(
      Readable.fromWeb(expRes.body as unknown as NodeWebReadableStream),
      createWriteStream(stagingPath, { mode: 0o600 }),
    );

    const byteLength = statSync(stagingPath).size;
    if (!byteLength) return { ok: false, error: "导出的备份包为空" };

    // Atomically promote temp file to the timestamped local backup and prune older backups beyond 5.
    const backupPath = join(backupDir, `migrate-${stamp}.zip`);
    renameSync(stagingPath, backupPath);
    tmpPath = null;
    try {
      chmodSync(backupPath, 0o600);
    } catch (err) {
      logDesktopDiagIfUnexpected("embedded.migrate_chmod_backup", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
    }
    pruneOldBackups(backupDir, MAX_BACKUP_KEEP);
    log(`已保存本地备份（${(byteLength / 1024 / 1024).toFixed(2)} MB）：${backupPath}`);

    log(`正在向 ${toBase} 导入数据…`);
    // File-backed Blob streams straight from disk without loading the full archive into RAM.
    const fileBlob = await openAsBlob(backupPath, { type: "application/zip" });
    const form = new FormData();
    form.append("file", fileBlob, `migrate-${stamp}.zip`);
    const impRes = await fetch(`${toBase}/api/data/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.toToken}` },
      body: form,
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const impText = await impRes.text();
    let impJson: Record<string, unknown> = {};
    try {
      impJson = JSON.parse(impText) as Record<string, unknown>;
    } catch (parseErr) {
      logDesktopDiagIfUnexpected("embedded.migrate_import_json", parseErr, undefined, { ignoreSyntaxError: true });
    }
    if (!impRes.ok) {
      const detail = extractApiErrorMessage(impJson, impText);
      return {
        ok: false,
        backupPath,
        error: `目标服务器导入失败（HTTP ${impRes.status}）：${detail.slice(0, 240)}`,
      };
    }

    log("数据迁移完成");
    return {
      ok: true,
      backupPath,
      counts: (impJson.counts && typeof impJson.counts === "object" ? (impJson.counts as Record<string, number>) : {}) as Record<string, number>,
      warnings: Array.isArray(impJson.warnings) ? (impJson.warnings as string[]) : [],
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch (err) {
        logDesktopDiagIfUnexpected("embedded.migrate_cleanup_tmp", err);
      }
    }
  }
}
