import type { TaskEvent } from "@memento/core";

export interface SessionTimeoutOverloadInput {
  stdout?: string;
  stderr?: string;
  error?: string | null;
  parentContent?: string;
  events?: readonly TaskEvent[];
  isRunning?: boolean;
}

export interface SessionTimeoutOverloadResult {
  matched: boolean;
  retryCount: number;
  isLiveRetrying: boolean;
}

/** Max length for parentContent or short stdout to be treated as a standalone error banner. */
const MAX_STANDALONE_BANNER_LENGTH = 600;

/** Core timeout-overload signatures in dedicated error channels (`error`, `stderr`, `events[kind="error"]`). */
const TIMEOUT_SIGNAL_RE =
  /stream\s+idle\s+timeout|context\s+deadline\s+exceeded|stream\s+disconnected|首字响应超时|次超时|Codex\s*请求暂忙或超时[，,]\s*正在自动重试/i;

/** Synthetic retry notices echoed into `thinking` events by runners (must NOT count as model recovery). */
const RETRY_NOTICE_THINKING_RE =
  /正在自动重试|接口暂时波动|云端目录重试|Reconnecting\.\.\./i;

/** Event kinds that prove the model has resumed normal generation/tool execution after a transient timeout retry. */
const TIMEOUT_RECOVERY_EVENT_KINDS = new Set<TaskEvent["kind"]>([
  "tool",
  "subagent",
  "text_delta",
  "text",
  "usage",
  "compact",
  "source_exec",
  "steer",
  "session_sync",
  "question",
]);

function isRecoveryActivityEvent(ev: TaskEvent): boolean {
  if (TIMEOUT_RECOVERY_EVENT_KINDS.has(ev.kind)) return true;
  if (ev.kind === "thinking") {
    const text = typeof ev.text === "string" ? ev.text.trim() : "";
    if (!text) return false;
    if (TIMEOUT_SIGNAL_RE.test(text) || RETRY_NOTICE_THINKING_RE.test(text)) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Standalone runtime/executor timeout banner line.
 * Anchored to the start of a line so normal prose discussing "stream idle timeout" never triggers.
 */
const STANDALONE_TIMEOUT_BANNER_LINE_RE = new RegExp(
  "^(?:" +
    "(?:[\\u26a0\\u26a1]\\ufe0f?\\s*|\\[error\\]\\s*|error\\s*[:：]\\s*)" +
    ".*(?:stream\\s+idle\\s+timeout|context\\s+deadline\\s+exceeded|stream\\s+disconnected|首字响应超时|次超时|Codex\\s*请求暂忙或超时[，,]\\s*正在自动重试)" +
    "|" +
    "(?:agent\\s+executor\\s+error|generating\\s+and\\s+executing|request\\s+failed|api\\s+error(?:\\s*\\([^)]*\\))?)\\s*[:：]" +
    ".*(?:stream\\s+idle\\s+timeout|context\\s+deadline\\s+exceeded|stream\\s+disconnected)" +
    "|" +
    "(?:antigravity\\s*)?(?:模型首字响应超时|已?连续\\s*\\d+\\s*次(?:首字响应)?超时)" +
    "|" +
    "Codex\\s*请求暂忙或超时[，,]\\s*正在自动重试(?:\\s*[（(][^）)\\n]*[）)])?(?:\\s*[:：][^\\n]*)?(?:\\s*(?:\\.{2,3}|…))?\\s*$" +
    "|" +
    "stream\\s+idle\\s+timeout\\s*(?:\\([^)]*\\))?(?:\\s*[:：]\\s*context\\s+deadline\\s+exceeded)?\\s*$" +
    "|" +
    "stream\\s+disconnected(?:\\s+before\\s+completion)?(?:\\s*\\([^)]*\\))?(?:\\s*[:：]\\s*[^\\n]*)?\\s*$" +
  ")",
  "i",
);

/**
 * Stricter trailing-line matcher used when stdout exceeds MAX_STANDALONE_BANNER_LENGTH
 * (e.g., partial streaming output that abruptly ends with an executor crash line).
 */
const TERMINAL_EXECUTOR_TIMEOUT_LINE_RE = new RegExp(
  "^(?:" +
    "(?:[\\u26a0\\u26a1]\\ufe0f?\\s*|\\[error\\]\\s*|error\\s*[:：]\\s*)" +
    ".*(?:stream\\s+idle\\s+timeout|context\\s+deadline\\s+exceeded|stream\\s+disconnected|首字响应超时|次超时|Codex\\s*请求暂忙或超时[，,]\\s*正在自动重试)" +
    "|" +
    "(?:agent\\s+executor\\s+error|generating\\s+and\\s+executing|request\\s+failed|api\\s+error(?:\\s*\\([^)]*\\))?)\\s*[:：]" +
    ".*(?:stream\\s+idle\\s+timeout|context\\s+deadline\\s+exceeded|stream\\s+disconnected)" +
  ")",
  "i",
);

const FENCE_LINE_RE = /^(?:`{3,}|~{3,})/;

const RETRY_COUNT_PATTERNS: readonly RegExp[] = [
  /第\s*(\d+)\s*次/g,
  /(?:已?连续\s*)?(\d+)\s*次(?:首字响应超时|响应超时|超时|重试)/g,
  /重试\s*(?:第\s*)?(\d+)\s*次/g,
  /\b(?:attempt|retry)\s*#?\s*(\d+)\b/gi,
  /\bretries?\s*[:=]\s*(\d+)\b/gi,
  /\bretried\s+(\d+)\s+times?\b/gi,
  /\b(\d+)(?:st|nd|rd|th)\s+(?:attempt|retry|timeout)\b/gi,
  /\breconnecting\b[^\d\n]{0,8}(\d+)\s*\/\s*\d+/gi,
];

function extractMaxRetryNumber(text: string): number {
  let max = 0;
  for (const pattern of RETRY_COUNT_PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const n = Number.parseInt(m[1] ?? "", 10);
      if (Number.isFinite(n) && n >= 1 && n < 1000) {
        if (n > max) max = n;
      }
    }
  }
  return max;
}

function nonFencedLines(text: string): string[] {
  const lines: string[] = [];
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (FENCE_LINE_RE.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && trimmed.length > 0) {
      lines.push(trimmed);
    }
  }
  return lines;
}

function isOffsetInsideFence(fullText: string, offset: number): boolean {
  let inFence = false;
  const prefix = fullText.slice(0, offset);
  for (const rawLine of prefix.split(/\r?\n/)) {
    if (FENCE_LINE_RE.test(rawLine.trim())) {
      inFence = !inFence;
    }
  }
  return inFence;
}

function matchParentContentBanner(parentContent?: string): string | null {
  if (!parentContent) return null;
  const trimmed = parentContent.trim();
  if (!trimmed || trimmed.length > MAX_STANDALONE_BANNER_LENGTH) return null;
  for (const line of nonFencedLines(trimmed)) {
    if (STANDALONE_TIMEOUT_BANNER_LINE_RE.test(line)) {
      return line;
    }
  }
  return null;
}

function matchStdoutBanner(stdout?: string): string | null {
  if (!stdout) return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  if (trimmed.length <= MAX_STANDALONE_BANNER_LENGTH) {
    for (const line of nonFencedLines(trimmed)) {
      if (STANDALONE_TIMEOUT_BANNER_LINE_RE.test(line)) {
        return line;
      }
    }
    return null;
  }

  // O(1) fast path for large streaming stdout: only inspect the trailing line for an executor crash banner.
  const lastNewline = trimmed.lastIndexOf("\n");
  const lastLine = (lastNewline === -1 ? trimmed : trimmed.slice(lastNewline + 1)).trim();
  if (!TERMINAL_EXECUTOR_TIMEOUT_LINE_RE.test(lastLine)) return null;
  if (lastNewline !== -1 && isOffsetInsideFence(trimmed, lastNewline + 1)) return null;
  return lastLine;
}

function inspectErrorChannel(text?: string | null): { matched: boolean; maxRetry: number } {
  if (!text) return { matched: false, maxRetry: 0 };
  if (!TIMEOUT_SIGNAL_RE.test(text)) return { matched: false, maxRetry: 0 };

  let maxRetry = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    if (TIMEOUT_SIGNAL_RE.test(rawLine)) {
      maxRetry = Math.max(maxRetry, extractMaxRetryNumber(rawLine));
    }
  }
  return { matched: true, maxRetry };
}

/**
 * Detects stream-idle-timeout / context-deadline-exceeded session overload signals from a tool/agent run
 * while strictly avoiding false positives on normal assistant prose explaining timeout errors
 * and clearing transient retry alerts once normal model/tool activity resumes.
 */
export function detectSessionTimeoutOverload(
  input: SessionTimeoutOverloadInput,
): SessionTimeoutOverloadResult {
  const errorHit = inspectErrorChannel(input.error);
  const stderrHit = inspectErrorChannel(input.stderr);
  const stdoutBanner = matchStdoutBanner(input.stdout);
  const parentBanner = matchParentContentBanner(input.parentContent);

  const hardMaxRetry = Math.max(
    errorHit.maxRetry,
    stderrHit.maxRetry,
    stdoutBanner ? extractMaxRetryNumber(stdoutBanner) : 0,
    parentBanner ? extractMaxRetryNumber(parentBanner) : 0,
  );

  let activeEventMatched = false;
  let activeEventStreakCount = 0;
  let activeEventMaxRetry = 0;
  let anyEventMaxRetry = 0;
  let totalEventTimeoutCount = 0;
  let recoveredAfterTimeoutEvent = false;

  if (Array.isArray(input.events)) {
    for (const ev of input.events) {
      if (!ev) continue;
      if (ev.kind === "error") {
        const msg = typeof ev.message === "string" ? ev.message : "";
        if (!msg || !TIMEOUT_SIGNAL_RE.test(msg)) continue;
        const n = extractMaxRetryNumber(msg);
        totalEventTimeoutCount += 1;
        anyEventMaxRetry = Math.max(anyEventMaxRetry, n);
        activeEventMatched = true;
        activeEventStreakCount += 1;
        activeEventMaxRetry = Math.max(activeEventMaxRetry, n);
        recoveredAfterTimeoutEvent = false;
      } else if (activeEventMatched && isRecoveryActivityEvent(ev)) {
        activeEventMatched = false;
        activeEventStreakCount = 0;
        activeEventMaxRetry = 0;
        recoveredAfterTimeoutEvent = true;
      }
    }
  }

  const effectiveHardMatched =
    errorHit.matched ||
    Boolean(stdoutBanner) ||
    Boolean(parentBanner) ||
    (stderrHit.matched && !recoveredAfterTimeoutEvent);

  if (effectiveHardMatched) {
    const eventRetry = activeEventMatched
      ? Math.max(activeEventMaxRetry, activeEventStreakCount)
      : Math.max(anyEventMaxRetry, totalEventTimeoutCount);
    return {
      matched: true,
      retryCount: Math.max(1, hardMaxRetry, eventRetry),
      isLiveRetrying: Boolean(input.isRunning),
    };
  }

  if (activeEventMatched) {
    return {
      matched: true,
      retryCount: Math.max(1, activeEventMaxRetry, activeEventStreakCount),
      isLiveRetrying: Boolean(input.isRunning),
    };
  }

  return { matched: false, retryCount: 0, isLiveRetrying: false };
}
