import {
  extractApiErrorMessage,
  isAuthSessionSummary,
  isTokenScope,
  type AuthSessionSummary,
  type RefreshTokenPayload,
} from "@memento/core";
import type { BrowserWindow, Session } from "electron";
import type { CollectorConfig } from "@memento/daemon";
import type { DaemonHost, DaemonMode } from "./daemon-host";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { normalizeServerProfileKey, type ServerProfileStore } from "./server-profiles";
import { runWithTimeout } from "./updater";

/** Max wait time for collector-token -> Web handoff exchange before opening login directly. */
export const HANDOFF_TIMEOUT_MS = 3_500;
/** Debounce window for persisting SPA route transitions to disk (`collector.json` + `server-profiles.json`). */
export const ROUTE_PERSIST_DEBOUNCE_MS = 1_500;

/**
 * Returns true if a JWT carries a numeric `exp` claim that is already expired (or within `skewSec` of expiring).
 * Non-JWT strings or tokens without `exp` return false so legacy/test tokens remain cacheable.
 */
export function isJwtExpired(token: string, nowMs = Date.now(), skewSec = 60): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as { exp?: unknown };
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return false;
    return payload.exp * 1000 <= nowMs + skewSec * 1000;
  } catch {
    return false;
  }
}

/** True when `rawUrl` points at `/auth/login` on an HTTP(S) origin. */
export function isLoginPageUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const p = u.pathname.replace(/\/+$/, "") || "/";
    return p === "/auth/login";
  } catch {
    return false;
  }
}

/** True when `rawUrl` points at an `/auth` or `/auth/*` route on an HTTP(S) origin. */
export function isAuthPageUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return u.pathname === "/auth" || u.pathname.startsWith("/auth/");
  } catch {
    return false;
  }
}

/**
 * Extracts a persistable in-app route (`pathname + search`) from a navigation URL,
 * excluding landing (`/`) and public/auth routes (`/auth/*`, `/s/*`).
 */
export function extractPersistableRouteFromUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const p = u.pathname;
    if (!p || p === "/" || p === "/auth" || p.startsWith("/auth/") || p === "/s" || p.startsWith("/s/")) {
      return null;
    }
    return p + u.search;
  } catch {
    return null;
  }
}

/**
 * Extract the authenticated user's `collector_token` from a `/api/auth/me` payload,
 * validating shared `@memento/core` auth session contract fields when present.
 */
export function extractCollectorTokenFromProfile(raw: unknown): string | null {
  if (isAuthSessionSummary(raw)) {
    const tok = raw.collector_token?.trim();
    return tok || null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Partial<AuthSessionSummary>;
  if (rec.scope !== undefined && !isTokenScope(rec.scope)) return null;
  const tok = typeof rec.collector_token === "string" ? rec.collector_token.trim() : "";
  return tok || null;
}

/**
 * Signs the window in with the device's collector token when it has one and
 * the web session is missing (token-exchange -> /auth/handoff).
 */
export async function exchangeCollectorTokenForHandoff(opts: {
  serverUrl: string;
  serverOrigin: string;
  collectorToken: string | undefined;
  next: string;
  timeoutMs: number;
}): Promise<string | undefined> {
  if (!opts.collectorToken) return undefined;
  try {
    const res = await fetch(`${opts.serverUrl}/api/auth/token-exchange`, {
      method: "POST",
      headers: { "X-Collector-Token": opts.collectorToken },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) return undefined;
    const { access_token } = (await res.json()) as Partial<RefreshTokenPayload>;
    return access_token
      ? `${opts.serverOrigin}/auth/handoff#token=${encodeURIComponent(access_token)}&next=${encodeURIComponent(opts.next)}`
      : undefined;
  } catch {
    return undefined;
  }
}

export async function exchangeCollectorTokenForJwt(
  base: string,
  collectorToken?: string | null,
  timeoutMs = 10_000,
  tokenExchangePath = "/api/auth/token-exchange",
): Promise<string | null> {
  const tok = collectorToken?.trim();
  if (!tok) return null;
  try {
    const r = await fetch(`${base}${tokenExchangePath}`, {
      method: "POST",
      headers: { "X-Collector-Token": tok },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const body = (await r.json().catch(() => null)) as Partial<RefreshTokenPayload> | null;
    return body?.access_token ?? null;
  } catch {
    return null;
  }
}

export async function loginWithPasswordForJwt(
  base: string,
  email?: string,
  password?: string,
): Promise<string | null> {
  if (!email || !password) return null;
  try {
    const r = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return null;
    const body = (await r.json().catch(() => null)) as Partial<RefreshTokenPayload> | null;
    return body?.access_token ?? null;
  } catch {
    return null;
  }
}

export interface WebTokenCacheDeps {
  getWindow: () => BrowserWindow | undefined;
  getServerOrigin: () => string;
  isCurrentServerUrl: (url: string) => boolean;
  onTokenUpdated?: (token: string) => void;
}

/**
 * Main-process cache for the renderer's `localStorage.getItem("dr_token")` JWT.
 * Refreshed on auth (`auth:signed-in`) and page load/navigation (`did-finish-load`, `did-navigate-in-page`)
 * so background pollers (SSE notifications, app usage sync) never wake a throttled/hidden Chromium renderer.
 */
export class WebTokenCache {
  private token: string | null = null;
  private origin: string | null = null;
  private invalidated = false;

  constructor(private readonly deps: WebTokenCacheDeps) {}

  /** Return the cached JWT for the active server origin without waking the renderer. */
  getCached(): string | null {
    const currentOrigin = this.deps.getServerOrigin();
    if (this.invalidated || this.origin !== currentOrigin) return null;
    return this.token;
  }

  /** True when the cache holds a non-empty, non-expired token for the active server origin. */
  hasFreshCachedToken(nowMs = Date.now()): boolean {
    const cached = this.getCached();
    return Boolean(cached && !isJwtExpired(cached, nowMs));
  }

  /**
   * Read the JWT from the active window (when on the current server origin) and update the cache.
   * Triggers `onTokenUpdated` when a fresh non-empty token arrives or replaces a previous/invalidated one.
   */
  async refreshFromWindow(): Promise<string | null> {
    const w = this.deps.getWindow();
    const currentOrigin = this.deps.getServerOrigin();
    if (!w || w.isDestroyed()) return this.getCached();
    if (!this.deps.isCurrentServerUrl(w.webContents.getURL())) return this.getCached();
    try {
      const raw = (await w.webContents.executeJavaScript('localStorage.getItem("dr_token")', true)) as unknown;
      const next = typeof raw === "string" && raw.trim() ? raw.trim() : null;
      const prev = this.origin === currentOrigin ? this.token : null;
      const wasInvalidated = this.invalidated;
      this.origin = currentOrigin;
      this.token = next;
      this.invalidated = false;
      if (next && (next !== prev || wasInvalidated)) {
        this.deps.onTokenUpdated?.(next);
      }
      return next;
    } catch {
      return this.getCached();
    }
  }

  /**
   * Return the cached JWT if available; optionally falls back to a live renderer read for foreground
   * user-initiated IPC calls (`allowRendererRead: true`), while background callers stay strictly zero-wakeup.
   */
  async get(opts: { allowRendererRead?: boolean } = {}): Promise<string | null> {
    const cached = this.getCached();
    if (cached) return cached;
    if (opts.allowRendererRead) {
      return this.refreshFromWindow();
    }
    return null;
  }

  /** Mark the cached token invalid (e.g. after 401/403) until fresh auth or page navigation updates it. */
  invalidate(): void {
    this.token = null;
    this.invalidated = true;
  }

  /** Wipe cached token across server switches so credentials never cross server origins. */
  clear(): void {
    this.token = null;
    this.origin = null;
    this.invalidated = false;
  }
}

export interface WebLoginAdopterDeps {
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  getWebToken: () => Promise<string | null>;
  serverProfiles: ServerProfileStore;
  daemon: DaemonHost;
  refreshTray: () => void;
}

/**
 * Deduplicated sign-in adoption: reads the user's collector token after web login,
 * persists it, and starts/restarts the daemon against the active server.
 */
export function createWebLoginAdopter(deps: WebLoginAdopterDeps): (directCollectorToken?: string) => Promise<void> {
  let inflight: Promise<void> | null = null;

  return async function adoptWebLoginImpl(directCollectorToken?: string): Promise<void> {
    const config = deps.getConfig();
    const provided = directCollectorToken?.trim() || "";
    if (!provided && config.token) {
      if (deps.daemon.mode !== "running" && deps.daemon.mode !== "starting" && deps.daemon.mode !== "external") {
        deps.daemon.log(`Resuming daemon on ${config.serverUrl} with saved token`);
        await deps.daemon.start(config.serverUrl);
        deps.refreshTray();
      }
      return;
    }
    if (provided && config.token === provided && (deps.daemon.mode === "running" || deps.daemon.mode === "starting" || deps.daemon.mode === "external")) {
      return;
    }
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const current = deps.getConfig();
        let nextToken = provided;
        if (!nextToken) {
          const jwt = await deps.getWebToken();
          if (!jwt) return;
          const res = await fetch(`${current.serverUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${jwt}` },
            signal: AbortSignal.timeout(15_000),
          });
          if (!res.ok) {
            const errBody = await res.json().catch(() => null);
            deps.daemon.log(`adoptWebLogin /api/auth/me failed (${res.status}): ${extractApiErrorMessage(errBody, `HTTP ${res.status}`)}`);
            return;
          }
          const me: unknown = await res.json();
          nextToken = extractCollectorTokenFromProfile(me) || "";
        }
        if (!nextToken) return;
        const latest = deps.getConfig();
        const tokenChanged = Boolean(latest.token && latest.token !== nextToken);
        const updated = { ...latest, token: nextToken };
        deps.setConfig(updated);
        await deps.saveConfig(updated);
        deps.serverProfiles.save(updated.serverUrl, { token: nextToken, lastRoute: updated.lastRoute });
        deps.daemon.log(`Signed in on ${updated.serverUrl}: ${tokenChanged ? "restarting" : "starting"} the daemon`);
        if (tokenChanged) {
          await deps.daemon.restart(updated.serverUrl);
        } else {
          await deps.daemon.start(updated.serverUrl);
        }
        deps.refreshTray();
      } catch (err) {
        deps.daemon.log(`adoptWebLogin deferred (${err instanceof Error ? err.message : String(err)}); will retry on next navigation`);
      }
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

export interface DebouncedRouteSaverDeps {
  getConfig: () => CollectorConfig | undefined;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  serverProfiles: Pick<ServerProfileStore, "updateRoute">;
  debounceMs?: number;
}

/**
 * Coalesces rapid SPA route switches into a single disk write (`collector.json` + `server-profiles.json`)
 * after `debounceMs` (default 1500ms) and supports immediate `flush()` on window close / app quit so
 * the last visited route is never lost.
 */
export class DebouncedRouteSaver {
  private timer: NodeJS.Timeout | null = null;
  private pending: { serverUrl: string; route: string } | null = null;
  private inflightFlush: Promise<boolean> | null = null;
  private readonly debounceMs: number;

  constructor(private readonly deps: DebouncedRouteSaverDeps) {
    this.debounceMs = deps.debounceMs ?? ROUTE_PERSIST_DEBOUNCE_MS;
  }

  schedule(serverUrl: string, route: string): void {
    if (!serverUrl || !route || !route.startsWith("/") || route.startsWith("/auth/")) return;
    this.pending = { serverUrl, route };
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  hasPendingOrFlushing(): boolean {
    return this.pending !== null || this.inflightFlush !== null;
  }

  async flush(): Promise<boolean> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const item = this.pending;
    if (!item) {
      return this.inflightFlush ? this.inflightFlush : false;
    }
    this.pending = null;

    const prev = this.inflightFlush;
    const run = (async () => {
      if (prev) await prev.catch(() => {});
      const current = this.deps.getConfig();
      if (!current) return false;
      // Never write an older server's route onto a newly switched server config.
      if (normalizeServerProfileKey(current.serverUrl) !== normalizeServerProfileKey(item.serverUrl)) {
        return false;
      }
      const toSave = current.lastRoute === item.route ? current : { ...current, lastRoute: item.route };
      try {
        this.deps.serverProfiles.updateRoute(item.serverUrl, item.route);
      } catch (err) {
        logDesktopDiagIfUnexpected("auth.flush_route_profile", err);
      }
      try {
        await this.deps.saveConfig(toSave);
      } catch (err) {
        logDesktopDiagIfUnexpected("auth.flush_route_config", err);
      }
      return true;
    })().finally(() => {
      if (this.inflightFlush === run) this.inflightFlush = null;
    });

    this.inflightFlush = run;
    return run;
  }
}

/**
 * Coordinates direct cold-start navigation (skipping blocking `/api/auth/token-exchange` + `/auth/handoff`
 * double-load for an already-authenticated server) with automatic one-time `/auth/login` recovery when
 * Chromium's session expired or was cleared externally, while honoring explicit user sign-out.
 */
export class ColdStartHandoffCoordinator {
  private lastAuthOrigin: string | undefined;
  private explicitSignOutOrigin: string | null = null;
  private readonly attemptedFallbackOrigins = new Set<string>();
  private readonly directStartPendingRoutes = new Map<string, string>();
  private handoffInFlight = false;

  constructor(initialLastAuthOrigin?: string) {
    const normalized = normalizeServerProfileKey(initialLastAuthOrigin);
    this.lastAuthOrigin = normalized || undefined;
  }

  getLastAuthOrigin(): string | undefined {
    return this.lastAuthOrigin;
  }

  canSkipHandoff(originUrl: string | undefined): boolean {
    const key = normalizeServerProfileKey(originUrl);
    if (!key) return false;
    if (this.explicitSignOutOrigin === key) return false;
    return this.lastAuthOrigin === key;
  }

  isExplicitlySignedOut(originUrl: string | undefined): boolean {
    const key = normalizeServerProfileKey(originUrl);
    return Boolean(key && this.explicitSignOutOrigin === key);
  }

  noteDirectLoad(originUrl: string | undefined, route: string): void {
    const key = normalizeServerProfileKey(originUrl);
    if (!key || !route || !route.startsWith("/") || route.startsWith("/auth/")) return;
    this.directStartPendingRoutes.set(key, route);
  }

  /**
   * Marks `originUrl` as having an authenticated web session.
   * Only clears the one-time recovery loop guard on an explicit sign-in (`explicitSignIn: true`)
   * so a server that rejects freshly minted tokens can never cause a redirect loop.
   */
  markAuthenticated(originUrl: string | undefined, opts: { explicitSignIn?: boolean } = {}): boolean {
    const key = normalizeServerProfileKey(originUrl);
    if (!key) return false;
    if (this.explicitSignOutOrigin === key) {
      this.explicitSignOutOrigin = null;
    }
    if (opts.explicitSignIn) {
      this.attemptedFallbackOrigins.delete(key);
    }
    if (this.lastAuthOrigin === key) return false;
    this.lastAuthOrigin = key;
    return true;
  }

  /** Records an explicit user sign-out (`POST /api/auth/logout`) so `/auth/login` will not auto-relogin. */
  markExplicitSignOut(originUrl: string | undefined): boolean {
    const key = normalizeServerProfileKey(originUrl);
    if (!key) return false;
    this.explicitSignOutOrigin = key;
    this.directStartPendingRoutes.delete(key);
    if (this.lastAuthOrigin === key) {
      this.lastAuthOrigin = undefined;
      return true;
    }
    return false;
  }

  /** Clears per-origin fallback/sign-out state during a server switch. */
  resetForServerSwitch(targetOriginUrl: string | undefined, opts: { clearPersistedAuth?: boolean } = {}): boolean {
    const key = normalizeServerProfileKey(targetOriginUrl);
    this.explicitSignOutOrigin = null;
    if (key) {
      this.attemptedFallbackOrigins.delete(key);
      this.directStartPendingRoutes.delete(key);
    }
    if (opts.clearPersistedAuth && key && this.lastAuthOrigin === key) {
      this.lastAuthOrigin = undefined;
      return true;
    }
    return false;
  }

  async tryRecoverOnLoginPage(opts: {
    url: string;
    serverOrigin: string;
    hasToken: boolean;
    lastRoute?: string;
    isSwitchingServer: boolean;
    isCurrentServerUrl: (url: string) => boolean;
    handoffUrl: (route: string) => Promise<string | undefined>;
    loadUrl: (url: string) => Promise<void>;
    onAuthOriginChanged?: (next: string | undefined) => void;
  }): Promise<"skipped" | "recovered" | "failed"> {
    if (opts.isSwitchingServer || !opts.hasToken || !opts.isCurrentServerUrl(opts.url)) return "skipped";
    if (!isLoginPageUrl(opts.url)) return "skipped";

    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      return "skipped";
    }
    if (parsed.searchParams.has("error")) return "skipped";

    const key = normalizeServerProfileKey(opts.serverOrigin);
    if (!key) return "skipped";
    if (this.explicitSignOutOrigin === key) return "skipped";
    if (this.attemptedFallbackOrigins.has(key) || this.handoffInFlight) return "skipped";

    this.attemptedFallbackOrigins.add(key);
    this.handoffInFlight = true;

    const nextParam = parsed.searchParams.get("next");
    const safeNext =
      nextParam && nextParam.startsWith("/") && !/^\/[/\\]/.test(nextParam) && !nextParam.startsWith("/auth/")
        ? nextParam
        : undefined;
    const pendingRoute = this.directStartPendingRoutes.get(key);
    const fallbackRoute =
      opts.lastRoute && opts.lastRoute !== "/" && opts.lastRoute.startsWith("/") && !opts.lastRoute.startsWith("/auth/")
        ? opts.lastRoute
        : undefined;
    const targetRoute = safeNext ?? pendingRoute ?? fallbackRoute ?? "/ask";

    try {
      const handoff = await opts.handoffUrl(targetRoute);
      // Re-check after async network exchange in case explicit sign-out or server switch arrived mid-flight.
      if (this.explicitSignOutOrigin === key || opts.isSwitchingServer) {
        return "skipped";
      }
      if (!handoff) {
        if (this.lastAuthOrigin === key) {
          this.lastAuthOrigin = undefined;
          opts.onAuthOriginChanged?.(undefined);
        }
        return "failed";
      }
      this.directStartPendingRoutes.delete(key);
      await opts.loadUrl(handoff);
      return "recovered";
    } catch (err) {
      logDesktopDiagIfUnexpected("auth.login_fallback_handoff", err);
      return "failed";
    } finally {
      this.handoffInFlight = false;
    }
  }
}

const boundSignOutSessions = new WeakSet<Session>();

/**
 * Observes `POST /api/auth/logout` requests initiated by Memento's web page via Chromium's native URL filter
 * (zero overhead on other requests) so explicit sign-out suppresses automatic `/auth/login` handoff recovery.
 */
export function bindExplicitSignOutMonitor(
  session: Session | undefined,
  opts: {
    isAllowedLogoutUrl: (url: string) => boolean;
    onExplicitSignOut: () => void;
  },
): boolean {
  if (!session?.webRequest || typeof session.webRequest.onBeforeRequest !== "function") return false;
  if (boundSignOutSessions.has(session)) return false;
  boundSignOutSessions.add(session);
  session.webRequest.onBeforeRequest(
    { urls: ["*://*/api/auth/logout", "*://*/api/auth/logout?*"] },
    (details, callback) => {
      try {
        if (details.method.toUpperCase() === "POST" && opts.isAllowedLogoutUrl(details.url)) {
          opts.onExplicitSignOut();
        }
      } finally {
        callback({});
      }
    },
  );
  return true;
}

export interface SyncLastRouteOptions {
  getWindow: () => BrowserWindow | undefined;
  isSwitchingServer: () => boolean;
  isCurrentServerUrl: (url: string) => boolean;
  adoptWebLogin: () => Promise<void>;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  serverProfiles: Pick<ServerProfileStore, "updateRoute">;
  routeSaver?: Pick<DebouncedRouteSaver, "schedule">;
  navigatedUrl?: string;
  skipAdoptWebLogin?: boolean;
  skipRendererRouteRead?: boolean;
}

function recordLastRoute(
  opts: Pick<SyncLastRouteOptions, "getConfig" | "setConfig" | "saveConfig" | "serverProfiles" | "routeSaver">,
  route: string | null,
): void {
  if (!route || !route.startsWith("/") || route.startsWith("/auth/")) return;
  const current = opts.getConfig();
  if (route === current.lastRoute) return;
  const updated = { ...current, lastRoute: route };
  opts.setConfig(updated);
  if (opts.routeSaver) {
    opts.routeSaver.schedule(updated.serverUrl, route);
  } else {
    void opts.saveConfig(updated);
    opts.serverProfiles.updateRoute(updated.serverUrl, route);
  }
}

export async function syncLastRouteFromWindow(opts: SyncLastRouteOptions): Promise<void> {
  const w = opts.getWindow();
  if (opts.isSwitchingServer() || !w || w.isDestroyed()) return;
  const initialUrl = opts.navigatedUrl || w.webContents.getURL();
  if (!opts.isCurrentServerUrl(initialUrl)) return;
  if (!opts.skipAdoptWebLogin) {
    await opts.adoptWebLogin();
  }
  const after = opts.getWindow();
  const afterUrl = opts.navigatedUrl || (after && !after.isDestroyed() ? after.webContents.getURL() : "");
  if (opts.isSwitchingServer() || !after || after.isDestroyed() || !opts.isCurrentServerUrl(afterUrl)) return;

  const routeFromUrl = extractPersistableRouteFromUrl(afterUrl);
  if (routeFromUrl) {
    recordLastRoute(opts, routeFromUrl);
    return;
  }
  if (opts.skipRendererRouteRead) return;

  try {
    const route = (await after.webContents.executeJavaScript('localStorage.getItem("memento_last_route")', true)) as string | null;
    recordLastRoute(opts, route);
  } catch (err) {
    logDesktopDiagIfUnexpected("auth.sync_last_route", err);
  }
}

export interface HandleDesktopPageNavigationOpts {
  source: "in-page" | "finish-load";
  navigatedUrl?: string;
  getWindow: () => BrowserWindow | undefined;
  isSwitchingServer: () => boolean;
  isCurrentServerUrl: (url: string) => boolean;
  getServerOrigin: () => string;
  daemonMode: DaemonMode;
  webTokenCache: Pick<WebTokenCache, "hasFreshCachedToken" | "refreshFromWindow" | "invalidate">;
  authHandoff: ColdStartHandoffCoordinator;
  adoptWebLogin: () => Promise<void>;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  serverProfiles: Pick<ServerProfileStore, "updateRoute">;
  routeSaver: Pick<DebouncedRouteSaver, "schedule">;
  handoffUrl: (route: string) => Promise<string | undefined>;
  loadUrl: (url: string) => Promise<void>;
  onAuthOriginChanged?: (next: string | undefined) => void;
}

/**
 * Handles `did-navigate-in-page` and `did-finish-load` events:
 * - On `/auth/login`: invalidates stale token cache and triggers one-time recovery handoff if appropriate.
 * - On `did-navigate-in-page` when `webTokenCache` already holds a fresh token and daemon is running:
 *   tracks route straight from `navigatedUrl` with ZERO `executeJavaScript` IPC and debounced disk writes.
 * - On full page load or cold/unauthenticated state: refreshes token cache, records authenticated origin,
 *   adopts login for the daemon, and updates route via debounced saver.
 */
export async function handleDesktopPageNavigation(opts: HandleDesktopPageNavigationOpts): Promise<void> {
  const w = opts.getWindow();
  if (opts.isSwitchingServer() || !w || w.isDestroyed()) return;
  const url = opts.navigatedUrl || w.webContents.getURL();
  if (!opts.isCurrentServerUrl(url)) return;

  const origin = opts.getServerOrigin();
  const cfg = opts.getConfig();

  if (isLoginPageUrl(url)) {
    opts.webTokenCache.invalidate();
    await opts.authHandoff.tryRecoverOnLoginPage({
      url,
      serverOrigin: origin,
      hasToken: Boolean(cfg.token),
      lastRoute: cfg.lastRoute,
      isSwitchingServer: opts.isSwitchingServer(),
      isCurrentServerUrl: opts.isCurrentServerUrl,
      handoffUrl: opts.handoffUrl,
      loadUrl: opts.loadUrl,
      onAuthOriginChanged: opts.onAuthOriginChanged,
    });
    return;
  }

  const isAuthPath = isAuthPageUrl(url);
  const daemonReady = opts.daemonMode === "running" || opts.daemonMode === "starting" || opts.daemonMode === "external";
  const fastSpaPath =
    opts.source === "in-page" &&
    !isAuthPath &&
    Boolean(cfg.token) &&
    daemonReady &&
    opts.webTokenCache.hasFreshCachedToken();

  if (fastSpaPath) {
    const route = extractPersistableRouteFromUrl(url);
    recordLastRoute(opts, route);
    return;
  }

  const freshToken = await opts.webTokenCache.refreshFromWindow();
  if (!isAuthPath && freshToken && !isJwtExpired(freshToken)) {
    if (opts.authHandoff.markAuthenticated(origin)) {
      opts.onAuthOriginChanged?.(opts.authHandoff.getLastAuthOrigin());
    }
  }

  await syncLastRouteFromWindow({
    getWindow: opts.getWindow,
    isSwitchingServer: opts.isSwitchingServer,
    isCurrentServerUrl: opts.isCurrentServerUrl,
    adoptWebLogin: opts.adoptWebLogin,
    getConfig: opts.getConfig,
    setConfig: opts.setConfig,
    saveConfig: opts.saveConfig,
    serverProfiles: opts.serverProfiles,
    routeSaver: opts.routeSaver,
    navigatedUrl: url,
    skipAdoptWebLogin: false,
    skipRendererRouteRead: opts.source === "in-page",
  });
}

/** Stops any running daemon on server switch, then optionally restarts it against the new server or marks no-token. */
export async function reconcileDaemonAfterSwitch(
  daemon: DaemonHost,
  opts: { token: string | undefined; serverUrl: string; startIfToken: boolean; warnLabel: string },
): Promise<void> {
  try {
    if (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external") {
      await runWithTimeout(() => daemon.stopAll(), 10_000);
    }
    if (opts.token) {
      if (opts.startIfToken) await daemon.start(opts.serverUrl);
    } else {
      daemon.setNoToken();
    }
  } catch (err) {
    console.warn(`${opts.warnLabel}:`, err);
  }
}
