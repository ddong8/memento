#!/usr/bin/env node
// Memento's generic ACP runner: drives any Agent Client Protocol agent over stdio (OpenCode, Gemini CLI, Cursor, Kiro, Copilot CLI) for tasks sent to this device.
// Generated from packages/daemon/src/acp-runner by packages/daemon/scripts/build-runners.mjs: do not edit.

// packages/daemon/src/acp-runner/main.ts
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

// packages/daemon/src/diag-log.ts
var DEFAULT_DIAG_WINDOW_MS = 5 * 60 * 1e3;
var MAX_THROTTLE_KEYS = 512;
var EXPECTED_FS_ERROR_CODES = /* @__PURE__ */ new Set([
  "ENOENT",
  "ENOTDIR",
  "ESRCH",
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ERR_USE_AFTER_CLOSE",
  "ECONNRESET",
  "ECONNABORTED",
  "ECANCELED"
]);
var throttleMap = /* @__PURE__ */ new Map();
var customSink = null;
var diagForwarder = null;
var SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|pwd|authorization|cookie|csrf|api[_-]?key|credential|bearer|private[_-]?key|session[_-]?key|access[_-]?key|(?:^|[_-])auth(?:$|[_-]))/i;
var SENSITIVE_CAMEL_AUTH_RE = /(?:^|[_-])auth[A-Z]/;
function isSensitiveKey(key) {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_CAMEL_AUTH_RE.test(key);
}
var SECRET_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]"],
  [/([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|csrf|auth)=)[^&\s]+/gi, "$1[REDACTED]"],
  [/((?:authorization|cookie|x-api-key|x-csrf-token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]"]
];
function extractErrorCode(err) {
  let cur = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur;
    if (typeof rec.code === "string" && rec.code.trim()) {
      return rec.code.trim();
    }
    cur = rec.cause;
  }
  return void 0;
}
function hasExpectedErrorName(err, extraCodes) {
  let cur = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur;
    if (typeof rec.name === "string" && extraCodes.includes(rec.name.trim())) {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}
function isExpectedFsError(err, extraCodes) {
  const code = extractErrorCode(err);
  if (code) {
    if (EXPECTED_FS_ERROR_CODES.has(code)) return true;
    if (extraCodes && extraCodes.includes(code)) return true;
  }
  if (extraCodes && extraCodes.length > 0 && hasExpectedErrorName(err, extraCodes)) {
    return true;
  }
  return false;
}
function sanitizeDiagValue(value, maxLen = 160) {
  let raw;
  if (value === null) raw = "null";
  else if (value === void 0) raw = "";
  else if (typeof value === "string") raw = value;
  else if (typeof value === "number" || typeof value === "boolean") raw = String(value);
  else if (value instanceof Error) raw = value.message || value.name;
  else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = Object.prototype.toString.call(value);
    }
  }
  let clean = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  if (clean.length > maxLen) {
    return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return clean;
}
function formatDiagContext(context) {
  if (!context) return "";
  const parts = [];
  for (const [rawKey, rawVal] of Object.entries(context)) {
    if (rawVal === void 0) continue;
    const key = rawKey.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48);
    if (!key) continue;
    const val = isSensitiveKey(rawKey) ? "[REDACTED]" : sanitizeDiagValue(rawVal, 160);
    parts.push(/\s/.test(val) || !val ? `${key}=${JSON.stringify(val)}` : `${key}=${val}`);
  }
  return parts.join(" ");
}
function extractErrorMessage(err) {
  if (err instanceof Error) {
    const base = err.message ? `${err.name}: ${err.message}` : err.name;
    return sanitizeDiagValue(base, 240);
  }
  return sanitizeDiagValue(err, 240);
}
function emitDiagLine(line) {
  if (customSink) {
    try {
      customSink(line);
    } catch (_sinkErr) {
      void _sinkErr;
    }
    return;
  }
  try {
    process.stderr.write(`${line}
`);
  } catch (_stderrErr) {
    void _stderrErr;
  }
  if (diagForwarder) {
    try {
      diagForwarder(line);
    } catch (_forwardErr) {
      void _forwardErr;
    }
  }
}
function logDaemonDiag(key, err, context, opts2) {
  if (process.env.MEMENTO_DIAG_LOG === "0") return false;
  const now = opts2?.now ?? Date.now();
  const windowMs = opts2?.windowMs ?? DEFAULT_DIAG_WINDOW_MS;
  const existing = throttleMap.get(key);
  let suppressed = 0;
  if (existing) {
    if (windowMs > 0 && now - existing.lastLoggedAt < windowMs) {
      existing.suppressed += 1;
      return false;
    }
    suppressed = existing.suppressed;
    existing.lastLoggedAt = now;
    existing.suppressed = 0;
  } else {
    if (throttleMap.size >= MAX_THROTTLE_KEYS) {
      const oldestKey = throttleMap.keys().next().value;
      if (oldestKey !== void 0) throttleMap.delete(oldestKey);
    }
    throttleMap.set(key, { lastLoggedAt: now, suppressed: 0 });
  }
  const safeKey = sanitizeDiagValue(key, 80) || "unknown";
  const code = extractErrorCode(err);
  const msg = extractErrorMessage(err);
  const ctx = formatDiagContext(context);
  const segments = [`[daemon:diag]`, `key=${safeKey}`];
  if (code) segments.push(`code=${sanitizeDiagValue(code, 48)}`);
  segments.push(`msg=${JSON.stringify(msg)}`);
  if (ctx) segments.push(ctx);
  if (suppressed > 0) segments.push(`suppressed=${suppressed}`);
  emitDiagLine(segments.join(" "));
  return true;
}
function logDaemonDiagIfUnexpected(key, err, context, opts2) {
  if (isExpectedFsError(err, opts2?.extraExpectedCodes)) return false;
  if (opts2?.ignoreSyntaxError && err instanceof SyntaxError) return false;
  return logDaemonDiag(key, err, context, opts2);
}

// packages/daemon/src/acp-runner/protocol.ts
import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
var isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var str = (v) => typeof v === "string" ? v : "";
var clip = (s, n) => s.length > n ? `${s.slice(0, n)}…` : s;
var READ_ONLY_KINDS = /* @__PURE__ */ new Set(["read", "search", "think", "fetch"]);
var EDIT_KINDS = /* @__PURE__ */ new Set(["edit", "delete", "move"]);
function autoPermissionOption(options, toolKind, mode) {
  const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
  if (!allow) return null;
  const kind = toolKind.toLowerCase();
  if (mode === "full") return allow.optionId;
  if (mode === "supervised") return null;
  if (READ_ONLY_KINDS.has(kind)) return allow.optionId;
  if (mode === "auto_edits" && EDIT_KINDS.has(kind)) return allow.optionId;
  return null;
}
function chosenPermissionOption(options, answer) {
  const a = answer.trim();
  const allowAll = a.startsWith("本次都允许");
  if (a === "允许" || allowAll) {
    const o = allowAll ? options.find((x) => x.kind === "allow_always") ?? options.find((x) => x.kind === "allow_once") : options.find((x) => x.kind === "allow_once") ?? options.find((x) => x.kind === "allow_always");
    return o ? { optionId: o.optionId, allowAll } : null;
  }
  const no = options.find((x) => x.kind === "reject_once") ?? options.find((x) => x.kind === "reject_always");
  return no ? { optionId: no.optionId, allowAll: false } : null;
}
function toolDetail(tc) {
  const title = str(tc.title);
  const loc = Array.isArray(tc.locations) && isObj(tc.locations[0]) ? str(tc.locations[0].path) : "";
  const raw = isObj(tc.rawInput) ? tc.rawInput : {};
  const cmd = str(raw.command) || (Array.isArray(raw.command) ? raw.command.join(" ") : "");
  return clip(title || cmd || loc || str(tc.kind) || "tool", 300);
}
function toolOutput(tc) {
  if (!Array.isArray(tc.content)) return "";
  const parts = [];
  for (const c of tc.content) {
    if (!isObj(c)) continue;
    if (c.type === "content" && isObj(c.content) && typeof c.content.text === "string") parts.push(c.content.text);
    else if (c.type === "diff") parts.push(`改动 ${str(c.path)}`);
  }
  return clip(parts.join("\n").trim(), 4e3);
}
function updateToEvents(update, state2) {
  const kind = str(update.sessionUpdate);
  switch (kind) {
    case "agent_message_chunk": {
      const text = isObj(update.content) ? str(update.content.text) : "";
      return text ? [{ kind: "text_delta", text }] : [];
    }
    case "agent_thought_chunk": {
      const text = isObj(update.content) ? str(update.content.text) : "";
      return text ? [{ kind: "thinking", text }] : [];
    }
    case "tool_call": {
      const id = str(update.toolCallId);
      if (!id) return [];
      const name = str(update.kind) || "tool";
      state2.tools.set(id, name);
      const status = str(update.status);
      const done = status === "completed" || status === "failed";
      return [{
        kind: "tool",
        id,
        name,
        detail: toolDetail(update),
        status: status === "failed" ? "failed" : done ? "done" : "running",
        ...done && toolOutput(update) ? { output: toolOutput(update) } : {}
      }];
    }
    case "tool_call_update": {
      const id = str(update.toolCallId);
      if (!id) return [];
      const status = str(update.status);
      if (status !== "completed" && status !== "failed") {
        return update.title ? [{ kind: "tool", id, detail: toolDetail(update), status: "running" }] : [];
      }
      const out = toolOutput(update);
      return [{ kind: "tool", id, status: status === "failed" ? "failed" : "done", ...out ? { output: out } : {} }];
    }
    case "plan": {
      const entries = Array.isArray(update.entries) ? update.entries.filter(isObj) : [];
      if (!entries.length) return [];
      const lines = entries.map((e) => `${str(e.status) === "completed" ? "☑" : "☐"} ${str(e.content)}`);
      return [{ kind: "thinking", text: `计划：
${lines.join("\n")}
` }];
    }
    default:
      return [];
  }
}
function extractAcpModels(sessionRes) {
  const availableModels = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (idRaw, nameRaw, descRaw) => {
    const id = str(idRaw).trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const name = str(nameRaw).trim() || id;
    const desc = str(descRaw).trim();
    availableModels.push({ id, name, desc });
  };
  const modelsObj = isObj(sessionRes.models) ? sessionRes.models : {};
  let currentModelId = str(modelsObj.currentModelId).trim();
  if (Array.isArray(modelsObj.availableModels)) {
    for (const item of modelsObj.availableModels) {
      if (!isObj(item)) continue;
      add(item.modelId ?? item.id, item.name ?? item.label, item.description ?? item.desc);
    }
  }
  const configOptions = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions.filter(isObj) : [];
  const modelOpt = configOptions.find((c) => str(c.id) === "model");
  if (modelOpt) {
    if (!currentModelId) currentModelId = str(modelOpt.currentValue).trim();
    if (Array.isArray(modelOpt.options)) {
      for (const item of modelOpt.options) {
        if (!isObj(item)) continue;
        add(item.value ?? item.id, item.name ?? item.label, item.description);
      }
    }
  }
  return { availableModels, currentModelId };
}
function resolveAcpRequestedModel(requested, available) {
  const req = requested.trim();
  if (!req) return "";
  const exact = available.find((m) => m.id === req);
  if (exact) return exact.id;
  const low = req.toLowerCase();
  const ci = available.find((m) => m.id.toLowerCase() === low || m.name.toLowerCase() === low);
  return ci ? ci.id : req;
}
var WINDOWS_CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/;
var WINDOWS_CMD_META_RE = /[&|<>^%!()"]/;
var WINDOWS_BATCH_PATH_FORBIDDEN_RE = /[\u0000-\u001f\u007f"&|<>^%!]/;
function resolveWindowsBatchTargetSync(cmdPath, options = {}) {
  const exists = options.exists ?? existsSync;
  const readText = options.readText ?? ((p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return void 0;
    }
  });
  try {
    if (!exists(cmdPath)) return null;
    const content = readText(cmdPath);
    if (!content) return null;
    const dir = win32.dirname(cmdPath);
    const dp0Js = /["']?%(?:~)?dp0%?[\\/]([^"\r\n']+\.(?:m|c)?js)["']?/i.exec(content);
    if (dp0Js?.[1]) {
      const jsPath = win32.normalize(win32.join(dir, dp0Js[1].replaceAll("/", "\\")));
      if (exists(jsPath)) {
        const localNode = win32.join(dir, "node.exe");
        return { command: exists(localNode) ? localNode : "node", prefixArgs: [jsPath] };
      }
    }
    const dp0Exe = /["']?%(?:~)?dp0%?[\\/]([^"\r\n']+\.exe)["']?/i.exec(content);
    if (dp0Exe?.[1]) {
      const exePath = win32.normalize(win32.join(dir, dp0Exe[1].replaceAll("/", "\\")));
      if (exists(exePath)) {
        return { command: exePath, prefixArgs: [] };
      }
    }
    const nodeJs = /node(?:\.exe)?\s+["']?([^"\r\n']+\.(?:m|c)?js)["']?/i.exec(content);
    if (nodeJs?.[1]) {
      const jsPath = win32.normalize(nodeJs[1].replaceAll("/", "\\"));
      if (exists(jsPath)) {
        const localNode = win32.join(dir, "node.exe");
        return { command: exists(localNode) ? localNode : "node", prefixArgs: [jsPath] };
      }
    }
    const pyScript = /python(?:\.exe)?\s+["']?([^"\r\n']+\.py)["']?/i.exec(content);
    if (pyScript?.[1]) {
      const pyPath = win32.normalize(pyScript[1].replaceAll("/", "\\"));
      if (exists(pyPath)) {
        return { command: "python", prefixArgs: [pyPath] };
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-runner.unwrapWindowsCmd", err, { path: cmdPath });
  }
  return null;
}
function quoteWindowsCmdArg(arg) {
  if (WINDOWS_CTRL_CHAR_RE.test(arg)) {
    throw new Error("Refusing Windows cmd argument containing control or newline characters");
  }
  if (!arg) return '""';
  if (!/[\s"&|<>^%!()]/.test(arg)) return arg;
  if (!WINDOWS_CMD_META_RE.test(arg)) {
    return `"${arg.replace(/(\\+)$/, "$1$1")}"`;
  }
  const msvcQuoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  return msvcQuoted.replace(/([&|<>^%!()"])/g, "^$1");
}
function buildAcpSpawnSpec(cmd, args, platform = process.platform, options = {}) {
  if (!cmd || cmd.includes("\0") || /[\r\n]/.test(cmd)) {
    throw new Error("Refusing invalid executable path containing control or newline characters");
  }
  for (const a of args) {
    if (a.includes("\0")) {
      throw new Error("Refusing command argument containing NUL byte");
    }
  }
  const isWinBatch = platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  if (!isWinBatch) {
    return { command: cmd, args: [...args], shell: false };
  }
  const unwrapped = resolveWindowsBatchTargetSync(cmd, options);
  if (unwrapped) {
    return {
      command: unwrapped.command,
      args: [...unwrapped.prefixArgs, ...args],
      shell: false
    };
  }
  if (WINDOWS_BATCH_PATH_FORBIDDEN_RE.test(cmd)) {
    throw new Error("Refusing Windows batch path containing unsafe shell metacharacters or control characters");
  }
  const quotedCmd = `"${cmd.replace(/(\\+)$/, "$1$1")}"`;
  const quotedArgs = args.map(quoteWindowsCmdArg);
  const inner = quotedArgs.length ? `${quotedCmd} ${quotedArgs.join(" ")}` : quotedCmd;
  const comSpec = options.comSpec ?? process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
  return {
    command: comSpec,
    args: ["/d", "/s", "/c", `"${inner}"`],
    shell: false,
    windowsVerbatimArguments: true
  };
}
var GEMINI_AUTH_FAILURE_MESSAGE = "Gemini CLI 尚未配置有效鉴权（2026 年 6 月起个人免费/Pro/Ultra 订阅已迁至 Antigravity）。如需在 Memento 远程调用 Gemini CLI，请配置 GEMINI_API_KEY（AI Studio）、Vertex AI 或重新登录企业版 Gemini Code Assist。";
var GEMINI_AUTH_FAILURE_RE = /Please set an Auth method|Manual authorization is required|GEMINI_API_KEY|GOOGLE_GENAI_USE_GCA/i;
function acpExecutableBasename(cmd) {
  const trimmed = cmd.trim();
  if (!trimmed) return "";
  const sepIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = sepIdx >= 0 ? trimmed.slice(sepIdx + 1) : trimmed;
  return base.replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}
function acpSpawnEnv(agentId, cmd, baseEnv = process.env) {
  const isGemini = agentId.trim().toLowerCase() === "gemini" || acpExecutableBasename(cmd) === "gemini";
  if (!isGemini) return baseEnv;
  return {
    ...baseEnv,
    GEMINI_CLI_TRUST_WORKSPACE: baseEnv.GEMINI_CLI_TRUST_WORKSPACE ?? "true",
    NO_BROWSER: baseEnv.NO_BROWSER ?? "true"
  };
}
function formatAcpFailureMessage(label, agentId, errMessage, stderrTail2, exitCode) {
  const trimmedErr = errMessage.trim();
  const trimmedStderr = stderrTail2.trim();
  const combined = `${trimmedErr} ${trimmedStderr}`;
  const isGemini = agentId.trim().toLowerCase() === "gemini" || /gemini/i.test(label);
  if (isGemini && (exitCode === 41 || GEMINI_AUTH_FAILURE_RE.test(combined))) {
    return GEMINI_AUTH_FAILURE_MESSAGE;
  }
  const hint = /auth|login|unauthor/i.test(combined) ? `（${label} 可能还没登录）` : "";
  if (trimmedErr) {
    return `${label} 出错：${trimmedErr}${hint}${trimmedStderr ? `
${clip(trimmedStderr, 800)}` : ""}`;
  }
  return `${label} 意外退出（${exitCode ?? "signal"}）${hint}${trimmedStderr ? `：${clip(trimmedStderr, 800)}` : ""}`;
}

// packages/daemon/src/process-tree.ts
import { execFile } from "node:child_process";
var pendingKills = /* @__PURE__ */ new Set();
function getUnixDescendantPids(rootPid, execImpl = execFile) {
  if (!rootPid || rootPid <= 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    execImpl("pgrep", ["-P", String(rootPid)], { timeout: 2e3 }, (err, stdout) => {
      if (err || !stdout || !String(stdout).trim()) {
        resolve([]);
        return;
      }
      const directChildren = String(stdout).trim().split(/\s+/).map((s) => parseInt(s, 10)).filter((n) => !isNaN(n) && n > 0);
      if (directChildren.length === 0) {
        resolve([]);
        return;
      }
      Promise.all(directChildren.map((p) => getUnixDescendantPids(p, execImpl))).then((nested) => {
        const all = new Set(directChildren);
        for (const sub of nested) {
          for (const sp of sub) all.add(sp);
        }
        resolve(Array.from(all));
      });
    });
  });
}
function collectDescendants(rootPid, parentToChildren) {
  const result = [];
  const queue = [rootPid];
  const seen = /* @__PURE__ */ new Set([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    const children = parentToChildren.get(current) || [];
    for (const ch of children) {
      if (!seen.has(ch)) {
        seen.add(ch);
        result.push(ch);
        queue.push(ch);
      }
    }
  }
  return result;
}
var wmicUnavailable = false;
function getWindowsDescendantPids(rootPid, execImpl = execFile, signal) {
  if (!rootPid || rootPid <= 0 || signal?.aborted) return Promise.resolve([]);
  const queryPowerShell = (resolve) => {
    const psCmd = `Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId | ForEach-Object { "$($_.ParentProcessId) $($_.ProcessId)" }`;
    execImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
      { windowsHide: true, timeout: 5e3, signal },
      (psErr, psStdout) => {
        if (psErr || !psStdout) {
          resolve([]);
          return;
        }
        const map = /* @__PURE__ */ new Map();
        for (const line of String(psStdout).split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[0] && parts[1]) {
            const ppid = parseInt(parts[0], 10);
            const pid = parseInt(parts[1], 10);
            if (!isNaN(ppid) && !isNaN(pid) && pid > 0) {
              const list = map.get(ppid) || [];
              list.push(pid);
              map.set(ppid, list);
            }
          }
        }
        resolve(collectDescendants(rootPid, map));
      }
    );
  };
  return new Promise((resolve) => {
    if (wmicUnavailable) {
      queryPowerShell(resolve);
      return;
    }
    execImpl(
      "wmic",
      ["process", "get", "ProcessId,ParentProcessId"],
      { windowsHide: true, timeout: 3e3, signal },
      (err, stdout) => {
        if (signal?.aborted) return resolve([]);
        const text = String(stdout || "");
        if (!err && text.includes("ParentProcessId")) {
          const map = /* @__PURE__ */ new Map();
          for (const line of text.split(/\r?\n/)) {
            const parts = line.trim().split(/\s+/);
            if (parts.length >= 2 && parts[0] && parts[1]) {
              const ppid = parseInt(parts[0], 10);
              const pid = parseInt(parts[1], 10);
              if (!isNaN(ppid) && !isNaN(pid) && pid > 0) {
                const list = map.get(ppid) || [];
                list.push(pid);
                map.set(ppid, list);
              }
            }
          }
          resolve(collectDescendants(rootPid, map));
          return;
        }
        if (err?.code === "ENOENT") {
          wmicUnavailable = true;
        }
        queryPowerShell(resolve);
      }
    );
  });
}
function execAsync(execImpl, file, args, opts2) {
  return new Promise((resolve) => {
    try {
      execImpl(file, args, opts2, () => resolve());
    } catch {
      resolve();
    }
  });
}
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
function isGroupAlive(pgid) {
  if (process.platform === "win32" || !Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
function killProcessTree(proc, options) {
  const pid = typeof proc === "number" ? proc : proc?.pid;
  if (!pid || pid <= 0) return Promise.resolve();
  const platform = options?.platform ?? process.platform;
  const execImpl = options?.execFileImpl ?? execFile;
  const exited = () => options?.groupOnly || typeof proc === "object" && (proc.exitCode != null || proc.signalCode != null);
  if (exited() && (platform === "win32" || !isGroupAlive(pid))) return Promise.resolve();
  const task = (async () => {
    if (platform === "win32") {
      const descendantsPromise = getWindowsDescendantPids(pid, execImpl).catch(() => []);
      const rootKill = execAsync(execImpl, "taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 5e3 }).then(() => {
        if (typeof proc === "object" && proc?.kill) {
          try {
            proc.kill("SIGKILL");
          } catch (err) {
            logDaemonDiagIfUnexpected("process-tree.winFallbackKill", err);
          }
        }
      });
      const descendantsKill = descendantsPromise.then(async (descendants2) => {
        const extras = descendants2.filter((d) => d > 0 && d !== pid);
        if (extras.length === 0) return;
        await Promise.all(
          extras.map((d) => execAsync(execImpl, "taskkill", ["/F", "/T", "/PID", String(d)], { windowsHide: true, timeout: 5e3 }))
        );
      });
      await Promise.all([rootKill, descendantsKill]);
      return;
    }
    const descendants = exited() ? [] : await getUnixDescendantPids(pid, execImpl).catch(() => []);
    const signalTree = (sig) => {
      for (const d of descendants) {
        try {
          process.kill(d, sig);
        } catch (err) {
          logDaemonDiagIfUnexpected("process-tree.killDescendant", err, { pid: d, sig });
        }
      }
      if (!exited() && typeof proc === "object" && proc?.exitCode === null && proc?.signalCode === null) {
        try {
          proc.kill(sig);
        } catch (err) {
          logDaemonDiagIfUnexpected("process-tree.killProc", err, { sig });
        }
      }
      try {
        process.kill(-pid, sig);
      } catch (err) {
        logDaemonDiagIfUnexpected("process-tree.killGroup", err, { pid, sig }, { extraExpectedCodes: ["EPERM"] });
      }
      if (exited()) return;
      try {
        process.kill(pid, sig);
      } catch (err) {
        logDaemonDiagIfUnexpected("process-tree.killPid", err, { pid, sig });
      }
    };
    const hardKill = async () => {
      signalTree("SIGKILL");
      if (!exited()) await execAsync(execImpl, "pkill", ["-9", "-P", String(pid)], { timeout: 2e3 });
    };
    if (options?.force) {
      await hardKill();
      return;
    }
    signalTree("SIGTERM");
    const graceMs = Math.max(0, options?.graceMs ?? 800);
    const anyAlive = () => {
      if (typeof proc === "object" && proc.exitCode === null && proc.signalCode === null && isPidAlive(pid)) return true;
      if (!exited() && typeof proc === "number" && isPidAlive(pid)) return true;
      if (isGroupAlive(pid)) return true;
      return descendants.some((d) => isPidAlive(d));
    };
    if (graceMs > 0 && anyAlive()) {
      await new Promise((resolve) => {
        const deadline = Date.now() + graceMs;
        const poll = setInterval(() => {
          if (!anyAlive() || Date.now() >= deadline) {
            clearInterval(poll);
            resolve();
          }
        }, 40);
      });
    }
    if (anyAlive()) {
      await hardKill();
    }
  })();
  pendingKills.add(task);
  void task.finally(() => pendingKills.delete(task));
  return task;
}

// packages/daemon/src/acp-runner/main.ts
var argv = process.argv.slice(2);
var opts = {
  cmd: "",
  args: [],
  cwd: process.cwd(),
  session: "",
  model: "",
  permission: "full",
  label: "Agent",
  agentId: (process.env.MEMENTO_ACP_AGENT_ID || "").trim(),
  prompt: ""
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--cmd") opts.cmd = argv[++i] ?? "";
  else if (a === "--arg") opts.args.push(argv[++i] ?? "");
  else if (a === "-C") opts.cwd = argv[++i] ?? opts.cwd;
  else if (a === "--session") opts.session = argv[++i] ?? "";
  else if (a === "--model") opts.model = argv[++i] ?? "";
  else if (a === "--agent-id") opts.agentId = argv[++i] ?? opts.agentId;
  else if (a === "--permission") opts.permission = argv[++i] ?? "full";
  else if (a === "--label") opts.label = argv[++i] ?? opts.label;
  else if (a === "--") {
    opts.prompt = argv.slice(i + 1).join(" ");
    break;
  } else opts.prompt = opts.prompt ? `${opts.prompt} ${a}` : a;
}
var DEFAULT_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_ACP_RPC_TIMEOUT_MS) || 3e4;
var PROMPT_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_ACP_PROMPT_TIMEOUT_MS) || 30 * 6e4;
var emit = (event) => process.stdout.write(`${JSON.stringify({ type: "memento_event", event })}
`);
if (!opts.cmd) {
  emit({ kind: "error", message: "没有指定要启动的 ACP 智能体" });
  process.exit(1);
}
var spawnSpec = buildAcpSpawnSpec(opts.cmd, opts.args);
var agent = spawn(spawnSpec.command, spawnSpec.args, {
  cwd: opts.cwd,
  env: acpSpawnEnv(opts.agentId, opts.cmd, process.env),
  stdio: ["pipe", "pipe", "pipe"],
  shell: false,
  windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
  detached: process.platform !== "win32",
  windowsHide: true
});
agent.stdin.on("error", () => {
});
var exiting = false;
async function terminateAgentTree(force = false) {
  try {
    agent.stdin.end();
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-runner.endAgentStdin", err);
  }
  if (!agent.pid) return;
  const alive = agent.exitCode === null && agent.signalCode === null;
  const target = alive ? agent : agent.pid;
  await killProcessTree(target, { graceMs: 600, force, ...alive ? {} : { groupOnly: true } });
}
async function terminateAndExit(code, force = false) {
  if (exiting) return new Promise(() => {
  });
  exiting = true;
  await terminateAgentTree(force);
  process.exit(code);
}
var fail = (message, code = 1) => {
  if (exiting) return;
  emit({ kind: "error", message: clip(message, 2e3) });
  void terminateAndExit(code, true);
};
var stderrTail = "";
process.stderr.on("error", () => {
});
agent.stderr.on("data", (b) => {
  stderrTail = (stderrTail + b.toString()).slice(-4e3);
  if (b.length > 0) {
    refreshActivePromptTimers();
    try {
      process.stderr.write(b);
    } catch {
    }
  }
});
agent.on("error", (e) => fail(`${opts.label} 启动失败：${e.message}（是否已安装并登录？）`, 127));
var nextId = 1;
var pending = /* @__PURE__ */ new Map();
function send(payload) {
  if (!agent.stdin.writable || agent.stdin.destroyed) return false;
  try {
    agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}
`);
    return true;
  } catch {
    return false;
  }
}
function request(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
  const id = nextId++;
  if (!send({ id, method, params })) {
    return Promise.reject(new Error(`${opts.label} stdin 已关闭，无法发送 ${method}`));
  }
  return new Promise((resolve, reject) => {
    const entry = {
      resolve,
      reject
    };
    if (timeoutMs > 0) {
      const arm = () => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (method === "session/prompt" && waiting.size > 0) {
            arm();
            return;
          }
          if (!pending.delete(id)) return;
          reject(new Error(`${opts.label} 请求 "${method}" 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        entry.timer.unref?.();
      };
      entry.resetTimer = method === "session/prompt" ? arm : void 0;
      arm();
    }
    pending.set(id, entry);
  });
}
function refreshActivePromptTimers() {
  for (const entry of pending.values()) entry.resetTimer?.();
}
var notify = (method, params) => send({ method, params });
var sessionId = "";
var replaying = false;
var state = { tools: /* @__PURE__ */ new Map() };
var waiting = /* @__PURE__ */ new Map();
var allowedKinds = /* @__PURE__ */ new Set();
function onAgentRequest(msg) {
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
      status: "waiting"
    });
    return;
  }
  send({ id: msg.id, error: { code: -32601, message: `Unsupported method: ${method}` } });
}
createInterface({ input: agent.stdout, crlfDelay: Infinity }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!isObj(msg)) return;
  if (msg.id !== void 0 && (msg.result !== void 0 || msg.error !== void 0) && !msg.method) {
    const p = pending.get(Number(msg.id));
    if (!p) return;
    pending.delete(Number(msg.id));
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(isObj(msg.error) ? str(msg.error.message) || "ACP 错误" : "ACP 错误"));
    else p.resolve(isObj(msg.result) ? msg.result : {});
    return;
  }
  if (msg.method && msg.id !== void 0) {
    refreshActivePromptTimers();
    return onAgentRequest(msg);
  }
  if (msg.method === "session/update" && isObj(msg.params) && isObj(msg.params.update)) {
    refreshActivePromptTimers();
    if (replaying) return;
    for (const e of updateToEvents(msg.params.update, state)) emit(e);
  }
});
var followUps = [];
var turnRunning = false;
var finished = false;
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  let qid = "";
  let text = raw;
  let steerDisplayText;
  if (raw.startsWith("{")) {
    try {
      const m = JSON.parse(raw);
      if (isObj(m) && m.type === "memento_answer") {
        qid = str(m.question_id);
        text = str(m.answer);
      } else if (isObj(m) && m.type === "memento_steer") {
        text = str(m.text);
        steerDisplayText = str(m.display_text) || void 0;
        if (!text.trim()) return;
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("acp-runner.parseStdin", err, void 0, { ignoreSyntaxError: true });
    }
  }
  const w = qid ? waiting.get(qid) : waiting.size ? [...waiting.entries()][0][1] : void 0;
  const key = qid || (waiting.size ? [...waiting.keys()][0] : "");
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
async function runTurn(text) {
  turnRunning = true;
  try {
    const res = await request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, PROMPT_RPC_TIMEOUT_MS);
    return str(res.stopReason) || "end_turn";
  } finally {
    turnRunning = false;
  }
}
async function cancelAndExit(code) {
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
  fail(formatAcpFailureMessage(opts.label, opts.agentId, "", stderrTail, code), code || 1);
});
(async () => {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "memento", title: "Memento", version: "1" }
  });
  const caps = isObj(init.agentCapabilities) ? init.agentCapabilities : {};
  const sessionCaps = isObj(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
  let sessionRes = {};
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
  const { availableModels, currentModelId } = extractAcpModels(sessionRes);
  if (opts.agentId && availableModels.length > 0) {
    try {
      const home = process.env.MEMENTO_HOME || process.env.HOME || process.env.USERPROFILE || homedir();
      const safeId = opts.agentId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const cachePath = join(home, ".memento", "acp-models", `${safeId}.json`);
      mkdirSync(dirname(cachePath), { recursive: true });
      const tmp = `${cachePath}.tmp`;
      writeFileSync(tmp, JSON.stringify({ models: availableModels, defaultModel: currentModelId, updatedAt: (/* @__PURE__ */ new Date()).toISOString() }, null, 2), "utf8");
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
          text: `> ⚠️ [模型切换] ${opts.label} 未接受指定模型 \`${opts.model}\`（${clip(modelSetErr, 120)}），已继续使用默认模型${activeModel ? ` \`${activeModel}\`` : ""}。

`
        });
      }
    }
  }
  process.stderr.write(`session id: ${sessionId}
`);
  emit({ kind: "session", session_id: sessionId, ...activeModel ? { model: activeModel } : {} });
  if (resumeFailReason && opts.session) {
    emit({
      kind: "text_delta",
      text: `> ⚡ [会话接续] 原会话 \`${opts.session.slice(0, 8)}\` 未能直接恢复（${resumeFailReason}），已自动开启新会话 \`${sessionId.slice(0, 8)}\` 继续执行。

`
    });
  }
  let stop = await runTurn(opts.prompt);
  while (followUps.length && stop !== "cancelled") stop = await runTurn(followUps.splice(0).join("\n\n"));
  finished = true;
  if (stop === "refusal") emit({ kind: "error", message: `${opts.label} 拒绝了这个请求` });
  else if (stop === "max_tokens" || stop === "max_turn_requests") emit({ kind: "error", message: `${opts.label} 达到单轮上限（${stop}），回复可能不完整` });
  await terminateAndExit(stop === "end_turn" || stop === "max_tokens" || stop === "max_turn_requests" ? 0 : 1);
})().catch((e) => {
  fail(formatAcpFailureMessage(opts.label, opts.agentId, e.message, stderrTail, agent.exitCode));
});
