import Constants from "expo-constants";
import { Redirect, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  BackHandler,
  Dimensions,
  Keyboard,
  type KeyboardEvent,
  Platform,
  StyleSheet,
  View,
} from "react-native";
import { BlurTargetView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import {
  buildTabPressScript,
  FloatingTabBar,
  FULL_TAB_HEIGHT,
  OfflineFallbackView,
  SplashHandoffView,
} from "../components/WebShellChrome";
import { logMobileDiagIfUnexpected } from "../lib/diag-log";
import {
  createDeepLinkDeduper,
  type DeepLinkAction,
  isPairingDeepLink,
  parseDeepLinkAction,
  requiresDeepLinkActionConfirmation,
} from "../lib/deeplink";
import {
  buildEscapeKeyEventScript,
  buildWebViewAuthBootstrapScript,
  buildWebViewAuthSyncScript,
  INJECTED_CLIENT_HELPERS,
  tabBarInsetScript,
  type TabBarLayout,
} from "../lib/injected-client-helpers";
import {
  getCachedPersistedThemeSnapshot,
  loadPersistedThemeSnapshot,
  savePersistedThemeSnapshot,
  useSession,
} from "../lib/session";
import { hideSplashOnce } from "../lib/splash";
import { getTheme, useTheme } from "../lib/theme";
import {
  promptAndExecuteDeepLinkCancel,
  useDeepLinkSubscriptions,
  useNotifyFeedPoller,
} from "../lib/use-notify-and-deeplinks";
import {
  type BootstrappedWebViewSnapshot,
  useOfflineConversationSnapshot,
  useWebViewNavigationAndRecovery,
} from "../lib/use-webview-recovery";
import {
  areThemeSnapshotsEqual,
  buildSinglePathNavigationScript,
  computeIosKeyboardHeight,
  computeTabBarBottom,
  computeTabBarInset,
  handleWebShellForegroundResume,
  isTabBarHidden,
  isTrustedWebViewOrigin,
  matchTabForPath,
  MEMENTO_WEBVIEW_STATIC_PROPS,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
  probeOriginReachable,
  resolveStatusBarSpacerBg,
  shouldIgnoreWebViewError,
  shouldTreatHttpErrorAsFatal,
  startOfflineRecoveryTimer,
  type MobileTabId,
  type OfflineSnapshotItem,
  type PersistedThemeSnapshot,
  type WebViewBridgeMessage,
} from "../lib/webview-bridge";
import {
  buildPendingUrlNavigationScript,
  dispatchWebViewBridgeMessage,
  getLastLiveActivitySeq,
  sameOrigin,
  syncWebSseHealthToNativeSetting,
  tabBarLayoutKey,
  type WebViewOverlayState,
} from "../lib/webview-message-handler";

export { tabBarInsetScript, type TabBarLayout };

const USER_AGENT_SUFFIX = `MementoMobile/${Constants.expoConfig?.version ?? "0"}`;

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
  const liveActivitySeqRef = useRef(getLastLiveActivitySeq());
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
    syncWebSseHealthToNativeSetting(healthy, lastNativeSseHealthyRef);
  }, []);

  const initialThemeSnapshot = getCachedPersistedThemeSnapshot();
  const [page, setPage] = useState<PersistedThemeSnapshot | null>(() => initialThemeSnapshot ?? null);
  const [themeHydrated, setThemeHydrated] = useState<boolean>(() => initialThemeSnapshot !== undefined);
  const [overlayState, setOverlayState] = useState<WebViewOverlayState | null>(null);
  const overlayActiveRef = useRef(false);
  overlayActiveRef.current = Boolean(overlayState?.active);
  const [glassEnabled, setGlassEnabled] = useState<boolean>(() =>
    typeof initialThemeSnapshot?.glass === "boolean" ? initialThemeSnapshot.glass : true,
  );
  const glassEnabledRef = useRef(glassEnabled);
  glassEnabledRef.current = glassEnabled;
  const liveThemeReceivedRef = useRef(false);
  const lastPersistedThemeRef = useRef<PersistedThemeSnapshot | null>(initialThemeSnapshot ?? null);
  const [activeTab, setActiveTab] = useState<MobileTabId | null>("ask");
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [iosKeyboardHeight, setIosKeyboardHeight] = useState(0);
  const lastKeyboardHeightRef = useRef(0);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [webViewErrored, setWebViewErrored] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [offlineSnapshot, setOfflineSnapshot] = useState<OfflineSnapshotItem[] | null>(null);
  const bootstrappedSnapshotRef = useRef<BootstrappedWebViewSnapshot | null>(null);
  const prevCustomApiBaseRef = useRef<string | null | undefined>(undefined);
  const lastInjectedAuthRef = useRef<{ token: string | null; refreshToken: string | null } | null>(null);
  const lastInjectedTabBarKeyRef = useRef<string | null>(null);

  const clearOverlayState = useCallback(() => setOverlayState(null), []);

  // Hydrate persisted Web theme snapshot before the first WebView paint so overrides never flash on cold start.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const cached = await loadPersistedThemeSnapshot();
        if (cancelled || liveThemeReceivedRef.current || !cached) return;
        lastPersistedThemeRef.current = cached;
        setPage((prev) => (areThemeSnapshotsEqual(prev, cached) ? prev : cached));
        if (typeof cached.glass === "boolean") setGlassEnabled(cached.glass);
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

  useOfflineConversationSnapshot(token, setOfflineSnapshot);

  useEffect(() => {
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
  const start = useMemo(() => (hasToken ? `${origin}/ask` : null), [origin, hasToken]);

  useEffect(() => {
    if (ready && (!token || !start)) hideSplashOnce();
  }, [ready, token, start]);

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

  useEffect(() => {
    if (!initialLoaded || !web.current || prevCustomApiBaseRef.current === customApiBase) return;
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

  const {
    onNavigation,
    onShouldStart,
    onOpenWindow,
    recoverWebViewProcess,
    reconnectWebView,
    handleEscapeToLogin,
  } = useWebViewNavigationAndRecovery({
    origin,
    originRef,
    web,
    canGoBack,
    mainNavigationUrlRef,
    initialLoadedRef,
    webViewErroredRef,
    loadHadErrorRef,
    webSseHealthyRef,
    pendingProcessRecoveryRef,
    recoveringWebViewRef,
    reconnectTimerRef,
    rescheduleFeedPollRef,
    bootstrappedSnapshotRef,
    prevCustomApiBaseRef,
    lastInjectedAuthRef,
    lastInjectedTabBarKeyRef,
    tokenRef,
    refreshTokenRef,
    tokenUpdatedAtRef,
    customApiBaseRef,
    standaloneProfile,
    reconnecting,
    setInitialLoaded,
    setWebViewErrored,
    setReconnecting,
    clearOverlayState,
    clearReconnectTimer,
    syncWebSseHealthToNative,
    reprobeRoute,
    expireAuthSession,
    signOut,
  });

  const recoverWebViewProcessRef = useRef(recoverWebViewProcess);
  recoverWebViewProcessRef.current = recoverWebViewProcess;
  reconnectWebViewRef.current = reconnectWebView;
  const handleReconnect = useCallback(() => reconnectWebView(), [reconnectWebView]);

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
    promptAndExecuteDeepLinkCancel(actionData, {
      getToken: () => tokenRef.current,
      getApiBase: () => activeApiBaseRef.current,
      injectJavaScript: (script) => web.current?.injectJavaScript(script),
    });
  }, []);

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
        web.current.injectJavaScript(buildSinglePathNavigationScript(nav.fullUrl));
      } else {
        pendingUrlRef.current = nav.fullUrl;
      }
    },
    [origin, initialLoaded, promptDeepLinkCancel],
  );
  const handleUrlRef = useRef(handleUrl);
  handleUrlRef.current = handleUrl;

  useDeepLinkSubscriptions(handleUrlRef);

  const { fetchFeedRef, scheduleNextRef, stopTimerRef } = useNotifyFeedPoller({
    ready,
    hasToken,
    activeApiBase,
    tokenRef,
    initialLoadedRef,
    webViewErroredRef,
    webSseHealthyRef,
    rescheduleFeedPollRef,
  });

  useEffect(() => {
    if (!ready || !hasToken) return;
    const unsubResume = subscribeForegroundResume((event) => {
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
      void fetchFeedRef.current(true, event.apiBase);
      scheduleNextRef.current();
      web.current?.injectJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;");
      if (pendingUrlRef.current) {
        const u = pendingUrlRef.current;
        pendingUrlRef.current = null;
        handleUrlRef.current(u);
      }
    });

    const unsubBackground = subscribeAppBackground(() => {
      stopTimerRef.current();
    });
    return () => {
      unsubResume();
      unsubBackground();
    };
  }, [ready, hasToken, subscribeForegroundResume, subscribeAppBackground, fetchFeedRef, scheduleNextRef, stopTimerRef]);

  const onMessage = useCallback(
    (e: WebViewMessageEvent) => {
      try {
        const msg = JSON.parse(e.nativeEvent.data) as WebViewBridgeMessage;
        if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

        // Enforce strict same-origin / bundled-local-page verification for every sensitive bridge command.
        if (PRIVILEGED_BRIDGE_TYPES.has(msg.type) && !isTrustedWebViewOrigin(e.nativeEvent.url, origin)) {
          return;
        }

        dispatchWebViewBridgeMessage(msg, {
          origin,
          activeApiBase,
          getToken: () => tokenRef.current,
          getGlassEnabled: () => glassEnabledRef.current,
          liveActivitySeqRef,
          liveActivityQueueRef,
          onThemeSnapshot: (nextSnapshot, explicitGlass) => {
            liveThemeReceivedRef.current = true;
            setPage((prev) => (areThemeSnapshotsEqual(prev, nextSnapshot) ? prev : nextSnapshot));
            if (typeof explicitGlass === "boolean") setGlassEnabled(explicitGlass);
            if (!areThemeSnapshotsEqual(lastPersistedThemeRef.current, nextSnapshot)) {
              lastPersistedThemeRef.current = nextSnapshot;
              void savePersistedThemeSnapshot(nextSnapshot);
            }
          },
          onOverlayChange: setOverlayState,
          onGlassChange: (enabled) => {
            setGlassEnabled(enabled);
            if (lastPersistedThemeRef.current && lastPersistedThemeRef.current.glass !== enabled) {
              const updated: PersistedThemeSnapshot = { ...lastPersistedThemeRef.current, glass: enabled };
              lastPersistedThemeRef.current = updated;
              void savePersistedThemeSnapshot(updated);
            }
          },
          onRouteChange: setActiveTab,
          onSseStatusChange: (connected) => {
            if (webSseHealthyRef.current !== connected) {
              webSseHealthyRef.current = connected;
              rescheduleFeedPollRef.current?.();
            }
            syncWebSseHealthToNative(initialLoadedRef.current && !webViewErroredRef.current && connected);
          },
          onSwitchServer: (target, reset) => void switchServer(target, reset),
          onSnapshotUpdate: setOfflineSnapshot,
        });
      } catch (err) {
        logMobileDiagIfUnexpected("webview.bridge_message", err, undefined, { ignoreSyntaxError: true });
      }
    },
    [activeApiBase, origin, switchServer, syncWebSseHealthToNative],
  );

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
            if (alt && (await probeOriginReachable(alt))) return true;
          }
        }
        return false;
      },
      reconnect: handleReconnect,
    });
    const unsubBg = subscribeAppBackground(() => stopRecovery());
    return () => {
      stopRecovery();
      unsubBg();
    };
  }, [webViewErrored, reconnecting, handleReconnect, subscribeAppBackground, standaloneProfile]);

  const overlayActive = Boolean(overlayState?.active);
  const tabBarBottom = computeTabBarBottom(insets.bottom, Platform.OS);
  const tabBarHidden = isTabBarHidden({ keyboardVisible, webViewErrored, overlayActive });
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

  useEffect(() => {
    if (!hasToken) {
      bootstrappedSnapshotRef.current = null;
      prevCustomApiBaseRef.current = undefined;
      lastInjectedAuthRef.current = null;
      lastInjectedTabBarKeyRef.current = null;
      return;
    }
    const seeded: BootstrappedWebViewSnapshot = {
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

  const handleSelectTab = useCallback(
    (tabId: MobileTabId, tabPath: string) => {
      setActiveTab(tabId);
      web.current?.injectJavaScript(buildTabPressScript(tabPath, origin));
    },
    [origin],
  );

  const dark = page ? page.dark : t.scheme === "dark";
  const effectiveTheme = getTheme(dark ? "dark" : "light");
  const pageBg = page?.pageBg ?? effectiveTheme.bg;
  const baseTopBarBg = webViewErrored ? pageBg : (page?.topBarBg ?? pageBg);
  const { bg: topBarBg, statusBarIsLight } = resolveStatusBarSpacerBg({ baseTopBarBg, dark, overlayState });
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

  const markFatalWebViewError = () => {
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
  };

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
              lastInjectedTabBarKeyRef.current = bootstrappedSnapshotRef.current?.tabBarKey ?? null;
              const nextUrl = e.nativeEvent?.url;
              if (nextUrl && sameOrigin(nextUrl, originRef.current)) mainNavigationUrlRef.current = nextUrl;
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
              markFatalWebViewError();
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
                markFatalWebViewError();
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
              if (loadedUrl && sameOrigin(loadedUrl, originRef.current)) mainNavigationUrlRef.current = loadedUrl;
              initialLoadedRef.current = true;
              webViewErroredRef.current = false;
              syncWebSseHealthToNative(webSseHealthyRef.current);
              setWebViewErrored(false);
              clearReconnectTimer();
              setReconnecting(false);
              setInitialLoaded(true);
              rescheduleFeedPollRef.current?.();
              hideSplashOnce();

              const curToken = tokenRef.current;
              const curRefresh = refreshTokenRef.current;
              const curCustomApiBase = customApiBaseRef.current;
              const needTokenSync =
                Boolean(curToken) &&
                (lastInjectedAuthRef.current?.token !== curToken ||
                  lastInjectedAuthRef.current?.refreshToken !== curRefresh);
              const needCustomApiBaseSync = prevCustomApiBaseRef.current !== curCustomApiBase;
              if ((needTokenSync || needCustomApiBaseSync) && web.current) {
                if (needTokenSync) lastInjectedAuthRef.current = { token: curToken, refreshToken: curRefresh };
                if (needCustomApiBaseSync) prevCustomApiBaseRef.current = curCustomApiBase;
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
                web.current.injectJavaScript(buildPendingUrlNavigationScript(fullUrl));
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
            <OfflineFallbackView
              pageBg={pageBg}
              insetBottom={insets.bottom}
              effectiveTheme={effectiveTheme}
              offlineTheme={offlineTheme}
              dark={dark}
              surface={surface}
              tabBorder={tabBorder}
              tabActiveColor={tabActiveColor}
              origin={origin}
              standaloneProfile={standaloneProfile}
              routeMode={routeMode}
              offlineSnapshot={offlineSnapshot}
              reconnecting={reconnecting}
              onReconnect={handleReconnect}
              onEscapeToLogin={handleEscapeToLogin}
            />
          ) : null}
        </BlurTargetView>
      </View>
      <FloatingTabBar
        activeTab={activeTab}
        tabBarHidden={tabBarHidden}
        tabBarBottom={tabBarBottom}
        glassEnabled={glassEnabled}
        dark={dark}
        surface={surface}
        tabBorder={tabBorder}
        tabActiveColor={tabActiveColor}
        tabActiveBg={tabActiveBg}
        tabInactiveColor={tabInactiveColor}
        shadowColor={effectiveTheme.shadowColor}
        blurTargetRef={blurTargetRef}
        onSelectTab={handleSelectTab}
      />
    </View>
  );
}
