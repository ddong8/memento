import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { CachedAskState } from "@/lib/ask/cache";
import { markProgrammaticScroll, recordProgrammaticScrollTop } from "@/lib/ask/scroll-guard";
import type { ActiveStreamingTurnStore } from "@/lib/ask/streaming-turn-store";
import type { Turn } from "@/lib/ask/turns";
import { APP_ACTIVE_EVENT, APP_BACKGROUND_EVENT, parseAppActiveEvent } from "@/lib/mobile-lifecycle";
import { isMobileStreamingViewport, MOBILE_STREAM_FLUSH_INTERVAL_MS } from "@/hooks/ask/useAskStreamingFlush";

export interface UseAskScrollGesturesParams {
  chatScrollRef: MutableRefObject<HTMLDivElement | null>;
  userScrolledAwayRef: MutableRefObject<boolean>;
  isUserInteractingRef: MutableRefObject<boolean>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  streamingRef: MutableRefObject<boolean>;
  turns: Turn[];
  activeConversationId: string | null;
  getAskCache: () => CachedAskState | null;
  streamingTurnStore?: ActiveStreamingTurnStore;
  programmaticScrollUntilRef?: MutableRefObject<number>;
}

/**
 * Coordinates scroll-to-bottom settling, streaming auto-follow, and mobile touch/wheel
 * gestures (including downward swipe to dismiss virtual keyboards without fighting iOS inertia).
 */
export function useAskScrollGestures({
  chatScrollRef,
  userScrolledAwayRef,
  isUserInteractingRef,
  pendingScrollToBottomRef,
  streamingRef,
  turns,
  activeConversationId,
  getAskCache,
  streamingTurnStore,
  programmaticScrollUntilRef,
}: UseAskScrollGesturesParams) {
  const scrollSettleTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const touchInteractionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number>(0);
  const streamFollowRafRef = useRef<number>(0);
  const streamFollowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastStreamFollowAtRef = useRef<number>(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isInitialScrollMountRef = useRef<boolean>(true);
  const touchStartY = useRef<number | null>(null);
  const localProgrammaticScrollUntilRef = useRef<number>(0);
  const effectiveProgrammaticScrollUntilRef = programmaticScrollUntilRef ?? localProgrammaticScrollUntilRef;
  const lastFollowedScrollHeightRef = useRef<number>(0);

  const clearStuckTouchInteraction = useCallback(() => {
    isUserInteractingRef.current = false;
    touchStartY.current = null;
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
      touchInteractionTimeoutRef.current = null;
    }
  }, [isUserInteractingRef]);

  const scrollConversationToBottom = useCallback(
    (_instant = true, force = false) => {
      if (!force && isUserInteractingRef.current) {
        scrollSettleTimersRef.current.forEach(clearTimeout);
        scrollSettleTimersRef.current = [];
        if (scrollRafRef.current) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = 0;
        }
        return;
      }

      if (force) {
        userScrolledAwayRef.current = false;
        isUserInteractingRef.current = false;
        markProgrammaticScroll(chatScrollRef.current, effectiveProgrammaticScrollUntilRef);
      }

      scrollSettleTimersRef.current.forEach(clearTimeout);
      scrollSettleTimersRef.current = [];
      if (scrollRafRef.current) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }

      const doScroll = () => {
        if (!force && isUserInteractingRef.current) {
          scrollSettleTimersRef.current.forEach(clearTimeout);
          scrollSettleTimersRef.current = [];
          return;
        }
        const el = chatScrollRef.current;
        if (!el) return;
        const sh = el.scrollHeight;
        const maxTop = sh - el.clientHeight;
        if (maxTop > 0 && (maxTop - el.scrollTop > 1 || (force && sh > lastFollowedScrollHeightRef.current))) {
          lastFollowedScrollHeightRef.current = sh;
          markProgrammaticScroll(el, effectiveProgrammaticScrollUntilRef);
          el.scrollTop = sh;
          recordProgrammaticScrollTop(el, el.scrollTop);
          const cache = getAskCache();
          if (cache) {
            cache.scrollTop = el.scrollTop;
          }
        }
      };

      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = 0;
        doScroll();
      });

      const settleDelays = force ? [120, 320, 600] : [120];
      for (const delay of settleDelays) {
        const timer = setTimeout(() => {
          if (!force && isUserInteractingRef.current) return;
          if (userScrolledAwayRef.current) return;
          doScroll();
        }, delay);
        scrollSettleTimersRef.current.push(timer);
      }
    },
    [chatScrollRef, effectiveProgrammaticScrollUntilRef, getAskCache, isUserInteractingRef, userScrolledAwayRef],
  );

  // Direct subscription to ActiveStreamingTurnStore: token chunks bypass top-level `turns` state,
  // so subscribe here and coalesce auto-follow to one rAF per frame on desktop (or ~40ms on mobile
  // to avoid per-frame forced synchronous layout reads during 120Hz streaming) while at bottom.
  useEffect(() => {
    if (!streamingTurnStore) return;
    const scheduleFollowRaf = () => {
      if (streamFollowRafRef.current) return;
      streamFollowRafRef.current = requestAnimationFrame(() => {
        streamFollowRafRef.current = 0;
        if (!streamingRef.current || isUserInteractingRef.current || userScrolledAwayRef.current) return;
        const el = chatScrollRef.current;
        if (!el) return;
        lastStreamFollowAtRef.current = Date.now();
        const sh = el.scrollHeight;
        const maxTop = sh - el.clientHeight;
        if (maxTop > 0 && (maxTop - el.scrollTop > 1 || sh > lastFollowedScrollHeightRef.current)) {
          lastFollowedScrollHeightRef.current = sh;
          markProgrammaticScroll(el, effectiveProgrammaticScrollUntilRef);
          el.scrollTop = sh;
          recordProgrammaticScrollTop(el, el.scrollTop);
          const cache = getAskCache();
          if (cache) {
            cache.scrollTop = el.scrollTop;
          }
        }
      });
    };

    const unsubscribe = streamingTurnStore.subscribe((turn) => {
      if (!turn) return;
      if (!streamingRef.current || isUserInteractingRef.current || userScrolledAwayRef.current) return;
      if (streamFollowRafRef.current || streamFollowTimerRef.current) return;
      if (isMobileStreamingViewport()) {
        const elapsed = Date.now() - lastStreamFollowAtRef.current;
        const remaining = MOBILE_STREAM_FLUSH_INTERVAL_MS - elapsed;
        if (remaining > 4) {
          streamFollowTimerRef.current = setTimeout(() => {
            streamFollowTimerRef.current = null;
            scheduleFollowRaf();
          }, remaining);
          return;
        }
      }
      scheduleFollowRaf();
    });
    return () => {
      unsubscribe();
      if (streamFollowRafRef.current) {
        cancelAnimationFrame(streamFollowRafRef.current);
        streamFollowRafRef.current = 0;
      }
      if (streamFollowTimerRef.current) {
        clearTimeout(streamFollowTimerRef.current);
        streamFollowTimerRef.current = null;
      }
    };
  }, [
    chatScrollRef,
    effectiveProgrammaticScrollUntilRef,
    getAskCache,
    isUserInteractingRef,
    streamingRef,
    streamingTurnStore,
    userScrolledAwayRef,
  ]);

  // Mobile background/foreground lifecycle bridge:
  // - On `memento_app_background`, immediately clear touch interaction state (iOS home-bar swipe drops touchend).
  // - On `memento_app_active`, always clear stuck touch state; skip forced jump-to-bottom for brief system overlays
  //   (Control Center, Notification Center, Face ID, screenshot: fromBackground === false && wasAwayMs < 2000).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMobileAppBackground = () => {
      clearStuckTouchInteraction();
    };
    const onMobileAppActive = (e: Event) => {
      clearStuckTouchInteraction();
      const { isTransientOverlay } = parseAppActiveEvent(e);
      if (isTransientOverlay) return;
      if (!window.location.pathname.startsWith("/ask")) return;
      pendingScrollToBottomRef.current = true;
      scrollConversationToBottom(true, true);
    };
    window.addEventListener(APP_BACKGROUND_EVENT, onMobileAppBackground);
    window.addEventListener(APP_ACTIVE_EVENT, onMobileAppActive);
    return () => {
      window.removeEventListener(APP_BACKGROUND_EVENT, onMobileAppBackground);
      window.removeEventListener(APP_ACTIVE_EVENT, onMobileAppActive);
    };
  }, [clearStuckTouchInteraction, pendingScrollToBottomRef, scrollConversationToBottom]);

  useEffect(() => {
    return () => {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      if (streamFollowRafRef.current) cancelAnimationFrame(streamFollowRafRef.current);
      if (streamFollowTimerRef.current) clearTimeout(streamFollowTimerRef.current);
      if (touchInteractionTimeoutRef.current) clearTimeout(touchInteractionTimeoutRef.current);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    lastFollowedScrollHeightRef.current = 0;
  }, [activeConversationId]);

  useEffect(() => {
    if (pendingScrollToBottomRef.current) {
      pendingScrollToBottomRef.current = false;
      userScrolledAwayRef.current = false;
      isUserInteractingRef.current = false;
      scrollConversationToBottom(true, true);
      return;
    }

    if (isInitialScrollMountRef.current) {
      isInitialScrollMountRef.current = false;
      const targetScroll = getAskCache()?.scrollTop;
      if (typeof targetScroll === "number" && targetScroll > 0 && chatScrollRef.current) {
        markProgrammaticScroll(chatScrollRef.current, effectiveProgrammaticScrollUntilRef);
        chatScrollRef.current.scrollTop = targetScroll;
        requestAnimationFrame(() => {
          if (chatScrollRef.current) {
            markProgrammaticScroll(chatScrollRef.current, effectiveProgrammaticScrollUntilRef);
            chatScrollRef.current.scrollTop = targetScroll;
          }
        });
        return;
      }
      if (turns.length > 0) {
        scrollConversationToBottom(true);
        return;
      }
    }

    if (!streamingRef.current) return;
    if (isUserInteractingRef.current || userScrolledAwayRef.current) return;
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      requestAnimationFrame(() => {
        if (isUserInteractingRef.current || userScrolledAwayRef.current) return;
        if (streamingRef.current && chatScrollRef.current) {
          const el = chatScrollRef.current;
          const sh = el.scrollHeight;
          lastFollowedScrollHeightRef.current = sh;
          markProgrammaticScroll(el, effectiveProgrammaticScrollUntilRef);
          el.scrollTop = sh;
          recordProgrammaticScrollTop(el, el.scrollTop);
          const cache = getAskCache();
          if (cache) cache.scrollTop = el.scrollTop;
        }
      });
    }, 60);
  }, [
    turns,
    activeConversationId,
    chatScrollRef,
    effectiveProgrammaticScrollUntilRef,
    getAskCache,
    isUserInteractingRef,
    pendingScrollToBottomRef,
    scrollConversationToBottom,
    streamingRef,
    userScrolledAwayRef,
  ]);

  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      isUserInteractingRef.current = true;
      if (touchInteractionTimeoutRef.current) {
        clearTimeout(touchInteractionTimeoutRef.current);
        touchInteractionTimeoutRef.current = null;
      }
      if (scrollSettleTimersRef.current.length > 0) {
        scrollSettleTimersRef.current.forEach(clearTimeout);
        scrollSettleTimersRef.current = [];
      }
      touchStartY.current = e.touches[0]!.clientY;
    },
    [isUserInteractingRef],
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      if (touchStartY.current !== null && e.changedTouches && e.changedTouches[0]) {
        const deltaY = e.changedTouches[0].clientY - touchStartY.current;
        if (deltaY > 45) {
          const active = document.activeElement;
          if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
            (active as HTMLElement).blur();
          }
        }
      }
      touchStartY.current = null;
      if (touchInteractionTimeoutRef.current) {
        clearTimeout(touchInteractionTimeoutRef.current);
      }
      touchInteractionTimeoutRef.current = setTimeout(() => {
        isUserInteractingRef.current = false;
      }, 300);
    },
    [isUserInteractingRef],
  );

  const handleTouchCancel = useCallback(() => {
    touchStartY.current = null;
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
    }
    touchInteractionTimeoutRef.current = setTimeout(() => {
      isUserInteractingRef.current = false;
    }, 300);
  }, [isUserInteractingRef]);

  const handleWheel = useCallback(() => {
    isUserInteractingRef.current = true;
    if (scrollSettleTimersRef.current.length > 0) {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      scrollSettleTimersRef.current = [];
    }
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
    }
    touchInteractionTimeoutRef.current = setTimeout(() => {
      isUserInteractingRef.current = false;
    }, 300);
  }, [isUserInteractingRef]);

  return {
    scrollConversationToBottom,
    handleTouchStart,
    handleTouchEnd,
    handleTouchCancel,
    handleWheel,
  };
}
