// Zero-Docker embedded Memento stack for the single-installer desktop app (docs/ts-server-migration.md P7).
// Runs:
//   1) Embedded PostgreSQL 16 (+ pre-installed pgvector) with UTF8 encoding
//   2) Bundled Next.js standalone web UI (apps/web/server.js) on a local internal port
//   3) Bundled @memento/server on http://127.0.0.1:8770 proxying non-API routes to the local Next.js server
// All persistent data lives under ~/.memento/server-data/ (pg/, storage/, backups/, .env).
// Also provides bidirectional account data migration (standalone <-> cloud/enterprise server) with local backup.
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  API_STARTUP_TIMEOUT_MS,
  DEFAULT_EMBEDDED_PG_PORT,
  DEFAULT_EMBEDDED_PORT,
  DEFAULT_MAX_RESTART_ATTEMPTS,
  DEFAULT_PG_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_RESTART_BASE_DELAY_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  MAX_PORT_BIND_RETRIES,
  MAX_RESTART_BACKOFF_MS,
  RESTART_STABLE_UPTIME_MS,
  WEB_STARTUP_TIMEOUT_MS,
} from "./embedded-server/constants";
import {
  buildEmbeddedEnv,
  installBundledPgvector,
  locateEmbeddedPgNative,
  locateEmbeddedWebDir,
  parseEmbeddedEnv,
  readEmbeddedEnvFile,
  withMaxOldSpaceSize,
  writeEmbeddedEnvFile,
} from "./embedded-server/env-and-bundle";
import {
  embeddedReadinessPollDelayMs,
  isAddressInUseError,
  isPortFree,
  probeServerHealth,
  probeServerReady,
  probeWebReady,
  resolveEmbeddedPorts,
} from "./embedded-server/network-probes";
import {
  initEmbeddedPgCluster,
  isEmbeddedPgRunning,
  isPgClusterInitialized,
  startEmbeddedPgInstance,
  stopEmbeddedPgInstance,
} from "./embedded-server/pg-lifecycle";
import {
  defaultSpawnServer,
  runFile,
  stopManagedChildren,
  terminateManagedChild,
} from "./embedded-server/process-runtime";
import type {
  EmbeddedChildRole,
  EmbeddedHealthSnapshot,
  EmbeddedHealthState,
  EmbeddedRunFile,
  EmbeddedServerConfig,
  EmbeddedStartResult,
  EmbeddedStatus,
  ManagedChildRecord,
  ManagedChildSpec,
} from "./embedded-server/types";

export {
  EMBEDDED_CHILD_MAX_OLD_SPACE_MB,
  MAX_BACKUP_KEEP,
  PG_LOG_MAX_BYTES,
} from "./embedded-server/constants";
export {
  buildEmbeddedEnv,
  hasPgvectorInstalled,
  installBundledPgvector,
  locateEmbeddedPgNative,
  locateEmbeddedWebDir,
  withMaxOldSpaceSize,
} from "./embedded-server/env-and-bundle";
export { migrateServerData, pruneOldBackups } from "./embedded-server/migration";
export {
  embeddedReadinessPollDelayMs,
  isAddressInUseError,
  isPortFree,
  pickFreePort,
} from "./embedded-server/network-probes";
export {
  buildPgExecEnv,
  cleanupStalePostmasterPid,
  rotateLogIfNeeded,
} from "./embedded-server/pg-lifecycle";
export { isPidAlive } from "./embedded-server/process-runtime";
export type {
  EmbeddedChildRole,
  EmbeddedHealthSnapshot,
  EmbeddedHealthState,
  EmbeddedProcessHandle,
  EmbeddedRunFile,
  EmbeddedServerConfig,
  EmbeddedSpawner,
  EmbeddedStartResult,
  EmbeddedStatus,
  MigrationOptions,
  MigrationResult,
} from "./embedded-server/types";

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
  private pgPort = DEFAULT_EMBEDDED_PG_PORT;
  private pgDataDir: string;
  private starting: Promise<EmbeddedStartResult> | null = null;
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
  private crashedRole: EmbeddedChildRole | null = null;
  private restartExhausted = false;
  private healthUpdatedAt = Date.now();

  constructor(private readonly opts: EmbeddedServerConfig) {
    this.dataDir = opts.dataDir ?? join(homedir(), ".memento", "server-data");
    this.port = opts.port ?? DEFAULT_EMBEDDED_PORT;
    this.requireWeb = opts.requireWeb ?? true;
    this.runCmd = opts.runFileFn ?? runFile;
    this.restartBaseDelayMs = opts.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS;
    this.maxRestartAttempts = opts.maxRestartAttempts ?? DEFAULT_MAX_RESTART_ATTEMPTS;
    this.pgHealthCheckIntervalMs = opts.pgHealthCheckIntervalMs ?? DEFAULT_PG_HEALTH_CHECK_INTERVAL_MS;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.pgDataDir = join(this.dataDir, "pg");
  }

  private setHealth(
    state: EmbeddedHealthState,
    patch: { lastError?: string | null; crashedRole?: EmbeddedChildRole | null; restartExhausted?: boolean } = {},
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
  async recover(progress: (line: string) => void = () => {}): Promise<EmbeddedStartResult> {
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
    const env = readEmbeddedEnvFile(this.envPath());
    return (env.get("MEMENTO_PUBLIC_URL") || `http://127.0.0.1:${this.port}`).replace(/\/+$/, "");
  }

  /** Local collector token persisted in the embedded server `.env` (for owner token-exchange during migrations). */
  collectorToken(): string | null {
    const token = readEmbeddedEnvFile(this.envPath()).get("MEMENTO_COLLECTOR_TOKEN")?.trim();
    return token || null;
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
    return probeServerHealth(url);
  }

  /**
   * Readiness probe targeting `/health/ready` (honoring 503 `draining` / `not_ready`),
   * falling back to `/health` ONLY when `/health/ready` returns 404 for older server builds.
   */
  async readyCheck(url = this.url()): Promise<boolean> {
    return probeServerReady(url, (targetUrl) => this.healthy(targetUrl));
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

  start(progress: (line: string) => void = () => {}): Promise<EmbeddedStartResult> {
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
    if (!pgNative || !isPgClusterInitialized(this.pgDataDir)) return;

    this.pgWatchdogInFlight = true;
    try {
      const alive = await isEmbeddedPgRunning(pgNative, this.pgDataDir, this.runCmd);
      if (alive || this.stopping || !this.ready) return;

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
        await terminateManagedChild(this.proc, Math.min(2000, this.stopTimeoutMs));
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

  private async stopChildrenGracefully(timeoutMs = this.stopTimeoutMs): Promise<void> {
    const apiRec = this.proc;
    const webRec = this.webProc;
    this.proc = null;
    this.webProc = null;
    await stopManagedChildren([apiRec, webRec], timeoutMs);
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
      if (uptimeMs >= RESTART_STABLE_UPTIME_MS) {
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

      const delay = Math.min(MAX_RESTART_BACKOFF_MS, this.restartBaseDelayMs * 2 ** attempts);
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
    return startEmbeddedPgInstance({
      pgNative,
      pgDataDir: this.pgDataDir,
      pgPort,
      pgLog,
      runCmd: this.runCmd,
    });
  }

  /**
   * Verify embedded PostgreSQL is still alive before restarting a crashed `api` child;
   * if PostgreSQL stopped unexpectedly, clean any stale `postmaster.pid` and restart it cleanly
   * with explicit UTF8 and cleared Windows AutoRun before bringing `api` back up.
   */
  private async ensureEmbeddedPgRunning(onLog: (line: string) => void): Promise<boolean> {
    if (this.stopping) return false;
    const pgNative = this.pgNative ?? locateEmbeddedPgNative(this.opts.bundleDir);
    if (!pgNative || !isPgClusterInitialized(this.pgDataDir)) {
      return false;
    }
    if (await isEmbeddedPgRunning(pgNative, this.pgDataDir, this.runCmd)) return true;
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

  private async doStart(progress: (line: string) => void): Promise<EmbeddedStartResult> {
    const existingPre = readEmbeddedEnvFile(this.envPath());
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

    const pgLog = join(this.dataDir, "pg.log");
    const pgPassFile = join(this.dataDir, ".pgpass.tmp");
    const excludedPgPorts = new Set<number>();
    const excludedHttpPorts = new Set<number>();
    const excludedWebPorts = new Set<number>();

    for (let attempt = 1; attempt <= MAX_PORT_BIND_RETRIES; attempt++) {
      const existing = existsSync(this.envPath()) ? readEmbeddedEnvFile(this.envPath()) : existingPre;
      const pgClusterExists = isPgClusterInitialized(this.pgDataDir);
      const pgAlreadyRunning = pgClusterExists && (await isEmbeddedPgRunning(pgNative, this.pgDataDir, this.runCmd));

      const { pgPort, httpPort, webPort } = await resolveEmbeddedPorts({
        attempt,
        preferredPort,
        existing,
        pgAlreadyRunning,
        hasWebDir: Boolean(webDir),
        excludedPgPorts,
        excludedHttpPorts,
        excludedWebPorts,
      });
      this.pgPort = pgPort;

      const envText = buildEmbeddedEnv({ port: httpPort, preferredPort, pgPort, webPort, dataDir: this.dataDir, existing });
      writeEmbeddedEnvFile(this.envPath(), envText);
      const envMap = parseEmbeddedEnv(envText);

      // 1) Initialize embedded PG16 cluster once with UTF8 (default SQL_ASCII breaks Chinese FTS)
      if (!pgClusterExists) {
        progress("初始化本机内置数据库（PostgreSQL 16 · UTF8）…");
        const initRes = await initEmbeddedPgCluster({
          pgNative,
          pgDataDir: this.pgDataDir,
          pgPassFile,
          password: envMap.get("POSTGRES_PASSWORD") || "memento",
          runCmd: this.runCmd,
        });
        if (!initRes.ok) {
          const err = initRes.error || "内置数据库初始化失败";
          this.setHealth("crashed", { lastError: err, crashedRole: "pg", restartExhausted: false });
          return { ok: false, error: err };
        }
      }

      // 2) Launch Next.js standalone Web UI in parallel with embedded PostgreSQL startup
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
        const webDeadline = Date.now() + WEB_STARTUP_TIMEOUT_MS;
        for (let i = 0; ; i++) {
          if (webExitedEarly || startupAborted || this.stopping) return false;
          if (await probeWebReady(webBase)) return true;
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
        const apiDeadline = Date.now() + API_STARTUP_TIMEOUT_MS;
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
    if (pgNative) {
      await stopEmbeddedPgInstance(pgNative, this.pgDataDir, this.runCmd);
    }
    this.setHealth("stopped", { lastError: null, crashedRole: null, restartExhausted: false });
    return { ok: true };
  }
}
