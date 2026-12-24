"use client";

/**
 * One live connection per tab to /api/events/stream (server-sent events). The server pushes
 * "ask_run" when a run starts or ends, "ask_run_step" when a running one moves on and "notification"
 * when one is sent, so the running-tasks monitor, the history drawer and the notification feed
 * refresh at once instead of polling every few seconds; while the connection is up their polls only
 * back it up.
 *
 * fetch, not EventSource: it sends the token in the Authorization header (EventSource can only put
 * it in the URL, which ends up in the access log).
 *
 * It counts as connected once data arrives (the server opens with a keepalive), not when the request
 * is sent: a request stuck without an answer left the page polling every 2 s for half an hour while it
 * thought pushes would come. Reconnecting, it sends the id of the last event it got (Last-Event-ID)
 * and the server replays only what came after.
 */

import { useSyncExternalStore } from "react";
import { forgetRunStatus, getApiBase, invalidateApiCache } from "./api-client";
import { getStoredRefreshToken, trySingleFlightRefresh } from "./server-endpoint";
import { logWebDiag, logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface LiveEvent<T = Record<string, unknown>> {
  type: string;
  data: T;
  timestamp: number;
}

type Handler = (event: LiveEvent) => void;

const handlers = new Map<string, Set<Handler>>();
const statusHandlers = new Set<(connected: boolean) => void>();
let connected = false;
let started = false;
let stopped = false;
let authFailedToken: string | null = null;
let sessionEpoch = 0;
let abort: AbortController | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 2_000;
let lastEventId: string | null = null;
let lastDataAt = 0;
let hiddenAt = 0;
let blurredAt = 0;
let connectStartedAt = 0;
let wakeTriggered = false;
let apiBaseChangedTriggered = false;

// Server sends an initial keepalive on open: 12s without headers means a dead/frozen socket.
const OPEN_TIMEOUT_MS = 12_000;
// Server sends a keepalive every 30s: 50s of silence means the connection is gone.
const SILENCE_TIMEOUT_MS = 50_000;
// Returning from another app after >=2.5s on mobile usually leaves WKWebView's old TCP socket silently frozen.
const RESUME_REOPEN_AWAY_MS = 2_500;
// On desktop/browser passive focus events without a visibilityState hidden transition, only force-reopen
// after a long OS sleep / away window (>=30s) so brief Alt/Cmd-Tab focus switches keep healthy SSE alive.
const PASSIVE_LONG_AWAY_MS = 30_000;

function readStoredToken(): string | null {
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function"
      ? localStorage.getItem("dr_token")
      : null;
  } catch {
    return null;
  }
}

/** Whether pushes are arriving: callers stretch their polling while this holds. */
export function isLiveConnected(): boolean {
  return connected;
}

/**
 * isLiveConnected() as component state. A copy taken on mount and updated from onLiveStatus missed a
 * connection that came up before its listener did (another component started it): on 2026-10-29 a
 * desktop's running-tasks monitor polled every 2 s for nine hours with the push connection up.
 */
export function useLiveConnected(): boolean {
  return useSyncExternalStore(subscribeStatus, isLiveConnected, notConnected);
}

const subscribeStatus = (onChange: () => void) => onLiveStatus(onChange);
const notConnected = () => false;

/** Calls `handler` for each pushed event of `type`; returns the unsubscribe. */
export function onLiveEvent(type: string, handler: Handler): () => void {
  ensureStarted();
  let set = handlers.get(type);
  if (!set) handlers.set(type, (set = new Set()));
  set.add(handler);
  return () => {
    set?.delete(handler);
  };
}

/** Calls `handler` when the connection comes up (true: catch up on what was missed) or drops. */
export function onLiveStatus(handler: (connected: boolean) => void): () => void {
  ensureStarted();
  statusHandlers.add(handler);
  return () => {
    statusHandlers.delete(handler);
  };
}

/**
 * Abort the active SSE stream, cancel any scheduled reconnect timer, and clear connection & cursor state.
 * Used on logout, account switch, or server switch so old-account events never bleed into the new session.
 */
export function stopLiveEvents(): void {
  sessionEpoch += 1;
  stopped = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const active = abort;
  abort = null;
  connectStartedAt = 0;
  lastDataAt = 0;
  hiddenAt = 0;
  blurredAt = 0;
  wakeTriggered = false;
  apiBaseChangedTriggered = false;
  retryDelay = 2_000;
  lastEventId = null;
  if (active) {
    try {
      active.abort();
    } catch (err) {
      logWebDiagIfUnexpected("live-events:stopLiveEvents", err);
    }
  }
  setConnected(false);
}

/** Alias for {@link stopLiveEvents} — full session reset on logout / account switch. */
export function resetLiveEvents(): void {
  authFailedToken = null;
  stopLiveEvents();
}

function reportDesktopSseState(value: boolean): void {
  if (typeof window === "undefined") return;
  const fn = window.mementoDesktop?.reportSseState;
  if (typeof fn !== "function") return;
  try {
    void fn(value);
  } catch (err) {
    logWebDiagIfUnexpected("live-events:setConnected:desktop-bridge", err);
  }
}

function forwardDesktopNotification(event: LiveEvent): void {
  if (typeof window === "undefined") return;
  const fn = window.mementoDesktop?.forwardNotification;
  if (typeof fn !== "function") return;
  if (!event.data || typeof event.data !== "object") return;
  try {
    void fn(event.data);
  } catch (err) {
    logWebDiagIfUnexpected("live-events:dispatch:desktop-notification", err);
  }
}

function setConnected(value: boolean): void {
  if (connected === value) return;
  connected = value;
  reportDesktopSseState(value);
  if (typeof window !== "undefined" && typeof window.ReactNativeWebView?.postMessage === "function") {
    try {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "sse_status", connected: value }));
    } catch (err) {
      logWebDiagIfUnexpected("live-events:setConnected:mobile-bridge", err);
    }
  }
  for (const h of statusHandlers) {
    try {
      h(value);
    } catch (err) {
      logWebDiag("live-events:setConnected", err);
    }
  }
}

/**
 * Called right after login / token update: if the live stream was started before dr_token existed
 * (so it sat in the 10 s backoff) or was stopped on account switch, connect immediately.
 */
export function wakeLiveEvents(): void {
  if (typeof window === "undefined") return;
  const currentToken = localStorage.getItem("dr_token");
  if (!currentToken) return;
  if (authFailedToken !== null && currentToken === authFailedToken) return;
  authFailedToken = null;
  stopped = false;
  if (!started) return;
  if (connected || abort) return;
  retryDelay = 2_000;
  reconnectSoon(0);
}

function dispatch(event: LiveEvent): void {
  // A run started or ended: what was shared of its status is out of date
  if (event.type === "ask_run") forgetRunStatus((event.data as { conversation_id?: string }).conversation_id);
  // Device presence, capabilities, discovery or quota report changed: drop cached snapshots before listeners re-fetch
  if (event.type === "device_status") {
    invalidateApiCache("/api/devices");
    invalidateApiCache("/api/agent/quotas");
    invalidateApiCache("/api/ask/capabilities");
  } else if (event.type === "device_quotas") {
    invalidateApiCache("/api/agent/quotas");
  } else if (event.type === "device_capabilities") {
    invalidateApiCache("/api/devices");
    invalidateApiCache("/api/ask/capabilities");
    invalidateApiCache("/api/tools");
  } else if (event.type === "device_discovery") {
    invalidateApiCache("/api/devices");
    invalidateApiCache("/api/projects");
    invalidateApiCache("/api/tools");
  } else if (event.type === "notification") {
    forwardDesktopNotification(event);
  }
  const set = handlers.get(event.type);
  if (!set) return;
  for (const h of set) {
    try {
      h(event);
    } catch (err) {
      logWebDiag("live-events:dispatch", err);
    }
  }
}

function ensureStarted(): void {
  if (typeof window === "undefined") return;
  if (started) {
    const currentToken = localStorage.getItem("dr_token");
    if (stopped && currentToken && currentToken !== authFailedToken) {
      authFailedToken = null;
      stopped = false;
      retryDelay = 2_000;
      reconnectSoon(0);
    }
    return;
  }
  started = true;
  stopped = false;
  const markDocumentHidden = () => {
    if (!hiddenAt) hiddenAt = Date.now();
  };
  const markBlurred = () => {
    if (!blurredAt) blurredAt = Date.now();
  };
  // Come back right away when the tab/app is shown again or the network returns.
  // Separate true OS background resumes (`memento_app_active`), passive visibility/focus wakes, and
  // in-app route switches (`memento_wake_stream`): brief desktop Alt/Cmd-Tab blur/focus keeps the
  // healthy TCP socket alive instead of triggering a reconnect storm.
  const wake = (mode: "passive" | "app_resume" | "route" = "passive") => {
    if (stopped) return;
    if (document.visibilityState === "hidden") {
      markDocumentHidden();
      return;
    }
    const now = Date.now();
    const wasDocumentHidden = hiddenAt > 0;
    const hiddenAwayMs = wasDocumentHidden ? now - hiddenAt : 0;
    const blurAwayMs = blurredAt > 0 ? now - blurredAt : 0;
    const awayMs = Math.max(hiddenAwayMs, blurAwayMs);
    hiddenAt = 0;
    blurredAt = 0;
    if (!connected) {
      // If a pre-background connect() attempt is hung on a dead socket, cancel it so a fresh one starts now.
      if (abort) {
        if (connectStartedAt > 0 && now - connectStartedAt > 2_000) {
          wakeTriggered = true;
          abort.abort();
        }
        return;
      }
      retryDelay = 2_000;
      reconnectSoon(0);
      return;
    }
    if (mode === "route") {
      // In-app route switch: leave a live, healthy push socket alone instead of tearing it down every 2.5s.
      if (now - lastDataAt >= SILENCE_TIMEOUT_MS) {
        wakeTriggered = true;
        abort?.abort();
      }
      return;
    }
    if (mode === "app_resume") {
      // Back from another app, iOS/Android usually froze the old TCP socket without firing close/error:
      // reopen immediately instead of waiting 50s for SILENCE_TIMEOUT_MS.
      if (awayMs >= RESUME_REOPEN_AWAY_MS || now - lastDataAt > RESUME_REOPEN_AWAY_MS) {
        wakeTriggered = true;
        abort?.abort();
      }
      return;
    }
    // Passive visibilitychange / focus / online while already connected:
    // Reopen only if the document was genuinely hidden for >=2.5s, away for >=30s (OS sleep),
    // or the stream actually went silent past SILENCE_TIMEOUT_MS.
    const shouldReopenPassive =
      (wasDocumentHidden && hiddenAwayMs >= RESUME_REOPEN_AWAY_MS) ||
      awayMs >= PASSIVE_LONG_AWAY_MS ||
      now - lastDataAt >= SILENCE_TIMEOUT_MS;
    if (shouldReopenPassive) {
      wakeTriggered = true;
      abort?.abort();
    }
  };
  const onPassiveWake = () => wake("passive");
  const onAppResumeWake = () => wake("app_resume");
  const onRouteWake = () => wake("route");
  const onApiBaseChanged = () => {
    if (stopped) return;
    retryDelay = 2_000;
    if (abort) {
      wakeTriggered = true;
      apiBaseChangedTriggered = true;
      abort.abort();
      return;
    }
    reconnectSoon(0);
  };
  const onPageUnload = () => {
    if (connected) {
      reportDesktopSseState(false);
    }
  };
  document.addEventListener("visibilitychange", onPassiveWake);
  window.addEventListener("online", onPassiveWake);
  window.addEventListener("focus", onPassiveWake);
  window.addEventListener("blur", markBlurred);
  window.addEventListener("memento_app_active", onAppResumeWake);
  window.addEventListener("memento_wake_stream", onRouteWake);
  window.addEventListener("memento_api_base_changed", onApiBaseChanged);
  window.addEventListener("pagehide", onPageUnload);
  window.addEventListener("beforeunload", onPageUnload);
  void connect();
}

function reconnectSoon(delay: number): void {
  if (stopped) return;
  if (retryTimer) clearTimeout(retryTimer);
  const myEpoch = sessionEpoch;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (stopped || myEpoch !== sessionEpoch) return;
    void connect();
  }, delay);
}

async function connect(): Promise<void> {
  if (stopped || abort) return;
  const myEpoch = sessionEpoch;
  const token = readStoredToken();
  if (!token) {
    reconnectSoon(10_000); // not logged in yet
    return;
  }
  const ctrl = new AbortController();
  abort = ctrl;
  connectStartedAt = Date.now();
  let openedAt = 0;
  let immediateRetry = false;
  let watchdog = setTimeout(() => ctrl.abort(), OPEN_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "text/event-stream" };
    if (lastEventId) headers["Last-Event-ID"] = lastEventId;
    const res = await fetch(`${getApiBase()}/api/events/stream`, {
      headers,
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (myEpoch !== sessionEpoch || stopped) return;
    if (res.status === 401) {
      clearTimeout(watchdog);
      const latestToken = readStoredToken();
      if (latestToken && latestToken !== token) {
        // Another request/tab already rotated dr_token — reconnect immediately with the fresh token.
        authFailedToken = null;
        immediateRetry = true;
      } else if (getStoredRefreshToken()) {
        const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: token });
        if (myEpoch !== sessionEpoch || stopped) return;
        if (refreshed.status === "refreshed" && refreshed.accessToken) {
          authFailedToken = null;
          immediateRetry = true;
        } else if (refreshed.status === "transient_error") {
          throw new Error("events auth refresh temporarily unavailable");
        } else {
          const afterToken = readStoredToken();
          if (afterToken && afterToken !== token) {
            authFailedToken = null;
            immediateRetry = true;
          } else {
            authFailedToken = token;
            stopLiveEvents();
            return;
          }
        }
      } else {
        // No refresh token available — stop reconnecting until a fresh token wakes the stream.
        authFailedToken = token;
        stopLiveEvents();
        return;
      }
    } else if (res.status === 403) {
      // Credentials explicitly forbidden — stop reconnecting until a new token wakes the stream.
      authFailedToken = token;
      stopLiveEvents();
      return;
    }
    if (!immediateRetry) {
      if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done || myEpoch !== sessionEpoch || stopped) break;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => ctrl.abort(), SILENCE_TIMEOUT_MS);
        lastDataAt = Date.now();
        if (!openedAt) {
          openedAt = lastDataAt;
          retryDelay = 2_000;
          setConnected(true);
        }
        buf += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          if (myEpoch !== sessionEpoch || stopped) break;
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          const lines = block.split("\n");
          const id = lines.find((l) => l.startsWith("id:"));
          if (id) lastEventId = id.slice(3).trim();
          const data = lines
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          try {
            const event = JSON.parse(data) as LiveEvent;
            if (event?.type && event.type !== "keepalive") dispatch(event);
          } catch (err) {
            logWebDiagIfUnexpected("live-events:connect", err, undefined, { ignoreSyntaxError: true });
          }
        }
      }
    }
  } catch (err) {
    logWebDiagIfUnexpected("live-events:connect:L339", err, undefined, { ignoreSyntaxError: true });
  } finally {
    clearTimeout(watchdog);
    if (abort === ctrl) {
      abort = null;
      connectStartedAt = 0;
    }
    if (myEpoch === sessionEpoch) {
      setConnected(false);
    }
  }
  if (stopped || myEpoch !== sessionEpoch) return;
  if (immediateRetry) {
    wakeTriggered = false;
    apiBaseChangedTriggered = false;
    retryDelay = 2_000;
    reconnectSoon(0);
    return;
  }
  // Wake-triggered abort reopens immediately (no backoff); otherwise a connection that was up a while
  // reopens fast, while one that failed straight away backs off up to a minute.
  const woke = wakeTriggered;
  const apiBaseSwitched = apiBaseChangedTriggered;
  wakeTriggered = false;
  apiBaseChangedTriggered = false;
  if (woke && (apiBaseSwitched || document.visibilityState !== "hidden")) {
    retryDelay = 2_000;
    reconnectSoon(0);
    return;
  }
  const wasUp = openedAt > 0 && Date.now() - openedAt > 10_000;
  const delay = wasUp ? 500 : (retryDelay = Math.min(retryDelay * 2, 60_000));
  reconnectSoon(document.visibilityState === "hidden" ? Math.max(delay, 30_000) : delay);
}
