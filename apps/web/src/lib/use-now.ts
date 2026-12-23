"use client";

import { useEffect, useState } from "react";

/**
 * Returns a "now" timestamp (ms) that ticks every `intervalMs`.
 *
 * Use this instead of bare `Date.now()` inside render — React 19's purity
 * rule (`react-hooks/purity`) flags `Date.now()` as non-deterministic.
 * Having state-bound time also means "N minutes ago" / online indicators
 * auto-refresh instead of being stuck at first-render time.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const isHidden = () =>
      typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden");
    const tick = () => {
      if (isHidden()) return;
      setNow(Date.now());
    };
    const onVisible = () => {
      if (!isHidden()) {
        setNow(Date.now());
      }
    };
    const id = setInterval(tick, intervalMs);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      clearInterval(id);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  }, [intervalMs]);
  return now;
}
