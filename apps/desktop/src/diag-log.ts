import { createDiagLogger, type DiagEntry, type DiagLogOptions, type DiagUnexpectedOptions } from "@memento/core";

/**
 * Rate-limited, secret-redacting diagnostic logger for Memento Desktop (Electron main process).
 * Replaces silent empty catch blocks without flooding stderr or leaking credentials:
 * - Expected benign OS/stream/process errors (`ENOENT`, `ESRCH`, `EPIPE`, `AbortError`, ...)
 *   stay silent via `logDesktopDiagIfUnexpected`.
 * - Unexpected failures emit a single sanitized `[desktop:diag]` line throttled per key and
 *   record bounded entries in an in-memory ring buffer.
 */
export const desktopDiagLogger = createDiagLogger("desktop", {
  defaultWindowMs: 5 * 60 * 1000,
  maxRecentEntries: 120,
});

export function logDesktopDiag(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagLogOptions,
): boolean {
  return desktopDiagLogger.log(key, err, context, opts);
}

export function logDesktopDiagIfUnexpected(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagUnexpectedOptions,
): boolean {
  return desktopDiagLogger.logIfUnexpected(key, err, context, opts);
}

export function getDesktopDiagEntries(): readonly DiagEntry[] {
  return desktopDiagLogger.recentEntries();
}

export function resetDesktopDiagState(): void {
  desktopDiagLogger.reset();
}
