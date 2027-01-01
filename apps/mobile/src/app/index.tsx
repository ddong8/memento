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
  useWindowDimensions,
  View,
} from "react-native";
import { BlurTargetView } from "expo-blur";

const WebViewBlurHost = Platform.OS === "android" ? BlurTargetView : View;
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
  buildAppActiveEventScript,
  buildAppBackgroundEventScript,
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
  resolveOriginSwitchRestoreUrl,
  syncWebViewAfterPhase2Resume,
  syncWebViewAuthOnLoadEnd,
  useOfflineConversationSnapshot,
  useWebViewLivenessProbe,
  useWebViewNavigationAndRecovery,
} from "../lib/use-webview-recovery";
import {
  areThemeSnapshotsEqual,
  buildSinglePathNavigationScript,
  computeIosKeyboardHeight,
  computeTabBarBottom,
  computeTabBarInset,
  handleWebShellForegroundResume,
  isRemoteDesktopPath,
  isTabBarHidden,
  isTrackableLastKnownUrl,
  isTrustedWebViewOrigin,
  LIVENESS_PROBE_MIN_AWAY_MS,
  matchTabForPath,
  MEMENTO_WEBVIEW_STATIC_PROPS,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
  probeOriginReachable,
  resolveKeyboardTransitionDurationMs,
  resolveStatusBarSpacerBg,
  shouldIgnoreWebViewError,
  shouldTreatHttpErrorAsFatal,
  startOfflineRecoveryTimer,
  type MobileTabId,
  type OfflineSnapshotItem,
  type OrientationMode,
  type PersistedThemeSnapshot,
  type WebViewBridgeMessage,
} from "../lib/webview-bridge";
import {
  applyNativeOrientationMode,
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
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const isLandscape = windowWidth > windowHeight;
  const {
    ready, server, apiBase, customApiBase, routeMode, standaloneProfile,
    token, refreshToken, tokenUpdatedAt, signOut, expireAuthSession, switchServer, reprobeRoute,
    subscribeImmediateForeground, subscribeForegroundResume, subscribeAppBackground,
  } = useSession();

  const web = useRef<WebView<object>>(null);
  const blurTargetRef = useRef<ComponentRef<typeof View> | null>(null);
  const canGoBack = useRef(false);
  const pendingUrlRef = useRef<string | null>(null);
  const lastKnownUrlRef = useRef<string | null>(null);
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
  const dispatchedImmediateActiveRef = useRef(false);
  const webSseHealthyRef = useRef(false);
  const lastNativeSseHealthyRef = useRef<boolean | null>(null);
  const pendingProcessRecoveryRef = useRef(false);
  const recoveringWebViewRef = useRef(false);
  const processRecoveringRef = useRef(false);
  const recoveryAttempts = useRef(0);
  const rescheduleFeedPollRef = useRef<(() => void) | null>(null);
  const reconnectWebViewRef = useRef<(opts?: { force?: boolean }) => void>(() => {});
  const standaloneProfileRef = useRef(standaloneProfile);
  standaloneProfileRef.current = standaloneProfile;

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
  const [androidScrolling, setAndroidScrolling] = useState(false);
  const [isRemoteRoute, setIsRemoteRoute] = useState(false);
  const [orientationMode, setOrientationMode] = useState<OrientationMode>("portrait");
  const prevRemoteImmersiveRef = useRef(false);
  const syncRemoteRoute = useCallback((url: string | null | undefined) => {
    if (url) setIsRemoteRoute(isRemoteDesktopPath(url));
  }, []);
  const resetOrientationToPortrait = useCallback(() => {
    setOrientationMode("portrait");
    applyNativeOrientationMode("portrait");
  }, []);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const keyboardVisibleRef = useRef(false);
  keyboardVisibleRef.current = keyboardVisible;
  const [iosKeyboardHeight, setIosKeyboardHeight] = useState(0);
  const lastKeyboardHeightRef = useRef(0);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [webViewErrored, setWebViewErrored] = useState(false);
  const [processRecovering, setProcessRecovering] = useState(false);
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
      applyNativeOrientationMode("portrait");
    };
  }, [clearReconnectTimer, syncWebSseHealthToNative]);

  useOfflineConversationSnapshot(token, setOfflineSnapshot);

  const keyboardDurationRef = useRef<number>(220);
  const keyboardRafRef = useRef<number | null>(null);
  useEffect(() => {
    const cancelKeyboardRaf = () => {
      if (keyboardRafRef.current !== null) {
        cancelAnimationFrame(keyboardRafRef.current);
        keyboardRafRef.current = null;
      }
    };
    const scheduleIosKeyboardUpdate = (nextHeight: number, duration?: number) => {
      if (Platform.OS !== "ios") return;
      const clamped = Math.max(0, nextHeight);
      keyboardDurationRef.current = resolveKeyboardTransitionDurationMs(duration, 220);
      if (clamped === lastKeyboardHeightRef.current) return;
      cancelKeyboardRaf();
      keyboardRafRef.current = requestAnimationFrame(() => {
        keyboardRafRef.current = null;
        if (clamped === lastKeyboardHeightRef.current) return;
        lastKeyboardHeightRef.current = clamped;
        setKeyboardVisible(clamped > 0);
        setIosKeyboardHeight(clamped);
      });
    };
    const showSub = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow", (e: KeyboardEvent) => {
      if (Platform.OS === "ios") {
        scheduleIosKeyboardUpdate(computeIosKeyboardHeight(e.endCoordinates, Dimensions.get("window").height), e.duration);
      } else {
        setKeyboardVisible(Math.max(0, Math.round(e.endCoordinates.height)) > 0);
      }
    });
    const frameSub =
      Platform.OS === "ios"
        ? Keyboard.addListener("keyboardWillChangeFrame", (e: KeyboardEvent) =>
            scheduleIosKeyboardUpdate(computeIosKeyboardHeight(e.endCoordinates, Dimensions.get("window").height), e.duration),
          )
        : null;
    const hideSub = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide", (e: KeyboardEvent) => {
      if (Platform.OS === "ios") scheduleIosKeyboardUpdate(0, e?.duration);
      else setKeyboardVisible(false);
    });
    return () => {
      cancelKeyboardRaf();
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

  const recordLastKnownUrl = useCallback((rawUrl: string | null | undefined) => {
    if (isTrackableLastKnownUrl(rawUrl, originRef.current)) {
      lastKnownUrlRef.current = rawUrl!.trim();
    }
  }, []);

  useEffect(() => {
    if (!initialLoaded || !web.current) return;
    const needToken =
      Boolean(token) &&
      (lastInjectedAuthRef.current?.token !== token || lastInjectedAuthRef.current?.refreshToken !== refreshToken);
    const needCustom = prevCustomApiBaseRef.current !== customApiBase;
    if (!needToken && !needCustom) return;
    if (needToken) lastInjectedAuthRef.current = { token, refreshToken };
    if (needCustom) prevCustomApiBaseRef.current = customApiBase;
    web.current.injectJavaScript(
      buildWebViewAuthSyncScript({
        origin: originRef.current,
        token: needToken ? token : undefined,
        refreshToken: needToken ? refreshToken : undefined,
        customApiBase,
        syncToken: needToken,
        syncCustomApiBase: needCustom,
        updatedAt: tokenUpdatedAtRef.current || Date.now(),
      }),
    );
  }, [initialLoaded, token, refreshToken, customApiBase]);

  const {
    onNavigation, onShouldStart, onOpenWindow, recoverWebViewProcess,
    reconnectWebView, handleEscapeToLogin, clearProcessRecoveryTimer,
  } = useWebViewNavigationAndRecovery({
    origin, originRef, web, canGoBack, mainNavigationUrlRef, pendingUrlRef, lastKnownUrlRef,
    initialLoadedRef, webViewErroredRef, loadHadErrorRef, webSseHealthyRef,
    pendingProcessRecoveryRef, recoveringWebViewRef, processRecoveringRef,
    reconnectTimerRef, rescheduleFeedPollRef, bootstrappedSnapshotRef,
    prevCustomApiBaseRef, lastInjectedAuthRef, lastInjectedTabBarKeyRef,
    tokenRef, refreshTokenRef, tokenUpdatedAtRef, customApiBaseRef,
    standaloneProfile, reconnecting, setInitialLoaded, setWebViewErrored,
    setProcessRecovering, setReconnecting, clearOverlayState, clearReconnectTimer,
    onRecordLastKnownUrl: recordLastKnownUrl, syncWebSseHealthToNative,
    reprobeRoute, expireAuthSession, signOut,
  });

  const recoverWebViewProcessRef = useRef(recoverWebViewProcess);
  recoverWebViewProcessRef.current = recoverWebViewProcess;
  reconnectWebViewRef.current = reconnectWebView;
  const handleReconnect = useCallback(() => reconnectWebView(), [reconnectWebView]);

  const { startLivenessProbe, cancelLivenessProbe, markBridgeAlive } = useWebViewLivenessProbe({
    web, initialLoadedRef, webViewErroredRef, pendingProcessRecoveryRef,
    recoveringWebViewRef, processRecoveringRef, recoverWebViewProcessRef,
  });

  useEffect(() => {
    initialLoadedRef.current = false;
    webViewErroredRef.current = false;
    processRecoveringRef.current = false;
    loadHadErrorRef.current = false;
    mainFrameLoadingRef.current = false;
    mainNavigationUrlRef.current = `${origin}/ask`;
    lastKnownUrlRef.current = null;
    webSseHealthyRef.current = false;
    recoveryAttempts.current = 0;
    syncWebSseHealthToNative(false);
    clearReconnectTimer();
    clearProcessRecoveryTimer();
    cancelLivenessProbe();
    setInitialLoaded(false);
    setWebViewErrored(false);
    setProcessRecovering(false);
    setReconnecting(false);
    setOverlayState(null);
    setAndroidScrolling(false);
    setIsRemoteRoute(false);
    resetOrientationToPortrait();
  }, [origin, clearReconnectTimer, clearProcessRecoveryTimer, cancelLivenessProbe, syncWebSseHealthToNative, resetOrientationToPortrait]);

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

  const resetKeyboardState = useCallback((dismiss: boolean) => {
    if (!keyboardVisibleRef.current && lastKeyboardHeightRef.current <= 0) return;
    if (dismiss) Keyboard.dismiss();
    lastKeyboardHeightRef.current = 0;
    setKeyboardVisible(false);
    setIosKeyboardHeight(0);
  }, []);

  useEffect(() => {
    if (!ready || !hasToken) return;

    const unsubImmediate = subscribeImmediateForeground((event) => {
      dispatchedImmediateActiveRef.current = false;
      if (typeof Keyboard.isVisible === "function" && !Keyboard.isVisible()) {
        resetKeyboardState(false);
      }

      scheduleNextRef.current();
      if (event.isTransientOverlay) return;

      if (pendingProcessRecoveryRef.current && !standaloneProfileRef.current) {
        pendingProcessRecoveryRef.current = false;
        recoveryAttempts.current = 0;
        recoverWebViewProcessRef.current();
        return;
      }

      if (
        web.current &&
        initialLoadedRef.current &&
        !webViewErroredRef.current &&
        !pendingProcessRecoveryRef.current &&
        !recoveringWebViewRef.current &&
        !processRecoveringRef.current
      ) {
        dispatchedImmediateActiveRef.current = true;
        web.current.injectJavaScript(
          buildAppActiveEventScript({
            wasAwayMs: event.wasAwayMs,
            fromBackground: event.fromBackground,
            immediate: true,
          }),
        );
        if (pendingUrlRef.current) {
          const u = pendingUrlRef.current;
          pendingUrlRef.current = null;
          handleUrlRef.current(u);
        }
        if (event.fromBackground && event.wasAwayMs >= LIVENESS_PROBE_MIN_AWAY_MS) {
          startLivenessProbe();
        }
      }
    });

    const unsubResume = subscribeForegroundResume((event) => {
      const resumeResult = handleWebShellForegroundResume({
        pendingProcessRecovery: pendingProcessRecoveryRef.current,
        webViewErrored: webViewErroredRef.current,
        currentOrigin: originRef.current,
        nextRouteWebOrigin: event.route?.webOrigin,
        clearPendingProcessRecovery: () => { pendingProcessRecoveryRef.current = false; },
        recoverWebViewProcess: () => recoverWebViewProcessRef.current(),
        resetRecoveryAttempts: () => { recoveryAttempts.current = 0; },
        reconnect: () => reconnectWebViewRef.current({ force: true }),
      });
      const routeOrigin = event.route?.webOrigin
        ? (event.route.webOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? event.route.webOrigin)
        : originRef.current;
      const originWillSwitch = routeOrigin !== originRef.current;
      if (originWillSwitch && !pendingUrlRef.current) {
        pendingUrlRef.current = resolveOriginSwitchRestoreUrl(lastKnownUrlRef.current, routeOrigin);
      }

      if (!originWillSwitch) {
        syncWebViewAfterPhase2Resume({
          event,
          resumeResult,
          dispatchedImmediateActive: dispatchedImmediateActiveRef.current,
          origin: originRef.current,
          refreshToken: refreshTokenRef.current,
          tokenUpdatedAt: tokenUpdatedAtRef.current,
          web,
          initialLoaded: initialLoadedRef.current,
          lastInjectedAuthRef,
          prevCustomApiBaseRef,
        });
      }
      dispatchedImmediateActiveRef.current = false;

      void fetchFeedRef.current(true, event.apiBase);
      scheduleNextRef.current();
      if (pendingUrlRef.current && resumeResult === "noop" && !originWillSwitch) {
        const u = pendingUrlRef.current;
        pendingUrlRef.current = null;
        handleUrlRef.current(u);
      }
    });

    const unsubBackground = subscribeAppBackground((event) => {
      stopTimerRef.current();
      cancelLivenessProbe();
      if (event.reason === "background") {
        if (web.current && initialLoadedRef.current && !webViewErroredRef.current) {
          web.current.injectJavaScript(buildAppBackgroundEventScript(event.ts));
        }
        resetKeyboardState(true);
      }
    });
    return () => {
      unsubImmediate();
      unsubResume();
      unsubBackground();
    };
  }, [ready, hasToken, subscribeImmediateForeground, subscribeForegroundResume, subscribeAppBackground, fetchFeedRef, scheduleNextRef, stopTimerRef, startLivenessProbe, cancelLivenessProbe, resetKeyboardState]);

  const onMessage = useCallback(
    (e: WebViewMessageEvent) => {
      try {
        const msg = JSON.parse(e.nativeEvent.data) as WebViewBridgeMessage;
        if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

        // Enforce strict same-origin / bundled-local-page verification for every sensitive bridge command.
        const trustedOrigin = isTrustedWebViewOrigin(e.nativeEvent.url, origin);
        if (PRIVILEGED_BRIDGE_TYPES.has(msg.type) && !trustedOrigin) {
          return;
        }
        if (trustedOrigin) {
          markBridgeAlive();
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
          onOrientationChange: setOrientationMode,
          onGlassChange: (enabled) => {
            setGlassEnabled(enabled);
            if (lastPersistedThemeRef.current && lastPersistedThemeRef.current.glass !== enabled) {
              const updated: PersistedThemeSnapshot = { ...lastPersistedThemeRef.current, glass: enabled };
              lastPersistedThemeRef.current = updated;
              void savePersistedThemeSnapshot(updated);
            }
          },
          onRouteChange: setActiveTab,
          onRouteHrefChange: (href) => {
            syncRemoteRoute(href);
            recordLastKnownUrl(href.startsWith("/") ? `${originRef.current}${href}` : href);
          },
          onPong: cancelLivenessProbe,
          onScrollActivityChange: Platform.OS === "android" ? setAndroidScrolling : undefined,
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
    [activeApiBase, origin, switchServer, syncWebSseHealthToNative, cancelLivenessProbe, markBridgeAlive, recordLastKnownUrl, syncRemoteRoute],
  );

  useEffect(() => {
    if (!webViewErrored) {
      recoveryAttempts.current = 0;
      return;
    }
    if (reconnecting) return;
    const stopRecovery = startOfflineRecoveryTimer({
      getRecoveryAttempts: () => recoveryAttempts.current,
      incrementRecoveryAttempts: () => { recoveryAttempts.current += 1; },
      resetRecoveryAttempts: () => { recoveryAttempts.current = 0; },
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
    return () => { stopRecovery(); unsubBg(); };
  }, [webViewErrored, reconnecting, handleReconnect, subscribeAppBackground, standaloneProfile]);

  const isRemoteImmersive = Boolean(overlayState?.immersive) || isRemoteRoute;
  useEffect(() => {
    const wasRemote = prevRemoteImmersiveRef.current;
    prevRemoteImmersiveRef.current = isRemoteImmersive;
    if (webViewErrored || (wasRemote && !isRemoteImmersive) || (!isRemoteImmersive && orientationMode !== "portrait")) {
      resetOrientationToPortrait();
    }
  }, [isRemoteImmersive, webViewErrored, orientationMode, resetOrientationToPortrait]);

  const overlayActive = Boolean(overlayState?.active) || isRemoteRoute;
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
  const { bg: resolvedTopBarBg, statusBarIsLight: resolvedStatusBarIsLight } = resolveStatusBarSpacerBg({
    baseTopBarBg,
    dark,
    overlayState,
  });
  const hideStatusBar = isRemoteImmersive && isLandscape;
  const topBarBg = isRemoteImmersive && !webViewErrored ? (overlayState?.bg ?? "#0B0D10") : resolvedTopBarBg;
  const statusBarIsLight = isRemoteImmersive && !webViewErrored ? true : resolvedStatusBarIsLight;
  const shellBg = isRemoteImmersive && !webViewErrored ? "#0B0D10" : pageBg;
  const desiredStatusBarStyle: "light" | "dark" =
    !ready || !themeHydrated ? (dark ? "light" : "dark") : statusBarIsLight ? "light" : "dark";
  const bootStackScreenOptions = useMemo(
    () => ({ statusBarStyle: desiredStatusBarStyle, statusBarHidden: false }),
    [desiredStatusBarStyle],
  );
  const stackScreenOptions = useMemo(
    () => ({ statusBarStyle: desiredStatusBarStyle, statusBarHidden: hideStatusBar }),
    [desiredStatusBarStyle, hideStatusBar],
  );

  if (ready && (!token || !start)) return <Redirect href="/login" />;
  if (!ready || !themeHydrated) {
    const bootBg = page?.pageBg ?? effectiveTheme.bg;
    const bootAccent = page?.accent ?? effectiveTheme.accent;
    return (
      <View style={{ flex: 1, backgroundColor: bootBg }}>
        <Stack.Screen options={bootStackScreenOptions} />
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
    processRecoveringRef.current = false;
    webSseHealthyRef.current = false;
    syncWebSseHealthToNative(false);
    setWebViewErrored(true);
    setProcessRecovering(false);
    clearReconnectTimer();
    clearProcessRecoveryTimer();
    cancelLivenessProbe();
    setReconnecting(false);
    setOverlayState(null);
    setAndroidScrolling(false);
    setIsRemoteRoute(false);
    resetOrientationToPortrait();
    rescheduleFeedPollRef.current?.();
    hideSplashOnce();
  };

  return (
    <View style={{ flex: 1, backgroundColor: shellBg }}>
      <Stack.Screen options={stackScreenOptions} />
      <StatusBar style={desiredStatusBarStyle} hidden={hideStatusBar} />
      <View style={{ height: hideStatusBar ? 0 : insets.top, backgroundColor: topBarBg }} />
      <View style={{ flex: 1, marginBottom: Platform.OS === "ios" ? iosKeyboardHeight : 0 }}>
        <WebViewBlurHost ref={Platform.OS === "android" ? blurTargetRef : undefined} style={{ flex: 1 }}>
          <WebView<object>
            {...MEMENTO_WEBVIEW_STATIC_PROPS}
            pullToRefreshEnabled={!isRemoteImmersive && false}
            bounces={!isRemoteImmersive}
            allowsBackForwardNavigationGestures={!isRemoteImmersive}
            key={origin}
            ref={web}
            source={{ uri: start }}
            containerStyle={{ flex: 1, backgroundColor: shellBg }}
            style={{ flex: 1, backgroundColor: shellBg }}
            applicationNameForUserAgent={USER_AGENT_SUFFIX}
            injectedJavaScriptBeforeContentLoaded={frozenBeforeContentLoadedScript}
            onMessage={onMessage}
            onNavigationStateChange={(nav) => {
              onNavigation(nav);
              if (nav.url && sameOrigin(nav.url, originRef.current)) syncRemoteRoute(nav.url);
            }}
            onShouldStartLoadWithRequest={onShouldStart}
            onOpenWindow={(e) => onOpenWindow(e.nativeEvent.targetUrl)}
            onContentProcessDidTerminate={recoverWebViewProcess}
            onRenderProcessGone={recoverWebViewProcess}
            onLoadStart={(e) => {
              loadHadErrorRef.current = false;
              mainFrameLoadingRef.current = true;
              lastInjectedTabBarKeyRef.current = bootstrappedSnapshotRef.current?.tabBarKey ?? null;
              const nextUrl = e.nativeEvent?.url;
              if (nextUrl && sameOrigin(nextUrl, originRef.current)) {
                mainNavigationUrlRef.current = nextUrl;
                recordLastKnownUrl(nextUrl);
                syncRemoteRoute(nextUrl);
              }
              setOverlayState(null);
              setAndroidScrolling(false);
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
              if (loadedUrl && sameOrigin(loadedUrl, originRef.current)) {
                mainNavigationUrlRef.current = loadedUrl;
                recordLastKnownUrl(loadedUrl);
                syncRemoteRoute(loadedUrl);
              }
              initialLoadedRef.current = true;
              webViewErroredRef.current = false;
              processRecoveringRef.current = false;
              syncWebSseHealthToNative(webSseHealthyRef.current);
              setWebViewErrored(false);
              setProcessRecovering(false);
              clearReconnectTimer();
              clearProcessRecoveryTimer();
              cancelLivenessProbe();
              setReconnecting(false);
              setInitialLoaded(true);
              rescheduleFeedPollRef.current?.();
              hideSplashOnce();

              syncWebViewAuthOnLoadEnd({
                origin: originRef.current,
                token: tokenRef.current,
                refreshToken: refreshTokenRef.current,
                customApiBase: customApiBaseRef.current,
                tokenUpdatedAt: tokenUpdatedAtRef.current,
                web,
                lastInjectedAuthRef,
                prevCustomApiBaseRef,
              });
              const nextTabBarKey = tabBarLayoutKey(tabBarLayoutRef.current);
              if (lastInjectedTabBarKeyRef.current !== nextTabBarKey && web.current) {
                lastInjectedTabBarKeyRef.current = nextTabBarKey;
                web.current.injectJavaScript(tabBarInsetScript(tabBarLayoutRef.current));
              }
              if (pendingUrlRef.current && web.current) {
                const fullUrl = pendingUrlRef.current;
                pendingUrlRef.current = null;
                if (fullUrl !== loadedUrl) {
                  web.current.injectJavaScript(buildPendingUrlNavigationScript(fullUrl));
                }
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
          {processRecovering && !webViewErrored ? (
            <SplashHandoffView
              bg={pageBg}
              accent={tabActiveColor}
              labelColor={effectiveTheme.fg3}
              dark={dark}
              absolute
              label="正在恢复…"
            />
          ) : null}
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
        </WebViewBlurHost>
      </View>
      <FloatingTabBar
        activeTab={activeTab}
        tabBarHidden={tabBarHidden}
        tabBarBottom={tabBarBottom}
        transitionDurationMs={keyboardDurationRef.current}
        glassEnabled={glassEnabled}
        suspendAndroidBlur={androidScrolling}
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
