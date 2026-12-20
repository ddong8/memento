/**
 * Coalesces and rate-limits background session/project refreshes triggered by
 * SSE `file_synced` transcript delta events on `/ask`.
 *
 * - Coalesces rapid bursts with a short settle debounce (`debounceMs`).
 * - Enforces a minimum cooldown (`cooldownMs`, default 15s) between background
 *   refreshes while guaranteeing a trailing refresh once a wave settles.
 * - Defers refreshes completely while the page is hidden (`visibilityState === "hidden"`),
 *   flushing when the tab becomes visible again.
 * - Supports immediate `flushNow` when the user explicitly opens/switches the
 *   session selector so fresh sessions appear on demand without background polling storms.
 */

export const FILE_SYNC_DEBOUNCE_MS = 1_500;
export const FILE_SYNC_COOLDOWN_MS = 15_000;
export const FILE_SYNC_MANUAL_MIN_GAP_MS = 3_000;

export interface FileSyncRefreshSchedulerOptions {
  debounceMs?: number;
  cooldownMs?: number;
  manualMinGapMs?: number;
  isHidden?: () => boolean;
  now?: () => number;
  onRefresh: (toolId: string, reason: "background" | "visibility" | "manual") => void;
}

export interface FileSyncRefreshScheduler {
  notify: (toolId: string) => void;
  onVisibilityVisible: () => void;
  flushNow: (toolId: string, opts?: { force?: boolean }) => boolean;
  hasPending: () => boolean;
  dispose: () => void;
}

export function createFileSyncRefreshScheduler(
  options: FileSyncRefreshSchedulerOptions,
): FileSyncRefreshScheduler {
  const debounceMs = options.debounceMs ?? FILE_SYNC_DEBOUNCE_MS;
  const cooldownMs = options.cooldownMs ?? FILE_SYNC_COOLDOWN_MS;
  const manualMinGapMs = options.manualMinGapMs ?? FILE_SYNC_MANUAL_MIN_GAP_MS;
  const isHidden =
    options.isHidden ??
    (() => typeof document !== "undefined" && document.visibilityState === "hidden");
  const now = options.now ?? (() => Date.now());

  let alive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt = 0;
  let lastRefreshAt = 0;
  let pendingToolId: string | null = null;
  let pendingSince = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      scheduledAt = 0;
    }
  };

  const runRefresh = (toolId: string, reason: "background" | "visibility" | "manual") => {
    clearTimer();
    pendingToolId = null;
    pendingSince = 0;
    lastRefreshAt = now();
    options.onRefresh(toolId, reason);
  };

  const scheduleAt = (targetMs: number, reason: "background" | "visibility") => {
    if (!alive) return;
    if (timer !== null && scheduledAt === targetMs) return;
    clearTimer();
    scheduledAt = targetMs;
    const delay = Math.max(0, targetMs - now());
    timer = setTimeout(() => {
      timer = null;
      scheduledAt = 0;
      if (!alive || !pendingToolId) return;
      if (isHidden()) return;
      runRefresh(pendingToolId, reason);
    }, delay);
  };

  return {
    notify(toolId: string) {
      if (!alive || !toolId) return;
      const t = now();
      if (pendingToolId !== toolId) {
        pendingToolId = toolId;
        pendingSince = t;
      }
      if (isHidden()) {
        clearTimer();
        return;
      }
      const cooldownReadyAt = lastRefreshAt > 0 ? lastRefreshAt + cooldownMs : 0;
      const maxDebounceAt = pendingSince + Math.max(debounceMs * 2, 3_000);
      const settleAt = Math.min(t + debounceMs, maxDebounceAt);
      const targetAt = Math.max(cooldownReadyAt, settleAt);
      scheduleAt(targetAt, "background");
    },

    onVisibilityVisible() {
      if (!alive || !pendingToolId || isHidden()) return;
      const t = now();
      const cooldownReadyAt = lastRefreshAt > 0 ? lastRefreshAt + cooldownMs : 0;
      if (cooldownReadyAt <= t) {
        runRefresh(pendingToolId, "visibility");
      } else {
        scheduleAt(cooldownReadyAt, "visibility");
      }
    },

    flushNow(toolId: string, opts?: { force?: boolean }): boolean {
      if (!alive || !toolId) return false;
      const t = now();
      const hasDeferred = pendingToolId === toolId;
      const pastManualGap = lastRefreshAt === 0 || t - lastRefreshAt >= manualMinGapMs;
      if (!opts?.force && !hasDeferred && !pastManualGap) {
        return false;
      }
      runRefresh(toolId, "manual");
      return true;
    },

    hasPending() {
      return pendingToolId !== null;
    },

    dispose() {
      alive = false;
      clearTimer();
      pendingToolId = null;
      pendingSince = 0;
    },
  };
}
