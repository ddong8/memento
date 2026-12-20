// Merge CLI/IDE transcripts (ConversationMessage) into AskConversation.turns
// (server/server/services/session_timeline.py).
import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix } from "../cache";
import { withoutNul, type Db } from "../db/client";
import { askConversations, conversationMessages, documents, machines } from "../db/pulled/schema";
import { pgToIso, pgMs } from "../pytime";
import { loadConversationTurns, replaceConversationTurnsTx, TURNS_STORAGE_TABLE } from "./ask-store";
import { isJunkOrUuidTitle, stripInjectedContext } from "./ingest-service";
import { isAgentInjectedMessage } from "./injected-context";
import { stripHallucinatedSystemMessages } from "./reply-sanitize";
import { cleanText, isCompactSummaryText } from "./session-compactor";
import { slimOlderTurnsForStorage } from "./turn-slim";
import { publishEvent } from "./sse";
import { logServerDiagIfUnexpected } from "../diag-log";

export const MERGE_MATCH_WINDOW_MS = 10 * 60 * 1000;
const MERGE_TEXT_SLICE = 80;
const TOOL_OUTPUT_MAX = 4000;
const TOOL_DETAIL_MAX = 4000;
const THINKING_TYPES = new Set(["pb_thinking", "reasoning", "thinking"]);
const SYNC_DEBOUNCE_MS = 400;

export interface RawMessageRow {
  lineNumber: number;
  role: string | null;
  messageType: string | null;
  content: string;
  metadata: unknown;
  timestamp: string | null;
}

export interface TimelineTurn {
  role: string;
  content: string;
  created_at?: string | null;
  started_at?: string | null;
  line_number?: number;
  thinking?: string;
  toolCalls?: Record<string, unknown>[];
  steps?: Record<string, unknown>[];
  sources?: Record<string, unknown>[];
  images?: string[];
  attachments?: Record<string, unknown>[];
  duration_ms?: number | null;
  task_id?: string | null;
  agent_session_id?: string | null;
  model?: string | null;
  execution_mode?: string | null;
  origin?: string;
  origin_line?: number;
  [k: string]: unknown;
}

const BINARY_OF_TOOL: Record<string, string> = {
  claude_code: "claude",
  codex: "codex",
  antigravity: "agy",
  workbuddy: "workbuddy",
  cursor: "cursor",
  gemini: "gemini",
  opencode: "opencode",
  kiro: "kiro",
  copilot: "copilot",
};

// 3: compaction summaries dropped and late-arriving older turns put back in time order (normalizeTimeline);
// bumping it makes every conversation re-merge, which repairs the ones already stored that way. 4: the same
// question stored twice (a stopped run plus the session copy) folds into one.
// 5: older turns' tool steps stored cut down like the page shows them (turn-slim.ts).
// 6: only true copies fold (same text at the same moment, or a run and its session copy).
// 7: a half reply copied from the session while its run went on, left beside the run's reply, is dropped.
// 8: an agent's injected instructions (Codex AGENTS.md) out, and Memento's context ahead of a question stripped (2026-12-09).
// 9: distinct line_number turns no longer suppress each other via tailDup, matched user turns always pair their
//    following assistant reply, and normalizeTimeline detaches & re-homes misplaced historical assistant turns
//    (and deduplicates run+session assistant pairs in the same group) (2026-12-18).
// 10: strip media/attachment/source-exec prompt wrappers & guard/internal XML prompts before dedup, fix sameQuestion
//     run-group detection (task_id lives on assistant turn), guard line_number reuse across compaction, heal hung-run
//     completion timestamps from session replies, relocate late-finishing assistant turns into chronological position,
//     and sort multi-reply groups chronologically (2026-12-20).
export const TIMELINE_FMT_VERSION = 10;

const TOOL_DETAIL_KEYS = [
  "command",
  "cmd",
  "CommandLine",
  "Command",
  "file_path",
  "notebook_path",
  "path",
  "filePath",
  "file",
  "target_file",
  "TargetFile",
  "AbsolutePath",
  "Path",
  "File",
  "url",
  "Url",
  "query",
  "Query",
  "q",
  "pattern",
  "Pattern",
  "SearchPath",
  "DirectoryPath",
  "description",
  "skill",
  "name",
  "title",
  "prompt",
  "message",
];

/**
 * A flat Python dict literal, as Antigravity writes tool inputs: {'CommandLine': '"git status"', 'Cwd': '"/x"'}
 * (string values are themselves JSON-encoded). The Python server read them with ast.literal_eval; the TS port
 * only tried JSON and showed the whole literal as the step (2026-12-03, caught by the ported tests).
 */
export function parsePyDict(text: string): Record<string, unknown> | null {
  const src = text.trim();
  if (!src.startsWith("{") || !src.endsWith("}")) return null;
  let i = 1;
  const out: Record<string, unknown> = {};
  const ws = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const str = (): string | null => {
    const q = src[i];
    if (q !== "'" && q !== '"') return null;
    i++;
    let v = "";
    while (i < src.length && src[i] !== q) {
      if (src[i] === "\\" && i + 1 < src.length) {
        const n = src[i + 1]!;
        v += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
        i += 2;
      } else v += src[i++];
    }
    if (src[i] !== q) return null;
    i++;
    return v;
  };
  for (;;) {
    ws();
    if (src[i] === "}") return out;
    const key = str();
    if (key === null) return null;
    ws();
    if (src[i] !== ":") return null;
    i++;
    ws();
    let value: unknown = str();
    if (value === null) {
      const m = /^(-?\d+(?:\.\d+)?|True|False|None)/.exec(src.slice(i));
      if (!m) return null;
      i += m[0].length;
      value = m[0] === "True" ? true : m[0] === "False" ? false : m[0] === "None" ? null : Number(m[0]);
    } else if (typeof value === "string" && value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      try {
        const inner = JSON.parse(value) as unknown;
        if (typeof inner === "string") value = inner;
      } catch (diagErr) {
        logServerDiagIfUnexpected("session-timeline.parsePyDict.L162", diagErr, undefined, { ignoreSyntaxError: true });
      }
    }
    out[key] = value;
    ws();
    if (src[i] === ",") i++;
    else if (src[i] !== "}") return null;
  }
}

function extractToolDetail(rawInput: unknown): string {
  if (!rawInput) return "";
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return extractToolDetail(parsed);
      } catch {
        const py = parsePyDict(trimmed);
        if (py) return extractToolDetail(py);
      }
    }
    return trimmed.slice(0, TOOL_DETAIL_MAX);
  }
  if (typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const k of TOOL_DETAIL_KEYS) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) return v.trim().slice(0, TOOL_DETAIL_MAX);
    }
    return JSON.stringify(rec).slice(0, TOOL_DETAIL_MAX);
  }
  return String(rawInput).slice(0, TOOL_DETAIL_MAX);
}

function cleanToolOutput(text: string): { stdout: string; exitCode: number } {
  let rest = (text || "").replace(/\r\n/g, "\n");
  while (true) {
    const m = /^\s*(?:Created At|Completed At):[^\n]*\n?/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  let exitCode = 0;
  const cm = /^\s*Command exited with code (-?\d+)\.?[^\n]*\n?/.exec(rest);
  if (cm) {
    exitCode = Number(cm[1]);
    rest = rest.slice(cm[0].length).replace(/^\s*Command output:[^\n]*\n?/, "");
  }
  return { stdout: rest.replace(/^\n+/, "").trimEnd(), exitCode };
}

export function stepsToToolCalls(
  steps: Record<string, unknown>[],
  opts: { idPrefix?: string; origin?: string; prompt?: string; stdout?: string } = {},
): Record<string, unknown>[] {
  if (!steps.length) return [];
  const origin = opts.origin || "agent";
  const binary = BINARY_OF_TOOL[origin] ?? origin;
  const idPrefix = opts.idPrefix || `session_${origin}`;
  const events: Record<string, unknown>[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    const name = String(s.name || s.tool || "tool");
    const detail = typeof s.detail === "string" ? s.detail : extractToolDetail(s.args);
    const outRaw = typeof s.output === "string" ? s.output : "";
    const status = s.status === "failed" || (typeof s.exit_code === "number" && s.exit_code !== 0) ? "failed" : "done";
    const ev: Record<string, unknown> = {
      kind: "tool",
      id: `${idPrefix}_${i}`,
      name,
      status,
    };
    if (detail) ev.detail = detail.slice(0, TOOL_DETAIL_MAX);
    if (outRaw) ev.output = outRaw.slice(-TOOL_OUTPUT_MAX);
    if (typeof s.at === "string" && s.at) ev.at = s.at;
    events.push(ev);
  }
  return [
    {
      id: idPrefix,
      tool_call_id: idPrefix,
      name: "run_on_device",
      action: "agent",
      binary,
      args: { action: "agent", binary, prompt: opts.prompt || "" },
      status: "executed",
      result: {
        status: "succeeded",
        exit_code: 0,
        stdout: opts.stdout || "",
        events,
      },
    },
  ];
}

function turnStepCount(t: TimelineTurn | undefined): number {
  if (!t) return 0;
  // Stored cut down (turn-slim.ts): it had this many
  if (typeof t.steps_total === "number" && t.steps_total > 0) return Math.max(t.steps_total, rawStepCount(t));
  return rawStepCount(t);
}

function rawStepCount(t: TimelineTurn): number {
  if (Array.isArray(t.toolCalls) && t.toolCalls.length) {
    let n = 0;
    for (const tc of t.toolCalls) {
      const res = tc && typeof tc === "object" ? ((tc as Record<string, unknown>).result as Record<string, unknown> | undefined) : undefined;
      if (Array.isArray(res?.events) && res.events.length) n += res.events.length;
      else n += 1;
    }
    return n;
  }
  return Array.isArray(t.steps) ? t.steps.length : 0;
}

function normKey(text: string): string {
  const cleaned = cleanText(stripInjectedContext(text || "")).replace(/\s+/g, " ").trim().toLowerCase();
  return cleaned.slice(0, MERGE_TEXT_SLICE);
}

function toMs(ts: string | null | undefined): number | null {
  return pgMs(ts);
}

function parseToolCall(content: string, meta: Record<string, unknown>, at: string | null): Record<string, unknown> {
  const toolName = String(meta.tool_name || content.replace(/^\[Tool:\s*|^\[|\]$/g, "").split("\n")[0] || "tool").trim();
  let detail = extractToolDetail(meta.tool_input);
  if (!detail && content.includes("\n")) detail = content.slice(content.indexOf("\n") + 1).trim();
  return {
    type: "tool_call",
    tool: toolName,
    name: toolName,
    detail: detail.slice(0, TOOL_DETAIL_MAX),
    ...(at ? { at } : {}),
  };
}

export function foldExchange(msgs: RawMessageRow[], origin = "agent"): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  let curAssistant: TimelineTurn | null = null;
  let lastUserPrompt = "";
  let lastUserTs: string | null = null;
  let thinkingBuf: string[] = [];
  let stepsBuf: Record<string, unknown>[] = [];
  let textBuf: string[] = [];
  let assistTs: string | null = null;
  let assistLine: number | undefined;

  const flushAssistant = () => {
    const content = textBuf.join("\n\n").trim();
    const thinking = thinkingBuf.join("\n\n").trim();
    if (!content && !thinking && !stepsBuf.length) {
      curAssistant = null;
      return;
    }
    const assistMs = toMs(assistTs);
    const lastUserMs = toMs(lastUserTs);
    const validStartedAt =
      lastUserTs && !(assistMs !== null && lastUserMs !== null && lastUserMs > assistMs + MERGE_MATCH_WINDOW_MS)
        ? lastUserTs
        : null;
    const turn: TimelineTurn = {
      role: "assistant",
      content: content || (stepsBuf.length ? `已完成 ${stepsBuf.length} 步工具调用。` : ""),
      created_at: assistTs,
      ...(validStartedAt ? { started_at: validStartedAt } : {}),
    };
    if (assistLine !== undefined) turn.line_number = assistLine;
    if (thinking) turn.thinking = thinking;
    if (stepsBuf.length) {
      turn.toolCalls = stepsToToolCalls(stepsBuf, {
        idPrefix: `session_${origin}_${assistLine ?? turns.length}`,
        origin,
        prompt: lastUserPrompt,
        stdout: content,
      });
    }
    turns.push(turn);
    curAssistant = null;
    thinkingBuf = [];
    stepsBuf = [];
    textBuf = [];
    assistTs = null;
    assistLine = undefined;
  };

  for (const m of msgs) {
    const role = (m.role || "").toLowerCase();
    const mtype = (m.messageType || "").toLowerCase();
    const meta = (m.metadata && typeof m.metadata === "object" ? m.metadata : {}) as Record<string, unknown>;
    const raw = m.content || "";
    const ts = pgToIso(m.timestamp);

    if (role === "user") {
      if (raw.startsWith("[Result]")) {
        const cleanedOut = cleanToolOutput(raw.slice("[Result]".length).trim());
        if (stepsBuf.length) {
          const last = stepsBuf[stepsBuf.length - 1]!;
          if (!last.output) {
            last.output = cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX);
            last.exit_code = cleanedOut.exitCode;
            if (cleanedOut.exitCode !== 0) last.status = "failed";
          }
        } else {
          stepsBuf.push({
            type: "tool_result",
            name: "tool",
            output: cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX),
            exit_code: cleanedOut.exitCode,
            status: cleanedOut.exitCode === 0 ? "done" : "failed",
            ...(ts ? { at: ts } : {}),
          });
        }
        continue;
      }
      flushAssistant();
      // Codex's AGENTS.md / environment block, stored as a user message before 1.0.197: not the user's bubble
      if (isAgentInjectedMessage(raw)) continue;
      const cleaned = stripInjectedContext(raw).trim();
      if (!cleaned || isAgentInjectedMessage(cleaned)) continue;
      // Claude Code's compaction summary: thousands of words nobody typed, shown as the user's bubble (2026-12-03)
      if (isCompactSummaryText(cleaned)) continue;
      lastUserPrompt = cleaned;
      lastUserTs = ts;
      turns.push({ role: "user", content: cleaned, created_at: ts, line_number: m.lineNumber });
      continue;
    }

    if (role === "tool") {
      if (mtype === "tool_call" || meta.tool_name) {
        if (!assistTs) assistTs = ts;
        if (assistLine === undefined) assistLine = m.lineNumber;
        stepsBuf.push(parseToolCall(raw, meta, ts));
      } else {
        const cleanedOut = cleanToolOutput(raw);
        if (stepsBuf.length && !stepsBuf[stepsBuf.length - 1]!.output) {
          const last = stepsBuf[stepsBuf.length - 1]!;
          last.output = cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX);
          last.exit_code = cleanedOut.exitCode;
          if (cleanedOut.exitCode !== 0) last.status = "failed";
        } else {
          stepsBuf.push({
            type: "tool_result",
            name: "tool",
            output: cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX),
            exit_code: cleanedOut.exitCode,
            status: cleanedOut.exitCode === 0 ? "done" : "failed",
            ...(ts ? { at: ts } : {}),
          });
        }
      }
      if (ts) assistTs = ts;
      continue;
    }

    if (role === "assistant") {
      if (!assistTs) assistTs = ts;
      else if (ts) assistTs = ts;
      if (assistLine === undefined) assistLine = m.lineNumber;
      const metaThinking = typeof meta.thinking === "string" ? meta.thinking.trim() : "";
      if (metaThinking) thinkingBuf.push(metaThinking);
      if (THINKING_TYPES.has(mtype)) {
        if (raw.trim() && raw.trim() !== metaThinking) thinkingBuf.push(raw.trim());
        continue;
      }
      if (meta.tool_name) {
        stepsBuf.push(parseToolCall(raw, meta, ts));
      }
      const parts = raw.split(/\[Tool: ([^\]]+)\]\n?/);
      const lead = stripHallucinatedSystemMessages(parts[0] || "").trim();
      if (lead) textBuf.push(lead);
      for (let i = 1; i < parts.length - 1; i += 2) {
        stepsBuf.push({
          type: "tool_call",
          tool: parts[i]!.trim(),
          name: parts[i]!.trim(),
          detail: (parts[i + 1] || "").slice(0, TOOL_DETAIL_MAX),
          ...(ts ? { at: ts } : {}),
        });
      }
      curAssistant = { role: "assistant", content: "" };
    }
  }
  if (curAssistant || textBuf.length || thinkingBuf.length || stepsBuf.length) flushAssistant();
  return turns;
}

export function messagesToTurns(msgs: RawMessageRow[], origin = "agent"): TimelineTurn[] {
  return foldExchange(msgs, origin);
}

function turnFingerprint(t: TimelineTurn): string {
  const role = t.role || "";
  const key = normKey(t.content || "");
  return `${role}:${key}`;
}

/**
 * The turns without the session's copy of the run being saved (the conversation continues the agent's session, so
 * the run is in the session file too, merged by a sync while it ran). Like drop_copies_of_run in the Python server:
 * only copies from the session go (a user line with a line number, its replies without a task), the whole exchange,
 * whatever the copy's reply says. The TS port asked the copy's reply to equal the run's answer: a copy synced half-way
 * through never did, so the question went and the half reply stayed, ahead of the run's own question and answer
 * ("按钮和灵动岛与真实回复状态不同步", 2026-12-04).
 */
export function dropCopiesOfRun(turns: TimelineTurn[], question: string, _answer: string, windowStartMs?: number | null): TimelineTurn[] {
  const qKey = fullKey({ role: "user", content: question } as TimelineTurn);
  if (!qKey) return turns;
  const out: TimelineTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const tMs = toMs(t.created_at);
    const inWindow = windowStartMs == null || tMs == null || Math.abs(tMs - windowStartMs) <= MERGE_MATCH_WINDOW_MS;
    const nextIsRunReply = i + 1 < turns.length && turns[i + 1]!.role !== "user" && Boolean(turns[i + 1]!.task_id);
    const fromSession = typeof t.line_number === "number" && !t.task_id && !nextIsRunReply;
    if (inWindow && fromSession && t.role === "user" && fullKey(t) === qKey) {
      // Its replies, as far as the next question: the session's, never a run's
      while (i + 1 < turns.length && turns[i + 1]!.role !== "user" && !turns[i + 1]!.task_id) i++;
      continue;
    }
    out.push(t);
  }
  return out;
}

const HUNG_RUN_TS_SKEW_MS = 60_000;

/**
 * When a Memento run hangs after the agent already wrote the full reply to its session (e.g. background wait or
 * daemon restart stamping `created_at` hours later), prefer the session's actual completion timestamp.
 */
function shouldAdoptEarlierSessionTime(cur: TimelineTurn, inc: TimelineTurn): boolean {
  if (cur.role !== "assistant" || !cur.task_id || inc.task_id) return false;
  if (typeof inc.line_number !== "number") return false;
  const curMs = toMs(cur.created_at ?? null);
  const incMs = toMs(inc.created_at ?? null);
  if (curMs === null || incMs === null) return false;
  if (curMs - incMs <= HUNG_RUN_TS_SKEW_MS) return false;
  const curStartMs = toMs(cur.started_at ?? null);
  if (curStartMs !== null && incMs < curStartMs - 10_000) return false;
  if (!assistantContentMatches(cur, inc)) return false;
  return (inc.content?.length ?? 0) >= Math.floor((cur.content?.length ?? 0) * 0.9);
}

/**
 * Guard `existingByLine` matching against session compaction / transcript re-indexing reusing old line numbers for
 * brand-new messages hours or days later.
 */
function lineNumberMatchesExisting(cur: TimelineTurn, inc: TimelineTurn): boolean {
  if (cur.role !== inc.role) return false;
  const curAnchor = toMs(cur.started_at ?? cur.created_at ?? null);
  const incAnchor = toMs(inc.started_at ?? inc.created_at ?? null);
  if (curAnchor !== null && incAnchor !== null && Math.abs(curAnchor - incAnchor) > MERGE_MATCH_WINDOW_MS) {
    if (cur.role === "user") {
      const k = fullKey(cur);
      return Boolean(k) && k === fullKey(inc);
    }
    if (cur.role === "assistant") return assistantContentMatches(cur, inc);
    return false;
  }
  return true;
}

function mergeAssistantReply(cur: TimelineTurn, inc: TimelineTurn): { next: TimelineTurn; changed: boolean } {
  const betterContent = (inc.content?.length ?? 0) > (cur.content?.length ?? 0);
  const incSteps = turnStepCount(inc);
  const curSteps = turnStepCount(cur);
  const needsToolCallsUpgrade = Boolean(inc.toolCalls?.length) && !(Array.isArray(cur.toolCalls) && cur.toolCalls.length);
  const betterTools = incSteps > curSteps || needsToolCallsUpgrade;
  const betterThinking = Boolean(inc.thinking) && !cur.thinking;
  const needsLineNumber = cur.line_number === undefined && typeof inc.line_number === "number";
  const adoptEarlierTime = shouldAdoptEarlierSessionTime(cur, inc);
  if (!betterContent && !betterTools && !betterThinking && !needsLineNumber && !adoptEarlierTime) {
    return { next: cur, changed: false };
  }
  const next: TimelineTurn = {
    ...cur,
    ...(betterContent ? { content: inc.content } : {}),
    ...(betterTools && inc.toolCalls?.length ? { toolCalls: inc.toolCalls } : {}),
    ...(betterThinking ? { thinking: inc.thinking } : {}),
    ...(adoptEarlierTime && inc.created_at ? { created_at: inc.created_at } : {}),
    ...(needsLineNumber ? { line_number: inc.line_number } : cur.line_number !== undefined ? {} : inc.line_number !== undefined ? { line_number: inc.line_number } : {}),
  };
  if (next.toolCalls?.length) delete next.steps;
  return { next, changed: true };
}

function assistantContentMatches(a: TimelineTurn, b: TimelineTurn): boolean {
  const ka = normKey(a.content || "");
  const kb = normKey(b.content || "");
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const prefixLen = Math.min(40, ka.length, kb.length);
  if (prefixLen >= 20 && (ka.startsWith(kb.slice(0, prefixLen)) || kb.startsWith(ka.slice(0, prefixLen)))) {
    return true;
  }
  return false;
}

export function mergeSession(existingTurns: TimelineTurn[], incomingTurns: TimelineTurn[]): { turns: TimelineTurn[]; changed: boolean } {
  if (!incomingTurns.length) return { turns: existingTurns, changed: false };
  if (!existingTurns.length) return { turns: incomingTurns, changed: true };

  const existingByLine = new Map<number, number>();
  const existingUserKeys: { idx: number; key: string; full: string; ms: number | null }[] = [];
  existingTurns.forEach((t, idx) => {
    if (typeof t.line_number === "number") existingByLine.set(t.line_number, idx);
    if (t.role === "user") existingUserKeys.push({ idx, key: normKey(t.content), full: fullKey(t), ms: toMs(t.created_at) });
  });

  const merged = [...existingTurns];
  let changed = false;

  const tryPairFollowingAssistant = (userIdx: number, nextInc: TimelineTurn | undefined): boolean => {
    if (!nextInc || nextInc.role !== "assistant") return false;
    if (typeof nextInc.line_number === "number" && existingByLine.has(nextInc.line_number)) {
      const exIdx = existingByLine.get(nextInc.line_number)!;
      if (lineNumberMatchesExisting(merged[exIdx]!, nextInc)) {
        return false; // let the existingByLine branch upgrade it directly on next iteration
      }
    }
    const nextCur = merged[userIdx + 1];
    if (!nextCur || nextCur.role !== "assistant") return false;
    const sameExchange =
      nextCur.line_number === undefined ||
      (typeof nextInc.line_number === "number" && nextCur.line_number === nextInc.line_number) ||
      assistantContentMatches(nextCur, nextInc);
    if (!sameExchange) return false;
    const res = mergeAssistantReply(nextCur, nextInc);
    if (res.changed) {
      merged[userIdx + 1] = res.next;
      changed = true;
    }
    if (typeof nextInc.line_number === "number") {
      existingByLine.set(nextInc.line_number, userIdx + 1);
    }
    return true;
  };

  for (let i = 0; i < incomingTurns.length; i++) {
    const inc = incomingTurns[i]!;
    if (typeof inc.line_number === "number" && existingByLine.has(inc.line_number)) {
      const idx = existingByLine.get(inc.line_number)!;
      const cur = merged[idx]!;
      if (lineNumberMatchesExisting(cur, inc)) {
        const incSteps = turnStepCount(inc);
        const curSteps = turnStepCount(cur);
        const betterContent = (inc.content?.length ?? 0) > (cur.content?.length ?? 0);
        const needsToolCallsUpgrade = Boolean(inc.toolCalls?.length) && !(Array.isArray(cur.toolCalls) && cur.toolCalls.length);
        const betterTools = incSteps > curSteps || needsToolCallsUpgrade;
        const needsThinking = Boolean(inc.thinking) && !cur.thinking;
        const adoptEarlierTime = shouldAdoptEarlierSessionTime(cur, inc);
        if (betterContent || betterTools || needsThinking || adoptEarlierTime) {
          const curMs = toMs(cur.created_at ?? null);
          const incMs = toMs(inc.created_at ?? null);
          const nextCreatedAt = adoptEarlierTime
            ? (inc.created_at ?? cur.created_at)
            : cur.role === "user"
              ? (cur.created_at ?? inc.created_at)
              : cur.created_at && !(incMs !== null && curMs !== null && incMs > curMs && (betterContent || betterTools))
                ? cur.created_at
                : (inc.created_at ?? cur.created_at);
          const next: TimelineTurn = {
            ...cur,
            content: (inc.content?.length ?? 0) >= (cur.content?.length ?? 0) ? inc.content : cur.content,
            created_at: nextCreatedAt,
            started_at: cur.started_at ?? inc.started_at,
            thinking: cur.thinking || inc.thinking,
            toolCalls: Array.isArray(cur.toolCalls) && cur.toolCalls.length && curSteps >= incSteps ? cur.toolCalls : inc.toolCalls ?? cur.toolCalls,
            images: cur.images ?? inc.images,
            attachments: cur.attachments ?? inc.attachments,
            task_id: cur.task_id ?? inc.task_id,
            duration_ms: cur.duration_ms ?? inc.duration_ms,
            agent_session_id: cur.agent_session_id ?? inc.agent_session_id,
          };
          if (next.toolCalls?.length) delete next.steps;
          merged[idx] = next;
          changed = true;
        }
        if (inc.role === "user" && tryPairFollowingAssistant(idx, incomingTurns[i + 1])) {
          i++;
        }
        continue;
      }
    }

    if (inc.role === "user") {
      const key = normKey(inc.content);
      const full = fullKey(inc);
      const ms = toMs(inc.created_at);
      let match: (typeof existingUserKeys)[number] | undefined;
      let bestDist = Infinity;
      for (const e of existingUserKeys) {
        if (e.key !== key) continue;
        if (e.full && full && e.full !== full) continue;
        const dist = e.ms === null || ms === null ? 0 : Math.abs(e.ms - ms);
        if (dist > MERGE_MATCH_WINDOW_MS) continue;
        const curLn = merged[e.idx]?.line_number;
        if (dist > EXACT_COPY_MS && typeof inc.line_number === "number" && typeof curLn === "number" && curLn !== inc.line_number) continue;
        if (dist < bestDist) {
          bestDist = dist;
          match = e;
        }
      }
      if (match) {
        if (typeof inc.line_number === "number" && merged[match.idx]!.line_number === undefined) {
          merged[match.idx] = { ...merged[match.idx]!, line_number: inc.line_number };
          existingByLine.set(inc.line_number, match.idx);
          changed = true;
        }
        if (tryPairFollowingAssistant(match.idx, incomingTurns[i + 1])) {
          i++;
        }
        continue;
      }
    }

    // Avoid tail duplication by fingerprint, but NEVER suppress distinct line_number turns (e.g. generic
    // "已完成 1 步工具调用。" placeholders) or turns separated by more than MERGE_MATCH_WINDOW_MS.
    const fp = turnFingerprint(inc);
    const incMs = toMs(inc.created_at ?? null);
    const tailStart = Math.max(0, merged.length - 6);
    let tailDupIdx = -1;
    for (let k = tailStart; k < merged.length; k++) {
      const t = merged[k]!;
      if (turnFingerprint(t) !== fp) continue;
      if (typeof inc.line_number === "number" && typeof t.line_number === "number" && t.line_number !== inc.line_number) {
        continue;
      }
      const tMs = toMs(t.created_at ?? null);
      if (incMs !== null && tMs !== null && Math.abs(incMs - tMs) > MERGE_MATCH_WINDOW_MS) {
        continue;
      }
      tailDupIdx = k;
      break;
    }
    if (tailDupIdx >= 0) {
      const cur = merged[tailDupIdx]!;
      if (cur.role === "assistant" && inc.role === "assistant") {
        const res = mergeAssistantReply(cur, inc);
        if (res.changed) {
          merged[tailDupIdx] = res.next;
          changed = true;
        }
        if (typeof inc.line_number === "number" && !existingByLine.has(inc.line_number)) {
          existingByLine.set(inc.line_number, tailDupIdx);
        }
      }
      continue;
    }

    merged.push(inc);
    if (typeof inc.line_number === "number") {
      existingByLine.set(inc.line_number, merged.length - 1);
    }
    if (inc.role === "user") {
      existingUserKeys.push({ idx: merged.length - 1, key: normKey(inc.content), full: fullKey(inc), ms: incMs });
    }
    changed = true;
  }

  return { turns: merged, changed };
}

/**
 * The conversation as the user lived it: no compaction summaries in the user's name, and turns in time order.
 * Merging appended any session turn it couldn't match at the end, so an older message (11-13) showed up after
 * today's (the user, 2026-12-03: "会话的历史消息显示不正常"). Each user turn and the replies after it move as one
 * group, ordered by the user turn's time; a group without a time stays after the one before it.
 * Any orphaned historical assistant turn whose timestamps are strictly earlier than the preceding user group
 * is detached and re-homed (or deduplicated) back to its true historical group (2026-12-18).
 * Any late-finishing assistant turn whose completion timestamp crosses subsequent user turns (e.g. mid-turn
 * steering during a long task) is placed in chronological order (or folded if duplicate), and multi-reply
 * groups are sorted chronologically so timeline timestamps never jump backwards (2026-12-20).
 */
export function normalizeTimeline(input: TimelineTurn[]): { turns: TimelineTurn[]; changed: boolean } {
  let turns = input;
  // A reply copied from the session while memento's run of it was going, left beside the run's own reply (the same
  // session line on both after the next sync): the run's reply is the one kept (2026-12-04). Match identity as well
  // as line_number so post-compaction line reuse hours later is never dropped.
  const runTurnsByLine = new Map<number, TimelineTurn[]>();
  for (const t of turns) {
    if (t.role === "assistant" && t.task_id && typeof t.line_number === "number") {
      const list = runTurnsByLine.get(t.line_number);
      if (list) list.push(t);
      else runTurnsByLine.set(t.line_number, [t]);
    }
  }
  // A session's injected instructions taken for the user's message, or Memento's context/media wrappers left ahead
  // of the question ("为什么 codex、workbuddy 回答时会把 AGENTS.md instructions 带出来", 2026-12-09;
  // "为什么app里的时间线有的不是按顺序来的啊", 2026-12-20)
  let cleanedCount = 0;
  const cleanedTurns: TimelineTurn[] = [];
  for (const t of turns) {
    if (t.role === "user" && typeof t.content === "string") {
      if (isAgentInjectedMessage(t.content)) {
        cleanedCount++;
        continue;
      }
      const stripped = stripInjectedContext(t.content).trim();
      if (isAgentInjectedMessage(stripped)) {
        cleanedCount++;
        continue;
      }
      if (stripped !== t.content.trim() || stripped !== t.content) {
        const strippedChanged = stripped !== t.content;
        if (strippedChanged) {
          const hasMedia =
            (Array.isArray(t.images) && t.images.length > 0) ||
            (Array.isArray(t.attachments) && t.attachments.length > 0);
          // Only mark changed when injected content was actually removed (don't churn pure whitespace-only edits)
          const rawWithoutWs = t.content.trim();
          if (stripped !== rawWithoutWs) {
            cleanedCount++;
            if (!stripped && !hasMedia) continue;
            cleanedTurns.push({ ...t, content: stripped });
            continue;
          }
        }
      }
    }
    cleanedTurns.push(t);
  }
  turns = cleanedTurns;
  const kept = turns.filter(
    (t) =>
      !(t.role === "user" && isCompactSummaryText(String(t.content ?? ""))) &&
      !(
        t.role === "assistant" &&
        !t.task_id &&
        typeof t.line_number === "number" &&
        (runTurnsByLine.get(t.line_number)?.some((rt) => lineNumberMatchesExisting(rt, t)) ?? false)
      ),
  );
  let changed = cleanedCount > 0 || kept.length !== turns.length;
  const groups: { ms: number; idx: number; turns: TimelineTurn[] }[] = [];
  const detachedAssistants: { turn: TimelineTurn; anchorMs: number; origIdx: number }[] = [];
  let lastMs = -Infinity;
  for (let origIdx = 0; origIdx < kept.length; origIdx++) {
    const t = kept[origIdx]!;
    if (t.role === "user" || !groups.length) {
      const ms = toMs(t.created_at ?? null) ?? lastMs;
      groups.push({ ms, idx: groups.length, turns: [t] });
      lastMs = ms;
    } else {
      const curGroup = groups[groups.length - 1]!;
      const startedMs = toMs(t.started_at ?? null);
      const createdMs = toMs(t.created_at ?? null);
      const curHeadLn = curGroup.turns[0]?.role === "user" && typeof curGroup.turns[0].line_number === "number" ? curGroup.turns[0].line_number : null;
      const startedMatchesCurGroup =
        startedMs !== null && Number.isFinite(curGroup.ms) && Math.abs(startedMs - curGroup.ms) <= EXACT_COPY_MS;
      const effectiveMs = Math.max(startedMs ?? -Infinity, createdMs ?? -Infinity);
      const earlierLineAndTime =
        createdMs !== null &&
        createdMs < curGroup.ms - EXACT_COPY_MS &&
        typeof t.line_number === "number" &&
        curHeadLn !== null &&
        t.line_number < curHeadLn;
      const earlierStartAndCreated =
        createdMs !== null &&
        createdMs < curGroup.ms - EXACT_COPY_MS &&
        startedMs !== null &&
        startedMs < curGroup.ms - MERGE_MATCH_WINDOW_MS;
      const bothSessionSameClock =
        groups.length > 1 &&
        !startedMatchesCurGroup &&
        createdMs !== null &&
        createdMs < curGroup.ms - EXACT_COPY_MS &&
        typeof t.line_number === "number" &&
        curHeadLn !== null &&
        !t.task_id &&
        !curGroup.turns[0]?.task_id &&
        !curGroup.turns.some((x) => Boolean(x.task_id) || Boolean(x.execution_mode));
      if (
        t.role === "assistant" &&
        Number.isFinite(curGroup.ms) &&
        Number.isFinite(effectiveMs) &&
        (effectiveMs < curGroup.ms - MERGE_MATCH_WINDOW_MS || earlierLineAndTime || earlierStartAndCreated || bothSessionSameClock)
      ) {
        const detachAnchor =
          bothSessionSameClock && (startedMs === null || startedMs > createdMs! + EXACT_COPY_MS)
            ? createdMs!
            : (startedMs ?? createdMs!);
        detachedAssistants.push({ turn: t, anchorMs: detachAnchor, origIdx });
        changed = true;
        continue;
      }
      curGroup.turns.push(t);
    }
  }
  const sorted = [...groups].sort((a, b) => a.ms - b.ms || a.idx - b.idx);
  if (sorted.some((g, i) => g !== groups[i])) changed = true;
  // The same question twice: the run memento started for a message that went into the agent's turn instead
  // (stopped, "⏹ 任务已被用户停止") and the session's own copy with the real reply (the user, 2026-12-03: "回复收到了两次")
  const deduped: typeof sorted = [];
  for (const g of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && sameQuestion(prev, g)) {
      deduped[deduped.length - 1] = combineGroups(prev, g);
      changed = true;
      continue;
    }
    deduped.push(g);
  }

  // Re-home any detached historical assistant turns back to their true historical group (or fold into an existing reply).
  if (detachedAssistants.length) {
    detachedAssistants.sort(
      (a, b) =>
        a.anchorMs - b.anchorMs ||
        (a.turn.line_number ?? Infinity) - (b.turn.line_number ?? Infinity) ||
        a.origIdx - b.origIdx,
    );
    for (const { turn, anchorMs } of detachedAssistants) {
      let target: (typeof deduped)[number] | null = null;
      if (typeof turn.line_number === "number") {
        let bestLn = -Infinity;
        for (const g of deduped) {
          const u = g.turns[0];
          const uLn = u?.role === "user" && typeof u.line_number === "number" ? u.line_number : null;
          if (
            uLn !== null &&
            uLn < turn.line_number &&
            Number.isFinite(g.ms) &&
            g.ms <= anchorMs + EXACT_COPY_MS &&
            anchorMs - g.ms <= MERGE_MATCH_WINDOW_MS
          ) {
            if (uLn > bestLn) {
              bestLn = uLn;
              target = g;
            }
          }
        }
      }
      if (!target) {
        for (const g of deduped) {
          if (Number.isFinite(g.ms) && g.ms <= anchorMs + 2000) {
            target = g;
          }
        }
      }
      if (!target) {
        let bestDist = Infinity;
        for (const g of deduped) {
          if (!Number.isFinite(g.ms)) continue;
          const dist = Math.abs(g.ms - anchorMs);
          if (dist <= MERGE_MATCH_WINDOW_MS && dist < bestDist) {
            bestDist = dist;
            target = g;
          }
        }
      }
      if (!target) {
        deduped.unshift({ ms: anchorMs, idx: -1, turns: [turn] });
        continue;
      }

      // Check whether target group already has this reply (same line_number or matching run/session reply)
      const existingIdx = target.turns.findIndex((ex) => {
        if (ex.role !== "assistant") return false;
        if (typeof turn.line_number === "number" && ex.line_number === turn.line_number) return true;
        if (assistantContentMatches(ex, turn)) return true;
        return false;
      });
      if (existingIdx >= 0) {
        const ex = target.turns[existingIdx]!;
        const preferTurnAsBase = !ex.task_id && Boolean(turn.task_id);
        const res = preferTurnAsBase ? mergeAssistantReply(turn, ex) : mergeAssistantReply(ex, turn);
        target.turns[existingIdx] = res.next;
      } else {
        // Insert into target group's assistant turns in chronological / line_number order
        const headIsUser = target.turns[0]?.role === "user";
        const startPos = headIsUser ? 1 : 0;
        let insertAt = target.turns.length;
        const turnCreatedMs = toMs(turn.created_at ?? null) ?? anchorMs;
        for (let k = startPos; k < target.turns.length; k++) {
          const cur = target.turns[k]!;
          if (typeof turn.line_number === "number" && typeof cur.line_number === "number") {
            if (turn.line_number < cur.line_number) {
              insertAt = k;
              break;
            }
            continue;
          }
          const curMs = toMs(cur.created_at ?? null);
          if (curMs !== null && turnCreatedMs < curMs) {
            insertAt = k;
            break;
          }
        }
        target.turns.splice(insertAt, 0, turn);
      }
    }
  }

  // Relocate late-finishing non-user turns whose completion timestamp crosses subsequent user turns (e.g. mid-turn
  // steering during a long task or hung run replies). Two-pass pull-then-place guarantees monotonic timestamps and
  // idempotence across repeated normalizeTimeline runs.
  const lateTurns: { turn: TimelineTurn; ms: number; fromGroupIdx: number; origPos: number }[] = [];
  let lateSeq = 0;
  for (let gi = 0; gi < deduped.length - 1; gi++) {
    const g = deduped[gi]!;
    const nextGroupMs = deduped[gi + 1]!.ms;
    if (!Number.isFinite(nextGroupMs)) continue;
    const hasUserHead = g.turns[0]?.role === "user";
    const startPos = hasUserHead ? 1 : 0;
    if (g.turns.length <= startPos) continue;
    const stay: TimelineTurn[] = hasUserHead ? [g.turns[0]!] : [];
    for (let k = startPos; k < g.turns.length; k++) {
      const r = g.turns[k]!;
      const rMs = toMs(r.created_at ?? null);
      if (rMs !== null && rMs > nextGroupMs + EXACT_COPY_MS) {
        lateTurns.push({ turn: r, ms: rMs, fromGroupIdx: gi, origPos: lateSeq++ });
        changed = true;
      } else {
        stay.push(r);
      }
    }
    g.turns = stay;
  }

  if (lateTurns.length) {
    lateTurns.sort((a, b) => a.ms - b.ms || a.origPos - b.origPos);
    for (const { turn, ms, fromGroupIdx } of lateTurns) {
      let targetIdx = fromGroupIdx + 1;
      for (let k = fromGroupIdx + 1; k < deduped.length; k++) {
        const gMs = deduped[k]!.ms;
        if (Number.isFinite(gMs) && gMs <= ms + EXACT_COPY_MS) {
          targetIdx = k;
        }
      }

      // First check whether any intervening/target group already contains a duplicate of this assistant reply
      let folded = false;
      if (turn.role === "assistant") {
        for (let k = fromGroupIdx + 1; k <= targetIdx && !folded; k++) {
          const g = deduped[k]!;
          const exIdx = g.turns.findIndex((ex) => {
            if (ex.role !== "assistant") return false;
            if (typeof turn.line_number === "number" && ex.line_number === turn.line_number) return true;
            if (!assistantContentMatches(ex, turn)) return false;
            const oneRunOneSession =
              (Boolean(ex.task_id) && !turn.task_id) ||
              (Boolean(turn.task_id) && !ex.task_id);
            return oneRunOneSession || (fullKey(ex) !== "" && fullKey(ex) === fullKey(turn));
          });
          if (exIdx >= 0) {
            const ex = g.turns[exIdx]!;
            const exMs = toMs(ex.created_at ?? null);
            const preferTurnAsBase = !ex.task_id && Boolean(turn.task_id);
            const mergedReply = preferTurnAsBase ? mergeAssistantReply(turn, ex).next : mergeAssistantReply(ex, turn).next;
            // Keep the earlier in-place timestamp when ex already fits chronologically inside group k
            if (exMs !== null && exMs < ms && (!Number.isFinite(g.ms) || exMs >= g.ms - 10_000)) {
              mergedReply.created_at = ex.created_at;
            }
            g.turns[exIdx] = mergedReply;
            folded = true;
          }
        }
      }

      if (!folded) {
        deduped[targetIdx]!.turns.push(turn);
      }
    }
  }

  // Deduplicate duplicate assistant replies and ensure non-user turns within each group are ordered chronologically.
  for (const g of deduped) {
    const hasUserHead = g.turns[0]?.role === "user";
    const replies = hasUserHead ? g.turns.slice(1) : g.turns;
    if (replies.length < 2) continue;
    const outReplies: TimelineTurn[] = [];
    let groupChanged = false;
    for (const r of replies) {
      if (r.role !== "assistant") {
        outReplies.push(r);
        continue;
      }
      const dupIdx = outReplies.findIndex((ex) => {
        if (ex.role !== "assistant") return false;
        if (typeof r.line_number === "number" && ex.line_number === r.line_number) return true;
        const oneRunOneSession =
          (Boolean(ex.task_id) && !r.task_id && typeof r.line_number === "number") ||
          (Boolean(r.task_id) && !ex.task_id && typeof ex.line_number === "number");
        if (oneRunOneSession && assistantContentMatches(ex, r)) return true;
        return false;
      });
      if (dupIdx >= 0) {
        const ex = outReplies[dupIdx]!;
        const preferRAsBase = !ex.task_id && Boolean(r.task_id);
        outReplies[dupIdx] = preferRAsBase ? mergeAssistantReply(r, ex).next : mergeAssistantReply(ex, r).next;
        groupChanged = true;
      } else {
        outReplies.push(r);
      }
    }
    const indexed = outReplies.map((turn, idx) => ({
      turn,
      idx,
      ms: toMs(turn.created_at ?? null) ?? toMs(turn.started_at ?? null) ?? Infinity,
    }));
    const sortedReplies = [...indexed].sort((a, b) => a.ms - b.ms || a.idx - b.idx);
    if (sortedReplies.some((item, i) => item !== indexed[i])) {
      groupChanged = true;
    }
    if (groupChanged) {
      g.turns = hasUserHead ? [g.turns[0]!, ...sortedReplies.map((s) => s.turn)] : sortedReplies.map((s) => s.turn);
      changed = true;
    }
  }

  return { turns: changed ? deduped.flatMap((g) => g.turns) : input, changed };
}

const STOPPED_REPLY_RE = /^\s*⏹/;

const EXACT_COPY_MS = 2000;

const fullKey = (t: TimelineTurn | undefined) => cleanText(stripInjectedContext(String(t?.content ?? ""))).replace(/\s+/g, " ").trim();

/**
 * The same message stored twice, and only that: (1) the same text at the same moment (a session re-read
 * under new line numbers was appended again), or (2) memento's run of a question and the session's copy of
 * it (memento's run user turn has no line_number while the session copy has one), within the merge window.
 * Two session lines, or two runs, at different moments are two messages even with the same words ("继续" twice):
 * an earlier version compared only the first 80 characters and folded different subagent prompts into one (2026-12-03).
 */
function sameQuestion(a: { ms: number; turns: TimelineTurn[] }, b: { ms: number; turns: TimelineTurn[] }): boolean {
  const ua = a.turns[0];
  const ub = b.turns[0];
  if (ua?.role !== "user" || ub?.role !== "user") return false;
  const key = fullKey(ua);
  if (!key || key !== fullKey(ub)) return false;
  if (!Number.isFinite(a.ms) || !Number.isFinite(b.ms)) return false;
  const apart = Math.abs(a.ms - b.ms);
  if (apart <= EXACT_COPY_MS) return true;
  // Memento saves task_id on the assistant turn (not the user turn), and never assigns line_number to its own run turn.
  const fromRun = (g: { turns: TimelineTurn[] }) => typeof g.turns[0]?.line_number !== "number";
  const fromSession = (g: { turns: TimelineTurn[] }) =>
    typeof g.turns[0]?.line_number === "number" &&
    !g.turns[0]?.task_id &&
    !g.turns.slice(1).some((r) => Boolean(r.task_id));
  const runAndCopy = (fromRun(a) && fromSession(b)) || (fromRun(b) && fromSession(a));
  if (!runAndCopy || apart > MERGE_MATCH_WINDOW_MS) return false;
  // If more than 30s apart and both sides already carry distinct non-stopped substantive replies, treat as two separate turns.
  if (apart > 30_000 && a.turns.length > 1 && b.turns.length > 1) {
    const ra = a.turns[1]!;
    const rb = b.turns[1]!;
    const aSubstantive = ra.role === "assistant" && !STOPPED_REPLY_RE.test(String(ra.content ?? "")) && String(ra.content ?? "").trim().length > 0;
    const bSubstantive = rb.role === "assistant" && !STOPPED_REPLY_RE.test(String(rb.content ?? "")) && String(rb.content ?? "").trim().length > 0;
    if (aSubstantive && bSubstantive && !assistantContentMatches(ra, rb)) return false;
  }
  return true;
}

/** One question with the fuller of the two replies; ids either copy had are kept. */
function combineGroups(a: { ms: number; idx: number; turns: TimelineTurn[] }, b: { ms: number; idx: number; turns: TimelineTurn[] }) {
  const [ua, ...ra] = a.turns;
  const [ub, ...rb] = b.turns;
  const user: TimelineTurn = {
    ...ub!,
    ...ua!,
    line_number: ua!.line_number ?? ub!.line_number,
    task_id: ua!.task_id ?? ub!.task_id,
    images: ua!.images ?? ub!.images,
    attachments: ua!.attachments ?? ub!.attachments,
  };
  const worth = (rs: TimelineTurn[]) => rs.filter((r) => !STOPPED_REPLY_RE.test(String(r.content ?? ""))).reduce((n, r) => n + String(r.content ?? "").length + turnStepCount(r) * 50, 0);
  const replies = worth(rb) > worth(ra) ? [...rb] : [...ra];
  const other = worth(rb) > worth(ra) ? ra : rb;
  if (replies[0] && other[0]) {
    const preferEarlierTime = shouldAdoptEarlierSessionTime(replies[0], other[0]);
    replies[0] = {
      ...replies[0],
      line_number: replies[0].line_number ?? other[0].line_number,
      task_id: replies[0].task_id ?? other[0].task_id,
      duration_ms: replies[0].duration_ms ?? other[0].duration_ms,
      ...(preferEarlierTime && other[0].created_at ? { created_at: other[0].created_at } : {}),
    };
  }
  for (const extra of other.slice(1)) {
    if (extra.role === "assistant" && STOPPED_REPLY_RE.test(String(extra.content ?? ""))) continue;
    const dup = replies.some(
      (ex) =>
        ex.role === extra.role &&
        ((typeof extra.line_number === "number" && ex.line_number === extra.line_number) ||
          (extra.role === "assistant" && assistantContentMatches(ex, extra))),
    );
    if (!dup) replies.push(extra);
  }
  return { ms: Math.min(a.ms, b.ms), idx: a.idx, turns: [user, ...replies] };
}

function firstTurnDiffIndex(prev: TimelineTurn[], next: TimelineTurn[]): number {
  const minLen = Math.min(prev.length, next.length);
  for (let i = 0; i < minLen; i++) {
    if (prev[i] === next[i]) continue;
    try {
      if (JSON.stringify(prev[i]) === JSON.stringify(next[i])) continue;
    } catch (diagErr) {
      logServerDiagIfUnexpected("session-timeline.firstTurnDiffIndex.L884", diagErr);
    }
    return i;
  }
  return minLen;
}

function computeTimelineMerge(currentTurns: TimelineTurn[], incoming: TimelineTurn[]): {
  merged: TimelineTurn[];
  changed: boolean;
  diffStart: number;
} {
  if (!incoming.length) {
    return { merged: currentTurns, changed: false, diffStart: currentTurns.length };
  }
  const mergedRaw = mergeSession(currentTurns, incoming);
  const normalized = normalizeTimeline(mergedRaw.turns);
  const slimmed = slimOlderTurnsForStorage(normalized.turns);
  const merged = slimmed.turns;
  const rawChanged = mergedRaw.changed || normalized.changed || slimmed.changed;
  if (!rawChanged) {
    return { merged: currentTurns, changed: false, diffStart: currentTurns.length };
  }
  const diffStart = firstTurnDiffIndex(currentTurns, merged);
  const changed = diffStart < currentTurns.length || merged.length !== currentTurns.length;
  return { merged, changed, diffStart };
}

export async function syncConversation(
  db: Db,
  convId: string,
  opts: { docId?: string | null; sessionId?: string | null; machineId?: string | null; redis?: Redis | null } = {},
): Promise<boolean> {
  // Fast metadata-only precheck: NEVER touch the multi-MB TOASTed `turns` column unless the source doc hash changed.
  const [conv] = await db
    .select({
      id: askConversations.id,
      title: askConversations.title,
      userId: askConversations.userId,
      config: askConversations.config,
      turnsStorage: askConversations.turnsStorage,
      messageCount: askConversations.messageCount,
      updatedAt: askConversations.updatedAt,
    })
    .from(askConversations)
    .where(eq(askConversations.id, convId))
    .limit(1);
  if (!conv) return false;
  const cfg = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
  const sid = opts.sessionId || (typeof cfg.session_id === "string" ? cfg.session_id : null) || (typeof cfg.agent_session_id === "string" ? cfg.agent_session_id : null);

  let docId = opts.docId ?? (typeof cfg.document_id === "string" ? cfg.document_id : null);
  let docTitle: string | null = null;
  let docHash: string | null = null;
  let docToolId = "agent";

  if (!docId && sid) {
    const conds = [
      eq(documents.category, "conversation"),
      sql`(${documents.metadata}->>'session_id' = ${sid} OR ${documents.metadata}->>'cascade_id' = ${sid} OR ${documents.relativePath} LIKE ${`%${sid}%`})`,
    ];
    if (conv.userId) {
      const mids = (await db.select({ id: machines.id }).from(machines).where(eq(machines.userId, conv.userId))).map((m) => m.id);
      if (mids.length) conds.push(inArray(documents.machineId, mids));
    }
    const [doc] = await db
      .select({ id: documents.id, title: documents.title, contentHash: documents.contentHash, toolId: documents.toolId })
      .from(documents)
      .where(and(...conds))
      .orderBy(desc(documents.syncedAt))
      .limit(1);
    if (doc) {
      docId = doc.id;
      docTitle = doc.title;
      docHash = doc.contentHash;
      docToolId = doc.toolId || "agent";
    }
  } else if (docId) {
    const [doc] = await db
      .select({ id: documents.id, title: documents.title, contentHash: documents.contentHash, toolId: documents.toolId })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);
    if (doc) {
      docTitle = doc.title;
      docHash = doc.contentHash;
      docToolId = doc.toolId || "agent";
    }
  }

  if (!docId) return false;
  const docTitleClean = docTitle ? docTitle.trim() : "";
  const validDocTitle = Boolean(docTitleClean) && !isJunkOrUuidTitle(docTitleClean, sid);
  const prevSyncedTitle = typeof cfg._synced_doc_title === "string" ? cfg._synced_doc_title : null;
  const nativeTitleChanged = validDocTitle && prevSyncedTitle !== null && prevSyncedTitle !== docTitleClean && docTitleClean !== conv.title;
  const needsJunkTitleHeal = validDocTitle && (isJunkOrUuidTitle(conv.title, sid) || conv.title === "新对话");
  if (docHash && cfg._timeline_hash === docHash && cfg._timeline_fmt === TIMELINE_FMT_VERSION && !nativeTitleChanged && !needsJunkTitleHeal) {
    return false;
  }

  // Fetch source messages & pre-compute turn merge OUTSIDE the `FOR UPDATE` row lock so the lock
  // window only covers snapshot verification and tail-diff persistence (not full-turn read + CPU merge).
  const rows = await db
    .select({
      lineNumber: conversationMessages.lineNumber,
      role: conversationMessages.role,
      messageType: conversationMessages.messageType,
      content: conversationMessages.content,
      metadata: conversationMessages.metadata,
      timestamp: conversationMessages.timestamp,
    })
    .from(conversationMessages)
    .where(eq(conversationMessages.documentId, docId))
    .orderBy(asc(conversationMessages.lineNumber));

  if (!rows.length && !nativeTitleChanged && !needsJunkTitleHeal) return false;
  const incoming = rows.length ? messagesToTurns(rows, docToolId) : [];
  const hash = docHash || createHash("sha1").update(String(rows.length)).digest("hex");

  const preSnapshot = {
    turnsStorage: conv.turnsStorage,
    messageCount: conv.messageCount,
    updatedAt: conv.updatedAt,
    timelineHash: cfg._timeline_hash,
  };
  let preloadedTurns: TimelineTurn[] | null = null;
  let precomputed: { merged: TimelineTurn[]; changed: boolean; diffStart: number } | null = null;
  if (incoming.length) {
    preloadedTurns = (await loadConversationTurns(db, convId, conv.turnsStorage)) as TimelineTurn[];
    precomputed = computeTimelineMerge(preloadedTurns, incoming);
  }

  const outcome = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        title: askConversations.title,
        userId: askConversations.userId,
        config: askConversations.config,
        turnsStorage: askConversations.turnsStorage,
        messageCount: askConversations.messageCount,
        updatedAt: askConversations.updatedAt,
      })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!locked) return { changed: false, titleUpdated: false, title: null as string | null, userId: null as string | null };

    const latestCfg = (locked.config && typeof locked.config === "object" ? locked.config : {}) as Record<string, unknown>;
    const latestPrevSyncedTitle = typeof latestCfg._synced_doc_title === "string" ? latestCfg._synced_doc_title : null;
    const latestNativeTitleChanged =
      validDocTitle && latestPrevSyncedTitle !== null && latestPrevSyncedTitle !== docTitleClean && docTitleClean !== locked.title;
    const latestNeedsJunkTitleHeal = validDocTitle && (isJunkOrUuidTitle(locked.title, sid) || locked.title === "新对话");
    if (
      docHash &&
      latestCfg._timeline_hash === docHash &&
      latestCfg._timeline_fmt === TIMELINE_FMT_VERSION &&
      !latestNativeTitleChanged &&
      !latestNeedsJunkTitleHeal
    ) {
      return { changed: false, titleUpdated: false, title: null as string | null, userId: locked.userId };
    }

    let merged: TimelineTurn[] = [];
    let changed = false;
    let diffStart = 0;
    let prevCount = locked.messageCount ?? 0;

    if (incoming.length) {
      const snapshotStillValid =
        precomputed !== null &&
        preloadedTurns !== null &&
        locked.turnsStorage === preSnapshot.turnsStorage &&
        locked.messageCount === preSnapshot.messageCount &&
        locked.updatedAt === preSnapshot.updatedAt &&
        latestCfg._timeline_hash === preSnapshot.timelineHash;

      if (snapshotStillValid) {
        merged = precomputed!.merged;
        changed = precomputed!.changed;
        diffStart = precomputed!.diffStart;
        prevCount = preloadedTurns!.length;
      } else {
        const currentTurns = (await loadConversationTurns(tx, convId, locked.turnsStorage)) as TimelineTurn[];
        const res = computeTimelineMerge(currentTurns, incoming);
        merged = res.merged;
        changed = res.changed;
        diffStart = res.diffStart;
        prevCount = currentTurns.length;
      }
    }

    const nextCfg: Record<string, unknown> = {
      ...latestCfg,
      document_id: docId,
      _timeline_hash: hash,
      _timeline_fmt: TIMELINE_FMT_VERSION,
      ...(validDocTitle ? { _synced_doc_title: docTitleClean } : {}),
    };
    const patch: Partial<typeof askConversations.$inferInsert> = { config: withoutNul(nextCfg) };
    let titleUpdated = false;
    let nextTitle: string | null = null;

    if (latestNeedsJunkTitleHeal || latestNativeTitleChanged) {
      nextTitle = docTitleClean.slice(0, 500);
      patch.title = nextTitle;
      patch.updatedAt = new Date().toISOString();
      titleUpdated = true;
    }

    if (changed) {
      patch.updatedAt = new Date().toISOString();
      await replaceConversationTurnsTx(tx, convId, merged, patch, {
        startIndex: diffStart,
        previousCount: prevCount,
        alreadyInTable: locked.turnsStorage === TURNS_STORAGE_TABLE,
      });
    } else {
      await tx.update(askConversations).set(patch).where(eq(askConversations.id, convId));
    }
    return { changed, titleUpdated, title: nextTitle, userId: locked.userId };
  });

  if ((outcome.changed || outcome.titleUpdated) && outcome.userId) {
    if (opts.redis) {
      await cacheDeletePrefix(opts.redis, `ask_conv_list:${outcome.userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("session-timeline.syncConversation.L1110", diagErr); });
    }
    publishEvent("ask_conversation_synced", { conversation_id: convId, ...(outcome.titleUpdated ? { title: outcome.title } : {}) }, outcome.userId);
  }
  return outcome.changed || outcome.titleUpdated;
}

/**
 * Propagates a native CLI / Desktop session rename into Memento's `documents` and linked `ask_conversations`
 * (reverse half of bidirectional rename), busting caches and pushing `ask_conversation_synced` live.
 */
export async function syncNativeSessionTitle(
  db: Db,
  redis: Redis | null | undefined,
  opts: {
    userId: string | null;
    machineId?: string | null;
    toolId: string;
    sessionId: string;
    title: string;
  },
): Promise<{ docsUpdated: number; convsUpdated: number }> {
  const sid = opts.sessionId.trim();
  const cleanTitle = opts.title.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
  if (!sid || !cleanTitle || isJunkOrUuidTitle(cleanTitle, sid)) {
    return { docsUpdated: 0, convsUpdated: 0 };
  }
  const nowIso = new Date().toISOString();
  const docConds = [
    eq(documents.toolId, opts.toolId),
    or(sql`${documents.metadata}->>'session_id' = ${sid}`, sql`${documents.metadata}->>'cascade_id' = ${sid}`),
  ];
  if (opts.machineId) docConds.push(eq(documents.machineId, opts.machineId));
  const updatedDocs = await db
    .update(documents)
    .set({ title: cleanTitle, updatedAt: nowIso })
    .where(and(...docConds, sql`COALESCE(${documents.title}, '') <> ${cleanTitle}`))
    .returning({ id: documents.id });

  let convsUpdated = 0;
  if (opts.userId) {
    const convRows = await db
      .select({ id: askConversations.id, title: askConversations.title, config: askConversations.config })
      .from(askConversations)
      .where(
        and(
          eq(askConversations.userId, opts.userId),
          or(sql`${askConversations.config}->>'session_id' = ${sid}`, sql`${askConversations.config}->>'agent_session_id' = ${sid}`),
        ),
      )
      .limit(20);
    for (const conv of convRows) {
      const cfg = { ...((conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>) };
      if ((conv.title ?? "").trim() === cleanTitle && cfg._synced_doc_title === cleanTitle) continue;
      cfg._synced_doc_title = cleanTitle;
      await db
        .update(askConversations)
        .set({ title: cleanTitle, config: withoutNul(cfg), updatedAt: nowIso })
        .where(eq(askConversations.id, conv.id));
      convsUpdated++;
      publishEvent("ask_conversation_synced", { conversation_id: conv.id, title: cleanTitle }, opts.userId);
    }
    if (convsUpdated > 0 && redis) {
      await cacheDeletePrefix(redis, `ask_conv_list:${opts.userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("session-timeline.syncNativeSessionTitle.L1173", diagErr); });
    }
    if (updatedDocs.length > 0 && redis) {
      await cacheDeletePrefix(redis, `project:conv:v3:${opts.userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("session-timeline.syncNativeSessionTitle.projectConvBust", diagErr); });
    }
  }
  return { docsUpdated: updatedDocs.length, convsUpdated };
}

export async function syncQuietly(
  db: Db,
  convId: string,
  opts?: { docId?: string | null; sessionId?: string | null; redis?: Redis | null },
): Promise<boolean> {
  try {
    // A reply memento is running in this conversation is in the session file too: synced now, it shows as a
    // finished reply while the run (its stop button, the Dynamic Island) still goes. The run saves its own turns;
    // the next sync after it merges anything else (2026-12-04)
    if (await runningInConversation(convId)) return false;
    return await syncConversation(db, convId, opts);
  } catch {
    return false;
  }
}

async function runningInConversation(convId: string): Promise<boolean> {
  try {
    const { askRuns } = await import("./ask-runs");
    const run = await askRuns.getForConversation(convId);
    return Boolean(run && !run.done);
  } catch {
    return false;
  }
}

const scheduledSyncs = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleForDocument(db: Db, docId: string, sessionId?: string | null, redis?: Redis | null): void {
  if (!sessionId) return;
  const key = `${docId}:${sessionId}`;
  const prev = scheduledSyncs.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    scheduledSyncs.delete(key);
    void (async () => {
      try {
        const convs = await db
          .select({ id: askConversations.id })
          .from(askConversations)
          .where(
            sql`(${askConversations.config}->>'session_id' = ${sessionId} OR ${askConversations.config}->>'agent_session_id' = ${sessionId} OR ${askConversations.config}->>'document_id' = ${docId})`,
          )
          .limit(5);
        for (const c of convs) {
          await syncQuietly(db, c.id, { docId, sessionId, redis });
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("session-timeline.timer.L1226", diagErr);
      }
    })();
  }, SYNC_DEBOUNCE_MS);
  timer.unref?.();
  scheduledSyncs.set(key, timer);
}
