import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  screen: {
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

import * as recoveryFacade from "../src/desktop-renderer-recovery";
import type {
  BlankDomSnapshot,
  BlankScreenCheckOutcome,
  BlankScreenCheckScheduler,
  CrashReporterLike,
  GpuChildProcessAppLike,
  GpuCrashRecordResult,
  GpuFallbackState,
  GpuProcessGoneRecoveryDeps,
  GraphicsStabilityMode,
  PowerMonitorLike,
  RendererCrashRecordResult,
  RendererRecoveryDeps,
  ScreenLike,
  StartupGpuAppLike,
} from "../src/desktop-renderer-recovery";
import { BlankScreenHealer } from "../src/renderer-recovery/blank-screen-healer";
import { resolveRecoveryConfig } from "../src/renderer-recovery/config";
import {
  BLANK_PROBE_COOLDOWN_MS,
  DID_FAIL_LOAD_RETRY_WINDOW_MS,
  RENDERER_CRASH_DELAYS_MS,
  STUCK_LOADING_SHELL_MS,
} from "../src/renderer-recovery/constants";
import { pruneLocalCrashDumps } from "../src/renderer-recovery/crash-reporter";
import {
  captureCompositorUniformFrame,
  isAbnormalChildProcessReason,
  isAbnormalGpuProcessGone,
  isBlankDomSnapshot,
  isBlankOrEmptyUrl,
  isUniformSolidBitmap,
  probeDomBlankSnapshot,
  probeRendererResponsive,
} from "../src/renderer-recovery/probes";
import {
  classifyDidFailLoadEvent,
  computeDebouncedCheckSchedule,
  computeRecoveryActionPlan,
  consumeDidFailLoadRetry,
  consumeSlidingWindowSlot,
  extractSafeRoutePathname,
  formatCompositorBlankDiagLine,
  formatRenderProcessGoneDiagLine,
} from "../src/renderer-recovery/retry-policy";
import { readGpuFallbackState } from "../src/renderer-recovery/stability-policy";

const desktopRoot = join(__dirname, "..");

describe("Round 11 desktop-renderer-recovery modularization & pure-helper boundaries", () => {
  const tmpDirs: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-r11-recovery-"));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.useRealTimers();
    while (tmpDirs.length > 0) {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("keeps desktop-renderer-recovery.ts slim (< 950 lines) with cohesive submodules and full legacy exports", () => {
    const facadePath = join(desktopRoot, "src/desktop-renderer-recovery.ts");
    const facadeSource = readFileSync(facadePath, "utf8");
    const lineCount = facadeSource.split("\n").length;

    expect(lineCount).toBeLessThan(950);
    expect(facadeSource).not.toContain('from "node:fs"');

    const expectedSubmodules = [
      "constants.ts",
      "types.ts",
      "config.ts",
      "probes.ts",
      "stability-policy.ts",
      "crash-reporter.ts",
      "retry-policy.ts",
      "blank-screen-healer.ts",
    ];
    for (const moduleFile of expectedSubmodules) {
      const fullPath = join(desktopRoot, "src/renderer-recovery", moduleFile);
      expect(existsSync(fullPath)).toBe(true);
      expect(readFileSync(fullPath, "utf8").trim().length).toBeGreaterThan(0);
    }

    const expectedRuntimeExports: Array<keyof typeof recoveryFacade> = [
      "GPU_FALLBACK_FILENAME",
      "GPU_CRASH_WINDOW_MS",
      "GPU_CRASH_THRESHOLD",
      "GPU_FALLBACK_TTL_MS",
      "RENDERER_CRASH_WINDOW_MS",
      "RENDERER_STABILIZE_THRESHOLD",
      "RENDERER_SOFTWARE_THRESHOLD",
      "MAX_LOCAL_CRASH_DUMPS",
      "RECOVERY_WINDOW_MS",
      "MAX_AUTO_RECOVERIES_PER_WINDOW",
      "RENDERER_CRASH_DELAYS_MS",
      "UNRESPONSIVE_GRACE_MS",
      "UNRESPONSIVE_PING_TIMEOUT_MS",
      "HTTP_5XX_RETRY_DELAY_MS",
      "HTTP_5XX_WINDOW_MS",
      "HTTP_5XX_MAX_CONSECUTIVE_RETRIES",
      "DID_FAIL_LOAD_RETRY_DELAY_MS",
      "DID_FAIL_LOAD_RETRY_WINDOW_MS",
      "BLANK_PROBE_COOLDOWN_MS",
      "BLANK_PROBE_TIMEOUT_MS",
      "BLANK_CONFIRM_DELAY_MS",
      "RESUME_BLANK_CHECK_DELAY_MS",
      "DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS",
      "WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS",
      "DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS",
      "GPU_RESET_BLANK_CHECK_DELAY_MS",
      "FOREGROUND_BLANK_WATCHDOG_MS",
      "CLEAR_CACHE_TIMEOUT_MS",
      "STUCK_LOADING_SHELL_MS",
      "COMPOSITOR_PROBE_TIMEOUT_MS",
      "MAC_NORMAL_DISABLE_FEATURES",
      "MAC_STABILIZED_DISABLE_FEATURES",
      "BLANK_DOM_PROBE_SCRIPT",
      "isUniformSolidBitmap",
      "isAbnormalChildProcessReason",
      "isAbnormalGpuProcessGone",
      "isBlankOrEmptyUrl",
      "isBlankDomSnapshot",
      "getGpuFallbackFilePath",
      "readGpuFallbackState",
      "writeGpuFallbackState",
      "resolveStartupStabilityMode",
      "shouldDisableHardwareAcceleration",
      "recordGpuProcessCrash",
      "recordRendererProcessCrash",
      "applyStartupHardwareAccelerationPolicy",
      "pruneLocalCrashDumps",
      "initOfflineCrashReporter",
      "bindGpuProcessGoneRecovery",
      "RendererRecoveryController",
      "bindRendererRecovery",
    ];

    for (const exportName of expectedRuntimeExports) {
      expect(recoveryFacade[exportName]).toBeDefined();
    }

    // Compile-time verification that every legacy exported type remains re-exported from the facade.
    const typeCheck: {
      mode?: GraphicsStabilityMode;
      state?: GpuFallbackState;
      gpuResult?: GpuCrashRecordResult;
      rendererResult?: RendererCrashRecordResult;
      startupApp?: StartupGpuAppLike;
      reporter?: CrashReporterLike;
      childApp?: GpuChildProcessAppLike;
      pm?: PowerMonitorLike;
      scr?: ScreenLike;
      snap?: BlankDomSnapshot;
      outcome?: BlankScreenCheckOutcome;
      scheduler?: BlankScreenCheckScheduler;
      gpuDeps?: GpuProcessGoneRecoveryDeps;
      recoveryDeps?: RendererRecoveryDeps;
    } = {};
    expect(typeCheck).toEqual({});
  });

  it("resolveRecoveryConfig sets platform-aware compositor defaults and respects explicit overrides", () => {
    const baseDeps: RendererRecoveryDeps = {
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isCurrentServerUrl: () => true,
      recoverWindowToCurrentServer: () => {},
      loadOfflinePage: async () => {},
    };

    const macCfg = resolveRecoveryConfig({ ...baseDeps, platform: "darwin" });
    expect(macCfg.enableCompositorBlankProbe).toBe(true);
    expect(macCfg.stuckLoadingShellMs).toBe(STUCK_LOADING_SHELL_MS);
    expect(macCfg.blankProbeCooldownMs).toBe(BLANK_PROBE_COOLDOWN_MS);

    const winCfg = resolveRecoveryConfig({ ...baseDeps, platform: "win32" });
    expect(winCfg.enableCompositorBlankProbe).toBe(false);

    const overridden = resolveRecoveryConfig({
      ...baseDeps,
      platform: "darwin",
      enableCompositorBlankProbe: false,
      stuckLoadingShellMs: 9_000,
      maxAutoRecoveries: 5,
    });
    expect(overridden.enableCompositorBlankProbe).toBe(false);
    expect(overridden.stuckLoadingShellMs).toBe(9_000);
    expect(overridden.maxAutoRecoveries).toBe(5);
  });

  it("retry-policy sliding window, backoff plan, did-fail-load classifier/retry, debounce and diag formatters handle boundaries", () => {
    // 1) Sliding window boundary: ts at exact `now - windowMs` expires; `now - windowMs + 1` stays active
    const windowMs = 60_000;
    const saturated = consumeSlidingWindowSlot([10_000, 20_000, 30_000], 69_999, windowMs, 3);
    expect(saturated.allowed).toBe(false);
    expect(saturated.count).toBe(3);
    expect(saturated.nextTimestamps).toEqual([10_000, 20_000, 30_000]);

    const boundaryReleased = consumeSlidingWindowSlot([10_000, 20_000, 30_000], 70_000, windowMs, 3);
    expect(boundaryReleased.allowed).toBe(true);
    expect(boundaryReleased.count).toBe(3);
    expect(boundaryReleased.nextTimestamps).toEqual([20_000, 30_000, 70_000]);

    const zeroCap = consumeSlidingWindowSlot([], 1_000, windowMs, 0);
    expect(zeroCap.allowed).toBe(false);

    // 2) Recovery action backoff plan
    expect(computeRecoveryActionPlan(1, { useCrashBackoff: true })).toEqual({
      delayMs: RENDERER_CRASH_DELAYS_MS[0],
      shouldClearCache: false,
    });
    expect(computeRecoveryActionPlan(2, { useCrashBackoff: true })).toEqual({
      delayMs: RENDERER_CRASH_DELAYS_MS[1],
      shouldClearCache: true,
    });
    expect(computeRecoveryActionPlan(3, { useCrashBackoff: true })).toEqual({
      delayMs: RENDERER_CRASH_DELAYS_MS[2],
      shouldClearCache: true,
    });
    expect(computeRecoveryActionPlan(99, { useCrashBackoff: true })).toEqual({
      delayMs: RENDERER_CRASH_DELAYS_MS[RENDERER_CRASH_DELAYS_MS.length - 1],
      shouldClearCache: true,
    });
    expect(computeRecoveryActionPlan(1, { clearCache: true })).toEqual({
      delayMs: 0,
      shouldClearCache: true,
    });
    expect(computeRecoveryActionPlan(2, { clearCache: false })).toEqual({
      delayMs: 0,
      shouldClearCache: false,
    });

    // 3) did-fail-load classifier
    const isApp = (url: string) => url.startsWith("https://mem.ihasy.com");
    expect(
      classifyDidFailLoadEvent({
        isMainFrame: false,
        errorCode: -102,
        validatedURL: "https://mem.ihasy.com/ask",
        isCurrentServerUrl: isApp,
      }),
    ).toEqual({ shouldHandle: false });
    expect(
      classifyDidFailLoadEvent({
        isMainFrame: true,
        errorCode: -3,
        validatedURL: "https://mem.ihasy.com/ask",
        isCurrentServerUrl: isApp,
      }),
    ).toEqual({ shouldHandle: false });
    expect(
      classifyDidFailLoadEvent({
        isMainFrame: true,
        errorCode: -105,
        validatedURL: "https://example.com/foreign",
        isCurrentServerUrl: isApp,
      }),
    ).toEqual({ shouldHandle: false });
    expect(
      classifyDidFailLoadEvent({
        isMainFrame: true,
        errorCode: -102,
        validatedURL: "  about:blank  ",
        isCurrentServerUrl: isApp,
      }),
    ).toEqual({ shouldHandle: true, blankUrl: true });
    expect(
      classifyDidFailLoadEvent({
        isMainFrame: true,
        errorCode: -106,
        validatedURL: "https://mem.ihasy.com/ask",
        isCurrentServerUrl: isApp,
      }),
    ).toEqual({ shouldHandle: true, blankUrl: false });

    // 4) did-fail-load transient retry window
    const firstRetry = consumeDidFailLoadRetry({ retryCount: 0, lastRetryAt: null }, 1_000, DID_FAIL_LOAD_RETRY_WINDOW_MS);
    expect(firstRetry).toEqual({ shouldRetry: true, retryCount: 1, lastRetryAt: 1_000 });

    const secondWithinWindow = consumeDidFailLoadRetry(firstRetry, 1_000 + DID_FAIL_LOAD_RETRY_WINDOW_MS - 1, DID_FAIL_LOAD_RETRY_WINDOW_MS);
    expect(secondWithinWindow).toEqual({ shouldRetry: false, retryCount: 1, lastRetryAt: 1_000 });

    const resetAfterWindow = consumeDidFailLoadRetry(firstRetry, 1_000 + DID_FAIL_LOAD_RETRY_WINDOW_MS, DID_FAIL_LOAD_RETRY_WINDOW_MS);
    expect(resetAfterWindow).toEqual({
      shouldRetry: true,
      retryCount: 1,
      lastRetryAt: 1_000 + DID_FAIL_LOAD_RETRY_WINDOW_MS,
    });

    // 5) Debounced blank check preserves a later settle deadline and OR-merges bypassCooldown
    const preserved = computeDebouncedCheckSchedule({
      now: 10_000,
      delayMs: 300,
      bypassCooldown: true,
      hasActiveTimer: true,
      existingFireAt: 12_500,
      existingBypassCooldown: false,
    });
    expect(preserved).toEqual({
      effectiveDelayMs: 2_500,
      nextFireAt: 12_500,
      nextBypassCooldown: true,
    });

    const extended = computeDebouncedCheckSchedule({
      now: 10_000,
      delayMs: -50,
      bypassCooldown: false,
      hasActiveTimer: false,
      existingFireAt: 0,
      existingBypassCooldown: true,
    });
    expect(extended).toEqual({
      effectiveDelayMs: 0,
      nextFireAt: 10_000,
      nextBypassCooldown: true,
    });

    // 6) Safe route extraction & diagnostic line formatters
    expect(extractSafeRoutePathname("https://mem.ihasy.com/ask/123?tab=1#top")).toBe("/ask/123");
    expect(extractSafeRoutePathname("not-a-valid-url")).toBe("");
    expect(extractSafeRoutePathname("")).toBe("");

    expect(
      formatRenderProcessGoneDiagLine({
        reason: "crashed",
        exitCode: 11,
        route: "/ask",
        visible: true,
        focused: false,
        crashRecord: {
          crashCount: 2,
          stabilityMode: "stabilized",
          softwareFallback: false,
          upgraded: true,
          persisted: true,
        },
      }),
    ).toBe("render_process_gone reason=crashed exitCode=11 route=/ask visible=true focused=false crashesIn30m=2 mode=stabilized");

    expect(
      formatRenderProcessGoneDiagLine({
        reason: "oom",
        exitCode: 137,
        route: "",
        visible: false,
        focused: false,
        crashRecord: null,
      }),
    ).toBe("render_process_gone reason=oom exitCode=137 visible=false focused=false");

    expect(
      formatCompositorBlankDiagLine({
        trigger: "unlock-screen",
        width: 1440,
        height: 900,
        stabilityRecord: null,
      }),
    ).toBe("compositor_blank_confirmed trigger=unlock-screen size=1440x900");
  });

  it("probes helpers enforce bitmap tolerance, URL/process classification, and timeout safety", async () => {
    vi.useFakeTimers();

    expect(isAbnormalChildProcessReason("crashed")).toBe(true);
    expect(isAbnormalChildProcessReason("clean-exit")).toBe(false);
    expect(isAbnormalChildProcessReason("")).toBe(false);
    expect(isAbnormalChildProcessReason(null)).toBe(false);
    expect(isAbnormalGpuProcessGone({ type: "GPU", reason: "oom" })).toBe(true);
    expect(isAbnormalGpuProcessGone(null)).toBe(false);

    expect(isBlankOrEmptyUrl("")).toBe(true);
    expect(isBlankOrEmptyUrl("   ")).toBe(true);
    expect(isBlankOrEmptyUrl("about:blank")).toBe(true);
    expect(isBlankOrEmptyUrl("https://mem.ihasy.com")).toBe(false);

    expect(isBlankDomSnapshot(undefined)).toBe(false);
    expect(
      isBlankDomSnapshot({
        readyState: "complete",
        hasShell: false,
        hasBusy: false,
        textLen: 0,
        elementCount: 0,
      }),
    ).toBe(true);

    // Bitmap tolerance boundary: interior 80% difference of 2 passes, difference of 3 fails
    const width = 40;
    const height = 40;
    const solid = Buffer.alloc(width * height * 4, 200);
    // Exterior border pixel outside the interior 80% region should not affect solid classification
    solid[0] = 0;
    expect(isUniformSolidBitmap(solid, width, height, 2)).toBe(true);

    // Buffer too short returns false
    expect(isUniformSolidBitmap(solid.subarray(0, 100), width, height, 2)).toBe(false);

    // Interior variance exceeding tolerance returns false
    const centerIdx = (20 * width + 20) * 4;
    solid[centerIdx] = 203;
    expect(isUniformSolidBitmap(solid, width, height, 2)).toBe(false);

    // Async probes: timeout and error isolation
    const hangingPing = probeRendererResponsive({ executeJavaScript: () => new Promise(() => {}) }, 500);
    await vi.advanceTimersByTimeAsync(510);
    expect(await hangingPing).toBe(false);

    expect(await probeRendererResponsive({ executeJavaScript: async () => 1 }, 500)).toBe(true);
    expect(
      await probeRendererResponsive(
        {
          executeJavaScript: async () => {
            throw new Error("renderer gone");
          },
        },
        500,
      ),
    ).toBe(false);

    const hangingDom = probeDomBlankSnapshot({ executeJavaScript: () => new Promise(() => {}) }, 500);
    await vi.advanceTimersByTimeAsync(510);
    expect(await hangingDom).toBeNull();

    expect(await captureCompositorUniformFrame({}, 500)).toBeNull();
    expect(
      await captureCompositorUniformFrame(
        {
          capturePage: async () => ({
            isEmpty: () => true,
            getSize: () => ({ width: 100, height: 100 }),
            toBitmap: () => Buffer.alloc(100 * 100 * 4, 255),
          }),
        },
        500,
      ),
    ).toBeNull();
    expect(
      await captureCompositorUniformFrame(
        {
          capturePage: async () => ({
            isEmpty: () => false,
            getSize: () => ({ width: 40, height: 40 }),
            toBitmap: () => Buffer.alloc(40 * 40 * 4, 255),
          }),
        },
        500,
      ),
    ).toEqual({ uniform: true, width: 40, height: 40 });
  });

  it("stability-policy readGpuFallbackState handles legacy/corrupt files and crash-reporter prunes dumps cleanly", () => {
    const dir = mkTmp();
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{broken", "utf8");
    expect(readGpuFallbackState(corruptPath)).toBeNull();

    const arrayPath = join(dir, "array.json");
    writeFileSync(arrayPath, "[]", "utf8");
    expect(readGpuFallbackState(arrayPath)).toBeNull();

    // Legacy file without explicit stabilityMode normalizes disableHardwareAcceleration=true to "software"
    const legacyPath = join(dir, "legacy.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        disableHardwareAcceleration: true,
        appVersion: " 1.0.270 ",
        updatedAt: 1_700_000_000_000,
      }),
      "utf8",
    );
    expect(readGpuFallbackState(legacyPath)).toEqual({
      disableHardwareAcceleration: true,
      stabilityMode: "software",
      appVersion: "1.0.270",
      updatedAt: 1_700_000_000_000,
    });

    // pruneLocalCrashDumps with maxKeep=0 deletes all .dmp files while leaving non-dump files intact
    const dumpDir = join(dir, "dumps");
    mkdirSync(dumpDir, { recursive: true });
    for (let dumpIndex = 0; dumpIndex < 3; dumpIndex += 1) {
      const dumpFile = join(dumpDir, `minidump-${dumpIndex}.dmp`);
      writeFileSync(dumpFile, "payload");
      const stamp = new Date(1_700_000_000_000 + dumpIndex * 5_000);
      utimesSync(dumpFile, stamp, stamp);
    }
    writeFileSync(join(dumpDir, "keep.txt"), "meta");
    expect(pruneLocalCrashDumps(dumpDir, 0)).toBe(3);
    expect(readdirSync(dumpDir)).toEqual(["keep.txt"]);
  });

  it("BlankScreenHealer enforces skipped, non-app-url, cooldown, bypassCooldown, and in-flight guards independently", async () => {
    let nowMs = 100_000;
    let url = "https://external.example.com/oauth";
    let loading = true;
    let resolveProbe: ((snap: BlankDomSnapshot | null) => void) | null = null;

    const fakeWin = {
      webContents: {
        isLoadingMainFrame: () => loading,
        getURL: () => url,
        executeJavaScript: vi.fn(
          () =>
            new Promise<BlankDomSnapshot | null>((resolve) => {
              resolveProbe = resolve;
            }),
        ),
      },
    } as unknown as Electron.BrowserWindow;

    const config = resolveRecoveryConfig({
      isQuitting: () => false,
      isSwitchingServer: () => false,
      isCurrentServerUrl: (candidate) => candidate.startsWith("https://mem.ihasy.com"),
      recoverWindowToCurrentServer: () => {},
      loadOfflinePage: async () => {},
      platform: "win32",
      now: () => nowMs,
    });

    const healer = new BlankScreenHealer({
      win: fakeWin,
      config,
      isRecoveryBlocked: () => false,
      isVisibleWindowReady: () => true,
      isWindowActiveForeground: () => true,
      isWindowGone: () => false,
      isCurrentServerUrl: (candidate) => candidate.startsWith("https://mem.ihasy.com"),
      scheduleBlankScreenCheck: vi.fn(),
      waitForBlankConfirmation: async () => true,
      nudgeRepaintBestEffort: vi.fn(),
      recordStabilityCrash: () => null,
      triggerRateLimitedRecovery: vi.fn(() => true),
      logRecovery: vi.fn(),
    });

    // Main frame still loading -> skipped
    expect(await healer.checkAndHeal("test-loading")).toBe("skipped");

    // Foreign URL -> non-app-url
    loading = false;
    expect(await healer.checkAndHeal("test-foreign")).toBe("non-app-url");

    // In-flight guard prevents overlapping DOM probes
    url = "https://mem.ihasy.com/ask";
    const firstCheck = healer.checkAndHeal("test-first");
    expect(await healer.checkAndHeal("test-overlap")).toBe("in-flight");

    resolveProbe!({
      readyState: "complete",
      hasShell: true,
      shellState: "1",
      textLen: 32,
      elementCount: 3,
      hasBusy: false,
    });
    expect(await firstCheck).toBe("healthy");

    // Cooldown rejects immediate repeat, bypassCooldown overrides it
    nowMs += 1_000;
    expect(await healer.checkAndHeal("test-cooldown")).toBe("cooldown");

    const bypassCheck = healer.checkAndHeal("test-bypass", { bypassCooldown: true });
    resolveProbe!({
      readyState: "complete",
      hasShell: true,
      shellState: "1",
      textLen: 32,
      elementCount: 3,
      hasBusy: false,
    });
    expect(await bypassCheck).toBe("healthy");
  });
});
