/**
 * Lightweight, rate-limited diagnostic logging for @memento/daemon.
 *
 * Replaces silent empty catch blocks with explicit classification:
 * - Expected benign OS/stream/process errors (ENOENT, ENOTDIR, ESRCH, EPIPE, ...) stay silent.
 * - Unexpected failures (EACCES, EPERM, SQLite lock/corruption, malformed JSON, spawn failures)
 *   emit a single sanitized `[daemon:diag]` line throttled per error key so `device_logs` can
 *   diagnose issues remotely without flooding stderr.
 *
 * Zero external dependencies so esbuild-bundled standalone runners (`project_blueprint.mjs`,
 * `agy_cli.mjs`, `agy_acp.mjs`, `acp_runner.mjs`) can import it directly.
 */

export type DaemonDiagSink = (line: string) => void;

export interface DaemonDiagOptions {
  /** Minimum interval in ms before logging the same key again. Defaults to 5 minutes. */
  windowMs?: number;
  /** Override current timestamp (ms) for deterministic testing. */
  now?: number;
}

export interface DaemonDiagUnexpectedOptions extends DaemonDiagOptions {
  /** Additional errno/error codes treated as expected and silent at this call site. */
  extraExpectedCodes?: readonly string[];
  /** When true, SyntaxError (e.g. probing non-JSON / JSONC user files) is treated as expected. */
  ignoreSyntaxError?: boolean;
}

export const DEFAULT_DIAG_WINDOW_MS = 5 * 60 * 1000;
const MAX_THROTTLE_KEYS = 512;

export const EXPECTED_FS_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ESRCH",
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ERR_USE_AFTER_CLOSE",
  "ECONNRESET",
  "ECONNABORTED",
  "ECANCELED",
]);

interface ThrottleEntry {
  lastLoggedAt: number;
  suppressed: number;
}

const throttleMap = new Map<string, ThrottleEntry>();
let customSink: DaemonDiagSink | null = null;
let diagForwarder: DaemonDiagSink | null = null;

const SENSITIVE_KEY_RE =
  /(?:token|secret|password|passwd|pwd|authorization|cookie|csrf|api[_-]?key|credential|bearer|private[_-]?key|session[_-]?key|access[_-]?key|(?:^|[_-])auth(?:$|[_-]))/i;
const SENSITIVE_CAMEL_AUTH_RE = /(?:^|[_-])auth[A-Z]/;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_CAMEL_AUTH_RE.test(key);
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]"],
  [/([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|csrf|auth)=)[^&\s]+/gi, "$1[REDACTED]"],
  [/((?:authorization|cookie|x-api-key|x-csrf-token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]"],
];

/** Extracts Node/SQLite/system error `.code` (walking `.cause` up to 3 levels). */
export function extractErrorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur as Record<string, unknown>;
    if (typeof rec.code === "string" && rec.code.trim()) {
      return rec.code.trim();
    }
    cur = rec.cause;
  }
  return undefined;
}

/** Returns true when `err` or any `.cause` (up to 3 levels) has a `.name` listed in `extraCodes`. */
function hasExpectedErrorName(err: unknown, extraCodes: readonly string[]): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === "object"; depth++) {
    const rec = cur as Record<string, unknown>;
    if (typeof rec.name === "string" && extraCodes.includes(rec.name.trim())) {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}

/**
 * Returns true when `err` represents an expected benign filesystem/process/stream condition
 * (missing file, gone process, closed pipe/stream, cancelled I/O) that should remain silent.
 */
export function isExpectedFsError(err: unknown, extraCodes?: readonly string[]): boolean {
  const code = extractErrorCode(err);
  if (code) {
    if (EXPECTED_FS_ERROR_CODES.has(code)) return true;
    if (extraCodes && extraCodes.includes(code)) return true;
  }
  if (extraCodes && extraCodes.length > 0 && hasExpectedErrorName(err, extraCodes)) {
    return true;
  }
  return false;
}

/** Sanitizes and flattens an arbitrary value into a safe single-line diagnostic string. */
export function sanitizeDiagValue(value: unknown, maxLen = 160): string {
  let raw: string;
  if (value === null) raw = "null";
  else if (value === undefined) raw = "";
  else if (typeof value === "string") raw = value;
  else if (typeof value === "number" || typeof value === "boolean") raw = String(value);
  else if (value instanceof Error) raw = value.message || value.name;
  else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = Object.prototype.toString.call(value);
    }
  }
  let clean = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    clean = clean.replace(pattern, replacement);
  }
  if (clean.length > maxLen) {
    return `${clean.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return clean;
}

function formatDiagContext(context?: Record<string, unknown>): string {
  if (!context) return "";
  const parts: string[] = [];
  for (const [rawKey, rawVal] of Object.entries(context)) {
    if (rawVal === undefined) continue;
    const key = rawKey.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48);
    if (!key) continue;
    const val = isSensitiveKey(rawKey) ? "[REDACTED]" : sanitizeDiagValue(rawVal, 160);
    parts.push(/\s/.test(val) || !val ? `${key}=${JSON.stringify(val)}` : `${key}=${val}`);
  }
  return parts.join(" ");
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const base = err.message ? `${err.name}: ${err.message}` : err.name;
    return sanitizeDiagValue(base, 240);
  }
  return sanitizeDiagValue(err, 240);
}

/** Replaces the diagnostic log sink (useful in tests). Pass `null` to restore stderr default. */
export function setDaemonDiagSink(sink: DaemonDiagSink | null): void {
  customSink = sink;
}

/**
 * Registers an optional observer invoked alongside the default stderr sink (e.g. Daemon.log
 * so remote `device_logs` includes throttled diagnostics). Ignored when a custom test sink is set.
 */
export function setDaemonDiagForwarder(forwarder: DaemonDiagSink | null): void {
  diagForwarder = forwarder;
}

/** Clears the per-key throttle table so subsequent calls emit immediately. */
export function resetDaemonDiagState(): void {
  throttleMap.clear();
}

function emitDiagLine(line: string): void {
  if (customSink) {
    try {
      customSink(line);
    } catch (_sinkErr) {
      void _sinkErr;
      // Diagnostic sinks must never break daemon execution.
    }
    return;
  }
  try {
    process.stderr.write(`${line}\n`);
  } catch (_stderrErr) {
    void _stderrErr;
    // Ignore EPIPE / closed stderr when parent process has already detached.
  }
  if (diagForwarder) {
    try {
      diagForwarder(line);
    } catch (_forwardErr) {
      void _forwardErr;
      // Forwarder failures must never break daemon execution.
    }
  }
}

/**
 * Records a rate-limited single-line `[daemon:diag]` log entry for `key`.
 * Returns `true` if a line was emitted, `false` if throttled or disabled via `MEMENTO_DIAG_LOG=0`.
 */
export function logDaemonDiag(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DaemonDiagOptions,
): boolean {
  if (process.env.MEMENTO_DIAG_LOG === "0") return false;
  const now = opts?.now ?? Date.now();
  const windowMs = opts?.windowMs ?? DEFAULT_DIAG_WINDOW_MS;
  const existing = throttleMap.get(key);
  let suppressed = 0;
  if (existing) {
    if (windowMs > 0 && now - existing.lastLoggedAt < windowMs) {
      existing.suppressed += 1;
      return false;
    }
    suppressed = existing.suppressed;
    existing.lastLoggedAt = now;
    existing.suppressed = 0;
  } else {
    if (throttleMap.size >= MAX_THROTTLE_KEYS) {
      const oldestKey = throttleMap.keys().next().value;
      if (oldestKey !== undefined) throttleMap.delete(oldestKey);
    }
    throttleMap.set(key, { lastLoggedAt: now, suppressed: 0 });
  }

  const safeKey = sanitizeDiagValue(key, 80) || "unknown";
  const code = extractErrorCode(err);
  const msg = extractErrorMessage(err);
  const ctx = formatDiagContext(context);
  const segments = [`[daemon:diag]`, `key=${safeKey}`];
  if (code) segments.push(`code=${sanitizeDiagValue(code, 48)}`);
  segments.push(`msg=${JSON.stringify(msg)}`);
  if (ctx) segments.push(ctx);
  if (suppressed > 0) segments.push(`suppressed=${suppressed}`);
  emitDiagLine(segments.join(" "));
  return true;
}

/**
 * Logs `err` via `logDaemonDiag` only when it is NOT an expected benign filesystem/process/stream
 * error. Returns `true` if a diagnostic line was emitted.
 */
export function logDaemonDiagIfUnexpected(
  key: string,
  err: unknown,
  context?: Record<string, unknown>,
  opts?: DaemonDiagUnexpectedOptions,
): boolean {
  if (isExpectedFsError(err, opts?.extraExpectedCodes)) return false;
  if (opts?.ignoreSyntaxError && err instanceof SyntaxError) return false;
  return logDaemonDiag(key, err, context, opts);
}
