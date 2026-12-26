import { RENDERER_CRASH_DELAYS_MS } from "./constants";
import { isBlankOrEmptyUrl } from "./probes";
import type { RendererCrashRecordResult } from "./types";

export interface SlidingWindowConsumeResult {
  allowed: boolean;
  nextTimestamps: number[];
  count: number;
}

/**
 * Consumes one slot inside a sliding time window `[now - windowMs, now]`.
 * Returns `allowed: false` without recording `now` when the window is already saturated.
 */
export function consumeSlidingWindowSlot(
  timestamps: readonly number[],
  now: number,
  windowMs: number,
  maxCount: number,
): SlidingWindowConsumeResult {
  const active = timestamps.filter((ts) => now - ts < windowMs);
  if (active.length >= maxCount) {
    return { allowed: false, nextTimestamps: active, count: active.length };
  }
  const nextTimestamps = [...active, now];
  return { allowed: true, nextTimestamps, count: nextTimestamps.length };
}

export interface RecoveryActionPlan {
  delayMs: number;
  shouldClearCache: boolean;
}

/**
 * Computes the retry delay and cache-clearing decision for a rate-limited recovery slot.
 * Crash recoveries escalate backoff via `RENDERER_CRASH_DELAYS_MS` and clear HTTP cache from attempt #2+.
 */
export function computeRecoveryActionPlan(
  slot: number,
  opts: { clearCache?: boolean; useCrashBackoff?: boolean },
): RecoveryActionPlan {
  const fallbackDelay = RENDERER_CRASH_DELAYS_MS[RENDERER_CRASH_DELAYS_MS.length - 1] ?? 3_000;
  const delayMs = opts.useCrashBackoff ? (RENDERER_CRASH_DELAYS_MS[slot - 1] ?? fallbackDelay) : 0;
  const shouldClearCache = opts.useCrashBackoff ? slot >= 2 : Boolean(opts.clearCache);
  return { delayMs, shouldClearCache };
}

export type DidFailLoadClassification =
  | { shouldHandle: false }
  | { shouldHandle: true; blankUrl: boolean };

/** Filters `did-fail-load` events to main-frame non-aborted loads targeting the active server or blank URL. */
export function classifyDidFailLoadEvent(params: {
  isMainFrame: boolean;
  errorCode: number;
  validatedURL: string;
  isCurrentServerUrl: (url: string) => boolean;
}): DidFailLoadClassification {
  if (!params.isMainFrame || params.errorCode === -3) {
    return { shouldHandle: false };
  }
  const blankUrl = isBlankOrEmptyUrl(params.validatedURL);
  if (!params.isCurrentServerUrl(params.validatedURL) && !blankUrl) {
    return { shouldHandle: false };
  }
  return { shouldHandle: true, blankUrl };
}

export interface DidFailLoadRetryState {
  retryCount: number;
  lastRetryAt: number | null;
}

export interface DidFailLoadRetryDecision extends DidFailLoadRetryState {
  shouldRetry: boolean;
}

/**
 * Evaluates whether a transient `did-fail-load` failure gets one automatic retry within `windowMs`
 * before falling back directly to `offline.html`.
 */
export function consumeDidFailLoadRetry(
  state: DidFailLoadRetryState,
  now: number,
  windowMs: number,
  maxRetries = 1,
): DidFailLoadRetryDecision {
  let retryCount = state.retryCount;
  let lastRetryAt = state.lastRetryAt;
  if (lastRetryAt !== null && now - lastRetryAt >= windowMs) {
    retryCount = 0;
    lastRetryAt = null;
  }
  if (retryCount < maxRetries) {
    return {
      shouldRetry: true,
      retryCount: retryCount + 1,
      lastRetryAt: now,
    };
  }
  return {
    shouldRetry: false,
    retryCount,
    lastRetryAt,
  };
}

export interface DebouncedCheckSchedule {
  effectiveDelayMs: number;
  nextFireAt: number;
  nextBypassCooldown: boolean;
}

/**
 * Computes debounced blank-check scheduling while preserving any later pending settle window
 * (e.g., a 3s `did-finish-load` hydration grace is not shortened by an earlier `focus` event).
 */
export function computeDebouncedCheckSchedule(params: {
  now: number;
  delayMs: number;
  bypassCooldown?: boolean;
  hasActiveTimer: boolean;
  existingFireAt: number;
  existingBypassCooldown: boolean;
}): DebouncedCheckSchedule {
  const safeDelay = Math.max(0, params.delayMs);
  const desiredFireAt = params.now + safeDelay;
  const nextBypassCooldown = Boolean(params.bypassCooldown) || params.existingBypassCooldown;
  const effectiveDelayMs =
    params.hasActiveTimer && params.existingFireAt > desiredFireAt ? params.existingFireAt - params.now : safeDelay;
  return {
    effectiveDelayMs,
    nextFireAt: params.now + effectiveDelayMs,
    nextBypassCooldown,
  };
}

export function extractSafeRoutePathname(rawUrl: string): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return "";
  }
}

export function formatRenderProcessGoneDiagLine(params: {
  reason: string;
  exitCode: number;
  route: string;
  visible: boolean;
  focused: boolean;
  crashRecord: RendererCrashRecordResult | null;
}): string {
  return (
    `render_process_gone reason=${params.reason} exitCode=${params.exitCode}` +
    `${params.route ? ` route=${params.route}` : ""} visible=${params.visible} focused=${params.focused}` +
    `${params.crashRecord ? ` crashesIn30m=${params.crashRecord.crashCount} mode=${params.crashRecord.stabilityMode}` : ""}`
  );
}

export function formatCompositorBlankDiagLine(params: {
  trigger: string;
  width: number;
  height: number;
  stabilityRecord: RendererCrashRecordResult | null;
}): string {
  return (
    `compositor_blank_confirmed trigger=${params.trigger} size=${params.width}x${params.height}` +
    `${params.stabilityRecord ? ` crashesIn30m=${params.stabilityRecord.crashCount} mode=${params.stabilityRecord.stabilityMode}` : ""}`
  );
}
