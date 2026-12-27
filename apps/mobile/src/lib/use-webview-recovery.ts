import { useCallback, useEffect, useRef } from "react";
import { Alert, AppState, Linking } from "react-native";
import type { WebView, WebViewNavigation, WebViewProps } from "react-native-webview";

import {
  buildAppActiveEventScript,
  buildWakeStreamEventScript,
  buildWebViewAuthClearScript,
  buildWebViewAuthSyncScript,
  buildWebViewLivenessPingScript,
} from "./injected-client-helpers";
import { loadLocalSnapshot, SNAPSHOT_CONVOS_KEY } from "./session";
import type { ForegroundResumeEvent } from "./session-helpers";
import type { ResolvedRoute, StandaloneProfile } from "./standalone-route";
import {
  buildProcessRecoveryRestoreUrl,
  isAllowedExternalUrl,
  isAllowedTopFrameBuiltInUrl,
  LIVENESS_PROBE_TIMEOUT_MS,
  type OfflineSnapshotItem,
  type WebShellForegroundResumeResult,
} from "./webview-bridge";
import { isLoginPage, sameOrigin } from "./webview-message-handler";

export type ShouldStartLoadRequest = Parameters<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>[0];

export interface BootstrappedWebViewSnapshot {
  origin: string;
  token: string | null;
  refreshToken: string | null;
  customApiBase: string | null;
  tabBarKey: string;
}

/** Loads cached offline conversation snapshot from document storage whenever a user token is present. */
export function useOfflineConversationSnapshot(
  token: string | null,
  setOfflineSnapshot: (items: OfflineSnapshotItem[] | null) => void,
): void {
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
  }, [token, setOfflineSnapshot]);
}

/**
 * Encapsulates WebView navigation guards (same-origin / login expiry / external URL allowlist),
 * process-termination recovery, manual/auto reconnect, and escape-to-login confirmation.
 */
export function useWebViewNavigationAndRecovery(opts: {
  origin: string;
  originRef: { current: string };
  web: { current: WebView<object> | null };
  canGoBack: { current: boolean };
  mainNavigationUrlRef: { current: string | null };
  pendingUrlRef: { current: string | null };
  lastKnownUrlRef: { current: string | null };
  initialLoadedRef: { current: boolean };
  webViewErroredRef: { current: boolean };
  loadHadErrorRef: { current: boolean };
  webSseHealthyRef: { current: boolean };
  pendingProcessRecoveryRef: { current: boolean };
  recoveringWebViewRef: { current: boolean };
  processRecoveringRef: { current: boolean };
  reconnectTimerRef: { current: ReturnType<typeof setTimeout> | null };
  rescheduleFeedPollRef: { current: (() => void) | null };
  bootstrappedSnapshotRef: { current: BootstrappedWebViewSnapshot | null };
  prevCustomApiBaseRef: { current: string | null | undefined };
  lastInjectedAuthRef: { current: { token: string | null; refreshToken: string | null } | null };
  lastInjectedTabBarKeyRef: { current: string | null };
  tokenRef: { current: string | null };
  refreshTokenRef: { current: string | null };
  tokenUpdatedAtRef: { current: number };
  customApiBaseRef: { current: string | null };
  standaloneProfile: StandaloneProfile | null;
  reconnecting: boolean;
  setInitialLoaded: (loaded: boolean) => void;
  setWebViewErrored: (errored: boolean) => void;
  setProcessRecovering: (recovering: boolean) => void;
  setReconnecting: (reconnecting: boolean) => void;
  clearOverlayState: () => void;
  clearReconnectTimer: () => void;
  onRecordLastKnownUrl: (url: string | null | undefined) => void;
  syncWebSseHealthToNative: (healthy: boolean) => void;
  reprobeRoute: () => Promise<ResolvedRoute | null>;
  expireAuthSession: () => Promise<void>;
  signOut: () => Promise<void>;
}) {
  const {
    origin,
    originRef,
    web,
    canGoBack,
    mainNavigationUrlRef,
    pendingUrlRef,
    lastKnownUrlRef,
    initialLoadedRef,
    webViewErroredRef,
    loadHadErrorRef,
    webSseHealthyRef,
    pendingProcessRecoveryRef,
    recoveringWebViewRef,
    processRecoveringRef,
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
    setProcessRecovering,
    setReconnecting,
    clearOverlayState,
    clearReconnectTimer,
    onRecordLastKnownUrl,
    syncWebSseHealthToNative,
    reprobeRoute,
    expireAuthSession,
    signOut,
  } = opts;

  const processRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearProcessRecoveryTimer = useCallback(() => {
    if (processRecoveryTimerRef.current) {
      clearTimeout(processRecoveryTimerRef.current);
      processRecoveryTimerRef.current = null;
    }
  }, []);

  const armProcessRecoveryTimer = useCallback(() => {
    clearProcessRecoveryTimer();
    processRecoveryTimerRef.current = setTimeout(() => {
      processRecoveryTimerRef.current = null;
      if (processRecoveringRef.current && !initialLoadedRef.current) {
        processRecoveringRef.current = false;
        setProcessRecovering(false);
        webViewErroredRef.current = true;
        setWebViewErrored(true);
      }
    }, 12_000);
  }, [clearProcessRecoveryTimer, processRecoveringRef, initialLoadedRef, setProcessRecovering, webViewErroredRef, setWebViewErrored]);

  useEffect(() => () => clearProcessRecoveryTimer(), [clearProcessRecoveryTimer]);

  const syncAuthAndReload = useCallback(
    (targetOrigin: string) => {
      const seeded = bootstrappedSnapshotRef.current;
      prevCustomApiBaseRef.current = seeded ? seeded.customApiBase : undefined;
      lastInjectedAuthRef.current = seeded ? { token: seeded.token, refreshToken: seeded.refreshToken } : null;
      lastInjectedTabBarKeyRef.current = seeded ? seeded.tabBarKey : null;
      if (tokenRef.current) {
        web.current?.injectJavaScript(
          buildWebViewAuthSyncScript({
            origin: targetOrigin,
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
    },
    [
      bootstrappedSnapshotRef,
      prevCustomApiBaseRef,
      lastInjectedAuthRef,
      lastInjectedTabBarKeyRef,
      tokenRef,
      refreshTokenRef,
      customApiBaseRef,
      tokenUpdatedAtRef,
      web,
    ],
  );

  const onNavigation = useCallback(
    (nav: WebViewNavigation) => {
      canGoBack.current = nav.canGoBack;
      if (nav.url && sameOrigin(nav.url, origin)) {
        mainNavigationUrlRef.current = nav.url;
        onRecordLastKnownUrl(nav.url);
      }
      // The page's token expired or signed out: clear ONLY auth token and preserve standalone pairing profile.
      if (isLoginPage(nav.url, origin)) void expireAuthSession();
    },
    [origin, canGoBack, mainNavigationUrlRef, onRecordLastKnownUrl, expireAuthSession],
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
    [origin, web],
  );

  const recoverWebViewProcess = useCallback(() => {
    initialLoadedRef.current = false;
    webSseHealthyRef.current = false;
    syncWebSseHealthToNative(false);
    rescheduleFeedPollRef.current?.();
    setInitialLoaded(false);
    clearOverlayState();
    // Show a calm SplashHandoffView cover instead of flashing the offline error screen on OS process eviction.
    processRecoveringRef.current = true;
    setProcessRecovering(true);
    // Defer process recovery if the OS killed WebView while app is backgrounded; resume seamlessly on foreground.
    if (AppState.currentState !== "active") {
      pendingProcessRecoveryRef.current = true;
      return;
    }
    if (recoveringWebViewRef.current) return;
    recoveringWebViewRef.current = true;
    pendingProcessRecoveryRef.current = false;
    armProcessRecoveryTimer();
    const beforeOrigin = originRef.current;
    void (async () => {
      try {
        const resolved = standaloneProfile ? await reprobeRoute() : null;
        const nextOrigin = resolved?.webOrigin
          ? (resolved.webOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? resolved.webOrigin)
          : beforeOrigin;
        if (!pendingUrlRef.current) {
          pendingUrlRef.current = buildProcessRecoveryRestoreUrl(lastKnownUrlRef.current, nextOrigin);
        }
        if (nextOrigin === beforeOrigin) {
          syncAuthAndReload(beforeOrigin);
        }
      } catch {
        clearProcessRecoveryTimer();
        processRecoveringRef.current = false;
        setProcessRecovering(false);
        webViewErroredRef.current = true;
        setWebViewErrored(true);
      } finally {
        recoveringWebViewRef.current = false;
      }
    })();
  }, [
    initialLoadedRef,
    webViewErroredRef,
    webSseHealthyRef,
    syncWebSseHealthToNative,
    rescheduleFeedPollRef,
    setInitialLoaded,
    setWebViewErrored,
    processRecoveringRef,
    setProcessRecovering,
    clearOverlayState,
    pendingProcessRecoveryRef,
    recoveringWebViewRef,
    armProcessRecoveryTimer,
    clearProcessRecoveryTimer,
    originRef,
    pendingUrlRef,
    lastKnownUrlRef,
    standaloneProfile,
    reprobeRoute,
    syncAuthAndReload,
  ]);

  const reconnectWebView = useCallback(
    (optsArg?: { force?: boolean }) => {
      if (reconnecting && !optsArg?.force) return;
      setReconnecting(true);
      loadHadErrorRef.current = false;
      clearReconnectTimer();
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        setReconnecting(false);
      }, 15_000);
      const beforeOrigin = originRef.current;
      void (async () => {
        try {
          if (standaloneProfile) {
            const resolved = await reprobeRoute();
            const nextOrigin = resolved?.webOrigin
              ? (resolved.webOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? resolved.webOrigin)
              : beforeOrigin;
            if (nextOrigin === beforeOrigin) {
              syncAuthAndReload(beforeOrigin);
            }
          } else {
            syncAuthAndReload(beforeOrigin);
          }
        } catch {
          clearReconnectTimer();
          setReconnecting(false);
        }
      })();
    },
    [
      reconnecting,
      setReconnecting,
      loadHadErrorRef,
      clearReconnectTimer,
      reconnectTimerRef,
      originRef,
      standaloneProfile,
      reprobeRoute,
      syncAuthAndReload,
    ],
  );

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
  }, [standaloneProfile, clearReconnectTimer, setReconnecting, web, originRef, signOut]);

  return {
    onNavigation,
    onShouldStart,
    onOpenWindow,
    recoverWebViewProcess,
    reconnectWebView,
    handleEscapeToLogin,
    clearProcessRecoveryTimer,
  };
}

/**
 * Lightweight JS bridge liveness probe after long background stays (>15s).
 * Sends a single `{ type: "pong", id }` ping and triggers seamless process recovery if the WebView
 * stays silent for 3.5s while still active in the foreground.
 */
export function useWebViewLivenessProbe(opts: {
  web: { current: WebView<object> | null };
  initialLoadedRef: { current: boolean };
  webViewErroredRef: { current: boolean };
  pendingProcessRecoveryRef: { current: boolean };
  recoveringWebViewRef: { current: boolean };
  processRecoveringRef: { current: boolean };
  recoverWebViewProcessRef: { current: () => void };
}) {
  const {
    web,
    initialLoadedRef,
    webViewErroredRef,
    pendingProcessRecoveryRef,
    recoveringWebViewRef,
    processRecoveringRef,
    recoverWebViewProcessRef,
  } = opts;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const pendingIdRef = useRef<number | null>(null);

  const cancelLivenessProbe = useCallback(() => {
    pendingIdRef.current = null;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const markBridgeAlive = useCallback(() => {
    if (pendingIdRef.current !== null) {
      cancelLivenessProbe();
    }
  }, [cancelLivenessProbe]);

  const startLivenessProbe = useCallback(() => {
    if (
      !web.current ||
      !initialLoadedRef.current ||
      webViewErroredRef.current ||
      pendingProcessRecoveryRef.current ||
      recoveringWebViewRef.current ||
      processRecoveringRef.current
    ) {
      return;
    }
    cancelLivenessProbe();
    const pingId = ++seqRef.current;
    pendingIdRef.current = pingId;
    web.current.injectJavaScript(buildWebViewLivenessPingScript(pingId));
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (
        pendingIdRef.current === pingId &&
        AppState.currentState === "active" &&
        initialLoadedRef.current &&
        !webViewErroredRef.current &&
        !recoveringWebViewRef.current
      ) {
        pendingIdRef.current = null;
        recoverWebViewProcessRef.current();
      }
    }, LIVENESS_PROBE_TIMEOUT_MS);
  }, [
    web,
    initialLoadedRef,
    webViewErroredRef,
    pendingProcessRecoveryRef,
    recoveringWebViewRef,
    processRecoveringRef,
    recoverWebViewProcessRef,
    cancelLivenessProbe,
  ]);

  useEffect(() => () => cancelLivenessProbe(), [cancelLivenessProbe]);

  return { startLivenessProbe, cancelLivenessProbe, markBridgeAlive };
}

/**
 * Phase-2 foreground resume WebView synchronizer:
 * - Only injects auth / customApiBase updates and dispatches `memento_wake_stream` when token or API base truly changed.
 * - Never sends a duplicate `memento_app_active` when Phase-1 immediate wakeup already notified the page.
 */
export function syncWebViewAfterPhase2Resume(opts: {
  event: ForegroundResumeEvent;
  resumeResult: WebShellForegroundResumeResult;
  dispatchedImmediateActive: boolean;
  origin: string;
  refreshToken: string | null;
  tokenUpdatedAt: number;
  web: { current: WebView<object> | null };
  initialLoaded: boolean;
  lastInjectedAuthRef: { current: { token: string | null; refreshToken: string | null } | null };
  prevCustomApiBaseRef: { current: string | null | undefined };
}): void {
  const { event, resumeResult, dispatchedImmediateActive, origin, refreshToken, tokenUpdatedAt, web, initialLoaded } = opts;
  if (!web.current || !initialLoaded) return;

  const authChanged =
    Boolean(event.token) &&
    (opts.lastInjectedAuthRef.current?.token !== event.token ||
      opts.lastInjectedAuthRef.current?.refreshToken !== refreshToken);
  const customApiChanged = Boolean(event.route && opts.prevCustomApiBaseRef.current !== event.route.customApiBase);
  const apiChanged = Boolean(event.apiBaseChanged) || customApiChanged;

  if (authChanged || customApiChanged) {
    if (authChanged) opts.lastInjectedAuthRef.current = { token: event.token, refreshToken };
    if (customApiChanged && event.route) opts.prevCustomApiBaseRef.current = event.route.customApiBase;
    web.current.injectJavaScript(
      buildWebViewAuthSyncScript({
        origin,
        token: authChanged ? event.token : undefined,
        refreshToken: authChanged ? refreshToken : undefined,
        customApiBase: customApiChanged && event.route ? event.route.customApiBase : undefined,
        syncToken: authChanged,
        syncCustomApiBase: customApiChanged,
        updatedAt: tokenUpdatedAt || Date.now(),
      }),
    );
  }
  if (authChanged || apiChanged) {
    web.current.injectJavaScript(buildWakeStreamEventScript({ force: true, wasAwayMs: event.wasAwayMs ?? 0 }));
  } else if (!dispatchedImmediateActive && resumeResult === "noop") {
    web.current.injectJavaScript(
      buildAppActiveEventScript({
        wasAwayMs: event.wasAwayMs ?? 0,
        fromBackground: event.fromBackground ?? true,
        immediate: false,
      }),
    );
  }
}

/** Rebase `lastKnownUrl` onto a newly resolved origin after a standalone route switch (e.g. LAN -> Relay). */
export function resolveOriginSwitchRestoreUrl(
  lastKnownUrl: string | null,
  nextRouteWebOrigin: string | null | undefined,
): string | null {
  if (!lastKnownUrl || !nextRouteWebOrigin) return null;
  const nextOrigin = nextRouteWebOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? nextRouteWebOrigin;
  try {
    const prev = new URL(lastKnownUrl);
    return buildProcessRecoveryRestoreUrl(`${prev.pathname}${prev.search}`, nextOrigin);
  } catch {
    return null;
  }
}

/** Sync any auth / customApiBase deltas that arrived while the WebView was loading. */
export function syncWebViewAuthOnLoadEnd(opts: {
  origin: string;
  token: string | null;
  refreshToken: string | null;
  customApiBase: string | null;
  tokenUpdatedAt: number;
  web: { current: WebView<object> | null };
  lastInjectedAuthRef: { current: { token: string | null; refreshToken: string | null } | null };
  prevCustomApiBaseRef: { current: string | null | undefined };
}): void {
  const { origin, token, refreshToken, customApiBase, tokenUpdatedAt, web, lastInjectedAuthRef, prevCustomApiBaseRef } = opts;
  if (!web.current) return;
  const needTokenSync =
    Boolean(token) &&
    (lastInjectedAuthRef.current?.token !== token || lastInjectedAuthRef.current?.refreshToken !== refreshToken);
  const needCustomApiBaseSync = prevCustomApiBaseRef.current !== customApiBase;
  if (!needTokenSync && !needCustomApiBaseSync) return;
  if (needTokenSync) lastInjectedAuthRef.current = { token, refreshToken };
  if (needCustomApiBaseSync) prevCustomApiBaseRef.current = customApiBase;
  web.current.injectJavaScript(
    buildWebViewAuthSyncScript({
      origin,
      token: needTokenSync ? token : undefined,
      refreshToken: needTokenSync ? refreshToken : undefined,
      customApiBase,
      syncToken: needTokenSync,
      syncCustomApiBase: needCustomApiBaseSync,
      updatedAt: tokenUpdatedAt || Date.now(),
    }),
  );
}
