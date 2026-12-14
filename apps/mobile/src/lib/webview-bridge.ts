import { normalizeDeepLinkTarget } from "./deeplink";

export interface OfflineSnapshotItem {
  id: string;
  title: string;
  time?: string;
}

export interface WebViewBridgeMessage {
  type?: string;
  bg?: string;
  pageBg?: string;
  surface?: string;
  border?: string;
  accent?: string;
  accentSoft?: string;
  fg?: string;
  dark?: boolean;
  glass?: boolean;
  enabled?: boolean;
  connected?: boolean;
  path?: string;
  style?: string;
  title?: string;
  body?: string;
  url?: string;
  text?: string;
  filename?: string;
  mimeType?: string;
  preferWeChat?: boolean;
  server?: string;
  resetAuth?: boolean;
  key?: string;
  data?: Record<string, unknown> | OfflineSnapshotItem[];
  conversations?: OfflineSnapshotItem[];
  action?: string;
  conversationId?: string;
  engine?: string;
  deviceName?: string;
  status?: string;
  currentStep?: string;
  stepCount?: number;
  toolName?: string;
  startedAtEpoch?: number;
  [extra: string]: unknown;
}

export const PRIVILEGED_BRIDGE_TYPES = new Set<string>([
  "notify",
  "share",
  "share_file",
  "live_activity",
  "route",
  "server:switch",
  "haptic",
  "theme",
  "glass",
  "snapshot",
  "sse_status",
]);

/**
 * Generate a strictly monotonic epoch-backed sequence number for iOS Live Activity commands.
 * Using `Date.now() * 1000` guarantees that WebShell remounts, JS reloads, or server switches
 * never reset `seq` below Swift's `lastHandledCmdSeq`, while `Math.max(lastSeq + 1, ...)`
 * preserves strict ordering for bursts within the same millisecond (safe integer until year 2255).
 */
export function nextMonotonicLiveActivitySeq(lastSeq: number, nowMs = Date.now()): number {
  const epochSeq = Math.floor(nowMs) * 1000;
  return Math.max(Math.floor(lastSeq) + 1, epochSeq);
}

export const FOREGROUND_FEED_POLL_HEALTHY_MS = 60_000;
export const FOREGROUND_FEED_POLL_FALLBACK_MS = 15_000;

/**
 * Compute the native `/api/notify/feed` polling interval.
 * Back off from 15s to 60s when the foreground WebView is loaded and its SSE stream is healthy;
 * stop polling entirely while backgrounded.
 */
export function resolveNotifyFeedPollIntervalMs(opts: {
  appState: string;
  webViewLoaded: boolean;
  webViewErrored: boolean;
  webSseHealthy?: boolean;
}): number | null {
  if (opts.appState !== "active") return null;
  if (opts.webViewLoaded && !opts.webViewErrored && opts.webSseHealthy !== false) {
    return FOREGROUND_FEED_POLL_HEALTHY_MS;
  }
  return FOREGROUND_FEED_POLL_FALLBACK_MS;
}

/**
 * Validate that a WebView postMessage event came from the currently configured server origin
 * or a bundled local app page (never from third-party websites, lookalike subdomains, or empty URLs).
 */
export function isTrustedWebViewOrigin(sourceUrl: string | undefined | null, expectedOrigin: string): boolean {
  if (!sourceUrl || typeof sourceUrl !== "string") return false;
  const cleanSource = sourceUrl.trim();
  if (!cleanSource) return false;
  try {
    const parsedSource = new URL(cleanSource);
    if (parsedSource.protocol === "file:") {
      return true;
    }
    if (parsedSource.protocol !== "http:" && parsedSource.protocol !== "https:") {
      return false;
    }
    const parsedExpected = new URL(expectedOrigin);
    if (parsedExpected.protocol !== "http:" && parsedExpected.protocol !== "https:") {
      return false;
    }
    return parsedSource.origin.toLowerCase() === parsedExpected.origin.toLowerCase();
  } catch {
    return false;
  }
}

export interface ParsedDeepLinkNav {
  fullUrl: string;
  pathname: string;
}

/**
 * Safely parse a deep-link target into an in-app URL + pathname.
 * Wraps URL parsing in try/catch so malformed deep links never crash the mobile app,
 * and rejects cross-origin http(s) links.
 */
export function parseDeepLinkNavigation(
  rawTarget: string | null | undefined,
  expectedOrigin: string,
): ParsedDeepLinkNav | null {
  const target = normalizeDeepLinkTarget(rawTarget);
  if (!target || target === "/") return null;
  try {
    const originUrl = new URL(expectedOrigin);
    if (/^https?:\/\//i.test(target)) {
      const parsed = new URL(target);
      if (parsed.origin.toLowerCase() !== originUrl.origin.toLowerCase()) {
        return null;
      }
      return {
        fullUrl: parsed.toString(),
        pathname: parsed.pathname || "/",
      };
    }
    const rel = target.startsWith("/") ? target : `/${target}`;
    const parsed = new URL(rel, originUrl.origin);
    if (parsed.origin.toLowerCase() !== originUrl.origin.toLowerCase()) {
      return null;
    }
    return {
      fullUrl: parsed.toString(),
      pathname: parsed.pathname || "/",
    };
  } catch {
    return null;
  }
}

/**
 * Single-channel navigation script injected into a loaded WebView.
 * Avoids firing both injectJavaScript and postMessage concurrently for the same deep link.
 */
export function buildSinglePathNavigationScript(fullUrl: string): string {
  const encoded = JSON.stringify(fullUrl);
  return `
    (function() {
      if (typeof window.__memento_navigate === 'function') {
        window.__memento_navigate(${encoded});
      } else {
        window.location.assign(${encoded});
      }
    })();
    true;
  `;
}

export interface ServerFeedItem {
  id: string;
  title: string;
  body: string;
  url?: string;
  created_at: string;
}

/**
 * Advance the notification polling cursor exclusively using server-issued `created_at` timestamps
 * rather than the client's local wall clock (which may skew ahead of the server).
 */
export function advanceFeedCursor(
  currentCursor: string | null,
  items: ReadonlyArray<{ created_at?: string }>,
): string | null {
  let next = currentCursor;
  for (const item of items) {
    const createdAt = typeof item.created_at === "string" ? item.created_at.trim() : "";
    if (!createdAt) continue;
    if (!next || createdAt > next) {
      next = createdAt;
    }
  }
  return next;
}

/** Safely extract an optional URL string from a notification content payload without `as any`. */
export function extractNotificationTargetUrl(content: {
  data?: Record<string, unknown> | null;
  url?: unknown;
}): string | undefined {
  const fromData = content.data?.url;
  if (typeof fromData === "string" && fromData.trim()) return fromData;
  if (typeof content.url === "string" && content.url.trim()) return content.url;
  return undefined;
}
