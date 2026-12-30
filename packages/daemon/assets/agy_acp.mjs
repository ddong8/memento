#!/usr/bin/env node
// Memento's Antigravity ACP runner: drives Google's `agy acp --stdio` (JSON-RPC) with live streaming, mid-turn steering, ask_question, subagents and background task tracking.
// Generated from packages/daemon/src/agy-acp-runner by packages/daemon/scripts/build-runners.mjs: do not edit.

// packages/daemon/src/agy-subagent.ts
function isSubagentLaunch(content, pending) {
  const body = content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, "").trimStart();
  return /^(?:Created the following subagent:|Subagent\s+[\da-f-]{8,64}\s+is running\b)/i.test(body) || pending && /^(?:Launched subagent\b|Subagent started\b|Conversation ID:|\{\s*["']conversationId["'])/i.test(body);
}
function hasPartialFraction(text) {
  for (const match of text.matchAll(/(?:^|[^\d/])(\d+)\s*(?:\/|\bof\b)\s*(\d+)(?![/\d])/gi)) {
    const done = Number(match[1]);
    const total = Number(match[2]);
    if (total > 0 && done < total) return true;
  }
  return false;
}
function hasInProgressSignal(report) {
  if (hasPartialFraction(report)) return true;
  const normalized = report.replace(/(?:0\s*(?:项|个|条)?|无|没有|暂无)\s*(?:未完成|待完成|剩余|遗留|pending|remaining)/gi, "").replace(/(?:未完成|待完成|剩余|pending|remaining)\s*[:：]?\s*0\b/gi, "").replace(/(?:下一步|接下来)\s*(?:无需|不用|不需要)/g, "");
  return /(?:还剩|剩余|下一步|接下来|仍在|正在|继续处理|尚未|未完成|待完成|进行中|\b(?:in progress|remaining|next step|still running|pending)\b)/i.test(normalized);
}
function subagentMessage(content) {
  const message = /(?:^|\n)\s*\[Message\]\s+([^\n]*?)\bcontent=([\s\S]*)/i.exec(content);
  if (!message) return;
  const sender = /(?:^|\s)sender=([^\s\]]+)/.exec(message[1])?.[1];
  if (!sender) return;
  const header = /(?:^|\s)status=(\w+)/i.exec(message[1])?.[1];
  const line = message[2].trim().split("\n", 1)[0].replace(/^[#*\s]+/, "");
  const status = header ?? /^(?:subagent\s+)?status\s*:\s*(\w+)/i.exec(line)?.[1];
  if (status) {
    if (/^(?:error|failed|terminated|killed|cancelled|canceled|timeout|timed_out)$/i.test(status)) return { sender, status: "failed" };
    if (/^(?:done|success|succeeded|completed|finished)$/i.test(status)) return { sender, status: "done" };
    return { sender };
  }
  if (/^(?:(?:subagent|task|worker\s+\S+)\s+)?(?:failed|terminated|killed|cancelled|canceled|timed out|timeout)\b|^(?:子任务|子智能体|任务)?(?:执行失败|已取消|已终止|已超时)/i.test(line)) {
    return { sender, status: "failed" };
  }
  const report = message[2].replace(/<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
  if (hasInProgressSignal(report)) return { sender };
  const summary = line.replace(/^Worker\s+[^\s（(]+(?:[（(][^）)]*[）)])?\s*/i, "");
  if (/^(?:(?:subagent|task|audit)\s+)?(?:completed|finished|done|succeeded)(?:[.!。！]*$|[:：]\s*)/i.test(summary) || /^(?:全部.{0,32}已(?:经)?(?:完成|完整落地)|全部(?:完成|完整落地)|已(?:经)?(?:全部完成|完成全部)|(?:子任务|子智能体|任务)已(?:经)?完成(?:[。！!]*$|[，,：:\s])|已(?:经)?完成[。！!]*$)/.test(summary)) {
    return { sender, status: "done" };
  }
  return { sender };
}
function childFinalStep(step) {
  if (step.source !== "MODEL" || step.type !== "PLANNER_RESPONSE") return;
  if (step.status === "FAILED" || step.status === "ERROR" || step.status === "CANCELLED" || step.status === "CANCELED") return "failed";
  if (step.status === "DONE" && (!Array.isArray(step.tool_calls) || !step.tool_calls.length)) return "done";
}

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
function extractErrorCode(err2) {
  let cur = err2;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur;
    if (typeof rec.code === "string" && rec.code.trim()) {
      return rec.code.trim();
    }
    cur = rec.cause;
  }
  return void 0;
}
function hasExpectedErrorName(err2, extraCodes) {
  let cur = err2;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur;
    if (typeof rec.name === "string" && extraCodes.includes(rec.name.trim())) {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}
function isExpectedFsError(err2, extraCodes) {
  const code = extractErrorCode(err2);
  if (code) {
    if (EXPECTED_FS_ERROR_CODES.has(code)) return true;
    if (extraCodes && extraCodes.includes(code)) return true;
  }
  if (extraCodes && extraCodes.length > 0 && hasExpectedErrorName(err2, extraCodes)) {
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
function extractErrorMessage(err2) {
  if (err2 instanceof Error) {
    const base = err2.message ? `${err2.name}: ${err2.message}` : err2.name;
    return sanitizeDiagValue(base, 240);
  }
  return sanitizeDiagValue(err2, 240);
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
function logDaemonDiag(key, err2, context, opts) {
  if (process.env.MEMENTO_DIAG_LOG === "0") return false;
  const now = opts?.now ?? Date.now();
  const windowMs = opts?.windowMs ?? DEFAULT_DIAG_WINDOW_MS;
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
  const code = extractErrorCode(err2);
  const msg = extractErrorMessage(err2);
  const ctx = formatDiagContext(context);
  const segments = [`[daemon:diag]`, `key=${safeKey}`];
  if (code) segments.push(`code=${sanitizeDiagValue(code, 48)}`);
  segments.push(`msg=${JSON.stringify(msg)}`);
  if (ctx) segments.push(ctx);
  if (suppressed > 0) segments.push(`suppressed=${suppressed}`);
  emitDiagLine(segments.join(" "));
  return true;
}
function logDaemonDiagIfUnexpected(key, err2, context, opts) {
  if (isExpectedFsError(err2, opts?.extraExpectedCodes)) return false;
  if (opts?.ignoreSyntaxError && err2 instanceof SyntaxError) return false;
  return logDaemonDiag(key, err2, context, opts);
}

// packages/daemon/src/agy-background.ts
var isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
function unwrapTranscriptArgs(raw) {
  let obj = {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (isObject(parsed)) obj = parsed;
    } catch {
      return {};
    }
  } else if (isObject(raw)) {
    obj = { ...raw };
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        const inner = JSON.parse(v);
        if (typeof inner === "string") obj[k] = inner;
      } catch (err2) {
        logDaemonDiagIfUnexpected("agent-stream.unwrapJsonArg", err2, void 0, { ignoreSyntaxError: true });
      }
    }
  }
  return obj;
}
var AGY_BG_STARTED = /^(?:\s*(?:Created|Completed) At:[^\n]*\n)*\s*(?:Tool is running as a background task with task id|Command running in background with ID|Task running in background with ID):\s*((?:[\w-]+\/)?task-\d+)/i;
var AGY_SERVER_RESTART_NOTICE = /All your subagents and background tasks have been stopped due to server restart/i;
var STILL_RUNNING = /^(?:Background (?:command|task) is still running\b|Task ["']?[^"'\n]+["']? is still running\b|Status:\s*RUNNING\b)/i;
var FAILED = /was cancel(?:l)?ed|timer cancel(?:l)?ed|status:\s*(?:cancelled|canceled|failed|error)\b|failed with result|command exited with code -?[1-9]\d*\b|tool execution was cancel(?:l)?ed|task "[^"]+" cancel(?:l)?ed/i;
var DONE = /finished with result|command exited with code|timer fired|status:\s*done\b|\btask finished\b/i;
function extractSystemMessageSender(content) {
  return /(?:^|\s)sender=([^\s\]]+)/.exec(content)?.[1];
}
function normalizeTimerCondition(raw) {
  const cond = String(raw ?? "").trim();
  if (!cond || cond.toLowerCase() === "never") return void 0;
  return cond;
}
function matchesTimerCondition(condition, sender, timerId) {
  if (!condition || !sender || sender.toLowerCase() === "system") return false;
  if (sameBackgroundTask(timerId, sender)) return false;
  if (condition.toLowerCase() === "any") return true;
  return sameBackgroundTask(condition, sender);
}
function hasBackgroundEndMarker(content) {
  return FAILED.test(content) || DONE.test(content);
}
function parseBackgroundStart(content) {
  const m = AGY_BG_STARTED.exec(content);
  if (!m?.[1]) return null;
  const fullId = m[1].trim();
  const shortId = fullId.split("/").pop();
  const description = /(?:^|\n)Task Description:\s*(.+)/i.exec(content)?.[1]?.trim() || void 0;
  return { fullId, shortId, description };
}
function sameBackgroundTask(id, target) {
  return id === target || !target.includes("/") && id.endsWith("/" + target) || !id.includes("/") && target.endsWith("/" + id);
}
function backgroundEnd(content, id, system) {
  if (!content || content.includes("File Path: `") || content.includes("The following changes were made by the ")) return;
  const sender = system ? /(?:^|\s)sender=([^\s\]]+)/.exec(content)?.[1] : void 0;
  if (sender) {
    if (!sameBackgroundTask(id, sender)) return;
    const body = (/\bcontent=([\s\S]*)/i.exec(content)?.[1] ?? content).replace(/<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
    if (STILL_RUNNING.test(body)) return;
    if (FAILED.test(body)) return "failed";
    if (DONE.test(body)) return "done";
    return body ? "done" : void 0;
  }
  const ids = [...content.matchAll(/(?:[\w-]+\/)?\btask-\d+\b/g)];
  const index = ids.findIndex((match) => sameBackgroundTask(id, match[0]));
  if (index < 0) return;
  const next = ids.slice(index + 1).find((match) => !sameBackgroundTask(id, match[0]));
  if (index > 0 || next) content = content.slice(ids[index].index, next?.index);
  if (FAILED.test(content)) return "failed";
  if (DONE.test(content)) return "done";
}

// packages/daemon/src/agy-acp-runner/main.ts
import { existsSync as existsSync4 } from "node:fs";
import { join as join3 } from "node:path";
import { createInterface as createInterface2 } from "node:readline";

// packages/daemon/src/agy-acp-runner/helpers.ts
import { closeSync, existsSync, openSync, readSync, statSync as statSync2 } from "node:fs";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";

// packages/daemon/src/sqlite.ts
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
var loaded;
function nodeSqlite() {
  if (loaded !== void 0) return loaded;
  const emit2 = process.emitWarning;
  process.emitWarning = ((warning, ...rest) => {
    const text = typeof warning === "string" ? warning : warning?.message;
    if (/\bSQLite\b/.test(text ?? "")) return;
    emit2.call(process, warning, ...rest);
  });
  try {
    loaded = process.getBuiltinModule?.("node:sqlite") ?? null;
  } catch {
    loaded = null;
  } finally {
    process.emitWarning = emit2;
  }
  return loaded;
}
function sqliteStatFingerprint(dbPath) {
  let mainSt;
  try {
    mainSt = statSync(dbPath);
  } catch {
    return null;
  }
  let walPart = "";
  try {
    const walSt = statSync(`${dbPath}-wal`);
    walPart = `|${walSt.mtimeMs}:${walSt.size}`;
  } catch (err2) {
    const code = err2?.code;
    if (code !== "ENOENT") {
      logDaemonDiagIfUnexpected("sqlite.statFingerprint.wal", err2, { path: `${dbPath}-wal` });
    }
  }
  const inodeKey = `${mainSt.dev}:${mainSt.ino}`;
  return {
    fingerprint: `${inodeKey}:${mainSt.mtimeMs}:${mainSt.size}${walPart}`,
    inodeKey
  };
}
var ReadOnlySqliteCache = class {
  constructor(maxEntries = 8) {
    this.maxEntries = maxEntries;
  }
  maxEntries;
  conns = /* @__PURE__ */ new Map();
  get size() {
    return this.conns.size;
  }
  /**
   * Runs a read-only SELECT reusing an open `DatabaseSync` handle on POSIX when path & inode are
   * unchanged. On Windows, NTFS mandatory locking causes a persistent SQLite reader handle to block
   * external WAL deletion/checkpointing and atomic DB replacement (`EBUSY`), so queries delegate to
   * short-lived `sqliteRows()` while callers still skip unchanged polls via `sqliteStatFingerprint()`.
   */
  query(path, sql, params = [], timeout = 3e3) {
    const sqlite = nodeSqlite();
    if (!sqlite || process.platform === "win32") return sqliteRows(path, sql, params, timeout);
    const fp = sqliteStatFingerprint(path);
    if (!fp) {
      this.close(path);
      return void 0;
    }
    const existing = this.conns.get(path);
    if (existing && existing.inodeKey !== fp.inodeKey) {
      this.close(path);
    }
    let entry = this.conns.get(path);
    if (!entry) {
      if (this.conns.size >= this.maxEntries) {
        const oldestKey = this.conns.keys().next().value;
        if (oldestKey !== void 0) this.close(oldestKey);
      }
      try {
        const db = new sqlite.DatabaseSync(path, { readOnly: true, timeout });
        entry = { path, inodeKey: fp.inodeKey, db };
        this.conns.set(path, entry);
      } catch {
        return void 0;
      }
    } else {
      this.conns.delete(path);
      this.conns.set(path, entry);
    }
    try {
      return entry.db.prepare(sql).all(...params).map((row) => Object.values(row));
    } catch {
      this.close(path);
      const retryFp = sqliteStatFingerprint(path);
      if (!retryFp) return void 0;
      try {
        const db = new sqlite.DatabaseSync(path, { readOnly: true, timeout });
        const fresh = { path, inodeKey: retryFp.inodeKey, db };
        this.conns.set(path, fresh);
        return db.prepare(sql).all(...params).map((row) => Object.values(row));
      } catch {
        this.close(path);
        return void 0;
      }
    }
  }
  close(path) {
    const entry = this.conns.get(path);
    if (!entry) return;
    this.conns.delete(path);
    try {
      entry.db.close();
    } catch (err2) {
      logDaemonDiagIfUnexpected("sqlite.readOnlyCache.close", err2, { path });
    }
  }
  closeAll() {
    for (const path of [...this.conns.keys()]) {
      this.close(path);
    }
  }
};
var sqliteCli = () => process.platform === "darwin" ? "/usr/bin/sqlite3" : "sqlite3";
var FIELD = "";
var ROW = "";
function inline(sql, params) {
  let i = 0;
  return sql.replace(/\?/g, () => {
    const v = params[i++] ?? null;
    if (v === null) return "NULL";
    if (typeof v === "number") return String(v);
    return `'${v.replace(/'/g, "''")}'`;
  });
}
function cli(path, sql, timeout) {
  return execFileSync(sqliteCli(), ["-batch", "-list", "-noheader", "-separator", FIELD, "-newline", ROW, path, sql], {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"]
  });
}
function sqliteRows(path, sql, params = [], timeout = 3e3) {
  const sqlite = nodeSqlite();
  if (sqlite) {
    try {
      const db = new sqlite.DatabaseSync(path, { readOnly: true, timeout });
      try {
        return db.prepare(sql).all(...params).map((row) => Object.values(row));
      } finally {
        db.close();
      }
    } catch {
      return void 0;
    }
  }
  try {
    const raw = cli(path, inline(sql, params), timeout);
    const out = process.platform === "win32" ? raw.replace(/\r\n/g, "\n") : raw;
    return out.split(ROW).filter((r) => r !== "" && r !== "\n").map((r) => r.split(FIELD));
  } catch {
    return void 0;
  }
}

// packages/daemon/src/agy-acp-runner/helpers.ts
var isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
var str = (v) => typeof v === "string" ? v : v == null ? "" : String(v);
var clip = (s, max) => {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
};
function clipOutput(text, head = 1200, tail = 600) {
  const t = text.trim();
  if (t.length <= head + tail + 40) return t;
  const lines = t.slice(head, t.length - tail).split("\n").length - 1;
  return `${t.slice(0, head)}
… 省略 ${t.length - head - tail} 字${lines > 0 ? `（${lines} 行）` : ""} …
${t.slice(-tail)}`;
}
function cleanToolOutput(content) {
  return clipOutput(
    content.replace(/^(?:Created At|Completed At):[^\n]*\n/gm, "").replace(/\s*If relevant, proactively run terminal commands to execute this code for the USER\. Don't ask for permission\./g, "")
  );
}
var DETAIL_KEYS = [
  "CommandLine",
  "Command",
  "command",
  "cmd",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "file_path",
  "path",
  "filePath",
  "File",
  "Query",
  "query",
  "Pattern",
  "pattern",
  "Url",
  "url",
  "Description",
  "description",
  "Prompt",
  "prompt",
  "Role",
  "toolSummary"
];
function acpToolDetail(name, args2, fallbackTitle = "") {
  const first = (...keys) => {
    for (const k of keys) {
      const v = args2[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number") return String(v);
    }
    return "";
  };
  const join22 = (x, y, sep = "  ") => [x, y].filter(Boolean).join(sep);
  let d = "";
  switch (name) {
    case "run_command":
      d = first("CommandLine", "Command", "command");
      break;
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item": {
      d = first("Path", "AbsolutePath", "File", "TargetFile", "file_path");
      const from = first("StartLine");
      const to = first("EndLine");
      if (d && from) d += to ? `:${from}-${to}` : `:${from}`;
      break;
    }
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "write_file":
    case "write_to_file":
      d = first("Path", "TargetFile", "AbsolutePath", "File", "file_path");
      break;
    case "list_dir":
      d = first("DirectoryPath", "Path", "path");
      break;
    case "grep_search":
    case "codebase_search":
      d = join22(first("Query", "Pattern", "query", "pattern"), first("SearchPath", "SearchDirectory", "Path"));
      break;
    case "find_by_name":
      d = join22(first("Pattern", "pattern"), first("SearchDirectory", "SearchPath"));
      break;
    case "search_web":
      d = first("query", "Query");
      break;
    case "read_url_content":
    case "view_content_chunk":
      d = first("Url", "url", "DocumentId");
      break;
    case "manage_task":
      d = join22(first("Action"), first("TaskId"), " ");
      break;
    case "schedule": {
      const secs = first("DurationSeconds");
      d = join22(secs ? `${secs}s 后` : "", first("Prompt"), "：");
      break;
    }
    case "invoke_subagent":
      d = join22(first("Role", "TypeName"), first("Prompt"), "：");
      break;
    case "swarm":
      d = join22([first("action"), first("name")].filter(Boolean).join(" "), first("brief", "title"), "：");
      break;
    case "run_workflow":
      d = first("Description", "ScriptPath");
      break;
  }
  if (!d) d = first(...DETAIL_KEYS);
  if (!d && fallbackTitle && fallbackTitle !== `Run ${name}`) d = fallbackTitle;
  return Array.from(d.split("\n")[0].replace(/^["']+|["']+$/g, "")).slice(0, 200).join("");
}
function extractAcpToolOutput(rawOutput, content) {
  const parts = [];
  if (typeof rawOutput === "string" && rawOutput.trim()) {
    parts.push(rawOutput.trim());
  } else if (isObj(rawOutput)) {
    const out = rawOutput.output ?? rawOutput.text ?? rawOutput.content ?? rawOutput.stdout;
    if (typeof out === "string" && out.trim()) parts.push(out.trim());
    const err2 = rawOutput.error;
    if (typeof err2 === "string" && err2.trim()) parts.push(err2.trim());
    else if (isObj(err2) && typeof err2.message === "string" && err2.message.trim()) parts.push(err2.message.trim());
  }
  if (!parts.length && Array.isArray(content)) {
    for (const item of content) {
      if (isObj(item)) {
        if (typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
        else if (isObj(item.content) && typeof item.content.text === "string" && item.content.text.trim()) {
          parts.push(item.content.text.trim());
        }
      }
    }
  }
  return parts.join("\n").trim();
}
function normalizeAcpEffort(effort) {
  const e = effort.trim().toLowerCase();
  if (e === "max" || e === "extra") return "xhigh";
  if (e === "low" || e === "medium" || e === "high" || e === "xhigh") return e;
  return "";
}
function resolveAcpModel(requestedModel, requestedEffort, available) {
  const m = requestedModel.trim();
  const eff = normalizeAcpEffort(requestedEffort);
  if (!m) {
    return { modelId: void 0, applyEffortSeparately: Boolean(eff) };
  }
  if (!available.length) {
    return { modelId: m, applyEffortSeparately: Boolean(eff) };
  }
  const byLower = new Map(available.map((x) => [x.modelId.toLowerCase(), x.modelId]));
  const exact = byLower.get(m.toLowerCase());
  if (exact) {
    const embedsEffort = /-(?:low|medium|high|xhigh)$/i.test(exact);
    if (eff && embedsEffort) {
      const swapped = exact.replace(/-(?:low|medium|high|xhigh)$/i, `-${eff}`);
      const swappedHit = byLower.get(swapped.toLowerCase());
      if (swappedHit) return { modelId: swappedHit, applyEffortSeparately: false };
    }
    return { modelId: exact, applyEffortSeparately: Boolean(eff) && !embedsEffort };
  }
  if (eff) {
    const withEff = byLower.get(`${m}-${eff}`.toLowerCase());
    if (withEff) return { modelId: withEff, applyEffortSeparately: false };
  }
  for (const fallbackEff of ["high", "medium", "low", "xhigh"]) {
    const cand = byLower.get(`${m}-${fallbackEff}`.toLowerCase());
    if (cand) return { modelId: cand, applyEffortSeparately: false };
  }
  return {
    invalidError: `invalid model selection (--model "${m}" --effort "${requestedEffort}"): model ${m} is not recognized as a known model`,
    applyEffortSeparately: false
  };
}
function parseAskQuestionArgs(args2) {
  const rawList = Array.isArray(args2.questions) ? args2.questions : [];
  const items = [];
  for (const q of rawList) {
    if (!isObj(q)) continue;
    const text = str(q.question).trim();
    if (!text) continue;
    const opts = [];
    if (Array.isArray(q.options)) {
      for (const o of q.options) {
        if (typeof o === "string" && o.trim()) {
          opts.push({ label: o.trim() });
        } else if (isObj(o)) {
          const label = str(o.label || o.text || o.value).trim();
          const description = str(o.description).trim() || void 0;
          if (label) opts.push(description ? { label, description } : { label });
        }
      }
    }
    items.push({
      question: text,
      options: opts,
      isMultiSelect: q.is_multi_select === true || q.isMultiSelect === true
    });
  }
  return items;
}
function formatAskQuestionAnswers(questions, answers) {
  if (questions.length <= 1) return (answers[0] ?? "").trim();
  return questions.map((q, i) => `${i + 1}. ${q.question}
${(answers[i] ?? "").trim()}`).join("\n\n");
}
function parseSubagentLaunch(content) {
  const cidMatch = /["']?conversationId["']?\s*[:=]\s*["']?([0-9a-fA-F-]{8,64})/i.exec(content) ?? /Subagent\s+([0-9a-fA-F-]{8,64})\s+is running/i.exec(content) ?? /Conversation ID:\s*([0-9a-fA-F-]{8,64})/i.exec(content);
  if (!cidMatch?.[1]) return null;
  let logPath;
  const uriMatch = /["']?logAbsoluteUri["']?\s*[:=]\s*["']?file:\/\/([^"'\s]+)/i.exec(content);
  if (uriMatch?.[1]) {
    let cleaned = decodeURIComponent(uriMatch[1]);
    if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(cleaned)) cleaned = cleaned.slice(1);
    else if (process.platform !== "win32" && !cleaned.startsWith("/")) cleaned = `/${cleaned}`;
    logPath = cleaned;
  }
  return { conversationId: cidMatch[1].trim(), logPath };
}
function timerSeconds(content) {
  const colon = /Task Description:\s*Timer:\s*((?:\d+(?:\.\d+)?\s*(?:h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)\s*)+)/i.exec(content);
  if (colon?.[1]) {
    let total = 0;
    for (const [, rawN, rawUnit] of colon[1].matchAll(/(\d+(?:\.\d+)?)\s*(h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)/gi)) {
      const n2 = Number(rawN);
      if (!Number.isFinite(n2) || n2 <= 0) continue;
      const u2 = rawUnit.toLowerCase();
      total += u2.startsWith("h") ? n2 * 3600 : u2.startsWith("m") ? n2 * 60 : n2;
    }
    if (total > 0) return total;
  }
  const m = /Task Description:\s*Timer\s*\((\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(content) ?? /Waiting\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(content);
  if (!m?.[1] || !m[2]) return void 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return void 0;
  const u = m[2].toLowerCase();
  if (u.startsWith("h")) return n * 3600;
  if (u.startsWith("m")) return n * 60;
  return n;
}
var AGY_CONVERSATION_STATE_SQL = "SELECT status, not_fully_idle, step_count, killed FROM conversation_summaries WHERE conversation_id = ? LIMIT 1";
function parseAgyConversationStateRow(row) {
  if (!row) return null;
  const status = str(row[0]).trim();
  const nfiRaw = row[1];
  const notFullyIdle = nfiRaw === 1 || nfiRaw === true || String(nfiRaw).toLowerCase() === "true" || String(nfiRaw) === "1";
  const stepCount = Number(row[2] ?? 0) || 0;
  const killedRaw = row[3];
  const killed = killedRaw === 1 || killedRaw === true || String(killedRaw).toLowerCase() === "true" || String(killedRaw) === "1";
  return { status, notFullyIdle, stepCount, killed };
}
function readAgyConversationState(dbPath, conversationId, cache) {
  if (!conversationId || !existsSync(dbPath)) return null;
  const rows = cache ? cache.query(dbPath, AGY_CONVERSATION_STATE_SQL, [conversationId], 1500) : sqliteRows(dbPath, AGY_CONVERSATION_STATE_SQL, [conversationId], 1500);
  return parseAgyConversationStateRow(rows?.[0]);
}
var AgyConversationStateReader = class {
  constructor(dbPath, minReadIntervalMs = 380, queryFn) {
    this.dbPath = dbPath;
    this.minReadIntervalMs = minReadIntervalMs;
    this.queryFn = queryFn;
    this.connCache = new ReadOnlySqliteCache(2);
  }
  dbPath;
  minReadIntervalMs;
  queryFn;
  connCache;
  lastState = null;
  lastReadAt = 0;
  lastFingerprint = null;
  lastConversationId = "";
  get cachedState() {
    return this.lastState;
  }
  read(conversationId, force = false, now = Date.now()) {
    if (!conversationId) return null;
    if (!force && this.lastConversationId === conversationId && now - this.lastReadAt < this.minReadIntervalMs) {
      return this.lastState;
    }
    const statFp = sqliteStatFingerprint(this.dbPath);
    if (!statFp) {
      this.lastReadAt = now;
      this.lastConversationId = conversationId;
      this.lastFingerprint = null;
      this.lastState = null;
      this.connCache.close(this.dbPath);
      return null;
    }
    if (!force && this.lastConversationId === conversationId && this.lastFingerprint === statFp.fingerprint) {
      this.lastReadAt = now;
      return this.lastState;
    }
    this.lastReadAt = now;
    this.lastConversationId = conversationId;
    this.lastFingerprint = statFp.fingerprint;
    const reader = this.queryFn ?? readAgyConversationState;
    this.lastState = reader(this.dbPath, conversationId, this.connCache);
    return this.lastState;
  }
  close() {
    this.connCache.closeAll();
  }
};
function isCascadeRunning(state) {
  if (!state) return false;
  return /RUNNING|WAITING/i.test(state.status);
}
function isCascadeIdle(state) {
  if (!state) return false;
  return /IDLE|DONE|ERROR|CANCEL/i.test(state.status) && !state.notFullyIdle;
}
function isAsyncToolName(name) {
  return name === "run_command" || name === "schedule" || name === "run_workflow" || name === "bash";
}
function isFailedToolOutput(content) {
  return /(?:^|\n)\s*(?:The )?command exited with code [1-9]\d*\.?|\bStatus:\s*(?:ERROR|FAILED)\b|failed with result/i.test(content);
}
function isTransientAgyError(message) {
  if (/\b(?:Individual quota reached|usage limit reached|quota exhausted)\b/i.test(message)) {
    return false;
  }
  return /\b(?:attempt\s+\d+|503|429|502|504|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|ECONNRESET|ETIMEDOUT|overloaded|rate limit|No capacity|temporarily unavailable|stream\s+idle\s+timeout|context\s+deadline\s+exceeded|deadline\s+exceeded)\b/i.test(
    message
  );
}
var AGY_RETRY_ATTEMPT_RE = /\battempt\s+(\d+)\b/i;
var AGY_STREAM_TIMEOUT_RE = /\b(?:stream\s+idle\s+timeout|context\s+deadline\s+exceeded)\b/i;
var AGY_STREAM_IDLE_WINDOW_RE = /\bstream\s+idle\s+timeout\s*\(([^)]{1,24})\)/i;
function parseAgyRetryableError(message) {
  const attemptMatch = AGY_RETRY_ATTEMPT_RE.exec(message);
  const parsedAttempt = attemptMatch?.[1] ? Number.parseInt(attemptMatch[1], 10) : void 0;
  const attempt = parsedAttempt !== void 0 && Number.isFinite(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : void 0;
  const isStreamTimeout = AGY_STREAM_TIMEOUT_RE.test(message);
  const idleWindow = AGY_STREAM_IDLE_WINDOW_RE.exec(message)?.[1]?.trim() || void 0;
  const isTransient = isStreamTimeout || isTransientAgyError(message);
  return {
    isStreamTimeout,
    isTransient,
    ...attempt !== void 0 ? { attempt } : {},
    ...idleWindow ? { idleWindow } : {}
  };
}
function formatAgyRetryNotice(message, consecutiveTimeouts) {
  const parsed = parseAgyRetryableError(message);
  const safeConsecutive = Number.isFinite(consecutiveTimeouts) && consecutiveTimeouts > 0 ? Math.floor(consecutiveTimeouts) : 0;
  if (parsed.isStreamTimeout) {
    const count = Math.max(1, safeConsecutive, parsed.attempt ?? 0);
    const win = parsed.idleWindow;
    if (count >= 3) {
      return `⚠ Antigravity 已连续 ${count} 次首字响应超时（${win ? `单次等待 ${win}，` : ""}当前会话上下文可能已超载）— 建议停止后点击「压缩上下文并轻装重试」以恢复秒回`;
    }
    return `⚠ Antigravity 模型首字响应超时（第 ${count} 次重试${win ? `，单次等待 ${win}` : ""}）— 上下文较长或含高清图/视频时会变慢，正在自动重试…`;
  }
  const jitterAttempt = parsed.attempt ?? (safeConsecutive >= 2 ? safeConsecutive : void 0);
  return `⚠ Antigravity 接口暂时波动${jitterAttempt ? `（第 ${jitterAttempt} 次自动重试中）` : "（自动重试中）"}…`;
}
var AGY_QUOTA_BANNER_PREFIXES = ["⚠️", "⚠", "❌", "error:", "warning:"];
function isBannerWhitespace(text, idx) {
  const code = text.charCodeAt(idx);
  if (code === 32 || code >= 9 && code <= 13) return true;
  return code >= 160 && text[idx].trim() === "";
}
function stripAgyQuotaBannerPrefix(text) {
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    while (pos < len && isBannerWhitespace(text, pos)) pos++;
    let matched = false;
    for (const prefix of AGY_QUOTA_BANNER_PREFIXES) {
      const pLen = prefix.length;
      if (pos + pLen <= len) {
        if (text.startsWith(prefix, pos) || text.slice(pos, pos + pLen).toLowerCase() === prefix) {
          pos += pLen;
          matched = true;
          break;
        }
      }
    }
    if (!matched) break;
  }
  return text.slice(pos);
}
var STANDALONE_AGY_QUOTA_BODY_RE = /^(?:RESOURCE_EXHAUSTED(?:\s*\(code\s*\d+\))?:\s*)?(?:Individual quota reached|(?:5-hour|weekly|third-party)\s+(?:[^\s"][^\n"]*)?usage limit reached|quota exhausted)/i;
var QUOTA_TAIL_LINE_RE = /^(?:Resets in\s+\S|Please (?:try again|upgrade|wait)\b|Switch to another model\b|AGY_ERROR:|You can switch\b|Upgrade your\b)/i;
function detectStandaloneAgyQuotaBanner(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500) return void 0;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || lines.length > 3) return void 0;
  const headBody = stripAgyQuotaBannerPrefix(lines[0]);
  if (!STANDALONE_AGY_QUOTA_BODY_RE.test(headBody)) return void 0;
  for (let i = 1; i < lines.length; i++) {
    if (!QUOTA_TAIL_LINE_RE.test(lines[i])) return void 0;
  }
  return stripAgyQuotaBannerPrefix(lines.join(" ")).trim();
}
var STANDALONE_AGY_TIMEOUT_HEAD_RE = /^(?:agent\s+executor\s+error:|api\s+error(?:\s*\([^)\n]{1,40}\))?\s*:|api\s+error\s*\([^)\n]{1,40}\)\s+(?:request\s+failed:|stream\s+idle\s+timeout\b|context\s+deadline\s+exceeded\b)|request\s+failed:)/i;
var TIMEOUT_TAIL_LINE_RE = /^(?:request\s+failed:|stream\s+idle\s+timeout\b|context\s+deadline\s+exceeded\b|caused\s+by:|error:|AGY_ERROR:|Please\s+(?:try\s+again|retry|wait)\b)/i;
function detectStandaloneAgyTimeoutBanner(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return void 0;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || lines.length > 3) return void 0;
  const headBody = stripAgyQuotaBannerPrefix(lines[0]);
  if (!STANDALONE_AGY_TIMEOUT_HEAD_RE.test(headBody)) return void 0;
  for (let i = 1; i < lines.length; i++) {
    if (!TIMEOUT_TAIL_LINE_RE.test(lines[i])) return void 0;
  }
  const normalized = stripAgyQuotaBannerPrefix(lines.join(" ")).trim();
  if (!AGY_STREAM_TIMEOUT_RE.test(normalized)) return void 0;
  return normalized;
}
var AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX = "AGY_MODEL_CATALOG_UNAVAILABLE:";
var STANDALONE_AGY_CATALOG_HEAD_RE = /^(?:failed\s+to\s+construct\s+executor:\s*unknown\s+model\s+key\b|unknown\s+model\s+key\s+MODEL_[A-Z0-9_]+\b|agent\s+executor\s+error:[^\n]{0,120}\bunknown\s+model\s+key\b|failed\s+to\s+get\s+model\s+config:)/i;
var CATALOG_TAIL_LINE_RE = /^(?:unknown\s+model\s+key\b|model\s+not\s+found\b|failed\s+to\s+get\s+load\s+code\s+assist\s+response\b|caused\s+by:|error:|AGY_ERROR:)/i;
function detectStandaloneAgyModelCatalogBanner(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500) return void 0;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || lines.length > 3) return void 0;
  const headBody = stripAgyQuotaBannerPrefix(lines[0]);
  if (!STANDALONE_AGY_CATALOG_HEAD_RE.test(headBody)) return void 0;
  for (let i = 1; i < lines.length; i++) {
    if (!CATALOG_TAIL_LINE_RE.test(lines[i])) return void 0;
  }
  return stripAgyQuotaBannerPrefix(lines.join(" ")).trim();
}
var STREAM_PREAMBLE = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.";
var STREAM_OPEN_TAG = "<SYSTEM_MESSAGE>";
var STREAM_CLOSE_TAG = "</SYSTEM_MESSAGE>";
var STREAM_MSG_HEADER = "[Message";
var STREAM_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
function isPrefixOf(candidate, target) {
  return target.startsWith(candidate);
}
var HallucinatedSystemMessageFilter = class {
  fenceChar = null;
  fenceLen = 0;
  atLineStart = true;
  lineBuf = "";
  roleBuf = "";
  openTagBuf = "";
  suppressing = false;
  suppressTail = "";
  push(chunk) {
    if (!chunk) return "";
    const text = chunk.replace(/\r\n?/g, "\n");
    let out = "";
    let idx = 0;
    while (idx < text.length) {
      if (this.suppressing) {
        this.suppressTail += text.slice(idx);
        const closeIdx = this.suppressTail.indexOf(STREAM_CLOSE_TAG);
        if (closeIdx < 0) {
          if (this.suppressTail.length > 32) {
            this.suppressTail = this.suppressTail.slice(-32);
          }
          return out;
        }
        let remainder = this.suppressTail.slice(closeIdx + STREAM_CLOSE_TAG.length);
        remainder = remainder.replace(/^[ \t]*\n/, "");
        this.suppressing = false;
        this.suppressTail = "";
        this.atLineStart = true;
        if (remainder) out += this.push(remainder);
        return out;
      }
      if (!this.atLineStart) {
        const nl = text.indexOf("\n", idx);
        if (nl < 0) {
          out += text.slice(idx);
          return out;
        }
        out += text.slice(idx, nl + 1);
        this.atLineStart = true;
        idx = nl + 1;
        continue;
      }
      if (this.fenceChar) {
        const nl = text.indexOf("\n", idx);
        const piece = nl < 0 ? text.slice(idx) : text.slice(idx, nl + 1);
        this.lineBuf += piece;
        idx = nl < 0 ? text.length : nl + 1;
        const trimmedStart = this.lineBuf.replace(/^[ \t]{0,3}/, "");
        const fencePrefixOk = trimmedStart === "" || trimmedStart[0] === this.fenceChar;
        if (!fencePrefixOk) {
          out += this.lineBuf;
          this.lineBuf = "";
          this.atLineStart = piece.endsWith("\n");
        } else if (this.lineBuf.endsWith("\n")) {
          const lineNoNl = this.lineBuf.slice(0, -1);
          const closeRe = this.fenceChar === "`" ? new RegExp(`^[ \\t]{0,3}\`{${this.fenceLen},}[ \\t]*$`) : new RegExp(`^[ \\t]{0,3}~{${this.fenceLen},}[ \\t]*$`);
          if (closeRe.test(lineNoNl)) {
            this.fenceChar = null;
            this.fenceLen = 0;
          }
          out += this.lineBuf;
          this.lineBuf = "";
          this.atLineStart = true;
        }
        continue;
      }
      const ch = text[idx];
      idx++;
      this.lineBuf += ch;
      if (ch === "\n") {
        out += this.commitCompleteLine();
        continue;
      }
      const trimmed = this.lineBuf.replace(/^[ \t]+/, "");
      const confirmedLeak = this.checkConfirmedLeakPrefix(trimmed);
      if (confirmedLeak) {
        this.enterSuppress(this.lineBuf);
        continue;
      }
      if (!this.couldBecomeSpecialLine(trimmed)) {
        out += this.drainPending();
        this.atLineStart = false;
      }
    }
    return out;
  }
  /** Flushes any harmless buffered text at the end of a turn (never flushes suppressed leak text). */
  flush() {
    if (this.suppressing) return "";
    return this.drainPending();
  }
  /** Resets turn-scoped suppression state when a new prompt or wakeup turn begins. */
  reset() {
    this.fenceChar = null;
    this.fenceLen = 0;
    this.atLineStart = true;
    this.lineBuf = "";
    this.roleBuf = "";
    this.openTagBuf = "";
    this.suppressing = false;
    this.suppressTail = "";
  }
  drainPending() {
    const combined = this.roleBuf + this.openTagBuf + this.lineBuf;
    this.roleBuf = "";
    this.openTagBuf = "";
    this.lineBuf = "";
    return combined;
  }
  enterSuppress(seed) {
    this.roleBuf = "";
    this.openTagBuf = "";
    this.lineBuf = "";
    this.suppressing = true;
    this.suppressTail = seed;
    const closeIdx = this.suppressTail.indexOf(STREAM_CLOSE_TAG);
    if (closeIdx >= 0) {
      this.suppressTail = this.suppressTail.slice(closeIdx);
    } else if (this.suppressTail.length > 32) {
      this.suppressTail = this.suppressTail.slice(-32);
    }
  }
  checkConfirmedLeakPrefix(trimmed) {
    if (this.openTagBuf) {
      return /^\[Message(?:\s|\])/.test(trimmed);
    }
    const afterRole = trimmed.replace(/^(?:user|model)[ \t]+/, "");
    if (afterRole.startsWith(STREAM_PREAMBLE)) return true;
    if (/^<SYSTEM_MESSAGE>[ \t]*\[Message(?:\s|\])/.test(trimmed)) return true;
    return false;
  }
  couldBecomeSpecialLine(trimmed) {
    if (this.openTagBuf) {
      return isPrefixOf(trimmed, `${STREAM_MSG_HEADER} `) || isPrefixOf(trimmed, `${STREAM_MSG_HEADER}]`);
    }
    if (!trimmed) return true;
    if (!this.roleBuf && (/^`{1,3}/.test(trimmed) || /^~{1,3}/.test(trimmed)) && this.lineBuf.length - trimmed.length <= 3) {
      return true;
    }
    if (!this.roleBuf && (isPrefixOf(trimmed, "user") || isPrefixOf(trimmed, "model"))) {
      return true;
    }
    if (!this.roleBuf) {
      const afterRole = /^(?:user|model)[ \t]+(.*)$/.exec(trimmed);
      if (afterRole) {
        const rest = afterRole[1];
        return !rest || isPrefixOf(rest, STREAM_PREAMBLE);
      }
    }
    if (isPrefixOf(trimmed, STREAM_PREAMBLE)) return true;
    if (isPrefixOf(trimmed, STREAM_OPEN_TAG)) return true;
    if (trimmed.startsWith(STREAM_OPEN_TAG)) {
      const rest = trimmed.slice(STREAM_OPEN_TAG.length).replace(/^[ \t]+/, "");
      return !rest || isPrefixOf(rest, `${STREAM_MSG_HEADER} `) || isPrefixOf(rest, `${STREAM_MSG_HEADER}]`);
    }
    return false;
  }
  commitCompleteLine() {
    const rawLine = this.lineBuf;
    const noNl = rawLine.slice(0, -1);
    const trimmed = noNl.trim();
    this.lineBuf = "";
    this.atLineStart = true;
    if (this.openTagBuf) {
      if (/^\[Message(?:\s|\]|$)/.test(trimmed)) {
        this.enterSuppress(rawLine);
        return "";
      }
      const flushed2 = this.roleBuf + this.openTagBuf + rawLine;
      this.roleBuf = "";
      this.openTagBuf = "";
      return flushed2;
    }
    if (this.checkConfirmedLeakPrefix(trimmed)) {
      this.enterSuppress(rawLine);
      return "";
    }
    if (trimmed === STREAM_OPEN_TAG) {
      this.openTagBuf = rawLine;
      return "";
    }
    if (!this.roleBuf && (trimmed === "user" || trimmed === "model")) {
      this.roleBuf = rawLine;
      return "";
    }
    if (!this.roleBuf) {
      const fenceMatch = STREAM_FENCE_OPEN_RE.exec(noNl);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        this.fenceChar = marker[0];
        this.fenceLen = marker.length;
        return rawLine;
      }
    }
    const flushed = this.roleBuf + rawLine;
    this.roleBuf = "";
    return flushed;
  }
};
function resolveAgyHome(env = process.env, platform = process.platform) {
  if (platform === "win32") return env.USERPROFILE || env.HOME || homedir();
  const home2 = env.HOME || env.USERPROFILE || homedir();
  if (platform === "darwin" && home2.includes("/Library/Containers/")) {
    const [outer] = home2.split("/Library/Containers/");
    if (outer) return outer;
  }
  return home2;
}
var JsonlTailer = class {
  constructor(path, startAtEnd) {
    this.path = path;
    this.startAtEnd = startAtEnd;
  }
  path;
  startAtEnd;
  offset = 0;
  remainder = "";
  initialized = false;
  decoder = new StringDecoder("utf8");
  snapshotEof() {
    if (this.initialized) return;
    if (existsSync(this.path)) {
      try {
        this.offset = this.startAtEnd ? statSync2(this.path).size : 0;
        this.initialized = true;
      } catch (err2) {
        logDaemonDiagIfUnexpected("agy-acp.tailer.initStat", err2, { path: this.path });
      }
    } else if (!this.startAtEnd) {
      this.offset = 0;
      this.initialized = true;
    }
  }
  poll(maxBytes = 512 * 1024) {
    if (!existsSync(this.path)) return [];
    let size = 0;
    try {
      size = statSync2(this.path).size;
    } catch {
      return [];
    }
    if (!this.initialized) {
      this.offset = this.startAtEnd ? size : 0;
      this.initialized = true;
      if (this.startAtEnd) return [];
    }
    if (size < this.offset) {
      this.offset = 0;
      this.remainder = "";
      this.decoder = new StringDecoder("utf8");
    }
    if (size <= this.offset) return [];
    const toRead = Math.min(size - this.offset, maxBytes);
    let fd;
    let chunk = "";
    try {
      fd = openSync(this.path, "r");
      const buf = Buffer.alloc(toRead);
      const n = readSync(fd, buf, 0, toRead, this.offset);
      if (n <= 0) return [];
      this.offset += n;
      chunk = this.decoder.write(buf.subarray(0, n));
    } catch {
      return [];
    } finally {
      if (fd !== void 0) {
        try {
          closeSync(fd);
        } catch (closeErr) {
          logDaemonDiagIfUnexpected("agy-acp.tailer.closeFd", closeErr);
        }
      }
    }
    const lines = (this.remainder + chunk).split("\n");
    this.remainder = lines.pop() ?? "";
    const rows = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t);
        if (isObj(parsed)) rows.push(parsed);
      } catch (err2) {
        logDaemonDiagIfUnexpected("agy-acp.tailer.parseLine", err2, void 0, { ignoreSyntaxError: true });
      }
    }
    return rows;
  }
};
var AGY_BYPASS_PERMISSION_MODES = /* @__PURE__ */ new Set([
  "full",
  "bypass",
  "bypasspermissions",
  "dangerously_skip",
  "dangerously-skip",
  "dangerously-skip-permissions",
  "yolo"
]);
function shouldSkipAgyPermissions(permission) {
  const norm = (permission ?? "").trim().toLowerCase();
  if (!norm) return false;
  return AGY_BYPASS_PERMISSION_MODES.has(norm);
}
function buildAgyAcpFlags(opts = {}) {
  const safeAppDataDir2 = opts.appDataDir && /^[\w.-]+$/.test(opts.appDataDir) ? opts.appDataDir : "antigravity-cli";
  return [
    "acp",
    "--stdio",
    ...shouldSkipAgyPermissions(opts.permission) ? ["--dangerously-skip-permissions"] : [],
    ...safeAppDataDir2 !== "antigravity-cli" ? ["--app-data-dir", safeAppDataDir2] : []
  ];
}

// packages/daemon/src/agy-acp-runner/ask-question-bridge.ts
var AskQuestionBridge = class {
  constructor(emit2) {
    this.emit = emit2;
  }
  emit;
  openQuestions = [];
  askToolCallIds = /* @__PURE__ */ new Set();
  suppressFallback = false;
  get hasOpen() {
    return this.openQuestions.length > 0;
  }
  get shouldSuppressFallbackText() {
    return this.suppressFallback && this.openQuestions.length > 0;
  }
  clearFallbackSuppression() {
    this.suppressFallback = false;
  }
  handleToolUpdate(toolCallId, status, toolArgs) {
    const items = parseAskQuestionArgs(toolArgs);
    if ((status === "pending" || status === "in_progress") && items.length > 0 && !this.askToolCallIds.has(toolCallId)) {
      this.askToolCallIds.add(toolCallId);
      this.suppressFallback = true;
      const batch = {
        toolCallId,
        items,
        questionIds: items.map((_, i) => `agy_q_${toolCallId}:${i}`),
        answers: items.map(() => void 0)
      };
      items.forEach((q, i) => {
        const qid = batch.questionIds[i];
        this.openQuestions.push({ id: qid, batch, index: i });
        this.emit({
          kind: "question",
          id: qid,
          tool: "ask_question",
          question: q.question,
          options: q.options,
          is_multi_select: q.isMultiSelect,
          status: "waiting"
        });
      });
    } else if (status === "completed") {
      this.suppressFallback = false;
    }
  }
  tryAnswer(qid, text) {
    const qIdx = this.openQuestions.findIndex((q) => qid ? q.id === qid : true);
    if (qIdx < 0) return { handled: false };
    const [entry] = this.openQuestions.splice(qIdx, 1);
    if (!entry) return { handled: false };
    entry.batch.answers[entry.index] = text;
    this.emit({ kind: "question", id: entry.id, status: "answered", answer: clip(text, 200) });
    if (entry.batch.answers.every((a) => a !== void 0)) {
      const reply = formatAskQuestionAnswers(
        entry.batch.items,
        entry.batch.answers.map((a) => a ?? "")
      );
      return { handled: true, reply };
    }
    return { handled: true };
  }
};

// packages/daemon/src/agy-acp-runner/background-tracker.ts
import { existsSync as existsSync2, statSync as statSync3 } from "node:fs";
import { join } from "node:path";
var BackgroundTaskTracker = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  inProgressTools = /* @__PURE__ */ new Map();
  emittedTools = /* @__PURE__ */ new Set();
  completedTools = /* @__PURE__ */ new Set();
  activeBgTasks = /* @__PURE__ */ new Map();
  taskLogSizes = /* @__PURE__ */ new Map();
  pendingTimerConditions = [];
  resetPendingTimerConditions() {
    this.pendingTimerConditions.length = 0;
  }
  queueTimerCondition(raw) {
    this.pendingTimerConditions.push(normalizeTimerCondition(raw));
  }
  hasPendingTimer(now = Date.now()) {
    for (const bg2 of this.activeBgTasks.values()) {
      if (!bg2.isDaemon && bg2.timerDue !== void 0 && now < bg2.timerDue + this.deps.timerWakeGraceMs) {
        return true;
      }
    }
    return false;
  }
  hasOpenNonDaemon() {
    for (const bg2 of this.activeBgTasks.values()) {
      if (!bg2.isDaemon) return true;
    }
    for (const tool of this.inProgressTools.values()) {
      if (!tool.isDaemon) return true;
    }
    return false;
  }
  hasAnyDaemonRunning() {
    for (const bg2 of this.activeBgTasks.values()) if (bg2.isDaemon) return true;
    for (const tool of this.inProgressTools.values()) if (tool.isDaemon) return true;
    return false;
  }
  activeSnapshots() {
    const tasks = [];
    for (const [, bg2] of this.activeBgTasks) {
      if (bg2.isDaemon) continue;
      tasks.push({ id: bg2.shortId, description: bg2.description || `后台任务 ${bg2.shortId}` });
    }
    for (const tool of this.inProgressTools.values()) {
      if (tool.isDaemon || !tool.backgrounded || tool.taskId) continue;
      tasks.push({ id: tool.id, description: tool.detail || tool.name });
    }
    return tasks;
  }
  summaryNames(subagentNames) {
    const names = [];
    for (const bg2 of this.activeBgTasks.values()) names.push(bg2.shortId);
    for (const subName of subagentNames) names.push(subName);
    for (const tool of this.inProgressTools.values()) if (!tool.taskId) names.push(tool.detail || tool.name);
    return names.join(", ") || "background";
  }
  removeByTarget(target) {
    if (!target) return false;
    let removed = false;
    for (const [fullId, bg2] of [...this.activeBgTasks]) {
      if (sameBackgroundTask(fullId, target)) {
        this.activeBgTasks.delete(fullId);
        if (bg2.toolCallId) {
          const open = this.inProgressTools.get(bg2.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg2.toolCallId);
            this.completedTools.add(bg2.toolCallId);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: "done",
              output: "后台任务已终止。"
            });
          }
        }
        removed = true;
      }
    }
    if (removed) this.deps.onSnapshotChange();
    return removed;
  }
  promoteOpenToolsToBackground() {
    let changed = false;
    for (const tool of this.inProgressTools.values()) {
      if (tool.backgrounded) continue;
      if (!isAsyncToolName(tool.name)) continue;
      tool.backgrounded = true;
      changed = true;
      this.deps.emit({
        kind: "tool",
        id: tool.id,
        name: tool.name,
        detail: tool.detail,
        status: "background",
        output: tool.isDaemon ? "已作为后台常驻进程启动（IsDaemon）。" : "已转入后台持续运行，完成后将自动通知智能体继续。"
      });
    }
    if (changed) {
      this.deps.onLeaveWakeup();
      this.deps.onSnapshotChange();
    }
    return changed;
  }
  attachBackgroundTask(bg2, content, createdAt, explicitTool) {
    if (this.activeBgTasks.has(bg2.fullId)) return;
    let matchedTool = explicitTool;
    if (!matchedTool) {
      for (const t of this.inProgressTools.values()) {
        if (!t.taskId && isAsyncToolName(t.name)) {
          matchedTool = t;
          break;
        }
      }
    }
    const secs = timerSeconds(content);
    const due = secs !== void 0 ? (Number.isFinite(createdAt) ? createdAt : Date.now()) + secs * 1e3 : void 0;
    const isTimer = Boolean(bg2.description && /^Timer:/i.test(bg2.description)) || secs !== void 0;
    const pendingCond = isTimer ? this.pendingTimerConditions.shift() : void 0;
    const timerCondition = matchedTool?.timerCondition ?? pendingCond;
    this.activeBgTasks.set(bg2.fullId, {
      shortId: bg2.shortId,
      description: bg2.description || matchedTool?.detail || bg2.shortId,
      toolCallId: matchedTool?.id,
      isDaemon: matchedTool?.isDaemon,
      timerDue: due,
      ...timerCondition ? { timerCondition } : {}
    });
    if (matchedTool) {
      matchedTool.backgrounded = true;
      matchedTool.taskId = bg2.fullId;
      this.deps.emit({
        kind: "tool",
        id: matchedTool.id,
        name: matchedTool.name,
        detail: matchedTool.detail,
        status: "background",
        output: matchedTool.isDaemon ? `已作为后台常驻进程启动（${bg2.shortId}）。
${cleanToolOutput(content)}` : `已转入后台持续运行（${bg2.shortId}），完成后将自动通知智能体继续。
${cleanToolOutput(content)}`
      });
    }
    if (!matchedTool?.isDaemon) this.deps.onLeaveWakeup();
    this.deps.onActivity();
    this.deps.onSnapshotChange();
  }
  /**
   * Records a non-terminal tool update. Returns `false` if the tool is already backgrounded
   * so the caller preserves its background state without reverting to `"running"`.
   */
  trackRunningTool(toolCallId, name, detail, isDaemon, timerCondition) {
    const existing = this.inProgressTools.get(toolCallId);
    if (existing?.backgrounded) return false;
    if (!existing) {
      this.inProgressTools.set(toolCallId, {
        id: toolCallId,
        name,
        detail,
        isDaemon,
        ...timerCondition ? { timerCondition } : {},
        backgrounded: false,
        startedAt: Date.now()
      });
    } else if (timerCondition && !existing.timerCondition) {
      existing.timerCondition = timerCondition;
    }
    if (!this.emittedTools.has(toolCallId)) {
      this.emittedTools.add(toolCallId);
      this.deps.emit({ kind: "tool", id: toolCallId, name, detail, status: "running" });
    }
    return true;
  }
  /**
   * Guard for async tools that report `status="completed"` immediately upon returning a
   * background task ID (without an end marker): keeps them tracked as live background tasks.
   */
  tryAttachImmediateBgLaunch(toolCallId, name, detail, isDaemon, rawText, timerCondition) {
    let open = this.inProgressTools.get(toolCallId);
    const effectiveName = open?.name || name;
    if (!isAsyncToolName(effectiveName)) return false;
    const bgStart = parseBackgroundStart(rawText);
    if (!bgStart) return false;
    if (!open) {
      open = {
        id: toolCallId,
        name: effectiveName,
        detail,
        isDaemon,
        ...timerCondition ? { timerCondition } : {},
        backgrounded: false,
        startedAt: Date.now()
      };
      this.inProgressTools.set(toolCallId, open);
    } else if (timerCondition && !open.timerCondition) {
      open.timerCondition = timerCondition;
    }
    this.attachBackgroundTask(bgStart, rawText, Date.now(), open);
    return true;
  }
  completeTool(toolCallId, name, detail, status, rawText) {
    const prev = this.inProgressTools.get(toolCallId);
    const wasBackgrounded = Boolean(prev?.backgrounded);
    const wasDaemon = Boolean(prev?.isDaemon);
    let removedNonDaemonBg = false;
    this.inProgressTools.delete(toolCallId);
    this.completedTools.add(toolCallId);
    for (const [fullId, bg2] of [...this.activeBgTasks]) {
      if (bg2.toolCallId === toolCallId) {
        if (!bg2.isDaemon) removedNonDaemonBg = true;
        this.activeBgTasks.delete(fullId);
      }
    }
    const cleanedOutput = rawText ? cleanToolOutput(rawText) : "";
    const finalStatus = status === "completed" && !isFailedToolOutput(rawText) ? "done" : "failed";
    this.deps.emit({
      kind: "tool",
      id: toolCallId,
      name: prev?.name || name,
      detail: prev?.detail || detail,
      status: finalStatus,
      ...cleanedOutput ? { output: cleanedOutput } : {}
    });
    return { wasBackgrounded, wasDaemon, removedNonDaemonBg };
  }
  completeFromSystemMessage(content, msgIsCancel, system = true) {
    let asyncFinished = false;
    let endedCount = 0;
    let cancelledCount = 0;
    const sender = system ? extractSystemMessageSender(content) : void 0;
    if (system && sender?.toLowerCase() === "system" && AGY_SERVER_RESTART_NOTICE.test(content)) {
      let changed = false;
      for (const [fullId, bg2] of [...this.activeBgTasks]) {
        this.activeBgTasks.delete(fullId);
        changed = true;
        if (!bg2.isDaemon) {
          asyncFinished = true;
          endedCount++;
          cancelledCount++;
        }
        if (bg2.toolCallId) {
          const open = this.inProgressTools.get(bg2.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg2.toolCallId);
            this.completedTools.add(bg2.toolCallId);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: "failed",
              output: cleanToolOutput(content)
            });
          }
        }
      }
      for (const [tid, open] of [...this.inProgressTools]) {
        if (!open.backgrounded) continue;
        this.inProgressTools.delete(tid);
        this.completedTools.add(tid);
        changed = true;
        if (!open.isDaemon) {
          asyncFinished = true;
          endedCount++;
          cancelledCount++;
        }
        this.deps.emit({
          kind: "tool",
          id: open.id,
          name: open.name,
          detail: open.detail,
          status: "failed",
          output: cleanToolOutput(content)
        });
      }
      this.pendingTimerConditions.length = 0;
      if (changed) this.deps.onSnapshotChange();
      return { asyncFinished, endedCount, cancelledCount, serverRestart: true };
    }
    for (const [fullId, bg2] of [...this.activeBgTasks]) {
      const result = backgroundEnd(content, fullId, system);
      if (result) {
        this.activeBgTasks.delete(fullId);
        if (!bg2.isDaemon) {
          asyncFinished = true;
          endedCount++;
          if (msgIsCancel) cancelledCount++;
        }
        if (bg2.toolCallId) {
          const open = this.inProgressTools.get(bg2.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg2.toolCallId);
            this.completedTools.add(bg2.toolCallId);
            const failed = result === "failed" || isFailedToolOutput(content);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: failed ? "failed" : "done",
              output: cleanToolOutput(content)
            });
          }
        }
        this.deps.onSnapshotChange();
      }
    }
    if (system && sender && sender.toLowerCase() !== "system") {
      let timerCancelled = false;
      for (const [fullId, bg2] of [...this.activeBgTasks]) {
        if (!matchesTimerCondition(bg2.timerCondition, sender, fullId)) continue;
        this.activeBgTasks.delete(fullId);
        timerCancelled = true;
        if (bg2.toolCallId) {
          const open = this.inProgressTools.get(bg2.toolCallId);
          if (open) {
            this.inProgressTools.delete(bg2.toolCallId);
            this.completedTools.add(bg2.toolCallId);
            this.deps.emit({
              kind: "tool",
              id: open.id,
              name: open.name,
              detail: open.detail,
              status: "done",
              output: "定时器因收到匹配消息已提前取消。"
            });
          }
        }
      }
      if (timerCancelled) this.deps.onSnapshotChange();
    }
    return { asyncFinished, endedCount, cancelledCount };
  }
  pollLogs(sessionId2) {
    if (!sessionId2 || this.activeBgTasks.size === 0) return;
    const tasksDir = join(this.deps.cliBrainRoot, sessionId2, ".system_generated", "tasks");
    if (!existsSync2(tasksDir)) return;
    for (const bg2 of this.activeBgTasks.values()) {
      const p = join(tasksDir, `${bg2.shortId}.log`);
      try {
        const sz = statSync3(p).size;
        const prev = this.taskLogSizes.get(bg2.shortId);
        if (prev !== void 0 && sz > prev) {
          this.deps.onActivity();
        }
        this.taskLogSizes.set(bg2.shortId, sz);
      } catch (err2) {
        logDaemonDiagIfUnexpected("agy-acp.bgTracker.statLog", err2, { shortId: bg2.shortId });
      }
    }
  }
};

// packages/daemon/src/agy-acp-runner/rpc-client.ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// packages/daemon/src/acp-runner/protocol.ts
import { existsSync as existsSync3, readFileSync } from "node:fs";
import { win32 } from "node:path";
var isObj2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var str2 = (v) => typeof v === "string" ? v : "";
var clip2 = (s, n) => s.length > n ? `${s.slice(0, n)}…` : s;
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
  const title = str2(tc.title);
  const loc = Array.isArray(tc.locations) && isObj2(tc.locations[0]) ? str2(tc.locations[0].path) : "";
  const raw = isObj2(tc.rawInput) ? tc.rawInput : {};
  const cmd = str2(raw.command) || (Array.isArray(raw.command) ? raw.command.join(" ") : "");
  return clip2(title || cmd || loc || str2(tc.kind) || "tool", 300);
}
var WINDOWS_CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/;
var WINDOWS_CMD_META_RE = /[&|<>^%!()"]/;
var WINDOWS_BATCH_PATH_FORBIDDEN_RE = /[\u0000-\u001f\u007f"&|<>^%!]/;
function resolveWindowsBatchTargetSync(cmdPath, options = {}) {
  const exists = options.exists ?? existsSync3;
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
  } catch (err2) {
    logDaemonDiagIfUnexpected("acp-runner.unwrapWindowsCmd", err2, { path: cmdPath });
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
function buildAcpSpawnSpec(cmd, args2, platform = process.platform, options = {}) {
  if (!cmd || cmd.includes("\0") || /[\r\n]/.test(cmd)) {
    throw new Error("Refusing invalid executable path containing control or newline characters");
  }
  for (const a of args2) {
    if (a.includes("\0")) {
      throw new Error("Refusing command argument containing NUL byte");
    }
  }
  const isWinBatch = platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  if (!isWinBatch) {
    return { command: cmd, args: [...args2], shell: false };
  }
  const unwrapped = resolveWindowsBatchTargetSync(cmd, options);
  if (unwrapped) {
    return {
      command: unwrapped.command,
      args: [...unwrapped.prefixArgs, ...args2],
      shell: false
    };
  }
  if (WINDOWS_BATCH_PATH_FORBIDDEN_RE.test(cmd)) {
    throw new Error("Refusing Windows batch path containing unsafe shell metacharacters or control characters");
  }
  const quotedCmd = `"${cmd.replace(/(\\+)$/, "$1$1")}"`;
  const quotedArgs = args2.map(quoteWindowsCmdArg);
  const inner = quotedArgs.length ? `${quotedCmd} ${quotedArgs.join(" ")}` : quotedCmd;
  const comSpec = options.comSpec ?? process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";
  return {
    command: comSpec,
    args: ["/d", "/s", "/c", `"${inner}"`],
    shell: false,
    windowsVerbatimArguments: true
  };
}

// packages/daemon/src/process-tree.ts
import { execFile } from "node:child_process";
var pendingKills = /* @__PURE__ */ new Set();
function getUnixDescendantPids(rootPid, execImpl = execFile) {
  if (!rootPid || rootPid <= 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    execImpl("pgrep", ["-P", String(rootPid)], { timeout: 2e3 }, (err2, stdout) => {
      if (err2 || !stdout || !String(stdout).trim()) {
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
      (err2, stdout) => {
        if (signal?.aborted) return resolve([]);
        const text = String(stdout || "");
        if (!err2 && text.includes("ParentProcessId")) {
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
        if (err2?.code === "ENOENT") {
          wmicUnavailable = true;
        }
        queryPowerShell(resolve);
      }
    );
  });
}
function execAsync(execImpl, file, args2, opts) {
  return new Promise((resolve) => {
    try {
      execImpl(file, args2, opts, () => resolve());
    } catch {
      resolve();
    }
  });
}
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err2) {
    return err2?.code === "EPERM";
  }
}
function isGroupAlive(pgid) {
  if (process.platform === "win32" || !Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err2) {
    return err2?.code === "EPERM";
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
          } catch (err2) {
            logDaemonDiagIfUnexpected("process-tree.winFallbackKill", err2);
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
        } catch (err2) {
          logDaemonDiagIfUnexpected("process-tree.killDescendant", err2, { pid: d, sig });
        }
      }
      if (!exited() && typeof proc === "object" && proc?.exitCode === null && proc?.signalCode === null) {
        try {
          proc.kill(sig);
        } catch (err2) {
          logDaemonDiagIfUnexpected("process-tree.killProc", err2, { sig });
        }
      }
      try {
        process.kill(-pid, sig);
      } catch (err2) {
        logDaemonDiagIfUnexpected("process-tree.killGroup", err2, { pid, sig }, { extraExpectedCodes: ["EPERM"] });
      }
      if (exited()) return;
      try {
        process.kill(pid, sig);
      } catch (err2) {
        logDaemonDiagIfUnexpected("process-tree.killPid", err2, { pid, sig });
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

// packages/daemon/src/agy-acp-runner/rpc-client.ts
function filterAgyStderr(text) {
  const kept = text.split(/\r?\n/).filter((l) => !/root agent idle;\s*waiting/i.test(l)).join("\n");
  if (!kept.trim()) return "";
  return kept.endsWith("\n") ? kept : `${kept}
`;
}
var AcpStdioClient = class {
  constructor(handlers) {
    this.handlers = handlers;
  }
  handlers;
  server;
  nextRpcId = 1;
  pendingRpc = /* @__PURE__ */ new Map();
  get child() {
    return this.server;
  }
  spawn(opts) {
    const spec = buildAcpSpawnSpec(opts.bin, opts.flags);
    const proc = spawn(spec.command, spec.args, {
      cwd: opts.cwd || void 0,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      detached: process.platform !== "win32",
      windowsHide: true
    });
    this.server = proc;
    proc.stdin.on("error", () => {
    });
    proc.on("error", (e) => this.handlers.onError(e));
    proc.on("exit", (code, signal) => this.handlers.onExit(code, signal));
    proc.stderr.on("data", (chunk) => {
      const kept = filterAgyStderr(chunk.toString("utf8"));
      if (kept) this.handlers.onStderr(kept);
    });
    createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
      this.handleStdoutLine(line);
    });
  }
  handleStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isObj(msg)) return;
    if (msg.id != null && typeof msg.method === "string") {
      this.handlers.onServerRequest(msg);
      return;
    }
    if (msg.id != null && typeof msg.id === "number" && this.pendingRpc.has(msg.id)) {
      const waiter = this.pendingRpc.get(msg.id);
      this.pendingRpc.delete(msg.id);
      if (isObj(msg.error)) {
        const em = str(msg.error.message) || JSON.stringify(msg.error);
        waiter.reject(new Error(em));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") {
      this.handlers.onNotification(msg);
    }
  }
  safeWriteStdin(line) {
    const stdin = this.server?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) return false;
    try {
      stdin.write(line);
      return true;
    } catch {
      return false;
    }
  }
  request(method, params, timeoutMs = 0) {
    const id = this.nextRpcId++;
    const payload = params === void 0 ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
    if (!this.safeWriteStdin(`${JSON.stringify(payload)}
`)) {
      return Promise.reject(new Error(`Antigravity ACP stdin closed before sending ${method}`));
    }
    return new Promise((resolve, reject) => {
      let timer;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pendingRpc.delete(id)) return;
          reject(new Error(`Antigravity ACP "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }
      this.pendingRpc.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(isObj(v) ? v : {});
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
        timer
      });
    });
  }
  notify(method, params) {
    const payload = params === void 0 ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.safeWriteStdin(`${JSON.stringify(payload)}
`);
  }
  respond(id, result) {
    this.safeWriteStdin(`${JSON.stringify({ jsonrpc: "2.0", id, result })}
`);
  }
  respondError(id, code, message) {
    this.safeWriteStdin(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}
`);
  }
  /**
   * Gracefully closes the child subprocess and kills the entire process tree via `process-tree.ts`
   * so detached grandchildren (shells, subagents, `.cmd` shims) are never orphaned.
   */
  shutdown(onDone) {
    let exited = false;
    let killing = false;
    let graceTimer;
    const done = () => {
      if (exited) return;
      exited = true;
      if (graceTimer) clearTimeout(graceTimer);
      onDone();
    };
    const proc = this.server;
    if (!proc) {
      done();
      return;
    }
    try {
      proc.stdin.end();
    } catch (err2) {
      logDaemonDiagIfUnexpected("agy-acp.rpc.endStdin", err2);
    }
    const sweepTree = (force) => {
      if (killing) return;
      killing = true;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = void 0;
      }
      const alive = proc.exitCode === null && proc.signalCode === null;
      const target = alive ? proc : proc.pid;
      if (!target) {
        done();
        return;
      }
      const killOpts = {
        ...force ? { force: true } : { graceMs: 150 },
        ...alive ? {} : { groupOnly: true }
      };
      void killProcessTree(target, killOpts).finally(done);
    };
    if (proc.exitCode !== null || proc.signalCode !== null) {
      sweepTree(true);
      return;
    }
    proc.once("exit", () => sweepTree(true));
    graceTimer = setTimeout(() => sweepTree(false), 150);
    graceTimer.unref?.();
  }
};
var PermissionBridge = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  pendingPerms = /* @__PURE__ */ new Map();
  permAllowedKinds = /* @__PURE__ */ new Set();
  get pendingCount() {
    return this.pendingPerms.size;
  }
  handlePermissionRequest(rpcId, params) {
    const opts = Array.isArray(params.options) ? params.options.filter(isObj) : [];
    const options = opts.map((o) => ({
      optionId: str(o.optionId),
      name: str(o.name),
      kind: str(o.kind)
    }));
    const tc = isObj(params.toolCall) ? params.toolCall : {};
    const kind = str(tc.kind) || "other";
    const mode = this.deps.permissionMode;
    const effectivePerm = shouldSkipAgyPermissions(mode) ? "full" : mode === "supervised" || mode === "auto_edits" || mode === "auto" ? mode : "auto";
    const auto = this.permAllowedKinds.has(kind) ? autoPermissionOption(options, kind, "full") : autoPermissionOption(options, kind, effectivePerm);
    if (auto || !options.length) {
      const allow = opts.find((o) => str(o.kind).startsWith("allow")) ?? opts[0];
      this.deps.respond(rpcId, {
        outcome: { outcome: "selected", optionId: auto ?? (str(allow?.optionId) || "allow") }
      });
      return;
    }
    const qid = `agy-perm-${String(rpcId)}`;
    this.pendingPerms.set(qid, { rpcId, options, kind });
    this.deps.emit({
      kind: "question",
      id: qid,
      tool: kind,
      header: "需要你批准",
      question: `Antigravity 想要：${toolDetail(tc)}`,
      options: [
        { label: "允许" },
        { label: `本次都允许 ${kind}`, description: "这次运行里同类操作不再询问" },
        { label: "拒绝" }
      ],
      is_multi_select: false,
      approval: true,
      status: "waiting"
    });
  }
  answerPermission(qid, text) {
    const key = qid && this.pendingPerms.has(qid) ? qid : !qid && this.pendingPerms.size ? [...this.pendingPerms.keys()][0] : "";
    const w = key ? this.pendingPerms.get(key) : void 0;
    if (!w) return false;
    this.pendingPerms.delete(key);
    const choice = chosenPermissionOption(w.options, text);
    if (choice?.allowAll) this.permAllowedKinds.add(w.kind);
    this.deps.respond(w.rpcId, {
      outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" }
    });
    this.deps.emit({ kind: "question", id: key, status: "answered", answer: clip(text, 200) });
    return true;
  }
};

// packages/daemon/src/agy-acp-runner/session-setup.ts
var SESSION_MISSING_RE = /\b(?:session|conversation|trajectory)\b.*\b(?:not found|does not exist|missing|unknown)\b|\bno (?:such )?(?:session|conversation)\b/i;
function buildAcpSessionParams(cwd, systemAppend, isResume) {
  const cleanAppend = (systemAppend || "").trim();
  const meta = !isResume && cleanAppend ? { _meta: { antigravity: { systemPrompt: { append: cleanAppend } } } } : {};
  return {
    cwd,
    mcpServers: [],
    ...meta
  };
}
function extractResumedTurnDelta(systemAppend) {
  const clean = (systemAppend || "").trim();
  if (!clean) return "";
  const liveHeader = "【当前会话实时纠偏";
  const idx = clean.indexOf(liveHeader);
  if (idx === -1) return "";
  const tail = clean.slice(idx);
  const stopIdx = tail.search(/\n\n(?:【(?:高频顽固红线|用户历史|目标设备|目标项目|回复约束)|心领神会行动要求：|\[架构心智指引\])/);
  return (stopIdx > 0 ? tail.slice(0, stopIdx) : tail).trim();
}
async function openAcpSession(opts) {
  const { request, conversation, baseParams, startupTimeoutMs, setReplayingHistory } = opts;
  if (!conversation) {
    const sessionRes = await request("session/new", baseParams, startupTimeoutMs);
    return { sessionRes };
  }
  try {
    const sessionRes = await request("session/resume", { sessionId: conversation, ...baseParams }, startupTimeoutMs);
    return { sessionRes };
  } catch (resumeErr) {
    const msg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
    const sessionMissing = SESSION_MISSING_RE.test(msg);
    if (/session\/load/i.test(msg) && !sessionMissing) {
      try {
        setReplayingHistory(true);
        const sessionRes = await request("session/load", { sessionId: conversation, ...baseParams }, startupTimeoutMs);
        return { sessionRes };
      } catch (loadErr) {
        setReplayingHistory(false);
        const lm = loadErr instanceof Error ? loadErr.message : String(loadErr);
        const loadMissing = SESSION_MISSING_RE.test(lm);
        return {
          error: loadMissing ? `Error: failed to resume conversation ${conversation}: session not found (${lm})` : `Error: Antigravity ACP startup error on session/load (${conversation}): ${lm}`
        };
      } finally {
        setReplayingHistory(false);
      }
    }
    return {
      error: sessionMissing ? `Error: failed to resume conversation ${conversation}: session not found (${msg})` : `Error: Antigravity ACP startup error on session/resume (${conversation}): ${msg}`
    };
  }
}
async function configureAcpModel(opts) {
  const { request, sessionId: sessionId2, sessionRes, requestedModel, requestedEffort, startupTimeoutMs } = opts;
  const modelsObj = isObj(sessionRes.models) ? sessionRes.models : {};
  const availableModels = (Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : []).filter(isObj).map((m) => ({ modelId: str(m.modelId), name: str(m.name) || void 0 })).filter((m) => Boolean(m.modelId));
  const configOptions = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions.filter(isObj) : [];
  const cfgModel = str(configOptions.find((c) => c.id === "model")?.currentValue);
  const cfgLevel = str(configOptions.find((c) => c.id === "thought_level")?.currentValue);
  let activeModel2 = str(modelsObj.currentModelId) || (cfgModel && cfgLevel ? `${cfgModel}-${cfgLevel}` : cfgModel);
  const resolved = resolveAcpModel(requestedModel, requestedEffort, availableModels);
  if (resolved.invalidError) {
    return { error: resolved.invalidError };
  }
  if (resolved.modelId) {
    try {
      await request("session/set_model", { sessionId: sessionId2, modelId: resolved.modelId }, startupTimeoutMs);
      activeModel2 = resolved.modelId;
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (/unknown model|not recognized|invalid model/i.test(m)) {
        if (availableModels.length === 0) {
          return {
            error: `${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} Antigravity 启动时未能从云端加载可用模型目录（availableModels=0，多为网络或代理短暂抖动），无法设置模型 ${requestedModel}（${m}）`
          };
        }
        return { error: `invalid model selection (--model "${requestedModel}"): ${m}` };
      }
      return { error: `Error setting model ${resolved.modelId}: ${m}` };
    }
  }
  if (resolved.applyEffortSeparately) {
    const eff = normalizeAcpEffort(requestedEffort);
    if (eff) {
      await request(
        "session/set_config_option",
        { sessionId: sessionId2, configId: "thought_level", value: eff },
        Math.min(startupTimeoutMs, 15e3)
      ).catch(() => {
      });
    }
  }
  return { activeModel: activeModel2 };
}

// packages/daemon/src/agy-acp-runner/subagent-tracker.ts
import { join as join2 } from "node:path";
var SubagentTracker = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  activeSubagents = /* @__PURE__ */ new Map();
  pendingSubagentMeta = [];
  get size() {
    return this.activeSubagents.size;
  }
  has(subCid) {
    return this.activeSubagents.has(subCid);
  }
  queuePendingMeta(meta) {
    this.pendingSubagentMeta.push(meta);
  }
  registerFromTranscript(subCid, logPath) {
    if (subCid === this.deps.parentId?.()) return;
    const queuedMeta = !this.activeSubagents.has(subCid) ? this.pendingSubagentMeta.shift() : void 0;
    this.registerSubagent(subCid, { ...queuedMeta, logPath });
  }
  registerSubagent(subCid, meta) {
    if (subCid === this.deps.parentId?.()) return;
    const existing = this.activeSubagents.get(subCid);
    if (existing) {
      const fallbackPrefix = `子智能体 ${subCid.slice(0, 8)}`;
      const betterName = meta.name || meta.role;
      if (betterName && existing.name === fallbackPrefix) {
        existing.name = clip(betterName, 80);
        if (meta.role) existing.role = clip(meta.role, 60);
        if (meta.detail) existing.detail = clip(meta.detail, 200);
        this.deps.emit({
          kind: "subagent",
          id: existing.id,
          name: existing.name,
          ...existing.role ? { role: existing.role } : {},
          agent_type: "subagent",
          ...existing.detail ? { detail: existing.detail } : {},
          status: "running"
        });
        this.deps.onSnapshotChange?.();
      }
      return;
    }
    const logPath = meta.logPath || join2(this.deps.cliBrainRoot, subCid, ".system_generated", "logs", "transcript.jsonl");
    const name = clip(meta.name || meta.role || `子智能体 ${subCid.slice(0, 8)}`, 80);
    const sub = {
      id: subCid,
      name,
      role: meta.role ? clip(meta.role, 60) : void 0,
      detail: meta.detail ? clip(meta.detail, 200) : void 0,
      tailer: new JsonlTailer(logPath, false),
      stepTools: /* @__PURE__ */ new Map(),
      pendingTools: [],
      stepSeq: 0
    };
    this.activeSubagents.set(subCid, sub);
    this.deps.onRegistered?.();
    this.deps.emit({
      kind: "subagent",
      id: sub.id,
      name: sub.name,
      ...sub.role ? { role: sub.role } : {},
      agent_type: "subagent",
      ...sub.detail ? { detail: sub.detail } : {},
      status: "running"
    });
    this.deps.onSnapshotChange?.();
  }
  closeSubagent(subCid, status, output) {
    const sub = this.activeSubagents.get(subCid);
    if (!sub) return;
    for (const tid of sub.pendingTools) {
      this.deps.emit({
        kind: "tool",
        id: tid,
        status: status === "failed" ? "failed" : "done",
        subagent_id: sub.id,
        subagent_name: sub.name
      });
    }
    sub.pendingTools.length = 0;
    this.activeSubagents.delete(subCid);
    this.deps.emit({
      kind: "subagent",
      id: sub.id,
      status,
      ...output ? { output: cleanToolOutput(output) } : {}
    });
    this.deps.onSnapshotChange?.();
  }
  killAll() {
    for (const sid of [...this.activeSubagents.keys()]) {
      this.closeSubagent(sid, "done");
    }
  }
  killByIds(ids) {
    for (const rawSid of ids) {
      this.closeSubagent(str(rawSid), "done");
    }
  }
  completeFromSystemMessage(content) {
    const message = subagentMessage(content);
    if (!message) return 0;
    const sub = this.activeSubagents.get(message.sender);
    if (!sub) return 0;
    const status = message.status ?? sub.finalStep;
    if (!status) {
      sub.reply = content;
      return 0;
    }
    this.closeSubagent(sub.id, status, content);
    return 1;
  }
  pollSubagents() {
    let activity = false;
    for (const sub of this.activeSubagents.values()) {
      const steps = sub.tailer.poll();
      for (const step of steps) {
        activity = true;
        sub.finalStep = childFinalStep(step);
        const stype = str(step.type).toUpperCase();
        const sstatus = str(step.status).toUpperCase();
        const scontent = str(step.content);
        const stepIdx = typeof step.step_index === "number" ? step.step_index : -1;
        if (str(step.source).toUpperCase() === "MODEL" && stype === "PLANNER_RESPONSE") {
          const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
          for (const rawCall of calls) {
            if (!isObj(rawCall)) continue;
            const name = str(rawCall.name) || "tool";
            const tcArgs = unwrapTranscriptArgs(rawCall.args);
            const tid = `agy_sub_${sub.id.slice(0, 8)}_${++sub.stepSeq}`;
            sub.pendingTools.push(tid);
            this.deps.emit({
              kind: "tool",
              id: tid,
              name,
              detail: acpToolDetail(name, tcArgs),
              status: "running",
              subagent_id: sub.id,
              subagent_name: sub.name
            });
          }
        } else if (stype === "GENERIC" && (sstatus === "DONE" || sstatus === "ERROR" || sstatus === "FAILED")) {
          let tid = stepIdx >= 0 ? sub.stepTools.get(stepIdx) : void 0;
          if (!tid && sub.pendingTools.length > 0) {
            tid = sub.pendingTools.shift();
            if (tid && stepIdx >= 0) sub.stepTools.set(stepIdx, tid);
          }
          if (tid) {
            this.deps.emit({
              kind: "tool",
              id: tid,
              status: sstatus === "ERROR" || sstatus === "FAILED" ? "failed" : "done",
              ...scontent.trim() ? { output: cleanToolOutput(scontent) } : {},
              subagent_id: sub.id,
              subagent_name: sub.name
            });
          }
        }
      }
      if (sub.reply && sub.finalStep) {
        this.closeSubagent(sub.id, sub.finalStep, sub.reply);
        this.deps.onDeferredEnd?.();
      }
    }
    if (activity) this.deps.onActivity?.();
    return activity;
  }
  activeSnapshots() {
    const tasks = [];
    for (const sub of this.activeSubagents.values()) {
      tasks.push({ id: sub.id, description: `子智能体 · ${sub.name}` });
    }
    return tasks;
  }
  summaryNames() {
    const names = [];
    for (const sub of this.activeSubagents.values()) {
      names.push(sub.name || sub.id.slice(0, 8));
    }
    return names;
  }
};

// packages/daemon/src/agy-acp-runner/main.ts
var argv = process.argv.slice(2);
var args = {
  agy: process.env.MEMENTO_AGY_BIN || "agy",
  appDataDir: process.env.MEMENTO_AGY_APP_DATA_DIR || "antigravity-cli",
  cwd: "",
  conversation: "",
  model: "",
  effort: "",
  timeout: 0,
  systemAppend: process.env.MEMENTO_AGY_SYSTEM_APPEND || "",
  permission: "full",
  prompt: ""
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--agy") args.agy = argv[++i] ?? args.agy;
  else if (a === "--app-data-dir" || a === "--app_data_dir") args.appDataDir = argv[++i] ?? args.appDataDir;
  else if (a === "-C" || a === "--cwd") args.cwd = argv[++i] ?? "";
  else if (a === "--conversation" || a === "--resume") args.conversation = argv[++i] ?? "";
  else if (a === "--model") args.model = argv[++i] ?? "";
  else if (a === "--effort") args.effort = argv[++i] ?? "";
  else if (a === "--timeout") args.timeout = Number(argv[++i] ?? 0) || 0;
  else if (a === "--system-append") args.systemAppend = argv[++i] ?? "";
  else if (a === "--permission") args.permission = (argv[++i] ?? "").trim();
  else if (a === "--") {
    args.prompt = argv.slice(i + 1).join(" ");
    break;
  } else {
    args.prompt = args.prompt ? `${args.prompt} ${a}` : a;
  }
}
var lastStdoutEmitAt = Date.now();
var emit = (event) => {
  lastStdoutEmitAt = Date.now();
  process.stdout.write(`${JSON.stringify({ type: "memento_event", event })}
`);
};
var err = (msg) => process.stderr.write(msg);
var home = resolveAgyHome();
var safeAppDataDir = /^[\w.-]+$/.test(args.appDataDir) ? args.appDataDir : "antigravity-cli";
var cliDataDir = join3(home, ".gemini", safeAppDataDir);
var cliBrainRoot = join3(cliDataDir, "brain");
var cliSummariesDb = join3(cliDataDir, "conversation_summaries.db");
var NO_WAKEUP_IDLE_MS = Number(process.env.MEMENTO_AGY_NO_WAKEUP_MS) || 5e3;
var CANCEL_NO_WAKEUP_IDLE_MS = Number(process.env.MEMENTO_AGY_CANCEL_NO_WAKEUP_MS) || 2e3;
var POST_RUNNING_TEXT_IDLE_MS = Number(process.env.MEMENTO_AGY_POST_RUNNING_TEXT_IDLE_MS) || 1500;
var POST_RUNNING_IDLE_MS = Number(process.env.MEMENTO_AGY_POST_RUNNING_IDLE_MS) || 2500;
var CONFIRMED_DB_SETTLE_MS = 150;
var CONFIRMED_NODB_SETTLE_MS = 500;
var POLL_INTERVAL_MS = 200;
var DB_READ_CACHE_MS = 380;
var STARTUP_RPC_TIMEOUT_MS = Number(process.env.MEMENTO_AGY_STARTUP_TIMEOUT_MS) || 6e4;
var FALLBACK_WAKEUP_QUIET_MS = Number(process.env.MEMENTO_AGY_WAKEUP_FALLBACK_MS) || 12e4;
var KEEPALIVE_INTERVAL_MS = Number(process.env.MEMENTO_AGY_KEEPALIVE_MS) || 3e4;
var TIMER_WAKE_GRACE_MS = 12e4;
var exiting = false;
var finished = false;
var sessionId = "";
var activeModel = "";
var replayingHistory = false;
var startedAt = Date.now();
var pollTimer;
var timeoutTimer;
var lastTimeoutArmedAt = 0;
var inFlightPrompts = 0;
var turns = 0;
var totalInputTokens = 0;
var totalCachedReadTokens = 0;
var totalOutputTokens = 0;
var hasEmittedText = false;
var textEndsWithNewline = true;
var currentTurnText = "";
var streamTextFilter = new HallucinatedSystemMessageFilter();
var awaitingWakeup = false;
var wakeupStartedAt = 0;
var wakeupActivityAt = 0;
var wakeupStreamActivityAt = 0;
var wakeupConfirmedAt = 0;
var wakeupSeenRunning = false;
var wakeupDoneConfirmed = false;
var wakeupEmittedText = false;
var wakeupTriggerWasCancel = false;
var wakeupIdleSince = 0;
var wakeupStepIndex = -1;
var wakeupError = "";
var maxParentStepIndex = -1;
var pendingWakeupAfterStep = -1;
var pendingWakeupWasCancel = false;
var dbStateReader = new AgyConversationStateReader(
  cliSummariesDb,
  DB_READ_CACHE_MS,
  (dbPath, cid, cache) => readAgyConversationState(dbPath, cid, cache)
);
var lastDbState = null;
var parentTailer;
var seenParentStepKeys = /* @__PURE__ */ new Set();
var seenErrorSteps = /* @__PURE__ */ new Set();
var seenErrorFallbackKeys = /* @__PURE__ */ new Set();
var consecutiveStreamTimeouts = 0;
var consecutiveTransientJitters = 0;
var earlyInputs = [];
var rpc = new AcpStdioClient({
  onServerRequest: (msg) => onServerRequest(msg),
  onNotification: (msg) => onNotification(msg),
  onStderr: (text) => err(text),
  onError: (e) => fail(`Antigravity ACP failed to start: ${e.message}`),
  onExit: (code) => {
    if (!finished && !exiting) fail(`Antigravity ACP exited (${code ?? "signal"}) before the turn finished`);
  }
});
var permissions = new PermissionBridge({
  permissionMode: args.permission,
  respond: (id, result) => rpc.respond(id, result),
  emit
});
var askQuestions = new AskQuestionBridge(emit);
var subagents = new SubagentTracker({
  parentId: () => sessionId,
  onDeferredEnd: () => {
    if (!inFlightPrompts && !hasOpenNonDaemonAsync()) enterWakeup();
  },
  cliBrainRoot,
  emit,
  onSnapshotChange: () => emitBackgroundSnapshot(),
  onActivity: () => markActivity(),
  onRegistered: () => {
    leaveWakeupForAsync();
    markActivity();
  }
});
var bg = new BackgroundTaskTracker({
  cliBrainRoot,
  timerWakeGraceMs: TIMER_WAKE_GRACE_MS,
  emit,
  onSnapshotChange: () => emitBackgroundSnapshot(),
  onLeaveWakeup: () => leaveWakeupForAsync(),
  onActivity: () => markActivity()
});
var acpFlags = buildAgyAcpFlags({ permission: args.permission, appDataDir: safeAppDataDir });
var agyEnv = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
rpc.spawn({ bin: args.agy, flags: acpFlags, cwd: args.cwd || void 0, env: agyEnv });
function cleanupTimers() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = void 0;
  }
  if (timeoutTimer) {
    clearTimeout(timeoutTimer);
    timeoutTimer = void 0;
  }
}
function shutdown(code) {
  if (exiting) return;
  exiting = true;
  cleanupTimers();
  dbStateReader.close();
  rpc.shutdown(() => process.exit(code));
}
function fail(message, code = 1) {
  emit({ kind: "error", message: clip(message, 2e3) });
  err(`${message}
`);
  shutdown(code);
}
function emitFilteredText(raw, isWakeupChunk = false) {
  if (!raw) return;
  if (currentTurnText.length < 1024) {
    currentTurnText += raw.slice(0, 1024 - currentTurnText.length);
  }
  let chunk = raw;
  if (hasEmittedText && !textEndsWithNewline && isWakeupChunk && !wakeupEmittedText && !chunk.startsWith("\n")) {
    chunk = `

${chunk}`;
  }
  hasEmittedText = true;
  textEndsWithNewline = chunk.endsWith("\n");
  consecutiveStreamTimeouts = 0;
  consecutiveTransientJitters = 0;
  emit({ kind: "text_delta", text: chunk });
  if (isWakeupChunk) {
    wakeupSeenRunning = true;
    wakeupEmittedText = true;
    wakeupIdleSince = 0;
  }
}
function flushStreamFilter(resetAfter = false) {
  const tail = streamTextFilter.flush();
  if (tail) emitFilteredText(tail, awaitingWakeup);
  if (resetAfter) streamTextFilter.reset();
}
function readDbState(force = false) {
  if (!sessionId) return null;
  lastDbState = dbStateReader.read(sessionId, force);
  return lastDbState;
}
function armActivityTimeout(force = false) {
  if (args.timeout <= 0 || finished || exiting) return;
  const now = Date.now();
  if (!force && timeoutTimer && now - lastTimeoutArmedAt < 5e3) return;
  lastTimeoutArmedAt = now;
  if (timeoutTimer) clearTimeout(timeoutTimer);
  timeoutTimer = setTimeout(() => {
    if (finished || exiting) return;
    if (askQuestions.hasOpen || bg.hasPendingTimer()) {
      armActivityTimeout(true);
      return;
    }
    if (hasOpenNonDaemonAsync()) {
      emitBackgroundSnapshot();
      armActivityTimeout(true);
      return;
    }
    void cancelAndExit(124, `
[Agent timeout: 任务执行已达到静默安全上限（${args.timeout}s）]
`);
  }, args.timeout * 1e3);
  timeoutTimer.unref();
}
function isCancelOutput(text) {
  return /\bTimer cancelled\b|\bwas cancel(?:l)?ed\b|\bStatus:\s*CANCEL(?:L)?ED\b/i.test(text);
}
function markActivity(isStreamEvent = false) {
  const now = Date.now();
  armActivityTimeout(false);
  if (awaitingWakeup) {
    wakeupActivityAt = now;
    if (isStreamEvent) wakeupStreamActivityAt = now;
    wakeupIdleSince = 0;
  }
}
function enterWakeup(triggerStepIdx, wasCancel = false) {
  flushStreamFilter(true);
  currentTurnText = "";
  const now = Date.now();
  awaitingWakeup = true;
  wakeupStartedAt = now;
  wakeupActivityAt = now;
  wakeupStreamActivityAt = now;
  wakeupConfirmedAt = 0;
  wakeupSeenRunning = false;
  wakeupDoneConfirmed = false;
  wakeupEmittedText = false;
  wakeupTriggerWasCancel = wasCancel;
  wakeupIdleSince = 0;
  wakeupError = "";
  const floor = triggerStepIdx !== void 0 && triggerStepIdx >= 0 ? triggerStepIdx : maxParentStepIndex;
  if (floor > wakeupStepIndex) wakeupStepIndex = floor;
  armActivityTimeout(false);
}
function leaveWakeupForAsync() {
  awaitingWakeup = false;
  wakeupConfirmedAt = 0;
  wakeupSeenRunning = false;
  wakeupDoneConfirmed = false;
  wakeupEmittedText = false;
  wakeupTriggerWasCancel = false;
  wakeupIdleSince = 0;
  wakeupError = "";
}
function maybeEmitKeepalive() {
  if (finished || exiting) return;
  if (Date.now() - lastStdoutEmitAt < KEEPALIVE_INTERVAL_MS) return;
  const hasWork = hasOpenNonDaemonAsync() || askQuestions.hasOpen || awaitingWakeup && (wakeupSeenRunning || isCascadeRunning(lastDbState) || Boolean(lastDbState?.notFullyIdle));
  if (!hasWork) return;
  emit({ kind: "keepalive" });
}
function emitBackgroundSnapshot() {
  emit({ kind: "background", tasks: [...bg.activeSnapshots(), ...subagents.activeSnapshots()] });
}
function hasOpenNonDaemonAsync() {
  return bg.hasOpenNonDaemon() || subagents.size > 0;
}
function backgroundSummaryNames() {
  return bg.summaryNames(subagents.summaryNames());
}
function emitUsage() {
  const duration_ms = Math.max(0, Date.now() - startedAt);
  const usage = { kind: "usage", duration_ms };
  if (totalInputTokens > 0) usage.input_tokens = totalInputTokens;
  if (totalCachedReadTokens > 0) usage.cache_read_tokens = totalCachedReadTokens;
  if (totalOutputTokens > 0) usage.output_tokens = totalOutputTokens;
  if (turns > 0) usage.turns = turns;
  emit(usage);
}
function finishCleanly(stillRunning = false) {
  if (finished || exiting) return;
  flushStreamFilter(true);
  finished = true;
  emitUsage();
  if (stillRunning || bg.hasAnyDaemonRunning()) {
    err(`
[STATUS_STILL_RUNNING: tasks=${backgroundSummaryNames()}]
`);
  }
  shutdown(0);
}
function pollParentTranscript() {
  if (!parentTailer) return;
  const steps = parentTailer.poll();
  for (const step of steps) {
    const idx = typeof step.step_index === "number" ? step.step_index : -1;
    const statusRaw = str(step.status).toUpperCase();
    const key = `${idx}:${statusRaw}`;
    if (idx >= 0 && seenParentStepKeys.has(key)) continue;
    const createdAt = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
    if (Number.isFinite(createdAt) && createdAt < startedAt - 2e3) {
      if (idx >= 0) seenParentStepKeys.add(key);
      continue;
    }
    if (idx >= 0) {
      seenParentStepKeys.add(key);
      if (idx > maxParentStepIndex) maxParentStepIndex = idx;
    }
    const type = str(step.type).toUpperCase();
    const source = str(step.source).toUpperCase();
    const content = str(step.content);
    const isFinalPlanner = type === "PLANNER_RESPONSE" && source === "MODEL" && statusRaw === "DONE" && (!Array.isArray(step.tool_calls) || step.tool_calls.filter(isObj).length === 0);
    if (!isFinalPlanner) markActivity();
    if (type === "GENERIC" && statusRaw === "RUNNING" && content.startsWith("Created At:")) {
      const startedBg = parseBackgroundStart(content);
      if (startedBg) bg.attachBackgroundTask(startedBg, content, createdAt);
    } else if (type === "GENERIC" && (statusRaw === "DONE" || statusRaw === "RUNNING")) {
      const launched = isSubagentLaunch(content, subagents.pendingSubagentMeta.length > 0) ? parseSubagentLaunch(content) : null;
      if (launched) subagents.registerFromTranscript(launched.conversationId, launched.logPath);
    }
    if ((type === "SYSTEM_MESSAGE" || type === "GENERIC" && statusRaw !== "RUNNING") && content) {
      const msgIsCancel = isCancelOutput(content);
      const bgRes = bg.completeFromSystemMessage(content, msgIsCancel, type === "SYSTEM_MESSAGE");
      let subEnded = 0;
      if (bgRes.serverRestart) {
        subEnded = subagents.size;
        if (subEnded > 0) subagents.killAll();
      } else if (type === "SYSTEM_MESSAGE") {
        subEnded = subagents.completeFromSystemMessage(content);
      }
      const asyncFinished = bgRes.asyncFinished || subEnded > 0;
      const endedCount = bgRes.endedCount + subEnded;
      const cancelledCount = bgRes.cancelledCount + (msgIsCancel || bgRes.serverRestart ? subEnded : 0);
      if (asyncFinished) {
        const allCancelled = endedCount > 0 && cancelledCount === endedCount;
        if (idx >= 0) {
          pendingWakeupAfterStep = Math.max(pendingWakeupAfterStep, idx);
          pendingWakeupWasCancel = allCancelled;
        }
        if (inFlightPrompts === 0 && !hasOpenNonDaemonAsync()) {
          enterWakeup(idx, allCancelled);
        }
      } else if (type === "SYSTEM_MESSAGE" && awaitingWakeup && idx >= 0 && /\bsender=/.test(content)) {
        if (idx > wakeupStepIndex) wakeupStepIndex = idx;
        if (msgIsCancel) wakeupTriggerWasCancel = true;
        wakeupDoneConfirmed = false;
        wakeupConfirmedAt = 0;
        wakeupIdleSince = 0;
      }
    } else if (type === "ERROR_MESSAGE") {
      const errMsg = (isObj(step.error) ? str(step.error.message) || str(step.error.detail) : str(step.error)) || str(step.message) || content;
      if (errMsg) {
        const errFallbackKey = `${str(step.created_at)}|${errMsg}`;
        const alreadySeenError = idx >= 0 ? seenErrorSteps.has(idx) : seenErrorFallbackKeys.has(errFallbackKey);
        if (!alreadySeenError) {
          if (idx >= 0) seenErrorSteps.add(idx);
          else seenErrorFallbackKeys.add(errFallbackKey);
          const parsed = parseAgyRetryableError(errMsg);
          if (parsed.isStreamTimeout) {
            consecutiveStreamTimeouts = Math.max(consecutiveStreamTimeouts + 1, parsed.attempt ?? 0);
            const notice = formatAgyRetryNotice(errMsg, consecutiveStreamTimeouts);
            const retryAttempt = Math.max(1, consecutiveStreamTimeouts, parsed.attempt ?? 1);
            emit({ kind: "thinking", text: `${notice}
` });
            emit({
              kind: "error",
              message: notice,
              transient: true,
              retry_group: "reconnect",
              retry_attempt: retryAttempt
            });
            markActivity();
          } else if (parsed.isTransient) {
            consecutiveTransientJitters = Math.max(consecutiveTransientJitters + 1, parsed.attempt ?? 0);
            markActivity();
            if (consecutiveTransientJitters >= 2) {
              const notice = formatAgyRetryNotice(errMsg, consecutiveTransientJitters);
              emit({
                kind: "error",
                message: notice,
                transient: true,
                retry_group: "reconnect",
                retry_attempt: consecutiveTransientJitters
              });
            }
          }
        }
        if (!isTransientAgyError(errMsg) && awaitingWakeup) {
          wakeupError = errMsg;
        }
      }
    } else if (type === "PLANNER_RESPONSE" && source === "MODEL" && statusRaw === "DONE") {
      consecutiveStreamTimeouts = 0;
      consecutiveTransientJitters = 0;
      bg.resetPendingTimerConditions();
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls.filter(isObj) : [];
      for (const rawCall of calls) {
        const cname = str(rawCall.name);
        const cargs = unwrapTranscriptArgs(rawCall.args);
        if (cname === "invoke_subagent") {
          subagents.queuePendingMeta({
            name: str(cargs.Role) || str(cargs.TypeName) || void 0,
            role: str(cargs.TypeName) || void 0,
            detail: str(cargs.Prompt) || void 0
          });
        } else if (cname === "schedule") {
          const isCron = Boolean(str(cargs.CronExpression).trim());
          const isDaemon = cargs.IsDaemon === true || str(cargs.IsDaemon).toLowerCase() === "true";
          if (!isCron && !isDaemon) bg.queueTimerCondition(cargs.TimerCondition);
        } else if (cname === "manage_task" && ["kill", "stop", "cancel"].includes(str(cargs.Action).toLowerCase())) {
          bg.removeByTarget(str(cargs.TaskId));
        } else if (cname === "manage_subagents") {
          const act = str(cargs.Action).toLowerCase();
          if (act === "kill_all") subagents.killAll();
          else if (act === "kill" && Array.isArray(cargs.ConversationIds)) subagents.killByIds(cargs.ConversationIds);
        }
      }
      if (calls.length > 0) {
        if (awaitingWakeup) {
          wakeupSeenRunning = true;
          wakeupDoneConfirmed = false;
          wakeupConfirmedAt = 0;
          wakeupIdleSince = 0;
        }
      } else {
        if (pendingWakeupAfterStep >= 0 && (idx < 0 || idx > pendingWakeupAfterStep)) {
          pendingWakeupAfterStep = -1;
          pendingWakeupWasCancel = false;
        }
        if (awaitingWakeup && !hasOpenNonDaemonAsync() && !askQuestions.hasOpen && inFlightPrompts === 0 && (idx < 0 || idx > wakeupStepIndex)) {
          wakeupSeenRunning = true;
          wakeupDoneConfirmed = true;
          if (!wakeupConfirmedAt) wakeupConfirmedAt = Date.now();
        }
      }
    }
  }
}
function evaluateWakeupCompletion() {
  if (finished || exiting) return;
  if (inFlightPrompts > 0 || askQuestions.hasOpen) return;
  if (hasOpenNonDaemonAsync()) return;
  if (!awaitingWakeup) return;
  const now = Date.now();
  const db = readDbState(wakeupDoneConfirmed);
  if (isCascadeRunning(db)) {
    wakeupSeenRunning = true;
    wakeupIdleSince = 0;
    markActivity();
    return;
  }
  if (db?.notFullyIdle) {
    wakeupIdleSince = 0;
    markActivity();
    return;
  }
  if (wakeupError && now - wakeupActivityAt >= 3e3) {
    fail(`Antigravity wakeup error: ${wakeupError}`, 1);
    return;
  }
  if (wakeupDoneConfirmed && (!db || isCascadeIdle(db))) {
    if (db && isCascadeIdle(db)) {
      const streamQuiet = now - wakeupStreamActivityAt >= CONFIRMED_DB_SETTLE_MS;
      const confirmQuiet = wakeupEmittedText || now - wakeupConfirmedAt >= CONFIRMED_DB_SETTLE_MS;
      if (streamQuiet && confirmQuiet) {
        finishCleanly(false);
      }
    } else if (now - Math.max(wakeupActivityAt, wakeupConfirmedAt) >= CONFIRMED_NODB_SETTLE_MS) {
      finishCleanly(false);
    }
    return;
  }
  if (db && isCascadeIdle(db)) {
    if (wakeupSeenRunning) {
      if (!wakeupIdleSince) wakeupIdleSince = now;
      const idleThreshold = wakeupEmittedText ? POST_RUNNING_TEXT_IDLE_MS : POST_RUNNING_IDLE_MS;
      const actThreshold = wakeupEmittedText ? POST_RUNNING_TEXT_IDLE_MS : 2e3;
      if (now - wakeupIdleSince >= idleThreshold && now - wakeupActivityAt >= actThreshold) {
        finishCleanly(false);
      }
    } else {
      const noWakeupMs = wakeupTriggerWasCancel ? CANCEL_NO_WAKEUP_IDLE_MS : NO_WAKEUP_IDLE_MS;
      if (now - wakeupStartedAt >= noWakeupMs && now - wakeupActivityAt >= noWakeupMs) {
        finishCleanly(false);
      }
    }
    return;
  }
  if (!db && now - wakeupActivityAt >= FALLBACK_WAKEUP_QUIET_MS) {
    finishCleanly(false);
  }
}
function onServerRequest(msg) {
  const method = str(msg.method);
  const p = isObj(msg.params) ? msg.params : {};
  if (method === "session/request_permission") {
    permissions.handlePermissionRequest(msg.id, p);
    return;
  }
  rpc.respondError(msg.id, -32601, `Unsupported method: ${method}`);
}
function handleToolUpdate(upd) {
  const toolCallId = str(upd.toolCallId) || `acp_tool_${Date.now()}`;
  const name = str(upd.name) || "tool";
  const toolArgs = isObj(upd.args) ? upd.args : isObj(upd.rawInput) ? upd.rawInput : {};
  const title = str(upd.title);
  const status = str(upd.status).toLowerCase();
  const detail = acpToolDetail(name, toolArgs, title);
  if (name === "ask_question") {
    askQuestions.handleToolUpdate(toolCallId, status, toolArgs);
    return;
  }
  const isTerminal = status === "completed" || status === "failed" || status === "cancelled" || status === "canceled";
  const isCron = name === "schedule" && Boolean(str(toolArgs.CronExpression).trim());
  const isDaemon = toolArgs.IsDaemon === true || toolArgs.isDaemon === true;
  const timerCondition = name === "schedule" && !isCron && !isDaemon ? normalizeTimerCondition(toolArgs.TimerCondition) : void 0;
  markActivity(true);
  if (!isTerminal) {
    if (!bg.trackRunningTool(toolCallId, name, detail, isDaemon, timerCondition)) return;
    if (awaitingWakeup) {
      wakeupSeenRunning = true;
      wakeupDoneConfirmed = false;
      wakeupIdleSince = 0;
    }
    return;
  }
  const rawText = extractAcpToolOutput(upd.rawOutput, upd.content);
  if (status === "completed" && rawText && !hasBackgroundEndMarker(rawText)) {
    if (bg.tryAttachImmediateBgLaunch(toolCallId, name, detail, isDaemon, rawText, timerCondition)) return;
  }
  const { wasBackgrounded, wasDaemon, removedNonDaemonBg } = bg.completeTool(toolCallId, name, detail, status, rawText);
  if (name === "manage_task" && ["kill", "stop", "cancel"].includes(str(toolArgs.Action).toLowerCase())) {
    bg.removeByTarget(str(toolArgs.TaskId));
  } else if (name === "manage_subagents") {
    const act = str(toolArgs.Action).toLowerCase();
    if (act === "kill_all") subagents.killAll();
    else if (act === "kill" && Array.isArray(toolArgs.ConversationIds)) subagents.killByIds(toolArgs.ConversationIds);
  }
  if (name === "invoke_subagent" && status === "completed") {
    const launched = parseSubagentLaunch(rawText);
    if (launched) {
      subagents.registerSubagent(launched.conversationId, {
        name: str(toolArgs.Role) || str(toolArgs.TypeName),
        role: str(toolArgs.TypeName) || void 0,
        detail: str(toolArgs.Prompt) || void 0,
        logPath: launched.logPath
      });
    } else {
      pollParentTranscript();
    }
  }
  if (wasBackgrounded || removedNonDaemonBg) {
    emitBackgroundSnapshot();
    if (inFlightPrompts === 0 && !wasDaemon && !hasOpenNonDaemonAsync()) {
      const wasCancel = status === "cancelled" || status === "canceled" || isCancelOutput(rawText);
      enterWakeup(void 0, wasCancel);
    }
  } else if (awaitingWakeup) {
    wakeupSeenRunning = true;
    wakeupDoneConfirmed = false;
    wakeupConfirmedAt = 0;
    wakeupIdleSince = 0;
  }
}
function onNotification(msg) {
  if (replayingHistory) return;
  if (str(msg.method) !== "session/update") return;
  const params = isObj(msg.params) ? msg.params : {};
  const upd = isObj(params.update) ? params.update : {};
  const kind = str(upd.sessionUpdate);
  switch (kind) {
    case "agent_thought_chunk": {
      const content = isObj(upd.content) ? upd.content : {};
      const text = str(content.text);
      if (text) {
        markActivity(true);
        emit({ kind: "thinking", text });
        if (awaitingWakeup) {
          wakeupSeenRunning = true;
          wakeupDoneConfirmed = false;
          wakeupConfirmedAt = 0;
          wakeupIdleSince = 0;
        }
      }
      break;
    }
    case "agent_message_chunk": {
      const content = isObj(upd.content) ? upd.content : {};
      const text = str(content.text);
      if (!text) break;
      if (askQuestions.shouldSuppressFallbackText) break;
      markActivity(true);
      bg.promoteOpenToolsToBackground();
      const cleaned = streamTextFilter.push(text);
      if (!cleaned) break;
      emitFilteredText(cleaned, awaitingWakeup);
      break;
    }
    case "tool_call":
    case "tool_call_update":
      handleToolUpdate(upd);
      break;
    case "usage_update": {
      markActivity();
      break;
    }
    default:
      break;
  }
}
function sendPrompt(text, isSteer = false, displayText) {
  const steerText = displayText || text;
  if (finished || exiting || !sessionId) {
    if (isSteer) emit({ kind: "steer", text: steerText, status: "late" });
    return;
  }
  flushStreamFilter(true);
  if (inFlightPrompts === 0) currentTurnText = "";
  if (hasEmittedText && !textEndsWithNewline) {
    emit({ kind: "text_delta", text: "\n\n" });
    textEndsWithNewline = true;
  }
  askQuestions.clearFallbackSuppression();
  leaveWakeupForAsync();
  markActivity();
  inFlightPrompts++;
  void rpc.request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text }]
  }).then((res) => {
    inFlightPrompts = Math.max(0, inFlightPrompts - 1);
    turns++;
    markActivity();
    const usage = isObj(res.usage) ? res.usage : void 0;
    if (usage) {
      if (typeof usage.inputTokens === "number") totalInputTokens += usage.inputTokens;
      if (typeof usage.cachedReadTokens === "number") totalCachedReadTokens += usage.cachedReadTokens;
      if (typeof usage.outputTokens === "number") totalOutputTokens += usage.outputTokens;
    }
    flushStreamFilter(false);
    const stopReason = str(res.stopReason).trim();
    const resErr = isObj(res.error) ? str(res.error.message) || JSON.stringify(res.error) : str(res.error) || str(res.message);
    const standaloneQuota = detectStandaloneAgyQuotaBanner(currentTurnText);
    const resQuota = resErr ? detectStandaloneAgyQuotaBanner(resErr) : void 0;
    const isQuotaStop = /quota|rate_?limit|resource_exhausted/i.test(stopReason) || Boolean(
      stopReason && !["end_turn", "max_tokens", "max_turn_requests", "cancelled", "canceled"].includes(stopReason.toLowerCase()) && resQuota
    );
    if (standaloneQuota || isQuotaStop) {
      const quotaMsg = standaloneQuota || resQuota || (resErr && !isTransientAgyError(resErr) ? resErr : "") || `Antigravity quota exhausted (stopReason=${stopReason})`;
      fail(quotaMsg, 1);
      return;
    }
    const standaloneTimeout = detectStandaloneAgyTimeoutBanner(currentTurnText) || (resErr ? detectStandaloneAgyTimeoutBanner(resErr) : void 0);
    if (standaloneTimeout) {
      fail(standaloneTimeout, 1);
      return;
    }
    const standaloneCatalogErr = detectStandaloneAgyModelCatalogBanner(currentTurnText) || (resErr ? detectStandaloneAgyModelCatalogBanner(resErr) : void 0);
    if (standaloneCatalogErr) {
      fail(`${AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX} ${standaloneCatalogErr}`, 1);
      return;
    }
    pollParentTranscript();
    subagents.pollSubagents();
    bg.promoteOpenToolsToBackground();
    if (inFlightPrompts > 0) return;
    if (askQuestions.hasOpen) return;
    if (hasOpenNonDaemonAsync()) {
      emitBackgroundSnapshot();
      return;
    }
    if (pendingWakeupAfterStep >= 0) {
      enterWakeup(pendingWakeupAfterStep, pendingWakeupWasCancel);
      return;
    }
    finishCleanly(false);
  }).catch((e) => {
    inFlightPrompts = Math.max(0, inFlightPrompts - 1);
    const message = e instanceof Error ? e.message : String(e);
    if (isSteer && !finished && !exiting) {
      err(`Antigravity ACP steer failed: ${message}
`);
      emit({ kind: "steer", text: steerText, status: "late" });
      return;
    }
    fail(message, 1);
  });
}
function handleUserInput(qid, text, displayText) {
  if (permissions.answerPermission(qid, text)) return;
  if (finished || exiting) {
    emit({ kind: "steer", text: displayText || text, status: "late" });
    return;
  }
  if (!sessionId) {
    earlyInputs.push({ qid, text, displayText });
    return;
  }
  const ans = askQuestions.tryAnswer(qid, text);
  if (ans.handled) {
    if (ans.reply !== void 0) sendPrompt(ans.reply, false);
    return;
  }
  sendPrompt(text, true, displayText);
}
createInterface2({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  let qid;
  let text = raw;
  let steerDisplayText;
  if (raw.startsWith("{")) {
    try {
      const m = JSON.parse(raw);
      if (isObj(m) && m.type === "memento_answer") {
        qid = str(m.question_id) || void 0;
        text = str(m.answer);
      } else if (isObj(m) && m.type === "memento_steer") {
        text = str(m.text);
        steerDisplayText = str(m.display_text) || void 0;
        if (!text.trim()) return;
      }
    } catch (diagErr) {
      logDaemonDiagIfUnexpected("agy-acp.main.parseStdin", diagErr, void 0, { ignoreSyntaxError: true });
    }
  }
  handleUserInput(qid, text, steerDisplayText);
});
async function cancelAndExit(code, note) {
  if (note) err(note);
  if (sessionId && !finished) {
    try {
      rpc.notify("session/cancel", { sessionId });
    } catch (diagErr) {
      logDaemonDiagIfUnexpected("agy-acp.main.sessionCancel", diagErr, { sessionId });
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  shutdown(code);
}
process.on("SIGINT", () => void cancelAndExit(130, "\n⏹️ [收到终止信号 (SIGINT)，已主动停止 Antigravity 任务]\n"));
process.on("SIGTERM", () => void cancelAndExit(130, "\n⏹️ [收到终止信号 (SIGTERM)，已主动停止 Antigravity 任务]\n"));
async function main() {
  if (!args.prompt) {
    fail("Error: no prompt given");
    return;
  }
  const rpcReq = (method, params, timeoutMs) => rpc.request(method, params, timeoutMs);
  await rpcReq(
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" }
    },
    STARTUP_RPC_TIMEOUT_MS
  );
  const isResume = Boolean(args.conversation);
  const baseParams = buildAcpSessionParams(args.cwd || process.cwd(), args.systemAppend, isResume);
  if (args.conversation) {
    const prePath = join3(cliBrainRoot, args.conversation, ".system_generated", "logs", "transcript.jsonl");
    parentTailer = new JsonlTailer(prePath, existsSync4(prePath));
    parentTailer.snapshotEof();
  }
  const opened = await openAcpSession({
    request: rpcReq,
    conversation: args.conversation,
    baseParams,
    startupTimeoutMs: STARTUP_RPC_TIMEOUT_MS,
    setReplayingHistory: (v) => {
      replayingHistory = v;
    }
  });
  if (opened.error || !opened.sessionRes) {
    fail(opened.error || "Error: Antigravity ACP failed to open session", 1);
    return;
  }
  sessionId = str(opened.sessionRes.sessionId) || args.conversation;
  if (!sessionId) {
    fail("Error: Antigravity ACP returned no sessionId", 1);
    return;
  }
  err(`session id: ${sessionId}
`);
  const expectedTranscriptPath = join3(cliBrainRoot, sessionId, ".system_generated", "logs", "transcript.jsonl");
  if (!parentTailer || parentTailer.path !== expectedTranscriptPath) {
    parentTailer = new JsonlTailer(expectedTranscriptPath, false);
  }
  const modelRes = await configureAcpModel({
    request: rpcReq,
    sessionId,
    sessionRes: opened.sessionRes,
    requestedModel: args.model,
    requestedEffort: args.effort,
    startupTimeoutMs: STARTUP_RPC_TIMEOUT_MS
  });
  if (modelRes.error) {
    fail(modelRes.error, 1);
    return;
  }
  activeModel = modelRes.activeModel ?? "";
  emit({ kind: "session", session_id: sessionId, ...activeModel ? { model: activeModel } : {} });
  pollTimer = setInterval(() => {
    if (finished || exiting) return;
    pollParentTranscript();
    subagents.pollSubagents();
    bg.pollLogs(sessionId);
    evaluateWakeupCompletion();
    maybeEmitKeepalive();
  }, POLL_INTERVAL_MS);
  pollTimer.unref();
  armActivityTimeout(true);
  const resumedDelta = isResume ? extractResumedTurnDelta(args.systemAppend) : "";
  const effectivePrompt = resumedDelta ? `${resumedDelta}

${args.prompt}` : args.prompt;
  sendPrompt(effectivePrompt, false);
  for (const early of earlyInputs.splice(0)) {
    handleUserInput(early.qid, early.text, early.displayText);
  }
}
main().catch((e) => fail(`Antigravity ACP error: ${e instanceof Error ? e.message : String(e)}`, 1));
