import type { Details } from "electron";
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logDesktopDiagIfUnexpected } from "../diag-log";
import { GPU_RESET_BLANK_CHECK_DELAY_MS, MAX_LOCAL_CRASH_DUMPS } from "./constants";
import { isAbnormalGpuProcessGone } from "./probes";
import { recordGpuProcessCrash } from "./stability-policy";
import type {
  CrashReporterLike,
  GpuChildProcessAppLike,
  GpuCrashRecordResult,
  GpuProcessGoneRecoveryDeps,
} from "./types";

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
    const win = deps.getWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;

    if (deps.invalidateWindow) {
      deps.invalidateWindow(win);
    } else {
      const wc = win.webContents;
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
