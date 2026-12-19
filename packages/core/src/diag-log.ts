/**
 * Isomorphic, zero-dependency, rate-limited & secret-redacting diagnostic logger
 * shared across `@memento/server`, `@memento/daemon`, `@memento/mcp`, `web`,
 * `@memento/desktop`, and `@memento/mobile`.
 *
 * Designed to replace silent empty `catch {}` blocks without flooding logs or
 * leaking credentials (JWTs, Bearer tokens, API keys, query tickets/secrets):
 * - Expected benign error codes (`ENOENT`, `ESRCH`, `EPIPE`, `AbortError`, ...)
 *   can be suppressed cleanly via `logIfUnexpected`.
 * - Unexpected failures emit a single sanitized `[<namespace>:diag]` line throttled
 *   per error key (default 5 min window) with a bounded LRU throttle map and
 *   optional in-memory ring buffer for runtime diagnostics.
 */

export type DiagSink = (line: string, entry: DiagEntry) => void;

export interface DiagEntry {
  timestamp: number;
  namespace: string;
  key: string;
  code?: string;
  message: string;
  context?: Record<string, string>;
  suppressed: number;
  line: string;
}

export interface DiagLogOptions {
  /** Minimum interval in ms before logging the same key again. Defaults to 5 minutes. */
  windowMs?: number;
  /** Override current timestamp (ms) for deterministic testing. */
  now?: number;
}

export interface DiagUnexpectedOptions extends DiagLogOptions {
  /** Additional error codes or names treated as expected and silent at this call site. */
  extraExpectedCodes?: readonly string[];
  /** When true, SyntaxError (e.g. probing non-JSON files/strings) is treated as expected. */
  ignoreSyntaxError?: boolean;
  /** When true, AbortError / DOMException AbortError is treated as expected (default true). */
  ignoreAbortError?: boolean;
}

export interface DiagLoggerConfig {
  /** Default throttle window in ms (default 5 minutes). */
  defaultWindowMs?: number;
  /** Maximum distinct keys tracked in throttle LRU map (default 512). */
  maxThrottleKeys?: number;
  /** Maximum recent diagnostic entries retained in ring buffer (default 100). */
  maxRecentEntries?: number;
  /** Default sink invoked when no custom sink is installed. */
  defaultSink?: DiagSink;
  /** Optional environment variable name that disables logging when set to `"0"`. */
  disableEnvVar?: string;
}

export interface DiagLogger {
  readonly namespace: string;
  log: (key: string, err: unknown, context?: Record<string, unknown>, opts?: DiagLogOptions) => boolean;
  logIfUnexpected: (
    key: string,
    err: unknown,
    context?: Record<string, unknown>,
    opts?: DiagUnexpectedOptions,
  ) => boolean;
  setSink: (sink: DiagSink | null) => void;
  setForwarder: (forwarder: DiagSink | null) => void;
  reset: () => void;
  recentEntries: () => readonly DiagEntry[];
}

export const DEFAULT_DIAG_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_DIAG_MAX_KEYS = 512;
export const DEFAULT_DIAG_RECENT_LIMIT = 100;

export const EXPECTED_BENIGN_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ESRCH",
  "EPIPE",
  "ERR_STREAM_DESTROYED",
  "ERR_USE_AFTER_CLOSE",
  "ECONNRESET",
  "ECONNABORTED",
  "ECANCELED",
  "ABORT_ERR",
]);

const SENSITIVE_KEY_RE =
  /(?:token|ticket|secret|password|passwd|pwd|authorization|cookie|csrf|api[_-]?key|credential|bearer|private[_-]?key|session[_-]?key|access[_-]?key|(?:^|[_-])auth(?:$|[_-]))/i;
const SENSITIVE_CAMEL_AUTH_RE = /(?:^|[_-])auth[A-Z]/;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_CAMEL_AUTH_RE.test(key);
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]"],
  [/([?&](?:token|ticket|access_token|refresh_token|api_key|apikey|key|secret|password|csrf|auth)=)[^&\s]+/gi, "$1[REDACTED]"],
  [/((?:authorization|cookie|x-api-key|x-csrf-token|x-collector-token)\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[REDACTED\])[^\s,;]+/gi, "$1[REDACTED]"],
];

/** Extracts Node/SQLite/DOM/system error `.code` (walking `.cause` up to 4 levels). */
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

/** True when `err` is an AbortError (DOMException / fetch AbortController / Node ABORT_ERR). */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown };
  if (rec.name === "AbortError") return true;
  if (rec.code === "ABORT_ERR" || rec.code === "ERR_CANCELED") return true;
  return false;
}

/**
 * Returns true when `err` represents an expected benign filesystem/process/stream/abort condition
 * that should stay silent when classified via `logIfUnexpected`.
 */
export function isExpectedBenignError(
  err: unknown,
  extraCodes?: readonly string[],
  ignoreAbortError = true,
): boolean {
  if (ignoreAbortError && isAbortError(err)) return true;
  const code = extractErrorCode(err);
  if (!code) return false;
  if (EXPECTED_BENIGN_ERROR_CODES.has(code)) return true;
  if (extraCodes && extraCodes.includes(code)) return true;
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

function formatDiagContext(context?: Record<string, unknown>): {
  text: string;
  sanitized?: Record<string, string>;
} {
  if (!context) return { text: "" };
  const parts: string[] = [];
  const sanitized: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(context)) {
    if (rawVal === undefined) continue;
    const key = rawKey.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48);
    if (!key) continue;
    const val = isSensitiveKey(rawKey) ? "[REDACTED]" : sanitizeDiagValue(rawVal, 160);
    sanitized[key] = val;
    parts.push(/\s/.test(val) || !val ? `${key}=${JSON.stringify(val)}` : `${key}=${val}`);
  }
  return {
    text: parts.join(" "),
    sanitized: parts.length > 0 ? sanitized : undefined,
  };
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const base = err.message ? `${err.name}: ${err.message}` : err.name;
    return sanitizeDiagValue(base, 240);
  }
  return sanitizeDiagValue(err, 240);
}

function readEnvFlag(name: string): string | undefined {
  if (typeof process === "undefined" || !process || typeof process.env !== "object" || !process.env) {
    return undefined;
  }
  return process.env[name];
}

function defaultPlatformSink(line: string): void {
  if (
    typeof process !== "undefined" &&
    process &&
    process.stderr &&
    typeof process.stderr.write === "function"
  ) {
    try {
      process.stderr.write(`${line}\n`);
      return;
    } catch (stderrErr) {
      // Closed stderr / EPIPE when parent process detached — do not throw from logger.
      void stderrErr;
      return;
    }
  }
  if (typeof console !== "undefined" && typeof console.warn === "function") {
    try {
      console.warn(line);
    } catch (consoleErr) {
      void consoleErr;
    }
  }
}

interface ThrottleEntry {
  lastLoggedAt: number;
  suppressed: number;
}

/**
 * Creates an isolated, rate-limited, secret-redacting diagnostic logger for a subsystem.
 */
export function createDiagLogger(namespace: string, config?: DiagLoggerConfig): DiagLogger {
  const safeNamespace = sanitizeDiagValue(namespace, 32) || "memento";
  const defaultWindowMs = config?.defaultWindowMs ?? DEFAULT_DIAG_WINDOW_MS;
  const maxThrottleKeys = Math.max(16, config?.maxThrottleKeys ?? DEFAULT_DIAG_MAX_KEYS);
  const maxRecentEntries = Math.max(0, config?.maxRecentEntries ?? DEFAULT_DIAG_RECENT_LIMIT);
  const disableEnvVar = config?.disableEnvVar ?? "MEMENTO_DIAG_LOG";
  const baseSink: DiagSink = config?.defaultSink ?? ((line) => defaultPlatformSink(line));

  const throttleMap = new Map<string, ThrottleEntry>();
  const recent: DiagEntry[] = [];
  let customSink: DiagSink | null = null;
  let forwarder: DiagSink | null = null;

  const emit = (entry: DiagEntry): void => {
    if (maxRecentEntries > 0) {
      recent.push(entry);
      if (recent.length > maxRecentEntries) {
        recent.splice(0, recent.length - maxRecentEntries);
      }
    }
    if (customSink) {
      try {
        customSink(entry.line, entry);
      } catch (sinkErr) {
        void sinkErr;
      }
      return;
    }
    try {
      baseSink(entry.line, entry);
    } catch (baseErr) {
      void baseErr;
    }
    if (forwarder) {
      try {
        forwarder(entry.line, entry);
      } catch (forwardErr) {
        void forwardErr;
      }
    }
  };

  const log = (
    key: string,
    err: unknown,
    context?: Record<string, unknown>,
    opts?: DiagLogOptions,
  ): boolean => {
    if (disableEnvVar && readEnvFlag(disableEnvVar) === "0") return false;
    const now = opts?.now ?? Date.now();
    const windowMs = opts?.windowMs ?? defaultWindowMs;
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
      throttleMap.delete(key);
      throttleMap.set(key, existing);
    } else {
      if (throttleMap.size >= maxThrottleKeys) {
        const oldestKey = throttleMap.keys().next().value;
        if (oldestKey !== undefined) throttleMap.delete(oldestKey);
      }
      throttleMap.set(key, { lastLoggedAt: now, suppressed: 0 });
    }

    const safeKey = sanitizeDiagValue(key, 80) || "unknown";
    const code = extractErrorCode(err);
    const message = extractErrorMessage(err);
    const { text: ctxText, sanitized: sanitizedCtx } = formatDiagContext(context);
    const segments = [`[${safeNamespace}:diag]`, `key=${safeKey}`];
    if (code) segments.push(`code=${sanitizeDiagValue(code, 48)}`);
    segments.push(`msg=${JSON.stringify(message)}`);
    if (ctxText) segments.push(ctxText);
    if (suppressed > 0) segments.push(`suppressed=${suppressed}`);
    const line = segments.join(" ");
    emit({
      timestamp: now,
      namespace: safeNamespace,
      key: safeKey,
      ...(code ? { code } : {}),
      message,
      ...(sanitizedCtx ? { context: sanitizedCtx } : {}),
      suppressed,
      line,
    });
    return true;
  };

  const logIfUnexpected = (
    key: string,
    err: unknown,
    context?: Record<string, unknown>,
    opts?: DiagUnexpectedOptions,
  ): boolean => {
    const ignoreAbort = opts?.ignoreAbortError ?? true;
    if (isExpectedBenignError(err, opts?.extraExpectedCodes, ignoreAbort)) return false;
    if (opts?.ignoreSyntaxError && err instanceof SyntaxError) return false;
    return log(key, err, context, opts);
  };

  return {
    namespace: safeNamespace,
    log,
    logIfUnexpected,
    setSink: (sink) => {
      customSink = sink;
    },
    setForwarder: (fn) => {
      forwarder = fn;
    },
    reset: () => {
      throttleMap.clear();
      recent.length = 0;
    },
    recentEntries: () => recent.slice(),
  };
}

/** Shared core diagnostic logger instance for `@memento/core` internal stream/parser helpers. */
export const coreDiagLogger = createDiagLogger("core");
