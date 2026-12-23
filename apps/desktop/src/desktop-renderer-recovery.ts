import {
  powerMonitor as electronPowerMonitor,
  screen as electronScreen,
  type BrowserWindow,
  type Details,
  type RenderProcessGoneDetails,
} from "electron";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { logDesktopDiagIfUnexpected } from "./diag-log";

export const GPU_FALLBACK_FILENAME = "gpu-fallback.json";
export const GPU_CRASH_WINDOW_MS = 10 * 60 * 1_000;
export const GPU_CRASH_THRESHOLD = 2;
export const GPU_FALLBACK_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const RENDERER_CRASH_WINDOW_MS = 30 * 60 * 1_000;
export const RENDERER_STABILIZE_THRESHOLD = 2;
export const RENDERER_SOFTWARE_THRESHOLD = 4;
export const MAX_LOCAL_CRASH_DUMPS = 5;

export const RECOVERY_WINDOW_MS = 60_000;
export const MAX_AUTO_RECOVERIES_PER_WINDOW = 3;
export const RENDERER_CRASH_DELAYS_MS = [350, 1_500, 3_000] as const;
export const UNRESPONSIVE_GRACE_MS = 25_000;
export const UNRESPONSIVE_PING_TIMEOUT_MS = 3_000;

export const HTTP_5XX_RETRY_DELAY_MS = 1_500;
export const HTTP_5XX_WINDOW_MS = 30_000;
export const HTTP_5XX_MAX_CONSECUTIVE_RETRIES = 2;

export const DID_FAIL_LOAD_RETRY_DELAY_MS = 1_000;
export const DID_FAIL_LOAD_RETRY_WINDOW_MS = 30_000;

export const BLANK_PROBE_COOLDOWN_MS = 10_000;
export const BLANK_PROBE_TIMEOUT_MS = 1_500;
export const BLANK_CONFIRM_DELAY_MS = 1_500;
export const RESUME_BLANK_CHECK_DELAY_MS = 1_800;
export const DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS = 3_000;
export const WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS = 1_500;
export const DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS = 1_200;
export const GPU_RESET_BLANK_CHECK_DELAY_MS = 1_200;
export const FOREGROUND_BLANK_WATCHDOG_MS = 300_000;
export const CLEAR_CACHE_TIMEOUT_MS = 3_000;
export const STUCK_LOADING_SHELL_MS = 15_000;
export const COMPOSITOR_PROBE_TIMEOUT_MS = 1_500;
export const MAC_NORMAL_DISABLE_FEATURES = "MacWebContentsOcclusion";
export const MAC_STABILIZED_DISABLE_FEATURES = "MacWebContentsOcclusion,SkiaGraphite";

const CLOCK_SKEW_TOLERANCE_MS = 60_000;

export type GraphicsStabilityMode = "normal" | "stabilized" | "software";

export interface GpuFallbackState {
  disableHardwareAcceleration: boolean;
  /** Tiered graphics stability mode: normal -> stabilized (Stage 1) -> software (Stage 2). */
  stabilityMode?: GraphicsStabilityMode;
  appVersion: string;
  updatedAt: number;
  recentCrashTimestamps?: number[];
  recentRendererCrashTimestamps?: number[];
}

export interface GpuCrashRecordResult {
  crashCount: number;
  fallbackEnabled: boolean;
  stabilityMode: GraphicsStabilityMode;
  newlyEnabled: boolean;
  persisted: boolean;
}

export interface RendererCrashRecordResult {
  crashCount: number;
  stabilityMode: GraphicsStabilityMode;
  softwareFallback: boolean;
  upgraded: boolean;
  persisted: boolean;
}

export interface StartupGpuAppLike {
  getPath(name: "userData" | "crashDumps"): string;
  getVersion(): string;
  disableHardwareAcceleration(): void;
  commandLine: {
    appendSwitch(switchName: string, value?: string): void;
  };
}

export interface CrashReporterLike {
  start(options: {
    productName?: string;
    submitURL?: string;
    uploadToServer?: boolean;
    compress?: boolean;
  }): void;
}

export interface GpuChildProcessAppLike {
  getPath(name: "userData"): string;
  getVersion(): string;
  on(event: "child-process-gone", listener: (event: Electron.Event, details: Details) => void): unknown;
  removeListener(event: "child-process-gone", listener: (event: Electron.Event, details: Details) => void): unknown;
}

export interface PowerMonitorLike {
  on(event: "resume" | "unlock-screen", listener: () => void): unknown;
  removeListener(event: "resume" | "unlock-screen", listener: () => void): unknown;
}

export interface ScreenLike {
  on(event: "display-metrics-changed" | "display-added" | "display-removed", listener: (...args: unknown[]) => void): unknown;
  removeListener(
    event: "display-metrics-changed" | "display-added" | "display-removed",
    listener: (...args: unknown[]) => void,
  ): unknown;
}

export interface BlankDomSnapshot {
  readyState: string;
  hasShell: boolean;
  shellState?: string;
  textLen: number;
  elementCount: number;
  hasBusy: boolean;
}

export type BlankScreenCheckOutcome =
  | "skipped"
  | "in-flight"
  | "cooldown"
  | "non-app-url"
  | "aborted"
  | "healthy"
  | "transient-blank"
  | "recovered-blank-url"
  | "recovered-blank-dom"
  | "recovered-stuck-loading"
  | "recovered-compositor-repaint"
  | "recovered-compositor-blank";

export const BLANK_DOM_PROBE_SCRIPT = `(() => {
  try {
    const readyState = String(document.readyState || "");
    const shellEl = document.querySelector('[data-memento-shell]');
    const hasShell = Boolean(shellEl);
    const shellState = shellEl && typeof shellEl.getAttribute === "function" ? String(shellEl.getAttribute('data-memento-shell') || "") : "";
    const hasBusy = Boolean(document.querySelector('[aria-busy="true"], [role="progressbar"]'));
    const rawText = (document.body && (document.body.innerText || document.body.textContent)) || "";
    const textLen = rawText.trim().length;
    let elementCount = 0;
    if (readyState === "complete" && !hasShell && !hasBusy && textLen === 0 && document.body) {
      const candidates = document.body.querySelectorAll('canvas,svg,img,video,iframe,input,textarea,button,a,main > *');
      for (let nodeIndex = 0; nodeIndex < candidates.length; nodeIndex++) {
        const element = candidates[nodeIndex];
        if (!element || typeof element.getBoundingClientRect !== "function") continue;
        const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(element) : null;
        if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          elementCount++;
          break;
        }
      }
    }
    return { readyState, hasShell, shellState, textLen, elementCount, hasBusy };
  } catch {
    return null;
  }
})()`;

/**
 * Returns true when the interior 80%x80% of a captured BGRA compositor bitmap is 100% uniform
 * single-color (e.g. a pure white `#FFFFFF` or solid backdrop slab dropped by macOS Metal/Skia Graphite
 * even while the DOM is intact). Samples a sparse ~20x20 grid (<0.05ms) and returns false on any variance.
 */
export function isUniformSolidBitmap(
  bitmap: Uint8Array | Buffer | null | undefined,
  width: number,
  height: number,
  tolerance = 2,
): boolean {
  if (!bitmap || width < 16 || height < 16) return false;
  const expectedBytes = width * height * 4;
  if (bitmap.length < expectedBytes) return false;

  const startX = Math.max(1, Math.floor(width * 0.1));
  const endX = Math.min(width - 2, Math.floor(width * 0.9));
  const startY = Math.max(1, Math.floor(height * 0.1));
  const endY = Math.min(height - 2, Math.floor(height * 0.9));
  if (endX <= startX || endY <= startY) return false;

  const stepX = Math.max(1, Math.floor((endX - startX) / 19));
  const stepY = Math.max(1, Math.floor((endY - startY) / 19));

  const baseIdx = (startY * width + startX) * 4;
  const b0 = bitmap[baseIdx]!;
  const g0 = bitmap[baseIdx + 1]!;
  const r0 = bitmap[baseIdx + 2]!;

  for (let y = startY; y <= endY; y += stepY) {
    const rowOffset = y * width;
    for (let x = startX; x <= endX; x += stepX) {
      const idx = (rowOffset + x) * 4;
      if (
        Math.abs(bitmap[idx]! - b0) > tolerance ||
        Math.abs(bitmap[idx + 1]! - g0) > tolerance ||
        Math.abs(bitmap[idx + 2]! - r0) > tolerance
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Returns true when a Chromium child process exit reason represents an abnormal termination (ignores clean-exit). */
export function isAbnormalChildProcessReason(reason: string | undefined | null): boolean {
  return typeof reason === "string" && reason.length > 0 && reason !== "clean-exit";
}

/** Returns true when a `child-process-gone` event represents an abnormal GPU process crash/exit. */
export function isAbnormalGpuProcessGone(details: Pick<Details, "type" | "reason"> | null | undefined): boolean {
  return Boolean(details && details.type === "GPU" && isAbnormalChildProcessReason(details.reason));
}

export function isBlankOrEmptyUrl(url: string | undefined | null): boolean {
  const trimmed = (url ?? "").trim();
  return trimmed.length === 0 || trimmed === "about:blank";
}

export function isBlankDomSnapshot(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object") return false;
  const candidate = snapshot as Partial<BlankDomSnapshot>;
  return (
    candidate.readyState === "complete" &&
    candidate.hasShell === false &&
    candidate.hasBusy === false &&
    typeof candidate.textLen === "number" &&
    candidate.textLen === 0 &&
    typeof candidate.elementCount === "number" &&
    candidate.elementCount === 0
  );
}

export function getGpuFallbackFilePath(userDataDir: string): string {
  return join(userDataDir, GPU_FALLBACK_FILENAME);
}

function normalizeStabilityMode(raw: unknown, disableHardwareAcceleration: boolean): GraphicsStabilityMode {
  if (disableHardwareAcceleration) return "software";
  if (raw === "software") return "software";
  if (raw === "stabilized") return "stabilized";
  return "normal";
}

export function readGpuFallbackState(filePath: string): GpuFallbackState | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.disableHardwareAcceleration !== "boolean") return null;
    if (typeof record.appVersion !== "string" || !record.appVersion.trim()) return null;
    if (typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt)) return null;
    const recentCrashTimestamps = Array.isArray(record.recentCrashTimestamps)
      ? record.recentCrashTimestamps.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts))
      : undefined;
    const recentRendererCrashTimestamps = Array.isArray(record.recentRendererCrashTimestamps)
      ? record.recentRendererCrashTimestamps.filter((ts): ts is number => typeof ts === "number" && Number.isFinite(ts))
      : undefined;
    const stabilityMode = normalizeStabilityMode(record.stabilityMode, record.disableHardwareAcceleration);
    return {
      disableHardwareAcceleration: record.disableHardwareAcceleration || stabilityMode === "software",
      stabilityMode,
      appVersion: record.appVersion.trim(),
      updatedAt: record.updatedAt,
      ...(recentCrashTimestamps ? { recentCrashTimestamps } : {}),
      ...(recentRendererCrashTimestamps ? { recentRendererCrashTimestamps } : {}),
    };
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.read_gpu_fallback", err, undefined, { ignoreSyntaxError: true });
    return null;
  }
}

export function writeGpuFallbackState(filePath: string, state: GpuFallbackState): boolean {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(tmpFile, filePath);
    return true;
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.write_gpu_fallback", err);
    return false;
  }
}

function clearGpuFallbackFileBestEffort(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.clear_gpu_fallback", err);
  }
}

/**
 * Resolves the active startup graphics stability mode from `gpu-fallback.json`.
 * Auto-expires and cleans up the guard file when the app version changes or after 7 days.
 */
export function resolveStartupStabilityMode(opts: {
  userDataDir: string;
  appVersion: string;
  now?: number;
  ttlMs?: number;
}): GraphicsStabilityMode {
  const filePath = getGpuFallbackFilePath(opts.userDataDir);
  const state = readGpuFallbackState(filePath);
  if (!state) return "normal";
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? GPU_FALLBACK_TTL_MS;
  const expiredByVersion = state.appVersion !== opts.appVersion;
  const expiredByAge = state.updatedAt <= 0 || now - state.updatedAt >= ttlMs;
  if (expiredByVersion || expiredByAge) {
    clearGpuFallbackFileBestEffort(filePath);
    return "normal";
  }
  return normalizeStabilityMode(state.stabilityMode, state.disableHardwareAcceleration);
}

/**
 * Checks whether software rendering fallback should be enabled for this launch.
 * Auto-expires and cleans up the guard file when the app version changes or after 7 days.
 */
export function shouldDisableHardwareAcceleration(opts: {
  userDataDir: string;
  appVersion: string;
  now?: number;
  ttlMs?: number;
}): boolean {
  return resolveStartupStabilityMode(opts) === "software";
}

/**
 * Records an abnormal GPU process crash timestamp. If `>= 2` crashes happen within 10 minutes
 * on the same app version, persists `{ disableHardwareAcceleration: true, stabilityMode: "software", ... }`.
 */
export function recordGpuProcessCrash(opts: {
  userDataDir: string;
  appVersion: string;
  now?: number;
  windowMs?: number;
  threshold?: number;
  ttlMs?: number;
}): GpuCrashRecordResult {
  const filePath = getGpuFallbackFilePath(opts.userDataDir);
  const now = opts.now ?? Date.now();
  const windowMs = opts.windowMs ?? GPU_CRASH_WINDOW_MS;
  const threshold = opts.threshold ?? GPU_CRASH_THRESHOLD;
  const ttlMs = opts.ttlMs ?? GPU_FALLBACK_TTL_MS;

  const existing = readGpuFallbackState(filePath);
  const sameVersion = existing && existing.appVersion === opts.appVersion;
  const existingWithinTtl = Boolean(sameVersion && existing.updatedAt > 0 && now - existing.updatedAt < ttlMs);
  const prevMode: GraphicsStabilityMode = existingWithinTtl
    ? normalizeStabilityMode(existing?.stabilityMode, Boolean(existing?.disableHardwareAcceleration))
    : "normal";
  const wasEnabled = prevMode === "software";

  const priorTimestamps = sameVersion && existing?.recentCrashTimestamps ? existing.recentCrashTimestamps : [];
  const recentTimestamps = [...priorTimestamps, now].filter(
    (ts) => now - ts <= windowMs && ts <= now + CLOCK_SKEW_TOLERANCE_MS,
  );
  const priorRendererTimestamps =
    sameVersion && existing?.recentRendererCrashTimestamps ? existing.recentRendererCrashTimestamps : undefined;

  const fallbackEnabled = wasEnabled || recentTimestamps.length >= threshold;
  const stabilityMode: GraphicsStabilityMode = fallbackEnabled ? "software" : prevMode;
  const newlyEnabled = !wasEnabled && fallbackEnabled;
  const persisted = writeGpuFallbackState(filePath, {
    disableHardwareAcceleration: fallbackEnabled,
    stabilityMode,
    appVersion: opts.appVersion,
    updatedAt: now,
    recentCrashTimestamps: recentTimestamps,
    ...(priorRendererTimestamps ? { recentRendererCrashTimestamps: priorRendererTimestamps } : {}),
  });

  return {
    crashCount: recentTimestamps.length,
    fallbackEnabled,
    stabilityMode,
    newlyEnabled,
    persisted,
  };
}

/**
 * Records an abnormal renderer process crash (`render-process-gone` with reason !== "clean-exit").
 * Tiered escalation protects crash-prone machines (e.g. Windows virtual displays / legacy GPUs) while keeping
 * healthy devices untouched:
 * - >= 2 renderer crashes in 30m -> Stage 1 (`stabilized`: stable ANGLE D3D11 + disable occluded-window freeze)
 * - >= 4 renderer crashes in 30m (or >= 2 crashes while already stabilized) -> Stage 2 (`software`: disableHardwareAcceleration)
 */
export function recordRendererProcessCrash(opts: {
  userDataDir: string;
  appVersion: string;
  now?: number;
  windowMs?: number;
  stabilizeThreshold?: number;
  softwareThreshold?: number;
  ttlMs?: number;
}): RendererCrashRecordResult {
  const filePath = getGpuFallbackFilePath(opts.userDataDir);
  const now = opts.now ?? Date.now();
  const windowMs = opts.windowMs ?? RENDERER_CRASH_WINDOW_MS;
  const stabilizeThreshold = opts.stabilizeThreshold ?? RENDERER_STABILIZE_THRESHOLD;
  const softwareThreshold = opts.softwareThreshold ?? RENDERER_SOFTWARE_THRESHOLD;
  const ttlMs = opts.ttlMs ?? GPU_FALLBACK_TTL_MS;

  const existing = readGpuFallbackState(filePath);
  const sameVersion = existing && existing.appVersion === opts.appVersion;
  const existingWithinTtl = Boolean(sameVersion && existing.updatedAt > 0 && now - existing.updatedAt < ttlMs);
  const prevMode: GraphicsStabilityMode = existingWithinTtl
    ? normalizeStabilityMode(existing?.stabilityMode, Boolean(existing?.disableHardwareAcceleration))
    : "normal";

  const priorGpuTimestamps = sameVersion && existing?.recentCrashTimestamps ? existing.recentCrashTimestamps : undefined;
  const priorRendererTimestamps =
    sameVersion && existing?.recentRendererCrashTimestamps ? existing.recentRendererCrashTimestamps : [];
  const recentRendererTimestamps = [...priorRendererTimestamps, now].filter(
    (ts) => now - ts <= windowMs && ts <= now + CLOCK_SKEW_TOLERANCE_MS,
  );

  let nextMode: GraphicsStabilityMode = prevMode;
  if (prevMode === "software" || recentRendererTimestamps.length >= softwareThreshold) {
    nextMode = "software";
  } else if (prevMode === "stabilized") {
    // Already running in Stage 1 stabilized mode and still crashing repeatedly -> escalate to Stage 2 software fallback
    const crashesSinceStabilize = recentRendererTimestamps.filter((ts) => ts > (existing?.updatedAt ?? 0)).length;
    if (crashesSinceStabilize >= stabilizeThreshold) {
      nextMode = "software";
    }
  } else if (recentRendererTimestamps.length >= stabilizeThreshold) {
    nextMode = "stabilized";
  }

  const upgraded = nextMode !== prevMode;
  const softwareFallback = nextMode === "software";
  const persisted = writeGpuFallbackState(filePath, {
    disableHardwareAcceleration: softwareFallback,
    stabilityMode: nextMode,
    appVersion: opts.appVersion,
    updatedAt: upgraded ? now : (existingWithinTtl && existing?.updatedAt ? existing.updatedAt : now),
    ...(priorGpuTimestamps ? { recentCrashTimestamps: priorGpuTimestamps } : {}),
    recentRendererCrashTimestamps: recentRendererTimestamps,
  });

  return {
    crashCount: recentRendererTimestamps.length,
    stabilityMode: nextMode,
    softwareFallback,
    upgraded,
    persisted,
  };
}

/**
 * Must run at the very top of Electron `main.ts` BEFORE `app.whenReady()`.
 * Safely checks `gpu-fallback.json` in `userData`:
 * - `"normal"`: relies on Chromium's tested default hardware acceleration (on macOS disables
 *   `MacWebContentsOcclusion` to eliminate Electron 40-44 + macOS Sequoia/Tahoe silent blank-window regressions).
 * - `"stabilized"` (Stage 1): disables occluded-window freezing / renderer backgrounding, pins Windows ANGLE
 *   to D3D11, and disables `SkiaGraphite` + `MacWebContentsOcclusion` on macOS.
 * - `"software"` (Stage 2): calls `app.disableHardwareAcceleration()`.
 * Auto-expires on app upgrade or after 7 days.
 */
export function applyStartupHardwareAccelerationPolicy(
  appLike: StartupGpuAppLike,
  opts?: { now?: number; ttlMs?: number; platform?: NodeJS.Platform },
): { softwareFallback: boolean; stabilityMode: GraphicsStabilityMode } {
  const plat = opts?.platform ?? process.platform;
  let stabilityMode: GraphicsStabilityMode = "normal";
  try {
    const userDataDir = appLike.getPath("userData");
    const appVersion = appLike.getVersion();
    stabilityMode = resolveStartupStabilityMode({
      userDataDir,
      appVersion,
      now: opts?.now,
      ttlMs: opts?.ttlMs,
    });
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.startup_gpu_policy_read", err);
    stabilityMode = "normal";
  }

  if (stabilityMode === "software") {
    try {
      appLike.disableHardwareAcceleration();
      if (plat === "darwin") {
        appLike.commandLine.appendSwitch("disable-features", MAC_NORMAL_DISABLE_FEATURES);
      }
      console.warn("[desktop:recovery] Hardware acceleration disabled due to repeated GPU/renderer crashes on this version.");
    } catch (err) {
      logDesktopDiagIfUnexpected("recovery.disable_hardware_acceleration", err);
    }
    return { softwareFallback: true, stabilityMode: "software" };
  }

  if (stabilityMode === "stabilized") {
    try {
      appLike.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
      appLike.commandLine.appendSwitch("disable-renderer-backgrounding");
      if (plat === "win32") {
        appLike.commandLine.appendSwitch("use-angle", "d3d11");
      } else if (plat === "darwin") {
        appLike.commandLine.appendSwitch("disable-features", MAC_STABILIZED_DISABLE_FEATURES);
      }
      console.warn("[desktop:recovery] Graphics stability mode (Stage 1) enabled after repeated renderer/compositor failures.");
    } catch (err) {
      logDesktopDiagIfUnexpected("recovery.apply_stabilized_switches", err);
    }
    return { softwareFallback: false, stabilityMode: "stabilized" };
  }

  if (plat === "darwin") {
    try {
      appLike.commandLine.appendSwitch("disable-features", MAC_NORMAL_DISABLE_FEATURES);
    } catch (err) {
      logDesktopDiagIfUnexpected("recovery.apply_darwin_occlusion_fix", err);
    }
  }

  return { softwareFallback: false, stabilityMode: "normal" };
}

/**
 * Deletes older `.dmp` minidump files in `dumpDir`, keeping only the newest `maxKeep` dumps so
 * local crash diagnostics never grow unbounded on disk.
 */
export function pruneLocalCrashDumps(dumpDir: string, maxKeep = MAX_LOCAL_CRASH_DUMPS): number {
  if (!dumpDir || !existsSync(dumpDir)) return 0;
  try {
    const entries = readdirSync(dumpDir)
      .filter((name) => name.toLowerCase().endsWith(".dmp"))
      .map((name) => {
        const full = join(dumpDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    let deleted = 0;
    for (const stale of entries.slice(Math.max(0, maxKeep))) {
      try {
        unlinkSync(stale.full);
        deleted += 1;
      } catch {
        // Ignore locked dump files.
      }
    }
    return deleted;
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.prune_crash_dumps", err);
    return 0;
  }
}

/**
 * Enables local-only Crashpad minidumps (`uploadToServer: false`, zero network egress) and prunes
 * older dumps beyond `maxKeep` (default 5) so any residual native renderer crash yields an exact stack trace.
 */
export function initOfflineCrashReporter(
  reporter: CrashReporterLike,
  opts?: { crashDumpsDir?: string; maxKeep?: number },
): { started: boolean; pruned: number } {
  let started = false;
  try {
    reporter.start({
      productName: "Memento",
      submitURL: "",
      uploadToServer: false,
      compress: true,
    });
    started = true;
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.crash_reporter_start", err);
  }
  let pruned = 0;
  if (opts?.crashDumpsDir) {
    pruned += pruneLocalCrashDumps(opts.crashDumpsDir, opts.maxKeep ?? MAX_LOCAL_CRASH_DUMPS);
    pruned += pruneLocalCrashDumps(join(opts.crashDumpsDir, "reports"), opts.maxKeep ?? MAX_LOCAL_CRASH_DUMPS);
    pruned += pruneLocalCrashDumps(join(opts.crashDumpsDir, "completed"), opts.maxKeep ?? MAX_LOCAL_CRASH_DUMPS);
  }
  return { started, pruned };
}

export interface GpuProcessGoneRecoveryDeps {
  isQuitting: () => boolean;
  isSwitchingServer: () => boolean;
  getWindow: () => BrowserWindow | undefined;
  getRecoveryController: () => Pick<RendererRecoveryController, "scheduleBlankScreenCheck"> | null | undefined;
  invalidateWindow?: (w: BrowserWindow | undefined) => boolean;
  onDiagnostic?: (line: string) => void;
  now?: () => number;
  blankCheckDelayMs?: number;
}

/**
 * Monitors `app.on("child-process-gone")` for abnormal GPU crashes, persists crash history for next-launch
 * software fallback, invalidates the visible renderer frame, and schedules a gentle blank-screen check.
 */
export function bindGpuProcessGoneRecovery(appLike: GpuChildProcessAppLike, deps: GpuProcessGoneRecoveryDeps): () => void {
  const nowFn = deps.now ?? (() => Date.now());
  const delayMs = deps.blankCheckDelayMs ?? GPU_RESET_BLANK_CHECK_DELAY_MS;

  const onChildProcessGone = (_event: Electron.Event, details: Details) => {
    if (!isAbnormalGpuProcessGone(details)) return;

    let crashInfo: GpuCrashRecordResult | null = null;
    try {
      crashInfo = recordGpuProcessCrash({
        userDataDir: appLike.getPath("userData"),
        appVersion: appLike.getVersion(),
        now: nowFn(),
      });
    } catch (err) {
      logDesktopDiagIfUnexpected("recovery.gpu_crash_record", err);
    }

    logDesktopDiagIfUnexpected(
      "recovery.gpu_process_gone",
      new Error(`GPU process gone: ${details.reason}`),
      {
        reason: details.reason,
        exitCode: details.exitCode,
        crashCount: crashInfo?.crashCount ?? 1,
        fallbackEnabled: crashInfo?.fallbackEnabled ?? false,
      },
      { windowMs: 0 },
    );
    deps.onDiagnostic?.(
      `[recovery] gpu_process_gone reason=${details.reason} exitCode=${details.exitCode} crashCount=${crashInfo?.crashCount ?? 1} fallback=${crashInfo?.fallbackEnabled ?? false}`,
    );

    if (deps.isQuitting() || deps.isSwitchingServer()) return;
    const w = deps.getWindow();
    if (!w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) return;

    if (deps.invalidateWindow) {
      deps.invalidateWindow(w);
    } else {
      const wc = w.webContents;
      if (wc && !wc.isDestroyed() && typeof wc.invalidate === "function") {
        try {
          wc.invalidate();
        } catch (err) {
          logDesktopDiagIfUnexpected("recovery.gpu_invalidate", err);
        }
      }
    }

    deps.getRecoveryController()?.scheduleBlankScreenCheck("gpu-process-gone", delayMs, { bypassCooldown: true });
  };

  appLike.on("child-process-gone", onChildProcessGone);
  return () => {
    appLike.removeListener("child-process-gone", onChildProcessGone);
  };
}

async function clearSessionCacheBestEffort(w: BrowserWindow, timeoutMs = CLEAR_CACHE_TIMEOUT_MS): Promise<void> {
  if (w.isDestroyed()) return;
  const wc = w.webContents;
  if (!wc || wc.isDestroyed()) return;
  const session = wc.session;
  if (!session || typeof session.clearCache !== "function") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.resolve(session.clearCache()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    logDesktopDiagIfUnexpected("recovery.clear_cache", err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface RendererRecoveryDeps {
  isQuitting: () => boolean;
  isSwitchingServer: () => boolean;
  isCurrentServerUrl: (url: string) => boolean;
  recoverWindowToCurrentServer: () => void;
  loadOfflinePage: () => Promise<void>;
  /** Optional userData directory & app version to persist tiered stability mode after repeated renderer crashes. */
  getUserDataDir?: () => string;
  getAppVersion?: () => string;
  powerMonitor?: PowerMonitorLike | null;
  screen?: ScreenLike | null;
  invalidateWindow?: (w: BrowserWindow | undefined) => boolean;
  /** Lightweight zero-reload compositor repaint nudge (used on macOS wake/show and uniform blank-frame recovery). */
  nudgeWindowRepaint?: (w: BrowserWindow | undefined) => boolean;
  platform?: NodeJS.Platform;
  enableCompositorBlankProbe?: boolean;
  stuckLoadingShellMs?: number;
  compositorProbeTimeoutMs?: number;
  onDiagnostic?: (line: string) => void;
  now?: () => number;
  recoveryWindowMs?: number;
  maxAutoRecoveries?: number;
  unresponsiveGraceMs?: number;
  unresponsivePingTimeoutMs?: number;
  http5xxRetryDelayMs?: number;
  http5xxWindowMs?: number;
  http5xxMaxRetries?: number;
  didFailLoadRetryDelayMs?: number;
  didFailLoadRetryWindowMs?: number;
  blankProbeCooldownMs?: number;
  blankProbeTimeoutMs?: number;
  blankConfirmDelayMs?: number;
  resumeCheckDelayMs?: number;
  displayChangeCheckDelayMs?: number;
  didFinishLoadCheckDelayMs?: number;
  windowActivateCheckDelayMs?: number;
  foregroundWatchdogMs?: number;
}

/**
 * Per-BrowserWindow crash, hang, HTTP 5xx, load-failure, and active blank-screen self-healing controller.
 * All listeners and timers are disposed automatically when the window closes.
 */
export class RendererRecoveryController {
  private disposed = false;
  private wasInactiveOrHidden: boolean;
  private recoveryTimestamps: number[] = [];
  private http5xxTimestamps: number[] = [];
  private consecutiveUnresponsiveCount = 0;
  private failLoadRetryCount = 0;
  private lastFailLoadRetryAt: number | null = null;
  private lastMainFrameHttpStatus: number | null = null;
  private lastProbeAt: number | null = null;
  private loadingShellSince: number | null = null;
  private probeInFlight = false;

  private crashRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private unresponsiveTimer: ReturnType<typeof setTimeout> | null = null;
  private http5xxRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private failLoadRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private blankCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private blankCheckFireAt = 0;
  private blankCheckPendingBypassCooldown = false;
  private blankConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  private blankConfirmResolve: ((proceed: boolean) => void) | null = null;
  private foregroundWatchdogTimer: ReturnType<typeof setInterval> | null = null;

  private readonly powerMonitor: PowerMonitorLike | null;
  private readonly screen: ScreenLike | null;
  private readonly platform: NodeJS.Platform;
  private readonly enableCompositorBlankProbe: boolean;
  private readonly stuckLoadingShellMs: number;
  private readonly compositorProbeTimeoutMs: number;
  private readonly now: () => number;
  private readonly recoveryWindowMs: number;
  private readonly maxAutoRecoveries: number;
  private readonly unresponsiveGraceMs: number;
  private readonly unresponsivePingTimeoutMs: number;
  private readonly http5xxRetryDelayMs: number;
  private readonly http5xxWindowMs: number;
  private readonly http5xxMaxRetries: number;
  private readonly didFailLoadRetryDelayMs: number;
  private readonly didFailLoadRetryWindowMs: number;
  private readonly blankProbeCooldownMs: number;
  private readonly blankProbeTimeoutMs: number;
  private readonly blankConfirmDelayMs: number;
  private readonly resumeCheckDelayMs: number;
  private readonly displayChangeCheckDelayMs: number;
  private readonly didFinishLoadCheckDelayMs: number;
  private readonly windowActivateCheckDelayMs: number;
  private readonly foregroundWatchdogMs: number;

  constructor(
    private readonly win: BrowserWindow,
    private readonly deps: RendererRecoveryDeps,
  ) {
    this.powerMonitor = deps.powerMonitor === undefined ? electronPowerMonitor : deps.powerMonitor;
    this.screen = deps.screen === undefined ? (electronScreen ?? null) : deps.screen;
    this.platform = deps.platform ?? process.platform;
    this.enableCompositorBlankProbe = deps.enableCompositorBlankProbe ?? this.platform === "darwin";
    this.stuckLoadingShellMs = deps.stuckLoadingShellMs ?? STUCK_LOADING_SHELL_MS;
    this.compositorProbeTimeoutMs = deps.compositorProbeTimeoutMs ?? COMPOSITOR_PROBE_TIMEOUT_MS;
    this.now = deps.now ?? (() => Date.now());
    this.recoveryWindowMs = deps.recoveryWindowMs ?? RECOVERY_WINDOW_MS;
    this.maxAutoRecoveries = deps.maxAutoRecoveries ?? MAX_AUTO_RECOVERIES_PER_WINDOW;
    this.unresponsiveGraceMs = deps.unresponsiveGraceMs ?? UNRESPONSIVE_GRACE_MS;
    this.unresponsivePingTimeoutMs = deps.unresponsivePingTimeoutMs ?? UNRESPONSIVE_PING_TIMEOUT_MS;
    this.http5xxRetryDelayMs = deps.http5xxRetryDelayMs ?? HTTP_5XX_RETRY_DELAY_MS;
    this.http5xxWindowMs = deps.http5xxWindowMs ?? HTTP_5XX_WINDOW_MS;
    this.http5xxMaxRetries = deps.http5xxMaxRetries ?? HTTP_5XX_MAX_CONSECUTIVE_RETRIES;
    this.didFailLoadRetryDelayMs = deps.didFailLoadRetryDelayMs ?? DID_FAIL_LOAD_RETRY_DELAY_MS;
    this.didFailLoadRetryWindowMs = deps.didFailLoadRetryWindowMs ?? DID_FAIL_LOAD_RETRY_WINDOW_MS;
    this.blankProbeCooldownMs = deps.blankProbeCooldownMs ?? BLANK_PROBE_COOLDOWN_MS;
    this.blankProbeTimeoutMs = deps.blankProbeTimeoutMs ?? BLANK_PROBE_TIMEOUT_MS;
    this.blankConfirmDelayMs = deps.blankConfirmDelayMs ?? BLANK_CONFIRM_DELAY_MS;
    this.resumeCheckDelayMs = deps.resumeCheckDelayMs ?? RESUME_BLANK_CHECK_DELAY_MS;
    this.displayChangeCheckDelayMs = deps.displayChangeCheckDelayMs ?? DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS;
    this.didFinishLoadCheckDelayMs = deps.didFinishLoadCheckDelayMs ?? DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS;
    this.windowActivateCheckDelayMs = deps.windowActivateCheckDelayMs ?? WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS;
    this.foregroundWatchdogMs = deps.foregroundWatchdogMs ?? FOREGROUND_BLANK_WATCHDOG_MS;

    this.wasInactiveOrHidden = false;
    this.bindEvents();
  }

  private isWindowGone(): boolean {
    return this.win.isDestroyed() || !this.win.webContents || this.win.webContents.isDestroyed();
  }

  private isWindowActiveForeground(): boolean {
    if (this.isWindowGone() || !this.win.isVisible() || this.win.isMinimized()) return false;
    return typeof this.win.isFocused === "function" ? this.win.isFocused() : true;
  }

  private logRecovery(line: string): void {
    try {
      this.deps.onDiagnostic?.(`[recovery] ${line}`);
    } catch {
      // Never let diagnostic logging throw during recovery.
    }
  }

  private async isRendererResponsiveNow(): Promise<boolean> {
    if (this.disposed || this.isWindowGone()) return false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const res = await Promise.race([
        this.win.webContents.executeJavaScript("1"),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.unresponsivePingTimeoutMs);
          timer.unref?.();
        }),
      ]);
      return res === 1;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private bindEvents(): void {
    this.win.webContents.on("render-process-gone", this.onRenderProcessGone);
    this.win.webContents.on("did-navigate", this.onDidNavigate);
    this.win.webContents.on("did-navigate-in-page", this.onDidNavigateInPage);
    this.win.webContents.on("did-fail-load", this.onDidFailLoad);
    this.win.webContents.on("did-finish-load", this.onDidFinishLoad);

    this.win.on("unresponsive", this.onUnresponsive);
    this.win.on("responsive", this.onResponsive);
    this.win.on("hide", this.onWindowInactive);
    this.win.on("minimize", this.onWindowInactive);
    this.win.on("blur", this.onWindowInactive);
    this.win.on("show", this.onWindowShow);
    this.win.on("restore", this.onWindowRestore);
    this.win.on("focus", this.onWindowFocus);
    this.win.once("closed", this.onWindowClosed);

    if (this.powerMonitor) {
      try {
        this.powerMonitor.on("resume", this.onPowerResume);
        this.powerMonitor.on("unlock-screen", this.onUnlockScreen);
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.power_monitor_bind", err);
      }
    }

    if (this.screen && typeof this.screen.on === "function") {
      try {
        this.screen.on("display-metrics-changed", this.onDisplayChanged);
        this.screen.on("display-added", this.onDisplayChanged);
        this.screen.on("display-removed", this.onDisplayChanged);
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.screen_bind", err);
      }
    }

    if (this.foregroundWatchdogMs > 0) {
      this.foregroundWatchdogTimer = setInterval(() => {
        if (
          this.disposed ||
          this.deps.isQuitting() ||
          this.deps.isSwitchingServer() ||
          !this.isWindowActiveForeground()
        ) {
          return;
        }
        void this.checkAndHealBlankScreen("foreground-watchdog");
      }, this.foregroundWatchdogMs);
      this.foregroundWatchdogTimer.unref?.();
    }
  }

  private clearTimer(handle: ReturnType<typeof setTimeout> | null): null {
    if (handle) clearTimeout(handle);
    return null;
  }

  private cancelBlankConfirm(): void {
    this.blankConfirmTimer = this.clearTimer(this.blankConfirmTimer);
    if (this.blankConfirmResolve) {
      const resolve = this.blankConfirmResolve;
      this.blankConfirmResolve = null;
      resolve(false);
    }
  }

  private cancelTransientNavigationTimers(): void {
    this.http5xxRetryTimer = this.clearTimer(this.http5xxRetryTimer);
    this.failLoadRetryTimer = this.clearTimer(this.failLoadRetryTimer);
  }

  private cancelBlankTimers(): void {
    this.blankCheckTimer = this.clearTimer(this.blankCheckTimer);
    this.blankCheckFireAt = 0;
    this.blankCheckPendingBypassCooldown = false;
    this.cancelBlankConfirm();
  }

  private consumeRecoverySlot(now: number): number | null {
    this.recoveryTimestamps = this.recoveryTimestamps.filter((ts) => now - ts < this.recoveryWindowMs);
    if (this.recoveryTimestamps.length >= this.maxAutoRecoveries) {
      return null;
    }
    this.recoveryTimestamps.push(now);
    return this.recoveryTimestamps.length;
  }

  private executeRecoveryAction(clearCache: boolean): void {
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (!clearCache) {
      this.deps.recoverWindowToCurrentServer();
      return;
    }
    void clearSessionCacheBestEffort(this.win).finally(() => {
      if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
      this.deps.recoverWindowToCurrentServer();
    });
  }

  private triggerRateLimitedRecovery(opts: { trigger: string; clearCache?: boolean; useCrashBackoff?: boolean }): boolean {
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return false;
    const slot = this.consumeRecoverySlot(this.now());
    if (slot === null) {
      logDesktopDiagIfUnexpected(
        "recovery.circuit_breaker_tripped",
        new Error(`Auto-recovery rate limit exceeded (${opts.trigger})`),
        { trigger: opts.trigger, maxAutoRecoveries: this.maxAutoRecoveries, windowMs: this.recoveryWindowMs },
        { windowMs: 1_000 },
      );
      this.logRecovery(`circuit_breaker_tripped trigger=${opts.trigger} max=${this.maxAutoRecoveries}/${this.recoveryWindowMs}ms`);
      this.crashRecoveryTimer = this.clearTimer(this.crashRecoveryTimer);
      this.cancelTransientNavigationTimers();
      this.cancelBlankTimers();
      void this.deps.loadOfflinePage().catch(() => {});
      return false;
    }

    const delayMs = opts.useCrashBackoff
      ? (RENDERER_CRASH_DELAYS_MS[slot - 1] ?? RENDERER_CRASH_DELAYS_MS[RENDERER_CRASH_DELAYS_MS.length - 1] ?? 3_000)
      : 0;
    const shouldClearCache = opts.useCrashBackoff ? slot >= 2 : Boolean(opts.clearCache);
    this.logRecovery(`trigger=${opts.trigger} slot=${slot} delayMs=${delayMs} clearCache=${shouldClearCache}`);

    if (delayMs <= 0) {
      this.executeRecoveryAction(shouldClearCache);
      return true;
    }

    this.crashRecoveryTimer = this.clearTimer(this.crashRecoveryTimer);
    this.crashRecoveryTimer = setTimeout(() => {
      this.crashRecoveryTimer = null;
      this.executeRecoveryAction(shouldClearCache);
    }, delayMs);
    this.crashRecoveryTimer.unref?.();
    return true;
  }

  private readonly onRenderProcessGone = (_event: Electron.Event, details: RenderProcessGoneDetails): void => {
    this.unresponsiveTimer = this.clearTimer(this.unresponsiveTimer);
    this.consecutiveUnresponsiveCount = 0;
    if (this.disposed || this.deps.isQuitting()) return;
    if (!details || details.reason === "clean-exit") return;

    let route = "";
    try {
      const rawUrl = !this.isWindowGone() ? (this.win.webContents.getURL() ?? "") : "";
      if (rawUrl) route = new URL(rawUrl).pathname;
    } catch {
      route = "";
    }
    const visible = !this.win.isDestroyed() && this.win.isVisible() && !this.win.isMinimized();
    const focused = visible && (typeof this.win.isFocused === "function" ? this.win.isFocused() : false);

    let crashRecord: RendererCrashRecordResult | null = null;
    if (this.deps.getUserDataDir && this.deps.getAppVersion) {
      try {
        crashRecord = recordRendererProcessCrash({
          userDataDir: this.deps.getUserDataDir(),
          appVersion: this.deps.getAppVersion(),
          now: this.now(),
        });
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.record_renderer_crash", err);
      }
    }

    logDesktopDiagIfUnexpected(
      "recovery.render_process_gone",
      new Error(`Renderer process gone: ${details.reason}`),
      {
        reason: details.reason,
        exitCode: details.exitCode,
        ...(route ? { route } : {}),
        visible,
        focused,
        ...(crashRecord ? { crashesIn30m: crashRecord.crashCount, stabilityMode: crashRecord.stabilityMode } : {}),
      },
      { windowMs: 0 },
    );
    this.logRecovery(
      `render_process_gone reason=${details.reason} exitCode=${details.exitCode}` +
        `${route ? ` route=${route}` : ""} visible=${visible} focused=${focused}` +
        `${crashRecord ? ` crashesIn30m=${crashRecord.crashCount} mode=${crashRecord.stabilityMode}` : ""}`,
    );
    if (crashRecord?.upgraded) {
      this.logRecovery(`stability_mode_upgraded mode=${crashRecord.stabilityMode} nextLaunch=true`);
    }

    this.lastMainFrameHttpStatus = null;
    this.loadingShellSince = null;
    this.cancelTransientNavigationTimers();
    this.cancelBlankTimers();
    this.triggerRateLimitedRecovery({ trigger: `render-process-gone:${details.reason}`, useCrashBackoff: true });
  };

  private readonly onUnresponsive = (): void => {
    if (this.disposed || !this.isWindowActiveForeground() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (this.unresponsiveTimer) return;
    this.unresponsiveTimer = setTimeout(() => {
      this.unresponsiveTimer = null;
      if (
        this.disposed ||
        this.deps.isQuitting() ||
        this.deps.isSwitchingServer() ||
        !this.isWindowActiveForeground()
      ) {
        return;
      }
      void (async () => {
        // Verify with a lightweight JS liveness ping before reloading so a renderer that already
        // finished waking from OS background throttling is never reloaded unnecessarily.
        const alive = await this.isRendererResponsiveNow();
        if (
          alive ||
          this.disposed ||
          this.deps.isQuitting() ||
          this.deps.isSwitchingServer() ||
          !this.isWindowActiveForeground()
        ) {
          if (alive) this.consecutiveUnresponsiveCount = 0;
          return;
        }
        this.consecutiveUnresponsiveCount += 1;
        const attempt = this.consecutiveUnresponsiveCount;
        logDesktopDiagIfUnexpected(
          "recovery.renderer_unresponsive",
          new Error(`Renderer remained unresponsive for ${this.unresponsiveGraceMs}ms`),
          { graceMs: this.unresponsiveGraceMs, attempt },
          { windowMs: 5_000 },
        );
        this.logRecovery(`renderer_unresponsive graceMs=${this.unresponsiveGraceMs} attempt=${attempt}`);

        // 2nd+ consecutive hang means a same-origin navigation couldn't unblock a wedged JS thread:
        // terminate the deadlocked renderer so `render-process-gone` spawns a clean process (or trips breaker).
        const wc = this.win.webContents as Electron.WebContents & {
          forcefullyCrashRenderer?: () => void;
          stop?: () => void;
        };
        if (attempt >= 2 && typeof wc.forcefullyCrashRenderer === "function") {
          try {
            wc.forcefullyCrashRenderer();
            return;
          } catch (err) {
            logDesktopDiagIfUnexpected("recovery.forcefully_crash_renderer", err);
          }
        }

        if (typeof wc.stop === "function") {
          try {
            wc.stop();
          } catch (err) {
            logDesktopDiagIfUnexpected("recovery.unresponsive_stop", err);
          }
        }
        this.triggerRateLimitedRecovery({ trigger: "unresponsive", clearCache: false });
      })();
    }, this.unresponsiveGraceMs);
    this.unresponsiveTimer.unref?.();
  };

  private readonly onResponsive = (): void => {
    this.unresponsiveTimer = this.clearTimer(this.unresponsiveTimer);
    this.consecutiveUnresponsiveCount = 0;
  };

  private readonly onDidNavigate = (_event: Electron.Event, url: string, httpResponseCode: number): void => {
    this.lastMainFrameHttpStatus = Number.isFinite(httpResponseCode) ? httpResponseCode : null;
    this.loadingShellSince = null;

    if (url.startsWith("file:")) {
      this.consecutiveUnresponsiveCount = 0;
      this.cancelTransientNavigationTimers();
      this.cancelBlankTimers();
      return;
    }

    if (httpResponseCode >= 200 && httpResponseCode < 400) {
      this.consecutiveUnresponsiveCount = 0;
      this.http5xxTimestamps = [];
      this.http5xxRetryTimer = this.clearTimer(this.http5xxRetryTimer);
      this.failLoadRetryCount = 0;
      this.lastFailLoadRetryAt = null;
      this.failLoadRetryTimer = this.clearTimer(this.failLoadRetryTimer);
      return;
    }

    if (this.disposed || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (!this.deps.isCurrentServerUrl(url) || httpResponseCode < 500) return;

    logDesktopDiagIfUnexpected(
      "recovery.http_5xx",
      new Error(`Main frame navigated to HTTP ${httpResponseCode}`),
      { httpResponseCode },
      { windowMs: 2_000 },
    );
    this.logRecovery(`http_5xx status=${httpResponseCode}`);

    const now = this.now();
    this.http5xxTimestamps = this.http5xxTimestamps.filter((ts) => now - ts < this.http5xxWindowMs);
    this.http5xxRetryTimer = this.clearTimer(this.http5xxRetryTimer);
    this.cancelBlankTimers();

    if (this.http5xxTimestamps.length < this.http5xxMaxRetries) {
      this.http5xxTimestamps.push(now);
      this.http5xxRetryTimer = setTimeout(() => {
        this.http5xxRetryTimer = null;
        if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
        this.deps.recoverWindowToCurrentServer();
      }, this.http5xxRetryDelayMs);
      this.http5xxRetryTimer.unref?.();
      return;
    }

    void this.deps.loadOfflinePage().catch(() => {});
  };

  private readonly onDidFailLoad = (
    _event: Electron.Event,
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    isMainFrame: boolean,
  ): void => {
    if (this.disposed || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (!isMainFrame || errorCode === -3) return;
    const blankUrl = isBlankOrEmptyUrl(validatedURL);
    if (!this.deps.isCurrentServerUrl(validatedURL) && !blankUrl) return;
    this.lastMainFrameHttpStatus = null;

    logDesktopDiagIfUnexpected(
      "recovery.did_fail_load",
      new Error(`Main frame load failed (${errorCode}): ${errorDescription || "unknown"}`),
      { errorCode, blankUrl },
      { windowMs: 2_000 },
    );
    this.logRecovery(`did_fail_load code=${errorCode} blankUrl=${blankUrl}`);

    const now = this.now();
    if (this.lastFailLoadRetryAt !== null && now - this.lastFailLoadRetryAt >= this.didFailLoadRetryWindowMs) {
      this.failLoadRetryCount = 0;
      this.lastFailLoadRetryAt = null;
    }

    this.failLoadRetryTimer = this.clearTimer(this.failLoadRetryTimer);
    if (this.failLoadRetryCount < 1) {
      this.failLoadRetryCount += 1;
      this.lastFailLoadRetryAt = now;
      this.failLoadRetryTimer = setTimeout(() => {
        this.failLoadRetryTimer = null;
        if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
        const currentUrl = (this.win.webContents.getURL() ?? "").trim();
        if (currentUrl.startsWith("file:")) return;
        this.deps.recoverWindowToCurrentServer();
      }, this.didFailLoadRetryDelayMs);
      this.failLoadRetryTimer.unref?.();
      return;
    }

    void this.deps.loadOfflinePage().catch(() => {});
  };

  private readonly onDidFinishLoad = (): void => {
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    const cur = (this.win.webContents.getURL() ?? "").trim();
    if (cur.startsWith("file:")) {
      this.cancelTransientNavigationTimers();
      this.cancelBlankTimers();
      return;
    }
    if (this.lastMainFrameHttpStatus !== null && this.lastMainFrameHttpStatus >= 500) {
      return;
    }
    if (this.deps.isCurrentServerUrl(cur)) {
      this.failLoadRetryCount = 0;
      this.lastFailLoadRetryAt = null;
      this.scheduleBlankScreenCheck("did-finish-load", this.didFinishLoadCheckDelayMs);
    } else if (isBlankOrEmptyUrl(cur)) {
      this.scheduleBlankScreenCheck("did-finish-load", this.didFinishLoadCheckDelayMs);
    }
  };

  private readonly onDidNavigateInPage = (_event: Electron.Event, url: string, isMainFrame: boolean): void => {
    if (!isMainFrame || this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) {
      return;
    }
    if (this.deps.isCurrentServerUrl(url)) {
      this.scheduleBlankScreenCheck("did-navigate-in-page", this.didFinishLoadCheckDelayMs);
    }
  };

  private readonly onWindowInactive = (): void => {
    this.wasInactiveOrHidden = true;
  };

  private nudgeRepaintBestEffort(): void {
    if (this.disposed || this.isWindowGone() || !this.win.isVisible() || this.win.isMinimized()) return;
    if (this.deps.nudgeWindowRepaint) {
      try {
        this.deps.nudgeWindowRepaint(this.win);
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.nudge_repaint", err);
      }
    }
  }

  private handleWindowActivated(trigger: "show" | "restore" | "focus"): void {
    if (!this.wasInactiveOrHidden) return;
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (!this.win.isVisible() || this.win.isMinimized()) return;
    this.wasInactiveOrHidden = false;
    if (this.platform === "darwin" && (trigger === "show" || trigger === "restore")) {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck(trigger, this.windowActivateCheckDelayMs);
  }

  private readonly onWindowShow = (): void => {
    this.handleWindowActivated("show");
  };

  private readonly onWindowRestore = (): void => {
    this.handleWindowActivated("restore");
  };

  private readonly onWindowFocus = (): void => {
    this.handleWindowActivated("focus");
  };

  private readonly onPowerResume = (): void => {
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (this.platform === "darwin") {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck("power-resume", this.resumeCheckDelayMs);
  };

  private readonly onUnlockScreen = (): void => {
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (this.platform === "darwin") {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck("unlock-screen", this.resumeCheckDelayMs);
  };

  private readonly onDisplayChanged = (): void => {
    if (this.disposed || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    if (!this.isWindowActiveForeground()) return;
    if (this.platform === "darwin") {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck("display-changed", this.displayChangeCheckDelayMs);
  };

  private readonly onWindowClosed = (): void => {
    this.dispose();
  };

  /**
   * Schedules a debounced blank-screen check. Preserves any later pending settle window
   * (e.g., a 3s did-finish-load hydration grace isn't cut short by a 300ms focus event).
   */
  scheduleBlankScreenCheck(trigger: string, delayMs: number, opts?: { bypassCooldown?: boolean }): void {
    if (this.disposed || this.isWindowGone() || this.deps.isQuitting() || this.deps.isSwitchingServer()) return;
    const now = this.now();
    const safeDelay = Math.max(0, delayMs);
    const desiredFireAt = now + safeDelay;
    const bypassCooldown = Boolean(opts?.bypassCooldown) || this.blankCheckPendingBypassCooldown;
    const effectiveDelay =
      this.blankCheckTimer && this.blankCheckFireAt > desiredFireAt ? this.blankCheckFireAt - now : safeDelay;

    this.blankCheckTimer = this.clearTimer(this.blankCheckTimer);
    this.blankCheckFireAt = now + effectiveDelay;
    this.blankCheckPendingBypassCooldown = bypassCooldown;
    this.blankCheckTimer = setTimeout(() => {
      const shouldBypass = this.blankCheckPendingBypassCooldown;
      this.blankCheckTimer = null;
      this.blankCheckFireAt = 0;
      this.blankCheckPendingBypassCooldown = false;
      void this.checkAndHealBlankScreen(trigger, { bypassCooldown: shouldBypass });
    }, effectiveDelay);
    this.blankCheckTimer.unref?.();
  }

  private async runDomBlankProbe(): Promise<BlankDomSnapshot | null> {
    if (this.disposed || this.isWindowGone()) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const result = await Promise.race([
        this.win.webContents.executeJavaScript(BLANK_DOM_PROBE_SCRIPT),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.blankProbeTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (!result || typeof result !== "object") return null;
      return result as BlankDomSnapshot;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async captureCompositorUniformState(): Promise<{ uniform: boolean; width: number; height: number } | null> {
    if (this.disposed || this.isWindowGone() || !this.isWindowActiveForeground()) return null;
    const wc = this.win.webContents as Electron.WebContents & {
      capturePage?: () => Promise<{
        isEmpty?: () => boolean;
        getSize?: () => { width: number; height: number };
        toBitmap?: () => Buffer;
      }>;
    };
    if (typeof wc.capturePage !== "function") return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const image = await Promise.race([
        wc.capturePage(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.compositorProbeTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (!image || (typeof image.isEmpty === "function" && image.isEmpty())) return null;
      if (typeof image.getSize !== "function" || typeof image.toBitmap !== "function") return null;
      const { width, height } = image.getSize();
      if (width < 16 || height < 16) return null;
      const bitmap = image.toBitmap();
      return { uniform: isUniformSolidBitmap(bitmap, width, height), width, height };
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private waitForBlankConfirmation(): Promise<boolean> {
    this.cancelBlankConfirm();
    return new Promise<boolean>((resolve) => {
      this.blankConfirmResolve = resolve;
      this.blankConfirmTimer = setTimeout(() => {
        this.blankConfirmTimer = null;
        this.blankConfirmResolve = null;
        resolve(true);
      }, this.blankConfirmDelayMs);
      this.blankConfirmTimer.unref?.();
    });
  }

  /**
   * Probes whether the active visible window is stuck on an empty/`about:blank` URL or a completely empty DOM.
   * Requires TWO consecutive blank DOM probes separated by 1,500ms before clearing cache & recovering.
   */
  async checkAndHealBlankScreen(
    trigger: string,
    opts?: { bypassCooldown?: boolean },
  ): Promise<BlankScreenCheckOutcome> {
    if (
      this.disposed ||
      this.deps.isQuitting() ||
      this.deps.isSwitchingServer() ||
      this.isWindowGone() ||
      !this.win.isVisible() ||
      this.win.isMinimized() ||
      (typeof this.win.webContents.isLoadingMainFrame === "function" && this.win.webContents.isLoadingMainFrame())
    ) {
      return "skipped";
    }
    if (this.probeInFlight) return "in-flight";

    const now = this.now();
    if (!opts?.bypassCooldown && this.lastProbeAt !== null && now - this.lastProbeAt < this.blankProbeCooldownMs) {
      return "cooldown";
    }

    const cur = (this.win.webContents.getURL() ?? "").trim();
    if (isBlankOrEmptyUrl(cur)) {
      this.lastProbeAt = now;
      logDesktopDiagIfUnexpected(
        "recovery.blank_url_detected",
        new Error(`Window stranded on blank URL (${trigger})`),
        { trigger, url: cur || "<empty>" },
        { windowMs: 5_000 },
      );
      this.logRecovery(`blank_url trigger=${trigger} url=${cur || "<empty>"}`);
      this.triggerRateLimitedRecovery({ trigger: `blank-url:${trigger}`, clearCache: false });
      return "recovered-blank-url";
    }

    if (!this.deps.isCurrentServerUrl(cur)) {
      return "non-app-url";
    }

    this.probeInFlight = true;
    this.lastProbeAt = now;
    try {
      const firstSnapshot = await this.runDomBlankProbe();
      if (
        this.disposed ||
        this.deps.isQuitting() ||
        this.deps.isSwitchingServer() ||
        this.isWindowGone() ||
        !this.win.isVisible() ||
        this.win.isMinimized()
      ) {
        return "aborted";
      }
      if (!isBlankDomSnapshot(firstSnapshot)) {
        // Guard 1: Detect an AuthTransitionShell (`data-memento-shell="loading"`) stuck beyond 15s
        if (firstSnapshot?.shellState === "loading") {
          const checkNow = this.now();
          if (this.loadingShellSince === null) {
            this.loadingShellSince = checkNow;
          }
          const elapsedMs = checkNow - this.loadingShellSince;
          if (elapsedMs < this.stuckLoadingShellMs) {
            this.scheduleBlankScreenCheck(`loading-timeout:${trigger}`, Math.max(500, this.stuckLoadingShellMs - elapsedMs), {
              bypassCooldown: true,
            });
            return "healthy";
          }
          const confirmedWait = await this.waitForBlankConfirmation();
          if (
            !confirmedWait ||
            this.disposed ||
            this.deps.isQuitting() ||
            this.deps.isSwitchingServer() ||
            this.isWindowGone() ||
            !this.win.isVisible() ||
            this.win.isMinimized()
          ) {
            return "aborted";
          }
          const confirmSnap = await this.runDomBlankProbe();
          if (confirmSnap?.shellState !== "loading") {
            this.loadingShellSince = null;
            return "healthy";
          }
          this.loadingShellSince = null;
          this.lastProbeAt = this.now();
          logDesktopDiagIfUnexpected(
            "recovery.stuck_loading_shell_confirmed",
            new Error(`Loading shell stuck for ${elapsedMs}ms (${trigger})`),
            { trigger, elapsedMs },
            { windowMs: 5_000 },
          );
          this.logRecovery(`stuck_loading_shell_confirmed trigger=${trigger} elapsedMs=${elapsedMs}`);
          this.triggerRateLimitedRecovery({ trigger: `stuck-loading:${trigger}`, clearCache: true });
          return "recovered-stuck-loading";
        }
        this.loadingShellSince = null;

        // Guard 2 (macOS): Detect a silent Metal/Skia Graphite/occlusion uniform solid blank frame
        // even when DOM is healthy (hasShell && textLen > 0). Tries a zero-reload repaint first!
        if (
          this.enableCompositorBlankProbe &&
          firstSnapshot &&
          firstSnapshot.readyState === "complete" &&
          firstSnapshot.hasShell &&
          firstSnapshot.textLen > 0 &&
          this.isWindowActiveForeground()
        ) {
          const firstCapture = await this.captureCompositorUniformState();
          if (firstCapture?.uniform) {
            this.nudgeRepaintBestEffort();
            const confirmedWait = await this.waitForBlankConfirmation();
            if (
              !confirmedWait ||
              this.disposed ||
              this.deps.isQuitting() ||
              this.deps.isSwitchingServer() ||
              !this.isWindowActiveForeground()
            ) {
              return "aborted";
            }
            const secondCapture = await this.captureCompositorUniformState();
            if (secondCapture && !secondCapture.uniform) {
              this.logRecovery(`compositor_blank_repainted trigger=${trigger} size=${secondCapture.width}x${secondCapture.height}`);
              return "recovered-compositor-repaint";
            }
            if (secondCapture?.uniform) {
              this.lastProbeAt = this.now();
              let stabilityRecord: RendererCrashRecordResult | null = null;
              if (this.deps.getUserDataDir && this.deps.getAppVersion) {
                try {
                  stabilityRecord = recordRendererProcessCrash({
                    userDataDir: this.deps.getUserDataDir(),
                    appVersion: this.deps.getAppVersion(),
                    now: this.now(),
                  });
                } catch (err) {
                  logDesktopDiagIfUnexpected("recovery.record_compositor_blank", err);
                }
              }
              logDesktopDiagIfUnexpected(
                "recovery.compositor_blank_confirmed",
                new Error(`Compositor painted uniform blank frame twice (${trigger})`),
                {
                  trigger,
                  size: `${secondCapture.width}x${secondCapture.height}`,
                  ...(stabilityRecord ? { crashesIn30m: stabilityRecord.crashCount, stabilityMode: stabilityRecord.stabilityMode } : {}),
                },
                { windowMs: 5_000 },
              );
              this.logRecovery(
                `compositor_blank_confirmed trigger=${trigger} size=${secondCapture.width}x${secondCapture.height}` +
                  `${stabilityRecord ? ` crashesIn30m=${stabilityRecord.crashCount} mode=${stabilityRecord.stabilityMode}` : ""}`,
              );
              if (stabilityRecord?.upgraded) {
                this.logRecovery(`stability_mode_upgraded mode=${stabilityRecord.stabilityMode} nextLaunch=true`);
              }
              this.triggerRateLimitedRecovery({ trigger: `compositor-blank:${trigger}`, clearCache: false });
              return "recovered-compositor-blank";
            }
          }
        }
        return "healthy";
      }

      const confirmedWait = await this.waitForBlankConfirmation();
      if (
        !confirmedWait ||
        this.disposed ||
        this.deps.isQuitting() ||
        this.deps.isSwitchingServer() ||
        this.isWindowGone() ||
        !this.win.isVisible() ||
        this.win.isMinimized()
      ) {
        return "aborted";
      }

      const secondUrl = (this.win.webContents.getURL() ?? "").trim();
      if (isBlankOrEmptyUrl(secondUrl)) {
        this.lastProbeAt = this.now();
        this.triggerRateLimitedRecovery({ trigger: `blank-url:${trigger}`, clearCache: false });
        return "recovered-blank-url";
      }
      if (!this.deps.isCurrentServerUrl(secondUrl)) {
        return "non-app-url";
      }

      const secondSnapshot = await this.runDomBlankProbe();
      if (
        this.disposed ||
        this.deps.isQuitting() ||
        this.deps.isSwitchingServer() ||
        this.isWindowGone() ||
        !this.win.isVisible() ||
        this.win.isMinimized()
      ) {
        return "aborted";
      }
      if (!isBlankDomSnapshot(secondSnapshot)) {
        return "transient-blank";
      }

      this.lastProbeAt = this.now();
      logDesktopDiagIfUnexpected(
        "recovery.blank_dom_confirmed",
        new Error(`Blank DOM confirmed twice (${trigger})`),
        { trigger },
        { windowMs: 5_000 },
      );
      this.logRecovery(`blank_dom_confirmed trigger=${trigger}`);
      this.triggerRateLimitedRecovery({ trigger: `blank-dom:${trigger}`, clearCache: true });
      return "recovered-blank-dom";
    } finally {
      this.probeInFlight = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.crashRecoveryTimer = this.clearTimer(this.crashRecoveryTimer);
    this.unresponsiveTimer = this.clearTimer(this.unresponsiveTimer);
    if (this.foregroundWatchdogTimer) {
      clearInterval(this.foregroundWatchdogTimer);
      this.foregroundWatchdogTimer = null;
    }
    this.cancelTransientNavigationTimers();
    this.cancelBlankTimers();

    if (this.powerMonitor) {
      try {
        this.powerMonitor.removeListener("resume", this.onPowerResume);
        this.powerMonitor.removeListener("unlock-screen", this.onUnlockScreen);
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.power_monitor_unbind", err);
      }
    }

    if (this.screen && typeof this.screen.removeListener === "function") {
      try {
        this.screen.removeListener("display-metrics-changed", this.onDisplayChanged);
        this.screen.removeListener("display-added", this.onDisplayChanged);
        this.screen.removeListener("display-removed", this.onDisplayChanged);
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.screen_unbind", err);
      }
    }

    if (!this.win.isDestroyed()) {
      this.win.removeListener("unresponsive", this.onUnresponsive);
      this.win.removeListener("responsive", this.onResponsive);
      this.win.removeListener("hide", this.onWindowInactive);
      this.win.removeListener("minimize", this.onWindowInactive);
      this.win.removeListener("blur", this.onWindowInactive);
      this.win.removeListener("show", this.onWindowShow);
      this.win.removeListener("restore", this.onWindowRestore);
      this.win.removeListener("focus", this.onWindowFocus);
      this.win.removeListener("closed", this.onWindowClosed);
      if (this.win.webContents && !this.win.webContents.isDestroyed()) {
        this.win.webContents.removeListener("render-process-gone", this.onRenderProcessGone);
        this.win.webContents.removeListener("did-navigate", this.onDidNavigate);
        this.win.webContents.removeListener("did-navigate-in-page", this.onDidNavigateInPage);
        this.win.webContents.removeListener("did-fail-load", this.onDidFailLoad);
        this.win.webContents.removeListener("did-finish-load", this.onDidFinishLoad);
      }
    }
  }
}

export function bindRendererRecovery(win: BrowserWindow, deps: RendererRecoveryDeps): RendererRecoveryController {
  return new RendererRecoveryController(win, deps);
}
