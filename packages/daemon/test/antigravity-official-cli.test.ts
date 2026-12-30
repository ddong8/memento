// A machine without the Antigravity app (a server with no desktop): the daemon runs Google's own agy CLI
// in print mode instead and reads its stream-json. A fake agy stands in for the CLI, printing the events
// https://antigravity.google/docs/cli/headless documents; finding the app and the CLI is stubbed out, and so is
// memento's runner (a build output, missing on a fresh checkout), which the CLI takes over from anyway.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

const dir = mkdtempSync(join(tmpdir(), "agy-official-"));
const fakeAgy = join(dir, "agy");
const CID = "c3b66b04-872b-4fbe-a3a4-058a026ef20a";
const BG_CID = "5d0f1b8e-2a71-4c39-9e64-0b7f3c1a9d42";

vi.mock("../src/antigravity.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/antigravity.js")>();
  return {
    ...real,
    antigravityExecutable: async () => join(dir, "agy_cli.mjs"),
    discoverAntigravityEnv: async () => null,
    officialAgyCli: async () => fakeAgy,
    ensureOfficialAgyCli: async () => fakeAgy,
  };
});

const { WsTaskClient } = await import("../src/ws-client.js");

beforeAll(() => {
  const js = join(dir, "fake_agy.mjs");
  writeFileSync(
    js,
    `
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify({ args, electron: process.env.ELECTRON_RUN_AS_NODE ?? null }) + "\\n");
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : "";
const emit = (e) => console.log(JSON.stringify(e));
if (args[0] === "models") {
  console.log("Fetching available models...\\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\\ngemini-4-argon-high\tGemini 4 Argon (High)\\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)");
  process.exit(0);
}
if (args.at(-1) === "后台监听防卡死") {
  const cid = "6f1c9a0e-3b2d-4c8a-9f11-223344556677";
  const logs = join(${JSON.stringify(join(dir, "hol-home"))}, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const now = new Date().toISOString().replace(/\\.\\d+Z$/, "Z");
  const step = (s) => appendFileSync(join(logs, "transcript.jsonl"), JSON.stringify(s) + "\\n");
  emit({ event: "init", conversation_id: cid, init: { cwd: process.cwd() } });
  emit({ event: "step_update", step_update: { conversation_id: cid, step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "kubectl exec deploy/filmkit -- tail -f daemon.log" } } } });
  step({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: now, thinking: "核查渲染守护进程", tool_calls: [{ name: "run_command", args: { CommandLine: '"kubectl exec deploy/filmkit -- tail -f daemon.log"' } }] });
  step({ step_index: 2, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: now, content: "Created At: " + now + "\\nTool is running as a background task with task id: " + cid + "/task-2\\nTask Description: kubectl tail" });
  step({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: now, content: "主回复已立刻输出，后台监听运行中。" });
  console.error("root agent idle; waiting up to 7185s for 1 background task(s)");
  // Simulate agy stdout head-of-line blocking for 900ms while background task runs
  setTimeout(() => {
    step({ step_index: 4, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: now, content: "<SYSTEM_MESSAGE>\\n[Message] sender=" + cid + "/task-2 content=Task id \\"" + cid + "/task-2\\" finished with result:\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>" });
    emit({ event: "step_update", step_update: { conversation_id: cid, step_index: 2, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", output: "ALL_DONE" } } });
    emit({ event: "step_update", step_update: { conversation_id: cid, step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "主回复已立刻输出，后台监听运行中。\\n" } });
    emit({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "主回复已立刻输出，后台监听运行中。\\n", num_turns: 1 } });
    process.exit(0);
  }, 900);
  await new Promise(() => {});
}
// A run that starts commands in the background: the CLI writes the conversation's transcript, which says
// whether each one ended (its stream and the reply don't)
const bg = args.at(-1) === "后台跑测试" ? "ended" : args.at(-1) === "后台起服务" ? "open" : "";
if (bg) {
  const cid = "${BG_CID}";
  const logs = join(${JSON.stringify(join(dir, "home"))}, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const now = new Date().toISOString().replace(/\\.\\d+Z$/, "Z");
  const step = (s) => appendFileSync(join(logs, "transcript_full.jsonl"), JSON.stringify(s) + "\\n");
  // One from an earlier turn that never ended doesn't count for this one
  step({ step_index: 1, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: "2026-01-01T00:00:00Z", content: "Created At: 2026-01-01T00:00:00Z\\nTool is running as a background task with task id: " + cid + "/task-1\\nTask Description: npm run dev" });
  step({ step_index: 12, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: now, content: "Created At: " + now + "\\nTool is running as a background task with task id: " + cid + "/task-12\\nTask Description: npm test" });
  emit({ event: "init", conversation_id: cid, init: { cwd: process.cwd() } });
  emit({ event: "step_update", step_update: { conversation_id: cid, step_index: 12, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "Tool is running as a background task with task id: " + cid + "/task-12" } } });
  emit({ event: "step_update", step_update: { conversation_id: cid, step_index: 13, state: "DONE", step_type: "agent_response", text_delta: "正在后台执行测试（task-12），完成后汇总。" } });
  if (bg === "ended") {
    step({ step_index: 14, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: now, content: "<SYSTEM_MESSAGE>\\n[Message] timestamp=" + now + " sender=" + cid + "/task-12 priority=MESSAGE_PRIORITY_HIGH content=Task id \\"" + cid + "/task-12\\" finished with result:\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>" });
  }
  emit({ event: "step_update", step_update: { conversation_id: cid, step_index: 15, state: "DONE", step_type: "agent_response", text_delta: "测试全部通过。" } });
  emit({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "测试全部通过。", num_turns: 1 } });
  process.exit(0);
}
// Gemini 4 Argon (the default) out of its quota, once the test says so
const out = (f) => existsSync(join(${JSON.stringify(dir)}, f));
if ((out("argon-out") && (!model || model.startsWith("gemini-4-argon"))) || (out("flash-out") && model.startsWith("gemini-3.8-flash"))) {
  const quota = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 58h12m23s.";
  // The real CLI fails before its init event, so the default's name is never reported
  emit({ event: "result", result: { conversation_id: "${CID}", status: "ERROR", response: "", error: quota } });
  console.error("error: " + quota + "\\nAGY_ERROR: " + JSON.stringify({ short_error: "RESOURCE_EXHAUSTED (code 429): " + quota }));
  process.exit(1);
}
if (args.includes("--model") && model === "pro") {
  emit({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: "invalid model selection (--model \\"pro\\" --effort \\"\\"): model pro is not recognized as a known model or custom model in settings" } });
  process.exit(1);
}
emit({ event: "init", conversation_id: "${CID}", init: { cwd: process.cwd(), tools: ["run_command"], permission_mode: "request-review" } });
emit({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 0, state: "DONE", step_type: "user_input" } });
emit({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { AbsolutePath: "/srv/app/README.md" } } } });
emit({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 1, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { AbsolutePath: "/srv/app/README.md" }, output: "# app" } } });
emit({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 2, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "", error: { type: "EXIT", message: "exit 1" } } } });
emit({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "改好了，" } });
emit({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "测试已过。\\n" } });
emit({ event: "result", result: { conversation_id: "${CID}", status: "SUCCESS", response: "改好了，测试已过。\\n", duration_seconds: 6.88, num_turns: 1, usage: { input_tokens: 10418, output_tokens: 589, cache_read_tokens: 8113 } } });
`,
  );
  writeFileSync(fakeAgy, `#!/bin/sh\nexec '${process.execPath}' '${js}' "$@"\n`);
  chmodSync(fakeAgy, 0o755);
});

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

async function runTask(taskId: string, payload: Record<string, unknown>, timeoutSeconds = 120) {
  const received: Record<string, unknown>[] = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  let resolveDone!: (m: Record<string, unknown>) => void;
  const finished = new Promise<Record<string, unknown>>((r) => (resolveDone = r));
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "connected", device_name: "test" }));
      ws.send(JSON.stringify({ type: "task_dispatch", task: { id: taskId, action: "agent", timeout_seconds: timeoutSeconds, payload: { binary: "agy", cwd: dir, ...payload } } }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      received.push(msg);
      if (msg.type === "task_finished") {
        if (typeof msg.task_id === "string") {
          ws.send(JSON.stringify({ type: "task_finished_ack", task_id: msg.task_id }));
        }
        if (msg.task_id === taskId) resolveDone(msg);
      }
    });
  });
  await new Promise((r) => wss.once("listening", r));
  const port = (wss.address() as { port: number }).port;
  const client = new WsTaskClient({ serverUrl: `http://127.0.0.1:${port}`, token: "t", deviceId: `dev-${taskId}`, deviceName: "test", platform: "test", extraWatchDirs: [] });
  void client.start();
  const done = await finished;
  client.dispose();
  await new Promise((r) => wss.close(r));
  const events = received.filter((m) => m.type === "agent_event").map((m) => m.event as Record<string, unknown>);
  return { done, events, received };
}

const calls = () =>
  readFileSync(join(dir, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { args: string[]; electron: string | null });

const isTaskCall = (c: { args: string[] }) => c.args[0] !== "models" && c.args[0] !== "acp" && !c.args.includes("/usage");

it.skipIf(process.platform === "win32")(
  "no Antigravity app: the task runs Google's agy CLI in print mode, with its steps, reply and conversation",
  async () => {
    const { done, events } = await runTask("feedbeef-0000-4000-8000-0000000000b1", { prompt: "修好测试", effort: "high" });
    expect(done, `${done.error}\n${done.stderr}`).toMatchObject({ status: "succeeded", session_id: CID });
    expect(String(done.stdout)).toContain("改好了，测试已过。");
    // The first run, not the model listing / usage probe the quota report on connecting does
    const { args, electron } = calls().find(isTaskCall)!;
    expect(args).toEqual(["--effort", "high", "--print-timeout", "105s", "--dangerously-skip-permissions", "--output-format", "stream-json", "-p", "修好测试"]);
    // The CLI is a program of its own, not a script for this runtime
    expect(electron).toBeNull();
    const tools = events.filter((e) => e.kind === "tool");
    expect(tools).toContainEqual(expect.objectContaining({ id: "agy_step_1", name: "view_file", detail: "/srv/app/README.md", status: "done", output: "# app" }));
    expect(tools).toContainEqual(expect.objectContaining({ id: "agy_step_2", name: "run_command", detail: "npm test", status: "failed", output: "exit 1" }));
    expect(events).toContainEqual(expect.objectContaining({ kind: "usage", input_tokens: 10418, cache_read_tokens: 8113, output_tokens: 589, duration_ms: 6880 }));
  },
  45_000,
);

it.skipIf(process.platform === "win32")(
  "a model the CLI doesn't know (memento's tier names) is dropped for its default, in the same conversation",
  async () => {
    const before = calls().length;
    const { done } = await runTask("feedbeef-0000-4000-8000-0000000000b2", { prompt: "继续", model: "pro", session_id: CID });
    expect(done, `${done.error}\n${done.stderr}`).toMatchObject({ status: "succeeded", session_id: CID });
    const [first, retry] = calls().slice(before).filter(isTaskCall);
    expect(first!.args).toEqual(expect.arrayContaining(["--conversation", CID, "--model", "pro"]));
    expect(retry!.args).toEqual(expect.arrayContaining(["--conversation", CID]));
    expect(retry!.args).not.toContain("--model");
  },
  45_000,
);

it.skipIf(process.platform === "win32")(
  "a model out of quota (each has its own) goes on with another, and the next task skips it from the start",
  async () => {
    writeFileSync(join(dir, "argon-out"), "");
    const before = calls().length;
    const { done, events } = await runTask("feedbeef-0000-4000-8000-0000000000b3", { prompt: "加个函数", effort: "medium" });
    expect(done, `${done.error}\n${done.stderr}`).toMatchObject({ status: "succeeded", session_id: CID });
    expect(done.error_type ?? null).toBeNull();
    const runs = calls().slice(before).filter(isTaskCall);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.args).not.toContain("--model");
    expect(runs[1]!.args).toEqual(expect.arrayContaining(["--model", "gemini-3.8-flash-medium"]));
    expect(JSON.stringify(events) + String(done.stderr)).toContain("改用 Gemini 3.8 Flash (Medium)");

    const next = calls().length;
    const second = await runTask("feedbeef-0000-4000-8000-0000000000b4", { prompt: "再加一个" });
    expect(second.done).toMatchObject({ status: "succeeded" });
    const runs2 = calls().slice(next).filter(isTaskCall);
    expect(runs2).toHaveLength(1);
    expect(runs2[0]!.args).toEqual(expect.arrayContaining(["--model", "gemini-3.8-flash-medium"]));
  },
  45_000,
);

it.skipIf(process.platform === "win32")(
  "every model out of quota: the task ends as out of quota, with the CLI's message",
  async () => {
    writeFileSync(join(dir, "flash-out"), "");
    const { done } = await runTask("feedbeef-0000-4000-8000-0000000000b5", { prompt: "x", model: "gemini-4-argon-high" });
    expect(done).toMatchObject({ status: "failed", error_type: "usage_limit" });
    expect(String(done.error)).toContain("Individual quota reached");
    expect(String(done.stderr)).not.toContain("模型容灾降级");
  },
  45_000,
);

it.skipIf(process.platform === "win32")(
  "follows background commands to the end recorded in the transcript and times out unfinished commands",
  async () => {
    const home = process.env.HOME;
    process.env.HOME = join(dir, "home");
    try {
      const ended = await runTask("feedbeef-0000-4000-8000-0000000000b6", { prompt: "后台跑测试" });
      expect(ended.done, `${ended.done.error}\n${ended.done.stderr}`).toMatchObject({ status: "succeeded", session_id: BG_CID });
      const open = await runTask("feedbeef-0000-4000-8000-0000000000b7", { prompt: "后台起服务" }, 1);
      expect(open.done).toMatchObject({ status: "timeout", session_id: BG_CID });
    } finally {
      process.env.HOME = home;
    }
  },
  45_000,
);

it.skipIf(process.platform === "win32")(
  "resuming an Antigravity desktop-only session on official agy CLI bridges desktop transcript context instead of failing trajectory not found",
  async () => {
    const home = process.env.HOME;
    const fakeHome = join(dir, "bridge-home");
    const desktopSid = "4ff9e5c4-d996-4f5e-b804-ea6c72eea91d";
    const deskLogs = join(fakeHome, ".gemini", "antigravity", "brain", desktopSid, ".system_generated", "logs");
    mkdirSync(deskLogs, { recursive: true });
    writeFileSync(
      join(deskLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\n排查客户端卡顿\n</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", content: "已完成渲染优化。" }),
      ].join("\n") + "\n",
    );
    // Clear out-of-quota flags set by earlier tests in this file
    rmSync(join(dir, "argon-out"), { force: true });
    rmSync(join(dir, "flash-out"), { force: true });
    process.env.HOME = fakeHome;
    try {
      const before = calls().length;
      const { done } = await runTask("feedbeef-0000-4000-8000-0000000000b8", {
        prompt: "继续检查会话标题",
        session_id: desktopSid,
        model: "gemini-4-neon-xhigh",
        title: "排查客户端卡顿",
      });
      expect(done, `${done.error}\n${done.stderr}`).toMatchObject({ status: "succeeded", session_id: CID });
      const runs = calls().slice(before).filter(isTaskCall);
      expect(runs).toHaveLength(1);
      // Must NOT pass desktop-only --conversation ID to official agy CLI
      expect(runs[0]!.args).not.toContain("--conversation");
      const sentPrompt = runs[0]!.args.at(-1) ?? "";
      expect(sentPrompt).toContain("续接自 Antigravity 桌面会话 4ff9e5c4");
      expect(sentPrompt).toContain("排查客户端卡顿");
      expect(sentPrompt).toContain("继续检查会话标题");
    } finally {
      process.env.HOME = home;
    }
  },
  45_000,
);

it.skipIf(process.platform === "win32")(
  "flushes completed reply and backgrounded command status from transcript while agy stdout is head-of-line blocked",
  async () => {
    const home = process.env.HOME;
    const fakeHome = join(dir, "hol-home");
    mkdirSync(fakeHome, { recursive: true });
    rmSync(join(dir, "argon-out"), { force: true });
    rmSync(join(dir, "flash-out"), { force: true });
    process.env.HOME = fakeHome;
    try {
      const { done, events, received } = await runTask("feedbeef-0000-4000-8000-0000000000b9", { prompt: "后台监听防卡死" });
      expect(done, `${done.error}\n${done.stderr}`).toMatchObject({ status: "succeeded" });
      // Reply was streamed live via task_chunk BEFORE agy finished, and NOT duplicated
      const stdoutChunks = received
        .filter((m) => m.type === "task_chunk" && m.stream === "stdout")
        .map((m) => String(m.text ?? ""))
        .join("");
      expect(stdoutChunks.match(/主回复已立刻输出，后台监听运行中。/g)?.length).toBe(1);
      // Thinking surfaced from transcript
      expect(events).toContainEqual(expect.objectContaining({ kind: "thinking", text: "核查渲染守护进程\n\n" }));
      // Backgrounded tool was marked background (not done) with Chinese background notice before stdout unblocked
      const bgTool = events.find(
        (e) => e.kind === "tool" && e.id === "agy_step_2" && e.status === "background" && String(e.output ?? "").includes("已转入后台持续运行（task-2）"),
      );
      expect(bgTool).toBeDefined();
      // Idle background status converted to friendly task_progress and stripped from raw stderr
      const progressStatuses = received.filter((m) => m.type === "task_progress").map((m) => String(m.status ?? ""));
      expect(progressStatuses.some((s) => s.includes("主回复已输出，正在等待 1 个后台任务结果"))).toBe(true);
      expect(progressStatuses.every((s) => !s.includes("完成"))).toBe(true);
      expect(String(done.stderr ?? "")).not.toContain("root agent idle");
    } finally {
      process.env.HOME = home;
    }
  },
  45_000,
);
