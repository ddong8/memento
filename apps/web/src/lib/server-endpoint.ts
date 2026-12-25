import { logWebDiag, logWebDiagIfUnexpected } from "./diag-log";

export const DEFAULT_OFFICIAL_SERVER = "https://mem.ihasy.com";
export const DEFAULT_LOCAL_SERVER = "http://localhost:8001";
export const REFRESH_TOKEN_STORAGE_KEY = "dr_refresh_token";
export const AUTH_REFRESH_LOCK_NAME = "memento-auth-refresh";

const RELAY_TUNNEL_PATH_RE = /^\/api\/relay\/t\/t_[A-Za-z0-9_-]{22}$/;

export type AuthSessionSyncEvent =
  | { type: "refreshed"; accessToken: string; refreshToken?: string }
  | { type: "revoked" };

type AuthSessionListener = (event: AuthSessionSyncEvent) => void;
const authSessionListeners = new Set<AuthSessionListener>();

export function subscribeAuthSessionChange(listener: AuthSessionListener): () => void {
  authSessionListeners.add(listener);
  return () => {
    authSessionListeners.delete(listener);
  };
}

function emitAuthSessionChange(event: AuthSessionSyncEvent): void {
  for (const listener of authSessionListeners) {
    try {
      listener(event);
    } catch (err) {
      logWebDiag("auth-session:listener", err);
    }
  }
}

/**
 * Validate a standalone mobile relay API URL passed via `/auth/handoff#api=...`.
 * Allows only the page's own origin or its dedicated sibling `relay.<domain>` HTTPS origin,
 * preventing open API redirection to arbitrary third-party hosts.
 */
export function isTrustedRelayApiUrl(rawApi: string, pageOrigin: string): boolean {
  const cleanApi = rawApi.trim().replace(/\/+$/, "");
  if (!cleanApi) return false;
  try {
    const apiUrl = new URL(cleanApi);
    const pageUrl = new URL(pageOrigin);
    if (apiUrl.search || apiUrl.hash) return false;
    if (!RELAY_TUNNEL_PATH_RE.test(apiUrl.pathname)) return false;
    if (apiUrl.origin === pageUrl.origin) return true;
    if (apiUrl.protocol !== "https:" || pageUrl.protocol !== "https:" || apiUrl.port) return false;
    const apiHost = apiUrl.hostname.toLowerCase();
    const pageHost = pageUrl.hostname.toLowerCase();
    if (apiHost === `relay.${pageHost}`) return true;
    const parts = pageHost.split(".");
    if (parts.length >= 3) {
      const parent = parts.slice(1).join(".");
      if (parent.includes(".") && apiHost === `relay.${parent}`) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface ServerHistoryItem {
  url: string;
  label?: string;
  lastUsed: number;
}

export function getCustomServerUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const val = localStorage.getItem("memento_custom_server");
    return val ? val.trim().replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

export function setCustomServerUrl(url: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!url) {
      localStorage.removeItem("memento_custom_server");
    } else {
      const clean = url.trim().replace(/\/+$/, "");
      localStorage.setItem("memento_custom_server", clean);
      addServerToHistory(clean);
    }
  } catch (err) {
    logWebDiagIfUnexpected("server-endpoint:set-custom-server", err);
  }
}

export function getServerHistory(): ServerHistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem("memento_server_history");
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function addServerToHistory(url: string, label?: string): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url.trim().replace(/\/+$/, "");
    if (!clean) return;
    const history = getServerHistory().filter((item) => item.url !== clean);
    history.unshift({ url: clean, label, lastUsed: Date.now() });
    localStorage.setItem("memento_server_history", JSON.stringify(history.slice(0, 10)));
  } catch (err) {
    logWebDiagIfUnexpected("server-endpoint:add-history", err);
  }
}

export function removeServerFromHistory(url: string): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url.trim().replace(/\/+$/, "");
    const history = getServerHistory().filter((item) => item.url !== clean);
    localStorage.setItem("memento_server_history", JSON.stringify(history));
  } catch (err) {
    logWebDiagIfUnexpected("server-endpoint:remove-history", err);
  }
}

export function clearServerHistory(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem("memento_server_history");
  } catch (err) {
    logWebDiagIfUnexpected("server-endpoint:clear-history", err);
  }
}

let _pendingServerSwitchOpen = false;
let _serverSwitchingInProgress = false;

export function setServerSwitchingInProgress(active: boolean): void {
  _serverSwitchingInProgress = active;
}

export function isServerSwitchingInProgress(): boolean {
  return _serverSwitchingInProgress;
}

export function openServerSwitchModal(): void {
  if (typeof window !== "undefined") {
    _pendingServerSwitchOpen = true;
    window.dispatchEvent(new CustomEvent("memento:open-server-switch"));
  }
}

export function consumePendingServerSwitchModal(): boolean {
  if (!_pendingServerSwitchOpen) return false;
  _pendingServerSwitchOpen = false;
  return true;
}

export async function testServerConnection(url: string): Promise<{ ok: boolean; latencyMs: number; error?: string; status?: number }> {
  const clean = url.trim().replace(/\/+$/, "");
  const startTime = Date.now();
  try {
    if (typeof window !== "undefined" && window.mementoDesktop?.server?.test) {
      return await window.mementoDesktop.server.test(clean);
    }
    // A memento server answers /health with {"status":"ok"}; any other site, or one that is down, doesn't.
    const res = await fetch(`${clean}/health`, { signal: AbortSignal.timeout(5000) });
    const latencyMs = Date.now() - startTime;
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    if (res.ok && body?.status === "ok") return { ok: true, latencyMs, status: res.status };
    return { ok: false, latencyMs, status: res.status, error: res.ok ? "不是 memento 服务器" : `HTTP ${res.status}` };
  } catch (err: unknown) {
    const latencyMs = Date.now() - startTime;
    const errorMsg = err instanceof Error ? err.message : "连接失败或超时";
    return { ok: false, latencyMs, error: errorMsg };
  }
}

export function getApiBase(): string {
  if (typeof window !== "undefined") {
    const custom = getCustomServerUrl();
    if (custom) {
      return custom;
    }
    const { protocol, hostname, port } = window.location;
    // Standard ports (80/443) behind reverse proxy -> API at same origin
    if (!port || port === "80" || port === "443") {
      return `${protocol}//${hostname}`;
    }
    // Local Next.js dev server (3000/3001) -> separate dev API on port 8001
    if (port === "3000" || port === "3001") {
      return `${protocol}//${hostname}:8001`;
    }
    // Single-port standalone / LAN / custom port (e.g. :8770, :8771) -> API at same origin
    return `${protocol}//${hostname}:${port}`;
  }
  return "http://localhost:8001";
}

/**
 * Whether a URL is Memento's own (the page's origin or the API's). Only those get the login token: the
 * workbench also fetches other sites' documents, which must never see it, and whose 401 is not ours.
 */
export function isOwnUrl(url: string): boolean {
  if (typeof window === "undefined") return true;
  try {
    const origin = new URL(url, window.location.href).origin;
    return origin === window.location.origin || origin === new URL(getApiBase()).origin;
  } catch {
    return false;
  }
}

/** True when the current (or given) route is a public share page (`/s` or `/s/<token>`) that must never auto-redirect on 401. */
export function isPublicSharePathname(pathname?: string | null): boolean {
  const path = pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  return path === "/s" || path.startsWith("/s/");
}

/**
 * Hard-navigate to the login page on 401 outside React router context so all
 * in-memory caches and state are cleanly reset.
 */
export function redirectToLogin(path = "/auth/login"): void {
  if (typeof window === "undefined") return;
  const loc = window.location;
  if (typeof loc.assign === "function") {
    loc.assign(new URL(path, loc.origin).toString());
  } else {
    loc.href = path;
  }
}

const AUTH_BOOTSTRAP_PATHS = [
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/refresh",
  "/api/auth/logout",
];

/** True when a URL targets an auth bootstrap/revocation route that must never trigger recursive 401 refresh. */
export function isAuthBootstrapUrl(urlOrPath: string): boolean {
  try {
    const pathname = urlOrPath.startsWith("/")
      ? urlOrPath.split("?")[0]
      : new URL(urlOrPath, "https://memento.local").pathname;
    return AUTH_BOOTSTRAP_PATHS.some((p) => pathname === p || pathname.endsWith(p));
  } catch (err) {
    logWebDiagIfUnexpected("server-endpoint:bootstrap-url", err);
    return false;
  }
}

export function getStoredRefreshToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function"
      ? localStorage.getItem(REFRESH_TOKEN_STORAGE_KEY)
      : null;
  } catch (err) {
    logWebDiagIfUnexpected("auth:read-refresh-token", err);
    return null;
  }
}

export function setStoredRefreshToken(token: string | null | undefined): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof localStorage === "undefined") return;
    if (token && token.trim()) {
      localStorage.setItem(REFRESH_TOKEN_STORAGE_KEY, token.trim());
    } else if (typeof localStorage.removeItem === "function") {
      localStorage.removeItem(REFRESH_TOKEN_STORAGE_KEY);
    }
  } catch (err) {
    logWebDiagIfUnexpected("auth:write-refresh-token", err);
  }
}

export interface SingleFlightRefreshResult {
  status: "refreshed" | "revoked" | "unavailable" | "transient_error";
  accessToken?: string;
  refreshToken?: string;
}

let inflightRefresh: Promise<SingleFlightRefreshResult> | null = null;
let refreshEpoch = 0;

export function resetRefreshFlight(): void {
  refreshEpoch += 1;
  inflightRefresh = null;
}

export function clearStoredRefreshToken(): void {
  resetRefreshFlight();
  if (typeof window === "undefined") return;
  try {
    if (typeof localStorage !== "undefined" && typeof localStorage.removeItem === "function") {
      localStorage.removeItem(REFRESH_TOKEN_STORAGE_KEY);
    }
  } catch (err) {
    logWebDiagIfUnexpected("auth:clear-refresh-token", err);
  }
}

export function revokeClientAuthSession(): void {
  resetRefreshFlight();
  if (typeof window !== "undefined") {
    try {
      if (typeof localStorage !== "undefined" && typeof localStorage.removeItem === "function") {
        localStorage.removeItem("dr_token");
        localStorage.removeItem(REFRESH_TOKEN_STORAGE_KEY);
      }
    } catch (err) {
      logWebDiagIfUnexpected("auth:revoke-storage", err);
    }
  }
  emitAuthSessionChange({ type: "revoked" });
}

async function withCrossTabRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks || typeof locks.request !== "function") {
    return fn();
  }
  let entered = false;
  try {
    return await locks.request(AUTH_REFRESH_LOCK_NAME, async () => {
      entered = true;
      return fn();
    });
  } catch (err) {
    // If the browser rejected acquiring the lock itself (e.g. opaque origin / restricted WebView),
    // fall back gracefully to in-process single-flight refresh.
    if (!entered) {
      logWebDiagIfUnexpected("auth-refresh:web-lock", err);
      return fn();
    }
    throw err;
  }
}

/**
 * Single-flight sliding refresh using stored `dr_refresh_token` via `POST /api/auth/refresh`.
 * Concurrent 401 callers share the same in-flight promise within a tab AND coordinate across
 * tabs via Web Locks (`navigator.locks.request("memento-auth-refresh", ...)`), re-reading
 * `localStorage` after acquiring the lock so a second tab reuses the freshly rotated token
 * instead of racing with a stale `refresh_token`.
 */
export function trySingleFlightRefresh(opts?: {
  fallbackAccessToken?: string | null;
}): Promise<SingleFlightRefreshResult> {
  const initialRefreshToken = getStoredRefreshToken();
  if (!initialRefreshToken) {
    return Promise.resolve({ status: "unavailable" });
  }
  if (inflightRefresh) {
    return inflightRefresh;
  }

  const myEpoch = refreshEpoch;
  const initialAccessToken = _getToken();
  let run: Promise<SingleFlightRefreshResult> | null = null;
  run = (async (): Promise<SingleFlightRefreshResult> => {
    try {
      return await withCrossTabRefreshLock(async (): Promise<SingleFlightRefreshResult> => {
        if (myEpoch !== refreshEpoch) {
          return { status: "unavailable" };
        }

        // Re-read storage after acquiring the cross-tab lock: another tab may have just rotated
        // the access/refresh tokens while we were queued on the lock.
        const currentAccessToken = _getToken();
        const currentRefreshToken = getStoredRefreshToken();
        const accessRotatedByPeer =
          Boolean(currentAccessToken) &&
          (currentAccessToken !== initialAccessToken ||
            (Boolean(opts?.fallbackAccessToken) && currentAccessToken !== opts?.fallbackAccessToken));
        const refreshRotatedByPeer =
          Boolean(currentAccessToken) &&
          Boolean(currentRefreshToken) &&
          currentRefreshToken !== initialRefreshToken;

        if (accessRotatedByPeer || refreshRotatedByPeer) {
          emitAuthSessionChange({
            type: "refreshed",
            accessToken: currentAccessToken!,
            refreshToken: currentRefreshToken ?? undefined,
          });
          return {
            status: "refreshed",
            accessToken: currentAccessToken!,
            refreshToken: currentRefreshToken ?? undefined,
          };
        }

        if (!currentRefreshToken) {
          return currentAccessToken ? { status: "unavailable" } : { status: "revoked" };
        }

        const base = getApiBase().replace(/\/+$/, "");
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        const bearerFallback = opts?.fallbackAccessToken ?? currentAccessToken;
        if (bearerFallback) {
          headers.Authorization = `Bearer ${bearerFallback}`;
        }
        const res = await fetch(`${base}/api/auth/refresh`, {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({ refresh_token: currentRefreshToken }),
        });

        if (myEpoch !== refreshEpoch) {
          return { status: "unavailable" };
        }

        if (res.status === 401 || res.status === 403) {
          const latestRefresh = getStoredRefreshToken();
          const latestAccess = _getToken();
          if (latestAccess && latestAccess !== initialAccessToken && latestRefresh && latestRefresh !== currentRefreshToken) {
            emitAuthSessionChange({
              type: "refreshed",
              accessToken: latestAccess,
              refreshToken: latestRefresh,
            });
            return {
              status: "refreshed",
              accessToken: latestAccess,
              refreshToken: latestRefresh,
            };
          }
          if (!latestRefresh || latestRefresh === currentRefreshToken) {
            revokeClientAuthSession();
            return { status: "revoked" };
          }
          return { status: "unavailable" };
        }

        if (!res.ok) {
          logWebDiag("auth-refresh:http-error", new Error(`HTTP ${res.status}`), { status: res.status });
          return { status: "transient_error" };
        }

        const data = (await res.json()) as {
          access_token?: string;
          refresh_token?: string;
        };
        if (myEpoch !== refreshEpoch) {
          return { status: "unavailable" };
        }
        if (!data?.access_token || typeof data.access_token !== "string") {
          logWebDiag("auth-refresh:invalid-payload", new Error("Missing access_token in refresh response"));
          return { status: "transient_error" };
        }

        try {
          if (typeof localStorage !== "undefined" && typeof localStorage.setItem === "function") {
            localStorage.setItem("dr_token", data.access_token);
          }
        } catch (err) {
          logWebDiagIfUnexpected("auth-refresh:persist-access", err);
        }
        if (data.refresh_token && typeof data.refresh_token === "string") {
          setStoredRefreshToken(data.refresh_token);
        }
        emitAuthSessionChange({
          type: "refreshed",
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
        });
        return {
          status: "refreshed",
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
        };
      });
    } catch (err) {
      logWebDiagIfUnexpected("auth-refresh:network", err);
      return { status: "transient_error" };
    } finally {
      if (inflightRefresh === run) {
        inflightRefresh = null;
      }
    }
  })();

  inflightRefresh = run;
  return run;
}

/** Authenticated fetch — wraps native fetch with JWT from localStorage and single-flight 401 refresh recovery. */
export async function authFetch(url: string, init?: RequestInit): Promise<Response> {
  const own = isOwnUrl(url);
  const token = own ? _getToken() : null;
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string>),
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  let res = await fetch(url, { ...init, headers });
  let attemptedToken = token;
  if (res.status === 401 && own && typeof window !== "undefined") {
    if (_serverSwitchingInProgress) return res;
    if (!isAuthBootstrapUrl(url)) {
      const latestToken = _getToken();
      if (latestToken && latestToken !== attemptedToken) {
        attemptedToken = latestToken;
        const retryHeaders: Record<string, string> = {
          ...(init?.headers as Record<string, string>),
          Authorization: `Bearer ${latestToken}`,
        };
        res = await fetch(url, { ...init, headers: retryHeaders });
        if (res.status !== 401) return res;
      }
      if (getStoredRefreshToken()) {
        const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: attemptedToken });
        if (refreshed.status === "refreshed" && refreshed.accessToken) {
          attemptedToken = refreshed.accessToken;
          const retryHeaders: Record<string, string> = {
            ...(init?.headers as Record<string, string>),
            Authorization: `Bearer ${refreshed.accessToken}`,
          };
          res = await fetch(url, { ...init, headers: retryHeaders });
          if (res.status !== 401) return res;
        } else if (refreshed.status === "transient_error") {
          return res;
        }
      }
    }
    const onAuthPage = window.location.pathname.startsWith("/auth/");
    const onLanding = window.location.pathname === "/";
    const onPublicShare = isPublicSharePathname();
    const currentStoredToken = _getToken();
    const tokenStillMatches = !currentStoredToken || currentStoredToken === attemptedToken;
    if (tokenStillMatches) {
      if (attemptedToken || !onPublicShare) {
        revokeClientAuthSession();
      }
      if (!onAuthPage && !onLanding && !onPublicShare) {
        redirectToLogin();
      }
    }
  }
  return res;
}


export function _getToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function"
      ? localStorage.getItem("dr_token")
      : null;
  } catch (err) {
    logWebDiagIfUnexpected("auth:read-access-token", err);
    return null;
  }
}
