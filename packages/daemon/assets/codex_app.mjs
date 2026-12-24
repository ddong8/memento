#!/usr/bin/env node
// memento's Codex runner. It drives `codex app-server` (JSON-RPC over stdio) instead of `codex exec`, because
// only the app server lets Codex ask the user something mid-task (request_user_input) and take follow-ups,
// and it prints the same JSONL lines `codex exec --json` prints, so the daemon parses both alike.
//
//   node codex_app.mjs [--codex BIN] [-C DIR] [--resume ID [--fork]] [--model M] [--effort E] [--timeout S] [--permission MODE] [--] PROMPT
//
// stdin, one line each: {"type":"memento_answer","question_id":..,"answer":..} answers a question it printed;
// any other text answers the oldest open question, or else is steered into the running turn.
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { createInterface } from "node:readline";

const STARTUP_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_CODEX_RPC_TIMEOUT_MS) || 60_000;

const argv = process.argv.slice(2);
const args = { codex: process.env.MEMENTO_CODEX_BIN || "codex", cwd: "", resume: "", fork: false, model: "", effort: "", timeout: 0, permission: "full", prompt: "" };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--codex") args.codex = argv[++i] ?? args.codex;
  else if (a === "-C" || a === "--cwd") args.cwd = argv[++i] ?? "";
  else if (a === "--resume") args.resume = argv[++i] ?? "";
  else if (a === "--fork") args.fork = true;
  else if (a === "--model") args.model = argv[++i] ?? "";
  else if (a === "--effort") args.effort = argv[++i] ?? "";
  else if (a === "--timeout") args.timeout = Number(argv[++i] ?? 0) || 0;
  else if (a === "--permission") args.permission = argv[++i] ?? "full";
  else if (a === "--") {
    args.prompt = argv.slice(i + 1).join(" ");
    break;
  } else args.prompt = args.prompt ? `${args.prompt} ${a}` : a;
}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  void shutdown(code);
};

function resolveWindowsNativeCodex(jsScriptPath) {
  const norm = win32.normalize(jsScriptPath.replaceAll("/", "\\"));
  if (!/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(norm)) return undefined;
  const pkgName = process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const pkgRoot = win32.dirname(win32.dirname(norm));
  const candidates = [
    win32.join(pkgRoot, "node_modules", "@openai", pkgName, "vendor", triple, "bin", "codex.exe"),
    win32.join(win32.dirname(pkgRoot), pkgName, "vendor", triple, "bin", "codex.exe"),
    win32.join(pkgRoot, "vendor", triple, "bin", "codex.exe"),
  ];
  return candidates.find((p) => existsSync(p));
}

function resolveServerSpawn(codexBin, serverArgs) {
  if (process.platform !== "win32") {
    return { command: codexBin, args: serverArgs, viaShell: false };
  }
  const lower = codexBin.toLowerCase();
  if (lower.endsWith(".mjs") || lower.endsWith(".js") || lower.endsWith(".cjs")) {
    const native = resolveWindowsNativeCodex(codexBin);
    if (native) return { command: native, args: serverArgs, viaShell: false };
    return { command: process.execPath, args: [codexBin, ...serverArgs], viaShell: false };
  }
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    try {
      if (existsSync(codexBin)) {
        const content = readFileSync(codexBin, "utf8");
        const dir = win32.dirname(codexBin);
        const dp0Match = /["']?%(?:~)?dp0%?[\\/]?([^"\r\n']+\.(?:m|c)?js)["']?/i.exec(content);
        const js = dp0Match
          ? win32.normalize(win32.join(dir, dp0Match[1].replaceAll("/", "\\")))
          : /node(?:\.exe)?\s+["']?([^"\r\n']+\.(?:m|c)?js)["']?/i.exec(content)?.[1];
        if (js && existsSync(js)) {
          const native = resolveWindowsNativeCodex(js);
          if (native) return { command: native, args: serverArgs, viaShell: false };
          const localNode = win32.join(dir, "node.exe");
          return { command: existsSync(localNode) ? localNode : "node", args: [js, ...serverArgs], viaShell: false };
        }
      }
    } catch {
      // Fall through to cmd.exe wrapper for non-npm batch shims.
    }
    return { command: codexBin, args: serverArgs, viaShell: true };
  }
  return { command: codexBin, args: serverArgs, viaShell: false };
}

// Without the flag Codex refuses request_user_input outside Plan mode ("unavailable in Default mode").
// On Windows, NEVER pass detached:true — libuv translates it to CREATE_NEW_CONSOLE / DETACHED_PROCESS,
// which pops up a black console window and breaks/hangs stdio JSON-RPC pipes on codex.cmd shims.
// Process-tree cleanup on Windows uses `taskkill /T /F` in killServerTree() and does not need detached:true.
const detachServer = process.platform !== "win32";
const serverArgs = ["app-server", "--enable", "default_mode_request_user_input"];
const serverLaunch = resolveServerSpawn(args.codex, serverArgs);
const serverEnv = { ...process.env };
if (serverLaunch.command !== process.execPath) {
  delete serverEnv.ELECTRON_RUN_AS_NODE;
}
const server = serverLaunch.viaShell
  ? spawn(`"${serverLaunch.command}" ${serverLaunch.args.join(" ")}`, {
      cwd: args.cwd || undefined,
      env: serverEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: detachServer,
      windowsHide: true,
      shell: true,
    })
  : spawn(serverLaunch.command, serverLaunch.args, {
      cwd: args.cwd || undefined,
      env: serverEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: detachServer,
      windowsHide: true,
    });
// Eliminate unhandled EPIPE crashes when turn/steer or turn/interrupt writes race with server exit.
server.stdin?.on("error", () => {});

let serverExited = false;
const serverExitWaiters = [];
const notifyServerExited = () => {
  serverExited = true;
  for (const resolve of serverExitWaiters.splice(0)) resolve();
};

server.on("error", (e) => {
  notifyServerExited();
  fail(`Codex app-server failed to start: ${e.message}`);
});
server.on("exit", (code) => {
  notifyServerExited();
  for (const [, w] of pending) {
    if (w.timer) clearTimeout(w.timer);
    w.reject(new Error(`Codex app-server exited (${code ?? "signal"})`));
  }
  pending.clear();
  if (!finished && !exiting) fail(`Codex app-server exited (${code ?? "signal"}) before the turn finished`);
  else if (!exiting) void shutdown(code ?? 1);
});
server.stderr.on("data", (c) => process.stderr.write(c));

function writeServer(payload) {
  if (!server.stdin || server.stdin.destroyed || !server.stdin.writable) return false;
  try {
    server.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

let nextId = 1;
const pending = new Map();
function request(method, params, timeoutMs = 0) {
  const id = nextId++;
  if (!writeServer({ id, method, params })) {
    return Promise.reject(new Error(`Codex app-server stdin closed before sending ${method}`));
  }
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, timer: undefined };
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        reject(new Error(`Codex app-server RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      entry.timer.unref?.();
    }
    pending.set(id, entry);
  });
}
const notify = (method, params) => writeServer(params === undefined ? { method } : { method, params });
const respond = (id, result) => writeServer({ id, result });
const respondError = (id, message) => writeServer({ id, error: { code: -32601, message } });

let threadId = "";
let turnId = "";
let finished = false;
let usage = null;
const subagentUsage = new Map();

function totalUsage() {
  let inputTokens = usage?.inputTokens ?? 0;
  let outputTokens = usage?.outputTokens ?? 0;
  for (const u of subagentUsage.values()) {
    inputTokens += u?.inputTokens ?? 0;
    outputTokens += u?.outputTokens ?? 0;
  }
  return { input_tokens: inputTokens, output_tokens: outputTokens };
}

/** Items as `codex exec --json` names them, which is what the daemon's parser reads. */
function execItem(it) {
  switch (it?.type) {
    case "agentMessage":
      return { id: it.id, type: "agent_message", text: it.text ?? "" };
    case "reasoning":
      return { id: it.id, type: "reasoning", text: [...(it.summary ?? [])].join("\n") || [...(it.content ?? [])].join("\n") };
    case "commandExecution":
      return {
        id: it.id,
        type: "command_execution",
        command: it.command ?? "",
        aggregated_output: it.aggregatedOutput ?? "",
        ...(typeof it.exitCode === "number" ? { exit_code: it.exitCode } : {}),
        status: it.status,
      };
    case "fileChange":
      return { id: it.id, type: "file_change", changes: (it.changes ?? []).map((c) => ({ path: c.path, kind: c.kind })), status: it.status === "completed" ? "completed" : it.status === "inProgress" ? "in_progress" : "failed" };
    case "mcpToolCall": {
      const content = it.result?.content;
      const text = Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c))).join("\n") : it.error?.message;
      return { id: it.id, type: "mcp_tool_call", server: it.server, tool: it.tool, arguments: it.arguments, ...(text ? { result: text } : {}), status: it.status === "failed" ? "failed" : it.status === "completed" ? "completed" : "in_progress" };
    }
    case "webSearch":
      return { id: it.id, type: "web_search", query: it.query ?? "" };
    case "collabAgentToolCall":
    case "collab_agent_tool_call":
      return {
        id: it.id,
        type: "collab_agent_tool_call",
        tool: it.tool ?? "",
        sender_thread_id: it.senderThreadId ?? it.sender_thread_id ?? "",
        receiver_thread_ids: it.receiverThreadIds ?? it.receiver_thread_ids ?? [],
        prompt: it.prompt ?? "",
        agents_states: it.agentsStates ?? it.agents_states ?? {},
        status: it.status === "failed" ? "failed" : it.status === "completed" ? "completed" : "in_progress",
      };
    default:
      return null;
  }
}

// ── Questions: printed as memento events; answers come back on stdin ─────────────────
const questions = []; // { id, ask, key, multi, options, answered }
const asks = new Map(); // ask id -> { rpcId, kind, total, answers }

function ask(rpcId, kind, items) {
  const askId = `codex_${rpcId}_${Date.now()}`;
  asks.set(askId, { rpcId, kind, total: items.length, answers: {} });
  items.forEach((q, i) => {
    const id = `${askId}:${i}`;
    questions.push({ id, ask: askId, key: q.key, multi: Boolean(q.multi), options: q.options ?? [], answered: false });
    out({
      type: "memento_event",
      event: {
        kind: "question",
        id,
        tool: kind,
        ...(q.header ? { header: q.header } : {}),
        question: q.question,
        options: (q.options ?? []).map((o) => (o.description ? { label: o.label, description: o.description } : o.label)),
        is_multi_select: Boolean(q.multi),
        status: "waiting",
      },
    });
  });
}

function answer(questionId, text) {
  const q = questions.find((x) => !x.answered && (!questionId || x.id === questionId));
  if (!q) return false;
  q.answered = true;
  const a = asks.get(q.ask);
  a.answers[q.key] = text;
  out({ type: "memento_event", event: { kind: "question", id: q.id, status: "answered", answer: text } });
  if (Object.keys(a.answers).length < a.total) return true;
  asks.delete(q.ask);
  const first = Object.values(a.answers)[0] ?? "";
  const yes = /^(允许|是|yes|y|accept|allow|ok|确认)/i.test(String(first).trim());
  if (a.kind === "request_user_input") {
    const answers = {};
    for (const [key, val] of Object.entries(a.answers)) {
      const sel = questions.find((x) => x.ask === q.ask && x.key === key);
      answers[key] = { answers: sel?.multi ? String(val).split(/\s*,\s*/).filter(Boolean) : [String(val)] };
    }
    respond(a.rpcId, { answers });
  } else if (a.kind === "elicitation") {
    respond(a.rpcId, { action: yes ? "accept" : "decline", content: yes ? {} : null, _meta: null });
  } else if (a.kind === "command_approval" || a.kind === "file_approval") {
    respond(a.rpcId, { decision: yes ? "accept" : "decline" });
  } else if (a.kind === "legacy_approval") {
    respond(a.rpcId, { decision: yes ? "approved" : { denied: { rejection: String(first) } } });
  }
  return true;
}

const ALLOW = [{ label: "允许" }, { label: "拒绝" }];

function onServerRequest(msg) {
  const p = msg.params ?? {};
  switch (msg.method) {
    case "item/tool/requestUserInput":
      ask(msg.id, "request_user_input", (p.questions ?? []).map((q) => ({
        key: q.id,
        header: q.header,
        question: q.question,
        options: q.options ?? [],
      })));
      return;
    case "mcpServer/elicitation/request":
      ask(msg.id, "elicitation", [{ key: "0", header: p.serverName, question: p.url ? `${p.message}\n${p.url}` : p.message, options: [{ label: "接受" }, { label: "拒绝" }] }]);
      return;
    // approvalPolicy is "never", so these only come if a policy outside memento forces a review
    case "item/commandExecution/requestApproval":
      ask(msg.id, "command_approval", [{ key: "0", header: "执行命令", question: `Codex 请求执行：${p.command ?? ""}${p.reason ? `\n原因：${p.reason}` : ""}`, options: ALLOW }]);
      return;
    case "item/fileChange/requestApproval":
      ask(msg.id, "file_approval", [{ key: "0", header: "修改文件", question: `Codex 请求修改文件${p.reason ? `：${p.reason}` : ""}`, options: ALLOW }]);
      return;
    case "execCommandApproval":
    case "applyPatchApproval":
      ask(msg.id, "legacy_approval", [{ key: "0", header: "审批", question: `Codex 请求批准：${(p.command ?? []).join?.(" ") ?? p.reason ?? ""}`, options: ALLOW }]);
      return;
    default:
      respondError(msg.id, `memento does not handle ${msg.method}`);
  }
}

function onNotification(msg) {
  const p = msg.params ?? {};
  switch (msg.method) {
    case "thread/started": {
      const child = p.thread;
      if (child?.id && threadId && child.id !== threadId) {
        out({
          type: "memento_event",
          event: {
            kind: "subagent",
            id: child.id,
            name: child.agentNickname || child.name || child.agentRole || "Codex 子智能体",
            ...(child.agentRole ? { role: child.agentRole } : {}),
            agent_type: "subagent",
            status: "running",
          },
        });
      }
      return;
    }
    case "turn/started":
      if (p.threadId && threadId && p.threadId !== threadId) {
        out({ type: "memento_event", event: { kind: "subagent", id: p.threadId, status: "running" } });
      }
      return;
    case "item/started":
    case "item/completed": {
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      const item = execItem(p.item);
      if (item) {
        out({
          type: msg.method === "item/started" ? "item.started" : "item.completed",
          item,
          ...(isSubagent ? { subagent_thread_id: p.threadId } : {}),
        });
      }
      return;
    }
    case "thread/tokenUsage/updated":
      if (p.threadId === threadId) usage = p.tokenUsage?.total ?? usage;
      else if (p.threadId) subagentUsage.set(p.threadId, p.tokenUsage?.total ?? subagentUsage.get(p.threadId));
      return;
    case "error":
      if (!p.willRetry && (!p.threadId || p.threadId === threadId)) out({ type: "error", message: p.error?.message ?? "error" });
      return;
    case "turn/completed": {
      if (p.threadId && threadId && p.threadId !== threadId) {
        const failed = p.turn?.status === "failed" || p.turn?.status === "interrupted" || Boolean(p.turn?.error);
        out({
          type: "memento_event",
          event: {
            kind: "subagent",
            id: p.threadId,
            status: failed ? "failed" : "done",
            ...(failed && p.turn?.error?.message ? { output: String(p.turn.error.message) } : {}),
          },
        });
        return;
      }
      if (p.threadId !== threadId || (turnId && p.turn?.id !== turnId)) return;
      finished = true;
      if (p.turn?.status === "failed" || p.turn?.error) {
        out({ type: "turn.failed", error: { message: p.turn?.error?.message ?? "turn failed" } });
        void shutdown(1);
      } else {
        out({ type: "turn.completed", usage: totalUsage() });
        if (p.turn?.status === "interrupted") void shutdown(130);
        // The daemon closes stdin after its stream parser has also seen the last child finish.
        // Keep the server connected for child events arriving after the root's final answer.
        else if (process.env.MEMENTO_CODEX_DRAIN_CHILDREN !== "1" || process.stdin.readableEnded) void shutdown(0);
        else process.stdin.once("end", () => void shutdown(0));
      }
      return;
    }
  }
}

createInterface({ input: server.stdout, crlfDelay: Infinity }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id != null && msg.method) return onServerRequest(msg);
  if (msg.id != null && pending.has(msg.id)) {
    const w = pending.get(msg.id);
    pending.delete(msg.id);
    if (w.timer) clearTimeout(w.timer);
    if (msg.error) w.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
    else w.resolve(msg.result);
    return;
  }
  if (msg.method) onNotification(msg);
});

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let qid;
  let ans = text;
  let displayText;
  if (text.startsWith("{")) {
    try {
      const m = JSON.parse(text);
      if (m?.type === "memento_answer") {
        qid = m.question_id || undefined;
        ans = String(m.answer ?? "");
      } else if (m?.type === "memento_steer") {
        ans = String(m.text ?? "");
        displayText = typeof m.display_text === "string" && m.display_text.trim() ? m.display_text : undefined;
      }
    } catch {
      // plain text after all
    }
  }
  if (answer(qid, ans)) return;
  steer(ans, displayText);
});

// Follow-ups that came before the turn started wait for it; one Codex didn't take is reported back as
// late, so the page sends it as the next message instead of it being lost.
const earlySteers = [];
const steerLate = (text) => out({ type: "memento_event", event: { kind: "steer", text, status: "late" } });
function steer(text, displayText) {
  const shown = displayText || text;
  if (finished) return steerLate(shown);
  if (!threadId || !turnId) return void earlySteers.push({ text, displayText: shown });
  request("turn/steer", { threadId, input: [{ type: "text", text, text_elements: [] }], expectedTurnId: turnId }).catch((e) => {
    process.stderr.write(`Codex steer failed: ${e.message}\n`);
    steerLate(shown);
  });
}

function waitServerExit(ms) {
  if (serverExited) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const idx = serverExitWaiters.indexOf(onExit);
      if (idx >= 0) serverExitWaiters.splice(idx, 1);
      resolve(ok);
    };
    const onExit = () => finish(true);
    serverExitWaiters.push(onExit);
    const timer = setTimeout(() => finish(serverExited), ms);
    timer.unref?.();
  });
}

function isPosixGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function killServerTree() {
  const pid = server.pid;
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      try {
        execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => resolve());
      } catch {
        resolve();
      }
    });
    if (!serverExited) {
      try {
        server.kill("SIGKILL");
      } catch {}
    }
    return;
  }
  const signalTree = (sig) => {
    try {
      process.kill(-pid, sig);
    } catch {}
    if (!serverExited) {
      try {
        server.kill(sig);
      } catch {}
    }
  };
  signalTree("SIGTERM");
  const graceDeadline = Date.now() + 500;
  while ((!serverExited || isPosixGroupAlive(pid)) && Date.now() < graceDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!serverExited || isPosixGroupAlive(pid)) {
    signalTree("SIGKILL");
    const killDeadline = Date.now() + 250;
    while ((!serverExited || isPosixGroupAlive(pid)) && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
}

let exiting = false;
async function shutdown(code) {
  if (exiting) return;
  exiting = true;
  try {
    server.stdin?.end();
  } catch {}
  await waitServerExit(300);
  // When the daemon is draining background jobs after a clean code-0 turn completion and the app-server
  // itself already exited cleanly on stdin EOF, let task-runner-process.ts finish tracking any detached
  // background shell commands; in every other case tear down the entire process tree before exiting.
  const keepDaemonDrainedBg = code === 0 && process.env.MEMENTO_CODEX_DRAIN_CHILDREN === "1" && serverExited;
  if (!keepDaemonDrainedBg) {
    await killServerTree();
  }
  process.exit(code);
}

async function interruptAndExit(code, note) {
  if (note) process.stderr.write(note);
  if (threadId && turnId && !finished) {
    await Promise.race([request("turn/interrupt", { threadId, turnId }, 600).catch(() => {}), new Promise((r) => setTimeout(r, 600))]);
  }
  await shutdown(code);
}
process.on("SIGINT", () => void interruptAndExit(130, "\n⏹️ [收到终止信号 (SIGINT)，已主动停止 Codex 任务]\n"));
process.on("SIGTERM", () => void interruptAndExit(130, "\n⏹️ [收到终止信号 (SIGTERM)，已主动停止 Codex 任务]\n"));

function codexPermissionPolicy(mode) {
  if (mode === "supervised") return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
  if (mode === "auto_edits" || mode === "auto") return { approvalPolicy: "on-request", sandbox: "workspace-write" };
  return { approvalPolicy: "never", sandbox: "danger-full-access" };
}

async function main() {
  if (!args.prompt) return fail("Error: no prompt given");
  await request(
    "initialize",
    { clientInfo: { name: "memento", title: "Memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" }, capabilities: null },
    STARTUP_RPC_TIMEOUT_MS,
  );
  notify("initialized");

  // Full access (the default): unattended, as `codex exec --dangerously-bypass-approvals-and-sandbox` did.
  // The other permission modes keep Codex in its workspace sandbox and let it ask (approval cards in memento):
  // auto-accept edits / auto -> "on-request" (edits in the workspace go through, anything beyond asks),
  // supervised -> "untrusted" (everything but trusted read-only commands asks).
  const policy = codexPermissionPolicy(args.permission);
  const common = {
    ...(args.cwd ? { cwd: args.cwd } : {}),
    ...(args.model ? { model: args.model } : {}),
    approvalPolicy: policy.approvalPolicy,
    sandbox: policy.sandbox,
  };
  let started;
  try {
    if (args.resume && args.fork) started = await request("thread/fork", { threadId: args.resume, ...common }, STARTUP_RPC_TIMEOUT_MS);
    else if (args.resume) started = await request("thread/resume", { threadId: args.resume, ...common }, STARTUP_RPC_TIMEOUT_MS);
    else started = await request("thread/start", common, STARTUP_RPC_TIMEOUT_MS);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/timed out/i.test(message)) return fail(`Error: ${message}`);
    // The daemon starts a fresh session when it sees a resume fail with "thread not found"
    return fail(args.resume ? `Error: failed to resume thread ${args.resume}: thread not found (${message})` : `Error: ${message}`);
  }
  threadId = started?.thread?.id ?? "";
  if (!threadId) return fail("Error: Codex app-server returned no thread");
  out({ type: "thread.started", thread_id: threadId, ...(started?.model ? { model: started.model } : {}) });

  const turn = await request(
    "turn/start",
    {
      threadId,
      input: [{ type: "text", text: args.prompt, text_elements: [] }],
      ...(args.effort ? { effort: args.effort } : {}),
      ...(args.model ? { model: args.model } : {}),
    },
    STARTUP_RPC_TIMEOUT_MS,
  );
  turnId = turn?.turn?.id ?? "";
  for (const item of earlySteers.splice(0)) steer(item.text, item.displayText);
  if (args.timeout > 0) {
    setTimeout(() => void interruptAndExit(124, `\n[Agent timeout: 任务执行已达到安全上限（${args.timeout}s）]\n`), args.timeout * 1000);
  }
}

main().catch((e) => fail(`Codex error: ${e.message}`));
