import Constants from "expo-constants";
import { Redirect, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  BackHandler,
  Dimensions,
  Easing,
  Keyboard,
  type KeyboardEvent,
  type LayoutChangeEvent,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Settings,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Haptics from "expo-haptics";
import * as Notifications from "expo-notifications";
import { BlurTargetView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent, type WebViewNavigation, type WebViewProps } from "react-native-webview";

import { GlassSurface } from "../components/GlassSurface";
import { Icon, type IconName } from "../components/Icon";
import { Button, MementoMark } from "../components/ui";
import { fetchWithTimeout } from "../lib/api";
import { logMobileDiagIfUnexpected } from "../lib/diag-log";
import {
  buildDeepLinkActionConfirmPrompt,
  createDeepLinkDeduper,
  type DeepLinkAction,
  isPairingDeepLink,
  parseDeepLinkAction,
  requiresDeepLinkActionConfirmation,
  subscribeDeepLinkTarget,
} from "../lib/deeplink";
import { shareRemoteFileNatively } from "../lib/file-share";
import {
  buildEscapeKeyEventScript,
  buildWebViewAuthBootstrapScript,
  buildWebViewAuthClearScript,
  buildWebViewAuthSyncScript,
  INJECTED_CLIENT_HELPERS,
  tabBarInsetScript,
  type TabBarLayout,
} from "../lib/injected-client-helpers";
import { markAsNotified, triggerLocalNotification } from "../lib/notifications";
import {
  getCachedPersistedThemeSnapshot,
  loadLocalSnapshot,
  loadPersistedThemeSnapshot,
  saveLocalSnapshot,
  savePersistedThemeSnapshot,
  SNAPSHOT_CONVOS_KEY,
  useSession,
} from "../lib/session";
import { hideSplashOnce } from "../lib/splash";
import { routeModeLabel } from "../lib/standalone-route";
import { getTheme, useTheme } from "../lib/theme";
import {
  advanceFeedCursor,
  areThemeSnapshotsEqual,
  buildSinglePathNavigationScript,
  computeIosKeyboardHeight,
  computeTabBarBottom,
  computeTabBarInset,
  extractNotificationTargetUrl,
  FULL_TAB_BAR_HEIGHT,
  handleWebShellForegroundResume,
  isAllowedExternalUrl,
  isAllowedTopFrameBuiltInUrl,
  isTabBarHidden,
  isTrustedWebViewOrigin,
  matchTabForPath,
  MEMENTO_WEBVIEW_STATIC_PROPS,
  nextMonotonicLiveActivitySeq,
  normalizeThemeSnapshot,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
  probeOriginReachable,
  resolveNotifyFeedPollIntervalMs,
  resolveStatusBarSpacerBg,
  shouldIgnoreWebViewError,
  shouldTreatHttpErrorAsFatal,
  startOfflineRecoveryTimer,
  type MobileTabId,
  type OfflineSnapshotItem,
  type PersistedThemeSnapshot,
  type ServerFeedItem,
  type WebViewBridgeMessage,
} from "../lib/webview-bridge";

export { tabBarInsetScript, type TabBarLayout };

type TabId = MobileTabId;

const TABS: Array<{ id: TabId; label: string; icon: IconName; path: string }> = [
  { id: "ask", label: "AI 执事", icon: "message", path: "/ask" },
  { id: "memory", label: "认知大脑", icon: "brain", path: "/memory" },
  { id: "daily", label: "作息节律", icon: "clock", path: "/daily" },
  { id: "inbox", label: "工作待办", icon: "layers", path: "/inbox" },
  { id: "profile", label: "个人中心", icon: "user", path: "/profile" },
];

/** Full bar height: close to iOS 26's own floating tab bar, with 50pt touch targets inside. */
const FULL_TAB_HEIGHT = FULL_TAB_BAR_HEIGHT;
const FULL_TAB_RADIUS = FULL_TAB_HEIGHT / 2;
const TAB_ROW_PADDING_H = 5;
const TAB_ROW_GAP = 2;

function SplashHandoffView({
  bg,
  accent,
  labelColor,
  dark,
  absolute = false,
}: {
  bg: string;
  accent: string;
  labelColor: string;
  dark: boolean;
  absolute?: boolean;
}) {
  const enter = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(enter, {
      toValue: 1,
      duration: 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [enter]);
  const scale = enter.interpolate({ inputRange: [0, 1], outputRange: [0.95, 1] });
  const opacity = enter.interpolate({ inputRange: [0, 1], outputRange: [0.72, 1] });

  return (
    <View style={[absolute ? StyleSheet.absoluteFill : null, styles.centerScreen, { backgroundColor: bg }]}>
      <Animated.View style={{ alignItems: "center", gap: 18, opacity, transform: [{ scale }] }}>
        <View
          style={{
            borderRadius: 19,
            shadowColor: "#000000",
            shadowOffset: { width: 0, height: 8 },
            shadowOpacity: dark ? 0.42 : 0.14,
            shadowRadius: 18,
            elevation: 6,
          }}
        >
          <MementoMark size={84} />
        </View>
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={accent} />
          <Text style={[styles.loadingText, { color: labelColor }]}>正在连接…</Text>
        </View>
      </Animated.View>
    </View>
  );
}

type ShouldStartLoadRequest = Parameters<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>[0];

const USER_AGENT_SUFFIX = `MementoMobile/${Constants.expoConfig?.version ?? "0"}`;
/** Module-level monotonic sequence watermark so WebShell remounts never regress below Swift's lastHandledCmdSeq. */
let lastLiveActivitySeq = 0;

function sameOrigin(url: string, origin: string): boolean {
  return url.startsWith(origin) && /^(?:[/?#]|$)/.test(url.slice(origin.length));
}

function isLoginPage(url: string, origin: string): boolean {
  return sameOrigin(url, origin) && /^\/auth\/login(?:[/?#]|$)/.test(url.slice(origin.length));
}

function tabBarLayoutKey(layout: TabBarLayout): string {
  return `${layout.inset}:${layout.compact ? 1 : 0}:${layout.side}:${layout.bottom}`;
}

export default function WebShell() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const {
    ready,
    server,
    apiBase,
    customApiBase,
    routeMode,
    standaloneProfile,
    token,
    refreshToken,
    tokenUpdatedAt,
    signOut,
    expireAuthSession,
    switchServer,
    reprobeRoute,
    subscribeForegroundResume,
    subscribeAppBackground,
  } = useSession();
  const web = useRef<WebView<object>>(null);
  const blurTargetRef = useRef<ComponentRef<typeof View> | null>(null);
  const canGoBack = useRef(false);
  const pendingUrlRef = useRef<string | null>(null);
  const pendingActionRef = useRef<DeepLinkAction | null>(null);
  const deepLinkDeduperRef = useRef(createDeepLinkDeduper());
  const liveActivitySeqRef = useRef(lastLiveActivitySeq);
  const liveActivityQueueRef = useRef<Array<Record<string, unknown>>>([]);
  const initialLoadedRef = useRef(false);
  const webViewErroredRef = useRef(false);
  const loadHadErrorRef = useRef(false);
  const mainFrameLoadingRef = useRef(false);
  const mainNavigationUrlRef = useRef<string | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webSseHealthyRef = useRef(false);
  const lastNativeSseHealthyRef = useRef<boolean | null>(null);
  const pendingProcessRecoveryRef = useRef(false);
  const recoveringWebViewRef = useRef(false);
  const recoveryAttempts = useRef(0);
  const rescheduleFeedPollRef = useRef<(() => void) | null>(null);
  const reconnectWebViewRef = useRef<(opts?: { force?: boolean }) => void>(() => {});

  const syncWebSseHealthToNative = useCallback((healthy: boolean) => {
    if (Platform.OS !== "ios") return;
    if (lastNativeSseHealthyRef.current === healthy) return;
    lastNativeSseHealthyRef.current = healthy;
    try {
      Settings.set({ memento_web_sse_healthy: healthy });
    } catch (err) {
      logMobileDiagIfUnexpected("webview.native_sse_health_sync", err);
    }
  }, []);
  const initialThemeSnapshot = getCachedPersistedThemeSnapshot();
  const [page, setPage] = useState<PersistedThemeSnapshot | null>(() => initialThemeSnapshot ?? null);
  const [themeHydrated, setThemeHydrated] = useState<boolean>(() => initialThemeSnapshot !== undefined);
  const [overlayState, setOverlayState] = useState<{ active: boolean; bg?: string; dark?: boolean } | null>(null);
  const overlayActiveRef = useRef(false);
  overlayActiveRef.current = Boolean(overlayState?.active);
  const [glassEnabled, setGlassEnabled] = useState<boolean>(() =>
    typeof initialThemeSnapshot?.glass === "boolean" ? initialThemeSnapshot.glass : true,
  );
  const glassEnabledRef = useRef(glassEnabled);
  glassEnabledRef.current = glassEnabled;
  const liveThemeReceivedRef = useRef(false);
  const lastPersistedThemeRef = useRef<PersistedThemeSnapshot | null>(initialThemeSnapshot ?? null);
  const [activeTab, setActiveTab] = useState<TabId | null>("ask");
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [iosKeyboardHeight, setIosKeyboardHeight] = useState(0);
  const lastKeyboardHeightRef = useRef(0);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [webViewErrored, setWebViewErrored] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [offlineSnapshot, setOfflineSnapshot] = useState<OfflineSnapshotItem[] | null>(null);
  const bootstrappedSnapshotRef = useRef<{
    origin: string;
    token: string | null;
    refreshToken: string | null;
    customApiBase: string | null;
    tabBarKey: string;
  } | null>(null);
  const prevCustomApiBaseRef = useRef<string | null | undefined>(undefined);
  const lastInjectedAuthRef = useRef<{ token: string | null; refreshToken: string | null } | null>(null);
  const lastInjectedTabBarKeyRef = useRef<string | null>(null);

  // Hydrate the last received Web theme snapshot via the shared singleton Promise before the first WebView paint
  // so manual light/dark overrides or custom skins never flash the wrong OS palette on cold start.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const cached = await loadPersistedThemeSnapshot();
        if (cancelled || liveThemeReceivedRef.current || !cached) return;
        lastPersistedThemeRef.current = cached;
        setPage((prev) => (areThemeSnapshotsEqual(prev, cached) ? prev : cached));
        if (typeof cached.glass === "boolean") {
          setGlassEnabled(cached.glass);
        }
      } finally {
        if (!cancelled) setThemeHydrated(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearReconnectTimer();
      syncWebSseHealthToNative(false);
    };
  }, [clearReconnectTimer, syncWebSseHealthToNative]);

  useEffect(() => {
    if (!token) {
      setOfflineSnapshot(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const cached = await loadLocalSnapshot<Array<{ id: string; title: string; time?: string }>>(SNAPSHOT_CONVOS_KEY);
      if (!cancelled && cached && Array.isArray(cached) && cached.length > 0) {
        setOfflineSnapshot(cached);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    // Apply final keyboard height in a single layout update instead of JS-driven per-frame
    // margin animation, preventing 15+ WKWebView reflows per keyboard open/close.
    const applyIosKeyboardHeight = (nextHeight: number) => {
      if (Platform.OS !== "ios") return;
      const clamped = Math.max(0, nextHeight);
      if (clamped === lastKeyboardHeightRef.current) return;
      lastKeyboardHeightRef.current = clamped;
      setIosKeyboardHeight(clamped);
    };

    const showEvt = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvt = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const showSub = Keyboard.addListener(showEvt, (e: KeyboardEvent) => {
      const nextHeight =
        Platform.OS === "ios"
          ? computeIosKeyboardHeight(e.endCoordinates, Dimensions.get("window").height)
          : Math.max(0, Math.round(e.endCoordinates.height));
      setKeyboardVisible(nextHeight > 0);
      applyIosKeyboardHeight(nextHeight);
    });
    const frameSub =
      Platform.OS === "ios"
        ? Keyboard.addListener("keyboardWillChangeFrame", (e: KeyboardEvent) => {
            const nextHeight = computeIosKeyboardHeight(e.endCoordinates, Dimensions.get("window").height);
            setKeyboardVisible(nextHeight > 0);
            applyIosKeyboardHeight(nextHeight);
          })
        : null;
    const hideSub = Keyboard.addListener(hideEvt, () => {
      setKeyboardVisible(false);
      applyIosKeyboardHeight(0);
    });
    return () => {
      showSub.remove();
      frameSub?.remove();
      hideSub.remove();
    };
  }, []);

  const origin = useMemo(() => server.match(/^https?:\/\/[^/]+/i)?.[0] ?? server, [server]);
  const originRef = useRef(origin);
  originRef.current = origin;
  const activeApiBase = useMemo(() => (apiBase || origin).replace(/\/+$/, ""), [apiBase, origin]);
  const activeApiBaseRef = useRef(activeApiBase);
  activeApiBaseRef.current = activeApiBase;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;
  const refreshTokenRef = useRef<string | null>(refreshToken);
  refreshTokenRef.current = refreshToken;
  const tokenUpdatedAtRef = useRef<number>(tokenUpdatedAt);
  tokenUpdatedAtRef.current = tokenUpdatedAt;
  const customApiBaseRef = useRef<string | null>(customApiBase);
  customApiBaseRef.current = customApiBase;
  const hasToken = Boolean(token);
  // Load /ask directly and seed `dr_token` + `memento_custom_server` via `injectedJavaScriptBeforeContentLoaded`
  // so cold start eliminates the redundant `/auth/handoff` Next.js page load and redirect.
  // Keep `customApiBase` and in-place refreshed `token` values out of WebView remount dependencies so
  // channel updates and 24h foreground token refreshes never destroy an active chat or draft.
  const start = useMemo(() => {
    if (!hasToken) return null;
    return `${origin}/ask`;
  }, [origin, hasToken]);

  // Dismiss native splash as soon as auth resolves to signed-out (redirecting to /login).
  useEffect(() => {
    if (ready && (!token || !start)) {
      hideSplashOnce();
    }
  }, [ready, token, start]);

  // Reset loaded, error, and overlay state whenever the WebView truly remounts for a different origin
  // (preserve hydrated/last-known `page` theme until the new origin posts its live theme to avoid flashes).
  useEffect(() => {
    initialLoadedRef.current = false;
    webViewErroredRef.current = false;
    loadHadErrorRef.current = false;
    mainFrameLoadingRef.current = false;
    mainNavigationUrlRef.current = `${origin}/ask`;
    webSseHealthyRef.current = false;
    recoveryAttempts.current = 0;
    syncWebSseHealthToNative(false);
    clearReconnectTimer();
    setInitialLoaded(false);
    setWebViewErrored(false);
    setReconnecting(false);
    setOverlayState(null);
  }, [origin, clearReconnectTimer, syncWebSseHealthToNative]);

  // Smoothly propagate real customApiBase changes into an already-mounted WebView without tearing down
  // freshly connected cold-start SSE streams or wiping API caches when the seeded value has not changed.
  useEffect(() => {
    if (!initialLoaded || !web.current) return;
    if (prevCustomApiBaseRef.current === customApiBase) return;
    prevCustomApiBaseRef.current = customApiBase;
    web.current.injectJavaScript(
      buildWebViewAuthSyncScript({
        origin: originRef.current,
        customApiBase,
        syncCustomApiBase: true,
        updatedAt: Date.now(),
      }),
    );
  }, [initialLoaded, customApiBase]);

  // Smoothly propagate refreshed JWT & refresh_token into an already-mounted WebView without reloading the page or losing drafts
  useEffect(() => {
    if (!initialLoaded || !token || !web.current) return;
    if (
      lastInjectedAuthRef.current?.token === token &&
      lastInjectedAuthRef.current?.refreshToken === refreshToken
    ) {
      return;
    }
    lastInjectedAuthRef.current = { token, refreshToken };
    web.current.injectJavaScript(
      buildWebViewAuthSyncScript({
        origin: originRef.current,
        token,
        refreshToken,
        syncToken: true,
        updatedAt: tokenUpdatedAtRef.current || Date.now(),
      }),
    );
  }, [initialLoaded, token, refreshToken]);

  const recoverWebViewProcess = useCallback(() => {
    initialLoadedRef.current = false;
    webViewErroredRef.current = true;
    webSseHealthyRef.current = false;
    syncWebSseHealthToNative(false);
    rescheduleFeedPollRef.current?.();
    setInitialLoaded(false);
    setWebViewErrored(true);
    setOverlayState(null);
    // Defer process recovery if the OS killed WebView while app is backgrounded; resume immediately on foreground.
    if (AppState.currentState !== "active") {
      pendingProcessRecoveryRef.current = true;
      return;
    }
    if (recoveringWebViewRef.current) return;
    recoveringWebViewRef.current = true;
    pendingProcessRecoveryRef.current = false;
    const beforeOrigin = originRef.current;
    void (async () => {
      try {
        const resolved = standaloneProfile ? await reprobeRoute() : null;
        // If reprobing moved us onto a different reachable origin (e.g. dead LAN -> HTTPS relay),
        // React's `key={origin}` remounts WebView directly on the new live origin—do not reload the dead one.
        const nextOrigin = resolved?.webOrigin
          ? (resolved.webOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? resolved.webOrigin)
          : beforeOrigin;
        if (nextOrigin === beforeOrigin) {
          const seeded = bootstrappedSnapshotRef.current;
          prevCustomApiBaseRef.current = seeded ? seeded.customApiBase : undefined;
          lastInjectedAuthRef.current = seeded
            ? { token: seeded.token, refreshToken: seeded.refreshToken }
            : null;
          lastInjectedTabBarKeyRef.current = seeded ? seeded.tabBarKey : null;
          if (tokenRef.current) {
            web.current?.injectJavaScript(
              buildWebViewAuthSyncScript({
                origin: beforeOrigin,
                token: tokenRef.current,
                refreshToken: refreshTokenRef.current,
                customApiBase: customApiBaseRef.current,
                syncToken: true,
                syncCustomApiBase: true,
                updatedAt: tokenUpdatedAtRef.current || Date.now(),
              }),
            );
          }
          web.current?.reload();
        }
      } finally {
        recoveringWebViewRef.current = false;
      }
    })();
  }, [standaloneProfile, reprobeRoute, syncWebSseHealthToNative]);
  const recoverWebViewProcessRef = useRef(recoverWebViewProcess);
  recoverWebViewProcessRef.current = recoverWebViewProcess;

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (overlayActiveRef.current && web.current) {
        web.current.injectJavaScript(buildEscapeKeyEventScript());
        return true;
      }
      if (!canGoBack.current) return false;
      web.current?.goBack();
      return true;
    });
    return () => sub.remove();
  }, []);

  const promptDeepLinkCancel = useCallback((actionData: DeepLinkAction) => {
    const convId = actionData.conversationId;
    if (!convId || !tokenRef.current) return;
    const prompt = buildDeepLinkActionConfirmPrompt(actionData);
    const executeCancel = () => {
      const activeTok = tokenRef.current;
      if (!activeTok) return;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      void fetchWithTimeout(
        `${activeApiBaseRef.current}/api/ask/conversations/${encodeURIComponent(convId)}/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${activeTok}` },
        },
        8_000,
      ).catch(() => undefined);
      web.current?.injectJavaScript(`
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
  }, []);

  // Execute any buffered cold-start deep-link action as soon as SecureStore finishes hydrating `ready && token`
  useEffect(() => {
    if (!ready || !token || !pendingActionRef.current) return;
    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    promptDeepLinkCancel(pending);
  }, [ready, token, promptDeepLinkCancel]);

  const handleUrl = useCallback(
    (rawTarget?: string | null) => {
      if (isPairingDeepLink(rawTarget)) return;
      if (deepLinkDeduperRef.current.isDuplicate(rawTarget)) return;
      const actionData = parseDeepLinkAction(rawTarget);
      if (actionData?.action === "cancel" && actionData.conversationId && requiresDeepLinkActionConfirmation(actionData)) {
        if (!readyRef.current || !tokenRef.current) {
          pendingActionRef.current = actionData;
        } else {
          promptDeepLinkCancel(actionData);
        }
      }

      const nav = parseDeepLinkNavigation(rawTarget, origin);
      if (!nav) return;
      const matched = matchTabForPath(nav.pathname);
      if (matched) setActiveTab(matched);

      if (web.current && initialLoaded) {
        // Single-path navigation: avoid competing injectJavaScript + postMessage navigations.
        web.current.injectJavaScript(buildSinglePathNavigationScript(nav.fullUrl));
      } else {
        pendingUrlRef.current = nav.fullUrl;
      }
    },
    [origin, initialLoaded, promptDeepLinkCancel],
  );
  const handleUrlRef = useRef(handleUrl);
  handleUrlRef.current = handleUrl;

  // Open destination URL when a native push notification or Dynamic Island deep link is tapped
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
  }, []);

  const onNavigation = useCallback(
    (nav: WebViewNavigation) => {
      canGoBack.current = nav.canGoBack;
      if (nav.url && sameOrigin(nav.url, origin)) {
        mainNavigationUrlRef.current = nav.url;
      }
      // The page's token expired or signed out: clear ONLY auth token and preserve standalone pairing profile.
      if (isLoginPage(nav.url, origin)) void expireAuthSession();
    },
    [origin, expireAuthSession],
  );

  const onShouldStart = useCallback(
    (req: ShouldStartLoadRequest) => {
      if (req.isTopFrame === false) return true;
      const { url } = req;
      if (sameOrigin(url, origin)) {
        if (isLoginPage(url, origin)) {
          void expireAuthSession();
          return false;
        }
        return true;
      }
      if (isAllowedTopFrameBuiltInUrl(url, origin)) return true;
      if (isAllowedExternalUrl(url)) {
        void Linking.openURL(url).catch(() => undefined);
      }
      return false;
    },
    [origin, expireAuthSession],
  );

  const onOpenWindow = useCallback(
    (url: string) => {
      if (sameOrigin(url, origin)) {
        web.current?.injectJavaScript(`window.location.assign(${JSON.stringify(url)}); true;`);
      } else if (isAllowedExternalUrl(url)) {
        void Linking.openURL(url).catch(() => undefined);
      }
    },
    [origin],
  );

  // Real-time server notification synchronization & instant native popups
  // Uses server-issued `created_at` cursor exclusively, widens to 300s while foreground WebView SSE is confirmed healthy
  // (immediately resuming 15s fallback if SSE drops), and subscribes to SessionProvider's unified foreground resume pipeline.
  useEffect(() => {
    if (!ready || !hasToken) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let serverCursor: string | null = null;
    let cursorInitialized = false;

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
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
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

    rescheduleFeedPollRef.current = scheduleNext;

    if (AppState.currentState === "active") {
      void fetchFeed(true);
      scheduleNext();
    }

    const unsubResume = subscribeForegroundResume((event) => {
      if (cancelled) return;
      handleWebShellForegroundResume({
        pendingProcessRecovery: pendingProcessRecoveryRef.current,
        webViewErrored: webViewErroredRef.current,
        currentOrigin: originRef.current,
        nextRouteWebOrigin: event.route?.webOrigin,
        clearPendingProcessRecovery: () => {
          pendingProcessRecoveryRef.current = false;
        },
        recoverWebViewProcess: () => recoverWebViewProcessRef.current(),
        resetRecoveryAttempts: () => {
          recoveryAttempts.current = 0;
        },
        reconnect: () => reconnectWebViewRef.current({ force: true }),
      });
      if (
        event.token &&
        web.current &&
        initialLoadedRef.current &&
        (lastInjectedAuthRef.current?.token !== event.token ||
          lastInjectedAuthRef.current?.refreshToken !== refreshTokenRef.current)
      ) {
        lastInjectedAuthRef.current = { token: event.token, refreshToken: refreshTokenRef.current };
        web.current.injectJavaScript(
          buildWebViewAuthSyncScript({
            origin: originRef.current,
            token: event.token,
            refreshToken: refreshTokenRef.current,
            syncToken: true,
            updatedAt: tokenUpdatedAtRef.current || Date.now(),
          }),
        );
      }
      // Silently advance server cursor on resume so APNs notifications received while backgrounded aren't replayed.
      void fetchFeed(true, event.apiBase);
      scheduleNext();
      // Immediately wake any sleeping streams or background polling in WebView (all wake listeners subscribe to memento_app_active)
      web.current?.injectJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;");
      if (pendingUrlRef.current) {
        const u = pendingUrlRef.current;
        pendingUrlRef.current = null;
        handleUrlRef.current(u);
      }
    });

    const unsubBackground = subscribeAppBackground(() => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });

    return () => {
      cancelled = true;
      rescheduleFeedPollRef.current = null;
      if (timer) clearTimeout(timer);
      unsubResume();
      unsubBackground();
    };
  }, [ready, hasToken, activeApiBase, subscribeForegroundResume, subscribeAppBackground]);

  const onMessage = useCallback(
    (e: WebViewMessageEvent) => {
      try {
        const msg = JSON.parse(e.nativeEvent.data) as WebViewBridgeMessage;
        if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

        // Enforce strict same-origin / bundled-local-page verification for every sensitive bridge command.
        if (PRIVILEGED_BRIDGE_TYPES.has(msg.type) && !isTrustedWebViewOrigin(e.nativeEvent.url, origin)) {
          return;
        }

        if (msg.type === "theme" && msg.bg && !/rgba\(0, 0, 0, 0\)|transparent/.test(msg.bg)) {
          const nextSnapshot = normalizeThemeSnapshot({
            bg: msg.bg,
            pageBg: msg.pageBg,
            surface: msg.surface || msg.bg,
            topBarBg: msg.topBarBg,
            border: msg.border,
            accent: msg.accent,
            accentSoft: msg.accentSoft,
            fg: msg.fg,
            dark: !!msg.dark,
            glass: typeof msg.glass === "boolean" ? msg.glass : glassEnabledRef.current,
          });
          if (nextSnapshot) {
            liveThemeReceivedRef.current = true;
            setPage((prev) => (areThemeSnapshotsEqual(prev, nextSnapshot) ? prev : nextSnapshot));
            if (typeof msg.glass === "boolean") setGlassEnabled(msg.glass);
            if (!areThemeSnapshotsEqual(lastPersistedThemeRef.current, nextSnapshot)) {
              lastPersistedThemeRef.current = nextSnapshot;
              void savePersistedThemeSnapshot(nextSnapshot);
            }
          }
        } else if (msg.type === "overlay") {
          const active = Boolean(msg.active ?? msg.dimmed ?? msg.visible ?? msg.open);
          if (active) {
            const rawBg = (typeof msg.bg === "string" ? msg.bg : typeof msg.backdrop === "string" ? msg.backdrop : "").trim();
            const bg = rawBg && !/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)|^transparent$/i.test(rawBg) ? rawBg : undefined;
            const darkOverlay =
              typeof msg.dark === "boolean"
                ? msg.dark
                : msg.statusBarStyle === "light"
                  ? true
                  : msg.statusBarStyle === "dark"
                    ? false
                    : true;
            setOverlayState({ active: true, bg, dark: darkOverlay });
          } else {
            setOverlayState(null);
          }
        } else if (msg.type === "alert") {
          const title = typeof msg.title === "string" && msg.title.trim() ? msg.title.trim() : "Memento 提示";
          const body = typeof msg.body === "string" ? msg.body : "";
          Alert.alert(title, body);
        } else if (msg.type === "glass" && typeof msg.enabled === "boolean") {
          setGlassEnabled(msg.enabled);
          if (lastPersistedThemeRef.current && lastPersistedThemeRef.current.glass !== msg.enabled) {
            const updated: PersistedThemeSnapshot = { ...lastPersistedThemeRef.current, glass: msg.enabled };
            lastPersistedThemeRef.current = updated;
            void savePersistedThemeSnapshot(updated);
          }
        } else if (msg.type === "route") {
          const path = typeof msg.path === "string" ? msg.path : "";
          setActiveTab(matchTabForPath(path));
        } else if (msg.type === "haptic") {
          const style = typeof msg.style === "string" ? msg.style : "light";
          if (style === "selection") {
            void Haptics.selectionAsync();
          } else if (style === "medium") {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          } else if (style === "heavy") {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
          } else if (style === "success") {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          } else if (style === "warning") {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          } else if (style === "error") {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
          } else {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          }
        } else if (msg.type === "notify" && msg.title) {
          const extraData = msg.data && !Array.isArray(msg.data) ? msg.data : {};
          const notifData: Record<string, unknown> = { ...extraData, ...(msg.url ? { url: msg.url } : {}) };
          const dedupeId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : undefined;
          void triggerLocalNotification(msg.title, msg.body || "", notifData, dedupeId);
        } else if (msg.type === "share" && (msg.url || msg.text)) {
          const targetUrl = msg.url || "";
          const targetTitle = msg.title || "Memento";
          const targetText = msg.text || "";
          const shareContent: { url?: string; message: string; title?: string } = {
            title: targetTitle,
            message:
              Platform.OS === "ios"
                ? targetText || (targetTitle ? `${targetTitle}\n` : "")
                : targetUrl
                  ? `${targetTitle}\n${targetUrl}`
                  : targetText || targetTitle,
          };
          if (Platform.OS === "ios" && targetUrl) {
            shareContent.url = targetUrl;
          }
          void Share.share(shareContent).catch(() => undefined);
        } else if (msg.type === "share_file" && typeof msg.url === "string" && msg.url.trim()) {
          void shareRemoteFileNatively({
            url: msg.url.trim(),
            filename: typeof msg.filename === "string" ? msg.filename : undefined,
            mimeType: typeof msg.mimeType === "string" ? msg.mimeType : undefined,
            title: typeof msg.title === "string" ? msg.title : undefined,
            preferWeChat: msg.preferWeChat !== false,
            serverOrigin: activeApiBase || origin,
            authToken: tokenRef.current,
          }).then((res) => {
            if (!res.ok && res.error) {
              Alert.alert("分享失败", res.error);
            }
          });
        } else if (msg.type === "live_activity" && Platform.OS === "ios") {
          try {
            const now = Date.now();
            const seq = nextMonotonicLiveActivitySeq(Math.max(liveActivitySeqRef.current, lastLiveActivitySeq), now);
            liveActivitySeqRef.current = seq;
            lastLiveActivitySeq = seq;
            const cmd = {
              ...msg,
              seq,
              ts: now,
            };
            const nextQueue = [...liveActivityQueueRef.current, cmd].slice(-16);
            liveActivityQueueRef.current = nextQueue;
            Settings.set({
              memento_live_activity_cmd: JSON.stringify(cmd),
              memento_live_activity_queue: JSON.stringify(nextQueue),
            });
          } catch (err) {
            logMobileDiagIfUnexpected("webview.live_activity_sync", err);
          }
        } else if (msg.type === "sse_status" && typeof msg.connected === "boolean") {
          if (webSseHealthyRef.current !== msg.connected) {
            webSseHealthyRef.current = msg.connected;
            rescheduleFeedPollRef.current?.();
          }
          syncWebSseHealthToNative(initialLoadedRef.current && !webViewErroredRef.current && msg.connected);
        } else if (msg.type === "server:switch" && typeof msg.server === "string" && msg.server.trim()) {
          const target = msg.server.trim().replace(/\/+$/, "");
          const reset = msg.resetAuth !== false;
          if (/^https?:\/\/[^/]/i.test(target)) {
            Alert.alert(
              `切换到 ${target}？`,
              reset
                ? "切换后需要在新服务器上重新登录。"
                : "将保留当前登录：登录凭据会发给新服务器。只有新地址是同一台服务器的另一个地址时才应这样做。",
              [
                { text: "取消", style: "cancel" },
                { text: "切换", onPress: () => void switchServer(target, reset) },
              ],
            );
          }
        } else if (msg.type === "snapshot" && (msg.data || msg.conversations)) {
          const payload = msg.data || msg.conversations;
          const key = typeof msg.key === "string" && msg.key ? msg.key : SNAPSHOT_CONVOS_KEY;
          void saveLocalSnapshot(key, payload);
          if (Array.isArray(payload)) {
            setOfflineSnapshot(payload);
          }
        }
      } catch (err) {
        logMobileDiagIfUnexpected("webview.bridge_message", err, undefined, { ignoreSyntaxError: true });
      }
    },
    [activeApiBase, origin, switchServer, syncWebSseHealthToNative],
  );

  const reconnectWebView = useCallback(
    (opts?: { force?: boolean }) => {
      if (reconnecting && !opts?.force) return;
      setReconnecting(true);
      loadHadErrorRef.current = false;
      clearReconnectTimer();
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        setReconnecting(false);
      }, 15_000);
      const beforeOrigin = originRef.current;
      const syncAndReload = () => {
        const seeded = bootstrappedSnapshotRef.current;
        prevCustomApiBaseRef.current = seeded ? seeded.customApiBase : undefined;
        lastInjectedAuthRef.current = seeded
          ? { token: seeded.token, refreshToken: seeded.refreshToken }
          : null;
        lastInjectedTabBarKeyRef.current = seeded ? seeded.tabBarKey : null;
        if (tokenRef.current) {
          web.current?.injectJavaScript(
            buildWebViewAuthSyncScript({
              origin: beforeOrigin,
              token: tokenRef.current,
              refreshToken: refreshTokenRef.current,
              customApiBase: customApiBaseRef.current,
              syncToken: true,
              syncCustomApiBase: true,
              updatedAt: tokenUpdatedAtRef.current || Date.now(),
            }),
          );
        }
        web.current?.reload();
      };
      void (async () => {
        try {
          if (standaloneProfile) {
            const resolved = await reprobeRoute();
            const nextOrigin = resolved?.webOrigin
              ? (resolved.webOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? resolved.webOrigin)
              : beforeOrigin;
            if (nextOrigin === beforeOrigin) {
              syncAndReload();
            }
          } else {
            syncAndReload();
          }
        } catch {
          clearReconnectTimer();
          setReconnecting(false);
        }
      })();
    },
    [reconnecting, standaloneProfile, reprobeRoute, clearReconnectTimer],
  );
  reconnectWebViewRef.current = reconnectWebView;

  const handleReconnect = useCallback(() => {
    reconnectWebView();
  }, [reconnectWebView]);

  // Retry failed top-level loads only. Never tear down a healthy page for a failed subresource.
  // Runs 3 fast retries (2.5s / 5s / 10s), then falls back to a gentle foreground-only 15s /health probe
  // so returning from an elevator or subway auto-recovers without a manual tap.
  useEffect(() => {
    if (!webViewErrored) {
      recoveryAttempts.current = 0;
      return;
    }
    if (reconnecting) return;
    const stopRecovery = startOfflineRecoveryTimer({
      getRecoveryAttempts: () => recoveryAttempts.current,
      incrementRecoveryAttempts: () => {
        recoveryAttempts.current += 1;
      },
      resetRecoveryAttempts: () => {
        recoveryAttempts.current = 0;
      },
      isForegroundActive: () => AppState.currentState === "active",
      isErrored: () => webViewErroredRef.current,
      isRecovering: () => recoveringWebViewRef.current,
      probeReachable: async () => {
        if (await probeOriginReachable(originRef.current)) return true;
        if (standaloneProfile) {
          for (const alt of [standaloneProfile.tsUrl, standaloneProfile.relayApiUrl]) {
            if (!alt) continue;
            if (await probeOriginReachable(alt)) return true;
          }
        }
        return false;
      },
      reconnect: handleReconnect,
    });
    const unsubBg = subscribeAppBackground(() => {
      stopRecovery();
    });
    return () => {
      stopRecovery();
      unsubBg();
    };
  }, [webViewErrored, reconnecting, handleReconnect, subscribeAppBackground, standaloneProfile]);

  const handleEscapeToLogin = useCallback(() => {
    Alert.alert(
      "切换服务器或退出登录",
      standaloneProfile
        ? `将断开「${standaloneProfile.deviceName}」并返回登录页，你可以重新扫码配对或切换服务器。`
        : "将退出当前账号并返回登录页，你可以重新配置服务器或切换账号登录。",
      [
        { text: "取消", style: "cancel" },
        {
          text: "退出并返回登录页",
          style: "destructive",
          onPress: () => {
            clearReconnectTimer();
            setReconnecting(false);
            web.current?.injectJavaScript(buildWebViewAuthClearScript(originRef.current));
            void signOut();
          },
        },
      ],
    );
  }, [standaloneProfile, signOut, clearReconnectTimer]);

  // Hug the bottom bezel concentrically on iOS while honoring OS nav bar insets on Android,
  // and publish exact inset (+ top clearance) to Web so the Ask composer never collides with the pill.
  // Hide the floating TabBar whenever the keyboard, error screen, or a Web overlay/fullscreen viewer is active.
  const overlayActive = Boolean(overlayState?.active);
  const tabBarBottom = computeTabBarBottom(insets.bottom, Platform.OS);
  const tabBarHidden = isTabBarHidden({ keyboardVisible, webViewErrored, overlayActive });
  const [tabRowWidth, setTabRowWidth] = useState(0);
  const indicatorX = useRef(new Animated.Value(0)).current;
  const indicatorOpacity = useRef(new Animated.Value(activeTab ? 1 : 0)).current;
  const indicatorInitializedRef = useRef(false);
  const prevActiveIndexRef = useRef<number>(activeTab ? TABS.findIndex((item) => item.id === activeTab) : -1);
  const tabBarVisibility = useRef(new Animated.Value(tabBarHidden ? 0 : 1)).current;
  const tabBarLayout = useMemo<TabBarLayout>(
    () => ({
      inset: computeTabBarInset({
        insetBottom: insets.bottom,
        keyboardVisible,
        hidden: webViewErrored,
        overlayActive,
        tabBarHeight: FULL_TAB_HEIGHT,
        platform: Platform.OS,
      }),
      compact: false,
      side: 0,
      bottom: tabBarBottom,
    }),
    [insets.bottom, keyboardVisible, webViewErrored, overlayActive, tabBarBottom],
  );

  const tabBarLayoutRef = useRef<TabBarLayout>(tabBarLayout);
  tabBarLayoutRef.current = tabBarLayout;

  const activeTabIndex = activeTab ? TABS.findIndex((item) => item.id === activeTab) : -1;
  const tabItemWidth = useMemo(() => {
    if (tabRowWidth <= 0) return 0;
    const available = Math.max(0, tabRowWidth - TAB_ROW_PADDING_H * 2);
    return (available - TAB_ROW_GAP * (TABS.length - 1)) / TABS.length;
  }, [tabRowWidth]);

  const handleTabRowLayout = useCallback((e: LayoutChangeEvent) => {
    const nextW = e.nativeEvent.layout.width;
    if (nextW > 0) {
      setTabRowWidth((prev) => (Math.abs(prev - nextW) > 0.5 ? nextW : prev));
    }
  }, []);

  // Animate the floating active pill smoothly between the 5 tabs using native driver spring physics
  useEffect(() => {
    if (tabItemWidth <= 0) return;
    if (activeTabIndex < 0) {
      prevActiveIndexRef.current = -1;
      Animated.timing(indicatorOpacity, {
        toValue: 0,
        duration: 140,
        useNativeDriver: true,
      }).start();
      return;
    }
    const targetX = activeTabIndex * (tabItemWidth + TAB_ROW_GAP);
    const sameTabResized = indicatorInitializedRef.current && prevActiveIndexRef.current === activeTabIndex;
    if (!indicatorInitializedRef.current || sameTabResized) {
      indicatorInitializedRef.current = true;
      prevActiveIndexRef.current = activeTabIndex;
      indicatorX.setValue(targetX);
      indicatorOpacity.setValue(1);
      return;
    }
    prevActiveIndexRef.current = activeTabIndex;
    Animated.parallel([
      Animated.spring(indicatorX, {
        toValue: targetX,
        stiffness: 340,
        damping: 28,
        mass: 0.85,
        useNativeDriver: true,
      }),
      Animated.timing(indicatorOpacity, {
        toValue: 1,
        duration: 140,
        useNativeDriver: true,
      }),
    ]).start();
  }, [activeTabIndex, tabItemWidth, indicatorX, indicatorOpacity]);

  // Smooth fade + translateY dock transition when keyboard / overlay / offline state toggles
  useEffect(() => {
    if (tabBarHidden) {
      Animated.timing(tabBarVisibility, {
        toValue: 0,
        duration: 180,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    } else {
      Animated.spring(tabBarVisibility, {
        toValue: 1,
        stiffness: 320,
        damping: 28,
        mass: 0.85,
        useNativeDriver: true,
      }).start();
    }
  }, [tabBarHidden, tabBarVisibility]);

  // Freeze document-start bootstrap script per origin so soft-keyboard `tabBarLayout` updates,
  // 24h JWT refreshes, or `customApiBase` updates NEVER send a 10KB string across the RN bridge
  // to tear down & rebuild native WKUserScript (all dynamic updates flow through `injectJavaScript`).
  const frozenBeforeContentLoadedScript = useMemo(() => {
    if (!hasToken) return "";
    const bootstrap = buildWebViewAuthBootstrapScript({
      origin,
      token: tokenRef.current,
      refreshToken: refreshTokenRef.current,
      customApiBase: customApiBaseRef.current,
      tokenUpdatedAt: tokenUpdatedAtRef.current,
    });
    return `${bootstrap}\n${INJECTED_CLIENT_HELPERS}\n${tabBarInsetScript(tabBarLayoutRef.current)}`;
  }, [origin, hasToken]);

  // Snapshot the exact values baked into `frozenBeforeContentLoadedScript` for this WebView mount
  // so cold-start `onLoadEnd` and state effects skip redundant `injectJavaScript` calls when unchanged.
  useEffect(() => {
    if (!hasToken) {
      bootstrappedSnapshotRef.current = null;
      prevCustomApiBaseRef.current = undefined;
      lastInjectedAuthRef.current = null;
      lastInjectedTabBarKeyRef.current = null;
      return;
    }
    const seeded = {
      origin,
      token: tokenRef.current,
      refreshToken: refreshTokenRef.current,
      customApiBase: customApiBaseRef.current,
      tabBarKey: tabBarLayoutKey(tabBarLayoutRef.current),
    };
    bootstrappedSnapshotRef.current = seeded;
    prevCustomApiBaseRef.current = seeded.customApiBase;
    lastInjectedAuthRef.current = { token: seeded.token, refreshToken: seeded.refreshToken };
    lastInjectedTabBarKeyRef.current = seeded.tabBarKey;
  }, [origin, hasToken]);

  useEffect(() => {
    if (!initialLoaded || !web.current) return;
    const nextKey = tabBarLayoutKey(tabBarLayout);
    if (lastInjectedTabBarKeyRef.current === nextKey) return;
    lastInjectedTabBarKeyRef.current = nextKey;
    web.current.injectJavaScript(tabBarInsetScript(tabBarLayout));
  }, [initialLoaded, tabBarLayout]);

  const dark = page ? page.dark : t.scheme === "dark";
  const effectiveTheme = getTheme(dark ? "dark" : "light");
  const pageBg = page?.pageBg ?? effectiveTheme.bg;
  const baseTopBarBg = webViewErrored ? pageBg : (page?.topBarBg ?? pageBg);
  const { bg: topBarBg, statusBarIsLight } = resolveStatusBarSpacerBg({
    baseTopBarBg,
    dark,
    overlayState,
  });
  const desiredStatusBarStyle: "light" | "dark" =
    !ready || !themeHydrated ? (dark ? "light" : "dark") : statusBarIsLight ? "light" : "dark";
  const stackScreenOptions = useMemo(
    () => ({ statusBarStyle: desiredStatusBarStyle, statusBarHidden: false }),
    [desiredStatusBarStyle],
  );

  if (ready && (!token || !start)) return <Redirect href="/login" />;
  if (!ready || !themeHydrated) {
    const bootBg = page?.pageBg ?? effectiveTheme.bg;
    const bootAccent = page?.accent ?? effectiveTheme.accent;
    return (
      <View style={{ flex: 1, backgroundColor: bootBg }}>
        <Stack.Screen options={stackScreenOptions} />
        <StatusBar style={desiredStatusBarStyle} hidden={false} />
        <SplashHandoffView bg={bootBg} accent={bootAccent} labelColor={effectiveTheme.fg3} dark={dark} />
      </View>
    );
  }
  if (!token || !start) return <Redirect href="/login" />;

  const offlineTheme = page?.accent
    ? { ...effectiveTheme, accentPrimary: page.accent, accent: page.accent }
    : effectiveTheme;
  const surface = page?.surface ?? page?.bg ?? effectiveTheme.surface;
  const tabBorder = page?.border ?? effectiveTheme.borderStrong;
  const tabActiveColor = page?.accent ?? effectiveTheme.accent;
  const tabActiveBg = page?.accentSoft ?? effectiveTheme.accentSoft;
  const tabInactiveColor = page?.fg ?? effectiveTheme.fg2;
  const tabBarTranslateY = tabBarVisibility.interpolate({
    inputRange: [0, 1],
    outputRange: [24, 0],
  });

  return (
    <View style={{ flex: 1, backgroundColor: pageBg }}>
      <Stack.Screen options={stackScreenOptions} />
      <StatusBar style={desiredStatusBarStyle} hidden={false} />
      <View style={{ height: insets.top, backgroundColor: topBarBg }} />
      <View style={{ flex: 1, marginBottom: Platform.OS === "ios" ? iosKeyboardHeight : 0 }}>
        <BlurTargetView ref={blurTargetRef} style={{ flex: 1 }}>
          <WebView<object>
            {...MEMENTO_WEBVIEW_STATIC_PROPS}
            pullToRefreshEnabled={activeTab !== "ask" && activeTab !== "memory"}
            key={origin}
            ref={web}
            source={{ uri: start }}
            containerStyle={{ flex: 1, backgroundColor: pageBg }}
            style={{ flex: 1, backgroundColor: pageBg }}
            applicationNameForUserAgent={USER_AGENT_SUFFIX}
            injectedJavaScriptBeforeContentLoaded={frozenBeforeContentLoadedScript}
            onMessage={onMessage}
            onNavigationStateChange={onNavigation}
            onShouldStartLoadWithRequest={onShouldStart}
            onOpenWindow={(e) => onOpenWindow(e.nativeEvent.targetUrl)}
            onContentProcessDidTerminate={recoverWebViewProcess}
            onRenderProcessGone={recoverWebViewProcess}
            onLoadStart={(e) => {
              loadHadErrorRef.current = false;
              mainFrameLoadingRef.current = true;
              // A full main-frame document load resets CSS vars on <html> back to the frozen bootstrap snapshot.
              lastInjectedTabBarKeyRef.current = bootstrappedSnapshotRef.current?.tabBarKey ?? null;
              const nextUrl = e.nativeEvent?.url;
              if (nextUrl && sameOrigin(nextUrl, originRef.current)) {
                mainNavigationUrlRef.current = nextUrl;
              }
              setOverlayState(null);
            }}
            onError={(e) => {
              if (
                shouldIgnoreWebViewError(e.nativeEvent, {
                  expectedOrigin: originRef.current,
                  mainNavigationUrl: mainNavigationUrlRef.current ?? start,
                  initialLoaded: initialLoadedRef.current,
                })
              ) {
                return;
              }
              mainFrameLoadingRef.current = false;
              loadHadErrorRef.current = true;
              webViewErroredRef.current = true;
              webSseHealthyRef.current = false;
              syncWebSseHealthToNative(false);
              setWebViewErrored(true);
              clearReconnectTimer();
              setReconnecting(false);
              setOverlayState(null);
              rescheduleFeedPollRef.current?.();
              hideSplashOnce();
            }}
            onHttpError={(e) => {
              if (
                shouldTreatHttpErrorAsFatal(e.nativeEvent, {
                  startUrl: start,
                  mainNavigationUrl: mainNavigationUrlRef.current,
                  initialLoaded: initialLoadedRef.current,
                  mainFrameLoading: mainFrameLoadingRef.current,
                })
              ) {
                mainFrameLoadingRef.current = false;
                loadHadErrorRef.current = true;
                webViewErroredRef.current = true;
                webSseHealthyRef.current = false;
                syncWebSseHealthToNative(false);
                setWebViewErrored(true);
                clearReconnectTimer();
                setReconnecting(false);
                setOverlayState(null);
                rescheduleFeedPollRef.current?.();
                hideSplashOnce();
              }
            }}
            webviewDebuggingEnabled={__DEV__}
            onLoadEnd={(e) => {
              mainFrameLoadingRef.current = false;
              if (loadHadErrorRef.current) {
                clearReconnectTimer();
                setReconnecting(false);
                hideSplashOnce();
                return;
              }
              const loadedUrl = e.nativeEvent?.url || "";
              if (loadedUrl.includes("/auth/handoff")) return;
              if (loadedUrl && sameOrigin(loadedUrl, originRef.current)) {
                mainNavigationUrlRef.current = loadedUrl;
              }
              initialLoadedRef.current = true;
              webViewErroredRef.current = false;
              // Only report healthy to native once Web has explicitly confirmed `{ type: "sse_status", connected: true }`.
              syncWebSseHealthToNative(webSseHealthyRef.current);
              setWebViewErrored(false);
              clearReconnectTimer();
              setReconnecting(false);
              setInitialLoaded(true);
              rescheduleFeedPollRef.current?.();
              hideSplashOnce();
              // Only inject auth / customApiBase / tabBarLayout deltas that drifted after `frozenBeforeContentLoadedScript`
              // ran, eliminating 5 redundant cold-start `injectJavaScript` calls and protecting initial SSE + caches.
              const curToken = tokenRef.current;
              const curRefresh = refreshTokenRef.current;
              const curCustomApiBase = customApiBaseRef.current;
              const needTokenSync =
                Boolean(curToken) &&
                (lastInjectedAuthRef.current?.token !== curToken ||
                  lastInjectedAuthRef.current?.refreshToken !== curRefresh);
              const needCustomApiBaseSync = prevCustomApiBaseRef.current !== curCustomApiBase;
              if ((needTokenSync || needCustomApiBaseSync) && web.current) {
                if (needTokenSync) {
                  lastInjectedAuthRef.current = { token: curToken, refreshToken: curRefresh };
                }
                if (needCustomApiBaseSync) {
                  prevCustomApiBaseRef.current = curCustomApiBase;
                }
                web.current.injectJavaScript(
                  buildWebViewAuthSyncScript({
                    origin: originRef.current,
                    token: needTokenSync ? curToken : undefined,
                    refreshToken: needTokenSync ? curRefresh : undefined,
                    customApiBase: curCustomApiBase,
                    syncToken: needTokenSync,
                    syncCustomApiBase: needCustomApiBaseSync,
                    updatedAt: tokenUpdatedAtRef.current || Date.now(),
                  }),
                );
              }
              const nextTabBarKey = tabBarLayoutKey(tabBarLayoutRef.current);
              if (lastInjectedTabBarKeyRef.current !== nextTabBarKey && web.current) {
                lastInjectedTabBarKeyRef.current = nextTabBarKey;
                web.current.injectJavaScript(tabBarInsetScript(tabBarLayoutRef.current));
              }
              if (pendingUrlRef.current && web.current) {
                const fullUrl = pendingUrlRef.current;
                pendingUrlRef.current = null;
                const js = `
                  (function() {
                    if (typeof window.__memento_navigate === 'function') {
                      window.__memento_navigate(${JSON.stringify(fullUrl)});
                    } else {
                      setTimeout(function() {
                        if (typeof window.__memento_navigate === 'function') {
                          window.__memento_navigate(${JSON.stringify(fullUrl)});
                        } else {
                          window.location.assign(${JSON.stringify(fullUrl)});
                        }
                      }, 80);
                    }
                  })();
                  true;
                `;
                web.current.injectJavaScript(js);
              }
            }}
            renderLoading={() => (
              <SplashHandoffView
                bg={pageBg}
                accent={tabActiveColor}
                labelColor={effectiveTheme.fg3}
                dark={dark}
                absolute
              />
            )}
            renderError={() => <View style={[StyleSheet.absoluteFill, { backgroundColor: pageBg }]} />}
          />
          {webViewErrored ? (
            <ScrollView
              style={[StyleSheet.absoluteFill, { backgroundColor: pageBg, zIndex: 20 }]}
              contentContainerStyle={{
                flexGrow: 1,
                alignItems: "center",
                justifyContent: "center",
                gap: 16,
                padding: 24,
                paddingBottom: Math.max(insets.bottom, 24),
              }}
            >
              <View style={{ alignItems: "center", gap: 8, maxWidth: 340 }}>
                <MementoMark size={48} />
                <Text style={{ fontSize: 17, fontWeight: "600", color: effectiveTheme.fg1, marginTop: 4 }}>
                  {offlineSnapshot && offlineSnapshot.length > 0 ? "连不上 Memento（离线状态）" : "连不上 Memento"}
                </Text>
                <Text style={{ fontSize: 13.5, lineHeight: 20, color: effectiveTheme.fg3, textAlign: "center" }}>
                  {offlineSnapshot && offlineSnapshot.length > 0
                    ? "网络暂时断开，已载入最近本地快照："
                    : standaloneProfile
                      ? `无法连接到「${standaloneProfile.deviceName}」（${routeModeLabel(routeMode)}），请确认电脑端已运行`
                      : `检查网络后重试（${origin}）`}
                </Text>
              </View>

              {offlineSnapshot && offlineSnapshot.length > 0 ? (
                // Never pass blurTarget inside BlurTargetView subtree (Android 12+ self-nested blur cycle).
                <GlassSurface
                  enabled={false}
                  dark={dark}
                  surfaceColor={surface}
                  borderColor={tabBorder}
                  variant="card"
                  style={[styles.offlineCard, effectiveTheme.shadows.card]}
                >
                  {offlineSnapshot.slice(0, 5).map((item, idx) => (
                    <View
                      key={item.id || idx}
                      style={{
                        paddingVertical: 7,
                        paddingHorizontal: 8,
                        borderBottomWidth: idx < Math.min(offlineSnapshot.length - 1, 4) ? StyleSheet.hairlineWidth : 0,
                        borderBottomColor: effectiveTheme.border,
                      }}
                    >
                      <Text style={{ fontSize: 13.5, color: effectiveTheme.fg1, fontWeight: "500" }} numberOfLines={1}>
                        {item.title || "未命名会话"}
                      </Text>
                      {item.time ? <Text style={{ fontSize: 11.5, color: effectiveTheme.fg3, marginTop: 2 }}>{item.time}</Text> : null}
                    </View>
                  ))}
                </GlassSurface>
              ) : null}

              <View style={{ width: "100%", maxWidth: 320, gap: 10 }}>
                <Button theme={offlineTheme} onPress={handleReconnect} busy={reconnecting} disabled={reconnecting}>
                  {reconnecting ? "正在重连…" : standaloneProfile ? "切换通道并重连" : "重新连接"}
                </Button>
                <Button theme={offlineTheme} variant="ghost" onPress={handleEscapeToLogin} disabled={reconnecting}>
                  切换服务器 / 退出登录
                </Button>
                {!reconnecting ? (
                  <View style={styles.offlineAutoProbeRow}>
                    <View style={[styles.offlineAutoProbeDot, { backgroundColor: tabActiveColor }]} />
                    <Text style={[styles.offlineAutoProbeText, { color: effectiveTheme.fg4 }]}>
                      正在后台自动检测连接…
                    </Text>
                  </View>
                ) : null}
              </View>
            </ScrollView>
          ) : null}
        </BlurTargetView>
      </View>
      <Animated.View
        pointerEvents={tabBarHidden ? "none" : "box-none"}
        accessibilityElementsHidden={tabBarHidden}
        importantForAccessibility={tabBarHidden ? "no-hide-descendants" : "auto"}
        style={[
          styles.tabBarDockWrapFull,
          {
            bottom: tabBarBottom,
            opacity: tabBarVisibility,
            transform: [{ translateY: tabBarTranslateY }],
          },
        ]}
      >
        {/* Outer shadow wrapper without overflow: "hidden" on iOS; Android omits transparent elevation to avoid dirty halo */}
        <View
          style={[
            styles.tabBarShadow,
            Platform.OS === "ios"
              ? {
                  shadowColor: effectiveTheme.shadowColor,
                  shadowOpacity: dark ? 0.42 : 0.10,
                }
              : null,
          ]}
        >
          <GlassSurface
            enabled={glassEnabled}
            dark={dark}
            surfaceColor={surface}
            borderColor={tabBorder}
            blurTarget={blurTargetRef}
            variant="tabbar"
            style={styles.tabBarDock}
          >
            <View style={styles.tabBarRow} onLayout={handleTabRowLayout}>
              {tabItemWidth > 0 ? (
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.tabActivePill,
                    {
                      width: tabItemWidth,
                      backgroundColor: tabActiveBg,
                      opacity: indicatorOpacity,
                      transform: [{ translateX: indicatorX }],
                    },
                  ]}
                />
              ) : null}
              {TABS.map((tab) => {
                const isActive = activeTab === tab.id;
                // Follow the web page's exact active skin & light/dark tokens (`tabActiveColor`/`tabInactiveColor`),
                // never the OS color scheme (`t.accent`), so bottom tabs match the top bar and composer 1:1.
                const color = isActive ? tabActiveColor : tabInactiveColor;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="tab"
                    accessibilityLabel={tab.label}
                    accessibilityState={{ selected: isActive }}
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setActiveTab(tab.id);
                      const script = `(() => {
                        let targetPath = ${JSON.stringify(tab.path)};
                        if (targetPath === "/ask") {
                          if (window.location.pathname.startsWith("/ask")) {
                            return;
                          }
                          const lastId = localStorage.getItem("memento_last_ask_conv_id");
                          if (lastId) targetPath = "/ask?id=" + encodeURIComponent(lastId);
                        }
                        if (typeof window.__memento_client_push === "function") {
                          window.__memento_client_push(targetPath);
                        } else {
                          window.location.assign(${JSON.stringify(origin)} + targetPath);
                        }
                      })(); true;`;
                      web.current?.injectJavaScript(script);
                    }}
                    style={({ pressed }) => [
                      styles.tabItem,
                      isActive && tabItemWidth <= 0
                        ? {
                            backgroundColor: tabActiveBg,
                          }
                        : null,
                      { opacity: pressed ? 0.72 : 1, transform: [{ scale: pressed ? 0.94 : 1 }] },
                    ]}
                    hitSlop={{ top: 5, bottom: 5 }}
                  >
                    <Icon name={tab.icon} size={21} color={color} strokeWidth={isActive ? 2.2 : 1.85} />
                    <Text adjustsFontSizeToFit minimumFontScale={0.85} style={[styles.tabLabel, { color, fontWeight: isActive ? "600" : "500" }]} numberOfLines={1}>
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </GlassSurface>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  centerScreen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  loadingText: {
    fontSize: 14,
    fontWeight: "500",
  },
  offlineCard: {
    width: "100%",
    maxWidth: 380,
    maxHeight: 240,
    borderRadius: 16,
    padding: 8,
    gap: 6,
  },
  offlineAutoProbeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingTop: 4,
  },
  offlineAutoProbeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    opacity: 0.75,
  },
  offlineAutoProbeText: {
    fontSize: 12,
    fontWeight: "500",
  },
  tabBarDockWrapFull: {
    position: "absolute",
    left: 10,
    right: 10,
    zIndex: 40,
    alignItems: "center",
  },
  tabBarShadow: {
    width: "100%",
    maxWidth: 460,
    alignSelf: "center",
    borderRadius: FULL_TAB_RADIUS,
    backgroundColor: "transparent",
    ...(Platform.OS === "ios"
      ? {
          shadowOffset: { width: 0, height: 4 },
          shadowRadius: 12,
        }
      : {}),
  },
  tabBarDock: {
    borderRadius: FULL_TAB_RADIUS,
  },
  tabBarRow: {
    position: "relative",
    height: FULL_TAB_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: TAB_ROW_PADDING_H,
    gap: TAB_ROW_GAP,
  },
  tabActivePill: {
    position: "absolute",
    left: TAB_ROW_PADDING_H,
    top: 5,
    height: FULL_TAB_HEIGHT - 10,
    borderRadius: (FULL_TAB_HEIGHT - 10) / 2,
    ...(Platform.OS === "ios" ? { borderCurve: "continuous" as const } : {}),
  },
  tabItem: {
    flex: 1,
    height: FULL_TAB_HEIGHT - 10,
    borderRadius: (FULL_TAB_HEIGHT - 10) / 2,
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    paddingHorizontal: 2,
    minWidth: 0,
  },
  tabLabel: {
    fontSize: 11.5,
    lineHeight: 15,
    letterSpacing: -0.2,
  },
});
