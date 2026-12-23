"use client";

/**
 * Universal Native Notification Service for Memento.
 * Supports:
 * 1. Electron Desktop App (Mac, Windows, Linux) via window.mementoDesktop.notify
 * 2. Standard Web Browser Notifications API (Notification.requestPermission + new Notification)
 * 3. Mobile App (iOS / Android) WebView Bridge via window.ReactNativeWebView.postMessage
 * 4. In-App Glass Toast Fallback (when system notifications are blocked or in Do Not Disturb)
 */

import { api } from "./api-client";
import { isLiveConnected, onLiveEvent, onLiveStatus } from "./live-events";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export type NotificationPermissionState = "granted" | "denied" | "default" | "unsupported";

export function getLocalNotificationPermission(): NotificationPermissionState {
  if (typeof window === "undefined") return "unsupported";

  // 1. Electron Desktop App always has native notification capability
  const desktop = window.mementoDesktop;
  if (desktop && typeof desktop.notify === "function") {
    return "granted";
  }

  // 2. Mobile App WebView Bridge
  const bridge = window.ReactNativeWebView;
  if (bridge && typeof bridge.postMessage === "function") {
    return "granted";
  }

  // 3. Web Notification API
  if ("Notification" in window) {
    return Notification.permission as NotificationPermissionState;
  }

  return "unsupported";
}

export async function requestLocalNotificationPermission(): Promise<boolean> {
  if (typeof window === "undefined") return false;

  const desktop = window.mementoDesktop;
  if (desktop && typeof desktop.notify === "function") {
    return true;
  }

  const bridge = window.ReactNativeWebView;
  if (bridge && typeof bridge.postMessage === "function") {
    return true;
  }

  if ("Notification" in window) {
    try {
      const res = await Notification.requestPermission();
      return res === "granted";
    } catch {
      return false;
    }
  }

  return false;
}

const TOAST_CONTAINER_ID = "memento-in-app-toast-container";
const MAX_VISIBLE_TOASTS = 3;
const TOAST_AUTO_DISMISS_MS = 5000;
const TOAST_RESUME_MIN_MS = 1200;

interface ToastElement extends HTMLDivElement {
  __dismissToast?: (immediate?: boolean) => void;
}

function positionToastContainer(container: HTMLDivElement): boolean {
  const isPhone = typeof window !== "undefined" && window.innerWidth < 640;
  container.style.position = "fixed";
  container.style.zIndex = "999999";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.gap = "10px";
  container.style.pointerEvents = "none";
  container.dataset.viewport = isPhone ? "phone" : "desktop";

  if (isPhone) {
    container.style.top = "calc(env(safe-area-inset-top, 0px) + 54px)";
    container.style.left = "12px";
    container.style.right = "12px";
    container.style.marginLeft = "auto";
    container.style.marginRight = "auto";
    container.style.width = "auto";
    container.style.maxWidth = "360px";
  } else {
    container.style.top = "calc(64px + env(safe-area-inset-top, 0px))";
    container.style.left = "auto";
    container.style.right = "16px";
    container.style.marginLeft = "0";
    container.style.marginRight = "0";
    container.style.width = "min(360px, calc(100vw - 32px))";
    container.style.maxWidth = "360px";
  }
  return isPhone;
}

export function showInAppToast(title: string, body: string, url?: string): void {
  if (typeof document === "undefined") return;

  let container = document.getElementById(TOAST_CONTAINER_ID) as HTMLDivElement | null;
  if (!container) {
    container = document.createElement("div");
    container.id = TOAST_CONTAINER_ID;
    container.setAttribute("aria-live", "polite");
    container.setAttribute("aria-atomic", "false");
    document.body.appendChild(container);
  }
  const isPhone = positionToastContainer(container);

  // Enforce a hard cap of 3 stacked toasts by evicting the oldest ones first
  while (container.children.length >= MAX_VISIBLE_TOASTS) {
    const oldest = container.firstElementChild as ToastElement | null;
    if (!oldest) break;
    if (oldest.__dismissToast) {
      oldest.__dismissToast(true);
    } else {
      oldest.remove();
    }
  }

  const toast = document.createElement("div") as ToastElement;
  toast.setAttribute("role", "status");
  toast.style.pointerEvents = "auto";
  toast.style.width = "100%";
  toast.style.boxSizing = "border-box";
  toast.style.padding = "12px 13px";
  toast.style.borderRadius = "14px";
  toast.style.background = "var(--aurora-surface-solid)";
  toast.style.border = "1px solid var(--aurora-border-strong)";
  toast.style.boxShadow = "var(--aurora-popover-shadow)";
  toast.style.color = "var(--aurora-fg1)";
  toast.style.fontFamily = "var(--font-sans)";
  toast.style.transition =
    "transform 240ms var(--aurora-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)), opacity 200ms ease";
  toast.style.transform = isPhone ? "translateY(-12px)" : "translateX(28px)";
  toast.style.opacity = "0";

  if (url) {
    toast.style.cursor = "pointer";
  }

  const row = document.createElement("div");
  row.style.cssText = "display:flex;align-items:flex-start;gap:10px;";

  const badge = document.createElement("div");
  badge.style.cssText =
    "width:28px;height:28px;border-radius:8px;background:var(--aurora-send-bg);color:var(--aurora-send-fg);display:flex;align-items:center;justify-content:center;flex-shrink:0;";
  badge.innerHTML =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

  const content = document.createElement("div");
  content.style.cssText = "flex:1;min-width:0;";

  const titleEl = document.createElement("div");
  titleEl.style.cssText = "font-size:13px;font-weight:600;margin-bottom:3px;color:var(--aurora-fg1);overflow-wrap:anywhere;";
  titleEl.textContent = title;

  const bodyEl = document.createElement("div");
  bodyEl.style.cssText = "font-size:12px;color:var(--aurora-fg2);line-height:1.45;overflow-wrap:anywhere;";
  bodyEl.textContent = body;

  content.appendChild(titleEl);
  content.appendChild(bodyEl);

  if (url) {
    const linkEl = document.createElement("div");
    linkEl.style.cssText =
      "font-size:11.5px;color:var(--aurora-accent);font-weight:600;margin-top:6px;display:flex;align-items:center;gap:4px;";
    linkEl.textContent = "点击查看详情 →";
    content.appendChild(linkEl);
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "memento-touch-target";
  closeBtn.setAttribute("aria-label", "关闭通知");
  closeBtn.style.cssText =
    "width:26px;height:26px;margin:-2px -3px 0 0;border:none;border-radius:7px;background:transparent;color:var(--aurora-fg4);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;cursor:pointer;transition:background-color 140ms ease, color 140ms ease;";
  closeBtn.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6l-12 12"/></svg>';
  closeBtn.addEventListener("mouseenter", () => {
    closeBtn.style.background = "var(--aurora-chip)";
    closeBtn.style.color = "var(--aurora-fg1)";
  });
  closeBtn.addEventListener("mouseleave", () => {
    closeBtn.style.background = "transparent";
    closeBtn.style.color = "var(--aurora-fg4)";
  });

  row.appendChild(badge);
  row.appendChild(content);
  row.appendChild(closeBtn);
  toast.appendChild(row);

  let dismissed = false;
  let remainingMs = TOAST_AUTO_DISMISS_MS;
  let timerStartedAt = Date.now();
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let removeTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanupContainerIfEmpty = () => {
    if (container && container.childNodes.length === 0) {
      container.remove();
    }
  };

  const dismiss = (immediate = false) => {
    if (dismissed) return;
    dismissed = true;
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (removeTimer !== null) {
      clearTimeout(removeTimer);
      removeTimer = null;
    }
    if (immediate) {
      toast.remove();
      cleanupContainerIfEmpty();
      return;
    }
    const phoneNow = container?.dataset.viewport === "phone";
    toast.style.transform = phoneNow ? "translateY(-10px)" : "translateX(36px)";
    toast.style.opacity = "0";
    removeTimer = setTimeout(() => {
      toast.remove();
      cleanupContainerIfEmpty();
    }, 240);
  };

  toast.__dismissToast = dismiss;

  const startTimer = (delay: number) => {
    if (dismissed) return;
    if (hideTimer !== null) clearTimeout(hideTimer);
    timerStartedAt = Date.now();
    hideTimer = setTimeout(() => dismiss(false), delay);
  };

  const pauseTimer = () => {
    if (dismissed || hideTimer === null) return;
    clearTimeout(hideTimer);
    hideTimer = null;
    const elapsed = Date.now() - timerStartedAt;
    remainingMs = Math.max(TOAST_RESUME_MIN_MS, remainingMs - elapsed);
  };

  const resumeTimer = () => {
    if (dismissed || hideTimer !== null) return;
    startTimer(Math.max(TOAST_RESUME_MIN_MS, remainingMs));
  };

  toast.addEventListener("mouseenter", pauseTimer);
  toast.addEventListener("mouseleave", resumeTimer);
  toast.addEventListener("focusin", pauseTimer);
  toast.addEventListener("focusout", resumeTimer);

  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    dismiss(false);
  });

  if (url) {
    toast.onclick = (e) => {
      e.stopPropagation();
      dismiss(true);
      if (typeof window !== "undefined") {
        if (typeof window.__memento_navigate === "function") {
          window.__memento_navigate(url);
        } else if (url.startsWith("/") && !url.startsWith("//")) {
          window.location.href = url;
        }
      }
    };
  }

  container.appendChild(toast);

  requestAnimationFrame(() => {
    if (dismissed) return;
    toast.style.transform = isPhone ? "translateY(0)" : "translateX(0)";
    toast.style.opacity = "1";
  });

  startTimer(remainingMs);
}

const DEDUP_WINDOW_MS = 120_000;
const _recentLocalNotifications = new Map<string, number>();

function extractCoreBody(body: string): string {
  let core = (body || "").trim();
  const colonIdx = core.indexOf("：");
  if (colonIdx !== -1) {
    core = core.slice(colonIdx + 1).trim();
  }
  const alertIdx = core.indexOf("（期间 ");
  if (alertIdx !== -1) {
    core = core.slice(0, alertIdx).trim();
  }
  return core;
}

function isDuplicateLocalNotification(title: string, body: string, url?: string): boolean {
  const now = Date.now();
  for (const [k, ts] of _recentLocalNotifications.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) {
      _recentLocalNotifications.delete(k);
    }
  }
  const cleanTitle = (title || "").trim();
  const cleanBody = (body || "").trim();
  const coreBody = extractCoreBody(cleanBody);
  const fullKey = `${cleanTitle}:${cleanBody}`;
  const coreKey = `${cleanTitle}:${coreBody}`;
  const urlKey = url ? `${cleanTitle}:url:${url}` : "";

  if (
    _recentLocalNotifications.has(fullKey) ||
    (coreBody && _recentLocalNotifications.has(coreKey)) ||
    (urlKey && _recentLocalNotifications.has(urlKey))
  ) {
    return true;
  }

  _recentLocalNotifications.set(fullKey, now);
  if (coreBody) _recentLocalNotifications.set(coreKey, now);
  if (urlKey) _recentLocalNotifications.set(urlKey, now);
  return false;
}

export interface LocalNotificationOptions {
  skipInAppToast?: boolean;
  serverBacked?: boolean;
}

export async function sendLocalNotification(
  title: string,
  body: string,
  url?: string,
  options?: LocalNotificationOptions
): Promise<boolean> {
  if (typeof window === "undefined") return false;

  if (isDuplicateLocalNotification(title, body, url)) {
    return true;
  }

  let delivered = false;
  const desktop = window.mementoDesktop;
  const bridge = window.ReactNativeWebView;

  // When serverBacked is true (e.g. task_done), Electron main.ts and Mobile native shell
  // already receive the notification via their native /api/notify/feed poller or APNs.
  // Calling desktop.notify or bridge.postMessage here as well would trigger a duplicate native popup.
  if (desktop && typeof desktop.notify === "function") {
    if (options?.serverBacked) {
      delivered = true;
    } else {
      try {
        await desktop.notify({ title, body, url });
        delivered = true;
      } catch (e) {
        console.warn("Electron native notify failed:", e);
      }
    }
  }

  if (!delivered && bridge && typeof bridge.postMessage === "function") {
    if (options?.serverBacked) {
      delivered = true;
    } else {
      try {
        bridge.postMessage(JSON.stringify({ type: "notify", title, body, url, data: { url } }));
        delivered = true;
      } catch (e) {
        console.warn("ReactNative WebView bridge notify failed:", e);
      }
    }
  }

  // 3. Web Notification API (Chrome / Safari / Edge on Mac & PC, only if not already handled by native bridge)
  if (!delivered && "Notification" in window) {
    const notifTag = url ? `memento-${url}` : `memento-${extractCoreBody(body) || Date.now()}`;
    const handleNotificationClick = () => {
      window.focus();
      if (url) {
        if (typeof window.__memento_navigate === "function") {
          window.__memento_navigate(url);
        } else if (url.startsWith("/") && !url.startsWith("//")) {
          window.location.href = url;
        }
      }
    };

    if (Notification.permission === "granted") {
      try {
        const notif = new Notification(title, {
          body,
          icon: "/favicon.png?v=4",
          badge: "/notification-badge.png?v=1",
          tag: notifTag,
        });
        notif.onclick = handleNotificationClick;
        delivered = true;
      } catch (e) {
        console.warn("Web Notification instantiation failed:", e);
      }
    } else if (Notification.permission === "default") {
      try {
        const perm = await Notification.requestPermission();
        if (perm === "granted") {
          const notif = new Notification(title, {
            body,
            icon: "/favicon.png?v=4",
            badge: "/notification-badge.png?v=1",
            tag: notifTag,
          });
          notif.onclick = handleNotificationClick;
          delivered = true;
        }
      } catch (err) {
        logWebDiagIfUnexpected("native-notify:sendLocalNotification", err);
      }
    }
  }

  // Only show fallback in-app toast if neither native notification was delivered nor caller suppressed it
  if (!delivered && !options?.skipInAppToast) {
    showInAppToast(title, body, url);
  }

  return delivered;
}

interface FeedItem {
  id: string;
  kind?: string;
  title: string;
  body: string;
  url?: string;
  created_at?: string;
}

let _pollerTimer: ReturnType<typeof setInterval> | null = null;
const _startedAt = new Date().toISOString();
let _lastSeenTime = _startedAt;
let _lastPoll = 0;
const _seenIds = new Set<string>();

export function startNotificationFeedPoller(): () => void {
  if (typeof window === "undefined") return () => {};
  // Both Electron desktop (main.ts) and Mobile app (index.tsx) already run their own native
  // /api/notify/feed pollers + APNs. Do not run a redundant poller inside their embedded WebView.
  const hasDesktopMainPoller = Boolean(window.mementoDesktop);
  const hasMobileNativePoller = Boolean(window.ReactNativeWebView);
  if (hasDesktopMainPoller || hasMobileNativePoller) {
    return () => {};
  }
  if (_pollerTimer) return () => {};

  const show = async (item: FeedItem) => {
    if (!item.id || _seenIds.has(item.id)) return;
    // The live connection replays recent events when it (re)connects: older ones were shown already
    if (item.created_at && item.created_at <= _startedAt) return;
    _seenIds.add(item.id);
    if (_seenIds.size > 1000) {
      const first = _seenIds.values().next().value;
      if (first) _seenIds.delete(first);
    }
    if (item.created_at && item.created_at > _lastSeenTime) {
      _lastSeenTime = item.created_at;
    }
    // If the user is actively viewing /ask in the foreground, suppress task_done popups
    const isWatchingAsk =
      window.location.pathname === "/ask" &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      (typeof document.hasFocus !== "function" || document.hasFocus());
    if (isWatchingAsk && (item.kind === "task_done" || item.title.includes("任务完成"))) {
      isDuplicateLocalNotification(item.title, item.body, item.url);
      return;
    }
    await sendLocalNotification(item.title, item.body, item.url, {
      skipInAppToast: true,
      serverBacked: true,
    });
  };

  const poll = async (force = false) => {
    if (!force && typeof document !== "undefined" && document.visibilityState === "hidden") return;
    // Pushed while the live connection is up: the poll then only runs every 2 minutes, to back it up
    if (!force && isLiveConnected() && Date.now() - _lastPoll < 120_000) return;
    _lastPoll = Date.now();
    try {
      const items = await api.getNotificationFeed(_lastSeenTime);
      if (Array.isArray(items)) {
        for (const item of items) await show(item as FeedItem);
      }
    } catch (err) {
      logWebDiagIfUnexpected("native-notify:poll", err);
    }
  };

  const offEvent = onLiveEvent("notification", (e) => void show(e.data as unknown as FeedItem));
  // Back up: catch up on what came while the connection was down
  const offStatus = onLiveStatus((up) => {
    if (up) void poll(true);
  });
  void poll(true);
  _pollerTimer = setInterval(() => void poll(), 6000);

  return () => {
    offEvent();
    offStatus();
    if (_pollerTimer) {
      clearInterval(_pollerTimer);
      _pollerTimer = null;
    }
  };
}

/**
 * Trigger subtle tactile haptic vibration feedback on touch devices.
 * Supports light tap (10-15ms), success double tap ([10, 30, 15]ms), etc.
 */
export function triggerHapticFeedback(pattern: number | number[] = 12): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(pattern);
    }
  } catch (err) {
    logWebDiagIfUnexpected("native-notify:triggerHapticFeedback", err);
  }
}


