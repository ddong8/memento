import { useEffect, type MutableRefObject } from "react";
import type { CachedAskState } from "@/lib/ask/cache";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import { resolveSafeInternalUrl } from "@/lib/navigation-security";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseAskNavigationParams {
  streamingRef: MutableRefObject<boolean>;
  abortRef: MutableRefObject<AbortController | null>;
  activeConversationIdRef: MutableRefObject<string | null>;
  lastRestoredIdRef: MutableRefObject<string | null>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  startNewChatRef?: MutableRefObject<() => void>;
  startNewChat?: () => void;
  getAskCache: () => CachedAskState | null;
  loadConversation: (
    id: string,
    options?: { limit?: number; preserveScroll?: boolean; force?: boolean },
  ) => Promise<void> | void;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
}

/** Strips `?new=1` from the active `/ask` URL via replaceState without touching dormant keep-alive routes. */
export function stripAskNewQueryParam(): boolean {
  if (typeof window === "undefined" || !window.location.pathname.startsWith("/ask")) return false;
  try {
    const parsed = new URL(window.location.href);
    if (parsed.searchParams.get("new") !== "1") return false;
    parsed.searchParams.delete("new");
    const nextSearch = parsed.searchParams.toString();
    const cleanUrl = `${parsed.pathname}${nextSearch ? `?${nextSearch}` : ""}${parsed.hash}`;
    window.history.replaceState(null, "", cleanUrl);
    return true;
  } catch (err) {
    logWebDiagIfUnexpected("useAskNavigation:stripAskNewQueryParam", err);
    return false;
  }
}

/**
 * Registers global zero-latency chat navigation hooks (`memento_switch_chat`,
 * `memento:new-chat`, `window.__memento_open_chat`, `window.__memento_navigate`) so notifications,
 * CommandPalette, Dynamic Island taps, and the active runs dock jump straight into the open
 * conversation without tearing down an active stream.
 */
export function useAskNavigation({
  streamingRef,
  abortRef,
  activeConversationIdRef,
  lastRestoredIdRef,
  pendingScrollToBottomRef,
  startNewChatRef,
  startNewChat,
  getAskCache,
  loadConversation,
  scrollConversationToBottom,
}: UseAskNavigationParams) {
  useEffect(() => {
    const invokeStartNewChat = () => {
      const fn = startNewChat ?? startNewChatRef?.current;
      fn?.();
    };
    // The conversation asked for is the one open here (back from the Dynamic Island, a notification,
    // the runs dock): a stream following its run stays, and the watchdog reconnects it only if it went
    // quiet. Reloading it tore the stream down and replayed the whole run.
    const showOpenConversation = (id: string, reload: boolean, toBottom: boolean) => {
      const following = streamingRef.current && Boolean(abortRef.current && !abortRef.current.signal.aborted);
      if (following) {
        window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true, scrollToBottom: toBottom } }));
      } else if (reload || streamingRef.current || getAskCache()?.streaming) {
        void loadConversation(id, { force: true, preserveScroll: !toBottom });
        return;
      } else {
        // Already open and idle: still force-sync with the server in case a run started or finished meanwhile.
        window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true, scrollToBottom: toBottom } }));
      }
      if (toBottom) {
        pendingScrollToBottomRef.current = true;
        scrollConversationToBottom(true, true);
      }
    };

    const handleSwitchChat = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const targetId = detail?.id;
      if (!targetId) return;

      // 0ms Zero-Latency Return: If we are already on this conversation (e.g. returning from Dynamic Island or Live Activity)
      if (activeConversationIdRef.current === targetId) {
        if (!window.location.pathname.startsWith("/ask")) {
          const pushFn = window.__memento_client_push;
          if (typeof pushFn === "function") {
            pushFn(`/ask?id=${encodeURIComponent(targetId)}`);
          }
        }
        showOpenConversation(
          targetId,
          Boolean(detail?.forceReload),
          detail?.scrollToBottom !== false && !detail?.preserveScroll,
        );
        return;
      }

      lastRestoredIdRef.current = null;
      void loadConversation(targetId, {
        force: detail?.forceReload ?? false,
        preserveScroll: detail?.scrollToBottom === false,
      });
    };
    window.addEventListener("memento_switch_chat", handleSwitchChat);

    const handleNewChat = () => {
      invokeStartNewChat();
    };
    window.addEventListener("memento:new-chat", handleNewChat);

    if (stripAskNewQueryParam()) {
      invokeStartNewChat();
    }

    const prevOpenChat = window.__memento_open_chat;
    const prevNavigate = window.__memento_navigate;

    const askOpenChat = (id: string, options?: { force?: boolean }) => {
      if (!id) return;
      setLastAskConversationId(id);
      // 0ms Zero-Latency: If already active
      if (activeConversationIdRef.current === id) {
        if (!window.location.pathname.startsWith("/ask")) {
          const pushFn = window.__memento_client_push;
          if (typeof pushFn === "function") {
            pushFn(`/ask?id=${encodeURIComponent(id)}&scroll=bottom`);
          }
        }
        showOpenConversation(id, Boolean(options?.force), true);
        return;
      }
      lastRestoredIdRef.current = null;
      if (!window.location.pathname.startsWith("/ask")) {
        const pushFn = window.__memento_client_push;
        if (typeof pushFn === "function") {
          pushFn(`/ask?id=${encodeURIComponent(id)}&scroll=bottom`);
        }
      } else {
        window.history.pushState(null, "", `/ask?id=${encodeURIComponent(id)}`);
      }
      void loadConversation(id, { force: Boolean(options?.force), preserveScroll: false });
    };
    window.__memento_open_chat = askOpenChat;

    const askNavigate = (url: string) => {
      const safePath = resolveSafeInternalUrl(url, window.location.origin);
      if (!safePath) return;
      if (safePath === "/ask" || safePath.startsWith("/ask/") || safePath.startsWith("/ask?")) {
        try {
          const parsed = new URL(safePath, window.location.origin);
          if (parsed.searchParams.get("new") === "1") {
            parsed.searchParams.delete("new");
            const nextSearch = parsed.searchParams.toString();
            const cleanUrl = `${parsed.pathname}${nextSearch ? `?${nextSearch}` : ""}${parsed.hash}`;
            if (!window.location.pathname.startsWith("/ask")) {
              const pushFn = window.__memento_client_push;
              if (typeof pushFn === "function") {
                pushFn(cleanUrl);
              } else {
                window.location.href = safePath;
                return;
              }
            } else {
              window.history.replaceState(null, "", cleanUrl);
            }
            invokeStartNewChat();
            return;
          }
          const id = parsed.searchParams.get("id");
          if (id) {
            setLastAskConversationId(id);
            // 0ms Zero-Latency: If already on this conversation (e.g. tapping Dynamic Island)
            if (activeConversationIdRef.current === id) {
              if (!window.location.pathname.startsWith("/ask")) {
                const pushFn = window.__memento_client_push;
                if (typeof pushFn === "function") {
                  pushFn(
                    `/ask?id=${encodeURIComponent(id)}${parsed.searchParams.get("scroll") === "bottom" ? "&scroll=bottom" : ""}`,
                  );
                }
              }
              showOpenConversation(id, false, parsed.searchParams.get("scroll") !== "preserve");
              return;
            }
            lastRestoredIdRef.current = null;
            if (!window.location.pathname.startsWith("/ask")) {
              const pushFn = window.__memento_client_push;
              if (typeof pushFn === "function") {
                pushFn(`/ask?id=${encodeURIComponent(id)}&scroll=bottom`);
              } else {
                window.location.href = safePath;
                return;
              }
            } else {
              window.history.pushState(null, "", `/ask?id=${encodeURIComponent(id)}`);
            }
            void loadConversation(id, { force: false, preserveScroll: false });
            return;
          }
        } catch (err) { logWebDiagIfUnexpected("useAskNavigation:askNavigate", err); }
      }
      const pushFn = window.__memento_client_push;
      if (typeof pushFn === "function") {
        pushFn(safePath);
        return;
      }
      window.location.href = safePath;
    };
    window.__memento_navigate = askNavigate;

    return () => {
      window.removeEventListener("memento_switch_chat", handleSwitchChat);
      window.removeEventListener("memento:new-chat", handleNewChat);
      if (window.__memento_open_chat === askOpenChat) {
        if (prevOpenChat) window.__memento_open_chat = prevOpenChat;
        else delete window.__memento_open_chat;
      }
      if (window.__memento_navigate === askNavigate) {
        if (prevNavigate) window.__memento_navigate = prevNavigate;
        else delete window.__memento_navigate;
      }
    };
  }, [
    abortRef,
    activeConversationIdRef,
    getAskCache,
    lastRestoredIdRef,
    loadConversation,
    pendingScrollToBottomRef,
    scrollConversationToBottom,
    startNewChat,
    startNewChatRef,
    streamingRef,
  ]);
}
