import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectorConfig } from "@memento/daemon";

const mocks = vi.hoisted(() => ({
  netFetch: vi.fn(),
  createFromPath: vi.fn(),
  desktopCapturerGetSources: vi.fn(),
  notificationInstances: [] as Array<{ options: Record<string, unknown>; show: ReturnType<typeof vi.fn> }>,
  notificationSupported: true,
  menuTemplates: [] as Array<Electron.MenuItemConstructorOptions[]>,
  exposeInMainWorld: vi.fn(),
  ipcInvoke: vi.fn(async () => null),
  ipcOn: vi.fn(),
  ipcSend: vi.fn(),
  ipcRemoveListener: vi.fn(),
}));

vi.mock("electron", async () => {
  const { EventEmitter: EE } = await import("node:events");
  class FakeNotification extends EE {
    readonly show = vi.fn();
    constructor(readonly options: Record<string, unknown>) {
      super();
      mocks.notificationInstances.push({ options, show: this.show });
    }
    static isSupported(): boolean {
      return mocks.notificationSupported;
    }
  }
  return {
    app: {
      getVersion: () => "1.0.258",
      isPackaged: false,
      getPath: () => tmpdir(),
      setAboutPanelOptions: vi.fn(),
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings: vi.fn(),
      dock: { setMenu: vi.fn() },
    },
    BrowserWindow: { fromWebContents: () => undefined },
    contextBridge: { exposeInMainWorld: mocks.exposeInMainWorld },
    desktopCapturer: { getSources: mocks.desktopCapturerGetSources },
    dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
    globalShortcut: { isRegistered: () => false, register: vi.fn() },
    ipcMain: { handle: vi.fn() },
    ipcRenderer: {
      invoke: mocks.ipcInvoke,
      on: mocks.ipcOn,
      send: mocks.ipcSend,
      removeListener: mocks.ipcRemoveListener,
    },
    Menu: {
      buildFromTemplate: (tpl: Electron.MenuItemConstructorOptions[]) => {
        mocks.menuTemplates.push(tpl);
        return { items: tpl };
      },
      setApplicationMenu: vi.fn(),
    },
    nativeImage: {
      createFromPath: mocks.createFromPath,
      createEmpty: () => ({ isEmpty: () => true }),
    },
    net: { fetch: mocks.netFetch },
    Notification: FakeNotification,
    powerMonitor: { getSystemIdleTime: () => 0 },
    protocol: {
      registerSchemesAsPrivileged: vi.fn(),
      handle: vi.fn(),
    },
    shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
  };
});

import type { DaemonHost } from "../src/daemon-host";
import { registerAppMiscIpc, type IpcHandleRegistrar } from "../src/desktop-ipc-server";
import { proxyMedia } from "../src/desktop-media-protocol";
import { DESKTOP_NAV_ITEMS, installAppMenu, SWITCH_SERVER_MENU_LABEL } from "../src/desktop-menus";
import {
  APP_USAGE_SHUTDOWN_SYNC_TIMEOUT_MS,
  BUTLER_FOCUS_SCRIPT,
  navigateWindowToPath,
  runDesktopStartupMode,
  shutdownDesktopServices,
  toggleButlerView,
  type CreateWindowOptions,
} from "../src/desktop-navigation";
import {
  buildAskReadyWaitScript,
  captureDesktopSnapshot,
  clearDesktopNotificationIconCache,
  PENDING_SNAPSHOT_TTL_MS,
  PendingSnapshotBuffer,
  resolveDesktopNotificationIcon,
  showDesktopNotification,
} from "../src/desktop-shell-actions";
import type { LocalServer } from "../src/local-server";

describe("desktop lifecycle, navigation, media abort, cache flush, snapshot delivery & shutdown perf", () => {
  const tempDirs: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-desktop-perf-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    clearDesktopNotificationIconCache();
    mocks.netFetch.mockReset();
    mocks.createFromPath.mockReset();
    mocks.desktopCapturerGetSources.mockReset();
    mocks.notificationInstances.length = 0;
    mocks.notificationSupported = true;
    mocks.menuTemplates.length = 0;
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("eliminates dual concurrent loadApp() race on cold window creation in navigateWindowToPath, toggleButlerView, and embedded startup", async () => {
    const loadCalls: Array<string | undefined> = [];
    const bootPageCalls: number[] = [];
    const createCalls: Array<{ show: boolean; opts?: CreateWindowOptions }> = [];
    const execScripts: string[] = [];
    let currentWin: Electron.BrowserWindow | undefined;

    const createWindow = (show: boolean, opts?: CreateWindowOptions) => {
      createCalls.push({ show, opts });
      currentWin = {
        isDestroyed: () => false,
        isMinimized: () => false,
        isVisible: () => false,
        isFocused: () => false,
        restore: vi.fn(),
        show: vi.fn(),
        focus: vi.fn(),
        webContents: {
          getURL: () => "",
          executeJavaScript: vi.fn(async (script: string) => {
            execScripts.push(script);
            return true;
          }),
        },
      } as unknown as Electron.BrowserWindow;
      if (opts?.deferLoad) {
        if (opts.showBootingPage) bootPageCalls.push(1);
      } else {
        void loadApp(opts?.initialTarget);
      }
    };

    const loadApp = async (target?: string) => {
      loadCalls.push(target);
    };

    const navigateApp = async (path?: string) => {
      await navigateWindowToPath({
        path,
        lastRoute: "/daily",
        getWindow: () => currentWin,
        createWindow,
        isCurrentServerUrl: (u) => u.startsWith("https://mem.ihasy.com"),
        loadApp,
      });
    };

    // 1) Cold navigateWindowToPath("/memory"): passes deferLoad: true and fires EXACTLY ONE loadApp("/memory")
    await navigateApp("/memory");
    expect(createCalls).toEqual([{ show: true, opts: { deferLoad: true } }]);
    expect(bootPageCalls).toHaveLength(0);
    expect(loadCalls).toEqual(["/memory"]);

    // 2) Cold toggleButlerView: delegates through navigateApp("/ask"), creates window with deferLoad: true, fires ONE loadApp("/ask") and focuses composer
    currentWin = undefined;
    createCalls.length = 0;
    loadCalls.length = 0;
    execScripts.length = 0;

    toggleButlerView({
      getWindow: () => currentWin,
      navigateApp,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(createCalls).toEqual([{ show: true, opts: { deferLoad: true } }]);
    expect(bootPageCalls).toHaveLength(0);
    expect(loadCalls).toEqual(["/ask"]);
    expect(execScripts).toEqual([BUTLER_FOCUS_SCRIPT]);

    // 3) Embedded startup mode still passes deferLoad: true + showBootingPage: true
    const startupCreate = vi.fn();
    let cfg: CollectorConfig = { serverUrl: "http://127.0.0.1:8770", token: "" } as CollectorConfig;
    await runDesktopStartupMode({
      hidden: false,
      managedServerUrl: undefined,
      hasSavedServerConfig: true,
      envServerUrl: undefined,
      localServer: {
        embedded: { url: () => "http://127.0.0.1:8770", isAvailable: () => true },
      } as unknown as LocalServer,
      daemon: { start: vi.fn(), setNoToken: vi.fn() } as unknown as DaemonHost,
      getConfig: () => cfg,
      setConfig: (next) => {
        cfg = next;
      },
      saveConfig: async () => {},
      createWindow: startupCreate,
      bootEmbeddedAndLoad: async () => {},
    });
    expect(startupCreate).toHaveBeenCalledWith(true, { deferLoad: true, showBootingPage: true });
  });

  it("BUTLER_FOCUS_SCRIPT skips dormant kept-alive routes and hidden inputs, focusing the visible /ask composer (including position: fixed)", () => {
    interface FakeEl {
      id: string;
      disabled?: boolean;
      dormant?: boolean;
      ariaHidden?: boolean;
      display?: string;
      visibility?: string;
      offsetParent: object | null;
      rects: Array<{ width: number; height: number }>;
      focus: ReturnType<typeof vi.fn>;
      closest: (sel: string) => FakeEl | null;
      getClientRects: () => Array<{ width: number; height: number }>;
    }

    const mkEl = (opts: Partial<FakeEl> & { id: string }): FakeEl => {
      const el: FakeEl = {
        id: opts.id,
        disabled: opts.disabled ?? false,
        dormant: opts.dormant ?? false,
        ariaHidden: opts.ariaHidden ?? false,
        display: opts.display ?? "block",
        visibility: opts.visibility ?? "visible",
        offsetParent: opts.offsetParent === undefined ? {} : opts.offsetParent,
        rects: opts.rects ?? [{ width: 320, height: 44 }],
        focus: vi.fn(),
        closest(sel: string) {
          if (this.dormant && sel.includes("data-memento-dormant")) return this;
          if (this.ariaHidden && sel.includes("aria-hidden")) return this;
          return null;
        },
        getClientRects() {
          return this.rects;
        },
      };
      return el;
    };

    const dormantMemoryTextarea = mkEl({ id: "dormant-memory", dormant: true, offsetParent: null, rects: [] });
    const hiddenModalTextarea = mkEl({ id: "hidden-modal", offsetParent: null, rects: [] });
    const invisibleTextarea = mkEl({ id: "visibility-hidden", visibility: "hidden" });
    const sidebarSearchInput = mkEl({ id: "sidebar-search" });
    // Position-fixed visible composer: offsetParent is null in Chromium, but getClientRects() is non-empty!
    const fixedAskComposer = mkEl({ id: "ask-composer-fixed", offsetParent: null, rects: [{ width: 640, height: 48 }] });

    const bySelector: Record<string, FakeEl[]> = {
      '[data-memento-route-keepalive="/ask"]:not([data-memento-dormant="true"]) textarea.ask-composer-textarea': [
        hiddenModalTextarea,
        invisibleTextarea,
        fixedAskComposer,
      ],
      "textarea.ask-composer-textarea": [dormantMemoryTextarea, fixedAskComposer],
      '[data-memento-route-keepalive="/ask"]:not([data-memento-dormant="true"]) textarea': [fixedAskComposer],
      textarea: [dormantMemoryTextarea, hiddenModalTextarea, invisibleTextarea, fixedAskComposer],
      'input[type="text"]': [sidebarSearchInput],
    };

    const result = vm.runInNewContext(BUTLER_FOCUS_SCRIPT, {
      document: { querySelectorAll: (sel: string) => bySelector[sel] ?? [] },
      window: { getComputedStyle: (el: FakeEl) => ({ display: el.display, visibility: el.visibility }) },
      setTimeout,
    });

    expect(result).toBe(true);
    expect(dormantMemoryTextarea.focus).not.toHaveBeenCalled();
    expect(hiddenModalTextarea.focus).not.toHaveBeenCalled();
    expect(invisibleTextarea.focus).not.toHaveBeenCalled();
    expect(sidebarSearchInput.focus).not.toHaveBeenCalled();
    expect(fixedAskComposer.focus).toHaveBeenCalledTimes(1);

    // When /ask is dormant and only dormant textareas exist, focus returns false and retries via setTimeout
    const dormantOnly = mkEl({ id: "dormant-only", dormant: true, offsetParent: {}, rects: [{ width: 200, height: 40 }] });
    const timers: Array<{ delay: number; fn: () => void }> = [];
    let mounted = false;
    const lateAskComposer = mkEl({ id: "late-ask" });
    const retryRes = vm.runInNewContext(BUTLER_FOCUS_SCRIPT, {
      document: {
        querySelectorAll: (sel: string) => {
          if (sel.includes("ask-composer-textarea")) return mounted ? [lateAskComposer] : [];
          return [dormantOnly];
        },
      },
      window: { getComputedStyle: (el: FakeEl) => ({ display: el.display, visibility: el.visibility }) },
      setTimeout: (fn: () => void, delay: number) => {
        timers.push({ delay, fn });
      },
    });
    expect(retryRes).toBe(false);
    expect(dormantOnly.focus).not.toHaveBeenCalled();
    expect(timers.map((t) => t.delay)).toEqual([50, 150, 350]);

    // Mount composer before the 50ms retry fires; subsequent 150ms/350ms retries must not double-focus
    mounted = true;
    for (const t of timers) t.fn();
    expect(lateAskComposer.focus).toHaveBeenCalledTimes(1);
  });

  it("proxyMedia forwards request.signal into net.fetch so cancelled Range requests abort upstream immediately", async () => {
    const controller = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    mocks.netFetch.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal;
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted", "AbortError"));
          });
        }),
    );

    const req = new Request("memento-media://local/video.mp4", {
      method: "GET",
      headers: { range: "bytes=0-1023" },
      signal: controller.signal,
    });
    const pending = proxyMedia(req, "https://mem.ihasy.com/api/devices/d1/files/stream/video.mp4", "https://mem.ihasy.com");
    expect(capturedSignal).toBe(req.signal);
    expect(capturedSignal?.aborted).toBe(false);

    controller.abort();
    expect(capturedSignal?.aborted).toBe(true);
    const res = await pending;
    expect(res.status).toBe(499);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://mem.ihasy.com");

    // Non-aborted Range response passes through 206 + signal cleanly
    mocks.netFetch.mockResolvedValueOnce(
      new Response("chunk", {
        status: 206,
        headers: { "content-range": "bytes 0-4/100", "content-type": "video/mp4" },
      }),
    );
    const req2 = new Request("memento-media://local/video.mp4", {
      method: "GET",
      headers: { range: "bytes=0-4" },
    });
    const res2 = await proxyMedia(req2, "https://mem.ihasy.com/api/devices/d1/files/stream/video.mp4", "https://mem.ihasy.com");
    expect(res2.status).toBe(206);
    expect(mocks.netFetch).toHaveBeenLastCalledWith(
      "https://mem.ihasy.com/api/devices/d1/files/stream/video.mp4",
      expect.objectContaining({
        method: "GET",
        headers: { range: "bytes=0-4" },
        signal: req2.signal,
      }),
    );
  });

  it("force-reload menu clears both HTTP cache and Service Worker cachestorage before reloadIgnoringCache", async () => {
    const order: string[] = [];
    const clearCache = vi.fn(async () => {
      order.push("clearCache");
    });
    const clearStorageData = vi.fn(async (opts: { storages?: string[] }) => {
      order.push(`clearStorageData:${(opts.storages ?? []).join(",")}`);
    });
    const reloadIgnoringCache = vi.fn(() => {
      order.push("reloadIgnoringCache");
    });

    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        session: { clearCache, clearStorageData },
        reloadIgnoringCache,
      },
    } as unknown as Electron.BrowserWindow;

    installAppMenu({
      navItems: DESKTOP_NAV_ITEMS,
      switchServerLabel: SWITCH_SERVER_MENU_LABEL,
      navigateApp: async () => {},
      openServerSwitch: () => {},
      toggleButler: () => {},
      getWindow: () => fakeWin,
      onQuit: () => {},
    });

    const viewMenu = mocks.menuTemplates[0]?.find((m) => m.label === "视图");
    const forceReloadItem = Array.isArray(viewMenu?.submenu)
      ? viewMenu.submenu.find((i) => i.label === "强制重新载入（清空缓存）")
      : undefined;
    expect(forceReloadItem?.click).toBeTypeOf("function");

    await (forceReloadItem!.click as () => Promise<void>)();
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(clearStorageData).toHaveBeenCalledWith({ storages: ["cachestorage"] });
    expect(reloadIgnoringCache).toHaveBeenCalledTimes(1);
    expect(order.indexOf("reloadIgnoringCache")).toBeGreaterThan(order.indexOf("clearCache"));
    expect(order.indexOf("reloadIgnoringCache")).toBeGreaterThan(order.indexOf("clearStorageData:cachestorage"));
  });

  it("captureDesktopSnapshot awaits navigateToAsk, buffers with 15s TTL, delivers after slow /ask mount, avoids pull/push duplicates, and deduplicates in preload", async () => {
    let clock = 10_000;
    const buffer = new PendingSnapshotBuffer({ ttlMs: PENDING_SNAPSHOT_TTL_MS, now: () => clock });
    const sendSpy = vi.fn();
    let createdWin: Electron.BrowserWindow | undefined;

    mocks.desktopCapturerGetSources.mockResolvedValue([
      {
        id: "window:101",
        name: "Terminal",
        thumbnail: { isEmpty: () => false, toDataURL: () => "data:image/png;base64,AAAA" },
      },
    ]);

    // 1) Cold launch: window doesn't exist until navigateToAsk() creates it; /ask mounts 300ms later (well past old 150ms timeout)
    const navOrder: string[] = [];
    const res1 = await captureDesktopSnapshot({
      getWindow: () => createdWin,
      navigateToAsk: async () => {
        navOrder.push("navigate:start");
        await new Promise((r) => setTimeout(r, 25));
        createdWin = {
          isDestroyed: () => false,
          webContents: { getURL: () => "https://mem.ihasy.com/ask", send: sendSpy },
        } as unknown as Electron.BrowserWindow;
        navOrder.push("navigate:done");
      },
      pendingSnapshots: buffer,
      now: () => clock,
      waitForAskReady: async () => {
        navOrder.push("waitForAskReady:start");
        // Snapshot is still buffered while /ask mounts
        expect(buffer.peek()?.title).toBe("Terminal");
        await new Promise((r) => setTimeout(r, 20));
        navOrder.push("waitForAskReady:done");
        return true;
      },
    });
    expect(res1).toEqual({ ok: true, title: "Terminal" });
    expect(navOrder).toEqual(["navigate:start", "navigate:done", "waitForAskReady:start", "waitForAskReady:done"]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      "desktop:snapshot",
      expect.objectContaining({ title: "Terminal", dataUrl: "data:image/png;base64,AAAA", capturedAt: 10_000 }),
    );
    expect(buffer.peek()).toBeNull();

    // 2) Pull-before-push: renderer calls desktop:consume-pending-snapshot while /ask is mounting -> push must NOT duplicate!
    sendSpy.mockClear();
    const ipcHandlers = new Map<string, (e: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const registrar: IpcHandleRegistrar = (ch, fn) => {
      ipcHandlers.set(ch, fn);
    };
    registerAppMiscIpc(registrar, {
      baseDir: tmpdir(),
      getConfig: () => ({ serverUrl: "https://mem.ihasy.com" }) as never,
      setConfig: () => {},
      saveConfig: async () => {},
      getOpenAtLogin: () => false,
      setOpenAtLogin: () => false,
      isGlassEnabled: () => true,
      applyWindowMaterial: () => {},
      checkForUpdates: async () => {},
      captureSnapshot: async () => ({ ok: true }),
      consumePendingSnapshot: () => buffer.consume(),
      showNotification: () => {},
    });
    const consumeHandler = ipcHandlers.get("desktop:consume-pending-snapshot");
    expect(consumeHandler).toBeTypeOf("function");

    let pulledPayload: unknown = null;
    await captureDesktopSnapshot({
      getWindow: () => createdWin,
      navigateToAsk: async () => {},
      pendingSnapshots: buffer,
      now: () => clock,
      waitForAskReady: async () => {
        pulledPayload = consumeHandler!({} as Electron.IpcMainInvokeEvent);
        return true;
      },
    });
    expect(pulledPayload).toMatchObject({ title: "Terminal", dataUrl: "data:image/png;base64,AAAA" });
    expect(sendSpy).not.toHaveBeenCalled();

    // 3) TTL expiration: buffered snapshot older than 15s is discarded cleanly
    buffer.set({ id: "snap_old", title: "Old", dataUrl: "data:image/png;base64,BBBB", capturedAt: clock });
    expect(buffer.peek()?.id).toBe("snap_old");
    clock += PENDING_SNAPSHOT_TTL_MS + 1;
    expect(buffer.peek()).toBeNull();
    expect(buffer.consume()).toBeNull();

    // 4) buildAskReadyWaitScript resolves via MutationObserver when visible /ask composer mounts
    let observerCb: (() => void) | null = null;
    let askVisible = false;
    class FakeMutationObserver {
      constructor(cb: () => void) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
    }
    const readyPromise = vm.runInNewContext(buildAskReadyWaitScript(1000), {
      document: {
        documentElement: {},
        querySelectorAll: (sel: string) =>
          askVisible && sel.includes("ask-composer-textarea")
            ? [{ disabled: false, offsetParent: {}, closest: () => null, getClientRects: () => [{ width: 300, height: 40 }] }]
            : [],
      },
      window: { getComputedStyle: () => ({ display: "block", visibility: "visible" }) },
      MutationObserver: FakeMutationObserver,
      requestAnimationFrame: (cb: () => void) => cb(),
      setTimeout,
      clearTimeout,
    }) as Promise<boolean>;
    expect(observerCb).toBeTypeOf("function");
    askVisible = true;
    observerCb!();
    await expect(readyPromise).resolves.toBe(true);

    // 5) preload exposes consumePendingSnapshot and deduplicates identical snapshot IDs
    mocks.exposeInMainWorld.mockClear();
    mocks.ipcInvoke.mockClear();
    mocks.ipcOn.mockClear();
    const dispatched: unknown[] = [];
    const origWindow = (globalThis as { window?: unknown }).window;
    const origCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
    (globalThis as { window?: unknown }).window = {
      dispatchEvent: (ev: { detail?: unknown }) => dispatched.push(ev.detail),
    };
    (globalThis as { CustomEvent?: unknown }).CustomEvent = class {
      constructor(
        public type: string,
        public init?: { detail?: unknown },
      ) {}
      get detail() {
        return this.init?.detail;
      }
    };
    try {
      vi.resetModules();
      await import("../src/preload");
      const exposed = mocks.exposeInMainWorld.mock.calls[0]?.[1] as {
        consumePendingSnapshot: () => Promise<unknown>;
      };
      await exposed.consumePendingSnapshot();
      expect(mocks.ipcInvoke).toHaveBeenCalledWith("desktop:consume-pending-snapshot");

      const snapListener = mocks.ipcOn.mock.calls.find((c) => c[0] === "desktop:snapshot")?.[1] as (
        e: unknown,
        payload: unknown,
      ) => void;
      const samplePayload = { id: "snap_dup_1", title: "T", dataUrl: "data:image/png;base64,CCCC", capturedAt: Date.now() };
      snapListener({}, samplePayload);
      snapListener({}, samplePayload);
      expect(dispatched).toHaveLength(1);
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
      (globalThis as { CustomEvent?: unknown }).CustomEvent = origCustomEvent;
    }
  });

  it("caches notification NativeImage per staticDir on Windows/Linux and skips icon loading on macOS", () => {
    const dir = mkTmp();
    writeFileSync(join(dir, "icon@2x.png"), "fake-png");
    const fakeImg = { isEmpty: () => false, tag: "cached-icon" };
    mocks.createFromPath.mockReturnValue(fakeImg);

    // macOS never loads a notification icon
    expect(resolveDesktopNotificationIcon(dir, "darwin")).toBeUndefined();
    expect(mocks.createFromPath).not.toHaveBeenCalled();

    // Windows loads once and serves cached instance on subsequent calls
    const first = resolveDesktopNotificationIcon(dir, "win32");
    const second = resolveDesktopNotificationIcon(dir, "win32");
    const third = resolveDesktopNotificationIcon(dir, "linux");
    expect(first).toBe(fakeImg);
    expect(second).toBe(fakeImg);
    expect(third).toBe(fakeImg);
    expect(mocks.createFromPath).toHaveBeenCalledTimes(1);

    // showDesktopNotification reuses the cached NativeImage without extra disk reads
    showDesktopNotification({
      staticDir: dir,
      title: "任务完成 A",
      body: "构建成功 A",
      onNavigate: vi.fn(),
      platform: "win32",
    });
    showDesktopNotification({
      staticDir: dir,
      title: "任务完成 B",
      body: "构建成功 B",
      onNavigate: vi.fn(),
      platform: "linux",
    });
    expect(mocks.createFromPath).toHaveBeenCalledTimes(1);
    expect(mocks.notificationInstances).toHaveLength(2);
    expect(mocks.notificationInstances[0]?.options.icon).toBe(fakeImg);
    expect(mocks.notificationInstances[1]?.options.icon).toBe(fakeImg);

    // Empty directory caches negative miss so repeated notifications don't re-scan disk
    const emptyDir = mkTmp();
    expect(resolveDesktopNotificationIcon(emptyDir, "win32")).toBeUndefined();
    expect(resolveDesktopNotificationIcon(emptyDir, "win32")).toBeUndefined();
    expect(mocks.createFromPath).toHaveBeenCalledTimes(1);
  });

  it("shutdownDesktopServices awaits appUsage.sync(true) with bounded 1500ms timeout and flushes before stopping embedded server", async () => {
    expect(APP_USAGE_SHUTDOWN_SYNC_TIMEOUT_MS).toBe(1_500);

    // 1) Normal sync completes BEFORE stopEmbedded starts in standalone mode
    const order: string[] = [];
    await shutdownDesktopServices({
      stopAppUsage: () => order.push("stopAppUsage"),
      syncAppUsage: async () => {
        order.push("syncAppUsage:start");
        await new Promise((r) => setTimeout(r, 20));
        order.push("syncAppUsage:done");
      },
      stopNotifications: () => order.push("stopNotifications"),
      disposeFrontmostWatcher: () => order.push("disposeFrontmostWatcher"),
      stopMobileConnect: async () => {},
      daemonMode: "stopped",
      stopDaemon: async () => {},
      isEmbeddedActive: () => true,
      stopEmbedded: async () => {
        order.push("stopEmbedded");
      },
    });
    expect(order).toContain("stopAppUsage");
    expect(order.indexOf("syncAppUsage:done")).toBeGreaterThan(-1);
    expect(order.indexOf("stopEmbedded")).toBeGreaterThan(order.indexOf("syncAppUsage:done"));

    // 2) Hung syncAppUsage is bounded by timeout so quit never hangs forever
    vi.useFakeTimers();
    try {
      const stopEmbedded = vi.fn(async () => {});
      let finished = false;
      const shuttingDown = shutdownDesktopServices({
        stopAppUsage: vi.fn(),
        syncAppUsage: () => new Promise<void>(() => {}), // never resolves
        appUsageSyncTimeoutMs: 1_500,
        stopNotifications: vi.fn(),
        disposeFrontmostWatcher: vi.fn(),
        stopMobileConnect: async () => {},
        daemonMode: "stopped",
        stopDaemon: async () => {},
        isEmbeddedActive: () => true,
        stopEmbedded,
      }).then(() => {
        finished = true;
      });

      await vi.advanceTimersByTimeAsync(1_400);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(150);
      await shuttingDown;
      expect(finished).toBe(true);
      expect(stopEmbedded).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
