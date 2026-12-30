import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CodexStreamParser, type AgentEvent } from "../src/agent-stream.js";

const runner = fileURLToPath(new URL("../assets/codex_app.mjs", import.meta.url));
const isWin = process.platform === "win32";

const tempDirs: string[] = [];
function makeTmp(prefix = "memento-codex-v2-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function createMockCodex(dir: string, scriptBody: string): string {
  const bin = join(dir, "codex");
  writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function runRunner(
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv;
    stdinLines?: string[];
    onStdoutLine?: (line: string, writeStdin: (text: string) => void) => void;
  } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; lines: Record<string, unknown>[] }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [runner, ...args], {
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let buf = "";
    const writeStdin = (text: string) => {
      if (proc.stdin && !proc.stdin.destroyed) proc.stdin.write(text);
    };
    proc.stdout.on("data", (c: Buffer) => {
      const s = c.toString("utf8");
      stdout += s;
      buf += s;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) opts.onStdoutLine?.(line, writeStdin);
      }
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    for (const l of opts.stdinLines ?? []) {
      writeStdin(l.endsWith("\n") ? l : `${l}\n`);
    }
    proc.on("exit", (code) => {
      const lines = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      resolve({ code, stdout, stderr, lines });
    });
  });
}

function parseAll(stdout: string): { parser: CodexStreamParser; events: AgentEvent[] } {
  const parser = new CodexStreamParser();
  const events: AgentEvent[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    events.push(...(parser.feed(line) ?? []));
  }
  return { parser, events };
}

describe("Codex app-server v2 protocol adaptation", () => {
  it.skipIf(isWin)("injects developerInstructions on thread/start & thread/resume, cleans temp file, and falls back on older CLI rejection", async () => {
    const dir = makeTmp();
    const rpcLog = join(dir, "rpc.jsonl");
    const bin = createMockCodex(
      dir,
      `
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method) fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start" || m.method === "thread/resume") {
      if (process.env.REJECT_DEV_INSTR === "1" && m.params && m.params.developerInstructions) {
        send({ id: m.id, error: { code: -32602, message: "unknown field \`developerInstructions\`" } });
      } else {
        send({ id: m.id, result: { thread: { id: m.params?.threadId || "th_dev_1" }, model: "gpt-5.4" } });
      }
    } else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu1" } } });
      send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: "tu1", status: "completed" } } });
    }
  }
});
`,
    );

    // 1) Inline --developer-instructions on thread/start
    const r1 = await runRunner(["--codex", bin, "--developer-instructions", "始终使用中文回复", "--", "你好"]);
    expect(r1.code).toBe(0);

    // 2) Temp --developer-instructions-file inside tmpdir matching memento-codex-dev- on thread/resume (auto-unlinked!)
    const tempInstrFile = join(tmpdir(), `memento-codex-dev-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
    writeFileSync(tempInstrFile, "这是来自临时文件的系统指令", "utf8");
    const r2 = await runRunner(["--codex", bin, "--resume", "th_prev", "--developer-instructions-file", tempInstrFile, "--", "继续"]);
    expect(r2.code).toBe(0);
    expect(existsSync(tempInstrFile)).toBe(false);

    // 3) Fallback when older CLI rejects unknown field developerInstructions
    const r3 = await runRunner(
      ["--codex", bin, "--developer-instructions", "older cli test", "--", "fallback"],
      { env: { REJECT_DEV_INSTR: "1" } },
    );
    expect(r3.code).toBe(0);

    const rpcs = readFileSync(rpcLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
    const starts = rpcs.filter((r) => r.method === "thread/start");
    const resumes = rpcs.filter((r) => r.method === "thread/resume");
    expect(starts[0]?.params?.developerInstructions).toBe("始终使用中文回复");
    expect(resumes[0]?.params?.developerInstructions).toBe("这是来自临时文件的系统指令");
    // Fallback run: first attempt included developerInstructions, second omitted it
    expect(starts[1]?.params?.developerInstructions).toBe("older cli test");
    expect(starts[2]?.params?.developerInstructions).toBeUndefined();
  }, 20_000);

  it.skipIf(isWin)("sends native localImage items in turn/start and memento_steer turn/steer while deduplicating and skipping missing files", async () => {
    const dir = makeTmp();
    const rpcLog = join(dir, "rpc-img.jsonl");
    const img1 = join(dir, "a.png");
    const img2 = join(dir, "b.png");
    const imgSteer = join(dir, "steer.png");
    const missing = join(dir, "does-not-exist.png");
    writeFileSync(img1, "fake-png-1");
    writeFileSync(img2, "fake-png-2");
    writeFileSync(imgSteer, "fake-png-3");

    const bin = createMockCodex(
      dir,
      `
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method) fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th_img" } } });
    else if (m.method === "turn/start") setTimeout(() => send({ id: m.id, result: { turn: { id: "tu_img" } } }), 120);
    else if (m.method === "turn/steer") {
      send({ id: m.id, result: {} });
      setTimeout(() => send({ method: "turn/completed", params: { threadId: "th_img", turn: { id: "tu_img", status: "completed" } } }), 60);
    }
  }
});
`,
    );

    const steerPayload = JSON.stringify({
      type: "memento_steer",
      text: "再看看这张图",
      display_text: "补充图片",
      images: [imgSteer, imgSteer, missing],
    });
    const res = await runRunner(
      ["--codex", bin, "--image", img1, "--image", img1, "--image", missing, "--image", img2, "--", "分析截图"],
      { stdinLines: [steerPayload] },
    );
    expect(res.code).toBe(0);

    const rpcs = readFileSync(rpcLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
    const turnStart = rpcs.find((r) => r.method === "turn/start");
    const turnSteer = rpcs.find((r) => r.method === "turn/steer");
    expect(turnStart?.params?.input).toEqual([
      { type: "text", text: "分析截图", text_elements: [] },
      { type: "localImage", path: img1 },
      { type: "localImage", path: img2 },
    ]);
    expect(turnSteer?.params?.input).toEqual([
      { type: "text", text: "再看看这张图", text_elements: [] },
      { type: "localImage", path: imgSteer },
    ]);
  }, 20_000);

  it.skipIf(isWin)("streams deltas token-by-token through CodexStreamParser with zero duplication, plus live usage, retry notices, plan/diff, v2 items, and deduplicated compaction", async () => {
    const dir = makeTmp();
    const bin = createMockCodex(
      dir,
      `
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
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th_v2" }, model: "gpt-5.4" } });
    else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu_v2" } } });
      // Transient retry #1 (JSON-wrapped API error)
      notify("error", {
        threadId: "th_v2",
        willRetry: true,
        error: { message: JSON.stringify({ error: { message: "stream idle timeout" } }) },
      });
      // Reasoning deltas + completed (should not duplicate!)
      notify("item/started", { threadId: "th_v2", item: { id: "r1", type: "reasoning", summary: [] } });
      notify("item/reasoning/summaryTextDelta", { threadId: "th_v2", itemId: "r1", delta: "先分析", summaryIndex: 0 });
      notify("item/reasoning/textDelta", { threadId: "th_v2", itemId: "r1", delta: "协议细节", contentIndex: 0 });
      notify("item/completed", { threadId: "th_v2", item: { id: "r1", type: "reasoning", summary: ["先分析协议细节"] } });

      // Command output delta + completion
      notify("item/started", { threadId: "th_v2", item: { id: "cmd1", type: "commandExecution", command: "npm test", status: "inProgress" } });
      notify("item/commandExecution/outputDelta", { threadId: "th_v2", itemId: "cmd1", delta: "PASS 1/2\\n" });
      notify("item/completed", { threadId: "th_v2", item: { id: "cmd1", type: "commandExecution", command: "npm test", aggregatedOutput: "PASS 1/2\\nPASS 2/2\\n", exitCode: 0, status: "completed" } });

      // Plan update & diff update (send 2 rapid diffs to verify throttling keeps latest)
      notify("turn/plan/updated", {
        threadId: "th_v2",
        turnId: "tu_v2",
        explanation: "执行两步改造",
        plan: [
          { step: "修改 runner", status: "completed" },
          { step: "补充测试", status: "inProgress" },
        ],
      });
      notify("turn/diff/updated", {
        threadId: "th_v2",
        turnId: "tu_v2",
        diff: "diff --git a/a.ts b/a.ts\\n--- a/a.ts\\n+++ b/a.ts\\n+const x = 1;\\n",
      });
      notify("turn/diff/updated", {
        threadId: "th_v2",
        turnId: "tu_v2",
        diff: "diff --git a/a.ts b/a.ts\\n--- a/a.ts\\n+++ b/a.ts\\n-const x = 0;\\n+const x = 1;\\n+const y = 2;\\ndiff --git a/b.ts b/b.ts\\n--- a/b.ts\\n+++ b/b.ts\\n+export const z = 3;\\n",
      });

      // v2 item types: plan, imageView, imageGeneration, dynamicToolCall
      notify("item/plan/delta", { threadId: "th_v2", itemId: "p1", delta: "步骤一" });
      notify("item/completed", { threadId: "th_v2", item: { id: "p1", type: "plan", text: "步骤一\\n步骤二" } });
      notify("item/completed", { threadId: "th_v2", item: { id: "iv1", type: "imageView", path: "/tmp/chart.png" } });
      notify("item/completed", { threadId: "th_v2", item: { id: "ig1", type: "imageGeneration", revisedPrompt: "A clean diagram", savedPath: "/tmp/out.png", status: "completed" } });
      notify("item/completed", { threadId: "th_v2", item: { id: "dt1", type: "dynamicToolCall", namespace: "codex", tool: "lookup", arguments: { query: "abc" }, status: "completed", success: true } });

      // Token usage (root + subagent)
      notify("thread/tokenUsage/updated", {
        threadId: "th_v2",
        tokenUsage: {
          total: { inputTokens: 120000, outputTokens: 3000, cachedInputTokens: 90000, cacheWriteInputTokens: 5000 },
          last: { totalTokens: 115000, inputTokens: 112000 },
        },
      });
      notify("thread/tokenUsage/updated", {
        threadId: "sub_1",
        tokenUsage: {
          total: { inputTokens: 10000, outputTokens: 500, cachedInputTokens: 6000, cacheWriteInputTokens: 1000 },
        },
      });

      // Compaction: send BOTH contextCompaction item AND thread/compacted -> must deduplicate to 1 event
      notify("item/completed", { threadId: "th_v2", turnId: "tu_v2", item: { id: "cc1", type: "contextCompaction" } });
      notify("thread/compacted", { threadId: "th_v2", turnId: "tu_v2" });

      // Agent message deltas + completed (exact match, zero duplicate)
      notify("item/agentMessage/delta", { threadId: "th_v2", itemId: "m1", delta: "你好，" });
      notify("item/agentMessage/delta", { threadId: "th_v2", itemId: "m1", delta: "世界！" });
      notify("item/completed", { threadId: "th_v2", item: { id: "m1", type: "agentMessage", text: "你好，世界！" } });

      // Second agent message with trailing tail only in item/completed
      notify("item/agentMessage/delta", { threadId: "th_v2", itemId: "m2", delta: "第二段" });
      notify("item/completed", { threadId: "th_v2", item: { id: "m2", type: "agentMessage", text: "第二段收尾" } });

      // Another transient retry burst after root delta -> attempt 1 absorbed silently, attempt 2 emits as #2
      notify("error", {
        threadId: "th_v2",
        willRetry: true,
        error: { message: "rate limit" },
      });
      notify("error", {
        threadId: "th_v2",
        willRetry: true,
        error: { message: "rate limit retry" },
      });

      notify("turn/completed", { threadId: "th_v2", turn: { id: "tu_v2", status: "completed" } });
    }
  }
});
`,
    );

    const res = await runRunner(["--codex", bin, "--", "测试全量 v2"]);
    expect(res.code).toBe(0);

    const { parser, events } = parseAll(res.stdout);

    // 1) Zero duplicate text + multi-message separation + tail reconciliation
    expect(parser.finalText).toBe("你好，世界！\n\n第二段收尾");
    const textDeltas = events.filter((e) => e.kind === "text_delta").map((e) => e.text);
    expect(textDeltas).toEqual(["你好，", "世界！", "\n\n", "第二段", "收尾"]);
    expect(events.filter((e) => e.kind === "text")).toHaveLength(0);

    // 2) Reasoning deltas streamed without duplicating completed summary
    const thinkingTexts = events.filter((e) => e.kind === "thinking").map((e) => String(e.text));
    expect(thinkingTexts).toContain("先分析");
    expect(thinkingTexts).toContain("协议细节");
    expect(thinkingTexts).not.toContain("先分析协议细节");

    // 3) Long timeouts emit on attempt 1; single brief blip absorbed silently; consecutive attempt 2 emits cleanly after reset
    expect(parser.errors).toBe("");
    const retryErrors = events.filter((e) => e.kind === "error").map((e) => String(e.message));
    expect(retryErrors).toEqual([
      "Codex 请求暂忙或超时，正在自动重试（第 1 次）：stream idle timeout",
      "Codex 请求暂忙或超时，正在自动重试（第 2 次）：rate limit retry",
    ]);

    // 4) Command output delta emitted running Shell tool with detail + output, then completed
    const shellEvents = events.filter((e) => e.kind === "tool" && e.name === "Shell");
    expect(shellEvents.some((e) => e.status === "running" && String(e.output ?? "").includes("PASS 1/2") && e.detail === "npm test")).toBe(true);
    expect(shellEvents.some((e) => e.status === "done" && String(e.output ?? "").includes("PASS 2/2"))).toBe(true);

    // 5) Plan update -> TodoWrite
    const todoEvent = events.find((e) => e.kind === "tool" && e.name === "TodoWrite");
    expect(todoEvent).toMatchObject({
      id: "codex_plan:tu_v2",
      detail: "1/2 步 · 执行两步改造",
      status: "running",
      output: "[x] 修改 runner\n[~] 补充测试",
    });

    // 6) Diff update -> Diff (latest diff flushed on turn completion with 2 files, +3 / -1)
    const diffEvents = events.filter((e) => e.kind === "tool" && e.name === "Diff");
    expect(diffEvents.length).toBeGreaterThanOrEqual(1);
    expect(diffEvents.at(-1)).toMatchObject({
      id: "codex_diff:tu_v2",
      detail: "本轮改动：2 个文件 (+3 / -1)",
      status: "done",
    });

    // 7) Expanded v2 ThreadItem types
    expect(events.find((e) => e.kind === "tool" && e.name === "Plan")).toMatchObject({
      id: "p1",
      detail: "步骤一",
      status: "done",
    });
    expect(events.find((e) => e.kind === "tool" && e.name === "ImageView")).toMatchObject({
      id: "iv1",
      detail: "/tmp/chart.png",
      status: "done",
    });
    expect(events.find((e) => e.kind === "tool" && e.name === "ImageGen")).toMatchObject({
      id: "ig1",
      detail: "/tmp/out.png",
      status: "done",
    });
    expect(events.find((e) => e.kind === "tool" && e.name === "codex.lookup")).toMatchObject({
      id: "dt1",
      detail: "abc",
      status: "done",
    });

    // 8) Compaction deduplicated to exactly 1 compact event with pre_tokens
    const compacts = events.filter((e) => e.kind === "compact");
    expect(compacts).toEqual([{ kind: "compact", trigger: "auto", pre_tokens: 115000 }]);

    // 9) Usage includes root + subagent cache_read_tokens / cache_write_tokens and updates parser.contextTokens
    expect(parser.contextTokens).toBe(115000);
    const usages = events.filter((e) => e.kind === "usage");
    expect(usages.length).toBeGreaterThanOrEqual(2);
    expect(usages.at(-1)).toEqual({
      kind: "usage",
      input_tokens: 130000,
      cache_read_tokens: 96000,
      cache_write_tokens: 6000,
      output_tokens: 3500,
    });
    expect(parser.rootFinished).toBe(true);
  }, 20_000);

  it.skipIf(isWin)("handles item/permissions/requestApproval for turn, session, and decline responses", async () => {
    const dir = makeTmp();
    const responsesLog = join(dir, "perm-responses.jsonl");
    const bin = createMockCodex(
      dir,
      `
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
let step = 0;
function askNext() {
  step += 1;
  if (step === 1) {
    send({
      id: 901,
      method: "item/permissions/requestApproval",
      params: {
        reason: "需要访问外部 API",
        cwd: "/repo",
        permissions: { network: { enabled: true }, fileSystem: { read: ["/etc/hosts"], write: ["/tmp/out"] } },
      },
    });
  } else if (step === 2) {
    send({
      id: 902,
      method: "item/permissions/requestApproval",
      params: {
        reason: "本会话持续写入",
        permissions: { fileSystem: { write: ["/tmp/cache"] } },
      },
    });
  } else if (step === 3) {
    send({
      id: 903,
      method: "item/permissions/requestApproval",
      params: {
        reason: "敏感目录访问",
        permissions: { network: { enabled: true } },
      },
    });
  } else {
    send({ method: "turn/completed", params: { threadId: "th_perm", turn: { id: "tu_perm", status: "completed" } } });
  }
}
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th_perm" } } });
    else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu_perm" } } });
      askNext();
    } else if (m.id >= 901 && m.id <= 903) {
      fs.appendFileSync(${JSON.stringify(responsesLog)}, JSON.stringify(m) + "\\n");
      askNext();
    }
  }
});
`,
    );

    const replies = ["允许（本轮）", "允许（本会话）", "拒绝"];
    let idx = 0;
    const res = await runRunner(["--codex", bin, "--permission", "auto", "--", "请求权限测试"], {
      onStdoutLine(line, writeStdin) {
        const msg = JSON.parse(line) as { type?: string; event?: { kind?: string; status?: string; id?: string } };
        if (msg.type === "memento_event" && msg.event?.kind === "question" && msg.event?.status === "waiting") {
          const ans = replies[idx++] ?? "拒绝";
          writeStdin(`${JSON.stringify({ type: "memento_answer", question_id: msg.event.id, answer: ans })}\n`);
        }
      },
    });
    expect(res.code).toBe(0);

    const recorded = readFileSync(responsesLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { id: number; result: unknown });
    expect(recorded).toEqual([
      {
        id: 901,
        result: {
          permissions: { network: { enabled: true }, fileSystem: { read: ["/etc/hosts"], write: ["/tmp/out"] } },
          scope: "turn",
        },
      },
      {
        id: 902,
        result: {
          permissions: { fileSystem: { write: ["/tmp/cache"] } },
          scope: "session",
        },
      },
      {
        id: 903,
        result: {
          permissions: {},
          scope: "turn",
        },
      },
    ]);

    const questionEvents = res.lines
      .filter((l) => l.type === "memento_event" && (l.event as Record<string, unknown>)?.kind === "question" && (l.event as Record<string, unknown>)?.status === "waiting")
      .map((l) => l.event as Record<string, unknown>);
    expect(questionEvents).toHaveLength(3);
    expect(String(questionEvents[0]?.question)).toContain("网络访问");
    expect(String(questionEvents[0]?.question)).toContain("/etc/hosts");
    expect(String(questionEvents[0]?.question)).toContain("需要访问外部 API");
  }, 20_000);

  it.skipIf(isWin)("supports --compact-only and --compact-before-turn (including graceful fallback on older CLI)", async () => {
    const dir = makeTmp();
    const rpcLog = join(dir, "compact-rpc.jsonl");
    const bin = createMockCodex(
      dir,
      `
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const notify = (method, params) => send({ method, params });
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method) fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ id: m.id, result: {} });
    else if (m.method === "thread/resume") {
      send({ id: m.id, result: { thread: { id: m.params.threadId }, model: "gpt-5.4" } });
      notify("thread/tokenUsage/updated", {
        threadId: m.params.threadId,
        tokenUsage: { total: { inputTokens: 210000, outputTokens: 1000 }, last: { totalTokens: 210000 } },
      });
    } else if (m.method === "thread/compact/start") {
      if (process.env.NO_COMPACT_METHOD === "1") {
        send({ id: m.id, error: { code: -32601, message: "Method not found: thread/compact/start" } });
      } else {
        send({ id: m.id, result: { turn: { id: "tu_compact" } } });
        setTimeout(() => {
          notify("item/completed", { threadId: m.params.threadId, turnId: "tu_compact", item: { id: "cc_1", type: "contextCompaction" } });
          notify("thread/compacted", { threadId: m.params.threadId, turnId: "tu_compact" });
          notify("turn/completed", { threadId: m.params.threadId, turn: { id: "tu_compact", status: "completed" } });
        }, 30);
      }
    } else if (m.method === "turn/start") {
      send({ id: m.id, result: { turn: { id: "tu_real" } } });
      notify("item/completed", { threadId: m.params.threadId, item: { id: "m1", type: "agentMessage", text: "压缩后正常回复" } });
      notify("turn/completed", { threadId: m.params.threadId, turn: { id: "tu_real", status: "completed" } });
    }
  }
});
`,
    );

    // 1) --compact-only requires --resume (no prompt needed)
    const rOnly = await runRunner(["--codex", bin, "--resume", "th_big", "--compact-only"]);
    expect(rOnly.code).toBe(0);
    expect(rOnly.lines.find((l) => l.type === "compact.completed")).toEqual({
      type: "compact.completed",
      thread_id: "th_big",
      pre_tokens: 210000,
    });
    const onlyCompacts = rOnly.lines.filter(
      (l) => l.type === "memento_event" && (l.event as Record<string, unknown>)?.kind === "compact",
    );
    expect(onlyCompacts).toHaveLength(1);
    expect(rOnly.lines.some((l) => l.type === "turn.completed")).toBe(false);

    // 2) --compact-before-turn compacts first, then executes turn/start
    const rBefore = await runRunner(["--codex", bin, "--resume", "th_big", "--compact-before-turn", "--", "继续任务"]);
    expect(rBefore.code).toBe(0);
    const parsedBefore = parseAll(rBefore.stdout);
    expect(parsedBefore.parser.finalText).toBe("压缩后正常回复");
    expect(parsedBefore.events.filter((e) => e.kind === "compact")).toHaveLength(1);

    // 3) --compact-before-turn falls back gracefully if older CLI does not support thread/compact/start
    const rFallback = await runRunner(
      ["--codex", bin, "--resume", "th_old", "--compact-before-turn", "--", "老版本继续"],
      { env: { NO_COMPACT_METHOD: "1" } },
    );
    expect(rFallback.code).toBe(0);
    expect(rFallback.stderr).toContain("compact-before-turn skipped");
    expect(parseAll(rFallback.stdout).parser.finalText).toBe("压缩后正常回复");

    // 4) --compact-only without --resume fails cleanly
    const rNoResume = await runRunner(["--codex", bin, "--compact-only"]);
    expect(rNoResume.code).toBe(1);
    expect(rNoResume.stderr).toContain("--compact-only requires --resume");

    const rpcs = readFileSync(rpcLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
    expect(rpcs.filter((r) => r.method === "thread/compact/start")).toHaveLength(3);
  }, 20_000);

  it("CodexStreamParser preserves legacy non-delta agent_message, interactive command_output [y/N], and direct context_compaction", () => {
    const parser = new CodexStreamParser();

    // Legacy non-delta agent_message
    const legacy = parser.feed(JSON.stringify({ type: "item.completed", item: { id: "legacy_1", type: "agent_message", text: "旧版一次性消息" } }));
    expect(legacy).toEqual([{ kind: "text", text: "旧版一次性消息" }]);
    expect(parser.finalText).toBe("旧版一次性消息");

    // Interactive [y/N] detected in command_output delta immediately and answered on completion
    parser.feed(JSON.stringify({ type: "item.started", item: { id: "c_yn", type: "command_execution", command: "rm -i foo.txt" } }));
    const deltaEvs = parser.feed(
      JSON.stringify({ type: "item.delta", delta_type: "command_output", item_id: "c_yn", delta: "remove foo.txt? [y/N]" }),
    ) ?? [];
    expect(deltaEvs.some((e) => e.kind === "question" && e.id === "cmd_q_c_yn" && e.status === "waiting")).toBe(true);
    const doneEvs = parser.feed(
      JSON.stringify({ type: "item.completed", item: { id: "c_yn", type: "command_execution", command: "rm -i foo.txt", aggregated_output: "remove foo.txt? [y/N]\n", exit_code: 0 } }),
    ) ?? [];
    expect(doneEvs.some((e) => e.kind === "question" && e.id === "cmd_q_c_yn" && e.status === "answered")).toBe(true);

    // Direct context_compaction item (e.g. from codex exec --json) uses parser.contextTokens
    parser.feed(JSON.stringify({ type: "thread.token_usage", usage: { input_tokens: 180000, context_tokens: 175000, cache_read_tokens: 140000 } }));
    expect(parser.contextTokens).toBe(175000);
    const compactEvs = parser.feed(JSON.stringify({ type: "item.completed", item: { id: "cc_direct", type: "context_compaction" } }));
    expect(compactEvs).toEqual([{ kind: "compact", trigger: "auto", pre_tokens: 175000 }]);
  });
});
