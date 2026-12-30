import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { probeCapabilities, probeEnvironmentFingerprint, type Capabilities } from "../src/capabilities.js";
import type { CollectorConfig } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { LocalApi, type LocalApiInfo } from "../src/local-api.js";
import type { DeviceQuotasReport } from "../src/quotas.js";
import {
  RD_TIMEOUT_ERROR,
  RD_UNSUPPORTED_ERROR,
  RemoteDesktopBridge,
} from "../src/remote-desktop-bridge.js";
import { WsTaskClient } from "../src/ws-client.js";
import { NON_QUEUED_OFFLINE_TYPES } from "../src/ws-client/protocol.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeConfig(serverUrl: string): CollectorConfig {
  return {
    serverUrl,
    token: "test-rd-token",
    deviceId: "dev-rd-bridge",
    deviceName: "rd-test-mac",
    platform: "Darwin",
    extraWatchDirs: [],
  };
}

function makeQuotaReport(): DeviceQuotasReport {
  return {
    timestamp: new Date().toISOString(),
    tools: {},
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

async function startMockWsServer() {
  const received: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];
  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: "connected", device_name: "rd-mock-srv" }));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(msg);
        if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // ignore malformed frames
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  cleanups.push(async () => {
    for (const s of sockets) {
      try {
        s.terminate();
      } catch {
        // ignore closed sockets
      }
    }
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { url, received, sockets };
}

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

async function openSseStream(
  baseUrl: string,
  token: string,
): Promise<{ events: ParsedSseEvent[]; close: () => Promise<void> }> {
  const ctrl = new AbortController();
  const res = await fetch(`${baseUrl}/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  expect(res.status).toBe(200);
  const body = res.body;
  if (!body) throw new Error("SSE stream missing response body");

  const events: ParsedSseEvent[] = [];
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const pump = (async () => {
    try {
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
            events.push({ event, data: JSON.parse(data) as unknown });
          } catch {
            // ignore non-json comments
          }
        }
      }
    } catch {
      // expected on abort
    }
  })();

  const close = async () => {
    ctrl.abort();
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
    await pump;
  };
  cleanups.push(close);
  return { events, close };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("RemoteDesktopBridge unit behavior", () => {
  it("immediately replies unsupported to rd_probe and rd_offer when no desktop host is registered", () => {
    const bridge = new RemoteDesktopBridge();
    cleanups.push(() => bridge.dispose());

    const sent: Array<Record<string, unknown>> = [];
    const broadcasted: Array<Record<string, unknown>> = [];
    bridge.on("remote_desktop", (f: Record<string, unknown>) => broadcasted.push(f));

    expect(bridge.supported).toBe(false);
    expect(bridge.hasActiveSseHost()).toBe(false);

    bridge.handleServerFrame({ type: "rd_probe", req_id: "probe-1" }, (m) => sent.push(m));
    bridge.handleServerFrame({ type: "rd_offer", req_id: "offer-1", session_id: "s1", sdp: "v=0" }, (m) => sent.push(m));
    bridge.handleServerFrame({ type: "rd_ice", session_id: "s1", candidate: {} }, (m) => sent.push(m));
    bridge.handleServerFrame({ type: "rd_control", session_id: "s1", payload: { type: "ping", ts: 1 } }, (m) => sent.push(m));
    bridge.handleServerFrame({ type: "rd_close", session_id: "s1" }, (m) => sent.push(m));

    expect(sent).toEqual([
      {
        type: "rd_reply",
        req_id: "probe-1",
        ok: false,
        supported: false,
        error: RD_UNSUPPORTED_ERROR,
      },
      {
        type: "rd_reply",
        req_id: "offer-1",
        ok: false,
        supported: false,
        error: RD_UNSUPPORTED_ERROR,
      },
    ]);
    expect(broadcasted).toHaveLength(0);
    expect(bridge.pendingCount).toBe(0);
  });

  it("tracks host registration, fires availability callback only on state transitions, and respects optional TTL", () => {
    let fakeNow = 1_000_000;
    const onAvailabilityChange = vi.fn();
    const bridge = new RemoteDesktopBridge({
      hostTtlMs: 10_000,
      now: () => fakeNow,
      onAvailabilityChange,
    });
    cleanups.push(() => bridge.dispose());

    const r1 = bridge.registerHost({ supported: true, platform: "darwin" });
    expect(r1).toEqual({ supported: true, platform: "darwin", changed: true });
    expect(bridge.supported).toBe(true);
    expect(bridge.platform).toBe("darwin");
    expect(bridge.registeredAt).toBe(1_000_000);
    expect(bridge.hasActiveSseHost()).toBe(true);
    expect(onAvailabilityChange).toHaveBeenCalledTimes(1);
    expect(onAvailabilityChange).toHaveBeenLastCalledWith(true);

    // Re-registering with the same readiness refreshes timestamp without duplicate capability push
    fakeNow += 4_000;
    const r2 = bridge.registerHost({ supported: true, platform: "darwin" });
    expect(r2.changed).toBe(false);
    expect(bridge.registeredAt).toBe(1_004_000);
    expect(onAvailabilityChange).toHaveBeenCalledTimes(1);

    // Exceeding configured TTL marks host inactive
    fakeNow += 15_000;
    expect(bridge.hasActiveSseHost()).toBe(false);

    // Explicit unregister resets state cleanly
    const r3 = bridge.registerHost({ supported: false });
    expect(r3.supported).toBe(false);
    expect(bridge.supported).toBe(false);
    expect(bridge.registeredAt).toBe(0);
  });

  it("times out pending rd_probe and rd_offer requests with error rd_reply and cleans up timers on reply/dispose", async () => {
    const bridge = new RemoteDesktopBridge({
      probeTimeoutMs: 60,
      offerTimeoutMs: 90,
    });
    cleanups.push(() => bridge.dispose());

    bridge.registerHost({ supported: true, platform: "win32" });
    const sent: Array<Record<string, unknown>> = [];
    const broadcasted: Array<Record<string, unknown>> = [];
    bridge.on("remote_desktop", (f: Record<string, unknown>) => broadcasted.push(f));

    bridge.handleServerFrame({ type: "rd_probe", req_id: "probe-timeout" }, (m) => sent.push(m));
    bridge.handleServerFrame({ type: "rd_offer", req_id: "offer-timeout", session_id: "s-to", sdp: "v=0" }, (m) => sent.push(m));
    bridge.handleServerFrame({ type: "rd_probe", req_id: "probe-replied" }, (m) => sent.push(m));
    expect(bridge.pendingCount).toBe(3);
    expect(broadcasted).toHaveLength(3);

    // Reply immediately to probe-replied before timeout fires
    const replied = bridge.handleHostReply(
      "probe-replied",
      { ok: true, supported: true, displays: [{ id: "d1", label: "Main" }] },
      (m) => sent.push(m),
    );
    expect(replied).toBe(true);
    expect(bridge.pendingCount).toBe(2);

    await waitFor(() => sent.length >= 3, 1_500);
    expect(bridge.pendingCount).toBe(0);

    expect(sent[0]).toEqual({
      type: "rd_reply",
      req_id: "probe-replied",
      ok: true,
      supported: true,
      displays: [{ id: "d1", label: "Main" }],
    });
    expect(sent.slice(1)).toEqual(
      expect.arrayContaining([
        { type: "rd_reply", req_id: "probe-timeout", ok: false, error: RD_TIMEOUT_ERROR },
        { type: "rd_reply", req_id: "offer-timeout", ok: false, error: RD_TIMEOUT_ERROR },
      ]),
    );

    // Ensure dispose cancels any still-pending timers without firing late replies
    bridge.handleServerFrame({ type: "rd_probe", req_id: "probe-disposed" }, (m) => sent.push(m));
    expect(bridge.pendingCount).toBe(1);
    bridge.dispose();
    expect(bridge.pendingCount).toBe(0);
    await new Promise((r) => setTimeout(r, 120));
    expect(sent.some((m) => m.req_id === "probe-disposed")).toBe(false);
  });

  it("enforces allowlist in handleHostEmit", () => {
    const bridge = new RemoteDesktopBridge();
    cleanups.push(() => bridge.dispose());
    const sent: Array<Record<string, unknown>> = [];

    for (const type of ["rd_ice", "rd_state", "rd_displays", "rd_ended"] as const) {
      expect(bridge.handleHostEmit({ type, session_id: "s1" }, (m) => sent.push(m))).toBe(true);
    }
    for (const forbidden of ["rd_probe", "rd_offer", "rd_reply", "task_finished", "agent_capabilities", ""]) {
      expect(bridge.handleHostEmit({ type: forbidden, session_id: "s1" }, (m) => sent.push(m))).toBe(false);
    }
    expect(sent.map((m) => m.type)).toEqual(["rd_ice", "rd_state", "rd_displays", "rd_ended"]);
  });
});

describe("capabilities & NON_QUEUED_OFFLINE_TYPES integration", () => {
  it("only advertises remote_desktop feature when remoteDesktopSupported is true without breaking defaults", async () => {
    const envDefault = await probeEnvironmentFingerprint();
    expect(envDefault.features).not.toContain("remote_desktop");

    const envEnabled = await probeEnvironmentFingerprint(undefined, { remoteDesktopSupported: true });
    expect(envEnabled.features).toContain("remote_desktop");

    const tmpHome = mkdtempSync(join(tmpdir(), "memento-rd-caps-"));
    cleanups.push(() => rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const capsDefault = await probeCapabilities(tmpHome, { force: true });
    expect(capsDefault.environment?.features).not.toContain("remote_desktop");

    // Must not return stale false-cached entry when remoteDesktopSupported switches to true
    const capsEnabled = await probeCapabilities(tmpHome, { remoteDesktopSupported: true });
    expect(capsEnabled.environment?.features).toContain("remote_desktop");

    // And switching back to false must not return stale true-cached entry
    const capsDisabledAgain = await probeCapabilities(tmpHome, { remoteDesktopSupported: false });
    expect(capsDisabledAgain.environment?.features).not.toContain("remote_desktop");
  });

  it("includes every rd_* frame type in NON_QUEUED_OFFLINE_TYPES and drops them when WS is offline", () => {
    const expectedTypes = [
      "rd_reply",
      "rd_ice",
      "rd_state",
      "rd_displays",
      "rd_ended",
      "rd_probe",
      "rd_offer",
      "rd_control",
      "rd_close",
    ];
    for (const t of expectedTypes) {
      expect(NON_QUEUED_OFFLINE_TYPES.has(t), `${t} missing from NON_QUEUED_OFFLINE_TYPES`).toBe(true);
    }

    const client = new WsTaskClient(makeConfig("http://127.0.0.1:1"), () => {}, () => {}, {
      probeQuotas: async () => makeQuotaReport(),
      probeCapabilities: async () => ({}),
    });
    cleanups.push(() => client.dispose());

    for (const t of expectedTypes) {
      client.sendJson({ type: t, session_id: "offline-s1", req_id: "offline-req" });
    }
    const outbox = (client as unknown as { pendingOutbox: Array<Record<string, unknown>> }).pendingOutbox;
    expect(outbox).toHaveLength(0);
  });
});

describe("LocalApi + Daemon + WsTaskClient end-to-end Remote Desktop bridge", () => {
  it("bridges WS rd_probe/rd_offer/rd_ice/rd_control/rd_close <-> loopback SSE <-> POST reply/emit and re-reports capabilities", async () => {
    const srv = await startMockWsServer();
    const home = mkdtempSync(join(tmpdir(), "memento-rd-e2e-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const daemon = new Daemon();
    const ws = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      staleTimeoutMs: 120_000,
      remoteDesktopBridge: daemon.remoteDesktopBridge,
      probeQuotas: async () => makeQuotaReport(),
      probeCapabilities: async (_home, opts): Promise<Capabilities> => ({
        environment: {
          platform: "darwin",
          features: ["fs_browse", ...(opts?.remoteDesktopSupported ? ["remote_desktop"] : [])],
        },
      }),
    });
    cleanups.push(() => ws.dispose());
    cleanups.push(() => daemon.remoteDesktopBridge.dispose());
    // Attach ws to daemon so availability changes and reply/emit route through this live WS socket
    (daemon as unknown as { ws: WsTaskClient }).ws = ws;
    void ws.start();

    await waitFor(() => srv.sockets.length === 1 && srv.received.some((m) => m.type === "agent_capabilities"));
    const firstCaps = srv.received.find((m) => m.type === "agent_capabilities")!;
    expect((firstCaps.capabilities as Capabilities).environment?.features).not.toContain("remote_desktop");

    const api = new LocalApi(daemon, home);
    cleanups.push(() => api.stop());
    const info: LocalApiInfo = await api.start(0);
    const base = `http://127.0.0.1:${info.port}`;
    const authHeaders = {
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
    };

    // Auth and Origin checks on new endpoints
    expect((await fetch(`${base}/remote-desktop/register`, { method: "POST" })).status).toBe(401);
    expect(
      (
        await fetch(`${base}/remote-desktop/register`, {
          method: "POST",
          headers: { ...authHeaders, Origin: "https://evil.example" },
          body: JSON.stringify({ supported: true }),
        })
      ).status,
    ).toBe(403);

    // Before host registration, WS rd_probe returns immediate unsupported rd_reply
    srv.sockets[0]!.send(JSON.stringify({ type: "rd_probe", req_id: "before-reg" }));
    await waitFor(() => srv.received.some((m) => m.type === "rd_reply" && m.req_id === "before-reg"));
    expect(srv.received.find((m) => m.type === "rd_reply" && m.req_id === "before-reg")).toEqual({
      type: "rd_reply",
      req_id: "before-reg",
      ok: false,
      supported: false,
      error: RD_UNSUPPORTED_ERROR,
    });

    // Open SSE stream to mimic desktop host listening on GET /events
    const sse = await openSseStream(base, info.token);
    await waitFor(() => sse.events.some((e) => e.event === "status"));

    // Register desktop host -> should return { ok: true, supported: true } and trigger agent_capabilities push with "remote_desktop"
    const regRes = await fetch(`${base}/remote-desktop/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ supported: true, platform: "darwin" }),
    });
    expect(regRes.status).toBe(200);
    expect(await regRes.json()).toEqual({ ok: true, supported: true });

    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length >= 2);
    const secondCaps = srv.received.filter((m) => m.type === "agent_capabilities")[1]!;
    expect((secondCaps.capabilities as Capabilities).environment?.features).toContain("remote_desktop");

    // Server sends rd_offer -> desktop receives SSE event: remote_desktop -> desktop POSTs /remote-desktop/reply -> WS receives rd_reply
    const offerFrame = {
      type: "rd_offer",
      req_id: "offer-42",
      session_id: "sess-42",
      sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
      display_id: "display-1",
    };
    srv.sockets[0]!.send(JSON.stringify(offerFrame));

    await waitFor(() =>
      sse.events.some(
        (e) =>
          e.event === "remote_desktop" &&
          (e.data as Record<string, unknown>).type === "rd_offer" &&
          (e.data as Record<string, unknown>).req_id === "offer-42",
      ),
    );
    const receivedOffer = sse.events.find(
      (e) => e.event === "remote_desktop" && (e.data as Record<string, unknown>).req_id === "offer-42",
    )!;
    expect(receivedOffer.data).toEqual(offerFrame);

    const replyRes = await fetch(`${base}/remote-desktop/reply`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        req_id: "offer-42",
        payload: { ok: true, sdp: "v=0\r\nanswer\r\n", session_id: "sess-42" },
      }),
    });
    expect(replyRes.status).toBe(200);
    expect(await replyRes.json()).toEqual({ ok: true });

    await waitFor(() => srv.received.some((m) => m.type === "rd_reply" && m.req_id === "offer-42"));
    expect(srv.received.find((m) => m.type === "rd_reply" && m.req_id === "offer-42")).toEqual({
      type: "rd_reply",
      req_id: "offer-42",
      ok: true,
      sdp: "v=0\r\nanswer\r\n",
      session_id: "sess-42",
    });

    // Server sends rd_ice, rd_control, rd_close -> all forwarded to SSE
    srv.sockets[0]!.send(JSON.stringify({ type: "rd_ice", session_id: "sess-42", candidate: { candidate: "c1" } }));
    srv.sockets[0]!.send(JSON.stringify({ type: "rd_control", session_id: "sess-42", input: { type: "wake_display" } }));
    srv.sockets[0]!.send(JSON.stringify({ type: "rd_close", session_id: "sess-42", reason: "viewer_closed" }));

    await waitFor(() => {
      const types = sse.events
        .filter((e) => e.event === "remote_desktop")
        .map((e) => (e.data as Record<string, unknown>).type);
      return types.includes("rd_ice") && types.includes("rd_control") && types.includes("rd_close");
    });

    // Desktop emits allowed events via POST /remote-desktop/emit -> forwarded to WS
    const iceEmit = await fetch(`${base}/remote-desktop/emit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ type: "rd_ice", session_id: "sess-42", candidate: { candidate: "host-cand" } }),
    });
    expect(iceEmit.status).toBe(200);
    expect(await iceEmit.json()).toEqual({ ok: true });

    const endedEmit = await fetch(`${base}/remote-desktop/emit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ type: "rd_ended", session_id: "sess-42", reason: "host_stopped" }),
    });
    expect(endedEmit.status).toBe(200);
    expect(await endedEmit.json()).toEqual({ ok: true });

    await waitFor(
      () =>
        srv.received.some((m) => m.type === "rd_ice" && m.session_id === "sess-42") &&
        srv.received.some((m) => m.type === "rd_ended" && m.session_id === "sess-42"),
    );

    // Desktop emit with disallowed event type -> rejected with 400 and not sent to WS
    const badEmit = await fetch(`${base}/remote-desktop/emit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ type: "task_finished", session_id: "sess-42" }),
    });
    expect(badEmit.status).toBe(400);
    expect(srv.received.some((m) => m.type === "task_finished")).toBe(false);

    // Closing SSE stream removes remote_desktop listener from daemon to prevent leaks
    expect(daemon.listenerCount("remote_desktop")).toBe(1);
    await sse.close();
    await waitFor(() => daemon.listenerCount("remote_desktop") === 0, 2_000);

    // Unregistering host re-reports capabilities without remote_desktop
    const unregRes = await fetch(`${base}/remote-desktop/register`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ supported: false }),
    });
    expect(unregRes.status).toBe(200);
    expect(await unregRes.json()).toEqual({ ok: true, supported: false });

    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length >= 3);
    const thirdCaps = srv.received.filter((m) => m.type === "agent_capabilities")[2]!;
    expect((thirdCaps.capabilities as Capabilities).environment?.features).not.toContain("remote_desktop");
  }, 15_000);
});
