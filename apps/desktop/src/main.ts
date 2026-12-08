import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, MenuItem, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, shell, Tray, utilityProcess } from "electron";
import { autoUpdater } from "electron-updater";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir, release as osRelease } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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
import { LocalServer } from "./local-server";
import { MobileConnectManager, type MobileConnectUpdate } from "./mobile-connect";
import {
  createNotificationDeduper,
  describeServerConfigSource,
  getMediaMimeType,
  getTodayKey,
  hasConfiguredServer,
  isBundledStaticPage,
  isSameLocalOrigin,
  mediaRemoteUrl,
  normalizeDesktopAppName,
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
/** A server switch is under way: the daemon watchdog keeps its hands off until it is done. */
let switchingServer = false;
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

async function switchToStandaloneFromRecovery(): Promise<{ ok: boolean; error?: string }> {
  const fixed = managedPolicy().serverUrl;
  if (fixed) return { ok: false, error: `这台电脑的管理员已指定服务器 ${fixed}，不能改用本机服务` };
  if (!localServer.embedded.isAvailable()) return { ok: false, error: "当前安装包未包含内置单机服务" };
  switchingServer = true;
  try {
    const embeddedUrl = localServer.embedded.url();
    daemon.log(`Switching from recovery page to standalone mode: ${config?.serverUrl ?? "?"} -> ${embeddedUrl}`);
    config = { ...config, serverUrl: embeddedUrl, webUrl: undefined, token: "", lastRoute: undefined };
    await saveConfig(config);
    try {
      if (daemon.mode === "running" || daemon.mode === "starting" || daemon.mode === "external") {
        await daemon.stopAll();
      }
      daemon.setNoToken();
    } catch (err) {
      console.warn("Daemon stop on standalone recovery error:", err);
    }
    refreshTray();
    if (win && !win.isDestroyed()) {
      try {
        await win.webContents.session.clearStorageData({ storages: ["cookies", "localstorage"] });
      } catch {}
      await win.loadFile(join(staticDir, "booting.html"));
    }
    void bootEmbeddedAndLoad();
    return { ok: true };
  } finally {
    switchingServer = false;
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
  await adoptWebLogin();
  if (!win || win.isDestroyed()) return;
  try {
    const route = (await win.webContents.executeJavaScript('localStorage.getItem("memento_last_route")', true)) as string | null;
    if (route && route !== config.lastRoute && route.startsWith("/") && !route.startsWith("/auth/")) {
      config = { ...config, lastRoute: route };
      void saveConfig(config);
    }
  } catch {}
}

async function loadApp(target?: string): Promise<void> {
  if (!win) return;
  const route = resolveDefaultDesktopRoute({
    target,
    lastRoute: config.lastRoute,
    hasToken: Boolean(config.token),
  });
  const url = (await handoffUrl(route)) ?? `${serverOrigin()}${route}`;
  try {
    await win.loadURL(url);
  } catch {
    await loadOfflinePage();
  }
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
    const inAppPath = resolveSameOriginAppPath(url, [serverOrigin()]);
    if (inAppPath) {
      void navigateApp(inAppPath);
      return { action: "deny" };
    }
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const { origin, hostname } = new URL(url);
    const appOrigin = serverOrigin();
    if (origin === appOrigin || isSameLocalOrigin(origin, appOrigin) || hostname === "github.com" || url.startsWith("file:")) return;
    event.preventDefault();
    void shell.openExternal(url);
  });
  win.webContents.on("did-navigate-in-page", () => void adoptWebLoginAndRoute());
  win.webContents.on("did-finish-load", () => void adoptWebLoginAndRoute());
  win.webContents.on("did-fail-load", (_e, code, _desc, url, isMainFrame) => {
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
    // 切换回桌面端窗口时，立即向 web 发出应用激活事件（各模块均统一监听 memento_app_active，避免双事件重复唤醒）
    win?.webContents.executeJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;").catch(() => {});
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
    win.show();
    win.focus();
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

  if (process.platform === "darwin") {
    try {
      const { exec } = require("node:child_process");
      const cleanTitle = (title || "Memento · AI 执事").replace(/["\\]/g, "");
      const cleanBody = (body || "").replace(/["\\]/g, "");
      exec(`osascript -e 'display notification "${cleanBody}" with title "${cleanTitle}" sound name "default"'`);
    } catch {
      // ignore
    }
  } else if (process.platform === "linux") {
    try {
      const { exec } = require("node:child_process");
      const cleanTitle = (title || "Memento · AI 执事").replace(/["\\]/g, "");
      const cleanBody = (body || "").replace(/["\\]/g, "");
      exec(`notify-send "${cleanTitle}" "${cleanBody}"`);
    } catch {
      // ignore
    }
  }
}

let notifyPollTimer: NodeJS.Timeout | null = null;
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
  let delay = 2_000;
  for (;;) {
    const jwt = await webToken();
    if (!jwt) {
      await new Promise((r) => setTimeout(r, 30_000));
      continue;
    }
    const ctrl = new AbortController();
    // The server sends a keepalive every 30 s: 75 s of silence means the connection is gone
    let watchdog: NodeJS.Timeout | null = null;
    const arm = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => ctrl.abort(), 75_000);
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
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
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
      if (watchdog) clearTimeout(watchdog);
      notifyLive = false;
    }
    delay = Math.min(delay * 2, 60_000);
    await new Promise((r) => setTimeout(r, delay));
  }
}

async function startNotificationFeedPoller(): Promise<void> {
  if (notifyPollTimer) return;

  let currentDelay = 10_000;

  const scheduleNext = (delay: number) => {
    if (notifyPollTimer) clearTimeout(notifyPollTimer);
    notifyPollTimer = setTimeout(() => void poll(), delay);
  };

  const poll = async () => {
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

async function getFrontmostAppName(): Promise<string | null> {
  if (process.platform === "darwin") {
    try {
      const script = `tell application "System Events"
        set f to first application process whose frontmost is true
        return (name of f) & ":::" & (bundle identifier of f)
      end tell`;
      const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 3000 });
      const trimmed = (stdout || "").trim();
      if (!trimmed) return null;
      const [rawName, bundleId] = trimmed.split(":::");
      let name = (rawName || "").trim();
      if (bundleId === "com.google.antigravity" || name === "Antigravity") name = "Antigravity";
      else if (bundleId?.includes("workbuddy") || name.toLowerCase().includes("workbuddy")) name = "WorkBuddy";
      else if (bundleId === "com.microsoft.VSCode" || name === "Code") name = "VS Code";
      else if (bundleId === "com.google.Chrome") name = "Google Chrome";
      else if (bundleId === "com.tencent.xinWeChat") name = "微信";
      else if (bundleId === "com.apple.Terminal") name = "Terminal";
      else if (bundleId === "com.googlecode.iterm2") name = "iTerm2";
      else if (bundleId === "com.electron.memento" || bundleId === "com.ihasy.memento.desktop") name = "Memento";
      else if (bundleId === "com.apple.Safari") name = "Safari";
      else if (bundleId === "com.todesktop.230313mzl4w4u92" || name.toLowerCase().includes("cursor")) name = "Cursor";
      else if (bundleId === "com.electron.lark" || bundleId === "com.bytedance.feishu") name = "飞书";

      const res = normalizeDesktopAppName(name);
      return res || null;
    } catch {
      return null;
    }
  } else if (process.platform === "win32") {
    try {
      const ps = `Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class Win32 {
          [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
          [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        }
"@
      $hwnd = [Win32]::GetForegroundWindow()
      $pid = 0
      [Win32]::GetWindowThreadProcessId($hwnd, [ref]$pid)
      (Get-Process -Id $pid).ProcessName`;
      const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-Command", ps], { timeout: 3000 });
      const raw = (stdout || "").trim();
      return raw ? normalizeDesktopAppName(raw) || null : null;
    } catch {
      return null;
    }
  } else if (process.platform === "linux") {
    try {
      // 1. Try X11 / XWayland active window via xprop
      const script = `
        win_id=$(xprop -root _NET_ACTIVE_WINDOW 2>/dev/null | awk -F'# ' '{print $2}')
        if [ -n "$win_id" ] && [ "$win_id" != "0x0" ]; then
          xprop -id "$win_id" WM_CLASS 2>/dev/null | awk -F'"' '{print $(NF-1)}'
        fi
      `;
      const { stdout } = await execFileAsync("sh", ["-c", script], { timeout: 2000 });
      const raw = (stdout || "").trim();
      if (raw) {
        return normalizeDesktopAppName(raw) || null;
      }
      // 2. Fallback to xdotool
      const { stdout: xdoOut } = await execFileAsync("xdotool", ["getwindowfocus", "getwindowname"], { timeout: 1500 });
      const xdoRaw = (xdoOut || "").trim();
      return xdoRaw ? normalizeDesktopAppName(xdoRaw) || null : null;
    } catch {
      return null;
    }
  }
  return null;
}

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
      appUsageSecondsByDay[today][appName] = (appUsageSecondsByDay[today][appName] || 0) + 5;
    } catch {
      // ignore
    }
  };

  appTrackerTimer = setInterval(() => void tick(), 5000);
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
  if (process.platform === "win32") {
    return app.getLoginItemSettings({
      path: process.execPath,
      args: [HIDDEN_ARG],
    }).openAtLogin;
  }
  return app.getLoginItemSettings().openAtLogin;
}

function setOpenAtLogin(open: boolean): boolean {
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
        label: isSameLocalOrigin(config?.serverUrl, localServer.url()) ? "当前：单机模式（本机）" : "当前：服务端模式",
        enabled: false,
      },
      ...(isSameLocalOrigin(config?.serverUrl, localServer.url())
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
      ...(localServer.embedded.isAvailable() && !isSameLocalOrigin(config?.serverUrl, localServer.url()) && !managedPolicy().serverUrl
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
      {
        label: "开机自动启动",
        type: "checkbox",
        checked: openAtLogin,
        click: (item) => {
          setOpenAtLogin(item.checked);
        },
      },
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

async function checkForUpdates(manual: boolean): Promise<void> {
  if (!app.isPackaged) return;
  try {
    const baseUrl = (config?.serverUrl || defaultServerUrl()).replace(/\/+$/, "");
    autoUpdater.setFeedURL({
      provider: "generic",
      url: `${baseUrl}/api/system/update`,
    });
    manualUpdateCheck = manual;
    const result = await autoUpdater.checkForUpdates();
    if (manual && !result?.isUpdateAvailable) {
      void dialog.showMessageBox({ message: "已是最新版本", detail: `Memento ${app.getVersion()}` });
    }
  } catch (e) {
    if (manual) void dialog.showMessageBox({ type: "warning", message: "检查更新失败", detail: e instanceof Error ? e.message : String(e) });
  }
}

async function installMacUpdate(info: any): Promise<void> {
  const downloadedZip = info?.downloadedFile || join(app.getPath("home"), "Library/Caches/@mementodesktop-updater/update.zip");
  if (!existsSync(downloadedZip)) {
    autoUpdater.quitAndInstall();
    return;
  }

  // Target app bundle path, e.g. /Applications/Memento.app
  const targetApp = process.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, "");

  // Extract update.zip to a temporary directory
  const tempExtractDir = join(app.getPath("temp"), `memento-update-${Date.now()}`);
  mkdirSync(tempExtractDir, { recursive: true });

  try {
    execFileSync("unzip", ["-q", downloadedZip, "-d", tempExtractDir]);

    let srcApp = join(tempExtractDir, "Memento.app");
    if (!existsSync(srcApp)) {
      const entries = readdirSync(tempExtractDir);
      const appEntry = entries.find((e) => e.endsWith(".app"));
      if (appEntry) srcApp = join(tempExtractDir, appEntry);
    }

    if (!existsSync(srcApp)) {
      throw new Error(`Extracted update does not contain .app bundle: ${tempExtractDir}`);
    }

    const shPath = join(tempExtractDir, "updater.sh");
    const shContent = `#!/bin/sh
TARGET_PID="$1"
SRC_APP="$2"
TARGET_APP="$3"
TEMP_DIR="$4"

COUNT=0
while kill -0 "$TARGET_PID" 2>/dev/null; do
    sleep 0.5
    COUNT=$((COUNT + 1))
    if [ "$COUNT" -ge 20 ]; then
        kill -9 "$TARGET_PID" 2>/dev/null
        break
    fi
done
sleep 1

if [ -n "$SRC_APP" ] && [ -d "$SRC_APP" ] && [ -n "$TARGET_APP" ]; then
    PARENT_DIR=$(dirname "$TARGET_APP")
    if [ ! -w "$PARENT_DIR" ] || ( [ -e "$TARGET_APP" ] && [ ! -w "$TARGET_APP" ] ); then
        # 增加 45 秒超时防护，避免提权弹窗被第三方安全软件拦截时挂起
        osascript -e "do shell script \\"rm -rf \\\\\\"$TARGET_APP\\\\\\" && cp -R \\\\\\"$SRC_APP\\\\\\" \\\\\\"$TARGET_APP\\\\\\" && xattr -cr \\\\\\"$TARGET_APP\\\\\\"\\" with administrator privileges" 2>/dev/null &
        OSA_PID=$!
        WAIT_COUNT=0
        while kill -0 "$OSA_PID" 2>/dev/null; do
            sleep 1
            WAIT_COUNT=$((WAIT_COUNT + 1))
            if [ "$WAIT_COUNT" -ge 45 ]; then
                kill -9 "$OSA_PID" 2>/dev/null
                break
            fi
        done
    else
        rm -rf "$TARGET_APP"
        cp -R "$SRC_APP" "$TARGET_APP"
        xattr -cr "$TARGET_APP" 2>/dev/null || true
    fi
    # An ad-hoc build gets its stable designated requirement back; one signed with a Developer ID keeps that signature
    if ! codesign -dv "$TARGET_APP" 2>&1 | grep -q "Authority=Developer ID Application"; then
        codesign --force --deep -s - -r='designated => identifier "com.ihasy.memento.desktop"' "$TARGET_APP" 2>/dev/null || true
    fi
fi

if [ -n "$TEMP_DIR" ] && [ -d "$TEMP_DIR" ]; then
    rm -rf "$TEMP_DIR"
fi

open "$TARGET_APP" || open -n "$TARGET_APP"
rm -f "$0"
`;
    writeFileSync(shPath, shContent, { mode: 0o755 });

    const child = spawn("/bin/sh", [shPath, process.pid.toString(), srcApp, targetApp, tempExtractDir], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    app.exit(0);
  } catch (err) {
    console.error("Failed to perform in-place Mac update, falling back to quitAndInstall:", err);
    autoUpdater.quitAndInstall();
  }
}

let updateWhenIdleTimer: NodeJS.Timeout | null = null;
/** The check under way was asked for from the menu (dialogs) rather than the hourly one (silent). */
let manualUpdateCheck = false;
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
  // 解耦 autoDownload，将轻量版本比对与大文件下载分离，避免网络下载阻塞导致检查更新弹窗报错
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  let downloadedInfo: any = null;
  let lastPromptedVersion: string | null = null;
  let downloadingVersion: string | null = null;

  let downloadAsked = false;
  autoUpdater.on("update-available", async (info) => {
    if (downloadingVersion === info.version || downloadedInfo?.version === info.version) {
      return;
    }
    // The hourly check downloads quietly: a dialog for every release meant devices that always have a task
    // running stayed versions behind (2026-12-03: two Macs on 1.0.175 with 1.0.179 out)
    if (!manualUpdateCheck) {
      downloadingVersion = info.version;
      downloadAsked = false;
      void autoUpdater.downloadUpdate().catch((err) => {
        downloadingVersion = null;
        console.warn("Background update download failed; the next check tries again:", err);
      });
      return;
    }
    downloadAsked = true;
    const releaseNotesText = typeof info.releaseNotes === "string" 
      ? info.releaseNotes 
      : Array.isArray(info.releaseNotes) 
      ? info.releaseNotes.map((n: any) => n?.note || "").filter(Boolean).join("\n") 
      : "";
    const detailMsg = releaseNotesText ? `${releaseNotesText}\n\n是否立即开始下载更新？` : "点击立即下载以获取最新功能与稳定性修复。";
    
    const { response } = await dialog.showMessageBox({
      type: "info",
      buttons: ["立即下载", "稍后提醒"],
      defaultId: 0,
      cancelId: 1,
      message: `发现新版本 Memento ${info.version}`,
      detail: detailMsg,
    });
    if (response === 0) {
      downloadingVersion = info.version;
      showNotification("开始下载更新", `正在下载 Memento ${info.version}...`);
      void autoUpdater.downloadUpdate().catch(async (err) => {
        downloadingVersion = null;
        if (win && !win.isDestroyed()) {
          win.setProgressBar(-1);
        }
        refreshTray();
        const { response: errResp } = await dialog.showMessageBox({
          type: "warning",
          buttons: ["在浏览器中下载", "稍后重试"],
          defaultId: 0,
          cancelId: 1,
          message: "更新包下载未完成",
          detail: `下载遇到网络阻断或超时：${err instanceof Error ? err.message : String(err)}\n建议直接通过官网下载完整安装包。`,
        });
        if (errResp === 0) {
          const baseUrl = (config?.serverUrl || defaultServerUrl()).replace(/\/+$/, "");
          void shell.openExternal(`${baseUrl}/download`);
        }
      });
    }
  });

  autoUpdater.on("download-progress", (progress) => {
    if (win && !win.isDestroyed()) {
      win.setProgressBar(Math.max(0, Math.min(1, (progress.percent || 0) / 100)));
    }
    if (tray) {
      tray.setToolTip(`Memento - 正在下载更新 ${Math.round(progress.percent || 0)}%`);
    }
  });

  autoUpdater.on("error", (err) => {
    console.error("autoUpdater error:", err);
    downloadingVersion = null;
    if (win && !win.isDestroyed()) {
      win.setProgressBar(-1);
    }
    refreshTray();
  });

  autoUpdater.on("update-downloaded", async (info) => {
    downloadedInfo = info;
    downloadingVersion = null;
    if (win && !win.isDestroyed()) {
      win.setProgressBar(-1);
    }
    refreshTray();
    if (lastPromptedVersion === info.version) {
      return;
    }
    lastPromptedVersion = info.version;
    const install = async () => {
      quitting = true;
      if (process.platform === "darwin") {
        await installMacUpdate(info);
      } else {
        // Silent installer, and start again after it
        autoUpdater.quitAndInstall(true, true);
      }
    };
    pendingUpdate = { version: String(info.version), install };
    refreshTray();
    if (!downloadAsked) {
      // Downloaded by itself: installs when no agent runs and nobody is at the computer, or from the tray now
      showNotification(`Memento ${info.version} 已下载`, "会在没有任务运行、电脑空闲时自动安装；也可以在托盘菜单里立即重启更新。");
      if (updateWhenIdleTimer) clearInterval(updateWhenIdleTimer);
      updateWhenIdleTimer = setInterval(() => {
        if (quitting) return;
        const idle = typeof powerMonitor?.getSystemIdleTime === "function" ? powerMonitor.getSystemIdleTime() : 0;
        const focused = Boolean(win && !win.isDestroyed() && win.isFocused());
        if (idle < IDLE_INSTALL_SECONDS || focused) return;
        void runningAgentTasks().then((n) => {
          if (n !== 0 || quitting) return;
          if (updateWhenIdleTimer) clearInterval(updateWhenIdleTimer);
          updateWhenIdleTimer = null;
          void install();
        });
      }, 60_000);
      return;
    }
    // Restarting ends the daemon, and with it the pipe of every agent running on this device: the agent goes
    // on orphaned, and its reply stops reaching the conversation (11-14: a Claude Code run cut off this way).
    // So with agents running, the restart waits for them by default.
    const running = await runningAgentTasks();
    if (running === 0) {
      const { response } = await dialog.showMessageBox({
        type: "info",
        buttons: ["现在重启", "稍后"],
        defaultId: 0,
        message: `Memento ${info.version} 已下载`,
        detail: "重启后生效；也可以稍后退出时自动安装。",
      });
      if (response === 0) await install();
      return;
    }
    const { response } = await dialog.showMessageBox({
      type: "info",
      buttons: ["任务结束后重启", "立即重启", "稍后"],
      defaultId: 0,
      cancelId: 2,
      message: `Memento ${info.version} 已下载`,
      detail: `本机还有 ${running} 个智能体任务在运行，现在重启会中断它们的回复。选“任务结束后重启”会在它们都结束后自动重启到新版本。`,
    });
    if (response === 1) await install();
    else if (response === 0) {
      showNotification("任务结束后自动更新", `还有 ${running} 个任务在运行，结束后重启到 Memento ${info.version}`);
      if (updateWhenIdleTimer) clearInterval(updateWhenIdleTimer);
      updateWhenIdleTimer = setInterval(() => {
        void runningAgentTasks().then((n) => {
          if (n !== 0 || quitting) return;
          if (updateWhenIdleTimer) clearInterval(updateWhenIdleTimer);
          updateWhenIdleTimer = null;
          void install();
        });
      }, 15_000);
    }
  });

  app.on("before-quit", () => {
    if (downloadedInfo && process.platform === "darwin" && !quitting) {
      quitting = true;
      void installMacUpdate(downloadedInfo);
    }
  });

  void checkForUpdates(false);
  setInterval(() => void checkForUpdates(false), UPDATE_CHECK_MS);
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
  switchingServer = true;
  try {
    await doSwitchServer(cleanUrl, resetAuth);
  } finally {
    switchingServer = false;
  }
}

async function doSwitchServer(cleanUrl: string, resetAuth: boolean): Promise<void> {
  daemon.log(`Switching server: ${config?.serverUrl ?? "?"} -> ${cleanUrl}${resetAuth ? " (sign in again)" : ""}`);
  const switchingToEmbedded = isSameLocalOrigin(cleanUrl, localServer.embedded.url());
  let targetUrl = cleanUrl;
  if (switchingToEmbedded) {
    if (localServer.embedded.isAvailable() && !(await localServer.embedded.healthy(cleanUrl))) {
      const started = await localServer.embedded.start((line) => daemon.log(`[embedded] ${line}`));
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
      await daemon.stopAll();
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
    try {
      if (resetAuth) {
        await win.webContents.session.clearStorageData({
          storages: ["cookies", "localstorage"],
        });
      }
    } catch {}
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
    } catch (err: any) {
      return { error: err?.message || String(err) };
    }
  });
  handle("net:fetch-text", async (_e, targetUrl: unknown) => {
    if (typeof targetUrl !== "string" || !/^https?:\/\//i.test(targetUrl)) {
      return { error: "Invalid URL" };
    }
    try {
      const res = await net.fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          "Accept": "text/markdown, text/plain, text/html, */*",
        },
      });
      if (!res.ok) {
        return { error: `HTTP ${res.status}` };
      }
      const content = await res.text();
      return { content };
    } catch (err: any) {
      return { error: err?.message || String(err) };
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
  app.on("before-quit", () => {
    quitting = true;
  });
  let shuttingDownEmbedded = false;
  app.on("will-quit", (event) => {
    try {
      globalShortcut.unregisterAll();
    } catch {}
    if (notifyPollTimer) {
      clearInterval(notifyPollTimer);
      notifyPollTimer = null;
    }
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
    const needEmbeddedStop = !shuttingDownEmbedded && localServer.embedded.isAvailable();
    if (needDaemonStop || needEmbeddedStop) {
      event.preventDefault();
      shuttingDownEmbedded = true;
      const tasks: Promise<unknown>[] = [mobileConnect.stop().catch(() => {})];
      if (needDaemonStop) tasks.push(daemon.stop().catch(() => {}));
      if (needEmbeddedStop) tasks.push(localServer.embedded.stop().catch(() => {}));
      void Promise.allSettled(tasks).finally(() => app.exit(0));
    } else {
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
          const webStream = new ReadableStream({
            start(controller) {
              stream.on("data", (chunk) => controller.enqueue(chunk));
              stream.on("end", () => controller.close());
              stream.on("error", (err) => controller.error(err));
            },
            cancel() {
              stream.destroy();
            },
          });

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
        const webStream = new ReadableStream({
          start(controller) {
            stream.on("data", (chunk) => controller.enqueue(chunk));
            stream.on("end", () => controller.close());
            stream.on("error", (err) => controller.error(err));
          },
          cancel() {
            stream.destroy();
          },
        });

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
      globalShortcut.register("CommandOrControl+Shift+A", () => toggleButlerWindow());
    } catch (e) {
      console.warn("Failed to register shortcut CommandOrControl+Shift+A", e);
    }
    try {
      globalShortcut.register("Alt+Space", () => toggleButlerWindow());
    } catch (e) {
      console.warn("Failed to register shortcut Alt+Space", e);
    }
    try {
      globalShortcut.register("CommandOrControl+Shift+9", () => void captureDesktopSnapshotAndAttach());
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
