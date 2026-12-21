import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { AskQuestionBridge } from "../src/agy-acp-runner/ask-question-bridge.js";
import { BackgroundTaskTracker } from "../src/agy-acp-runner/background-tracker.js";
import type { Json } from "../src/agy-acp-runner/helpers.js";
import { AcpStdioClient, filterAgyStderr, PermissionBridge } from "../src/agy-acp-runner/rpc-client.js";
import { buildAcpSessionParams, extractResumedTurnDelta } from "../src/agy-acp-runner/session-setup.js";
import { SubagentTracker } from "../src/agy-acp-runner/subagent-tracker.js";

const tmpRoot = mkdtempSync(join(tmpdir(), "agy-acp-modules-test-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("PermissionBridge", () => {
  const stdOptions = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];

  it("auto-approves in full/bypass modes without emitting an interactive approval card", () => {
    const responses: Array<{ id: unknown; result: Json }> = [];
    const events: Json[] = [];
    const bridge = new PermissionBridge({
      permissionMode: "full",
      respond: (id, result) => responses.push({ id, result }),
      emit: (ev) => events.push(ev),
    });

    bridge.handlePermissionRequest(42, {
      toolCall: { kind: "execute", title: "npm test" },
      options: stdOptions,
    });

    expect(bridge.pendingCount).toBe(0);
    expect(events).toHaveLength(0);
    expect(responses).toEqual([{ id: 42, result: { outcome: { outcome: "selected", optionId: "allow_once" } } }]);
  });

  it("prompts in supervised mode, resolves allow/reject answers, and remembers per-run allowAll per kind", () => {
    const responses: Array<{ id: unknown; result: Json }> = [];
    const events: Json[] = [];
    const bridge = new PermissionBridge({
      permissionMode: "supervised",
      respond: (id, result) => responses.push({ id, result }),
      emit: (ev) => events.push(ev),
    });

    // 1. First execute request prompts the user
    bridge.handlePermissionRequest(101, {
      toolCall: { kind: "execute", title: "rm -rf /tmp/demo" },
      options: stdOptions,
    });
    expect(bridge.pendingCount).toBe(1);
    expect(events[0]).toMatchObject({
      kind: "question",
      id: "agy-perm-101",
      tool: "execute",
      approval: true,
      status: "waiting",
    });
    expect(String(events[0]?.question)).toContain("rm -rf /tmp/demo");

    // Wrong qid is not consumed
    expect(bridge.answerPermission("agy-perm-999", "允许")).toBe(false);
    expect(bridge.pendingCount).toBe(1);

    // User approves all execute ops for this run
    expect(bridge.answerPermission("agy-perm-101", "本次都允许 execute")).toBe(true);
    expect(bridge.pendingCount).toBe(0);
    expect(responses[0]).toEqual({
      id: 101,
      result: { outcome: { outcome: "selected", optionId: "allow_always" } },
    });
    expect(events[1]).toMatchObject({
      kind: "question",
      id: "agy-perm-101",
      status: "answered",
      answer: "本次都允许 execute",
    });

    // 2. Subsequent execute request auto-approves because execute is now allowAll
    bridge.handlePermissionRequest(102, {
      toolCall: { kind: "execute", title: "echo ok" },
      options: stdOptions,
    });
    expect(bridge.pendingCount).toBe(0);
    expect(responses[1]).toEqual({
      id: 102,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });

    // 3. Different kind (edit) still prompts; undefined qid resolves the first pending card; rejection picks reject_once
    bridge.handlePermissionRequest(103, {
      toolCall: { kind: "edit", title: "Edit config.ts" },
      options: stdOptions,
    });
    expect(bridge.pendingCount).toBe(1);
    expect(bridge.answerPermission(undefined, "拒绝")).toBe(true);
    expect(responses[2]).toEqual({
      id: 103,
      result: { outcome: { outcome: "selected", optionId: "reject_once" } },
    });
  });

  it("handles auto_edits policy, empty options fallback, and cancelled outcome when no reject option exists", () => {
    const responses: Array<{ id: unknown; result: Json }> = [];
    const events: Json[] = [];
    const bridge = new PermissionBridge({
      permissionMode: "auto_edits",
      respond: (id, result) => responses.push({ id, result }),
      emit: (ev) => events.push(ev),
    });

    // Edit is auto-approved in auto_edits mode
    bridge.handlePermissionRequest(1, { toolCall: { kind: "edit", title: "a.ts" }, options: stdOptions });
    expect(responses[0]).toEqual({ id: 1, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });

    // Empty options always fall back to "allow"
    bridge.handlePermissionRequest(2, { toolCall: { kind: "execute", title: "cmd" }, options: [] });
    expect(responses[1]).toEqual({ id: 2, result: { outcome: { outcome: "selected", optionId: "allow" } } });

    // Execute with only allow_once option -> rejecting returns cancelled outcome
    bridge.handlePermissionRequest(3, {
      toolCall: { kind: "execute", title: "cmd" },
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    });
    expect(bridge.answerPermission("agy-perm-3", "拒绝")).toBe(true);
    expect(responses[2]).toEqual({ id: 3, result: { outcome: { outcome: "cancelled" } } });
    expect(events).toHaveLength(2);
  });
});

describe("filterAgyStderr and AcpStdioClient", () => {
  it("strips routine idle stderr chatter while preserving actionable errors", () => {
    expect(filterAgyStderr("root agent idle; waiting for input\n")).toBe("");
    expect(filterAgyStderr("root agent idle; waiting\nFATAL: crash\n")).toBe("FATAL: crash\n");
  });

  it("spawns a stdio JSON-RPC child, exchanges request/notification/server-request, and shuts down cleanly", async () => {
    const receivedNotifications: Json[] = [];
    const receivedServerReqs: Json[] = [];
    const stderrChunks: string[] = [];

    const client = new AcpStdioClient({
      onServerRequest: (msg) => {
        receivedServerReqs.push(msg);
        client.respond(msg.id, { ok: true });
      },
      onNotification: (msg) => receivedNotifications.push(msg),
      onStderr: (text) => stderrChunks.push(text),
      onError: () => {},
      onExit: () => {},
    });

    const script = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'process.stderr.write("root agent idle; waiting\\nreal warning\\n");',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "ping") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { ok: 1 } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "client/check", params: {} }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pong: true } }) + "\\n");',
      '  } else if (msg.method === "fail_me") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -1, message: "boom" } }) + "\\n");',
      '  }',
      '});',
    ].join("\n");

    client.spawn({ bin: process.execPath, flags: ["-e", script], env: process.env });

    const res = await client.request("ping", { hello: "world" }, 5_000);
    expect(res).toEqual({ pong: true });
    expect(receivedNotifications).toEqual([{ jsonrpc: "2.0", method: "session/update", params: { ok: 1 } }]);
    expect(receivedServerReqs).toHaveLength(1);
    expect(receivedServerReqs[0]?.method).toBe("client/check");
    expect(stderrChunks.join("")).toBe("real warning\n");

    await expect(client.request("fail_me", undefined, 5_000)).rejects.toThrow("boom");

    await new Promise<void>((resolve) => client.shutdown(resolve));
  });
});

describe("SubagentTracker", () => {
  const brainRoot = join(tmpRoot, "brain");

  it("registers subagents, enriches fallback ID-only names, and consumes queued metadata FIFO", () => {
    const events: Json[] = [];
    let snapshots = 0;
    let registrations = 0;

    const tracker = new SubagentTracker({
      cliBrainRoot: brainRoot,
      emit: (ev) => events.push(ev),
      onSnapshotChange: () => snapshots++,
      onRegistered: () => registrations++,
    });

    // 1. Transcript registers subagent before invoke_subagent metadata arrives -> fallback name
    const cid1 = "11111111-aaaa-4bbb-8ccc-000000000001";
    tracker.registerFromTranscript(cid1);
    expect(tracker.size).toBe(1);
    expect(tracker.has(cid1)).toBe(true);
    expect(registrations).toBe(1);
    expect(events[0]).toMatchObject({
      kind: "subagent",
      id: cid1,
      name: "子智能体 11111111",
      status: "running",
    });
    expect(tracker.activeSnapshots()).toEqual([{ id: cid1, description: "子智能体 · 子智能体 11111111" }]);

    // 2. handleToolUpdate enriches fallback name with Role/TypeName/Prompt
    tracker.registerSubagent(cid1, { name: "代码审计员", role: "research", detail: "检查鉴权逻辑" });
    expect(tracker.size).toBe(1);
    expect(registrations).toBe(1); // enrichment does not re-trigger onRegistered
    expect(events[1]).toMatchObject({
      kind: "subagent",
      id: cid1,
      name: "代码审计员",
      role: "research",
      detail: "检查鉴权逻辑",
      status: "running",
    });
    expect(tracker.activeSnapshots()).toEqual([{ id: cid1, description: "子智能体 · 代码审计员" }]);

    // 3. Subsequent duplicate registration with another name does NOT overwrite an already-enriched name
    const countBefore = events.length;
    tracker.registerSubagent(cid1, { name: "不应覆盖" });
    expect(events.length).toBe(countBefore);

    // 4. Queued metadata is consumed FIFO by registerFromTranscript
    const cid2 = "22222222-aaaa-4bbb-8ccc-000000000002";
    tracker.queuePendingMeta({ name: "数据库排查员", role: "self", detail: "核查索引" });
    tracker.registerFromTranscript(cid2);
    expect(tracker.size).toBe(2);
    expect(events.at(-1)).toMatchObject({
      kind: "subagent",
      id: cid2,
      name: "数据库排查员",
      role: "self",
      detail: "核查索引",
      status: "running",
    });
    expect(tracker.summaryNames()).toEqual(["代码审计员", "数据库排查员"]);
    expect(snapshots).toBeGreaterThanOrEqual(3);
  });

  it("tails child transcript into nested running/done/failed tool events and flushes pending tools on close/killAll", () => {
    const events: Json[] = [];
    let activityCalls = 0;

    const tracker = new SubagentTracker({
      cliBrainRoot: brainRoot,
      emit: (ev) => events.push(ev),
      onActivity: () => activityCalls++,
    });

    const cidA = "aaaaaaaa-1111-4222-8333-444455556666";
    const cidB = "bbbbbbbb-1111-4222-8333-444455556666";
    const logDirA = join(brainRoot, cidA, ".system_generated", "logs");
    mkdirSync(logDirA, { recursive: true });
    const logPathA = join(logDirA, "transcript.jsonl");

    tracker.registerSubagent(cidA, { name: "审计员A", role: "research", logPath: logPathA });
    tracker.registerSubagent(cidB, { name: "审计员B", role: "research" });

    // Write 2 tool calls (one finishes OK, one fails, plus a 3rd stays pending)
    writeFileSync(
      logPathA,
      [
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "grep_search", args: { Query: '"jwt"', SearchPath: '"src/"' } },
            { name: "run_command", args: { CommandLine: '"npm test"' } },
            { name: "read_file", args: { Path: '"README.md"' } },
          ],
        }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "2 hits" }),
        JSON.stringify({ step_index: 3, source: "MODEL", type: "GENERIC", status: "FAILED", content: "exit 1" }),
      ].join("\n") + "\n",
      "utf8",
    );

    expect(tracker.pollSubagents()).toBe(true);
    expect(activityCalls).toBe(1);
    expect(tracker.pollSubagents()).toBe(false);

    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        id: "agy_sub_aaaaaaaa_1",
        name: "grep_search",
        detail: "jwt  src/",
        status: "running",
        subagent_id: cidA,
        subagent_name: "审计员A",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        id: "agy_sub_aaaaaaaa_1",
        status: "done",
        output: "2 hits",
        subagent_id: cidA,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        id: "agy_sub_aaaaaaaa_2",
        status: "failed",
        output: "exit 1",
        subagent_id: cidA,
      }),
    );

    // Closing cidA as failed must flush the 3rd still-pending tool as failed too
    tracker.closeSubagent(cidA, "failed", "subagent timed out");
    expect(tracker.has(cidA)).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        id: "agy_sub_aaaaaaaa_3",
        status: "failed",
        subagent_id: cidA,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "subagent",
        id: cidA,
        status: "failed",
        output: "subagent timed out",
      }),
    );

    // killByIds closes only targeted id; killAll cleans up remaining active subagents
    const cidC = "cccccccc-1111-4222-8333-444455556666";
    tracker.registerSubagent(cidC, { name: "审计员C" });
    expect(tracker.size).toBe(2);

    tracker.killByIds([cidB]);
    expect(tracker.size).toBe(1);
    expect(tracker.has(cidB)).toBe(false);
    expect(tracker.has(cidC)).toBe(true);

    tracker.killAll();
    expect(tracker.size).toBe(0);
    expect(events).toContainEqual(expect.objectContaining({ kind: "subagent", id: cidC, status: "done" }));
  });
});

describe("BackgroundTaskTracker and AskQuestionBridge", () => {
  it("tracks background task attachment, promotion, timer deadlines, and system-message completion", () => {
    const events: Json[] = [];
    const bg = new BackgroundTaskTracker({
      cliBrainRoot: join(tmpRoot, "brain"),
      timerWakeGraceMs: 60_000,
      emit: (ev) => events.push(ev),
      onSnapshotChange: () => {},
      onLeaveWakeup: () => {},
      onActivity: () => {},
    });

    expect(bg.trackRunningTool("call_1", "schedule", "30s 后：巡检", false)).toBe(true);
    bg.attachBackgroundTask(
      { fullId: "cid/task-1", shortId: "task-1", description: "Timer (30s)" },
      "Task Description: Timer (30s)",
      Date.now(),
    );
    expect(bg.hasPendingTimer()).toBe(true);
    expect(bg.hasOpenNonDaemon()).toBe(true);
    expect(bg.activeSnapshots()).toEqual([{ id: "task-1", description: "Timer (30s)" }]);
    // Non-terminal update must not revert an already-backgrounded tool
    expect(bg.trackRunningTool("call_1", "schedule", "30s 后：巡检", false)).toBe(false);

    const res = bg.completeFromSystemMessage(
      '<SYSTEM_MESSAGE>\n[Message] sender=cid/task-1 content=Task id "cid/task-1" finished with result:\nTimer fired\n</SYSTEM_MESSAGE>',
      false,
    );
    expect(res).toEqual({ asyncFinished: true, endedCount: 1, cancelledCount: 0 });
    expect(bg.hasOpenNonDaemon()).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ kind: "tool", id: "call_1", status: "done" }));
  });

  it("never attaches phantom background tasks from read_file/diff output and closes prompt-only schedule timers", () => {
    const events: Json[] = [];
    const bg = new BackgroundTaskTracker({
      cliBrainRoot: ".",
      timerWakeGraceMs: 60_000,
      emit: (ev) => events.push(ev),
      onSnapshotChange: () => {},
      onLeaveWakeup: () => {},
      onActivity: () => {},
    });

    // Regression: read_file reading a diff containing "Command running in background with ID: task-73"
    // must never register a phantom background task.
    const diffBody =
      "Showing lines 1-500 of 500\ndiff --git a/test.ts b/test.ts\n+  content: 'Command running in background with ID: task-73'\n";
    expect(bg.tryAttachImmediateBgLaunch("call_read", "read_file", "e3dc091a.diff:1-500", false, diffBody)).toBe(false);
    expect(bg.tryAttachImmediateBgLaunch("call_read2", "read_file", "x.txt", false, "Command running in background with ID: task-73")).toBe(false);
    // Even for run_command, quoted diff output in the middle of output must not be parsed as a background launch.
    expect(bg.tryAttachImmediateBgLaunch("call_cmd", "run_command", "git diff", false, diffBody)).toBe(false);
    expect(bg.hasOpenNonDaemon()).toBe(false);

    // Legitimate schedule launch (even if tool_call_update omitted name and fell back to "tool")
    expect(bg.trackRunningTool("call_sched", "schedule", "Timer 4m", false)).toBe(true);
    expect(
      bg.tryAttachImmediateBgLaunch(
        "call_sched",
        "tool",
        "Timer 4m",
        false,
        "Created At: 2026-12-19T16:09:54+08:00\nTool is running as a background task with task id: cid/task-361\nTask Description: Timer: 4m, Prompt: 检查 CI",
      ),
    ).toBe(true);
    expect(bg.hasOpenNonDaemon()).toBe(true);

    // Real Antigravity schedule timer fires with only the prompt in content= (no "Timer fired" suffix)
    const done = bg.completeFromSystemMessage(
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T08:13:54Z sender=cid/task-361 priority=MESSAGE_PRIORITY_HIGH content=检查 CI\n</SYSTEM_MESSAGE>",
      false,
    );
    expect(done).toEqual({ asyncFinished: true, endedCount: 1, cancelledCount: 0 });
    expect(bg.hasOpenNonDaemon()).toBe(false);
  });

  it("cancels TimerCondition timers on matching SYSTEM_MESSAGE and clears open tasks on server restart notice", () => {
    const events: Json[] = [];
    let snapshots = 0;
    const bg = new BackgroundTaskTracker({
      cliBrainRoot: tmpRoot,
      timerWakeGraceMs: 5000,
      emit: (ev) => events.push(ev),
      onSnapshotChange: () => {
        snapshots++;
      },
      onLeaveWakeup: () => {},
      onActivity: () => {},
    });

    bg.trackRunningTool("call_sched_any", "schedule", "480s 后：巡检", false, "any");
    bg.tryAttachImmediateBgLaunch(
      "call_sched_any",
      "schedule",
      "480s 后：巡检",
      false,
      "Created At: 2026-12-21T20:56:02+08:00\nTool is running as a background task with task id: cid/task-3749\nTask Description: Timer: 8m, Prompt: 巡检",
      "any",
    );
    bg.trackRunningTool("call_cmd", "run_command", "pytest", false);
    bg.tryAttachImmediateBgLaunch(
      "call_cmd",
      "run_command",
      "pytest",
      false,
      "Created At: 2026-12-21T20:58:30+08:00\nTool is running as a background task with task id: cid/task-3758\nTask Description: pytest",
    );
    expect(bg.activeBgTasks.size).toBe(2);

    const res = bg.completeFromSystemMessage(
      '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T12:58:44Z sender=cid/task-3758 priority=MESSAGE_PRIORITY_HIGH content=Task id "cid/task-3758" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
      false,
    );
    expect(res).toEqual({ asyncFinished: true, endedCount: 1, cancelledCount: 0 });
    expect(bg.activeBgTasks.size).toBe(0);
    expect(bg.hasOpenNonDaemon()).toBe(false);
    expect(snapshots).toBeGreaterThan(0);

    // Server restart notice clears all remaining timers & background tasks
    bg.queueTimerCondition("never");
    bg.attachBackgroundTask(
      { fullId: "cid/task-9000", shortId: "task-9000", description: "Timer: 10m, Prompt: wait" },
      "Task Description: Timer: 10m, Prompt: wait",
      Date.now(),
    );
    expect(bg.activeBgTasks.size).toBe(1);
    const restarted = bg.completeFromSystemMessage(
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T13:22:09Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>",
      false,
    );
    expect(restarted).toEqual({ asyncFinished: true, endedCount: 1, cancelledCount: 1, serverRestart: true });
    expect(bg.activeBgTasks.size).toBe(0);
    expect(bg.hasOpenNonDaemon()).toBe(false);
  });

  it("batches multi-question ask_question cards and suppresses fallback text while open", () => {
    const events: Json[] = [];
    const bridge = new AskQuestionBridge((ev) => events.push(ev));

    bridge.handleToolUpdate("ask_1", "in_progress", {
      questions: [
        { question: "环境?", options: ["预发", "生产"], is_multi_select: false },
        { question: "版本?", options: ["v1", "v2"], is_multi_select: false },
      ],
    });
    expect(bridge.hasOpen).toBe(true);
    expect(bridge.shouldSuppressFallbackText).toBe(true);
    expect(events.filter((e) => e.kind === "question" && e.status === "waiting")).toHaveLength(2);

    const a1 = bridge.tryAnswer("agy_q_ask_1:0", "生产");
    expect(a1).toEqual({ handled: true });
    expect(bridge.hasOpen).toBe(true);

    const a2 = bridge.tryAnswer("agy_q_ask_1:1", "v2");
    expect(a2.handled).toBe(true);
    expect(a2.reply).toContain("生产");
    expect(a2.reply).toContain("v2");
    expect(bridge.hasOpen).toBe(false);
    expect(bridge.shouldSuppressFallbackText).toBe(false);
  });

  it("only attaches systemPrompt.append on new ACP sessions and extracts live steering delta on resume", () => {
    const newParams = buildAcpSessionParams("/repo/memento", "【心领神会·默契前置激活层 (Mind Resonance)】\n规则", false);
    expect(newParams).toMatchObject({
      cwd: "/repo/memento",
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: "【心领神会·默契前置激活层 (Mind Resonance)】\n规则" } } },
    });

    const resumeParams = buildAcpSessionParams("/repo/memento", "【心领神会·默契前置激活层 (Mind Resonance)】\n重复块", true);
    expect(resumeParams).toEqual({ cwd: "/repo/memento", mcpServers: [] });
    expect(resumeParams).not.toHaveProperty("_meta");

    const delta = extractResumedTurnDelta(
      "【心领神会·默契前置激活层 (Mind Resonance)】\n\n【当前会话实时纠偏与行为守则】：\n- 只修改服务端\n\n【回复约束】\n- 始终用中文回复",
    );
    expect(delta).toBe("【当前会话实时纠偏与行为守则】：\n- 只修改服务端");
    expect(extractResumedTurnDelta("【心领神会·默契前置激活层 (Mind Resonance)】\n识别场景：通用")).toBe("");
  });
});
