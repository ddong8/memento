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
      } catch {}
      server.close();
    }
  });
});
