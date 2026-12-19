import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { CodexStreamParser, type AgentEvent } from "../src/agent-stream.js";
import { detectStillRunning, TIMED_OUT } from "../src/task-adapters.js";
import { isGroupAlive, waitForPendingProcessKills } from "../src/process-tree.js";
import { runTaskProcess } from "../src/task-runner-process.js";

const child = "child-1";
const spawnCall = { id: "call_a", type: "collab_agent_tool_call", tool: "spawn_agent", receiver_thread_ids: [] };
const spawned = { ...spawnCall, receiver_thread_ids: [child], agents_states: { [child]: { status: "running" } } };
const sub = (status: string) => ({ type: "memento_event", event: { kind: "subagent", id: child, status } });
const shell = (type: string) => ({ type, subagent_thread_id: child, item: { type: "command_execution", id: "cmd", command: "echo ok" } });
const snapshot = (tasks: string[]) => ({ type: "memento_event", event: { kind: "background", tasks: tasks.map(id => ({ id })) } });
function stream() {
  const parser = new CodexStreamParser();
  const events: AgentEvent[] = [];
  const push = (row: unknown) => events.push(...(parser.feed(JSON.stringify(row)) ?? []));
  return { parser, push, events };
}

it("keeps a Codex child open across tool completions and closes it exactly once on a thread terminal event", () => {
  const { parser, push, events } = stream();
  push({ type: "item.started", item: spawnCall });
  push(sub("running"));
  push({ type: "item.completed", item: spawned });
  expect([...parser.activeBackgroundTasks]).toEqual([child]);
  push(shell("item.started"));
  push(shell("item.completed"));
  push({ type: "item.completed", subagent_thread_id: child, item: { type: "agent_message", text: "one step" } });
  expect(detectStillRunning("", "", parser, 0)).toBe(true);
  expect(parser.finalText).toBeUndefined();
  push(sub("done"));
  push({ type: "item.completed", item: { ...spawned, tool: "wait", agents_states: { [child]: { status: "completed" } } } });
  push(shell("item.completed"));
  expect(parser.activeBackgroundTasks.size).toBe(0);
  expect(parser.isStillRunning).toBe(false);
  expect(events.filter(e => e.kind === "subagent" && e.status === "done")).toHaveLength(1);
  expect(events.some(e => e.kind === "subagent" && e.id === "call_a")).toBe(false);
});

it("keeps explicit snapshots independent from children, including failure, interrupted and follow-up turns", () => {
  const { parser, push } = stream();
  push(sub("running"));
  expect(parser.isStillRunning).toBe(true);
  push(snapshot([]));
  expect(parser.activeBackgroundTasks.has(child)).toBe(true);
  push(snapshot(["separate-job"]));
  push(sub("failed"));
  expect([...parser.activeBackgroundTasks]).toEqual(["separate-job"]);
  push(sub("running"));
  push(snapshot([]));
  expect(parser.isStillRunning).toBe(true);
  push({ type: "item.completed", item: { ...spawned, tool: "wait", agents_states: { [child]: { status: "interrupted" } } } });
  expect(parser.isStillRunning).toBe(false);
  push({ type: "item.started", item: spawnCall });
  push({ type: "item.completed", item: { ...spawnCall, status: "failed" } });
  expect(parser.isStillRunning).toBe(false);
});

it("does not resurrect a finished child on a delayed spawn acknowledgement", () => {
  const { parser, push } = stream();
  push({ type: "item.started", item: spawnCall });
  push(sub("running"));
  push(sub("done"));
  push({ type: "item.completed", item: spawned });
  expect(parser.activeBackgroundTasks.size).toBe(0);
  expect(parser.isStillRunning).toBe(false);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("waits for the actual non-interactive shell job with no printed PID through codex_app", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-bg-"));
  dirs.push(dir);
  const bin = join(dir, "codex");
  const runner = fileURLToPath(new URL("../assets/codex_app.mjs", import.meta.url));
  writeFileSync(bin, `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const send = m => process.stdout.write(JSON.stringify(m) + "\\n");
const notify = (method, params) => send({ method, params });
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: {} });
  if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "root" } } });
  if (m.method !== "turn/start") return;
  send({ id: m.id, result: { turn: { id: "t1" } } });
  const emit = (method, item, threadId = "root") => notify(method, { threadId, item });
  const spawn = { type: "collabAgentToolCall", id: "call_a", tool: "spawnAgent", receiverThreadIds: [] };
  emit("item/started", spawn);
  notify("thread/started", { thread: { id: "child-1" } });
  emit("item/completed", { ...spawn, receiverThreadIds: ["child-1"], status: "completed" });
  const command = "(sleep 1.4; echo ok > result) </dev/null >/dev/null 2>&1 &";
  const cmd = { type: "commandExecution", command, id: "cmd" };
  emit("item/started", cmd, "child-1");
  const result = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" });
  emit("item/completed", { ...cmd, aggregatedOutput: result, exitCode: 0, status: "completed" }, "child-1");
  notify("turn/completed", { threadId: "root", turn: { id: "t1", status: "completed" } });
  setTimeout(() => notify("turn/completed", { threadId: "child-1", turn: { id: "t2", status: "interrupted" } }), 550);
});
`);
  chmodSync(bin, 0o755);
  const { parser, events } = stream();
  const code = await runTaskProcess(
    { exe: process.execPath, args: [runner, "--codex", bin, "--", "test"], cwd: dir, env: process.env, parser },
    8,
    {
      out: { stdout: "", stderr: "" }, onSpawn() {}, onChunk() {}, onEvent: e => events.push(e),
      onProgress() {}, onSessionId() {}, hasWaitingQuestion: () => false, registerSteer() {},
      closeSteerIfMatch: stdin => stdin.end(), registerAnswerer() {},
    },
  );
  expect(code).toBe(0);
  expect(existsSync(join(dir, "result"))).toBe(true);
  expect(events.filter(e => e.kind === "subagent" && e.status === "failed")).toHaveLength(1);
  expect(parser.backgroundProcessPids.size).toBe(0);
  expect(detectStillRunning("", "", parser, code)).toBe(false);
}, 15_000);

it.skipIf(process.platform === "win32").each(["cancel", "timeout", "foreground"])(
  "cleans up the Codex process group after %s and closes steering once",
  async mode => {
    const dir = mkdtempSync(join(tmpdir(), "codex-drain-"));
    dirs.push(dir);
    const command = mode === "foreground" ? "printf ok" : "sleep 12 </dev/null >/dev/null 2>&1 &";
    const program = [
      'const { execFileSync } = require("node:child_process");',
      'const command = ' + JSON.stringify(command) + ';',
      'const output = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" });',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"command_execution",id:"cmd",command,aggregated_output:output,exit_code:0}}));',
      'console.log(JSON.stringify({type:"turn.completed"}));',
    ].join("\n");
    const { parser } = stream();
    const controller = new AbortController();
    let pgid = 0;
    let closed = 0;
    let progress = 0;
    const outcome = await runTaskProcess(
      { exe: process.execPath, args: ["-e", program], cwd: dir, env: process.env, parser },
      mode === "timeout" ? 1 : 0,
      {
        signal: controller.signal, out: { stdout: "", stderr: "" },
        onSpawn: proc => { pgid = proc.pid!; }, onChunk() {}, onEvent() {},
        onProgress: () => { progress++; if (mode === "cancel") controller.abort(); },
        onSessionId() {}, hasWaitingQuestion: () => false, registerSteer() {},
        closeSteerIfMatch: stdin => { closed++; stdin.end(); }, registerAnswerer() {},
      },
    );
    expect(outcome).toBe(mode === "foreground" ? 0 : mode === "timeout" ? TIMED_OUT : 130);
    expect(progress).toBe(mode === "foreground" ? 0 : 1);
    expect(closed).toBe(1);
    await waitForPendingProcessKills(2000);
    expect(pgid).toBeGreaterThan(1);
    expect(isGroupAlive(pgid)).toBe(false);
  },
  8000,
);

it.skipIf(process.platform === "win32").each(["done", "cancel"])(
  "handles a shell outside the runner group without relying on a printed job id (%s)",
  async mode => {
    const dir = mkdtempSync(join(tmpdir(), "codex-group-"));
    dirs.push(dir);
    const command = "sleep 0.35; nohup /bin/sh -c 'sleep 1.2; echo ok > result' </dev/null >/dev/null 2>&1 &";
    const program = [
      'const command = ' + JSON.stringify(command) + ';',
      'const item = {type:"command_execution",id:"job",command};',
      'const finish = () => console.log(JSON.stringify({type:"item.completed",item:{...item,aggregated_output:"",exit_code:0}}));',
      'const shell = require("node:child_process").spawn("/bin/sh",["-c",command],{detached:true,stdio:"ignore"});',
      'require("node:fs").writeFileSync("group",String(shell.pid));',
      'console.log(JSON.stringify({type:"item.started",item}));',
      'shell.once("exit",finish);',
    ].join("\n");
    const { parser, events } = stream();
    const controller = new AbortController();
    const out = { stdout: "", stderr: "" };
    const outcome = await runTaskProcess(
      { exe: process.execPath, args: ["-e", program], cwd: dir, env: process.env, parser }, 5, {
        signal: controller.signal, out, onSpawn() {}, onChunk() {},
        onEvent(e) { events.push(e); }, onProgress() { if (mode === "cancel") controller.abort(); },
        onSessionId() {}, hasWaitingQuestion: () => false, registerSteer() {},
        closeSteerIfMatch: stdin => stdin.end(), registerAnswerer() {},
      },
    );
    expect(outcome, out.stderr).toBe(mode === "done" ? 0 : 130);
    await waitForPendingProcessKills();
    const pgid = Number(readFileSync(join(dir, "group"), "utf8"));
    expect(pgid).toBeGreaterThan(1);
    expect(isGroupAlive(pgid)).toBe(false);
    expect(existsSync(join(dir, "result"))).toBe(mode === "done");
  },
  9000,
);

it.skipIf(process.platform === "win32")(
  "tracks a separate process group even when its leader execs a non-shell binary",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-tail-exec-"));
    dirs.push(dir);
    const command = "sleep 0.7 &";
    const program = [
      'const command = ' + JSON.stringify(command) + ';',
      'const item = {type:"command_execution",id:"tail",command};',
      // Simulate zsh/sh tail-exec optimization where the group leader ucomm is "node", not a shell name.
      'const child = require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>require(\'node:fs\').writeFileSync(\'result\',\'ok\'),600)"],{detached:true,stdio:"ignore"});',
      'console.log(JSON.stringify({type:"item.started",item}));',
      'setTimeout(()=>{',
      '  console.log(JSON.stringify({type:"item.completed",item:{...item,aggregated_output:"",exit_code:0}}));',
      '  console.log(JSON.stringify({type:"turn.completed"}));',
      '}, 150);',
    ].join("\n");
    const { parser } = stream();
    const out = { stdout: "", stderr: "" };
    const outcome = await runTaskProcess(
      { exe: process.execPath, args: ["-e", program], cwd: dir, env: process.env, parser }, 5, {
        out, onSpawn() {}, onChunk() {}, onEvent() {}, onProgress() {},
        onSessionId() {}, hasWaitingQuestion: () => false, registerSteer() {},
        closeSteerIfMatch: stdin => stdin.end(), registerAnswerer() {},
      },
    );
    expect(outcome, out.stderr).toBe(0);
    expect(existsSync(join(dir, "result"))).toBe(true);
  },
  9000,
);

it.skipIf(process.platform === "win32").each(["fast", "self-stopped"])(
  "does not falsely fail a %s detached shell command that already finished before turn end",
  async mode => {
    const dir = mkdtempSync(join(tmpdir(), "codex-fast-bg-"));
    dirs.push(dir);
    const command = mode === "fast" ? "echo ok > result &" : "sleep 30 </dev/null >/dev/null 2>&1 &";
    const cleanup = mode === "self-stopped"
      ? 'try { const pids = execFileSync("pgrep", ["-g", String(process.pid)], { encoding: "utf8" }).trim().split(/\\s+/).map(Number).filter(p => p && p !== process.pid); for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch {} } } catch {}'
      : "";
    const program = [
      'const { execFileSync } = require("node:child_process");',
      'const command = ' + JSON.stringify(command) + ';',
      'const item = {type:"command_execution",id:"cmd1",command};',
      'console.log(JSON.stringify({type:"item.started",item}));',
      'const output = execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" });',
      'console.log(JSON.stringify({type:"item.completed",item:{...item,aggregated_output:output,exit_code:0}}));',
      cleanup,
      'setTimeout(() => console.log(JSON.stringify({type:"turn.completed"})), 150);',
    ].join("\n");
    const { parser, events } = stream();
    const out = { stdout: "", stderr: "" };
    const outcome = await runTaskProcess(
      { exe: process.execPath, args: ["-e", program], cwd: dir, env: process.env, parser }, 5, {
        out, onSpawn() {}, onChunk() {}, onEvent(e) { events.push(e); }, onProgress() {},
        onSessionId() {}, hasWaitingQuestion: () => false, registerSteer() {},
        closeSteerIfMatch: stdin => stdin.end(), registerAnswerer() {},
      },
    );
    expect(outcome, out.stderr).toBe(0);
    expect(events.some(e => e.kind === "error")).toBe(false);
    if (mode === "fast") expect(existsSync(join(dir, "result"))).toBe(true);
  },
  8000,
);
