import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AgyCliStreamParser, type AgentEvent } from "../src/agent-stream.js";
import { AgyCliTranscriptTailer, openBackgroundTasks } from "../src/antigravity.js";
import { TaskRunner } from "../src/task-runner.js";
import { runTaskProcess } from "../src/task-runner-process.js";
import { TIMED_OUT, type RunSpec } from "../src/task-adapters.js";

const cid = "11111111-2222-3333-4444-555555555555";
const child = "55555555-2222-3333-4444-555555555555";
type Step = Record<string, unknown>;
const started = (n: number): Step => ({
  type: "GENERIC", step_index: n + 10, status: "RUNNING",
  content: "Created At: now\nCommand running in background with ID: " + cid + "/task-" + n,
});
const message = (n: number, body: string): Step => ({
  type: "SYSTEM_MESSAGE", step_index: n + 30, status: "DONE",
  content: "[Message] sender=" + cid + "/task-" + n + " content=" + body,
});
const jsonl = (...steps: Step[]) => steps.map(s => JSON.stringify(s)).join("\n") + "\n";
const ended = message(1, "Command exited with code 0.");
const stop = (id: string) => ({
  type: "PLANNER_RESPONSE", step_index: 75, status: "DONE", source: "MODEL",
  tool_calls: [{ name: "manage_task", args: JSON.stringify({ Action: '"kill"', TaskId: JSON.stringify(id) }) }],
});

it.each([
  stop("task-1"),
  { type: "GENERIC", step_index: 70, status: "DONE", content: 'Task "task-1" cancelled. Status: CANCELLED' },
  { type: "GENERIC", step_index: 11, status: "FAILED" },
  message(1, "Status: ERROR"),
  ended,
])("matches exact background ids during replay and incremental cancellation %#", terminal => {
  const parser = new AgyCliStreamParser();
  const steps = [started(1), started(10), message(1, "Background command is still running after 360s"), stop("bbbbbbbb/task-1")];
  for (const step of steps) parser.feedTranscriptStep(step);
  expect(parser.activeBackgroundTaskIds.size).toBe(2);
  expect(openBackgroundTasks(jsonl(...steps), 0)).toHaveLength(2);
  const events = parser.feedTranscriptStep(terminal);
  expect(events.filter(e => e.kind === "background")).toHaveLength(1);
  expect(parser.feedTranscriptStep(terminal)).toEqual([]);
  const remaining = [cid + "/task-10"];
  expect([...parser.activeBackgroundTasks]).toEqual(remaining);
  expect([...parser.activeBackgroundTaskIds.keys()]).toEqual(remaining);
  expect(openBackgroundTasks(jsonl(...steps, terminal, terminal), 0)).toEqual(remaining);
});

it("pairs separate statuses with their own command in a combined tool response", () => {
  const summary = { type: "GENERIC", step_index: 43, status: "DONE", content: "task-1 Status: RUNNING\ntask-10 Status: CANCELLED" };
  const rows = [started(1), started(10), summary];
  expect(openBackgroundTasks(jsonl(...rows), 0)).toEqual([cid + "/task-1"]);
  const parser = new AgyCliStreamParser();
  for (const row of rows) parser.feedTranscriptStep(row);
  expect([...parser.activeBackgroundTaskIds.keys()]).toEqual([cid + "/task-1"]);
});

let home: string;
let file: string;
const log = (id: string) => {
  const dir = join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  return join(dir, "transcript.jsonl");
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-lifecycle-"));
  file = log(cid);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 4 });
});

function spec(parser: AgyCliStreamParser, hold = false): RunSpec {
  const line = JSON.stringify({ event: "init", conversation_id: cid });
  return {
    exe: process.execPath, cwd: home, env: process.env, parser,
    args: ["-e", "console.log(" + JSON.stringify(line) + ");" + (hold ? "setInterval(() => {}, 1000)" : "")],
  };
}
function run(timeout: number, onProgress: () => void, hold = false) {
  const parser = new AgyCliStreamParser();
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  const result = runTaskProcess(spec(parser, hold), timeout, {
    signal: controller.signal,
    out: { stdout: "", stderr: "" }, onSpawn() {}, onChunk() {}, onEvent: e => events.push(e),
    onProgress, onSessionId() {}, hasWaitingQuestion: () => false, registerSteer() {},
    closeSteerIfMatch: stdin => stdin.end(), registerAnswerer() {},
  });
  return { parser, events, result, controller };
}

it("stops waiting at cancel even with no deadline and sends no events after task_finished", async () => {
  writeFileSync(file, jsonl(started(1)));
  const sent: Record<string, unknown>[] = [];
  const runner = new TaskRunner(m => { sent.push(m); });
  const id = "cancel-after-exit";
  const api = runner as unknown as {
    outputs: Map<string, { stdout: string; stderr: string }>;
    runOnce: (id: string, s: RunSpec, timeout: number) => Promise<number>;
  };
  api.outputs.set(id, { stdout: "", stderr: "" });
  const outcome = api.runOnce(id, spec(new AgyCliStreamParser()), 0);
  try {
    await vi.waitFor(() => expect(sent.some(m => m.type === "task_progress")).toBe(true), { timeout: 5000 });
    runner.cancel(id);
    runner.cancel(id);
    const after = sent.length;
    runner.sendChunk(id, "stdout", "late chunk");
    runner.emitEvent(id, { kind: "text", text: "late event" });
    expect(await Promise.race([outcome, wait(600, "stuck")])).toBe(130);
    appendFileSync(file, jsonl(ended));
    await wait(450);
    expect(sent).toHaveLength(after);
    expect(sent.filter(m => m.type === "task_finished")).toHaveLength(1);
    expect(sent.at(-1)).toMatchObject({ type: "task_finished", status: "cancelled" });
  } finally {
    appendFileSync(file, jsonl(ended));
    runner.dispose();
  }
}, 12_000);

it("refreshes inactivity on genuine post-exit progress and disarms both watchdogs", async () => {
  writeFileSync(file, jsonl(started(1)));
  const timers = vi.spyOn(globalThis, "setTimeout");
  const clears = vi.spyOn(globalThis, "clearTimeout");
  let ticker: NodeJS.Timeout | undefined;
  let count = 0;
  const task = run(1.2, () => {
    ticker ??= setInterval(() => {
      count++;
      appendFileSync(file, jsonl(count === 10 ? ended : {
        step_index: 80 + count, status: "DONE", type: "PLANNER_RESPONSE", source: "MODEL", content: "progress " + count,
      }));
      if (count === 10) clearInterval(ticker);
    }, 180);
  });
  try {
    expect(await task.result).toBe(0);
    expect(count).toBe(10);
    expect(task.parser.transcriptOpenIds).toEqual([]);
    const watchdogs = timers.mock.calls.flatMap(([, ms], i) =>
      ms === 1200 || ms === 300_000 ? [timers.mock.results[i]?.value] : []);
    expect(watchdogs.length).toBeGreaterThanOrEqual(2);
    for (const handle of watchdogs) expect(clears).toHaveBeenCalledWith(handle);
  } finally {
    clearInterval(ticker);
    task.controller.abort();
  }
}, 10_000);

it.skipIf(process.platform === "win32")("does not start a second background wait on process timeout", async () => {
  writeFileSync(file, jsonl(started(1)));
  const progress = vi.fn();
  const task = run(0.9, progress, true);
  expect(await task.result).toBe(TIMED_OUT);
  expect(progress).not.toHaveBeenCalled();
}, 8000);

it("reads a large unchanged parent once in chunks and observes completion in the child alone", async () => {
  const launch = { type: "GENERIC", step_index: 1, status: "DONE", content: "Created the following subagent:\n" + JSON.stringify({ conversationId: child }) };
  const partial = { type: "SYSTEM_MESSAGE", step_index: 2, status: "DONE", content: "[Message] sender=" + child + " content=已完成 1 项，还剩 2 项" };
  writeFileSync(file, jsonl(...Array<Step>(43).fill({ content: "x".repeat(100_000) }), launch, partial));
  const childLog = log(child);
  writeFileSync(childLog, jsonl({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{}] }));
  const reads = vi.spyOn(AgyCliTranscriptTailer.prototype, "poll");
  let finish: NodeJS.Timeout | undefined;
  const task = run(6, () => {
    finish ??= setTimeout(() => appendFileSync(childLog, jsonl({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE" })), 1150);
  });
  try {
    expect(await task.result).toBe(0);
    expect(finish).toBeDefined();
    expect(reads.mock.results.filter(result => result.value.length)).toHaveLength(3);
    expect(reads.mock.results.length).toBeGreaterThan(4);
    expect(task.parser.transcriptOpenIds).toEqual([]);
  } finally {
    clearTimeout(finish);
    task.controller.abort();
  }
}, 12_000);

it("follows rotation, split UTF-8, and a complete final record without a newline", () => {
  writeFileSync(file, jsonl(started(1)));
  const tail = new AgyCliTranscriptTailer(home, cid);
  expect(tail.poll()).toEqual([]);
  const bytes = Buffer.from(JSON.stringify({ content: "检查" }));
  appendFileSync(file, bytes.subarray(0, bytes.length - 4));
  expect(tail.poll()).toEqual([]);
  appendFileSync(file, bytes.subarray(bytes.length - 4));
  expect(tail.poll()).toEqual([{ content: "检查" }]);
  renameSync(file, file + ".old");
  writeFileSync(file, jsonl(started(10)));
  expect(tail.poll()).toEqual([started(10)]);
});

it("ignores the second log's delayed copy but accepts a reused job number", () => {
  const tail = new AgyCliTranscriptTailer(home, cid);
  const parser = new AgyCliStreamParser();
  const drain = () => {
    for (const step of tail.poll()) parser.feedTranscriptStep(step);
    return tail.backgroundSnapshot(parser.background).ids;
  };
  writeFileSync(file, jsonl(started(1), ended));
  expect(drain()).toEqual([]);
  const full = join(file, "..", "transcript_full.jsonl");
  writeFileSync(full, jsonl(started(1)));
  expect(drain()).toEqual([]);
  appendFileSync(file, jsonl({ ...started(1), step_index: 111 }));
  expect(drain()).toEqual([cid + "/task-1"]);
  appendFileSync(full, jsonl(ended));
  expect(drain()).toEqual([cid + "/task-1"]);
});

it("recognizes the final planner response in a child with only a full transcript", () => {
  const tail = new AgyCliTranscriptTailer(home, cid);
  const parser = new AgyCliStreamParser();
  parser.feedTranscriptStep({ type: "GENERIC", step_index: 1, content: "Subagent " + child + " is running" });
  parser.feedTranscriptStep({ type: "SYSTEM_MESSAGE", step_index: 2, content: "[Message] sender=" + child + " content=已完成第一步" });
  expect(tail.backgroundSnapshot(parser.background).ids).toEqual([child]);
  writeFileSync(join(log(child), "..", "transcript_full.jsonl"), jsonl({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE" }));
  expect(tail.backgroundSnapshot(parser.background).ids).toEqual([]);
});

it("closes real Antigravity one-shot schedule timers whose SYSTEM_MESSAGE carries only the prompt text while keeping still-running notices open", () => {
  const timerStart: Step = {
    type: "GENERIC",
    step_index: 361,
    status: "RUNNING",
    content: "Created At: now\nTool is running as a background task with task id: " + cid + "/task-361\nTask Description: Timer: 4m, Prompt: 检查 CI 状态",
  };
  const timerFiredPromptOnly: Step = {
    type: "SYSTEM_MESSAGE",
    step_index: 363,
    status: "DONE",
    content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T08:13:54Z sender=" + cid + "/task-361 priority=MESSAGE_PRIORITY_HIGH content=检查 CI 状态并核验线上健康\n</SYSTEM_MESSAGE>",
  };
  const cmdStillRunning = message(1, 'Background command is still running after 120s: echo "Command exited with code 0"');
  const parser = new AgyCliStreamParser();
  for (const step of [timerStart, started(1), cmdStillRunning]) parser.feedTranscriptStep(step);
  expect([...parser.activeBackgroundTaskIds.keys()]).toEqual([cid + "/task-361", cid + "/task-1"]);
  parser.feedTranscriptStep(timerFiredPromptOnly);
  expect([...parser.activeBackgroundTaskIds.keys()]).toEqual([cid + "/task-1"]);
  expect(openBackgroundTasks(jsonl(timerStart, started(1), cmdStillRunning, timerFiredPromptOnly), 0)).toEqual([cid + "/task-1"]);
});
