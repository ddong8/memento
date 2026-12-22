"use client";

import { useEffect } from "react";

interface OverlayEntry {
  id: number;
  bg?: string;
}

let nextId = 1;
const activeEntries: OverlayEntry[] = [];

function syncDocumentOverlay(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (activeEntries.length === 0) {
    root.removeAttribute("data-overlay");
    root.removeAttribute("data-overlay-bg");
    return;
  }
  const top = activeEntries[activeEntries.length - 1];
  root.setAttribute("data-overlay", "1");
  if (top?.bg) {
    root.setAttribute("data-overlay-bg", top.bg);
  } else {
    root.removeAttribute("data-overlay-bg");
  }
}

/**
 * Ref-counted signal telling the mobile native shell (WebView) that a modal,
 * drawer, or fullscreen media viewer is currently covering the viewport so it
 * can dim the native status bar and hide the floating bottom TabBar cleanly.
 */
export function acquireMobileOverlay(opts?: { bg?: string }): () => void {
  const id = nextId++;
  activeEntries.push({ id, bg: opts?.bg });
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

export function useMobileOverlay(active: boolean, opts?: { bg?: string }): void {
  const bg = opts?.bg;
  useEffect(() => {
    if (!active) return;
    return acquireMobileOverlay(bg ? { bg } : undefined);
  }, [active, bg]);
}

/** Test-only helper to clear any leaked entries between unit tests. */
export function __resetMobileOverlayForTest(): void {
  activeEntries.length = 0;
  syncDocumentOverlay();
}
