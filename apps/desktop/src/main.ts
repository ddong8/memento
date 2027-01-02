import { app, BrowserWindow, crashReporter, globalShortcut, ipcMain, nativeTheme, net, powerMonitor, screen, shell, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { consumeInstall, expectInstall } from "./install-receipt";
import {
  applyStartupHardwareAccelerationPolicy,
  bindGpuProcessGoneRecovery,
  bindRendererRecovery,
  initOfflineCrashReporter,
  type RendererRecoveryController,
} from "./desktop-renderer-recovery";
import { join } from "node:path";

// Lock application display name across macOS menu bar, dock and notification center
app.name = "Memento";
app.setName("Memento");

// Hardware accelerated rendering & smooth composite layers (tiered auto-fallback after repeated
// GPU/renderer crashes on this version; expires after 7 days or app upgrade).
const startupGraphics = applyStartupHardwareAccelerationPolicy(app);
if (!startupGraphics.softwareFallback) {
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-zero-copy");
  app.commandLine.appendSwitch("disable-background-timer-throttling");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
}

// Local-only Crashpad minidumps (zero network upload, pruned to latest 5 files) for native crash forensics.
initOfflineCrashReporter(crashReporter, {
  crashDumpsDir: (() => {
    try {
      return app.getPath("crashDumps");
    } catch {
      return undefined;
    }
  })(),
});

import { DEFAULT_SERVER_URL, loadConfig, managedPolicy, readLocalApiInfo, saveConfig, type CollectorConfig } from "@memento/daemon";

/** The server this computer uses by default: the one the company's IT fixed (managed policy), else memento's. */
const defaultServerUrl = (): string => managedPolicy().serverUrl || DEFAULT_SERVER_URL;

import { createDaemonWatchdog, DaemonHost, type DaemonWatchdogController } from "./daemon-host";
import {
  bindExplicitSignOutMonitor,
  ColdStartHandoffCoordinator,
  createWebLoginAdopter,
  DebouncedRouteSaver,
  exchangeCollectorTokenForHandoff,
  handleDesktopPageNavigation,
  HANDOFF_TIMEOUT_MS,
  isLoginPageUrl,
  WebTokenCache,
} from "./desktop-auth";
import {
  ensureEmbeddedServerForSwitch,
  executeLocalServerMigration,
  registerAppMiscIpc,
  registerDaemonIpc,
  registerRecoveryIpc,
  registerServerAndLocalIpc,
  registerShellAuxIpc,
} from "./desktop-ipc-server";
import {
  copyFileForWeChat,
  copyTextForWeChat,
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
  DESKTOP_NAV_ITEMS,
  getOpenAtLoginSetting,
  installAppMenu,
  installDockMenu,
  isMacOpenedSilentlyAtLogin,
  registerDesktopGlobalShortcuts,
  setOpenAtLoginSetting,
  SWITCH_SERVER_MENU_LABEL,
} from "./desktop-menus";
import {
  bindWindowOpenHandler,
  bootEmbeddedServerAndLoad,
  buildBootingPageQuery,
  buildOfflinePageQuery,
  detachWindowToBootingPage,
  loadAppUrlWithRetry,
  loadBundledHtmlPage,
  navigateWindowToPath,
  performServerSwitch,
  performStandaloneRecoverySwitch,
  recoverDesktopServicesAfterFailedExit,
  runDesktopStartupMode,
  showOrRestoreWindow,
  shutdownDesktopServices,
  toggleButlerView,
  urlMatchesOrigin,
  type CreateWindowOptions,
} from "./desktop-navigation";
import {
  captureDesktopSnapshot,
  createDesktopAppUsageTracker,
  deliverPendingSnapshot,
  openMobileConnectFromTrayFlow,
  PendingSnapshotBuffer,
  pickDirectoryWithDialog,
  showDesktopNotification,
} from "./desktop-shell-actions";
import {
  applyWindowMaterialTo,
  bindMacTrafficLightResize,
  bindMergedTitleBarResize,
  bindOverlayDarkNavigationReset,
  bindWindowActivityThrottling,
  bindWindowBoundsPersistence,
  buildMainWindowBaseOptions,
  clampWindowBoundsToWorkAreas,
  clearWebCacheOnNewVersion,
  createAppActiveDispatchGate,
  findSavedCollectorConfigFile,
  getWindowTitleBarWidth,
  hasSavedCollectorConfig,
  hideWindowToTray,
  invalidateWindowSurface,
  nudgeWindowRepaint,
  popupContextMenuItems,
  RecentOriginTracker,
  resolveEmbeddedBundleDir,
  setupWindowRevealFallback,
  SHOW_WINDOW_FALLBACK_MS,
  showNativeMessageBox,
  spawnEmbeddedServerProcess,
  updateWindowTitleBarOverlay,
  type WindowBoundsPersistenceHandle,
} from "./desktop-window-chrome";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { disposeFrontmostAppWatcher } from "./frontmost-app";
import {
  buildContextMenuItems,
  classifyWillNavigate,
  isBundledStaticPage,
  isSameLocalOrigin,
  loadDesktopPrefs,
  normalizeDesktopSkin,
  normalizeDesktopTheme,
  normalizeOptionalDesktopSkin,
  probeDaemonAfterResume,
  resolveEffectiveDarkTheme,
  resolveWindowBackgroundColor,
  saveDesktopPrefs,
  type DesktopSkin,
  type DesktopThemePreference,
  type WindowBounds,
} from "./helpers";
import { guardLocalFileAccess } from "./local-file-guard";
import { LocalServer } from "./local-server";
import { fetchTextWithLimits } from "./media-and-notify";
import { MobileConnectManager } from "./mobile-connect";
import { DesktopNotificationController } from "./notification-controller";
import { DesktopQuitGuard, parseDaemonStatusTaskCount, type RunningTasksProbeResult } from "./quit-guard";
import { RemoteDesktopHostManager } from "./remote-desktop/host-manager";
import { ServerProfileStore } from "./server-profiles";
import { DesktopUpdateController, performMacUpdateInstall, runWithTimeout, type DownloadedUpdateInfo } from "./updater";

const UPDATE_CHECK_MS = 6 * 60 * 60_000;
const HIDDEN_ARG = "--hidden";
const MAC_DEVELOPER_ID_AUTHORITY = "Authority=Developer ID Application";
/** Installed by itself only when nothing runs and nobody is at the computer for this long. */
const IDLE_INSTALL_SECONDS = 300;

let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
/** A server switch is under way: the daemon watchdog and navigation external-opener keep hands off until done. */
let switchingServer = false;
let activeServerSwitch: Promise<void> | null = null;
let recoveringWindowOrigin = false;
const recentPreviousOrigins = new RecentOriginTracker(30_000);
let daemonWatchdog: DaemonWatchdogController | null = null;
let config: CollectorConfig;
let themeListenerInstalled = false;
let desktopThemePreference: DesktopThemePreference = "system";
let desktopSkinPreference: DesktopSkin = "aurora";
let overlayDark = false;
let pendingCacheClear: Promise<boolean> | null = null;
let savedWindowBounds: WindowBounds | undefined;
let savedLastAuthOrigin: string | undefined;
let updateController: DesktopUpdateController | null = null;
let rendererRecovery: RendererRecoveryController | null = null;
let disposeGpuRecovery: (() => void) | null = null;
let boundsPersistence: WindowBoundsPersistenceHandle | null = null;
let shuttingDownServices = false;
let embeddedActiveBeforeShutdown = false;
let suspendListenerInstalled = false;
const appActiveGate = createAppActiveDispatchGate();
/** An update downloaded and waiting: the tray offers to restart into it; installs on its own when idle. */
let pendingUpdate: { version: string; install: () => Promise<void> } | null = null;

const serverProfiles = new ServerProfileStore();
const authHandoff = new ColdStartHandoffCoordinator();
const pendingSnapshots = new PendingSnapshotBuffer();
const routeSaver = new DebouncedRouteSaver({
  getConfig: () => config,
  saveConfig,
  serverProfiles,
});
const daemon = new DaemonHost();
const embeddedBundleDir = resolveEmbeddedBundleDir(__dirname);
const localServer = new LocalServer(join(__dirname, "local-server"), undefined, process.platform, spawnEmbeddedServerProcess, embeddedBundleDir);
const mobileConnect = new MobileConnectManager(localServer.embedded.dataDir);
const staticDir = join(__dirname, "static");
const remoteDesktopHost = new RemoteDesktopHostManager({
  daemon,
  preloadPath: join(__dirname, "remote-host-preload.cjs"),
  staticDir,
  log: (line) => daemon.log(`[remote-desktop] ${line}`),
  isDarkTheme: () => isDarkWindowTheme(),
});
daemon.on("remote_desktop", (cmd: unknown) => {
  void remoteDesktopHost.handleDaemonCommand(cmd);
});
daemon.on("health", (healthy: boolean) => {
  if (healthy) void remoteDesktopHost.registerWithDaemon();
});
daemon.on("mode", (mode: string) => {
  if (mode === "external") void remoteDesktopHost.registerWithDaemon();
});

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
    dark: isDarkWindowTheme(),
    skin: desktopSkinPreference,
    windowWidth: getWindowTitleBarWidth(win, savedWindowBounds?.width),
  });
  await loadBundledHtmlPage(win, staticDir, "offline.html", query);
}

async function loadBootingPage(extraQuery: Record<string, string> = {}): Promise<void> {
  const query = buildBootingPageQuery({
    defaultUrl: defaultServerUrl(),
    locked: Boolean(managedPolicy().serverUrl),
    dark: isDarkWindowTheme(),
    skin: desktopSkinPreference,
    windowWidth: getWindowTitleBarWidth(win, savedWindowBounds?.width),
    extraQuery,
  });
  await loadBundledHtmlPage(win, staticDir, "booting.html", query);
}

async function detachWindowForSwitch(targetUrl: string, switchingToEmbedded: boolean): Promise<void> {
  await detachWindowToBootingPage(() => win, loadBootingPage, targetUrl, switchingToEmbedded);
}

function recoverWindowToCurrentServer(): void {
  if (recoveringWindowOrigin || switchingServer || quitting || !win || win.isDestroyed()) return;
  recoveringWindowOrigin = true;
  void loadApp()
    .catch(() => {})
    .finally(() => {
      recoveringWindowOrigin = false;
    });
}

async function switchToStandaloneFromRecovery(): Promise<{ ok: boolean; error?: string }> {
  return performStandaloneRecoverySwitch({
    managedServerUrl: managedPolicy().serverUrl,
    embeddedAvailable: localServer.embedded.isAvailable(),
    embeddedUrl: () => localServer.embedded.url(),
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    saveConfig,
    serverProfiles,
    recordPreviousOrigins: () => recentPreviousOrigins.record(serverOrigins()),
    detachWindowForSwitch,
    restartNotifications: () => {
      routeSaver.cancel();
      webTokenCache.clear();
      if (authHandoff.resetForServerSwitch(serverOrigin(), { clearPersistedAuth: !config?.token })) {
        savedLastAuthOrigin = authHandoff.getLastAuthOrigin();
        persistDesktopPrefs();
      }
      notificationController.restart();
    },
    daemon,
    refreshTray,
    getWindow: () => win,
    bootEmbeddedAndLoad,
    setSwitchingServer: (active) => {
      switchingServer = active;
    },
  });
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

const webTokenCache = new WebTokenCache({
  getWindow: () => win,
  getServerOrigin: () => serverOrigin(),
  isCurrentServerUrl,
  onTokenUpdated: () => notificationController.notifyAuthUpdated(),
});

/** The web session's JWT (cached in main process; foreground IPC calls may read renderer when uncached). */
async function webToken(): Promise<string | null> {
  return webTokenCache.get({ allowRendererRead: true });
}

/** Zero-wakeup cached JWT getter for background pollers (SSE notifications, app usage sync). */
async function cachedWebToken(): Promise<string | null> {
  return webTokenCache.get({ allowRendererRead: false });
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

function syncPersistedAuthOrigin(next: string | undefined): void {
  if (savedLastAuthOrigin === next) return;
  savedLastAuthOrigin = next;
  persistDesktopPrefs();
}

async function onPageNavigation(source: "in-page" | "finish-load", navigatedUrl?: string): Promise<void> {
  await handleDesktopPageNavigation({
    source,
    navigatedUrl,
    getWindow: () => win,
    isSwitchingServer: () => switchingServer,
    isCurrentServerUrl,
    getServerOrigin: serverOrigin,
    daemonMode: daemon.mode,
    webTokenCache,
    authHandoff,
    adoptWebLogin: () => adoptWebLogin(),
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    saveConfig,
    serverProfiles,
    routeSaver,
    handoffUrl,
    loadUrl: async (url) => {
      if (win && !win.isDestroyed()) {
        await win.loadURL(url);
      }
    },
    onAuthOriginChanged: syncPersistedAuthOrigin,
  });
  const pending = pendingSnapshots.peek();
  if (pending && win && !win.isDestroyed()) {
    const curUrl = navigatedUrl || win.webContents.getURL();
    if (isCurrentServerUrl(curUrl) && curUrl.includes("/ask")) {
      void deliverPendingSnapshot({
        snapshotId: pending.id,
        getWindow: () => win,
        pendingSnapshots,
      });
    }
  }
}

async function loadApp(target?: string): Promise<void> {
  if (pendingCacheClear) {
    const waiting = pendingCacheClear;
    pendingCacheClear = null;
    await waiting.catch(() => {});
  }
  const origin = serverOrigin();
  await loadAppUrlWithRetry({
    getWindow: () => win,
    target,
    lastRoute: config.lastRoute,
    hasToken: Boolean(config.token),
    serverOrigin,
    handoffUrl,
    skipHandoff: authHandoff.canSkipHandoff(origin) || authHandoff.isExplicitlySignedOut(origin),
    onDirectLoad: (route) => authHandoff.noteDirectLoad(origin, route),
    isCurrentServerUrl,
    loadOfflinePage,
  });
}

const desktopPrefsPath = (): string => join(app.getPath("userData"), "desktop-prefs.json");
const isGlassEnabled = (): boolean => config?.glassEnabled !== false;
const isDarkWindowTheme = (): boolean => resolveEffectiveDarkTheme(desktopThemePreference, nativeTheme.shouldUseDarkColors);
const solidWindowBg = (): string => resolveWindowBackgroundColor(isDarkWindowTheme(), desktopSkinPreference);

function persistDesktopPrefs(): void {
  try {
    saveDesktopPrefs(desktopPrefsPath(), {
      themeSource: desktopThemePreference,
      desktopSkin: desktopSkinPreference,
      ...(savedWindowBounds ? { windowBounds: savedWindowBounds } : {}),
      ...(savedLastAuthOrigin ? { lastAuthOrigin: savedLastAuthOrigin } : {}),
    });
  } catch (err) {
    logDesktopDiagIfUnexpected("main.save_desktop_prefs", err);
  }
}

function showAppMessageBox(
  options: Electron.MessageBoxOptions,
  parentWindow?: BrowserWindow | null,
): Promise<Electron.MessageBoxReturnValue> {
  return showNativeMessageBox(options, parentWindow, win);
}

function applyWindowMaterial(target?: BrowserWindow): void {
  applyWindowMaterialTo(target ?? win, {
    backgroundColor: solidWindowBg(),
    dark: isDarkWindowTheme(),
    skin: desktopSkinPreference,
    glassEnabled: isGlassEnabled(),
    hardwareAccelerationDisabled: startupGraphics.softwareFallback,
  });
}

function syncStaticPageAppearance(): void {
  if (!win || win.isDestroyed()) return;
  const curUrl = win.webContents.getURL();
  if (!isBundledStaticPage(curUrl, staticDir)) return;
  const theme = isDarkWindowTheme() ? "dark" : "light";
  const skin = desktopSkinPreference;
  void win.webContents
    .executeJavaScript(
      `document.documentElement.dataset.theme=${JSON.stringify(theme)};document.documentElement.dataset.skin=${JSON.stringify(skin)};true;`,
    )
    .catch(() => {});
}

function updateTitleBarOverlay(): void {
  updateWindowTitleBarOverlay(win, isDarkWindowTheme(), {
    skin: desktopSkinPreference,
    forceLightSymbols: overlayDark,
  });
}

function setOverlayDark(active: boolean): boolean {
  const next = active === true;
  if (next === overlayDark) return overlayDark;
  overlayDark = next;
  updateTitleBarOverlay();
  return overlayDark;
}

function createWindow(show: boolean, opts: CreateWindowOptions = {}): void {
  let restoredBounds: WindowBounds | undefined;
  if (savedWindowBounds) {
    try {
      const workAreas = screen.getAllDisplays().map((d) => d.workArea);
      const primaryWorkArea = screen.getPrimaryDisplay()?.workArea;
      restoredBounds = clampWindowBoundsToWorkAreas(savedWindowBounds, workAreas, primaryWorkArea);
    } catch {
      restoredBounds = savedWindowBounds;
    }
  }
  const created = new BrowserWindow({
    ...buildMainWindowBaseOptions({
      staticDir,
      baseDir: __dirname,
      backgroundColor: solidWindowBg(),
      dark: isDarkWindowTheme(),
      skin: desktopSkinPreference,
      glassEnabled: isGlassEnabled(),
      hardwareAccelerationDisabled: startupGraphics.softwareFallback,
      bounds: restoredBounds,
    }),
    // Always construct hidden and reveal on ready-to-show (+ safety fallback) to eliminate white/dark flash.
    show: false,
  });
  win = created;

  if (show) {
    const reveal = setupWindowRevealFallback(created, SHOW_WINDOW_FALLBACK_MS);
    created.once("ready-to-show", reveal);
  }

  const cacheReady = clearWebCacheOnNewVersion(created);
  pendingCacheClear = cacheReady;

  if (!themeListenerInstalled) {
    themeListenerInstalled = true;
    nativeTheme.on("updated", () => {
      updateTitleBarOverlay();
      applyWindowMaterial();
      syncStaticPageAppearance();
    });
  }

  bindMergedTitleBarResize(win, updateTitleBarOverlay);
  bindMacTrafficLightResize(win);
  bindOverlayDarkNavigationReset(win, () => setOverlayDark(false));
  bindWindowActivityThrottling(win);
  boundsPersistence?.dispose();
  const boundsHandle = bindWindowBoundsPersistence(win, (bounds) => {
    savedWindowBounds = bounds;
    persistDesktopPrefs();
  });
  boundsPersistence = boundsHandle;
  appActiveGate.reset();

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
  bindExplicitSignOutMonitor(created.webContents.session, {
    isAllowedLogoutUrl: (url) => Boolean(config) && serverOrigins().some((origin) => urlMatchesOrigin(url, origin)),
    onExplicitSignOut: () => {
      webTokenCache.invalidate();
      if (config && authHandoff.markExplicitSignOut(serverOrigin())) {
        syncPersistedAuthOrigin(authHandoff.getLastAuthOrigin());
      }
    },
  });

  win.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) void onPageNavigation("in-page", url);
  });
  win.webContents.on("did-finish-load", () => void onPageNavigation("finish-load"));

  rendererRecovery?.dispose();
  const recovery = bindRendererRecovery(created, {
    isQuitting: () => quitting,
    isSwitchingServer: () => switchingServer,
    isCurrentServerUrl,
    recoverWindowToCurrentServer,
    loadOfflinePage,
    getUserDataDir: () => app.getPath("userData"),
    getAppVersion: () => app.getVersion(),
    powerMonitor,
    screen,
    invalidateWindow: invalidateWindowSurface,
    nudgeWindowRepaint: process.platform === "darwin" ? nudgeWindowRepaint : undefined,
    onDiagnostic: (line) => daemon.log(line),
  });
  rendererRecovery = recovery;
  created.webContents.on("render-process-gone", () => {
    if (win === created) notificationController.setRendererSseActive(false);
  });
  created.webContents.on("did-fail-load", (_e, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame && win === created) notificationController.setRendererSseActive(false);
  });
  created.webContents.on("did-navigate", (_e, url) => {
    if (win === created && (!isCurrentServerUrl(url) || isLoginPageUrl(url))) {
      notificationController.setRendererSseActive(false);
    }
  });
  created.once("closed", () => {
    if (win === created) {
      notificationController.setRendererSseActive(false);
      win = undefined;
      overlayDark = false;
    }
    if (rendererRecovery === recovery) rendererRecovery = null;
    if (boundsPersistence === boundsHandle) boundsPersistence = null;
  });

  win.on("close", (event) => {
    boundsPersistence?.flush();
    void routeSaver.flush();
    // Closing the window keeps Memento in the tray; quit from the tray menu.
    if (!quitting) {
      event.preventDefault();
      hideWindowToTray(win);
    }
  });

  win.on("blur", () => {
    appActiveGate.noteBlurred();
  });

  win.on("hide", () => {
    appActiveGate.noteBlurred();
  });

  win.on("minimize", () => {
    appActiveGate.noteBlurred();
    // macOS: 点击黄色最小化按钮时直接隐藏至托盘菜单栏，符合“Mac 客户端要支持最小化到托盘”的铁律
    if (process.platform === "darwin") {
      hideWindowToTray(win);
    }
  });

  win.on("focus", () => {
    if (switchingServer || !win || win.isDestroyed()) return;
    if (notificationController.getState().authPaused || !webTokenCache.getCached()) {
      void webTokenCache.refreshFromWindow();
    }
    notificationController.onWindowFocus();
    if (!appActiveGate.consumeFocusShouldDispatch()) return;
    if (!isCurrentServerUrl(win.webContents.getURL())) return;
    // 仅在系统休眠/解锁或长时间失焦（>=30s）后切回窗口时派发 memento_app_active，避免短时间 Alt/Cmd-Tab 引发 SSE 重连风暴
    win.webContents.executeJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;").catch(() => {});
  });

  if (opts.deferLoad) {
    if (opts.showBootingPage) {
      // booting.html is a local static file:// page; load it immediately so SHOW_WINDOW_FALLBACK_MS
      // never reveals an unpainted window while clearWebCacheOnNewVersion runs in the background.
      void loadBootingPage();
    }
  } else {
    void cacheReady.finally(() => {
      if (win === created && !created.isDestroyed()) void loadApp(opts.initialTarget);
    });
  }
}

async function navigateApp(path?: string): Promise<void> {
  await navigateWindowToPath({
    path,
    lastRoute: config.lastRoute,
    getWindow: () => win,
    createWindow: (show, winOpts) => createWindow(show, winOpts),
    isCurrentServerUrl,
    loadApp,
  });
}

function showWindow(path?: string): void {
  showOrRestoreWindow({
    path,
    getWindow: () => win,
    createWindow: (show, winOpts) => createWindow(show, winOpts),
    navigateApp,
    isSwitchingServer: () => switchingServer,
    isCurrentServerUrl,
    recoverWindowToCurrentServer,
  });
}

function toggleButlerWindow(): void {
  toggleButlerView({
    getWindow: () => win,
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
  getAuthToken: () => cachedWebToken(),
  isWindowActive: () => Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused()),
  isQuitting: () => quitting,
  showNotification: (title, body, targetUrl) => showNotification(title, body, targetUrl),
  onAuthRejected: () => webTokenCache.invalidate(),
});

const appUsage = createDesktopAppUsageTracker({
  getWebToken: cachedWebToken,
  getConfig: () => config,
  getServerOrigin: serverOrigin,
});

function startActiveAppTracker(): void {
  if (appUsage.running) return;
  appUsage.start();
  if (!suspendListenerInstalled) {
    suspendListenerInstalled = true;
    try {
      powerMonitor.on("suspend", () => void appUsage.sync(true));
    } catch (err) {
      suspendListenerInstalled = false;
      logDesktopDiagIfUnexpected("main.power_monitor_suspend", err);
    }
  }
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
    navigateToAsk: () => navigateApp("/ask"),
    pendingSnapshots,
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
  embeddedActiveBeforeShutdown = localServer.embedded.isActive();
  await remoteDesktopHost.dispose().catch(() => {
    /* best-effort remote desktop teardown during shutdown */
  });
  await shutdownDesktopServices({
    flushPendingRoute: () => routeSaver.flush(),
    stopAppUsage: () => appUsage.stop(),
    syncAppUsage: () => appUsage.sync(true),
    stopNotifications: () => notificationController.stop(),
    disposeFrontmostWatcher: () => disposeFrontmostAppWatcher(),
    stopMobileConnect: () => mobileConnect.stop(),
    daemonMode: daemon.mode,
    stopDaemon: () => daemon.stop(),
    isEmbeddedActive: () => localServer.embedded.isActive(),
    stopEmbedded: () => localServer.embedded.stop(),
  });
}

async function recoverBackgroundServicesAfterFailedExit(): Promise<void> {
  if (!shuttingDownServices) return;
  const wasEmbeddedActive = embeddedActiveBeforeShutdown;
  shuttingDownServices = false;
  embeddedActiveBeforeShutdown = false;
  quitGuard.reset();
  await recoverDesktopServicesAfterFailedExit({
    wasEmbeddedActive,
    isEmbeddedAvailable: () => localServer.embedded.isAvailable(),
    startEmbedded: () => localServer.embedded.start((line) => daemon.log(`[embedded] ${line}`)),
    startMobileConnect: (url) => mobileConnect.startIfEnabled(url),
    startNotifications: () => notificationController.start(),
    startAppUsage: () => startActiveAppTracker(),
    hasToken: Boolean(config?.token),
    ensureDaemon: () => daemon.ensure(config.serverUrl),
    refreshTray,
  });
}

async function checkForUpdates(manual: boolean): Promise<void> {
  if (updateController) await updateController.checkForUpdates(manual);
}

async function installMacUpdate(info: DownloadedUpdateInfo, opts?: { relaunch?: boolean }): Promise<boolean> {
  return performMacUpdateInstall(info, {
    homeDir: app.getPath("home"),
    tempDir: app.getPath("temp"),
    execPath: process.execPath,
    pid: process.pid,
    developerIdAuthority: MAC_DEVELOPER_ID_AUTHORITY,
    relaunch: opts?.relaunch,
    prepareForExit: shutdownBackgroundServices,
    quitAndInstallFallback: () => autoUpdater.quitAndInstall(),
    exitProcess: (code) => app.exit(code),
  });
}

/** Agent tasks running on this device now (0 when the daemon can't be asked and no active tasks were reported). */
async function runningAgentTasks(): Promise<number> {
  return daemon.activeTaskCount();
}

/** Strict daemon `/status` probe for quit-time protection (never silently treats failures as 0). */
async function queryRunningAgentTasksForQuit(timeoutMs: number): Promise<RunningTasksProbeResult> {
  try {
    const status = await daemon.call("GET", "/status", timeoutMs);
    return parseDaemonStatusTaskCount(status);
  } catch (err) {
    return {
      status: "unknown",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

const quitGuard = new DesktopQuitGuard({
  isQuitting: () => quitting,
  isSwitchingServer: () => switchingServer,
  isDaemonActive: () => daemon.mode === "running" || daemon.mode === "starting",
  queryRunningAgentTasks: (timeoutMs) => queryRunningAgentTasksForQuit(timeoutMs),
  showMessageBox: (opts) => showAppMessageBox(opts),
  proceedQuit: () => {
    quitting = true;
    app.quit();
  },
  onDiagnostic: (line) => daemon.log(line),
});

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
    unmarkQuitting: () => {
      quitting = false;
    },
    requestQuit: () => {
      app.quit();
    },
    prepareForExit: shutdownBackgroundServices,
    recoverAfterFailedExit: recoverBackgroundServicesAfterFailedExit,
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
  await performServerSwitch({
    cleanUrl,
    resetAuth,
    getConfig: () => config,
    saveConfig,
    serverProfiles,
    recordPreviousOrigins: () => recentPreviousOrigins.record(serverOrigins()),
    embeddedUrl: () => localServer.embedded.url(),
    detachWindowForSwitch,
    ensureEmbeddedForSwitch: (url, switchingToEmbedded) =>
      ensureEmbeddedServerForSwitch({
        cleanUrl: url,
        switchingToEmbedded,
        localServer,
        mobileConnect,
        daemon,
        getWindow: () => win,
      }),
    restartNotifications: () => {
      routeSaver.cancel();
      webTokenCache.clear();
      if (authHandoff.resetForServerSwitch(serverOrigin(), { clearPersistedAuth: !config?.token })) {
        savedLastAuthOrigin = authHandoff.getLastAuthOrigin();
        persistDesktopPrefs();
      }
      notificationController.restart();
    },
    daemon,
    refreshTray,
    getWindow: () => win,
    loadApp,
  });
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
    await webTokenCache.refreshFromWindow();
    await adoptWebLogin(typeof collectorToken === "string" ? collectorToken : undefined);
    if (authHandoff.markAuthenticated(serverOrigin(), { explicitSignIn: true })) {
      syncPersistedAuthOrigin(authHandoff.getLastAuthOrigin());
    }
    notificationController.notifyAuthUpdated();
    return { ok: true };
  });
  handle("dialog:pick-directory", (e, rawDefaultPath: unknown) => pickDirectoryWithDialog(e, win, rawDefaultPath));
  // The page's light/dark & skin choice for what the system draws: the title bar (Windows), scroll bars, menus, dialogs
  handle("app:set-theme", async (e, rawTheme: unknown, rawSkin?: unknown) => {
    const themeInput =
      rawTheme && typeof rawTheme === "object" && !Array.isArray(rawTheme)
        ? (rawTheme as { theme?: unknown }).theme
        : rawTheme;
    const explicitSkinInput =
      rawSkin !== undefined
        ? rawSkin
        : rawTheme && typeof rawTheme === "object" && !Array.isArray(rawTheme)
          ? (rawTheme as { skin?: unknown }).skin
          : undefined;
    const nextTheme = normalizeDesktopTheme(themeInput);
    let nextSkin = normalizeOptionalDesktopSkin(explicitSkinInput);
    if (!nextSkin && !e.sender.isDestroyed()) {
      try {
        const storedSkin = await e.sender.executeJavaScript(
          '(() => { try { return localStorage.getItem("dr_skin"); } catch { return null; } })()',
        );
        nextSkin = normalizeOptionalDesktopSkin(storedSkin);
      } catch (err) {
        logDesktopDiagIfUnexpected("main.read_renderer_skin", err);
      }
    }
    const themeChanged = nextTheme !== desktopThemePreference || nativeTheme.themeSource !== nextTheme;
    const skinChanged = nextSkin !== undefined && nextSkin !== desktopSkinPreference;
    if (!themeChanged && !skinChanged) {
      return nativeTheme.themeSource;
    }
    desktopThemePreference = nextTheme;
    nativeTheme.themeSource = nextTheme;
    if (nextSkin !== undefined) {
      desktopSkinPreference = nextSkin;
    }
    persistDesktopPrefs();
    updateTitleBarOverlay();
    applyWindowMaterial();
    return nativeTheme.themeSource;
  });
  handle("app:set-skin", (_e, rawSkin: unknown) => {
    const nextSkin = normalizeDesktopSkin(rawSkin);
    if (nextSkin === desktopSkinPreference) {
      return desktopSkinPreference;
    }
    desktopSkinPreference = nextSkin;
    persistDesktopPrefs();
    updateTitleBarOverlay();
    applyWindowMaterial();
    return desktopSkinPreference;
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
    setOverlayDark,
    checkForUpdates,
    captureSnapshot: captureDesktopSnapshotAndAttach,
    consumePendingSnapshot: () => pendingSnapshots.consume(),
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
    const progress = (line: string) => {
      if (!e.sender.isDestroyed()) e.sender.send("local-server:progress", line);
    };
    const parent = BrowserWindow.fromWebContents(e.sender) ?? win;
    return executeLocalServerMigration(raw, {
      localServer,
      getConfig: () => config,
      getWebToken: webToken,
      serverProfiles,
      onProgress: progress,
      managedServerUrl: managedPolicy().serverUrl,
      confirmMigration: (ask) => showAppMessageBox(ask, parent),
    });
  });

  handle("shell:open-external", (_e, url: unknown) => {
    if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:"))) {
      return shell.openExternal(url);
    }
  });
  registerShellAuxIpc(handle);
  handle("fs:read-file", async (_e, filePath: unknown) => {
    const guarded = guardLocalFileAccess(filePath, { requireFile: true });
    if (!guarded.ok) return { error: guarded.error };
    try {
      return await readLocalPreviewFile(guarded.realPath);
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  handle("net:fetch-text", async (_e, targetUrl: unknown) =>
    typeof targetUrl === "string"
      ? fetchTextWithLimits(targetUrl, (url, init) => net.fetch(url, init), { trustedOrigins: serverOrigins() })
      : { error: "Invalid URL" },
  );

  handle("share:copy-file-for-wechat", async (_e, rawOpts: unknown) =>
    copyFileForWeChat(rawOpts, { authToken: (await webToken()) || undefined, trustedOrigins: serverOrigins() }),
  );
  handle("share:open-system-menu", async (_e, rawOpts: unknown) =>
    openSystemShareFileMenu(rawOpts, { authToken: (await webToken()) || undefined, trustedOrigins: serverOrigins(), win }),
  );
  handle("share:copy-text-for-wechat", (_e, rawOpts: unknown) => copyTextForWeChat(rawOpts));
  handle("share:open-system-link", (_e, rawOpts: unknown) => openSystemShareLinkMenu(rawOpts, win));

  // Renderer SSE handoff: while the renderer window owns an active /api/events/stream connection,
  // main pauses its duplicate SSE stream and displays forwarded notifications with identical dedup/focus logic.
  ipcMain.removeAllListeners("desktop:sse-state");
  ipcMain.on("desktop:sse-state", (event, rawConnected: unknown) => {
    if (!fromApp(event)) return;
    const senderAlive = Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
    notificationController.setRendererSseActive(senderAlive && rawConnected === true);
  });
  ipcMain.removeAllListeners("desktop:forward-notification");
  ipcMain.on("desktop:forward-notification", (event, rawPayload: unknown) => {
    if (!fromApp(event)) return;
    notificationController.handleForwardedNotification(rawPayload);
  });

  // Native OS file drag-out so users can drag attachments straight into WeChat Desktop chat windows
  ipcMain.removeAllListeners("share:start-drag");
  ipcMain.on("share:start-drag", (event, rawPath: unknown) => {
    if (!fromApp(event)) return;
    performNativeFileDrag(event, rawPath, staticDir);
  });
}

registerMementoMediaScheme();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  disposeGpuRecovery = bindGpuProcessGoneRecovery(app, {
    isQuitting: () => quitting,
    isSwitchingServer: () => switchingServer,
    getWindow: () => win,
    getRecoveryController: () => rendererRecovery,
    invalidateWindow: invalidateWindowSurface,
    onDiagnostic: (line) => daemon.log(line),
  });
  app.on("second-instance", () => showWindow());
  app.on("before-quit", (event) => {
    boundsPersistence?.flush();
    void routeSaver.flush();
    if (updateController?.handleBeforeQuit(() => event.preventDefault())) return;
    if (quitGuard.handleBeforeQuit(() => event.preventDefault())) return;
    quitting = true;
  });
  app.on("will-quit", (event) => {
    try {
      globalShortcut.unregisterAll();
    } catch (err) {
      logDesktopDiagIfUnexpected("main.unregister_shortcuts", err);
    }
    if (daemonWatchdog) {
      daemonWatchdog.stop();
      daemonWatchdog = null;
    }
    rendererRecovery?.dispose();
    rendererRecovery = null;
    disposeGpuRecovery?.();
    disposeGpuRecovery = null;
    notificationController.stop();
    updateController?.dispose();
    disposeFrontmostAppWatcher();
    appUsage.stop();
    void remoteDesktopHost.dispose().catch(() => {
      /* best-effort remote desktop teardown during quit */
    });
    const needDaemonStop = daemon.mode === "running" || daemon.mode === "starting";
    const needEmbeddedStop = localServer.embedded.isActive();
    const needRouteFlush = routeSaver.hasPendingOrFlushing();
    const needAppUsageSync = appUsage.hasPendingSync();
    if (!shuttingDownServices && (needDaemonStop || needEmbeddedStop || needRouteFlush || needAppUsageSync)) {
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
    // Restore persisted theme, skin & window bounds BEFORE creating BrowserWindow so initial geometry/background match with zero flash.
    const savedPrefs = loadDesktopPrefs(desktopPrefsPath());
    desktopThemePreference = savedPrefs.themeSource;
    desktopSkinPreference = normalizeDesktopSkin(savedPrefs.desktopSkin);
    savedWindowBounds = savedPrefs.windowBounds;
    savedLastAuthOrigin = savedPrefs.lastAuthOrigin;
    if (savedLastAuthOrigin) {
      authHandoff.markAuthenticated(savedLastAuthOrigin);
    }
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
        app.quit();
      },
    });
    registerDesktopGlobalShortcuts({ toggleButler: toggleButlerWindow, captureSnapshot: captureDesktopSnapshotAndAttach });

    // Start hidden if passed --hidden (Windows/manual) or opened automatically as a macOS Login Item.
    await runDesktopStartupMode({
      hidden: process.argv.includes(HIDDEN_ARG) || isMacOpenedSilentlyAtLogin(),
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
      onDaemonReady: refreshTray,
    });
    refreshTray();
    setupUpdater();
    notificationController.start();
    void startActiveAppTracker();
    const onSystemWake = () => {
      if (quitting) return;
      appActiveGate.noteSystemWake();
      if (!switchingServer && win && !win.isDestroyed() && win.isVisible() && win.isFocused()) {
        if (appActiveGate.consumeFocusShouldDispatch() && isCurrentServerUrl(win.webContents.getURL())) {
          win.webContents.executeJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;").catch(() => {});
        }
      }
    };
    try {
      powerMonitor.on("resume", () => {
        if (quitting) return;
        onSystemWake();
        void probeDaemonAfterResume(readLocalApiInfo);
      });
      powerMonitor.on("unlock-screen", onSystemWake);
    } catch (err) {
      logDesktopDiagIfUnexpected("main.power_monitor_resume", err);
    }
    // Signed in means a daemon runs against this server. A switch between 单机模式 and the server could leave
    // none (killed old daemon's pid file, a start that saw it still alive) or one still on the old server.
    daemonWatchdog = createDaemonWatchdog({
      daemon,
      shouldRun: () => !quitting && !switchingServer && Boolean(config?.token),
      getServerUrl: () => config.serverUrl,
      ensureDaemon: () => daemon.ensure(config.serverUrl),
    });
    daemonWatchdog.start();
  });
}
