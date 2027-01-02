import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { writeFileSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import {
  buildStatelessAgentCommand,
  handleAgentLlmRequest,
  normalizeBridgeAgent,
  runStatelessAgentLlm,
} from "../src/agent-llm-bridge.js";

function createFakeChild(opts: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
  writeOutputFile?: { path: string; content: string };
}) {
  const proc = new EventEmitter() as ChildProcess & { writtenStdin: string };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let capturedStdin = "";
  stdin.on("data", (chunk) => {
    capturedStdin += chunk.toString("utf8");
  });
  Object.defineProperty(proc, "stdin", { value: stdin });
  Object.defineProperty(proc, "stdout", { value: stdout });
  Object.defineProperty(proc, "stderr", { value: stderr });
  Object.defineProperty(proc, "writtenStdin", { get: () => capturedStdin });
  proc.kill = vi.fn(() => true);

  setTimeout(() => {
    if (opts.writeOutputFile) {
      writeFileSync(opts.writeOutputFile.path, opts.writeOutputFile.content, "utf8");
    }
    if (opts.stdout) stdout.write(opts.stdout);
    if (opts.stderr) stderr.write(opts.stderr);
    stdout.end();
    stderr.end();
    proc.emit("close", opts.exitCode ?? 0);
  }, opts.delayMs ?? 5);

  return proc;
}

describe("agent-llm-bridge (stateless read-only local agent inference)", () => {
  it("normalizes agent aliases accurately", () => {
    expect(normalizeBridgeAgent("agy")).toBe("antigravity");
    expect(normalizeBridgeAgent("claude-code")).toBe("claude");
    expect(normalizeBridgeAgent("codex")).toBe("codex");
    expect(normalizeBridgeAgent("gemini_cli")).toBe("gemini");
    expect(normalizeBridgeAgent("unknown")).toBe("auto");
  });

  it("builds strict zero-pollution, read-only, no-session-persistence flags for every supported CLI", () => {
    const claudeSpec = buildStatelessAgentCommand("claude", {
      system: "Return JSON only.",
      prompt: "Summarize this session.",
      model: "claude-haiku-4-5",
      timeoutSec: 30,
    });
    expect(claudeSpec.args).toContain("-p");
    expect(claudeSpec.args).toContain("--no-session-persistence");
    expect(claudeSpec.args).toContain("--strict-mcp-config");
    expect(claudeSpec.args.slice(claudeSpec.args.indexOf("--tools"), claudeSpec.args.indexOf("--tools") + 2)).toEqual([
      "--tools",
      "",
    ]);
    expect(claudeSpec.args).toContain("--system-prompt");
    expect(claudeSpec.args).toContain("claude-haiku-4-5");
    expect(claudeSpec.stdin).toBe("Summarize this session.");

    const codexSpec = buildStatelessAgentCommand("codex", {
      system: "Rank passages.",
      prompt: "Query: fleet",
      model: "gpt-5.1-codex-mini",
      timeoutSec: 25,
      outputFile: "/tmp/codex-test-out.txt",
    });
    expect(codexSpec.args).toEqual([
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      "-o",
      "/tmp/codex-test-out.txt",
      "-m",
      "gpt-5.1-codex-mini",
      "-",
    ]);
    expect(codexSpec.stdin).toContain("Rank passages.");
    expect(codexSpec.stdin).toContain("Query: fleet");

    const agySpec = buildStatelessAgentCommand("antigravity", {
      system: "Be concise.",
      prompt: "Hello",
      model: "flash",
      timeoutSec: 20,
    });
    expect(agySpec.args).toContain("--disable-slash-commands");
    expect(agySpec.args).toContain("--effort");
    expect(agySpec.args).toContain("low");
    expect(agySpec.args).toContain("--print-timeout");
    expect(agySpec.args).toContain("20s");
    expect(agySpec.args).toContain("-p");
    expect(agySpec.extraEnv?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");

    const geminiSpec = buildStatelessAgentCommand("gemini", {
      prompt: "Hello gemini",
      model: "gemini-2.5-flash",
      timeoutSec: 20,
    });
    expect(geminiSpec.args).toEqual(["-p", "", "-m", "gemini-2.5-flash"]);
    expect(geminiSpec.stdin).toBe("Hello gemini");
  });

  it("executes stateless inference, reads codex -o output file cleanly, and replies via ws handler", async () => {
    let capturedOutputFile = "";
    const spawnMock = vi.fn((_cmd: string, args: readonly string[]) => {
      const oIdx = args.indexOf("-o");
      capturedOutputFile = oIdx >= 0 ? String(args[oIdx + 1]) : "";
      return createFakeChild({
        stdout: "noisy banner logs",
        writeOutputFile: { path: capturedOutputFile, content: "[1, 0]" },
        exitCode: 0,
      });
    });

    const res = await runStatelessAgentLlm(
      {
        reqId: "req-1",
        agent: "codex",
        prompt: "Rank [0,1]",
        timeoutSec: 15,
      },
      {
        resolveExecutable: async () => ({ executable: "/usr/local/bin/codex" }),
        spawnProcess: spawnMock as unknown as typeof import("node:child_process").spawn,
      },
    );

    expect(res.ok).toBe(true);
    expect(res.agent).toBe("codex");
    expect(res.text).toBe("[1, 0]");
  });

  it("detects quota exhaustion and reports error_code=quota_exhausted so server can fail over", async () => {
    const res = await runStatelessAgentLlm(
      {
        reqId: "req-q",
        agent: "claude",
        prompt: "Hello",
        timeoutSec: 15,
      },
      {
        resolveExecutable: async () => ({ executable: "/usr/local/bin/claude" }),
        spawnProcess: vi.fn(() =>
          createFakeChild({
            stderr: "You've hit your 5-hour limit · resets 12:10pm",
            exitCode: 1,
          }),
        ) as unknown as typeof import("node:child_process").spawn,
      },
    );

    expect(res.ok).toBe(false);
    expect(res.error_code).toBe("quota_exhausted");
  });

  it("responds with agent_llm_resp when no CLI is found on device", async () => {
    const sent: Record<string, unknown>[] = [];
    await handleAgentLlmRequest(
      {
        sendJson: (m) => sent.push(m),
        log: () => {},
        resolveAllowedPath: (p) => p,
      },
      {
        type: "agent_llm_req",
        req_id: "req-empty",
        agent: "auto",
        prompt: "",
      },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe("agent_llm_resp");
    expect(sent[0]?.req_id).toBe("req-empty");
    expect(sent[0]?.ok).toBe(false);
  });
});
