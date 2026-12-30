import { app, utilityProcess, type UtilityProcess } from "electron";
import { EventEmitter } from "node:events";
import { readFileSync, rmSync, statSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

import { isProcessAlive, localApiFile, mementoDir, pidFile, readLocalApiInfo, runningCollectorPid, type LocalApiInfo } from "@memento/daemon";
import { logDesktopDiagIfUnexpected } from "./diag-log";

/** Where the daemon's lines and the app's daemon decisions go, so a device that went offline can be looked into later. */
export const daemonLogFile = () => join(mementoDir(), "logs", "desktop-daemon.log");
const LOG_FILE_MAX = 2 * 1024 * 1024;
/** A collector writes its loopback-API file right after the pid file; a pid file this old without one is stale. */
const STALE_PID_AFTER_MS = 60_000;
const DEFAULT_EXTERNAL_STOP_TIMEOUT_MS = 8_000;
const DEFAULT_SSE_RECONNECT_BASE_MS = 500;
export const DAEMON_WATCHDOG_FAST_MS = 20_000;
export const DAEMON_WATCHDOG_HEALTHY_MS = 120_000;

const sameServer = (a: string | undefined, b: string | undefined) => {
  const norm = (u: string | undefined) => (u ?? "").trim().replace(/\/+$/, "").replace("://localhost", "://127.0.0.1");
  return norm(a) === norm(b);
};

/** Parses a single SSE frame (`event:` + one or more `data:` lines), tolerating CRLF line endings. */
export function parseDaemonSseFrame(frame: string): { event: string; data: string } | null {
  let event = "";
  const dataLines: string[] = [];
  for (const rawLine of frame.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    if (rawLine.startsWith("event:")) {
      event = rawLine.slice(6).trim();
    } else if (rawLine.startsWith("data:")) {
      const value = rawLine.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (!event || dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

export type DaemonMode = "starting" | "running" | "external" | "stopped" | "no-token" | "crashed";

/** Extract active agent task count from daemon `/status` payloads (`runningTasks` / `activeTasks`). */
export function extractActiveTaskCount(status: unknown): number {
  if (!status || typeof status !== "object") return 0;
  const rec = status as { runningTasks?: unknown; activeTasks?: unknown; active_tasks?: unknown };
  if (Array.isArray(rec.runningTasks)) return rec.runningTasks.length;
  if (typeof rec.runningTasks === "number" && Number.isFinite(rec.runningTasks)) return Math.max(0, Math.floor(rec.runningTasks));
  if (Array.isArray(rec.activeTasks)) return rec.activeTasks.length;
  if (typeof rec.activeTasks === "number" && Number.isFinite(rec.activeTasks)) return Math.max(0, Math.floor(rec.activeTasks));
  if (typeof rec.active_tasks === "number" && Number.isFinite(rec.active_tasks)) return Math.max(0, Math.floor(rec.active_tasks));
  return 0;
}

export interface DaemonHostOptions {
  externalStopTimeoutMs?: number;
  sseReconnectBaseMs?: number;
}

/**
 * Runs the daemon in a utility process and talks to it over its loopback API.
 * If a collector already runs on this machine (a standalone daemon),
 * it attaches instead of starting a second one.
 */
export class DaemonHost extends EventEmitter {
  private child: UtilityProcess | undefined;
  private restarts = 0;
  private stopping = false;
  private events: AbortController | undefined;
  private ensuring = false;
  private startingPromise: Promise<void> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private lastExpectedServerUrl: string | undefined;
  private subscribeGeneration = 0;
  private subscriptionLoopActive = false;
  private subscribedTargetPid: number | undefined;
  private sseConnected = false;
  private pendingLogLines: string[] = [];
  private logFlushTimer: NodeJS.Timeout | null = null;
  private logFlushChain: Promise<void> = Promise.resolve();
  private ensuredLogDir: string | null = null;
  private logWritesSinceRotateCheck = 0;
  private readonly externalStopTimeoutMs: number;
  private readonly sseReconnectBaseMs: number;
  private lastKnownActiveTasks = 0;

  mode: DaemonMode = "stopped";
  private readonly logs: string[] = [];

  constructor(opts: DaemonHostOptions = {}) {
    super();
    this.externalStopTimeoutMs = opts.externalStopTimeoutMs ?? DEFAULT_EXTERNAL_STOP_TIMEOUT_MS;
    this.sseReconnectBaseMs = opts.sseReconnectBaseMs ?? DEFAULT_SSE_RECONNECT_BASE_MS;
  }

  /** True when the managed utility-process daemon is running and its local SSE stream is connected. */
  get isHealthy(): boolean {
    return this.mode === "running" && this.sseConnected && Boolean(this.child);
  }

  private setSseConnected(connected: boolean): void {
    if (this.sseConnected === connected) return;
    this.sseConnected = connected;
    this.emit("health", this.isHealthy);
  }

  private setMode(mode: DaemonMode): void {
    const wasHealthy = this.isHealthy;
    this.mode = mode;
    if (mode === "stopped" || mode === "no-token" || mode === "crashed") {
      this.lastKnownActiveTasks = 0;
      this.sseConnected = false;
    } else if (mode === "starting") {
      this.sseConnected = false;
    }
    this.emit("mode", mode);
    if (wasHealthy !== this.isHealthy) {
      this.emit("health", this.isHealthy);
    }
  }

  /** Marks the daemon as awaiting login and notifies tray/web listeners. */
  setNoToken(): void {
    this.setMode("no-token");
  }

  log(line: string): void {
    console.log(`[daemon] ${line}`);
    this.logs.push(line);
    if (this.logs.length > 300) this.logs.shift();
    this.emit("log", line);
    this.pendingLogLines.push(`${new Date().toISOString()} ${line}\n`);
    if (this.pendingLogLines.length > 1000) {
      this.pendingLogLines.splice(0, this.pendingLogLines.length - 1000);
    }
    this.scheduleLogFlush();
  }

  private scheduleLogFlush(): void {
    if (this.logFlushTimer) return;
    this.logFlushTimer = setTimeout(() => {
      this.logFlushTimer = null;
      void this.flushLogs();
    }, 25);
    this.logFlushTimer.unref?.();
  }

  /** Flush buffered daemon logs asynchronously to disk without blocking the main event loop. */
  flushLogs(): Promise<void> {
    if (this.logFlushTimer) {
      clearTimeout(this.logFlushTimer);
      this.logFlushTimer = null;
    }
    const batch = this.pendingLogLines.splice(0, this.pendingLogLines.length);
    if (batch.length === 0) return this.logFlushChain;
    const payload = batch.join("");
    const file = daemonLogFile();
    const dir = dirname(file);

    this.logFlushChain = this.logFlushChain
      .then(async () => {
        if (this.ensuredLogDir !== dir) {
          await mkdir(dir, { recursive: true });
          this.ensuredLogDir = dir;
        }
        this.logWritesSinceRotateCheck += batch.length;
        if (this.logWritesSinceRotateCheck >= 20) {
          this.logWritesSinceRotateCheck = 0;
          try {
            const st = await stat(file);
            if (st.size > LOG_FILE_MAX) {
              await rename(file, `${file}.1`);
            }
          } catch (err) {
            logDesktopDiagIfUnexpected("daemon.log_rotate", err);
          }
        }
        await appendFile(file, payload);
      })
      .catch(() => {
        /* logging must never break the daemon */
      });
    return this.logFlushChain;
  }

  get recentLogs(): readonly string[] {
    return this.logs;
  }

  /** Packaged, the daemon and its assets live outside the asar archive (see asarUnpack). */
  private unpacked(path: string): string {
    return path.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
  }

  private entry(): string {
    return this.unpacked(join(__dirname, "daemon.mjs"));
  }

  /**
   * How AI tools start the bundled MCP server (this binary run as Node plus mcp.mjs, no token: it reads
   * the device's sign-in). The daemon writes it into their configs (mcp-register.ts), so only from an
   * installed app: not a dev build, a disk image or a macOS translocated copy, whose paths go away.
   */
  private mcpLauncherEnv(): Record<string, string> {
    const exe = process.execPath;
    if (!app.isPackaged || exe.includes("/AppTranslocation/") || exe.startsWith("/Volumes/")) return {};
    return { MEMENTO_MCP_COMMAND: exe, MEMENTO_MCP_ENTRY: this.unpacked(join(__dirname, "mcp.mjs")) };
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  async start(expectedServerUrl?: string): Promise<void> {
    if (expectedServerUrl !== undefined) {
      this.lastExpectedServerUrl = expectedServerUrl;
    }
    this.clearRestartTimer();
    if (this.mode === "starting" || this.child) return;
    if (this.startingPromise) return this.startingPromise;
    this.startingPromise = this.doStart(expectedServerUrl ?? this.lastExpectedServerUrl).finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  private async doStart(expectedServerUrl?: string): Promise<void> {
    if (this.mode === "starting" || this.child) return;
    this.stopping = false;
    try {
      const other = await runningCollectorPid();
      if (other) {
        const info = await readLocalApiInfo();
        if (info && info.pid === other) {
          if (expectedServerUrl) {
            let status = await this.fetchStatus(info);
            if (!status) {
              await new Promise((r) => setTimeout(r, 600));
              status = await this.fetchStatus(info);
            }
            if (!status) {
              this.log(`Existing daemon (pid ${other}) local API is unresponsive: replacing it`);
              await this.stopExternal(other);
              this.spawn();
              return;
            }
            if (status.serverUrl && !sameServer(status.serverUrl, expectedServerUrl)) {
              this.log(`Existing daemon (pid ${other}) talks to ${status.serverUrl}, expected ${expectedServerUrl}: replacing it`);
              await this.stopExternal(other);
              this.spawn();
              return;
            }
          }
          this.setMode("external");
          this.log(`Using the daemon already running (pid ${other})`);
          this.ensureSubscribed(other, undefined);
          return;
        }
        // A pid file left by a daemon that was killed (no exit hook ran), whose pid Windows has since handed to
        // another process: it would keep this device offline for good ("not starting a second one").
        if (this.stalePidFile(other)) {
          this.log(`Removing a stale collector.pid (pid ${other} is not a Memento daemon)`);
          rmSync(pidFile(), { force: true });
        } else {
          this.setMode("external");
          this.log(`Another Memento collector is running (pid ${other}); not starting a second one`);
          return;
        }
      }
      this.spawn();
    } finally {
      await this.flushLogs();
    }
  }

  private async fetchStatus(info: LocalApiInfo): Promise<{ serverUrl?: string; running?: boolean; runningTasks?: unknown } | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${info.port}/status`, {
        headers: { Authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { serverUrl?: string; running?: boolean; runningTasks?: unknown };
      this.lastKnownActiveTasks = extractActiveTaskCount(body);
      return body;
    } catch {
      return null;
    }
  }

  private async stopExternal(knownPid?: number): Promise<void> {
    const pid = knownPid ?? (await runningCollectorPid());
    if (!pid) return;
    try {
      process.kill(pid);
    } catch (err) {
      logDesktopDiagIfUnexpected("daemon.stop_external_term", err, { pid });
    }
    const deadline = Date.now() + this.externalStopTimeoutMs;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isProcessAlive(pid)) {
      this.log(`External daemon (pid ${pid}) did not exit within ${Math.round(this.externalStopTimeoutMs / 1000)}s: sending SIGKILL`);
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        logDesktopDiagIfUnexpected("daemon.stop_external_kill", err, { pid });
      }
      const killDeadline = Date.now() + 2_000;
      while (isProcessAlive(pid) && Date.now() < killDeadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      if (readFileSync(pidFile(), "utf8").trim() === String(pid)) rmSync(pidFile(), { force: true });
    } catch (err) {
      logDesktopDiagIfUnexpected("daemon.stop_external_cleanup_pid", err, { pid });
    }
    const info = await readLocalApiInfo();
    if (info?.pid === pid) rmSync(localApiFile(), { force: true });
  }

  /** Stops whichever daemon is running (our utility process or an attached external collector). */
  async stopAll(): Promise<void> {
    this.clearRestartTimer();
    if (this.child) {
      await this.stop();
      return;
    }
    this.stopping = true;
    this.stopSubscriptionLoop();
    await this.stopExternal();
    this.setMode("stopped");
    await this.flushLogs();
  }

  /** The pid file is older than a minute and no loopback API belongs to that pid. */
  private stalePidFile(pid: number): boolean {
    try {
      if (readFileSync(pidFile(), "utf8").trim() !== String(pid)) return false;
      return Date.now() - statSync(pidFile()).mtimeMs > STALE_PID_AFTER_MS;
    } catch {
      return false;
    }
  }

  /**
   * Called on a timer by the app: signed in, so a daemon should be running against `serverUrl`. Starts one
   * that isn't (stopped, or left without a token by a switch), and restarts one still talking to the server
   * it was on before (the user, 2026-12-03: "从单机版切回服务器版，本机显示设备离线").
   */
  async ensure(serverUrl: string): Promise<void> {
    if (this.ensuring || this.mode === "crashed" || this.startingPromise) return;
    this.ensuring = true;
    this.lastExpectedServerUrl = serverUrl;
    try {
      if (this.mode === "stopped" || this.mode === "no-token") {
        this.log(`Signed in but the daemon is ${this.mode}: starting it`);
        await this.start(serverUrl);
        return;
      }
      let status: { serverUrl?: string; running?: boolean } | null = null;
      try {
        status = (await this.call("GET", "/status")) as { serverUrl?: string; running?: boolean };
      } catch {
        status = null;
      }
      if (!status) {
        if (this.mode === "running") {
          this.setSseConnected(false);
        }
        if (this.mode === "starting") return;
        // Attached to a daemon that has gone away: start our own
        if (this.mode === "external" && !(await runningCollectorPid())) {
          this.log("The daemon this app attached to has exited: starting one");
          await this.start(serverUrl);
        }
        return;
      }
      if (this.mode === "starting") {
        this.setMode("running");
        // Avoid racing with an active subscribeWithRetry loop for the same child.
        this.ensureSubscribed(this.child?.pid, this.child);
      }
      if (status.serverUrl && !sameServer(status.serverUrl, serverUrl)) {
        this.log(`The daemon still talks to ${status.serverUrl}, the app is on ${serverUrl}: restarting it`);
        await this.restart(serverUrl);
      }
    } finally {
      this.ensuring = false;
    }
  }

  /** Stops whichever daemon runs (ours, or one this app attached to) and starts a fresh one. */
  async restart(expectedServerUrl?: string): Promise<void> {
    await this.stopAll();
    await this.start(expectedServerUrl);
  }

  private spawn(): void {
    this.setMode("starting");
    const child = utilityProcess.fork(this.entry(), [], {
      serviceName: "Memento Daemon",
      stdio: "pipe",
      env: {
        ...process.env,
        MEMENTO_DAEMON_EMBEDDED: "1",
        MEMENTO_DESKTOP_VERSION: app.getVersion(),
        MEMENTO_AGY_RUNNER: this.unpacked(join(__dirname, "..", "assets", "agy_cli.mjs")),
        MEMENTO_AGY_ACP_RUNNER: this.unpacked(join(__dirname, "..", "assets", "agy_acp.mjs")),
        MEMENTO_WORKBUDDY_RUNNER: this.unpacked(join(__dirname, "..", "assets", "workbuddy_cli.mjs")),
        MEMENTO_BLUEPRINT_RUNNER: this.unpacked(join(__dirname, "..", "assets", "project_blueprint.mjs")),
        ...this.mcpLauncherEnv(),
      },
    });
    this.child = child;
    const pipe = (stream: NodeJS.ReadableStream | null | undefined) => {
      let buf = "";
      stream?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) this.log(l);
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on("spawn", () => {
      // Retry connecting to the child's loopback event stream until its daemon.json is ready
      // and keep reconnecting if the SSE stream drops transiently.
      this.ensureSubscribed(child.pid, child);
    });
    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = undefined;
      }
      this.stopSubscriptionLoop();
      if (this.stopping) {
        this.setMode("stopped");
        return;
      }
      const noToken = this.logs.slice(-5).some((l) => l.includes("collector token"));
      if (noToken) {
        this.setMode("no-token");
        return;
      }
      this.setMode("crashed");
      const delay = Math.min(60, 2 ** Math.min(this.restarts++, 6));
      this.log(`Daemon exited (code ${code}); restarting in ${delay}s`);
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping) {
          void this.start(this.lastExpectedServerUrl);
        }
      }, delay * 1000);
      this.restartTimer.unref?.();
    });
  }

  private stopSubscriptionLoop(): void {
    this.subscribeGeneration += 1;
    this.subscriptionLoopActive = false;
    this.subscribedTargetPid = undefined;
    this.setSseConnected(false);
    this.events?.abort();
    this.events = undefined;
  }

  /**
   * Maintain a single active SSE subscription loop for the given child or external daemon PID.
   * Prevents duplicate subscriptions racing between `spawn` and `ensure()`, and automatically
   * reconnects with backoff after transient SSE disconnects.
   */
  private ensureSubscribed(expectedPid: number | undefined, child: UtilityProcess | undefined): void {
    if (this.stopping) return;
    if (this.subscriptionLoopActive && this.subscribedTargetPid === expectedPid) {
      return;
    }
    this.stopSubscriptionLoop();
    const gen = this.subscribeGeneration;
    this.subscriptionLoopActive = true;
    this.subscribedTargetPid = expectedPid;
    void this.runSubscriptionLoop(gen, expectedPid, child);
  }

  private async runSubscriptionLoop(gen: number, expectedPid: number | undefined, child: UtilityProcess | undefined): Promise<void> {
    const isStale = () => {
      if (this.stopping || gen !== this.subscribeGeneration) return true;
      if (child && this.child !== child) return true;
      if (!child && expectedPid && !isProcessAlive(expectedPid)) return true;
      return false;
    };

    try {
      let initialAttempts = 0;
      let everConnected = false;
      let reconnectDelay = this.sseReconnectBaseMs;

      while (!isStale()) {
        if (!everConnected) {
          const waitMs = initialAttempts === 0 ? 250 : 300;
          await new Promise((r) => setTimeout(r, waitMs));
          if (isStale()) return;
        }

        const opened = await this.subscribeOnce(gen, expectedPid);
        if (isStale()) return;

        if (opened) {
          everConnected = true;
          reconnectDelay = this.sseReconnectBaseMs;
          // Transient SSE drop: wait briefly and reconnect while daemon is still alive
          await new Promise((r) => setTimeout(r, reconnectDelay));
          reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
        } else if (everConnected) {
          // Daemon temporarily unreachable after a prior connection: back off and retry
          await new Promise((r) => setTimeout(r, reconnectDelay));
          reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
        } else {
          initialAttempts += 1;
          if (initialAttempts >= 30) return;
        }
      }
    } finally {
      if (gen === this.subscribeGeneration) {
        this.subscriptionLoopActive = false;
        this.subscribedTargetPid = undefined;
      }
    }
  }

  /** Opens one SSE stream attempt; returns true if the stream opened cleanly before closing/dropping. */
  private async subscribeOnce(gen: number, expectedPid?: number): Promise<boolean> {
    const info = await readLocalApiInfo();
    if (!info || gen !== this.subscribeGeneration) return false;
    if (expectedPid && info.pid !== expectedPid) return false;
    this.events?.abort();
    const ctrl = new AbortController();
    this.events = ctrl;
    let opened = false;
    try {
      const res = await fetch(`http://127.0.0.1:${info.port}/events`, {
        headers: { Authorization: `Bearer ${info.token}` },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) return false;
      opened = true;
      if (this.mode === "starting") this.setMode("running");
      this.setSseConnected(true);
      this.restarts = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
          const parsedFrame = parseDaemonSseFrame(frame);
          if (!parsedFrame) continue;
          const { event, data } = parsedFrame;
          try {
            const parsed: unknown = JSON.parse(data);
            if (event === "status") {
              this.lastKnownActiveTasks = extractActiveTaskCount(parsed);
            }
            if (event === "remote_desktop") {
              this.emit("remote_desktop", parsed);
              continue;
            }
            this.emit(event, parsed);
          } catch (err) {
            logDesktopDiagIfUnexpected("daemon.sse_parse_frame", err, { event }, { ignoreSyntaxError: true });
          }
        }
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("daemon.sse_stream", err, undefined, { extraExpectedCodes: ["ECONNREFUSED"] });
    } finally {
      if (this.events === ctrl || gen === this.subscribeGeneration) {
        this.setSseConnected(false);
      }
    }
    return opened;
  }

  /** A call to the daemon's loopback API. Supports optional JSON body on POST while keeping `call(method, path, timeoutMs)` compatible. */
  async call(method: "GET" | "POST", path: string, timeoutMs?: number): Promise<unknown>;
  async call(method: "POST", path: string, body: unknown, timeoutMs?: number): Promise<unknown>;
  async call(
    method: "GET" | "POST",
    path: string,
    bodyOrTimeout?: unknown,
    maybeTimeoutMs?: number,
  ): Promise<unknown> {
    const info: LocalApiInfo | undefined = await readLocalApiInfo();
    if (!info) throw new Error("本机守护进程没有运行");
    let bodyPayload: string | undefined;
    let timeoutMs = 60_000;
    if (typeof bodyOrTimeout === "number") {
      timeoutMs = bodyOrTimeout;
    } else if (bodyOrTimeout !== undefined) {
      bodyPayload = JSON.stringify(bodyOrTimeout);
      if (typeof maybeTimeoutMs === "number") timeoutMs = maybeTimeoutMs;
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${info.token}` };
    if (bodyPayload !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method,
      headers,
      ...(bodyPayload !== undefined ? { body: bodyPayload } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`守护进程返回 ${res.status}`);
    const body: unknown = await res.json();
    if (method === "GET" && path === "/status") {
      this.lastKnownActiveTasks = extractActiveTaskCount(body);
    }
    return body;
  }

  /**
   * Number of active agent tasks currently running in the local daemon.
   * Queries `/status` with a bounded timeout and falls back to the last SSE-reported active task count
   * when the daemon is momentarily unresponsive while running (preventing false-zero restarts mid-task).
   */
  async activeTaskCount(timeoutMs = 5_000): Promise<number> {
    if (this.mode === "stopped" || this.mode === "no-token" || this.mode === "crashed") {
      return 0;
    }
    try {
      const status = await this.call("GET", "/status", timeoutMs);
      return extractActiveTaskCount(status);
    } catch {
      return this.mode === "running" || this.mode === "external" ? this.lastKnownActiveTasks : 0;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearRestartTimer();
    this.stopSubscriptionLoop();
    const child = this.child;
    if (!child) {
      await this.flushLogs();
      return;
    }
    const pid = child.pid;
    let killed = false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killed = true;
        this.log(`Daemon did not stop within 5s (pid ${pid ?? "?"}): killing it`);
        child.kill();
        // Wait for the exit too, so the next start doesn't find it still alive
        const hard = setTimeout(resolve, 5000);
        child.once("exit", () => {
          clearTimeout(hard);
          resolve();
        });
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        if (!killed) resolve();
      });
      // The daemon shuts down cleanly (saves offsets, removes its pid file) on this message.
      child.postMessage({ type: "stop" });
    });
    // Killed, its exit hook didn't run: the pid file and daemon.json would name a dead pid that Windows may reuse
    if (killed && pid) {
      try {
        if (readFileSync(pidFile(), "utf8").trim() === String(pid)) rmSync(pidFile(), { force: true });
      } catch (err) {
        logDesktopDiagIfUnexpected("daemon.stop_cleanup_pid", err, { pid });
      }
      const info = await readLocalApiInfo();
      if (info?.pid === pid) rmSync(localApiFile(), { force: true });
    }
    await this.flushLogs();
  }
}

export interface DaemonWatchdogController {
  start: () => void;
  stop: () => void;
  currentIntervalMs: () => number;
}

/**
 * Adaptive daemon watchdog: polls at 120s when the local daemon is running with an active SSE stream,
 * and automatically drops back to fast 20s polling whenever degraded, reconnecting, stopped, or external.
 */
export function createDaemonWatchdog(opts: {
  daemon: Pick<DaemonHost, "mode" | "isHealthy" | "ensure" | "on" | "off">;
  shouldRun: () => boolean;
  getServerUrl: () => string;
  ensureDaemon?: () => Promise<void>;
  fastIntervalMs?: number;
  healthyIntervalMs?: number;
}): DaemonWatchdogController {
  const fastMs = opts.fastIntervalMs ?? DAEMON_WATCHDOG_FAST_MS;
  const healthyMs = opts.healthyIntervalMs ?? DAEMON_WATCHDOG_HEALTHY_MS;
  let running = false;
  let timer: NodeJS.Timeout | null = null;
  let scheduledDelay: number | null = null;

  const currentIntervalMs = () => (opts.daemon.isHealthy ? healthyMs : fastMs);

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    scheduledDelay = null;
  };

  const schedule = (delayMs: number) => {
    if (!running) return;
    clearTimer();
    scheduledDelay = delayMs;
    timer = setTimeout(() => {
      timer = null;
      scheduledDelay = null;
      if (!running) return;
      const runEnsure = () => (opts.ensureDaemon ? opts.ensureDaemon() : opts.daemon.ensure(opts.getServerUrl()));
      const runCheck = opts.shouldRun() ? runEnsure().catch(() => {}) : Promise.resolve();
      void runCheck.finally(() => {
        if (running) schedule(currentIntervalMs());
      });
    }, delayMs);
    timer.unref?.();
  };

  const onStateChange = () => {
    if (!running) return;
    if (!opts.daemon.isHealthy && scheduledDelay !== null && scheduledDelay > fastMs) {
      // Health degraded while waiting on a long 120s healthy tick: tighten immediately to 20s.
      schedule(fastMs);
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      opts.daemon.on("mode", onStateChange);
      opts.daemon.on("health", onStateChange);
      schedule(currentIntervalMs());
    },
    stop() {
      if (!running) return;
      running = false;
      clearTimer();
      opts.daemon.off("mode", onStateChange);
      opts.daemon.off("health", onStateChange);
    },
    currentIntervalMs,
  };
}
