import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { logDesktopDiagIfUnexpected } from "../diag-log";
import {
  GPU_CRASH_THRESHOLD,
  GPU_CRASH_WINDOW_MS,
  GPU_FALLBACK_FILENAME,
  GPU_FALLBACK_TTL_MS,
  MAC_NORMAL_DISABLE_FEATURES,
  MAC_STABILIZED_DISABLE_FEATURES,
  WIN_NORMAL_DISABLE_FEATURES,
  RENDERER_CRASH_WINDOW_MS,
  RENDERER_SOFTWARE_THRESHOLD,
  RENDERER_STABILIZE_THRESHOLD,
} from "./constants";
import type {
  GpuCrashRecordResult,
  GpuFallbackState,
  GraphicsStabilityMode,
  RendererCrashRecordResult,
  StartupGpuAppLike,
} from "./types";

const CLOCK_SKEW_TOLERANCE_MS = 60_000;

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
      } else if (plat === "win32") {
        appLike.commandLine.appendSwitch("disable-features", WIN_NORMAL_DISABLE_FEATURES);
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
        appLike.commandLine.appendSwitch("disable-features", WIN_NORMAL_DISABLE_FEATURES);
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
  } else if (plat === "win32") {
    try {
      appLike.commandLine.appendSwitch("disable-features", WIN_NORMAL_DISABLE_FEATURES);
    } catch (err) {
      logDesktopDiagIfUnexpected("recovery.apply_win32_occlusion_fix", err);
    }
  }

  return { softwareFallback: false, stabilityMode: "normal" };
}
