import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import type { Capabilities } from "../src/capabilities.js";
import type { CollectorConfig } from "../src/config.js";
import type { DeviceQuotasReport } from "../src/quotas.js";
import { capabilitiesPayloadSignature, WsTaskClient } from "../src/ws-client.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeConfig(serverUrl: string): CollectorConfig {
  return {
    serverUrl,
    token: "test-daemon-token",
    deviceId: "dev-cap-dedupe",
    deviceName: "cap-dedupe-mac",
    platform: "Darwin",
    extraWatchDirs: [],
  };
}

function makeQuotaReport(): DeviceQuotasReport {
  return {
    timestamp: new Date().toISOString(),
    tools: {
      claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: 90 },
    },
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

async function startWsServer() {
  const received: Array<Record<string, unknown>> = [];
  const sockets: WebSocket[] = [];
  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: "connected", device_name: "cap-dedupe-srv" }));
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

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("WsTaskClient capability payload signature & deduplication (v1.0.237)", () => {
  it("capabilitiesPayloadSignature is deterministic regardless of object key ordering and detects real changes", () => {
    const sigA = capabilitiesPayloadSignature({
      claude: { available: true, models: ["opus", "sonnet"] },
      environment: { arch: "arm64", platform: "darwin" },
    });
    const sigB = capabilitiesPayloadSignature({
      environment: { platform: "darwin", arch: "arm64" },
      claude: { models: ["opus", "sonnet"], available: true },
    });
    const sigC = capabilitiesPayloadSignature({
      claude: { available: true, models: ["opus", "sonnet"] },
      codex: { available: true },
      environment: { arch: "arm64", platform: "darwin" },
    });
    expect(sigA).toBe(sigB);
    expect(sigA).not.toBe(sigC);
  });

  it("skips periodic agent_capabilities resends when unchanged, sends on change, honors force, and resets signature on reconnect", async () => {
    const srv = await startWsServer();
    let probeCount = 0;
    let currentCaps: Capabilities = {
      claude: { available: true, version: "1.0.0" },
      environment: { platform: "darwin", arch: "arm64" },
    };

    const client = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 15, // 12 pings (~180ms) triggers periodic non-force reportCapabilities()
      staleTimeoutMs: 10_000,
      probeQuotas: async () => makeQuotaReport(),
      probeCapabilities: async (): Promise<Capabilities> => {
        probeCount++;
        // Return freshly cloned object with reversed keys to verify canonical signature comparison
        const entries = Object.entries(currentCaps);
        return Object.fromEntries(probeCount % 2 === 0 ? entries.reverse() : entries);
      },
    });
    cleanups.push(() => client.dispose());
    void client.start();

    // 1) Initial WS connect sends agent_capabilities once
    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length === 1, 2_000);

    // 2) Wait for at least 2 periodic 12-ping cycles (>24 pings): probe runs, but unchanged payload is NOT re-sent!
    await waitFor(() => probeCount >= 3, 2_500);
    await new Promise((r) => setTimeout(r, 80));
    expect(srv.received.filter((m) => m.type === "agent_capabilities")).toHaveLength(1);

    // 3) Actual capability change IS sent on the next periodic probe
    currentCaps = {
      ...currentCaps,
      codex: { available: true, version: "2.0.0" },
    };
    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length === 2, 2_500);

    // 4) Explicit server `get_agent_capabilities` (force=true) ALWAYS re-sends even when payload is unchanged
    srv.sockets[0]!.send(JSON.stringify({ type: "get_agent_capabilities" }));
    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length === 3, 2_000);

    // 5) Reconnecting resets signature so the fresh WS connection ALWAYS reports capabilities once
    srv.sockets[0]!.close();
    await waitFor(() => srv.sockets.length >= 2, 4_000);
    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length === 4, 2_000);
  }, 15_000);
});
