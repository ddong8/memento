import { createDiagLogger, type DiagEntry, type DiagLogOptions, type DiagUnexpectedOptions } from "@memento/core";

/**
 * React Native / Hermes-safe, rate-limited, secret-redacting diagnostic logger for Memento Mobile.
 * Replaces silent empty catch blocks while keeping production console clean:
 * - Always records bounded sanitized entries in an in-memory ring buffer (`getMobileDiagEntries()`).
 * - Emits throttled `console.warn` output in development builds (`__DEV__`).
 */
export const mobileDiagLogger = createDiagLogger("mobile", {
  defaultWindowMs: 5 * 60 * 1000,
  maxRecentEntries: 120,
  defaultSink: (line) => {
    const isDev =
      (typeof __DEV__ !== "undefined" && Boolean(__DEV__)) ||
      (typeof process !== "undefined" && process.env?.NODE_ENV === "development");
    if (isDev && typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn(line);
    }
  },
});

export function logMobileDiag(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagLogOptions,
): boolean {
  return mobileDiagLogger.log(key, err, context, opts);
}

export function logMobileDiagIfUnexpected(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagUnexpectedOptions,
): boolean {
  return mobileDiagLogger.logIfUnexpected(key, err, context, opts);
}

export function getMobileDiagEntries(): readonly DiagEntry[] {
  return mobileDiagLogger.recentEntries();
}

export function resetMobileDiagState(): void {
  mobileDiagLogger.reset();
}
