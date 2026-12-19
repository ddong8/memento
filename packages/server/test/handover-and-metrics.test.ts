import { readFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetThrottledLogForTests } from "../src/lib/throttled-log";
import * as askRunsMod from "../src/services/ask-runs";
import {
  buildAnchorToolCallFrame,
  createReplayAnchorTracker,
  reconstructHandoverState,
  shouldDeferSiblingAdopt,
} from "../src/services/ask-run-remote";
import * as askStore from "../src/services/ask-store";
import { directAgentStream } from "../src/services/ask-stream";
import { metrics } from "../src/services/metrics";
import { runMetricsAnomalyCheck, SCHEDULED_JOBS } from "../src/services/scheduler";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "handover-metrics-test-secret-0123456789abcdef";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "collector-secret-0123456789abcdef",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_REMOTE_EXEC: "1",
    MEMENTO_BUILD_SHA: "sha-test-999",
    ...overrides,
  });
}

function makeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "tester@example.com",
    name: "Tester",
    role: "viewer",
    status: "active",
    collectorToken: "tok-tester",
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    avatarUrl: null,
    hashedPassword: null,
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    avatarSettings: {},
    ...overrides,
  };
}

function makeQueueDb(selectResults: unknown[][]): Db {
  let idx = 0;
  const makeSelectChain = () => {
    const result = selectResults[idx++] ?? [];
    const promise = Promise.resolve(result);
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: () => promise,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return chain;
  };
  return {
    select: () => makeSelectChain(),
    selectDistinct: () => makeSelectChain(),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    insert: () => ({ values: () => ({ returning: () => Promise.resolve([]) }) }),
  } as unknown as Db;
}

function streamEntry(seq: number, ev: Record<string, unknown>): [string, string[]] {
  return [`0-${seq}`, ["f", `data: ${JSON.stringify(ev)}\n\n`]];
}

describe("Zero-drop single-hop rolling handover helpers", () => {
  it("reconstructHandoverState restores streamedText, thinking, and merged liveEvents while ignoring stderr and foreign task_ids", () => {
    const entries: [string, string[]][] = [
      // Pre-dispatch banner (task_id: null) should be excluded when filtering by taskId
      streamEntry(1, { type: "task_chunk", task_id: null, stream: "stdout", text: "⚡ [跨设备续接]\n" }),
      // Matching stdout chunks
      streamEntry(2, { type: "task_chunk", task_id: "task-1", stream: "stdout", text: "第一段输出。" }),
      // Stderr chunk must be ignored
      streamEntry(3, { type: "task_chunk", task_id: "task-1", stream: "stderr", text: "npm warn noisy stderr\n" }),
      // Foreign task chunk and foreign task_event must be ignored
      streamEntry(4, { type: "task_chunk", task_id: "task-other", stream: "stdout", text: "FOREIGN TEXT" }),
      streamEntry(5, { type: "task_event", task_id: "task-other", event: { kind: "tool", id: "tool-x", name: "Bash" } }),
      // Thinking frames (typically have no task_id)
      streamEntry(6, { type: "thinking", text: "先检查日志，" }),
      streamEntry(7, { type: "thinking", text: "再定位根因。" }),
      // Tool start + tool update with same id should merge in place
      streamEntry(8, { type: "task_event", task_id: "task-1", event: { kind: "tool", id: "t1", name: "Read", status: "running" } }),
      streamEntry(9, { type: "task_event", task_id: "task-1", event: { kind: "tool", id: "t1", name: "Read", status: "done", detail: "app.ts" } }),
      streamEntry(10, { type: "task_event", task_id: "task-1", event: { kind: "tool", id: "t2", name: "Bash", status: "done" } }),
      // Second matching stdout chunk
      streamEntry(11, { type: "task_chunk", task_id: "task-1", stream: "stdout", text: "第二段输出。" }),
      // End marker without "f" field should be ignored safely
      ["1700000000000-0", ["end", "1"]],
    ];

    const state = reconstructHandoverState(entries, "task-1");
    expect(state.streamedText).toBe("第一段输出。第二段输出。");
    expect(state.thinking).toEqual(["先检查日志，", "再定位根因。"]);
    expect(state.liveEvents).toHaveLength(2);
    expect(state.liveEvents[0]).toEqual({ kind: "tool", id: "t1", name: "Read", status: "done", detail: "app.ts" });
    expect(state.liveEvents[1]).toEqual({ kind: "tool", id: "t2", name: "Bash", status: "done" });
  });

  it("reconstructHandoverState caps liveEvents to maxEvents and UTF-8 bytes to maxTextBytes without splitting characters", () => {
    const entries: [string, string[]][] = [];
    for (let i = 1; i <= 10; i++) {
      entries.push(streamEntry(i, { type: "task_event", task_id: "t-cap", event: { kind: "tool", id: `tool-${i}`, name: `Tool${i}` } }));
    }
    // Each Chinese character is 3 bytes in UTF-8 ("你好世界" = 12 bytes)
    entries.push(streamEntry(11, { type: "task_chunk", task_id: "t-cap", stream: "stdout", text: "你好世界" }));
    entries.push(streamEntry(12, { type: "task_chunk", task_id: "t-cap", stream: "stdout", text: "再见地球" }));

    const capped = reconstructHandoverState(entries, "t-cap", 3, 14);
    expect(capped.liveEvents).toHaveLength(3);
    expect(capped.liveEvents.map((e) => e.id)).toEqual(["tool-8", "tool-9", "tool-10"]);
    // 14 bytes fits "你好世界" (12 bytes) cleanly without splitting "再" (3 bytes)
    expect(Buffer.byteLength(capped.streamedText, "utf8")).toBeLessThanOrEqual(14);
    expect(capped.streamedText).toBe("你好世界");
    expect(capped.streamedText).not.toContain("\uFFFD");
  });

  it("reconstructHandoverState merges consecutive legacy thinking task_events so they never evict tool events", () => {
    const entries: [string, string[]][] = [
      streamEntry(1, { type: "task_event", task_id: "t1", event: { kind: "tool", id: "tool-1", name: "Bash", status: "done" } }),
      streamEntry(2, { type: "task_event", task_id: "t1", event: { kind: "thinking", text: "A" } }),
      streamEntry(3, { type: "task_event", task_id: "t1", event: { kind: "thinking", text: "B" } }),
      streamEntry(4, { type: "task_event", task_id: "t1", event: { kind: "thinking", text: "C" } }),
      streamEntry(5, { type: "task_event", task_id: "t1", event: { kind: "tool", id: "tool-2", name: "Read", status: "done" } }),
    ];
    const state = reconstructHandoverState(entries, "t1", 3);
    expect(state.liveEvents).toHaveLength(3);
    expect(state.liveEvents[0]).toMatchObject({ kind: "tool", id: "tool-1" });
    expect(state.liveEvents[1]).toMatchObject({ kind: "thinking", text: "ABC" });
    expect(state.liveEvents[2]).toMatchObject({ kind: "tool", id: "tool-2" });
  });

  it("buildAnchorToolCallFrame and createReplayAnchorTracker re-emit tool_call only when evicted or skipped on fromIndex=0 replay", () => {
    const anchor = buildAnchorToolCallFrame({
      call_id: "direct_anchor1",
      call: {
        id: "direct_anchor1",
        name: "run_on_device",
        device_name: "Mac mini",
        args: { action: "agent", binary: "antigravity" },
      },
    });
    expect(anchor).toBeTruthy();
    expect(anchor!.startsWith("data: ")).toBe(true);
    expect(anchor).not.toContain("id: ");

    // 1) Normal un-evicted direct stream: tool_call arrives at seq=2 -> zero extra anchors
    const normal = createReplayAnchorTracker(0, anchor);
    expect(normal(1, `data: ${JSON.stringify({ type: "sources", sources: [] })}\n\n`)).toBeNull();
    expect(normal(2, anchor!)).toBeNull();
    expect(normal(3, `data: ${JSON.stringify({ type: "task_event", event: { kind: "tool" } })}\n\n`)).toBeNull();

    // 2) Normal un-evicted orchestrator stream: thinking frames before seq=4 tool_call -> zero premature anchors
    const orch = createReplayAnchorTracker(0, anchor);
    expect(orch(1, `data: ${JSON.stringify({ type: "sources", sources: [] })}\n\n`)).toBeNull();
    expect(orch(2, `data: ${JSON.stringify({ type: "thinking", text: "a" })}\n\n`)).toBeNull();
    expect(orch(3, `data: ${JSON.stringify({ type: "thinking", text: "b" })}\n\n`)).toBeNull();
    expect(orch(4, anchor!)).toBeNull();

    // 3) Evicted stream starting at seq=501 (MAX_FRAMES dropped frames 1..500): emits anchor ONCE before seq=501
    const evicted = createReplayAnchorTracker(0, anchor);
    expect(evicted(501, `data: ${JSON.stringify({ type: "thinking", text: "tail" })}\n\n`)).toBe(anchor);
    expect(evicted(502, `data: ${JSON.stringify({ type: "task_chunk", text: "中文汇报" })}\n\n`)).toBeNull();

    // 4) Handover stream with task_progress first (seq=1): emits anchor ONCE right before task_progress
    const resumed = createReplayAnchorTracker(0, anchor);
    expect(resumed(1, `data: ${JSON.stringify({ type: "task_progress", status: "running" })}\n\n`)).toBe(anchor);
    expect(resumed(2, `data: ${JSON.stringify({ type: "task_chunk", text: "hi" })}\n\n`)).toBeNull();

    // 5) Incremental resume (fromIndex > 0): never re-emits anchor
    const incremental = createReplayAnchorTracker(10, anchor);
    expect(incremental(501, `data: ${JSON.stringify({ type: "task_chunk", text: "more" })}\n\n`)).toBeNull();
  });

  it("AskRun.stream(0) emits anchor tool_call before truncated local frames after frame eviction/handover", async () => {
    const user = makeUser({ role: "owner" });
    const settings = makeSettings();
    const deps = { settings, db: makeQueueDb([]), redis: () => null } as never;
    const reg = new askRunsMod.AskRunRegistry();
    const run = new askRunsMod.AskRun(deps, reg, {
      runId: "run-anchor-test",
      conversationId: "88888888-8888-4888-8888-888888888888",
      userId: user.id,
      question: "做微电影",
      frameOffset: 500,
      resume: {
        kind: "direct_agent",
        kwargs: {},
        checkpoint: {
          call_id: "direct_evicted",
          call: {
            id: "direct_evicted",
            name: "run_on_device",
            device_name: "haixing Mac mini",
            args: { action: "agent", binary: "antigravity" },
          },
        },
      },
    });
    run.start(async function* () {
      yield `data: ${JSON.stringify({ type: "thinking", text: "尾段思考" })}\n\n`;
      yield `data: ${JSON.stringify({ type: "task_event", task_id: "t-1", tool_call_id: "direct_evicted", event: { kind: "tool", id: "s1", name: "run_command", status: "done" } })}\n\n`;
      yield `data: ${JSON.stringify({ type: "task_chunk", task_id: "t-1", tool_call_id: "direct_evicted", action: "agent", binary: "antigravity", stream: "stdout", text: "阶段汇报" })}\n\n`;
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    }, user);
    await run.waitDone(2000);

    const frames: string[] = [];
    for await (const f of run.stream(0)) {
      if (!f.startsWith(":")) frames.push(f);
    }
    expect(frames).toHaveLength(5);
    // Frame 0 is the pure synthetic anchor (no id: cursor line)
    expect(frames[0]!.startsWith("data: ")).toBe(true);
    expect(JSON.parse(frames[0]!.slice(6))).toMatchObject({
      type: "tool_call",
      id: "direct_evicted",
      tool_call_id: "direct_evicted",
      name: "run_on_device",
    });
    // Subsequent frames keep exact monotonic SSE cursor IDs 501..504
    expect(frames.slice(1).map((f) => f.split("\n")[0])).toEqual(["id: 501", "id: 502", "id: 503", "id: 504"]);
  });

  it("shouldDeferSiblingAdopt distinguishes same-build old sibling vs new-build pod vs newer config-rollout pod", () => {
    const t0 = 1_700_000_000_000;
    // Same build, started within 10s of source (same-generation sibling in old ReplicaSet) -> defer
    expect(
      shouldDeferSiblingAdopt({
        myBuildSha: "sha-old",
        myStartedAt: t0 + 5_000,
        sourceBuildSha: "sha-old",
        sourceStartedAt: t0,
      }),
    ).toBe(true);
    // Same build, started slightly earlier than source -> defer
    expect(
      shouldDeferSiblingAdopt({
        myBuildSha: "sha-old",
        myStartedAt: t0 - 30_000,
        sourceBuildSha: "sha-old",
        sourceStartedAt: t0,
      }),
    ).toBe(true);
    // Different build SHA (new ReplicaSet pod during code release) -> adopt immediately
    expect(
      shouldDeferSiblingAdopt({
        myBuildSha: "sha-new",
        myStartedAt: t0 + 2_000,
        sourceBuildSha: "sha-old",
        sourceStartedAt: t0,
      }),
    ).toBe(false);
    // Same build SHA, but started >10s later (config-rollout / restart new pod) -> adopt immediately
    expect(
      shouldDeferSiblingAdopt({
        myBuildSha: "sha-old",
        myStartedAt: t0 + 45_000,
        sourceBuildSha: "sha-old",
        sourceStartedAt: t0,
      }),
    ).toBe(false);
    // Empty sourceBuildSha (legacy pod) -> adopt immediately
    expect(
      shouldDeferSiblingAdopt({
        myBuildSha: "sha-old",
        myStartedAt: t0,
        sourceBuildSha: "",
        sourceStartedAt: t0,
      }),
    ).toBe(false);
  });

  it("ask-runs.ts stays cleanly under 950 lines, re-exports all symbols, and main.ts drains askRuns before wss.close()", async () => {
    const [askRunsSrc, mainSrc] = await Promise.all([
      readFile(new URL("../src/services/ask-runs.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/main.ts", import.meta.url), "utf8"),
    ]);
    expect(askRunsSrc.split("\n").length).toBeLessThan(950);
    expect(typeof askRunsMod.AskRun).toBe("function");
    expect(typeof askRunsMod.RemoteRun).toBe("function");
    expect(typeof askRunsMod.AskRunRegistry).toBe("function");
    expect(typeof askRunsMod.RunConflict).toBe("function");
    expect(typeof askRunsMod.isPingFrame).toBe("function");
    expect(typeof askRunsMod.setStallSeconds).toBe("function");
    expect(typeof askRunsMod.reconstructHandoverState).toBe("function");
    expect(typeof askRunsMod.shouldDeferSiblingAdopt).toBe("function");

    const drainIdx = mainSrc.indexOf("await askRuns.drain().catch(() => {});");
    const wssCloseIdx = mainSrc.indexOf("wss.close();");
    const sseCloseIdx = mainSrc.indexOf("closeAllSseStreams();");
    const httpDrainIdx = mainSrc.indexOf("await closeHttpServerWithTimeout(");
    expect(drainIdx).toBeGreaterThan(-1);
    expect(wssCloseIdx).toBeGreaterThan(drainIdx);
    expect(sseCloseIdx).toBeGreaterThan(wssCloseIdx);
    expect(httpDrainIdx).toBeGreaterThan(sseCloseIdx);
  });
});

describe("directAgentStream resume with hydrated pre-handover checkpoint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves pre-handover streamed_text, thinking, and live_events when resumed task fails without final stdout/events", async () => {
    const user = makeUser({ role: "owner" });
    const settings = makeSettings();
    const taskId = "22222222-2222-4222-8222-222222222222";
    const convId = "33333333-3333-4333-8333-333333333333";

    // Select 1: resolveDeviceForUser -> machines lookup (returns [])
    // Select 2: deviceTasks lookup by taskId (finished with status=failed, empty stdout & events)
    const db = makeQueueDb([
      [],
      [
        {
          id: taskId,
          deviceId: "dev-mac",
          userId: user.id,
          action: "agent",
          status: "failed",
          exitCode: 137,
          stdout: "",
          stderr: "",
          error: "Process killed (OOM)",
          sessionId: null,
          alerts: [],
          events: [],
          finishedAt: new Date().toISOString(),
        },
      ],
    ]);

    let capturedPersist: Record<string, unknown> | null = null;
    vi.spyOn(askStore, "appendConversationTurns").mockImplementation(async (_db, _cid, opts) => {
      capturedPersist = opts as unknown as Record<string, unknown>;
      return { assistantCreatedAt: new Date().toISOString(), messageCount: 2 };
    });

    const frames: Record<string, unknown>[] = [];
    const deps = { settings, db, redis: () => null } as never;
    for await (const raw of directAgentStream(deps, user, {
      convId,
      question: "排查问题",
      device: "dev-mac",
      executionMode: "claude",
      resume: true,
      checkpoint: {
        task_id: taskId,
        call_id: "direct_12345678",
        user_created_at: "2026-12-18T00:00:00.000Z",
        started_at: Math.floor(Date.now() / 1000) - 30,
        streamed_text: "交接前已经定位到 Redis 阻塞根因。",
        thinking: ["检查 XREAD 连接池", "发现共享连接阻塞"],
        live_events: [
          { kind: "tool", id: "tool-1", name: "Read", status: "done", detail: "ask-runs.ts" },
          { kind: "tool", id: "tool-2", name: "Bash", status: "done", detail: "pytest" },
        ],
      },
    })) {
      if (raw.startsWith("data: ")) frames.push(JSON.parse(raw.slice(6)) as Record<string, unknown>);
    }

    const toolResultFrame = frames.find((f) => f.type === "tool_result");
    expect(toolResultFrame).toBeDefined();
    const res = toolResultFrame!.result as Record<string, unknown>;
    expect(res.status).toBe("failed");
    expect(res.stdout).toBe("交接前已经定位到 Redis 阻塞根因。");
    expect(Array.isArray(res.events)).toBe(true);
    expect((res.events as Record<string, unknown>[]).map((e) => e.id)).toEqual(["tool-1", "tool-2"]);

    expect(capturedPersist).not.toBeNull();
    expect(String(capturedPersist!.answer)).toContain("交接前已经定位到 Redis 阻塞根因。");
    expect(String(capturedPersist!.answer)).toContain("Process killed (OOM)");
    expect(capturedPersist!.thinking).toBe("检查 XREAD 连接池发现共享连接阻塞");
    const savedCalls = capturedPersist!.toolCalls as Record<string, unknown>[];
    const savedResult = savedCalls[0]!.result as Record<string, unknown>;
    expect((savedResult.events as Record<string, unknown>[]).map((e) => e.id)).toEqual(["tool-1", "tool-2"]);
  });

  it("merges pre-handover hydrated checkpoint with post-handover live chunks/events when task finishes without stdout", async () => {
    const user = makeUser({ role: "owner" });
    const settings = makeSettings();
    const taskId = "44444444-4444-4444-8444-444444444444";
    const convId = "55555555-5555-4555-8555-555555555555";

    const db = makeQueueDb([
      [],
      [
        {
          id: taskId,
          deviceId: "dev-mac",
          userId: user.id,
          action: "agent",
          status: "running",
          exitCode: null,
          stdout: null,
          stderr: null,
          error: null,
          sessionId: null,
          alerts: [],
          events: [],
          finishedAt: null,
        },
      ],
    ]);

    let capturedPersist: Record<string, unknown> | null = null;
    vi.spyOn(askStore, "appendConversationTurns").mockImplementation(async (_db, _cid, opts) => {
      capturedPersist = opts as unknown as Record<string, unknown>;
      return { assistantCreatedAt: new Date().toISOString(), messageCount: 2 };
    });

    const deps = { settings, db, redis: () => null } as never;
    const gen = directAgentStream(deps, user, {
      convId,
      question: "继续优化",
      device: "dev-mac",
      executionMode: "claude",
      resume: true,
      checkpoint: {
        task_id: taskId,
        call_id: "direct_87654321",
        user_created_at: "2026-12-18T00:00:00.000Z",
        started_at: Math.floor(Date.now() / 1000) - 10,
        streamed_text: "交接前半段，",
        thinking: ["前半思考；"],
        live_events: [{ kind: "tool", id: "pre-1", name: "Grep", status: "done" }],
      },
    });

    // Push post-handover live events shortly after stream subscribes
    const pushTimer = setTimeout(() => {
      wsManager.pushChunk(taskId, "stdout", "交接后半段。");
      wsManager.pushEvent(taskId, { kind: "thinking", text: "后半思考。" });
      wsManager.pushEvent(taskId, { kind: "tool", id: "post-1", name: "Edit", status: "done" });
      wsManager.pushFinished(taskId, { status: "succeeded", exit_code: 0, stdout: "", stderr: "", events: [] });
    }, 30);

    try {
      const frames: Record<string, unknown>[] = [];
      for await (const raw of gen) {
        if (raw.startsWith("data: ")) frames.push(JSON.parse(raw.slice(6)) as Record<string, unknown>);
      }
      expect(frames.some((f) => f.type === "done")).toBe(true);
    } finally {
      clearTimeout(pushTimer);
    }

    expect(capturedPersist).not.toBeNull();
    expect(String(capturedPersist!.answer)).toContain("交接前半段，交接后半段。");
    expect(capturedPersist!.thinking).toBe("前半思考；后半思考。");
    const savedCalls = capturedPersist!.toolCalls as Record<string, unknown>[];
    const savedResult = savedCalls[0]!.result as Record<string, unknown>;
    const toolIds = (savedResult.events as Record<string, unknown>[])
      .filter((e) => e.kind === "tool")
      .map((e) => e.id);
    expect(toolIds).toEqual(["pre-1", "post-1"]);
  });

  it("coalesces rapid thinking tokens into single-frame SSE updates without redundant task_event duplicates and tags task_chunk with action/binary", async () => {
    const user = makeUser({ role: "owner" });
    const settings = makeSettings();
    const taskId = "66666666-6666-4666-8666-666666666666";
    const convId = "77777777-7777-4777-8777-777777777777";

    const db = makeQueueDb([
      [],
      [
        {
          id: taskId,
          deviceId: "dev-mac",
          userId: user.id,
          action: "agent",
          status: "running",
          exitCode: null,
          stdout: null,
          stderr: null,
          error: null,
          sessionId: null,
          alerts: [],
          events: [],
          finishedAt: null,
        },
      ],
    ]);

    let capturedPersist: Record<string, unknown> | null = null;
    vi.spyOn(askStore, "appendConversationTurns").mockImplementation(async (_db, _cid, opts) => {
      capturedPersist = opts as unknown as Record<string, unknown>;
      return { assistantCreatedAt: new Date().toISOString(), messageCount: 2 };
    });

    const deps = { settings, db, redis: () => null } as never;
    const gen = directAgentStream(deps, user, {
      convId,
      question: "做爆款微电影",
      device: "dev-mac",
      executionMode: "antigravity",
      resume: true,
      checkpoint: {
        task_id: taskId,
        call_id: "direct_coalesce",
        user_created_at: "2026-12-18T00:00:00.000Z",
        started_at: Math.floor(Date.now() / 1000) - 5,
      },
    });

    const tokens = Array.from({ length: 30 }, (_, i) => `t${i} `);
    const pushTimer = setTimeout(() => {
      for (const tok of tokens) {
        wsManager.pushEvent(taskId, { kind: "thinking", text: tok });
      }
      wsManager.pushEvent(taskId, { kind: "tool", id: "run-1", name: "run_command", detail: "render.py", status: "done" });
      wsManager.pushChunk(taskId, "stdout", "阶段汇报正文");
      wsManager.pushFinished(taskId, { status: "succeeded", exit_code: 0, stdout: "阶段汇报正文", stderr: "", events: [] });
    }, 30);

    const frames: Record<string, unknown>[] = [];
    try {
      for await (const raw of gen) {
        if (raw.startsWith("data: ")) frames.push(JSON.parse(raw.slice(6)) as Record<string, unknown>);
      }
    } finally {
      clearTimeout(pushTimer);
    }

    const thinkingFrames = frames.filter((f) => f.type === "thinking");
    // 30 synchronous thinking chunks must coalesce into far fewer SSE frames (typically 1)
    expect(thinkingFrames.length).toBeGreaterThan(0);
    expect(thinkingFrames.length).toBeLessThan(5);
    expect(thinkingFrames.map((f) => String(f.text ?? "")).join("")).toBe(tokens.join(""));

    // No redundant task_event frames for kind="thinking"
    const thinkingTaskEvents = frames.filter(
      (f) => f.type === "task_event" && (f.event as { kind?: string } | undefined)?.kind === "thinking",
    );
    expect(thinkingTaskEvents).toHaveLength(0);

    // Real tool event still flows through and task_chunk carries action + binary for self-healing
    const toolTaskEvents = frames.filter(
      (f) => f.type === "task_event" && (f.event as { kind?: string } | undefined)?.kind === "tool",
    );
    expect(toolTaskEvents).toHaveLength(1);
    const chunkFrame = frames.find((f) => f.type === "task_chunk");
    expect(chunkFrame).toMatchObject({ action: "agent", binary: "antigravity", text: "阶段汇报正文" });
    expect(capturedPersist!.thinking).toBe(tokens.join("").trim());
  });
});

describe("Key-path observability metrics & /api/admin/metrics", () => {
  beforeEach(() => {
    metrics.resetForTests();
    resetThrottledLogForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    metrics.resetForTests();
  });

  it("computes p50/p95/p99 accurately, bounds ring buffers and provider map at 32", () => {
    for (let i = 1; i <= 100; i++) {
      metrics.recordHttpApi(200, i);
    }
    const snap = metrics.snapshot({ podId: "pod-1", buildSha: "sha-1" });
    expect(snap.pod_id).toBe("pod-1");
    expect(snap.build_sha).toBe("sha-1");
    expect(snap.http_api.requests).toBe(100);
    expect(snap.http_api.status_5xx).toBe(0);
    expect(snap.http_api.latency_ms).toEqual({ p50: 50, p95: 95, p99: 99, count: 100 });

    // Overflow ring buffer (> 512 samples) — count tracks total, percentiles reflect latest 512 samples
    for (let i = 1; i <= 600; i++) {
      metrics.recordEmbeddingCall(i, true);
    }
    const embSnap = metrics.snapshot().embedding;
    expect(embSnap.calls).toBe(600);
    expect(embSnap.latency_ms.count).toBe(600);
    expect(embSnap.latency_ms.p50).toBeGreaterThanOrEqual(340);
    expect(embSnap.latency_ms.p99).toBeGreaterThanOrEqual(590);

    // Provider cardinality cap at 32
    for (let i = 0; i < 45; i++) {
      metrics.recordAiCall(`provider_${i}`, 120, true);
      metrics.recordAiRetry(`provider_${i}`);
    }
    const aiSnap = metrics.snapshot().ai_provider;
    expect(Object.keys(aiSnap.by_provider).length).toBeLessThanOrEqual(32);
    expect(aiSnap.calls).toBe(45);
    expect(aiSnap.retries).toBe(45);
    expect(aiSnap.by_provider._other).toBeDefined();
  });

  it("evaluateAnomalies triggers on all 4 thresholds and stays quiet below minimum sample sizes", async () => {
    // Below minimum sample counts -> no anomalies
    for (let i = 0; i < 19; i++) metrics.recordHttpApi(500, 10);
    for (let i = 0; i < 7; i++) metrics.recordAiCall("primary", 50, false);
    for (let i = 0; i < 7; i++) metrics.recordEmbeddingCall(50, false);
    expect(metrics.evaluateAnomalies()).toEqual([]);

    // Cross each threshold
    metrics.recordHttpApi(200, 10); // 20 total, 19/20 = 95% >= 5%
    metrics.recordAiCall("primary", 50, true); // 8 total, 7/8 = 87.5% >= 25%
    metrics.recordEmbeddingCall(50, true); // 8 total, 7/8 = 87.5% >= 25%
    metrics.recordHandoverFailure(); // 1 > 0

    const anomalies = metrics.evaluateAnomalies();
    const codes = anomalies.map((a) => a.code).sort();
    expect(codes).toEqual(["ai_error_rate", "embedding_error_rate", "handover_failures", "http_5xx_rate"]);
    for (const a of anomalies) {
      expect(["warn", "critical"]).toContain(a.severity);
      expect(typeof a.message).toBe("string");
      expect(a.value).toBeGreaterThan(a.threshold);
    }

    // Verify scheduler job registration and structured warn logging
    const job = SCHEDULED_JOBS.find((j) => j.name === "metrics-anomaly-check");
    expect(job).toBeDefined();
    expect(job!.cron).toBe("*/5 * * * *");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await runMetricsAnomalyCheck();
    expect(res.anomalies).toHaveLength(4);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("metrics_anomaly_detected");
  });

  it("renderPrometheus outputs valid Prometheus text exposition format", () => {
    metrics.recordHandoverDrain();
    metrics.recordHandoverAdopt(42.5, false);
    metrics.recordHandoverAdopt(650.25, true);
    metrics.setActiveEventStreams(3);
    metrics.addActiveRunStream(2);
    metrics.recordSseFirstChunk(180);
    metrics.recordDeviceWsConnect(4);
    metrics.recordAiCall("primary", 210, true);

    const text = metrics.renderPrometheus({ podId: "pod-prom", buildSha: "abc123" });
    expect(text).toContain('memento_build_info{pod_id="pod-prom",build_sha="abc123"} 1');
    expect(text).toContain("memento_handover_drains_total 1");
    expect(text).toContain("memento_handover_adopts_total 2");
    expect(text).toContain("memento_handover_single_hop_adopts_total 1");
    expect(text).toContain("memento_handover_deferred_adopts_total 1");
    expect(text).toContain("memento_sse_active_event_streams 3");
    expect(text).toContain("memento_sse_active_run_streams 2");
    expect(text).toContain("memento_device_ws_connected 4");
    expect(text).toContain('memento_ai_provider_by_provider_calls_total{provider="primary"} 1');
    expect(text).toContain('memento_handover_adopt_ms{quantile="0.95"}');
    expect(text.endsWith("\n")).toBe(true);
  });

  it("GET /api/admin/metrics enforces admin auth (403 non-admin) and returns 200 JSON or Prometheus text", async () => {
    const settings = makeSettings();
    const viewer = makeUser({ id: "66666666-6666-4666-8666-666666666666", role: "viewer" });
    const admin = makeUser({ id: "77777777-7777-4777-8777-777777777777", role: "admin" });

    const viewerToken = await createAccessToken(viewer.id, viewer.role, settings.secretKey, 60, settings.algorithm);
    const adminToken = await createAccessToken(admin.id, admin.role, settings.secretKey, 60, settings.algorithm);

    // 1) Non-admin viewer -> 403
    const viewerApp = createApp({ settings, db: makeQueueDb([[viewer]]), redis: () => null });
    const res403 = await viewerApp.request("/api/admin/metrics", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(res403.status).toBe(403);

    // 2) Admin default JSON -> 200
    metrics.recordHandoverDrain();
    const adminAppJson = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const resJson = await adminAppJson.request("/api/admin/metrics", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(resJson.status).toBe(200);
    const body = (await resJson.json()) as Record<string, unknown>;
    expect(body.build_sha).toBe("sha-test-999");
    expect(typeof body.captured_at).toBe("string");
    expect((body.handover as Record<string, unknown>).drains).toBe(1);
    expect(body).toHaveProperty("sse");
    expect(body).toHaveProperty("ai_provider");
    expect(body).toHaveProperty("embedding");
    expect(body).toHaveProperty("device_ws");
    expect(body).toHaveProperty("http_api");

    // 3) Admin ?format=prometheus -> 200 text/plain; version=0.0.4; charset=utf-8
    const adminAppProm = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const resProm = await adminAppProm.request("/api/admin/metrics?format=prometheus", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(resProm.status).toBe(200);
    expect(resProm.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const promText = await resProm.text();
    expect(promText).toContain("memento_handover_drains_total 1");
    expect(promText).toContain('build_sha="sha-test-999"');
  });
});
