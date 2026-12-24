import { shell, type BrowserWindow } from "electron";
import { join } from "node:path";
import type { CollectorConfig } from "@memento/daemon";
import type { DaemonHost } from "./daemon-host";
import { reconcileDaemonAfterSwitch } from "./desktop-auth";
import { DEFAULT_WINDOW_WIDTH, hideWindowToTray, resolveTitleBarHeight } from "./desktop-window-chrome";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import {
  classifyWillNavigate,
  describeServerConfigSource,
  isSameLocalOrigin,
  normalizeDesktopSkin,
  resolveDefaultDesktopRoute,
  resolveSameOriginAppPath,
  resolveStartupMode,
  type DesktopSkin,
} from "./helpers";
import type { LocalServer } from "./local-server";
import type { MobileConnectManager } from "./mobile-connect";
import { normalizeServerProfileKey, type ServerProfileStore } from "./server-profiles";
import { runWithTimeout } from "./updater";

/** Returns true if `url` shares an origin with `appOrigin` (treating localhost and 127.0.0.1 as equivalent). */
export function urlMatchesOrigin(url: string | undefined, appOrigin: string): boolean {
  try {
    const targetOrigin = new URL(url ?? "").origin;
    return targetOrigin === appOrigin || isSameLocalOrigin(targetOrigin, appOrigin);
  } catch {
    return false;
  }
}

export function buildStaticPageAppearanceQuery(opts: {
  dark: boolean;
  skin?: DesktopSkin;
  windowWidth?: number;
  platform?: NodeJS.Platform;
}): { theme: "dark" | "light"; skin: DesktopSkin; titlebar: "48" | "44" } {
  const titlebar = resolveTitleBarHeight(opts.windowWidth ?? DEFAULT_WINDOW_WIDTH, opts.platform);
  return {
    theme: opts.dark ? "dark" : "light",
    skin: normalizeDesktopSkin(opts.skin),
    titlebar: String(titlebar) as "48" | "44",
  };
}

export function buildBootingPageQuery(opts: {
  defaultUrl: string;
  locked: boolean;
  dark: boolean;
  skin?: DesktopSkin;
  windowWidth?: number;
  platform?: NodeJS.Platform;
  extraQuery?: Record<string, string>;
}): Record<string, string> {
  return {
    defaultUrl: opts.defaultUrl,
    locked: opts.locked ? "1" : "0",
    ...buildStaticPageAppearanceQuery({
      dark: opts.dark,
      skin: opts.skin,
      windowWidth: opts.windowWidth,
      platform: opts.platform,
    }),
    ...opts.extraQuery,
  };
}

export function buildOfflinePageQuery(opts: {
  serverUrl: string | undefined;
  serverOrigin: string;
  embeddedUrl: string;
  embeddedAvailable: boolean;
  managedServerUrl: string | undefined;
  envServerUrl: string | undefined;
  savedConfigFile: string | undefined;
  defaultUrl: string;
  dark?: boolean;
  skin?: DesktopSkin;
  windowWidth?: number;
  platform?: NodeJS.Platform;
}): Record<string, string> {
  const isLocal = isSameLocalOrigin(opts.serverUrl, opts.embeddedUrl);
  const source = describeServerConfigSource({
    managedServerUrl: opts.managedServerUrl,
    envServerUrl: opts.envServerUrl,
    savedConfigFile: opts.savedConfigFile,
    isLocalStandalone: isLocal,
  });
  const appearance =
    opts.dark !== undefined
      ? buildStaticPageAppearanceQuery({
          dark: opts.dark,
          skin: opts.skin,
          windowWidth: opts.windowWidth,
          platform: opts.platform,
        })
      : {};
  return {
    server: opts.serverOrigin,
    embedded: opts.embeddedAvailable ? "1" : "0",
    isLocal: isLocal ? "1" : "0",
    locked: opts.managedServerUrl ? "1" : "0",
    defaultUrl: opts.defaultUrl,
    source,
    ...appearance,
  };
}

export async function loadBundledHtmlPage(
  w: BrowserWindow | undefined,
  staticDir: string,
  filename: string,
  query: Record<string, string>,
): Promise<void> {
  if (!w || w.isDestroyed()) return;
  await w.loadFile(join(staticDir, filename), { query });
}

/**
 * Unloads the previous origin before mutating config or clearing storage during server switches:
 * 1) Stale pages can't fire 401 -> /auth/login redirects that abort loadURL or trigger openExternal;
 * 2) Chromium releases LocalStorage/Cookie file locks on Windows before clearStorageData runs.
 */
export async function detachWindowToBootingPage(
  getWindow: () => BrowserWindow | undefined,
  loadBootingPage: (extraQuery: Record<string, string>) => Promise<void>,
  targetUrl: string,
  switchingToEmbedded: boolean,
): Promise<void> {
  const initial = getWindow();
  if (!initial || initial.isDestroyed()) return;
  try {
    initial.webContents.stop();
  } catch (err) {
    logDesktopDiagIfUnexpected("navigation.detach_stop_initial", err);
  }
  const loadBoot = () =>
    loadBootingPage(
      switchingToEmbedded
        ? { mode: "standalone", target: targetUrl }
        : { mode: "switch", target: targetUrl },
    );
  for (let attempt = 0; attempt < 3; attempt++) {
    const w = getWindow();
    if (!w || w.isDestroyed()) return;
    try {
      w.webContents.stop();
    } catch (err) {
      logDesktopDiagIfUnexpected("navigation.detach_stop_attempt", err);
    }
    await runWithTimeout(loadBoot, 2_500);
    const after = getWindow();
    if (!after || after.isDestroyed()) return;
    const cur = after.webContents.getURL();
    if (cur.startsWith("file:") || cur === "about:blank") return;
    await new Promise((r) => setTimeout(r, 60));
  }
  const finalWin = getWindow();
  if (!finalWin || finalWin.isDestroyed()) return;
  await runWithTimeout(() => finalWin.loadURL("about:blank"), 1_500);
}

export const LOAD_URL_TIMEOUT_MS = 25_000;
export const OFFLINE_FALLBACK_TIMEOUT_MS = 5_000;

async function loadUrlWithTimeout(w: BrowserWindow, url: string, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    await w.loadURL(url);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      try {
        if (!w.isDestroyed() && w.webContents && !w.webContents.isDestroyed() && typeof w.webContents.stop === "function") {
          w.webContents.stop();
        }
      } catch {
        // best-effort cancel of hung navigation
      }
      reject(new Error(`loadURL timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([w.loadURL(url), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function loadAppUrlWithRetry(opts: {
  getWindow: () => BrowserWindow | undefined;
  target?: string;
  lastRoute?: string;
  hasToken: boolean;
  serverOrigin: () => string;
  handoffUrl: (route: string) => Promise<string | undefined>;
  skipHandoff?: boolean;
  onDirectLoad?: (route: string) => void;
  isCurrentServerUrl: (url: string) => boolean;
  loadOfflinePage: () => Promise<void>;
  loadTimeoutMs?: number;
}): Promise<void> {
  const initial = opts.getWindow();
  if (!initial || initial.isDestroyed()) return;
  const route = resolveDefaultDesktopRoute({
    target: opts.target,
    lastRoute: opts.lastRoute,
    hasToken: opts.hasToken,
  });
  const shouldSkipHandoff = Boolean(opts.skipHandoff) || !opts.hasToken || route === "/auth/login";
  let url: string;
  if (shouldSkipHandoff) {
    if (opts.hasToken && route !== "/auth/login") {
      opts.onDirectLoad?.(route);
    }
    url = `${opts.serverOrigin()}${route}`;
  } else {
    url = (await opts.handoffUrl(route)) ?? `${opts.serverOrigin()}${route}`;
  }
  const loadTimeoutMs = opts.loadTimeoutMs ?? LOAD_URL_TIMEOUT_MS;
  for (let attempt = 0; attempt < 3; attempt++) {
    const w = opts.getWindow();
    if (!w || w.isDestroyed()) return;
    try {
      await loadUrlWithTimeout(w, url, loadTimeoutMs);
      return;
    } catch (err) {
      const current = opts.getWindow();
      if (!current || current.isDestroyed()) return;
      const errno = (err as { errno?: number } | null)?.errno;
      if (errno === -3) {
        if (opts.isCurrentServerUrl(current.webContents.getURL())) return;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
      }
      break;
    }
  }
  await runWithTimeout(() => opts.loadOfflinePage(), OFFLINE_FALLBACK_TIMEOUT_MS).catch(() => {});
}

export interface CreateWindowOptions {
  /** Skip the default initial `loadApp()` call so the caller controls the first load. */
  deferLoad?: boolean;
  /** Load the bundled `booting.html` placeholder immediately while deferred (embedded startup). */
  showBootingPage?: boolean;
  /** Optional target route to load directly on initial creation instead of default `lastRoute`. */
  initialTarget?: string;
}

/**
 * Focuses the active, visible `/ask` composer textarea while skipping dormant kept-alive routes
 * (`[data-memento-dormant="true"]`), hidden elements (`offsetParent === null` with empty client rects),
 * and disabled / aria-hidden controls.
 */
export function buildButlerFocusScript(): string {
  return `(() => {
    const isVisibleFocusable = (el) => {
      if (!el || typeof el.focus !== "function" || el.disabled) return false;
      if (typeof el.closest === "function" && el.closest('[data-memento-dormant="true"], [aria-hidden="true"], [hidden], [inert]')) {
        return false;
      }
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const st = window.getComputedStyle(el);
        if (st && (st.display === "none" || st.visibility === "hidden")) return false;
      }
      const hasRects = typeof el.getClientRects === "function" && el.getClientRects().length > 0;
      return el.offsetParent != null || hasRects;
    };
    const selectors = [
      '[data-memento-route-keepalive="/ask"]:not([data-memento-dormant="true"]) textarea.ask-composer-textarea',
      'textarea.ask-composer-textarea',
      '[data-memento-route-keepalive="/ask"]:not([data-memento-dormant="true"]) textarea',
      'textarea',
      'input[type="text"]',
    ];
    const focusPrompt = () => {
      for (const sel of selectors) {
        const candidates = document.querySelectorAll(sel);
        for (const candidate of candidates) {
          if (isVisibleFocusable(candidate)) {
            candidate.focus();
            return true;
          }
        }
      }
      return false;
    };
    if (!focusPrompt()) {
      let focused = false;
      for (const delay of [50, 150, 350]) {
        setTimeout(() => {
          if (!focused) focused = focusPrompt();
        }, delay);
      }
      return false;
    }
    return true;
  })()`;
}

export const BUTLER_FOCUS_SCRIPT = buildButlerFocusScript();

export async function navigateWindowToPath(opts: {
  path?: string;
  lastRoute?: string;
  getWindow: () => BrowserWindow | undefined;
  createWindow: (show: boolean, winOpts?: CreateWindowOptions) => void;
  isCurrentServerUrl: (url: string) => boolean;
  loadApp: (target?: string) => Promise<void>;
}): Promise<void> {
  const targetPath = opts.path || opts.lastRoute || "/";
  const w = opts.getWindow();
  if (!w || w.isDestroyed()) {
    opts.createWindow(true, { deferLoad: true });
    await opts.loadApp(targetPath);
    return;
  }
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  try {
    const cur = w.webContents.getURL();
    if (opts.isCurrentServerUrl(cur)) {
      const script = `(() => {
        if (typeof window.__memento_client_push === "function") {
          window.__memento_client_push(${JSON.stringify(targetPath)});
          return true;
        }
        return false;
      })()`;
      const ok = await w.webContents.executeJavaScript(script, true);
      if (ok) return;
    }
  } catch (err) {
    // fallback to loadApp
    logDesktopDiagIfUnexpected("navigation.client_push", err);
  }
  await opts.loadApp(targetPath);
}

export function showOrRestoreWindow(opts: {
  path?: string;
  getWindow: () => BrowserWindow | undefined;
  createWindow: (show: boolean, winOpts?: CreateWindowOptions) => void;
  navigateApp: (path?: string) => Promise<void>;
  isSwitchingServer: () => boolean;
  isCurrentServerUrl: (url: string) => boolean;
  recoverWindowToCurrentServer: () => void;
}): void {
  if (opts.path) {
    void opts.navigateApp(opts.path);
    return;
  }
  const w = opts.getWindow();
  if (!w || w.isDestroyed()) {
    opts.createWindow(true);
    return;
  }
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  // Self-heal if the window was stranded on an empty/about:blank page or outdated non-app HTTP(S) origin
  if (!opts.isSwitchingServer()) {
    const cur = (w.webContents.getURL() ?? "").trim();
    if (!cur || cur === "about:blank") {
      opts.recoverWindowToCurrentServer();
    } else if (/^https?:\/\//i.test(cur) && !opts.isCurrentServerUrl(cur)) {
      try {
        if (new URL(cur).hostname.toLowerCase() !== "github.com") {
          opts.recoverWindowToCurrentServer();
        }
      } catch (err) {
        logDesktopDiagIfUnexpected("navigation.parse_stranded_url", err);
      }
    }
  }
}

export function toggleButlerView(opts: {
  getWindow: () => BrowserWindow | undefined;
  navigateApp: (path?: string) => Promise<void>;
}): void {
  const focusComposer = () => {
    const current = opts.getWindow();
    if (!current || current.isDestroyed()) return;
    current.webContents.executeJavaScript(BUTLER_FOCUS_SCRIPT).catch(() => {});
  };
  const w = opts.getWindow();
  if (!w || w.isDestroyed()) {
    // Delegate cold window creation through navigateApp("/ask") so createWindow runs with deferLoad: true
    // and only a single loadApp("/ask") fires (no competing default loadApp() or premature show flash).
    void opts.navigateApp("/ask").then(focusComposer, () => {});
    return;
  }
  if (w.isVisible() && w.isFocused()) {
    hideWindowToTray(w);
    return;
  }
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  const cur = w.webContents.getURL();
  if (!cur.includes("/ask")) {
    void opts.navigateApp("/ask").then(focusComposer, () => {});
  } else {
    focusComposer();
  }
}

/**
 * Links to other sites open in the browser; GitHub sign-in stays in the window.
 * Only web and mail links leave the app: a file:// or memento-media:// one handed to the system opened
 * Finder / Explorer (or the file in some other app) by itself; the workbench opens those.
 */
export function bindWindowOpenHandler(
  w: BrowserWindow,
  opts: {
    getServerOrigins: () => string[];
    getPreviousOrigins: () => string[];
    isSwitchingServer: () => boolean;
    navigateApp: (path: string) => Promise<void>;
    recoverWindowToCurrentServer: () => void;
  },
): void {
  w.webContents.setWindowOpenHandler(({ url }) => {
    const origins = opts.getServerOrigins();
    const inAppPath = resolveSameOriginAppPath(url, origins);
    if (inAppPath) {
      void opts.navigateApp(inAppPath);
      return { action: "deny" };
    }
    const action = classifyWillNavigate({
      targetUrl: url,
      currentUrl: w.isDestroyed() ? undefined : w.webContents.getURL(),
      appOrigins: origins,
      previousOrigins: opts.getPreviousOrigins(),
      switchingServer: opts.isSwitchingServer(),
    });
    if (action === "recover-app") {
      opts.recoverWindowToCurrentServer();
      return { action: "deny" };
    }
    if (action === "open-external" && /^(https?|mailto):/i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
}

export async function bootEmbeddedServerAndLoad(opts: {
  getWindow: () => BrowserWindow | undefined;
  localServer: LocalServer;
  mobileConnect: MobileConnectManager;
  daemon: DaemonHost;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  refreshTray: () => void;
  loadApp: () => Promise<void>;
}): Promise<void> {
  const sendProgress = (line: string) => {
    const w = opts.getWindow();
    if (w && !w.isDestroyed()) w.webContents.send("local-server:progress", line);
  };
  const res = await opts.localServer.embedded.start(sendProgress);
  if (res.ok && res.url) {
    const cur = opts.getConfig();
    if ((cur.serverUrl || "").replace(/\/+$/, "") !== res.url) {
      const updated = { ...cur, serverUrl: res.url, webUrl: undefined };
      opts.setConfig(updated);
      await opts.saveConfig(updated);
    }
    const latest = opts.getConfig();
    if (latest.token && opts.daemon.mode !== "running" && opts.daemon.mode !== "external") {
      await opts.daemon.start(latest.serverUrl);
      opts.refreshTray();
    } else if (!latest.token) {
      opts.daemon.setNoToken();
      opts.refreshTray();
    }
    void opts.mobileConnect.startIfEnabled(res.url).catch(() => {});
    await opts.loadApp();
    return;
  }
  const msg = res.error || "内置服务启动失败";
  const w = opts.getWindow();
  if (w && !w.isDestroyed()) {
    await w.webContents.executeJavaScript(`window.__mementoBootError && window.__mementoBootError(${JSON.stringify(msg)})`).catch(() => {});
  }
}

export async function runDesktopStartupMode(opts: {
  hidden: boolean;
  managedServerUrl: string | undefined;
  hasSavedServerConfig: boolean;
  envServerUrl: string | undefined;
  localServer: LocalServer;
  daemon: DaemonHost;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  createWindow: (show: boolean, winOpts?: CreateWindowOptions) => void;
  bootEmbeddedAndLoad: () => Promise<void>;
  onDaemonReady?: () => void;
}): Promise<void> {
  const embeddedUrl = opts.localServer.embedded.url();
  const cfg = opts.getConfig();
  const startupMode = resolveStartupMode({
    embeddedAvailable: opts.localServer.embedded.isAvailable(),
    managedServerUrl: opts.managedServerUrl,
    hasSavedServerConfig: opts.hasSavedServerConfig,
    envServerUrl: opts.envServerUrl,
    configServerUrl: cfg.serverUrl,
    embeddedUrl,
  });

  if (startupMode === "embedded-fresh" || startupMode === "embedded-existing") {
    if (startupMode === "embedded-fresh") {
      const updated = { ...cfg, serverUrl: embeddedUrl, webUrl: undefined };
      opts.setConfig(updated);
      await opts.saveConfig(updated);
    }
    opts.createWindow(!opts.hidden, { deferLoad: true, showBootingPage: true });
    void opts.bootEmbeddedAndLoad();
    return;
  }
  opts.createWindow(!opts.hidden);
  if (cfg.token) {
    // Launch daemon non-blocking so an unresponsive external daemon probe/kill cannot delay updater/notifications/tracker.
    void opts.daemon
      .start(cfg.serverUrl)
      .catch((err) => {
        logDesktopDiagIfUnexpected("navigation.startup_daemon_start", err);
      })
      .finally(() => {
        opts.onDaemonReady?.();
      });
  } else {
    opts.daemon.setNoToken();
  }
}

export interface PerformServerSwitchDeps {
  cleanUrl: string;
  resetAuth: boolean;
  getConfig: () => CollectorConfig;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  serverProfiles: Pick<ServerProfileStore, "save" | "get" | "delete">;
  recordPreviousOrigins: () => void;
  embeddedUrl: () => string;
  detachWindowForSwitch: (targetUrl: string, switchingToEmbedded: boolean) => Promise<void>;
  ensureEmbeddedForSwitch: (cleanUrl: string, switchingToEmbedded: boolean) => Promise<string>;
  restartNotifications: () => void;
  daemon: DaemonHost;
  refreshTray: () => void;
  getWindow: () => BrowserWindow | undefined;
  loadApp: (target?: string) => Promise<void>;
}

/**
 * Orchestrates a full server switch in strict safety order:
 *   1) Save previous server profile & record previous origins
 *   2) Detach window to booting page BEFORE mutating config or clearing storage (prevents stale 401 loops)
 *   3) Boot/reconcile embedded server when switching to standalone
 *   4) Persist config + restore saved target profile if available
 *   5) Restart notification SSE stream & reconcile daemon
 *   6) Clear ONLY target-origin storage when resetting auth without a saved profile, then loadApp
 */
export async function performServerSwitch(deps: PerformServerSwitchDeps): Promise<void> {
  const config = deps.getConfig();
  const previousServerUrl = config?.serverUrl ?? "";
  deps.daemon.log(`Switching server: ${previousServerUrl || "?"} -> ${deps.cleanUrl}${deps.resetAuth ? " (sign in again)" : ""}`);
  if (previousServerUrl && config?.token) {
    deps.serverProfiles.save(previousServerUrl, { token: config.token, lastRoute: config.lastRoute });
  }
  deps.recordPreviousOrigins();
  const switchingToEmbedded = isSameLocalOrigin(deps.cleanUrl, deps.embeddedUrl());
  await deps.detachWindowForSwitch(deps.cleanUrl, switchingToEmbedded);

  const targetUrl = await deps.ensureEmbeddedForSwitch(deps.cleanUrl, switchingToEmbedded);

  const sameServer = normalizeServerProfileKey(previousServerUrl) === normalizeServerProfileKey(targetUrl);
  const restoredProfile = !sameServer ? deps.serverProfiles.get(targetUrl) : null;

  config.serverUrl = targetUrl;
  config.webUrl = switchingToEmbedded ? undefined : targetUrl;
  if (restoredProfile?.token) {
    config.token = restoredProfile.token;
    config.lastRoute = restoredProfile.lastRoute;
  } else if (deps.resetAuth) {
    if (sameServer) deps.serverProfiles.delete(targetUrl);
    config.token = "";
    config.lastRoute = undefined;
  }
  await deps.saveConfig(config);

  deps.restartNotifications();
  await reconcileDaemonAfterSwitch(deps.daemon, {
    token: config.token,
    serverUrl: config.serverUrl,
    startIfToken: true,
    warnLabel: "Daemon restart on server switch error",
  });
  deps.refreshTray();

  const w = deps.getWindow();
  if (w && !w.isDestroyed()) {
    const shouldResetTargetStorage = deps.resetAuth && !restoredProfile?.token;
    if (shouldResetTargetStorage) {
      const targetOrigin = new URL(targetUrl).origin;
      await runWithTimeout(
        () => w.webContents.session.clearStorageData({ origin: targetOrigin, storages: ["cookies", "localstorage"] }),
        4_000,
      );
    }
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    await deps.loadApp(shouldResetTargetStorage ? "/auth/login" : undefined);
  }
}

export interface PerformStandaloneRecoverySwitchDeps {
  managedServerUrl?: string;
  embeddedAvailable: boolean;
  embeddedUrl: () => string;
  getConfig: () => CollectorConfig;
  setConfig: (next: CollectorConfig) => void;
  saveConfig: (cfg: CollectorConfig) => Promise<void>;
  serverProfiles: Pick<ServerProfileStore, "save" | "get">;
  recordPreviousOrigins: () => void;
  detachWindowForSwitch: (targetUrl: string, switchingToEmbedded: boolean) => Promise<void>;
  restartNotifications: () => void;
  daemon: DaemonHost;
  refreshTray: () => void;
  getWindow: () => BrowserWindow | undefined;
  bootEmbeddedAndLoad: () => Promise<void>;
  setSwitchingServer: (active: boolean) => void;
}

/** Switches from offline/boot recovery page into standalone embedded mode while preserving detach -> mutate -> origin-scoped clear order. */
export async function performStandaloneRecoverySwitch(
  deps: PerformStandaloneRecoverySwitchDeps,
): Promise<{ ok: boolean; error?: string }> {
  if (deps.managedServerUrl) {
    return { ok: false, error: `这台电脑的管理员已指定服务器 ${deps.managedServerUrl}，不能改用本机服务` };
  }
  if (!deps.embeddedAvailable) {
    return { ok: false, error: "当前安装包未包含内置单机服务" };
  }
  deps.setSwitchingServer(true);
  let handedOffToBoot = false;
  try {
    const embeddedUrl = deps.embeddedUrl();
    const cur = deps.getConfig();
    if (cur?.serverUrl && cur?.token) {
      deps.serverProfiles.save(cur.serverUrl, { token: cur.token, lastRoute: cur.lastRoute });
    }
    const savedStandalone = deps.serverProfiles.get(embeddedUrl);
    deps.recordPreviousOrigins();
    deps.daemon.log(`Switching from recovery page to standalone mode: ${cur?.serverUrl ?? "?"} -> ${embeddedUrl}`);
    await deps.detachWindowForSwitch(embeddedUrl, true);
    const updated: CollectorConfig = {
      ...cur,
      serverUrl: embeddedUrl,
      webUrl: undefined,
      token: savedStandalone?.token ?? "",
      lastRoute: savedStandalone?.lastRoute,
    };
    deps.setConfig(updated);
    await deps.saveConfig(updated);
    deps.restartNotifications();
    await reconcileDaemonAfterSwitch(deps.daemon, {
      token: updated.token,
      serverUrl: updated.serverUrl,
      startIfToken: false,
      warnLabel: "Daemon stop on standalone recovery error",
    });
    deps.refreshTray();
    const w = deps.getWindow();
    if (w && !w.isDestroyed() && !savedStandalone?.token) {
      const targetOrigin = new URL(embeddedUrl).origin;
      await runWithTimeout(
        () => w.webContents.session.clearStorageData({ origin: targetOrigin, storages: ["cookies", "localstorage"] }),
        4_000,
      );
    }
    handedOffToBoot = true;
    void deps.bootEmbeddedAndLoad().finally(() => {
      deps.setSwitchingServer(false);
    });
    return { ok: true };
  } finally {
    if (!handedOffToBoot) deps.setSwitchingServer(false);
  }
}

export const APP_USAGE_SHUTDOWN_SYNC_TIMEOUT_MS = 1_500;

/** Gracefully stops background services on quit, skipping embedded PG stop when embedded mode was never activated in this session. */
export async function shutdownDesktopServices(deps: {
  flushPendingRoute?: () => Promise<unknown>;
  stopAppUsage?: () => void;
  syncAppUsage?: () => Promise<unknown>;
  appUsageSyncTimeoutMs?: number;
  stopNotifications: () => void;
  disposeFrontmostWatcher: () => void;
  stopMobileConnect: () => Promise<unknown>;
  daemonMode: string;
  stopDaemon: () => Promise<unknown>;
  isEmbeddedActive: () => boolean;
  stopEmbedded: () => Promise<unknown>;
}): Promise<void> {
  deps.stopNotifications();
  deps.stopAppUsage?.();
  deps.disposeFrontmostWatcher();
  const tasks: Promise<unknown>[] = [deps.stopMobileConnect().catch(() => {})];
  if (deps.flushPendingRoute) {
    tasks.push(deps.flushPendingRoute().catch(() => {}));
  }
  const usageSyncTimeoutMs = deps.appUsageSyncTimeoutMs ?? APP_USAGE_SHUTDOWN_SYNC_TIMEOUT_MS;
  const usageSyncPromise = deps.syncAppUsage
    ? runWithTimeout(() => deps.syncAppUsage!(), usageSyncTimeoutMs).catch(() => {})
    : null;
  if (usageSyncPromise) {
    tasks.push(usageSyncPromise);
  }
  if (deps.daemonMode === "running" || deps.daemonMode === "starting") {
    tasks.push(deps.stopDaemon().catch(() => {}));
  }
  if (deps.isEmbeddedActive()) {
    // In standalone mode, flush final app usage stats to the local embedded server before stopping it.
    const stopEmbeddedTask = usageSyncPromise
      ? usageSyncPromise.then(() => deps.stopEmbedded()).catch(() => {})
      : deps.stopEmbedded().catch(() => {});
    tasks.push(stopEmbeddedTask);
  }
  await Promise.allSettled(tasks);
}

/**
 * Restarts background desktop services (embedded server if it was active before shutdown,
 * notifications, app usage tracker, mobile connect, and daemon) when an update handover fails
 * after `shutdownDesktopServices` already ran, preventing the app from staying alive as a zombie.
 */
export async function recoverDesktopServicesAfterFailedExit(deps: {
  wasEmbeddedActive: boolean;
  isEmbeddedAvailable: () => boolean;
  startEmbedded: () => Promise<{ ok: boolean; url?: string }>;
  startMobileConnect?: (url: string) => Promise<unknown>;
  startNotifications: () => void;
  startAppUsage: () => void;
  hasToken: boolean;
  ensureDaemon: () => Promise<unknown>;
  refreshTray: () => void;
}): Promise<void> {
  if (deps.wasEmbeddedActive && deps.isEmbeddedAvailable()) {
    try {
      const started = await deps.startEmbedded();
      if (started.ok && started.url && deps.startMobileConnect) {
        void deps.startMobileConnect(started.url).catch(() => {});
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("navigation.recover_embedded_after_failed_exit", err);
    }
  }
  deps.startNotifications();
  deps.startAppUsage();
  if (deps.hasToken) {
    try {
      await deps.ensureDaemon();
    } catch (err) {
      logDesktopDiagIfUnexpected("navigation.recover_daemon_after_failed_exit", err);
    }
  }
  deps.refreshTray();
}
