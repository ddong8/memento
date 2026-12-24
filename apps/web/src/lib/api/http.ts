import {
  _getToken,
  getApiBase,
  getStoredRefreshToken,
  isAuthBootstrapUrl,
  isPublicSharePathname,
  isServerSwitchingInProgress,
  redirectToLogin,
  revokeClientAuthSession,
  trySingleFlightRefresh,
} from "../server-endpoint";
import { LruMap } from "../lru-map";
import { invalidateDedupeKey } from "../request-dedupe";
import type { Json } from "../api-types";

export interface FetchOptions extends RequestInit {
  token?: string;
  skipCache?: boolean;
  /** Send If-None-Match / honor HTTP 304 ETag cache even when skipCache is true (e.g. getAskConversation). */
  useEtag?: boolean;
  /** Coalesce simultaneous in-flight GETs even when skipCache is true (used by fresh() / quotas mount bursts). */
  dedupInflight?: boolean;
  /** Optional short freshness window (ms) for `fresh()` so burst mount callers share a just-completed response. */
  freshCoalesceMs?: number;
  timeoutMs?: number;
}

// In-flight GET deduplication: if the same URL is requested while a previous
// request is still pending, return the same Promise. Cleared on completion.
const _inflight = new Map<string, Promise<unknown>>();
// Separate in-flight deduplication for skipCache/fresh GETs so simultaneous mount or wakeup
// refreshes (e.g. DeviceProvider + Sidebar + AskPage all calling getDevicesFresh) collapse into
// a single HTTP request — crucial on HTTP/1.1 standalone's 6-connection origin limit.
const _freshInflight = new Map<string, Promise<unknown>>();

// Short-lived response cache for idempotent GETs (60s), lives for the tab session.
const MAX_CACHE_ENTRIES = 300;
const _cache = new LruMap<string, { ts: number; data: unknown }>(MAX_CACHE_ENTRIES);
const CACHE_TTL_MS = 60_000;

// HTTP ETag cache for conditional GET requests (HTTP 304 Not Modified)
const MAX_ETAG_ENTRIES = 300;
const _etagCache = new LruMap<string, { etag: string; data: unknown }>(MAX_ETAG_ENTRIES);

function pruneExpiredCacheEntries(now: number) {
  for (const [k, entry] of _cache.entries()) {
    if (now - entry.ts >= CACHE_TTL_MS) {
      _cache.delete(k);
    } else {
      // LruMap preserves insertion/access order; break once non-expired entries are reached
      break;
    }
  }
}

// Monotonic invalidation epoch: any in-flight GET started before a mutation invalidates
// the cache must not write its pre-mutation response back into _cache / _etagCache.
let _cacheEpoch = 0;

export function seedApiEtagCache<T>(path: string, etag: string, data: T) {
  const base = getApiBase();
  const urlKey = `${base}${path}`;
  _etagCache.set(urlKey, { etag, data });
}

function inflightKeyFor(fullUrl: string, jwt: string | null | undefined): string {
  return jwt ? `${fullUrl}\0${jwt}` : fullUrl;
}

export function invalidateApiCache(prefix?: string) {
  _cacheEpoch += 1;
  invalidateDedupeKey(prefix);
  // Bump _cacheEpoch so stale in-flight responses cannot populate fresh cache, while keeping
  // _inflight / _freshInflight entries intact to prevent duplicate concurrent identical GETs.
  if (!prefix) {
    _cache.clear();
    _etagCache.clear();
    return;
  }
  for (const k of _cache.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _cache.delete(k);
  for (const k of _etagCache.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _etagCache.delete(k);
}

// Clear stale cached responses, ETags, and in-flight entries immediately when Mobile WebView
// switches API route (LAN / Tailscale / Relay) so subsequent requests target the new getApiBase().
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("memento_api_base_changed", () => {
    invalidateApiCache();
  });
}

export async function apiFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const { token, skipCache, useEtag, dedupInflight, freshCoalesceMs: _freshCoalesceMs, timeoutMs, ...init } = opts;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string>),
  };
  // Public endpoints never attach Authorization and never redirect on 401.
  // Landing page + install bootstrap probes live here.
  const isPublic = path.startsWith("/api/public/");

  // Auto-attach JWT from localStorage (explicit token param takes priority,
  // except for public endpoints which never carry credentials).
  const jwt = isPublic ? undefined : (token || _getToken());
  if (jwt) {
    headers["Authorization"] = `Bearer ${jwt}`;
  }

  const base = getApiBase();
  const method = (init.method || "GET").toUpperCase();
  const fullUrl = `${base}${path}`;
  const isGet = method === "GET";
  const cacheKey = isGet && !skipCache ? fullUrl : null;
  const inflightKey = inflightKeyFor(fullUrl, jwt);
  const freshKey = isGet && skipCache && dedupInflight && !init.signal ? inflightKey : null;

  if (cacheKey) {
    const hit = _cache.get(cacheKey);
    if (hit) {
      if (Date.now() - hit.ts < CACHE_TTL_MS) return hit.data as T;
      _cache.delete(cacheKey);
    }
    const pendingFresh = _freshInflight.get(inflightKey) as Promise<T> | undefined;
    if (pendingFresh) return pendingFresh;
    const pending = _inflight.get(inflightKey) as Promise<T> | undefined;
    if (pending) return pending;
  } else if (freshKey) {
    const pendingFresh = _freshInflight.get(freshKey) as Promise<T> | undefined;
    if (pendingFresh) return pendingFresh;
    const pendingGet = _inflight.get(freshKey) as Promise<T> | undefined;
    if (pendingGet) return pendingGet;
  }

  const reqEpoch = _cacheEpoch;
  const shouldUseEtag = isGet && (useEtag ?? !skipCache);
  const etagEntry = shouldUseEtag ? _etagCache.get(fullUrl) : undefined;
  if (etagEntry?.etag && !headers["If-None-Match"]) {
    headers["If-None-Match"] = etagEntry.etag;
  }

  const run = (async () => {
    const fetchOnce = async (reqHeaders: Record<string, string>): Promise<Response> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let signal = init.signal;
      if (timeoutMs && timeoutMs > 0) {
        const ctrl = new AbortController();
        if (init.signal) {
          if (init.signal.aborted) ctrl.abort(init.signal.reason);
          else init.signal.addEventListener("abort", () => ctrl.abort(init.signal?.reason), { once: true });
        }
        timer = setTimeout(() => ctrl.abort(new DOMException("Request timed out", "AbortError")), timeoutMs);
        signal = ctrl.signal;
      }
      try {
        return await fetch(fullUrl, { ...init, headers: reqHeaders, signal });
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    let res = await fetchOnce(headers);
    let attemptedToken = jwt;
    if (res.status === 401 && typeof window !== "undefined" && !isPublic) {
      if (isServerSwitchingInProgress()) throw new Error("Unauthorized");
      if (!isAuthBootstrapUrl(path)) {
        const latestToken = _getToken();
        if (latestToken && latestToken !== attemptedToken) {
          attemptedToken = latestToken;
          res = await fetchOnce({
            ...headers,
            Authorization: `Bearer ${latestToken}`,
          });
        }
        if (res.status === 401 && getStoredRefreshToken()) {
          const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: attemptedToken });
          if (refreshed.status === "refreshed" && refreshed.accessToken) {
            attemptedToken = refreshed.accessToken;
            const retryHeaders: Record<string, string> = {
              ...headers,
              Authorization: `Bearer ${refreshed.accessToken}`,
            };
            res = await fetchOnce(retryHeaders);
          } else if (refreshed.status === "transient_error") {
            throw new Error("Auth refresh temporarily unavailable");
          }
        }
      }
    }
    if (res.status === 304 && etagEntry) {
      return etagEntry.data as T;
    }
    if (!res.ok) {
      if (res.status === 401 && typeof window !== "undefined" && !isPublic) {
        if (isServerSwitchingInProgress()) throw new Error("Unauthorized");
        const onAuthPage = window.location.pathname.startsWith("/auth/");
        const onLanding = window.location.pathname === "/";
        const onPublicShare = isPublicSharePathname();
        const currentStoredToken = _getToken();
        // Only revoke / redirect when the stored token still matches the failed token (or was already cleared);
        // never clobber a newer login or concurrently refreshed session.
        const tokenStillMatches = !currentStoredToken || currentStoredToken === attemptedToken;
        if (tokenStillMatches) {
          if (attemptedToken || !onPublicShare) {
            revokeClientAuthSession();
          }
          if (!onAuthPage && !onLanding && !onPublicShare) redirectToLogin();
        }
        throw new Error("Unauthorized");
      }
      const text = await res.text().catch(() => "");
      throw new Error(`API ${res.status}: ${text}`);
    }
    const data = (await res.json()) as T;
    const resEtag = res.headers.get("etag") || res.headers.get("ETag");
    if (isGet && reqEpoch === _cacheEpoch) {
      if (cacheKey || freshKey) {
        const now = Date.now();
        pruneExpiredCacheEntries(now);
        _cache.set(fullUrl, { ts: now, data });
      }
      if (resEtag) {
        if (data && typeof data === "object") {
          (data as { _etag?: string })._etag = resEtag;
        }
        _etagCache.set(fullUrl, { etag: resEtag, data });
      }
    }
    return data;
  })();

  if (cacheKey) {
    _inflight.set(inflightKey, run);
    const cleanup = () => {
      if (_inflight.get(inflightKey) === run) _inflight.delete(inflightKey);
    };
    run.then(cleanup, cleanup);
  } else if (freshKey) {
    _freshInflight.set(freshKey, run);
    const cleanup = () => {
      if (_freshInflight.get(freshKey) === run) _freshInflight.delete(freshKey);
    };
    run.then(cleanup, cleanup);
  }
  return run;
}

export function invalidateProfileCache() {
  invalidateApiCache(`${getApiBase()}/api/profile`);
}

export function fresh<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const fullUrl = `${getApiBase()}${path}`;
  const isPublic = path.startsWith("/api/public/");
  const jwt = isPublic ? undefined : (opts.token || _getToken());
  const inflightKey = inflightKeyFor(fullUrl, jwt);
  const allowInflightReuse = opts.dedupInflight !== false && !opts.signal;
  // Reuse any already in-flight GET (whether `fresh:` or `get:`) for the same URL + token
  // unless the caller explicitly bypassed in-flight deduplication (`dedupInflight: false` / `force: true`).
  if (allowInflightReuse) {
    const pendingFresh = _freshInflight.get(inflightKey) as Promise<T> | undefined;
    if (pendingFresh) return pendingFresh;
    const pendingGet = _inflight.get(inflightKey) as Promise<T> | undefined;
    if (pendingGet) return pendingGet;
  }

  // Optional short coalescing window: if a response for this URL just landed moments ago
  // (and was not invalidated by SSE / mutations), reuse it to suppress mount-burst duplicates.
  if (allowInflightReuse && opts.freshCoalesceMs && opts.freshCoalesceMs > 0) {
    const hit = _cache.get(fullUrl);
    if (hit && Date.now() - hit.ts < opts.freshCoalesceMs) {
      return Promise.resolve(hit.data as T);
    }
  }

  _cache.delete(fullUrl);
  _etagCache.delete(fullUrl);
  return apiFetch<T>(path, { skipCache: true, dedupInflight: true, ...opts });
}

export const post = <T = Json>(path: string, body?: unknown) =>
  apiFetch<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

export const put = <T = Json>(path: string, body: unknown) =>
  apiFetch<T>(path, { method: "PUT", body: JSON.stringify(body) });
