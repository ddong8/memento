"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { LockableOrientation } from "@/lib/vendor-dom";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export function lockLandscapeOrientation(): void {
  try {
    if (typeof screen !== "undefined" && screen.orientation && typeof (screen.orientation as LockableOrientation).lock === "function") {
      (screen.orientation as LockableOrientation).lock?.("landscape").catch((err) => { logWebDiagIfUnexpected("useLandscapeFullscreen:lockLandscapeOrientation", err); });
    }
  } catch (err) { logWebDiagIfUnexpected("useLandscapeFullscreen:lockLandscapeOrientation:L12", err); }
}

export function unlockScreenOrientation(): void {
  try {
    if (typeof screen !== "undefined" && screen.orientation && typeof (screen.orientation as LockableOrientation).unlock === "function") {
      (screen.orientation as LockableOrientation).unlock?.();
    }
  } catch (err) { logWebDiagIfUnexpected("useLandscapeFullscreen:unlockScreenOrientation", err); }
}

export function getLandscapeRotatedStyle(zIndex = 999999): CSSProperties {
  return {
    position: "fixed",
    top: "50%",
    left: "50%",
    width: "100dvh",
    height: "100dvw",
    maxWidth: "100dvh",
    maxHeight: "100dvw",
    transform: "translate3d(-50%, -50%, 0) rotate(90deg)",
    transformOrigin: "center center",
    willChange: "transform",
    backfaceVisibility: "hidden",
    zIndex,
  };
}

export interface UseLandscapeFullscreenOptions {
  zIndex?: number;
  haptic?: boolean;
  onToggle?: (next: boolean) => void;
}

/**
 * Shared state + Screen Orientation API + 90deg CSS viewport rotation helper
 * used by VideoPlayer, MediaInspectorPanel, and OfficeDocViewer fullscreen modes.
 */
export function useLandscapeFullscreen(options: UseLandscapeFullscreenOptions = {}) {
  const { zIndex = 999999, haptic = true, onToggle } = options;
  const [isLandscape, setIsLandscape] = useState(false);
  const onToggleRef = useRef(onToggle);
  useEffect(() => {
    onToggleRef.current = onToggle;
  }, [onToggle]);
  const lockedRef = useRef(false);

  const setLandscape = useCallback((next: boolean) => {
    setIsLandscape(next);
    if (next) {
      lockedRef.current = true;
      lockLandscapeOrientation();
    } else if (lockedRef.current) {
      lockedRef.current = false;
      unlockScreenOrientation();
    }
  }, []);

  const toggleLandscape = useCallback(() => {
    if (haptic) triggerHapticFeedback();
    setIsLandscape((prev) => {
      const next = !prev;
      if (next) {
        lockedRef.current = true;
        lockLandscapeOrientation();
      } else {
        lockedRef.current = false;
        unlockScreenOrientation();
      }
      onToggleRef.current?.(next);
      return next;
    });
  }, [haptic]);

  const resetLandscape = useCallback(() => {
    setIsLandscape(false);
    if (lockedRef.current) {
      lockedRef.current = false;
      unlockScreenOrientation();
    }
  }, []);

  useEffect(() => {
    return () => {
      if (lockedRef.current) {
        lockedRef.current = false;
        unlockScreenOrientation();
      }
    };
  }, []);

  const landscapeStyle = useMemo<CSSProperties | undefined>(
    () => (isLandscape ? getLandscapeRotatedStyle(zIndex) : undefined),
    [isLandscape, zIndex],
  );

  return {
    isLandscape,
    setLandscape,
    toggleLandscape,
    resetLandscape,
    landscapeStyle,
  };
}
