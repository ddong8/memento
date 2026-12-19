"use client";

import { useEffect, useRef } from "react";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseVisibilityPollOptions {
  /** Polling cadence in milliseconds. */
  intervalMs: number;
  /** Enable or pause polling (default true). */
  enabled?: boolean;
  /** Run one tick immediately when enabled/mounted (default false). */
  immediate?: boolean;
  /**
   * Optional pathname prefix guard (e.g. "/ask" or "/studio") so views kept alive by
   * RouteKeepAlive pause polling automatically whenever the user is on another route.
   */
  routePrefix?: string;
  /** Trigger a catch-up tick when the tab or route becomes visible again (default true). */
  tickOnVisible?: boolean;
}

function isRouteVisible(routePrefix?: string): boolean {
  if (!routePrefix || typeof window === "undefined") return true;
  const path = window.location?.pathname || "";
  return path === routePrefix || path.startsWith(`${routePrefix}/`);
}

function isTabVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible";
}

/**
 * Unified visibility-aware polling hook:
 * - Automatically pauses while `document.visibilityState !== "visible"` or outside `routePrefix`.
 * - Enforces an in-flight mutual-exclusion lock so slow requests never overlap.
 * - Passes an `AbortSignal` that aborts automatically on unmount or when disabled.
 */
export function useVisibilityPoll(
  fn: (signal: AbortSignal) => void | Promise<void>,
  options: UseVisibilityPollOptions,
): void {
  const {
    intervalMs,
    enabled = true,
    immediate = false,
    routePrefix,
    tickOnVisible = true,
  } = options;

  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  }, [fn]);

  useEffect(() => {
    if (!enabled || !Number.isFinite(intervalMs) || intervalMs <= 0) return;

    let disposed = false;
    let inFlight = false;
    let activeAbort: AbortController | null = null;

    const canPoll = () => !disposed && isTabVisible() && isRouteVisible(routePrefix);

    const runTick = async () => {
      if (inFlight || !canPoll()) return;
      inFlight = true;
      const ctrl = new AbortController();
      activeAbort = ctrl;
      try {
        await fnRef.current(ctrl.signal);
      } catch (err) {
        logWebDiagIfUnexpected("useVisibilityPoll:runTick", err);
      } finally {
        if (activeAbort === ctrl) activeAbort = null;
        inFlight = false;
      }
    };

    if (immediate) {
      void runTick();
    }

    const timer = setInterval(() => {
      void runTick();
    }, intervalMs);

    const onWake = () => {
      if (tickOnVisible && canPoll()) {
        void runTick();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onWake);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("memento_app_active", onWake);
      if (routePrefix) {
        window.addEventListener("memento_wake_stream", onWake);
        window.addEventListener("popstate", onWake);
      }
    }

    return () => {
      disposed = true;
      clearInterval(timer);
      if (activeAbort) {
        try {
          activeAbort.abort();
        } catch (err) {
          logWebDiagIfUnexpected("useVisibilityPoll:useVisibilityPoll", err);
        }
        activeAbort = null;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onWake);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("memento_app_active", onWake);
        if (routePrefix) {
          window.removeEventListener("memento_wake_stream", onWake);
          window.removeEventListener("popstate", onWake);
        }
      }
    };
  }, [enabled, intervalMs, immediate, routePrefix, tickOnVisible]);
}

export default useVisibilityPoll;
