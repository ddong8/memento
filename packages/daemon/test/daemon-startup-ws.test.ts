import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// "从云服务器版切换到单机版，单机版的检测不到本机设备已经在线，需要按command + R刷新几遍才能检测到" (2026-12-05):
// Daemon.start() used to await discoverAll() + reportDiscovery() before constructing and starting WsTaskClient,
// leaving /api/agent/quotas and device WS offline for several seconds while scanning disk tools.
describe("daemon startup task WebSocket ordering", () => {
  it("starts WsTaskClient immediately after sendHeartbeat, before awaiting discoverAll", () => {
    const src = readFileSync(join(__dirname, "../src/daemon.ts"), "utf8");
    const hbIdx = src.indexOf("ingest.sendHeartbeat()");
    const wsStartIdx = src.indexOf("void this.ws.start()");
    const discoverIdx = src.indexOf("this.tools = await discoverAll()");
    expect(hbIdx).toBeGreaterThan(-1);
    expect(wsStartIdx).toBeGreaterThan(hbIdx);
    expect(discoverIdx).toBeGreaterThan(wsStartIdx);
  });
});
