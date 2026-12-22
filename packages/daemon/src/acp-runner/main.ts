// Memento's generic ACP runner: drives any agent that speaks the Agent Client Protocol over stdio (OpenCode,
// Gemini CLI, Cursor, Kiro, Copilot CLI, ...) for a task sent to this device, and prints memento_event lines
// (session, text_delta, thinking, tool, question, error) that the daemon's UniversalStreamParser reads.
//   - resumes the agent's own session with session/load when it supports it, else starts a new one
//   - permission requests are answered by the task's permission mode; what the mode leaves open becomes an
//     approval card, answered with a memento_answer line on stdin
//   - other stdin lines are follow-ups, sent as the next prompt once the current turn ends
//   - SIGINT/SIGTERM cancel the turn (session/cancel) before exiting
//
// Usage: node acp_runner.mjs --cmd BIN [--arg A]... [-C DIR] [--session ID] [--permission MODE] [--label NAME] [--] PROMPT
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import {
  autoPermissionOption,
  buildAcpSpawnSpec,
  chosenPermissionOption,
  clip,
  extractAcpModels,
  isObj,
  resolveAcpRequestedModel,
  str,
  toolDetail,
  updateToEvents,
  type Json,
  type PermissionMode,
  type PermissionOption,
  type UpdateState,
} from "./protocol.js";
import { killProcessTree } from "../process-tree.js";

const argv = process.argv.slice(2);
const opts = {
  cmd: "",
  args: [] as string[],
  cwd: process.cwd(),
  session: "",
  model: "",
  permission: "full" as PermissionMode,
  label: "Agent",
  agentId: (process.env.MEMENTO_ACP_AGENT_ID || "").trim(),
  prompt: "",
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--cmd") opts.cmd = argv[++i] ?? "";
  else if (a === "--arg") opts.args.push(argv[++i] ?? "");
  else if (a === "-C") opts.cwd = argv[++i] ?? opts.cwd;
  else if (a === "--session") opts.session = argv[++i] ?? "";
  else if (a === "--model") opts.model = argv[++i] ?? "";
  else if (a === "--agent-id") opts.agentId = argv[++i] ?? opts.agentId;
  else if (a === "--permission") opts.permission = (argv[++i] ?? "full") as PermissionMode;
  else if (a === "--label") opts.label = argv[++i] ?? opts.label;
  else if (a === "--") {
    opts.prompt = argv.slice(i + 1).join(" ");
    break;
  } else opts.prompt = opts.prompt ? `${opts.prompt} ${a}` : a;
}

const DEFAULT_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_ACP_RPC_TIMEOUT_MS) || 30_000;
const PROMPT_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_ACP_PROMPT_TIMEOUT_MS) || 30 * 60_000;

const emit = (event: Json) => process.stdout.write(`${JSON.stringify({ type: "memento_event", event })}\n`);
if (!opts.cmd) {
  emit({ kind: "error", message: "没有指定要启动的 ACP 智能体" });
  process.exit(1);
}

const spawnSpec = buildAcpSpawnSpec(opts.cmd, opts.args);
const agent = spawn(spawnSpec.command, spawnSpec.args, {
  cwd: opts.cwd,
  stdio: ["pipe", "pipe", "pipe"],
  shell: false,
  windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
  detached: process.platform !== "win32",
  windowsHide: true,
});
// Prevent unhandled EPIPE error events if the child exits while a JSON-RPC write is in flight.
agent.stdin.on("error", () => {});

let exiting = false;
async function terminateAgentTree(force = false): Promise<void> {
  try {
    agent.stdin.end();
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-runner.endAgentStdin", err);
  }
  if (!agent.pid) return;
  // On Unix the process group (`-pid`) may still hold child processes even after the leader exits;
  // pass `groupOnly: true` once the child has exited to avoid signalling a reused PID.
  const alive = agent.exitCode === null && agent.signalCode === null;
  const target = alive ? agent : agent.pid;
  await killProcessTree(target, { graceMs: 600, force, ...(alive ? {} : { groupOnly: true }) });
}

async function terminateAndExit(code: number, force = false): Promise<never> {
  if (exiting) return new Promise<never>(() => {});
  exiting = true;
  await terminateAgentTree(force);
  process.exit(code);
}

const fail = (message: string, code = 1): void => {
  if (exiting) return;
  emit({ kind: "error", message: clip(message, 2000) });
  void terminateAndExit(code, true);
};
let stderrTail = "";
process.stderr.on("error", () => {});
agent.stderr.on("data", (b: Buffer) => {
  stderrTail = (stderrTail + b.toString()).slice(-4000);
  if (b.length > 0) {
    refreshActivePromptTimers();
    try {
      process.stderr.write(b);
    } catch {
      // Ignore broken stderr pipe during shutdown
    }
  }
});
agent.on("error", (e) => fail(`${opts.label} 启动失败：${e.message}（是否已安装并登录？）`, 127));

let nextId = 1;
const pending = new Map<
  number,
  { resolve: (v: Json) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout; resetTimer?: () => void }
>();
function send(payload: Json): boolean {
  if (!agent.stdin.writable || agent.stdin.destroyed) return false;
  try {
    agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    return true;
  } catch {
    return false;
  }
}
function request(method: string, params: Json, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<Json> {
  const id = nextId++;
  if (!send({ id, method, params })) {
    return Promise.reject(new Error(`${opts.label} stdin 已关闭，无法发送 ${method}`));
  }
  return new Promise((resolve, reject) => {
    const entry: { resolve: (v: Json) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout; resetTimer?: () => void } = {
      resolve,
      reject,
    };
    if (timeoutMs > 0) {
      const arm = () => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (method === "session/prompt" && waiting.size > 0) {
            // Waiting on user approval card: re-arm instead of killing the task.
            arm();
            return;
          }
          if (!pending.delete(id)) return;
          reject(new Error(`${opts.label} 请求 "${method}" 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        entry.timer.unref?.();
      };
      entry.resetTimer = method === "session/prompt" ? arm : undefined;
      arm();
    }
    pending.set(id, entry);
  });
}
function refreshActivePromptTimers(): void {
  for (const entry of pending.values()) entry.resetTimer?.();
}
const notify = (method: string, params: Json) => send({ method, params });

let sessionId = "";
let replaying = false;
const state: UpdateState = { tools: new Map() };
/** Permission requests waiting for the user, by the question id shown on the card */
const waiting = new Map<string, { rpcId: unknown; options: PermissionOption[]; kind: string }>();
/** Tool kinds the user allowed for the rest of this run */
const allowedKinds = new Set<string>();

function onAgentRequest(msg: Json): void {
  const method = str(msg.method);
  const params = isObj(msg.params) ? msg.params : {};
  if (method === "session/request_permission") {
    const options = (Array.isArray(params.options) ? params.options : []).filter(isObj).map((o) => ({ optionId: str(o.optionId), name: str(o.name), kind: str(o.kind) }));
    const tc = isObj(params.toolCall) ? params.toolCall : {};
    const kind = str(tc.kind) || state.tools.get(str(tc.toolCallId)) || "other";
    const auto = allowedKinds.has(kind) ? autoPermissionOption(options, kind, "full") : autoPermissionOption(options, kind, opts.permission);
    if (auto) {
      send({ id: msg.id, result: { outcome: { outcome: "selected", optionId: auto } } });
      return;
    }
    const qid = `acp-perm-${String(msg.id)}`;
    waiting.set(qid, { rpcId: msg.id, options, kind });
    emit({
      kind: "question",
      id: qid,
      tool: kind,
      header: "需要你批准",
      question: `${opts.label} 想要：${toolDetail(tc)}`,
      options: [{ label: "允许" }, { label: `本次都允许 ${kind}`, description: "这次运行里同类操作不再询问" }, { label: "拒绝" }],
      is_multi_select: false,
      approval: true,
      status: "waiting",
    });
    return;
  }
  // memento doesn't offer the agent its file system or terminals (it uses its own): say so instead of hanging
  send({ id: msg.id, error: { code: -32601, message: `Unsupported method: ${method}` } });
}

createInterface({ input: agent.stdout, crlfDelay: Infinity }).on("line", (line) => {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return; // agents may log to stdout
  }
  if (!isObj(msg)) return;
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
    const p = pending.get(Number(msg.id));
    if (!p) return;
    pending.delete(Number(msg.id));
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(isObj(msg.error) ? str(msg.error.message) || "ACP 错误" : "ACP 错误"));
    else p.resolve(isObj(msg.result) ? msg.result : {});
    return;
  }
  if (msg.method && msg.id !== undefined) {
    refreshActivePromptTimers();
    return onAgentRequest(msg);
  }
  if (msg.method === "session/update" && isObj(msg.params) && isObj(msg.params.update)) {
    refreshActivePromptTimers();
    if (replaying) return; // session/load replays the history memento already shows
    for (const e of updateToEvents(msg.params.update, state)) emit(e);
  }
});

const followUps: string[] = [];
let turnRunning = false;
let finished = false;

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  let qid = "";
  let text = raw;
  let steerDisplayText: string | undefined;
  if (raw.startsWith("{")) {
    try {
      const m = JSON.parse(raw) as unknown;
      if (isObj(m) && m.type === "memento_answer") {
        qid = str(m.question_id);
        text = str(m.answer);
      } else if (isObj(m) && m.type === "memento_steer") {
        text = str(m.text);
        steerDisplayText = str(m.display_text) || undefined;
        if (!text.trim()) return;
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("acp-runner.parseStdin", err, undefined, { ignoreSyntaxError: true });
    }
  }
  const w = qid ? waiting.get(qid) : waiting.size ? [...waiting.entries()][0]![1] : undefined;
  const key = qid || (waiting.size ? [...waiting.keys()][0]! : "");
  if (w) {
    waiting.delete(key);
    refreshActivePromptTimers();
    const choice = chosenPermissionOption(w.options, text);
    if (choice?.allowAll) allowedKinds.add(w.kind);
    send({ id: w.rpcId, result: { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } } });
    emit({ kind: "question", id: key, status: "answered", answer: clip(text, 200) });
    return;
  }
  followUps.push(text);
  emit({ kind: "steer", text: steerDisplayText || text, status: turnRunning ? "queued" : "delivered" });
});

async function runTurn(text: string): Promise<string> {
  turnRunning = true;
  try {
    const res = await request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, PROMPT_RPC_TIMEOUT_MS);
    return str(res.stopReason) || "end_turn";
  } finally {
    turnRunning = false;
  }
}

async function cancelAndExit(code: number): Promise<void> {
  if (exiting) return;
  exiting = true;
  if (sessionId && !finished) {
    for (const [, w] of waiting) send({ id: w.rpcId, result: { outcome: { outcome: "cancelled" } } });
    notify("session/cancel", { sessionId });
    await new Promise((r) => setTimeout(r, 400));
  }
  await terminateAgentTree(false);
  process.exit(code);
}
process.on("SIGINT", () => void cancelAndExit(130));
process.on("SIGTERM", () => void cancelAndExit(143));
agent.on("exit", (code) => {
  for (const [, p] of pending) {
    if (p.timer) clearTimeout(p.timer);
    p.reject(new Error(`${opts.label} 意外退出（${code ?? "signal"}）`));
  }
  pending.clear();
  if (finished) return;
  fail(`${opts.label} 意外退出（${code ?? "signal"}）${stderrTail.trim() ? `：${clip(stderrTail.trim(), 800)}` : ""}`, code || 1);
});

(async () => {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "memento", title: "Memento", version: "1" },
  });
  const caps = isObj(init.agentCapabilities) ? init.agentCapabilities : {};
  const sessionCaps = isObj(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
  let sessionRes: Json = {};
  let resumeFailReason = "";
  if (opts.session) {
    const canLoad = caps.loadSession === true;
    const canResume = Boolean(sessionCaps.resume);
    if (!canLoad && !canResume) {
      resumeFailReason = `${opts.label} 当前版本未开放会话恢复能力`;
    } else {
      replaying = true;
      try {
        if (canLoad) {
          try {
            sessionRes = await request("session/load", { sessionId: opts.session, cwd: opts.cwd, mcpServers: [] });
            sessionId = opts.session;
          } catch (loadErr) {
            if (canResume) {
              sessionRes = await request("session/resume", { sessionId: opts.session, cwd: opts.cwd, mcpServers: [] });
              sessionId = opts.session;
            } else {
              throw loadErr;
            }
          }
        } else {
          sessionRes = await request("session/resume", { sessionId: opts.session, cwd: opts.cwd, mcpServers: [] });
          sessionId = opts.session;
        }
      } catch (e) {
        resumeFailReason = clip(e instanceof Error ? e.message : String(e), 120) || "本机未找到该会话";
      } finally {
        replaying = false;
      }
    }
  }
  if (!sessionId) {
    sessionRes = await request("session/new", { cwd: opts.cwd, mcpServers: [] });
    sessionId = str(sessionRes.sessionId);
    if (!sessionId) {
      fail(`${opts.label} 没有返回会话编号`);
      return;
    }
  }

  // Extract advertised models & persist cache for daemon capability reporting so Ask UI can list real ACP models
  const { availableModels, currentModelId } = extractAcpModels(sessionRes);
  if (opts.agentId && availableModels.length > 0) {
    try {
      const home = process.env.MEMENTO_HOME || process.env.HOME || process.env.USERPROFILE || homedir();
      const safeId = opts.agentId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const cachePath = join(home, ".memento", "acp-models", `${safeId}.json`);
      mkdirSync(dirname(cachePath), { recursive: true });
      const tmp = `${cachePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ models: availableModels, defaultModel: currentModelId, updatedAt: new Date().toISOString() }, null, 2), "utf8");
      renameSync(tmp, cachePath);
    } catch (err) {
      logDaemonDiagIfUnexpected("acp-runner.writeModelCache", err);
    }
  }

  let activeModel = currentModelId;
  if (opts.model.trim()) {
    const targetModel = resolveAcpRequestedModel(opts.model, availableModels);
    if (targetModel && targetModel !== activeModel) {
      let modelSetErr = "";
      try {
        await request("session/set_model", { sessionId, modelId: targetModel });
        activeModel = targetModel;
      } catch (e1) {
        const msg1 = e1 instanceof Error ? e1.message : String(e1);
        if (/unsupported|method not found|-32601/i.test(msg1)) {
          try {
            await request("session/set_config_option", { sessionId, configId: "model", value: targetModel });
            activeModel = targetModel;
          } catch (e2) {
            modelSetErr = e2 instanceof Error ? e2.message : String(e2);
          }
        } else {
          modelSetErr = msg1;
        }
      }
      if (modelSetErr) {
        emit({
          kind: "text_delta",
          text: `> ⚠️ [模型切换] ${opts.label} 未接受指定模型 \`${opts.model}\`（${clip(modelSetErr, 120)}），已继续使用默认模型${activeModel ? ` \`${activeModel}\`` : ""}。\n\n`,
        });
      }
    }
  }

  process.stderr.write(`session id: ${sessionId}\n`);
  emit({ kind: "session", session_id: sessionId, ...(activeModel ? { model: activeModel } : {}) });
  if (resumeFailReason && opts.session) {
    emit({
      kind: "text_delta",
      text: `> ⚡ [会话接续] 原会话 \`${opts.session.slice(0, 8)}\` 未能直接恢复（${resumeFailReason}），已自动开启新会话 \`${sessionId.slice(0, 8)}\` 继续执行。\n\n`,
    });
  }

  let stop = await runTurn(opts.prompt);
  while (followUps.length && stop !== "cancelled") stop = await runTurn(followUps.splice(0).join("\n\n"));
  finished = true;
  if (stop === "refusal") emit({ kind: "error", message: `${opts.label} 拒绝了这个请求` });
  else if (stop === "max_tokens" || stop === "max_turn_requests") emit({ kind: "error", message: `${opts.label} 达到单轮上限（${stop}），回复可能不完整` });
  await terminateAndExit(stop === "end_turn" || stop === "max_tokens" || stop === "max_turn_requests" ? 0 : 1);
})().catch((e: Error) => {
  const hint = /auth|login|unauthor/i.test(`${e.message} ${stderrTail}`) ? `（${opts.label} 可能还没登录）` : "";
  fail(`${opts.label} 出错：${e.message}${hint}${stderrTail.trim() ? `\n${clip(stderrTail.trim(), 800)}` : ""}`);
});
