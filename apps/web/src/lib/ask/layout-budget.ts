/**
 * Single source of truth for Memento's 3-column desktop/tablet/mobile width budget.
 * Ensures the center reading column stays comfortable across 375px phones,
 * 768-1023px tablets, 1024-1440px laptops, 1920px monitors, and 2560px+ ultrawides.
 */

export const SIDEBAR_EXPANDED_WIDTH = 240;
export const SIDEBAR_COLLAPSED_WIDTH = 68;

/** Viewport width where the left sidebar & right workbench dock side-by-side (`lg`). */
export const DESKTOP_DOCK_MIN_VIEWPORT = 1024;
/** Viewport width where the right workbench auto-opens on media discovery without crowding. */
export const INSPECTOR_AUTO_OPEN_MIN_VIEWPORT = 1280;
/** Viewport width below which opening the docked workbench temporarily yields the left sidebar to its compact rail. */
export const SIDEBAR_AUTO_YIELD_MAX_VIEWPORT = 1279;

export const INSPECTOR_MIN_WIDTH = 320;
export const INSPECTOR_MAX_WIDTH = 840;
/** Minimum readable width guaranteed to the center column while dragging or resizing. */
export const CENTER_MIN_READABLE_WIDTH = 480;

/**
 * Whether opening the docked workbench should temporarily fold the left sidebar
 * so 1024–1279px laptops/split-screens keep a generous center reading column (~596px+ instead of 404px).
 */
export function shouldYieldSidebarForInspector(viewportWidth: number, inspectorDocked: boolean): boolean {
  return (
    inspectorDocked &&
    viewportWidth >= DESKTOP_DOCK_MIN_VIEWPORT &&
    viewportWidth <= SIDEBAR_AUTO_YIELD_MAX_VIEWPORT
  );
}

/**
 * Whether media auto-discovery should automatically open the right workbench docked.
 * Below 1280px users can still open it manually via the workbench button without getting crowded unasked.
 */
export function shouldAutoOpenInspector(viewportWidth: number): boolean {
  return viewportWidth >= INSPECTOR_AUTO_OPEN_MIN_VIEWPORT;
}

/**
 * Calibrated default width for the right workbench across desktop tiers,
 * scaling up naturally on 1920px–2560px+ screens so the 3 columns stay visually connected.
 */
export function defaultInspectorWidth(viewportWidth: number): number {
  if (viewportWidth < 1200) return 360;
  if (viewportWidth < 1440) return 400;
  if (viewportWidth < 1728) return 440;
  if (viewportWidth < 2200) return 500;
  return 560;
}

/**
 * Maximum width the docked inspector may occupy without squeezing the center column
 * below `CENTER_MIN_READABLE_WIDTH`.
 */
export function maxInspectorWidthForViewport(viewportWidth: number, sidebarWidth: number): number {
  const available = Math.floor(viewportWidth - sidebarWidth - CENTER_MIN_READABLE_WIDTH);
  return Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, available));
}

/**
 * Clamps any desired inspector width (default or user-dragged) into the safe range
 * for the current viewport and active sidebar width.
 */
export function clampInspectorWidth(desiredWidth: number, viewportWidth: number, sidebarWidth: number): number {
  const maxWidth = maxInspectorWidthForViewport(viewportWidth, sidebarWidth);
  return Math.round(Math.min(maxWidth, Math.max(INSPECTOR_MIN_WIDTH, desiredWidth)));
}
