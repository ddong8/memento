/**
 * Pure, testable helpers for mobile login WeChat ticket countdown, single-flight polling,
 * foreground-only timer gating, and self-hosted server URL validation/debouncing.
 */

export const WECHAT_TICKET_DEFAULT_TTL_SEC = 300;
export const WECHAT_POLL_INTERVAL_MS = 2_000;
export const WECHAT_POLL_RATE_LIMIT_BACKOFF_MS = 10_000;
export const SERVER_INPUT_DEBOUNCE_MS = 500;

/** Build the `/api/auth/wechat/poll` URL carrying both ticket and anti-hijack challenge when present. */
export function buildWechatPollUrl(serverUrl: string, ticket: string, challenge?: string): string {
  const base = serverUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({ ticket });
  if (challenge) params.set("challenge", challenge);
  return `${base}/api/auth/wechat/poll?${params.toString()}`;
}

/**
 * Compute remaining countdown seconds from an absolute expiry epoch timestamp (`expiresAtMs - nowMs`).
 * Uses `Math.ceil` so 1ms interval jitter never skips seconds, and clamps at 0 once expired so
 * returning from background / WeChat always reflects exact remaining time.
 */
export function computeRemainingSeconds(expiresAtMs: number, nowMs = Date.now()): number {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return 0;
  const diffMs = expiresAtMs - nowMs;
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / 1000);
}

/** Validate that a typed server input is a complete `http://` or `https://` URL with a non-empty host. */
export function isValidHttpServerUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Execute an async task guarded by a mutable `inFlightRef` so slow 5s network polls
 * never pile up concurrently on a 1s interval, while always resetting `inFlightRef.current = false`
 * on both normal completion and thrown errors.
 */
export async function runWithInFlightGuard(
  inFlightRef: { current: boolean },
  task: () => Promise<void>,
): Promise<boolean> {
  if (inFlightRef.current) return false;
  inFlightRef.current = true;
  try {
    await task();
    return true;
  } finally {
    inFlightRef.current = false;
  }
}

export interface ActiveOnlyIntervalOptions {
  intervalMs: number;
  isActive: () => boolean;
  onTick: () => void;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

/**
 * Run a repeating timer ONLY while the app is active (`isActive()`).
 * Automatically skips and stops if the app leaves the active state.
 */
export function startActiveOnlyInterval(opts: ActiveOnlyIntervalOptions): () => void {
  const setInt = opts.setIntervalFn ?? setInterval;
  const clearInt = opts.clearIntervalFn ?? clearInterval;
  if (!opts.isActive()) {
    return () => {};
  }
  const timer = setInt(() => {
    if (!opts.isActive()) return;
    opts.onTick();
  }, opts.intervalMs);
  return () => {
    clearInt(timer);
  };
}
