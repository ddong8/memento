import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.0.229",
    isPackaged: false,
    getPath: () => tmpdir(),
  },
  BrowserWindow: class {},
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })) },
  Menu: class {
    items: unknown[] = [];
    append(item: unknown) {
      this.items.push(item);
    }
    popup() {}
  },
  MenuItem: class {},
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  screen: {
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  shell: { openExternal: vi.fn() },
  utilityProcess: { fork: vi.fn() },
}));

import { loadAppUrlWithRetry, showOrRestoreWindow } from "../src/desktop-navigation";
import {
  applyStartupHardwareAccelerationPolicy,
  bindGpuProcessGoneRecovery,
  bindRendererRecovery,
  BLANK_CONFIRM_DELAY_MS,
  BLANK_DOM_PROBE_SCRIPT,
  BLANK_PROBE_COOLDOWN_MS,
  BLANK_PROBE_TIMEOUT_MS,
  DID_FAIL_LOAD_RETRY_DELAY_MS,
  DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS,
  DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS,
  FOREGROUND_BLANK_WATCHDOG_MS,
  getGpuFallbackFilePath,
  GPU_CRASH_WINDOW_MS,
  GPU_FALLBACK_TTL_MS,
  GPU_RESET_BLANK_CHECK_DELAY_MS,
  HTTP_5XX_RETRY_DELAY_MS,
  initOfflineCrashReporter,
  isAbnormalGpuProcessGone,
  isBlankDomSnapshot,
  isUniformSolidBitmap,
  MAC_NORMAL_DISABLE_FEATURES,
  MAC_STABILIZED_DISABLE_FEATURES,
  WIN_NORMAL_DISABLE_FEATURES,
  MAX_LOCAL_CRASH_DUMPS,
  pruneLocalCrashDumps,
  readGpuFallbackState,
  recordGpuProcessCrash,
  recordRendererProcessCrash,
  RECOVERY_WINDOW_MS,
  RENDERER_CRASH_DELAYS_MS,
  RENDERER_CRASH_WINDOW_MS,
  resolveStartupStabilityMode,
  RESUME_BLANK_CHECK_DELAY_MS,
  shouldDisableHardwareAcceleration,
  STUCK_LOADING_SHELL_MS,
  UNRESPONSIVE_GRACE_MS,
  UNRESPONSIVE_PING_TIMEOUT_MS,
  WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS,
  type BlankDomSnapshot,
  type CrashReporterLike,
  type GpuChildProcessAppLike,
  type PowerMonitorLike,
  type ScreenLike,
  type StartupGpuAppLike,
} from "../src/desktop-renderer-recovery";
import {
  applyWindowMaterialTo,
  buildMainWindowBaseOptions,
  clearWebCacheOnNewVersion,
  COMPOSITOR_REPAINT_NUDGE_SCRIPT,
  invalidateWindowSurface,
  NATIVE_GLASS_SUPPORTED,
  nudgeWindowRepaint,
} from "../src/desktop-window-chrome";

const APP_ORIGIN = "https://mem.ihasy.com";
const isCurrentServer = (url: string) => url.startsWith(APP_ORIGIN);

const BLANK_SNAPSHOT: BlankDomSnapshot = {
  readyState: "complete",
  hasShell: false,
  textLen: 0,
  elementCount: 0,
  hasBusy: false,
};

const HEALTHY_SNAPSHOT: BlankDomSnapshot = {
  readyState: "complete",
  hasShell: true,
  textLen: 42,
  elementCount: 5,
  hasBusy: false,
};

function createFakeWindow(opts?: {
  url?: string;
  visible?: boolean;
  minimized?: boolean;
  focused?: boolean;
  destroyed?: boolean;
  wcDestroyed?: boolean;
  loadingMainFrame?: boolean;
  execImpl?: (script: string) => Promise<unknown>;
  clearCacheImpl?: () => Promise<void>;
}) {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  let url = opts?.url ?? `${APP_ORIGIN}/ask`;
  let visible = opts?.visible ?? true;
  let minimized = opts?.minimized ?? false;
  let focused = opts?.focused ?? true;
  let destroyed = opts?.destroyed ?? false;
  let wcDestroyed = opts?.wcDestroyed ?? false;
  let loadingMainFrame = opts?.loadingMainFrame ?? false;

  const executeJavaScript = vi.fn(opts?.execImpl ?? (async () => HEALTHY_SNAPSHOT));
  const clearCache = vi.fn(opts?.clearCacheImpl ?? (async () => {}));
  const invalidate = vi.fn();
  const stop = vi.fn();
  const forcefullyCrashRenderer = vi.fn();

  const webContents = Object.assign(wcEmitter, {
    getURL: () => url,
    isDestroyed: () => wcDestroyed,
    isLoadingMainFrame: () => loadingMainFrame,
    executeJavaScript,
    invalidate,
    stop,
    forcefullyCrashRenderer,
    session: { clearCache },
  });

  const win = Object.assign(winEmitter, {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    restore: vi.fn(),
    show: vi.fn(() => {
      visible = true;
    }),
    focus: vi.fn(() => {
      focused = true;
    }),
    loadURL: vi.fn(async () => {}),
    webContents,
  });

  return {
    win: win as unknown as Electron.BrowserWindow,
    winEmitter,
    wcEmitter,
    executeJavaScript,
    clearCache,
    invalidate,
    stop,
    forcefullyCrashRenderer,
    loadURL: win.loadURL,
    setState(next: {
      url?: string;
      visible?: boolean;
      minimized?: boolean;
      focused?: boolean;
      destroyed?: boolean;
      wcDestroyed?: boolean;
      loadingMainFrame?: boolean;
    }) {
      if (next.url !== undefined) url = next.url;
      if (next.visible !== undefined) visible = next.visible;
      if (next.minimized !== undefined) minimized = next.minimized;
      if (next.focused !== undefined) focused = next.focused;
      if (next.destroyed !== undefined) destroyed = next.destroyed;
      if (next.wcDestroyed !== undefined) wcDestroyed = next.wcDestroyed;
      if (next.loadingMainFrame !== undefined) loadingMainFrame = next.loadingMainFrame;
    },
  };
}

describe("Desktop Electron white-screen & crash self-healing", () => {
  const tmpDirs: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-recovery-"));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.useRealTimers();
    while (tmpDirs.length > 0) {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe("1) GPU crash persistence & safe startup hardware-acceleration fallback", () => {
    it("persists software fallback after >= 2 abnormal GPU crashes within 10m and auto-expires after 7 days or app upgrade", () => {
      const userDataDir = mkTmp();
      const t0 = Date.parse("2026-12-21T06:00:00.000Z");

      expect(isAbnormalGpuProcessGone({ type: "GPU", reason: "crashed" })).toBe(true);
      expect(isAbnormalGpuProcessGone({ type: "GPU", reason: "oom" })).toBe(true);
      expect(isAbnormalGpuProcessGone({ type: "GPU", reason: "launch-failed" })).toBe(true);
      expect(isAbnormalGpuProcessGone({ type: "GPU", reason: "killed" })).toBe(true);
      expect(isAbnormalGpuProcessGone({ type: "GPU", reason: "clean-exit" })).toBe(false);
      expect(isAbnormalGpuProcessGone({ type: "Utility", reason: "crashed" })).toBe(false);

      // 1st GPU crash alone must NOT disable hardware acceleration
      const first = recordGpuProcessCrash({ userDataDir, appVersion: "1.0.229", now: t0 });
      expect(first.crashCount).toBe(1);
      expect(first.fallbackEnabled).toBe(false);
      expect(shouldDisableHardwareAcceleration({ userDataDir, appVersion: "1.0.229", now: t0 + 1_000 })).toBe(false);

      // Crash outside the 10-minute window resets the rolling count
      const staleSecond = recordGpuProcessCrash({
        userDataDir,
        appVersion: "1.0.229",
        now: t0 + GPU_CRASH_WINDOW_MS + 1_000,
      });
      expect(staleSecond.crashCount).toBe(1);
      expect(staleSecond.fallbackEnabled).toBe(false);

      // 2nd crash within 10 minutes trips hardware-acceleration fallback
      const trippedAt = t0 + GPU_CRASH_WINDOW_MS + 30_000;
      const tripped = recordGpuProcessCrash({
        userDataDir,
        appVersion: "1.0.229",
        now: trippedAt,
      });
      expect(tripped.crashCount).toBe(2);
      expect(tripped.fallbackEnabled).toBe(true);
      expect(tripped.newlyEnabled).toBe(true);

      const persisted = readGpuFallbackState(getGpuFallbackFilePath(userDataDir));
      expect(persisted?.disableHardwareAcceleration).toBe(true);
      expect(persisted?.appVersion).toBe("1.0.229");
      expect(persisted?.updatedAt).toBe(trippedAt);

      // Next launch on same version within 7 days disables hardware acceleration and skips GPU switches
      const disableSpy = vi.fn();
      const switchSpy = vi.fn();
      const appMock: StartupGpuAppLike = {
        getPath: () => userDataDir,
        getVersion: () => "1.0.229",
        disableHardwareAcceleration: disableSpy,
        commandLine: { appendSwitch: switchSpy },
      };
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res = applyStartupHardwareAccelerationPolicy(appMock, { now: trippedAt + 60_000, platform: "win32" });
        expect(res.softwareFallback).toBe(true);
        expect(disableSpy).toHaveBeenCalledTimes(1);
        expect(switchSpy).toHaveBeenCalledWith("disable-features", WIN_NORMAL_DISABLE_FEATURES);
        expect(switchSpy).not.toHaveBeenCalledWith("use-angle", expect.anything());
      } finally {
        warnSpy.mockRestore();
      }

      // Auto-expires after 7 days and cleans up the file
      expect(
        shouldDisableHardwareAcceleration({
          userDataDir,
          appVersion: "1.0.229",
          now: trippedAt + GPU_FALLBACK_TTL_MS + 1,
        }),
      ).toBe(false);
      expect(existsSync(getGpuFallbackFilePath(userDataDir))).toBe(false);

      // Auto-expires immediately upon app upgrade
      recordGpuProcessCrash({ userDataDir, appVersion: "1.0.229", now: t0 });
      recordGpuProcessCrash({ userDataDir, appVersion: "1.0.229", now: t0 + 5_000 });
      expect(shouldDisableHardwareAcceleration({ userDataDir, appVersion: "1.0.229", now: t0 + 10_000 })).toBe(true);

      disableSpy.mockClear();
      switchSpy.mockClear();
      const upgradedApp: StartupGpuAppLike = {
        getPath: () => userDataDir,
        getVersion: () => "1.0.230",
        disableHardwareAcceleration: disableSpy,
        commandLine: { appendSwitch: switchSpy },
      };
      const upgradedRes = applyStartupHardwareAccelerationPolicy(upgradedApp, { now: t0 + 20_000, platform: "win32" });
      expect(upgradedRes.softwareFallback).toBe(false);
      expect(disableSpy).not.toHaveBeenCalled();
      // Uses Chromium's tested default hardware acceleration (with Windows native occlusion fix) without experimental switches
      expect(switchSpy).toHaveBeenCalledWith("disable-features", WIN_NORMAL_DISABLE_FEATURES);
      expect(switchSpy).not.toHaveBeenCalledWith("use-angle", expect.anything());
      expect(existsSync(getGpuFallbackFilePath(userDataDir))).toBe(false);
    });

    it("handles child-process-gone GPU crashes by recording state, invalidating visible window, and scheduling blank check", () => {
      const userDataDir = mkTmp();
      const appEmitter = new EventEmitter();
      const fakeApp = Object.assign(appEmitter, {
        getPath: () => userDataDir,
        getVersion: () => "1.0.229",
      }) as unknown as GpuChildProcessAppLike;

      const fakeWin = createFakeWindow({ visible: true, minimized: false });
      const scheduleBlankScreenCheck = vi.fn();
      let switching = false;
      let nowMs = 1_000_000;

      const dispose = bindGpuProcessGoneRecovery(fakeApp, {
        isQuitting: () => false,
        isSwitchingServer: () => switching,
        getWindow: () => fakeWin.win,
        getRecoveryController: () => ({ scheduleBlankScreenCheck }),
        invalidateWindow: invalidateWindowSurface,
        now: () => nowMs,
      });

      // Clean GPU exit and Utility crashes are completely ignored
      appEmitter.emit("child-process-gone", {}, { type: "GPU", reason: "clean-exit", exitCode: 0 });
      appEmitter.emit("child-process-gone", {}, { type: "Utility", reason: "crashed", exitCode: 1 });
      expect(fakeWin.invalidate).not.toHaveBeenCalled();
      expect(scheduleBlankScreenCheck).not.toHaveBeenCalled();

      // Abnormal GPU crash #1 -> invalidates visible frame & schedules gentle blank check
      appEmitter.emit("child-process-gone", {}, { type: "GPU", reason: "crashed", exitCode: 139 });
      expect(fakeWin.invalidate).toHaveBeenCalledTimes(1);
      expect(scheduleBlankScreenCheck).toHaveBeenCalledWith("gpu-process-gone", GPU_RESET_BLANK_CHECK_DELAY_MS, {
        bypassCooldown: true,
      });
      expect(shouldDisableHardwareAcceleration({ userDataDir, appVersion: "1.0.229", now: nowMs + 500 })).toBe(false);

      // Abnormal GPU crash #2 during switchingServer -> still persists fallback, skips window refresh
      nowMs += 10_000;
      switching = true;
      appEmitter.emit("child-process-gone", {}, { type: "GPU", reason: "oom", exitCode: 137 });
      expect(fakeWin.invalidate).toHaveBeenCalledTimes(1);
      expect(scheduleBlankScreenCheck).toHaveBeenCalledTimes(1);
      expect(shouldDisableHardwareAcceleration({ userDataDir, appVersion: "1.0.229", now: nowMs + 500 })).toBe(true);

      // Disposal removes listener cleanly
      dispose();
      switching = false;
      appEmitter.emit("child-process-gone", {}, { type: "GPU", reason: "killed", exitCode: 9 });
      expect(fakeWin.invalidate).toHaveBeenCalledTimes(1);

      // Window chrome options safely disable native glass in software fallback mode
      const winOpts = buildMainWindowBaseOptions({
        staticDir: join(__dirname, "..", "static"),
        baseDir: join(__dirname, "..", "dist"),
        backgroundColor: "#131620",
        dark: true,
        glassEnabled: true,
        hardwareAccelerationDisabled: true,
      });
      expect(winOpts.backgroundColor).toBe("#131620");
    });

    it("falls back gracefully to normal GPU switches if getPath('userData') throws before ready", () => {
      const switchSpy = vi.fn();
      const disableSpy = vi.fn();
      const brokenApp: StartupGpuAppLike = {
        getPath: () => {
          throw new Error("userData unavailable");
        },
        getVersion: () => "1.0.229",
        disableHardwareAcceleration: disableSpy,
        commandLine: { appendSwitch: switchSpy },
      };
      const res = applyStartupHardwareAccelerationPolicy(brokenApp, { platform: "win32" });
      expect(res.softwareFallback).toBe(false);
      expect(disableSpy).not.toHaveBeenCalled();
      expect(switchSpy).toHaveBeenCalledWith("disable-features", WIN_NORMAL_DISABLE_FEATURES);

      // macOS normal launch disables MacWebContentsOcclusion even when userData read fails
      const macRes = applyStartupHardwareAccelerationPolicy(brokenApp, { platform: "darwin" });
      expect(macRes).toEqual({ softwareFallback: false, stabilityMode: "normal" });
      expect(switchSpy).toHaveBeenCalledWith("disable-features", MAC_NORMAL_DISABLE_FEATURES);
    });
  });

  describe("2) Renderer crash auto-recovery & unresponsive grace period", () => {
    it("applies backoff (350ms -> 1500ms+clearCache -> 3000ms+clearCache) and trips circuit breaker to offline.html on 4th crash in 60s", async () => {
      vi.useFakeTimers();
      const fake = createFakeWindow();
      const pm = new EventEmitter() as unknown as PowerMonitorLike;
      const recover = vi.fn();
      const loadOffline = vi.fn(async () => {});
      let quitting = false;

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => quitting,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: loadOffline,
        powerMonitor: pm,
      });

      // clean-exit is ignored
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(recover).not.toHaveBeenCalled();
      expect(loadOffline).not.toHaveBeenCalled();

      // Attempt 1: 350ms, no clearCache
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_DELAYS_MS[0] - 50);
      expect(recover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(fake.clearCache).not.toHaveBeenCalled();

      // Attempt 2: 1,500ms + clearCache
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "oom", exitCode: 137 });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_DELAYS_MS[1] - 50);
      expect(recover).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60);
      expect(fake.clearCache).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(2);

      // Attempt 3: 3,000ms + clearCache
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: 6 });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_DELAYS_MS[2] - 50);
      expect(recover).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60);
      expect(fake.clearCache).toHaveBeenCalledTimes(2);
      expect(recover).toHaveBeenCalledTimes(3);

      // Attempt 4 within 60s -> circuit breaker trips to offline.html immediately
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: 6 });
      await vi.advanceTimersByTimeAsync(10);
      expect(loadOffline).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(3);

      // After 60s sliding window expires, auto-recovery is available again
      await vi.advanceTimersByTimeAsync(RECOVERY_WINDOW_MS + 100);
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
      await vi.advanceTimersByTimeAsync(RENDERER_CRASH_DELAYS_MS[0] + 10);
      expect(recover).toHaveBeenCalledTimes(4);

      // Ignored while quitting
      quitting = true;
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(recover).toHaveBeenCalledTimes(4);

      ctrl.dispose();
    });

    it("ignores occluded/unfocused unresponsive events, skips reload if JS liveness ping replies, and escalates genuine deadlocks", async () => {
      vi.useFakeTimers();
      let pingResult: "hang" | "alive" = "hang";
      const fake = createFakeWindow({
        visible: true,
        minimized: false,
        focused: true,
        execImpl: (script) => {
          if (script === "1") {
            return pingResult === "alive" ? Promise.resolve(1) : new Promise(() => {});
          }
          return Promise.resolve(HEALTHY_SNAPSHOT);
        },
      });
      const pm = new EventEmitter() as unknown as PowerMonitorLike;
      const recover = vi.fn();
      const loadOffline = vi.fn(async () => {});
      const diagLines: string[] = [];

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: loadOffline,
        powerMonitor: pm,
        onDiagnostic: (line) => diagLines.push(line),
      });

      // Responsive before grace window cancels recovery
      fake.winEmitter.emit("unresponsive");
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_GRACE_MS - 1_000);
      fake.winEmitter.emit("responsive");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(recover).not.toHaveBeenCalled();

      // Occluded/unfocused window (common on Windows when behind another app) must NOT trigger reload
      fake.setState({ visible: true, minimized: false, focused: false });
      fake.winEmitter.emit("unresponsive");
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_GRACE_MS + UNRESPONSIVE_PING_TIMEOUT_MS + 100);
      expect(recover).not.toHaveBeenCalled();

      // Focused window whose renderer already unblocked (JS ping returns 1) must NOT trigger reload
      pingResult = "alive";
      fake.setState({ visible: true, minimized: false, focused: true });
      fake.winEmitter.emit("unresponsive");
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_GRACE_MS + 100);
      expect(recover).not.toHaveBeenCalled();

      // Focused window genuinely hung (JS ping also times out) stops current load and recovers (1st attempt)
      pingResult = "hang";
      fake.winEmitter.emit("unresponsive");
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_GRACE_MS - 100);
      expect(recover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100 + UNRESPONSIVE_PING_TIMEOUT_MS + 50);
      expect(fake.stop).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(fake.forcefullyCrashRenderer).not.toHaveBeenCalled();
      expect(diagLines.some((l) => l.includes("renderer_unresponsive"))).toBe(true);

      // 2nd consecutive genuine deadlock escalates to forcefullyCrashRenderer() to break JS deadlocks
      fake.winEmitter.emit("unresponsive");
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_GRACE_MS + UNRESPONSIVE_PING_TIMEOUT_MS + 50);
      expect(fake.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);

      // render-process-gone resets consecutive counter and cancels any pending unresponsive timer
      fake.winEmitter.emit("unresponsive");
      await vi.advanceTimersByTimeAsync(5_000);
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_GRACE_MS + UNRESPONSIVE_PING_TIMEOUT_MS + 1_000);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(fake.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);

      ctrl.dispose();
    });
  });

  describe("3) HTTP 5xx error page recovery & did-fail-load blind-spot fixes", () => {
    it("retries HTTP 502/503/504 up to 2 times within 30s, loads offline.html on 3rd, and resets counter on 2xx/3xx", async () => {
      vi.useFakeTimers();
      const fake = createFakeWindow();
      const pm = new EventEmitter() as unknown as PowerMonitorLike;
      const recover = vi.fn();
      const loadOffline = vi.fn(async () => {});

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: loadOffline,
        powerMonitor: pm,
      });

      // 1st 502 -> retries after 1,500ms
      fake.wcEmitter.emit("did-navigate", {}, `${APP_ORIGIN}/ask`, 502, "Bad Gateway");
      await vi.advanceTimersByTimeAsync(HTTP_5XX_RETRY_DELAY_MS - 50);
      expect(recover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60);
      expect(recover).toHaveBeenCalledTimes(1);

      // 2nd 503 -> retries after 1,500ms
      fake.wcEmitter.emit("did-navigate", {}, `${APP_ORIGIN}/ask`, 503, "Service Unavailable");
      await vi.advanceTimersByTimeAsync(HTTP_5XX_RETRY_DELAY_MS + 10);
      expect(recover).toHaveBeenCalledTimes(2);
      expect(loadOffline).not.toHaveBeenCalled();

      // 3rd consecutive 504 within 30s -> falls back directly to offline.html
      fake.wcEmitter.emit("did-navigate", {}, `${APP_ORIGIN}/ask`, 504, "Gateway Timeout");
      await vi.advanceTimersByTimeAsync(10);
      expect(loadOffline).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(2);

      // A successful 200 resets the consecutive 5xx counter
      fake.wcEmitter.emit("did-navigate", {}, `${APP_ORIGIN}/ask`, 200, "OK");
      fake.wcEmitter.emit("did-navigate", {}, `${APP_ORIGIN}/ask`, 502, "Bad Gateway");
      await vi.advanceTimersByTimeAsync(HTTP_5XX_RETRY_DELAY_MS + 10);
      expect(recover).toHaveBeenCalledTimes(3);
      expect(loadOffline).toHaveBeenCalledTimes(1);

      // Foreign origins with 5xx are ignored
      fake.wcEmitter.emit("did-navigate", {}, "https://github.com/login", 502, "Bad Gateway");
      await vi.advanceTimersByTimeAsync(HTTP_5XX_RETRY_DELAY_MS + 100);
      expect(recover).toHaveBeenCalledTimes(3);

      ctrl.dispose();
    });

    it("handles did-fail-load for empty URL, about:blank, and current server URL with 1 transient retry before offline.html", async () => {
      vi.useFakeTimers();
      const fake = createFakeWindow({ url: "about:blank" });
      const pm = new EventEmitter() as unknown as PowerMonitorLike;
      const recover = vi.fn();
      const loadOffline = vi.fn(async () => {});

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: loadOffline,
        powerMonitor: pm,
      });

      // ERR_ABORTED (-3), subframes, and foreign URLs are ignored
      fake.wcEmitter.emit("did-fail-load", {}, -3, "ERR_ABORTED", `${APP_ORIGIN}/ask`, true);
      fake.wcEmitter.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", `${APP_ORIGIN}/ask`, false);
      fake.wcEmitter.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://github.com/login", true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(recover).not.toHaveBeenCalled();
      expect(loadOffline).not.toHaveBeenCalled();

      // 1st failure on about:blank -> retries once after 1,000ms
      fake.wcEmitter.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "about:blank", true);
      await vi.advanceTimersByTimeAsync(DID_FAIL_LOAD_RETRY_DELAY_MS - 50);
      expect(recover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(loadOffline).not.toHaveBeenCalled();

      // 2nd failure (empty URL) within retry window -> falls back directly to offline.html
      fake.wcEmitter.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "", true);
      await vi.advanceTimersByTimeAsync(10);
      expect(loadOffline).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(1);

      // Successful load resets retry allowance; navigating to file://offline.html cancels pending retry
      fake.setState({ url: `${APP_ORIGIN}/ask` });
      fake.wcEmitter.emit("did-navigate", {}, `${APP_ORIGIN}/ask`, 200, "OK");
      fake.wcEmitter.emit("did-fail-load", {}, -106, "ERR_INTERNET_DISCONNECTED", `${APP_ORIGIN}/ask`, true);
      fake.setState({ url: "file:///app/static/offline.html" });
      fake.wcEmitter.emit("did-navigate", {}, "file:///app/static/offline.html", -1, "");
      await vi.advanceTimersByTimeAsync(DID_FAIL_LOAD_RETRY_DELAY_MS + 500);
      expect(recover).toHaveBeenCalledTimes(1);

      ctrl.dispose();
    });
  });

  describe("4) Active blank-screen watchdog, showOrRestoreWindow about:blank self-heal, and disposal", () => {
    it("recovers stranded empty/about:blank URLs in showOrRestoreWindow unless switchingServer is active", () => {
      const recover = vi.fn();
      const blankWin = createFakeWindow({ url: "about:blank" });

      showOrRestoreWindow({
        getWindow: () => blankWin.win,
        createWindow: vi.fn(),
        navigateApp: vi.fn(async () => {}),
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
      });
      expect(recover).toHaveBeenCalledTimes(1);

      blankWin.setState({ url: "" });
      showOrRestoreWindow({
        getWindow: () => blankWin.win,
        createWindow: vi.fn(),
        navigateApp: vi.fn(async () => {}),
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
      });
      expect(recover).toHaveBeenCalledTimes(2);

      // Never interferes while switchingServer is true
      showOrRestoreWindow({
        getWindow: () => blankWin.win,
        createWindow: vi.fn(),
        navigateApp: vi.fn(async () => {}),
        isSwitchingServer: () => true,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
      });
      expect(recover).toHaveBeenCalledTimes(2);
    });

    it("requires two consecutive blank DOM probes separated by 1,500ms with zero false positives", async () => {
      vi.useFakeTimers();

      // Direct snapshot classification checks
      expect(isBlankDomSnapshot(BLANK_SNAPSHOT)).toBe(true);
      expect(isBlankDomSnapshot({ ...BLANK_SNAPSHOT, readyState: "interactive" })).toBe(false);
      expect(isBlankDomSnapshot({ ...BLANK_SNAPSHOT, hasShell: true })).toBe(false);
      expect(isBlankDomSnapshot({ ...BLANK_SNAPSHOT, hasBusy: true })).toBe(false);
      expect(isBlankDomSnapshot({ ...BLANK_SNAPSHOT, textLen: 1 })).toBe(false);
      expect(isBlankDomSnapshot({ ...BLANK_SNAPSHOT, elementCount: 1 })).toBe(false);
      expect(isBlankDomSnapshot(null)).toBe(false);
      expect(BLANK_DOM_PROBE_SCRIPT).toContain("[data-memento-shell]");
      expect(BLANK_DOM_PROBE_SCRIPT).toContain('[aria-busy="true"], [role="progressbar"]');

      // Actually execute BLANK_DOM_PROBE_SCRIPT against mock DOM objects to verify probe JS logic
      const evalProbe = (mockDoc: Record<string, unknown>, mockWin: Record<string, unknown> = {}) => {
        const fn = new Function("document", "window", `return ${BLANK_DOM_PROBE_SCRIPT};`);
        return fn(mockDoc, mockWin) as BlankDomSnapshot | null;
      };
      const makeNode = (opts: { width: number; height: number; display?: string; visibility?: string; opacity?: string }) => ({
        getBoundingClientRect: () => ({ width: opts.width, height: opts.height }),
        _style: {
          display: opts.display ?? "block",
          visibility: opts.visibility ?? "visible",
          opacity: opts.opacity ?? "1",
        },
      });
      const mockGetComputedStyle = (el: { _style?: Record<string, string> }) => el._style ?? {};

      // Empty DOM with only hidden/zero-size nodes -> detected as blank
      expect(
        isBlankDomSnapshot(
          evalProbe(
            {
              readyState: "complete",
              querySelector: () => null,
              body: {
                innerText: "   \n ",
                querySelectorAll: () => [
                  makeNode({ width: 100, height: 40, display: "none" }),
                  makeNode({ width: 100, height: 40, visibility: "hidden" }),
                  makeNode({ width: 100, height: 40, opacity: "0" }),
                  makeNode({ width: 0, height: 0 }),
                ],
              },
            },
            { getComputedStyle: mockGetComputedStyle },
          ),
        ),
      ).toBe(true);

      // Visible interactive/media element even without text -> NOT blank
      expect(
        isBlankDomSnapshot(
          evalProbe(
            {
              readyState: "complete",
              querySelector: () => null,
              body: {
                innerText: "",
                querySelectorAll: () => [makeNode({ width: 24, height: 24 })],
              },
            },
            { getComputedStyle: mockGetComputedStyle },
          ),
        ),
      ).toBe(false);

      // Shell marker present -> NOT blank
      expect(
        isBlankDomSnapshot(
          evalProbe({
            readyState: "complete",
            querySelector: (sel: string) => (sel.includes("data-memento-shell") ? {} : null),
            body: { innerText: "", querySelectorAll: () => [] },
          }),
        ),
      ).toBe(false);

      // Busy progress indicator present -> NOT blank
      expect(
        isBlankDomSnapshot(
          evalProbe({
            readyState: "complete",
            querySelector: (sel: string) => (sel.includes("aria-busy") ? {} : null),
            body: { innerText: "", querySelectorAll: () => [] },
          }),
        ),
      ).toBe(false);

      // Scenario A: 1st probe blank, 2nd probe after 1,500ms hydrated -> ZERO false positive!
      const snapshotsA: Array<BlankDomSnapshot | null> = [BLANK_SNAPSHOT, HEALTHY_SNAPSHOT];
      const fakeA = createFakeWindow({
        url: `${APP_ORIGIN}/ask`,
        execImpl: async () => snapshotsA.shift() ?? HEALTHY_SNAPSHOT,
      });
      const pmA = new EventEmitter() as unknown as PowerMonitorLike;
      const recoverA = vi.fn();
      const loadOfflineA = vi.fn(async () => {});

      const ctrlA = bindRendererRecovery(fakeA.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recoverA,
        loadOfflinePage: loadOfflineA,
        powerMonitor: pmA,
      });

      const outcomePromiseA = ctrlA.checkAndHealBlankScreen("test-transient");
      await vi.advanceTimersByTimeAsync(BLANK_CONFIRM_DELAY_MS + 20);
      expect(await outcomePromiseA).toBe("transient-blank");
      expect(fakeA.executeJavaScript).toHaveBeenCalledTimes(2);
      expect(fakeA.clearCache).not.toHaveBeenCalled();
      expect(recoverA).not.toHaveBeenCalled();

      // Scenario B: executeJavaScript hangs past 1,500ms timeout -> NOT treated as blank (no false positive)
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fakeA.executeJavaScript.mockImplementationOnce(() => new Promise(() => {}));
      const timeoutOutcomePromise = ctrlA.checkAndHealBlankScreen("test-timeout");
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_TIMEOUT_MS + 20);
      expect(await timeoutOutcomePromise).toBe("healthy");
      expect(recoverA).not.toHaveBeenCalled();

      // Scenario C: Two consecutive blank probes -> clearCache() + recoverWindowToCurrentServer()
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fakeA.executeJavaScript.mockImplementation(async () => BLANK_SNAPSHOT);
      const blankPromise = ctrlA.checkAndHealBlankScreen("test-confirmed-blank");
      await vi.advanceTimersByTimeAsync(BLANK_CONFIRM_DELAY_MS + 20);
      expect(await blankPromise).toBe("recovered-blank-dom");
      expect(fakeA.clearCache).toHaveBeenCalledTimes(1);
      expect(recoverA).toHaveBeenCalledTimes(1);

      // Cooldown prevents re-probing within 10s
      expect(await ctrlA.checkAndHealBlankScreen("test-cooldown")).toBe("cooldown");

      ctrlA.dispose();
    });

    it("triggers blank-screen checks on powerMonitor resume (1800ms), inactive->focus, did-finish-load (3000ms), and cleans up on closed", async () => {
      vi.useFakeTimers();
      const fake = createFakeWindow({
        url: `${APP_ORIGIN}/ask`,
        execImpl: async () => BLANK_SNAPSHOT,
      });
      const pmEmitter = new EventEmitter();
      const recover = vi.fn();
      const loadOffline = vi.fn(async () => {});

      bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: loadOffline,
        powerMonitor: pmEmitter as unknown as PowerMonitorLike,
      });

      // 1) powerMonitor resume waits 1,800ms then confirms 2 blank probes (1,500ms apart) -> recover #1
      pmEmitter.emit("resume");
      await vi.advanceTimersByTimeAsync(RESUME_BLANK_CHECK_DELAY_MS - 100);
      expect(fake.executeJavaScript).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(150 + BLANK_CONFIRM_DELAY_MS + 50);
      expect(fake.clearCache).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(1);

      // 2) Focus without preceding blur/hide does nothing; blur -> focus after cooldown probes & recovers (#2)
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fake.executeJavaScript.mockClear();
      fake.winEmitter.emit("focus");
      await vi.advanceTimersByTimeAsync(WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS + 500);
      expect(fake.executeJavaScript).not.toHaveBeenCalled();

      fake.winEmitter.emit("blur");
      fake.winEmitter.emit("focus");
      await vi.advanceTimersByTimeAsync(WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS + BLANK_CONFIRM_DELAY_MS + 100);
      expect(recover).toHaveBeenCalledTimes(2);

      // 3) did-finish-load on about:blank waits 3,000ms and recovers immediately (#3)
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fake.setState({ url: "about:blank" });
      fake.wcEmitter.emit("did-finish-load");
      await vi.advanceTimersByTimeAsync(DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS - 100);
      expect(recover).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(150);
      expect(recover).toHaveBeenCalledTimes(3);

      // 4) 4th recovery within 60s window trips circuit breaker to offline.html
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fake.winEmitter.emit("hide");
      fake.winEmitter.emit("show");
      await vi.advanceTimersByTimeAsync(WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS + 50);
      expect(loadOffline).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(3);

      // 5) Closing the window disposes ALL listeners (including powerMonitor) & timers with zero leaks
      expect(pmEmitter.listenerCount("resume")).toBe(1);
      fake.winEmitter.emit("closed");
      expect(pmEmitter.listenerCount("resume")).toBe(0);
      expect(fake.winEmitter.listenerCount("unresponsive")).toBe(0);
      expect(fake.winEmitter.listenerCount("focus")).toBe(0);
      expect(fake.wcEmitter.listenerCount("render-process-gone")).toBe(0);
      expect(fake.wcEmitter.listenerCount("did-navigate")).toBe(0);
      expect(fake.wcEmitter.listenerCount("did-fail-load")).toBe(0);
      expect(fake.wcEmitter.listenerCount("did-finish-load")).toBe(0);

      // Emitting events after closed does nothing
      fake.executeJavaScript.mockClear();
      pmEmitter.emit("resume");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fake.executeJavaScript).not.toHaveBeenCalled();
    });

    it("avoids non-OSR invalidate() on routine show/display changes, deduplicates window material, catches foreground blanks only when focused, and bounds hung loadURL", async () => {
      vi.useFakeTimers();
      const fake = createFakeWindow({
        url: `${APP_ORIGIN}/ask`,
        focused: true,
        execImpl: async () => BLANK_SNAPSHOT,
      });
      const pmEmitter = new EventEmitter();
      const screenEmitter = new EventEmitter();
      const recover = vi.fn();
      const loadOffline = vi.fn(async () => {});
      const diagLines: string[] = [];

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: loadOffline,
        powerMonitor: pmEmitter as unknown as PowerMonitorLike,
        screen: screenEmitter as unknown as ScreenLike,
        invalidateWindow: invalidateWindowSurface,
        onDiagnostic: (line) => diagLines.push(line),
        foregroundWatchdogMs: FOREGROUND_BLANK_WATCHDOG_MS,
      });

      // 1) display-metrics-changed while focused triggers blank check without non-OSR invalidate()
      screenEmitter.emit("display-metrics-changed");
      expect(fake.invalidate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS + BLANK_CONFIRM_DELAY_MS + 50);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(diagLines.some((l) => l.includes("blank_dom_confirmed"))).toBe(true);

      // 2) hide -> show does NOT call non-OSR invalidate()
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fake.executeJavaScript.mockImplementation(async () => HEALTHY_SNAPSHOT);
      fake.winEmitter.emit("hide");
      fake.winEmitter.emit("show");
      expect(fake.invalidate).not.toHaveBeenCalled();

      // 3) did-navigate-in-page triggers blank check after settle delay
      await vi.advanceTimersByTimeAsync(BLANK_PROBE_COOLDOWN_MS + 100);
      fake.executeJavaScript.mockImplementation(async () => BLANK_SNAPSHOT);
      fake.wcEmitter.emit("did-navigate-in-page", {}, `${APP_ORIGIN}/memory`, true);
      await vi.advanceTimersByTimeAsync(DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS + BLANK_CONFIRM_DELAY_MS + 50);
      expect(recover).toHaveBeenCalledTimes(2);

      // 4) Unfocused/occluded window is skipped by foreground watchdog; focused window is caught
      fake.setState({ focused: false });
      await vi.advanceTimersByTimeAsync(FOREGROUND_BLANK_WATCHDOG_MS + BLANK_CONFIRM_DELAY_MS + 100);
      expect(recover).toHaveBeenCalledTimes(2);

      fake.setState({ focused: true });
      await vi.advanceTimersByTimeAsync(FOREGROUND_BLANK_WATCHDOG_MS + BLANK_CONFIRM_DELAY_MS + 100);
      expect(recover).toHaveBeenCalledTimes(3);

      // Dispose unbinds screen listeners & foreground watchdog cleanly
      expect(screenEmitter.listenerCount("display-metrics-changed")).toBe(1);
      ctrl.dispose();
      expect(screenEmitter.listenerCount("display-metrics-changed")).toBe(0);
      expect(fake.wcEmitter.listenerCount("did-navigate-in-page")).toBe(0);

      // 5) applyWindowMaterialTo deduplicates identical background/material calls on the same window
      const setBg = vi.fn();
      const setVib = vi.fn();
      const setMat = vi.fn();
      const matWin = {
        isDestroyed: () => false,
        setBackgroundColor: setBg,
        setVibrancy: setVib,
        setBackgroundMaterial: setMat,
      } as unknown as Electron.BrowserWindow;
      applyWindowMaterialTo(matWin, { backgroundColor: "#FFFFFF", glassEnabled: true });
      applyWindowMaterialTo(matWin, { backgroundColor: "#FFFFFF", glassEnabled: true });
      expect(setBg).toHaveBeenCalledTimes(1);
      applyWindowMaterialTo(matWin, { backgroundColor: "#131620", glassEnabled: true });
      expect(setBg).toHaveBeenCalledTimes(2);

      // 6) loadAppUrlWithRetry bounds a hung w.loadURL() with timeout, calls stop(), and falls back to offline.html
      const hungWin = createFakeWindow({ url: `${APP_ORIGIN}/ask` });
      hungWin.loadURL.mockImplementation(() => new Promise<void>(() => {}));
      const offlineFallback = vi.fn(async () => {});
      const loadPromise = loadAppUrlWithRetry({
        getWindow: () => hungWin.win,
        hasToken: true,
        serverOrigin: () => APP_ORIGIN,
        handoffUrl: async () => undefined,
        isCurrentServerUrl: isCurrentServer,
        loadOfflinePage: offlineFallback,
        loadTimeoutMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      await loadPromise;
      expect(hungWin.stop).toHaveBeenCalledTimes(1);
      expect(offlineFallback).toHaveBeenCalledTimes(1);
    });
  });

  describe("6) Tiered renderer crash stability fallback, Win11 Mica removal & offline crash dumps", () => {
    it("disables native DWM glass globally to eliminate invisible Win11 Mica composition crashes", () => {
      expect(NATIVE_GLASS_SUPPORTED).toBe(false);
      const opts = buildMainWindowBaseOptions({
        staticDir: join(__dirname, "..", "static"),
        baseDir: join(__dirname, "..", "dist"),
        backgroundColor: "#FFFFFF",
        dark: false,
        glassEnabled: true,
      });
      expect(opts.webPreferences?.additionalArguments).toEqual([]);
      if ("backgroundMaterial" in opts) {
        expect(opts.backgroundMaterial).toBe("none");
      }
    });

    it("escalates repeated renderer crashes through Stage 1 (stabilized) to Stage 2 (software) and applies startup switches only when tripped", () => {
      const userDataDir = mkTmp();
      const t0 = Date.parse("2026-12-23T04:00:00.000Z");

      // 1st crash stays normal
      const r1 = recordRendererProcessCrash({ userDataDir, appVersion: "1.0.253", now: t0 });
      expect(r1.crashCount).toBe(1);
      expect(r1.stabilityMode).toBe("normal");
      expect(r1.upgraded).toBe(false);
      expect(resolveStartupStabilityMode({ userDataDir, appVersion: "1.0.253", now: t0 + 1_000 })).toBe("normal");

      // 2nd crash within 30m escalates to Stage 1 ("stabilized")
      const r2 = recordRendererProcessCrash({ userDataDir, appVersion: "1.0.253", now: t0 + 120_000 });
      expect(r2.crashCount).toBe(2);
      expect(r2.stabilityMode).toBe("stabilized");
      expect(r2.softwareFallback).toBe(false);
      expect(r2.upgraded).toBe(true);

      // Next startup in Stage 1 on Windows applies stability switches without disabling hardware acceleration
      const disableSpy = vi.fn();
      const switchSpy = vi.fn();
      const appMock: StartupGpuAppLike = {
        getPath: () => userDataDir,
        getVersion: () => "1.0.253",
        disableHardwareAcceleration: disableSpy,
        commandLine: { appendSwitch: switchSpy },
      };
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res = applyStartupHardwareAccelerationPolicy(appMock, {
          now: t0 + 180_000,
          platform: "win32",
        });
        expect(res).toEqual({ softwareFallback: false, stabilityMode: "stabilized" });
        expect(disableSpy).not.toHaveBeenCalled();
        expect(switchSpy).toHaveBeenCalledWith("disable-backgrounding-occluded-windows");
        expect(switchSpy).toHaveBeenCalledWith("disable-renderer-backgrounding");
        expect(switchSpy).toHaveBeenCalledWith("use-angle", "d3d11");
      } finally {
        warnSpy.mockRestore();
      }

      // 2 more crashes after Stage 1 escalate to Stage 2 ("software")
      const r3 = recordRendererProcessCrash({ userDataDir, appVersion: "1.0.253", now: t0 + 240_000 });
      expect(r3.stabilityMode).toBe("stabilized");
      const r4 = recordRendererProcessCrash({ userDataDir, appVersion: "1.0.253", now: t0 + 300_000 });
      expect(r4.stabilityMode).toBe("software");
      expect(r4.softwareFallback).toBe(true);
      expect(r4.upgraded).toBe(true);

      disableSpy.mockClear();
      switchSpy.mockClear();
      const warnSpy2 = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const res2 = applyStartupHardwareAccelerationPolicy(appMock, {
          now: t0 + 360_000,
          platform: "win32",
        });
        expect(res2).toEqual({ softwareFallback: true, stabilityMode: "software" });
        expect(disableSpy).toHaveBeenCalledTimes(1);
        expect(switchSpy).toHaveBeenCalledWith("disable-features", WIN_NORMAL_DISABLE_FEATURES);
        expect(switchSpy).not.toHaveBeenCalledWith("use-angle", expect.anything());
      } finally {
        warnSpy2.mockRestore();
      }

      // Crashes outside the 30-minute window do not combine
      const userDataDir2 = mkTmp();
      recordRendererProcessCrash({ userDataDir: userDataDir2, appVersion: "1.0.253", now: t0 });
      const late = recordRendererProcessCrash({
        userDataDir: userDataDir2,
        appVersion: "1.0.253",
        now: t0 + RENDERER_CRASH_WINDOW_MS + 10_000,
      });
      expect(late.crashCount).toBe(1);
      expect(late.stabilityMode).toBe("normal");
    });

    it("persists renderer crash escalation directly from RendererRecoveryController with route & visibility diagnostics", () => {
      vi.useFakeTimers();
      const userDataDir = mkTmp();
      let nowMs = Date.parse("2026-12-23T04:30:00.000Z");
      const fake = createFakeWindow({ url: `${APP_ORIGIN}/ask?c=123`, visible: true, focused: true });
      const diagLines: string[] = [];
      const recover = vi.fn();

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: vi.fn(async () => {}),
        getUserDataDir: () => userDataDir,
        getAppVersion: () => "1.0.253",
        powerMonitor: null,
        screen: null,
        now: () => nowMs,
        onDiagnostic: (line) => diagLines.push(line),
      });

      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: -2147483645 });
      expect(diagLines.some((l) => l.includes("route=/ask") && l.includes("visible=true") && l.includes("crashesIn30m=1"))).toBe(true);

      nowMs += 65_000;
      fake.wcEmitter.emit("render-process-gone", {}, { reason: "crashed", exitCode: -2147483645 });
      expect(diagLines.some((l) => l.includes("stability_mode_upgraded mode=stabilized"))).toBe(true);
      expect(resolveStartupStabilityMode({ userDataDir, appVersion: "1.0.253", now: nowMs + 1_000 })).toBe("stabilized");

      ctrl.dispose();
    });

    it("starts crashReporter offline-only (uploadToServer: false) and prunes local .dmp dumps beyond maxKeep", () => {
      const dumpDir = mkTmp();
      const reportsDir = join(dumpDir, "reports");
      mkdirSync(reportsDir, { recursive: true });

      for (let i = 0; i < MAX_LOCAL_CRASH_DUMPS + 3; i += 1) {
        const p = join(reportsDir, `crash-${i}.dmp`);
        writeFileSync(p, `dump-${i}`);
        const t = new Date(1_700_000_000_000 + i * 10_000);
        utimesSync(p, t, t);
      }
      // Non-.dmp metadata files must never be touched
      writeFileSync(join(reportsDir, "settings.dat"), "keep");

      const startSpy = vi.fn();
      const reporter: CrashReporterLike = { start: startSpy };
      const res = initOfflineCrashReporter(reporter, { crashDumpsDir: dumpDir });

      expect(res.started).toBe(true);
      expect(res.pruned).toBe(3);
      expect(startSpy).toHaveBeenCalledWith({
        productName: "Memento",
        submitURL: "",
        uploadToServer: false,
        compress: true,
      });

      const remaining = readdirSync(reportsDir).sort();
      expect(remaining).toEqual([
        "crash-3.dmp",
        "crash-4.dmp",
        "crash-5.dmp",
        "crash-6.dmp",
        "crash-7.dmp",
        "settings.dat",
      ]);
      expect(pruneLocalCrashDumps(join(dumpDir, "missing"))).toBe(0);
    });
  });

  describe("7) macOS silent compositor blank-screen prevention, unlock-screen recovery, stuck loading shell & cache-clear ordering", () => {
    it("applies macOS-specific occlusion & SkiaGraphite disable-features across normal, stabilized, and software modes", () => {
      const userDataDir = mkTmp();
      const t0 = Date.parse("2026-12-23T08:00:00.000Z");
      const disableSpy = vi.fn();
      const switchSpy = vi.fn();
      const appMock: StartupGpuAppLike = {
        getPath: () => userDataDir,
        getVersion: () => "1.0.257",
        disableHardwareAcceleration: disableSpy,
        commandLine: { appendSwitch: switchSpy },
      };

      // Normal macOS startup disables MacWebContentsOcclusion
      const normalRes = applyStartupHardwareAccelerationPolicy(appMock, { now: t0, platform: "darwin" });
      expect(normalRes).toEqual({ softwareFallback: false, stabilityMode: "normal" });
      expect(disableSpy).not.toHaveBeenCalled();
      expect(switchSpy).toHaveBeenCalledWith("disable-features", MAC_NORMAL_DISABLE_FEATURES);

      // Stage 1 stabilized macOS startup disables both MacWebContentsOcclusion and SkiaGraphite
      recordRendererProcessCrash({ userDataDir, appVersion: "1.0.257", now: t0 });
      recordRendererProcessCrash({ userDataDir, appVersion: "1.0.257", now: t0 + 10_000 });
      switchSpy.mockClear();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const stabRes = applyStartupHardwareAccelerationPolicy(appMock, { now: t0 + 20_000, platform: "darwin" });
        expect(stabRes).toEqual({ softwareFallback: false, stabilityMode: "stabilized" });
        expect(switchSpy).toHaveBeenCalledWith("disable-backgrounding-occluded-windows");
        expect(switchSpy).toHaveBeenCalledWith("disable-renderer-backgrounding");
        expect(switchSpy).toHaveBeenCalledWith("disable-features", MAC_STABILIZED_DISABLE_FEATURES);
      } finally {
        warnSpy.mockRestore();
      }

      // Stage 2 software fallback on macOS disables hardware acceleration and MacWebContentsOcclusion
      recordRendererProcessCrash({ userDataDir, appVersion: "1.0.257", now: t0 + 30_000 });
      recordRendererProcessCrash({ userDataDir, appVersion: "1.0.257", now: t0 + 40_000 });
      switchSpy.mockClear();
      disableSpy.mockClear();
      const warnSpy2 = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const swRes = applyStartupHardwareAccelerationPolicy(appMock, { now: t0 + 50_000, platform: "darwin" });
        expect(swRes).toEqual({ softwareFallback: true, stabilityMode: "software" });
        expect(disableSpy).toHaveBeenCalledTimes(1);
        expect(switchSpy).toHaveBeenCalledWith("disable-features", MAC_NORMAL_DISABLE_FEATURES);
      } finally {
        warnSpy2.mockRestore();
      }
    });

    it("disables Windows native window occlusion tracking so hidden remote-desktop host windows are never throttled", () => {
      const userDataDir = mkTmp();
      const t0 = Date.parse("2026-12-23T08:00:00.000Z");
      const disableSpy = vi.fn();
      const switchSpy = vi.fn();
      const appMock: StartupGpuAppLike = {
        getPath: () => userDataDir,
        getVersion: () => "1.0.327",
        disableHardwareAcceleration: disableSpy,
        commandLine: { appendSwitch: switchSpy },
      };

      const normalRes = applyStartupHardwareAccelerationPolicy(appMock, { now: t0, platform: "win32" });
      expect(normalRes).toEqual({ softwareFallback: false, stabilityMode: "normal" });
      expect(switchSpy).toHaveBeenCalledWith("disable-features", WIN_NORMAL_DISABLE_FEATURES);
    });

    it("detects uniform monochrome BGRA frames accurately while ignoring real UI bitmaps", () => {
      const makeSolid = (w: number, h: number, b: number, g: number, r: number) => {
        const buf = Buffer.alloc(w * h * 4);
        for (let i = 0; i < buf.length; i += 4) {
          buf[i] = b;
          buf[i + 1] = g;
          buf[i + 2] = r;
          buf[i + 3] = 255;
        }
        return buf;
      };

      // Pure white 200x200 frame -> uniform blank
      const solidWhite = makeSolid(200, 200, 255, 255, 255);
      expect(isUniformSolidBitmap(solidWhite, 200, 200)).toBe(true);

      // Tiny 1-bit color dithering inside tolerance -> still uniform blank
      solidWhite[(100 * 200 + 100) * 4] = 254;
      expect(isUniformSolidBitmap(solidWhite, 200, 200)).toBe(true);

      // Real UI content (e.g. text/sidebar line inside the interior 80% region) -> NOT uniform
      const withUi = makeSolid(200, 200, 255, 255, 255);
      for (let y = 40; y < 160; y++) {
        const idx = (y * 200 + 60) * 4;
        withUi[idx] = 220;
        withUi[idx + 1] = 220;
        withUi[idx + 2] = 220;
      }
      expect(isUniformSolidBitmap(withUi, 200, 200)).toBe(false);

      // Invalid/tiny buffers return false safely
      expect(isUniformSolidBitmap(Buffer.alloc(16), 4, 4)).toBe(false);
      expect(isUniformSolidBitmap(null, 200, 200)).toBe(false);
    });

    it("heals silent macOS compositor white screens via gentle repaint first, then reloads & escalates if still blank, and listens to unlock-screen", async () => {
      vi.useFakeTimers();
      const userDataDir = mkTmp();
      let nowMs = Date.parse("2026-12-23T08:10:00.000Z");

      const makeBitmap = (solid: boolean) => {
        const w = 120;
        const h = 120;
        const buf = Buffer.alloc(w * h * 4, 255);
        if (!solid) {
          for (let y = 20; y < 100; y++) {
            for (let x = 48; x < 56; x++) {
              const idx = (y * w + x) * 4;
              buf[idx] = 40;
              buf[idx + 1] = 40;
              buf[idx + 2] = 40;
            }
          }
        }
        return {
          isEmpty: () => false,
          getSize: () => ({ width: w, height: h }),
          toBitmap: () => buf,
        };
      };

      const frames: Array<ReturnType<typeof makeBitmap>> = [
        // Case A: uniform blank -> gentle repaint fixes it on 2nd capture (zero reload!)
        makeBitmap(true),
        makeBitmap(false),
        // Case B: uniform blank twice even after repaint -> confirmed compositor blank -> reload + record stability #1
        makeBitmap(true),
        makeBitmap(true),
        // Case C: 2nd confirmed compositor blank -> escalates to Stage 1 stabilized (SkiaGraphite disabled)
        makeBitmap(true),
        makeBitmap(true),
      ];

      const fake = createFakeWindow({
        url: `${APP_ORIGIN}/ask`,
        visible: true,
        focused: true,
        execImpl: async () => ({ ...HEALTHY_SNAPSHOT, shellState: "1" }),
      });
      const capturePage = vi.fn(async () => frames.shift() ?? makeBitmap(false));
      (fake.win.webContents as unknown as { capturePage: typeof capturePage }).capturePage = capturePage;

      const pmEmitter = new EventEmitter();
      const nudgeSpy = vi.fn(() => true);
      const recover = vi.fn();
      const diagLines: string[] = [];

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: vi.fn(async () => {}),
        getUserDataDir: () => userDataDir,
        getAppVersion: () => "1.0.257",
        powerMonitor: pmEmitter as unknown as PowerMonitorLike,
        screen: null,
        platform: "darwin",
        nudgeWindowRepaint: nudgeSpy,
        now: () => nowMs,
        onDiagnostic: (line) => diagLines.push(line),
      });

      // Case A: unlock-screen nudges repaint immediately and heals uniform frame without reloading
      pmEmitter.emit("unlock-screen");
      expect(nudgeSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(RESUME_BLANK_CHECK_DELAY_MS + BLANK_CONFIRM_DELAY_MS + 50);
      expect(nudgeSpy).toHaveBeenCalledTimes(2);
      expect(recover).not.toHaveBeenCalled();
      expect(diagLines.some((l) => l.includes("compositor_blank_repainted"))).toBe(true);

      // Case B: persistent uniform white screen confirms, recovers, and records stability event #1
      nowMs += BLANK_PROBE_COOLDOWN_MS + 5_000;
      const outcomeB = ctrl.checkAndHealBlankScreen("test-compositor-1");
      await vi.advanceTimersByTimeAsync(BLANK_CONFIRM_DELAY_MS + 50);
      expect(await outcomeB).toBe("recovered-compositor-blank");
      expect(recover).toHaveBeenCalledTimes(1);
      expect(diagLines.some((l) => l.includes("compositor_blank_confirmed"))).toBe(true);
      expect(resolveStartupStabilityMode({ userDataDir, appVersion: "1.0.257", now: nowMs + 100 })).toBe("normal");

      // Case C: 2nd confirmed compositor blank within 30m escalates next launch to Stage 1 stabilized
      nowMs += BLANK_PROBE_COOLDOWN_MS + 5_000;
      const outcomeC = ctrl.checkAndHealBlankScreen("test-compositor-2");
      await vi.advanceTimersByTimeAsync(BLANK_CONFIRM_DELAY_MS + 50);
      expect(await outcomeC).toBe("recovered-compositor-blank");
      expect(recover).toHaveBeenCalledTimes(2);
      expect(resolveStartupStabilityMode({ userDataDir, appVersion: "1.0.257", now: nowMs + 100 })).toBe("stabilized");

      // Dispose cleanly unbinds unlock-screen listener
      expect(pmEmitter.listenerCount("unlock-screen")).toBe(1);
      ctrl.dispose();
      expect(pmEmitter.listenerCount("unlock-screen")).toBe(0);
    });

    it("detects AuthTransitionShell (data-memento-shell='loading') stuck past 15s and self-heals without premature reload", async () => {
      vi.useFakeTimers();
      let nowMs = 1_000_000;
      const loadingSnap: BlankDomSnapshot = {
        readyState: "complete",
        hasShell: true,
        shellState: "loading",
        textLen: 0,
        elementCount: 0,
        hasBusy: true,
      };
      const fake = createFakeWindow({
        url: `${APP_ORIGIN}/ask`,
        visible: true,
        focused: true,
        execImpl: async () => loadingSnap,
      });
      const recover = vi.fn();
      const diagLines: string[] = [];

      const ctrl = bindRendererRecovery(fake.win, {
        isQuitting: () => false,
        isSwitchingServer: () => false,
        isCurrentServerUrl: isCurrentServer,
        recoverWindowToCurrentServer: recover,
        loadOfflinePage: vi.fn(async () => {}),
        powerMonitor: null,
        screen: null,
        platform: "win32",
        now: () => nowMs,
        onDiagnostic: (line) => diagLines.push(line),
      });

      // Initial check sees loading shell -> waits, does NOT reload
      expect(await ctrl.checkAndHealBlankScreen("did-finish-load")).toBe("healthy");
      expect(recover).not.toHaveBeenCalled();

      // Advance past 15s stuck threshold -> confirms and recovers with cache clear
      nowMs += STUCK_LOADING_SHELL_MS + 100;
      await vi.advanceTimersByTimeAsync(STUCK_LOADING_SHELL_MS + BLANK_CONFIRM_DELAY_MS + 200);
      expect(fake.clearCache).toHaveBeenCalledTimes(1);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(diagLines.some((l) => l.includes("stuck_loading_shell_confirmed"))).toBe(true);

      ctrl.dispose();
    });

    it("awaits HTTP & Service Worker CacheStorage cleanup on version upgrade (keeping login cookies/localStorage) and runs nudgeWindowRepaint safely", async () => {
      const clearStorageData = vi.fn(async () => {});
      const fake = createFakeWindow({ visible: true, minimized: false });
      (fake.win.webContents.session as unknown as { clearStorageData: typeof clearStorageData }).clearStorageData =
        clearStorageData;

      // Ensure marker is absent first (electron mock returns tmpdir())
      const marker = join(tmpdir(), "cache-version");
      if (existsSync(marker)) rmSync(marker, { force: true });

      const clearedFirst = await clearWebCacheOnNewVersion(fake.win);
      expect(clearedFirst).toBe(true);
      expect(fake.clearCache).toHaveBeenCalledTimes(1);
      expect(clearStorageData).toHaveBeenCalledWith({ storages: ["cachestorage"] });

      // Second launch on same version is a 0ms no-op
      const clearedSecond = await clearWebCacheOnNewVersion(fake.win);
      expect(clearedSecond).toBe(false);
      expect(fake.clearCache).toHaveBeenCalledTimes(1);
      if (existsSync(marker)) rmSync(marker, { force: true });

      // nudgeWindowRepaint runs lightweight opacity tick only on visible non-minimized windows
      expect(nudgeWindowRepaint(fake.win)).toBe(true);
      expect(fake.executeJavaScript).toHaveBeenCalledWith(COMPOSITOR_REPAINT_NUDGE_SCRIPT);
      fake.setState({ visible: false });
      expect(nudgeWindowRepaint(fake.win)).toBe(false);
    });
  });
});
