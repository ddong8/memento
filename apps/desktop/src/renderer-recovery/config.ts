import {
  BLANK_CONFIRM_DELAY_MS,
  BLANK_PROBE_COOLDOWN_MS,
  BLANK_PROBE_TIMEOUT_MS,
  COMPOSITOR_PROBE_TIMEOUT_MS,
  DID_FAIL_LOAD_RETRY_DELAY_MS,
  DID_FAIL_LOAD_RETRY_WINDOW_MS,
  DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS,
  DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS,
  FOREGROUND_BLANK_WATCHDOG_MS,
  HTTP_5XX_MAX_CONSECUTIVE_RETRIES,
  HTTP_5XX_RETRY_DELAY_MS,
  HTTP_5XX_WINDOW_MS,
  MAX_AUTO_RECOVERIES_PER_WINDOW,
  RECOVERY_WINDOW_MS,
  RESUME_BLANK_CHECK_DELAY_MS,
  STUCK_LOADING_SHELL_MS,
  UNRESPONSIVE_GRACE_MS,
  UNRESPONSIVE_PING_TIMEOUT_MS,
  WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS,
} from "./constants";
import type { RendererRecoveryDeps } from "./types";

export interface ResolvedRecoveryConfig {
  readonly platform: NodeJS.Platform;
  readonly enableCompositorBlankProbe: boolean;
  readonly stuckLoadingShellMs: number;
  readonly compositorProbeTimeoutMs: number;
  readonly now: () => number;
  readonly recoveryWindowMs: number;
  readonly maxAutoRecoveries: number;
  readonly unresponsiveGraceMs: number;
  readonly unresponsivePingTimeoutMs: number;
  readonly http5xxRetryDelayMs: number;
  readonly http5xxWindowMs: number;
  readonly http5xxMaxRetries: number;
  readonly didFailLoadRetryDelayMs: number;
  readonly didFailLoadRetryWindowMs: number;
  readonly blankProbeCooldownMs: number;
  readonly blankProbeTimeoutMs: number;
  readonly blankConfirmDelayMs: number;
  readonly resumeCheckDelayMs: number;
  readonly displayChangeCheckDelayMs: number;
  readonly didFinishLoadCheckDelayMs: number;
  readonly windowActivateCheckDelayMs: number;
  readonly foregroundWatchdogMs: number;
}

export function resolveRecoveryConfig(deps: RendererRecoveryDeps): ResolvedRecoveryConfig {
  const platform = deps.platform ?? process.platform;
  return {
    platform,
    enableCompositorBlankProbe: deps.enableCompositorBlankProbe ?? platform === "darwin",
    stuckLoadingShellMs: deps.stuckLoadingShellMs ?? STUCK_LOADING_SHELL_MS,
    compositorProbeTimeoutMs: deps.compositorProbeTimeoutMs ?? COMPOSITOR_PROBE_TIMEOUT_MS,
    now: deps.now ?? (() => Date.now()),
    recoveryWindowMs: deps.recoveryWindowMs ?? RECOVERY_WINDOW_MS,
    maxAutoRecoveries: deps.maxAutoRecoveries ?? MAX_AUTO_RECOVERIES_PER_WINDOW,
    unresponsiveGraceMs: deps.unresponsiveGraceMs ?? UNRESPONSIVE_GRACE_MS,
    unresponsivePingTimeoutMs: deps.unresponsivePingTimeoutMs ?? UNRESPONSIVE_PING_TIMEOUT_MS,
    http5xxRetryDelayMs: deps.http5xxRetryDelayMs ?? HTTP_5XX_RETRY_DELAY_MS,
    http5xxWindowMs: deps.http5xxWindowMs ?? HTTP_5XX_WINDOW_MS,
    http5xxMaxRetries: deps.http5xxMaxRetries ?? HTTP_5XX_MAX_CONSECUTIVE_RETRIES,
    didFailLoadRetryDelayMs: deps.didFailLoadRetryDelayMs ?? DID_FAIL_LOAD_RETRY_DELAY_MS,
    didFailLoadRetryWindowMs: deps.didFailLoadRetryWindowMs ?? DID_FAIL_LOAD_RETRY_WINDOW_MS,
    blankProbeCooldownMs: deps.blankProbeCooldownMs ?? BLANK_PROBE_COOLDOWN_MS,
    blankProbeTimeoutMs: deps.blankProbeTimeoutMs ?? BLANK_PROBE_TIMEOUT_MS,
    blankConfirmDelayMs: deps.blankConfirmDelayMs ?? BLANK_CONFIRM_DELAY_MS,
    resumeCheckDelayMs: deps.resumeCheckDelayMs ?? RESUME_BLANK_CHECK_DELAY_MS,
    displayChangeCheckDelayMs: deps.displayChangeCheckDelayMs ?? DISPLAY_CHANGE_BLANK_CHECK_DELAY_MS,
    didFinishLoadCheckDelayMs: deps.didFinishLoadCheckDelayMs ?? DID_FINISH_LOAD_BLANK_CHECK_DELAY_MS,
    windowActivateCheckDelayMs: deps.windowActivateCheckDelayMs ?? WINDOW_ACTIVATE_BLANK_CHECK_DELAY_MS,
    foregroundWatchdogMs: deps.foregroundWatchdogMs ?? FOREGROUND_BLANK_WATCHDOG_MS,
  };
}
