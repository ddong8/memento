// Structured, rate-limited, secret-redacting diagnostic logger for `@memento/server`.
// Backed by `@memento/core`'s `createDiagLogger` so error swallowing is observable without log floods
// or leaking credentials (JWTs, Bearer tokens, cookies, tickets, API keys).
import {
  createDiagLogger,
  type DiagEntry,
  type DiagLogOptions,
  type DiagSink,
  type DiagUnexpectedOptions,
} from "@memento/core";

function writeServerDiagJson(line: string, entry: DiagEntry): void {
  const payload: Record<string, unknown> = {
    t: new Date(entry.timestamp).toISOString(),
    level: "warn",
    kind: "diag",
    ns: entry.namespace,
    key: entry.key,
    msg: entry.message,
    ...(entry.code ? { code: entry.code } : {}),
    ...(entry.context ? { ctx: entry.context } : {}),
    ...(entry.suppressed > 0 ? { suppressed: entry.suppressed } : {}),
    line,
  };
  try {
    process.stderr.write(`${JSON.stringify(payload)}\n`);
  } catch (stderrErr) {
    // Stderr stream may already be closed (EPIPE/ERR_STREAM_DESTROYED); never throw from a logger.
    void stderrErr;
  }
}

export const serverDiagLogger = createDiagLogger("server", {
  defaultSink: writeServerDiagJson,
});

export function logServerDiag(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagLogOptions,
): boolean {
  return serverDiagLogger.log(key, err, context, opts);
}

export function logServerDiagIfUnexpected(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagUnexpectedOptions,
): boolean {
  return serverDiagLogger.logIfUnexpected(key, err, context, opts);
}

export function setServerDiagSink(sink: DiagSink | null): void {
  serverDiagLogger.setSink(sink);
}

export function resetServerDiagForTests(): void {
  serverDiagLogger.reset();
}

export function recentServerDiagEntries(): readonly DiagEntry[] {
  return serverDiagLogger.recentEntries();
}

export type { DiagEntry, DiagLogOptions, DiagSink, DiagUnexpectedOptions };
