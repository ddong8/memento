import {
  createDiagLogger,
  DEFAULT_DIAG_WINDOW_MS,
  extractErrorCode,
  isExpectedBenignError,
  sanitizeDiagValue,
  type DiagEntry,
  type DiagLogger,
  type DiagLogOptions,
  type DiagSink,
  type DiagUnexpectedOptions,
} from "@memento/core";

export {
  DEFAULT_DIAG_WINDOW_MS,
  extractErrorCode,
  isExpectedBenignError,
  sanitizeDiagValue,
  type DiagEntry,
  type DiagLogger,
  type DiagLogOptions,
  type DiagSink,
  type DiagUnexpectedOptions,
};

/**
 * Shared diagnostic logger for `@memento/mcp`.
 * Always emits rate-limited, secret-redacted `[mcp:diag]` lines to stderr (never stdout,
 * preserving MCP JSON-RPC stdio framing) and silences expected benign OS/stream errors.
 */
export const mcpDiagLogger: DiagLogger = createDiagLogger("mcp", {
  disableEnvVar: "MEMENTO_DIAG_LOG",
});

export function logMcpDiag(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagLogOptions,
): boolean {
  return mcpDiagLogger.log(key, err, context, opts);
}

export function logMcpDiagIfUnexpected(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DiagUnexpectedOptions,
): boolean {
  return mcpDiagLogger.logIfUnexpected(key, err, context, opts);
}

export function setMcpDiagSink(sink: DiagSink | null): void {
  mcpDiagLogger.setSink(sink);
}

export function setMcpDiagForwarder(forwarder: DiagSink | null): void {
  mcpDiagLogger.setForwarder(forwarder);
}

export function resetMcpDiagState(): void {
  mcpDiagLogger.reset();
}

export function recentMcpDiagEntries(): readonly DiagEntry[] {
  return mcpDiagLogger.recentEntries();
}
