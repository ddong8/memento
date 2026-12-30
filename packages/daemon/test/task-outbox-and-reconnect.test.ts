import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { CodexStreamParser } from "../src/agent-stream.js";
import type { CollectorConfig } from "../src/config.js";
import {
  isEphemeralTaskId,
  MAX_AGE_MS,
  MAX_RESEND_ATTEMPTS,
  sanitizeOutboxSegment,
  TaskResultOutbox,
} from "../src/task-outbox.js";
import { WsTaskClient } from "../src/ws-client.js";

const DAEMON_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CODEX_RUNNER = join(DAEMON_ROOT, "assets", "codex_app.mjs");
const AGY_ACP_RUNNER = join(DAEMON_ROOT, "assets", "agy_acp.mjs");
const isWin = process.platform === "win32";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmp(prefix = "memento-outbox-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(serverUrl: string, deviceId = "dev-outbox-1"): CollectorConfig {
  return {
    serverUrl,
    token: "tok-outbox-test",
    deviceId,
    deviceName: "outbox-box",
    platform: "Darwin",
    extraWatchDirs: [],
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

async function startMockWsServer(opts?: {
  autoAck?: boolean;
  onMessage?: (msg: Record<string, unknown>, ws: WebSocket, connIndex: number) => void;
}) {
  const received: Array<{ connIndex: number; msg: Record<string, unknown> }> = [];
  const sockets: WebSocket[] = [];
  let connCount = 0;

  const server: Server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    const connIndex = ++connCount;
    sockets.push(ws);
    ws.send(JSON.stringify({ type: "connected", device_name: `mock-${connIndex}` }));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push({ connIndex, msg });
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
        }
        if (opts?.autoAck && msg.type === "task_finished" && typeof msg.task_id === "string") {
          ws.send(JSON.stringify({ type: "task_finished_ack", task_id: msg.task_id }));
        }
        opts?.onMessage?.(msg, ws, connIndex);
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
        // ignore
      }
    }
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { url, received, sockets, getConnCount: () => connCount };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("TaskResultOutbox security, bounds, and atomic disk persistence", () => {
  it("sanitizes deviceId and taskId against path traversal and sets restrictive POSIX permissions", () => {
    const root = makeTmp();
    const evilDevice = "../../etc/passwd";
    const evilTask = "../secret/../../task:1";

    expect(sanitizeOutboxSegment("normal-task_1.2")).toBe("normal-task_1.2");
    expect(sanitizeOutboxSegment(evilDevice)).not.toContain("..");
    expect(sanitizeOutboxSegment(evilDevice)).not.toContain("/");
    expect(sanitizeOutboxSegment(evilTask)).not.toContain("..");
    expect(sanitizeOutboxSegment(evilTask)).not.toContain("/");
    expect(isEphemeralTaskId("gitrpc-abc123")).toBe(true);
    expect(isEphemeralTaskId("task-abc123")).toBe(false);

    const outbox = new TaskResultOutbox({ deviceId: evilDevice, outboxDir: root });
    expect(resolve(outbox.dir).startsWith(`${resolve(root)}${sep}`)).toBe(true);

    const saved = outbox.save({ type: "task_finished", task_id: evilTask, status: "succeeded", stdout: "ok" });
    expect(saved).toBe(true);
    expect(outbox.pendingTaskIds()).toEqual([evilTask]);

    const files = readdirSync(outbox.dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/\.json$/);

    if (!isWin) {
      expect(statSync(outbox.dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(outbox.dir, files[0]!)).mode & 0o777).toBe(0o600);
    }
  });

  it("ignores ephemeral gitrpc-* results, prunes expired entries (>7d), and enforces entry count & byte caps", () => {
    const root = makeTmp();
    const outbox = new TaskResultOutbox({
      deviceId: "dev-bounds",
      outboxDir: root,
      maxEntries: 3,
      maxTotalBytes: 2_000,
    });

    // Ephemeral gitrpc-* tasks are never persisted
    expect(outbox.save({ type: "task_finished", task_id: "gitrpc-deadbeef01", status: "succeeded" })).toBe(false);
    expect(existsSync(outbox.dir)).toBe(false);

    // Corrupt files are safely pruned
    mkdirSync(outbox.dir, { recursive: true });
    writeFileSync(join(outbox.dir, "corrupt.json"), "{not-valid-json", "utf8");

    const baseTime = 1_700_000_000_000;
    // Save an entry that will be >7 days old at checkTime
    outbox.save({ type: "task_finished", task_id: "t-old", status: "succeeded", stdout: "old" }, baseTime);
    const checkTime = baseTime + MAX_AGE_MS + 10_000;
    expect(outbox.loadPending({ now: checkTime })).toEqual([]);

    // Entry count cap (3): oldest entry evicted first
    outbox.save({ type: "task_finished", task_id: "t-1", status: "succeeded", stdout: "1" }, checkTime + 1);
    outbox.save({ type: "task_finished", task_id: "t-2", status: "succeeded", stdout: "2" }, checkTime + 2);
    outbox.save({ type: "task_finished", task_id: "t-3", status: "succeeded", stdout: "3" }, checkTime + 3);
    outbox.save({ type: "task_finished", task_id: "t-4", status: "succeeded", stdout: "4" }, checkTime + 4);
    expect(outbox.pendingTaskIds(checkTime + 5)).toEqual(["t-2", "t-3", "t-4"]);

    // Byte footprint cap (2000 bytes): oldest entries evicted to stay within total bytes
    outbox.save({ type: "task_finished", task_id: "t-big-1", status: "succeeded", stdout: "a".repeat(900) }, checkTime + 10);
    outbox.save({ type: "task_finished", task_id: "t-big-2", status: "succeeded", stdout: "b".repeat(900) }, checkTime + 11);
    const remaining = outbox.pendingTaskIds(checkTime + 12);
    expect(remaining).toContain("t-big-2");
    expect(remaining).not.toContain("t-2");
    expect(remaining.length).toBeLessThanOrEqual(2);
  });
});

describe("WsTaskClient durable outbox lifecycle across restarts and acks", () => {
  it("persists offline task_finished across full WsTaskClient restart, reports it in running_tasks before ack, and deletes on task_finished_ack", async () => {
    const outboxDir = makeTmp();
    const srv = await startMockWsServer({ autoAck: false });

    // 1) Client 1 completes a task while completely offline, then disposes (simulating daemon restart)
    const client1 = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, { outboxDir });
    client1.sendJson({
      type: "task_finished",
      task_id: "task-offline-persist-1",
      status: "succeeded",
      exit_code: 0,
      stdout: "final answer from offline run",
    });
    // Ephemeral gitrpc-* must NOT be persisted to disk
    client1.sendJson({
      type: "task_finished",
      task_id: "gitrpc-ephemeral-99",
      status: "succeeded",
      stdout: "ephemeral diff",
    });
    expect(client1.resultOutbox.pendingTaskIds()).toEqual(["task-offline-persist-1"]);
    client1.dispose();

    // 2) Brand-new Client 2 starts pointing at the same outboxDir (queue a newer chunk before connecting)
    const client2 = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, { outboxDir });
    cleanups.push(() => client2.dispose());
    client2.sendJson({ type: "task_chunk", task_id: "task-new-2", stream: "stdout", seq: 1, text: "newer chunk" });
    void client2.start();

    await waitFor(
      () =>
        srv.received.some((r) => r.msg.type === "task_finished" && r.msg.task_id === "task-offline-persist-1") &&
        srv.received.some((r) => r.msg.type === "running_tasks"),
      3_000,
    );

    const conn1Msgs = srv.received.filter((r) => r.connIndex === 1).map((r) => r.msg);
    const finishedIdx = conn1Msgs.findIndex((m) => m.type === "task_finished" && m.task_id === "task-offline-persist-1");
    const chunkIdx = conn1Msgs.findIndex((m) => m.type === "task_chunk" && m.task_id === "task-new-2");
    expect(finishedIdx).toBeGreaterThanOrEqual(0);
    expect(chunkIdx).toBeGreaterThan(finishedIdx);
    expect(conn1Msgs[finishedIdx]).toMatchObject({
      type: "task_finished",
      task_id: "task-offline-persist-1",
      status: "succeeded",
      stdout: "final answer from offline run",
    });
    // Ephemeral gitrpc-* was never persisted and never sent by Client 2
    expect(conn1Msgs.some((m) => m.task_id === "gitrpc-ephemeral-99")).toBe(false);

    // running_tasks MUST include the unacknowledged task_id so settleLostTasks never marks it failed
    const runningReport = conn1Msgs.find((m) => m.type === "running_tasks");
    expect(runningReport?.task_ids).toContain("task-offline-persist-1");

    // Disk file stays present while unacknowledged; sending another frame on the SAME socket does NOT re-send task_finished
    client2.sendJson({ type: "task_chunk", task_id: "task-new-2", stream: "stdout", seq: 2, text: "second chunk" });
    await waitFor(() => srv.received.some((r) => r.msg.type === "task_chunk" && r.msg.seq === 2), 2_000);
    expect(
      srv.received.filter((r) => r.msg.type === "task_finished" && r.msg.task_id === "task-offline-persist-1"),
    ).toHaveLength(1);
    expect(client2.resultOutbox.pendingTaskIds()).toEqual(["task-offline-persist-1"]);

    // 3) Server acknowledges task_finished -> disk file is immediately deleted
    srv.sockets[0]!.send(JSON.stringify({ type: "task_finished_ack", task_id: "task-offline-persist-1" }));
    await waitFor(() => client2.resultOutbox.pendingTaskIds().length === 0, 2_000);
    expect(readdirSync(client2.resultOutbox.dir).filter((f) => f.endsWith(".json"))).toHaveLength(0);
    client2.dispose();

    // 4) Subsequent Client 3 restart does NOT re-send the acknowledged task
    const client3 = new WsTaskClient(makeConfig(srv.url), () => {}, () => {}, { outboxDir });
    cleanups.push(() => client3.dispose());
    void client3.start();
    await waitFor(() => srv.received.some((r) => r.connIndex === 2 && r.msg.type === "running_tasks"), 3_000);

    const conn2Msgs = srv.received.filter((r) => r.connIndex === 2).map((r) => r.msg);
    expect(conn2Msgs.some((m) => m.type === "task_finished" && m.task_id === "task-offline-persist-1")).toBe(false);
    const conn2Running = conn2Msgs.find((m) => m.type === "running_tasks");
    expect(conn2Running?.task_ids).not.toContain("task-offline-persist-1");
  });

  it("supports MEMENTO_TASK_OUTBOX_DIR env override and expires unacked entries after MAX_RESEND_ATTEMPTS reconnect cycles", async () => {
    const envDir = makeTmp();
    const prevEnv = process.env.MEMENTO_TASK_OUTBOX_DIR;
    process.env.MEMENTO_TASK_OUTBOX_DIR = envDir;
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env.MEMENTO_TASK_OUTBOX_DIR;
      else process.env.MEMENTO_TASK_OUTBOX_DIR = prevEnv;
    });

    const srv = await startMockWsServer({ autoAck: false });
    const client = new WsTaskClient(makeConfig(srv.url, "dev-legacy-srv"));
    cleanups.push(() => client.dispose());

    // Simulate an offline completion persisted via MEMENTO_TASK_OUTBOX_DIR
    client.sendJson({ type: "task_finished", task_id: "task-legacy-unacked", status: "succeeded", stdout: "legacy" });
    expect(client.resultOutbox.dir).toBe(join(envDir, "dev-legacy-srv"));

    // Drive initial send + MAX_RESEND_ATTEMPTS reconnects on a mock WS without ack
    const makeFakeWs = (sent: Record<string, unknown>[]) => ({
      readyState: 1,
      send: (raw: string) => sent.push(JSON.parse(raw) as Record<string, unknown>),
      close: () => {},
      terminate: () => {},
      removeAllListeners: () => {},
    });

    const internal = client as unknown as {
      ws: unknown;
      handleFrame: (raw: string) => void;
    };

    // Initial delivery + MAX_RESEND_ATTEMPTS reconnect deliveries should all transmit the frame
    for (let cycle = 0; cycle <= MAX_RESEND_ATTEMPTS; cycle++) {
      const sent: Record<string, unknown>[] = [];
      internal.ws = makeFakeWs(sent);
      internal.handleFrame(JSON.stringify({ type: "connected", device_name: `legacy-${cycle}` }));
      expect(sent.filter((m) => m.type === "task_finished" && m.task_id === "task-legacy-unacked")).toHaveLength(1);
    }

    // Reconnect cycle MAX_RESEND_ATTEMPTS + 1 expires and deletes the unacked file from disk
    const finalSent: Record<string, unknown>[] = [];
    internal.ws = makeFakeWs(finalSent);
    internal.handleFrame(JSON.stringify({ type: "connected", device_name: "legacy-expired" }));
    expect(finalSent.filter((m) => m.type === "task_finished" && m.task_id === "task-legacy-unacked")).toHaveLength(0);
    expect(client.resultOutbox.pendingTaskIds()).toEqual([]);
  });

  it("isolates persisted task_finished entries by serverOrigin so switching servers never leaks results", async () => {
    const outboxDir = makeTmp();
    const srvA = await startMockWsServer({ autoAck: false });
    const srvB = await startMockWsServer({ autoAck: false });

    const clientA = new WsTaskClient(makeConfig(srvA.url, "dev-multi-srv"), () => {}, () => {}, { outboxDir });
    clientA.sendJson({ type: "task_finished", task_id: "task-only-for-srv-a", status: "succeeded", stdout: "secret A" });
    clientA.dispose();

    // Connecting to a different server origin (srvB) must NOT deliver or expose srvA's unacked result
    const clientB = new WsTaskClient(makeConfig(srvB.url, "dev-multi-srv"), () => {}, () => {}, { outboxDir });
    cleanups.push(() => clientB.dispose());
    expect(clientB.resultOutbox.pendingTaskIds()).toEqual([]);
    void clientB.start();
    await waitFor(() => srvB.received.some((r) => r.msg.type === "running_tasks"), 3_000);
    expect(srvB.received.some((r) => r.msg.task_id === "task-only-for-srv-a")).toBe(false);

    // Reconnecting to srvA still delivers srvA's persisted task_finished
    const clientA2 = new WsTaskClient(makeConfig(srvA.url, "dev-multi-srv"), () => {}, () => {}, { outboxDir });
    cleanups.push(() => clientA2.dispose());
    expect(clientA2.resultOutbox.pendingTaskIds()).toEqual(["task-only-for-srv-a"]);
    void clientA2.start();
    await waitFor(() => srvA.received.some((r) => r.msg.type === "task_finished" && r.msg.task_id === "task-only-for-srv-a"), 3_000);
  });
});

describe("Transient reconnect error metadata in codex_app.mjs and agy_acp.mjs", () => {
  it.skipIf(isWin)("codex_app.mjs emits transient, retry_group, and incrementing retry_attempt on willRetry errors", async () => {
    const dir = makeTmp("memento-codex-retry-");
    const mockCodex = join(dir, "codex");
    writeFileSync(
      mockCodex,
      `#!/usr/bin/env node
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const notify = (method, params) => send({ method, params });
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th_retry" }, model: "gpt-5.4" } });
    else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu_retry" } } });
      notify("error", { threadId: "th_retry", willRetry: true, error: { message: "stream disconnected" } });
      notify("error", { threadId: "th_retry", willRetry: true, error: { message: "gateway 502" } });
      notify("item/agentMessage/delta", { threadId: "th_retry", itemId: "m1", delta: "已恢复。" });
      notify("item/completed", { threadId: "th_retry", item: { id: "m1", type: "agentMessage", text: "已恢复。" } });
      notify("error", { threadId: "th_retry", willRetry: true, error: { message: "transient rate limit" } });
      notify("error", { threadId: "th_retry", willRetry: true, error: { message: "upstream 503" } });
      notify("turn/completed", { threadId: "th_retry", turn: { id: "tu_retry", status: "completed" } });
    }
  }
});
`,
    );
    chmodSync(mockCodex, 0o755);

    const stdout = await new Promise<string>((resolveOut, reject) => {
      const child = spawn(process.execPath, [CODEX_RUNNER, "--codex", mockCodex, "--", "测试重连元数据"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (c: Buffer) => {
        out += c.toString("utf8");
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code !== 0) reject(new Error(`codex_app.mjs exited with ${code}`));
        else resolveOut(out);
      });
    });

    const parser = new CodexStreamParser();
    const events = stdout
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => parser.feed(l) ?? []);

    // Single brief attempt-1 blips ("stream disconnected", "transient rate limit") are absorbed silently;
    // sustained consecutive attempt-2 retries emit structured transient reconnect metadata.
    const retryErrors = events.filter((e) => e.kind === "error");
    expect(retryErrors).toEqual([
      {
        kind: "error",
        message: "Codex 请求暂忙或超时，正在自动重试（第 2 次）：gateway 502",
        transient: true,
        retry_group: "reconnect",
        retry_attempt: 2,
      },
      {
        kind: "error",
        message: "Codex 请求暂忙或超时，正在自动重试（第 2 次）：upstream 503",
        transient: true,
        retry_group: "reconnect",
        retry_attempt: 2,
      },
    ]);
    expect(events.filter((e) => e.kind === "thinking")).toHaveLength(2);
  }, 20_000);

  it.skipIf(isWin)("agy_acp.mjs emits transient, retry_group, and retry_attempt on transient ERROR_MESSAGE notices", async () => {
    const dir = makeTmp("memento-agy-retry-");
    const fakeHome = join(dir, "home");
    const cid = "22222222-3333-4444-8555-666666667777";
    const logsDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const fakeJs = join(dir, "fake-agy.mjs");
    const fakeBin = join(dir, "fake-agy");

    writeFileSync(
      fakeJs,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const transcriptPath = ${JSON.stringify(transcriptPath)};
const cid = ${JSON.stringify(cid)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: cid, update: u } });
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  const msg = JSON.parse(raw);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: cid, models: { availableModels: [], currentModelId: "gemini-3.5-pro" } } });
  } else if (msg.method === "session/prompt") {
    const now = new Date().toISOString();
    setTimeout(() => {
      appendFileSync(transcriptPath, JSON.stringify({
        step_index: 1,
        type: "ERROR_MESSAGE",
        status: "DONE",
        created_at: now,
        content: "503 No capacity available (attempt 1)",
      }) + "\\n");
    }, 60);
    setTimeout(() => {
      appendFileSync(transcriptPath, JSON.stringify({
        step_index: 2,
        type: "ERROR_MESSAGE",
        status: "DONE",
        created_at: now,
        content: "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded",
      }) + "\\n");
    }, 160);
    setTimeout(() => {
      appendFileSync(transcriptPath, JSON.stringify({
        step_index: 3,
        type: "ERROR_MESSAGE",
        status: "DONE",
        created_at: now,
        content: "503 No capacity available (attempt 3)",
      }) + "\\n");
    }, 340);
    setTimeout(() => {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "恢复完成" } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 5 } } });
    }, 600);
  }
});
`,
    );
    writeFileSync(fakeBin, `#!/bin/sh\nexec '${process.execPath}' '${fakeJs}' "$@"\n`);
    chmodSync(fakeBin, 0o755);

    const events = await new Promise<Array<Record<string, unknown>>>((resolveEvs, reject) => {
      const child = spawn(process.execPath, [AGY_ACP_RUNNER, "--agy", fakeBin, "--", "测试重连"], {
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const collected: Array<Record<string, unknown>> = [];
      let buf = "";
      child.stdout.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) {
          const t = l.trim();
          if (!t) continue;
          const parsed = JSON.parse(t) as { type?: string; event?: Record<string, unknown> };
          if (parsed.type === "memento_event" && parsed.event) collected.push(parsed.event);
        }
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`agy_acp.mjs exited with ${code}`));
        else resolveEvs(collected);
      });
    });

    const errors = events.filter((e) => e.kind === "error");
    expect(errors).toEqual([
      {
        kind: "error",
        message: "⚠ Antigravity 模型首字响应超时（第 1 次重试，单次等待 5m0s）— 上下文较长或含高清图/视频时会变慢，正在自动重试…",
        transient: true,
        retry_group: "reconnect",
        retry_attempt: 1,
      },
      {
        kind: "error",
        message: "⚠ Antigravity 接口暂时波动（第 3 次自动重试中）…",
        transient: true,
        retry_group: "reconnect",
        retry_attempt: 3,
      },
    ]);
  }, 20_000);
});
