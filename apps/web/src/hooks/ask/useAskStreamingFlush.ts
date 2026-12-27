"use client";

import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import type { Turn } from "@/lib/ask/turns";
import { APP_ACTIVE_EVENT } from "@/lib/mobile-lifecycle";

/**
 * RAF-batched streaming updater: mutates turnsRef in place and publishes into the decoupled
 * ActiveStreamingTurnStore once per animation frame (or throttled to 200ms while the tab is hidden),
 * avoiding top-level AskPage re-renders on every streamed token.
 */
export function useAskStreamingFlush(params: {
  turnsRef: MutableRefObject<Turn[]>;
  streamingTurnStoreRef: MutableRefObject<ActiveStreamingTurnStore>;
  streamingRef: MutableRefObject<boolean>;
  hiddenFlushTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
}) {
  const { turnsRef, streamingTurnStoreRef, streamingRef, hiddenFlushTimerRef } = params;
  const rafIdRef = useRef<number>(0);
  const turnsDirtyRef = useRef(false);

  const cancelScheduledTurnFlush = useCallback(() => {
    if (rafIdRef.current) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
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
        streamingTurnStoreRef.current.set(activeTurn);
        return;
      }

      const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (isHidden) {
        if (rafIdRef.current) {
          window.cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = 0;
        }
        if (!hiddenFlushTimerRef.current) {
          turnsDirtyRef.current = true;
          hiddenFlushTimerRef.current = setTimeout(() => {
            hiddenFlushTimerRef.current = null;
            turnsDirtyRef.current = false;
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
        rafIdRef.current = window.requestAnimationFrame(() => {
          rafIdRef.current = 0;
          turnsDirtyRef.current = false;
          const currentLast = turnsRef.current[turnsRef.current.length - 1];
          if (currentLast?.role === "assistant") {
            streamingTurnStoreRef.current.set(currentLast);
          }
        });
      }
    },
    [cancelScheduledTurnFlush, hiddenFlushTimerRef, streamingTurnStoreRef, turnsRef],
  );

  // Flush deferred hidden-tab streaming updates immediately when tab or WKWebView returns to foreground
  useEffect(() => {
    if (typeof document === "undefined") return;
    const flushDeferred = () => {
      if (hiddenFlushTimerRef.current || turnsDirtyRef.current) {
        cancelScheduledTurnFlush();
        if (streamingRef.current) {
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
