import { Alert, NativeModules, Platform, Settings, Share } from "react-native";
import * as Haptics from "expo-haptics";

import { logMobileDiagIfUnexpected } from "./diag-log";
import { shareRemoteFileNatively } from "./file-share";
import type { TabBarLayout } from "./injected-client-helpers";
import { triggerLocalNotification } from "./notifications";
import { saveLocalSnapshot, SNAPSHOT_CONVOS_KEY } from "./session";
import {
  matchTabForPath,
  nextMonotonicLiveActivitySeq,
  normalizeOrientationMode,
  normalizeThemeSnapshot,
  type MobileTabId,
  type OfflineSnapshotItem,
  type OrientationMode,
  type PersistedThemeSnapshot,
  type WebViewBridgeMessage,
} from "./webview-bridge";

/** Module-level monotonic sequence watermark so WebShell remounts never regress below Swift's lastHandledCmdSeq. */
let lastLiveActivitySeq = 0;

export function getLastLiveActivitySeq(): number {
  return lastLiveActivitySeq;
}

export function sameOrigin(url: string, origin: string): boolean {
  return url.startsWith(origin) && /^(?:[/?#]|$)/.test(url.slice(origin.length));
}

export function isLoginPage(url: string, origin: string): boolean {
  return sameOrigin(url, origin) && /^\/auth\/login(?:[/?#]|$)/.test(url.slice(origin.length));
}

export function tabBarLayoutKey(layout: TabBarLayout): string {
  return `${layout.inset}:${layout.compact ? 1 : 0}:${layout.side}:${layout.bottom}`;
}

export function buildPendingUrlNavigationScript(fullUrl: string): string {
  return `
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
}

export function syncWebSseHealthToNativeSetting(healthy: boolean, lastSyncedRef: { current: boolean | null }): void {
  if (Platform.OS !== "ios") return;
  if (lastSyncedRef.current === healthy) return;
  lastSyncedRef.current = healthy;
  try {
    Settings.set({ memento_web_sse_healthy: healthy });
  } catch (err) {
    logMobileDiagIfUnexpected("webview.native_sse_health_sync", err);
  }
}

export function pushLiveActivityCommandToNative(
  msg: WebViewBridgeMessage,
  seqRef: { current: number },
  queueRef: { current: Array<Record<string, unknown>> },
): number | null {
  if (Platform.OS !== "ios") return null;
  try {
    const now = Date.now();
    const seq = nextMonotonicLiveActivitySeq(Math.max(seqRef.current, lastLiveActivitySeq), now);
    seqRef.current = seq;
    lastLiveActivitySeq = seq;
    const cmd = {
      ...msg,
      seq,
      ts: now,
    };
    const nextQueue = [...queueRef.current, cmd].slice(-16);
    queueRef.current = nextQueue;
    Settings.set({
      memento_live_activity_cmd: JSON.stringify(cmd),
      memento_live_activity_queue: JSON.stringify(nextQueue),
    });
    return seq;
  } catch (err) {
    logMobileDiagIfUnexpected("webview.live_activity_sync", err);
    return null;
  }
}

export function applyNativeOrientationMode(mode: OrientationMode): void {
  const safeMode = normalizeOrientationMode(mode);
  if (Platform.OS === "ios") {
    try {
      Settings.set({ memento_orientation_mode: safeMode });
    } catch (err) {
      logMobileDiagIfUnexpected("webview.orientation_sync", err);
    }
    return;
  }
  if (Platform.OS === "android") {
    try {
      const nativeOrientation = (
        NativeModules as { MementoOrientation?: { setMode?: (nextMode: string) => void } } | undefined
      )?.MementoOrientation;
      nativeOrientation?.setMode?.(safeMode);
    } catch (err) {
      logMobileDiagIfUnexpected("webview.orientation_sync", err);
    }
  }
}

export interface WebViewOverlayState {
  active: boolean;
  bg?: string;
  dark?: boolean;
  immersive?: boolean;
}

export interface WebViewBridgeDispatchContext {
  origin: string;
  activeApiBase: string;
  getToken: () => string | null;
  getGlassEnabled: () => boolean;
  liveActivitySeqRef: { current: number };
  liveActivityQueueRef: { current: Array<Record<string, unknown>> };
  onThemeSnapshot: (snapshot: PersistedThemeSnapshot, explicitGlass?: boolean) => void;
  onOverlayChange: (overlay: WebViewOverlayState | null) => void;
  onOrientationChange?: (mode: OrientationMode) => void;
  onGlassChange: (enabled: boolean) => void;
  onRouteChange: (tab: MobileTabId | null) => void;
  onRouteHrefChange?: (href: string) => void;
  onPong?: (id: number) => void;
  onScrollActivityChange?: (active: boolean) => void;
  onSseStatusChange: (connected: boolean) => void;
  onSwitchServer: (target: string, resetAuth: boolean) => void;
  onSnapshotUpdate: (items: OfflineSnapshotItem[]) => void;
}

/**
 * Dispatches an already origin-verified WebView bridge message.
 * Callers MUST enforce `PRIVILEGED_BRIDGE_TYPES` + `isTrustedWebViewOrigin()` before invoking this handler.
 */
export function dispatchWebViewBridgeMessage(msg: WebViewBridgeMessage, ctx: WebViewBridgeDispatchContext): void {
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
      glass: typeof msg.glass === "boolean" ? msg.glass : ctx.getGlassEnabled(),
    });
    if (nextSnapshot) {
      ctx.onThemeSnapshot(nextSnapshot, typeof msg.glass === "boolean" ? msg.glass : undefined);
    }
    return;
  }

  if (msg.type === "overlay") {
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
      const nextOverlay: WebViewOverlayState = { active: true, bg, dark: darkOverlay };
      if (typeof msg.immersive === "boolean") {
        nextOverlay.immersive = msg.immersive;
      }
      ctx.onOverlayChange(nextOverlay);
    } else {
      ctx.onOverlayChange(null);
    }
    return;
  }

  if (msg.type === "orientation") {
    const nextMode = normalizeOrientationMode(msg.mode);
    applyNativeOrientationMode(nextMode);
    ctx.onOrientationChange?.(nextMode);
    return;
  }

  if (msg.type === "alert") {
    const title = typeof msg.title === "string" && msg.title.trim() ? msg.title.trim() : "Memento 提示";
    const body = typeof msg.body === "string" ? msg.body : "";
    Alert.alert(title, body);
    return;
  }

  if (msg.type === "glass" && typeof msg.enabled === "boolean") {
    ctx.onGlassChange(msg.enabled);
    return;
  }

  if (msg.type === "route") {
    const path = typeof msg.path === "string" ? msg.path : "";
    ctx.onRouteChange(matchTabForPath(path));
    ctx.onScrollActivityChange?.(false);
    const rawHref = typeof msg.href === "string" && msg.href.trim() ? msg.href.trim() : path.trim();
    if (rawHref && ctx.onRouteHrefChange) {
      ctx.onRouteHrefChange(rawHref);
    }
    return;
  }

  if (msg.type === "scroll_activity" && typeof msg.active === "boolean") {
    ctx.onScrollActivityChange?.(msg.active);
    return;
  }

  if (msg.type === "pong") {
    const pongId = typeof msg.id === "number" ? msg.id : Number(msg.id);
    if (Number.isFinite(pongId) && ctx.onPong) {
      ctx.onPong(pongId);
    }
    return;
  }

  if (msg.type === "haptic") {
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
    return;
  }

  if (msg.type === "notify" && msg.title) {
    const extraData = msg.data && !Array.isArray(msg.data) ? msg.data : {};
    const notifData: Record<string, unknown> = { ...extraData, ...(msg.url ? { url: msg.url } : {}) };
    const dedupeId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : undefined;
    void triggerLocalNotification(msg.title, msg.body || "", notifData, dedupeId);
    return;
  }

  if (msg.type === "share" && (msg.url || msg.text)) {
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
    return;
  }

  if (msg.type === "share_file" && typeof msg.url === "string" && msg.url.trim()) {
    void shareRemoteFileNatively({
      url: msg.url.trim(),
      filename: typeof msg.filename === "string" ? msg.filename : undefined,
      mimeType: typeof msg.mimeType === "string" ? msg.mimeType : undefined,
      title: typeof msg.title === "string" ? msg.title : undefined,
      preferWeChat: msg.preferWeChat !== false,
      serverOrigin: ctx.activeApiBase || ctx.origin,
      authToken: ctx.getToken(),
    }).then((res) => {
      if (!res.ok && res.error) {
        Alert.alert("分享失败", res.error);
      }
    });
    return;
  }

  if (msg.type === "live_activity" && Platform.OS === "ios") {
    pushLiveActivityCommandToNative(msg, ctx.liveActivitySeqRef, ctx.liveActivityQueueRef);
    return;
  }

  if (msg.type === "sse_status" && typeof msg.connected === "boolean") {
    ctx.onSseStatusChange(msg.connected);
    return;
  }

  if (msg.type === "server:switch" && typeof msg.server === "string" && msg.server.trim()) {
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
          { text: "切换", onPress: () => ctx.onSwitchServer(target, reset) },
        ],
      );
    }
    return;
  }

  if (msg.type === "snapshot" && (msg.data || msg.conversations)) {
    const payload = msg.data || msg.conversations;
    const key = typeof msg.key === "string" && msg.key ? msg.key : SNAPSHOT_CONVOS_KEY;
    void saveLocalSnapshot(key, payload);
    if (Array.isArray(payload)) {
      ctx.onSnapshotUpdate(payload);
    }
  }
}
