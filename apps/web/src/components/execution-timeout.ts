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
 * while strictly avoiding false positives on normal assistant prose explaining timeout errors.
 */
export function detectSessionTimeoutOverload(
  input: SessionTimeoutOverloadInput,
): SessionTimeoutOverloadResult {
  let matched = false;
  let maxRetry = 0;
  let timeoutEventCount = 0;

  const errorHit = inspectErrorChannel(input.error);
  if (errorHit.matched) {
    matched = true;
    maxRetry = Math.max(maxRetry, errorHit.maxRetry);
  }

  const stderrHit = inspectErrorChannel(input.stderr);
  if (stderrHit.matched) {
    matched = true;
    maxRetry = Math.max(maxRetry, stderrHit.maxRetry);
  }

  const stdoutBanner = matchStdoutBanner(input.stdout);
  if (stdoutBanner) {
    matched = true;
    maxRetry = Math.max(maxRetry, extractMaxRetryNumber(stdoutBanner));
  }

  const parentBanner = matchParentContentBanner(input.parentContent);
  if (parentBanner) {
    matched = true;
    maxRetry = Math.max(maxRetry, extractMaxRetryNumber(parentBanner));
  }

  if (Array.isArray(input.events)) {
    for (const ev of input.events) {
      if (!ev || ev.kind !== "error") continue;
      const msg = typeof ev.message === "string" ? ev.message : "";
      if (!msg || !TIMEOUT_SIGNAL_RE.test(msg)) continue;
      matched = true;
      timeoutEventCount += 1;
      maxRetry = Math.max(maxRetry, extractMaxRetryNumber(msg));
    }
  }

  if (!matched) {
    return { matched: false, retryCount: 0, isLiveRetrying: false };
  }

  return {
    matched: true,
    retryCount: Math.max(1, maxRetry, timeoutEventCount),
    isLiveRetrying: Boolean(input.isRunning),
  };
}
