#!/usr/bin/env node
// memento's Codex runner. It drives `codex app-server` (JSON-RPC over stdio) instead of `codex exec`, because
// only the app server lets Codex ask the user something mid-task (request_user_input) and take follow-ups,
// and it prints the same JSONL lines `codex exec --json` prints, so the daemon parses both alike.
//
//   node codex_app.mjs [--codex BIN] [-C DIR] [--resume ID [--fork]] [--model M] [--effort E] [--timeout S] [--permission MODE] [--developer-instructions TEXT] [--developer-instructions-file PATH] [--image PATH]... [--compact-only] [--compact-before-turn] [--] PROMPT
//
// stdin, one line each: {"type":"memento_answer","question_id":..,"answer":..} answers a question it printed;
// {"type":"memento_steer","text":..,"display_text":..,"images":[..]} or any other text answers the oldest open question, or else is steered into the running turn.
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { createInterface } from "node:readline";

const STARTUP_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_CODEX_RPC_TIMEOUT_MS) || 60_000;
const DEFAULT_COMPACT_TIMEOUT_MS = Number(process.env.MEMENTO_CODEX_COMPACT_TIMEOUT_MS) || 120_000;

const argv = process.argv.slice(2);
const args = {
  codex: process.env.MEMENTO_CODEX_BIN || "codex",
  cwd: "",
  resume: "",
  fork: false,
  model: "",
  effort: "",
  timeout: 0,
  permission: "full",
  developerInstructions: process.env.MEMENTO_CODEX_DEVELOPER_INSTRUCTIONS || "",
  developerInstructionsFile: process.env.MEMENTO_CODEX_DEVELOPER_INSTRUCTIONS_FILE || "",
  images: [],
  compactOnly: false,
  compactBeforeTurn: false,
  prompt: "",
};
let devInstructionsSource = "";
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
  else if (a === "--developer-instructions") {
    args.developerInstructions = argv[++i] ?? "";
    devInstructionsSource = "cli";
  } else if (a === "--developer-instructions-file") {
    args.developerInstructionsFile = argv[++i] ?? "";
    devInstructionsSource = "file";
  } else if (a === "--image") {
    const img = argv[++i] ?? "";
    if (img) args.images.push(img);
  } else if (a === "--compact-only") args.compactOnly = true;
  else if (a === "--compact-before-turn") args.compactBeforeTurn = true;
  else if (a === "--") {
    args.prompt = argv.slice(i + 1).join(" ");
    break;
  } else args.prompt = args.prompt ? `${args.prompt} ${a}` : a;
}

let tempDevInstructionsPath = "";
function isInsideDir(candidate, dir) {
  const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  if (process.platform === "win32") {
    return candidate.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return candidate.startsWith(prefix);
}
function isTempDevInstructionsFile(filePath) {
  if (!filePath) return false;
  try {
    const resolved = resolve(filePath);
    const name = basename(resolved);
    if (!name.includes("memento-codex-dev-")) return false;
    const tmp = resolve(tmpdir());
    if (isInsideDir(resolved, tmp)) return true;
    try {
      const realFile = realpathSync(resolved);
      const realTmp = realpathSync(tmp);
      return isInsideDir(realFile, realTmp);
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}
function cleanupTempDevInstructionsFile() {
  if (!tempDevInstructionsPath) return;
  const target = tempDevInstructionsPath;
  tempDevInstructionsPath = "";
  try {
    unlinkSync(target);
  } catch {}
}
function resolveDeveloperInstructions() {
  let text = args.developerInstructions;
  const filePath = args.developerInstructionsFile;
  if (filePath) {
    if (isTempDevInstructionsFile(filePath)) tempDevInstructionsPath = filePath;
    if (existsSync(filePath)) {
      if (devInstructionsSource !== "cli" && (devInstructionsSource === "file" || !text)) {
        try {
          text = readFileSync(filePath, "utf8");
        } catch {}
      }
      cleanupTempDevInstructionsFile();
    }
  }
  return typeof text === "string" && text.trim() ? text : "";
}
const developerInstructions = resolveDeveloperInstructions();

function buildUserInput(text, images = []) {
  const input = [{ type: "text", text, text_elements: [] }];
  if (Array.isArray(images) && images.length > 0) {
    const seen = new Set();
    for (const raw of images) {
      if (typeof raw !== "string") continue;
      const p = raw.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (existsSync(p)) {
        input.push({ type: "localImage", path: p });
      }
    }
  }
  return input;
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
  if (pendingCompaction) {
    pendingCompaction.reject(new Error(`Codex app-server exited (${code ?? "signal"}) during compaction`));
  }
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
    const entry = { method, resolve, reject, timer: undefined };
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
let turnRequested = false;
let finished = false;
let usage = null;
let lastContextTokens = 0;
let lastUsageEmitAt = 0;
let transientRetryCount = 0;
let pendingProjectBind = "";
let supportsProjectRpc = false;
let compactModeTrigger = "auto";
let compactionPhase = false;
let compactRunSeq = 0;
let currentCompactKey = "";
let pendingCompaction = null; // { resolve, reject }
const compactedTurns = new Set();
const compactionTurnIds = new Set();
const diffThrottle = new Map(); // turnKey -> { lastEmitAt, timer, latestDiff }
const subagentUsage = new Map();

function totalUsage() {
  let inputTokens = usage?.inputTokens ?? 0;
  let outputTokens = usage?.outputTokens ?? 0;
  let cacheReadTokens = usage?.cachedInputTokens ?? 0;
  let cacheWriteTokens = usage?.cacheWriteInputTokens ?? 0;
  for (const u of subagentUsage.values()) {
    inputTokens += u?.inputTokens ?? 0;
    outputTokens += u?.outputTokens ?? 0;
    cacheReadTokens += u?.cachedInputTokens ?? 0;
    cacheWriteTokens += u?.cacheWriteInputTokens ?? 0;
  }
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(cacheReadTokens > 0 ? { cache_read_tokens: cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {}),
    ...(lastContextTokens > 0 ? { context_tokens: lastContextTokens } : {}),
  };
}

function cleanErrorMessage(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "transient error";
  if (text.startsWith("{")) {
    try {
      const body = JSON.parse(text);
      const inner = body?.error?.message ?? body?.message;
      if (typeof inner === "string" && inner.trim()) return inner.trim();
    } catch {}
  }
  return text;
}

function onCompacted(compactedTurnId) {
  if (compactionPhase && compactedTurnId) compactionTurnIds.add(compactedTurnId);
  const turnKey = compactedTurnId || turnId || "default";
  const alreadyEmitted =
    compactedTurns.has(turnKey) ||
    (currentCompactKey !== "" && compactedTurns.has(currentCompactKey));
  compactedTurns.add(turnKey);
  if (currentCompactKey) compactedTurns.add(currentCompactKey);
  if (!alreadyEmitted) {
    out({
      type: "memento_event",
      event: {
        kind: "compact",
        trigger: compactModeTrigger,
        ...(lastContextTokens > 0 ? { pre_tokens: lastContextTokens } : {}),
      },
    });
  }
  if (pendingCompaction) {
    pendingCompaction.resolve();
  }
}

function summarizeDiff(diffText) {
  const lines = diffText.split(/\r?\n/);
  let gitHeaders = 0;
  let plusHeaders = 0;
  let adds = 0;
  let dels = 0;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      gitHeaders += 1;
    } else if (line.startsWith("+++ ")) {
      if (line !== "+++ /dev/null") plusHeaders += 1;
    } else if (line.startsWith("--- ")) {
      // file header
    } else if (line.startsWith("+")) {
      adds += 1;
    } else if (line.startsWith("-")) {
      dels += 1;
    }
  }
  const fileCount = gitHeaders > 0 ? gitHeaders : plusHeaders > 0 ? plusHeaders : 1;
  return { fileCount, adds, dels };
}

function clipDiffOutput(diffText, max = 4000) {
  const t = diffText.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}\n… (diff truncated, total ${t.length} chars)`;
}

function emitDiffNow(turnKey, diffText) {
  const { fileCount, adds, dels } = summarizeDiff(diffText);
  out({
    type: "memento_event",
    event: {
      kind: "tool",
      id: `codex_diff:${turnKey}`,
      name: "Diff",
      detail: `本轮改动：${fileCount} 个文件 (+${adds} / -${dels})`,
      status: "done",
      output: clipDiffOutput(diffText),
    },
  });
}

function scheduleDiffEmit(turnKey, diffText) {
  const now = Date.now();
  let entry = diffThrottle.get(turnKey);
  if (!entry) {
    entry = { lastEmitAt: 0, timer: undefined, latestDiff: null };
    diffThrottle.set(turnKey, entry);
  }
  const elapsed = now - entry.lastEmitAt;
  if (entry.lastEmitAt === 0 || elapsed >= 1000) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.lastEmitAt = now;
    entry.latestDiff = null;
    emitDiffNow(turnKey, diffText);
  } else {
    entry.latestDiff = diffText;
    if (!entry.timer) {
      const wait = Math.max(10, 1000 - elapsed);
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        const pendingDiff = entry.latestDiff;
        entry.latestDiff = null;
        if (pendingDiff) {
          entry.lastEmitAt = Date.now();
          emitDiffNow(turnKey, pendingDiff);
        }
      }, wait);
      entry.timer.unref?.();
    }
  }
}

function flushPendingDiffs() {
  for (const [turnKey, entry] of diffThrottle.entries()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.latestDiff) {
      const d = entry.latestDiff;
      entry.latestDiff = null;
      entry.lastEmitAt = Date.now();
      emitDiffNow(turnKey, d);
    }
  }
}

function clearDiffTimers() {
  for (const entry of diffThrottle.values()) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.latestDiff = null;
  }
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
    case "plan":
      return { id: it.id, type: "plan", text: it.text ?? "" };
    case "imageView":
      return { id: it.id, type: "image_view", path: it.path ?? "" };
    case "imageGeneration":
      return {
        id: it.id,
        type: "image_generation",
        prompt: it.revisedPrompt ?? "",
        saved_path: it.savedPath ?? "",
        status: it.status === "failed" ? "failed" : it.status === "completed" ? "completed" : "in_progress",
      };
    case "dynamicToolCall":
      return {
        id: it.id,
        type: "mcp_tool_call",
        server: it.namespace ?? "codex",
        tool: it.tool ?? "tool",
        arguments: it.arguments,
        status: it.status === "failed" || it.success === false ? "failed" : it.status === "completed" ? "completed" : "in_progress",
      };
    case "contextCompaction":
      return { id: it.id, type: "context_compaction" };
    case "enteredReviewMode":
    case "exitedReviewMode":
      return {
        id: it.id,
        type: it.type === "enteredReviewMode" ? "entered_review_mode" : "exited_review_mode",
        review: it.review ?? "",
      };
    default:
      return null;
  }
}

// ── Questions: printed as memento events; answers come back on stdin ─────────────────
const questions = []; // { id, ask, key, multi, options, answered }
const asks = new Map(); // ask id -> { rpcId, kind, total, answers, meta }

function ask(rpcId, kind, items, meta = undefined) {
  const askId = `codex_${rpcId}_${Date.now()}`;
  asks.set(askId, { rpcId, kind, total: items.length, answers: {}, meta });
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
  } else if (a.kind === "permissions_approval") {
    if (yes) {
      const reqPerms = a.meta?.requestedPermissions;
      const granted = {};
      if (reqPerms && typeof reqPerms === "object") {
        if (reqPerms.network != null) granted.network = reqPerms.network;
        if (reqPerms.fileSystem != null) granted.fileSystem = reqPerms.fileSystem;
      }
      const scope = /会话|session/i.test(String(first)) ? "session" : "turn";
      respond(a.rpcId, { permissions: granted, scope });
    } else {
      respond(a.rpcId, { permissions: {}, scope: "turn" });
    }
  } else if (a.kind === "legacy_approval") {
    respond(a.rpcId, { decision: yes ? "approved" : { denied: { rejection: String(first) } } });
  }
  return true;
}

const ALLOW = [{ label: "允许" }, { label: "拒绝" }];

function formatPermissionsSummary(p) {
  const perms = p.permissions ?? {};
  const parts = [];
  if (perms.network?.enabled) {
    parts.push("网络访问");
  } else if (perms.network && typeof perms.network === "object") {
    parts.push(`网络权限(${JSON.stringify(perms.network)})`);
  }
  const fsPerm = perms.fileSystem;
  if (fsPerm && typeof fsPerm === "object") {
    if (Array.isArray(fsPerm.read) && fsPerm.read.length > 0) parts.push(`读取：${fsPerm.read.join(", ")}`);
    if (Array.isArray(fsPerm.write) && fsPerm.write.length > 0) parts.push(`写入：${fsPerm.write.join(", ")}`);
    if (Array.isArray(fsPerm.entries) && fsPerm.entries.length > 0) {
      const entriesDesc = fsPerm.entries
        .map((e) => (typeof e === "string" ? e : e?.path ? `${e.path}${e.access ? `(${e.access})` : ""}` : JSON.stringify(e)))
        .join(", ");
      parts.push(`文件访问：${entriesDesc}`);
    }
  }
  const lines = [`Codex 请求额外权限${parts.length ? `：${parts.join("；")}` : ""}`];
  if (p.reason) lines.push(`原因：${p.reason}`);
  if (p.cwd) lines.push(`目录：${p.cwd}`);
  return lines.join("\n");
}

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
    case "item/permissions/requestApproval":
      ask(
        msg.id,
        "permissions_approval",
        [{
          key: "0",
          header: "权限请求",
          question: formatPermissionsSummary(p),
          options: [{ label: "允许（本轮）" }, { label: "允许（本会话）" }, { label: "拒绝" }],
        }],
        { requestedPermissions: p.permissions },
      );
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
      } else if (compactionPhase && p.turn?.id) {
        compactionTurnIds.add(p.turn.id);
      }
      return;
    case "item/agentMessage/delta": {
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!delta) return;
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      if (!isSubagent) transientRetryCount = 0;
      out({
        type: "item.delta",
        delta_type: "agent_message",
        item_id: p.itemId ?? "",
        delta: String(p.delta ?? ""),
        ...(isSubagent ? { subagent_thread_id: p.threadId } : {}),
      });
      return;
    }
    case "item/reasoning/summaryTextDelta": {
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!delta) return;
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      if (!isSubagent) transientRetryCount = 0;
      out({
        type: "item.delta",
        delta_type: "reasoning_summary",
        item_id: p.itemId ?? "",
        delta: String(p.delta ?? ""),
        ...(typeof p.summaryIndex === "number" ? { summary_index: p.summaryIndex } : {}),
        ...(isSubagent ? { subagent_thread_id: p.threadId } : {}),
      });
      return;
    }
    case "item/reasoning/textDelta": {
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!delta) return;
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      if (!isSubagent) transientRetryCount = 0;
      out({
        type: "item.delta",
        delta_type: "reasoning_text",
        item_id: p.itemId ?? "",
        delta: String(p.delta ?? ""),
        ...(typeof p.contentIndex === "number" ? { content_index: p.contentIndex } : {}),
        ...(isSubagent ? { subagent_thread_id: p.threadId } : {}),
      });
      return;
    }
    case "item/commandExecution/outputDelta": {
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!delta) return;
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      out({
        type: "item.delta",
        delta_type: "command_output",
        item_id: p.itemId ?? "",
        delta: String(p.delta ?? ""),
        ...(isSubagent ? { subagent_thread_id: p.threadId } : {}),
      });
      return;
    }
    case "item/plan/delta": {
      const delta = typeof p.delta === "string" ? p.delta : "";
      if (!delta) return;
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      out({
        type: "item.delta",
        delta_type: "plan",
        item_id: p.itemId ?? "",
        delta: String(p.delta ?? ""),
        ...(isSubagent ? { subagent_thread_id: p.threadId } : {}),
      });
      return;
    }
    case "item/started":
    case "item/completed": {
      const isSubagent = Boolean(p.threadId && threadId && p.threadId !== threadId);
      if (msg.method === "item/completed" && !isSubagent && p.item?.type === "contextCompaction") {
        onCompacted(p.turnId);
        return;
      }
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
    case "thread/compacted": {
      if (!p.threadId || p.threadId === threadId) {
        onCompacted(p.turnId);
      }
      return;
    }
    case "turn/plan/updated": {
      if (p.threadId && threadId && p.threadId !== threadId) return;
      const steps = Array.isArray(p.plan) ? p.plan : [];
      const totalCount = steps.length;
      const doneCount = steps.filter((s) => s?.status === "completed").length;
      const explanation = typeof p.explanation === "string" ? p.explanation.trim() : "";
      const detail = `${doneCount}/${totalCount} 步${explanation ? ` · ${explanation}` : ""}`;
      const output = steps
        .map((s) => {
          const mark = s?.status === "completed" ? "[x]" : s?.status === "inProgress" ? "[~]" : "[ ]";
          return `${mark} ${String(s?.step ?? "").trim()}`;
        })
        .join("\n");
      out({
        type: "memento_event",
        event: {
          kind: "tool",
          id: `codex_plan:${p.turnId || turnId || "turn"}`,
          name: "TodoWrite",
          detail,
          status: totalCount > 0 && doneCount === totalCount ? "done" : "running",
          output,
        },
      });
      return;
    }
    case "turn/diff/updated": {
      if (p.threadId && threadId && p.threadId !== threadId) return;
      if (typeof p.diff === "string" && p.diff.trim()) {
        scheduleDiffEmit(p.turnId || turnId || "turn", p.diff);
      }
      return;
    }
    case "thread/tokenUsage/updated": {
      if (p.threadId === threadId) {
        usage = p.tokenUsage?.total ?? usage;
        const lastTotal = p.tokenUsage?.last?.totalTokens;
        const lastIn = p.tokenUsage?.last?.inputTokens;
        const ctx = typeof lastTotal === "number" && lastTotal > 0 ? lastTotal : typeof lastIn === "number" && lastIn > 0 ? lastIn : 0;
        if (ctx > 0) lastContextTokens = ctx;
      } else if (p.threadId) {
        subagentUsage.set(p.threadId, p.tokenUsage?.total ?? subagentUsage.get(p.threadId));
      }
      const now = Date.now();
      if (lastUsageEmitAt === 0 || now - lastUsageEmitAt >= 1500) {
        lastUsageEmitAt = now;
        out({ type: "thread.token_usage", usage: totalUsage() });
      }
      return;
    }
    case "error": {
      const isRootError = !p.threadId || p.threadId === threadId;
      if (!isRootError) return;
      if (p.willRetry) {
        transientRetryCount += 1;
        const cleanMsg = cleanErrorMessage(p.error?.message ?? p.message ?? "temporary error");
        const isLongTimeout = /stream\s+idle\s+timeout|context\s+deadline\s+exceeded/i.test(cleanMsg);
        // Absorb a single brief transient blip silently; surface long timeouts immediately
        // and consecutive retries starting at attempt 2 so short self-healing hiccups don't alarm users.
        if (transientRetryCount >= 2 || isLongTimeout) {
          const notice = `Codex 请求暂忙或超时，正在自动重试（第 ${transientRetryCount} 次）：${cleanMsg}`;
          out({ type: "memento_event", event: { kind: "thinking", text: `${notice}\n` } });
          out({
            type: "memento_event",
            event: {
              kind: "error",
              message: notice,
              transient: true,
              retry_group: "reconnect",
              retry_attempt: transientRetryCount,
            },
          });
        }
      } else {
        out({ type: "error", message: p.error?.message ?? "error" });
      }
      return;
    }
    case "turn/completed": {
      if (!p.threadId || p.threadId === threadId) {
        transientRetryCount = 0;
      }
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
      if (pendingCompaction && (!p.threadId || p.threadId === threadId) && !turnRequested) {
        if (p.turn?.id) compactionTurnIds.add(p.turn.id);
        if (p.turn?.status === "failed" || p.turn?.error) {
          pendingCompaction.reject(new Error(p.turn?.error?.message ?? "compaction turn failed"));
        } else {
          pendingCompaction.resolve();
        }
        return;
      }
      if (!turnRequested || (p.turn?.id && compactionTurnIds.has(p.turn.id))) return;
      if (p.threadId !== threadId || (turnId && p.turn?.id !== turnId)) return;
      flushPendingDiffs();
      finished = true;
      const finalizeTurn = async (code, drainChildren) => {
        if (pendingProjectBind && supportsProjectRpc && threadId) {
          const pid = pendingProjectBind;
          pendingProjectBind = "";
          await request("thread/metadata/update", { threadId, projectId: pid }, 5_000).catch(() => {});
        }
        if (drainChildren) process.stdin.once("end", () => void shutdown(0));
        else await shutdown(code);
      };
      if (p.turn?.status === "failed" || p.turn?.error) {
        out({ type: "turn.failed", error: { message: p.turn?.error?.message ?? "turn failed" } });
        void finalizeTurn(1, false);
      } else {
        out({ type: "turn.completed", usage: totalUsage() });
        if (p.turn?.status === "interrupted") void finalizeTurn(130, false);
        // The daemon closes stdin after its stream parser has also seen the last child finish.
        // Keep the server connected for child events arriving after the root's final answer.
        else if (process.env.MEMENTO_CODEX_DRAIN_CHILDREN !== "1" || process.stdin.readableEnded) void finalizeTurn(0, false);
        else void finalizeTurn(0, true);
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
    else {
      // Update threadId/turnId synchronously before resolving so notifications in the same stdout chunk
      // are attributed to the root thread/turn instead of racing with the awaited microtask.
      if ((w.method === "thread/start" || w.method === "thread/resume" || w.method === "thread/fork") && msg.result?.thread?.id) {
        threadId = msg.result.thread.id;
      } else if (w.method === "turn/start" && msg.result?.turn?.id) {
        turnId = msg.result.turn.id;
      } else if (w.method === "thread/compact/start" && msg.result?.turn?.id) {
        compactionTurnIds.add(msg.result.turn.id);
      }
      w.resolve(msg.result);
    }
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
  let steerImages = [];
  if (text.startsWith("{")) {
    try {
      const m = JSON.parse(text);
      if (m?.type === "memento_answer") {
        qid = m.question_id || undefined;
        ans = String(m.answer ?? "");
      } else if (m?.type === "memento_steer") {
        ans = String(m.text ?? "");
        displayText = typeof m.display_text === "string" && m.display_text.trim() ? m.display_text : undefined;
        steerImages = Array.isArray(m.images) ? m.images.filter((x) => typeof x === "string" && x.trim()) : [];
      }
    } catch {
      // plain text after all
    }
  }
  if (answer(qid, ans)) return;
  steer(ans, displayText, steerImages);
});

// Follow-ups that came before the turn started wait for it; one Codex didn't take is reported back as
// late, so the page sends it as the next message instead of it being lost.
const earlySteers = [];
const steerLate = (text) => out({ type: "memento_event", event: { kind: "steer", text, status: "late" } });
function steer(text, displayText, images = []) {
  const shown = displayText || text;
  if (finished) return steerLate(shown);
  if (!threadId || !turnId) return void earlySteers.push({ text, displayText: shown, images });
  request("turn/steer", { threadId, input: buildUserInput(text, images), expectedTurnId: turnId }).catch((e) => {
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
  cleanupTempDevInstructionsFile();
  clearDiffTimers();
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

function isUnknownDeveloperInstructionsError(message) {
  return /developerInstructions|developer_instructions/i.test(message) &&
    /unknown|invalid|unexpected|unrecognized|unsupported|not allowed|additional/i.test(message);
}

function isUnknownProjectIdError(message) {
  return /projectId|project_id|experimentalApi|experimental/i.test(message) &&
    /unknown|invalid|unexpected|unrecognized|unsupported|not allowed|additional|requires|opt[- ]?in/i.test(message);
}

function normalizeProjectPath(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let p = raw.trim();
  if (process.platform === "win32" && p.startsWith("\\\\?\\")) {
    p = p.slice(4);
  }
  try {
    if (existsSync(p)) p = realpathSync(p);
    else p = resolve(p);
  } catch {
    try {
      p = resolve(p);
    } catch {}
  }
  p = p.replaceAll("\\", "/");
  if (p.length > 1 && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, "");
  }
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function resolveGitMainRoot(dir) {
  if (!dir) return "";
  let current;
  try {
    current = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  } catch {
    current = dir;
  }
  for (let depth = 0; depth < 6; depth++) {
    const dotGit = join(current, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isFile()) {
        const txt = readFileSync(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/im.exec(txt);
        if (m?.[1]) {
          const gitDir = resolve(current, m[1].trim());
          const commonDirFile = join(gitDir, "commondir");
          if (existsSync(commonDirFile)) {
            const commonRel = readFileSync(commonDirFile, "utf8").trim();
            if (commonRel) {
              const commonDir = resolve(gitDir, commonRel);
              if (basename(commonDir) === ".git") return dirname(commonDir);
            }
          }
          const wtMatch = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitDir);
          if (wtMatch?.[1]) return wtMatch[1];
        }
      } else if (st.isDirectory()) {
        return current;
      }
    } catch {}
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return "";
}

function isEligibleCodexProjectRoot(dir) {
  if (!dir) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  const norm = normalizeProjectPath(dir);
  if (!norm || norm === "/" || /^[a-z]:\/?$/i.test(norm)) return false;
  const homeNorm = normalizeProjectPath(homedir());
  if (homeNorm && norm === homeNorm) return false;
  const tmpNorm = normalizeProjectPath(tmpdir());
  const homeInsideTmp = Boolean(homeNorm && tmpNorm && homeNorm.startsWith(`${tmpNorm}/`));
  const insideHome = Boolean(homeNorm && norm.startsWith(`${homeNorm}/`));
  if (tmpNorm && (norm === tmpNorm || (norm.startsWith(`${tmpNorm}/`) && !(homeInsideTmp && insideHome)))) return false;
  const lower = norm.toLowerCase();
  const skipUnixTmp = homeInsideTmp && insideHome;
  if (
    (!skipUnixTmp && (
      lower === "/tmp" ||
      lower.startsWith("/tmp/") ||
      lower === "/private/tmp" ||
      lower.startsWith("/private/tmp/") ||
      lower.startsWith("/var/folders/") ||
      lower.includes("/appdata/local/temp/") ||
      lower.endsWith("/appdata/local/temp")
    )) ||
    lower.includes("/.memento/workspaces/") ||
    lower.includes("/.memento/mirrors/") ||
    lower.includes("/.memento/tmp") ||
    lower.includes("/.memento/worktrees/") ||
    lower.includes("/.codex/") ||
    lower.endsWith("/.codex") ||
    lower.includes("/.claude/") ||
    lower.endsWith("/.claude") ||
    lower.includes("/.gemini/") ||
    lower.endsWith("/.gemini")
  ) {
    return false;
  }
  return true;
}

function findMatchingCodexProject(projects, targetDir) {
  const targetNorm = normalizeProjectPath(targetDir);
  if (!targetNorm) return null;
  let best = null;
  let bestLen = -1;
  for (const proj of projects) {
    if (!proj?.id || !Array.isArray(proj.roots)) continue;
    for (const root of proj.roots) {
      const rootNorm = normalizeProjectPath(typeof root === "string" ? root : root?.path);
      if (!rootNorm) continue;
      if (targetNorm === rootNorm) return proj;
      const prefix = rootNorm.endsWith("/") ? rootNorm : `${rootNorm}/`;
      if (targetNorm.startsWith(prefix) && rootNorm.length > bestLen) {
        best = proj;
        bestLen = rootNorm.length;
      }
    }
  }
  return best;
}

const PROJECT_RPC_TIMEOUT_MS = 5_000;

async function resolveOrCreateCodexProject(cwd) {
  if (!cwd) return "";
  const gitRoot = resolveGitMainRoot(cwd);
  const candidates = [];
  if (gitRoot) candidates.push(gitRoot);
  if (!gitRoot || normalizeProjectPath(gitRoot) !== normalizeProjectPath(cwd)) candidates.push(cwd);
  try {
    const allProjects = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const res = await request("project/list", cursor ? { cursor } : {}, PROJECT_RPC_TIMEOUT_MS);
      const data = Array.isArray(res?.data) ? res.data : [];
      allProjects.push(...data);
      cursor = typeof res?.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
    for (const dir of candidates) {
      const match = findMatchingCodexProject(allProjects, dir);
      if (match?.id) return String(match.id);
    }
    const createDir = candidates.find((d) => isEligibleCodexProjectRoot(d));
    if (!createDir) return "";
    let canonicalRoot = createDir;
    try {
      if (existsSync(createDir)) canonicalRoot = realpathSync(createDir);
    } catch {}
    const projectName = basename(canonicalRoot.replace(/[\\/]+$/, "")) || "project";
    const created = await request(
      "project/create",
      {
        name: projectName,
        roots: [{ path: canonicalRoot }],
        idempotencyKey: `memento-project:${normalizeProjectPath(canonicalRoot)}`,
      },
      PROJECT_RPC_TIMEOUT_MS,
    );
    return typeof created?.project?.id === "string" ? created.project.id : "";
  } catch {
    return "";
  }
}

async function openThread(common, projectId) {
  const send = (params, includeProject) => {
    if (args.resume && args.fork) return request("thread/fork", { threadId: args.resume, ...params }, STARTUP_RPC_TIMEOUT_MS);
    if (args.resume) return request("thread/resume", { threadId: args.resume, ...params }, STARTUP_RPC_TIMEOUT_MS);
    return request("thread/start", { ...params, ...(includeProject && projectId ? { projectId } : {}) }, STARTUP_RPC_TIMEOUT_MS);
  };
  let curParams = { ...common };
  let includeProject = Boolean(projectId && !args.resume);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await send(curParams, includeProject);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (curParams.developerInstructions && isUnknownDeveloperInstructionsError(message)) {
        delete curParams.developerInstructions;
        continue;
      }
      if (includeProject && isUnknownProjectIdError(message)) {
        includeProject = false;
        continue;
      }
      throw e;
    }
  }
  return await send(curParams, includeProject);
}

async function runNativeCompaction(targetThreadId, timeoutMs = DEFAULT_COMPACT_TIMEOUT_MS) {
  compactionPhase = true;
  compactModeTrigger = "manual";
  currentCompactKey = `__compact_${++compactRunSeq}`;
  let settled = false;
  let timer;
  let resolveWait;
  let rejectWait;
  const waitDone = new Promise((resolve, reject) => {
    resolveWait = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      pendingCompaction = null;
      resolve();
    };
    rejectWait = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      pendingCompaction = null;
      reject(err);
    };
  });
  // Prevent unhandled rejection if request("thread/compact/start") fails before waitDone is awaited.
  waitDone.catch(() => {});
  pendingCompaction = { resolve: resolveWait, reject: rejectWait };
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      rejectWait(new Error(`Codex native compaction timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref?.();
  }
  try {
    const res = await request("thread/compact/start", { threadId: targetThreadId }, STARTUP_RPC_TIMEOUT_MS);
    if (res?.turn?.id) compactionTurnIds.add(res.turn.id);
    await waitDone;
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    pendingCompaction = null;
    compactionPhase = false;
    currentCompactKey = "";
    compactModeTrigger = "auto";
  }
}

async function main() {
  if (args.compactOnly) {
    if (!args.resume) return fail("Error: --compact-only requires --resume");
  } else if (!args.prompt) {
    return fail("Error: no prompt given");
  }
  const clientInfo = { name: "memento", title: "Memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" };
  let experimentalApiEnabled = false;
  let initResult = null;
  try {
    initResult = await request(
      "initialize",
      { clientInfo, capabilities: { experimentalApi: true } },
      STARTUP_RPC_TIMEOUT_MS,
    );
    experimentalApiEnabled = true;
  } catch (e) {
    if (serverExited) throw e;
    initResult = await request("initialize", { clientInfo, capabilities: null }, STARTUP_RPC_TIMEOUT_MS);
  }
  notify("initialized");
  supportsProjectRpc = experimentalApiEnabled && Boolean(initResult?.codexHome || initResult?.userAgent || initResult?.projectsSupported);

  const resolvedProjectId = supportsProjectRpc && args.cwd && !args.compactOnly
    ? await resolveOrCreateCodexProject(args.cwd)
    : "";

  // Full access (the default): unattended, as `codex exec --dangerously-bypass-approvals-and-sandbox` did.
  // The other permission modes keep Codex in its workspace sandbox and let it ask (approval cards in memento):
  // auto-accept edits / auto -> "on-request" (edits in the workspace go through, anything beyond asks),
  // supervised -> "untrusted" (everything but trusted read-only commands asks).
  const policy = codexPermissionPolicy(args.permission);
  const common = {
    ...(args.cwd ? { cwd: args.cwd } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(developerInstructions ? { developerInstructions } : {}),
    approvalPolicy: policy.approvalPolicy,
    sandbox: policy.sandbox,
  };
  let started;
  try {
    started = await openThread(common, resolvedProjectId);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/timed out/i.test(message)) return fail(`Error: ${message}`);
    // The daemon starts a fresh session when it sees a resume fail with "thread not found"
    return fail(args.resume ? `Error: failed to resume thread ${args.resume}: thread not found (${message})` : `Error: ${message}`);
  }
  threadId = started?.thread?.id ?? "";
  if (!threadId) return fail("Error: Codex app-server returned no thread");
  if (supportsProjectRpc && resolvedProjectId && !started?.thread?.projectId) {
    if (args.resume && !args.fork) {
      await request("thread/metadata/update", { threadId, projectId: resolvedProjectId }, PROJECT_RPC_TIMEOUT_MS).catch(() => {
        pendingProjectBind = resolvedProjectId;
      });
    } else {
      pendingProjectBind = resolvedProjectId;
    }
  }
  out({ type: "thread.started", thread_id: threadId, ...(started?.model ? { model: started.model } : {}) });

  const compactTimeoutMs = args.timeout > 0 ? Math.min(DEFAULT_COMPACT_TIMEOUT_MS, args.timeout * 1000) : DEFAULT_COMPACT_TIMEOUT_MS;
  if (args.compactOnly) {
    await runNativeCompaction(threadId, compactTimeoutMs);
    finished = true;
    out({
      type: "compact.completed",
      thread_id: threadId,
      ...(lastContextTokens > 0 ? { pre_tokens: lastContextTokens } : {}),
    });
    await shutdown(0);
    return;
  }

  if (args.compactBeforeTurn && args.resume) {
    try {
      await runNativeCompaction(threadId, compactTimeoutMs);
    } catch (e) {
      if (serverExited) throw e;
      const message = e instanceof Error ? e.message : String(e);
      process.stderr.write(`Codex compact-before-turn skipped: ${message}\n`);
    }
  }

  turnRequested = true;
  const turn = await request(
    "turn/start",
    {
      threadId,
      input: buildUserInput(args.prompt, args.images),
      ...(args.effort ? { effort: args.effort } : {}),
      ...(args.model ? { model: args.model } : {}),
    },
    STARTUP_RPC_TIMEOUT_MS,
  );
  turnId = turn?.turn?.id ?? "";
  for (const item of earlySteers.splice(0)) steer(item.text, item.displayText, item.images);
  if (args.timeout > 0) {
    setTimeout(() => void interruptAndExit(124, `\n[Agent timeout: 任务执行已达到安全上限（${args.timeout}s）]\n`), args.timeout * 1000);
  }
}

main().catch((e) => fail(`Codex error: ${e.message}`));
