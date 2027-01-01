import { useCallback, useEffect, useRef, type RefObject, type TouchEvent } from "react";
import { triggerHaptic } from "@/lib/haptics";

export interface DrawerSwipeDismissOptions {
  /** Which horizontal swipe direction dismisses this drawer: `"right"` for right-docked, `"left"` for left-docked. */
  direction: "left" | "right";
  /** Whether the drawer is currently open (disabled on desktop pinned layouts). */
  enabled: boolean;
  /** Panel element whose transform tracks the finger at 120Hz without React re-renders. */
  panelRef: RefObject<HTMLElement | null>;
  /** Optional backdrop element whose opacity fades proportionally with drag progress. */
  backdropRef?: RefObject<HTMLElement | null>;
  onDismiss: () => void;
}

/**
 * Pure decision helper for horizontal swipe-to-dismiss gestures on mobile drawers.
 * Returns true when either distance exceeds 28% of panel width or release velocity exceeds 0.45 px/ms.
 */
export function shouldDismissDrawerSwipe(opts: {
  dragPx: number;
  panelWidth: number;
  velocityPxPerMs: number;
}): boolean {
  const width = Math.max(180, opts.panelWidth || 300);
  const absDrag = Math.max(0, Math.abs(opts.dragPx));
  return absDrag >= width * 0.28 || (absDrag >= 36 && opts.velocityPxPerMs >= 0.45);
}

function setElementStyles(
  el: HTMLElement | null | undefined,
  styles: { transform?: string; transition?: string; opacity?: string },
): void {
  if (!el) return;
  if (styles.transition !== undefined) el.style.transition = styles.transition;
  if (styles.transform !== undefined) el.style.transform = styles.transform;
  if (styles.opacity !== undefined) el.style.opacity = styles.opacity;
}

/**
 * Zero-rerender finger-tracking swipe-to-dismiss hook for mobile side drawers (`HistoryDrawer`, `Sidebar`).
 * Locks to horizontal motion only when `|dx| > 10 && |dx| > |dy| * 1.35` in the dismiss direction so
 * vertical list scrolling inside the drawer stays 100% native and uninterrupted.
 */
export function useDrawerSwipeDismiss({
  direction,
  enabled,
  panelRef,
  backdropRef,
  onDismiss,
}: DrawerSwipeDismissOptions) {
  const gestureRef = useRef({
    active: false,
    locked: false,
    aborted: false,
    startX: 0,
    startY: 0,
    startTime: 0,
    lastDx: 0,
    panelWidth: 320,
  });

  const resetVisuals = useCallback(
    (animate: boolean) => {
      const panel = panelRef.current;
      const backdrop = backdropRef?.current;
      setElementStyles(panel, {
        transition: animate ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)" : "",
        transform: "",
      });
      if (panel && animate) {
        window.setTimeout(() => {
          if (panelRef.current === panel && !gestureRef.current.locked) {
            setElementStyles(panel, { transition: "" });
          }
        }, 220);
      }
      setElementStyles(backdrop, {
        transition: animate ? "opacity 200ms ease" : "",
        opacity: "",
      });
      if (backdrop && animate) {
        window.setTimeout(() => {
          if (backdropRef?.current === backdrop && !gestureRef.current.locked) {
            setElementStyles(backdrop, { transition: "" });
          }
        }, 220);
      }
    },
    [backdropRef, panelRef],
  );

  useEffect(() => {
    if (!enabled) {
      gestureRef.current.active = false;
      gestureRef.current.locked = false;
      gestureRef.current.aborted = false;
      resetVisuals(false);
    }
  }, [enabled, resetVisuals]);

  const onTouchStart = useCallback(
    (e: TouchEvent<HTMLElement>) => {
      if (!enabled || e.touches.length !== 1) return;
      const t = e.touches[0]!;
      const panel = panelRef.current;
      gestureRef.current = {
        active: true,
        locked: false,
        aborted: false,
        startX: t.clientX,
        startY: t.clientY,
        startTime: Date.now(),
        lastDx: 0,
        panelWidth: Math.max(200, panel?.clientWidth || 320),
      };
    },
    [enabled, panelRef],
  );

  const onTouchMove = useCallback(
    (e: TouchEvent<HTMLElement>) => {
      const g = gestureRef.current;
      if (!enabled || !g.active || g.aborted || e.touches.length !== 1) return;
      const t = e.touches[0]!;
      const dx = t.clientX - g.startX;
      const dy = t.clientY - g.startY;
      const towardDismiss = direction === "right" ? dx : -dx;

      if (!g.locked) {
        if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx) * 0.9) {
          g.aborted = true;
          return;
        }
        if (towardDismiss > 10 && Math.abs(dx) > Math.abs(dy) * 1.35) {
          g.locked = true;
          setElementStyles(panelRef.current, { transition: "none" });
          setElementStyles(backdropRef?.current, { transition: "none" });
        } else {
          return;
        }
      }

      const clamped = Math.max(0, Math.min(g.panelWidth, towardDismiss));
      g.lastDx = clamped;
      const signedX = direction === "right" ? clamped : -clamped;
      setElementStyles(panelRef.current, { transform: `translate3d(${signedX}px, 0, 0)` });
      const ratio = Math.max(0, 1 - clamped / g.panelWidth);
      setElementStyles(backdropRef?.current, { opacity: ratio.toFixed(3) });
    },
    [backdropRef, direction, enabled, panelRef],
  );

  const finishGesture = useCallback(
    (cancelled: boolean) => {
      const g = gestureRef.current;
      if (!g.active) return;
      const wasLocked = g.locked;
      const dragPx = g.lastDx;
      const panelWidth = g.panelWidth;
      const elapsed = Math.max(1, Date.now() - g.startTime);
      g.active = false;
      g.locked = false;
      g.aborted = false;
      g.lastDx = 0;

      if (!wasLocked) return;
      const velocity = dragPx / elapsed;
      if (!cancelled && shouldDismissDrawerSwipe({ dragPx, panelWidth, velocityPxPerMs: velocity })) {
        triggerHaptic("light");
        resetVisuals(false);
        onDismiss();
      } else {
        resetVisuals(true);
      }
    },
    [onDismiss, resetVisuals],
  );

  const onTouchEnd = useCallback(() => finishGesture(false), [finishGesture]);
  const onTouchCancel = useCallback(() => finishGesture(true), [finishGesture]);

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
  };
}
