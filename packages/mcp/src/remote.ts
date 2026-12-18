/**
 * The Memento server's REST API as the MCP server uses it. Authenticates with
 * the device's collector token (exchanged for a JWT, renewed before it expires)
 * or a JWT given directly; supports dynamic `configLoader` so switching servers
 * (e.g. standalone <-> cloud) or rotating tokens in `~/.memento/collector.json`
 * takes effect without restarting the MCP process.
 */
export type Json = Record<string, unknown>;

export interface RemoteCredentials {
  serverUrl?: string;
  token?: string;
}

export interface RemoteClientOptions {
  /** Dynamically reloads server URL and token (e.g. from ~/.memento/collector.json). */
  configLoader?: () => Promise<RemoteCredentials | undefined>;
  /** Request timeout in milliseconds (defaults to MEMENTO_MCP_TIMEOUT_MS or 30_000). */
  timeoutMs?: number;
}

const JWT_MAX_AGE_MS = 20 * 60 * 60_000; // tokens expire at 24 h
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const AUTH_TIMEOUT_MS = 10_000;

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

const isJwtShape = (token: string): boolean => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token.trim());

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function resolveRequestTimeout(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  const fromEnv = Number(process.env.MEMENTO_MCP_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 1000 ? fromEnv : DEFAULT_REQUEST_TIMEOUT_MS;
}

async function readErrorDetail(res: Response): Promise<string> {
  const base = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`.trim();
  try {
    const raw = (await res.text()).trim();
    if (!raw) return base;
    try {
      const parsed = JSON.parse(raw) as { detail?: unknown; error?: unknown; message?: unknown };
      const detail = parsed.detail ?? parsed.error ?? parsed.message;
      if (typeof detail === "string" && detail.trim()) return `${base}: ${detail.trim()}`;
      if (detail && typeof detail === "object") return `${base}: ${JSON.stringify(detail)}`;
    } catch {
      // plain text response body
    }
    return `${base}: ${raw.slice(0, 300)}`;
  } catch {
    return base;
  }
}

export class RemoteClient {
  private _baseUrl: string;
  private jwt: string | undefined;
  private jwtAt = 0;
  private jwtInFlight: { key: string; promise: Promise<string> } | undefined;
  private readonly configLoader?: () => Promise<RemoteCredentials | undefined>;
  private readonly timeoutOverride?: number;

  constructor(
    serverUrl: string,
    private token: string,
    private readonly tokenLoader?: () => Promise<string | undefined>,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    options?: RemoteClientOptions,
  ) {
    this._baseUrl = normalizeBaseUrl(serverUrl);
    this.configLoader = options?.configLoader;
    this.timeoutOverride = options?.timeoutMs;
  }

  get baseUrl(): string {
    return this._baseUrl;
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
      const me = await this.fetchImpl(`${this._baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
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
    const res = await this.fetchImpl(`${this._baseUrl}/api/auth/token-exchange`, {
      method: "POST",
      headers: { "X-Collector-Token": token },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token?: string };
      if (data.access_token) return data.access_token;
    }
    // Compatibility fallback for direct-JWT test stubs or servers that only expose /api/auth/me.
    if (res.status === 404 && !isJwtShape(token)) {
      const me = await this.fetchImpl(`${this._baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
      });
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

  private async request<T>(method: string, path: string, options: { params?: Record<string, unknown>; body?: unknown } = {}): Promise<T> {
    await this.refreshFromConfigLoader();
    const buildUrl = () => {
      const url = new URL(`${this._baseUrl}${path}`);
      for (const [k, v] of Object.entries(options.params ?? {})) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
      }
      return url;
    };
    const timeoutMs = resolveRequestTimeout(this.timeoutOverride);
    const send = async (jwt: string) =>
      this.fetchImpl(buildUrl(), {
        method,
        headers: { Authorization: `Bearer ${jwt}`, ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    let res = await send(await this.ensureJwt({ skipConfigRefresh: true }));
    if (res.status === 401) {
      this.jwt = undefined; // expired or server switched: exchange again once (re-checking configLoader)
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

  get = <T = Json>(path: string, params?: Record<string, unknown>) => this.request<T>("GET", path, { params });
  post = <T = Json>(path: string, body?: unknown) => this.request<T>("POST", path, { body });
  put = <T = Json>(path: string, body?: unknown) => this.request<T>("PUT", path, { body });

  /**
   * Keyword + multi-chunk semantic hybrid search (with optional rerank & token budget);
   * falls back to plain keyword/title search only when semantic search is unsupported (404/405/501),
   * returns 5xx, times out / fails on network, or yields empty results. Auth errors (401/403) always propagate.
   */
  async search(query: string, limit = 5, toolFilter?: string, days?: number, maxTokens?: number): Promise<Json[]> {
    try {
      const sem = await this.get<Json>("/api/memory/semantic", {
        q: query,
        limit,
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
    const res = await this.get<Json>("/api/search", { q: query, limit, tool: toolFilter, days });
    return Array.isArray(res.results) ? (res.results as Json[]) : [];
  }

  /** The local day's report; the server needs the UTC offset in minutes (east negative, as in JS). */
  getDaily(date: string) {
    return this.get<Json>(`/api/daily/${encodeURIComponent(date)}`, { tz_offset: new Date().getTimezoneOffset() });
  }
}
