import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { executionEnvironment, killProcessTree, prepareCommand, withExeDirOnPath } from "./exec-env.js";
import { readSavedGeminiApiKey } from "./gemini-env.js";
import { agentLoginHint, stripRuntimeWarnings, usageLimitMessage } from "./task-adapters.js";
import { resolveAgentExecutable } from "./task-runner-process.js";
import type { WsHandlerContext } from "./ws-client/protocol.js";

export type SupportedBridgeAgent = "antigravity" | "codex" | "claude" | "gemini";

export const DEFAULT_BRIDGE_AGENT_ORDER: readonly SupportedBridgeAgent[] = [
  "antigravity",
  "codex",
  "claude",
  "gemini",
];

const AGENT_BINARIES: Record<SupportedBridgeAgent, string> = {
  antigravity: "agy",
  codex: "codex",
  claude: "claude",
  gemini: "gemini",
};

const MAX_CONCURRENT_BRIDGE_CALLS = 2;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_AGY_ARGV_CHARS = 28_000;

let activeBridgeCalls = 0;

export interface AgentLlmBridgeRequest {
  reqId: string;
  agent: SupportedBridgeAgent | "auto";
  preferredAgents?: SupportedBridgeAgent[];
  model?: string;
  system?: string;
  prompt: string;
  timeoutSec: number;
}

export interface AgentLlmBridgeResponse {
  ok: boolean;
  text: string;
  agent?: SupportedBridgeAgent;
  model?: string;
  latency_ms: number;
  error?: string;
  error_code?: "busy" | "no_agent" | "timeout" | "quota_exhausted" | "auth_expired" | "exec_failed" | "empty";
}

export interface StatelessCommandSpec {
  args: string[];
  stdin?: string;
  outputFile?: string;
  extraEnv?: Record<string, string>;
}

export function normalizeBridgeAgent(raw: unknown): SupportedBridgeAgent | "auto" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "antigravity" || s === "agy") return "antigravity";
  if (s === "codex") return "codex";
  if (s === "claude" || s === "claude_code" || s === "claude-code") return "claude";
  if (s === "gemini" || s === "gemini_cli" || s === "gemini-cli") return "gemini";
  return "auto";
}

function combineSystemAndPrompt(system: string | undefined, prompt: string): string {
  const sys = system?.trim();
  if (!sys) return prompt;
  return `${sys}\n\n---\n\n${prompt}`;
}

/**
 * Builds strictly stateless, read-only, zero-session-persistence CLI arguments for each local agent.
 * Guarantees internal Memento inference never writes to disk, never runs workspace tools, and never
 * pollutes interactive session histories (e.g. `claude --resume` or Codex rollouts).
 */
export function buildStatelessAgentCommand(
  agent: SupportedBridgeAgent,
  opts: {
    system?: string;
    prompt: string;
    model?: string;
    timeoutSec: number;
    outputFile?: string;
  },
): StatelessCommandSpec {
  const model = opts.model?.trim() || "";
  const system = opts.system?.trim() || "";
  const prompt = opts.prompt;
  const timeoutSec = Math.max(5, Math.min(180, Math.round(opts.timeoutSec || 45)));

  if (agent === "claude") {
    const args: string[] = [
      "-p",
      "--output-format",
      "text",
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
    ];
    if (model) args.push("--model", model);
    if (system) args.push("--system-prompt", system);
    return {
      args,
      stdin: prompt,
      extraEnv: {
        CLAUDE_CODE_DISABLE_ARTIFACT: "1",
      },
    };
  }

  if (agent === "codex") {
    const outputFile = opts.outputFile || join(tmpdir(), `memento-codex-bridge-${randomUUID()}.txt`);
    const args: string[] = [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      "-o",
      outputFile,
    ];
    if (model) args.push("-m", model);
    args.push("-");
    return {
      args,
      stdin: combineSystemAndPrompt(system, prompt),
      outputFile,
    };
  }

  if (agent === "antigravity") {
    const combined = combineSystemAndPrompt(system, prompt);
    const safePrompt =
      combined.length > MAX_AGY_ARGV_CHARS
        ? `${combined.slice(0, MAX_AGY_ARGV_CHARS - 64)}\n\n[Truncated for CLI length limit]`
        : combined;
    const args: string[] = [
      "--output-format",
      "text",
      "--disable-slash-commands",
      "--effort",
      "low",
      "--print-timeout",
      `${timeoutSec}s`,
    ];
    if (model) args.push("--model", model);
    args.push("-p", safePrompt);
    return {
      args,
      extraEnv: {
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      },
    };
  }

  // gemini CLI: `-p ""` runs headless and appends full prompt from stdin
  const args: string[] = ["-p", ""];
  if (model) args.push("-m", model);
  return {
    args,
    stdin: combineSystemAndPrompt(system, prompt),
  };
}

export interface StatelessBridgeDeps {
  resolveExecutable?: (binary: string) => Promise<{ executable?: string; missingError?: string }>;
  spawnProcess?: typeof spawn;
  maxConcurrent?: number;
}

export async function runStatelessAgentLlm(
  req: AgentLlmBridgeRequest,
  deps: StatelessBridgeDeps = {},
): Promise<AgentLlmBridgeResponse> {
  const started = Date.now();
  const limit = deps.maxConcurrent ?? MAX_CONCURRENT_BRIDGE_CALLS;
  if (activeBridgeCalls >= limit) {
    return {
      ok: false,
      text: "",
      latency_ms: Date.now() - started,
      error: "本机 Agent 推理桥接队列繁忙，请稍后重试",
      error_code: "busy",
    };
  }

  const prompt = req.prompt.trim();
  if (!prompt) {
    return {
      ok: false,
      text: "",
      latency_ms: Date.now() - started,
      error: "Empty prompt",
      error_code: "empty",
    };
  }

  const resolveFn = deps.resolveExecutable ?? resolveAgentExecutable;
  const candidateAgents: SupportedBridgeAgent[] =
    req.agent !== "auto"
      ? [req.agent]
      : (req.preferredAgents?.length ? req.preferredAgents : [...DEFAULT_BRIDGE_AGENT_ORDER]);

  let chosenAgent: SupportedBridgeAgent | undefined;
  let chosenExe: string | undefined;
  for (const ag of candidateAgents) {
    const resolved = await resolveFn(AGENT_BINARIES[ag]).catch(() => ({ executable: undefined }));
    if (resolved.executable) {
      chosenAgent = ag;
      chosenExe = resolved.executable;
      break;
    }
  }

  if (!chosenAgent || !chosenExe) {
    return {
      ok: false,
      text: "",
      latency_ms: Date.now() - started,
      error: `未在本机检测到可用的 Agent CLI（已检查: ${candidateAgents.join(", ")}）`,
      error_code: "no_agent",
    };
  }

  const timeoutSec = Math.max(5, Math.min(180, Math.round(req.timeoutSec || 45)));
  const spec = buildStatelessAgentCommand(chosenAgent, {
    system: req.system,
    prompt,
    model: req.model,
    timeoutSec,
  });

  const baseEnv = await executionEnvironment();
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...withExeDirOnPath(baseEnv, chosenExe),
    ...(spec.extraEnv ?? {}),
  };
  if (chosenAgent === "gemini" && !env.GEMINI_API_KEY) {
    const savedKey = readSavedGeminiApiKey();
    if (savedKey) env.GEMINI_API_KEY = savedKey;
  }

  const prepared = await prepareCommand(chosenExe, spec.args);
  const spawnFn = deps.spawnProcess ?? spawn;

  activeBridgeCalls += 1;
  try {
    const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>(
      (resolve) => {
        const child = spawnFn(prepared.executable, prepared.args, {
          cwd: tmpdir(),
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let settled = false;

        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ exitCode, stdout, stderr, timedOut });
        };

        const timer = setTimeout(() => {
          timedOut = true;
          if (child.pid) {
            void killProcessTree(child.pid).catch(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            });
          } else {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
          finish(null);
        }, timeoutSec * 1000);
        timer.unref?.();

        child.stdout?.on("data", (chunk: Buffer | string) => {
          if (stdout.length < MAX_OUTPUT_BYTES) {
            stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          }
        });
        child.stderr?.on("data", (chunk: Buffer | string) => {
          if (stderr.length < MAX_OUTPUT_BYTES) {
            stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          }
        });
        child.on("error", (err) => {
          stderr += (stderr ? "\n" : "") + (err.message || String(err));
          finish(1);
        });
        child.on("close", (code) => {
          finish(code);
        });

        if (child.stdin) {
          child.stdin.on("error", () => {
            // Ignore EPIPE when child exits early
          });
          if (spec.stdin !== undefined) {
            child.stdin.end(spec.stdin, "utf8");
          } else {
            child.stdin.end();
          }
        }
      },
    );

    let text = result.stdout.trim();
    if (spec.outputFile) {
      try {
        const fromFile = (await readFile(spec.outputFile, "utf8")).trim();
        if (fromFile) text = fromFile;
      } catch {
        // Fall back to stdout if output file was not created
      }
    }

    const cleanStderr = stripRuntimeWarnings(result.stderr).trim();
    const combinedErr = `${cleanStderr}\n${text}`;
    const latencyMs = Date.now() - started;

    if (result.timedOut) {
      return {
        ok: false,
        text: "",
        agent: chosenAgent,
        model: req.model || undefined,
        latency_ms: latencyMs,
        error: `本机 ${chosenAgent} 推理超时 (${timeoutSec}s)`,
        error_code: "timeout",
      };
    }

    const quotaErr = usageLimitMessage(combinedErr);
    if (quotaErr && (result.exitCode !== 0 || !text)) {
      return {
        ok: false,
        text: "",
        agent: chosenAgent,
        model: req.model || undefined,
        latency_ms: latencyMs,
        error: quotaErr,
        error_code: "quota_exhausted",
      };
    }

    const loginHint = agentLoginHint(chosenAgent, combinedErr);
    if (loginHint && (result.exitCode !== 0 || !text)) {
      return {
        ok: false,
        text: "",
        agent: chosenAgent,
        model: req.model || undefined,
        latency_ms: latencyMs,
        error: loginHint,
        error_code: "auth_expired",
      };
    }

    if (result.exitCode !== 0 && !text) {
      return {
        ok: false,
        text: "",
        agent: chosenAgent,
        model: req.model || undefined,
        latency_ms: latencyMs,
        error: cleanStderr || `Agent ${chosenAgent} exited with code ${String(result.exitCode)}`,
        error_code: "exec_failed",
      };
    }

    if (!text) {
      return {
        ok: false,
        text: "",
        agent: chosenAgent,
        model: req.model || undefined,
        latency_ms: latencyMs,
        error: `Agent ${chosenAgent} returned empty output`,
        error_code: "empty",
      };
    }

    return {
      ok: true,
      text,
      agent: chosenAgent,
      model: req.model || undefined,
      latency_ms: latencyMs,
    };
  } finally {
    activeBridgeCalls = Math.max(0, activeBridgeCalls - 1);
    if (spec.outputFile) {
      await rm(spec.outputFile, { force: true }).catch(() => {});
    }
  }
}

export async function handleAgentLlmRequest(
  ctx: WsHandlerContext,
  frame: Record<string, unknown>,
): Promise<void> {
  const reqId = String(frame.req_id ?? "").trim();
  if (!reqId) return;

  const preferredRaw = Array.isArray(frame.preferred_agents) ? frame.preferred_agents : [];
  const preferredAgents = preferredRaw
    .map((item) => normalizeBridgeAgent(item))
    .filter((a): a is SupportedBridgeAgent => a !== "auto");

  const timeoutRaw = Number(frame.timeout_sec);
  const timeoutSec = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.max(5, Math.min(180, Math.round(timeoutRaw))) : 45;

  const resp = await runStatelessAgentLlm({
    reqId,
    agent: normalizeBridgeAgent(frame.agent),
    preferredAgents: preferredAgents.length ? preferredAgents : undefined,
    model: typeof frame.model === "string" && frame.model.trim() ? frame.model.trim() : undefined,
    system: typeof frame.system === "string" ? frame.system : undefined,
    prompt: typeof frame.prompt === "string" ? frame.prompt : "",
    timeoutSec,
  });

  if (!resp.ok) {
    ctx.log(`Agent LLM bridge (${resp.agent ?? String(frame.agent ?? "auto")}) failed: ${resp.error ?? resp.error_code}`);
  }

  ctx.sendJson({
    type: "agent_llm_resp",
    req_id: reqId,
    ...resp,
  });
}
