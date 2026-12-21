import { app, BrowserWindow, dialog, Menu, MenuItem, nativeImage, utilityProcess } from "electron";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, release as osRelease } from "node:os";
import { join } from "node:path";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import type { EmbeddedProcessHandle } from "./embedded-server";
import { hasConfiguredServer, type ContextMenuTemplateEntry } from "./helpers";

/** Fallback delay before revealing a hidden-at-construct window if ready-to-show never fires. */
export const SHOW_WINDOW_FALLBACK_MS = 1_200;

/**
 * Windows: no system title bar above the app's own top bar (like VS Code, Teams, the new Outlook). The
 * minimize / maximize / close buttons are drawn by Windows over the right end of the app's top bar
 * (titleBarOverlay, transparent so the bar shows through), the bar drags the window and snaps it like a
 * title bar, and the page keeps clear of the buttons with env(titlebar-area-*). Its height is the bar's:
 * 48 px, 44 px in a window narrower than 640 px (the page's sm breakpoint).
 */
export const MERGED_TITLE_BAR = process.platform === "win32";
export const IS_WIN11_PLUS = process.platform === "win32" && Number(osRelease().split(".")[2] ?? 0) >= 22000;
// macOS sidebar vibrancy paints an OS grey tint that clashes with the light/dark main canvas (tried in 1.0.127 & 1.0.156).
// Keep macOS unified solid matching the app theme; native window material stays opt-in for Windows 11 Mica only.
export const NATIVE_GLASS_SUPPORTED = IS_WIN11_PLUS;

/** Origins we recently switched away from (TTL): lingering 401 redirects to them never open an external browser. */
export class RecentOriginTracker {
  private readonly entries = new Map<string, number>();

  constructor(private readonly ttlMs = 30_000) {}

  record(origins: string[]): void {
    const now = Date.now();
    for (const [k, ts] of this.entries.entries()) {
      if (now - ts > this.ttlMs) this.entries.delete(k);
    }
    for (const origin of origins) {
      if (origin) this.entries.set(origin, now);
    }
  }

  getRecent(): string[] {
    const now = Date.now();
    const out: string[] = [];
    for (const [origin, ts] of this.entries.entries()) {
      if (now - ts > this.ttlMs) {
        this.entries.delete(origin);
      } else {
        out.push(origin);
      }
    }
    return out;
  }
}

/** Zero-Docker embedded server process spawner via Electron utilityProcess. */
export function spawnEmbeddedServerProcess(
  entry: string,
  env: NodeJS.ProcessEnv,
  onLog: (line: string) => void,
  cwd?: string,
): EmbeddedProcessHandle {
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
      } catch (err) {
        logDesktopDiagIfUnexpected("window_chrome.kill_embedded_child", err);
      }
    },
    onExit: (cb) => {
      child.on("exit", (code) => cb(code));
    },
  };
}

export function resolveEmbeddedBundleDir(baseDir: string): string {
  if (app.isPackaged) return join(process.resourcesPath, "embedded");
  const devEmbedded = join(baseDir, "..", "dist-embedded");
  return existsSync(devEmbedded) ? devEmbedded : baseDir;
}

export function findSavedCollectorConfigFile(): string | undefined {
  const dir = join(homedir(), ".memento");
  for (const name of ["collector.json", "config.json", "config.toml"]) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    try {
      if (hasConfiguredServer(readFileSync(file, "utf8"))) return name;
    } catch (err) {
      logDesktopDiagIfUnexpected("window_chrome.read_saved_config", err, { file: name });
    }
  }
  return undefined;
}

export function hasSavedCollectorConfig(): boolean {
  return Boolean(findSavedCollectorConfigFile());
}

export function getWindowIcon(staticDir: string): Electron.NativeImage | undefined {
  if (process.platform === "darwin") return undefined;
  const preferred = join(staticDir, process.platform === "win32" ? "icon.ico" : "icon.png");
  const img = nativeImage.createFromPath(preferred);
  if (!img.isEmpty()) return img;
  const fallback = nativeImage.createFromPath(join(staticDir, "icon.png"));
  return fallback.isEmpty() ? undefined : fallback;
}

export function buildTitleBarOverlay(dark: boolean, width?: number): Electron.TitleBarOverlay {
  return {
    color: "#00000000",
    symbolColor: dark ? "#F5F4FA" : "#14121E",
    // The page's top bars are 48 px (44 px below its sm breakpoint) since 1d93ca89: the buttons match them
    height: (width ?? 1280) < 640 ? 44 : 48,
  };
}

const appliedWindowMaterial = new WeakMap<BrowserWindow, string>();

export function applyWindowMaterialTo(
  w: BrowserWindow | undefined,
  opts: { backgroundColor: string; glassEnabled: boolean; hardwareAccelerationDisabled?: boolean },
): void {
  if (!w || w.isDestroyed()) return;
  const glass = NATIVE_GLASS_SUPPORTED && opts.glassEnabled && !opts.hardwareAccelerationDisabled;
  const materialKey = `${process.platform}:${opts.backgroundColor}:${glass ? "1" : "0"}`;
  if (appliedWindowMaterial.get(w) === materialKey) return;
  if (process.platform === "darwin") {
    try {
      w.setVibrancy(null);
      w.setBackgroundColor(opts.backgroundColor);
      appliedWindowMaterial.set(w, materialKey);
    } catch (err) {
      logDesktopDiagIfUnexpected("window_chrome.apply_material_darwin", err);
    }
    return;
  }
  if (IS_WIN11_PLUS) {
    try {
      // Keep a theme-matched solid backdrop instead of "#00000000" so the client area
      // never flashes a transparent black rectangle before first paint.
      w.setBackgroundColor(opts.backgroundColor);
      w.setBackgroundMaterial(glass ? "mica" : "none");
      appliedWindowMaterial.set(w, materialKey);
    } catch (err) {
      logDesktopDiagIfUnexpected("window_chrome.apply_material_win11", err);
    }
    return;
  }
  try {
    w.setBackgroundColor(opts.backgroundColor);
    appliedWindowMaterial.set(w, materialKey);
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.apply_background", err);
  }
}

export function updateWindowTitleBarOverlay(w: BrowserWindow | undefined, dark: boolean): void {
  if (!MERGED_TITLE_BAR || !w || w.isDestroyed()) return;
  try {
    w.setTitleBarOverlay(buildTitleBarOverlay(dark, w.getContentSize()[0]));
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.titlebar_overlay", err);
  }
}

export function bindMergedTitleBarResize(w: BrowserWindow, onBreakpointCross: () => void): void {
  if (!MERGED_TITLE_BAR) return;
  // The buttons' height follows the top bar's (it's lower in a narrow window)
  let tall = true;
  w.on("resize", () => {
    const now = (w.isDestroyed() ? 1280 : w.getContentSize()[0] ?? 1280) >= 640;
    if (now !== tall) {
      tall = now;
      onBreakpointCross();
    }
  });
}

export function buildMainWindowBaseOptions(opts: {
  staticDir: string;
  baseDir: string;
  backgroundColor: string;
  dark: boolean;
  glassEnabled: boolean;
  hardwareAccelerationDisabled?: boolean;
}): Omit<Electron.BrowserWindowConstructorOptions, "show"> {
  const useNativeGlass = NATIVE_GLASS_SUPPORTED && opts.glassEnabled && !opts.hardwareAccelerationDisabled;
  return {
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 520,
    title: "Memento",
    icon: getWindowIcon(opts.staticDir),
    // Solid theme-matched canvas across macOS, Windows 11 and Linux (eliminates Windows 11 transparent black frame before paint).
    backgroundColor: opts.backgroundColor,
    ...(IS_WIN11_PLUS
      ? {
          backgroundMaterial: useNativeGlass ? "mica" : "none",
        }
      : {}),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : MERGED_TITLE_BAR ? "hidden" : "default",
    ...(MERGED_TITLE_BAR ? { titleBarOverlay: buildTitleBarOverlay(opts.dark, 1280) } : {}),
    trafficLightPosition: process.platform === "darwin" ? { x: 18, y: 18 } : undefined,
    // Windows / Linux: the default File-Edit-View menu adds nothing to the web UI and its
    // bottom edge shows as a dark line under it. Hidden, it still answers Alt and its shortcuts.
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(opts.baseDir, "preload.cjs"),
      additionalArguments: NATIVE_GLASS_SUPPORTED ? ["--memento-native-glass"] : [],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: true,
    },
  };
}

/** Clears the web cache on the first start of each app version (it used to be cleared on every start). */
export function clearWebCacheOnNewVersion(w: BrowserWindow | undefined): void {
  const marker = join(app.getPath("userData"), "cache-version");
  let last = "";
  try {
    last = readFileSync(marker, "utf8").trim();
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.read_cache_version", err);
  }
  if (last === app.getVersion() || !w || w.isDestroyed()) return;
  w.webContents.session
    .clearCache()
    .then(() => writeFileSync(marker, app.getVersion()))
    .catch(() => {});
}

export function showNativeMessageBox(
  options: Electron.MessageBoxOptions,
  parentWindow: BrowserWindow | null | undefined,
  fallbackWindow: BrowserWindow | undefined,
): Promise<Electron.MessageBoxReturnValue> {
  const owner =
    parentWindow && !parentWindow.isDestroyed()
      ? parentWindow
      : fallbackWindow && !fallbackWindow.isDestroyed()
        ? fallbackWindow
        : undefined;
  const normalized: Electron.MessageBoxOptions = {
    type: options.type ?? "info",
    buttons: options.buttons && options.buttons.length > 0 ? options.buttons : ["好"],
    ...options,
  };
  return owner ? dialog.showMessageBox(owner, normalized) : dialog.showMessageBox(normalized);
}

/**
 * Sets up a safety fallback timer so a hidden-at-construct window always reveals even if
 * `ready-to-show` never fires, and returns the idempotent `reveal` callback for `once("ready-to-show")`.
 */
export function setupWindowRevealFallback(created: BrowserWindow, fallbackMs: number): () => void {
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
  created.once("show", () => {
    revealed = true;
    clearFallback();
  });
  created.once("closed", clearFallback);
  fallbackTimer = setTimeout(reveal, fallbackMs);
  fallbackTimer.unref?.();
  return reveal;
}

export function syncWindowInactiveAttribute(w: BrowserWindow | undefined, inactive: boolean): void {
  if (!w || w.isDestroyed()) return;
  const wc = w.webContents;
  if (!wc || wc.isDestroyed()) return;
  const script = inactive
    ? 'document.documentElement.setAttribute("data-desktop-inactive","1");true;'
    : 'document.documentElement.removeAttribute("data-desktop-inactive");true;';
  try {
    void wc.executeJavaScript(script).catch(() => {});
  } catch {
    // Window or webContents may be tearing down or still initializing; did-finish-load re-syncs cleanly.
  }
}

/**
 * Requests a compositor repaint on a visible BrowserWindow after a GPU process reset so
 * stale blank surfaces refresh cleanly (no-op when unsupported or destroyed).
 */
export function invalidateWindowSurface(w: BrowserWindow | undefined): boolean {
  if (!w || w.isDestroyed()) return false;
  const wc = w.webContents;
  if (!wc || wc.isDestroyed() || typeof wc.invalidate !== "function") return false;
  try {
    wc.invalidate();
    return true;
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.invalidate_surface", err);
    return false;
  }
}

/**
 * Toggles `data-desktop-inactive="1"` on the renderer's `<html>` element whenever the Electron window
 * is hidden (e.g. minimized to tray), minimized, or blurred, and clears it immediately on show/restore/focus
 * so Chromium's GPU compositor pauses infinite CSS animations in the background.
 */
export function bindWindowActivityThrottling(w: BrowserWindow): () => void {
  let disposed = false;
  const markInactive = () => syncWindowInactiveAttribute(w, true);
  const markActive = () => syncWindowInactiveAttribute(w, false);
  const syncCurrentState = () => {
    if (w.isDestroyed()) return;
    const inactive = !w.isVisible() || w.isMinimized() || !w.isFocused();
    syncWindowInactiveAttribute(w, inactive);
  };

  const unbind = () => {
    if (disposed) return;
    disposed = true;
    if (w.isDestroyed()) return;
    w.removeListener("hide", markInactive);
    w.removeListener("minimize", markInactive);
    w.removeListener("blur", markInactive);
    w.removeListener("show", markActive);
    w.removeListener("restore", markActive);
    w.removeListener("focus", markActive);
    w.removeListener("closed", unbind);
    if (w.webContents && !w.webContents.isDestroyed()) {
      w.webContents.removeListener("did-finish-load", syncCurrentState);
    }
  };

  w.on("hide", markInactive);
  w.on("minimize", markInactive);
  w.on("blur", markInactive);
  w.on("show", markActive);
  w.on("restore", markActive);
  w.on("focus", markActive);
  w.once("closed", unbind);
  w.webContents?.on("did-finish-load", syncCurrentState);

  return unbind;
}

export function popupContextMenuItems(w: BrowserWindow | undefined, items: readonly ContextMenuTemplateEntry[]): void {
  if (!w || w.isDestroyed()) return;
  const menu = new Menu();
  for (const entry of items) {
    if ("type" in entry) {
      menu.append(new MenuItem({ type: "separator" }));
    } else {
      menu.append(new MenuItem({ label: entry.label, role: entry.role }));
    }
  }
  if (menu.items.length > 0) {
    menu.popup({ window: w });
  }
}
