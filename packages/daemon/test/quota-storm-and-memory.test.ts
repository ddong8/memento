import { open } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { openBackgroundTasks, openBackgroundTasksFromFile } from "../src/antigravity.js";
import { scanClaudeSlugsFromFile, type Capabilities } from "../src/capabilities.js";
import type { CollectorConfig } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { IngestClient } from "../src/ingest.js";
import {
  agyUsageSummary,
  probeAntigravityCliQuota,
  registerQuotaRefreshWaveListener,
  resetAntigravityCliQuotaState,
  resetQuotaRefreshWaves,
  resetQuotasReportCache,
  triggerQuotaRefreshWave,
  type DeviceQuotasReport,
} from "../src/quotas.js";
import { TaskLogBuffer } from "../src/task-runner/log-buffer.js";
import { FileWatcher } from "../src/watcher.js";
import { readLongLine } from "../src/watcher/jsonl-lines.js";
import { WsTaskClient } from "../src/ws-client.js";

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix = "memento-opt-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeConfig(serverUrl: string): CollectorConfig {
  return {
    serverUrl,
    token: "tok-test",
    deviceId: "dev-opt-test",
    deviceName: "opt-test",
    platform: "Darwin",
    extraWatchDirs: [],
  };
}

function makeQuotaReport(pct: number, capturedAt = Date.now()): DeviceQuotasReport {
  return {
    timestamp: new Date(capturedAt).toISOString(),
    tools: {
      antigravity: {
        tool: "antigravity",
        name: "Google Antigravity",
        available: true,
        logged_in: true,
        remaining_percent: pct,
        details: { captured_at: capturedAt },
      },
      claude_code: { tool: "claude_code", name: "Claude Code", available: true, remaining_percent: pct },
      codex: { tool: "codex", name: "OpenAI Codex", available: true, remaining_percent: pct },
      workbuddy: { tool: "workbuddy", name: "WorkBuddy", available: true, remaining_percent: null },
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
    ws.send(JSON.stringify({ type: "connected", device_name: "opt-srv" }));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(msg);
        if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // ignore malformed frames in test server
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
        // ignore already closed test socket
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
  resetQuotaRefreshWaves();
  resetQuotasReportCache();
  resetAntigravityCliQuotaState();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Quota push storm prevention & capability inflight serialization", () => {
  it("collapses a burst of 10 simultaneous onRefreshed callbacks into a single throttled agent_quotas WS push and skips unchanged duplicates", async () => {
    const srv = await startWsServer();
    let currentPct = 80;
    let probeCalls = 0;
    let savedOnRefreshed: (() => void) | undefined;

    const client = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      quotaDebounceMs: 40,
      quotaPushCooldownMs: 60,
      quotaDedupWindowMs: 30_000,
      probeCapabilities: async () => ({ claude: { available: true } }),
      probeQuotas: async (_home, opts) => {
        probeCalls++;
        if (opts?.onRefreshed) savedOnRefreshed = opts.onRefreshed;
        return makeQuotaReport(currentPct, Date.now());
      },
    });
    cleanups.push(() => client.dispose());
    void client.start();

    await waitFor(() => srv.received.some((m) => m.type === "agent_quotas"), 2_000);
    expect(srv.received.filter((m) => m.type === "agent_quotas")).toHaveLength(1);
    expect(savedOnRefreshed).toBeDefined();

    // Update quota reading and fire 10 simultaneous onRefreshed callbacks -> must collapse into EXACTLY 1 additional push
    currentPct = 55;
    for (let i = 0; i < 10; i++) {
      savedOnRefreshed!();
    }

    await waitFor(() => srv.received.filter((m) => m.type === "agent_quotas").length >= 2, 2_000);
    // Give extra time to verify no trailing storm arrives
    await new Promise((r) => setTimeout(r, 150));
    const quotaFrames = srv.received.filter((m) => m.type === "agent_quotas");
    expect(quotaFrames).toHaveLength(2);
    expect(probeCalls).toBe(2);

    // Firing 10 more onRefreshed callbacks when the quota payload hasn't changed skips redundant WS send within dedup window
    for (let i = 0; i < 10; i++) {
      savedOnRefreshed!();
    }
    await new Promise((r) => setTimeout(r, 180));
    expect(srv.received.filter((m) => m.type === "agent_quotas")).toHaveLength(2);
  });

  it("collapses 10 concurrent get_agent_quotas frames during a slow forced probe into ONE WS push, while still honoring explicit refresh even with unchanged payload", async () => {
    const srv = await startWsServer();
    let blockingProbeCalls = 0;
    let releaseSlowProbe: (() => void) | undefined;

    const client = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      quotaDebounceMs: 30,
      quotaPushCooldownMs: 30,
      quotaDedupWindowMs: 30_000,
      probeCapabilities: async () => ({ claude: { available: true } }),
      probeQuotas: async (_home, opts) => {
        if (opts?.force && opts?.nonBlocking === false) {
          blockingProbeCalls++;
          await new Promise<void>((resolve) => {
            releaseSlowProbe = resolve;
          });
        }
        return makeQuotaReport(90, 1_700_000_000_000);
      },
    });
    cleanups.push(() => client.dispose());
    void client.start();

    await waitFor(() => srv.received.some((m) => m.type === "agent_quotas"), 2_000);
    expect(srv.received.filter((m) => m.type === "agent_quotas")).toHaveLength(1);

    // Send 10 concurrent get_agent_quotas frames back-to-back while the forced probe is in flight
    const ws = srv.sockets[0]!;
    for (let i = 0; i < 10; i++) {
      ws.send(JSON.stringify({ type: "get_agent_quotas" }));
    }

    await waitFor(() => releaseSlowProbe !== undefined, 2_000);
    // All 10 requests share the single in-flight probe
    expect(blockingProbeCalls).toBe(1);
    releaseSlowProbe!();

    await waitFor(() => srv.received.filter((m) => m.type === "agent_quotas").length >= 2, 2_000);
    await new Promise((r) => setTimeout(r, 100));
    // Explicit server request pushed ONCE (not 10 times in 1ms, and not suppressed by payload dedup!)
    expect(srv.received.filter((m) => m.type === "agent_quotas")).toHaveLength(2);
    expect(blockingProbeCalls).toBe(1);
  });

  it("clears pending quota refresh debounce timers immediately on WebSocket disconnect and dispose", async () => {
    const srv = await startWsServer();
    let savedOnRefreshed: (() => void) | undefined;
    let probeCalls = 0;

    const client = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      quotaDebounceMs: 120,
      quotaPushCooldownMs: 120,
      probeCapabilities: async () => ({ claude: { available: true } }),
      probeQuotas: async (_home, opts) => {
        probeCalls++;
        if (opts?.onRefreshed) savedOnRefreshed = opts.onRefreshed;
        return makeQuotaReport(70 + probeCalls);
      },
    });
    cleanups.push(() => client.dispose());
    void client.start();

    await waitFor(() => srv.received.some((m) => m.type === "agent_quotas"), 2_000);
    expect(savedOnRefreshed).toBeDefined();

    // Arm the refresh debounce timer, then close the server socket (disconnect) -> timer must be cleared
    savedOnRefreshed!();
    const internal = client as unknown as { quotaRefreshTimer?: NodeJS.Timeout };
    expect(internal.quotaRefreshTimer).toBeDefined();

    srv.sockets[0]!.close();
    await waitFor(() => internal.quotaRefreshTimer === undefined, 2_000);

    // Reconnect and re-arm, then verify dispose() also clears the timer cleanly
    await waitFor(() => srv.sockets.length >= 2 && client.connected, 4_000);
    await waitFor(() => srv.received.filter((m) => m.type === "agent_quotas").length >= 2, 2_000);
    savedOnRefreshed!();
    expect(internal.quotaRefreshTimer).toBeDefined();

    client.dispose();
    expect(internal.quotaRefreshTimer).toBeUndefined();

    const probesAtDispose = probeCalls;
    await new Promise((r) => setTimeout(r, 200));
    expect(probeCalls).toBe(probesAtDispose);
  });

  it("serializes concurrent reportCapabilities probes so overlapping requests do not run in parallel", async () => {
    const srv = await startWsServer();
    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    let totalProbes = 0;

    const client = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      probeQuotas: async () => makeQuotaReport(80),
      probeCapabilities: async (): Promise<Capabilities> => {
        totalProbes++;
        activeProbes++;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
        await new Promise((r) => setTimeout(r, 60));
        activeProbes--;
        return { claude: { available: true } };
      },
    });
    cleanups.push(() => client.dispose());
    void client.start();

    await waitFor(() => srv.received.some((m) => m.type === "agent_capabilities"), 2_000);
    const initialCount = totalProbes;

    // Blast 8 concurrent get_agent_capabilities requests
    const ws = srv.sockets[0]!;
    for (let i = 0; i < 8; i++) {
      ws.send(JSON.stringify({ type: "get_agent_capabilities" }));
    }

    await waitFor(() => srv.received.filter((m) => m.type === "agent_capabilities").length >= 2, 2_000);
    await new Promise((r) => setTimeout(r, 150));

    expect(maxConcurrentProbes).toBe(1);
    expect(totalProbes - initialCount).toBe(1);
    expect(srv.received.filter((m) => m.type === "agent_capabilities")).toHaveLength(2);
  });

  it("coalesces back-to-back quota refresh wave triggers in quotas.ts and deduplicates concurrent Antigravity background refreshes", async () => {
    const home = tempDir("memento-wave-");
    let listenerCalls = 0;
    const listener = () => {
      listenerCalls++;
    };
    const trigger = registerQuotaRefreshWaveListener(home, listener, 30);
    // Registering the same listener repeatedly + firing 10 rapid triggers collapses into 1 wave notification
    for (let i = 0; i < 10; i++) {
      registerQuotaRefreshWaveListener(home, listener, 30);
      trigger();
      triggerQuotaRefreshWave(home, 30);
    }
    await new Promise((r) => setTimeout(r, 80));
    expect(listenerCalls).toBe(1);

    // Concurrent nonBlocking Antigravity CLI probes start only ONE background usage refresh and notify once
    let bgUsageReads = 0;
    let agyNotifies = 0;
    const sampleUsage = agyUsageSummary(
      JSON.stringify({
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                description: "Models within this group: Gemini 4 Neon",
                buckets: [{ window: "5h", remaining_fraction: 0.9, reset_time: "2099-01-01T00:00:00Z" }],
              },
            ],
          },
        },
      }),
    );
    const onRefreshed = () => {
      agyNotifies++;
    };
    await Promise.all(
      Array.from({ length: 6 }, () =>
        probeAntigravityCliQuota(home, {
          nonBlocking: true,
          onRefreshed,
          deps: {
            readAccessToken: async () => undefined,
            readUsage: async () => {
              bgUsageReads++;
              await new Promise((r) => setTimeout(r, 40));
              return sampleUsage;
            },
            readModels: async () => [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
          },
        }),
      ),
    );
    await waitFor(() => agyNotifies >= 1, 2_000);
    await new Promise((r) => setTimeout(r, 60));
    expect(bgUsageReads).toBe(1);
    expect(agyNotifies).toBe(1);
  });
});

describe("Memory-bounding, streaming, and concurrency fixes", () => {
  it("scanClaudeSlugsFromFile finds boundary-spanning slugs in small chunks and deduplicates symlinks by inode", async () => {
    const dir = tempDir("memento-scan-slugs-");
    const target = join(dir, "claude-native-bin");
    const link = join(dir, "claude-symlink");
    // Place one slug right across the 1024-byte chunk boundary and surround with filler bytes
    const prefix = "X".repeat(1012);
    const boundarySlug = 'firstParty:"claude-opus-5-5"';
    const secondSlug = 'id:"claude-sonnet-5-5"';
    const payload = prefix + boundarySlug + "Y".repeat(3000) + secondSlug + "Z".repeat(2000);
    writeFileSync(target, payload, "latin1");
    symlinkSync(target, link);

    const directSlugs = await scanClaudeSlugsFromFile(target, { chunkBytes: 1024, bypassCache: true });
    expect(directSlugs).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]));

    // Symlink and real target share the exact same inode cache entry
    const cachedTarget = await scanClaudeSlugsFromFile(target, { chunkBytes: 1024 });
    const cachedLink = await scanClaudeSlugsFromFile(link, { chunkBytes: 1024 });
    expect(cachedLink).toBe(cachedTarget);
  });

  it("openBackgroundTasksFromFile streams multi-chunk UTF-8 JSONL identically to in-memory openBackgroundTasks", () => {
    const dir = tempDir("memento-bg-stream-");
    const file = join(dir, "transcript_full.jsonl");
    const since = Date.parse("2026-12-20T10:00:00Z");
    const cid = "11111111-2222-3333-4444-555555555555";
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-20T10:00:05Z",
        content: `Created At: 2026-12-20T10:00:05Z\nTool is running as a background task with task id: ${cid}/task-1\nTask Description: 构建测试`,
      }),
      // Large filler line with multi-byte Chinese characters to force multiple 4 KB chunk splits
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-20T10:00:06Z",
        content: "中文输出片段".repeat(2500),
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-20T10:00:10Z",
        content: `Created At: 2026-12-20T10:00:10Z\nTool is running as a background task with task id: ${cid}/task-2`,
      }),
      JSON.stringify({
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-20T10:00:15Z",
        content: `[Message] sender=${cid}/task-1 content=Task id "${cid}/task-1" finished with result`,
      }),
    ];
    const fullText = `${lines.join("\n")}\n`;
    writeFileSync(file, fullText, "utf8");

    const streamed = openBackgroundTasksFromFile(file, since, cid, undefined, 4096);
    const inMem = openBackgroundTasks(fullText, since, cid);
    expect(streamed).toEqual([`${cid}/task-2`]);
    expect(streamed).toEqual(inMem);
  });

  it("TaskLogBuffer enforces character budget while keeping monotonic seq and latest chunks", () => {
    const buf = new TaskLogBuffer(100, 100);
    const t = "task-cap";
    buf.nextChunk(t, "stdout", "a".repeat(40), true); // seq 1, chars 40
    buf.nextChunk(t, "stdout", "b".repeat(40), true); // seq 2, chars 80
    buf.nextChunk(t, "stdout", "c".repeat(40), true); // seq 3, chars 120 -> evicts seq 1 (chars 80)
    buf.nextChunk(t, "stderr", "d".repeat(40), true); // seq 4, chars 120 -> evicts seq 2 (chars 80)

    const all = buf.getBuffered(t, 1);
    expect(all.map((m) => m.seq)).toEqual([3, 4]);
    expect(buf.getBuffered(t, 4).map((m) => m.seq)).toEqual([4]);
    expect(buf.stdoutSoFar(t)).toBe("c".repeat(40));
  });

  it("WsTaskClient excludes ephemeral RPC frames from offline pendingOutbox and bounds total outbox bytes while preserving task_finished", () => {
    const client = new WsTaskClient(makeConfig("http://127.0.0.1:9"));
    cleanups.push(() => client.dispose());
    const outbox = (client as unknown as { pendingOutbox: Record<string, unknown>[] }).pendingOutbox;

    // Disconnected: ephemeral file_chunk_resp & agent_quotas must NOT enter pendingOutbox
    client.sendJson({ type: "file_chunk_resp", req_id: "r1", data_b64: "A".repeat(2_000_000), bytes_read: 1_500_000 });
    client.sendJson({ type: "agent_quotas", quotas: makeQuotaReport(50) });
    expect(outbox).toHaveLength(0);

    // Critical task_finished is never evicted even when large task_chunks exceed the 16 MB outbox byte budget
    client.sendJson({ type: "task_finished", task_id: "t-important", status: "succeeded", exit_code: 0 });
    for (let i = 1; i <= 12; i++) {
      client.sendJson({ type: "task_chunk", task_id: "t-big", stream: "stdout", seq: i, text: "X".repeat(2 * 1024 * 1024) });
    }
    expect(outbox.some((m) => m.type === "task_finished" && m.task_id === "t-important")).toBe(true);
    expect(outbox.length).toBeLessThan(10);
  });

  it("Daemon.uploadLogs reads only the trailing tail of a large desktop-daemon.log without losing the latest lines", async () => {
    const home = tempDir("memento-daemon-log-");
    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    cleanups.push(() => {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
    });

    const logDir = join(home, ".memento", "logs");
    mkdirSync(logDir, { recursive: true });
    // Write ~400 KB of log lines (> 256 KB tail budget)
    const lines: string[] = [];
    for (let i = 1; i <= 5000; i++) {
      lines.push(`2026-12-20T12:00:00.000Z [12:00:00] line-${String(i).padStart(5, "0")} ${"x".repeat(45)}`);
    }
    writeFileSync(join(logDir, "desktop-daemon.log"), `${lines.join("\n")}\n`, "utf8");

    const daemon = new Daemon();
    let uploadedLines: string[] = [];
    (daemon as unknown as { ingest: { uploadDeviceLog: (l: string[]) => Promise<boolean> } }).ingest = {
      uploadDeviceLog: async (l: string[]) => {
        uploadedLines = l;
        return true;
      },
    };
    await daemon.uploadLogs();

    const sepIdx = uploadedLines.indexOf("---- daemon (this run) ----");
    expect(sepIdx).toBe(400);
    expect(uploadedLines[sepIdx - 1]).toContain("line-05000");
    expect(uploadedLines[0]).toContain("line-04601");
  });

  it("FileWatcher bounds concurrent directory scans and deduplicates overlapping scan requests", async () => {
    const home = tempDir("memento-scan-conc-");
    const fakeIngest = {
      ingestDocument: async () => ({ ok: true }),
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;
    const watcher = new FileWatcher(makeConfig("http://127.0.0.1:9"), fakeIngest, () => {}, home);
    cleanups.push(() => watcher.dispose());

    let active = 0;
    let maxActive = 0;
    const scanned: string[] = [];
    const internals = watcher as unknown as {
      scan: (dir: string, toolId: string) => Promise<void>;
      scheduleScan: (dir: string, toolId: string) => void;
    };
    internals.scan = vi.fn(async (dir: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      scanned.push(dir);
      await new Promise((r) => setTimeout(r, 30));
      active--;
    });

    // Enqueue 6 distinct dirs + duplicate entries for dir-1 and dir-2
    for (let i = 1; i <= 6; i++) {
      internals.scheduleScan(`/fake/dir-${i}`, "claude_code");
    }
    internals.scheduleScan("/fake/dir-1", "claude_code");
    internals.scheduleScan("/fake/dir-2", "claude_code");

    await waitFor(() => scanned.length === 6 && active === 0, 2_000);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(scanned).toHaveLength(6);
  });

  it("IngestClient confirms gzip on first success and sends zero-copy compressed Uint8Array on subsequent uploads", async () => {
    const seenBodies: Array<{ encoding?: string; body: unknown }> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seenBodies.push({
        encoding: (init.headers as Record<string, string>)["Content-Encoding"],
        body: init.body,
      });
      return Response.json({ ok: true });
    }) as typeof fetch;

    const ingest = new IngestClient(makeConfig("https://mem.example.com"), () => {}, fetchImpl);
    const bigText = JSON.stringify({ role: "user", content: "hello ".repeat(3000) });

    // First upload confirms gzip support; second upload takes the steady-state fast path
    for (let i = 0; i < 2; i++) {
      const res = await ingest.ingestDocument({
        toolId: "claude_code",
        category: "conversation",
        contentType: "jsonl",
        relativePath: `projects/demo/s${i}.jsonl`,
        content: bigText,
        contentHash: `h${i}`,
        offset: 0,
        endOffset: bigText.length,
        mode: "full",
      });
      expect(res.ok).toBe(true);
    }

    expect(seenBodies).toHaveLength(2);
    for (const item of seenBodies) {
      expect(item.encoding).toBe("gzip");
      expect(item.body).toBeInstanceOf(Uint8Array);
      const decoded = JSON.parse(gunzipSync(item.body as Uint8Array).toString("utf8")) as { content: string };
      expect(decoded.content).toBe(bigText);
    }
  });

  it("readLongLine reads multi-chunk lines cleanly without retaining oversized slabs", async () => {
    const dir = tempDir("memento-long-line-");
    const file = join(dir, "long.jsonl");
    const longLine = JSON.stringify({ type: "user", payload: "A".repeat(700_000) });
    const content = `${longLine}\n{"type":"assistant","text":"ok"}\n`;
    writeFileSync(file, content, "utf8");

    const fh = await open(file, "r");
    try {
      const st = await fh.stat();
      const got = await readLongLine(fh, 0, st.size);
      expect(got).not.toBeNull();
      expect(got!.consumed).toBe(Buffer.byteLength(`${longLine}\n`, "utf8"));
      expect(got!.bytes.toString("utf8")).toBe(`${longLine}\n`);
    } finally {
      await fh.close();
    }
  });

  it("WsTaskClient.handleFileChunk bounds read concurrency and sizes allocation to actual remaining file bytes", async () => {
    const dir = tempDir("memento-file-chunk-");
    const file = join(dir, "sample.bin");
    writeFileSync(file, "0123456789abcdef", "utf8");

    const srv = await startWsServer();
    const client = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, {
      pingIntervalMs: 60_000,
      probeCapabilities: async () => ({}),
      probeQuotas: async () => makeQuotaReport(90),
    });
    cleanups.push(() => client.dispose());
    void client.start();
    await waitFor(() => client.connected, 2_000);

    // Send 8 concurrent file_chunk_req asking for 8 MB on a 16-byte file from offset 10
    const ws = srv.sockets[0]!;
    for (let i = 0; i < 8; i++) {
      ws.send(JSON.stringify({ type: "file_chunk_req", req_id: `req-${i}`, path: file, offset: 10, length: 8 * 1024 * 1024 }));
    }
    await waitFor(() => srv.received.filter((m) => m.type === "file_chunk_resp").length === 8, 2_000);
    const resps = srv.received.filter((m) => m.type === "file_chunk_resp");
    for (const r of resps) {
      expect(r.bytes_read).toBe(6);
      expect(Buffer.from(String(r.data_b64), "base64").toString("utf8")).toBe("abcdef");
    }
  });
});
