import { app, BrowserWindow, globalShortcut, ipcMain, nativeTheme, net, powerMonitor, shell, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { consumeInstall, expectInstall } from "./install-receipt";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

// Lock application display name across macOS menu bar, dock and notification center
app.name = "Memento";
app.setName("Memento");

// Hardware accelerated rendering & smooth composite layers
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");

import { DEFAULT_SERVER_URL, deviceFilePath, loadConfig, managedPolicy, pathAllowed, readLocalApiInfo, saveConfig, type CollectorConfig } from "@memento/daemon";

/** The server this computer uses by default: the one the company's IT fixed (managed policy), else memento's. */
const defaultServerUrl = (): string => managedPolicy().serverUrl || DEFAULT_SERVER_URL;

import { DaemonHost } from "./daemon-host";
import {
  createWebLoginAdopter,
  exchangeCollectorTokenForHandoff,
  exchangeCollectorTokenForJwt,
  loginWithPasswordForJwt,
  reconcileDaemonAfterSwitch,
  syncLastRouteFromWindow,
} from "./desktop-auth";
import {
  dispatchServerMigration,
  ensureEmbeddedServerForSwitch,
  parseMigrationRequest,
  registerAppMiscIpc,
  registerDaemonIpc,
  registerRecoveryIpc,
  registerServerAndLocalIpc,
  registerShellAuxIpc,
} from "./desktop-ipc-server";
import {
  copyFileForWeChat,
  copyTextForWeChat,
  normalizeLocalReadPath,
  openSystemShareFileMenu,
  openSystemShareLinkMenu,
  performNativeFileDrag,
  readLocalPreviewFile,
} from "./desktop-ipc-share";
import { registerMementoMediaProtocol, registerMementoMediaScheme } from "./desktop-media-protocol";
import {
  buildTrayContextMenu,
  createTrayIcon,
  daemonModeLabel,
  getOpenAtLoginSetting,
  installAppMenu,
  installDockMenu,
  registerDesktopGlobalShortcuts,
  setOpenAtLoginSetting,
  type DesktopNavItem,
} from "./desktop-menus";
import {
  bindWindowOpenHandler,
  bootEmbeddedServerAndLoad,
  buildOfflinePageQuery,
  detachWindowToBootingPage,
  loadAppUrlWithRetry,
  loadBundledHtmlPage,
  navigateWindowToPath,
  runDesktopStartupMode,
  showOrRestoreWindow,
  toggleButlerView,
  urlMatchesOrigin,
} from "./desktop-navigation";
import {
  captureDesktopSnapshot,
  createDesktopAppUsageTracker,
  openMobileConnectFromTrayFlow,
  pickDirectoryWithDialog,
  showDesktopNotification,
} from "./desktop-shell-actions";
import {
  applyWindowMaterialTo,
  bindMergedTitleBarResize,
  buildMainWindowBaseOptions,
  clearWebCacheOnNewVersion,
  findSavedCollectorConfigFile,
  hasSavedCollectorConfig,
  popupContextMenuItems,
  RecentOriginTracker,
  resolveEmbeddedBundleDir,
  setupWindowRevealFallback,
  showNativeMessageBox,
  spawnEmbeddedServerProcess,
  updateWindowTitleBarOverlay,
} from "./desktop-window-chrome";
import { disposeFrontmostAppWatcher } from "./frontmost-app";
import {
  buildContextMenuItems,
  classifyWillNavigate,
  isBundledStaticPage,
  isSameLocalOrigin,
  isSensitiveLocalPath,
  loadDesktopPrefs,
  normalizeDesktopTheme,
  probeDaemonAfterResume,
  resolveEffectiveDarkTheme,
  resolveWindowBackgroundColor,
  saveDesktopPrefs,
  type DesktopThemePreference,
} from "./helpers";
import { LocalServer } from "./local-server";
import { fetchTextWithLimits } from "./media-and-notify";
import { MobileConnectManager } from "./mobile-connect";
import { DesktopNotificationController } from "./notification-controller";
import { normalizeServerProfileKey, ServerProfileStore } from "./server-profiles";
import { DesktopUpdateController, performMacUpdateInstall, runWithTimeout, type DownloadedUpdateInfo } from "./updater";

const UPDATE_CHECK_MS = 6 * 60 * 60_000;
const HIDDEN_ARG = "--hidden";
const DAEMON_WATCHDOG_MS = 20_000;
const HANDOFF_TIMEOUT_MS = 3_500;
const SHOW_WINDOW_FALLBACK_MS = 1_200;
const MAC_DEVELOPER_ID_AUTHORITY = "Authority=Developer ID Application";
/** Installed by itself only when nothing runs and nobody is at the computer for this long. */
const IDLE_INSTALL_SECONDS = 300;
const SWITCH_SERVER_MENU_LABEL = "切换运行模式 / 服务器…";

const DESKTOP_NAV_ITEMS: readonly DesktopNavItem[] = [
  { label: "AI 执事", path: "/ask", accelerator: "CmdOrCtrl+1", inDock: true, inTray: false },
  { label: "长期记忆", path: "/memory", accelerator: "CmdOrCtrl+2", inDock: true, inTray: true },
  { label: "作息节律", path: "/daily", accelerator: "CmdOrCtrl+3", inDock: true, inTray: true },
  { label: "工作待办", path: "/inbox", accelerator: "CmdOrCtrl+4", inDock: true, inTray: true },
  { label: "全景总览", path: "/app", accelerator: "CmdOrCtrl+5", inDock: false, inTray: false },
];

let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
/** A server switch is under way: the daemon watchdog and navigation external-opener keep hands off until done. */
let switchingServer = false;
let activeServerSwitch: Promise<void> | null = null;
let recoveringWindowOrigin = false;
const recentPreviousOrigins = new RecentOriginTracker(30_000);
let daemonWatchdogTimer: NodeJS.Timeout | null = null;
let config: CollectorConfig;
let themeListenerInstalled = false;
let desktopThemePreference: DesktopThemePreference = "system";
let updateController: DesktopUpdateController | null = null;
let shuttingDownServices = false;
/** An update downloaded and waiting: the tray offers to restart into it; installs on its own when idle. */
let pendingUpdate: { version: string; install: () => Promise<void> } | null = null;

const serverProfiles = new ServerProfileStore();
const daemon = new DaemonHost();
const embeddedBundleDir = resolveEmbeddedBundleDir(__dirname);
const localServer = new LocalServer(join(__dirname, "local-server"), undefined, process.platform, spawnEmbeddedServerProcess, embeddedBundleDir);
const mobileConnect = new MobileConnectManager(localServer.embedded.dataDir);
const staticDir = join(__dirname, "static");

/** Where the web app is: the server's origin, or a separate web URL on self-hosted setups. */
const serverOrigin = () => new URL(config.webUrl || config.serverUrl).origin;
/** memento's own origins: the API's and, on self-hosted setups, the web app's. */
const serverOrigins = () => [...new Set([config.serverUrl, config.webUrl].filter((u): u is string => !!u).map((u) => new URL(u).origin))];
/** Whether an IPC call comes from memento's own page rather than another site shown in the window. */
const fromApp = (e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean => urlMatchesOrigin(e.senderFrame?.url, serverOrigin());
/** Whether `url` points at the currently configured server (treating localhost and 127.0.0.1 as equivalent). */
const isCurrentServerUrl = (url: string): boolean => urlMatchesOrigin(url, serverOrigin());

async function loadOfflinePage(): Promise<void> {
  const query = buildOfflinePageQuery({
    serverUrl: config?.serverUrl,
    serverOrigin: serverOrigin(),
    embeddedUrl: localServer.embedded.url(),
    embeddedAvailable: localServer.embedded.isAvailable(),
    managedServerUrl: managedPolicy().serverUrl,
    envServerUrl: process.env.MEMENTO_SERVER_URL,
    savedConfigFile: findSavedCollectorConfigFile(),
    defaultUrl: defaultServerUrl(),
  });
  await loadBundledHtmlPage(win, staticDir, "offline.html", query);
}

async function loadBootingPage(extraQuery: Record<string, string> = {}): Promise<void> {
  await loadBundledHtmlPage(win, staticDir, "booting.html", {
    defaultUrl: defaultServerUrl(),
    locked: managedPolicy().serverUrl ? "1" : "0",
    ...extraQuery,
  });
}

async function detachWindowForSwitch(targetUrl: string, switchingToEmbedded: boolean): Promise<void> {
  await detachWindowToBootingPage(() => win, loadBootingPage, targetUrl, switchingToEmbedded);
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
    recentPreviousOrigins.record(serverOrigins());
    daemon.log(`Switching from recovery page to standalone mode: ${config?.serverUrl ?? "?"} -> ${embeddedUrl}`);
    await detachWindowForSwitch(embeddedUrl, true);
    config = { ...config, serverUrl: embeddedUrl, webUrl: undefined, token: savedStandalone?.token ?? "", lastRoute: savedStandalone?.lastRoute };
    await saveConfig(config);
    notificationController.restart();
    await reconcileDaemonAfterSwitch(daemon, {
      token: config.token,
      serverUrl: config.serverUrl,
      startIfToken: false,
      warnLabel: "Daemon stop on standalone recovery error",
    });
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
    if (!handedOffToBoot) switchingServer = false;
  }
}

async function bootEmbeddedAndLoad(): Promise<void> {
  await bootEmbeddedServerAndLoad({
    getWindow: () => win,
    localServer,
    mobileConnect,
    daemon,
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    saveConfig,
    refreshTray,
    loadApp,
  });
}

async function handoffUrl(next: string): Promise<string | undefined> {
  return exchangeCollectorTokenForHandoff({
    serverUrl: config.serverUrl,
    serverOrigin: serverOrigin(),
    collectorToken: config.token,
    next,
    timeoutMs: HANDOFF_TIMEOUT_MS,
  });
}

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

const adoptWebLoginInternal = createWebLoginAdopter({
  getConfig: () => config,
  setConfig: (next) => {
    config = next;
  },
  saveConfig,
  getWebToken: webToken,
  serverProfiles,
  daemon,
  refreshTray: () => refreshTray(),
});

/** After a sign-in in the window, give the daemon the user's collector token and start it against the current server. */
async function adoptWebLogin(directCollectorToken?: string): Promise<void> {
  await adoptWebLoginInternal(directCollectorToken);
}

async function adoptWebLoginAndRoute(): Promise<void> {
  await syncLastRouteFromWindow({
    getWindow: () => win,
    isSwitchingServer: () => switchingServer,
    isCurrentServerUrl,
    adoptWebLogin: () => adoptWebLogin(),
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    saveConfig,
    serverProfiles,
  });
}

async function loadApp(target?: string): Promise<void> {
  await loadAppUrlWithRetry({
    getWindow: () => win,
    target,
    lastRoute: config.lastRoute,
    hasToken: Boolean(config.token),
    serverOrigin,
    handoffUrl,
    isCurrentServerUrl,
    loadOfflinePage,
  });
}

const desktopPrefsPath = (): string => join(app.getPath("userData"), "desktop-prefs.json");
const isGlassEnabled = (): boolean => config?.glassEnabled !== false;
const isDarkWindowTheme = (): boolean => resolveEffectiveDarkTheme(desktopThemePreference, nativeTheme.shouldUseDarkColors);
const solidWindowBg = (): string => resolveWindowBackgroundColor(isDarkWindowTheme());

function showAppMessageBox(
  options: Electron.MessageBoxOptions,
  parentWindow?: BrowserWindow | null,
): Promise<Electron.MessageBoxReturnValue> {
  return showNativeMessageBox(options, parentWindow, win);
}

function applyWindowMaterial(target?: BrowserWindow): void {
  applyWindowMaterialTo(target ?? win, { backgroundColor: solidWindowBg(), glassEnabled: isGlassEnabled() });
}

function updateTitleBarOverlay(): void {
  updateWindowTitleBarOverlay(win, isDarkWindowTheme());
}

function createWindow(show: boolean, opts: { deferLoad?: boolean } = {}): void {
  const created = new BrowserWindow({
    ...buildMainWindowBaseOptions({
      staticDir,
      baseDir: __dirname,
      backgroundColor: solidWindowBg(),
      dark: isDarkWindowTheme(),
      glassEnabled: isGlassEnabled(),
    }),
    // Always construct hidden and reveal on ready-to-show (+ safety fallback) to eliminate white/dark flash.
    show: false,
  });
  win = created;

  if (show) {
    const reveal = setupWindowRevealFallback(created, SHOW_WINDOW_FALLBACK_MS);
    created.once("ready-to-show", reveal);
  }

  clearWebCacheOnNewVersion(win);

  if (!themeListenerInstalled) {
    themeListenerInstalled = true;
    nativeTheme.on("updated", () => {
      updateTitleBarOverlay();
      applyWindowMaterial();
    });
  }

  bindMergedTitleBarResize(win, updateTitleBarOverlay);

  // Native context menu for text copying, pasting, and selection in Desktop app
  win.webContents.on("context-menu", (_e, params) => {
    popupContextMenuItems(win, buildContextMenuItems(params));
  });

  bindWindowOpenHandler(win, {
    getServerOrigins: serverOrigins,
    getPreviousOrigins: () => recentPreviousOrigins.getRecent(),
    isSwitchingServer: () => switchingServer,
    navigateApp,
    recoverWindowToCurrentServer,
  });

  win.webContents.on("will-navigate", (event, url) => {
    const action = classifyWillNavigate({
      targetUrl: url,
      currentUrl: win?.webContents.getURL(),
      appOrigins: serverOrigins(),
      previousOrigins: recentPreviousOrigins.getRecent(),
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
  await navigateWindowToPath({
    path,
    lastRoute: config.lastRoute,
    getWindow: () => win,
    createWindow: (show) => createWindow(show),
    isCurrentServerUrl,
    loadApp,
  });
}

function showWindow(path?: string): void {
  showOrRestoreWindow({
    path,
    getWindow: () => win,
    createWindow: (show) => createWindow(show),
    navigateApp,
    isSwitchingServer: () => switchingServer,
    isCurrentServerUrl,
    recoverWindowToCurrentServer,
  });
}

function toggleButlerWindow(): void {
  toggleButlerView({
    getWindow: () => win,
    createWindow: (show) => createWindow(show),
    navigateApp,
  });
}

function showNotification(title: string, body: string, targetUrl?: string): void {
  showDesktopNotification({
    staticDir,
    title,
    body,
    targetUrl,
    onNavigate: (url) => void navigateApp(url),
  });
}

const notificationController = new DesktopNotificationController({
  getServerOrigin: () => serverOrigin(),
  getAuthToken: () => webToken(),
  isWindowActive: () => Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()),
  isQuitting: () => quitting,
  showNotification: (title, body, targetUrl) => showNotification(title, body, targetUrl),
});

const appUsage = createDesktopAppUsageTracker({
  getWebToken: webToken,
  getConfig: () => config,
  getServerOrigin: serverOrigin,
});

function startActiveAppTracker(): void {
  if (appUsage.running) return;
  appUsage.start();
  try {
    powerMonitor.on("suspend", () => void appUsage.sync(true));
  } catch {}
}

function openServerSwitchFromChrome(): void {
  showWindow();
  if (win && !win.isDestroyed()) win.webContents.send("server:open-switch");
}

async function openMobileConnectFromTray(): Promise<void> {
  await openMobileConnectFromTrayFlow({
    getWindow: () => win,
    showWindow: () => showWindow(),
    showMessageBox: (opts) => showAppMessageBox(opts),
    staticDir,
    isCurrentServerUrl,
    getWebToken: webToken,
    hasConfigToken: () => Boolean(config?.token),
  });
}

const getOpenAtLogin = (): boolean => getOpenAtLoginSetting(HIDDEN_ARG);
const setOpenAtLogin = (open: boolean): boolean => setOpenAtLoginSetting(open, HIDDEN_ARG, refreshTray);
const captureDesktopSnapshotAndAttach = () =>
  captureDesktopSnapshot({
    getWindow: () => win,
    showWindow: () => showWindow(),
    navigateToAsk: () => navigateApp("/ask"),
  });

function refreshTray(): void {
  if (!tray) return;
  tray.setToolTip(`Memento · AI 执事 · ${daemonModeLabel(daemon.mode)}`);
  tray.setContextMenu(
    buildTrayContextMenu({
      navItems: DESKTOP_NAV_ITEMS,
      daemonMode: daemon.mode,
      onLocal: isSameLocalOrigin(config?.serverUrl, localServer.url()),
      embeddedAvailable: localServer.embedded.isAvailable(),
      managedLocked: Boolean(managedPolicy().serverUrl),
      openAtLogin: getOpenAtLogin(),
      packaged: app.isPackaged,
      pendingUpdate,
      butlerItem: { label: "呼出 / 隐藏 AI 执事", accelerator: "CmdOrCtrl+Shift+A", click: () => toggleButlerWindow() },
      snapshotItem: {
        label: "抓取当前窗口到对话（Snapshot）",
        accelerator: "CmdOrCtrl+Shift+9",
        click: () => void captureDesktopSnapshotAndAttach(),
      },
      mobileConnectItem: { label: "连接手机 App（扫码直连 / 远程）…", click: () => void openMobileConnectFromTray() },
      switchServerItem: { label: "切换运行模式 / 服务器…", click: () => openServerSwitchFromChrome() },
      showWindow: () => showWindow(),
      navigateApp,
      syncProfile: () => void daemon.call("POST", "/sync-profile").catch(() => {}),
      switchToStandalone: () => {
        showWindow();
        void switchToStandaloneFromRecovery();
      },
      setOpenAtLogin: (checked) => {
        setOpenAtLogin(checked);
      },
      checkForUpdates: () => void checkForUpdates(true),
      onQuit: () => {
        quitting = true;
        app.quit();
      },
    }),
  );
}

function createTray(): void {
  tray = new Tray(createTrayIcon(staticDir));
  tray.on("click", () => showWindow());
  refreshTray();
}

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
  if (updateController) await updateController.checkForUpdates(manual);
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
  if (app.isPackaged) {
    const receipt = consumeInstall(app.getPath("userData"), app.getVersion());
    if (receipt) showNotification(receipt.title, receipt.body);
  }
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
    refreshTray,
    runningAgentTasks,
    getSystemIdleTime: () => (typeof powerMonitor?.getSystemIdleTime === "function" ? powerMonitor.getSystemIdleTime() : 0),
    isWindowFocused: () => Boolean(win && !win.isDestroyed() && win.isFocused()),
    idleInstallSeconds: IDLE_INSTALL_SECONDS,
    isQuitting: () => quitting,
    markQuitting: () => {
      quitting = true;
    },
    prepareForExit: shutdownBackgroundServices,
    installMac: installMacUpdate,
    onPendingUpdateChange: (next) => {
      pendingUpdate = next;
    },
    onProgress: (progress) => {
      if (app.isPackaged && progress.status === "installing" && progress.version) {
        expectInstall(app.getPath("userData"), progress.version);
      }
      if (win && !win.isDestroyed()) win.webContents.send("app:update-progress", progress);
    },
  });
  updateController.init(UPDATE_CHECK_MS);
}

/** Point the app and this device's daemon at another server (the user already confirmed). */
async function switchServer(cleanUrl: string, resetAuth: boolean): Promise<void> {
  if (activeServerSwitch) await activeServerSwitch.catch(() => {});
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
  recentPreviousOrigins.record(serverOrigins());
  const switchingToEmbedded = isSameLocalOrigin(cleanUrl, localServer.embedded.url());
  // Detach the window from the previous origin BEFORE mutating config or clearing storage,
  // so the old page cannot emit 401 -> /auth/login navigations or hold Windows LevelDB locks.
  await detachWindowForSwitch(cleanUrl, switchingToEmbedded);

  const targetUrl = await ensureEmbeddedServerForSwitch({
    cleanUrl,
    switchingToEmbedded,
    localServer,
    mobileConnect,
    daemon,
    getWindow: () => win,
  });

  const sameServer = normalizeServerProfileKey(previousServerUrl) === normalizeServerProfileKey(targetUrl);
  const restoredProfile = !sameServer ? serverProfiles.get(targetUrl) : null;

  config.serverUrl = targetUrl;
  config.webUrl = switchingToEmbedded ? undefined : targetUrl;
  if (restoredProfile?.token) {
    config.token = restoredProfile.token;
    config.lastRoute = restoredProfile.lastRoute;
  } else if (resetAuth) {
    if (sameServer) serverProfiles.delete(targetUrl);
    config.token = "";
    config.lastRoute = undefined;
  }
  await saveConfig(config);

  // Stop the previous server's SSE stream, wipe stale dedup state, and reconnect to the new server.
  notificationController.restart();
  await reconcileDaemonAfterSwitch(daemon, {
    token: config.token,
    serverUrl: config.serverUrl,
    startIfToken: true,
    warnLabel: "Daemon restart on server switch error",
  });
  refreshTray();

  if (win && !win.isDestroyed()) {
    const shouldResetTargetStorage = resetAuth && !restoredProfile?.token;
    if (shouldResetTargetStorage) {
      const targetOrigin = new URL(targetUrl).origin;
      await runWithTimeout(
        () => win!.webContents.session.clearStorageData({ origin: targetOrigin, storages: ["cookies", "localstorage"] }),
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
  handle("dialog:pick-directory", (e, rawDefaultPath: unknown) => pickDirectoryWithDialog(e, win, rawDefaultPath));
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

  registerDaemonIpc(handle, { daemon, getWindow: () => win, refreshTray });
  registerAppMiscIpc(handle, {
    baseDir: __dirname,
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    saveConfig,
    getOpenAtLogin,
    setOpenAtLogin,
    isGlassEnabled,
    applyWindowMaterial,
    checkForUpdates,
    captureSnapshot: captureDesktopSnapshotAndAttach,
    showNotification,
  });
  registerServerAndLocalIpc(handle, {
    getConfig: () => config,
    defaultServerUrl,
    getWindow: () => win,
    showAppMessageBox,
    switchServer,
    localServer,
    mobileConnect,
    getWebToken: webToken,
  });
  registerRecoveryIpc({
    staticDir,
    getConfig: () => config,
    defaultServerUrl,
    localServer,
    switchServer,
    loadBootingPage,
    bootEmbeddedAndLoad,
    loadApp,
  });
  ipcMain.handle("offline:use-standalone", async (e) => {
    if (!isBundledStaticPage(e.senderFrame?.url, staticDir)) return { ok: false, error: "not allowed" };
    return switchToStandaloneFromRecovery();
  });

  handle("local-server:migrate", async (e, raw: unknown) => {
    const parsed = parseMigrationRequest(raw);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const { direction, remoteBase, remoteEmail, remotePassword, remoteToken: presetRemote } = parsed;
    let localBase = localServer.url().replace(/\/+$/, "");
    const progress = (line: string) => {
      if (!e.sender.isDestroyed()) e.sender.send("local-server:progress", line);
    };

    if (direction === "to-local" && !(await localServer.healthy(localBase))) {
      progress("本机单机服务未启动，正在自动启动…");
      const started = await localServer.start(progress);
      if (!started.ok) return { ok: false, error: started.error || "无法自动启动本机单机服务" };
      localBase = (started.url || localServer.url()).replace(/\/+$/, "");
    }

    const currentUrl = (config?.serverUrl || "").replace(/\/+$/, "");
    const currentJwt = await webToken();
    const exchange = (base: string, tok?: string | null) => exchangeCollectorTokenForJwt(base, tok, 10_000, "/api/auth/token-exchange");
    const onLocal = normalizeServerProfileKey(currentUrl) === normalizeServerProfileKey(localBase);
    const localToken =
      (onLocal ? currentJwt : null) ||
      (await exchange(localBase, serverProfiles.get(localBase)?.token)) ||
      (await exchange(localBase, localServer.collectorToken())) ||
      (await loginWithPasswordForJwt(localBase, remoteEmail, remotePassword));
    const remoteToken =
      presetRemote ||
      (!onLocal && normalizeServerProfileKey(currentUrl) === normalizeServerProfileKey(remoteBase) ? currentJwt : null) ||
      (await exchange(remoteBase, serverProfiles.get(remoteBase)?.token)) ||
      (await loginWithPasswordForJwt(remoteBase, remoteEmail, remotePassword));

    return dispatchServerMigration({ direction, localBase, remoteBase, localToken, remoteToken, onProgress: progress });
  });

  handle("shell:open-external", (_e, url: unknown) => {
    if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:"))) {
      return shell.openExternal(url);
    }
  });
  registerShellAuxIpc(handle);
  handle("fs:read-file", async (_e, filePath: unknown) => {
    if (typeof filePath !== "string") return { error: "Invalid file path" };
    const clean = normalizeLocalReadPath(filePath);
    if (!clean || isSensitiveLocalPath(clean, process.platform)) return { error: "禁止访问敏感本地凭证文件" };
    const policy = managedPolicy();
    if (policy.allowedRoots.length > 0 && !pathAllowed(clean, policy)) return { error: "这台电脑的管理员策略不允许访问该路径" };
    try {
      const resolvedReal = await realpath(clean);
      if (isSensitiveLocalPath(resolvedReal, process.platform)) return { error: "禁止访问敏感本地凭证文件" };
      if (policy.allowedRoots.length > 0 && !pathAllowed(resolvedReal, policy)) return { error: "这台电脑的管理员策略不允许访问该路径" };
      return await readLocalPreviewFile(resolvedReal);
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle("net:fetch-text", async (_e, targetUrl: unknown) =>
    typeof targetUrl === "string" ? fetchTextWithLimits(targetUrl, (url, init) => net.fetch(url, init)) : { error: "Invalid URL" },
  );

  handle("share:copy-file-for-wechat", async (_e, rawOpts: unknown) =>
    copyFileForWeChat(rawOpts, { authToken: (await webToken()) || undefined, trustedOrigins: serverOrigins() }),
  );
  handle("share:open-system-menu", async (_e, rawOpts: unknown) =>
    openSystemShareFileMenu(rawOpts, { authToken: (await webToken()) || undefined, trustedOrigins: serverOrigins(), win }),
  );
  handle("share:copy-text-for-wechat", (_e, rawOpts: unknown) => copyTextForWeChat(rawOpts));
  handle("share:open-system-link", (_e, rawOpts: unknown) => openSystemShareLinkMenu(rawOpts, win));

  // Native OS file drag-out so users can drag attachments straight into WeChat Desktop chat windows
  ipcMain.removeAllListeners("share:start-drag");
  ipcMain.on("share:start-drag", (event, rawPath: unknown) => {
    if (!fromApp(event)) return;
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolvedPath = deviceFilePath(rawPath.trim());
    if (!resolvedPath || isSensitiveLocalPath(resolvedPath, process.platform)) return;
    performNativeFileDrag(event, resolvedPath, staticDir);
  });
}

registerMementoMediaScheme();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  app.on("before-quit", (event) => {
    if (updateController?.handleBeforeQuit(() => event.preventDefault())) return;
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
    registerMementoMediaProtocol({
      getAllowedOrigins: () => (config ? serverOrigins() : []),
      getCurrentWindowUrl: () => (win && !win.isDestroyed() ? win.webContents.getURL() : undefined),
    });

    if (process.platform === "win32") app.setAppUserModelId("com.ihasy.memento.desktop");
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
    installDockMenu(DESKTOP_NAV_ITEMS, navigateApp);
    installAppMenu({
      navItems: DESKTOP_NAV_ITEMS,
      switchServerLabel: SWITCH_SERVER_MENU_LABEL,
      navigateApp,
      openServerSwitch: openServerSwitchFromChrome,
      toggleButler: toggleButlerWindow,
      getWindow: () => win,
      onQuit: () => {
        quitting = true;
        app.quit();
      },
    });
    registerDesktopGlobalShortcuts({ toggleButler: toggleButlerWindow, captureSnapshot: captureDesktopSnapshotAndAttach });

    // Only start hidden if explicitly passed --hidden (e.g. silent auto-start at boot).
    await runDesktopStartupMode({
      hidden: process.argv.includes(HIDDEN_ARG),
      managedServerUrl: managedPolicy().serverUrl,
      hasSavedServerConfig: hasSavedCollectorConfig(),
      envServerUrl: process.env.MEMENTO_SERVER_URL,
      localServer,
      daemon,
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      saveConfig,
      createWindow,
      bootEmbeddedAndLoad,
    });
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
