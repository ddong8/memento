import Constants from "expo-constants";
import { Redirect } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  type AppStateStatus,
  BackHandler,
  Keyboard,
  type KeyboardEvent,
  LayoutAnimation,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Settings,
  Share,
  StyleSheet,
  Text,
  UIManager,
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
import { isPairingDeepLink, parseDeepLinkAction, subscribeDeepLinkTarget } from "../lib/deeplink";
import { shareRemoteFileNatively } from "../lib/file-share";
import { isRecentlyNotified, markAsNotified, triggerLocalNotification } from "../lib/notifications";
import { loadLocalSnapshot, saveLocalSnapshot, SNAPSHOT_CONVOS_KEY, useSession } from "../lib/session";
import { routeModeLabel } from "../lib/standalone-route";
import { getTheme, useTheme } from "../lib/theme";
import {
  advanceFeedCursor,
  blendColorWithBlack,
  buildSinglePathNavigationScript,
  computeTabBarBottom,
  computeTabBarInset,
  extractNotificationTargetUrl,
  FULL_TAB_BAR_HEIGHT,
  isTrustedWebViewOrigin,
  nextMonotonicLiveActivitySeq,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
  resolveNotifyFeedPollIntervalMs,
  type OfflineSnapshotItem,
  type ServerFeedItem,
  type WebViewBridgeMessage,
} from "../lib/webview-bridge";

if (Platform.OS === "android" && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

type TabId = "ask" | "memory" | "daily" | "inbox" | "profile";

const TABS: Array<{ id: TabId; label: string; icon: IconName; path: string }> = [
  { id: "ask", label: "AI 执事", icon: "message", path: "/ask" },
  { id: "memory", label: "认知大脑", icon: "brain", path: "/memory" },
  { id: "daily", label: "作息节律", icon: "clock", path: "/daily" },
  { id: "inbox", label: "工作待办", icon: "layers", path: "/inbox" },
  { id: "profile", label: "个人中心", icon: "user", path: "/profile" },
];

// The web app is the interface, elevated with iOS/Android native haptic feedback,
// fluid momentum scrolling, and custom micro-interactions to deliver a true native feel.
// Android runs this from onPageStarted, sometimes before <html> exists: touching document.documentElement then
// threw and none of the helpers (tab bar classes, haptics, theme sync) got installed. Wait for <html> first.
const INJECTED_CLIENT_HELPERS = `(() => {
 const __mementoInstall = () => {
  document.documentElement.classList.add("memento-native-shell", "memento-glass-tabbar");
  if (window.__memento_native_helpers_installed) return;
  window.__memento_native_helpers_installed = true;

  // 1. Theme & glass tracking (sync exact active skin CSS variables so top status bar & bottom tab bar match 1:1)
  const postTheme = () => {
    const root = document.documentElement;
    const isDark = root.getAttribute("data-theme") === "dark" || (root.getAttribute("data-theme") !== "light" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const cs = window.getComputedStyle ? window.getComputedStyle(root) : null;
    const pick = (k, fb) => (cs && cs.getPropertyValue(k) ? cs.getPropertyValue(k).trim() : "") || fb;
    const surface = pick("--aurora-surface-solid", isDark ? "#191D2A" : "#FFFFFF");
    const pageBg = pick("--aurora-bg", isDark ? "#10121B" : "#F7F9FC");
    const border = pick("--aurora-border-strong", isDark ? "rgba(255, 255, 255, 0.16)" : "rgba(24, 18, 42, 0.14)");
    const accent = pick("--aurora-accent", isDark ? "#A78BFA" : "#6246C9");
    const accentSoft = pick("--aurora-accent-soft", isDark ? "rgba(167, 139, 250, 0.15)" : "rgba(98, 70, 201, 0.10)");
    const fg = pick("--aurora-fg2", isDark ? "#CDD4E3" : "#343D52");
    let glass = root.getAttribute("data-glass") !== "off";
    try { if (localStorage.getItem("dr_glass") === "off") glass = false; } catch (e) {}
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "theme", bg: surface, pageBg, surface, border, accent, accentSoft, fg, dark: isDark, glass }));
    }
  };
  postTheme();
  let lastOverlayActive = false;
  const syncOverlay = () => {
    const root = document.documentElement;
    const val = (root.getAttribute("data-overlay") || "").trim().toLowerCase();
    const active = val === "1" || val === "true" || val === "dim" || val === "dark";
    if (active === lastOverlayActive) return;
    lastOverlayActive = active;
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "overlay", active, dark: active ? true : undefined }));
    }
  };
  syncOverlay();
  new MutationObserver(() => {
    postTheme();
    syncOverlay();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-skin", "data-glass", "data-overlay"] });

  // 2. Apple Taptic Engine Native Haptics Bridge
  window.__memento_haptic = function(style) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: "haptic", style: style || "light" }));
      }
    } catch (e) {}
  };

  // 3. Native Share Bridge
  if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
    window.navigator.share = function(data) {
      try {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: "share",
          url: (data && data.url) || "",
          title: (data && data.title) || "",
          text: (data && data.text) || "",
        }));
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    };
  }

  // 4. Global touch event delegation: automatically fire native haptic vibration on button / tab taps
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  window.addEventListener("touchstart", function(e) {
    if (e.touches && e.touches[0]) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchStartTime = Date.now();
    }
  }, { passive: true });

  window.addEventListener("touchend", function(e) {
    const dt = Date.now() - touchStartTime;
    if (dt < 450 && e.changedTouches && e.changedTouches[0]) {
      const dx = Math.abs(e.changedTouches[0].clientX - touchStartX);
      const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
      if (dx < 12 && dy < 12) {
        const t = e.target;
        const el = t && t.closest ? t.closest("button, a, [role='button'], [role='tab'], input[type='checkbox'], input[type='radio'], input[type='submit'], select") : null;
        if (el) {
          const role = el.getAttribute("role");
          const isTab = role === "tab" || (el.className && typeof el.className === "string" && el.className.indexOf("tab") !== -1);
          window.__memento_haptic(isTab ? "selection" : "light");
        }
      }
    }
  }, { passive: true });

  // 5. Inject Ultra-Native iOS Styles to completely eliminate browser artifacts
  const nativeStyle = document.createElement("style");
  nativeStyle.innerHTML = \`
    *, *::before, *::after {
      -webkit-tap-highlight-color: transparent !important;
      -webkit-touch-callout: none !important;
    }
    html, body {
      -webkit-font-smoothing: antialiased !important;
      -moz-osx-font-smoothing: grayscale !important;
      text-rendering: auto !important;
      max-width: 100vw !important;
      width: 100% !important;
      overflow-x: hidden !important;
      -webkit-text-size-adjust: 100% !important;
    }
    /* The page (viewport) only, not body: overflow-x: hidden makes body a scroll container too, and
       on Android a vertical swipe goes to body first; with overscroll none there it never reaches the
       page, so pages that scroll as a whole (overview, profile, ...) can't be scrolled at all. */
    html {
      overscroll-behavior-y: none !important;
    }
    input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]):not([type="hidden"]):not([type="button"]):not([type="submit"]):not([data-compact-input]):not([data-compact-input] *):not([data-compact-filter]):not([data-compact-filter] *):not(.ask-footer-extras input),
    textarea:not([data-compact-input]):not([data-compact-input] *),
    select:not([data-compact-input]):not([data-compact-input] *):not([data-compact-filter]):not([data-compact-filter] *):not(.ask-footer-extras select) {
      font-size: 16px;
      max-width: 100%;
    }
    .ask-footer-extras {
      overflow-x: hidden !important;
    }
    .ask-footer-extras select, .ask-footer-extras input {
      font-size: 12px;
      min-width: 0;
    }
    body {
      -webkit-user-select: none !important;
      user-select: none !important;
    }
    p, pre, code, [data-selectable], .selectable, .prose, input, textarea {
      -webkit-user-select: text !important;
      user-select: text !important;
      -webkit-touch-callout: default !important;
    }
    pre {
      white-space: pre-wrap;
      word-break: break-word;
    }
    button:active:not(:disabled),
    [role="button"]:active,
    .btn:active,
    nav a:active {
      transform: scale(0.975) !important;
      transition: transform 0.08s cubic-bezier(0.25, 1, 0.5, 1) !important;
      opacity: 0.9 !important;
    }
    ::-webkit-scrollbar {
      display: none !important;
      width: 0 !important;
      height: 0 !important;
    }
  \`;
  (document.head || document.documentElement).appendChild(nativeStyle);

  // 6. Viewport scale lock: permanently prevent iOS keyboard auto-zoom
  let vMeta = document.querySelector('meta[name="viewport"]');
  if (!vMeta) {
    vMeta = document.createElement('meta');
    vMeta.name = 'viewport';
    (document.head || document.documentElement).appendChild(vMeta);
  }
  vMeta.content = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover';

  // 7. Route tracking for native TabBar synchronization
  const postRoute = () => {
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "route", path: window.location.pathname }));
    }
  };
  postRoute();

  const wrapHistory = (method) => {
    const orig = history[method];
    return function(...args) {
      const ret = orig.apply(this, args);
      postRoute();
      return ret;
    };
  };
  history.pushState = wrapHistory("pushState");
  history.replaceState = wrapHistory("replaceState");
  window.addEventListener("popstate", postRoute);
  // 8. Robust Alert Fallback Bridge: forward to native Alert directly so original message is never swallowed when notification permission is off
  window.alert = function(msg) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: "alert", title: "Memento 提示", body: String(msg ?? "") }));
      }
    } catch (e) {}
  };
 };
 if (document.documentElement) __mementoInstall();
 else new MutationObserver((_, observer) => {
  if (!document.documentElement) return;
  observer.disconnect();
  __mementoInstall();
 }).observe(document, { childList: true });
})();
true;`;

export interface TabBarLayout {
  /** Height the page keeps clear at the bottom (0 with the keyboard up) */
  inset: number;
  /** Shrunk to a pill at the bottom-left */
  compact: boolean;
  /** Width the pill takes from the left edge, gap included (0 when full width) */
  side: number;
  /** Distance of the bar from the screen bottom */
  bottom: number;
}

// Publishes the floating tab bar's layout to the page (and re-marks <html> in case the document-start script ran
// before <html> existed). Safe to run at any point of the page's life.
export function tabBarInsetScript(l: TabBarLayout): string {
  return `(function(){var h=document.documentElement;if(!h)return;h.classList.add("memento-native-shell","memento-glass-tabbar");h.classList.toggle("memento-tabbar-compact",${l.compact});h.style.setProperty("--memento-tabbar-inset","${l.inset}px");h.style.setProperty("--memento-tabbar-side","${l.side}px");h.style.setProperty("--memento-tabbar-bottom","${l.bottom}px");window.__memento_tabbar_compact=${l.compact};})(); true;`;
}

/** Full bar height: close to iOS 26's own floating tab bar, with 50pt touch targets inside. */
const FULL_TAB_HEIGHT = FULL_TAB_BAR_HEIGHT;
const FULL_TAB_RADIUS = FULL_TAB_HEIGHT / 2;

type ShouldStartLoadRequest = Parameters<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>[0];

const USER_AGENT_SUFFIX = `MementoMobile/${Constants.expoConfig?.version ?? "0"}`;
/** Module-level monotonic sequence watermark so WebShell remounts never regress below Swift's lastHandledCmdSeq. */
let lastLiveActivitySeq = 0;

function matchTabForPath(path: string): TabId | null {
  const direct = TABS.find((tab) => path === tab.path || path.startsWith(tab.path + "/"));
  if (direct) return direct.id;
  if (path === "/skills" || path.startsWith("/skills/")) return "memory";
  if (path === "/tasks" || path.startsWith("/tasks/")) return "inbox";
  if (path === "/devices" || path.startsWith("/devices/")) return "profile";
  return null;
}

function sameOrigin(url: string, origin: string): boolean {
  return url.startsWith(origin) && /^(?:[/?#]|$)/.test(url.slice(origin.length));
}

function isLoginPage(url: string, origin: string): boolean {
  return sameOrigin(url, origin) && /^\/auth\/login(?:[/?#]|$)/.test(url.slice(origin.length));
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
    signOut,
    expireAuthSession,
    switchServer,
    reprobeRoute,
    refreshSessionToken,
  } = useSession();
  const web = useRef<WebView>(null);
  const blurTargetRef = useRef<View | null>(null);
  const canGoBack = useRef(false);
  const pendingUrlRef = useRef<string | null>(null);
  const liveActivitySeqRef = useRef(lastLiveActivitySeq);
  const liveActivityQueueRef = useRef<Array<Record<string, unknown>>>([]);
  const initialLoadedRef = useRef(false);
  const webViewErroredRef = useRef(false);
  const loadHadErrorRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webSseHealthyRef = useRef(true);
  const lastNativeSseHealthyRef = useRef<boolean | null>(null);
  const pendingProcessRecoveryRef = useRef(false);
  const recoveringWebViewRef = useRef(false);
  const rescheduleFeedPollRef = useRef<(() => void) | null>(null);

  const syncWebSseHealthToNative = useCallback((healthy: boolean) => {
    if (Platform.OS !== "ios") return;
    if (lastNativeSseHealthyRef.current === healthy) return;
    lastNativeSseHealthyRef.current = healthy;
    try {
      Settings.set({ memento_web_sse_healthy: healthy });
    } catch {
      // ignore native defaults errors
    }
  }, []);
  const [page, setPage] = useState<{
    bg: string;
    pageBg?: string;
    surface?: string;
    topBarBg?: string;
    border?: string;
    accent?: string;
    accentSoft?: string;
    fg?: string;
    dark: boolean;
  } | null>(null);
  const [overlayState, setOverlayState] = useState<{ active: boolean; bg?: string; dark?: boolean } | null>(null);
  const [glassEnabled, setGlassEnabled] = useState(true);
  const [activeTab, setActiveTab] = useState<TabId | null>("ask");
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [webViewErrored, setWebViewErrored] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [offlineSnapshot, setOfflineSnapshot] = useState<OfflineSnapshotItem[] | null>(null);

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
    void (async () => {
      const cached = await loadLocalSnapshot<Array<{ id: string; title: string; time?: string }>>(SNAPSHOT_CONVOS_KEY);
      if (cached && Array.isArray(cached) && cached.length > 0) {
        setOfflineSnapshot(cached);
      }
    })();
  }, []);

  useEffect(() => {
    const showEvt = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvt = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const showSub = Keyboard.addListener(showEvt, (e: KeyboardEvent) => {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setKeyboardVisible(true);
      setKeyboardHeight(e.endCoordinates.height);
    });
    const hideSub = Keyboard.addListener(hideEvt, () => {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      setKeyboardVisible(false);
      setKeyboardHeight(0);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const origin = useMemo(() => server.match(/^https?:\/\/[^/]+/i)?.[0] ?? server, [server]);
  const originRef = useRef(origin);
  originRef.current = origin;
  const activeApiBase = useMemo(() => (apiBase || origin).replace(/\/+$/, ""), [apiBase, origin]);
  const customApiBaseRef = useRef<string | null>(customApiBase);
  customApiBaseRef.current = customApiBase;
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;
  const hasToken = Boolean(token);
  // Sign the page in with the app's token (plus optional same-origin relay API base), then land directly on /ask.
  // Keep `customApiBase` and in-place refreshed `token` values out of WebView remount dependencies so
  // channel updates and 24h foreground token refreshes never destroy an active chat or draft.
  const start = useMemo(() => {
    const currentToken = tokenRef.current;
    if (!hasToken || !currentToken) return null;
    const apiParam = encodeURIComponent(customApiBaseRef.current ?? "clear");
    return `${origin}/auth/handoff#token=${encodeURIComponent(currentToken)}&api=${apiParam}&next=%2Fask`;
  }, [origin, hasToken]);
  const customApiBootstrapScript = useMemo(() => {
    if (customApiBase) {
      return `(function(){try{localStorage.setItem("memento_custom_server",${JSON.stringify(customApiBase)});}catch(e){}})();`;
    }
    return `(function(){try{localStorage.removeItem("memento_custom_server");}catch(e){}})();`;
  }, [customApiBase]);

  // Reset loaded, error, and theme state whenever the WebView truly remounts for a different origin
  useEffect(() => {
    initialLoadedRef.current = false;
    webViewErroredRef.current = false;
    loadHadErrorRef.current = false;
    webSseHealthyRef.current = true;
    syncWebSseHealthToNative(false);
    clearReconnectTimer();
    setInitialLoaded(false);
    setWebViewErrored(false);
    setReconnecting(false);
    setPage(null);
    setOverlayState(null);
  }, [origin, clearReconnectTimer, syncWebSseHealthToNative]);

  // Smoothly propagate customApiBase changes into an already-mounted WebView without tearing down active streams
  useEffect(() => {
    if (!initialLoaded || !web.current) return;
    web.current.injectJavaScript(
      `${customApiBootstrapScript}window.dispatchEvent(new CustomEvent("memento_api_base_changed",{detail:${JSON.stringify(customApiBase)}}));true;`,
    );
  }, [initialLoaded, customApiBase, customApiBootstrapScript]);

  // Smoothly propagate refreshed JWT tokens into an already-mounted WebView without reloading the page or losing drafts
  useEffect(() => {
    if (!initialLoaded || !token || !web.current) return;
    web.current.injectJavaScript(
      `(function(){try{localStorage.setItem("dr_token",${JSON.stringify(token)});}catch(e){}})();true;`,
    );
  }, [initialLoaded, token]);

  const recoverWebViewProcess = useCallback(() => {
    initialLoadedRef.current = false;
    webViewErroredRef.current = true;
    syncWebSseHealthToNative(false);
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
      if (!canGoBack.current) return false;
      web.current?.goBack();
      return true;
    });
    return () => sub.remove();
  }, []);

  const handleUrl = useCallback(
    (rawTarget?: string | null) => {
      if (isPairingDeepLink(rawTarget)) return;
      const actionData = parseDeepLinkAction(rawTarget);
      if (actionData?.action === "cancel" && actionData.conversationId && token) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        void fetchWithTimeout(
          `${activeApiBase}/api/ask/conversations/${encodeURIComponent(actionData.conversationId)}/cancel`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          },
          8_000,
        ).catch(() => undefined);
        web.current?.injectJavaScript(`
          try {
            if (typeof window.__memento_stop_task === 'function') {
              window.__memento_stop_task(${JSON.stringify(actionData.conversationId)});
            }
          } catch(e) {}
          true;
        `);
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
    [origin, activeApiBase, initialLoaded, token],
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
      if (/^(about|data|blob):/i.test(url)) return true;
      void Linking.openURL(url).catch(() => undefined);
      return false;
    },
    [origin, expireAuthSession],
  );

  const onOpenWindow = useCallback(
    (url: string) => {
      if (sameOrigin(url, origin)) web.current?.injectJavaScript(`window.location.assign(${JSON.stringify(url)}); true;`);
      else void Linking.openURL(url).catch(() => undefined);
    },
    [origin],
  );

  // Real-time server notification synchronization & instant native popups
  // Uses server-issued `created_at` cursor exclusively, throttles to 60s while foreground WebView SSE is healthy,
  // and refreshes 24h JWT before waking WebView streams on foreground resume.
  useEffect(() => {
    if (!ready || !hasToken) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let serverCursor: string | null = null;
    let cursorInitialized = false;

    const fetchFeed = async (suppressPopup = false) => {
      const activeToken = tokenRef.current;
      if (!activeToken) return;
      try {
        const query = serverCursor ? `?since=${encodeURIComponent(serverCursor)}` : "";
        const res = await fetchWithTimeout(
          `${activeApiBase}/api/notify/feed${query}`,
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
          if (isRecentlyNotified(item.title, item.body, item.id)) {
            continue;
          }
          markAsNotified(item.title, item.body, item.id);
          await triggerLocalNotification(item.title, item.body, { url: item.url });
        }
      } catch {
        // silent on network error
      }
    };

    const scheduleNext = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (cancelled) return;
      const intervalMs = resolveNotifyFeedPollIntervalMs({
        appState: AppState.currentState,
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

    const appStateSub = AppState.addEventListener("change", (state: AppStateStatus) => {
      if (cancelled) return;
      if (state === "active") {
        if (pendingProcessRecoveryRef.current) {
          recoverWebViewProcessRef.current();
        }
        void (async () => {
          // Proactively refresh the 24h token (throttled >30m) and push into WebView BEFORE firing memento_app_active
          const freshToken = await refreshSessionToken({ apiBaseOverride: activeApiBase, timeoutMs: 5_000 });
          if (cancelled) return;
          if (freshToken && web.current && initialLoadedRef.current) {
            web.current.injectJavaScript(
              `(function(){try{localStorage.setItem("dr_token",${JSON.stringify(freshToken)});}catch(e){}})();true;`,
            );
          }
          // Silently advance server cursor on resume so APNs notifications received while backgrounded aren't replayed.
          void fetchFeed(true);
          scheduleNext();
          // Immediately wake any sleeping streams or background polling in WebView (all wake listeners subscribe to memento_app_active)
          web.current?.injectJavaScript("window.dispatchEvent(new Event('memento_app_active')); true;");
          if (pendingUrlRef.current) {
            const u = pendingUrlRef.current;
            pendingUrlRef.current = null;
            handleUrlRef.current(u);
          }
        })();
      } else if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });

    return () => {
      cancelled = true;
      rescheduleFeedPollRef.current = null;
      if (timer) clearTimeout(timer);
      appStateSub.remove();
    };
  }, [ready, hasToken, activeApiBase, refreshSessionToken]);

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
          const validTopBarBg =
            typeof msg.topBarBg === "string" && !/rgba\(0, 0, 0, 0\)|transparent/.test(msg.topBarBg) ? msg.topBarBg : undefined;
          setPage({
            bg: msg.bg,
            pageBg: msg.pageBg,
            surface: msg.surface || msg.bg,
            topBarBg: validTopBarBg,
            border: msg.border,
            accent: msg.accent,
            accentSoft: msg.accentSoft,
            fg: msg.fg,
            dark: !!msg.dark,
          });
          if (typeof msg.glass === "boolean") setGlassEnabled(msg.glass);
        } else if (msg.type === "overlay") {
          const active = Boolean(msg.active ?? msg.dimmed ?? msg.visible ?? msg.open);
          if (active) {
            const rawBg = typeof msg.bg === "string" ? msg.bg : typeof msg.backdrop === "string" ? msg.backdrop : undefined;
            const bg = rawBg && !/rgba\(0, 0, 0, 0\)|transparent/.test(rawBg) ? rawBg : undefined;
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
          if (!isRecentlyNotified(msg.title, msg.body || "")) {
            markAsNotified(msg.title, msg.body || "");
            const extraData = msg.data && !Array.isArray(msg.data) ? msg.data : {};
            const notifData: Record<string, unknown> = { ...extraData, ...(msg.url ? { url: msg.url } : {}) };
            void triggerLocalNotification(msg.title, msg.body || "", notifData);
          }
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
          } catch {}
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
      } catch {
        // not ours
      }
    },
    [activeApiBase, origin, switchServer, syncWebSseHealthToNative],
  );

  const handleReconnect = useCallback(() => {
    if (reconnecting) return;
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
            web.current?.reload();
          }
        } else {
          web.current?.reload();
        }
      } catch {
        clearReconnectTimer();
        setReconnecting(false);
      }
    })();
  }, [reconnecting, standaloneProfile, reprobeRoute, clearReconnectTimer]);

  // Retry failed top-level loads only. Never tear down a healthy page for a failed subresource.
  const recoveryAttempts = useRef(0);
  useEffect(() => {
    if (!webViewErrored) {
      recoveryAttempts.current = 0;
      return;
    }
    if (reconnecting || recoveryAttempts.current >= 3) return;
    const timer = setTimeout(() => {
      if (AppState.currentState !== "active" || !webViewErroredRef.current || recoveringWebViewRef.current) return;
      recoveryAttempts.current += 1;
      handleReconnect();
    }, 2500 * 2 ** recoveryAttempts.current);
    return () => clearTimeout(timer);
  }, [webViewErrored, reconnecting, handleReconnect]);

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
            void signOut();
          },
        },
      ],
    );
  }, [standaloneProfile, signOut, clearReconnectTimer]);

  // Hug the bottom bezel concentrically on iOS while honoring OS nav bar insets on Android,
  // and publish exact inset (+ top clearance) to Web so the Ask composer never collides with the pill.
  const tabBarBottom = computeTabBarBottom(insets.bottom, Platform.OS);
  const tabBarHidden = keyboardVisible || webViewErrored;
  const tabBarLayout = useMemo<TabBarLayout>(
    () => ({
      inset: computeTabBarInset({
        insetBottom: insets.bottom,
        keyboardVisible,
        hidden: webViewErrored,
        tabBarHeight: FULL_TAB_HEIGHT,
        platform: Platform.OS,
      }),
      compact: false,
      side: 0,
      bottom: tabBarBottom,
    }),
    [insets.bottom, keyboardVisible, webViewErrored, tabBarBottom],
  );

  useEffect(() => {
    if (!initialLoaded || !web.current) return;
    web.current.injectJavaScript(tabBarInsetScript(tabBarLayout));
  }, [initialLoaded, tabBarLayout]);

  if (!ready) {
    return (
      <View style={[styles.centerScreen, { backgroundColor: t.bg }]}>
        <StatusBar style={t.scheme === "dark" ? "light" : "dark"} />
        <MementoMark size={56} />
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={t.accent} />
          <Text style={[styles.loadingText, { color: t.fg3 }]}>正在连接…</Text>
        </View>
      </View>
    );
  }
  if (!token || !start) return <Redirect href="/login" />;

  const dark = page ? page.dark : t.scheme === "dark";
  const effectiveTheme = getTheme(dark ? "dark" : "light");
  const surface = page?.surface ?? page?.bg ?? effectiveTheme.surface;
  const pageBg = page?.pageBg ?? effectiveTheme.bg;
  const tabBorder = page?.border ?? effectiveTheme.borderStrong;
  const tabActiveColor = page?.accent ?? effectiveTheme.accent;
  const tabActiveBg = page?.accentSoft ?? effectiveTheme.accentSoft;
  const tabInactiveColor = page?.fg ?? effectiveTheme.fg2;
  const baseTopBarBg = webViewErrored ? pageBg : (page?.topBarBg ?? surface);
  const topBarBg = overlayState?.active
    ? (overlayState.bg ?? blendColorWithBlack(baseTopBarBg, dark ? 0.45 : 0.55))
    : baseTopBarBg;
  const statusBarIsLight = overlayState?.active ? (overlayState.dark ?? true) : dark;

  return (
    <View style={{ flex: 1, backgroundColor: pageBg }}>
      <StatusBar style={statusBarIsLight ? "light" : "dark"} />
      <View style={{ height: insets.top, backgroundColor: topBarBg }} />
      <BlurTargetView ref={blurTargetRef} style={{ flex: 1, marginBottom: Platform.OS === "ios" ? keyboardHeight : 0 }}>
        <WebView
          key={origin}
          ref={web}
          source={{ uri: start }}
          style={{ flex: 1, backgroundColor: pageBg }}
          startInLoadingState={true}
          applicationNameForUserAgent={USER_AGENT_SUFFIX}
          injectedJavaScriptBeforeContentLoaded={`${customApiBootstrapScript}\n${INJECTED_CLIENT_HELPERS}\n${tabBarInsetScript(tabBarLayout)}`}
          onMessage={onMessage}
          onNavigationStateChange={onNavigation}
          onShouldStartLoadWithRequest={onShouldStart}
          onOpenWindow={(e) => onOpenWindow(e.nativeEvent.targetUrl)}
          onContentProcessDidTerminate={recoverWebViewProcess}
          onRenderProcessGone={recoverWebViewProcess}
          onLoadStart={() => {
            loadHadErrorRef.current = false;
          }}
          onError={() => {
            loadHadErrorRef.current = true;
            webViewErroredRef.current = true;
            syncWebSseHealthToNative(false);
            setWebViewErrored(true);
            clearReconnectTimer();
            setReconnecting(false);
            setOverlayState(null);
            rescheduleFeedPollRef.current?.();
          }}
          onHttpError={(e) => {
            if ((e.nativeEvent?.statusCode ?? 0) >= 500 && !initialLoadedRef.current && e.nativeEvent.url?.split("#")[0] === start?.split("#")[0]) {
              loadHadErrorRef.current = true;
              setWebViewErrored(true);
              webViewErroredRef.current = true;
              syncWebSseHealthToNative(false);
              rescheduleFeedPollRef.current?.();
            }
          }}
          allowsBackForwardNavigationGestures
          pullToRefreshEnabled={true}
          bounces={true}
          overScrollMode="never"
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
          // Array and number, not "none"/"normal": only the iOS wrapper converts those strings; Android
          // hands them to the native props parser as is and the app crashes when the web view mounts.
          dataDetectorTypes={["none"]}
          decelerationRate={0.998}
          textZoom={100}
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          keyboardDisplayRequiresUserAction={false}
          hideKeyboardAccessoryView={true}
          allowsInlineMediaPlayback={true}
          mediaCapturePermissionGrantType="grant"
          webviewDebuggingEnabled={__DEV__}
          onLoadEnd={(e) => {
            if (loadHadErrorRef.current) {
              clearReconnectTimer();
              setReconnecting(false);
              return;
            }
            const loadedUrl = e.nativeEvent?.url || "";
            if (loadedUrl.includes("/auth/handoff")) return;
            initialLoadedRef.current = true;
            webViewErroredRef.current = false;
            syncWebSseHealthToNative(webSseHealthyRef.current);
            setWebViewErrored(false);
            clearReconnectTimer();
            setReconnecting(false);
            setInitialLoaded(true);
            rescheduleFeedPollRef.current?.();
            web.current?.injectJavaScript(
              tabBarInsetScript(tabBarLayout),
            );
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
            <View style={[StyleSheet.absoluteFill, styles.centerScreen, { backgroundColor: pageBg }]}>
              <MementoMark size={56} />
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={tabActiveColor} />
                <Text style={[styles.loadingText, { color: effectiveTheme.fg3 }]}>正在连接…</Text>
              </View>
            </View>
          )}
          renderError={() => (
            <ScrollView
              style={[StyleSheet.absoluteFill, { backgroundColor: pageBg }]}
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
                <GlassSurface
                  enabled={glassEnabled}
                  dark={dark}
                  surfaceColor={surface}
                  borderColor={tabBorder}
                  blurTarget={blurTargetRef}
                  variant="card"
                  style={{ width: "100%", maxWidth: 380, maxHeight: 240, borderRadius: 16, padding: 8, gap: 6 }}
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
                <Button theme={effectiveTheme} onPress={handleReconnect} busy={reconnecting} disabled={reconnecting}>
                  {reconnecting ? "正在重连…" : standaloneProfile ? "切换通道并重连" : "重新连接"}
                </Button>
                <Button theme={effectiveTheme} variant="ghost" onPress={handleEscapeToLogin} disabled={reconnecting}>
                  切换服务器 / 退出登录
                </Button>
              </View>
            </ScrollView>
          )}
        />
      </BlurTargetView>
      {!tabBarHidden ? (
        <View
          pointerEvents="box-none"
          style={[
            styles.tabBarDockWrapFull,
            {
              bottom: tabBarBottom,
            },
          ]}
        >
          {/* Outer shadow wrapper without overflow: "hidden" so iOS Liquid Glass keeps its soft elevation shadow */}
          <View
            style={[
              styles.tabBarShadow,
              {
                borderRadius: FULL_TAB_RADIUS,
                shadowColor: dark ? "#000000" : "#18142B",
                shadowOpacity: dark ? 0.42 : 0.10,
              },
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
              <View style={styles.tabBarRow}>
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
                        isActive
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
        </View>
      ) : null}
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
  tabBarDockWrapFull: {
    position: "absolute",
    left: 10,
    right: 10,
    zIndex: 40,
  },
  tabBarShadow: {
    borderRadius: FULL_TAB_RADIUS,
    backgroundColor: "transparent",
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 12,
    elevation: 10,
  },
  tabBarDock: {
    borderRadius: FULL_TAB_RADIUS,
  },
  tabBarRow: {
    height: FULL_TAB_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 5,
    gap: 2,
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
