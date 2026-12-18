import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import type { CollectorConfig } from "../src/config.js";
import { ServerRoute } from "../src/server-route.js";
import { WsTaskClient } from "../src/ws-client.js";

function makeConfig(serverUrl: string): CollectorConfig {
  return {
    serverUrl,
    token: "tok-test",
    deviceId: "dev-ws-test",
    deviceName: "ws-test",
    platform: "Darwin",
    extraWatchDirs: [],
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("WsTaskClient pong liveness, LAN fallback, reroute timeout, and probeConnection", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function startWsServer(opts?: {
    answerPing?: boolean;
    lanKey?: string;
    onConnect?: (ws: WebSocket, index: number) => void;
  }) {
    let count = 0;
    const sockets: WebSocket[] = [];
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/ingest/lan-hello" && opts?.lanKey) {
        const challenge = url.searchParams.get("challenge") ?? "";
        const proof = createHmac("sha256", opts.lanKey).update(challenge).digest("hex");
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ proof }));
        return;
      }
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      const idx = ++count;
      sockets.push(ws);
      ws.send(JSON.stringify({ type: "connected", device_name: `srv-${idx}` }));
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as { type?: string };
          if (msg.type === "ping" && opts?.answerPing) {
            ws.send(JSON.stringify({ type: "pong" }));
          }
        } catch {
          // ignore
        }
      });
      opts?.onConnect?.(ws, idx);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      for (const s of sockets) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });
    return { url, sockets, getConnectionCount: () => count };
  }

  it("terminates a silent zombie LAN socket past staleTimeoutMs and falls back to the public URL", async () => {
    const lanKey = "lan-secret-key";
    // LAN server connects once, sends initial `connected`, then goes completely silent (never answers ping)
    const lanSrv = await startWsServer({ answerPing: false, lanKey });
    // Public server answers pings cleanly
    const pubSrv = await startWsServer({ answerPing: true });

    const logs: string[] = [];
    const client = new WsTaskClient(makeConfig(pubSrv.url), (m) => logs.push(m), () => {}, {
      pingIntervalMs: 50,
      staleTimeoutMs: 120,
      rerouteCloseGraceMs: 200,
    });
    cleanups.push(() => client.dispose());

    const route = new ServerRoute(pubSrv.url, "dev-ws-test", (m) => logs.push(m), () => client.reroute());
    await route.update({ urls: [lanSrv.url], key: lanKey });
    expect(route.onLan).toBe(true);
    client.useRoute(route);

    void client.start();

    // First connects over LAN, then stale detection terminates it, drops LAN, and reconnects to public server
    await waitFor(() => lanSrv.getConnectionCount() >= 1, 3_000);
    await waitFor(() => !route.onLan && pubSrv.getConnectionCount() >= 1, 4_000);

    expect(route.onLan).toBe(false);
    expect(pubSrv.getConnectionCount()).toBeGreaterThanOrEqual(1);
    expect(logs.some((l) => l.includes("terminating zombie socket"))).toBe(true);
    expect(logs.some((l) => l.includes("Back to the public server URL"))).toBe(true);
  });

  it("probeConnection returns alive on healthy socket, and force-terminates + immediately reconnects a silent zombie socket", async () => {
    let answerPing = true;
    const srv = await startWsServer({ answerPing: false });
    // Intercept connections to dynamically toggle ping replies
    srv.sockets.length = 0;

    let connCount = 0;
    const server = createServer((_req, res) => res.writeHead(404).end());
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      connCount++;
      ws.send(JSON.stringify({ type: "connected", device_name: "probe-srv" }));
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as { type?: string };
          if (msg.type === "ping" && answerPing) {
            ws.send(JSON.stringify({ type: "pong" }));
          }
        } catch {
          // ignore
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    });

    const client = new WsTaskClient(makeConfig(url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      staleTimeoutMs: 120_000,
      probeTimeoutMs: 150,
    });
    cleanups.push(() => client.dispose());
    void client.start();

    await waitFor(() => connCount === 1 && client.connected, 3_000);

    // 1) Healthy socket replies to ping -> alive
    const healthy = await client.probeConnection(500);
    expect(healthy.ok).toBe(true);
    expect(healthy.action).toBe("alive");
    expect(typeof healthy.latencyMs).toBe("number");

    // 2) Simulate silent half-open zombie socket (no pong) -> terminates and immediately reconnects (connCount -> 2)
    answerPing = false;
    const t0 = Date.now();
    const stale = await client.probeConnection(120);
    expect(stale).toEqual({ ok: false, action: "reconnecting" });

    answerPing = true;
    await waitFor(() => connCount >= 2 && client.connected, 1_500);
    // Immediate reconnect skipped the 1.5s default backoff
    expect(Date.now() - t0).toBeLessThan(1_200);
  });

  it("reroute() falls back to ws.terminate() when close handshake stalls beyond rerouteCloseGraceMs", async () => {
    const client = new WsTaskClient(makeConfig("http://127.0.0.1:9"), () => {}, () => {}, {
      rerouteCloseGraceMs: 80,
    });
    let closedCalled = false;
    let terminatedCalled = false;
    const fakeWs = {
      readyState: 1, // OPEN
      once: () => {},
      close: () => {
        closedCalled = true;
        // Intentionally never emits "close" (simulates half-open TCP socket)
      },
      terminate: () => {
        terminatedCalled = true;
        fakeWs.readyState = 3; // CLOSED
      },
    };
    const internal = client as unknown as { ws: unknown; viaLan: boolean; route: { onLan: boolean } };
    internal.ws = fakeWs;
    internal.viaLan = true;
    internal.route = { onLan: false };

    client.reroute();
    expect(closedCalled).toBe(true);
    expect(terminatedCalled).toBe(false);

    await waitFor(() => terminatedCalled, 1_000);
    expect(terminatedCalled).toBe(true);
    client.dispose();
  });
});
