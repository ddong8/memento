import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const chromeMocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  ipcInvoke: vi.fn(async () => ({ ok: true })),
  ipcOn: vi.fn(),
  ipcSend: vi.fn(),
  ipcRemoveListener: vi.fn(),
  menuTemplates: [] as Array<Electron.MenuItemConstructorOptions[]>,
  setApplicationMenu: vi.fn(),
  setAboutPanelOptions: vi.fn(),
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
    setAboutPanelOptions: chromeMocks.setAboutPanelOptions,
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

import { registerAppMiscIpc, type IpcHandleRegistrar } from "../src/desktop-ipc-server";
import {
  buildTrayContextMenu,
  DESKTOP_NAV_ITEMS,
  installAppMenu,
  isMacOpenedSilentlyAtLogin,
  setOpenAtLoginSetting,
  SWITCH_SERVER_MENU_LABEL,
} from "../src/desktop-menus";
import {
  buildBootingPageQuery,
  buildOfflinePageQuery,
  buildStaticPageAppearanceQuery,
} from "../src/desktop-navigation";
import { openMobileConnectFromTrayFlow } from "../src/desktop-shell-actions";
import {
  applyWindowMaterialTo,
  bindMacTrafficLightResize,
  bindMergedTitleBarResize,
  bindOverlayDarkNavigationReset,
  bindWindowBoundsPersistence,
  buildMainWindowBaseOptions,
  buildTitleBarOverlay,
  clampWindowBoundsToWorkAreas,
  CLEAR_CACHE_TIMEOUT_MS,
  clearWebCacheOnNewVersion,
  forceKillPid,
  hideWindowToTray,
  resolveMacTrafficLightPosition,
  setupWindowRevealFallback,
  SHOW_WINDOW_FALLBACK_MS,
  showNativeMessageBox,
  spawnEmbeddedServerProcess,
  updateWindowTitleBarOverlay,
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
  it("booting.html and offline.html eliminate theme/skin flash, use 100dvh, official App Icon brand mark (zero CSS gradients), and --titlebar-h drag bar", () => {
    const runHeadScript = (html: string, search: string, systemDark: boolean) => {
      const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
      expect(headMatch?.[1]).toBeTruthy();
      const scriptMatch = headMatch![1]!.match(/<script>([\s\S]*?)<\/script>/i);
      expect(scriptMatch?.[1]).toBeTruthy();
      const styleIdx = headMatch![1]!.indexOf("<style>");
      const scriptIdx = headMatch![1]!.indexOf("<script>");
      expect(scriptIdx).toBeGreaterThan(-1);
      expect(scriptIdx).toBeLessThan(styleIdx);

      const dataset: Record<string, string> = {};
      const props: Record<string, string> = {};
      const documentElement = {
        dataset,
        style: {
          setProperty: (k: string, v: string) => {
            props[k] = v;
          },
        },
      };
      const matchMedia = (q: string) => ({
        matches: q.includes("dark") ? systemDark : !systemDark,
        addEventListener: vi.fn(),
      });
      vm.runInNewContext(scriptMatch![1]!, {
        document: { documentElement },
        location: { search },
        URLSearchParams,
        window: { matchMedia },
      });
      return { dataset, props };
    };

    for (const file of ["static/booting.html", "static/offline.html"]) {
      const html = readFileSync(join(root, file), "utf8");
      const bodyMatch = html.match(/body\s*\{([^}]*)\}/);
      expect(bodyMatch?.[1]).toBeTruthy();
      expect(bodyMatch?.[1]).not.toContain("overflow: hidden;");
      expect(bodyMatch?.[1]).toContain("overflow-y: auto;");
      expect(bodyMatch?.[1]).toContain("min-height: 100dvh;");
      expect(html).not.toContain("100vh");
      expect(bodyMatch?.[1]).toContain("padding: calc(var(--titlebar-h, 44px) + 16px) 20px 24px;");
      expect(bodyMatch?.[1]).toContain("font-optical-sizing: auto;");
      expect(bodyMatch?.[1]).toContain('"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"');
      expect(html).toContain('id="memento-app-icon"');
      expect(html).toContain("#7C3AED");
      expect(html).toContain("#EC4899");
      expect(html).toContain("#06B6D4");
      expect(html).toContain('fill="url(#memento-app-icon)"');
      const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/i);
      expect(styleMatch?.[1]).toBeTruthy();
      const style = styleMatch![1]!;
      expect(style).not.toMatch(/linear-gradient\(|radial-gradient\(/i);
      expect(style).not.toContain("cursor: pointer;");
      expect(style).toContain("cursor: default;");
      expect(style).toContain("border: 1px solid var(--border);");
      expect(style).toContain("text-wrap: balance;");
      expect(style).toContain("border-radius: 7.7px;");
      expect(style).toContain("box-shadow: 0 2px 8px -2px rgba(0, 0, 0, 0.18);");
      expect(style).toContain('"JetBrains Mono", "Roboto Mono"');
      expect(style).toContain('"Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono"');

      const inputMatch = style.match(/input\[type="url"\]\s*\{([^}]*)\}/);
      expect(inputMatch?.[1]).toContain("min-height: 42px;");
      const mainMatch = style.match(/\bmain\s*\{([^}]*)\}/);
      expect(mainMatch?.[1]).toContain("border: 1px solid var(--border);");
      expect(mainMatch?.[1]).not.toContain("border: 1px solid var(--border-strong);");
      const h1Match = style.match(/\bh1\s*\{([^}]*)\}/);
      expect(h1Match?.[1]).toContain("text-wrap: balance;");

      // Aurora light & dark (with aligned --surface-mute #1F1F22 and --accent-bg-hover #0062C4)
      expect(html).toContain("--bg: #F5F5F7;");
      expect(html).toContain("--card: #FFFFFF;");
      expect(html).toContain("--bg: #1C1C1E;");
      expect(html).toContain("--card: #242426;");
      expect(html).toContain("--fg: #1D1D1F;");
      expect(html).toContain("--fg: #F5F5F7;");
      expect(html).toContain("--fg2: #424245;");
      expect(html).toContain("--fg2: #E5E5EA;");
      expect(html).toContain("--muted: #6E6E73;");
      expect(html).toContain("--muted: #B6B6BC;");
      expect(html).toContain("--surface-mute: #F5F5F7;");
      expect(html).toContain("--surface-mute-hover: #E8E8ED;");
      expect(html).toContain("--surface-mute: #1F1F22;");
      expect(html).toContain("--surface-mute-hover: #3A3A3C;");
      expect(html).toContain("--border: rgba(0, 0, 0, 0.08);");
      expect(html).toContain("--border-strong: rgba(0, 0, 0, 0.145);");
      expect(html).toContain("--border: rgba(255, 255, 255, 0.10);");
      expect(html).toContain("--border-strong: rgba(255, 255, 255, 0.18);");
      expect(html).toContain("--accent: #0066CC;");
      expect(html).toContain("--accent-bg: #0071E3;");
      expect(html).toContain("--accent-bg-hover: #005BB5;");
      expect(html).toContain("--accent-bg-hover: #0062C4;");
      expect(html).toContain("--accent-ring: rgba(0, 113, 227, 0.18);");
      expect(html).toContain("--accent-ring: rgba(112, 188, 255, 0.26);");
      expect(html).toContain("rgba(0, 113, 227, 0.38)");
      expect(html).toContain("rgba(0, 91, 181, 0.48)");
      expect(html).toContain("--danger: #D70015;");
      expect(html).toContain("--danger: #FF8C82;");
      expect(html).toContain("height: var(--titlebar-h, 44px);");
      expect(html).not.toContain("filter: blur(95px)");
      expect(html).not.toContain('class="ambient"');
      expect(html).toContain("max-height: 140px;");
      expect(html).toContain("--accent: #70BCFF;");
      expect(html).not.toContain("--accent: #a594f9;");
      expect(html).not.toContain("--accent: #5B45C2;");
      expect(html).not.toContain("--accent: #a78bfa;");
      expect(html).toContain(':root[data-skin="aurora"][data-theme="dark"]');
      expect(html).toContain(':root[data-skin="arc"][data-theme="light"]');
      expect(html).toContain(':root[data-skin="arc"][data-theme="dark"]');
      expect(html).toContain(':root[data-skin="baseline"][data-theme="light"]');
      expect(html).toContain(':root[data-skin="baseline"][data-theme="dark"]');

      // Aurora dark block tokens
      const auroraDarkBlock = style.match(/:root\[data-skin="aurora"\]\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
      expect(auroraDarkBlock).toContain("--surface-mute: #1F1F22;");
      expect(auroraDarkBlock).toContain("--accent-bg-hover: #0062C4;");

      // Arc light 1:1 tokens
      const arcLightBlock = style.match(/:root\[data-skin="arc"\]\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] ?? "";
      for (const token of [
        "--bg: #F7F5F0;",
        "--card: #FFFFFF;",
        "--surface-mute: #F3EFE8;",
        "--surface-mute-hover: #EAE4DA;",
        "--fg: #1D1A16;",
        "--fg2: #433D36;",
        "--muted: #6A6258;",
        "--border: rgba(29, 26, 22, 0.085);",
        "--border-strong: rgba(29, 26, 22, 0.14);",
        "--accent: #BA4A00;",
        "--accent-bg: #C85103;",
        "--accent-bg-hover: #A64100;",
        "--accent-ring: rgba(200, 81, 3, 0.18);",
        "--danger: #D70015;",
        "--danger-soft: rgba(215, 0, 21, 0.09);",
      ]) {
        expect(arcLightBlock, `${file} arc light missing ${token}`).toContain(token);
      }

      // Arc dark 1:1 tokens
      const arcDarkBlock = style.match(/:root\[data-skin="arc"\]\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
      for (const token of [
        "--bg: #141311;",
        "--card: #23211E;",
        "--surface-mute: #1E1C19;",
        "--surface-mute-hover: #2E2B27;",
        "--fg: #FAF8F5;",
        "--fg2: #E6E1D9;",
        "--muted: #ACA49A;",
        "--border: rgba(255, 255, 255, 0.09);",
        "--border-strong: rgba(255, 255, 255, 0.16);",
        "--accent: #FFB05C;",
        "--accent-bg: #C85103;",
        "--accent-bg-hover: #DC5C09;",
        "--accent-ring: rgba(255, 176, 92, 0.26);",
        "--danger: #FF8C82;",
        "--danger-soft: rgba(255, 140, 130, 0.15);",
      ]) {
        expect(arcDarkBlock, `${file} arc dark missing ${token}`).toContain(token);
      }

      // Baseline light 1:1 tokens
      const baselineLightBlock = style.match(/:root\[data-skin="baseline"\]\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] ?? "";
      for (const token of [
        "--bg: #F4F8F6;",
        "--card: #FFFFFF;",
        "--surface-mute: #EDF4F0;",
        "--surface-mute-hover: #E1ECE6;",
        "--fg: #141F1B;",
        "--fg2: #31453D;",
        "--muted: #556D63;",
        "--border: rgba(20, 31, 27, 0.09);",
        "--border-strong: rgba(20, 31, 27, 0.15);",
        "--accent: #047857;",
        "--accent-bg: #047857;",
        "--accent-bg-hover: #065F46;",
        "--accent-ring: rgba(4, 120, 87, 0.18);",
        "--danger: #D70015;",
        "--danger-soft: rgba(215, 0, 21, 0.09);",
      ]) {
        expect(baselineLightBlock, `${file} baseline light missing ${token}`).toContain(token);
      }

      // Baseline dark 1:1 tokens
      const baselineDarkBlock = style.match(/:root\[data-skin="baseline"\]\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
      for (const token of [
        "--bg: #111614;",
        "--card: #202824;",
        "--surface-mute: #19201D;",
        "--surface-mute-hover: #29342E;",
        "--fg: #F3FAF7;",
        "--fg2: #DCECE5;",
        "--muted: #9CB4A9;",
        "--border: rgba(255, 255, 255, 0.095);",
        "--border-strong: rgba(255, 255, 255, 0.17);",
        "--accent: #4ADE9F;",
        "--accent-bg: #047857;",
        "--accent-bg-hover: #059669;",
        "--accent-ring: rgba(74, 222, 159, 0.25);",
        "--danger: #FF8C82;",
        "--danger-soft: rgba(255, 140, 130, 0.15);",
      ]) {
        expect(baselineDarkBlock, `${file} baseline dark missing ${token}`).toContain(token);
      }

      expect(html).toContain("border-radius: 10px;");
      expect(html).toContain("HarmonyOS Sans SC");
      expect(html).toContain("MiSans");
      expect(html).toContain("Source Han Sans SC");
      expect(html).toContain("memento:open-server-switch");

      // Query-driven pre-paint script: dark on light OS must NEVER flash white
      expect(runHeadScript(html, "?theme=dark&skin=arc&titlebar=48", false)).toEqual({
        dataset: { theme: "dark", skin: "arc" },
        props: { "--titlebar-h": "48px" },
      });
      // Explicit light on dark OS honors light + baseline skin + 44px titlebar
      expect(runHeadScript(html, "?theme=light&skin=baseline&titlebar=44", true)).toEqual({
        dataset: { theme: "light", skin: "baseline" },
        props: { "--titlebar-h": "44px" },
      });
      // Unset / system falls back to prefers-color-scheme and defaults skin to aurora
      expect(runHeadScript(html, "?theme=system", true)).toEqual({
        dataset: { theme: "dark", skin: "aurora" },
        props: {},
      });
      expect(runHeadScript(html, "", false)).toEqual({
        dataset: { theme: "light", skin: "aurora" },
        props: {},
      });
    }

    const bootingHtml = readFileSync(join(root, "static/booting.html"), "utf8");
    expect(bootingHtml).toContain('id="error-icon"');
    expect(bootingHtml).not.toContain(".spinner.stopped");
    expect(bootingHtml).toContain("bootUseCloud(nextUrl)");
    expect(bootingHtml).toContain("正在重试…");
    expect(bootingHtml).toContain("切换服务器");

    const offlineHtml = readFileSync(join(root, "static/offline.html"), "utf8");
    expect(offlineHtml).toContain("正在重连…");

    // booting.html and offline.html share 100% identical skin token blocks across all 3 skins x light/dark
    for (const selector of [
      ':root[data-skin="aurora"][data-theme="light"]',
      ':root[data-skin="aurora"][data-theme="dark"]',
      ':root[data-skin="arc"][data-theme="light"]',
      ':root[data-skin="arc"][data-theme="dark"]',
      ':root[data-skin="baseline"][data-theme="light"]',
      ':root[data-skin="baseline"][data-theme="dark"]',
    ]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`);
      const bBlock = bootingHtml.match(re)?.[1]?.trim();
      const oBlock = offlineHtml.match(re)?.[1]?.trim();
      expect(bBlock, `booting.html missing ${selector}`).toBeTruthy();
      expect(oBlock, `offline.html missing ${selector}`).toBe(bBlock);
    }

    // Static page query builders pass theme, skin, and platform/width-aware titlebar height
    expect(buildStaticPageAppearanceQuery({ dark: true, skin: "arc", windowWidth: 1280, platform: "win32" })).toEqual({
      theme: "dark",
      skin: "arc",
      titlebar: "48",
    });
    expect(buildStaticPageAppearanceQuery({ dark: false, skin: "baseline", windowWidth: 520, platform: "win32" })).toEqual({
      theme: "light",
      skin: "baseline",
      titlebar: "44",
    });
    expect(buildStaticPageAppearanceQuery({ dark: true, skin: "aurora", windowWidth: 1280, platform: "darwin" })).toEqual({
      theme: "dark",
      skin: "aurora",
      titlebar: "44",
    });
    expect(
      buildBootingPageQuery({
        defaultUrl: "https://mem.ihasy.com",
        locked: false,
        dark: true,
        skin: "arc",
        windowWidth: 1280,
        platform: "win32",
        extraQuery: { mode: "switch" },
      }),
    ).toMatchObject({
      defaultUrl: "https://mem.ihasy.com",
      locked: "0",
      theme: "dark",
      skin: "arc",
      titlebar: "48",
      mode: "switch",
    });
    expect(
      buildOfflinePageQuery({
        serverUrl: "https://mem.ihasy.com",
        serverOrigin: "https://mem.ihasy.com",
        embeddedUrl: "http://127.0.0.1:8770",
        embeddedAvailable: true,
        managedServerUrl: undefined,
        envServerUrl: undefined,
        savedConfigFile: "collector.json",
        defaultUrl: "https://mem.ihasy.com",
        dark: true,
        skin: "baseline",
        windowWidth: 520,
        platform: "win32",
      }),
    ).toMatchObject({
      server: "https://mem.ihasy.com",
      theme: "dark",
      skin: "baseline",
      titlebar: "44",
    });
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

    // 2) applyWindowMaterialTo applies solid theme+skin backgroundColor without transparent black flash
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

    applyWindowMaterialTo(fakeWinForMaterial, { dark: true, skin: "arc", glassEnabled: true });
    expect(setBgSpy).toHaveBeenCalledWith("#1A1917");
    applyWindowMaterialTo(fakeWinForMaterial, { dark: false, skin: "baseline", glassEnabled: true });
    expect(setBgSpy).toHaveBeenCalledWith("#FFFFFF");

    // buildMainWindowBaseOptions resolves background color from dark + skin when backgroundColor is omitted
    const arcDarkOpts = buildMainWindowBaseOptions({
      staticDir: join(root, "static"),
      baseDir: join(root, "dist"),
      dark: true,
      skin: "arc",
      glassEnabled: true,
    });
    expect(arcDarkOpts.backgroundColor).toBe("#1A1917");
    const baselineLightOpts = buildMainWindowBaseOptions({
      staticDir: join(root, "static"),
      baseDir: join(root, "dist"),
      dark: false,
      skin: "baseline",
      glassEnabled: true,
    });
    expect(baselineLightOpts.backgroundColor).toBe("#FFFFFF");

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

    // 5) App & tray menus align Chinese labels, macOS HIG items, dynamic copyright year, and avoid duplicate forceReload role
    chromeMocks.menuTemplates.length = 0;
    chromeMocks.setAboutPanelOptions.mockClear();
    installAppMenu({
      navItems: DESKTOP_NAV_ITEMS,
      switchServerLabel: SWITCH_SERVER_MENU_LABEL,
      navigateApp: async () => {},
      openServerSwitch: () => {},
      toggleButler: () => {},
      getWindow: () => undefined,
      onQuit: () => {},
    });
    if (process.platform === "darwin") {
      expect(chromeMocks.setAboutPanelOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          applicationName: "Memento",
          copyright: `Copyright © ${new Date().getFullYear()} Memento`,
        }),
      );
    }
    const appMenuTemplate = chromeMocks.menuTemplates[0] ?? [];
    const appMenuLabels = flattenMenuLabels(appMenuTemplate);
    const appMenuRoles = flattenMenuRoles(appMenuTemplate);
    expect(appMenuLabels).toContain("设置…");
    expect(appMenuLabels).not.toContain("首选项 / 个人设置");
    expect(appMenuLabels).toContain("粘贴并匹配样式");
    expect(appMenuRoles).toContain("pasteAndMatchStyle");
    expect(appMenuRoles).toContain("close");
    if (process.platform === "darwin") {
      expect(appMenuLabels).toContain("关闭窗口");
    }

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
      setTheme: (theme: "light" | "dark" | "system", skin?: "aurora" | "arc" | "baseline") => Promise<unknown>;
      setSkin: (skin: "aurora" | "arc" | "baseline") => Promise<unknown>;
      setOverlayDark: (active: boolean) => Promise<unknown>;
      onUpdateProgress: (cb: (payload: unknown) => void) => () => void;
      localServer: { bootUseCloud: (url?: string) => Promise<unknown> };
    };
    await exposed.setTheme("dark");
    expect(chromeMocks.ipcInvoke).toHaveBeenCalledWith("app:set-theme", "dark");
    await exposed.setTheme("dark", "arc");
    expect(chromeMocks.ipcInvoke).toHaveBeenCalledWith("app:set-theme", "dark", "arc");
    await exposed.setSkin("baseline");
    expect(chromeMocks.ipcInvoke).toHaveBeenCalledWith("app:set-skin", "baseline");
    await exposed.setOverlayDark(true);
    expect(chromeMocks.ipcInvoke).toHaveBeenCalledWith("app:set-overlay-dark", true);
    await exposed.setOverlayDark(false);
    expect(chromeMocks.ipcInvoke).toHaveBeenCalledWith("app:set-overlay-dark", false);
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
      backgroundColor: "#1C1C1E",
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

      // Flush immediately persists pending resize/move within the debounce window (e.g. on close / before-quit) without double-saving
      maximized = false;
      bEmitter.emit("move");
      await vi.advanceTimersByTimeAsync(50);
      expect(savedList).toHaveLength(1);
      expect(unbind.flush()).toBe(true);
      expect(savedList).toHaveLength(2);
      // Second flush or timer elapse does not duplicate the save
      expect(unbind.flush()).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(savedList).toHaveLength(2);

      // Flush while maximized cancels pending timer without overwriting normal bounds
      bEmitter.emit("resize");
      maximized = true;
      expect(unbind.flush()).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(savedList).toHaveLength(2);
      unbind();

      // main.ts flushes bounds persistence on both window close and before-quit
      const mainSrc = readFileSync(join(root, "src/main.ts"), "utf8");
      expect(mainSrc.match(/boundsPersistence\?\.flush\(\)/g)?.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bindMergedTitleBarResize initializes from narrow (<640px) vs wide (>=640px) window width and syncs overlay height immediately on narrow start", () => {
    // 1) Restored narrow Windows window (< 640px): syncs titleBarOverlay height to 44px immediately
    const narrowEmitter = new EventEmitter();
    let narrowWidth = 520;
    const setOverlayNarrow = vi.fn();
    const narrowWin = Object.assign(narrowEmitter, {
      isDestroyed: () => false,
      getBounds: () => ({ x: 0, y: 0, width: narrowWidth, height: 720 }),
      getContentSize: () => [narrowWidth, 720],
      setTitleBarOverlay: setOverlayNarrow,
    }) as unknown as Electron.BrowserWindow;

    const onCrossNarrow = vi.fn(() => updateWindowTitleBarOverlay(narrowWin, true, "win32"));
    bindMergedTitleBarResize(narrowWin, onCrossNarrow, "win32");
    expect(onCrossNarrow).toHaveBeenCalledTimes(1);
    expect(setOverlayNarrow).toHaveBeenLastCalledWith(expect.objectContaining({ height: 44 }));

    // Staying narrow (< 640) does NOT fire redundantly
    narrowWidth = 580;
    narrowEmitter.emit("resize");
    expect(onCrossNarrow).toHaveBeenCalledTimes(1);

    // Growing across 640px updates overlay to 48px
    narrowWidth = 720;
    narrowEmitter.emit("resize");
    expect(onCrossNarrow).toHaveBeenCalledTimes(2);
    expect(setOverlayNarrow).toHaveBeenLastCalledWith(expect.objectContaining({ height: 48 }));

    // Shrinking back below 640px drops overlay back to 44px
    narrowWidth = 600;
    narrowEmitter.emit("resize");
    expect(onCrossNarrow).toHaveBeenCalledTimes(3);
    expect(setOverlayNarrow).toHaveBeenLastCalledWith(expect.objectContaining({ height: 44 }));

    // 2) Wide Windows window (>= 640px): does NOT fire on init, only fires when crossing below 640px
    const wideEmitter = new EventEmitter();
    let wideWidth = 1280;
    const setOverlayWide = vi.fn();
    const wideWin = Object.assign(wideEmitter, {
      isDestroyed: () => false,
      getBounds: () => ({ x: 0, y: 0, width: wideWidth, height: 860 }),
      getContentSize: () => [wideWidth, 860],
      setTitleBarOverlay: setOverlayWide,
    }) as unknown as Electron.BrowserWindow;

    const onCrossWide = vi.fn(() => updateWindowTitleBarOverlay(wideWin, false, "win32"));
    bindMergedTitleBarResize(wideWin, onCrossWide, "win32");
    expect(onCrossWide).toHaveBeenCalledTimes(0);

    wideWidth = 900;
    wideEmitter.emit("resize");
    expect(onCrossWide).toHaveBeenCalledTimes(0);

    wideWidth = 560;
    wideEmitter.emit("resize");
    expect(onCrossWide).toHaveBeenCalledTimes(1);
    expect(setOverlayWide).toHaveBeenLastCalledWith(expect.objectContaining({ height: 44 }));

    wideWidth = 640;
    wideEmitter.emit("resize");
    expect(onCrossWide).toHaveBeenCalledTimes(2);
    expect(setOverlayWide).toHaveBeenLastCalledWith(expect.objectContaining({ height: 48 }));

    // 3) Non-Windows platforms are a clean no-op
    const macSpy = vi.fn();
    bindMergedTitleBarResize(narrowWin, macSpy, "darwin");
    expect(macSpy).not.toHaveBeenCalled();
  });

  it("buildTitleBarOverlay aligns Apple ink symbols across all 3 skins and honors forceLightSymbols override", () => {
    expect(buildTitleBarOverlay(false, 1280, "aurora")).toEqual({
      color: "#00000000",
      symbolColor: "#1D1D1F",
      height: 48,
    });
    expect(buildTitleBarOverlay(true, 1280, "aurora")).toEqual({
      color: "#00000000",
      symbolColor: "#F5F5F7",
      height: 48,
    });
    expect(buildTitleBarOverlay(false, 1280, "arc")).toEqual({
      color: "#00000000",
      symbolColor: "#1D1A16",
      height: 48,
    });
    expect(buildTitleBarOverlay(true, 1280, "arc")).toEqual({
      color: "#00000000",
      symbolColor: "#FAF8F5",
      height: 48,
    });
    expect(buildTitleBarOverlay(false, 520, "baseline")).toEqual({
      color: "#00000000",
      symbolColor: "#141F1B",
      height: 44,
    });
    expect(buildTitleBarOverlay(true, 520, "baseline")).toEqual({
      color: "#00000000",
      symbolColor: "#F3FAF7",
      height: 44,
    });

    // Full-screen dark media viewer forces light symbols (#F5F5F7) regardless of light theme or skin
    for (const skin of ["aurora", "arc", "baseline"] as const) {
      expect(buildTitleBarOverlay(false, 1280, skin, true)).toEqual({
        color: "#00000000",
        symbolColor: "#F5F5F7",
        height: 48,
      });
      expect(buildTitleBarOverlay(true, 520, skin, true)).toEqual({
        color: "#00000000",
        symbolColor: "#F5F5F7",
        height: 44,
      });
    }

    // updateWindowTitleBarOverlay forwards skin + forceLightSymbols on Windows and stays no-op elsewhere
    const setOverlay = vi.fn();
    const fakeWin = {
      isDestroyed: () => false,
      getContentSize: () => [960, 720],
      getBounds: () => ({ x: 0, y: 0, width: 960, height: 720 }),
      setTitleBarOverlay: setOverlay,
    } as unknown as Electron.BrowserWindow;

    updateWindowTitleBarOverlay(fakeWin, false, { platform: "win32", skin: "arc", forceLightSymbols: false });
    expect(setOverlay).toHaveBeenLastCalledWith({ color: "#00000000", symbolColor: "#1D1A16", height: 48 });

    updateWindowTitleBarOverlay(fakeWin, false, { platform: "win32", skin: "arc", forceLightSymbols: true });
    expect(setOverlay).toHaveBeenLastCalledWith({ color: "#00000000", symbolColor: "#F5F5F7", height: 48 });

    updateWindowTitleBarOverlay(fakeWin, false, { platform: "win32", skin: "baseline", forceLightSymbols: false });
    expect(setOverlay).toHaveBeenLastCalledWith({ color: "#00000000", symbolColor: "#141F1B", height: 48 });

    setOverlay.mockClear();
    updateWindowTitleBarOverlay(fakeWin, true, { platform: "darwin", skin: "arc", forceLightSymbols: true });
    expect(setOverlay).not.toHaveBeenCalled();
  });

  it("resolveMacTrafficLightPosition and bindMacTrafficLightResize center macOS traffic lights across the 640px bar breakpoint", () => {
    expect(resolveMacTrafficLightPosition(undefined)).toEqual({ x: 18, y: 18 });
    expect(resolveMacTrafficLightPosition(1280)).toEqual({ x: 18, y: 18 });
    expect(resolveMacTrafficLightPosition(640)).toEqual({ x: 18, y: 18 });
    expect(resolveMacTrafficLightPosition(639)).toEqual({ x: 18, y: 16 });
    expect(resolveMacTrafficLightPosition(420)).toEqual({ x: 18, y: 16 });

    if (process.platform === "darwin") {
      const narrowOpts = buildMainWindowBaseOptions({
        staticDir: join(root, "static"),
        baseDir: join(root, "dist"),
        dark: false,
        glassEnabled: true,
        bounds: { width: 520, height: 700 },
      });
      expect(narrowOpts.trafficLightPosition).toEqual({ x: 18, y: 16 });
      const wideOpts = buildMainWindowBaseOptions({
        staticDir: join(root, "static"),
        baseDir: join(root, "dist"),
        dark: false,
        glassEnabled: true,
        bounds: { width: 1200, height: 800 },
      });
      expect(wideOpts.trafficLightPosition).toEqual({ x: 18, y: 18 });
    }

    // Narrow start syncs immediately to { x: 18, y: 16 } and only re-applies on 640px crossings
    const emitter = new EventEmitter();
    let width = 540;
    const setPos = vi.fn();
    const macWin = Object.assign(emitter, {
      isDestroyed: () => false,
      getBounds: () => ({ x: 0, y: 0, width, height: 720 }),
      getContentSize: () => [width, 720],
      setWindowButtonPosition: setPos,
    }) as unknown as Electron.BrowserWindow;

    bindMacTrafficLightResize(macWin, "darwin");
    expect(setPos).toHaveBeenCalledTimes(1);
    expect(setPos).toHaveBeenLastCalledWith({ x: 18, y: 16 });

    width = 600;
    emitter.emit("resize");
    expect(setPos).toHaveBeenCalledTimes(1);

    width = 640;
    emitter.emit("resize");
    expect(setPos).toHaveBeenCalledTimes(2);
    expect(setPos).toHaveBeenLastCalledWith({ x: 18, y: 18 });

    width = 500;
    emitter.emit("resize");
    expect(setPos).toHaveBeenCalledTimes(3);
    expect(setPos).toHaveBeenLastCalledWith({ x: 18, y: 16 });

    // Non-macOS is a clean no-op
    const winSetPos = vi.fn();
    const winDummy = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      getBounds: () => ({ x: 0, y: 0, width: 500, height: 720 }),
      getContentSize: () => [500, 720],
      setWindowButtonPosition: winSetPos,
    }) as unknown as Electron.BrowserWindow;
    bindMacTrafficLightResize(winDummy, "win32");
    expect(winSetPos).not.toHaveBeenCalled();
  });

  it("registers app:set-overlay-dark IPC with origin guard, resets overlayDark on main-frame navigation, and tightens cache-clear timeout below reveal fallback", async () => {
    const handlers = new Map<string, (e: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    const allowedOrigin = "https://mem.ihasy.com";
    const guardedHandle: IpcHandleRegistrar = (channel, fn) => {
      handlers.set(channel, (e, ...args) => {
        if (!e.senderFrame?.url?.startsWith(allowedOrigin)) throw new Error("not allowed");
        return fn(e, ...args);
      });
    };

    let overlayDark = false;
    const setOverlay = vi.fn();
    const fakeWin = {
      isDestroyed: () => false,
      getContentSize: () => [1280, 860],
      getBounds: () => ({ x: 0, y: 0, width: 1280, height: 860 }),
      setTitleBarOverlay: setOverlay,
    } as unknown as Electron.BrowserWindow;

    registerAppMiscIpc(guardedHandle, {
      baseDir: join(root, "dist"),
      getConfig: () => ({ serverUrl: allowedOrigin }) as never,
      setConfig: () => {},
      saveConfig: async () => {},
      getOpenAtLogin: () => false,
      setOpenAtLogin: () => false,
      isGlassEnabled: () => true,
      applyWindowMaterial: () => {},
      setOverlayDark: (active) => {
        overlayDark = active === true;
        updateWindowTitleBarOverlay(fakeWin, false, {
          platform: "win32",
          skin: "arc",
          forceLightSymbols: overlayDark,
        });
        return overlayDark;
      },
      checkForUpdates: async () => {},
      captureSnapshot: async () => ({ ok: true }),
      showNotification: () => {},
    });

    const overlayHandler = handlers.get("app:set-overlay-dark");
    expect(overlayHandler).toBeTypeOf("function");

    const appEvent = { senderFrame: { url: `${allowedOrigin}/ask` } } as unknown as Electron.IpcMainInvokeEvent;
    const foreignEvent = { senderFrame: { url: "https://github.com/login" } } as unknown as Electron.IpcMainInvokeEvent;

    // Non-app origin rejected by fromApp guard
    expect(() => overlayHandler!(foreignEvent, true)).toThrow("not allowed");

    // Opening full-screen dark viewer flips Windows titlebar symbols to #F5F5F7; closing restores Arc light ink #1D1A16
    expect(overlayHandler!(appEvent, true)).toBe(true);
    expect(setOverlay).toHaveBeenLastCalledWith({ color: "#00000000", symbolColor: "#F5F5F7", height: 48 });
    expect(overlayHandler!(appEvent, false)).toBe(false);
    expect(setOverlay).toHaveBeenLastCalledWith({ color: "#00000000", symbolColor: "#1D1A16", height: 48 });
    // Non-boolean truthy inputs normalize strictly to false
    expect(overlayHandler!(appEvent, "yes")).toBe(false);

    // Navigation reset helper clears overlayDark on main-frame did-start-navigation and did-finish-load (ignoring subframes)
    const winEmitter = new EventEmitter();
    const wcEmitter = new EventEmitter();
    const navWin = Object.assign(winEmitter, {
      isDestroyed: () => false,
      webContents: Object.assign(wcEmitter, { isDestroyed: () => false }),
    }) as unknown as Electron.BrowserWindow;
    const onReset = vi.fn();
    const unbind = bindOverlayDarkNavigationReset(navWin, onReset);

    wcEmitter.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false, url: "https://embed.example" });
    expect(onReset).toHaveBeenCalledTimes(0);

    wcEmitter.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: `${allowedOrigin}/memory` });
    expect(onReset).toHaveBeenCalledTimes(1);

    wcEmitter.emit("did-finish-load");
    expect(onReset).toHaveBeenCalledTimes(2);

    unbind();
    wcEmitter.emit("did-finish-load");
    expect(onReset).toHaveBeenCalledTimes(2);

    // Main source keeps app:set-skin synced with updateTitleBarOverlay() and avoids blocking booting.html on cache clearing
    const mainSrc = readFileSync(join(root, "src/main.ts"), "utf8");
    const setSkinBlock = mainSrc.match(/handle\("app:set-skin"[\s\S]*?\n\s*\}\);/)?.[0] ?? "";
    expect(setSkinBlock).toContain("updateTitleBarOverlay();");
    expect(mainSrc).toContain("bindMacTrafficLightResize(win);");
    expect(mainSrc).toContain("bindOverlayDarkNavigationReset(win");

    // Cold-start blank window race protection: CLEAR_CACHE_TIMEOUT_MS < SHOW_WINDOW_FALLBACK_MS
    expect(CLEAR_CACHE_TIMEOUT_MS).toBeLessThanOrEqual(900);
    expect(CLEAR_CACHE_TIMEOUT_MS).toBeLessThan(SHOW_WINDOW_FALLBACK_MS);

    vi.useFakeTimers();
    try {
      const marker = join(tmpdir(), "cache-version");
      rmSync(marker, { force: true });
      const slowWin = {
        isDestroyed: () => false,
        webContents: {
          session: {
            clearCache: () => new Promise<void>(() => {}),
            clearStorageData: () => new Promise<void>(() => {}),
          },
        },
      } as unknown as Electron.BrowserWindow;
      const clearing = clearWebCacheOnNewVersion(slowWin);
      await vi.advanceTimersByTimeAsync(CLEAR_CACHE_TIMEOUT_MS + 10);
      await expect(clearing).resolves.toBe(true);
      rmSync(marker, { force: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
