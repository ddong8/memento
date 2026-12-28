import { clampPagination, extractApiErrorMessage } from "@memento/core";
import { logMcpDiagIfUnexpected } from "./diag-log.js";

/**
 * The Memento server's REST API as the MCP server uses it. Authenticates with
 * the device's collector token (exchanged for a JWT, renewed before it expires)
 * or a JWT given directly; supports dynamic `configLoader` so switching servers
 * (e.g. standalone <-> cloud) or rotating tokens in `~/.memento/collector.json`
 * takes effect without restarting the MCP process.
 *
 * Idempotent read requests (GET/HEAD and token exchange) automatically retry on
 * transient HTTP 429/502/503/504 and network errors with capped exponential backoff;
 * non-idempotent write requests (POST/PUT) are never retried blindly.
 */
export type Json = Record<string, unknown>;

export interface RemoteCredentials {
  serverUrl?: string;
  token?: string;
}

export interface RetryOptions {
  /** Max retry attempts after the initial request (default: MEMENTO_MCP_MAX_RETRIES or 2, range 0..5). */
  maxRetries?: number;
  /** Initial backoff delay in ms (default: MEMENTO_MCP_RETRY_BASE_MS or 200, range 10..10_000). */
  baseDelayMs?: number;
  /** Maximum backoff delay cap in ms (default: MEMENTO_MCP_RETRY_MAX_MS or 2_000, range 50..30_000). */
  maxDelayMs?: number;
  /** Custom sleep implementation (primarily for deterministic tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface RemoteClientOptions {
  /** Dynamically reloads server URL and token (e.g. from ~/.memento/collector.json). */
  configLoader?: () => Promise<RemoteCredentials | undefined>;
  /** Request timeout in milliseconds (defaults to MEMENTO_MCP_TIMEOUT_MS or 30_000). */
  timeoutMs?: number;
  /** Exponential backoff retry policy for idempotent read requests. */
  retry?: RetryOptions;
  /** Custom fetch implementation (e.g. in-process HTTP dispatch or test stub). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

const JWT_MAX_AGE_MS = 20 * 60 * 60_000; // tokens expire at 24 h
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 200;
const DEFAULT_RETRY_MAX_MS = 2_000;

const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const TRANSIENT_ERROR_RE =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|socket hang up|network error|fetch failed/i;

const MISSING_LOGIN_MESSAGE =
  "尚未登录 Memento：请先打开 Memento 桌面端登录账号（或切换至单机模式），凭据会自动写入 ~/.memento/collector.json；" +
  "也可通过 --server / --token 参数或 MEMENTO_SERVER_URL / MEMENTO_SERVER_TOKEN 环境变量指定。";

const AUTH_EXPIRED_GUIDANCE =
  "登录已过期或凭证无效，请在 Memento 桌面端重新登录或更新凭证（~/.memento/collector.json / --token / MEMENTO_SERVER_TOKEN）。";

export class RemoteHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RemoteHttpError";
  }
}

export class RemoteAuthError extends RemoteHttpError {
  constructor(message: string, status = 401) {
    super(status, message);
    this.name = "RemoteAuthError";
  }
}

function isAuthFailure(err: unknown): boolean {
  if (err instanceof RemoteAuthError) return true;
  if (err instanceof RemoteHttpError && (err.status === 401 || err.status === 403)) return true;
  return false;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!err || err instanceof RemoteHttpError) return false;
  if (err instanceof Error) {
    if (err.name === "AbortError" || err.name === "TimeoutError") return false;
    if (err instanceof TypeError) return true;
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_ERROR_RE.test(code)) return true;
    if (TRANSIENT_ERROR_RE.test(err.message)) return true;
    const cause = (err as { cause?: unknown }).cause;
    if (cause && cause !== err) return isTransientNetworkError(cause);
  } else if (typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_ERROR_RE.test(code)) return true;
  }
  return false;
}

const isJwtShape = (token: string): boolean => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token.trim());

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function parseEnvNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function resolveRequestTimeout(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  const fromEnv = parseEnvNumber("MEMENTO_MCP_TIMEOUT_MS");
  return fromEnv !== undefined && fromEnv >= 1000 ? fromEnv : DEFAULT_REQUEST_TIMEOUT_MS;
}

interface ResolvedRetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function resolveRetryConfig(override?: RetryOptions): ResolvedRetryConfig {
  const maxRetries = clampInt(override?.maxRetries ?? parseEnvNumber("MEMENTO_MCP_MAX_RETRIES"), DEFAULT_MAX_RETRIES, 0, 5);
  const baseDelayMs = clampInt(override?.baseDelayMs ?? parseEnvNumber("MEMENTO_MCP_RETRY_BASE_MS"), DEFAULT_RETRY_BASE_MS, 10, 10_000);
  const maxDelayMs = clampInt(
    override?.maxDelayMs ?? parseEnvNumber("MEMENTO_MCP_RETRY_MAX_MS"),
    DEFAULT_RETRY_MAX_MS,
    Math.max(50, baseDelayMs),
    30_000,
  );
  return { maxRetries, baseDelayMs, maxDelayMs, sleep: override?.sleep ?? defaultSleep };
}

function parseRetryAfterMs(header: string | null, maxDelayMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(maxDelayMs, Math.round(secs * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxDelayMs, Math.max(0, dateMs - Date.now()));
  }
  return undefined;
}

function computeBackoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number, retryAfterHeader: string | null): number {
  const retryAfter = parseRetryAfterMs(retryAfterHeader, maxDelayMs);
  if (retryAfter !== undefined) return retryAfter;
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitterCap = Math.min(50, Math.max(1, Math.floor(exp * 0.25)));
  const jitter = Math.floor(Math.random() * jitterCap);
  return Math.min(maxDelayMs, exp + jitter);
}

async function readErrorDetail(res: Response): Promise<string> {
  const base = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`.trim();
  try {
    const raw = (await res.text()).trim();
    if (!raw) return base;
    try {
      const parsed = JSON.parse(raw) as { detail?: unknown; error?: unknown; message?: unknown };
      const fromEnvelope = extractApiErrorMessage(parsed, "");
      if (fromEnvelope) return `${base}: ${fromEnvelope}`;
      const detail = parsed.detail ?? parsed.error ?? parsed.message;
      if (typeof detail === "string" && detail.trim()) return `${base}: ${detail.trim()}`;
      if (detail && typeof detail === "object") return `${base}: ${JSON.stringify(detail)}`;
    } catch (err) {
      // Plain text error body (non-JSON SyntaxError is expected; log unexpected parser issues).
      logMcpDiagIfUnexpected("mcp.remote.parseErrorBody", err, { status: res.status }, { ignoreSyntaxError: true });
    }
    return `${base}: ${raw.slice(0, 300)}`;
  } catch (err) {
    logMcpDiagIfUnexpected("mcp.remote.readErrorBody", err, { status: res.status });
    return base;
  }
}

export class RemoteClient {
  private _baseUrl: string;
  private jwt: string | undefined;
  private jwtAt = 0;
  private jwtInFlight: { key: string; promise: Promise<string> } | undefined;
  private readonly tokenLoader?: () => Promise<string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly configLoader?: () => Promise<RemoteCredentials | undefined>;
  private readonly timeoutOverride?: number;
  private readonly retryOverride?: RetryOptions;

  constructor(
    serverUrl: string,
    private token: string,
    tokenLoader?: (() => Promise<string | undefined>) | RemoteClientOptions,
    fetchImpl?: typeof fetch | RemoteClientOptions,
    options?: RemoteClientOptions,
  ) {
    this._baseUrl = normalizeBaseUrl(serverUrl);
    const resolvedTokenLoader = typeof tokenLoader === "function" ? tokenLoader : undefined;
    const resolvedFetchArg = typeof fetchImpl === "function" ? fetchImpl : undefined;
    const resolvedOptions: RemoteClientOptions | undefined =
      options ??
      (fetchImpl && typeof fetchImpl === "object"
        ? fetchImpl
        : tokenLoader && typeof tokenLoader === "object"
          ? tokenLoader
          : undefined);

    this.tokenLoader = resolvedTokenLoader;
    this.fetchImpl = resolvedOptions?.fetchImpl ?? resolvedFetchArg ?? globalThis.fetch;
    this.configLoader = resolvedOptions?.configLoader;
    this.timeoutOverride = resolvedOptions?.timeoutMs;
    this.retryOverride = resolvedOptions?.retry;
  }

  get baseUrl(): string {
    return this._baseUrl;
  }

  private async fetchWithRetry(doFetch: () => Promise<Response>, idempotent: boolean): Promise<Response> {
    if (!idempotent) return doFetch();
    const { maxRetries, baseDelayMs, maxDelayMs, sleep } = resolveRetryConfig(this.retryOverride);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch();
      } catch (err) {
        if (attempt < maxRetries && isTransientNetworkError(err)) {
          await sleep(computeBackoffMs(attempt, baseDelayMs, maxDelayMs, null));
          continue;
        }
        throw err;
      }
      if (attempt < maxRetries && RETRYABLE_STATUS_CODES.has(res.status)) {
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => {});
        await sleep(delayMs);
        continue;
      }
      return res;
    }
  }

  /** Applies refreshed credentials from configLoader; resets cached JWT whenever server or token changes. */
  private async refreshFromConfigLoader(): Promise<boolean> {
    if (!this.configLoader) return false;
    let fresh: RemoteCredentials | undefined;
    try {
      fresh = await this.configLoader();
    } catch {
      return false;
    }
    if (!fresh) return false;
    let changed = false;
    if (fresh.serverUrl) {
      const nextUrl = normalizeBaseUrl(fresh.serverUrl);
      if (nextUrl && nextUrl !== this._baseUrl) {
        this._baseUrl = nextUrl;
        changed = true;
      }
    }
    if (typeof fresh.token === "string") {
      const nextToken = fresh.token.trim();
      if (nextToken !== this.token) {
        this.token = nextToken;
        changed = true;
      }
    }
    if (changed) {
      this.jwt = undefined;
      this.jwtAt = 0;
      this.jwtInFlight = undefined;
    }
    return changed;
  }

  private async exchange(token: string): Promise<string> {
    if (!token) throw new RemoteAuthError(MISSING_LOGIN_MESSAGE, 401);

    if (isJwtShape(token)) {
      const me = await this.fetchWithRetry(
        () =>
          this.fetchImpl(`${this._baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
          }),
        true,
      );
      if (me.ok) return token;
      if (me.status === 401 || me.status === 403) {
        throw new RemoteAuthError(`${AUTH_EXPIRED_GUIDANCE} (${this._baseUrl} /api/auth/me returned ${me.status})`, me.status);
      }
      throw new RemoteHttpError(
        me.status,
        `${this._baseUrl} returned ${me.status} on sign-in; the server may be unreachable for now, try again shortly.`,
      );
    }

    // Non-JWT collector tokens go straight to /api/auth/token-exchange (avoids a guaranteed 401 on cold start).
    const res = await this.fetchWithRetry(
      () =>
        this.fetchImpl(`${this._baseUrl}/api/auth/token-exchange`, {
          method: "POST",
          headers: { "X-Collector-Token": token },
          signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
        }),
      true,
    );
    if (res.ok) {
      const data = (await res.json()) as { access_token?: string };
      if (data.access_token) return data.access_token;
    }
    // Compatibility fallback for direct-JWT test stubs or servers that only expose /api/auth/me.
    if (res.status === 404 && !isJwtShape(token)) {
      const me = await this.fetchWithRetry(
        () =>
          this.fetchImpl(`${this._baseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
          }),
        true,
      );
      if (me.ok) return token;
    }
    if (res.ok || res.status === 401 || res.status === 403) {
      throw new RemoteAuthError(
        `Invalid token: ${this._baseUrl} doesn't accept it. Sign in to the Memento app on this device again (it writes ~/.memento/collector.json); ` +
          `AI tools should start the MCP server bundled with the app, with no --token or MEMENTO_SERVER_TOKEN, so it always uses that sign-in. ${AUTH_EXPIRED_GUIDANCE}`,
        res.ok ? 401 : res.status,
      );
    }
    throw new RemoteHttpError(
      res.status,
      `${this._baseUrl} returned ${res.status} on sign-in; the server may be unreachable for now, try again shortly.`,
    );
  }

  private async ensureJwt(opts?: { skipConfigRefresh?: boolean }): Promise<string> {
    if (!opts?.skipConfigRefresh) {
      await this.refreshFromConfigLoader();
    }
    if (!this.token && this.tokenLoader) {
      const lazy = await this.tokenLoader().catch(() => undefined);
      if (lazy) this.token = lazy;
    }
    if (!this.token) throw new RemoteAuthError(MISSING_LOGIN_MESSAGE, 401);

    if (this.jwt && Date.now() - this.jwtAt < JWT_MAX_AGE_MS) return this.jwt;
    const key = `${this._baseUrl}\0${this.token}`;
    if (this.jwtInFlight?.key === key) return this.jwtInFlight.promise;

    const run = (async (): Promise<string> => {
      this.jwt = undefined;
      let jwt: string;
      try {
        jwt = await this.exchange(this.token);
      } catch (e) {
        let retried = false;
        if (await this.refreshFromConfigLoader()) {
          retried = true;
        } else if (this.tokenLoader) {
          const fresh = await this.tokenLoader();
          if (fresh && fresh !== this.token) {
            this.token = fresh;
            retried = true;
          }
        }
        if (!retried || !this.token) throw e;
        jwt = await this.exchange(this.token);
      }
      this.jwt = jwt;
      this.jwtAt = Date.now();
      return jwt;
    })().finally(() => {
      if (this.jwtInFlight?.promise === run) this.jwtInFlight = undefined;
    });
    this.jwtInFlight = { key, promise: run };
    return run;
  }

  private async request<T>(
    method: string,
    path: string,
    options: { params?: Record<string, unknown>; body?: unknown; retry?: boolean } = {},
  ): Promise<T> {
    await this.refreshFromConfigLoader();
    const buildUrl = () => {
      const url = new URL(`${this._baseUrl}${path}`);
      for (const [k, v] of Object.entries(options.params ?? {})) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
      }
      return url;
    };
    const upperMethod = method.toUpperCase();
    const idempotent = options.retry ?? (upperMethod === "GET" || upperMethod === "HEAD");
    const timeoutMs = resolveRequestTimeout(this.timeoutOverride);
    const send = (jwt: string) =>
      this.fetchWithRetry(
        () =>
          this.fetchImpl(buildUrl(), {
            method: upperMethod,
            headers: {
              Authorization: `Bearer ${jwt}`,
              ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
            },
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
            signal: AbortSignal.timeout(timeoutMs),
          }),
        idempotent,
      );
    const usedJwt = await this.ensureJwt({ skipConfigRefresh: true });
    let res = await send(usedJwt);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      // Only invalidate the cached JWT if no concurrent request has already refreshed it.
      if (this.jwt === usedJwt) {
        this.jwt = undefined;
      }
      res = await send(await this.ensureJwt());
    }
    if (!res.ok) {
      const detail = await readErrorDetail(res);
      if (res.status === 401 || res.status === 403) {
        throw new RemoteAuthError(`${detail} — ${AUTH_EXPIRED_GUIDANCE}`, res.status);
      }
      throw new RemoteHttpError(res.status, detail);
    }
    return (await res.json()) as T;
  }

  get = <T = Json>(path: string, params?: Record<string, unknown>) => this.request<T>("GET", path, { params, retry: true });
  post = <T = Json>(path: string, body?: unknown) => this.request<T>("POST", path, { body, retry: false });
  put = <T = Json>(path: string, body?: unknown) => this.request<T>("PUT", path, { body, retry: false });

  /**
   * Keyword + multi-chunk semantic hybrid search (with optional rerank & token budget);
   * falls back to plain keyword/title search only when semantic search is unsupported (404/405/501),
   * returns 5xx, times out / fails on network, or yields empty results. Auth errors (401/403) always propagate.
   */
  async search(query: string, limit = 5, toolFilter?: string, days?: number, maxTokens?: number): Promise<Json[]> {
    const { limit: safeLimit } = clampPagination({ limit }, { defaultLimit: 5, minLimit: 1, maxLimit: 500 });
    try {
      const sem = await this.get<Json>("/api/memory/semantic", {
        q: query,
        limit: safeLimit,
        tool_filter: toolFilter,
        days,
        max_tokens: maxTokens,
      });
      if (Array.isArray(sem.results) && sem.results.length) return sem.results as Json[];
    } catch (e) {
      if (isAuthFailure(e)) throw e;
      if (e instanceof RemoteHttpError && e.status >= 400 && e.status < 500 && e.status !== 404 && e.status !== 405) {
        throw e;
      }
      // fall through to keyword search on unsupported endpoint (404/405/501), 5xx, or network/timeout errors
    }
    const res = await this.get<Json>("/api/search", { q: query, limit: safeLimit, tool: toolFilter, days });
    return Array.isArray(res.results) ? (res.results as Json[]) : [];
  }

  /** The local day's report; the server needs the UTC offset in minutes (east negative, as in JS). */
  getDaily(date: string) {
    return this.get<Json>(`/api/daily/${encodeURIComponent(date)}`, { tz_offset: new Date().getTimezoneOffset() });
  }
}
