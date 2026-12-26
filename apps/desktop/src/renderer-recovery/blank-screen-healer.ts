import type { BrowserWindow } from "electron";
import { logDesktopDiagIfUnexpected } from "../diag-log";
import type { ResolvedRecoveryConfig } from "./config";
import {
  captureCompositorUniformFrame,
  isBlankDomSnapshot,
  isBlankOrEmptyUrl,
  probeDomBlankSnapshot,
  type CompositorCaptureWebContentsLike,
} from "./probes";
import { formatCompositorBlankDiagLine } from "./retry-policy";
import type { BlankDomSnapshot, BlankScreenCheckOutcome, RendererCrashRecordResult } from "./types";

export interface BlankScreenHealerContext {
  readonly win: BrowserWindow;
  readonly config: ResolvedRecoveryConfig;
  readonly isRecoveryBlocked: () => boolean;
  readonly isVisibleWindowReady: () => boolean;
  readonly isWindowActiveForeground: () => boolean;
  readonly isWindowGone: () => boolean;
  readonly isCurrentServerUrl: (url: string) => boolean;
  readonly scheduleBlankScreenCheck: (trigger: string, delayMs: number, opts?: { bypassCooldown?: boolean }) => void;
  readonly waitForBlankConfirmation: () => Promise<boolean>;
  readonly nudgeRepaintBestEffort: () => void;
  readonly recordStabilityCrash: (diagKey: string) => RendererCrashRecordResult | null;
  readonly triggerRateLimitedRecovery: (opts: { trigger: string; clearCache?: boolean; useCrashBackoff?: boolean }) => boolean;
  readonly logRecovery: (line: string) => void;
}

/**
 * Multi-layer active blank-screen detector and self-healer:
 * 1) Stranded empty / `about:blank` URL recovery
 * 2) Guard 1: `data-memento-shell="loading"` stuck beyond `stuckLoadingShellMs` (15s)
 * 3) Guard 2 (macOS): uniform monochrome compositor frame despite intact DOM (repaint first, then reload + escalate)
 * 4) Two consecutive empty-DOM probes separated by `blankConfirmDelayMs` (1.5s) before cache clear & reload
 */
export class BlankScreenHealer {
  private lastProbeAt: number | null = null;
  private loadingShellSince: number | null = null;
  private probeInFlight = false;

  constructor(private readonly ctx: BlankScreenHealerContext) {}

  resetLoadingShellTracker(): void {
    this.loadingShellSince = null;
  }

  private async runDomBlankProbe(): Promise<BlankDomSnapshot | null> {
    if (this.ctx.isWindowGone()) return null;
    return probeDomBlankSnapshot(this.ctx.win.webContents, this.ctx.config.blankProbeTimeoutMs);
  }

  private async captureCompositorUniformState(): Promise<{ uniform: boolean; width: number; height: number } | null> {
    if (!this.ctx.isWindowActiveForeground()) return null;
    return captureCompositorUniformFrame(
      this.ctx.win.webContents as Electron.WebContents & CompositorCaptureWebContentsLike,
      this.ctx.config.compositorProbeTimeoutMs,
    );
  }

  private async handleStuckLoadingShell(trigger: string): Promise<BlankScreenCheckOutcome> {
    const checkNow = this.ctx.config.now();
    if (this.loadingShellSince === null) {
      this.loadingShellSince = checkNow;
    }
    const elapsedMs = checkNow - this.loadingShellSince;
    if (elapsedMs < this.ctx.config.stuckLoadingShellMs) {
      this.ctx.scheduleBlankScreenCheck(
        `loading-timeout:${trigger}`,
        Math.max(500, this.ctx.config.stuckLoadingShellMs - elapsedMs),
        { bypassCooldown: true },
      );
      return "healthy";
    }
    const confirmedWait = await this.ctx.waitForBlankConfirmation();
    if (!confirmedWait || this.ctx.isRecoveryBlocked() || !this.ctx.isVisibleWindowReady()) {
      return "aborted";
    }
    const confirmSnap = await this.runDomBlankProbe();
    if (confirmSnap?.shellState !== "loading") {
      this.loadingShellSince = null;
      return "healthy";
    }
    this.loadingShellSince = null;
    this.lastProbeAt = this.ctx.config.now();
    logDesktopDiagIfUnexpected(
      "recovery.stuck_loading_shell_confirmed",
      new Error(`Loading shell stuck for ${elapsedMs}ms (${trigger})`),
      { trigger, elapsedMs },
      { windowMs: 5_000 },
    );
    this.ctx.logRecovery(`stuck_loading_shell_confirmed trigger=${trigger} elapsedMs=${elapsedMs}`);
    this.ctx.triggerRateLimitedRecovery({ trigger: `stuck-loading:${trigger}`, clearCache: true });
    return "recovered-stuck-loading";
  }

  private async handleCompositorBlankCheck(trigger: string): Promise<BlankScreenCheckOutcome> {
    const firstCapture = await this.captureCompositorUniformState();
    if (!firstCapture?.uniform) return "healthy";

    this.ctx.nudgeRepaintBestEffort();
    const confirmedWait = await this.ctx.waitForBlankConfirmation();
    if (!confirmedWait || this.ctx.isRecoveryBlocked() || !this.ctx.isWindowActiveForeground()) {
      return "aborted";
    }
    const secondCapture = await this.captureCompositorUniformState();
    if (secondCapture && !secondCapture.uniform) {
      this.ctx.logRecovery(`compositor_blank_repainted trigger=${trigger} size=${secondCapture.width}x${secondCapture.height}`);
      return "recovered-compositor-repaint";
    }
    if (!secondCapture?.uniform) return "healthy";

    this.lastProbeAt = this.ctx.config.now();
    const stabilityRecord = this.ctx.recordStabilityCrash("recovery.record_compositor_blank");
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
    this.ctx.logRecovery(
      formatCompositorBlankDiagLine({
        trigger,
        width: secondCapture.width,
        height: secondCapture.height,
        stabilityRecord,
      }),
    );
    if (stabilityRecord?.upgraded) {
      this.ctx.logRecovery(`stability_mode_upgraded mode=${stabilityRecord.stabilityMode} nextLaunch=true`);
    }
    this.ctx.triggerRateLimitedRecovery({ trigger: `compositor-blank:${trigger}`, clearCache: false });
    return "recovered-compositor-blank";
  }

  async checkAndHeal(trigger: string, opts?: { bypassCooldown?: boolean }): Promise<BlankScreenCheckOutcome> {
    if (
      this.ctx.isRecoveryBlocked() ||
      !this.ctx.isVisibleWindowReady() ||
      (typeof this.ctx.win.webContents.isLoadingMainFrame === "function" &&
        this.ctx.win.webContents.isLoadingMainFrame())
    ) {
      return "skipped";
    }
    if (this.probeInFlight) return "in-flight";

    const now = this.ctx.config.now();
    if (!opts?.bypassCooldown && this.lastProbeAt !== null && now - this.lastProbeAt < this.ctx.config.blankProbeCooldownMs) {
      return "cooldown";
    }

    const cur = (this.ctx.win.webContents.getURL() ?? "").trim();
    if (isBlankOrEmptyUrl(cur)) {
      this.lastProbeAt = now;
      logDesktopDiagIfUnexpected(
        "recovery.blank_url_detected",
        new Error(`Window stranded on blank URL (${trigger})`),
        { trigger, url: cur || "<empty>" },
        { windowMs: 5_000 },
      );
      this.ctx.logRecovery(`blank_url trigger=${trigger} url=${cur || "<empty>"}`);
      this.ctx.triggerRateLimitedRecovery({ trigger: `blank-url:${trigger}`, clearCache: false });
      return "recovered-blank-url";
    }

    if (!this.ctx.isCurrentServerUrl(cur)) {
      return "non-app-url";
    }

    this.probeInFlight = true;
    this.lastProbeAt = now;
    try {
      const firstSnapshot = await this.runDomBlankProbe();
      if (this.ctx.isRecoveryBlocked() || !this.ctx.isVisibleWindowReady()) {
        return "aborted";
      }
      if (!isBlankDomSnapshot(firstSnapshot)) {
        if (firstSnapshot?.shellState === "loading") {
          return await this.handleStuckLoadingShell(trigger);
        }
        this.loadingShellSince = null;

        if (
          this.ctx.config.enableCompositorBlankProbe &&
          firstSnapshot &&
          firstSnapshot.readyState === "complete" &&
          firstSnapshot.hasShell &&
          firstSnapshot.textLen > 0 &&
          this.ctx.isWindowActiveForeground()
        ) {
          return await this.handleCompositorBlankCheck(trigger);
        }
        return "healthy";
      }

      const confirmedWait = await this.ctx.waitForBlankConfirmation();
      if (!confirmedWait || this.ctx.isRecoveryBlocked() || !this.ctx.isVisibleWindowReady()) {
        return "aborted";
      }

      const secondUrl = (this.ctx.win.webContents.getURL() ?? "").trim();
      if (isBlankOrEmptyUrl(secondUrl)) {
        this.lastProbeAt = this.ctx.config.now();
        this.ctx.triggerRateLimitedRecovery({ trigger: `blank-url:${trigger}`, clearCache: false });
        return "recovered-blank-url";
      }
      if (!this.ctx.isCurrentServerUrl(secondUrl)) {
        return "non-app-url";
      }

      const secondSnapshot = await this.runDomBlankProbe();
      if (this.ctx.isRecoveryBlocked() || !this.ctx.isVisibleWindowReady()) {
        return "aborted";
      }
      if (!isBlankDomSnapshot(secondSnapshot)) {
        return "transient-blank";
      }

      this.lastProbeAt = this.ctx.config.now();
      logDesktopDiagIfUnexpected(
        "recovery.blank_dom_confirmed",
        new Error(`Blank DOM confirmed twice (${trigger})`),
        { trigger },
        { windowMs: 5_000 },
      );
      this.ctx.logRecovery(`blank_dom_confirmed trigger=${trigger}`);
      this.ctx.triggerRateLimitedRecovery({ trigger: `blank-dom:${trigger}`, clearCache: true });
      return "recovered-blank-dom";
    } finally {
      this.probeInFlight = false;
    }
  }
}
