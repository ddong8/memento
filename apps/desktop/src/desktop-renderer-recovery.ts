import {
  powerMonitor as electronPowerMonitor,
  screen as electronScreen,
  type BrowserWindow,
  type RenderProcessGoneDetails,
} from "electron";
import { logDesktopDiagIfUnexpected } from "./diag-log";
import { BlankScreenHealer } from "./renderer-recovery/blank-screen-healer";
import { resolveRecoveryConfig, type ResolvedRecoveryConfig } from "./renderer-recovery/config";
import {
  clearSessionCacheBestEffort,
  isBlankOrEmptyUrl,
  probeRendererResponsive,
} from "./renderer-recovery/probes";
import {
  classifyDidFailLoadEvent,
  computeDebouncedCheckSchedule,
  computeRecoveryActionPlan,
  consumeDidFailLoadRetry,
  consumeSlidingWindowSlot,
  extractSafeRoutePathname,
  formatRenderProcessGoneDiagLine,
} from "./renderer-recovery/retry-policy";
import { recordRendererProcessCrash } from "./renderer-recovery/stability-policy";
import type {
  BlankScreenCheckOutcome,
  BlankScreenCheckScheduler,
  PowerMonitorLike,
  RendererCrashRecordResult,
  RendererRecoveryDeps,
  ScreenLike,
} from "./renderer-recovery/types";

export * from "./renderer-recovery/constants";
export * from "./renderer-recovery/crash-reporter";
export {
  BLANK_DOM_PROBE_SCRIPT,
  isAbnormalChildProcessReason,
  isAbnormalGpuProcessGone,
  isBlankDomSnapshot,
  isBlankOrEmptyUrl,
  isUniformSolidBitmap,
} from "./renderer-recovery/probes";
export * from "./renderer-recovery/stability-policy";
export type * from "./renderer-recovery/types";

/**
 * Per-BrowserWindow crash, hang, HTTP 5xx, load-failure, and active blank-screen self-healing controller.
 * All listeners and timers are disposed automatically when the window closes.
 */
export class RendererRecoveryController implements BlankScreenCheckScheduler {
  private disposed = false;
  private wasInactiveOrHidden = false;
  private recoveryTimestamps: number[] = [];
  private http5xxTimestamps: number[] = [];
  private consecutiveUnresponsiveCount = 0;
  private failLoadRetryCount = 0;
  private lastFailLoadRetryAt: number | null = null;
  private lastMainFrameHttpStatus: number | null = null;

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
  private readonly config: ResolvedRecoveryConfig;
  private readonly blankHealer: BlankScreenHealer;

  constructor(
    private readonly win: BrowserWindow,
    private readonly deps: RendererRecoveryDeps,
  ) {
    this.powerMonitor = deps.powerMonitor === undefined ? electronPowerMonitor : deps.powerMonitor;
    this.screen = deps.screen === undefined ? (electronScreen ?? null) : deps.screen;
    this.config = resolveRecoveryConfig(deps);
    this.blankHealer = new BlankScreenHealer({
      win: this.win,
      config: this.config,
      isRecoveryBlocked: () => this.isRecoveryBlocked(),
      isVisibleWindowReady: () => this.isVisibleWindowReady(),
      isWindowActiveForeground: () => this.isWindowActiveForeground(),
      isWindowGone: () => this.isWindowGone(),
      isCurrentServerUrl: (url) => this.deps.isCurrentServerUrl(url),
      scheduleBlankScreenCheck: (trigger, delayMs, opts) => this.scheduleBlankScreenCheck(trigger, delayMs, opts),
      waitForBlankConfirmation: () => this.waitForBlankConfirmation(),
      nudgeRepaintBestEffort: () => this.nudgeRepaintBestEffort(),
      recordStabilityCrash: (diagKey) => this.recordStabilityCrash(diagKey),
      triggerRateLimitedRecovery: (opts) => this.triggerRateLimitedRecovery(opts),
      logRecovery: (line) => this.logRecovery(line),
    });
    this.bindEvents();
  }

  private isWindowGone(): boolean {
    return this.win.isDestroyed() || !this.win.webContents || this.win.webContents.isDestroyed();
  }

  private isRecoveryBlocked(): boolean {
    return this.disposed || this.deps.isQuitting() || this.deps.isSwitchingServer();
  }

  private isVisibleWindowReady(): boolean {
    return !this.isWindowGone() && this.win.isVisible() && !this.win.isMinimized();
  }

  private isWindowActiveForeground(): boolean {
    if (!this.isVisibleWindowReady()) return false;
    return typeof this.win.isFocused === "function" ? this.win.isFocused() : true;
  }

  private logRecovery(line: string): void {
    try {
      this.deps.onDiagnostic?.(`[recovery] ${line}`);
    } catch {
      // Never let diagnostic logging throw during recovery.
    }
  }

  private recordStabilityCrash(diagKey: string): RendererCrashRecordResult | null {
    if (!this.deps.getUserDataDir || !this.deps.getAppVersion) return null;
    try {
      return recordRendererProcessCrash({
        userDataDir: this.deps.getUserDataDir(),
        appVersion: this.deps.getAppVersion(),
        now: this.config.now(),
      });
    } catch (err) {
      logDesktopDiagIfUnexpected(diagKey, err);
      return null;
    }
  }

  private async isRendererResponsiveNow(): Promise<boolean> {
    if (this.disposed || this.isWindowGone()) return false;
    return probeRendererResponsive(this.win.webContents, this.config.unresponsivePingTimeoutMs);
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

    if (this.config.foregroundWatchdogMs > 0) {
      this.foregroundWatchdogTimer = setInterval(() => {
        if (this.isRecoveryBlocked() || !this.isWindowActiveForeground()) return;
        void this.checkAndHealBlankScreen("foreground-watchdog");
      }, this.config.foregroundWatchdogMs);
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
    const consumed = consumeSlidingWindowSlot(
      this.recoveryTimestamps,
      now,
      this.config.recoveryWindowMs,
      this.config.maxAutoRecoveries,
    );
    this.recoveryTimestamps = consumed.nextTimestamps;
    return consumed.allowed ? consumed.count : null;
  }

  private executeRecoveryAction(clearCache: boolean): void {
    if (this.isRecoveryBlocked() || this.isWindowGone()) return;
    if (!clearCache) {
      this.deps.recoverWindowToCurrentServer();
      return;
    }
    void clearSessionCacheBestEffort(this.win).finally(() => {
      if (this.isRecoveryBlocked() || this.isWindowGone()) return;
      this.deps.recoverWindowToCurrentServer();
    });
  }

  private triggerRateLimitedRecovery(opts: { trigger: string; clearCache?: boolean; useCrashBackoff?: boolean }): boolean {
    if (this.isRecoveryBlocked() || this.isWindowGone()) return false;
    const slot = this.consumeRecoverySlot(this.config.now());
    if (slot === null) {
      logDesktopDiagIfUnexpected(
        "recovery.circuit_breaker_tripped",
        new Error(`Auto-recovery rate limit exceeded (${opts.trigger})`),
        {
          trigger: opts.trigger,
          maxAutoRecoveries: this.config.maxAutoRecoveries,
          windowMs: this.config.recoveryWindowMs,
        },
        { windowMs: 1_000 },
      );
      this.logRecovery(
        `circuit_breaker_tripped trigger=${opts.trigger} max=${this.config.maxAutoRecoveries}/${this.config.recoveryWindowMs}ms`,
      );
      this.crashRecoveryTimer = this.clearTimer(this.crashRecoveryTimer);
      this.cancelTransientNavigationTimers();
      this.cancelBlankTimers();
      void this.deps.loadOfflinePage().catch(() => {});
      return false;
    }

    const { delayMs, shouldClearCache } = computeRecoveryActionPlan(slot, opts);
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

    const rawUrl = !this.isWindowGone() ? (this.win.webContents.getURL() ?? "") : "";
    const route = extractSafeRoutePathname(rawUrl);
    const visible = !this.win.isDestroyed() && this.win.isVisible() && !this.win.isMinimized();
    const focused = visible && (typeof this.win.isFocused === "function" ? this.win.isFocused() : false);
    const crashRecord = this.recordStabilityCrash("recovery.record_renderer_crash");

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
      formatRenderProcessGoneDiagLine({
        reason: details.reason,
        exitCode: details.exitCode,
        route,
        visible,
        focused,
        crashRecord,
      }),
    );
    if (crashRecord?.upgraded) {
      this.logRecovery(`stability_mode_upgraded mode=${crashRecord.stabilityMode} nextLaunch=true`);
    }

    this.lastMainFrameHttpStatus = null;
    this.blankHealer.resetLoadingShellTracker();
    this.cancelTransientNavigationTimers();
    this.cancelBlankTimers();
    this.triggerRateLimitedRecovery({ trigger: `render-process-gone:${details.reason}`, useCrashBackoff: true });
  };

  private readonly onUnresponsive = (): void => {
    if (this.isRecoveryBlocked() || !this.isWindowActiveForeground()) return;
    if (this.unresponsiveTimer) return;
    this.unresponsiveTimer = setTimeout(() => {
      this.unresponsiveTimer = null;
      if (this.isRecoveryBlocked() || !this.isWindowActiveForeground()) return;
      void (async () => {
        // Verify with a lightweight JS liveness ping before reloading so a renderer that already
        // finished waking from OS background throttling is never reloaded unnecessarily.
        const alive = await this.isRendererResponsiveNow();
        if (alive || this.isRecoveryBlocked() || !this.isWindowActiveForeground()) {
          if (alive) this.consecutiveUnresponsiveCount = 0;
          return;
        }
        this.consecutiveUnresponsiveCount += 1;
        const attempt = this.consecutiveUnresponsiveCount;
        logDesktopDiagIfUnexpected(
          "recovery.renderer_unresponsive",
          new Error(`Renderer remained unresponsive for ${this.config.unresponsiveGraceMs}ms`),
          { graceMs: this.config.unresponsiveGraceMs, attempt },
          { windowMs: 5_000 },
        );
        this.logRecovery(`renderer_unresponsive graceMs=${this.config.unresponsiveGraceMs} attempt=${attempt}`);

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
    }, this.config.unresponsiveGraceMs);
    this.unresponsiveTimer.unref?.();
  };

  private readonly onResponsive = (): void => {
    this.unresponsiveTimer = this.clearTimer(this.unresponsiveTimer);
    this.consecutiveUnresponsiveCount = 0;
  };

  private readonly onDidNavigate = (_event: Electron.Event, url: string, httpResponseCode: number): void => {
    this.lastMainFrameHttpStatus = Number.isFinite(httpResponseCode) ? httpResponseCode : null;
    this.blankHealer.resetLoadingShellTracker();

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

    if (this.isRecoveryBlocked()) return;
    if (!this.deps.isCurrentServerUrl(url) || httpResponseCode < 500) return;

    logDesktopDiagIfUnexpected(
      "recovery.http_5xx",
      new Error(`Main frame navigated to HTTP ${httpResponseCode}`),
      { httpResponseCode },
      { windowMs: 2_000 },
    );
    this.logRecovery(`http_5xx status=${httpResponseCode}`);

    const consumed = consumeSlidingWindowSlot(
      this.http5xxTimestamps,
      this.config.now(),
      this.config.http5xxWindowMs,
      this.config.http5xxMaxRetries,
    );
    this.http5xxTimestamps = consumed.nextTimestamps;
    this.http5xxRetryTimer = this.clearTimer(this.http5xxRetryTimer);
    this.cancelBlankTimers();

    if (consumed.allowed) {
      this.http5xxRetryTimer = setTimeout(() => {
        this.http5xxRetryTimer = null;
        if (this.isRecoveryBlocked() || this.isWindowGone()) return;
        this.deps.recoverWindowToCurrentServer();
      }, this.config.http5xxRetryDelayMs);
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
    if (this.isRecoveryBlocked()) return;
    const classified = classifyDidFailLoadEvent({
      isMainFrame,
      errorCode,
      validatedURL,
      isCurrentServerUrl: this.deps.isCurrentServerUrl,
    });
    if (!classified.shouldHandle) return;
    this.lastMainFrameHttpStatus = null;

    logDesktopDiagIfUnexpected(
      "recovery.did_fail_load",
      new Error(`Main frame load failed (${errorCode}): ${errorDescription || "unknown"}`),
      { errorCode, blankUrl: classified.blankUrl },
      { windowMs: 2_000 },
    );
    this.logRecovery(`did_fail_load code=${errorCode} blankUrl=${classified.blankUrl}`);

    const retryDecision = consumeDidFailLoadRetry(
      { retryCount: this.failLoadRetryCount, lastRetryAt: this.lastFailLoadRetryAt },
      this.config.now(),
      this.config.didFailLoadRetryWindowMs,
    );
    this.failLoadRetryCount = retryDecision.retryCount;
    this.lastFailLoadRetryAt = retryDecision.lastRetryAt;
    this.failLoadRetryTimer = this.clearTimer(this.failLoadRetryTimer);

    if (retryDecision.shouldRetry) {
      this.failLoadRetryTimer = setTimeout(() => {
        this.failLoadRetryTimer = null;
        if (this.isRecoveryBlocked() || this.isWindowGone()) return;
        const currentUrl = (this.win.webContents.getURL() ?? "").trim();
        if (currentUrl.startsWith("file:")) return;
        this.deps.recoverWindowToCurrentServer();
      }, this.config.didFailLoadRetryDelayMs);
      this.failLoadRetryTimer.unref?.();
      return;
    }

    void this.deps.loadOfflinePage().catch(() => {});
  };

  private readonly onDidFinishLoad = (): void => {
    if (this.isRecoveryBlocked() || this.isWindowGone()) return;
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
      this.scheduleBlankScreenCheck("did-finish-load", this.config.didFinishLoadCheckDelayMs);
    } else if (isBlankOrEmptyUrl(cur)) {
      this.scheduleBlankScreenCheck("did-finish-load", this.config.didFinishLoadCheckDelayMs);
    }
  };

  private readonly onDidNavigateInPage = (_event: Electron.Event, url: string, isMainFrame: boolean): void => {
    if (!isMainFrame || this.isRecoveryBlocked() || this.isWindowGone()) return;
    if (this.deps.isCurrentServerUrl(url)) {
      this.scheduleBlankScreenCheck("did-navigate-in-page", this.config.didFinishLoadCheckDelayMs);
    }
  };

  private readonly onWindowInactive = (): void => {
    this.wasInactiveOrHidden = true;
  };

  private nudgeRepaintBestEffort(): void {
    if (this.disposed || !this.isVisibleWindowReady()) return;
    if (this.deps.nudgeWindowRepaint) {
      try {
        this.deps.nudgeWindowRepaint(this.win);
      } catch (err) {
        logDesktopDiagIfUnexpected("recovery.nudge_repaint", err);
      }
    }
  }

  private handleWindowActivated(trigger: "show" | "restore" | "focus"): void {
    if (!this.wasInactiveOrHidden || this.isRecoveryBlocked() || !this.isVisibleWindowReady()) return;
    this.wasInactiveOrHidden = false;
    if (this.config.platform === "darwin" && (trigger === "show" || trigger === "restore")) {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck(trigger, this.config.windowActivateCheckDelayMs);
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
    if (this.isRecoveryBlocked() || this.isWindowGone()) return;
    if (this.config.platform === "darwin") {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck("power-resume", this.config.resumeCheckDelayMs);
  };

  private readonly onUnlockScreen = (): void => {
    if (this.isRecoveryBlocked() || this.isWindowGone()) return;
    if (this.config.platform === "darwin") {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck("unlock-screen", this.config.resumeCheckDelayMs);
  };

  private readonly onDisplayChanged = (): void => {
    if (this.isRecoveryBlocked() || !this.isWindowActiveForeground()) return;
    if (this.config.platform === "darwin") {
      this.nudgeRepaintBestEffort();
    }
    this.scheduleBlankScreenCheck("display-changed", this.config.displayChangeCheckDelayMs);
  };

  private readonly onWindowClosed = (): void => {
    this.dispose();
  };

  /**
   * Schedules a debounced blank-screen check. Preserves any later pending settle window
   * (e.g., a 3s did-finish-load hydration grace isn't cut short by a 300ms focus event).
   */
  scheduleBlankScreenCheck(trigger: string, delayMs: number, opts?: { bypassCooldown?: boolean }): void {
    if (this.isRecoveryBlocked() || this.isWindowGone()) return;
    const schedule = computeDebouncedCheckSchedule({
      now: this.config.now(),
      delayMs,
      bypassCooldown: opts?.bypassCooldown,
      hasActiveTimer: this.blankCheckTimer !== null,
      existingFireAt: this.blankCheckFireAt,
      existingBypassCooldown: this.blankCheckPendingBypassCooldown,
    });

    this.blankCheckTimer = this.clearTimer(this.blankCheckTimer);
    this.blankCheckFireAt = schedule.nextFireAt;
    this.blankCheckPendingBypassCooldown = schedule.nextBypassCooldown;
    this.blankCheckTimer = setTimeout(() => {
      const shouldBypass = this.blankCheckPendingBypassCooldown;
      this.blankCheckTimer = null;
      this.blankCheckFireAt = 0;
      this.blankCheckPendingBypassCooldown = false;
      void this.checkAndHealBlankScreen(trigger, { bypassCooldown: shouldBypass });
    }, schedule.effectiveDelayMs);
    this.blankCheckTimer.unref?.();
  }

  private waitForBlankConfirmation(): Promise<boolean> {
    this.cancelBlankConfirm();
    return new Promise<boolean>((resolve) => {
      this.blankConfirmResolve = resolve;
      this.blankConfirmTimer = setTimeout(() => {
        this.blankConfirmTimer = null;
        this.blankConfirmResolve = null;
        resolve(true);
      }, this.config.blankConfirmDelayMs);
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
    return this.blankHealer.checkAndHeal(trigger, opts);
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
