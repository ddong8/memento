import { app, utilityProcess, type UtilityProcess } from "electron";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join, sep } from "node:path";

import { isProcessAlive, localApiFile, mementoDir, pidFile, readLocalApiInfo, runningCollectorPid, type LocalApiInfo } from "@memento/daemon";

/** Where the daemon's lines and the app's daemon decisions go, so a device that went offline can be looked into later. */
export const daemonLogFile = () => join(mementoDir(), "logs", "desktop-daemon.log");
const LOG_FILE_MAX = 2 * 1024 * 1024;
/** A collector writes its loopback-API file right after the pid file; a pid file this old without one is stale. */
const STALE_PID_AFTER_MS = 60_000;

const sameServer = (a: string | undefined, b: string | undefined) => {
  const norm = (u: string | undefined) => (u ?? "").trim().replace(/\/+$/, "").replace("://localhost", "://127.0.0.1");
  return norm(a) === norm(b);
};

export type DaemonMode = "starting" | "running" | "external" | "stopped" | "no-token" | "crashed";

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
  mode: DaemonMode = "stopped";
  private readonly logs: string[] = [];

  private setMode(mode: DaemonMode): void {
    this.mode = mode;
    this.emit("mode", mode);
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
    try {
      const file = daemonLogFile();
      mkdirSync(join(mementoDir(), "logs"), { recursive: true });
      try {
        if (statSync(file).size > LOG_FILE_MAX) renameSync(file, `${file}.1`);
      } catch {
        /* no file yet */
      }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* logging must never break the daemon */
    }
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

  async start(expectedServerUrl?: string): Promise<void> {
    if (this.mode === "starting" || this.child) return;
    if (this.startingPromise) return this.startingPromise;
    this.startingPromise = this.doStart(expectedServerUrl).finally(() => {
      this.startingPromise = null;
    });
    return this.startingPromise;
  }

  private async doStart(expectedServerUrl?: string): Promise<void> {
    if (this.mode === "starting" || this.child) return;
    this.stopping = false;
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
        void this.subscribe(other);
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
  }

  private async fetchStatus(info: LocalApiInfo): Promise<{ serverUrl?: string; running?: boolean } | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${info.port}/status`, {
        headers: { Authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as { serverUrl?: string; running?: boolean };
    } catch {
      return null;
    }
  }

  private async stopExternal(knownPid?: number): Promise<void> {
    const pid = knownPid ?? (await runningCollectorPid());
    if (!pid) return;
    try {
      process.kill(pid);
    } catch {
      /* gone already */
    }
    for (let i = 0; i < 40 && isProcessAlive(pid); i++) await new Promise((r) => setTimeout(r, 200));
    try {
      if (readFileSync(pidFile(), "utf8").trim() === String(pid)) rmSync(pidFile(), { force: true });
    } catch {
      /* gone already */
    }
    const info = await readLocalApiInfo();
    if (info?.pid === pid) rmSync(localApiFile(), { force: true });
  }

  /** Stops whichever daemon is running (our utility process or an attached external collector). */
  async stopAll(): Promise<void> {
    if (this.child) {
      await this.stop();
      return;
    }
    this.stopping = true;
    this.events?.abort();
    await this.stopExternal();
    this.setMode("stopped");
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
    if (this.ensuring || this.mode === "crashed") return;
    this.ensuring = true;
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
        void this.subscribe(this.child?.pid);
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
      // (a single fixed 1.5s attempt silently gave up whenever standalone boot loaded the CPU).
      void this.subscribeWithRetry(child);
    });
    child.on("exit", (code) => {
      this.child = undefined;
      this.events?.abort();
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
      setTimeout(() => !this.stopping && void this.start(), delay * 1000);
    });
  }

  /** Waits for the newly spawned daemon to publish its own daemon.json and opens its SSE stream. */
  private async subscribeWithRetry(child: UtilityProcess): Promise<void> {
    const expectedPid = child.pid;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 250 : 300));
      if (this.stopping || this.child !== child) return;
      const connected = await this.subscribe(expectedPid);
      if (connected) return;
    }
  }

  /** Follows the daemon's status and log events; returns true once the stream opened cleanly. */
  private async subscribe(expectedPid?: number): Promise<boolean> {
    const info = await readLocalApiInfo();
    if (!info) return false;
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
      this.restarts = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (!event || !data) continue;
          try {
            this.emit(event, JSON.parse(data));
          } catch {
            // ignore a malformed frame
          }
        }
      }
    } catch {
      // aborted or the daemon went away
    }
    return opened;
  }

  /** A call to the daemon's loopback API. */
  async call(method: "GET" | "POST", path: string): Promise<unknown> {
    const info: LocalApiInfo | undefined = await readLocalApiInfo();
    if (!info) throw new Error("本机守护进程没有运行");
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`守护进程返回 ${res.status}`);
    return res.json();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.events?.abort();
    const child = this.child;
    if (!child) return;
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
      } catch {
        /* no pid file */
      }
      const info = await readLocalApiInfo();
      if (info?.pid === pid) rmSync(localApiFile(), { force: true });
    }
  }
}
