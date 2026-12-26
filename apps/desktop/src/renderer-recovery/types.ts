import type { BrowserWindow, Details } from "electron";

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

export interface BlankScreenCheckScheduler {
  scheduleBlankScreenCheck(trigger: string, delayMs: number, opts?: { bypassCooldown?: boolean }): void;
}

export interface GpuProcessGoneRecoveryDeps {
  isQuitting: () => boolean;
  isSwitchingServer: () => boolean;
  getWindow: () => BrowserWindow | undefined;
  getRecoveryController: () => Pick<BlankScreenCheckScheduler, "scheduleBlankScreenCheck"> | null | undefined;
  invalidateWindow?: (w: BrowserWindow | undefined) => boolean;
  onDiagnostic?: (line: string) => void;
  now?: () => number;
  blankCheckDelayMs?: number;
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
