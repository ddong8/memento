import { createDiagLogger, type DiagEntry, type DiagLogOptions, type DiagUnexpectedOptions } from "@memento/core";

/**
 * Browser-safe, rate-limited, secret-redacting diagnostic logger for Memento Web.
 * Replaces silent empty `catch {}` blocks while keeping production console clean:
 * - Always records bounded sanitized entries in an in-memory ring buffer (inspectable via `getWebDiagEntries()`).
 * - Emits throttled `console.warn` output in non-production / debug mode (or when `localStorage.memento_diag === "1"`).
 */
export const webDiagLogger = createDiagLogger("web", {
  defaultWindowMs: 5 * 60 * 1000,
  maxRecentEntries: 120,
  defaultSink: (line) => {
    if (typeof window === "undefined") return;
    let verbose = false;
    try {
      verbose =
        process.env.NODE_ENV !== "production" ||
        window.localStorage?.getItem("memento_diag") === "1";
    } catch (storageErr) {
      void storageErr;
      verbose = false;
    }
    if (verbose && typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn(line);
    }
  },
});

export function logWebDiag(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagLogOptions,
): boolean {
  return webDiagLogger.log(key, err, context, opts);
}

export function logWebDiagIfUnexpected(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagUnexpectedOptions,
): boolean {
  return webDiagLogger.logIfUnexpected(key, err, context, opts);
}

export function getWebDiagEntries(): readonly DiagEntry[] {
  return webDiagLogger.recentEntries();
}

export function resetWebDiagState(): void {
  webDiagLogger.reset();
}
