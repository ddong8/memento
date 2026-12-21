import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const chromeMocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  ipcInvoke: vi.fn(async () => ({ ok: true })),
  ipcOn: vi.fn(),
  ipcSend: vi.fn(),
  ipcRemoveListener: vi.fn(),
  menuTemplates: [] as Array<Electron.MenuItemConstructorOptions[]>,
  setApplicationMenu: vi.fn(),
  getLoginItemSettings: vi.fn(() => ({ openAtLogin: true, wasOpenedAtLogin: false })),
  setLoginItemSettings: vi.fn(),
  utilityProcessFork: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.0.219",
    isPackaged: false,
    getPath: () => tmpdir(),
    setAboutPanelOptions: vi.fn(),
    getLoginItemSettings: chromeMocks.getLoginItemSettings,
    setLoginItemSettings: chromeMocks.setLoginItemSettings,
    dock: { setMenu: vi.fn() },
  },
  BrowserWindow: class {},
  contextBridge: { exposeInMainWorld: chromeMocks.exposeInMainWorld },
  dialog: { showMessageBox: chromeMocks.showMessageBox },
  globalShortcut: { isRegistered: () => false, register: vi.fn() },
  ipcRenderer: {
    invoke: chromeMocks.ipcInvoke,
    on: chromeMocks.ipcOn,
    send: chromeMocks.ipcSend,
    removeListener: chromeMocks.ipcRemoveListener,
  },
  Menu: {
    buildFromTemplate: (tpl: Electron.MenuItemConstructorOptions[]) => {
      chromeMocks.menuTemplates.push(tpl);
      return { items: tpl };
    },
    setApplicationMenu: chromeMocks.setApplicationMenu,
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, resize: () => ({}), setTemplateImage: vi.fn() }),
    createEmpty: () => ({ isEmpty: () => true }),
  },
  Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0 },
  utilityProcess: { fork: chromeMocks.utilityProcessFork },
  desktopCapturer: { getSources: vi.fn(async () => []) },
}));

import {
  buildTrayContextMenu,
  DESKTOP_NAV_ITEMS,
  installAppMenu,
  isMacOpenedSilentlyAtLogin,
  setOpenAtLoginSetting,
  SWITCH_SERVER_MENU_LABEL,
} from "../src/desktop-menus";
import { openMobileConnectFromTrayFlow } from "../src/desktop-shell-actions";
import {
  applyWindowMaterialTo,
  bindWindowBoundsPersistence,
  buildMainWindowBaseOptions,
  clampWindowBoundsToWorkAreas,
  forceKillPid,
  hideWindowToTray,
  setupWindowRevealFallback,
  SHOW_WINDOW_FALLBACK_MS,
  showNativeMessageBox,
  spawnEmbeddedServerProcess,
} from "../src/desktop-window-chrome";
import { buildContextMenuItems, loadDesktopPrefs, resolveWindowBackgroundColor, saveDesktopPrefs } from "../src/helpers";

const root = join(__dirname, "..");

function flattenMenuLabels(items: Electron.MenuItemConstructorOptions[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.label) out.push(item.label);
    if (Array.isArray(item.submenu)) {
      out.push(...flattenMenuLabels(item.submenu));
    }
  }
  return out;
}

function flattenMenuRoles(items: Electron.MenuItemConstructorOptions[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.role) out.push(item.role);
    if (Array.isArray(item.submenu)) {
      out.push(...flattenMenuRoles(item.submenu));
    }
  }
  return out;
}

describe("desktop native shell UI polish contracts", () => {
  it("booting.html and offline.html static assets use vertical safe scroll, zero blur orbs, accessible dark accent, and 10px buttons", () => {
    for (const file of ["static/booting.html", "static/offline.html"]) {
      const html = readFileSync(join(root, file), "utf8");
      const bodyMatch = html.match(/body\s*\{([^}]*)\}/);
      expect(bodyMatch?.[1]).toBeTruthy();
      expect(bodyMatch?.[1]).not.toContain("overflow: hidden;");
      expect(bodyMatch?.[1]).toContain("overflow-y: auto;");
      expect(bodyMatch?.[1]).toContain("min-height: 100vh;");
      expect(bodyMatch?.[1]).toContain("padding: 20px;");
      expect(html).not.toContain("filter: blur(95px)");
      expect(html).not.toContain('class="ambient"');
      expect(html).toContain("max-height: 140px;");
      expect(html).toContain("--accent: #a78bfa;");
      expect(html).toContain("border-radius: 10px;");
      expect(html).toContain("HarmonyOS Sans SC");
      expect(html).toContain("MiSans");
      expect(html).toContain("Source Han Sans SC");
      expect(html).toContain("memento:open-server-switch");
    }

    const bootingHtml = readFileSync(join(root, "static/booting.html"), "utf8");
    expect(bootingHtml).toContain('id="error-icon"');
    expect(bootingHtml).not.toContain(".spinner.stopped");
    expect(bootingHtml).toContain("bootUseCloud(nextUrl)");
    expect(bootingHtml).toContain("正在重试…");
    expect(bootingHtml).toContain("切换服务器");

    const offlineHtml = readFileSync(join(root, "static/offline.html"), "utf8");
    expect(offlineHtml).toContain("正在重连…");
  });

  it("enforces solid window backdrops, 1200ms ready-to-show reveal fallback, theme persistence, and aligned native menu labels", async () => {
    expect(SHOW_WINDOW_FALLBACK_MS).toBe(1_200);
    expect(SWITCH_SERVER_MENU_LABEL).toBe("切换运行模式 / 服务器…");

    // 1) Base window options always use solid theme-matched background (never transparent "#00000000") & sandboxed preload
    const darkBg = resolveWindowBackgroundColor(true);
    const lightBg = resolveWindowBackgroundColor(false);
    for (const bg of [darkBg, lightBg]) {
      const opts = buildMainWindowBaseOptions({
        staticDir: join(root, "static"),
        baseDir: join(root, "dist"),
        backgroundColor: bg,
        dark: bg === darkBg,
        glassEnabled: true,
      });
      expect(opts.backgroundColor).toBe(bg);
      expect(opts.backgroundColor).not.toBe("#00000000");
      expect(opts.webPreferences?.contextIsolation).toBe(true);
      expect(opts.webPreferences?.sandbox).toBe(true);
      expect(opts.webPreferences?.nodeIntegration).toBe(false);
    }

    // 2) applyWindowMaterialTo applies solid theme backgroundColor without transparent black flash
    const setBgSpy = vi.fn();
    const setVibSpy = vi.fn();
    const fakeWinForMaterial = {
      isDestroyed: () => false,
      setBackgroundColor: setBgSpy,
      setVibrancy: setVibSpy,
      setBackgroundMaterial: vi.fn(),
    } as unknown as Electron.BrowserWindow;
    applyWindowMaterialTo(fakeWinForMaterial, { backgroundColor: darkBg, glassEnabled: true });
    expect(setBgSpy).toHaveBeenCalledWith(darkBg);
    expect(setBgSpy).not.toHaveBeenCalledWith("#00000000");

    // 3) setupWindowRevealFallback reveals window via timer if ready-to-show stalls, and stays idempotent
    vi.useFakeTimers();
    try {
      const emitter = new EventEmitter();
      let visible = false;
      const showSpy = vi.fn(() => {
        visible = true;
        emitter.emit("show");
      });
      const fakeWin = Object.assign(emitter, {
        isDestroyed: () => false,
        isVisible: () => visible,
        show: showSpy,
      }) as unknown as Electron.BrowserWindow;

      const reveal = setupWindowRevealFallback(fakeWin, SHOW_WINDOW_FALLBACK_MS);
      await vi.advanceTimersByTimeAsync(SHOW_WINDOW_FALLBACK_MS + 10);
      expect(showSpy).toHaveBeenCalledTimes(1);
      reveal();
      expect(showSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // 4) Theme preference persistence round-trips cleanly
    const dir = mkdtempSync(join(tmpdir(), "memento-prefs-"));
    try {
      const prefsFile = join(dir, "desktop-prefs.json");
      saveDesktopPrefs(prefsFile, { themeSource: "dark" });
      expect(loadDesktopPrefs(prefsFile)).toEqual({ themeSource: "dark" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 5) App & tray menus align Chinese labels and avoid duplicate forceReload role
    chromeMocks.menuTemplates.length = 0;
    installAppMenu({
      navItems: DESKTOP_NAV_ITEMS,
      switchServerLabel: SWITCH_SERVER_MENU_LABEL,
      navigateApp: async () => {},
      openServerSwitch: () => {},
      toggleButler: () => {},
      getWindow: () => undefined,
      onQuit: () => {},
    });
    buildTrayContextMenu({
      navItems: DESKTOP_NAV_ITEMS,
      daemonMode: "running",
      onLocal: true,
      embeddedAvailable: true,
      managedLocked: false,
      openAtLogin: false,
      packaged: true,
      pendingUpdate: null,
      butlerItem: { label: "呼出 / 隐藏 AI 执事", click: () => {} },
      snapshotItem: { label: "抓取当前窗口到对话（Snapshot）", click: () => {} },
      mobileConnectItem: { label: "连接手机 App（扫码直连 / 远程）…", click: () => {} },
      switchServerItem: { label: SWITCH_SERVER_MENU_LABEL, click: () => {} },
      showWindow: () => {},
      navigateApp: async () => {},
      syncProfile: () => {},
      switchToStandalone: () => {},
      setOpenAtLogin: () => {},
      checkForUpdates: () => {},
      onQuit: () => {},
    });

    const allLabels = chromeMocks.menuTemplates.flatMap(flattenMenuLabels);
    const allRoles = chromeMocks.menuTemplates.flatMap(flattenMenuRoles);
    expect(allRoles).not.toContain("forceReload");
    expect(allLabels).not.toContain("认知大脑");
    expect(allLabels).not.toContain("运行看板");
    expect(allLabels.some((l) => l.includes("SnapShot"))).toBe(false);
    expect(allLabels).toContain("长期记忆");
    expect(allLabels).toContain("全景总览");
    expect(allLabels).toContain("抓取当前窗口到对话（Snapshot）");
    expect(allLabels).toContain("切换运行模式 / 服务器…");
    expect(allLabels).toContain("连接手机 App（扫码直连 / 远程）…");
    expect(allLabels).toContain("呼出 / 隐藏 AI 执事");

    // 6) Parent-bound message boxes, context menu dedup, and mobile-connect tray guard
    const parentWin = { isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    chromeMocks.showMessageBox.mockClear();
    await showNativeMessageBox({ message: "提示" }, parentWin, undefined);
    expect(chromeMocks.showMessageBox).toHaveBeenCalledWith(parentWin, expect.objectContaining({ message: "提示" }));

    expect(buildContextMenuItems({ selectionText: "hi", isEditable: true }).filter((i) => "role" in i && i.role === "copy")).toHaveLength(1);

    const dialogSpy = vi.fn(async () => ({ response: 0, checkboxChecked: false }));
    await openMobileConnectFromTrayFlow({
      getWindow: () => undefined,
      showWindow: vi.fn(),
      showMessageBox: dialogSpy,
      staticDir: join(root, "static"),
      isCurrentServerUrl: () => false,
      getWebToken: async () => null,
      hasConfigToken: () => false,
    });
    expect(dialogSpy).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("等待窗口加载完成") }));
  });

  it("preload exposes onUpdateProgress subscribing to app:update-progress and optional custom URL on bootUseCloud", async () => {
    chromeMocks.exposeInMainWorld.mockClear();
    chromeMocks.ipcInvoke.mockClear();
    chromeMocks.ipcOn.mockClear();
    chromeMocks.ipcRemoveListener.mockClear();
    vi.resetModules();
    await import("../src/preload");

    const exposed = chromeMocks.exposeInMainWorld.mock.calls[0]![1] as {
      onUpdateProgress: (cb: (payload: unknown) => void) => () => void;
      localServer: { bootUseCloud: (url?: string) => Promise<unknown> };
    };
    const progressCb = vi.fn();
    const unsub = exposed.onUpdateProgress(progressCb);
    expect(chromeMocks.ipcOn).toHaveBeenCalledWith("app:update-progress", expect.any(Function));
    const registeredListener = chromeMocks.ipcOn.mock.calls.find((c) => c[0] === "app:update-progress")![1] as (
      e: unknown,
      payload: unknown,
    ) => void;
    registeredListener({}, { status: "downloading", percent: 42 });
    expect(progressCb).toHaveBeenCalledWith({ status: "downloading", percent: 42 });
    unsub();
    expect(chromeMocks.ipcRemoveListener).toHaveBeenCalledWith("app:update-progress", registeredListener);

    await exposed.localServer.bootUseCloud("https://custom.example.com");
    expect(chromeMocks.ipcInvoke).toHaveBeenCalledWith("boot:use-cloud", "https://custom.example.com");
  });

  it("configures macOS openAsHidden login item, wires embedded forceKill, exits macOS full-screen before hiding, and persists clamped window bounds", async () => {
    // 1) macOS silent open-at-login uses openAsHidden: true; Windows keeps path + --hidden args
    chromeMocks.setLoginItemSettings.mockClear();
    const onUpdated = vi.fn();
    setOpenAtLoginSetting(true, "--hidden", onUpdated, "darwin");
    expect(chromeMocks.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true, openAsHidden: true });
    expect(onUpdated).toHaveBeenCalledTimes(1);

    chromeMocks.setLoginItemSettings.mockClear();
    setOpenAtLoginSetting(true, "--hidden", onUpdated, "win32");
    expect(chromeMocks.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: process.execPath,
      args: ["--hidden"],
    });

    chromeMocks.getLoginItemSettings.mockReturnValueOnce({ openAtLogin: true, wasOpenedAtLogin: true });
    expect(isMacOpenedSilentlyAtLogin("darwin")).toBe(true);
    chromeMocks.getLoginItemSettings.mockReturnValueOnce({
      openAtLogin: true,
      wasOpenedAtLogin: false,
      wasOpenedAsHidden: true,
    } as ReturnType<typeof chromeMocks.getLoginItemSettings>);
    expect(isMacOpenedSilentlyAtLogin("darwin")).toBe(true);
    chromeMocks.getLoginItemSettings.mockReturnValueOnce({ openAtLogin: true, wasOpenedAtLogin: false });
    expect(isMacOpenedSilentlyAtLogin("darwin")).toBe(false);
    expect(isMacOpenedSilentlyAtLogin("win32")).toBe(false);

    // 2) Embedded server forceKill uses SIGKILL on POSIX and hidden taskkill /PID /T /F on Windows
    const posixKill = vi.fn();
    expect(forceKillPid(43210, "darwin", { killFn: posixKill })).toBe(true);
    expect(posixKill).toHaveBeenCalledWith(43210, "SIGKILL");

    const winSpawn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    expect(
      forceKillPid(9876, "win32", {
        spawnFn: winSpawn as unknown as typeof import("node:child_process").spawn,
      }),
    ).toBe(true);
    expect(winSpawn).toHaveBeenCalledWith(
      "taskkill",
      ["/PID", "9876", "/T", "/F"],
      expect.objectContaining({ windowsHide: true, stdio: "ignore" }),
    );

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: undefined as number | undefined,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    chromeMocks.utilityProcessFork.mockReturnValueOnce(fakeChild);
    const handle = spawnEmbeddedServerProcess("entry.js", {}, () => {});
    expect(handle.forceKill).toBeTypeOf("function");
    fakeChild.pid = 777777;
    fakeChild.emit("spawn");
    fakeChild.emit("exit", 0);
    // After child exited, forceKill must be a safe no-op (never kills a recycled PID)
    handle.forceKill?.();
    expect(fakeChild.kill).not.toHaveBeenCalled();

    // 3) macOS fullscreen hide exits full-screen first and hides on leave-full-screen (with fallback timer)
    vi.useFakeTimers();
    try {
      const fsEmitter = new EventEmitter();
      const setFullScreen = vi.fn();
      const hide = vi.fn();
      const fsWin = Object.assign(fsEmitter, {
        isDestroyed: () => false,
        isFullScreen: () => true,
        setFullScreen,
        hide,
      }) as unknown as Electron.BrowserWindow;

      hideWindowToTray(fsWin, "darwin", 500);
      expect(setFullScreen).toHaveBeenCalledWith(false);
      expect(hide).not.toHaveBeenCalled();
      fsEmitter.emit("leave-full-screen");
      expect(hide).toHaveBeenCalledTimes(1);
      // Fallback timer must not trigger a second hide
      await vi.advanceTimersByTimeAsync(600);
      expect(hide).toHaveBeenCalledTimes(1);

      // If leave-full-screen never fires, short fallback timer still hides the window
      hide.mockClear();
      setFullScreen.mockClear();
      hideWindowToTray(fsWin, "darwin", 300);
      expect(setFullScreen).toHaveBeenCalledWith(false);
      await vi.advanceTimersByTimeAsync(310);
      expect(hide).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // 4) Window bounds clamping & debounced persistence + desktop-prefs round-trip
    const primary = { x: 0, y: 25, width: 1440, height: 875 };
    const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };
    // Unplugged monitor coords (x=5000, y=2000) & oversized window clamp cleanly into primary workArea
    expect(clampWindowBoundsToWorkAreas({ x: 5000, y: 2000, width: 2000, height: 1200 }, [primary], primary)).toEqual({
      x: 0,
      y: 25,
      width: 1440,
      height: 875,
    });
    // Window positioned on connected secondary monitor stays on secondary monitor
    expect(clampWindowBoundsToWorkAreas({ x: 1600, y: 100, width: 1200, height: 800 }, [primary, secondary], primary)).toEqual({
      x: 1600,
      y: 100,
      width: 1200,
      height: 800,
    });

    const optsWithBounds = buildMainWindowBaseOptions({
      staticDir: join(root, "static"),
      baseDir: join(root, "dist"),
      backgroundColor: "#10121B",
      dark: true,
      glassEnabled: true,
      bounds: { x: 120, y: 80, width: 1100, height: 760 },
    });
    expect(optsWithBounds).toMatchObject({ x: 120, y: 80, width: 1100, height: 760 });

    const dir = mkdtempSync(join(tmpdir(), "memento-bounds-prefs-"));
    try {
      const prefsPath = join(dir, "desktop-prefs.json");
      saveDesktopPrefs(prefsPath, { themeSource: "dark", windowBounds: { x: 120, y: 80, width: 1100, height: 760 } });
      expect(loadDesktopPrefs(prefsPath)).toEqual({
        themeSource: "dark",
        windowBounds: { x: 120, y: 80, width: 1100, height: 760 },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    vi.useFakeTimers();
    try {
      const bEmitter = new EventEmitter();
      let maximized = false;
      const savedList: Array<{ width: number; height: number; x?: number; y?: number }> = [];
      const bWin = Object.assign(bEmitter, {
        isDestroyed: () => false,
        isMinimized: () => false,
        isMaximized: () => maximized,
        isFullScreen: () => false,
        getNormalBounds: () => ({ x: 200, y: 120, width: 1180, height: 780 }),
        getBounds: () => ({ x: 200, y: 120, width: 1180, height: 780 }),
      }) as unknown as Electron.BrowserWindow;

      const unbind = bindWindowBoundsPersistence(bWin, (b) => savedList.push(b), 200);
      bEmitter.emit("resize");
      bEmitter.emit("move");
      bEmitter.emit("resize");
      await vi.advanceTimersByTimeAsync(150);
      expect(savedList).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(100);
      expect(savedList).toEqual([{ x: 200, y: 120, width: 1180, height: 780 }]);

      // Maximized resize is ignored
      maximized = true;
      bEmitter.emit("resize");
      await vi.advanceTimersByTimeAsync(250);
      expect(savedList).toHaveLength(1);
      unbind();
    } finally {
      vi.useRealTimers();
    }
  });
});
