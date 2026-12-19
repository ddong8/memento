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
  showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.0.219",
    isPackaged: false,
    getPath: () => tmpdir(),
    setAboutPanelOptions: vi.fn(),
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: vi.fn(),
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
  utilityProcess: { fork: vi.fn() },
  desktopCapturer: { getSources: vi.fn(async () => []) },
}));

import {
  buildTrayContextMenu,
  DESKTOP_NAV_ITEMS,
  installAppMenu,
  SWITCH_SERVER_MENU_LABEL,
} from "../src/desktop-menus";
import { openMobileConnectFromTrayFlow } from "../src/desktop-shell-actions";
import {
  applyWindowMaterialTo,
  buildMainWindowBaseOptions,
  setupWindowRevealFallback,
  SHOW_WINDOW_FALLBACK_MS,
  showNativeMessageBox,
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
});
