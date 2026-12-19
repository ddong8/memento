export const DEFAULT_OFFICIAL_SERVER = "https://mem.ihasy.com";
export const DEFAULT_LOCAL_SERVER = "http://localhost:8001";

const RELAY_TUNNEL_PATH_RE = /^\/api\/relay\/t\/t_[A-Za-z0-9_-]{22}$/;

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
  } catch {}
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
  } catch {}
}

export function removeServerFromHistory(url: string): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url.trim().replace(/\/+$/, "");
    const history = getServerHistory().filter((item) => item.url !== clean);
    localStorage.setItem("memento_server_history", JSON.stringify(history));
  } catch {}
}

export function clearServerHistory(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem("memento_server_history");
  } catch {}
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

/** Authenticated fetch — wraps native fetch with JWT from localStorage. */
export function authFetch(url: string, init?: RequestInit): Promise<Response> {
  const own = isOwnUrl(url);
  const token = own ? _getToken() : null;
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string>),
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return fetch(url, { ...init, headers }).then((res) => {
    if (res.status === 401 && own && typeof window !== "undefined") {
      if (_serverSwitchingInProgress) return res;
      const onAuthPage = window.location.pathname.startsWith("/auth/");
      localStorage.removeItem("dr_token");
      if (!onAuthPage) {
        redirectToLogin();
      }
    }
    return res;
  });
}


export function _getToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function"
      ? localStorage.getItem("dr_token")
      : null;
  } catch {
    return null;
  }
}
