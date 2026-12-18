import { app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, MenuItem, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, ShareMenu, shell, Tray, utilityProcess } from "electron";
import { autoUpdater } from "electron-updater";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, release as osRelease } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Lock application display name across macOS menu bar, dock and notification center
app.name = "Memento";
app.setName("Memento");

// Hardware accelerated rendering & smooth composite layers
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");

import { DEFAULT_SERVER_URL, deviceFilePath, loadConfig, managedPolicy, pathAllowed, readLocalApiInfo, saveConfig, type CollectorConfig } from "@memento/daemon";

/** The server this computer uses by default: the one the company's IT fixed (managed policy), else memento's. */
const defaultServerUrl = (): string => managedPolicy().serverUrl || DEFAULT_SERVER_URL;

import { DaemonHost, type DaemonMode } from "./daemon-host";
import { migrateServerData, type EmbeddedProcessHandle } from "./embedded-server";
import { activateWeChatApp, formatShareTextForWeChat, stageShareFile, writeFileToOsClipboard } from "./file-share";
import { disposeFrontmostAppWatcher, getFrontmostAppName } from "./frontmost-app";
import { AppUsageTracker } from "./app-usage";
import { LocalServer } from "./local-server";
import { dispatchPlatformNotificationFallback, fetchTextWithLimits, nodeReadableToWebStream } from "./media-and-notify";
import { MobileConnectManager, type MobileConnectUpdate } from "./mobile-connect";
import { DesktopNotificationController } from "./notification-controller";
import { normalizeServerProfileKey, ServerProfileStore } from "./server-profiles";
import { DesktopUpdateController, performMacUpdateInstall, runWithTimeout, type DownloadedUpdateInfo } from "./updater";
import {
  authorizeMementoMediaRequest,
  buildContextMenuItems,
  buildMediaCorsHeaders,
  classifyWillNavigate,
  createNotificationDeduper,
  describeServerConfigSource,
  getMediaMimeType,
  hasConfiguredServer,
  isBundledStaticPage,
  isSameLocalOrigin,
  isSensitiveLocalPath,
  loadDesktopPrefs,
  mediaRemoteUrl,
  normalizeDesktopTheme,
  normalizeMenuItems,
  parseByteRange,
  parseMementoMediaFilePath,
  probeDaemonAfterResume,
  resolveDefaultDesktopRoute,
  resolveEffectiveDarkTheme,
  resolveSameOriginAppPath,
  resolveStartupMode,
  resolveWindowBackgroundColor,
  saveDesktopPrefs,
  shouldPromptNativeServerSwitchConfirm,
  validateSwitchServerUrl,
  type DesktopThemePreference,
} from "./helpers";

const UPDATE_CHECK_MS = 6 * 60 * 60_000;
const HIDDEN_ARG = "--hidden";

let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
/** A server switch is under way: the daemon watchdog and navigation external-opener keep hands off until done. */
let switchingServer = false;
let activeServerSwitch: Promise<void> | null = null;
let recoveringWindowOrigin = false;
/** Origins we recently switched away from (30s TTL): lingering 401 redirects to them never open an external browser. */
const recentPreviousOrigins = new Map<string, number>();
const PREVIOUS_ORIGIN_TTL_MS = 30_000;

function recordPreviousOrigins(origins: string[]): void {
  const now = Date.now();
  for (const [k, ts] of recentPreviousOrigins.entries()) {
    if (now - ts > PREVIOUS_ORIGIN_TTL_MS) recentPreviousOrigins.delete(k);
  }
  for (const origin of origins) {
    if (origin) recentPreviousOrigins.set(origin, now);
  }
}

function getRecentPreviousOrigins(): string[] {
  const now = Date.now();
  const out: string[] = [];
  for (const [origin, ts] of recentPreviousOrigins.entries()) {
    if (now - ts > PREVIOUS_ORIGIN_TTL_MS) {
      recentPreviousOrigins.delete(origin);
    } else {
      out.push(origin);
    }
  }
  return out;
}
const DAEMON_WATCHDOG_MS = 20_000;
let daemonWatchdogTimer: NodeJS.Timeout | null = null;
let config: CollectorConfig;
const serverProfiles = new ServerProfileStore();
const daemon = new DaemonHost();
// Zero-Docker embedded server (runs PG16 + Next.js standalone + @memento/server via Electron utilityProcess) with Docker compose fallback
const spawnEmbeddedServer = (entry: string, env: NodeJS.ProcessEnv, onLog: (line: string) => void, cwd?: string): EmbeddedProcessHandle => {
  const child = utilityProcess.fork(entry, [], { cwd, env, stdio: "pipe" });
  const forward = (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/[\r\n]+/)) {
      const t = line.trim();
      if (t) onLog(t);
    }
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);
  return {
    kill: () => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    },
    onExit: (cb) => {
      child.on("exit", (code) => cb(code));
    },
  };
};
const embeddedBundleDir = app.isPackaged
  ? join(process.resourcesPath, "embedded")
  : existsSync(join(__dirname, "..", "dist-embedded"))
    ? join(__dirname, "..", "dist-embedded")
    : __dirname;
const localServer = new LocalServer(join(__dirname, "local-server"), undefined, process.platform, spawnEmbeddedServer, embeddedBundleDir);
const mobileConnect = new MobileConnectManager(localServer.embedded.dataDir);

const staticDir = join(__dirname, "static");

function findSavedCollectorConfigFile(): string | undefined {
  const dir = join(homedir(), ".memento");
  for (const name of ["collector.json", "config.json", "config.toml"]) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    try {
      if (hasConfiguredServer(readFileSync(file, "utf8"))) return name;
    } catch {
      /* ignore unreadable config */
    }
  }
  return undefined;
}

function hasSavedCollectorConfig(): boolean {
  return Boolean(findSavedCollectorConfigFile());
}

async function loadOfflinePage(): Promise<void> {
  if (!win || win.isDestroyed()) return;
  const embeddedUrl = localServer.embedded.url();
  const isLocal = isSameLocalOrigin(config?.serverUrl, embeddedUrl);
  const source = describeServerConfigSource({
    managedServerUrl: managedPolicy().serverUrl,
    envServerUrl: process.env.MEMENTO_SERVER_URL,
    savedConfigFile: findSavedCollectorConfigFile(),
    isLocalStandalone: isLocal,
  });
  await win.loadFile(join(staticDir, "offline.html"), {
    query: {
      server: serverOrigin(),
      embedded: localServer.embedded.isAvailable() ? "1" : "0",
      isLocal: isLocal ? "1" : "0",
      locked: managedPolicy().serverUrl ? "1" : "0",
      defaultUrl: defaultServerUrl(),
      source,
    },
  });
}

async function loadBootingPage(extraQuery: Record<string, string> = {}): Promise<void> {
  if (!win || win.isDestroyed()) return;
  await win.loadFile(join(staticDir, "booting.html"), {
    query: {
      defaultUrl: defaultServerUrl(),
      locked: managedPolicy().serverUrl ? "1" : "0",
      ...extraQuery,
    },
  });
}

async function detachWindowForSwitch(targetUrl: string, switchingToEmbedded: boolean): Promise<void> {
  if (!win || win.isDestroyed()) return;
  // Unload the previous origin FIRST so:
  // 1) Stale pages can't fire 401 -> window.location.href="/auth/login" redirects that abort loadURL or trigger openExternal;
  // 2) Chromium releases LocalStorage/Cookie file locks on Windows before clearStorageData runs.
  try {
    win.webContents.stop();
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
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.stop();
    } catch {
      /* ignore */
    }
    await runWithTimeout(loadBoot, 2_500);
    if (!win || win.isDestroyed()) return;
    const cur = win.webContents.getURL();
    if (cur.startsWith("file:") || cur === "about:blank") return;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (!win || win.isDestroyed()) return;
  await runWithTimeout(() => win!.loadURL("about:blank"), 1_500);
}

function recoverWindowToCurrentServer(): void {
  if (recoveringWindowOrigin || switchingServer || !win || win.isDestroyed()) return;
  recoveringWindowOrigin = true;
  void loadApp()
    .catch(() => {})
    .finally(() => {
      recoveringWindowOrigin = false;
    });
}

async function switchToStandaloneFromRecovery(): Promise<{ ok: boolean; error?: string }> {
  const fixed = managedPolicy().serverUrl;
  if (fixed) return { ok: false, error: `这台电脑的管理员已指定服务器 ${fixed}，不能改用本机服务` };
  if (!localServer.embedded.isAvailable()) return { ok: false, error: "当前安装包未包含内置单机服务" };
  switchingServer = true;
  let handedOffToBoot = false;
  try {
    const embeddedUrl = localServer.embedded.url();
    if (config?.serverUrl && config?.token) {
      serverProfiles.save(config.serverUrl, { token: config.token, lastRoute: config.lastRoute });
    }
    const savedStandalone = serverProfiles.get(embeddedUrl);
    recordPreviousOrigins(serverOrigins());
    daemon.log(`Switching from recovery page to standalone mode: ${config?.serverUrl ?? "?"} -> ${embeddedUrl}`);
    await detachWindowForSwitch(embeddedUrl, true);
    config = { ...config, serverUrl: embeddedUrl, webUrl: undefined, token: savedStandalone?.token ?? "", lastRoute: savedStandalone?.lastRoute };
    await saveConfig(config);
    notificationController.restart();
    try {
      if (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external") {
        await runWithTimeout(() => daemon.stopAll(), 10_000);
      }
      if (!config.token) daemon.setNoToken();
    } catch (err) {
      console.warn("Daemon stop on standalone recovery error:", err);
    }
    refreshTray();
    if (win && !win.isDestroyed() && !savedStandalone?.token) {
      const targetOrigin = new URL(embeddedUrl).origin;
      await runWithTimeout(
        () => win!.webContents.session.clearStorageData({ origin: targetOrigin, storages: ["cookies", "localstorage"] }),
        4_000,
      );
    }
    handedOffToBoot = true;
    void bootEmbeddedAndLoad().finally(() => {
      switchingServer = false;
    });
    return { ok: true };
  } finally {
    if (!handedOffToBoot) {
      switchingServer = false;
    }
  }
}

async function bootEmbeddedAndLoad(): Promise<void> {
  const sendProgress = (line: string) => {
    if (win && !win.isDestroyed()) win.webContents.send("local-server:progress", line);
  };
  const res = await localServer.embedded.start(sendProgress);
  if (res.ok && res.url) {
    if ((config.serverUrl || "").replace(/\/+$/, "") !== res.url) {
      config = { ...config, serverUrl: res.url, webUrl: undefined };
      await saveConfig(config);
    }
    if (config.token && daemon.mode !== "running" && daemon.mode !== "external") {
      await daemon.start(config.serverUrl);
      refreshTray();
    } else if (!config.token) {
      daemon.setNoToken();
      refreshTray();
    }
    void mobileConnect.startIfEnabled(res.url).catch(() => {});
    await loadApp();
    return;
  }
  const msg = res.error || "内置服务启动失败";
  if (win && !win.isDestroyed()) {
    await win.webContents.executeJavaScript(`window.__mementoBootError && window.__mementoBootError(${JSON.stringify(msg)})`).catch(() => {});
  }
}

/** Where the web app is: the server's origin, or a separate web URL on self-hosted setups. */
const serverOrigin = () => new URL(config.webUrl || config.serverUrl).origin;
/** memento's own origins: the API's and, on self-hosted setups, the web app's. */
const serverOrigins = () => [...new Set([config.serverUrl, config.webUrl].filter((u): u is string => !!u).map((u) => new URL(u).origin))];
/** Whether an IPC call comes from memento's own page rather than another site shown in the window. */
const fromApp = (e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => {
  try {
    const senderOrigin = new URL(e.senderFrame?.url ?? "").origin;
    const appOrigin = serverOrigin();
    return senderOrigin === appOrigin || isSameLocalOrigin(senderOrigin, appOrigin);
  } catch {
    return false;
  }
};

function modeLabel(mode: DaemonMode): string {
  switch (mode) {
    case "running":
      return "采集运行中";
    case "external":
      return "采集运行中（独立守护进程）";
    case "starting":
      return "采集启动中…";
    case "no-token":
      return "登录后开始采集";
    case "crashed":
      return "采集异常，正在重启";
    default:
      return "采集已停止";
  }
}

const HANDOFF_TIMEOUT_MS = 3_500;

/**
 * Signs the window in with the device's collector token when it has one and
 * the web session is missing (token-exchange -> /auth/handoff).
 */
async function handoffUrl(next: string): Promise<string | undefined> {
  if (!config.token) return undefined;
  try {
    const res = await fetch(`${config.serverUrl}/api/auth/token-exchange`, {
      method: "POST",
      headers: { "X-Collector-Token": config.token },
      signal: AbortSignal.timeout(HANDOFF_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const { access_token } = (await res.json()) as { access_token?: string };
    return access_token ? `${serverOrigin()}/auth/handoff#token=${encodeURIComponent(access_token)}&next=${encodeURIComponent(next)}` : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `url` points at the currently configured server (treating localhost and 127.0.0.1 as equivalent). */
const isCurrentServerUrl = (url: string): boolean => {
  try {
    const targetOrigin = new URL(url).origin;
    const appOrigin = serverOrigin();
    return targetOrigin === appOrigin || isSameLocalOrigin(targetOrigin, appOrigin);
  } catch {
    return false;
  }
};

/** The web session's JWT, once the user has signed in in the window. */
async function webToken(): Promise<string | null> {
  if (!win || win.isDestroyed()) return null;
  if (!isCurrentServerUrl(win.webContents.getURL())) return null;
  try {
    return (await win.webContents.executeJavaScript('localStorage.getItem("dr_token")', true)) as string | null;
  } catch {
    return null;
  }
}

let adoptingWebLogin: Promise<void> | null = null;

/** After a sign-in in the window, give the daemon the user's collector token and start it against the current server. */
async function adoptWebLogin(directCollectorToken?: string): Promise<void> {
  const provided = directCollectorToken?.trim() || "";
  if (!provided && config.token) {
    if (daemon.mode !== "running" && daemon.mode !== "starting" && daemon.mode !== "external") {
      daemon.log(`Resuming daemon on ${config.serverUrl} with saved token`);
      await daemon.start(config.serverUrl);
      refreshTray();
    }
    return;
  }
  if (provided && config.token === provided && (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external")) {
    return;
  }
  if (adoptingWebLogin) return adoptingWebLogin;
  adoptingWebLogin = (async () => {
    try {
      let nextToken = provided;
      if (!nextToken) {
        const jwt = await webToken();
        if (!jwt) return;
        const res = await fetch(`${config.serverUrl}/api/auth/me`, {
          headers: { Authorization: `Bearer ${jwt}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) return;
        const me = (await res.json()) as { collector_token?: string };
        nextToken = me.collector_token?.trim() || "";
      }
      if (!nextToken) return;
      const tokenChanged = Boolean(config.token && config.token !== nextToken);
      config = { ...config, token: nextToken };
      await saveConfig(config);
      serverProfiles.save(config.serverUrl, { token: nextToken, lastRoute: config.lastRoute });
      daemon.log(`Signed in on ${config.serverUrl}: ${tokenChanged ? "restarting" : "starting"} the daemon`);
      if (tokenChanged) {
        await daemon.restart(config.serverUrl);
      } else {
        await daemon.start(config.serverUrl);
      }
      refreshTray();
    } catch (err) {
      daemon.log(`adoptWebLogin deferred (${err instanceof Error ? err.message : String(err)}); will retry on next navigation`);
    }
  })().finally(() => {
    adoptingWebLogin = null;
  });
  return adoptingWebLogin;
}

async function adoptWebLoginAndRoute(): Promise<void> {
  if (switchingServer || !win || win.isDestroyed()) return;
  if (!isCurrentServerUrl(win.webContents.getURL())) return;
  await adoptWebLogin();
  if (switchingServer || !win || win.isDestroyed() || !isCurrentServerUrl(win.webContents.getURL())) return;
  try {
    const route = (await win.webContents.executeJavaScript('localStorage.getItem("memento_last_route")', true)) as string | null;
    if (route && route !== config.lastRoute && route.startsWith("/") && !route.startsWith("/auth/")) {
      config = { ...config, lastRoute: route };
      void saveConfig(config);
      serverProfiles.updateRoute(config.serverUrl, route);
    }
  } catch {}
}

async function loadApp(target?: string): Promise<void> {
  if (!win || win.isDestroyed()) return;
  const route = resolveDefaultDesktopRoute({
    target,
    lastRoute: config.lastRoute,
    hasToken: Boolean(config.token),
  });
  const url = (await handoffUrl(route)) ?? `${serverOrigin()}${route}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!win || win.isDestroyed()) return;
    try {
      await win.loadURL(url);
      return;
    } catch (err) {
      if (!win || win.isDestroyed()) return;
      const errno = (err as { errno?: number } | null)?.errno;
      if (errno === -3) {
        if (isCurrentServerUrl(win.webContents.getURL())) return;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 100));
          continue;
        }
      }
      break;
    }
  }
  await loadOfflinePage().catch(() => {});
}

function getWindowIcon(): Electron.NativeImage | undefined {
  if (process.platform === "darwin") return undefined;
  const preferred = join(__dirname, "static", process.platform === "win32" ? "icon.ico" : "icon.png");
  const img = nativeImage.createFromPath(preferred);
  if (!img.isEmpty()) return img;
  const fallback = nativeImage.createFromPath(join(__dirname, "static", "icon.png"));
  return fallback.isEmpty() ? undefined : fallback;
}

/**
 * Windows: no system title bar above the app's own top bar (like VS Code, Teams, the new Outlook). The
 * minimize / maximize / close buttons are drawn by Windows over the right end of the app's top bar
 * (titleBarOverlay, transparent so the bar shows through), the bar drags the window and snaps it like a
 * title bar, and the page keeps clear of the buttons with env(titlebar-area-*). Its height is the bar's:
 * 48 px, 44 px in a window narrower than 640 px (the page's sm breakpoint).
 */
const MERGED_TITLE_BAR = process.platform === "win32";
const IS_WIN11_PLUS = process.platform === "win32" && Number(osRelease().split(".")[2] ?? 0) >= 22000;
// macOS sidebar vibrancy paints an OS grey tint that clashes with the light/dark main canvas (tried in 1.0.127 & 1.0.156).
// Keep macOS unified solid matching the app theme; native window material stays opt-in for Windows 11 Mica only.
const NATIVE_GLASS_SUPPORTED = IS_WIN11_PLUS;
const SHOW_WINDOW_FALLBACK_MS = 1_200;
let themeListenerInstalled = false;
let desktopThemePreference: DesktopThemePreference = "system";

function desktopPrefsPath(): string {
  return join(app.getPath("userData"), "desktop-prefs.json");
}

function isGlassEnabled(): boolean {
  return config?.glassEnabled !== false;
}

function isDarkWindowTheme(): boolean {
  return resolveEffectiveDarkTheme(desktopThemePreference, nativeTheme.shouldUseDarkColors);
}

function solidWindowBg(): string {
  return resolveWindowBackgroundColor(isDarkWindowTheme());
}

function showAppMessageBox(
  options: Electron.MessageBoxOptions,
  parentWindow?: BrowserWindow | null,
): Promise<Electron.MessageBoxReturnValue> {
  const owner =
    parentWindow && !parentWindow.isDestroyed()
      ? parentWindow
      : win && !win.isDestroyed()
        ? win
        : undefined;
  const normalized: Electron.MessageBoxOptions = {
    type: options.type ?? "info",
    buttons: options.buttons && options.buttons.length > 0 ? options.buttons : ["好"],
    ...options,
  };
  return owner ? dialog.showMessageBox(owner, normalized) : dialog.showMessageBox(normalized);
}

function applyWindowMaterial(target?: BrowserWindow): void {
  const w = target ?? win;
  if (!w || w.isDestroyed()) return;
  const glass = NATIVE_GLASS_SUPPORTED && isGlassEnabled();
  if (process.platform === "darwin") {
    try {
      w.setVibrancy(null);
      w.setBackgroundColor(solidWindowBg());
    } catch {}
    return;
  }
  if (IS_WIN11_PLUS) {
    try {
      // Keep a theme-matched solid backdrop instead of "#00000000" so the client area
      // never flashes a transparent black rectangle before first paint.
      w.setBackgroundColor(solidWindowBg());
      w.setBackgroundMaterial(glass ? "mica" : "none");
    } catch {}
    return;
  }
  try {
    w.setBackgroundColor(solidWindowBg());
  } catch {}
}

function titleBarOverlay(width?: number): Electron.TitleBarOverlay {
  const dark = isDarkWindowTheme();
  return {
    color: "#00000000",
    symbolColor: dark ? "#F5F4FA" : "#14121E",
    // The page's top bars are 48 px (44 px below its sm breakpoint) since 1d93ca89: the buttons match them
    height: (width ?? 1280) < 640 ? 44 : 48,
  };
}

function updateTitleBarOverlay(): void {
  if (!MERGED_TITLE_BAR || !win || win.isDestroyed()) return;
  try {
    win.setTitleBarOverlay(titleBarOverlay(win.getContentSize()[0]));
  } catch {}
}

function createWindow(show: boolean, opts: { deferLoad?: boolean } = {}): void {
  const useNativeGlass = NATIVE_GLASS_SUPPORTED && isGlassEnabled();
  const created = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 520,
    // Always construct hidden and reveal on ready-to-show (+ safety fallback) to eliminate white/dark flash.
    show: false,
    title: "Memento",
    icon: getWindowIcon(),
    // Solid theme-matched canvas across macOS, Windows 11 and Linux (eliminates Windows 11 transparent black frame before paint).
    backgroundColor: solidWindowBg(),
    ...(IS_WIN11_PLUS
      ? {
          backgroundMaterial: useNativeGlass ? "mica" : "none",
        }
      : {}),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : MERGED_TITLE_BAR ? "hidden" : "default",
    ...(MERGED_TITLE_BAR ? { titleBarOverlay: titleBarOverlay(1280) } : {}),
    trafficLightPosition: process.platform === "darwin" ? { x: 18, y: 18 } : undefined,
    // Windows / Linux: the default File-Edit-View menu adds nothing to the web UI and its
    // bottom edge shows as a dark line under it. Hidden, it still answers Alt and its shortcuts.
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      additionalArguments: NATIVE_GLASS_SUPPORTED ? ["--memento-native-glass"] : [],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win = created;

  if (show) {
    let revealed = false;
    let fallbackTimer: NodeJS.Timeout | null = null;
    const clearFallback = () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      clearFallback();
      if (!created.isDestroyed() && !created.isVisible()) {
        created.show();
      }
    };
    created.once("ready-to-show", reveal);
    created.once("show", () => {
      revealed = true;
      clearFallback();
    });
    created.once("closed", clearFallback);
    fallbackTimer = setTimeout(reveal, SHOW_WINDOW_FALLBACK_MS);
    fallbackTimer.unref?.();
  }

  // The page's scripts are content-hashed and cached for a year, so a start reuses them like a native app
  // instead of downloading ~1.4 MB again; only the first start of a new version clears the cache once.
  clearCacheOnNewVersion();

  if (!themeListenerInstalled) {
    themeListenerInstalled = true;
    nativeTheme.on("updated", () => {
      updateTitleBarOverlay();
      applyWindowMaterial();
    });
  }

  if (MERGED_TITLE_BAR) {
    // The buttons' height follows the top bar's (it's lower in a narrow window)
    let tall = true;
    win.on("resize", () => {
      const now = (win?.getContentSize()[0] ?? 1280) >= 640;
      if (now !== tall) {
        tall = now;
        updateTitleBarOverlay();
      }
    });
  }

  // Native context menu for text copying, pasting, and selection in Desktop app
  win.webContents.on("context-menu", (_e, params) => {
    const menu = new Menu();
    for (const entry of buildContextMenuItems(params)) {
      if ("type" in entry) {
        menu.append(new MenuItem({ type: "separator" }));
      } else {
        menu.append(new MenuItem({ label: entry.label, role: entry.role }));
      }
    }
    if (menu.items.length > 0) {
      menu.popup({ window: win });
    }
  });

  // Links to other sites open in the browser; GitHub sign-in stays in the window.
  // Only web and mail links leave the app: a file:// or memento-media:// one handed to the system opened
  // Finder / Explorer (or the file in some other app) by itself; the workbench opens those.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const origins = serverOrigins();
    const inAppPath = resolveSameOriginAppPath(url, origins);
    if (inAppPath) {
      void navigateApp(inAppPath);
      return { action: "deny" };
    }
    const action = classifyWillNavigate({
      targetUrl: url,
      currentUrl: win?.webContents.getURL(),
      appOrigins: origins,
      previousOrigins: getRecentPreviousOrigins(),
      switchingServer,
    });
    if (action === "recover-app") {
      recoverWindowToCurrentServer();
      return { action: "deny" };
    }
    if (action === "open-external" && /^(https?|mailto):/i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const action = classifyWillNavigate({
      targetUrl: url,
      currentUrl: win?.webContents.getURL(),
      appOrigins: serverOrigins(),
      previousOrigins: getRecentPreviousOrigins(),
      switchingServer,
    });
    if (action === "allow") return;
    event.preventDefault();
    if (action === "recover-app") {
      recoverWindowToCurrentServer();
    } else if (action === "open-external") {
      void shell.openExternal(url);
    }
  });
  win.webContents.on("did-navigate-in-page", () => void adoptWebLoginAndRoute());
  win.webContents.on("did-finish-load", () => void adoptWebLoginAndRoute());
  win.webContents.on("did-fail-load", (_e, code, _desc, url, isMainFrame) => {
    if (switchingServer) return;
    if (isMainFrame && code !== -3 && isCurrentServerUrl(url)) {
      void loadOfflinePage();
    }
  });

  win.on("close", (event) => {
    // Closing the window keeps Memento in the tray; quit from the tray menu.
    if (!quitting) {
      event.preventDefault();
      win?.hide();
    }
  });

  win.on("minimize", () => {
    // macOS: 点击黄色最小化按钮时直接隐藏至托盘菜单栏，符合“Mac 客户端要支持最小化到托盘”的铁律
    if (process.platform === "darwin") {
      win?.hide();
    }
  });

  win.on("focus", () => {
    if (switchingServer || !win || win.isDestroyed()) return;
    notificationController.onWindowFocus();
    if (!isCurrentServerUrl(win.webContents.getURL())) return;
    // 切换回桌面端窗口时，立即向 web 发出应用激活事件（各模块均统一监听 memento_app_active，避免双事件重复唤醒）
    win.webContents.executeJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;").catch(() => {});
  });

  if (opts.deferLoad) {
    void loadBootingPage();
  } else {
    void loadApp();
  }
}

async function navigateApp(path?: string): Promise<void> {
  const targetPath = path || config.lastRoute || "/";
  if (!win || win.isDestroyed()) {
    createWindow(true);
    await loadApp(targetPath);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  try {
    const cur = win.webContents.getURL();
    if (isCurrentServerUrl(cur)) {
      const script = `(() => {
        if (typeof window.__memento_client_push === "function") {
          window.__memento_client_push(${JSON.stringify(targetPath)});
          return true;
        }
        return false;
      })()`;
      const ok = await win.webContents.executeJavaScript(script, true);
      if (ok) return;
    }
  } catch {
    // fallback to loadApp
  }
  await loadApp(targetPath);
}

function showWindow(path?: string): void {
  if (path) {
    void navigateApp(path);
  } else {
    // Restore window while preserving user's current view
    if (!win || win.isDestroyed()) {
      createWindow(true);
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    // Self-heal if the window was somehow stranded on an outdated non-app HTTP(S) origin
    if (!switchingServer) {
      const cur = win.webContents.getURL();
      if (/^https?:\/\//i.test(cur) && !isCurrentServerUrl(cur)) {
        try {
          if (new URL(cur).hostname.toLowerCase() !== "github.com") {
            recoverWindowToCurrentServer();
          }
        } catch {
          /* ignore */
        }
      }
    }
  }
}

function toggleButlerWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow(true);
    void navigateApp("/ask");
    return;
  }
  if (win.isVisible() && win.isFocused()) {
    win.hide();
  } else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    const cur = win.webContents.getURL();
    const isAlreadyAsk = cur.includes("/ask");
    if (!isAlreadyAsk) {
      void navigateApp("/ask");
    }
    win.webContents.executeJavaScript(`(() => {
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
    })()`).catch(() => {});
  }
}

const isDuplicateDesktopNotification = createNotificationDeduper();

function showNotification(title: string, body: string, targetUrl?: string): void {
  if (isDuplicateDesktopNotification(title, body)) return;

  if (Notification.isSupported()) {
    try {
      let icon: Electron.NativeImage | undefined;
      // macOS Notification Center already renders the official app icon on the left;
      // passing `icon` attaches a duplicate square thumbnail on the right.
      if (process.platform !== "darwin") {
        const iconCandidates = [
          join(__dirname, "static", "icon@2x.png"),
          join(__dirname, "static", "icon.png"),
          join(__dirname, "static", "tray@2x.png"),
          join(__dirname, "static", "tray.png"),
        ];
        for (const candidate of iconCandidates) {
          if (existsSync(candidate)) {
            const loaded = nativeImage.createFromPath(candidate);
            if (!loaded.isEmpty()) {
              icon = loaded;
              break;
            }
          }
        }
      }
      const notification = new Notification({
        title: title || "Memento · AI 执事",
        body,
        ...(icon ? { icon } : {}),
      });
      notification.on("click", () => {
        void navigateApp(targetUrl || "/ask");
      });
      notification.show();
      return;
    } catch {
      // fall through to platform CLI fallback
    }
  }

  dispatchPlatformNotificationFallback(process.platform, title, body);
}

const notificationController = new DesktopNotificationController({
  getServerOrigin: () => serverOrigin(),
  getAuthToken: () => webToken(),
  isWindowActive: () => Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()),
  isQuitting: () => quitting,
  showNotification: (title, body, targetUrl) => showNotification(title, body, targetUrl),
});

const appUsage = new AppUsageTracker({
  frontmostApp: () => getFrontmostAppName(),
  idleSeconds: () => (powerMonitor && typeof powerMonitor.getSystemIdleTime === "function" ? powerMonitor.getSystemIdleTime() : 0),
  endpoint: async () => {
    const jwt = await webToken();
    const headers: Record<string, string> = jwt ? { Authorization: `Bearer ${jwt}` } : config?.token ? { "X-Collector-Token": config.token } : {};
    if (!Object.keys(headers).length) return null;
    return { base: config?.serverUrl || serverOrigin(), headers };
  },
});

function startActiveAppTracker(): void {
  if (appUsage.running) return;
  appUsage.start();
  try {
    powerMonitor.on("suspend", () => void appUsage.sync(true));
  } catch {}
}

function openServerSwitchFromChrome(): void {
  if (!win || win.isDestroyed()) {
    showWindow();
    return;
  }
  showWindow();
  win.webContents.send("server:open-switch");
}

async function openMobileConnectFromTray(): Promise<void> {
  if (!win || win.isDestroyed()) {
    showWindow();
    await showAppMessageBox({
      type: "info",
      buttons: ["好"],
      message: "请等待窗口加载完成后再连接手机",
      detail: "待本机单机服务就绪并完成登录后，即可在托盘或页面中打开「连接手机 App」生成扫码配对码。",
    });
    return;
  }
  showWindow();
  const curUrl = win.webContents.getURL();
  if (isBundledStaticPage(curUrl, staticDir)) {
    const onBooting = curUrl.includes("booting.html");
    await showAppMessageBox({
      type: "info",
      buttons: ["好"],
      message: onBooting ? "请等待本机服务启动完成后再连接手机" : "当前尚未连接到本机服务",
      detail: onBooting
        ? "当前正在启动或切换服务，待服务就绪并登录本机单机账号后，即可生成手机扫码配对码。"
        : "请先重新连接或启动本机单机服务并登录账号后，再打开手机配对。",
    });
    return;
  }
  let isAuthPage = false;
  try {
    isAuthPage = new URL(curUrl).pathname.startsWith("/auth/");
  } catch {
    isAuthPage = false;
  }
  const hasWebJwt = Boolean(await webToken());
  if (!isCurrentServerUrl(curUrl) || isAuthPage || (!hasWebJwt && !config?.token)) {
    await showAppMessageBox({
      type: "info",
      buttons: ["好"],
      message: "请先登录本机单机账号",
      detail: "在当前窗口完成登录后，即可在单机模式下打开「连接手机 App」生成扫码配对码。",
    });
    return;
  }
  win.webContents.send("mobile-connect:open");
}

function setupDockMenu(): void {
  if (process.platform === "darwin" && app.dock) {
    const dockMenu = Menu.buildFromTemplate([
      { label: "AI 执事", click: () => void navigateApp("/ask") },
      { label: "长期记忆", click: () => void navigateApp("/memory") },
      { label: "作息节律", click: () => void navigateApp("/daily") },
      { label: "工作待办", click: () => void navigateApp("/inbox") },
      { type: "separator" },
      { label: "本机采集", click: () => void navigateApp("/collector") },
    ]);
    app.dock.setMenu(dockMenu);
  }
}

function setupAppMenu(): void {
  const isMac = process.platform === "darwin";
  if (isMac) {
    app.setAboutPanelOptions({
      applicationName: "Memento",
      applicationVersion: app.getVersion(),
      copyright: "Copyright © 2026 Memento",
    });
  }
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "Memento",
            submenu: [
              { role: "about" as const, label: "关于 Memento" },
              { type: "separator" as const },
              { label: "首选项 / 个人设置", accelerator: "CmdOrCtrl+,", click: () => void navigateApp("/profile") },
              {
                label: "切换运行模式 / 服务器…",
                accelerator: "CmdOrCtrl+Alt+S",
                click: () => openServerSwitchFromChrome(),
              },
              { type: "separator" as const },
              { role: "services" as const, label: "服务" },
              { type: "separator" as const },
              { role: "hide" as const, label: "隐藏 Memento" },
              { role: "hideOthers" as const, label: "隐藏其他" },
              { role: "unhide" as const, label: "显示全部" },
              { type: "separator" as const },
              {
                label: "退出 Memento",
                accelerator: "CmdOrCtrl+Q",
                click: () => {
                  quitting = true;
                  app.quit();
                },
              },
            ],
          },
        ]
      : [
          {
            label: "文件",
            submenu: [
              { label: "首选项 / 个人设置", accelerator: "Ctrl+,", click: () => void navigateApp("/profile") },
              {
                label: "切换运行模式 / 服务器…",
                accelerator: "Ctrl+Alt+S",
                click: () => openServerSwitchFromChrome(),
              },
              { type: "separator" as const },
              {
                label: "退出 Memento",
                accelerator: "Ctrl+Q",
                click: () => {
                  quitting = true;
                  app.quit();
                },
              },
            ],
          },
        ]),
    {
      label: "编辑",
      submenu: [
        { role: "undo" as const, label: "撤销" },
        { role: "redo" as const, label: "重做" },
        { type: "separator" as const },
        { role: "cut" as const, label: "剪切" },
        { role: "copy" as const, label: "复制" },
        { role: "paste" as const, label: "粘贴" },
        { role: "selectAll" as const, label: "全选" },
      ],
    },
    {
      label: "执事与导航",
      submenu: [
        {
          label: "AI 执事",
          accelerator: "CmdOrCtrl+1",
          click: () => void navigateApp("/ask"),
        },
        {
          label: "长期记忆",
          accelerator: "CmdOrCtrl+2",
          click: () => void navigateApp("/memory"),
        },
        {
          label: "作息节律",
          accelerator: "CmdOrCtrl+3",
          click: () => void navigateApp("/daily"),
        },
        {
          label: "工作待办",
          accelerator: "CmdOrCtrl+4",
          click: () => void navigateApp("/inbox"),
        },
        {
          label: "全景总览",
          accelerator: "CmdOrCtrl+5",
          click: () => void navigateApp("/app"),
        },
        { type: "separator" as const },
        {
          label: "呼出 / 隐藏 AI 执事（全局快捷键）",
          accelerator: "CmdOrCtrl+Shift+A",
          click: () => toggleButlerWindow(),
        },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload" as const, label: "重新载入" },
        {
          label: "强制重新载入（清空缓存）",
          accelerator: "CmdOrCtrl+Shift+R",
          click: async () => {
            if (win && !win.isDestroyed()) {
              await win.webContents.session.clearCache();
              win.webContents.reloadIgnoringCache();
            }
          },
        },
        { role: "toggleDevTools" as const, label: "开发者工具" },
        { type: "separator" as const },
        { role: "resetZoom" as const, label: "实际大小" },
        { role: "zoomIn" as const, label: "放大" },
        { role: "zoomOut" as const, label: "缩小" },
        { type: "separator" as const },
        { role: "togglefullscreen" as const, label: "切换全屏" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize" as const, label: "最小化" },
        { role: "zoom" as const, label: "缩放" },
        ...(isMac
          ? [
              { type: "separator" as const },
              { role: "front" as const, label: "前置所有窗口" },
            ]
          : [{ role: "close" as const, label: "关闭" }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function getOpenAtLogin(): boolean {
  if (process.platform === "linux") return false;
  if (process.platform === "win32") {
    return app.getLoginItemSettings({
      path: process.execPath,
      args: [HIDDEN_ARG],
    }).openAtLogin;
  }
  return app.getLoginItemSettings().openAtLogin;
}

function setOpenAtLogin(open: boolean): boolean {
  if (process.platform === "linux") return false;
  app.setLoginItemSettings({
    openAtLogin: open,
    path: process.execPath,
    args: [HIDDEN_ARG],
  });
  refreshTray();
  return getOpenAtLogin();
}

async function captureDesktopSnapshotAndAttach(): Promise<{ ok: boolean; title?: string; error?: string }> {
  try {
    const sources = await desktopCapturer.getSources({
      types: ["window", "screen"],
      thumbnailSize: { width: 1440, height: 900 },
      fetchWindowIcons: false,
    });
    const picked =
      sources.find((s) => s.id.startsWith("window:") && s.name && !/^Memento\b/i.test(s.name) && !s.thumbnail.isEmpty()) ??
      sources.find((s) => s.id.startsWith("screen:") && !s.thumbnail.isEmpty()) ??
      sources.find((s) => !s.thumbnail.isEmpty());
    if (!picked) return { ok: false, error: "未捕获到可用屏幕或窗口（macOS 请在系统设置中允许 Memento 录屏权限）" };
    const dataUrl = picked.thumbnail.toDataURL();
    const title = picked.name || "桌面窗口";
    showWindow();
    if (win && !win.isDestroyed()) {
      void navigateApp("/ask");
      setTimeout(() => {
        if (win && !win.isDestroyed()) {
          win.webContents.send("desktop:snapshot", { title, dataUrl, capturedAt: Date.now() });
        }
      }, 150);
    }
    return { ok: true, title };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function refreshTray(): void {
  if (!tray) return;
  const openAtLogin = getOpenAtLogin();
  const localUrl = localServer.url();
  const onLocal = isSameLocalOrigin(config?.serverUrl, localUrl);
  const embeddedAvailable = localServer.embedded.isAvailable();
  const managedLocked = Boolean(managedPolicy().serverUrl);
  tray.setToolTip(`Memento · AI 执事 · ${modeLabel(daemon.mode)}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开 Memento", click: () => showWindow() },
      {
        label: "呼出 / 隐藏 AI 执事",
        accelerator: "CmdOrCtrl+Shift+A",
        click: () => toggleButlerWindow(),
      },
      {
        label: "抓取当前窗口到对话（Snapshot）",
        accelerator: "CmdOrCtrl+Shift+9",
        click: () => void captureDesktopSnapshotAndAttach(),
      },
      {
        label: "长期记忆",
        click: () => void navigateApp("/memory"),
      },
      {
        label: "作息节律",
        click: () => void navigateApp("/daily"),
      },
      {
        label: "工作待办",
        click: () => void navigateApp("/inbox"),
      },
      { type: "separator" },
      { label: modeLabel(daemon.mode), enabled: false },
      { label: "本机采集", click: () => void navigateApp("/collector") },
      {
        label: "立即同步画像和技能",
        enabled: daemon.mode === "running" || daemon.mode === "external",
        click: () => void daemon.call("POST", "/sync-profile").catch(() => {}),
      },
      { type: "separator" },
      {
        label: onLocal ? "当前：单机模式（本机）" : "当前：服务端模式",
        enabled: false,
      },
      ...(onLocal
        ? [
            {
              label: "连接手机 App（扫码直连 / 远程）…",
              click: () => void openMobileConnectFromTray(),
            },
          ]
        : []),
      ...(embeddedAvailable && !onLocal && !managedLocked
        ? [
            {
              label: "切换到单机模式（本机运行）",
              click: () => {
                showWindow();
                void switchToStandaloneFromRecovery();
              },
            },
          ]
        : []),
      {
        label: "切换运行模式 / 服务器…",
        click: () => openServerSwitchFromChrome(),
      },
      ...(process.platform !== "linux"
        ? [
            {
              label: "开机自动启动",
              type: "checkbox" as const,
              checked: openAtLogin,
              click: (item: Electron.MenuItem) => {
                setOpenAtLogin(item.checked);
              },
            },
          ]
        : []),
      ...(pendingUpdate
        ? [{ label: `立即重启并更新到 ${pendingUpdate.version}`, click: () => void pendingUpdate?.install() }]
        : []),
      { label: "检查更新", enabled: app.isPackaged, click: () => void checkForUpdates(true) },
      { type: "separator" },
      {
        label: "退出 Memento",
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray(): void {
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  // macOS menu bar standard: native 18x18 pt Template image (*Template.png + @2x).
  // Windows system tray: multi-DPI .ico; Linux: high-DPI colored brand icon.
  const name = isMac ? "trayTemplate.png" : isWin ? "icon.ico" : "icon.png";
  const iconPath = join(__dirname, "static", name);
  let icon = nativeImage.createFromPath(iconPath);
  let usedMacFallback = false;
  if (icon.isEmpty()) {
    icon = nativeImage.createFromPath(join(__dirname, "static", "tray.png"));
    usedMacFallback = isMac;
  }
  if (isMac && !icon.isEmpty()) {
    // Preserve multi-representation @2x Retina sharpness for trayTemplate.png;
    // only resize if falling back to the oversized 32px colored tray.png.
    if (usedMacFallback) {
      icon = icon.resize({ width: 18, height: 18, quality: "best" });
    }
    icon.setTemplateImage(true);
  } else if (!isMac && !isWin && !icon.isEmpty()) {
    icon = icon.resize({ width: 32, height: 32, quality: "best" });
  }
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.on("click", () => showWindow());
  refreshTray();
}

const MAC_DEVELOPER_ID_AUTHORITY = "Authority=Developer ID Application";
let updateController: DesktopUpdateController | null = null;
let shuttingDownServices = false;

async function shutdownBackgroundServices(): Promise<void> {
  if (shuttingDownServices) return;
  shuttingDownServices = true;
  notificationController.stop();
  disposeFrontmostAppWatcher();
  const tasks: Promise<unknown>[] = [mobileConnect.stop().catch(() => {})];
  if (daemon.mode === "running" || daemon.mode === "starting") {
    tasks.push(daemon.stop().catch(() => {}));
  }
  if (localServer.embedded.isActive()) {
    tasks.push(localServer.embedded.stop().catch(() => {}));
  }
  await Promise.allSettled(tasks);
}

async function checkForUpdates(manual: boolean): Promise<void> {
  if (!updateController) return;
  await updateController.checkForUpdates(manual);
}

async function installMacUpdate(info: DownloadedUpdateInfo): Promise<void> {
  await performMacUpdateInstall(info, {
    homeDir: app.getPath("home"),
    tempDir: app.getPath("temp"),
    execPath: process.execPath,
    pid: process.pid,
    developerIdAuthority: MAC_DEVELOPER_ID_AUTHORITY,
    prepareForExit: shutdownBackgroundServices,
    quitAndInstallFallback: () => autoUpdater.quitAndInstall(),
    exitProcess: (code) => app.exit(code),
  });
}

/** An update downloaded and waiting: the tray offers to restart into it; installs on its own when idle. */
let pendingUpdate: { version: string; install: () => Promise<void> } | null = null;
/** Installed by itself only when nothing runs and nobody is at the computer for this long. */
const IDLE_INSTALL_SECONDS = 300;

/** Agent tasks running on this device now (0 when the daemon can't be asked: nothing to wait for then). */
async function runningAgentTasks(): Promise<number> {
  try {
    const st = (await daemon.call("GET", "/status")) as { runningTasks?: unknown } | null;
    return Array.isArray(st?.runningTasks) ? st.runningTasks.length : 0;
  } catch {
    return 0;
  }
}

function setupUpdater(): void {
  updateController = new DesktopUpdateController({
    platform: process.platform,
    isPackaged: () => app.isPackaged,
    getVersion: () => app.getVersion(),
    getServerUrl: () => config?.serverUrl,
    getOfficialServerUrl: () => defaultServerUrl(),
    autoUpdater,
    showMessageBox: (opts) => showAppMessageBox(opts),
    showNotification: (title, body) => showNotification(title, body),
    openExternal: (url) => shell.openExternal(url),
    setProgressBar: (progress) => {
      if (win && !win.isDestroyed()) win.setProgressBar(progress);
    },
    setTrayTooltip: (text) => {
      if (tray) tray.setToolTip(text);
    },
    refreshTray: () => refreshTray(),
    runningAgentTasks: () => runningAgentTasks(),
    getSystemIdleTime: () => (typeof powerMonitor?.getSystemIdleTime === "function" ? powerMonitor.getSystemIdleTime() : 0),
    isWindowFocused: () => Boolean(win && !win.isDestroyed() && win.isFocused()),
    idleInstallSeconds: IDLE_INSTALL_SECONDS,
    isQuitting: () => quitting,
    markQuitting: () => {
      quitting = true;
    },
    prepareForExit: () => shutdownBackgroundServices(),
    installMac: (info) => installMacUpdate(info),
    onPendingUpdateChange: (next) => {
      pendingUpdate = next;
    },
    onProgress: (progress) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send("app:update-progress", progress);
      }
    },
  });
  updateController.init(UPDATE_CHECK_MS);
}

/** Files that run when opened with their default app (scripts, installers, app bundles, shortcuts). */
const RUNNABLE =
  /\.(app|command|tool|terminal|sh|bash|zsh|csh|ksh|fish|py|rb|pl|php|scpt|scptd|applescript|workflow|pkg|mpkg|exe|bat|cmd|com|msi|msp|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|url|reg|scr|cpl|msc|jar|appimage|desktop|run|bin)$/i;

async function runsWhenOpened(filePath: string): Promise<boolean> {
  const clean = filePath.replace(/[\\/]+$/, "");
  if (RUNNABLE.test(clean)) return true;
  // With an extension the type decides (media on exFAT/NTFS drives carries the executable bit too).
  if (process.platform === "win32" || /\.[^\\/.]+$/.test(clean)) return false;
  try {
    // A bare Unix executable opens in a terminal and runs.
    const st = await stat(filePath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Clears the web cache on the first start of each app version (it used to be cleared on every start). */
function clearCacheOnNewVersion(): void {
  const marker = join(app.getPath("userData"), "cache-version");
  let last = "";
  try {
    last = readFileSync(marker, "utf8").trim();
  } catch {
    // first start
  }
  if (last === app.getVersion() || !win) return;
  win.webContents.session
    .clearCache()
    .then(() => writeFileSync(marker, app.getVersion()))
    .catch(() => {});
}

/** Point the app and this device's daemon at another server (the user already confirmed). */
async function switchServer(cleanUrl: string, resetAuth: boolean): Promise<void> {
  if (activeServerSwitch) {
    await activeServerSwitch.catch(() => {});
  }
  switchingServer = true;
  const run = doSwitchServer(cleanUrl, resetAuth).finally(() => {
    switchingServer = false;
    if (activeServerSwitch === run) activeServerSwitch = null;
  });
  activeServerSwitch = run;
  return run;
}

async function doSwitchServer(cleanUrl: string, resetAuth: boolean): Promise<void> {
  const previousServerUrl = config?.serverUrl ?? "";
  daemon.log(`Switching server: ${previousServerUrl || "?"} -> ${cleanUrl}${resetAuth ? " (sign in again)" : ""}`);
  if (previousServerUrl && config?.token) {
    serverProfiles.save(previousServerUrl, { token: config.token, lastRoute: config.lastRoute });
  }
  recordPreviousOrigins(serverOrigins());
  const switchingToEmbedded = isSameLocalOrigin(cleanUrl, localServer.embedded.url());
  // Detach the window from the previous origin BEFORE mutating config or clearing storage,
  // so the old page cannot emit 401 -> /auth/login navigations (which would abort loadURL and
  // trigger shell.openExternal) or hold Windows LevelDB locks during clearStorageData.
  await detachWindowForSwitch(cleanUrl, switchingToEmbedded);

  let targetUrl = cleanUrl;
  if (switchingToEmbedded) {
    if (localServer.embedded.isAvailable() && !(await localServer.embedded.healthy(cleanUrl))) {
      const started = await localServer.embedded.start((line) => {
        daemon.log(`[embedded] ${line}`);
        if (win && !win.isDestroyed()) win.webContents.send("local-server:progress", line);
      });
      if (started.ok && started.url) targetUrl = started.url;
    }
    void mobileConnect.startIfEnabled(targetUrl).catch(() => {});
  } else {
    void mobileConnect.stop().catch(() => {});
  }

  const sameServer = normalizeServerProfileKey(previousServerUrl) === normalizeServerProfileKey(targetUrl);
  const restoredProfile = !sameServer ? serverProfiles.get(targetUrl) : null;

  config.serverUrl = targetUrl;
  config.webUrl = switchingToEmbedded ? undefined : targetUrl;
  if (restoredProfile?.token) {
    config.token = restoredProfile.token;
    config.lastRoute = restoredProfile.lastRoute;
  } else if (resetAuth) {
    if (sameServer) {
      serverProfiles.delete(targetUrl);
    }
    config.token = "";
    config.lastRoute = undefined;
  }
  await saveConfig(config);

  // Stop the previous server's SSE stream, wipe stale dedup state, and reconnect to the new server.
  notificationController.restart();

  try {
    if (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external") {
      await runWithTimeout(() => daemon.stopAll(), 10_000);
    }
    if (config.token) {
      await daemon.start(config.serverUrl);
    } else {
      daemon.setNoToken();
    }
  } catch (err) {
    console.warn("Daemon restart on server switch error:", err);
  }
  refreshTray();

  if (win && !win.isDestroyed()) {
    const shouldResetTargetStorage = resetAuth && !restoredProfile?.token;
    if (shouldResetTargetStorage) {
      const targetOrigin = new URL(targetUrl).origin;
      await runWithTimeout(
        () =>
          win!.webContents.session.clearStorageData({
            origin: targetOrigin,
            storages: ["cookies", "localstorage"],
          }),
        4_000,
      );
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    await loadApp(shouldResetTargetStorage ? "/auth/login" : undefined);
  }
}

function setupIpc(): void {
  // Every channel answers memento's own page only: the window also shows github.com during sign-in,
  // and nothing else loaded there may reach the daemon, local files, the login or the shell.
  const handle = (channel: string, fn: (e: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!fromApp(e)) throw new Error("not allowed");
      return fn(e, ...args);
    });
  handle("auth:signed-in", async (_e, collectorToken: unknown) => {
    await adoptWebLogin(typeof collectorToken === "string" ? collectorToken : undefined);
    return { ok: true };
  });
  handle("daemon:status", async () => {
    const base = { mode: daemon.mode, label: modeLabel(daemon.mode) };
    try {
      return { ...base, status: await daemon.call("GET", "/status") };
    } catch {
      return { ...base, status: null };
    }
  });
  handle("daemon:logs", async () => {
    try {
      return ((await daemon.call("GET", "/logs")) as { logs: string[] }).logs;
    } catch {
      return [...daemon.recentLogs];
    }
  });
  handle("daemon:action", async (_e, action: unknown) => {
    const paths: Record<string, string> = { resync: "/resync", rediscover: "/rediscover", "sync-profile": "/sync-profile" };
    const path = typeof action === "string" ? paths[action] : undefined;
    if (!path) throw new Error("unknown action");
    return daemon.call("POST", path);
  });
  handle("dialog:pick-directory", async (e, rawDefaultPath: unknown) => {
    const owner = BrowserWindow.fromWebContents(e.sender) ?? win ?? undefined;
    const candidate = typeof rawDefaultPath === "string" ? rawDefaultPath.trim() : "";
    const defaultPath = candidate && existsSync(candidate) ? candidate : undefined;
    const opts: Electron.OpenDialogOptions = {
      title: "选择项目目录",
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openDirectory", "createDirectory"],
    };
    const res = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
  });
  handle("app:info", () => ({
    version: app.getVersion(),
    platform: process.platform,
    openAtLogin: getOpenAtLogin(),
    packaged: app.isPackaged,
    nativeGlass: NATIVE_GLASS_SUPPORTED,
    glassEnabled: isGlassEnabled(),
    // How AI tools start the bundled MCP server: this app's binary as Node.
    mcp: {
      command: process.execPath,
      args: [join(__dirname, "mcp.mjs").replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    },
  }));
  // The page's light/dark choice for what the system draws: the title bar (Windows), scroll bars, menus, dialogs
  handle("app:set-theme", (_e, theme: unknown) => {
    const next = normalizeDesktopTheme(theme);
    desktopThemePreference = next;
    nativeTheme.themeSource = next;
    try {
      saveDesktopPrefs(desktopPrefsPath(), { themeSource: next });
    } catch {
      /* ignore write errors in read-only env */
    }
    updateTitleBarOverlay();
    applyWindowMaterial();
    return nativeTheme.themeSource;
  });
  handle("app:set-glass", async (_e, enabled: unknown) => {
    const next = enabled !== false;
    config = { ...config, glassEnabled: next };
    applyWindowMaterial();
    await saveConfig(config).catch(() => {});
    return { enabled: next, nativeGlass: NATIVE_GLASS_SUPPORTED };
  });
  // The page's action menus as the system's own menu (macOS / Windows look, keyboard, accessibility):
  // resolves with the chosen item's id, null when the menu closed without one.
  handle("app:popup-menu", (e, rawItems: unknown, rawPos: unknown) => {
    const items = normalizeMenuItems(rawItems);
    const owner = BrowserWindow.fromWebContents(e.sender);
    if (!items.length || !owner) return null;
    const pos = (rawPos ?? {}) as { x?: unknown; y?: unknown };
    return new Promise<string | null>((resolve) => {
      const menu = Menu.buildFromTemplate(
        items.map((it) =>
          it.type === "separator"
            ? { type: "separator" as const }
            : {
                label: it.label,
                type: it.checked === undefined ? ("normal" as const) : ("checkbox" as const),
                checked: it.checked,
                enabled: it.enabled !== false,
                click: () => resolve(it.id),
              },
        ),
      );
      menu.popup({
        window: owner,
        ...(Number.isFinite(pos.x) && Number.isFinite(pos.y) ? { x: Math.round(Number(pos.x)), y: Math.round(Number(pos.y)) } : {}),
        // Closed: the click handler can still come right after this (the order differs between systems),
        // so "nothing chosen" only a moment later; a promise settles once, the click wins
        callback: () => setTimeout(() => resolve(null), 200),
      });
    });
  });
  handle("app:set-open-at-login", (_e, on: unknown) => {
    return setOpenAtLogin(on === true);
  });
  handle("app:check-updates", () => checkForUpdates(true));
  handle("desktop:capture-snapshot", () => captureDesktopSnapshotAndAttach());
  handle("app:notify", (_e, options: unknown) => {
    const opt = options as { title?: string; body?: string; url?: string } | undefined;
    if (opt?.title) {
      showNotification(opt.title, opt.body || "", opt.url);
      return true;
    }
    return false;
  });
  handle("server:get", () => ({
    current: config?.serverUrl || defaultServerUrl(),
    webUrl: config?.webUrl,
    defaultUrl: defaultServerUrl(),
    // The company's IT fixed the server: the page hides switching
    locked: !!managedPolicy().serverUrl,
  }));
  handle("server:test", async (_e, url: unknown) => {
    if (typeof url !== "string") return { ok: false, latencyMs: 0, error: "无效的 URL" };
    const clean = url.trim().replace(/\/+$/, "");
    const start = Date.now();
    try {
      // A memento server answers /health with {"status":"ok"}; any other site, or one that is down, doesn't.
      const res = await net.fetch(`${clean}/health`, { signal: AbortSignal.timeout(5000) });
      const latencyMs = Date.now() - start;
      const body = (await res.json().catch(() => null)) as { status?: string } | null;
      if (res.ok && body?.status === "ok") return { ok: true, latencyMs, status: res.status };
      return { ok: false, latencyMs, status: res.status, error: res.ok ? "不是 memento 服务器" : `HTTP ${res.status}` };
    } catch (err: unknown) {
      const latencyMs = Date.now() - start;
      const errorMsg = err instanceof Error ? err.message : "连接失败或超时";
      return { ok: false, latencyMs, error: errorMsg };
    }
  });
  handle("server:set", async (e, options: unknown) => {
    const opt = options as { url?: string; resetAuth?: boolean; confirmed?: boolean; skipConfirm?: boolean } | undefined;
    const checked = validateSwitchServerUrl(opt?.url, managedPolicy().serverUrl);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
    const cleanUrl = checked.url;

    if (shouldPromptNativeServerSwitchConfirm(opt ?? {})) {
      const parent = BrowserWindow.fromWebContents(e.sender) ?? win;
      const ask: Electron.MessageBoxOptions = {
        type: "question",
        buttons: ["切换", "取消"],
        defaultId: 1,
        cancelId: 1,
        message: `切换到 ${cleanUrl}？`,
        detail: opt?.resetAuth
          ? "切换后需要在新服务器上重新登录，这台设备也会改为连接新服务器。"
          : "将保留当前登录：登录凭据会发给新服务器。只有新地址是同一台服务器的另一个地址时才应这样做。",
      };
      const { response } = await showAppMessageBox(ask, parent);
      if (response !== 0) return { ok: false, error: "已取消切换" };
    }

    await switchServer(cleanUrl, Boolean(opt?.resetAuth));
    return { ok: true };
  });
  ipcMain.handle("boot:retry", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false };
    void bootEmbeddedAndLoad();
    return { ok: true };
  });
  ipcMain.handle("boot:use-cloud", async (e, rawUrl: unknown) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false, error: "not allowed" };
    if (typeof rawUrl === "string" && rawUrl.trim().length > 0) {
      const checked = validateSwitchServerUrl(rawUrl, managedPolicy().serverUrl);
      if (!checked.ok) return { ok: false, error: checked.error };
      await switchServer(checked.url, true);
      return { ok: true };
    }
    await switchServer(defaultServerUrl(), true);
    return { ok: true };
  });
  ipcMain.handle("offline:retry", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false };
    if (localServer.embedded.isAvailable() && isSameLocalOrigin(config?.serverUrl, localServer.embedded.url())) {
      await loadBootingPage({ mode: "standalone" });
      void bootEmbeddedAndLoad();
      return { ok: true };
    }
    await loadApp();
    return { ok: true };
  });
  ipcMain.handle("offline:use-standalone", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false, error: "not allowed" };
    return switchToStandaloneFromRecovery();
  });
  ipcMain.handle("offline:switch-server", async (e, rawUrl: unknown) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false, error: "not allowed" };
    const checked = validateSwitchServerUrl(rawUrl, managedPolicy().serverUrl);
    if (!checked.ok) return { ok: false, error: checked.error };
    await switchServer(checked.url, true);
    return { ok: true };
  });

  // 单机模式: run a personal server on this computer (zero-Docker embedded or Docker compose)
  handle("local-server:status", () => localServer.status());
  handle("local-server:start", async (e) => {
    if (managedPolicy().serverUrl) return { ok: false, error: `这台电脑的管理员已指定服务器 ${managedPolicy().serverUrl}，不能改用本机服务` };
    const parent = BrowserWindow.fromWebContents(e.sender) ?? win;
    const status = await localServer.status();
    if (!status.installed) {
      // Asked here, natively: a script on the page can't start containers on its own
      const embedded = status.engine === "embedded";
      const ask = {
        type: "question" as const,
        buttons: ["在这台电脑上运行", "取消"],
        defaultId: 0,
        cancelId: 1,
        message: "在这台电脑上运行 Memento？",
        detail: embedded
          ? `将使用内置数据库和本机服务端（无需 Docker），数据存放在 ${status.dir}，只有本机能访问（${status.url}）。\n启动后切换到它，第一个注册的账号就是你，后续可随时迁往服务版。`
          : "会用 Docker 在本机启动一套只给你用的 Memento（数据库、对象存储、接口和网页），第一次要下载约 1.5 GB，占用约 1 GB 内存。\n" +
            `数据都存在这台电脑上，只有本机能打开（${status.url}）。启动后切换到它，第一个注册的账号就是你。`,
      };
      const { response } = await showAppMessageBox(ask, parent);
      if (response !== 0) return { ok: false, code: "cancelled", error: "已取消" };
    }
    const sender = e.sender;
    const progress = (line: string) => {
      if (!sender.isDestroyed()) sender.send("local-server:progress", line);
    };
    const res = await localServer.start(progress);
    if (res.ok && res.url && !isSameLocalOrigin(config?.serverUrl, res.url)) {
      // A different server: its accounts aren't this one's, so sign in there afresh
      await switchServer(res.url, true);
    }
    return res;
  });
  handle("local-server:stop", async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender) ?? win;
    const ask = {
      type: "question" as const,
      buttons: ["停止", "取消"],
      defaultId: 1,
      cancelId: 1,
      message: "停止这台电脑上的 Memento 服务？",
      detail: "数据保留，下次点「在这台电脑上运行」会接着用。停止期间连着它的网页和设备会断开。",
    };
    const { response } = await showAppMessageBox(ask, parent);
    if (response !== 0) return { ok: false, error: "已取消" };
    await mobileConnect.stop().catch(() => {});
    return localServer.stop();
  });
  // 单机模式连接手机：局域网直连 + Tailscale Serve + 无状态 HTTPS 盲隧道
  const standaloneTarget = () => localServer.url().replace(/\/+$/, "");
  const isUsingStandalone = () => isSameLocalOrigin(config?.serverUrl, localServer.url());
  handle("mobile-connect:status", () => mobileConnect.status(isUsingStandalone(), standaloneTarget()));
  handle("mobile-connect:update", (_e, patch: unknown) => {
    const opt = (patch && typeof patch === "object" ? patch : {}) as MobileConnectUpdate;
    return mobileConnect.update(opt, standaloneTarget());
  });
  handle("mobile-connect:enable-tailscale", () => mobileConnect.enableTailscale(standaloneTarget()));
  handle("mobile-connect:create-pair", async () => {
    const base = standaloneTarget();
    if (!isUsingStandalone()) {
      return { ok: false, error: "请先切换到单机模式后再生成手机配对码" };
    }
    let jwt = await webToken();
    if (!jwt && config.token) {
      try {
        const res = await fetch(`${base}/api/auth/token-exchange`, {
          method: "POST",
          headers: { "X-Collector-Token": config.token },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const data = (await res.json()) as { access_token?: string };
          jwt = data.access_token ?? null;
        }
      } catch {
        /* ignore */
      }
    }
    if (!jwt) {
      return { ok: false, error: "请先在当前窗口登录本机单机账号，然后再点击连接手机" };
    }
    return mobileConnect.createPairing(base, jwt);
  });
  handle("local-server:migrate", async (e, raw: unknown) => {
    const opt = (raw && typeof raw === "object" ? raw : {}) as {
      direction?: "to-remote" | "to-local";
      remoteUrl?: string;
      remoteEmail?: string;
      remotePassword?: string;
      remoteToken?: string;
    };
    const direction = opt.direction === "to-local" ? "to-local" : "to-remote";
    const remoteBase = String(opt.remoteUrl || "").trim().replace(/\/+$/, "");
    if (!remoteBase) return { ok: false, error: "请填写服务版地址" };
    let localBase = localServer.url().replace(/\/+$/, "");
    const sender = e.sender;
    const progress = (line: string) => {
      if (!sender.isDestroyed()) sender.send("local-server:progress", line);
    };

    // For cloud -> standalone migration, auto-start the local server first if it isn't running yet.
    if (direction === "to-local" && !(await localServer.healthy(localBase))) {
      progress("本机单机服务未启动，正在自动启动…");
      const started = await localServer.start(progress);
      if (!started.ok) {
        return { ok: false, error: started.error || "无法自动启动本机单机服务" };
      }
      localBase = (started.url || localServer.url()).replace(/\/+$/, "");
    }

    const currentUrl = (config?.serverUrl || "").replace(/\/+$/, "");
    const currentJwt = await webToken();
    const exchangeCollectorToken = async (base: string, collectorToken?: string | null): Promise<string | null> => {
      const tok = collectorToken?.trim();
      if (!tok) return null;
      try {
        const r = await fetch(`${base}/api/auth/token-exchange`, {
          method: "POST",
          headers: { "X-Collector-Token": tok },
          signal: AbortSignal.timeout(10_000),
        });
        if (!r.ok) return null;
        const body = (await r.json().catch(() => null)) as { access_token?: string } | null;
        return body?.access_token ?? null;
      } catch {
        return null;
      }
    };
    const loginForToken = async (base: string, email?: string, password?: string): Promise<string | null> => {
      if (!email || !password) return null;
      try {
        const r = await fetch(`${base}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) return null;
        const body = (await r.json().catch(() => null)) as { access_token?: string } | null;
        return body?.access_token ?? null;
      } catch {
        return null;
      }
    };

    const onLocal = normalizeServerProfileKey(currentUrl) === normalizeServerProfileKey(localBase);
    const localToken =
      (onLocal ? currentJwt : null) ||
      (await exchangeCollectorToken(localBase, serverProfiles.get(localBase)?.token)) ||
      (await exchangeCollectorToken(localBase, localServer.collectorToken())) ||
      (await loginForToken(localBase, opt.remoteEmail, opt.remotePassword));
    const remoteToken =
      opt.remoteToken ||
      (!onLocal && normalizeServerProfileKey(currentUrl) === normalizeServerProfileKey(remoteBase) ? currentJwt : null) ||
      (await exchangeCollectorToken(remoteBase, serverProfiles.get(remoteBase)?.token)) ||
      (await loginForToken(remoteBase, opt.remoteEmail, opt.remotePassword));

    if (direction === "to-remote") {
      if (!localToken) return { ok: false, error: "请先在当前窗口登录本机单机账号，或输入本机登录邮箱密码" };
      if (!remoteToken) return { ok: false, error: "目标服务版登录失败，请检查邮箱密码或先在目标服务器注册账号" };
      return migrateServerData({ fromUrl: localBase, fromToken: localToken, toUrl: remoteBase, toToken: remoteToken, onProgress: progress });
    } else {
      if (!remoteToken) return { ok: false, error: "源服务版登录失败，请检查邮箱密码或先切换到源服务版登录" };
      if (!localToken) return { ok: false, error: "请先在单机模式下注册本机账号后再迁入数据" };
      return migrateServerData({ fromUrl: remoteBase, fromToken: remoteToken, toUrl: localBase, toToken: localToken, onProgress: progress });
    }
  });
  handle("shell:open-external", (_e, url: unknown) => {
    if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:"))) {
      return shell.openExternal(url);
    }
  });
  handle("shell:open-path", async (_e, filePath: unknown) => {
    if (typeof filePath !== "string") return "无效的路径";
    if (await runsWhenOpened(filePath)) {
      shell.showItemInFolder(filePath);
      return "这是可执行文件，打开即会运行，已改为在文件夹中显示";
    }
    return shell.openPath(filePath);
  });
  handle("shell:show-item-in-folder", (_e, filePath: unknown) => {
    if (typeof filePath === "string") {
      shell.showItemInFolder(filePath);
    }
  });
  handle("fs:read-file", async (_e, filePath: unknown) => {
    if (typeof filePath !== "string") {
      return { error: "Invalid file path" };
    }
    let clean = filePath.trim();
    if (clean.startsWith("file://")) {
      try {
        clean = fileURLToPath(clean);
      } catch {
        clean = clean.replace(/^file:\/\//, "");
      }
    } else {
      try {
        clean = decodeURI(clean);
      } catch {}
    }
    clean = deviceFilePath(clean);
    if (!clean || isSensitiveLocalPath(clean, process.platform)) {
      return { error: "禁止访问敏感本地凭证文件" };
    }
    const policy = managedPolicy();
    if (policy.allowedRoots.length > 0 && !pathAllowed(clean, policy)) {
      return { error: "这台电脑的管理员策略不允许访问该路径" };
    }
    try {
      const resolvedReal = await realpath(clean);
      if (isSensitiveLocalPath(resolvedReal, process.platform)) {
        return { error: "禁止访问敏感本地凭证文件" };
      }
      if (policy.allowedRoots.length > 0 && !pathAllowed(resolvedReal, policy)) {
        return { error: "这台电脑的管理员策略不允许访问该路径" };
      }
      const st = await stat(resolvedReal);
      if (st.isDirectory()) {
        return { error: "Path is a directory" };
      }
      if (st.size > 10 * 1024 * 1024) {
        return { error: "文件过大，工作台暂不支持直接预览超过 10MB 的文本文件" };
      }
      const content = await readFile(resolvedReal, "utf-8");
      return { content };
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle("net:fetch-text", async (_e, targetUrl: unknown) => {
    if (typeof targetUrl !== "string") {
      return { error: "Invalid URL" };
    }
    return fetchTextWithLimits(targetUrl, (url, init) => net.fetch(url, init));
  });

  // Real-file sharing for WeChat Desktop (copy OS file to clipboard + optional activate WeChat)
  handle("share:copy-file-for-wechat", async (_e, rawOpts: unknown) => {
    const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
      localPath?: unknown;
      url?: unknown;
      filename?: unknown;
      openWeChat?: unknown;
    };
    const localPath = typeof opts.localPath === "string" && opts.localPath.trim()
      ? deviceFilePath(opts.localPath.trim())
      : undefined;
    const url = typeof opts.url === "string" ? opts.url.trim() : undefined;
    const filename = typeof opts.filename === "string" ? opts.filename.trim() : undefined;
    const openWeChat = opts.openWeChat !== false;

    const jwt = (await webToken()) || undefined;
    const staged = await stageShareFile({
      localPath,
      url,
      filename,
      authToken: jwt,
      trustedOrigins: serverOrigins(),
      fetchFn: (u, init) => net.fetch(u, init),
    });
    if (!staged.ok || !staged.filePath) {
      return { ok: false, error: staged.error || "文件准备失败" };
    }
    const copied = await writeFileToOsClipboard(staged.filePath, process.platform, {
      clipboard: {
        writeUriList: async (uriList: string) => {
          await clipboard.write([new ClipboardItem({ "text/uri-list": uriList })]);
        },
      },
    });
    if (!copied.ok) {
      return { ok: false, error: copied.error || "写入系统剪贴板失败" };
    }
    const wechatOpened = openWeChat ? await activateWeChatApp(process.platform) : false;
    return { ok: true, filePath: staged.filePath, wechatOpened };
  });

  // macOS native ShareMenu for local/staged files (macOS-only in Electron)
  handle("share:open-system-menu", async (_e, rawOpts: unknown) => {
    if (process.platform !== "darwin") {
      return { ok: false, unsupported: true, error: "当前系统暂不支持原生系统分享菜单，请使用「发给微信」" };
    }
    const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
      localPath?: unknown;
      url?: unknown;
      filename?: unknown;
    };
    const localPath = typeof opts.localPath === "string" && opts.localPath.trim()
      ? deviceFilePath(opts.localPath.trim())
      : undefined;
    const url = typeof opts.url === "string" ? opts.url.trim() : undefined;
    const filename = typeof opts.filename === "string" ? opts.filename.trim() : undefined;
    const jwt = (await webToken()) || undefined;
    const staged = await stageShareFile({
      localPath,
      url,
      filename,
      authToken: jwt,
      trustedOrigins: serverOrigins(),
      fetchFn: (u, init) => net.fetch(u, init),
    });
    if (!staged.ok || !staged.filePath) {
      return { ok: false, error: staged.error || "文件准备失败" };
    }
    if (win && !win.isDestroyed()) {
      const shareMenu = new ShareMenu({ filePaths: [staged.filePath] });
      shareMenu.popup({ window: win });
      return { ok: true, filePath: staged.filePath };
    }
    return { ok: false, error: "主窗口不可用" };
  });

  // Conversation link / text sharing for WeChat Desktop (copy text to clipboard + activate WeChat)
  handle("share:copy-text-for-wechat", async (_e, rawOpts: unknown) => {
    const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
      title?: unknown;
      url?: unknown;
      text?: unknown;
      openWeChat?: unknown;
    };
    const title = typeof opts.title === "string" ? opts.title.trim() : undefined;
    const url = typeof opts.url === "string" ? opts.url.trim() : undefined;
    const text = typeof opts.text === "string" ? opts.text.trim() : undefined;
    const openWeChat = opts.openWeChat !== false;
    const payload = formatShareTextForWeChat({ title, url, text });
    if (!payload) {
      return { ok: false, error: "没有可分享的内容" };
    }
    clipboard.writeText(payload);
    const wechatOpened = openWeChat ? await activateWeChatApp(process.platform) : false;
    return { ok: true, wechatOpened };
  });

  // macOS native ShareMenu for conversation links & text (WeChat share extension, AirDrop, Mail, Messages)
  handle("share:open-system-link", async (_e, rawOpts: unknown) => {
    if (process.platform !== "darwin") {
      return { ok: false, unsupported: true, error: "当前系统暂不支持原生系统分享菜单" };
    }
    const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as {
      title?: unknown;
      url?: unknown;
      text?: unknown;
    };
    const rawUrl = typeof opts.url === "string" ? opts.url.trim() : "";
    const rawTitle = typeof opts.title === "string" ? opts.title.trim() : "";
    const rawText = typeof opts.text === "string" ? opts.text.trim() : "";

    let safeUrl: string | undefined;
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          safeUrl = parsed.toString();
        }
      } catch {
        // ignore invalid url
      }
    }
    const texts: string[] = [];
    if (rawText) texts.push(rawText);
    else if (rawTitle && !safeUrl) texts.push(rawTitle);

    if (!safeUrl && texts.length === 0) {
      return { ok: false, error: "没有可分享的链接或内容" };
    }
    if (win && !win.isDestroyed()) {
      const shareMenu = new ShareMenu({
        ...(safeUrl ? { urls: [safeUrl] } : {}),
        ...(texts.length > 0 ? { texts } : {}),
      });
      shareMenu.popup({ window: win });
      return { ok: true };
    }
    return { ok: false, error: "主窗口不可用" };
  });

  // Native OS file drag-out so users can drag attachments straight into WeChat Desktop chat windows
  ipcMain.removeAllListeners("share:start-drag");
  ipcMain.on("share:start-drag", (event, rawPath: unknown) => {
    if (!fromApp(event)) return;
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolvedPath = deviceFilePath(rawPath.trim());
    if (!resolvedPath || isSensitiveLocalPath(resolvedPath, process.platform)) return;
    const policy = managedPolicy();
    if (policy.allowedRoots.length > 0 && !pathAllowed(resolvedPath, policy)) return;
    try {
      if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) return;
      const realPath = realpathSync(resolvedPath);
      if (isSensitiveLocalPath(realPath, process.platform)) return;
      if (policy.allowedRoots.length > 0 && !pathAllowed(realPath, policy)) return;
      const iconPath = join(__dirname, "static", "icon.png");
      const rawIcon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
      const dragIcon = rawIcon.isEmpty() ? rawIcon : rawIcon.resize({ width: 44, height: 44, quality: "best" });
      event.sender.startDrag({ file: realPath, icon: dragIcon });
    } catch {
      // ignore drag errors
    }
  });

  const forward = (channel: string) => (payload: unknown) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  daemon.on("status", forward("daemon:status-event"));
  daemon.on("log", forward("daemon:log-event"));
  daemon.on("mode", (mode: DaemonMode) => {
    refreshTray();
    forward("daemon:mode-event")({ mode, label: modeLabel(mode) });
  });
}

// Privileged scheme for streaming local media (video, audio) in Desktop window
/** A memento-media:// request answered from the server relay: ranges and revalidation pass through, and
 * so do the relay's status (206, 304, 404…) and headers. */
async function proxyMedia(request: Request, remote: string, corsOrigin: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const h of ["range", "if-range", "if-none-match"]) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  try {
    const res = await net.fetch(remote, { method: request.method === "HEAD" ? "HEAD" : "GET", headers });
    const out = new Headers(res.headers);
    out.delete("access-control-allow-origin");
    if (corsOrigin) {
      out.set("Access-Control-Allow-Origin", corsOrigin);
      out.set("Vary", "Origin");
    }
    if (out.has("content-encoding")) {
      // net.fetch has already decoded the body, so its encoding and length no longer apply
      out.delete("content-encoding");
      out.delete("content-length");
    }
    const bodyless = request.method === "HEAD" || res.status === 204 || res.status === 304;
    return new Response(bodyless ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch (err) {
    return new Response(`Media relay failed: ${String(err)}`, {
      status: 502,
      headers: buildMediaCorsHeaders(corsOrigin),
    });
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "memento-media",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  app.on("before-quit", (event) => {
    if (updateController?.handleBeforeQuit(() => event.preventDefault())) {
      return;
    }
    quitting = true;
  });
  app.on("will-quit", (event) => {
    try {
      globalShortcut.unregisterAll();
    } catch {}
    if (daemonWatchdogTimer) {
      clearInterval(daemonWatchdogTimer);
      daemonWatchdogTimer = null;
    }
    notificationController.stop();
    updateController?.dispose();
    disposeFrontmostAppWatcher();
    appUsage.stop();
    void appUsage.sync(true);
    const needDaemonStop = daemon.mode === "running" || daemon.mode === "starting";
    const needEmbeddedStop = localServer.embedded.isActive();
    if (!shuttingDownServices && (needDaemonStop || needEmbeddedStop)) {
      event.preventDefault();
      void runWithTimeout(() => shutdownBackgroundServices(), 10_000).finally(() => app.exit(0));
    } else if (!shuttingDownServices) {
      void mobileConnect.stop().catch(() => {});
    }
  });
  app.on("activate", () => showWindow());

  void app.whenReady().then(async () => {
    // Enable local media stream handler with strict origin/path security, HTTP 206 Range & origin-scoped CORS
    protocol.handle("memento-media", async (request) => {
      const allowedOrigins = config ? serverOrigins() : [];
      const currentWindowUrl = win && !win.isDestroyed() ? win.webContents.getURL() : undefined;
      const auth = authorizeMementoMediaRequest({
        originHeader: request.headers.get("origin"),
        refererHeader: request.headers.get("referer"),
        allowedOrigins,
        currentWindowUrl,
      });
      if (!auth.allowed) {
        return new Response("Forbidden", { status: 403 });
      }
      const corsHeaders = (extra: Record<string, string> = {}) => buildMediaCorsHeaders(auth.corsOrigin, extra);

      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders({
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, Content-Type, Authorization",
          }),
        });
      }
      // Not on this computer: from the device that has it, through the server relay the page named
      const missing = (why: string) => {
        const remote = mediaRemoteUrl(request.url, allowedOrigins);
        if (remote) return proxyMedia(request, remote, auth.corsOrigin);
        return new Response(why, {
          status: 404,
          headers: corsHeaders(),
        });
      };
      try {
        const filePath = parseMementoMediaFilePath(request.url, process.platform);
        if (!filePath || isSensitiveLocalPath(filePath, process.platform)) {
          return new Response("Forbidden", { status: 403, headers: corsHeaders() });
        }
        const policy = managedPolicy();
        if (policy.allowedRoots.length > 0 && !pathAllowed(filePath, policy)) {
          return new Response("Forbidden", { status: 403, headers: corsHeaders() });
        }
        const st = statSync(filePath, { throwIfNoEntry: false });
        if (!st?.isFile()) {
          return missing(st ? "Not a file" : `Media not found: ${filePath}`);
        }
        const realPath = realpathSync(filePath);
        if (isSensitiveLocalPath(realPath, process.platform) || (policy.allowedRoots.length > 0 && !pathAllowed(realPath, policy))) {
          return new Response("Forbidden", { status: 403, headers: corsHeaders() });
        }
        const fileSize = st.size;
        const mimeType = getMediaMimeType(realPath);

        if (request.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: corsHeaders({
              "Accept-Ranges": "bytes",
              "Content-Length": fileSize.toString(),
              "Content-Type": mimeType,
              "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
              "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, Content-Type, Authorization",
            }),
          });
        }

        const range = parseByteRange(request.headers.get("range"), fileSize);
        if (range) {
          if (range === "unsatisfiable") {
            return new Response(null, {
              status: 416,
              statusText: "Range Not Satisfiable",
              headers: corsHeaders({
                "Content-Range": `bytes */${fileSize}`,
              }),
            });
          }

          const { start, end } = range;
          const chunkSize = end - start + 1;
          const stream = createReadStream(realPath, { start, end });
          const webStream = nodeReadableToWebStream(stream);

          return new Response(webStream, {
            status: 206,
            statusText: "Partial Content",
            headers: corsHeaders({
              "Content-Range": `bytes ${start}-${end}/${fileSize}`,
              "Accept-Ranges": "bytes",
              "Content-Length": chunkSize.toString(),
              "Content-Type": mimeType,
              "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
              "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, Content-Type, Authorization",
            }),
          });
        }

        // Full file streaming
        const stream = createReadStream(realPath);
        const webStream = nodeReadableToWebStream(stream);

        return new Response(webStream, {
          status: 200,
          headers: corsHeaders({
            "Accept-Ranges": "bytes",
            "Content-Length": fileSize.toString(),
            "Content-Type": mimeType,
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, Content-Type, Authorization",
          }),
        });
      } catch (err) {
        return missing("Media not found: " + String(err));
      }
    });

    if (process.platform === "win32") {
      app.setAppUserModelId("com.ihasy.memento.desktop");
    }
    // Restore persisted theme preference BEFORE creating BrowserWindow so initial backgroundColor matches with zero flash.
    const savedPrefs = loadDesktopPrefs(desktopPrefsPath());
    desktopThemePreference = savedPrefs.themeSource;
    nativeTheme.themeSource = desktopThemePreference;

    config = await loadConfig();
    if (config.serverUrl && config.token) {
      serverProfiles.save(config.serverUrl, { token: config.token, lastRoute: config.lastRoute });
    }
    setupIpc();
    createTray();
    setupDockMenu();
    setupAppMenu();
    try {
      if (!globalShortcut.isRegistered("CommandOrControl+Shift+A")) {
        globalShortcut.register("CommandOrControl+Shift+A", () => toggleButlerWindow());
      }
    } catch (e) {
      console.warn("Failed to register shortcut CommandOrControl+Shift+A", e);
    }
    // Avoid hijacking Windows/Linux system window menu shortcut (Alt+Space); only opt in on macOS when unclaimed.
    if (process.platform === "darwin") {
      try {
        if (!globalShortcut.isRegistered("Alt+Space")) {
          globalShortcut.register("Alt+Space", () => toggleButlerWindow());
        }
      } catch (e) {
        console.warn("Failed to register shortcut Alt+Space", e);
      }
    }
    try {
      if (!globalShortcut.isRegistered("CommandOrControl+Shift+9")) {
        globalShortcut.register("CommandOrControl+Shift+9", () => void captureDesktopSnapshotAndAttach());
      }
    } catch (e) {
      console.warn("Failed to register shortcut CommandOrControl+Shift+9", e);
    }
    // Only start hidden if explicitly passed --hidden (e.g. silent auto-start at boot).
    // Avoid false positives from app.getLoginItemSettings().wasOpenedAtLogin on macOS.
    const hidden = process.argv.includes(HIDDEN_ARG);
    const managed = managedPolicy().serverUrl;
    const embeddedUrl = localServer.embedded.url();
    const startupMode = resolveStartupMode({
      embeddedAvailable: localServer.embedded.isAvailable(),
      managedServerUrl: managed,
      hasSavedServerConfig: hasSavedCollectorConfig(),
      envServerUrl: process.env.MEMENTO_SERVER_URL,
      configServerUrl: config.serverUrl,
      embeddedUrl,
    });

    if (startupMode === "embedded-fresh" || startupMode === "embedded-existing") {
      if (startupMode === "embedded-fresh") {
        config = { ...config, serverUrl: embeddedUrl, webUrl: undefined };
        await saveConfig(config);
      }
      createWindow(!hidden, { deferLoad: true });
      void bootEmbeddedAndLoad();
    } else {
      createWindow(!hidden);
      if (config.token) await daemon.start(config.serverUrl);
      else daemon.setNoToken();
    }
    refreshTray();
    setupUpdater();
    notificationController.start();
    void startActiveAppTracker();
    try {
      powerMonitor.on("resume", () => {
        if (quitting) return;
        void probeDaemonAfterResume(readLocalApiInfo);
      });
    } catch {}
    // Signed in means a daemon runs against this server. A switch between 单机模式 and the server could leave
    // none (killed old daemon's pid file, a start that saw it still alive) or one still on the old server.
    daemonWatchdogTimer = setInterval(() => {
      if (quitting || switchingServer || !config?.token) return;
      void daemon.ensure(config.serverUrl).catch(() => {});
    }, DAEMON_WATCHDOG_MS);
    daemonWatchdogTimer.unref?.();
  });

}
