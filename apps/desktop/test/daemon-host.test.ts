import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// "从单机版切回服务器版，本机显示设备离线" (2026-12-03): after a switch the device could be left with no
// daemon (a killed daemon's pid file, its pid reused) or one still on the old server. The app now checks.
class FakeChild extends EventEmitter {
  static seq = 4000;
  pid = FakeChild.seq++;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  posted: unknown[] = [];
  killed = false;
  exitOnStop = true;
  postMessage(m: unknown) {
    this.posted.push(m);
    if (this.exitOnStop) setTimeout(() => this.emit("exit", 0), 5);
  }
  kill() {
    this.killed = true;
    setTimeout(() => this.emit("exit", 1), 5);
  }
}
const forks: FakeChild[] = [];
let nextExitOnStop = true;
vi.mock("electron", () => ({
  app: { getVersion: () => "9.9.9", isPackaged: false },
  utilityProcess: {
    fork: () => {
      const c = new FakeChild();
      c.exitOnStop = nextExitOnStop;
      forks.push(c);
      return c;
    },
  },
}));

let home: string;
const origHome = process.env.HOME;
const origProfile = process.env.USERPROFILE;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "memento-dh-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  mkdirSync(join(home, ".memento"), { recursive: true });
  forks.length = 0;
  nextExitOnStop = true;
});
afterEach(() => {
  process.env.HOME = origHome;
  process.env.USERPROFILE = origProfile;
  rmSync(home, { recursive: true, force: true });
});

const pidPath = () => join(home, ".memento", "collector.pid");

describe("desktop daemon host", () => {
  it("a pid file older than a minute naming a live non-daemon process is stale: removed, and the daemon starts", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    writeFileSync(pidPath(), String(process.ppid)); // alive, but no loopback API of its own
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(pidPath(), old, old);
    const host = new DaemonHost();
    await host.start();
    expect(forks).toHaveLength(1);
    expect(host.mode).toBe("starting");
    expect(existsSync(pidPath())).toBe(false);
    expect(readFileSync(join(home, ".memento", "logs", "desktop-daemon.log"), "utf8")).toContain("stale collector.pid");
  });

  it("a fresh pid file (a daemon still starting) is left alone", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    writeFileSync(pidPath(), String(process.ppid));
    const host = new DaemonHost();
    await host.start();
    expect(forks).toHaveLength(0);
    expect(host.mode).toBe("external");
  });

  it("a daemon that doesn't stop in time is killed and its pid file cleared", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { DaemonHost } = await import("../src/daemon-host");
      nextExitOnStop = false;
      const host = new DaemonHost();
      await host.start();
      const child = forks[0]!;
      writeFileSync(pidPath(), String(child.pid));
      const stopping = host.stop();
      await vi.advanceTimersByTimeAsync(5_100);
      await stopping;
      expect(child.killed).toBe(true);
      expect(existsSync(pidPath())).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ensure: starts a daemon a switch left stopped, and restarts one still on the old server", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    const host = new DaemonHost();
    host.mode = "no-token";
    await host.ensure("https://mem.ihasy.com");
    expect(forks).toHaveLength(1);

    // The running daemon reports the 单机模式 server
    let reported = "http://127.0.0.1:8770";
    const server: Server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ running: true, serverUrl: reported }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "t", pid: forks[0]!.pid }));
    host.mode = "running";
    try {
      await host.ensure("https://mem.ihasy.com/");
      expect(forks[0]!.posted).toContainEqual({ type: "stop" });
      expect(forks).toHaveLength(2);

      // On the right server (trailing slash, localhost vs 127.0.0.1 don't matter): nothing happens
      reported = "https://mem.ihasy.com";
      host.mode = "running";
      await host.ensure("https://mem.ihasy.com/");
      expect(forks).toHaveLength(2);
    } finally {
      server.close();
    }
  });

  it("ignores concurrent start calls while a daemon is already starting", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    const host = new DaemonHost();
    await Promise.all([host.start(), host.start()]);
    expect(forks).toHaveLength(1);
    expect(host.mode).toBe("starting");
  });

  it("retries subscribing until the spawned child writes its own daemon.json and transitions to running", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    const host = new DaemonHost();
    const statuses: unknown[] = [];
    host.on("status", (s) => statuses.push(s));

    // Seed a stale daemon.json from an older dead pid: subscribe must ignore it and keep retrying
    writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port: 1, token: "old", pid: 999999 }));
    await host.start("http://127.0.0.1:8770");
    const child = forks[0]!;
    child.emit("spawn");

    // Start the new child's loopback SSE server ~400ms later (simulating heavy standalone boot)
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`event: status\ndata: ${JSON.stringify({ running: true, online: true, deviceId: "mac-local" })}\n\n`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      await new Promise((r) => setTimeout(r, 350));
      writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "fresh", pid: child.pid }));

      const deadline = Date.now() + 4_000;
      while ((host.mode !== "running" || statuses.length === 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(host.mode).toBe("running");
      expect(statuses[0]).toMatchObject({ running: true, online: true, deviceId: "mac-local" });
    } finally {
      await host.stop().catch(() => {});
      server.close();
    }
  });

  it("start(expectedServerUrl) replaces an existing external daemon still talking to another server immediately", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const server: Server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ running: true, serverUrl: "https://mem.ihasy.com" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      writeFileSync(pidPath(), String(dummy.pid));
      writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "ext", pid: dummy.pid }));

      const host = new DaemonHost();
      await host.start("http://127.0.0.1:8770");
      expect(forks).toHaveLength(1);
      expect(host.mode).toBe("starting");
    } finally {
      try {
        dummy.kill();
      } catch (err) {
        void err;
      }
      server.close();
    }
  });

  it("stopExternal escalates to SIGKILL when an external daemon ignores SIGTERM, then clears pid files", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    // Spawn a child that explicitly traps and ignores SIGTERM
    const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
      stdio: "ignore",
    });
    await new Promise((r) => setTimeout(r, 80));
    try {
      writeFileSync(pidPath(), String(stubborn.pid));
      const host = new DaemonHost({ externalStopTimeoutMs: 250 });
      await host.stopAll();
      expect(existsSync(pidPath())).toBe(false);
      // Confirm the stubborn process actually exited after SIGKILL
      let alive = true;
      try {
        process.kill(stubborn.pid!, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      try {
        stubborn.kill("SIGKILL");
      } catch (err) {
        void err;
      }
    }
  });

  it("stop() cancels a pending crash-restart timer, and crash-restarts preserve expectedServerUrl", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { DaemonHost } = await import("../src/daemon-host");
      const host = new DaemonHost();
      await host.start("https://expected.example.com");
      expect(forks).toHaveLength(1);

      // Simulate unexpected crash -> schedules restart in 1s (2^0 * 1000)
      forks[0]!.emit("exit", 1);
      expect(host.mode).toBe("crashed");

      // Calling stop() before timer fires must cancel the pending restart
      const stop1 = host.stop();
      await vi.advanceTimersByTimeAsync(20);
      await stop1;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(forks).toHaveLength(1);

      // Now start again and let crash restart fire -> verify start receives preserved expectedServerUrl
      await host.start("https://expected.example.com");
      expect(forks).toHaveLength(2);
      const startSpy = vi.spyOn(host, "start");
      forks[1]!.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(startSpy).toHaveBeenCalledWith("https://expected.example.com");
      const stop2 = host.stop();
      await vi.advanceTimersByTimeAsync(20);
      await stop2;
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnects SSE automatically after a transient drop and avoids duplicate subscriptions from ensure()", async () => {
    const { DaemonHost } = await import("../src/daemon-host");
    const host = new DaemonHost({ sseReconnectBaseMs: 60 });
    const statuses: Array<{ seq?: number }> = [];
    host.on("status", (s: { seq?: number }) => statuses.push(s));

    let eventConns = 0;
    const server: Server = createServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ running: true, serverUrl: "http://127.0.0.1:8770" }));
        return;
      }
      if (req.url === "/events") {
        eventConns += 1;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`event: status\ndata: ${JSON.stringify({ seq: eventConns })}\n\n`);
        // Drop the 1st connection right away to simulate a transient SSE disconnect
        if (eventConns === 1) {
          setTimeout(() => res.end(), 30);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;

    try {
      await host.start("http://127.0.0.1:8770");
      const child = forks[0]!;
      writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "sse-tok", pid: child.pid }));
      child.emit("spawn");

      // Call ensure() while starting to verify it does not abort/race the active subscription loop
      await host.ensure("http://127.0.0.1:8770");

      const deadline = Date.now() + 3_000;
      while (statuses.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(eventConns).toBeGreaterThanOrEqual(2);
      expect(statuses.map((s) => s.seq)).toEqual(expect.arrayContaining([1, 2]));
    } finally {
      await host.stop().catch(() => {});
      server.close();
      server.closeAllConnections?.();
    }
  });

  it("extractActiveTaskCount and activeTaskCount read live /status and fall back to SSE-reported count on transient /status failure", async () => {
    const { DaemonHost, extractActiveTaskCount } = await import("../src/daemon-host");
    expect(extractActiveTaskCount({ runningTasks: ["t1", "t2"] })).toBe(2);
    expect(extractActiveTaskCount({ activeTasks: 3 })).toBe(3);
    expect(extractActiveTaskCount({ active_tasks: 1 })).toBe(1);
    expect(extractActiveTaskCount(null)).toBe(0);

    let failStatus = false;
    const server: Server = createServer((req, res) => {
      if (req.url === "/status") {
        if (failStatus) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ running: true, runningTasks: ["task-a", "task-b"] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "t", pid: process.pid }));

    const host = new DaemonHost();
    try {
      expect(await host.activeTaskCount(500)).toBe(0); // stopped daemon reports 0
      host.mode = "running";
      expect(await host.activeTaskCount(500)).toBe(2);

      // Transient /status failure while daemon is running preserves last known active task count
      failStatus = true;
      expect(await host.activeTaskCount(500)).toBe(2);

      // Once stopped, cached active count resets to 0
      host.setNoToken();
      expect(await host.activeTaskCount(500)).toBe(0);
    } finally {
      server.close();
    }
  });

  it("tracks local SSE health (isHealthy) and createDaemonWatchdog polls at 120s when healthy vs 20s when degraded/reconnecting/stopped", async () => {
    const {
      createDaemonWatchdog,
      DAEMON_WATCHDOG_FAST_MS,
      DAEMON_WATCHDOG_HEALTHY_MS,
      DaemonHost,
    } = await import("../src/daemon-host");

    expect(DAEMON_WATCHDOG_FAST_MS).toBe(20_000);
    expect(DAEMON_WATCHDOG_HEALTHY_MS).toBe(120_000);

    // Part A: real DaemonHost.isHealthy tracks live SSE connection
    const host = new DaemonHost({ sseReconnectBaseMs: 5_000 });
    expect(host.isHealthy).toBe(false);

    let sseRes: import("node:http").ServerResponse | null = null;
    const server: Server = createServer((req, res) => {
      if (req.url === "/events") {
        sseRes = res;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`event: status\ndata: ${JSON.stringify({ running: true })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      await host.start("https://mem.ihasy.com");
      const child = forks[0]!;
      writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "health-tok", pid: child.pid }));
      child.emit("spawn");

      const deadline = Date.now() + 3_000;
      while (!host.isHealthy && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(host.mode).toBe("running");
      expect(host.isHealthy).toBe(true);

      // Dropping the SSE stream immediately marks host unhealthy while reconnecting
      sseRes?.end();
      const dropDeadline = Date.now() + 2_000;
      while (host.isHealthy && Date.now() < dropDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(host.isHealthy).toBe(false);
    } finally {
      await host.stop().catch(() => {});
      server.close();
      server.closeAllConnections?.();
    }

    // Part B: createDaemonWatchdog switches between 120s healthy and 20s degraded & tightens immediately on health drop
    vi.useFakeTimers();
    try {
      const mockDaemon = Object.assign(new EventEmitter(), {
        mode: "running" as const,
        isHealthy: true,
        ensure: vi.fn(async () => {}),
      });

      const watchdog = createDaemonWatchdog({
        daemon: mockDaemon,
        shouldRun: () => true,
        getServerUrl: () => "https://mem.ihasy.com",
      });
      watchdog.start();
      expect(watchdog.currentIntervalMs()).toBe(120_000);

      // Healthy mode: NO poll at 20s or 119s, polls at 120s
      await vi.advanceTimersByTimeAsync(119_000);
      expect(mockDaemon.ensure).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(1);

      // Next cycle starts at 120s; 5s in, SSE drops -> watchdog tightens immediately to 20s!
      await vi.advanceTimersByTimeAsync(5_000);
      mockDaemon.isHealthy = false;
      mockDaemon.emit("health", false);
      expect(watchdog.currentIntervalMs()).toBe(20_000);

      await vi.advanceTimersByTimeAsync(19_000);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(2);

      // Remains at 20s while degraded/stopped
      await vi.advanceTimersByTimeAsync(20_100);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(3);

      // Recovers to healthy -> subsequent tick returns to 120s
      mockDaemon.isHealthy = true;
      mockDaemon.emit("health", true);
      await vi.advanceTimersByTimeAsync(20_100);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(20_100);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(5);

      watchdog.stop();
      await vi.advanceTimersByTimeAsync(200_000);
      expect(mockDaemon.ensure).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});
