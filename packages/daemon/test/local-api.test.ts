import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Daemon, DaemonStatus } from "../src/daemon.js";
import { isAllowedLocalOrigin, LocalApi, type LocalApiInfo } from "../src/local-api.js";

function makeFakeDaemon() {
  const emitter = new EventEmitter();
  const status: DaemonStatus = {
    running: true,
    online: true,
    deviceName: "test-host",
    deviceId: "dev-123",
    serverUrl: "https://mem.example",
    tools: {},
    runningTasks: [],
    startedAt: new Date().toISOString(),
    collect: null,
  };
  const rediscover = vi.fn(async () => {});
  const resync = vi.fn(async () => {});
  const syncProfileAndSkills = vi.fn(async () => {});
  const probeWs = vi.fn(async () => ({ ok: true as const, action: "alive" as const, latencyMs: 12 }));
  const checkStop = vi.fn(async () => ({ block: false, outcome: "no_claim", claim: null, deploy: false, followup: false, check: null }));

  const daemon = Object.assign(emitter, {
    status,
    recentLogs: ["[00:00:01] started"],
    rediscover,
    resync,
    syncProfileAndSkills,
    probeWs,
    checkStop,
  }) as unknown as Daemon;

  return { daemon, rediscover, resync, syncProfileAndSkills, probeWs, checkStop };
}

describe("LocalApi bearer auth & Origin protection", () => {
  const temps: string[] = [];
  const apis: LocalApi[] = [];

  afterEach(async () => {
    for (const api of apis.splice(0)) await api.stop();
    for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function startApi() {
    const home = mkdtempSync(join(tmpdir(), "memento-local-api-"));
    temps.push(home);
    const mocks = makeFakeDaemon();
    const api = new LocalApi(mocks.daemon, home);
    apis.push(api);
    const info: LocalApiInfo = await api.start(0);
    return { home, info, api, ...mocks };
  }

  it("validates Origin header strictly to loopback or absent", () => {
    expect(isAllowedLocalOrigin(undefined)).toBe(true);
    expect(isAllowedLocalOrigin("")).toBe(true);
    expect(isAllowedLocalOrigin("http://127.0.0.1")).toBe(true);
    expect(isAllowedLocalOrigin("http://127.0.0.1:3000")).toBe(true);
    expect(isAllowedLocalOrigin("https://localhost:8443")).toBe(true);
    expect(isAllowedLocalOrigin("http://[::1]:3000")).toBe(true);

    expect(isAllowedLocalOrigin("null")).toBe(false);
    expect(isAllowedLocalOrigin("https://evil.example")).toBe(false);
    expect(isAllowedLocalOrigin("http://127.0.0.1.evil.com")).toBe(false);
    expect(isAllowedLocalOrigin("http://192.168.1.50:3000")).toBe(false);
    expect(isAllowedLocalOrigin("file:///etc/passwd")).toBe(false);
  });

  it("rejects missing or invalid Bearer token with 401 across every endpoint", async () => {
    const { info, rediscover, resync, syncProfileAndSkills, probeWs } = await startApi();
    const base = `http://127.0.0.1:${info.port}`;
    const endpoints: Array<[string, string]> = [
      ["GET", "/status"],
      ["GET", "/quotas"],
      ["GET", "/logs"],
      ["GET", "/events"],
      ["POST", "/rediscover"],
      ["POST", "/resync"],
      ["POST", "/sync-profile"],
      ["POST", "/hooks/stop"],
      ["POST", "/ws/probe"],
    ];

    for (const [method, path] of endpoints) {
      const noAuth = await fetch(`${base}${path}`, { method });
      expect(noAuth.status, `${method} ${path} without token`).toBe(401);

      const badAuth = await fetch(`${base}${path}`, {
        method,
        headers: { Authorization: "Bearer wrong-token-value" },
      });
      expect(badAuth.status, `${method} ${path} with bad token`).toBe(401);
    }

    expect(rediscover).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
    expect(syncProfileAndSkills).not.toHaveBeenCalled();
    expect(probeWs).not.toHaveBeenCalled();
  });

  it("rejects non-loopback Origin with 403 even when Bearer token is valid", async () => {
    const { info, probeWs } = await startApi();
    const base = `http://127.0.0.1:${info.port}`;
    for (const badOrigin of ["https://evil.example", "http://127.0.0.1.evil.example", "null"]) {
      const res = await fetch(`${base}/status`, {
        headers: {
          Authorization: `Bearer ${info.token}`,
          Origin: badOrigin,
        },
      });
      expect(res.status, `Origin=${badOrigin}`).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden origin" });
    }

    const probeBlocked = await fetch(`${base}/ws/probe`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.token}`,
        Origin: "https://attacker.test",
      },
    });
    expect(probeBlocked.status).toBe(403);
    expect(probeWs).not.toHaveBeenCalled();
  });

  it("allows valid Bearer token with absent or loopback Origin across endpoints including POST /ws/probe", async () => {
    const { info, rediscover, resync, syncProfileAndSkills, probeWs, checkStop } = await startApi();
    const base = `http://127.0.0.1:${info.port}`;
    const auth = { Authorization: `Bearer ${info.token}` };

    const st = await fetch(`${base}/status`, { headers: { ...auth, Origin: "http://127.0.0.1:3000" } });
    expect(st.status).toBe(200);
    expect((await st.json()) as DaemonStatus).toMatchObject({ deviceId: "dev-123", online: true });

    const logs = await fetch(`${base}/logs`, { headers: { ...auth, Origin: "http://localhost:3000" } });
    expect(logs.status).toBe(200);
    expect(await logs.json()).toEqual({ logs: ["[00:00:01] started"] });

    const probe = await fetch(`${base}/ws/probe`, { method: "POST", headers: auth });
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ ok: true, action: "alive", latencyMs: 12 });
    expect(probeWs).toHaveBeenCalledTimes(1);

    expect((await fetch(`${base}/rediscover`, { method: "POST", headers: auth })).status).toBe(200);
    expect(rediscover).toHaveBeenCalledTimes(1);

    expect((await fetch(`${base}/resync`, { method: "POST", headers: auth })).status).toBe(202);
    expect(resync).toHaveBeenCalledTimes(1);

    expect((await fetch(`${base}/sync-profile`, { method: "POST", headers: auth })).status).toBe(200);
    expect(syncProfileAndSkills).toHaveBeenCalledTimes(1);

    const hook = await fetch(`${base}/hooks/stop`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "s1" }),
    });
    expect(hook.status).toBe(200);
    expect(checkStop).toHaveBeenCalledTimes(1);
  });
});
