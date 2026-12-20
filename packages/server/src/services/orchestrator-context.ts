// Context budgeting, history compression & loop compaction for Ask/Orchestrator
// (server/server/services/orchestrator_context.py).
import type { Redis } from "ioredis";

import type { Settings } from "../config";
import { callPlainChat } from "./ai-provider";
import { cleanText, estimateTokens } from "./session-compactor";
import { logServerDiagIfUnexpected } from "../diag-log";

export const AI_CONTEXT_WINDOW_TOKENS = 128_000;
export const AI_HISTORY_BUDGET_TOKENS = 48_000;
export const AI_HISTORY_AUTO_COMPACT_TOKENS = 36_000;
export const AI_LOOP_BUDGET_TOKENS = 84_000;
export const AI_RECENT_VERBATIM_TURNS = 8;
export const AI_RECENT_TURN_MAX_CHARS = 6_000;
export const AI_TOOL_OUTPUT_OLD_MAX_CHARS = 800;

export interface HistoryTurn {
  role?: string;
  content?: string;
  thinking?: string;
  steps?: Record<string, unknown>[];
  created_at?: string | null;
  [k: string]: unknown;
}

export interface CompactState {
  summary?: string;
  covered_turns?: number;
  updated_at?: string;
  auto?: boolean;
}

const OVERFLOW_CUES = [
  "context_length_exceeded",
  "maximum context length",
  "context window",
  "too many tokens",
  "prompt is too long",
  "input is too long",
  "token limit",
  "max_prompt_tokens",
  "exceeds the maximum",
  "reduce the length of the messages",
  "request too large",
  "413",
];

export function isContextOverflowError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err ?? "").toLowerCase();
  return OVERFLOW_CUES.some((c) => msg.includes(c));
}

const BASE64_IMAGE_RE = /data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]{60,}/gi;

/**
 * Tokens of one OpenAI-format message or stored turn (orchestrator_context.estimate_message_tokens). The TS port
 * had its own guess: double the framing, a pasted image's base64 counted as text (one screenshot read as hundreds
 * of thousands of tokens, compacting too early), and a stored turn's tool calls (toolCalls) not counted at all
 * (found comparing against the Python tests, 2026-12-04).
 */
export function estimateMessageTokens(msg: Record<string, unknown>): number {
  let tokens = 6; // structural framing overhead
  const content = msg.content;
  if (typeof content === "string") {
    const cleaned = content.includes("data:image/") ? content.replace(BASE64_IMAGE_RE, "[image]") : content;
    tokens += estimateTokens(cleaned);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type === "text") tokens += estimateTokens(String(p.text ?? ""));
      else if (p.type === "image_url") tokens += 765;
    }
  }
  const calls = (msg.tool_calls ?? msg.toolCalls) as unknown;
  if (Array.isArray(calls)) {
    for (const tc of calls) {
      if (!tc || typeof tc !== "object") continue;
      const c = tc as Record<string, unknown>;
      const fn = c.function && typeof c.function === "object" ? (c.function as Record<string, unknown>) : null;
      if (fn) {
        tokens += estimateTokens(String(fn.name ?? ""));
        tokens += estimateTokens(String(fn.arguments ?? "")) + 8;
      } else {
        tokens += estimateTokens(String(c.name ?? ""));
        if (c.args) {
          try {
            tokens += estimateTokens(pyJsonPrefix(c.args, 1200));
          } catch (diagErr) {
            logServerDiagIfUnexpected("orchestrator-context.estimateMessageTokens.L88", diagErr);
          }
        }
        const res = c.result;
        if (res && typeof res === "object" && !Array.isArray(res)) {
          const r = res as Record<string, unknown>;
          tokens += estimateTokens(String(r.stdout || r.markdown || r.error || "").slice(0, 1200));
        }
      }
    }
  }
  return tokens;
}

/** Bounded Python-style `json.dumps(v, ensure_ascii=False)` prefix: stops at `maxChars` instead of serializing multi-MB payloads. */
function pyJsonPrefix(v: unknown, maxChars: number): string {
  let out = "";
  const seen = new WeakSet<object>();

  const write = (val: unknown): void => {
    if (out.length >= maxChars) return;
    if (val === null) {
      out += "null";
      return;
    }
    const t = typeof val;
    if (t === "boolean") {
      out += val ? "true" : "false";
      return;
    }
    if (t === "number") {
      out += Number.isFinite(val as number) ? String(val) : "null";
      return;
    }
    if (t === "string") {
      const s = val as string;
      const remaining = maxChars - out.length;
      out += JSON.stringify(s.length > remaining ? s.slice(0, remaining) : s);
      return;
    }
    if (t !== "object") return;
    const obj = val as Record<string, unknown>;
    if (typeof (obj as { toJSON?: unknown }).toJSON === "function") {
      write((obj as { toJSON: () => unknown }).toJSON());
      return;
    }
    if (seen.has(obj)) throw new TypeError("Converting circular structure to JSON");
    seen.add(obj);
    if (Array.isArray(obj)) {
      out += "[";
      for (let i = 0; i < obj.length && out.length < maxChars; i++) {
        if (i > 0) out += ", ";
        const item = obj[i];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") {
          out += "null";
        } else {
          write(item);
        }
      }
      if (out.length < maxChars) out += "]";
    } else {
      out += "{";
      let first = true;
      for (const [k, child] of Object.entries(obj)) {
        if (out.length >= maxChars) break;
        if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
        if (!first) out += ", ";
        first = false;
        out += `${JSON.stringify(k)}: `;
        write(child);
      }
      if (out.length < maxChars) out += "}";
    }
    seen.delete(obj);
  };

  write(v);
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

export function estimateMessagesTokens(messages: Record<string, unknown>[]): number {
  let total = 0;
  for (const m of messages) if (m && typeof m === "object") total += estimateMessageTokens(m);
  return total;
}

function clipForSummary(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, "") + "…" +
    text.slice(-(limit - head - 1)).replace(/^[\uDC00-\uDFFF]/, "");
}

function summarizeTurnForCompaction(t: HistoryTurn): string {
  const role = t.role === "assistant" ? "助手" : "用户";
  const text = cleanText(String(t.content || "")).trim();
  const limit = role === "用户" ? 1200 : 1800;
  const clipped = clipForSummary(text, limit);
  const tcCount = Array.isArray(t.toolCalls) ? t.toolCalls.length : 0;
  const stCount = Array.isArray(t.steps) ? t.steps.length : 0;
  const nTools = tcCount || stCount;
  const steps = nTools ? ` [调用了 ${nTools} 步工具]` : "";
  return `${role}${steps}: ${clipped}`;
}

function heuristicSummary(turns: HistoryTurn[], prevSummary?: string): string {
  const lines: string[] = [];
  if (prevSummary?.trim()) lines.push(prevSummary.trim().slice(0, 3000));
  const limit = Math.min(400, Math.floor((6000 - (lines[0]?.length ?? 0)) / Math.max(1, turns.length)) - 3);
  for (const t of turns) {
    const line = summarizeTurnForCompaction(t);
    if (line.length > 3) lines.push(`- ${clipForSummary(line, limit)}`);
  }
  return lines.join("\n").slice(0, 6000);
}

export async function compactAiConversation(
  settings: Settings,
  redis: Redis | null,
  turns: HistoryTurn[],
  opts: {
    user?: { llmSettings?: unknown } | null;
    existingState?: CompactState | null;
    keepRecent?: number;
    instruction?: string | null;
  } = {},
): Promise<{
  summary: string;
  covered_turns: number;
  kept_turns: number;
  before_tokens: number;
  after_tokens: number;
  state: CompactState;
}> {
  const keepRecent = Math.max(2, opts.keepRecent ?? AI_RECENT_VERBATIM_TURNS);
  const beforeTokens = turns.reduce((acc, t) => acc + estimateTokens(String(t.content || "")), 0);
  if (turns.length <= keepRecent) {
    const summary = opts.existingState?.summary || "";
    const state: CompactState = { summary, covered_turns: 0, updated_at: new Date().toISOString() };
    return { summary, covered_turns: 0, kept_turns: turns.length, before_tokens: beforeTokens, after_tokens: beforeTokens, state };
  }

  // Bound each request while preserving the tail of every turn. Never mark unsent turns covered.
  const cutoff = Math.min(turns.length - keepRecent, Math.max(0, opts.existingState?.covered_turns ?? 0) + 280);
  const prevCovered = Math.min(Math.max(0, Number(opts.existingState?.covered_turns ?? 0)), cutoff);
  const prevSummary = (opts.existingState?.summary || "").trim();
  const deltaTurns = turns.slice(prevCovered, cutoff);

  let summary = prevSummary;
  if (deltaTurns.length) {
    const perTurn = Math.floor(28_000 / deltaTurns.length) - 1;
    const transcript = deltaTurns.map(turn => clipForSummary(summarizeTurnForCompaction(turn), perTurn)).join("\n");
    const prompt = [
      "请将以下多轮对话历史压缩为高密度、可无缝续接的结构化记忆摘要（中文 Markdown，不超过 2200 字）。",
      "必须保留：1) 核心目标与已定方案；2) 关键文件路径、命令、配置、实体名与精确结论；3) 已完成事项与未完成待办；4) 用户明确提出的要求或纠偏。",
      opts.instruction?.trim() ? `额外侧重：${opts.instruction.trim()}` : "",
      prevSummary ? `\n【已有前序摘要】\n${prevSummary}` : "",
      `\n【新增对话片段（共 ${deltaTurns.length} 条）】\n${transcript}`,
    ]
      .filter(Boolean)
      .join("\n");

    const aiOut = await callPlainChat(
      settings,
      redis,
      [
        { role: "system", content: "你是对话上下文压缩专家，精准提炼事实、结论、代码路径与约束，绝不编造。" },
        { role: "user", content: prompt },
      ],
      { temperature: 0.2, maxTokens: 2000, timeoutSec: 90, user: opts.user, background: true },
    );
    summary = aiOut?.trim() || heuristicSummary(deltaTurns, prevSummary);
  }

  const kept = turns.slice(cutoff);
  const afterTokens = estimateTokens(summary) + kept.reduce((acc, t) => acc + estimateTokens(String(t.content || "")), 0);
  const state: CompactState = {
    summary,
    covered_turns: cutoff,
    updated_at: new Date().toISOString(),
  };
  return {
    summary,
    covered_turns: cutoff,
    kept_turns: kept.length,
    before_tokens: beforeTokens,
    after_tokens: afterTokens,
    state,
  };
}

export function trimAiTurns(turns: HistoryTurn[], budgetTokens = AI_HISTORY_BUDGET_TOKENS): Record<string, unknown>[] {
  const selected: Record<string, unknown>[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    const role = t.role === "assistant" ? "assistant" : "user";
    let text = cleanText(String(t.content || "")).trim();
    if (!text) continue;
    if (text.length > AI_RECENT_TURN_MAX_CHARS) {
      text = `${text.slice(0, AI_RECENT_TURN_MAX_CHARS - 1200)}\n…[中间省略]…\n${text.slice(-1000)}`;
    }
    const tok = estimateTokens(text) + 12;
    if (used + tok > budgetTokens && selected.length >= 2) break;
    selected.unshift({ role, content: text });
    used += tok;
  }
  return selected;
}

export async function prepareAiHistory(
  settings: Settings,
  redis: Redis | null,
  turns: HistoryTurn[],
  opts: {
    user?: { llmSettings?: unknown } | null;
    compactState?: CompactState | null;
    budgetTokens?: number;
    autoCompact?: boolean;
  } = {},
): Promise<{
  messages: Record<string, unknown>[];
  summary: string | null;
  newCompactState: CompactState | null;
  autoCompacted: boolean;
}> {
  const budget = opts.budgetTokens ?? AI_HISTORY_BUDGET_TOKENS;
  let state = opts.compactState ?? null;
  let autoCompacted = false;

  const covered = Math.min(Math.max(0, Number(state?.covered_turns ?? 0)), turns.length);
  const uncovered = turns.slice(covered);
  const uncoveredTokens = uncovered.reduce((acc, t) => acc + estimateTokens(String(t.content || "")), 0);

  if (opts.autoCompact !== false && uncovered.length > AI_RECENT_VERBATIM_TURNS + 4 && uncoveredTokens > AI_HISTORY_AUTO_COMPACT_TOKENS) {
    try {
      const compacted = await compactAiConversation(settings, redis, turns, { user: opts.user, existingState: state });
      state = { ...compacted.state, auto: true };
      autoCompacted = true;
    } catch (diagErr) {
      logServerDiagIfUnexpected("orchestrator-context.prepareAiHistory.L267", diagErr);
    }
  }

  const finalCovered = Math.min(Math.max(0, Number(state?.covered_turns ?? 0)), turns.length);
  const summary = state?.summary?.trim() || null;
  const tail = turns.slice(finalCovered);
  const tailBudget = Math.max(8_000, budget - (summary ? estimateTokens(summary) + 100 : 0));
  const messages = trimAiTurns(tail, tailBudget);

  if (summary) {
    messages.unshift({
      role: "system",
      content: `【前序对话压缩摘要（涵盖前 ${finalCovered} 条消息）】\n${summary}`,
    });
  }

  return { messages, summary, newCompactState: autoCompacted ? state : null, autoCompacted };
}

export function compactLoopMessages(messages: Record<string, unknown>[], budgetTokens = AI_LOOP_BUDGET_TOKENS): Record<string, unknown>[] {
  if (estimateMessagesTokens(messages) <= budgetTokens) return messages;
  const out = messages.map((m) => ({ ...m }));

  // Whole rounds: an assistant message with tool calls and the tool results answering it go together (a tool result
  // without its call is refused by the API). The newest round is what the model is working on: kept whole.
  const head = out[0]?.role === "system" ? [out[0]] : [];
  const units: Record<string, unknown>[][] = [];
  for (const m of out.slice(head.length)) {
    const last = units[units.length - 1];
    if (m.role === "tool" && last && last[0]!.role === "assistant" && Array.isArray(last[0]!.tool_calls)) last.push(m);
    else units.push([m]);
  }
  const newest = units.length - 1;
  let lastUser = -1;
  units.forEach((u, i) => {
    if (u[0]!.role === "user") lastUser = i;
  });
  const flat = (keep: boolean[]) => [...head, ...units.filter((_, i) => keep[i]).flat()];

  // Pass 1: shorten tool output in every round but the newest
  for (let i = 0; i < newest; i++) {
    for (const m of units[i]!) {
      if (m.role === "tool" && typeof m.content === "string" && m.content.length > AI_TOOL_OUTPUT_OLD_MAX_CHARS) {
        m.content = `${m.content.slice(0, 500)}\n…[已压缩，原长 ${m.content.length} 字符]…\n${m.content.slice(-200)}`;
      }
    }
  }
  const keep = units.map(() => true);
  if (estimateMessagesTokens(flat(keep)) <= budgetTokens) return flat(keep);

  // Pass 2: drop the oldest whole rounds, never the user's latest question or the newest round. Dropping one message
  // at a time sent orphaned tool results, or the history without the question, once a long run filled the context
  // (2026-12-04).
  for (let i = 0; i < newest && estimateMessagesTokens(flat(keep)) > budgetTokens; i++) {
    if (i !== lastUser) keep[i] = false;
  }
  return flat(keep);
}

/**
 * What the page's context bar shows (AiContextBar reads estimated_tokens, budget_tokens, compacted_turns,
 * has_checkpoint, checkpoint_summary; orchestrator_context.build_ai_context_stats in the Python server). The TS port
 * renamed them (covered_turns, has_summary) and counted only the reply text, so after a compaction the bar said
 * "0 compacted" and never showed the summary (found comparing against the Python tests, 2026-12-04). The newer
 * names stay for anything that reads them. `offset`: where `turns` starts in the whole conversation, when the page
 * asked for the latest page only.
 */
export function buildAiContextStats(
  convId: string,
  turns: HistoryTurn[],
  compactState?: CompactState | null,
  offset = 0,
) {
  const totalTurns = offset + turns.length;
  let covered = Math.max(0, Number(compactState?.covered_turns ?? 0));
  let summary = (compactState?.summary || "").trim();
  if (covered > totalTurns) {
    covered = 0;
    summary = "";
  }
  const activeStart = Math.max(0, covered - offset);
  let rawTokens = 0;
  let activeTokens = 0;
  let totalChars = summary.length;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const tk = estimateMessageTokens(t as unknown as Record<string, unknown>);
    rawTokens += tk;
    if (i >= activeStart) {
      activeTokens += tk;
      totalChars += String(t.content || "").length;
    }
  }
  const estTokens = activeTokens + (summary ? estimateTokens(summary) : 0);
  const activeCount = Math.max(0, turns.length - activeStart);
  const usagePct = Math.min(100, Math.round((estTokens / AI_CONTEXT_WINDOW_TOKENS) * 1000) / 10);
  const status = estTokens > AI_HISTORY_BUDGET_TOKENS ? "overflow_risk" : estTokens > AI_HISTORY_AUTO_COMPACT_TOKENS * 0.7 ? "heavy" : "normal";
  return {
    estimated_tokens: estTokens,
    raw_tokens: rawTokens,
    budget_tokens: AI_HISTORY_BUDGET_TOKENS,
    total_turns: totalTurns,
    active_turns: totalTurns - Math.min(covered, totalTurns),
    compacted_turns: covered,
    has_checkpoint: Boolean(summary),
    checkpoint_summary: summary,
    updated_at: compactState?.updated_at ?? null,
    compact_recommended: status !== "normal",
    conversation_id: convId,
    message_count: totalTurns,
    active_message_count: activeCount,
    covered_turns: covered,
    has_summary: Boolean(summary),
    summary_chars: summary.length,
    char_count: totalChars,
    window_tokens: AI_CONTEXT_WINDOW_TOKENS,
    usage_pct: usagePct,
    status,
  };
}
