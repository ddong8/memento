import { useCallback, useEffect } from "react";
import { Alert, AppState, Linking } from "react-native";
import type { WebView, WebViewNavigation, WebViewProps } from "react-native-webview";

import { buildWebViewAuthClearScript, buildWebViewAuthSyncScript } from "./injected-client-helpers";
import { loadLocalSnapshot, SNAPSHOT_CONVOS_KEY } from "./session";
import type { ResolvedRoute, StandaloneProfile } from "./standalone-route";
import {
  isAllowedExternalUrl,
  isAllowedTopFrameBuiltInUrl,
  type OfflineSnapshotItem,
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
  initialLoadedRef: { current: boolean };
  webViewErroredRef: { current: boolean };
  loadHadErrorRef: { current: boolean };
  webSseHealthyRef: { current: boolean };
  pendingProcessRecoveryRef: { current: boolean };
  recoveringWebViewRef: { current: boolean };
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
  setReconnecting: (reconnecting: boolean) => void;
  clearOverlayState: () => void;
  clearReconnectTimer: () => void;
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
  } = opts;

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
      }
      // The page's token expired or signed out: clear ONLY auth token and preserve standalone pairing profile.
      if (isLoginPage(nav.url, origin)) void expireAuthSession();
    },
    [origin, canGoBack, mainNavigationUrlRef, expireAuthSession],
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
    webViewErroredRef.current = true;
    webSseHealthyRef.current = false;
    syncWebSseHealthToNative(false);
    rescheduleFeedPollRef.current?.();
    setInitialLoaded(false);
    setWebViewErrored(true);
    clearOverlayState();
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
        const nextOrigin = resolved?.webOrigin
          ? (resolved.webOrigin.match(/^https?:\/\/[^/]+/i)?.[0] ?? resolved.webOrigin)
          : beforeOrigin;
        if (nextOrigin === beforeOrigin) {
          syncAuthAndReload(beforeOrigin);
        }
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
    clearOverlayState,
    pendingProcessRecoveryRef,
    recoveringWebViewRef,
    originRef,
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
  };
}
