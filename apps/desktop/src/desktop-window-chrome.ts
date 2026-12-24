import { app, BrowserWindow, dialog, Menu, MenuItem, nativeImage, utilityProcess } from "electron";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, release as osRelease } from "node:os";
import { join } from "node:path";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import type { EmbeddedProcessHandle } from "./embedded-server";
import {
  hasConfiguredServer,
  normalizeDesktopSkin,
  normalizeWindowBounds,
  resolveWindowBackgroundColor,
  type ContextMenuTemplateEntry,
  type DesktopSkin,
  type WindowBounds,
} from "./helpers";

/** Fallback delay before revealing a hidden-at-construct window if ready-to-show never fires. */
export const SHOW_WINDOW_FALLBACK_MS = 1_200;
/** Tighter budget (< SHOW_WINDOW_FALLBACK_MS) so version-upgrade cache clearing never exposes an unpainted window. */
export const CLEAR_CACHE_TIMEOUT_MS = 900;
export const DEFAULT_WINDOW_WIDTH = 1280;
export const DEFAULT_WINDOW_HEIGHT = 860;
export const MIN_WINDOW_WIDTH = 380;
export const MIN_WINDOW_HEIGHT = 520;

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Windows: no system title bar above the app's own top bar (like VS Code, Teams, the new Outlook). The
 * minimize / maximize / close buttons are drawn by Windows over the right end of the app's top bar
 * (titleBarOverlay, transparent so the bar shows through), the bar drags the window and snaps it like a
 * title bar, and the page keeps clear of the buttons with env(titlebar-area-*). Its height is the bar's:
 * 48 px, 44 px in a window narrower than 640 px (the page's sm breakpoint).
 */
export const MERGED_TITLE_BAR = process.platform === "win32";
export const IS_WIN11_PLUS = process.platform === "win32" && Number(osRelease().split(".")[2] ?? 0) >= 22000;
// Both macOS vibrancy and Windows 11 DWM Mica sit behind the opaque Apple-styled solid web canvas in globals.css.
// Disabling Windows 11 native Mica eliminates DWM swapchain/composition conflicts with virtual display adapters
// (e.g. OrayIddDriver / GameViewer) and older GPU drivers with zero visual difference.
export const NATIVE_GLASS_SUPPORTED = false;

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

/**
 * Hard-kill a child process tree by PID when graceful shutdown timed out:
 * POSIX sends `SIGKILL`, Windows runs hidden `taskkill /PID <pid> /T /F`.
 */
export function forceKillPid(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
  deps: {
    killFn?: (pid: number, signal: NodeJS.Signals | number) => void;
    spawnFn?: typeof spawn;
  } = {},
): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (platform === "win32") {
    try {
      const spawnImpl = deps.spawnFn ?? spawn;
      const killer = spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on?.("error", (err) => {
        logDesktopDiagIfUnexpected("window_chrome.force_kill_win32", err, { pid });
      });
      killer.unref?.();
      return true;
    } catch (err) {
      logDesktopDiagIfUnexpected("window_chrome.force_kill_win32", err, { pid });
      return false;
    }
  }
  try {
    const killImpl = deps.killFn ?? process.kill;
    killImpl(pid, "SIGKILL");
    return true;
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.force_kill_posix", err, { pid }, { extraExpectedCodes: ["ESRCH"] });
    return false;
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
  let childPid: number | undefined = child.pid;
  let exited = false;
  child.on("spawn", () => {
    if (typeof child.pid === "number" && child.pid > 0) {
      childPid = child.pid;
    }
  });
  child.on("exit", () => {
    exited = true;
  });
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
    forceKill: () => {
      if (exited) return;
      const pid = child.pid ?? childPid;
      if (!forceKillPid(pid)) {
        try {
          child.kill();
        } catch (err) {
          logDesktopDiagIfUnexpected("window_chrome.force_kill_fallback", err);
        }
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

export function resolveTitleBarHeight(width: number | undefined, platform: NodeJS.Platform = process.platform): 44 | 48 {
  if (platform !== "win32") return 44;
  return (width ?? DEFAULT_WINDOW_WIDTH) < 640 ? 44 : 48;
}

export function getWindowTitleBarWidth(w: BrowserWindow | undefined, fallbackWidth?: number): number {
  if (w && !w.isDestroyed()) {
    if (typeof w.getContentSize === "function") {
      const cw = w.getContentSize()[0];
      if (typeof cw === "number" && Number.isFinite(cw) && cw > 0) return cw;
    }
    if (typeof w.getBounds === "function") {
      const bw = w.getBounds().width;
      if (typeof bw === "number" && Number.isFinite(bw) && bw > 0) return bw;
    }
  }
  return fallbackWidth ?? DEFAULT_WINDOW_WIDTH;
}

const TITLEBAR_SYMBOL_BY_SKIN: Record<DesktopSkin, { dark: string; light: string }> = {
  aurora: { dark: "#F5F5F7", light: "#1D1D1F" },
  arc: { dark: "#FAF8F5", light: "#1D1A16" },
  baseline: { dark: "#F3FAF7", light: "#141F1B" },
};

export function buildTitleBarOverlay(
  dark: boolean,
  width?: number,
  skin: DesktopSkin = "aurora",
  forceLightSymbols = false,
): Electron.TitleBarOverlay {
  const resolvedSkin = normalizeDesktopSkin(skin);
  const symbolColor = forceLightSymbols
    ? "#F5F5F7"
    : dark
      ? TITLEBAR_SYMBOL_BY_SKIN[resolvedSkin].dark
      : TITLEBAR_SYMBOL_BY_SKIN[resolvedSkin].light;
  return {
    color: "#00000000",
    symbolColor,
    // The page's top bars are 48 px (44 px below its sm breakpoint) since 1d93ca89: the buttons match them
    height: (width ?? DEFAULT_WINDOW_WIDTH) < 640 ? 44 : 48,
  };
}

export function resolveMacTrafficLightPosition(width?: number): Electron.Point {
  // Web top bar is h-11 (44px) below 640px and h-12 (48px) at/above 640px;
  // 12px macOS traffic lights center vertically at y=16 (44px bar) and y=18 (48px bar).
  return {
    x: 18,
    y: (width ?? DEFAULT_WINDOW_WIDTH) < 640 ? 16 : 18,
  };
}

const appliedWindowMaterial = new WeakMap<BrowserWindow, string>();

export function applyWindowMaterialTo(
  w: BrowserWindow | undefined,
  opts: {
    backgroundColor?: string;
    dark?: boolean;
    skin?: DesktopSkin;
    glassEnabled: boolean;
    hardwareAccelerationDisabled?: boolean;
  },
): void {
  if (!w || w.isDestroyed()) return;
  const backgroundColor = opts.backgroundColor ?? resolveWindowBackgroundColor(Boolean(opts.dark), opts.skin);
  const glass = NATIVE_GLASS_SUPPORTED && opts.glassEnabled && !opts.hardwareAccelerationDisabled;
  const materialKey = `${process.platform}:${backgroundColor}:${glass ? "1" : "0"}`;
  if (appliedWindowMaterial.get(w) === materialKey) return;
  if (process.platform === "darwin") {
    try {
      w.setVibrancy(null);
      w.setBackgroundColor(backgroundColor);
      appliedWindowMaterial.set(w, materialKey);
    } catch (err) {
      logDesktopDiagIfUnexpected("window_chrome.apply_material_darwin", err);
    }
    return;
  }
  if (IS_WIN11_PLUS) {
    try {
      // Keep a theme-matched solid backdrop with backgroundMaterial="none" so Windows 11 DWM Mica
      // never conflicts with virtual displays or older GPU drivers behind our opaque web canvas.
      w.setBackgroundColor(backgroundColor);
      w.setBackgroundMaterial("none");
      appliedWindowMaterial.set(w, materialKey);
    } catch (err) {
      logDesktopDiagIfUnexpected("window_chrome.apply_material_win11", err);
    }
    return;
  }
  try {
    w.setBackgroundColor(backgroundColor);
    appliedWindowMaterial.set(w, materialKey);
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.apply_background", err);
  }
}

export function updateWindowTitleBarOverlay(
  w: BrowserWindow | undefined,
  dark: boolean,
  platformOrOpts:
    | NodeJS.Platform
    | {
        platform?: NodeJS.Platform;
        skin?: DesktopSkin;
        forceLightSymbols?: boolean;
      } = process.platform,
  skin?: DesktopSkin,
  forceLightSymbols?: boolean,
): void {
  const opts =
    typeof platformOrOpts === "string"
      ? { platform: platformOrOpts, skin, forceLightSymbols }
      : {
          platform: platformOrOpts.platform ?? process.platform,
          skin: platformOrOpts.skin ?? skin,
          forceLightSymbols: platformOrOpts.forceLightSymbols ?? forceLightSymbols,
        };
  if (opts.platform !== "win32" || !w || w.isDestroyed()) return;
  try {
    w.setTitleBarOverlay(
      buildTitleBarOverlay(dark, getWindowTitleBarWidth(w), opts.skin, Boolean(opts.forceLightSymbols)),
    );
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.titlebar_overlay", err);
  }
}

export function updateMacTrafficLightPosition(
  w: BrowserWindow | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "darwin" || !w || w.isDestroyed()) return;
  try {
    w.setWindowButtonPosition?.(resolveMacTrafficLightPosition(getWindowTitleBarWidth(w)));
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.traffic_light_position", err);
  }
}

export function bindMacTrafficLightResize(
  w: BrowserWindow,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "darwin") return;
  const boundsW = !w.isDestroyed() && typeof w.getBounds === "function" ? w.getBounds().width : undefined;
  const initialWidth =
    typeof boundsW === "number" && Number.isFinite(boundsW) && boundsW > 0
      ? Math.min(boundsW, getWindowTitleBarWidth(w, boundsW))
      : getWindowTitleBarWidth(w);
  let tall = initialWidth >= 640;
  if (!tall) {
    updateMacTrafficLightPosition(w, platform);
  }
  w.on("resize", () => {
    const now = getWindowTitleBarWidth(w) >= 640;
    if (now !== tall) {
      tall = now;
      updateMacTrafficLightPosition(w, platform);
    }
  });
}

/**
 * Automatically resets `overlayDark` whenever the main frame starts navigating or finishes loading,
 * so Windows titlebar symbols never stay stuck in light mode after leaving a full-screen dark viewer.
 */
export function bindOverlayDarkNavigationReset(w: BrowserWindow, onReset: () => void): () => void {
  let disposed = false;
  const wc = w.webContents;
  if (!wc || wc.isDestroyed()) return () => {};

  const handleStartNavigation = (
    details: Partial<Electron.WebContentsDidStartNavigationEventParams>,
    _url?: string,
    _isInPlace?: boolean,
    legacyIsMainFrame?: boolean,
  ) => {
    const isMainFrame =
      typeof details?.isMainFrame === "boolean"
        ? details.isMainFrame
        : typeof legacyIsMainFrame === "boolean"
          ? legacyIsMainFrame
          : true;
    if (isMainFrame) {
      onReset();
    }
  };

  const handleFinishLoad = () => {
    onReset();
  };

  const unbind = () => {
    if (disposed) return;
    disposed = true;
    if (!w.isDestroyed()) {
      w.removeListener("closed", unbind);
    }
    if (!wc.isDestroyed()) {
      wc.removeListener("did-start-navigation", handleStartNavigation);
      wc.removeListener("did-finish-load", handleFinishLoad);
    }
  };

  wc.on("did-start-navigation", handleStartNavigation);
  wc.on("did-finish-load", handleFinishLoad);
  w.once("closed", unbind);
  return unbind;
}

export function bindMergedTitleBarResize(
  w: BrowserWindow,
  onBreakpointCross: () => void,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") return;
  // The buttons' height follows the top bar's (44px below 640px, 48px at/above 640px).
  // Initialize from actual restored bounds/content width and sync immediately when starting narrow.
  const boundsW = !w.isDestroyed() && typeof w.getBounds === "function" ? w.getBounds().width : undefined;
  const initialWidth =
    typeof boundsW === "number" && Number.isFinite(boundsW) && boundsW > 0
      ? Math.min(boundsW, getWindowTitleBarWidth(w, boundsW))
      : getWindowTitleBarWidth(w);
  let tall = initialWidth >= 640;
  if (!tall) {
    onBreakpointCross();
  }
  w.on("resize", () => {
    const now = getWindowTitleBarWidth(w) >= 640;
    if (now !== tall) {
      tall = now;
      onBreakpointCross();
    }
  });
}

function pickTargetWorkArea(
  saved: WindowBounds | undefined,
  workAreas: readonly ScreenRect[],
  primaryWorkArea?: ScreenRect,
): ScreenRect | undefined {
  if (!workAreas.length) return primaryWorkArea;
  if (saved && saved.x !== undefined && saved.y !== undefined) {
    let bestArea: ScreenRect | undefined;
    let bestOverlap = 0;
    for (const area of workAreas) {
      const overlapX = Math.max(0, Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x));
      const overlapY = Math.max(0, Math.min(saved.y + saved.height, area.y + area.height) - Math.max(saved.y, area.y));
      const overlap = overlapX * overlapY;
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestArea = area;
      }
    }
    if (bestArea) return bestArea;
  }
  return primaryWorkArea ?? workAreas[0];
}

/**
 * Clamp persisted window bounds against available displays' `workArea` rects so the window
 * never restores off-screen (e.g. after unplugging a secondary monitor) or larger than the display.
 */
export function clampWindowBoundsToWorkAreas(
  saved: WindowBounds | undefined,
  workAreas: readonly ScreenRect[],
  primaryWorkArea?: ScreenRect,
): WindowBounds {
  const targetArea = pickTargetWorkArea(saved, workAreas, primaryWorkArea);
  if (!targetArea) {
    return {
      width: saved ? Math.max(MIN_WINDOW_WIDTH, Math.round(saved.width)) : DEFAULT_WINDOW_WIDTH,
      height: saved ? Math.max(MIN_WINDOW_HEIGHT, Math.round(saved.height)) : DEFAULT_WINDOW_HEIGHT,
      ...(saved && saved.x !== undefined && saved.y !== undefined ? { x: Math.round(saved.x), y: Math.round(saved.y) } : {}),
    };
  }

  const maxW = Math.max(MIN_WINDOW_WIDTH, Math.round(targetArea.width));
  const maxH = Math.max(MIN_WINDOW_HEIGHT, Math.round(targetArea.height));
  const width = Math.min(maxW, Math.max(MIN_WINDOW_WIDTH, Math.round(saved?.width ?? DEFAULT_WINDOW_WIDTH)));
  const height = Math.min(maxH, Math.max(MIN_WINDOW_HEIGHT, Math.round(saved?.height ?? DEFAULT_WINDOW_HEIGHT)));

  if (!saved || saved.x === undefined || saved.y === undefined) {
    return { width, height };
  }

  const minX = Math.round(targetArea.x);
  const maxX = Math.round(targetArea.x) + Math.max(0, Math.round(targetArea.width) - width);
  const minY = Math.round(targetArea.y);
  const maxY = Math.round(targetArea.y) + Math.max(0, Math.round(targetArea.height) - height);
  const x = Math.min(maxX, Math.max(minX, Math.round(saved.x)));
  const y = Math.min(maxY, Math.max(minY, Math.round(saved.y)));
  return { width, height, x, y };
}

export const DESKTOP_APP_ACTIVE_MIN_BLUR_MS = 30_000;

export interface AppActiveDispatchGate {
  /** Record that the window lost focus / hid / minimized (keeps the earliest inactive timestamp until refocused). */
  noteBlurred: (nowMs?: number) => void;
  /** Record an OS resume from sleep or screen unlock so the next focus immediately dispatches `memento_app_active`. */
  noteSystemWake: () => void;
  /**
   * Consume focus and return true only when returning from OS sleep/unlock OR after a long blur (`>= minBlurMs`).
   * Quick Alt/Cmd-Tab switches return false to avoid triggering SSE reconnect storms.
   */
  consumeFocusShouldDispatch: (nowMs?: number) => boolean;
  /** Reset gate state (e.g. when a new BrowserWindow is created). */
  reset: () => void;
}

export function createAppActiveDispatchGate(
  minBlurMs = DESKTOP_APP_ACTIVE_MIN_BLUR_MS,
  now: () => number = Date.now,
): AppActiveDispatchGate {
  let blurredAt: number | null = null;
  let pendingSystemWake = false;
  return {
    noteBlurred(nowMs = now()) {
      if (blurredAt === null) {
        blurredAt = nowMs;
      }
    },
    noteSystemWake() {
      pendingSystemWake = true;
    },
    consumeFocusShouldDispatch(nowMs = now()) {
      const fromSystemWake = pendingSystemWake;
      const longBlur = blurredAt !== null && nowMs - blurredAt >= minBlurMs;
      pendingSystemWake = false;
      blurredAt = null;
      return fromSystemWake || longBlur;
    },
    reset() {
      blurredAt = null;
      pendingSystemWake = false;
    },
  };
}

export interface WindowBoundsPersistenceHandle {
  (): void;
  /** Immediately persist any pending debounced resize/move bounds without waiting for the debounce timer. */
  flush: () => boolean;
  /** Remove resize/move/closed listeners and cancel any pending timer. */
  dispose: () => void;
}

/**
 * Persists normal (non-minimized, non-maximized, non-fullscreen) window bounds debounced on resize/move.
 * Exposes `flush()` so `close` / `before-quit` handlers never drop geometry changes made within the debounce window.
 */
export function bindWindowBoundsPersistence(
  w: BrowserWindow,
  onSave: (bounds: WindowBounds) => void,
  debounceMs = 400,
): WindowBoundsPersistenceHandle {
  let timer: NodeJS.Timeout | null = null;
  let disposed = false;

  const saveCurrentBounds = (): boolean => {
    if (disposed || w.isDestroyed()) return false;
    if (w.isMinimized() || w.isMaximized() || (typeof w.isFullScreen === "function" && w.isFullScreen())) {
      return false;
    }
    const raw = typeof w.getNormalBounds === "function" ? w.getNormalBounds() : w.getBounds();
    const normalized = normalizeWindowBounds(raw);
    if (!normalized) return false;
    onSave(normalized);
    return true;
  };

  const scheduleSave = () => {
    if (disposed || w.isDestroyed()) return;
    if (w.isMinimized() || w.isMaximized() || (typeof w.isFullScreen === "function" && w.isFullScreen())) {
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      saveCurrentBounds();
    }, debounceMs);
    timer.unref?.();
  };

  const flush = (): boolean => {
    if (!timer) return false;
    clearTimeout(timer);
    timer = null;
    return saveCurrentBounds();
  };

  const unbind = () => {
    if (disposed) return;
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!w.isDestroyed()) {
      w.removeListener("resize", scheduleSave);
      w.removeListener("move", scheduleSave);
      w.removeListener("closed", unbind);
    }
  };

  w.on("resize", scheduleSave);
  w.on("move", scheduleSave);
  w.once("closed", unbind);
  return Object.assign(unbind, { flush, dispose: unbind });
}

/**
 * Hide a window cleanly to tray. On macOS, calling `hide()` while in native full-screen leaves
 * a black empty Space behind; exit full-screen first and hide on `leave-full-screen` (with a
 * short fallback timer so hiding never stalls if macOS drops the event).
 */
export function hideWindowToTray(
  w: BrowserWindow | undefined,
  platform: NodeJS.Platform = process.platform,
  fallbackMs = 800,
): void {
  if (!w || w.isDestroyed()) return;
  if (platform === "darwin" && typeof w.isFullScreen === "function" && w.isFullScreen()) {
    let hidden = false;
    let fallbackTimer: NodeJS.Timeout | null = null;
    const finishHide = () => {
      if (hidden) return;
      hidden = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (!w.isDestroyed()) {
        w.removeListener("leave-full-screen", finishHide);
        w.hide();
      }
    };
    const clearOnClosed = () => {
      hidden = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
    w.once("leave-full-screen", finishHide);
    w.once("closed", clearOnClosed);
    fallbackTimer = setTimeout(finishHide, fallbackMs);
    fallbackTimer.unref?.();
    w.setFullScreen(false);
    return;
  }
  w.hide();
}

export function buildMainWindowBaseOptions(opts: {
  staticDir: string;
  baseDir: string;
  backgroundColor?: string;
  dark: boolean;
  skin?: DesktopSkin;
  glassEnabled: boolean;
  hardwareAccelerationDisabled?: boolean;
  bounds?: WindowBounds;
}): Omit<Electron.BrowserWindowConstructorOptions, "show"> {
  const width = opts.bounds?.width ?? DEFAULT_WINDOW_WIDTH;
  const height = opts.bounds?.height ?? DEFAULT_WINDOW_HEIGHT;
  const backgroundColor = opts.backgroundColor ?? resolveWindowBackgroundColor(opts.dark, opts.skin);
  return {
    width,
    height,
    ...(opts.bounds?.x !== undefined && opts.bounds?.y !== undefined ? { x: opts.bounds.x, y: opts.bounds.y } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: "Memento",
    icon: getWindowIcon(opts.staticDir),
    // Solid theme-matched canvas across macOS, Windows 11 and Linux (eliminates Windows 11 transparent black frame before paint
    // and avoids Windows 11 DWM Mica composition crashes on virtual display / legacy GPU setups).
    backgroundColor,
    ...(IS_WIN11_PLUS
      ? {
          backgroundMaterial: "none" as const,
        }
      : {}),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : MERGED_TITLE_BAR ? "hidden" : "default",
    ...(MERGED_TITLE_BAR ? { titleBarOverlay: buildTitleBarOverlay(opts.dark, width, opts.skin) } : {}),
    trafficLightPosition: process.platform === "darwin" ? resolveMacTrafficLightPosition(width) : undefined,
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

/** Clears HTTP & Service Worker static caches once on the first launch of a new app version (preserving login cookies/localStorage). */
export async function clearWebCacheOnNewVersion(
  w: BrowserWindow | undefined,
  timeoutMs = CLEAR_CACHE_TIMEOUT_MS,
): Promise<boolean> {
  const marker = join(app.getPath("userData"), "cache-version");
  let last = "";
  try {
    last = readFileSync(marker, "utf8").trim();
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.read_cache_version", err);
  }
  const currentVersion = app.getVersion();
  if (last === currentVersion || !w || w.isDestroyed()) return false;
  const session = w.webContents?.session;
  if (!session) return false;

  const tasks: Promise<unknown>[] = [];
  if (typeof session.clearCache === "function") {
    tasks.push(Promise.resolve(session.clearCache()).catch(() => {}));
  }
  if (typeof session.clearStorageData === "function") {
    // Only clear SW static CacheStorage (never cookies or localStorage, so permanent login stays intact).
    tasks.push(Promise.resolve(session.clearStorageData({ storages: ["cachestorage"] })).catch(() => {}));
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.all(tasks),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(200, timeoutMs));
        timer.unref?.();
      }),
    ]);
    writeFileSync(marker, currentVersion);
    return true;
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.clear_cache_new_version", err);
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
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
 * Imperceptible 1-frame opacity tick that forces Chromium's non-OSR macOS Metal/CALayer compositor
 * to commit a fresh surface frame after hide/sleep/unlock without reloading or disrupting fixed elements.
 */
export const COMPOSITOR_REPAINT_NUDGE_SCRIPT = `(() => {
  try {
    const body = document.body;
    if (!body) return false;
    const prev = body.style.opacity;
    body.style.opacity = "0.999";
    void body.offsetHeight;
    const restore = () => { body.style.opacity = prev; };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(restore);
    } else {
      setTimeout(restore, 16);
    }
    return true;
  } catch {
    return false;
  }
})()`;

/**
 * Gently nudges Chromium's compositor to submit a fresh frame on a visible non-OSR window
 * (e.g. macOS after hide-to-tray, unlock-screen, display wake, or uniform blank-frame detection).
 */
export function nudgeWindowRepaint(w: BrowserWindow | undefined): boolean {
  if (!w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) return false;
  const wc = w.webContents;
  if (!wc || wc.isDestroyed() || typeof wc.executeJavaScript !== "function") return false;
  try {
    void wc.executeJavaScript(COMPOSITOR_REPAINT_NUDGE_SCRIPT).catch(() => {});
    return true;
  } catch (err) {
    logDesktopDiagIfUnexpected("window_chrome.nudge_repaint", err);
    return false;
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
