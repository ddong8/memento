"use client";

import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import type { Turn } from "@/lib/ask/turns";
import { APP_ACTIVE_EVENT } from "@/lib/mobile-lifecycle";

/** Minimum interval between non-urgent streaming UI flushes on mobile/coarse-pointer screens. */
export const MOBILE_STREAM_FLUSH_INTERVAL_MS = 40;

export function isMobileStreamingViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement?.getAttribute("data-client") === "mobile") {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(max-width: 768px), (pointer: coarse)").matches) {
        return true;
      }
    } catch {
      // Ignore matchMedia errors in minimal test environments
    }
  }
  return false;
}

/**
 * RAF-batched streaming updater: mutates turnsRef in place and publishes into the decoupled
 * ActiveStreamingTurnStore once per animation frame on desktop, or coalesced to ~40ms on mobile
 * (aligned with MarkdownViewer's 50ms incremental parse throttle) to prevent 120Hz full-bubble
 * re-renders and layout thrashing on phones. Urgent/immediate flushes still publish synchronously.
 */
export function useAskStreamingFlush(params: {
  turnsRef: MutableRefObject<Turn[]>;
  streamingTurnStoreRef: MutableRefObject<ActiveStreamingTurnStore>;
  streamingRef: MutableRefObject<boolean>;
  hiddenFlushTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
}) {
  const { turnsRef, streamingTurnStoreRef, streamingRef, hiddenFlushTimerRef } = params;
  const rafIdRef = useRef<number>(0);
  const mobileThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushAtRef = useRef<number>(0);
  const turnsDirtyRef = useRef(false);

  const cancelScheduledTurnFlush = useCallback(() => {
    if (rafIdRef.current) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
    if (mobileThrottleTimerRef.current) {
      clearTimeout(mobileThrottleTimerRef.current);
      mobileThrottleTimerRef.current = null;
    }
    if (hiddenFlushTimerRef.current) {
      clearTimeout(hiddenFlushTimerRef.current);
      hiddenFlushTimerRef.current = null;
    }
    turnsDirtyRef.current = false;
  }, [hiddenFlushTimerRef]);

  const patchLast = useCallback(
    (fn: (turn: Turn) => Turn, immediate = false) => {
      const arr = turnsRef.current;
      const i = arr.length - 1;
      let activeTurn: Turn;
      if (i >= 0 && arr[i].role === "assistant") {
        arr[i] = fn(arr[i]);
        activeTurn = arr[i];
      } else {
        activeTurn = fn({ role: "assistant", content: "", toolCalls: [] });
        arr.push(activeTurn);
      }

      if (immediate) {
        cancelScheduledTurnFlush();
        lastFlushAtRef.current = Date.now();
        streamingTurnStoreRef.current.set(activeTurn);
        return;
      }

      const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (isHidden) {
        if (rafIdRef.current) {
          window.cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = 0;
        }
        if (mobileThrottleTimerRef.current) {
          clearTimeout(mobileThrottleTimerRef.current);
          mobileThrottleTimerRef.current = null;
        }
        if (!hiddenFlushTimerRef.current) {
          turnsDirtyRef.current = true;
          hiddenFlushTimerRef.current = setTimeout(() => {
            hiddenFlushTimerRef.current = null;
            turnsDirtyRef.current = false;
            lastFlushAtRef.current = Date.now();
            const currentLast = turnsRef.current[turnsRef.current.length - 1];
            if (currentLast?.role === "assistant") {
              streamingTurnStoreRef.current.set(currentLast);
            }
          }, 200);
        }
        return;
      }

      if (hiddenFlushTimerRef.current) {
        clearTimeout(hiddenFlushTimerRef.current);
        hiddenFlushTimerRef.current = null;
        turnsDirtyRef.current = false;
      }

      if (!turnsDirtyRef.current) {
        turnsDirtyRef.current = true;
        const scheduleRafPublish = () => {
          rafIdRef.current = window.requestAnimationFrame(() => {
            rafIdRef.current = 0;
            turnsDirtyRef.current = false;
            lastFlushAtRef.current = Date.now();
            const currentLast = turnsRef.current[turnsRef.current.length - 1];
            if (currentLast?.role === "assistant") {
              streamingTurnStoreRef.current.set(currentLast);
            }
          });
        };

        if (isMobileStreamingViewport()) {
          const elapsed = Date.now() - lastFlushAtRef.current;
          const remaining = MOBILE_STREAM_FLUSH_INTERVAL_MS - elapsed;
          if (remaining > 4) {
            mobileThrottleTimerRef.current = setTimeout(() => {
              mobileThrottleTimerRef.current = null;
              scheduleRafPublish();
            }, remaining);
            return;
          }
        }
        scheduleRafPublish();
      }
    },
    [cancelScheduledTurnFlush, hiddenFlushTimerRef, streamingTurnStoreRef, turnsRef],
  );

  // Flush deferred hidden-tab streaming updates immediately when tab or WKWebView returns to foreground
  useEffect(() => {
    if (typeof document === "undefined") return;
    const flushDeferred = () => {
      if (hiddenFlushTimerRef.current || mobileThrottleTimerRef.current || turnsDirtyRef.current) {
        cancelScheduledTurnFlush();
        if (streamingRef.current) {
          lastFlushAtRef.current = Date.now();
          const currentLast = turnsRef.current[turnsRef.current.length - 1];
          if (currentLast?.role === "assistant") {
            streamingTurnStoreRef.current.set(currentLast);
          }
        }
      }
    };
    const handleVisibilityFlush = () => {
      if (document.visibilityState === "visible") {
        flushDeferred();
      }
    };
    const handleAppActiveFlush = () => {
      flushDeferred();
    };
    document.addEventListener("visibilitychange", handleVisibilityFlush);
    if (typeof window !== "undefined") {
      window.addEventListener(APP_ACTIVE_EVENT, handleAppActiveFlush);
    }
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityFlush);
      if (typeof window !== "undefined") {
        window.removeEventListener(APP_ACTIVE_EVENT, handleAppActiveFlush);
      }
      cancelScheduledTurnFlush();
    };
  }, [cancelScheduledTurnFlush, hiddenFlushTimerRef, streamingRef, streamingTurnStoreRef, turnsRef]);

  return {
    patchLast,
    cancelScheduledTurnFlush,
  };
}
