import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";

import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { ReadOnlySqliteCache, sqliteRows, sqliteStatFingerprint } from "../sqlite.js";

export type Json = Record<string, unknown>;

export const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
export const clip = (s: string, max: number): string => {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
};

export function clipOutput(text: string, head = 1200, tail = 600): string {
  const t = text.trim();
  if (t.length <= head + tail + 40) return t;
  const lines = t.slice(head, t.length - tail).split("\n").length - 1;
  return `${t.slice(0, head)}\n… 省略 ${t.length - head - tail} 字${lines > 0 ? `（${lines} 行）` : ""} …\n${t.slice(-tail)}`;
}

export function cleanToolOutput(content: string): string {
  return clipOutput(
    content
      .replace(/^(?:Created At|Completed At):[^\n]*\n/gm, "")
      .replace(/\s*If relevant, proactively run terminal commands to execute this code for the USER\. Don't ask for permission\./g, ""),
  );
}

const DETAIL_KEYS = [
  "CommandLine", "Command", "command", "cmd",
  "Path", "AbsolutePath", "TargetFile", "file_path", "path", "filePath", "File",
  "Query", "query", "Pattern", "pattern", "Url", "url",
  "Description", "description", "Prompt", "prompt", "Role", "toolSummary",
];

export function acpToolDetail(name: string, args: Json, fallbackTitle = ""): string {
  const first = (...keys: string[]): string => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number") return String(v);
    }
    return "";
  };
  const join2 = (x: string, y: string, sep = "  ") => [x, y].filter(Boolean).join(sep);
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
      d = join2(first("Query", "Pattern", "query", "pattern"), first("SearchPath", "SearchDirectory", "Path"));
      break;
    case "find_by_name":
      d = join2(first("Pattern", "pattern"), first("SearchDirectory", "SearchPath"));
      break;
    case "search_web":
      d = first("query", "Query");
      break;
    case "read_url_content":
    case "view_content_chunk":
      d = first("Url", "url", "DocumentId");
      break;
    case "manage_task":
      d = join2(first("Action"), first("TaskId"), " ");
      break;
    case "schedule": {
      const secs = first("DurationSeconds");
      d = join2(secs ? `${secs}s 后` : "", first("Prompt"), "：");
      break;
    }
    case "invoke_subagent":
      d = join2(first("Role", "TypeName"), first("Prompt"), "：");
      break;
    case "swarm":
      d = join2([first("action"), first("name")].filter(Boolean).join(" "), first("brief", "title"), "：");
      break;
    case "run_workflow":
      d = first("Description", "ScriptPath");
      break;
  }
  if (!d) d = first(...DETAIL_KEYS);
  if (!d && fallbackTitle && fallbackTitle !== `Run ${name}`) d = fallbackTitle;
  return Array.from(d.split("\n")[0]!.replace(/^["']+|["']+$/g, "")).slice(0, 200).join("");
}

export function extractAcpToolOutput(rawOutput: unknown, content?: unknown): string {
  const parts: string[] = [];
  if (typeof rawOutput === "string" && rawOutput.trim()) {
    parts.push(rawOutput.trim());
  } else if (isObj(rawOutput)) {
    const out = rawOutput.output ?? rawOutput.text ?? rawOutput.content ?? rawOutput.stdout;
    if (typeof out === "string" && out.trim()) parts.push(out.trim());
    const err = rawOutput.error;
    if (typeof err === "string" && err.trim()) parts.push(err.trim());
    else if (isObj(err) && typeof err.message === "string" && err.message.trim()) parts.push(err.message.trim());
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

export interface AcpModelOption {
  modelId: string;
  name?: string;
}

export interface ResolvedAcpModel {
  modelId?: string;
  applyEffortSeparately: boolean;
  invalidError?: string;
}

export function normalizeAcpEffort(effort: string): string {
  const e = effort.trim().toLowerCase();
  if (e === "max" || e === "extra") return "xhigh";
  if (e === "low" || e === "medium" || e === "high" || e === "xhigh") return e;
  return "";
}

export function resolveAcpModel(
  requestedModel: string,
  requestedEffort: string,
  available: readonly AcpModelOption[],
): ResolvedAcpModel {
  const m = requestedModel.trim();
  const eff = normalizeAcpEffort(requestedEffort);
  if (!m) {
    return { modelId: undefined, applyEffortSeparately: Boolean(eff) };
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
    applyEffortSeparately: false,
  };
}

export interface AcpQuestionItem {
  question: string;
  options: Array<{ label: string; description?: string }>;
  isMultiSelect: boolean;
}

export function parseAskQuestionArgs(args: Json): AcpQuestionItem[] {
  const rawList = Array.isArray(args.questions) ? args.questions : [];
  const items: AcpQuestionItem[] = [];
  for (const q of rawList) {
    if (!isObj(q)) continue;
    const text = str(q.question).trim();
    if (!text) continue;
    const opts: Array<{ label: string; description?: string }> = [];
    if (Array.isArray(q.options)) {
      for (const o of q.options) {
        if (typeof o === "string" && o.trim()) {
          opts.push({ label: o.trim() });
        } else if (isObj(o)) {
          const label = str(o.label || o.text || o.value).trim();
          const description = str(o.description).trim() || undefined;
          if (label) opts.push(description ? { label, description } : { label });
        }
      }
    }
    items.push({
      question: text,
      options: opts,
      isMultiSelect: q.is_multi_select === true || q.isMultiSelect === true,
    });
  }
  return items;
}

export function formatAskQuestionAnswers(questions: readonly AcpQuestionItem[], answers: readonly string[]): string {
  if (questions.length <= 1) return (answers[0] ?? "").trim();
  return questions.map((q, i) => `${i + 1}. ${q.question}\n${(answers[i] ?? "").trim()}`).join("\n\n");
}

export { AGY_BG_STARTED, parseBackgroundStart, unwrapTranscriptArgs } from "../agy-background.js";

export function parseSubagentLaunch(content: string): { conversationId: string; logPath?: string } | null {
  const cidMatch =
    /["']?conversationId["']?\s*[:=]\s*["']?([0-9a-fA-F-]{8,64})/i.exec(content) ??
    /Subagent\s+([0-9a-fA-F-]{8,64})\s+is running/i.exec(content) ??
    /Conversation ID:\s*([0-9a-fA-F-]{8,64})/i.exec(content);
  if (!cidMatch?.[1]) return null;
  let logPath: string | undefined;
  const uriMatch = /["']?logAbsoluteUri["']?\s*[:=]\s*["']?file:\/\/([^"'\s]+)/i.exec(content);
  if (uriMatch?.[1]) {
    let cleaned = decodeURIComponent(uriMatch[1]);
    if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(cleaned)) cleaned = cleaned.slice(1);
    else if (process.platform !== "win32" && !cleaned.startsWith("/")) cleaned = `/${cleaned}`;
    logPath = cleaned;
  }
  return { conversationId: cidMatch[1].trim(), logPath };
}

export function timerSeconds(content: string): number | undefined {
  const colon = /Task Description:\s*Timer:\s*((?:\d+(?:\.\d+)?\s*(?:h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)\s*)+)/i.exec(content);
  if (colon?.[1]) {
    let total = 0;
    for (const [, rawN, rawUnit] of colon[1].matchAll(/(\d+(?:\.\d+)?)\s*(h(?:rs?|ours?)?|m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)/gi)) {
      const n = Number(rawN);
      if (!Number.isFinite(n) || n <= 0) continue;
      const u = rawUnit!.toLowerCase();
      total += u.startsWith("h") ? n * 3600 : u.startsWith("m") ? n * 60 : n;
    }
    if (total > 0) return total;
  }
  const m =
    /Task Description:\s*Timer\s*\((\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(content) ??
    /Waiting\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i.exec(content);
  if (!m?.[1] || !m[2]) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const u = m[2].toLowerCase();
  if (u.startsWith("h")) return n * 3600;
  if (u.startsWith("m")) return n * 60;
  return n;
}



export interface AgyConversationState {
  status: string;
  notFullyIdle: boolean;
  stepCount: number;
  killed: boolean;
}

const AGY_CONVERSATION_STATE_SQL =
  "SELECT status, not_fully_idle, step_count, killed FROM conversation_summaries WHERE conversation_id = ? LIMIT 1";

function parseAgyConversationStateRow(row: unknown[] | undefined): AgyConversationState | null {
  if (!row) return null;
  const status = str(row[0]).trim();
  const nfiRaw = row[1];
  const notFullyIdle = nfiRaw === 1 || nfiRaw === true || String(nfiRaw).toLowerCase() === "true" || String(nfiRaw) === "1";
  const stepCount = Number(row[2] ?? 0) || 0;
  const killedRaw = row[3];
  const killed = killedRaw === 1 || killedRaw === true || String(killedRaw).toLowerCase() === "true" || String(killedRaw) === "1";
  return { status, notFullyIdle, stepCount, killed };
}

/**
 * Reads the authoritative Cascade engine run state from Google agy CLI's
 * `~/.gemini/antigravity-cli/conversation_summaries.db` (in-process via `node:sqlite`
 * with `sqlite3` CLI fallback). Returns null when the DB or row doesn't exist.
 */
export function readAgyConversationState(
  dbPath: string,
  conversationId: string,
  cache?: ReadOnlySqliteCache,
): AgyConversationState | null {
  if (!conversationId || !existsSync(dbPath)) return null;
  const rows = cache
    ? cache.query(dbPath, AGY_CONVERSATION_STATE_SQL, [conversationId], 1500)
    : sqliteRows(dbPath, AGY_CONVERSATION_STATE_SQL, [conversationId], 1500);
  return parseAgyConversationStateRow(rows?.[0]);
}

/**
 * Fingerprint-gated, connection-reusing reader for `conversation_summaries.db`:
 * stats the main DB and `-wal` file before touching SQLite and returns cached rows immediately
 * whenever `(dev, ino, mtimeMs, size)` is unchanged.
 */
export class AgyConversationStateReader {
  private readonly connCache: ReadOnlySqliteCache;
  private lastState: AgyConversationState | null = null;
  private lastReadAt = 0;
  private lastFingerprint: string | null = null;
  private lastConversationId = "";

  constructor(
    private readonly dbPath: string,
    private readonly minReadIntervalMs = 380,
    private readonly queryFn?: (dbPath: string, conversationId: string, cache: ReadOnlySqliteCache) => AgyConversationState | null,
  ) {
    this.connCache = new ReadOnlySqliteCache(2);
  }

  get cachedState(): AgyConversationState | null {
    return this.lastState;
  }

  read(conversationId: string, force = false, now = Date.now()): AgyConversationState | null {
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

  close(): void {
    this.connCache.closeAll();
  }
}

export function isCascadeRunning(state: AgyConversationState | null | undefined): boolean {
  if (!state) return false;
  return /RUNNING|WAITING/i.test(state.status);
}

export function isCascadeIdle(state: AgyConversationState | null | undefined): boolean {
  if (!state) return false;
  return /IDLE|DONE|ERROR|CANCEL/i.test(state.status) && !state.notFullyIdle;
}

export function isAsyncToolName(name: string): boolean {
  return name === "run_command" || name === "schedule" || name === "run_workflow" || name === "bash";
}

export { hasBackgroundEndMarker } from "../agy-background.js";

export function isFailedToolOutput(content: string): boolean {
  return /(?:^|\n)\s*(?:The )?command exited with code [1-9]\d*\.?|\bStatus:\s*(?:ERROR|FAILED)\b|failed with result/i.test(content);
}

export function isTransientAgyError(message: string): boolean {
  if (/\b(?:Individual quota reached|usage limit reached|quota exhausted)\b/i.test(message)) {
    return false;
  }
  return /\b(?:attempt\s+\d+|503|429|502|504|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|ECONNRESET|ETIMEDOUT|overloaded|rate limit|No capacity|temporarily unavailable|stream\s+idle\s+timeout|context\s+deadline\s+exceeded|deadline\s+exceeded)\b/i.test(
    message,
  );
}

const AGY_RETRY_ATTEMPT_RE = /\battempt\s+(\d+)\b/i;
const AGY_STREAM_TIMEOUT_RE = /\b(?:stream\s+idle\s+timeout|context\s+deadline\s+exceeded)\b/i;
const AGY_STREAM_IDLE_WINDOW_RE = /\bstream\s+idle\s+timeout\s*\(([^)]{1,24})\)/i;

export interface ParsedAgyRetryableError {
  isStreamTimeout: boolean;
  isTransient: boolean;
  attempt?: number;
  idleWindow?: string;
}

export function parseAgyRetryableError(message: string): ParsedAgyRetryableError {
  const attemptMatch = AGY_RETRY_ATTEMPT_RE.exec(message);
  const parsedAttempt = attemptMatch?.[1] ? Number.parseInt(attemptMatch[1], 10) : undefined;
  const attempt = parsedAttempt !== undefined && Number.isFinite(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : undefined;
  const isStreamTimeout = AGY_STREAM_TIMEOUT_RE.test(message);
  const idleWindow = AGY_STREAM_IDLE_WINDOW_RE.exec(message)?.[1]?.trim() || undefined;
  const isTransient = isStreamTimeout || isTransientAgyError(message);
  return {
    isStreamTimeout,
    isTransient,
    ...(attempt !== undefined ? { attempt } : {}),
    ...(idleWindow ? { idleWindow } : {}),
  };
}

export function formatAgyRetryNotice(message: string, consecutiveTimeouts: number): string {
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
  const jitterAttempt = parsed.attempt ?? (safeConsecutive >= 2 ? safeConsecutive : undefined);
  return `⚠ Antigravity 接口暂时波动${jitterAttempt ? `（第 ${jitterAttempt} 次自动重试中）` : "（自动重试中）"}…`;
}

const AGY_QUOTA_BANNER_PREFIXES = ["⚠️", "⚠", "❌", "error:", "warning:"] as const;

function isBannerWhitespace(text: string, idx: number): boolean {
  const code = text.charCodeAt(idx);
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  return code >= 0x00a0 && text[idx]!.trim() === "";
}

/**
 * Strips leading whitespace and repeated Antigravity quota-banner prefixes (`"⚠️"`, `"⚠"`,
 * `"❌"`, `"error:"`, `"warning:"`, case-insensitively) in strict O(n) linear time with zero
 * regex backtracking.
 */
export function stripAgyQuotaBannerPrefix(text: string): string {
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

const STANDALONE_AGY_QUOTA_BODY_RE =
  /^(?:RESOURCE_EXHAUSTED(?:\s*\(code\s*\d+\))?:\s*)?(?:Individual quota reached|(?:5-hour|weekly|third-party)\s+(?:[^\s"][^\n"]*)?usage limit reached|quota exhausted)/i;
const QUOTA_TAIL_LINE_RE =
  /^(?:Resets in\s+\S|Please (?:try again|upgrade|wait)\b|Switch to another model\b|AGY_ERROR:|You can switch\b|Upgrade your\b)/i;

/**
 * Detects when `agy acp` emits an unambiguous standalone Antigravity quota-limit banner as
 * assistant text (e.g. `⚠ 5-hour third-party usage limit reached... Resets in ...`) instead of
 * returning a JSON-RPC error, returning the normalized single-line quota message or undefined.
 */
export function detectStandaloneAgyQuotaBanner(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length || lines.length > 3) return undefined;
  const headBody = stripAgyQuotaBannerPrefix(lines[0]!);
  if (!STANDALONE_AGY_QUOTA_BODY_RE.test(headBody)) return undefined;
  for (let i = 1; i < lines.length; i++) {
    if (!QUOTA_TAIL_LINE_RE.test(lines[i]!)) return undefined;
  }
  return stripAgyQuotaBannerPrefix(lines.join(" ")).trim();
}

const STANDALONE_AGY_TIMEOUT_HEAD_RE =
  /^(?:agent\s+executor\s+error:|api\s+error(?:\s*\([^)\n]{1,40}\))?\s*:|api\s+error\s*\([^)\n]{1,40}\)\s+(?:request\s+failed:|stream\s+idle\s+timeout\b|context\s+deadline\s+exceeded\b)|request\s+failed:)/i;
const TIMEOUT_TAIL_LINE_RE =
  /^(?:request\s+failed:|stream\s+idle\s+timeout\b|context\s+deadline\s+exceeded\b|caused\s+by:|error:|AGY_ERROR:|Please\s+(?:try\s+again|retry|wait)\b)/i;

/**
 * Detects when `agy acp` emits an unambiguous standalone terminal executor/API timeout banner
 * as assistant output (e.g. `⚠ agent executor error: generating and executing: request failed:
 * stream idle timeout (5m0s): context deadline exceeded`) instead of failing via JSON-RPC error.
 * Returns the normalized single-line message or undefined; never false-positives on normal prose.
 */
export function detectStandaloneAgyTimeoutBanner(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return undefined;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length || lines.length > 3) return undefined;
  const headBody = stripAgyQuotaBannerPrefix(lines[0]!);
  if (!STANDALONE_AGY_TIMEOUT_HEAD_RE.test(headBody)) return undefined;
  for (let i = 1; i < lines.length; i++) {
    if (!TIMEOUT_TAIL_LINE_RE.test(lines[i]!)) return undefined;
  }
  const normalized = stripAgyQuotaBannerPrefix(lines.join(" ")).trim();
  if (!AGY_STREAM_TIMEOUT_RE.test(normalized)) return undefined;
  return normalized;
}

export const AGY_MODEL_CATALOG_UNAVAILABLE_PREFIX = "AGY_MODEL_CATALOG_UNAVAILABLE:";

const STANDALONE_AGY_CATALOG_HEAD_RE =
  /^(?:failed\s+to\s+construct\s+executor:\s*unknown\s+model\s+key\b|unknown\s+model\s+key\s+MODEL_[A-Z0-9_]+\b|agent\s+executor\s+error:[^\n]{0,120}\bunknown\s+model\s+key\b|failed\s+to\s+get\s+model\s+config:)/i;
const CATALOG_TAIL_LINE_RE =
  /^(?:unknown\s+model\s+key\b|model\s+not\s+found\b|failed\s+to\s+get\s+load\s+code\s+assist\s+response\b|caused\s+by:|error:|AGY_ERROR:)/i;

/**
 * Detects when `agy acp` fails to fetch Google's cloud model catalog at startup (`loadCodeAssist` EOF/timeout)
 * and emits an unambiguous standalone executor-init failure banner as assistant text
 * (e.g. `⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found`)
 * while exiting 0. Returns the normalized single-line error or undefined; never false-positives on normal prose.
 */
export function detectStandaloneAgyModelCatalogBanner(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length || lines.length > 3) return undefined;
  const headBody = stripAgyQuotaBannerPrefix(lines[0]!);
  if (!STANDALONE_AGY_CATALOG_HEAD_RE.test(headBody)) return undefined;
  for (let i = 1; i < lines.length; i++) {
    if (!CATALOG_TAIL_LINE_RE.test(lines[i]!)) return undefined;
  }
  return stripAgyQuotaBannerPrefix(lines.join(" ")).trim();
}

const AGY_MODEL_CATALOG_ERROR_RE =
  /AGY_MODEL_CATALOG_UNAVAILABLE:|failed\s+to\s+construct\s+executor:\s*unknown\s+model\s+key\b|unknown\s+model\s+key\s+MODEL_[A-Z0-9_]+\s*:\s*model\s+not\s+found|failed\s+to\s+get\s+model\s+config:\s*failed\s+to\s+get\s+load\s+code\s+assist/i;

/** Whether an Antigravity CLI/ACP error indicates the cloud model catalog failed to load transiently at startup. */
export function isAgyModelCatalogUnavailableError(text: string): boolean {
  return AGY_MODEL_CATALOG_ERROR_RE.test(text);
}

const STREAM_PREAMBLE = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.";
const STREAM_OPEN_TAG = "<SYSTEM_MESSAGE>";
const STREAM_CLOSE_TAG = "</SYSTEM_MESSAGE>";
const STREAM_MSG_HEADER = "[Message";
const STREAM_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function isPrefixOf(candidate: string, target: string): boolean {
  return target.startsWith(candidate);
}

/**
 * Real-time chunk-by-chunk filter for Antigravity `agent_message_chunk` streams.
 * Silently drops hallucinated `<SYSTEM_MESSAGE>` turn-boundary bleeds (e.g. Gemini continuing past EOS with
 * `user\nThe following is a <SYSTEM_MESSAGE>...\n<SYSTEM_MESSAGE>\n[Message] ... </SYSTEM_MESSAGE>`)
 * with zero latency on normal prose and strict preservation of Markdown fenced code blocks.
 */
export class HallucinatedSystemMessageFilter {
  private fenceChar: "`" | "~" | null = null;
  private fenceLen = 0;
  private atLineStart = true;
  private lineBuf = "";
  private roleBuf = "";
  private openTagBuf = "";
  private suppressing = false;
  private suppressTail = "";

  push(chunk: string): string {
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

      // Inside a fenced code block: only watch for the closing fence line, never strip <SYSTEM_MESSAGE>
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
          const closeRe =
            this.fenceChar === "`"
              ? new RegExp(`^[ \\t]{0,3}\`{${this.fenceLen},}[ \\t]*$`)
              : new RegExp(`^[ \\t]{0,3}~{${this.fenceLen},}[ \\t]*$`);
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

      // At line start outside a fence: inspect char-by-char until confirmed leak, confirmed fence, or ruled out
      const ch = text[idx]!;
      idx++;
      this.lineBuf += ch;

      if (ch === "\n") {
        out += this.commitCompleteLine();
        continue;
      }

      // Fast check while line is still incomplete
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
  flush(): string {
    if (this.suppressing) return "";
    return this.drainPending();
  }

  /** Resets turn-scoped suppression state when a new prompt or wakeup turn begins. */
  reset(): void {
    this.fenceChar = null;
    this.fenceLen = 0;
    this.atLineStart = true;
    this.lineBuf = "";
    this.roleBuf = "";
    this.openTagBuf = "";
    this.suppressing = false;
    this.suppressTail = "";
  }

  private drainPending(): string {
    const combined = this.roleBuf + this.openTagBuf + this.lineBuf;
    this.roleBuf = "";
    this.openTagBuf = "";
    this.lineBuf = "";
    return combined;
  }

  private enterSuppress(seed: string): void {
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

  private checkConfirmedLeakPrefix(trimmed: string): boolean {
    if (this.openTagBuf) {
      // Previous line was bare `<SYSTEM_MESSAGE>\n`; confirm `[Message` + boundary
      return /^\[Message(?:\s|\])/.test(trimmed);
    }
    // `The following is a <SYSTEM_MESSAGE> not actually sent by the user.` (optional same-line `user`/`model` prefix)
    const afterRole = trimmed.replace(/^(?:user|model)[ \t]+/, "");
    if (afterRole.startsWith(STREAM_PREAMBLE)) return true;
    // Direct inline `<SYSTEM_MESSAGE> [Message...`
    if (/^<SYSTEM_MESSAGE>[ \t]*\[Message(?:\s|\])/.test(trimmed)) return true;
    return false;
  }

  private couldBecomeSpecialLine(trimmed: string): boolean {
    if (this.openTagBuf) {
      return isPrefixOf(trimmed, `${STREAM_MSG_HEADER} `) || isPrefixOf(trimmed, `${STREAM_MSG_HEADER}]`);
    }
    if (!trimmed) return true;
    // Possible Markdown code fence opener (only if not holding a prior role line)
    if (!this.roleBuf && (/^`{1,3}/.test(trimmed) || /^~{1,3}/.test(trimmed)) && this.lineBuf.length - trimmed.length <= 3) {
      return true;
    }
    // Possible standalone role line (`user` or `model`) when we don't already have one
    if (!this.roleBuf && (isPrefixOf(trimmed, "user") || isPrefixOf(trimmed, "model"))) {
      return true;
    }
    // Possible same-line `user The following is a <SYSTEM_MESSAGE>...`
    if (!this.roleBuf) {
      const afterRole = /^(?:user|model)[ \t]+(.*)$/.exec(trimmed);
      if (afterRole) {
        const rest = afterRole[1]!;
        return !rest || isPrefixOf(rest, STREAM_PREAMBLE);
      }
    }
    // Possible preamble line
    if (isPrefixOf(trimmed, STREAM_PREAMBLE)) return true;
    // Possible direct `<SYSTEM_MESSAGE>` (bare or inline with `[Message`)
    if (isPrefixOf(trimmed, STREAM_OPEN_TAG)) return true;
    if (trimmed.startsWith(STREAM_OPEN_TAG)) {
      const rest = trimmed.slice(STREAM_OPEN_TAG.length).replace(/^[ \t]+/, "");
      return !rest || isPrefixOf(rest, `${STREAM_MSG_HEADER} `) || isPrefixOf(rest, `${STREAM_MSG_HEADER}]`);
    }
    return false;
  }

  private commitCompleteLine(): string {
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
      const flushed = this.roleBuf + this.openTagBuf + rawLine;
      this.roleBuf = "";
      this.openTagBuf = "";
      return flushed;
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
        const marker = fenceMatch[1]!;
        this.fenceChar = marker[0] as "`" | "~";
        this.fenceLen = marker.length;
        return rawLine;
      }
    }

    const flushed = this.roleBuf + rawLine;
    this.roleBuf = "";
    return flushed;
  }
}

/** Matches config.ts homeDir() precedence across platforms (USERPROFILE before HOME on Windows). */
export function resolveAgyHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return env.USERPROFILE || env.HOME || homedir();
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "darwin" && home.includes("/Library/Containers/")) {
    const [outer] = home.split("/Library/Containers/");
    if (outer) return outer;
  }
  return home;
}

/**
 * Incremental UTF-8 safe JSONL file tailer. Uses StringDecoder so chunk reads split in the middle
 * of multi-byte UTF-8 sequences (e.g. CJK characters at a 512KB boundary) never corrupt a JSON line.
 */
export class JsonlTailer {
  private offset = 0;
  private remainder = "";
  private initialized = false;
  private decoder = new StringDecoder("utf8");

  constructor(
    readonly path: string,
    private readonly startAtEnd: boolean,
  ) {}

  snapshotEof(): void {
    if (this.initialized) return;
    if (existsSync(this.path)) {
      try {
        this.offset = this.startAtEnd ? statSync(this.path).size : 0;
        this.initialized = true;
      } catch (err) {
        logDaemonDiagIfUnexpected("agy-acp.tailer.initStat", err, { path: this.path });
      }
    } else if (!this.startAtEnd) {
      this.offset = 0;
      this.initialized = true;
    }
  }

  poll(maxBytes = 512 * 1024): Json[] {
    if (!existsSync(this.path)) return [];
    let size = 0;
    try {
      size = statSync(this.path).size;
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
    let fd: number | undefined;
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
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch (closeErr) {
          logDaemonDiagIfUnexpected("agy-acp.tailer.closeFd", closeErr);
        }
      }
    }
    const lines = (this.remainder + chunk).split("\n");
    this.remainder = lines.pop() ?? "";
    const rows: Json[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t) as unknown;
        if (isObj(parsed)) rows.push(parsed);
      } catch (err) {
        logDaemonDiagIfUnexpected("agy-acp.tailer.parseLine", err, undefined, { ignoreSyntaxError: true });
      }
    }
    return rows;
  }
}

const AGY_BYPASS_PERMISSION_MODES = new Set([
  "full",
  "bypass",
  "bypasspermissions",
  "dangerously_skip",
  "dangerously-skip",
  "dangerously-skip-permissions",
  "yolo",
]);

/** Whether a `--permission` value explicitly requests full permission bypass on `agy acp --stdio`. */
export function shouldSkipAgyPermissions(permission: string | undefined): boolean {
  const norm = (permission ?? "").trim().toLowerCase();
  if (!norm) return false;
  return AGY_BYPASS_PERMISSION_MODES.has(norm);
}

/** Builds CLI flags for `agy acp --stdio`, only adding `--dangerously-skip-permissions` in full-bypass modes. */
export function buildAgyAcpFlags(opts: { permission?: string; appDataDir?: string } = {}): string[] {
  const safeAppDataDir = opts.appDataDir && /^[\w.-]+$/.test(opts.appDataDir) ? opts.appDataDir : "antigravity-cli";
  return [
    "acp",
    "--stdio",
    ...(shouldSkipAgyPermissions(opts.permission) ? ["--dangerously-skip-permissions"] : []),
    ...(safeAppDataDir !== "antigravity-cli" ? ["--app-data-dir", safeAppDataDir] : []),
  ];
}
