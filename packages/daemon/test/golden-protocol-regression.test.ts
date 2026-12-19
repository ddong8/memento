import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentEventLog,
  AgentStreamParser,
  AgyCliStreamParser,
  ClaudeStreamParser,
  CodexStreamParser,
  UniversalStreamParser,
  type AgentEvent,
} from "../src/agent-stream.js";
import { AgyBackgroundState, parseBackgroundStart } from "../src/agy-background.js";
import { BackgroundTaskTracker } from "../src/agy-acp-runner/background-tracker.js";
import type { Json } from "../src/agy-acp-runner/helpers.js";
import { SubagentTracker } from "../src/agy-acp-runner/subagent-tracker.js";
import { openBackgroundTasks } from "../src/antigravity.js";
import { detectStillRunning, type RunSpec } from "../src/task-adapters.js";
import { TaskRunner } from "../src/task-runner.js";
import { runTaskProcess } from "../src/task-runner-process.js";
import { formatInputEcho, TaskLogBuffer } from "../src/task-runner/log-buffer.js";

const FIXTURE_DIR = new URL("./fixtures/golden-transcripts/", import.meta.url);
const AGY_CID = "11111111-aaaa-4111-8111-000000000001";
const AGY_SUB = "22222222-bbbb-4222-8222-000000000002";
const AGY_SINCE = Date.parse("2026-12-19T08:00:00Z");
const CODEX_ROOT = "33333333-cccc-4333-8333-000000000003";
const CODEX_CHILD = "44444444-dddd-4444-8444-000000000004";
const CLAUDE_SID = "55555555-eeee-4555-8555-000000000005";

function readFixtureLines(name: string): string[] {
  return readFileSync(new URL(name, FIXTURE_DIR), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function readFixtureObjects(name: string): Json[] {
  return readFixtureLines(name).map((line) => JSON.parse(line) as Json);
}

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

describe("golden transcript sanitization hygiene", () => {
  it.each([
    "antigravity-full-lifecycle.jsonl",
    "codex-subagent-and-bg.jsonl",
    "claude-stream-and-bg.jsonl",
  ])("%s contains valid JSONL with no secret tokens or private LAN IPs", (fixture) => {
    const raw = readFileSync(new URL(fixture, FIXTURE_DIR), "utf8");
    const lines = readFixtureLines(fixture);
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(raw).not.toMatch(/\bsk-[A-Za-z0-9]{12,}/);
    expect(raw).not.toMatch(/\beyJ[A-Za-z0-9_-]{10,}\./);
    expect(raw).not.toMatch(/\b192\.168\.\d{1,3}\.\d{1,3}\b/);
    expect(raw).not.toMatch(/\b10\.42\.\d{1,3}\.\d{1,3}\b/);
  });
});

describe("Antigravity golden lifecycle regression", () => {
  const steps = readFixtureObjects("antigravity-full-lifecycle.jsonl");
  const sliceJsonl = (maxStepIndex: number) =>
    steps
      .filter((s) => Number(s.step_index) <= maxStepIndex)
      .map((s) => JSON.stringify(s))
      .join("\n") + "\n";

  it("replays all state transitions consistently across openBackgroundTasks, AgyBackgroundState and AgyCliStreamParser", () => {
    const bgState = new AgyBackgroundState();
    const cliParser = new AgyCliStreamParser();
    const cliEvents: AgentEvent[] = [];

    const byStep = new Map<number, Json>();
    for (const step of steps) {
      const idx = Number(step.step_index);
      byStep.set(idx, step);
    }

    const feedStep = (idx: number) => {
      const step = byStep.get(idx)!;
      const delta = bgState.feed(step, AGY_SINCE, AGY_CID);
      const emitted = cliParser.feedTranscriptStep(step, AGY_SINCE);
      cliEvents.push(...emitted);
      return { delta, emitted };
    };

    // 1. Historical step before run start is ignored
    const s5 = feedStep(5);
    expect(s5.delta.started).toBeUndefined();
    expect(bgState.openIds()).toEqual([]);
    expect(openBackgroundTasks(sliceJsonl(5), AGY_SINCE, AGY_CID)).toEqual([]);

    // 2. Long background command starts (task-41)
    feedStep(40);
    const s41 = feedStep(41);
    expect(s41.delta.started).toMatchObject({ fullId: `${AGY_CID}/task-41`, shortId: "task-41" });
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`]);
    expect([...cliParser.activeBackgroundTasks]).toEqual([`${AGY_CID}/task-41`]);
    expect(openBackgroundTasks(sliceJsonl(41), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`]);
    expect(cliEvents).toContainEqual(expect.objectContaining({ kind: "thinking" }));
    expect(cliEvents).toContainEqual(
      expect.objectContaining({ kind: "tool", id: "agy_step_41", name: "run_command", status: "background" }),
    );

    // 3. read_file containing diff with `Command running in background with ID: task-73` and `task-41 finished with result`
    //    must neither attach phantom task-73 nor close running task-41
    feedStep(42);
    const s43 = feedStep(43);
    expect(s43.delta.started).toBeUndefined();
    expect(s43.delta.ended.size).toBe(0);
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`]);
    expect(openBackgroundTasks(sliceJsonl(43), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`]);

    // 4. `Background command is still running after 120s` progress notice (even quoting exit code 0) keeps task-41 open
    const s44 = feedStep(44);
    expect(s44.delta.ended.size).toBe(0);
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`]);
    expect(openBackgroundTasks(sliceJsonl(44), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`]);

    // 5. One-shot schedule timer starts (task-52) and closes cleanly on prompt-only SYSTEM_MESSAGE
    feedStep(51);
    const s52 = feedStep(52);
    expect(s52.delta.started?.shortId).toBe("task-52");
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`, `${AGY_CID}/task-52`]);
    expect(openBackgroundTasks(sliceJsonl(52), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`, `${AGY_CID}/task-52`]);

    const s53 = feedStep(53);
    expect(s53.delta.ended.get(`${AGY_CID}/task-52`)).toBe("done");
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`]);
    expect(openBackgroundTasks(sliceJsonl(53), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`]);

    // 6. Subagent launches, stays open on partial progress, and closes on report with `44/44 通过` & `0 项未完成`
    feedStep(60);
    feedStep(61);
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`, AGY_SUB]);
    expect(openBackgroundTasks(sliceJsonl(61), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`, AGY_SUB]);

    feedStep(62);
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`, AGY_SUB]);
    expect(openBackgroundTasks(sliceJsonl(62), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`, AGY_SUB]);

    feedStep(63);
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-41`]);
    expect(openBackgroundTasks(sliceJsonl(63), AGY_SINCE, AGY_CID)).toEqual([`${AGY_CID}/task-41`]);

    // 7. Long background command task-41 finishes normally
    const s64 = feedStep(64);
    expect(s64.delta.ended.get(`${AGY_CID}/task-41`)).toBe("done");
    expect(bgState.openIds()).toEqual([]);
    expect(cliParser.activeBackgroundTasks.size).toBe(0);
    expect(openBackgroundTasks(sliceJsonl(64), AGY_SINCE, AGY_CID)).toEqual([]);

    // 8. Second background task (task-71) starts and is cancelled -> ends as failed, final text captured
    feedStep(70);
    const s71 = feedStep(71);
    expect(s71.delta.started?.shortId).toBe("task-71");
    expect(bgState.openIds()).toEqual([`${AGY_CID}/task-71`]);

    const s72 = feedStep(72);
    expect(s72.delta.ended.get(`${AGY_CID}/task-71`)).toBe("failed");
    expect(bgState.openIds()).toEqual([]);
    expect(cliParser.activeBackgroundTasks.size).toBe(0);
    expect(cliEvents).toContainEqual(expect.objectContaining({ kind: "tool", id: "agy_step_71", status: "failed" }));

    feedStep(73);
    expect(cliParser.finalText).toBe("全流程核验与取消收尾已完成。");
    expect(openBackgroundTasks(sliceJsonl(73), AGY_SINCE, AGY_CID)).toEqual([]);
  });

  it("replays the same golden fixture through BackgroundTaskTracker and SubagentTracker", () => {
    const events: Json[] = [];
    let snapshotChanges = 0;
    const bgTracker = new BackgroundTaskTracker({
      cliBrainRoot: ".",
      timerWakeGraceMs: 60_000,
      emit: (e) => events.push(e),
      onSnapshotChange: () => {
        snapshotChanges++;
      },
      onLeaveWakeup: () => {},
      onActivity: () => {},
    });
    const subTracker = new SubagentTracker({
      cliBrainRoot: ".",
      emit: (e) => events.push(e),
      parentId: () => AGY_CID,
    });

    const stepOf = (idx: number) => steps.find((s) => Number(s.step_index) === idx)!;

    // Start task-41
    expect(bgTracker.trackRunningTool("call_41", "run_command", "npm run build && npm test", false)).toBe(true);
    const s41Content = String(stepOf(41).content);
    const bg41 = parseBackgroundStart(s41Content)!;
    expect(bg41.shortId).toBe("task-41");
    bgTracker.attachBackgroundTask(bg41, s41Content, Date.parse(String(stepOf(41).created_at)));
    expect(bgTracker.hasOpenNonDaemon()).toBe(true);
    // Re-receiving non-terminal tool update must not revert backgrounded status
    expect(bgTracker.trackRunningTool("call_41", "run_command", "npm run build && npm test", false)).toBe(false);

    // read_file diff containing `Command running in background with ID: task-73` must NOT attach
    const s43Content = String(stepOf(43).content);
    expect(bgTracker.tryAttachImmediateBgLaunch("call_43", "read_file", "patch-review.diff:1-40", false, s43Content)).toBe(false);
    expect(bgTracker.completeFromSystemMessage(s43Content, false, false)).toEqual({
      asyncFinished: false,
      endedCount: 0,
      cancelledCount: 0,
    });
    expect(bgTracker.activeSnapshots().map((t) => t.id)).toEqual(["task-41"]);

    // 120s progress notice keeps task-41 running
    expect(bgTracker.completeFromSystemMessage(String(stepOf(44).content), false, true)).toEqual({
      asyncFinished: false,
      endedCount: 0,
      cancelledCount: 0,
    });
    expect(bgTracker.hasOpenNonDaemon()).toBe(true);

    // One-shot schedule timer attaches with timer deadline, then closes on prompt-only SYSTEM_MESSAGE
    const s52Content = String(stepOf(52).content);
    expect(bgTracker.trackRunningTool("call_52", "schedule", "180s 后：检查 CI 流水线状态", false)).toBe(true);
    expect(bgTracker.tryAttachImmediateBgLaunch("call_52", "tool", "Timer: 3m", false, s52Content)).toBe(true);
    expect(bgTracker.hasPendingTimer(Date.now())).toBe(true);
    expect(bgTracker.activeSnapshots().map((t) => t.id)).toEqual(["task-41", "task-52"]);

    expect(bgTracker.completeFromSystemMessage(String(stepOf(53).content), false, true)).toEqual({
      asyncFinished: true,
      endedCount: 1,
      cancelledCount: 0,
    });
    expect(bgTracker.activeSnapshots().map((t) => t.id)).toEqual(["task-41"]);

    // Subagent lifecycle: register -> partial progress stays open -> 44/44 + 0 项未完成 closes cleanly
    subTracker.queuePendingMeta({ name: "Daemon Auditor", role: "self", detail: "核验模块拆分与全套单测" });
    subTracker.registerFromTranscript(AGY_SUB);
    expect(subTracker.size).toBe(1);
    expect(subTracker.completeFromSystemMessage(String(stepOf(62).content))).toBe(0);
    expect(subTracker.size).toBe(1);
    expect(subTracker.completeFromSystemMessage(String(stepOf(63).content))).toBe(1);
    expect(subTracker.size).toBe(0);
    expect(events).toContainEqual(expect.objectContaining({ kind: "subagent", id: AGY_SUB, status: "done" }));

    // task-41 completion + task-71 user cancellation
    expect(bgTracker.completeFromSystemMessage(String(stepOf(64).content), false, true)).toEqual({
      asyncFinished: true,
      endedCount: 1,
      cancelledCount: 0,
    });
    expect(bgTracker.hasOpenNonDaemon()).toBe(false);

    const s71Content = String(stepOf(71).content);
    expect(bgTracker.trackRunningTool("call_71", "run_command", "npm run deploy:canary", false)).toBe(true);
    expect(bgTracker.tryAttachImmediateBgLaunch("call_71", "run_command", "npm run deploy:canary", false, s71Content)).toBe(true);
    expect(bgTracker.completeFromSystemMessage(String(stepOf(72).content), true, true)).toEqual({
      asyncFinished: true,
      endedCount: 1,
      cancelledCount: 1,
    });
    expect(bgTracker.hasOpenNonDaemon()).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ kind: "tool", id: "call_71", status: "failed" }));
    expect(snapshotChanges).toBeGreaterThanOrEqual(4);
  });

  it("exits immediately on user cancel while waiting on an open background task from the golden transcript", async () => {
    const home = mkdtempSync(join(tmpdir(), "golden-agy-cancel-"));
    tempDirs.push(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);

    const logDir = join(home, ".gemini", "antigravity-cli", "brain", AGY_CID, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const transcriptFile = join(logDir, "transcript.jsonl");
    // Write golden prefix through step 71 (task-71 still running) with current timestamp so `since` matches
    const nowIso = new Date().toISOString();
    const openPrefix = steps
      .filter((s) => Number(s.step_index) >= 40 && Number(s.step_index) <= 71)
      .map((s) => JSON.stringify({ ...s, created_at: nowIso }))
      .join("\n") + "\n";
    writeFileSync(transcriptFile, openPrefix, "utf8");

    const sent: Record<string, unknown>[] = [];
    const runner = new TaskRunner((m) => sent.push(m));
    const taskId = "golden-cancel-1";
    const api = runner as unknown as {
      outputs: Map<string, { stdout: string; stderr: string }>;
      runOnce: (id: string, spec: RunSpec, timeout: number) => Promise<number>;
    };
    api.outputs.set(taskId, { stdout: "", stderr: "" });

    const initLine = JSON.stringify({ event: "init", conversation_id: AGY_CID });
    const spec: RunSpec = {
      exe: process.execPath,
      cwd: home,
      env: process.env,
      parser: new AgyCliStreamParser(),
      args: ["-e", `console.log(${JSON.stringify(initLine)});`],
    };

    const outcome = api.runOnce(taskId, spec, 0);
    try {
      await vi.waitFor(() => expect(sent.some((m) => m.type === "task_progress")).toBe(true), { timeout: 5000 });
      runner.cancel(taskId);
      const countAfterCancel = sent.length;
      expect(await Promise.race([outcome, wait(800, "stuck")])).toBe(130);
      // Late completion record written after cancel must not emit any new messages
      const s72 = steps.find((s) => Number(s.step_index) === 72)!;
      appendFileSync(transcriptFile, JSON.stringify({ ...s72, created_at: new Date().toISOString() }) + "\n");
      await wait(350);
      expect(sent).toHaveLength(countAfterCancel);
      expect(sent.filter((m) => m.type === "task_finished")).toHaveLength(1);
      expect(sent.at(-1)).toMatchObject({ type: "task_finished", status: "cancelled", exit_code: 130 });
    } finally {
      runner.dispose();
    }
  }, 12_000);
});

describe("Codex golden subagent and background command regression", () => {
  it("keeps child thread open across tool completions and root turn.completed, then drains cleanly without resurrection", () => {
    const lines = readFixtureLines("codex-subagent-and-bg.jsonl");
    const parser = new CodexStreamParser();
    const events: AgentEvent[] = [];

    const feedIndex = (i: number) => {
      const out = parser.feed(lines[i]!) ?? [];
      events.push(...out);
      return out;
    };

    // 0: thread.started, 1: turn.started
    feedIndex(0);
    feedIndex(1);
    expect(parser.sessionId).toBe(CODEX_ROOT);
    expect(parser.model).toBe("gpt-5.3-codex");

    // 2: spawn_agent item.started -> pending spawn keeps isStillRunning true
    feedIndex(2);
    expect(parser.isStillRunning).toBe(true);

    // 3: subagent running, 4: spawn_agent item.completed
    feedIndex(3);
    feedIndex(4);
    expect([...parser.activeBackgroundTasks]).toEqual([CODEX_CHILD]);
    expect(events.some((e) => e.kind === "subagent" && e.id === "call_spawn_1")).toBe(false);

    // 5..8: subagent command_execution + file_change + agent_message do NOT close child or pollute root finalText
    for (let i = 5; i <= 8; i++) feedIndex(i);
    expect([...parser.activeBackgroundTasks]).toEqual([CODEX_CHILD]);
    expect(parser.isStillRunning).toBe(true);
    expect(detectStillRunning("", "", parser, 0)).toBe(true);
    expect(parser.finalText).toBeUndefined();

    // 9..10: explicit background snapshots stay independent from child thread state
    feedIndex(9);
    expect([...parser.activeBackgroundTasks]).toEqual([CODEX_CHILD]);
    feedIndex(10);
    expect(new Set(parser.activeBackgroundTasks)).toEqual(new Set([CODEX_CHILD, "bg-shell-9"]));

    // 11..12: root fast detached background command succeeds cleanly
    feedIndex(11);
    feedIndex(12);
    expect(parser.sawDetachedCommand).toBe(true);
    expect(parser.errors).toBe("");

    // 13..14: root agent_message + turn.completed -> rootFinished is true, but child + bg-shell-9 still running
    feedIndex(13);
    feedIndex(14);
    expect(parser.rootFinished).toBe(true);
    expect(parser.finalText).toBe("主线程已触发后台校验并等待子线程排空。");
    expect(parser.isStillRunning).toBe(true);

    // 15: background snapshot drains, child still open
    feedIndex(15);
    expect([...parser.activeBackgroundTasks]).toEqual([CODEX_CHILD]);
    expect(parser.isStillRunning).toBe(true);

    // 16: child finishes; 17: duplicate wait completion; 18: late child tool completion -> no duplicate close, no resurrection
    feedIndex(16);
    feedIndex(17);
    feedIndex(18);
    expect(parser.activeBackgroundTasks.size).toBe(0);
    expect(parser.isStillRunning).toBe(false);
    expect(detectStillRunning("", "", parser, 0)).toBe(false);
    expect(events.filter((e) => e.kind === "subagent" && e.id === CODEX_CHILD && e.status === "done")).toHaveLength(1);
    expect(events.some((e) => e.kind === "error")).toBe(false);
  });

  it.skipIf(process.platform === "win32").each(["short-lived", "self-stopped"] as const)(
    "does not falsely exit with code 1 for %s detached background command in Codex stream",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), `golden-codex-${mode}-`));
      tempDirs.push(dir);
      const command = mode === "short-lived" ? "echo ok > done.flag &" : "sleep 30 </dev/null >/dev/null 2>&1 &";
      const selfStopSnippet =
        mode === "self-stopped"
          ? 'try { const pids = execFileSync("pgrep", ["-g", String(process.pid)], { encoding: "utf8" }).trim().split(/\\s+/).map(Number).filter(p => p && p !== process.pid); for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch { /* already exited */ } } } catch { /* no remaining group children */ }'
          : "";
      const script = [
        'const { execFileSync } = require("node:child_process");',
        `const command = ${JSON.stringify(command)};`,
        'const item = { type: "command_execution", id: "cmd_bg", command };',
        'console.log(JSON.stringify({ type: "thread.started", thread_id: "33333333-cccc-4333-8333-000000000003" }));',
        'console.log(JSON.stringify({ type: "item.started", item }));',
        'const output = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" });',
        'console.log(JSON.stringify({ type: "item.completed", item: { ...item, aggregated_output: output, exit_code: 0, status: "completed" } }));',
        selfStopSnippet,
        'setTimeout(() => console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } })), 120);',
      ].join("\n");

      const parser = new CodexStreamParser();
      const events: AgentEvent[] = [];
      const exitCode = await runTaskProcess(
        { exe: process.execPath, args: ["-e", script], cwd: dir, env: process.env, parser },
        6,
        {
          out: { stdout: "", stderr: "" },
          onSpawn() {},
          onChunk() {},
          onEvent: (e) => events.push(e),
          onProgress() {},
          onSessionId() {},
          hasWaitingQuestion: () => false,
          registerSteer() {},
          closeSteerIfMatch: (stdin) => stdin.end(),
          registerAnswerer() {},
        },
      );
      expect(exitCode).toBe(0);
      expect(parser.sawDetachedCommand).toBe(true);
      expect(events.some((e) => e.kind === "error")).toBe(false);
      if (mode === "short-lived") expect(existsSync(join(dir, "done.flag"))).toBe(true);
    },
    10_000,
  );
});

describe("Claude Code golden stream-json regression", () => {
  it("tracks multi-step tools, nested subagent, background tasks, follow-up continuation and error terminal state", () => {
    const lines = readFixtureLines("claude-stream-and-bg.jsonl");
    const parser = new ClaudeStreamParser();
    const log = new AgentEventLog();
    const rawEvents: AgentEvent[] = [];

    const feedIndex = (i: number) => {
      const out = parser.feed(lines[i]!) ?? [];
      rawEvents.push(...out);
      for (const ev of out) log.add(ev);
      return out;
    };

    // 0: init
    feedIndex(0);
    expect(parser.sessionId).toBe(CLAUDE_SID);
    expect(parser.model).toBe("claude-opus-4-6");

    // 1..9: Read, Agent subagent + nested Grep, failed Bash, subagent notification, compact_boundary
    for (let i = 1; i <= 9; i++) feedIndex(i);
    expect(parser.contextTokens).toBe(1200 + 42000 + 3800 + 450);
    expect(log.events).toContainEqual(expect.objectContaining({ kind: "tool", id: "toolu_read_1", name: "Read", status: "done" }));
    expect(log.events).toContainEqual(expect.objectContaining({ kind: "tool", id: "toolu_bash_fail", name: "Bash", status: "failed" }));
    expect(log.events).toContainEqual(
      expect.objectContaining({ kind: "tool", id: "toolu_sub_grep", subagent_id: "toolu_agent_1", status: "done" }),
    );
    expect(log.events).toContainEqual(expect.objectContaining({ kind: "subagent", id: "toolu_agent_1", status: "done" }));
    expect(rawEvents).toContainEqual(expect.objectContaining({ kind: "compact", trigger: "auto", pre_tokens: 182400 }));

    // 10..14: Background command bg_cmd_1 launched; Turn 1 finishes with queued_turn_count=1 while bg_cmd_1 still running
    for (let i = 10; i <= 14; i++) feedIndex(i);
    expect(parser.finished).toBe(true);
    expect(parser.resultFailed).toBe(false);
    expect(parser.queuedTurns).toBe(1);
    expect([...parser.activeBackgroundTasks]).toEqual(["bg_cmd_1"]);
    expect(parser.isStillRunning).toBe(true);
    expect(detectStillRunning("", "", parser, 0)).toBe(true);

    // 15: bg_cmd_1 completes -> isStillRunning flips back to false
    feedIndex(15);
    expect(parser.activeBackgroundTasks.size).toBe(0);
    expect(parser.isStillRunning).toBe(false);
    expect(detectStillRunning("", "", parser, 0)).toBe(false);

    // 16..20: Follow-up turn starts bg_watch_2, stops via task_updated, completes with queued_turn_count=0
    for (let i = 16; i <= 20; i++) feedIndex(i);
    expect(parser.activeBackgroundTasks.size).toBe(0);
    expect(parser.queuedTurns).toBe(0);
    expect(parser.resultFailed).toBe(false);
    expect(parser.isStillRunning).toBe(false);
    expect(parser.finalText).toContain("第一轮静态核验完成，集成测试已在后台运行。");
    expect(parser.finalText).toContain("追问续接完成：后台集成测试全部通过，已停止监听任务。");
    const lastUsage = rawEvents.filter((e) => e.kind === "usage").at(-1);
    expect(lastUsage).toMatchObject({
      input_tokens: 80 + 58000 + 1200,
      cache_read_tokens: 58000,
      cache_write_tokens: 1200,
      output_tokens: 340,
      turns: 6,
    });

    // 21..22: Rate-limit rejection and terminal error result
    feedIndex(21);
    feedIndex(22);
    expect(parser.resultFailed).toBe(true);
    expect(parser.queuedTurns).toBe(0);
    expect(parser.rejectedLimit).toEqual({ type: "five_hour", resetsAt: 1798000000 });
    expect(parser.errors).toContain("Rate limit exceeded for five_hour window");
    expect(rawEvents).toContainEqual(expect.objectContaining({ kind: "error", message: "Rate limit exceeded for five_hour window" }));
  });
});

describe("decomposed agent-stream & task-runner helpers", () => {
  it("AgentStreamParser.forBinary routes to the right parser subclass after modularization", () => {
    expect(AgentStreamParser.forBinary("claude")).toBeInstanceOf(ClaudeStreamParser);
    expect(AgentStreamParser.forBinary("codex")).toBeInstanceOf(CodexStreamParser);
    expect(AgentStreamParser.forBinary("antigravity")).toBeInstanceOf(UniversalStreamParser);
  });

  it("TaskLogBuffer maintains monotonic sequence numbers, bounded ring wrap, and clean input echo formatting", () => {
    const buf = new TaskLogBuffer(3);
    expect(buf.nextChunk("t1", "stdout", "a", true).seq).toBe(1);
    expect(buf.nextChunk("t1", "stderr", "w", true).seq).toBe(2);
    expect(buf.nextChunk("t1", "stdout", "b", true).seq).toBe(3);
    expect(buf.nextChunk("t1", "stdout", "c", true).seq).toBe(4);
    expect(buf.getBuffered("t1").map((c) => c.seq)).toEqual([2, 3, 4]);
    expect(buf.stdoutSoFar("t1")).toBe("bc");
    // Unrecorded chunk (cancelled task) does not mutate seq or ring buffer
    expect(buf.nextChunk("t1", "stdout", "late", false).seq).toBe(5);
    expect(buf.getBuffered("t1").map((c) => c.seq)).toEqual([2, 3, 4]);

    expect(formatInputEcho("", "hello")).toBe("[输入] hello\n\n");
    expect(formatInputEcho("prev", "hello")).toBe("\n\n[输入] hello\n\n");
    expect(formatInputEcho("prev\n", "hello")).toBe("\n[输入] hello\n\n");
    expect(formatInputEcho("prev\n\n", "hello")).toBe("[输入] hello\n\n");
  });
});
