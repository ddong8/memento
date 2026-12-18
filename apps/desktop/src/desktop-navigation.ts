import { shell, type BrowserWindow } from "electron";
import { join } from "node:path";
import type { CollectorConfig } from "@memento/daemon";
import type { DaemonHost } from "./daemon-host";
import { classifyWillNavigate, describeServerConfigSource, isSameLocalOrigin, resolveDefaultDesktopRoute, resolveSameOriginAppPath, resolveStartupMode } from "./helpers";
import type { LocalServer } from "./local-server";
import type { MobileConnectManager } from "./mobile-connect";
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

export function buildOfflinePageQuery(opts: {
  serverUrl: string | undefined;
  serverOrigin: string;
  embeddedUrl: string;
  embeddedAvailable: boolean;
  managedServerUrl: string | undefined;
  envServerUrl: string | undefined;
  savedConfigFile: string | undefined;
  defaultUrl: string;
}): Record<string, string> {
  const isLocal = isSameLocalOrigin(opts.serverUrl, opts.embeddedUrl);
  const source = describeServerConfigSource({
    managedServerUrl: opts.managedServerUrl,
    envServerUrl: opts.envServerUrl,
    savedConfigFile: opts.savedConfigFile,
    isLocalStandalone: isLocal,
  });
  return {
    server: opts.serverOrigin,
    embedded: opts.embeddedAvailable ? "1" : "0",
    isLocal: isLocal ? "1" : "0",
    locked: opts.managedServerUrl ? "1" : "0",
    defaultUrl: opts.defaultUrl,
    source,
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
  } catch {
    /* ignore */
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
    } catch {
      /* ignore */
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

export async function loadAppUrlWithRetry(opts: {
  getWindow: () => BrowserWindow | undefined;
  target?: string;
  lastRoute?: string;
  hasToken: boolean;
  serverOrigin: () => string;
  handoffUrl: (route: string) => Promise<string | undefined>;
  isCurrentServerUrl: (url: string) => boolean;
  loadOfflinePage: () => Promise<void>;
}): Promise<void> {
  const initial = opts.getWindow();
  if (!initial || initial.isDestroyed()) return;
  const route = resolveDefaultDesktopRoute({
    target: opts.target,
    lastRoute: opts.lastRoute,
    hasToken: opts.hasToken,
  });
  const url = (await opts.handoffUrl(route)) ?? `${opts.serverOrigin()}${route}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const w = opts.getWindow();
    if (!w || w.isDestroyed()) return;
    try {
      await w.loadURL(url);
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
  await opts.loadOfflinePage().catch(() => {});
}

export async function navigateWindowToPath(opts: {
  path?: string;
  lastRoute?: string;
  getWindow: () => BrowserWindow | undefined;
  createWindow: (show: boolean) => void;
  isCurrentServerUrl: (url: string) => boolean;
  loadApp: (target?: string) => Promise<void>;
}): Promise<void> {
  const targetPath = opts.path || opts.lastRoute || "/";
  const w = opts.getWindow();
  if (!w || w.isDestroyed()) {
    opts.createWindow(true);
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
  } catch {
    // fallback to loadApp
  }
  await opts.loadApp(targetPath);
}

export function showOrRestoreWindow(opts: {
  path?: string;
  getWindow: () => BrowserWindow | undefined;
  createWindow: (show: boolean) => void;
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
  // Self-heal if the window was somehow stranded on an outdated non-app HTTP(S) origin
  if (!opts.isSwitchingServer()) {
    const cur = w.webContents.getURL();
    if (/^https?:\/\//i.test(cur) && !opts.isCurrentServerUrl(cur)) {
      try {
        if (new URL(cur).hostname.toLowerCase() !== "github.com") {
          opts.recoverWindowToCurrentServer();
        }
      } catch {
        /* ignore */
      }
    }
  }
}

export function toggleButlerView(opts: {
  getWindow: () => BrowserWindow | undefined;
  createWindow: (show: boolean) => void;
  navigateApp: (path?: string) => Promise<void>;
}): void {
  const w = opts.getWindow();
  if (!w || w.isDestroyed()) {
    opts.createWindow(true);
    void opts.navigateApp("/ask");
    return;
  }
  if (w.isVisible() && w.isFocused()) {
    w.hide();
    return;
  }
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  const cur = w.webContents.getURL();
  if (!cur.includes("/ask")) {
    void opts.navigateApp("/ask");
  }
  w.webContents
    .executeJavaScript(`(() => {
      const focusPrompt = () => {
        const input = document.querySelector('textarea, input[type="text"]');
        if (input && typeof input.focus === "function") {
          input.focus();
          return true;
        }
        return false;
      };
      if (!focusPrompt()) {
        setTimeout(focusPrompt, 50);
        setTimeout(focusPrompt, 150);
      }
    })()`)
    .catch(() => {});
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
  createWindow: (show: boolean, winOpts?: { deferLoad?: boolean }) => void;
  bootEmbeddedAndLoad: () => Promise<void>;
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
    opts.createWindow(!opts.hidden, { deferLoad: true });
    void opts.bootEmbeddedAndLoad();
    return;
  }
  opts.createWindow(!opts.hidden);
  if (cfg.token) await opts.daemon.start(cfg.serverUrl);
  else opts.daemon.setNoToken();
}
