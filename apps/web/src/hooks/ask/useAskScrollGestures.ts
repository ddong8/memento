import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { CachedAskState } from "@/lib/ask/cache";
import type { Turn } from "@/lib/ask/turns";

export interface UseAskScrollGesturesParams {
  chatScrollRef: MutableRefObject<HTMLDivElement | null>;
  userScrolledAwayRef: MutableRefObject<boolean>;
  isUserInteractingRef: MutableRefObject<boolean>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  streamingRef: MutableRefObject<boolean>;
  turns: Turn[];
  activeConversationId: string | null;
  getAskCache: () => CachedAskState | null;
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
}: UseAskScrollGesturesParams) {
  const scrollSettleTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const touchInteractionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number>(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isInitialScrollMountRef = useRef<boolean>(true);
  const touchStartY = useRef<number | null>(null);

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
        const maxTop = el.scrollHeight - el.clientHeight;
        if (maxTop > 0 && maxTop - el.scrollTop > 1) {
          el.scrollTop = el.scrollHeight;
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
    [chatScrollRef, getAskCache, isUserInteractingRef, userScrolledAwayRef],
  );

  // Mobile foreground resume (from Dynamic Island, Lock Screen, or another app):
  // Clear any stuck touch interaction (iOS home-bar swipe can drop touchend) and jump to the latest answer.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMobileAppActive = () => {
      isUserInteractingRef.current = false;
      if (touchInteractionTimeoutRef.current) {
        clearTimeout(touchInteractionTimeoutRef.current);
        touchInteractionTimeoutRef.current = null;
      }
      if (!window.location.pathname.startsWith("/ask")) return;
      pendingScrollToBottomRef.current = true;
      scrollConversationToBottom(true, true);
    };
    window.addEventListener("memento_app_active", onMobileAppActive);
    return () => {
      window.removeEventListener("memento_app_active", onMobileAppActive);
    };
  }, [isUserInteractingRef, pendingScrollToBottomRef, scrollConversationToBottom]);

  useEffect(() => {
    return () => {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      if (touchInteractionTimeoutRef.current) clearTimeout(touchInteractionTimeoutRef.current);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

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
        chatScrollRef.current.scrollTop = targetScroll;
        requestAnimationFrame(() => {
          if (chatScrollRef.current) chatScrollRef.current.scrollTop = targetScroll;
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
          el.scrollTop = el.scrollHeight;
        }
      });
    }, 60);
  }, [
    turns,
    activeConversationId,
    chatScrollRef,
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
