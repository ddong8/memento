export const APP_BACKGROUND_EVENT = "memento_app_background";
export const APP_ACTIVE_EVENT = "memento_app_active";

export const TRANSIENT_OVERLAY_MAX_AWAY_MS = 2_000;

export interface AppBackgroundEventDetail {
  ts?: number;
}

export interface AppActiveEventDetail {
  wasAwayMs?: number;
  fromBackground?: boolean;
  immediate?: boolean;
}

export interface ParsedAppActiveEvent {
  detail: AppActiveEventDetail | undefined;
  wasAwayMs: number;
  fromBackground: boolean;
  isTransientOverlay: boolean;
  immediate: boolean;
}

export function readAppActiveEventDetail(event?: Event): AppActiveEventDetail | undefined {
  if (!event || typeof event !== "object" || !("detail" in event)) return undefined;
  const detail = (event as CustomEvent<AppActiveEventDetail | null | undefined>).detail;
  return detail && typeof detail === "object" ? detail : undefined;
}

/**
 * Parses `memento_app_active` dispatched by the native mobile shell.
 *
 * Backward-compatible contract:
 * - Bare `Event("memento_app_active")` without detail is treated as a real resume from background.
 * - Only when `detail.fromBackground === false` AND `(detail.wasAwayMs ?? 0) < 2000` is the resume
 *   classified as a brief system overlay (Control Center, Notification Center, Face ID, screenshot).
 */
export function parseAppActiveEvent(event?: Event): ParsedAppActiveEvent {
  const detail = readAppActiveEventDetail(event);
  if (!detail) {
    return {
      detail: undefined,
      wasAwayMs: 0,
      fromBackground: true,
      isTransientOverlay: false,
      immediate: false,
    };
  }
  const wasAwayMs =
    typeof detail.wasAwayMs === "number" && Number.isFinite(detail.wasAwayMs) && detail.wasAwayMs > 0
      ? detail.wasAwayMs
      : 0;
  const fromBackground = detail.fromBackground !== false;
  const isTransientOverlay = detail.fromBackground === false && wasAwayMs < TRANSIENT_OVERLAY_MAX_AWAY_MS;
  return {
    detail,
    wasAwayMs,
    fromBackground,
    isTransientOverlay,
    immediate: Boolean(detail.immediate),
  };
}
