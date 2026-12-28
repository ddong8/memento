import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { acpRunnerArgs, readCachedAcpModels } from "../src/acp.js";
import { probeCapabilities } from "../src/capabilities.js";
import { resetExecutionEnvironmentCache } from "../src/exec-env.js";
import {
  ACP_AGENTS,
  acpAgent,
  autoPermissionOption,
  buildAcpSpawnSpec,
  chosenPermissionOption,
  extractAcpModels,
  quoteWindowsCmdArg,
  resolveAcpRequestedModel,
  updateToEvents,
} from "../src/acp-runner/protocol.js";

const RUNNER = fileURLToPath(new URL("../assets/acp_runner.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

/** Runs the bundled runner against the fake agent; answers approval cards with `answer`. */
function run(opts: { permission: string; session?: string; model?: string; answer?: string; env?: NodeJS.ProcessEnv }) {
  return new Promise<{ code: number | null; events: Record<string, unknown>[] }>((resolve) => {
    const p = spawn(
      process.execPath,
      [
        RUNNER,
        "--cmd",
        process.execPath,
        "--arg",
        FAKE,
        "-C",
        tmpdir(),
        "--permission",
        opts.permission,
        "--label",
        "Fake",
        ...(opts.session ? ["--session", opts.session] : []),
        ...(opts.model ? ["--model", opts.model] : []),
        "--",
        "跑测试",
      ],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...opts.env } },
    );
    const events: Record<string, unknown>[] = [];
    createInterface({ input: p.stdout }).on("line", (line) => {
      const ev = (JSON.parse(line) as { event: Record<string, unknown> }).event;
      events.push(ev);
      if (ev.kind === "question" && ev.status === "waiting") p.stdin.write(`${JSON.stringify({ type: "memento_answer", question_id: ev.id, answer: opts.answer ?? "允许" })}\n`);
    });
    p.on("exit", (code) => resolve({ code, events }));
  });
}

describe("generic ACP runner", () => {
  it("full access: streams the reply and the tool, allowing it without asking", async () => {
    const { code, events } = await run({ permission: "full" });
    expect(code).toBe(0);
    expect(events[0]).toEqual({ kind: "session", session_id: "s-new" });
    expect(events).toContainEqual({ kind: "text_delta", text: "收到：跑测试" });
    expect(events).toContainEqual(expect.objectContaining({ kind: "tool", id: "t1", name: "execute", detail: "npm test", status: "running" }));
    expect(events).toContainEqual({ kind: "tool", id: "t1", status: "done", output: "12 passed" });
    expect(events.some((e) => e.kind === "question")).toBe(false);
  }, 20_000);

  it("supervised: an approval card, and a typed no fails the tool", async () => {
    const { code, events } = await run({ permission: "supervised", answer: "先别跑" });
    expect(code).toBe(0);
    expect(events).toContainEqual(expect.objectContaining({ kind: "question", header: "需要你批准", question: "Fake 想要：npm test", approval: true, status: "waiting" }));
    expect(events).toContainEqual(expect.objectContaining({ kind: "question", status: "answered", answer: "先别跑" }));
    expect(events).toContainEqual({ kind: "tool", id: "t1", status: "failed", output: "denied" });
  }, 20_000);

  it("resumes the agent's own session without replaying its history", async () => {
    const { events } = await run({ permission: "full", session: "s-old" });
    expect(events[0]).toEqual({ kind: "session", session_id: "s-old" });
    expect(events).not.toContainEqual({ kind: "text_delta", text: "（旧历史）" });
  }, 20_000);

  it("reports visible fallback notice when session/load fails, caches advertised models, and applies session/set_model", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "memento-acp-models-"));
    try {
      const { code, events } = await run({
        permission: "full",
        session: "s-missing",
        model: "m-fast",
        env: { MEMENTO_HOME: fakeHome, MEMENTO_ACP_AGENT_ID: "cursor", FAKE_ACP_MODELS: "1" },
      });
      expect(code).toBe(0);
      expect(events[0]).toEqual({ kind: "session", session_id: "s-new", model: "m-fast" });
      expect(events.some((e) => e.kind === "text_delta" && String(e.text).includes("[会话接续]") && String(e.text).includes("session not found"))).toBe(true);

      const cached = readCachedAcpModels("cursor", fakeHome);
      expect(cached).toEqual({
        defaultModel: "m-default",
        models: [
          { id: "m-default", name: "Default Model", desc: "default" },
          { id: "m-fast", name: "Fast Model", desc: "fast" },
        ],
      });
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("ACP protocol pieces", () => {
  const opts = [
    { optionId: "a1", kind: "allow_once" },
    { optionId: "a2", kind: "allow_always" },
    { optionId: "r1", kind: "reject_once" },
  ];

  it("answers permission requests by mode", () => {
    expect(autoPermissionOption(opts, "execute", "full")).toBe("a1");
    expect(autoPermissionOption(opts, "read", "supervised")).toBeNull();
    expect(autoPermissionOption(opts, "edit", "auto_edits")).toBe("a1");
    expect(autoPermissionOption(opts, "execute", "auto_edits")).toBeNull();
    expect(autoPermissionOption(opts, "search", "auto")).toBe("a1");
    expect(autoPermissionOption(opts, "execute", "auto")).toBeNull();
    expect(chosenPermissionOption(opts, "允许")).toEqual({ optionId: "a1", allowAll: false });
    expect(chosenPermissionOption(opts, "本次都允许 execute")).toEqual({ optionId: "a2", allowAll: true });
    expect(chosenPermissionOption(opts, "拒绝")).toEqual({ optionId: "r1", allowAll: false });
  });

  it("knows the agents and how memento starts them", () => {
    expect(ACP_AGENTS.map((a) => a.id)).toEqual(["opencode", "gemini", "cursor", "kiro", "copilot"]);
    expect(acpAgent("Gemini")?.args).toEqual(["--acp"]);
    expect(acpAgent("Gemini")?.label).toBe("Gemini CLI");
    const geminiArgs = acpRunnerArgs({ runner: "/r.mjs", agent: acpAgent("gemini")!, agentExe: "/bin/gemini", workDir: "/w", permissionMode: "full", prompt: "hi" });
    expect(geminiArgs).toEqual(["/r.mjs", "--cmd", "/bin/gemini", "--arg", "--acp", "-C", "/w", "--permission", "full", "--label", "Gemini CLI", "--", "hi"]);
    const args = acpRunnerArgs({ runner: "/r.mjs", agent: acpAgent("opencode")!, agentExe: "/bin/opencode", workDir: "/w", sessionId: "s", permissionMode: "auto", prompt: "hi" });
    expect(args).toEqual(["/r.mjs", "--cmd", "/bin/opencode", "--arg", "acp", "-C", "/w", "--session", "s", "--permission", "auto", "--label", "OpenCode", "--", "hi"]);
  });

  it("detects Gemini CLI in probeCapabilities with Gemini CLI label and ACP metadata", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memento-gemini-cap-"));
    const fakeHome = join(tmp, "home");
    const binDir = join(tmp, "bin");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const fakeGemini = join(binDir, process.platform === "win32" ? "gemini.cmd" : "gemini");
    writeFileSync(fakeGemini, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") chmodSync(fakeGemini, 0o755);

    const prevPath = process.env.PATH;
    const sep = process.platform === "win32" ? ";" : ":";
    process.env.PATH = prevPath ? `${prevPath}${sep}${binDir}` : binDir;
    resetExecutionEnvironmentCache();
    try {
      const caps = await probeCapabilities(fakeHome, { force: true });
      const gemini = caps.gemini;
      expect(gemini).toBeDefined();
      expect(gemini?.tool).toBe("gemini");
      expect(gemini?.label).toBe("Gemini CLI");
      expect(gemini?.available).toBe(true);
      expect(gemini?.protocol).toBe("acp");
      expect(typeof gemini?.path).toBe("string");
      expect((gemini?.path as string).length).toBeGreaterThan(0);
      expect(Array.isArray(gemini?.models)).toBe(true);
      expect((gemini?.models as Array<{ id: string; is_default?: boolean }>)[0]?.is_default).toBe(true);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      resetExecutionEnvironmentCache();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("turns plans and thoughts into thinking, unknown updates into nothing", () => {
    const st = { tools: new Map<string, string>() };
    expect(updateToEvents({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想一下" } }, st)).toEqual([{ kind: "thinking", text: "想一下" }]);
    expect(updateToEvents({ sessionUpdate: "plan", entries: [{ content: "写测试", status: "completed" }, { content: "改代码", status: "pending" }] }, st)[0]!.text).toContain("☑ 写测试");
    expect(updateToEvents({ sessionUpdate: "available_commands_update" }, st)).toEqual([]);
  });

  it("extracts ACP model lists and resolves requested model names", () => {
    const parsed = extractAcpModels({
      models: {
        currentModelId: "gemini-2.5-pro",
        availableModels: [
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", description: "reasoning" },
          { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
        ],
      },
    });
    expect(parsed.currentModelId).toBe("gemini-2.5-pro");
    expect(parsed.availableModels).toHaveLength(2);
    expect(resolveAcpRequestedModel("gemini 2.5 flash", parsed.availableModels)).toBe("gemini-2.5-flash");
    expect(resolveAcpRequestedModel("custom-model", parsed.availableModels)).toBe("custom-model");
    const argsWithModel = acpRunnerArgs({ runner: "/r.mjs", agent: acpAgent("cursor")!, agentExe: "/bin/cursor", model: "claude-4", permissionMode: "full", prompt: "hi" });
    expect(argsWithModel).toContain("--model");
    expect(argsWithModel[argsWithModel.indexOf("--model") + 1]).toBe("claude-4");
  });

  it("never uses shell:true; unwraps Windows .cmd shims or invokes cmd.exe /d /s /c safely with BatBadBut protection", () => {
    expect(quoteWindowsCmdArg("acp")).toBe("acp");
    expect(quoteWindowsCmdArg("--model=gpt 5")).toBe('"--model=gpt 5"');
    expect(quoteWindowsCmdArg("")).toBe('""');

    const winCmd = buildAcpSpawnSpec(
      "C:\\Program Files\\nodejs\\opencode.cmd",
      ["acp", "--dir", "C:\\My Projects\\app"],
      "win32",
      { comSpec: "cmd.exe", exists: () => false },
    );
    expect(winCmd).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\opencode.cmd" acp --dir "C:\\My Projects\\app""'],
      shell: false,
      windowsVerbatimArguments: true,
    });

    const winBat = buildAcpSpawnSpec(
      "C:\\Tools\\agent.BAT",
      ["--acp"],
      "win32",
      { comSpec: "cmd.exe", exists: () => false },
    );
    expect(winBat).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Tools\\agent.BAT" --acp"'],
      shell: false,
      windowsVerbatimArguments: true,
    });

    // When a Windows .cmd npm shim wraps a JS entrypoint, unwrap directly to node without cmd.exe
    const unwrapped = buildAcpSpawnSpec(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd",
      ["acp", "--prompt", 'hi" & calc.exe'],
      "win32",
      {
        exists: (p) =>
          p === "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd" ||
          p === "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\opencode\\bin\\cli.js",
        readText: () => '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\opencode\\bin\\cli.js" %*\r\n',
      },
    );
    expect(unwrapped).toEqual({
      command: "node",
      args: ["C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\opencode\\bin\\cli.js", "acp", "--prompt", 'hi" & calc.exe'],
      shell: false,
    });

    const winExe = buildAcpSpawnSpec("C:\\Program Files\\Kiro\\kiro-cli.exe", ["acp"], "win32");
    expect(winExe).toEqual({
      command: "C:\\Program Files\\Kiro\\kiro-cli.exe",
      args: ["acp"],
      shell: false,
    });

    const posixCmd = buildAcpSpawnSpec("/usr/local/bin/opencode.cmd", ["acp"], "darwin");
    expect(posixCmd).toEqual({
      command: "/usr/local/bin/opencode.cmd",
      args: ["acp"],
      shell: false,
    });
  });

  it("times out cleanly when an ACP child hangs during initialize and handles early exit without uncaught EPIPE", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "memento-acp-timeout-"));
    try {
      const hungScript = join(tmp, "hung.mjs");
      writeFileSync(hungScript, "setInterval(() => {}, 10000);\n", "utf8");
      const { code: timeoutCode, events: timeoutEvents } = await new Promise<{ code: number | null; events: Record<string, unknown>[] }>((resolve) => {
        const p = spawn(process.execPath, [RUNNER, "--cmd", process.execPath, "--arg", hungScript, "-C", tmp, "--label", "HungAgent", "--", "hi"], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, MEMENTO_ACP_RPC_TIMEOUT_MS: "250" },
        });
        const events: Record<string, unknown>[] = [];
        createInterface({ input: p.stdout }).on("line", (line) => {
          try {
            events.push((JSON.parse(line) as { event: Record<string, unknown> }).event);
          } catch {
            // ignore
          }
        });
        p.on("exit", (code) => resolve({ code, events }));
      });
      expect(timeoutCode).not.toBe(0);
      expect(timeoutEvents.some((e) => e.kind === "error" && String(e.message).includes("超时"))).toBe(true);

      const exitImmediately = join(tmp, "exit0.mjs");
      writeFileSync(exitImmediately, "process.exit(1);\n", "utf8");
      const { code: exitCode, events: exitEvents } = await new Promise<{ code: number | null; events: Record<string, unknown>[] }>((resolve) => {
        const p = spawn(process.execPath, [RUNNER, "--cmd", process.execPath, "--arg", exitImmediately, "-C", tmp, "--label", "EarlyExit", "--", "hi"], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        const events: Record<string, unknown>[] = [];
        createInterface({ input: p.stdout }).on("line", (line) => {
          try {
            events.push((JSON.parse(line) as { event: Record<string, unknown> }).event);
          } catch {
            // ignore
          }
        });
        p.on("exit", (code) => resolve({ code, events }));
      });
      expect(exitCode).not.toBe(0);
      expect(exitEvents.some((e) => e.kind === "error")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
