import { useEffect, useRef } from "react";
import { Alert, AppState, Linking } from "react-native";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";

import { fetchWithTimeout } from "./api";
import { buildDeepLinkActionConfirmPrompt, type DeepLinkAction, subscribeDeepLinkTarget } from "./deeplink";
import { logMobileDiagIfUnexpected } from "./diag-log";
import { markAsNotified, triggerLocalNotification } from "./notifications";
import {
  advanceFeedCursor,
  extractNotificationTargetUrl,
  resolveNotifyFeedPollIntervalMs,
  type ServerFeedItem,
} from "./webview-bridge";

/**
 * Prompts the user to confirm a destructive deep-link cancel action (e.g. from Dynamic Island)
 * before sending the cancel POST request and notifying the active WebView task controller.
 */
export function promptAndExecuteDeepLinkCancel(
  actionData: DeepLinkAction,
  opts: {
    getToken: () => string | null;
    getApiBase: () => string;
    injectJavaScript: (script: string) => void;
  },
): void {
  const convId = actionData.conversationId;
  if (!convId || !opts.getToken()) return;
  const prompt = buildDeepLinkActionConfirmPrompt(actionData);
  const executeCancel = () => {
    const activeTok = opts.getToken();
    if (!activeTok) return;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    void fetchWithTimeout(
      `${opts.getApiBase()}/api/ask/conversations/${encodeURIComponent(convId)}/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${activeTok}` },
      },
      8_000,
    ).catch(() => undefined);
    opts.injectJavaScript(`
      try {
        if (typeof window.__memento_stop_task === 'function') {
          window.__memento_stop_task(${JSON.stringify(convId)});
        }
      } catch(e) { void e; }
      true;
    `);
  };
  Alert.alert(prompt.title, prompt.message, [
    { text: prompt.cancelText, style: "cancel" },
    { text: prompt.confirmText, style: "destructive", onPress: executeCancel },
  ]);
}

/**
 * Subscribes once to all native deep-link & notification-tap entry points
 * (+native-intent bridge, Linking initial/runtime URL, and expo-notifications tap responses).
 */
export function useDeepLinkSubscriptions(handleUrlRef: { current: (rawTarget?: string | null) => void }): void {
  useEffect(() => {
    const unsubDeepLink = subscribeDeepLinkTarget((targetPath) => {
      handleUrlRef.current(targetPath);
    });

    void Linking.getInitialURL().then((initialUrl) => {
      if (initialUrl) handleUrlRef.current(initialUrl);
    });

    const linkSub = Linking.addEventListener("url", (event) => {
      if (event?.url) handleUrlRef.current(event.url);
    });

    void Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response) {
        const c = response.notification.request.content;
        markAsNotified(c.title, c.body, response.notification.request.identifier);
        handleUrlRef.current(extractNotificationTargetUrl(c));
      }
    });

    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      if (response) {
        const c = response.notification.request.content;
        markAsNotified(c.title, c.body, response.notification.request.identifier);
        handleUrlRef.current(extractNotificationTargetUrl(c));
      }
    });

    return () => {
      unsubDeepLink();
      linkSub.remove();
      sub.remove();
    };
  }, [handleUrlRef]);
}

export interface NotifyFeedPollerControls {
  fetchFeedRef: { current: (suppressPopup?: boolean, apiBaseOverride?: string) => Promise<void> };
  scheduleNextRef: { current: () => void };
  stopTimerRef: { current: () => void };
}

/**
 * Manages server-cursor `/api/notify/feed` polling while the app is foregrounded, widening to 300s
 * whenever WebView SSE is confirmed healthy and falling back to 15s when SSE disconnects or errors.
 */
export function useNotifyFeedPoller(opts: {
  ready: boolean;
  hasToken: boolean;
  activeApiBase: string;
  tokenRef: { current: string | null };
  initialLoadedRef: { current: boolean };
  webViewErroredRef: { current: boolean };
  webSseHealthyRef: { current: boolean };
  rescheduleFeedPollRef: { current: (() => void) | null };
}): NotifyFeedPollerControls {
  const {
    ready,
    hasToken,
    activeApiBase,
    tokenRef,
    initialLoadedRef,
    webViewErroredRef,
    webSseHealthyRef,
    rescheduleFeedPollRef,
  } = opts;

  const fetchFeedRef = useRef<(suppressPopup?: boolean, apiBaseOverride?: string) => Promise<void>>(async () => {});
  const scheduleNextRef = useRef<() => void>(() => {});
  const stopTimerRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!ready || !hasToken) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let serverCursor: string | null = null;
    let cursorInitialized = false;

    const stopTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const fetchFeed = async (suppressPopup = false, apiBaseOverride?: string) => {
      const activeToken = tokenRef.current;
      if (!activeToken) return;
      const targetBase = (apiBaseOverride || activeApiBase).replace(/\/+$/, "");
      try {
        const query = serverCursor ? `?since=${encodeURIComponent(serverCursor)}` : "";
        const res = await fetchWithTimeout(
          `${targetBase}/api/notify/feed${query}`,
          { headers: { Authorization: `Bearer ${activeToken}` } },
          8_000,
        );
        if (!res.ok || cancelled) return;
        const items = (await res.json()) as ServerFeedItem[];
        if (!Array.isArray(items)) return;

        serverCursor = advanceFeedCursor(serverCursor, items);
        const silent = suppressPopup || !cursorInitialized;
        cursorInitialized = true;

        for (const item of items) {
          if (silent) {
            markAsNotified(item.title, item.body, item.id);
            continue;
          }
          await triggerLocalNotification(item.title, item.body, { url: item.url }, item.id);
        }
      } catch (err) {
        logMobileDiagIfUnexpected("notify.feed_poll", err);
      }
    };

    const scheduleNext = () => {
      stopTimer();
      if (cancelled) return;
      const intervalMs = resolveNotifyFeedPollIntervalMs({
        appState: AppState.currentState ?? "unknown",
        webViewLoaded: initialLoadedRef.current,
        webViewErrored: webViewErroredRef.current,
        webSseHealthy: webSseHealthyRef.current,
      });
      if (intervalMs == null) return;
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) return;
        if (AppState.currentState === "active") {
          void fetchFeed(false).finally(() => {
            if (!cancelled) scheduleNext();
          });
        }
      }, intervalMs);
    };

    fetchFeedRef.current = fetchFeed;
    scheduleNextRef.current = scheduleNext;
    stopTimerRef.current = stopTimer;
    rescheduleFeedPollRef.current = scheduleNext;

    if (AppState.currentState === "active") {
      void fetchFeed(true);
      scheduleNext();
    }

    return () => {
      cancelled = true;
      rescheduleFeedPollRef.current = null;
      fetchFeedRef.current = async () => {};
      scheduleNextRef.current = () => {};
      stopTimerRef.current = () => {};
      stopTimer();
    };
  }, [
    ready,
    hasToken,
    activeApiBase,
    tokenRef,
    initialLoadedRef,
    webViewErroredRef,
    webSseHealthyRef,
    rescheduleFeedPollRef,
  ]);

  return { fetchFeedRef, scheduleNextRef, stopTimerRef };
}
