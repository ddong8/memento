import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, MenuItem, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, shell, Tray, utilityProcess } from "electron";
import { autoUpdater } from "electron-updater";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir, release as osRelease } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Lock application display name across macOS menu bar, dock and notification center
app.name = "Memento";
app.setName("Memento");

// Hardware accelerated rendering & smooth composite layers
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");

import { DEFAULT_SERVER_URL, deviceFilePath, loadConfig, managedPolicy, saveConfig, type CollectorConfig } from "@memento/daemon";

/** The server this computer uses by default: the one the company's IT fixed (managed policy), else memento's. */
const defaultServerUrl = (): string => managedPolicy().serverUrl || DEFAULT_SERVER_URL;

import { DaemonHost, type DaemonMode } from "./daemon-host";
import { migrateServerData, type EmbeddedProcessHandle } from "./embedded-server";
import { ACTIVE_APP_SAMPLE_MS, ACTIVE_APP_SAMPLE_SEC, disposeFrontmostAppWatcher, getFrontmostAppName } from "./frontmost-app";
import { LocalServer } from "./local-server";
import { dispatchPlatformNotificationFallback, fetchTextWithLimits, nodeReadableToWebStream } from "./media-and-notify";
import { MobileConnectManager, type MobileConnectUpdate } from "./mobile-connect";
import { DesktopUpdateController, performMacUpdateInstall, runWithTimeout, type DownloadedUpdateInfo } from "./updater";
import {
  classifyWillNavigate,
  createNotificationDeduper,
  describeServerConfigSource,
  getMediaMimeType,
  getTodayKey,
  hasConfiguredServer,
  isBundledStaticPage,
  isSameLocalOrigin,
  mediaRemoteUrl,
  normalizeMenuItems,
  parseByteRange,
  parseMementoMediaFilePath,
  resolveDefaultDesktopRoute,
  resolveSameOriginAppPath,
  resolveStartupMode,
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
let config: CollectorConfig;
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
    win!.loadFile(join(staticDir, "booting.html"), {
      query: switchingToEmbedded
        ? { mode: "standalone", target: targetUrl }
        : { mode: "switch", target: targetUrl },
    });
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
    recordPreviousOrigins(serverOrigins());
    daemon.log(`Switching from recovery page to standalone mode: ${config?.serverUrl ?? "?"} -> ${embeddedUrl}`);
    await detachWindowForSwitch(embeddedUrl, true);
    config = { ...config, serverUrl: embeddedUrl, webUrl: undefined, token: "", lastRoute: undefined };
    await saveConfig(config);
    try {
      if (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external") {
        await runWithTimeout(() => daemon.stopAll(), 10_000);
      }
      daemon.setNoToken();
    } catch (err) {
      console.warn("Daemon stop on standalone recovery error:", err);
    }
    refreshTray();
    if (win && !win.isDestroyed()) {
      await runWithTimeout(
        () => win!.webContents.session.clearStorageData({ storages: ["cookies", "localstorage"] }),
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
const fromApp = (e: Electron.IpcMainInvokeEvent) => {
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
      signal: AbortSignal.timeout(15_000),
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
let themeListenerInstalled = false;

function isGlassEnabled(): boolean {
  return config?.glassEnabled !== false;
}

function solidWindowBg(): string {
  return nativeTheme.shouldUseDarkColors ? "#0b0a12" : "#f6f5fa";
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
      if (glass) {
        w.setBackgroundColor("#00000000");
        w.setBackgroundMaterial("mica");
      } else {
        w.setBackgroundMaterial("none");
        w.setBackgroundColor(solidWindowBg());
      }
    } catch {}
    return;
  }
  try {
    w.setBackgroundColor(solidWindowBg());
  } catch {}
}

function titleBarOverlay(width?: number): Electron.TitleBarOverlay {
  const dark = nativeTheme.shouldUseDarkColors;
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
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 520,
    show,
    title: "Memento",
    icon: getWindowIcon(),
    // Unified solid canvas on macOS (matches web --aurora-bg so left sidebar and right pane share one exact color);
    // Windows 11 keeps optional Mica material when enabled.
    backgroundColor: useNativeGlass ? "#00000000" : solidWindowBg(),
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
    if (params.selectionText) {
      menu.append(new MenuItem({ label: "复制", role: "copy" }));
      menu.append(new MenuItem({ type: "separator" }));
    }
    if (params.isEditable) {
      menu.append(new MenuItem({ label: "撤销", role: "undo" }));
      menu.append(new MenuItem({ label: "重做", role: "redo" }));
      menu.append(new MenuItem({ type: "separator" }));
      menu.append(new MenuItem({ label: "剪切", role: "cut" }));
      menu.append(new MenuItem({ label: "复制", role: "copy" }));
      menu.append(new MenuItem({ label: "粘贴", role: "paste" }));
      menu.append(new MenuItem({ type: "separator" }));
    }
    menu.append(new MenuItem({ label: "全选", role: "selectAll" }));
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
    if (!isCurrentServerUrl(win.webContents.getURL())) return;
    // 切换回桌面端窗口时，立即向 web 发出应用激活事件（各模块均统一监听 memento_app_active，避免双事件重复唤醒）
    win.webContents.executeJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;").catch(() => {});
  });

  if (opts.deferLoad) {
    void win.loadFile(join(__dirname, "static", "booting.html"));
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
      const iconCandidates = [
        join(__dirname, "static", "icon@2x.png"),
        join(__dirname, "static", "icon.png"),
        join(__dirname, "static", "tray@2x.png"),
        join(__dirname, "static", "tray.png"),
      ];
      let icon = nativeImage.createEmpty();
      for (const candidate of iconCandidates) {
        if (existsSync(candidate)) {
          const loaded = nativeImage.createFromPath(candidate);
          if (!loaded.isEmpty()) {
            icon = loaded;
            break;
          }
        }
      }
      const notification = new Notification({
        title: title || "Memento · AI 执事",
        body,
        icon: icon.isEmpty() ? undefined : icon,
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

let notifyPollTimer: NodeJS.Timeout | null = null;
let notifyStreamAbort: AbortController | null = null;
let notifyStreamStopped = false;
const notifyStartedAt = new Date().toISOString();
let lastSeenNotifyTime = notifyStartedAt;
const notifiedDesktopIds = new Set<string>();
// Notifications are pushed over /api/events/stream; while that connection is up the feed poll only
// backs it up (every 10 minutes), and it catches up each time the connection comes back
let notifyLive = false;

interface FeedItem {
  id: string;
  title: string;
  body: string;
  url?: string;
  created_at: string;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function stopNotificationStream(): void {
  notifyStreamStopped = true;
  if (notifyStreamAbort) {
    notifyStreamAbort.abort();
    notifyStreamAbort = null;
  }
}

function showFeedItem(item: FeedItem): boolean {
  if (!item?.id || notifiedDesktopIds.has(item.id)) return false;
  // The stream replays its recent events on connect: those from before this launch were shown already
  if (item.created_at && item.created_at <= notifyStartedAt) return false;
  notifiedDesktopIds.add(item.id);
  if (notifiedDesktopIds.size > 500) {
    const first = notifiedDesktopIds.values().next().value;
    if (first) notifiedDesktopIds.delete(first);
  }
  if (item.created_at > lastSeenNotifyTime) lastSeenNotifyTime = item.created_at;
  showNotification(item.title, item.body, item.url);
  return true;
}

async function startNotificationStream(onUp: () => void): Promise<void> {
  notifyStreamStopped = false;
  const lifecycleCtrl = new AbortController();
  notifyStreamAbort = lifecycleCtrl;
  let delay = 2_000;
  while (!notifyStreamStopped && !lifecycleCtrl.signal.aborted && !quitting) {
    const jwt = await webToken();
    if (!jwt) {
      await sleepAbortable(30_000, lifecycleCtrl.signal);
      continue;
    }
    const ctrl = new AbortController();
    const onLifecycleAbort = () => ctrl.abort();
    lifecycleCtrl.signal.addEventListener("abort", onLifecycleAbort, { once: true });
    // The server sends a keepalive every 30 s: 75 s of silence means the connection is gone
    let watchdog: NodeJS.Timeout | null = null;
    const arm = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => ctrl.abort(), 75_000);
      watchdog.unref?.();
    };
    try {
      arm();
      const res = await fetch(`${serverOrigin()}/api/events/stream`, {
        headers: { Authorization: `Bearer ${jwt}`, Accept: "text/event-stream" },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
      delay = 2_000;
      notifyLive = true;
      onUp();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!notifyStreamStopped && !ctrl.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += decoder.decode(value, { stream: true });
        let sepIdx: number;
        while ((sepIdx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sepIdx);
          buf = buf.slice(sepIdx + 2);
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          try {
            const ev = JSON.parse(data) as { type?: string; data?: FeedItem };
            if (ev.type === "notification" && ev.data) showFeedItem(ev.data);
          } catch {
            // a malformed frame is skipped
          }
        }
      }
    } catch {
      // dropped or refused: retried below
    } finally {
      lifecycleCtrl.signal.removeEventListener("abort", onLifecycleAbort);
      if (watchdog) clearTimeout(watchdog);
      notifyLive = false;
    }
    if (notifyStreamStopped || lifecycleCtrl.signal.aborted || quitting) break;
    delay = Math.min(delay * 2, 60_000);
    await sleepAbortable(delay, lifecycleCtrl.signal);
  }
}

async function startNotificationFeedPoller(): Promise<void> {
  if (notifyPollTimer) return;

  let currentDelay = 10_000;

  const scheduleNext = (delay: number) => {
    if (quitting || notifyStreamStopped) return;
    if (notifyPollTimer) clearTimeout(notifyPollTimer);
    notifyPollTimer = setTimeout(() => void poll(), delay);
  };

  const poll = async () => {
    if (quitting || notifyStreamStopped) return;
    let hasNewItems = false;
    try {
      const jwt = await webToken();
      if (!jwt) {
        scheduleNext(30_000);
        return;
      }
      const isVisibleAndFocused = win && win.isVisible() && !win.isMinimized() && win.isFocused();
      const base = serverOrigin();
      const res = await fetch(`${base}/api/notify/feed?since=${encodeURIComponent(lastSeenNotifyTime)}`, {
        headers: { Authorization: `Bearer ${jwt}` },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const items = (await res.json()) as FeedItem[];
        if (Array.isArray(items)) {
          for (const item of items) {
            if (showFeedItem(item)) hasNewItems = true;
          }
        }
      }

      if (notifyLive) {
        currentDelay = 600_000;
      } else if (hasNewItems) {
        currentDelay = 5_000;
      } else if (!isVisibleAndFocused) {
        currentDelay = 60_000;
      } else {
        currentDelay = Math.min(30_000, currentDelay + 5_000);
      }
    } catch {
      currentDelay = 30_000;
    }
    scheduleNext(currentDelay);
  };

  if (win) {
    win.on("focus", () => {
      if (notifyLive) return; // pushed: nothing to fetch on focus
      currentDelay = 10_000;
      scheduleNext(150);
    });
  }

  // Each time the stream comes (back) up, fetch what was sent while it was down
  void startNotificationStream(() => scheduleNext(0));
  void poll();
}

let appTrackerTimer: NodeJS.Timeout | null = null;
let appSyncTimer: NodeJS.Timeout | null = null;
// Store app seconds: { [dateStr: string]: { [appName: string]: number } }
const appUsageSecondsByDay: Record<string, Record<string, number>> = {};

// What went up last for each day, and when. It went up every minute, the same again while the
// computer sat idle: 3,153 requests on 2026-10-28. Now it goes when it changed, at most every 5
// minutes, and in full on sleep and quit.
const appUsageSent = new Map<string, string>();
let appUsageSentAt = 0;
const APP_USAGE_SYNC_GAP_MS = 5 * 60_000;

async function syncAppUsageToServer(force = false): Promise<void> {
  const today = getTodayKey();
  // The day that just ended goes up in full before the new one
  for (const day of Object.keys(appUsageSecondsByDay)) {
    if (day === today) continue;
    if (!(await postAppUsage(day, true))) continue;
    delete appUsageSecondsByDay[day];
    appUsageSent.delete(day);
  }
  await postAppUsage(today, force);
}

/** Whether the server has the day's usage as it stands. */
async function postAppUsage(day: string, force: boolean): Promise<boolean> {
  const dayStats = appUsageSecondsByDay[day];
  if (!dayStats || Object.keys(dayStats).length === 0) return true;

  const appUsages = Object.entries(dayStats)
    .filter(([_, sec]) => sec >= 10)
    .map(([name, sec]) => ({
      name,
      minutes: Math.max(1, Math.round(sec / 60)),
    }))
    .sort((a, b) => b.minutes - a.minutes);

  if (appUsages.length === 0) return true;
  const body = JSON.stringify({ log_date: day, app_usages: appUsages });
  if (appUsageSent.get(day) === body) return true;
  if (!force && Date.now() - appUsageSentAt < APP_USAGE_SYNC_GAP_MS) return false;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  const jwt = await webToken();
  if (jwt) {
    headers["Authorization"] = `Bearer ${jwt}`;
  } else if (config?.token) {
    headers["X-Collector-Token"] = config.token;
  } else {
    return false;
  }

  const base = config?.serverUrl || serverOrigin();
  try {
    const res = await fetch(`${base}/api/life/rhythm`, { method: "POST", headers, body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;
    appUsageSent.set(day, body);
    appUsageSentAt = Date.now();
    return true;
  } catch {
    return false; // network errors: the next minute tries again
  }
}

function startActiveAppTracker(): void {
  if (appTrackerTimer) return;

  const tick = async () => {
    try {
      if (powerMonitor && typeof powerMonitor.getSystemIdleTime === "function") {
        const idleSec = powerMonitor.getSystemIdleTime();
        if (idleSec >= 120) return;
      }
      const appName = await getFrontmostAppName();
      if (!appName) return;

      const today = getTodayKey();
      if (!appUsageSecondsByDay[today]) {
        appUsageSecondsByDay[today] = {};
      }
      appUsageSecondsByDay[today][appName] = (appUsageSecondsByDay[today][appName] || 0) + ACTIVE_APP_SAMPLE_SEC;
    } catch {
      // ignore
    }
  };

  appTrackerTimer = setInterval(() => void tick(), ACTIVE_APP_SAMPLE_MS);
  appSyncTimer = setInterval(() => void syncAppUsageToServer(), 60000);

  try {
    powerMonitor.on("suspend", () => void syncAppUsageToServer(true));
  } catch {}
}


function setupDockMenu(): void {
  if (process.platform === "darwin" && app.dock) {
    const dockMenu = Menu.buildFromTemplate([
      { label: "AI 执事", click: () => void navigateApp("/ask") },
      { label: "认知大脑", click: () => void navigateApp("/memory") },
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
                label: "切换运行模式 / 服务器...",
                accelerator: "CmdOrCtrl+Alt+S",
                click: () => {
                  if (win && !win.isDestroyed()) {
                    showWindow();
                    win.webContents.send("server:open-switch");
                  }
                },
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
                label: "切换运行模式 / 服务器...",
                accelerator: "Ctrl+Alt+S",
                click: () => {
                  if (win && !win.isDestroyed()) {
                    showWindow();
                    win.webContents.send("server:open-switch");
                  }
                },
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
          label: "认知大脑",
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
          label: "运行看板",
          accelerator: "CmdOrCtrl+5",
          click: () => void navigateApp("/app"),
        },
        { type: "separator" as const },
        {
          label: "呼出 / 隐藏 AI 执事 (全局快捷键)",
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
          label: "强制重新载入 (清空缓存)",
          accelerator: "CmdOrCtrl+Shift+R",
          click: async () => {
            if (win && !win.isDestroyed()) {
              await win.webContents.session.clearCache();
              win.webContents.reloadIgnoringCache();
            }
          },
        },
        { role: "forceReload" as const, label: "强制重新载入" },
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
        label: "AI 执事",
        accelerator: "CmdOrCtrl+Shift+A",
        click: () => void navigateApp("/ask"),
      },
      {
        label: "抓取当前窗口到对话 (SnapShot)",
        accelerator: "CmdOrCtrl+Shift+9",
        click: () => void captureDesktopSnapshotAndAttach(),
      },
      {
        label: "认知大脑",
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
              label: "连接手机 App（扫码直连 / 远程）...",
              click: () => {
                if (win && !win.isDestroyed()) {
                  showWindow();
                  win.webContents.send("mobile-connect:open");
                }
              },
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
        label: "切换运行模式 / 服务器...",
        click: () => {
          if (win && !win.isDestroyed()) {
            showWindow();
            win.webContents.send("server:open-switch");
          }
        },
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
  // macOS menu bar standard: native 16x16 pt Template image (*Template.png).
  // Windows system tray: multi-DPI .ico; Linux: high-DPI colored brand icon.
  const name = isMac ? "trayTemplate.png" : isWin ? "icon.ico" : "icon.png";
  const iconPath = join(__dirname, "static", name);
  let icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    icon = nativeImage.createFromPath(join(__dirname, "static", "tray.png"));
  }
  if (isMac && !icon.isEmpty()) {
    icon = icon.resize({ width: 16, height: 16 });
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
  stopNotificationStream();
  disposeFrontmostAppWatcher();
  const tasks: Promise<unknown>[] = [mobileConnect.stop().catch(() => {})];
  if (daemon.mode === "running" || daemon.mode === "starting") {
    tasks.push(daemon.stop().catch(() => {}));
  }
  if (localServer.embedded.isAvailable()) {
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
    showMessageBox: (opts) => dialog.showMessageBox(opts),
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
  daemon.log(`Switching server: ${config?.serverUrl ?? "?"} -> ${cleanUrl}${resetAuth ? " (sign in again)" : ""}`);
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
  config.serverUrl = targetUrl;
  config.webUrl = switchingToEmbedded ? undefined : targetUrl;
  if (resetAuth) {
    config.token = "";
    config.lastRoute = undefined;
  }
  await saveConfig(config);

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
    if (resetAuth) {
      await runWithTimeout(
        () =>
          win!.webContents.session.clearStorageData({
            storages: ["cookies", "localstorage"],
          }),
        4_000,
      );
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    await loadApp(resetAuth ? "/auth/login" : undefined);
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
    nativeTheme.themeSource = theme === "dark" || theme === "light" ? theme : "system";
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
    const opt = options as { url?: string; resetAuth?: boolean } | undefined;
    if (!opt?.url || typeof opt.url !== "string") {
      return { ok: false, error: "无效的服务器地址" };
    }
    const cleanUrl = opt.url.trim().replace(/\/+$/, "");
    const fixed = managedPolicy().serverUrl;
    if (fixed && cleanUrl !== fixed) {
      return { ok: false, error: `这台电脑的管理员已指定服务器 ${fixed}，不能切换` };
    }
    if (!/^https?:\/\/[^/]/.test(cleanUrl) || !URL.canParse(cleanUrl)) {
      return { ok: false, error: "服务器地址必须以 http:// 或 https:// 开头" };
    }
    // The page asks; the user confirms here, where a script on the page can't click for them.
    const parent = BrowserWindow.fromWebContents(e.sender) ?? win;
    const ask = {
      type: "question" as const,
      buttons: ["切换", "取消"],
      defaultId: 1,
      cancelId: 1,
      message: `切换到 ${cleanUrl}？`,
      detail: opt.resetAuth
        ? "切换后需要在新服务器上重新登录，这台设备也会改为连接新服务器。"
        : "将保留当前登录：登录凭据会发给新服务器。只有新地址是同一台服务器的另一个地址时才应这样做。",
    };
    const { response } = parent ? await dialog.showMessageBox(parent, ask) : await dialog.showMessageBox(ask);
    if (response !== 0) return { ok: false, error: "已取消切换" };

    await switchServer(cleanUrl, !!opt.resetAuth);
    return { ok: true };
  });
  ipcMain.handle("boot:retry", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false };
    void bootEmbeddedAndLoad();
    return { ok: true };
  });
  ipcMain.handle("boot:use-cloud", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false };
    await switchServer(defaultServerUrl(), true);
    return { ok: true };
  });
  ipcMain.handle("offline:retry", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false };
    if (localServer.embedded.isAvailable() && isSameLocalOrigin(config?.serverUrl, localServer.embedded.url())) {
      if (win && !win.isDestroyed()) await win.loadFile(join(staticDir, "booting.html"));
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
    if (typeof rawUrl !== "string") return { ok: false, error: "无效的服务器地址" };
    const cleanUrl = rawUrl.trim().replace(/\/+$/, "");
    const fixed = managedPolicy().serverUrl;
    if (fixed && cleanUrl !== fixed) {
      return { ok: false, error: `这台电脑的管理员已指定服务器 ${fixed}，不能切换` };
    }
    if (!/^https?:\/\/[^/]/.test(cleanUrl) || !URL.canParse(cleanUrl)) {
      return { ok: false, error: "服务器地址必须以 http:// 或 https:// 开头" };
    }
    await switchServer(cleanUrl, true);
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
      const { response } = parent ? await dialog.showMessageBox(parent, ask) : await dialog.showMessageBox(ask);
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
    const { response } = parent ? await dialog.showMessageBox(parent, ask) : await dialog.showMessageBox(ask);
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
    const localBase = localServer.url().replace(/\/+$/, "");
    const sender = e.sender;
    const progress = (line: string) => {
      if (!sender.isDestroyed()) sender.send("local-server:progress", line);
    };

    const currentUrl = (config?.serverUrl || "").replace(/\/+$/, "");
    const currentJwt = await webToken();
    const loginForToken = async (base: string, email?: string, password?: string): Promise<string | null> => {
      if (!email || !password) return null;
      const r = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) return null;
      const body = (await r.json().catch(() => null)) as { access_token?: string } | null;
      return body?.access_token ?? null;
    };

    const onLocal = currentUrl.replace("://127.0.0.1", "://localhost") === localBase.replace("://127.0.0.1", "://localhost");
    const localToken = onLocal ? currentJwt : await loginForToken(localBase, opt.remoteEmail, opt.remotePassword);
    const remoteToken =
      opt.remoteToken ||
      (!onLocal && currentUrl === remoteBase ? currentJwt : null) ||
      (await loginForToken(remoteBase, opt.remoteEmail, opt.remotePassword));

    if (direction === "to-remote") {
      if (!localToken) return { ok: false, error: "请先在当前窗口登录本机单机账号，或输入本机登录邮箱密码" };
      if (!remoteToken) return { ok: false, error: "目标服务版登录失败，请检查邮箱密码或先在目标服务器注册账号" };
      return migrateServerData({ fromUrl: localBase, fromToken: localToken, toUrl: remoteBase, toToken: remoteToken, onProgress: progress });
    } else {
      if (!remoteToken) return { ok: false, error: "源服务版登录失败，请检查邮箱密码或先切换到源服务版登录" };
      if (!localToken) return { ok: false, error: "请先启动并登录本机单机服务账号" };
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
    try {
      const st = await stat(clean);
      if (st.isDirectory()) {
        return { error: "Path is a directory" };
      }
      if (st.size > 10 * 1024 * 1024) {
        return { error: "文件过大，工作台暂不支持直接预览超过 10MB 的文本文件" };
      }
      const content = await readFile(clean, "utf-8");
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
async function proxyMedia(request: Request, remote: string): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const h of ["range", "if-range", "if-none-match"]) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  try {
    const res = await net.fetch(remote, { method: request.method === "HEAD" ? "HEAD" : "GET", headers });
    const out = new Headers(res.headers);
    out.set("Access-Control-Allow-Origin", "*");
    if (out.has("content-encoding")) {
      // net.fetch has already decoded the body, so its encoding and length no longer apply
      out.delete("content-encoding");
      out.delete("content-length");
    }
    const bodyless = request.method === "HEAD" || res.status === 204 || res.status === 304;
    return new Response(bodyless ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch (err) {
    return new Response(`Media relay failed: ${String(err)}`, { status: 502, headers: { "Access-Control-Allow-Origin": "*" } });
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
    if (notifyPollTimer) {
      clearTimeout(notifyPollTimer);
      notifyPollTimer = null;
    }
    stopNotificationStream();
    updateController?.dispose();
    disposeFrontmostAppWatcher();
    if (appTrackerTimer) {
      clearInterval(appTrackerTimer);
      appTrackerTimer = null;
    }
    if (appSyncTimer) {
      clearInterval(appSyncTimer);
      appSyncTimer = null;
    }
    void syncAppUsageToServer(true);
    const needDaemonStop = daemon.mode === "running" || daemon.mode === "starting";
    const needEmbeddedStop = localServer.embedded.isAvailable();
    if (!shuttingDownServices && (needDaemonStop || needEmbeddedStop)) {
      event.preventDefault();
      void runWithTimeout(() => shutdownBackgroundServices(), 10_000).finally(() => app.exit(0));
    } else if (!shuttingDownServices) {
      void mobileConnect.stop().catch(() => {});
    }
  });
  app.on("activate", () => showWindow());

  void app.whenReady().then(async () => {
    // Enable local media stream handler with full HTTP 206 Range & CORS support
    protocol.handle("memento-media", async (request) => {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "*",
          },
        });
      }
      // Not on this computer: from the device that has it, through the server relay the page named
      const missing = (why: string) => {
        const remote = mediaRemoteUrl(request.url, serverOrigins());
        if (remote) return proxyMedia(request, remote);
        return new Response(why, {
          status: 404,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      };
      try {
        const filePath = parseMementoMediaFilePath(request.url, process.platform);
        const st = statSync(filePath, { throwIfNoEntry: false });
        if (!st?.isFile()) {
          return missing(st ? "Not a file" : `Media not found: ${filePath}`);
        }
        const fileSize = st.size;
        const mimeType = getMediaMimeType(filePath);

        if (request.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: {
              "Accept-Ranges": "bytes",
              "Content-Length": fileSize.toString(),
              "Content-Type": mimeType,
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
              "Access-Control-Allow-Headers": "*",
            },
          });
        }

        const range = parseByteRange(request.headers.get("range"), fileSize);
        if (range) {
          if (range === "unsatisfiable") {
            return new Response(null, {
              status: 416,
              statusText: "Range Not Satisfiable",
              headers: {
                "Content-Range": `bytes */${fileSize}`,
                "Access-Control-Allow-Origin": "*",
              },
            });
          }

          const { start, end } = range;
          const chunkSize = end - start + 1;
          const stream = createReadStream(filePath, { start, end });
          const webStream = nodeReadableToWebStream(stream);

          return new Response(webStream, {
            status: 206,
            statusText: "Partial Content",
            headers: {
              "Content-Range": `bytes ${start}-${end}/${fileSize}`,
              "Accept-Ranges": "bytes",
              "Content-Length": chunkSize.toString(),
              "Content-Type": mimeType,
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
              "Access-Control-Allow-Headers": "*",
            },
          });
        }

        // Full file streaming
        const stream = createReadStream(filePath);
        const webStream = nodeReadableToWebStream(stream);

        return new Response(webStream, {
          status: 200,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Length": fileSize.toString(),
            "Content-Type": mimeType,
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "*",
          },
        });
      } catch (err) {
        return missing("Media not found: " + String(err));
      }
    });

    if (process.platform === "win32") {
      app.setAppUserModelId("com.ihasy.memento.desktop");
    }
    config = await loadConfig();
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
    void startNotificationFeedPoller();
    void startActiveAppTracker();
    // Signed in means a daemon runs against this server. A switch between 单机模式 and the server could leave
    // none (killed old daemon's pid file, a start that saw it still alive) or one still on the old server.
    setInterval(() => {
      if (quitting || switchingServer || !config?.token) return;
      void daemon.ensure(config.serverUrl).catch(() => {});
    }, DAEMON_WATCHDOG_MS);
  });

}
