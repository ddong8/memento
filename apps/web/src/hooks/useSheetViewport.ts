"use client";

import { useEffect, useRef } from "react";

/** Portals are outside the composer, so they must track the visible keyboard area themselves. */
export function useSheetViewport(active: boolean) {
  const overlay = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = overlay.current;
    const viewport = window.visualViewport;
    if (!active || !element || !viewport) return;
    const sync = () => {
      const top = Math.max(0, viewport.offsetTop);
      const bottom = Math.max(0, window.innerHeight - viewport.height - top);
      element.style.setProperty("--sheet-top", Math.ceil(top) + "px");
      element.style.setProperty("--sheet-bottom", Math.ceil(bottom) + "px");
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, [active]);
  return overlay;
}
