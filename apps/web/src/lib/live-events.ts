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
import { APP_ACTIVE_EVENT, APP_BACKGROUND_EVENT, parseAppActiveEvent } from "@/lib/mobile-lifecycle";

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

// Plain-HTTP (HTTP/1.1) LAN / standalone single-SSE Leader Tab coordination:
// browsers enforce a 6-connection-per-origin limit on HTTP/1.1, so multiple tabs opening
// independent EventStreams quickly starve API requests. On HTTPS (HTTP/2 multiplexed), each
// tab connects directly with zero coordination overhead.
export const LIVE_SSE_CHANNEL_PREFIX = "memento_live_sse_v1:";
export const LIVE_SSE_LEASE_PREFIX = "memento_live_sse_lease_v1:";
export const LEADER_HEARTBEAT_MS = 4_000;
export const LEADER_LEASE_TTL_MS = 10_000;
const FOLLOWER_CHECK_MS = 3_000;
const WINDOW_CLEANUP_SYM = Symbol.for("memento.liveEvents.cleanup");

interface LeaderLease {
  id: string;
  ts: number;
  claimedAt: number;
  connected: boolean;
  tokenFp: string;
}

type LeaderMessage =
  | { type: "leader_claim"; leaderId: string; claimedAt: number; connected: boolean; tokenFp: string }
  | { type: "heartbeat"; leaderId: string; claimedAt: number; connected: boolean; tokenFp: string }
  | { type: "status"; leaderId: string; connected: boolean; tokenFp: string }
  | { type: "event"; leaderId: string; tokenFp: string; event: LiveEvent }
  | { type: "leader_bye"; leaderId: string; tokenFp: string }
  | { type: "follower_hello"; tabId: string; tokenFp: string };

const tabId =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

let coordinatorRole: "direct" | "leader" | "follower" = "direct";
let leaderChannel: BroadcastChannel | null = null;
let leaderChannelApiBase: string | null = null;
let leaderTokenFp: string | null = null;
let leaderClaimedAt = 0;
let leaderHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
let followerCheckTimer: ReturnType<typeof setInterval> | null = null;
let lastLeaderHeartbeatAt = 0;

function readStoredToken(): string | null {
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function"
      ? localStorage.getItem("dr_token")
      : null;
  } catch {
    return null;
  }
}

/** Lightweight non-reversible FNV-1a token fingerprint so lease/BroadcastChannel never store raw JWTs. */
function tokenFingerprint(token: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function parseTokenSubject(token: string | null | undefined): string | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const jsonStr =
      typeof atob === "function"
        ? new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))
        : typeof Buffer !== "undefined"
          ? Buffer.from(padded, "base64").toString("utf8")
          : "";
    if (!jsonStr) return null;
    const payload = JSON.parse(jsonStr) as Record<string, unknown> | null;
    if (!payload || typeof payload !== "object") return null;
    for (const key of ["sub", "user_id", "uid", "id"] as const) {
      const val = payload[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (typeof val === "number" && Number.isFinite(val)) return String(val);
    }
    return null;
  } catch {
    return null;
  }
}

function isHttpLeaderSyncEnabled(): boolean {
  if (typeof window === "undefined") return false;
  if (window.location?.protocol !== "http:") return false;
  if (typeof BroadcastChannel !== "function") return false;
  try {
    return (
      typeof localStorage !== "undefined" &&
      typeof localStorage.getItem === "function" &&
      typeof localStorage.setItem === "function" &&
      typeof localStorage.removeItem === "function"
    );
  } catch {
    return false;
  }
}

function leaseKeyFor(apiBase: string): string {
  return `${LIVE_SSE_LEASE_PREFIX}${apiBase}`;
}

function readLeaderLease(apiBase: string): LeaderLease | null {
  try {
    if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return null;
    const raw = localStorage.getItem(leaseKeyFor(apiBase));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LeaderLease> | null;
    if (
      !parsed ||
      typeof parsed.id !== "string" ||
      typeof parsed.ts !== "number" ||
      typeof parsed.tokenFp !== "string"
    ) {
      return null;
    }
    return {
      id: parsed.id,
      ts: parsed.ts,
      claimedAt: typeof parsed.claimedAt === "number" ? parsed.claimedAt : parsed.ts,
      connected: Boolean(parsed.connected),
      tokenFp: parsed.tokenFp,
    };
  } catch {
    return null;
  }
}

function writeLeaderLease(apiBase: string, lease: LeaderLease): void {
  try {
    if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
    localStorage.setItem(leaseKeyFor(apiBase), JSON.stringify(lease));
  } catch {
    // Ignore private-browsing / quota errors
  }
}

function releaseOwnLeaderLease(apiBase: string | null): void {
  if (!apiBase) return;
  try {
    const existing = readLeaderLease(apiBase);
    if (existing && existing.id === tabId && typeof localStorage !== "undefined" && typeof localStorage.removeItem === "function") {
      localStorage.removeItem(leaseKeyFor(apiBase));
    }
  } catch {
    // Ignore storage errors
  }
}

function postLeaderMessage(msg: LeaderMessage): void {
  if (!leaderChannel) return;
  try {
    leaderChannel.postMessage(msg);
  } catch {
    // Channel may already be closed during unload
  }
}

function clearCoordinatorTimers(): void {
  if (leaderHeartbeatTimer) {
    clearInterval(leaderHeartbeatTimer);
    leaderHeartbeatTimer = null;
  }
  if (followerCheckTimer) {
    clearInterval(followerCheckTimer);
    followerCheckTimer = null;
  }
}

function teardownCoordinator(broadcastBye: boolean): void {
  const wasLeader = coordinatorRole === "leader";
  const prevBase = leaderChannelApiBase;
  const prevFp = leaderTokenFp;
  clearCoordinatorTimers();
  if (wasLeader) {
    releaseOwnLeaderLease(prevBase);
    if (broadcastBye && prevFp) {
      postLeaderMessage({ type: "leader_bye", leaderId: tabId, tokenFp: prevFp });
    }
  }
  if (leaderChannel) {
    try {
      leaderChannel.close();
    } catch {
      // Ignore close errors
    }
    leaderChannel = null;
  }
  leaderChannelApiBase = null;
  leaderTokenFp = null;
  leaderClaimedAt = 0;
  lastLeaderHeartbeatAt = 0;
  coordinatorRole = "direct";
}

function abortActiveStreamOnly(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const active = abort;
  abort = null;
  connectStartedAt = 0;
  lastDataAt = 0;
  if (active) {
    try {
      active.abort();
    } catch (err) {
      logWebDiagIfUnexpected("live-events:abortActiveStreamOnly", err);
    }
  }
}

function openLeaderChannel(apiBase: string): BroadcastChannel | null {
  if (leaderChannel && leaderChannelApiBase === apiBase) {
    return leaderChannel;
  }
  if (leaderChannel) {
    try {
      leaderChannel.close();
    } catch {
      // Ignore close errors
    }
    leaderChannel = null;
  }
  try {
    const ch = new BroadcastChannel(`${LIVE_SSE_CHANNEL_PREFIX}${apiBase}`);
    ch.onmessage = (ev: MessageEvent<LeaderMessage>) => {
      handleLeaderChannelMessage(ev.data);
    };
    leaderChannel = ch;
    leaderChannelApiBase = apiBase;
    return ch;
  } catch {
    leaderChannel = null;
    leaderChannelApiBase = null;
    return null;
  }
}

function shouldYieldLeadershipTo(peerId: string, peerClaimedAt: number): boolean {
  if (peerClaimedAt < leaderClaimedAt) return true;
  if (peerClaimedAt > leaderClaimedAt) return false;
  return peerId < tabId;
}

function becomeLeader(apiBase: string, fp: string): void {
  clearCoordinatorTimers();
  coordinatorRole = "leader";
  leaderTokenFp = fp;
  leaderClaimedAt = Date.now();
  openLeaderChannel(apiBase);
  writeLeaderLease(apiBase, {
    id: tabId,
    ts: leaderClaimedAt,
    claimedAt: leaderClaimedAt,
    connected,
    tokenFp: fp,
  });
  postLeaderMessage({
    type: "leader_claim",
    leaderId: tabId,
    claimedAt: leaderClaimedAt,
    connected,
    tokenFp: fp,
  });
  leaderHeartbeatTimer = setInterval(() => {
    if (stopped || coordinatorRole !== "leader" || !leaderChannelApiBase || !leaderTokenFp) return;
    const now = Date.now();
    const existing = readLeaderLease(leaderChannelApiBase);
    if (
      existing &&
      existing.id !== tabId &&
      existing.tokenFp === leaderTokenFp &&
      now - existing.ts < LEADER_LEASE_TTL_MS &&
      shouldYieldLeadershipTo(existing.id, existing.claimedAt)
    ) {
      demoteToFollower(leaderChannelApiBase, leaderTokenFp, existing.connected);
      return;
    }
    writeLeaderLease(leaderChannelApiBase, {
      id: tabId,
      ts: now,
      claimedAt: leaderClaimedAt,
      connected,
      tokenFp: leaderTokenFp,
    });
    postLeaderMessage({
      type: "heartbeat",
      leaderId: tabId,
      claimedAt: leaderClaimedAt,
      connected,
      tokenFp: leaderTokenFp,
    });
  }, LEADER_HEARTBEAT_MS);
  void connect();
}

function demoteToFollower(apiBase: string, fp: string, leaderConnected: boolean): void {
  const myBase = apiBase;
  clearCoordinatorTimers();
  releaseOwnLeaderLease(myBase);
  coordinatorRole = "follower";
  leaderTokenFp = fp;
  leaderClaimedAt = 0;
  lastLeaderHeartbeatAt = Date.now();
  // Bump sessionEpoch so any aborted leader stream finally block does not flip follower status or retry
  sessionEpoch += 1;
  abortActiveStreamOnly();
  openLeaderChannel(myBase);
  setConnected(leaderConnected);
  postLeaderMessage({ type: "follower_hello", tabId, tokenFp: fp });
  followerCheckTimer = setInterval(() => {
    if (stopped || coordinatorRole !== "follower") return;
    const curToken = readStoredToken();
    if (!curToken) {
      stopLiveEvents();
      return;
    }
    const curBase = getApiBase();
    const curFp = tokenFingerprint(curToken);
    if (curBase !== leaderChannelApiBase || curFp !== leaderTokenFp) {
      startOrCoordinate();
      return;
    }
    const now = Date.now();
    const lease = readLeaderLease(curBase);
    const leaseAlive =
      Boolean(lease) &&
      lease!.id !== tabId &&
      lease!.tokenFp === curFp &&
      now - lease!.ts < LEADER_LEASE_TTL_MS;
    if (!leaseAlive && now - lastLeaderHeartbeatAt >= LEADER_LEASE_TTL_MS) {
      setConnected(false);
      becomeLeader(curBase, curFp);
    }
  }, FOLLOWER_CHECK_MS);
}

function handleLeaderChannelMessage(msg: LeaderMessage | null | undefined): void {
  if (!msg || typeof msg !== "object" || stopped) return;
  const curToken = readStoredToken();
  if (!curToken) return;
  const curFp = tokenFingerprint(curToken);
  if (msg.tokenFp !== curFp) return;

  if (msg.type === "follower_hello") {
    if (coordinatorRole === "leader") {
      postLeaderMessage({ type: "status", leaderId: tabId, connected, tokenFp: curFp });
    }
    return;
  }

  if (msg.type === "leader_claim" || msg.type === "heartbeat") {
    if (msg.leaderId === tabId) return;
    lastLeaderHeartbeatAt = Date.now();
    if (coordinatorRole === "leader") {
      if (shouldYieldLeadershipTo(msg.leaderId, msg.claimedAt)) {
        demoteToFollower(getApiBase(), curFp, msg.connected);
      } else {
        postLeaderMessage({
          type: "leader_claim",
          leaderId: tabId,
          claimedAt: leaderClaimedAt,
          connected,
          tokenFp: curFp,
        });
      }
      return;
    }
    if (coordinatorRole === "follower") {
      setConnected(Boolean(msg.connected));
    }
    return;
  }

  if (msg.type === "status") {
    if (msg.leaderId === tabId) return;
    if (coordinatorRole === "follower") {
      lastLeaderHeartbeatAt = Date.now();
      setConnected(Boolean(msg.connected));
    }
    return;
  }

  if (msg.type === "event") {
    if (msg.leaderId === tabId) return;
    if (coordinatorRole === "follower" && msg.event?.type) {
      lastLeaderHeartbeatAt = Date.now();
      if (!connected) setConnected(true);
      dispatch(msg.event);
    }
    return;
  }

  if (msg.type === "leader_bye") {
    if (msg.leaderId === tabId) return;
    if (coordinatorRole === "follower") {
      setConnected(false);
      const apiBase = getApiBase();
      const lease = readLeaderLease(apiBase);
      if (!lease || lease.id === msg.leaderId || Date.now() - lease.ts >= LEADER_LEASE_TTL_MS) {
        becomeLeader(apiBase, curFp);
      }
    }
  }
}

function startOrCoordinate(): void {
  if (stopped) return;
  const token = readStoredToken();
  if (!token) {
    teardownCoordinator(false);
    reconnectSoon(10_000);
    return;
  }
  if (!isHttpLeaderSyncEnabled()) {
    if (coordinatorRole !== "direct") {
      teardownCoordinator(false);
    }
    void connect();
    return;
  }
  const apiBase = getApiBase();
  const fp = tokenFingerprint(token);
  if (coordinatorRole === "leader" && leaderChannelApiBase === apiBase && leaderTokenFp === fp) {
    if (!connected && !abort) {
      void connect();
    }
    return;
  }
  if (coordinatorRole === "leader" && (leaderChannelApiBase !== apiBase || leaderTokenFp !== fp)) {
    teardownCoordinator(false);
    sessionEpoch += 1;
    abortActiveStreamOnly();
  }
  const lease = readLeaderLease(apiBase);
  const now = Date.now();
  if (lease && lease.id !== tabId && lease.tokenFp === fp && now - lease.ts < LEADER_LEASE_TTL_MS) {
    demoteToFollower(apiBase, fp, lease.connected);
    return;
  }
  becomeLeader(apiBase, fp);
}

/** Expose current coordination role (`"direct" | "leader" | "follower"`) for diagnostics & unit tests. */
export function getLiveCoordinatorRoleForTests(): "direct" | "leader" | "follower" {
  return coordinatorRole;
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
  teardownCoordinator(false);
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
  if (coordinatorRole === "leader" && leaderChannelApiBase && leaderTokenFp) {
    writeLeaderLease(leaderChannelApiBase, {
      id: tabId,
      ts: Date.now(),
      claimedAt: leaderClaimedAt || Date.now(),
      connected: value,
      tokenFp: leaderTokenFp,
    });
    postLeaderMessage({ type: "status", leaderId: tabId, connected: value, tokenFp: leaderTokenFp });
  }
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
  const currentToken = readStoredToken();
  if (!currentToken) return;
  if (authFailedToken !== null && currentToken === authFailedToken) return;
  authFailedToken = null;
  stopped = false;
  if (!started) return;
  if (isHttpLeaderSyncEnabled()) {
    const fp = tokenFingerprint(currentToken);
    if (coordinatorRole === "leader" && leaderTokenFp === fp && (connected || abort)) return;
    if (coordinatorRole === "follower" && leaderTokenFp === fp && connected) return;
    retryDelay = 2_000;
    reconnectSoon(0);
    return;
  }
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
  // If this window previously loaded an earlier module instance (e.g. HMR or isolated test reload),
  // cleanly shut down its orphaned BroadcastChannel/timers before binding the new instance.
  const winRecord = window as unknown as Record<symbol, (() => void) | undefined>;
  const prevCleanup = winRecord[WINDOW_CLEANUP_SYM];
  if (typeof prevCleanup === "function") {
    try {
      prevCleanup();
    } catch {
      // Ignore cleanup errors from stale instance
    }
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
  const wake = (mode: "passive" | "app_resume" | "route" = "passive", extraAwayMs = 0) => {
    if (stopped) return;
    if (document.visibilityState === "hidden") {
      markDocumentHidden();
      return;
    }
    if (coordinatorRole === "follower") {
      const curToken = readStoredToken();
      if (!curToken) return;
      const curBase = getApiBase();
      const curFp = tokenFingerprint(curToken);
      const lease = readLeaderLease(curBase);
      const leaseAlive =
        Boolean(lease) &&
        lease!.id !== tabId &&
        lease!.tokenFp === curFp &&
        Date.now() - lease!.ts < LEADER_LEASE_TTL_MS;
      if (!leaseAlive) {
        setConnected(false);
        becomeLeader(curBase, curFp);
      } else {
        postLeaderMessage({ type: "follower_hello", tabId, tokenFp: curFp });
      }
      return;
    }
    const now = Date.now();
    const wasDocumentHidden = hiddenAt > 0;
    const hiddenAwayMs = wasDocumentHidden ? now - hiddenAt : 0;
    const blurAwayMs = blurredAt > 0 ? now - blurredAt : 0;
    const awayMs = Math.max(hiddenAwayMs, blurAwayMs, extraAwayMs);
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
      if (
        awayMs >= RESUME_REOPEN_AWAY_MS ||
        now - lastDataAt > RESUME_REOPEN_AWAY_MS ||
        now - lastDataAt >= SILENCE_TIMEOUT_MS
      ) {
        wakeTriggered = true;
        abort?.abort();
      }
      return;
    }
    // Passive visibilitychange / focus / online / brief system overlay while already connected:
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
  const onAppResumeWake = (e?: Event) => {
    const parsed = parseAppActiveEvent(e);
    if (parsed.isTransientOverlay) {
      wake("passive", parsed.wasAwayMs);
      return;
    }
    wake("app_resume", parsed.wasAwayMs);
  };
  const onRouteWake = () => wake("route");
  const onApiBaseChanged = () => {
    if (stopped) return;
    lastEventId = null;
    retryDelay = 2_000;
    if (!readStoredToken()) {
      stopLiveEvents();
      return;
    }
    if (isHttpLeaderSyncEnabled()) {
      teardownCoordinator(false);
      sessionEpoch += 1;
      abortActiveStreamOnly();
      setConnected(false);
      startOrCoordinate();
      return;
    }
    if (abort) {
      wakeTriggered = true;
      apiBaseChangedTriggered = true;
      abort.abort();
      return;
    }
    reconnectSoon(0);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) {
      authFailedToken = null;
      stopLiveEvents();
      return;
    }
    if (event.key === "memento_custom_server") {
      if (event.newValue === event.oldValue) return;
      authFailedToken = null;
      lastEventId = null;
      if (!readStoredToken()) {
        stopLiveEvents();
        return;
      }
      stopped = false;
      onApiBaseChanged();
      return;
    }
    if (event.key === "dr_token") {
      if (event.newValue === event.oldValue) return;
      const nextToken = event.newValue && event.newValue.trim() ? event.newValue : null;
      if (!nextToken) {
        authFailedToken = null;
        stopLiveEvents();
        return;
      }
      const oldSub = parseTokenSubject(event.oldValue);
      const newSub = parseTokenSubject(nextToken);
      const isSameAccount = Boolean(oldSub && newSub && oldSub === newSub);
      authFailedToken = null;
      if (!event.oldValue || !isSameAccount) {
        // Cross-tab login or account switch: discard old cursor/connection and connect fresh
        lastEventId = null;
        stopped = false;
        retryDelay = 2_000;
        teardownCoordinator(false);
        sessionEpoch += 1;
        abortActiveStreamOnly();
        setConnected(false);
        startOrCoordinate();
        return;
      }
      if (stopped || (!connected && !abort && coordinatorRole !== "follower")) {
        wakeLiveEvents();
      }
    }
  };
  const onPageUnload = () => {
    if (coordinatorRole === "leader") {
      teardownCoordinator(true);
      abortActiveStreamOnly();
    } else if (coordinatorRole === "follower") {
      teardownCoordinator(false);
    }
    if (connected) {
      reportDesktopSseState(false);
    }
  };
  document.addEventListener("visibilitychange", onPassiveWake);
  window.addEventListener("online", onPassiveWake);
  window.addEventListener("focus", onPassiveWake);
  window.addEventListener("blur", markBlurred);
  window.addEventListener("storage", onStorage);
  window.addEventListener(APP_BACKGROUND_EVENT, markDocumentHidden);
  window.addEventListener(APP_ACTIVE_EVENT, onAppResumeWake);
  window.addEventListener("memento_wake_stream", onRouteWake);
  window.addEventListener("memento_api_base_changed", onApiBaseChanged);
  window.addEventListener("pagehide", onPageUnload);
  window.addEventListener("beforeunload", onPageUnload);
  winRecord[WINDOW_CLEANUP_SYM] = () => {
    document.removeEventListener("visibilitychange", onPassiveWake);
    window.removeEventListener("online", onPassiveWake);
    window.removeEventListener("focus", onPassiveWake);
    window.removeEventListener("blur", markBlurred);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(APP_BACKGROUND_EVENT, markDocumentHidden);
    window.removeEventListener(APP_ACTIVE_EVENT, onAppResumeWake);
    window.removeEventListener("memento_wake_stream", onRouteWake);
    window.removeEventListener("memento_api_base_changed", onApiBaseChanged);
    window.removeEventListener("pagehide", onPageUnload);
    window.removeEventListener("beforeunload", onPageUnload);
    stopLiveEvents();
  };
  startOrCoordinate();
}

function reconnectSoon(delay: number): void {
  if (stopped) return;
  if (retryTimer) clearTimeout(retryTimer);
  const myEpoch = sessionEpoch;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (stopped || myEpoch !== sessionEpoch) return;
    startOrCoordinate();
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
            if (event?.type && event.type !== "keepalive") {
              dispatch(event);
              if (coordinatorRole === "leader" && leaderTokenFp) {
                postLeaderMessage({
                  type: "event",
                  leaderId: tabId,
                  tokenFp: leaderTokenFp,
                  event,
                });
              }
            }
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
