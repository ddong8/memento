"use client";

import { useEffect } from "react";
import type { LockableOrientation } from "./vendor-dom";

export type MobileOrientationMode = "portrait" | "landscape" | "auto";

interface OverlayEntry {
  id: number;
  bg?: string;
  immersive?: boolean;
}

type OrientationWindow = Window & {
  __memento_set_orientation?: (mode: MobileOrientationMode) => void;
};

let nextId = 1;
const activeEntries: OverlayEntry[] = [];
let lastNotifiedOverlayDark = false;
let lastDesktopRef: unknown = null;

function isDarkOverlayColor(bg: string | undefined): boolean {
  if (!bg) return false;
  const raw = bg.trim().toLowerCase();
  if (!raw) return false;
  if (raw === "black") return true;
  if (raw === "white" || raw === "transparent") return false;
  if (raw.startsWith("#")) {
    const hex = raw.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      return 0.299 * r + 0.587 * g + 0.114 * b < 90;
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return 0.299 * r + 0.587 * g + 0.114 * b < 90;
    }
    return false;
  }
  const rgbMatch = raw.match(/^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    return 0.299 * r + 0.587 * g + 0.114 * b < 90;
  }
  return false;
}

function notifyDesktopOverlayDark(active: boolean): void {
  if (typeof window === "undefined") return;
  const dt = window.mementoDesktop;
  if (dt !== lastDesktopRef) {
    lastDesktopRef = dt;
    lastNotifiedOverlayDark = false;
  }
  if (!dt?.setOverlayDark) {
    lastNotifiedOverlayDark = active;
    return;
  }
  if (active === lastNotifiedOverlayDark) return;
  lastNotifiedOverlayDark = active;
  try {
    void Promise.resolve(dt.setOverlayDark(active)).catch(() => {});
  } catch {
    // Ignore bridge invocation errors on legacy desktop builds
  }
}

function syncDocumentOverlay(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (activeEntries.length === 0) {
    root.removeAttribute("data-overlay");
    root.removeAttribute("data-overlay-bg");
    root.removeAttribute("data-overlay-immersive");
    notifyDesktopOverlayDark(false);
    return;
  }
  const top = activeEntries[activeEntries.length - 1];
  root.setAttribute("data-overlay", "1");
  if (top?.bg) {
    root.setAttribute("data-overlay-bg", top.bg);
  } else {
    root.removeAttribute("data-overlay-bg");
  }
  if (activeEntries.some((entry) => entry.immersive)) {
    root.setAttribute("data-overlay-immersive", "1");
  } else {
    root.removeAttribute("data-overlay-immersive");
  }
  notifyDesktopOverlayDark(isDarkOverlayColor(top?.bg));
}

/**
 * Ref-counted signal telling the mobile native shell (WebView) that a modal,
 * drawer, or fullscreen media viewer is currently covering the viewport so it
 * can dim the native status bar and hide the floating bottom TabBar cleanly.
 */
export function acquireMobileOverlay(opts?: { bg?: string; immersive?: boolean }): () => void {
  const id = nextId++;
  activeEntries.push({ id, bg: opts?.bg, immersive: opts?.immersive });
  syncDocumentOverlay();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = activeEntries.findIndex((e) => e.id === id);
    if (idx !== -1) activeEntries.splice(idx, 1);
    syncDocumentOverlay();
  };
}

export function useMobileOverlay(
  active: boolean,
  opts?: { bg?: string; immersive?: boolean },
): void {
  const bg = opts?.bg;
  const immersive = opts?.immersive;
  useEffect(() => {
    if (!active) return;
    const nextOpts: { bg?: string; immersive?: boolean } = {};
    if (bg) nextOpts.bg = bg;
    if (immersive) nextOpts.immersive = true;
    return acquireMobileOverlay(Object.keys(nextOpts).length > 0 ? nextOpts : undefined);
  }, [active, bg, immersive]);
}

/**
 * Requests screen orientation preference from the mobile native shell (iOS/Android WebView)
 * and gracefully attempts the standard Screen Orientation API when supported.
 */
export function setMobileOrientation(mode: MobileOrientationMode): void {
  if (typeof window === "undefined") return;
  try {
    const win = window as OrientationWindow;
    if (typeof win.__memento_set_orientation === "function") {
      win.__memento_set_orientation(mode);
    } else if (typeof window.ReactNativeWebView?.postMessage === "function") {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "orientation", mode }));
    }
  } catch {
    // Ignore native orientation bridge errors
  }

  try {
    const orientation =
      typeof screen !== "undefined"
        ? (screen.orientation as LockableOrientation | undefined)
        : undefined;
    if (!orientation) return;
    if (mode === "auto") {
      orientation.unlock?.();
    } else if (typeof orientation.lock === "function") {
      const target = mode === "landscape" ? "landscape" : "portrait";
      void Promise.resolve(orientation.lock(target)).catch(() => {
        // Screen orientation lock may be rejected outside fullscreen or on iOS
      });
    }
  } catch {
    // Screen orientation API unavailable in this environment
  }
}

/** Test-only helper to clear any leaked entries between unit tests. */
export function __resetMobileOverlayForTest(): void {
  activeEntries.length = 0;
  syncDocumentOverlay();
  lastNotifiedOverlayDark = false;
  lastDesktopRef = null;
}
