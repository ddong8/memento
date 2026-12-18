import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import {
  buildPairingUrl,
  clearTailscaleCache,
  DEFAULT_LAN_PORT,
  DEFAULT_RELAY_SERVER_URL,
  DEFAULT_UI_ORIGIN,
  deriveTunnelId,
  deriveUiOriginForRelay,
  detectTailscaleServe,
  isAllowedCorsOrigin,
  LanForwarder,
  MobileConnectManager,
  RelayTunnelClient,
} from "../src/mobile-connect";

describe("desktop mobile-connect (LAN forwarder + stateless relay client + pairing)", () => {
  let localServer: http.Server;
  let localPort = 0;
  let abortedSseCount = 0;

  beforeAll(async () => {
    localServer = http.createServer(async (req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/api/auth/pair/create" && req.method === "POST") {
        if (req.headers.authorization !== "Bearer local-jwt") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ detail: "Unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "pairCode_1234567890abcdef", expires_in: 90 }));
        return;
      }
      if (req.url === "/api/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            origin: req.headers.origin ?? null,
          }),
        );
        return;
      }
      if (req.url === "/api/fwd-headers") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            xff: req.headers["x-forwarded-for"] ?? null,
            proto: req.headers["x-forwarded-proto"] ?? null,
            host: req.headers["x-forwarded-host"] ?? null,
          }),
        );
        return;
      }
      if (req.url === "/api/big") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        const payload = Buffer.alloc(600 * 1024, 0x61);
        res.end(payload);
        return;
      }
      if (req.url === "/api/events/stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: first\n\n");
        const timer = setTimeout(() => {
          res.write("data: second\n\n");
          res.end();
        }, 25);
        req.on("close", () => {
          clearTimeout(timer);
          if (!res.writableEnded) abortedSseCount++;
        });
        return;
      }
      if (req.url === "/api/events/hang") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: open\n\n");
        req.on("close", () => {
          abortedSseCount++;
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    localPort = (localServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
  });

  it("LanForwarder proxies HTTP, SSE, and handles CORS preflight for mem.ihasy.com & LAN origins", async () => {
    const fwd = new LanForwarder();
    const port = await fwd.start(`http://127.0.0.1:${localPort}`, 0);
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: "https://mem.ihasy.com" },
      });
      expect(health.status).toBe(200);
      expect(health.headers.get("access-control-allow-origin")).toBe("https://mem.ihasy.com");
      expect(await health.json()).toEqual({ status: "ok" });

      const preflight = await fetch(`http://127.0.0.1:${port}/api/echo`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://192.168.1.99:8771",
          "Access-Control-Request-Method": "POST",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("http://192.168.1.99:8771");

      const post = await fetch(`http://127.0.0.1:${port}/api/echo`, {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://mem.ihasy.com" },
        body: JSON.stringify({ hello: "lan" }),
      });
      expect(post.status).toBe(200);
      expect(await post.json()).toEqual({ body: { hello: "lan" }, origin: null });

      const sse = await fetch(`http://127.0.0.1:${port}/api/events/stream`);
      expect(sse.status).toBe(200);
      expect(await sse.text()).toBe("data: first\n\ndata: second\n\n");
    } finally {
      await fwd.stop();
    }
  });

  it("RelayTunnelClient connects to WSS relay, streams HTTP/SSE to localhost, and honors req_abort", async () => {
    const relaySrv = http.createServer();
    const wss = new WebSocketServer({ server: relaySrv, path: "/api/relay/connect" });
    let serverWs: import("ws").WebSocket | null = null;
    const framesByReq = new Map<string, Record<string, unknown>[]>();
    const endWaiters = new Map<string, () => void>();
    const headWaiters = new Map<string, () => void>();

    wss.on("connection", (ws) => {
      serverWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "auth") {
          ws.send(JSON.stringify({ type: "ready", tunnelId: deriveTunnelId(String(msg.secret)) }));
          return;
        }
        const reqId = String(msg.reqId || "");
        if (!reqId) return;
        const arr = framesByReq.get(reqId) ?? [];
        arr.push(msg);
        framesByReq.set(reqId, arr);
        if (msg.type === "res_head") headWaiters.get(reqId)?.();
        if (msg.type === "res_end") endWaiters.get(reqId)?.();
      });
    });

    await new Promise<void>((resolve) => relaySrv.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relaySrv.address() as AddressInfo).port;
    const secret = "a".repeat(64);
    const client = new RelayTunnelClient(`http://127.0.0.1:${relayPort}`, secret, `http://127.0.0.1:${localPort}`);

    try {
      client.start();
      const ready = await client.waitUntilReady(3000);
      expect(ready).toBe(true);
      expect(client.status.state).toBe("connected");
      expect(client.status.tunnelId).toBe(deriveTunnelId(secret));

      // 1) POST JSON
      const req1 = "req-post-1";
      const done1 = new Promise<void>((r) => endWaiters.set(req1, r));
      serverWs!.send(JSON.stringify({ type: "req_head", reqId: req1, method: "POST", path: "/api/echo", headers: { "content-type": "application/json", origin: "https://mem.ihasy.com" } }));
      serverWs!.send(JSON.stringify({ type: "req_chunk", reqId: req1, b64: Buffer.from(JSON.stringify({ ok: 1 })).toString("base64") }));
      serverWs!.send(JSON.stringify({ type: "req_end", reqId: req1 }));
      await done1;
      const body1 = Buffer.concat(
        (framesByReq.get(req1) || []).filter((f) => f.type === "res_chunk").map((f) => Buffer.from(String(f.b64), "base64")),
      ).toString("utf8");
      expect(JSON.parse(body1)).toEqual({ body: { ok: 1 }, origin: null });

      // 2) SSE stream + client abort cleanup
      const beforeAborts = abortedSseCount;
      const req2 = "req-sse-abort";
      const head2 = new Promise<void>((r) => headWaiters.set(req2, r));
      serverWs!.send(JSON.stringify({ type: "req_head", reqId: req2, method: "GET", path: "/api/events/hang", headers: {} }));
      serverWs!.send(JSON.stringify({ type: "req_end", reqId: req2 }));
      await head2;
      serverWs!.send(JSON.stringify({ type: "req_abort", reqId: req2 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(abortedSseCount).toBeGreaterThan(beforeAborts);
    } finally {
      client.stop();
      wss.close();
      await new Promise<void>((resolve) => relaySrv.close(() => resolve()));
    }
  });

  it("MobileConnectManager persists secret stably and builds compact pairing URLs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-mc-"));
    try {
      const m1 = new MobileConnectManager(dir);
      // Point relay to unreachable loopback port so unit tests never touch external networks
      await m1.update({ enabled: false, relayServerUrl: "http://127.0.0.1:1", relayEnabled: false }, `http://127.0.0.1:${localPort}`);
      const pairRes = await m1.createPairing(`http://127.0.0.1:${localPort}`, "local-jwt");
      expect(pairRes.ok).toBe(true);
      expect(pairRes.pairUrl).toContain("memento://pair?");
      expect(pairRes.pairUrl).toContain("code=pairCode_1234567890abcdef");
      const secret1 = m1.config.tunnelSecret;
      await m1.stop();

      const m2 = new MobileConnectManager(dir);
      expect(m2.config.tunnelSecret).toBe(secret1);
      expect(m2.config.enabled).toBe(true);
      await m2.stop();

      const url = buildPairingUrl({
        code: "abc",
        deviceName: "Mac-mini",
        lanUrl: "http://192.168.1.5:8771/",
        tsUrl: "https://mac.tail.ts.net/",
        relayApiUrl: "https://mem.ihasy.com/api/relay/t/t_1234567890123456789012/",
        uiOrigin: "https://mem.ihasy.com/",
      });
      expect(url).toBe(
        "memento://pair?v=1&code=abc&name=Mac-mini&lan=http%3A%2F%2F192.168.1.5%3A8771&ts=https%3A%2F%2Fmac.tail.ts.net&relay=https%3A%2F%2Fmem.ihasy.com%2Fapi%2Frelay%2Ft%2Ft_1234567890123456789012&ui=https%3A%2F%2Fmem.ihasy.com",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults relay to isolated relay.ihasy.com paired with mem.ihasy.com UI while preserving custom self-hosted URLs", () => {
    expect(DEFAULT_LAN_PORT).toBe(8772);
    expect(DEFAULT_RELAY_SERVER_URL).toBe("https://relay.ihasy.com");
    expect(DEFAULT_UI_ORIGIN).toBe("https://mem.ihasy.com");
    expect(deriveUiOriginForRelay("https://relay.ihasy.com")).toBe("https://mem.ihasy.com");
    expect(deriveUiOriginForRelay("https://selfhost.example.com/")).toBe("https://selfhost.example.com");
    const dir = mkdtempSync(join(tmpdir(), "memento-mc-port-"));
    try {
      const fresh = new MobileConnectManager(dir);
      expect(fresh.config.lanPort).toBe(8772);
      expect(fresh.config.relayServerUrl).toBe("https://relay.ihasy.com");

      // Saved legacy default mem.ihasy.com migrates cleanly to dedicated relay.ihasy.com
      writeFileSync(
        join(dir, "mobile-connect.json"),
        JSON.stringify({
          enabled: false,
          lanEnabled: true,
          relayEnabled: true,
          relayServerUrl: "https://mem.ihasy.com",
          tunnelSecret: "d".repeat(64),
          lanPort: 8772,
        }),
      );
      const migrated = new MobileConnectManager(dir);
      expect(migrated.config.relayServerUrl).toBe("https://relay.ihasy.com");

      // Legacy saved custom config on 8771 remains respected
      writeFileSync(
        join(dir, "mobile-connect.json"),
        JSON.stringify({
          enabled: false,
          lanEnabled: true,
          relayEnabled: false,
          relayServerUrl: "https://relay.custom.example.com",
          tunnelSecret: "b".repeat(64),
          lanPort: 8771,
        }),
      );
      const legacy = new MobileConnectManager(dir);
      expect(legacy.config.lanPort).toBe(8771);
      expect(legacy.config.relayServerUrl).toBe("https://relay.custom.example.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("LanForwarder allows dynamic relayServerUrl CORS origin, forwards X-Forwarded-*, rejects cross-origin WS, and closes active SSE on stop()", async () => {
    const customOrigin = "https://relay.corp.example.com";
    expect(isAllowedCorsOrigin(customOrigin)).toBe(false);
    expect(isAllowedCorsOrigin(customOrigin, [customOrigin])).toBe(true);
    expect(isAllowedCorsOrigin("https://evil.example.com", [customOrigin])).toBe(false);

    const fwd = new LanForwarder();
    const port = await fwd.start(`http://127.0.0.1:${localPort}`, 0, { allowedOrigins: [customOrigin] });
    try {
      // Dynamic CORS origin & X-Forwarded-* headers
      const res = await fetch(`http://127.0.0.1:${port}/api/fwd-headers`, {
        headers: { Origin: customOrigin },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe(customOrigin);
      const fwdInfo = (await res.json()) as { xff: string | null; proto: string | null; host: string | null };
      expect(fwdInfo.xff).toBeTruthy();
      expect(fwdInfo.proto).toBe("http");
      expect(fwdInfo.host).toContain(String(port));

      // Cross-origin WebSocket upgrade must be rejected with 403 Forbidden
      const wsResp = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1", () => {
          sock.write(
            [
              "GET /api/ws HTTP/1.1",
              `Host: 127.0.0.1:${port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "Origin: https://evil.example.com",
              "",
              "",
            ].join("\r\n"),
          );
        });
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        sock.on("close", () => resolve(data));
        sock.on("error", reject);
      });
      expect(wsResp).toContain("403 Forbidden");

      // Active SSE connection: aborting client aborts upstream via res.on("close")
      const beforeAbort = abortedSseCount;
      const sseCtrl = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${port}/api/events/hang`, { signal: sseCtrl.signal });
      const sseReader = sseRes.body!.getReader();
      await sseReader.read();
      sseCtrl.abort();
      await new Promise((r) => setTimeout(r, 80));
      expect(abortedSseCount).toBeGreaterThan(beforeAbort);

      // Active SSE still open when stop() is called must not hang shutdown
      const hangRes = await fetch(`http://127.0.0.1:${port}/api/events/hang`);
      const hangReader = hangRes.body!.getReader();
      await hangReader.read();
      const t0 = Date.now();
      await fwd.stop();
      expect(Date.now() - t0).toBeLessThan(1500);
      await hangReader.cancel().catch(() => {});
    } finally {
      await fwd.stop();
    }
  });

  it("RelayTunnelClient enforces heartbeat pong timeout reconnect, incoming cap (503), and backpressure on big streams", async () => {
    const relaySrv = http.createServer();
    const wss = new WebSocketServer({ server: relaySrv, path: "/api/relay/connect" });
    let connectionCount = 0;
    let replyToPing = true;
    let serverWs: import("ws").WebSocket | null = null;
    const framesByReq = new Map<string, Record<string, unknown>[]>();
    const endWaiters = new Map<string, () => void>();
    const errWaiters = new Map<string, (msg: Record<string, unknown>) => void>();

    wss.on("connection", (ws) => {
      connectionCount += 1;
      serverWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "auth") {
          ws.send(JSON.stringify({ type: "ready", tunnelId: deriveTunnelId(String(msg.secret)) }));
          return;
        }
        if (msg.type === "ping") {
          if (replyToPing) ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        const reqId = String(msg.reqId || "");
        if (!reqId) return;
        const arr = framesByReq.get(reqId) ?? [];
        arr.push(msg);
        framesByReq.set(reqId, arr);
        if (msg.type === "res_end") endWaiters.get(reqId)?.();
        if (msg.type === "res_error") errWaiters.get(reqId)?.(msg);
      });
    });

    await new Promise<void>((resolve) => relaySrv.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relaySrv.address() as AddressInfo).port;
    const client = new RelayTunnelClient(`http://127.0.0.1:${relayPort}`, "c".repeat(64), `http://127.0.0.1:${localPort}`, {
      pingIntervalMs: 60,
      pongTimeoutMs: 140,
      maxIncomingRequests: 2,
      backpressureHighWaterBytes: 1024,
      backpressureLowWaterBytes: 256,
    });

    try {
      client.start();
      expect(await client.waitUntilReady(2000)).toBe(true);
      expect(connectionCount).toBe(1);

      // 1) Incoming concurrency cap returns 503 on 3rd pending req_head
      serverWs!.send(JSON.stringify({ type: "req_head", reqId: "cap-1", method: "POST", path: "/api/echo", headers: {} }));
      serverWs!.send(JSON.stringify({ type: "req_head", reqId: "cap-2", method: "POST", path: "/api/echo", headers: {} }));
      const err3 = new Promise<Record<string, unknown>>((r) => errWaiters.set("cap-3", r));
      serverWs!.send(JSON.stringify({ type: "req_head", reqId: "cap-3", method: "POST", path: "/api/echo", headers: {} }));
      const errFrame = await err3;
      expect(errFrame.status).toBe(503);
      // Clean up the 2 pending heads
      serverWs!.send(JSON.stringify({ type: "req_abort", reqId: "cap-1" }));
      serverWs!.send(JSON.stringify({ type: "req_abort", reqId: "cap-2" }));

      // 2) Large streamed payload (600KB) completes intact under tight backpressure watermark
      const bigDone = new Promise<void>((r) => endWaiters.set("req-big", r));
      serverWs!.send(JSON.stringify({ type: "req_head", reqId: "req-big", method: "GET", path: "/api/big", headers: {} }));
      serverWs!.send(JSON.stringify({ type: "req_end", reqId: "req-big" }));
      await bigDone;
      const receivedBytes = (framesByReq.get("req-big") || [])
        .filter((f) => f.type === "res_chunk")
        .reduce((acc, f) => acc + Buffer.from(String(f.b64), "base64").length, 0);
      expect(receivedBytes).toBe(600 * 1024);

      // 3) Simulate half-open NAT drop (stop answering pings) -> client must terminate and reconnect
      replyToPing = false;
      const deadline = Date.now() + 3000;
      while (connectionCount < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(connectionCount).toBeGreaterThanOrEqual(2);
    } finally {
      client.stop();
      wss.close();
      await new Promise<void>((resolve) => relaySrv.close(() => resolve()));
    }
  });

  it("detectTailscaleServe caches probes for 30s TTL and refreshes after expiration", async () => {
    clearTailscaleCache();
    let now = 100_000;
    const runner = vi.fn(async () => ({
      bin: "tailscale",
      stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "mac.tailnet.ts.net." } }),
    }));
    const execBin = vi.fn(async () => JSON.stringify({ Web: { "mac.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8770" } } } } }));

    const first = await detectTailscaleServe(8770, { now: () => now, runner, execBin });
    expect(first).toEqual({ installed: true, running: true, dnsName: "mac.tailnet.ts.net", serveUrl: "https://mac.tailnet.ts.net" });
    expect(runner).toHaveBeenCalledTimes(1);

    // Within 30s TTL: served from cache without shelling out again
    now += 15_000;
    const second = await detectTailscaleServe(8770, { now: () => now, runner, execBin });
    expect(second).toEqual(first);
    expect(runner).toHaveBeenCalledTimes(1);

    // Past 30s TTL: refreshes
    now += 20_000;
    await detectTailscaleServe(8770, { now: () => now, runner, execBin });
    expect(runner).toHaveBeenCalledTimes(2);
    clearTailscaleCache();
  });
});
