import {
  isAuthSessionSummary,
  isTokenScope,
  type AuthSessionSummary,
  type RefreshTokenPayload,
} from "@memento/core";
import { fetchWithTimeout, type FetchLike } from "./api";
import { DEFAULT_UI_ORIGIN, type ResolvedRoute, type RouteMode, type StandaloneProfile } from "./standalone-route";
import type { OfflineSnapshotItem } from "./webview-bridge";

/** Stay safely below expo-secure-store's 2048-byte per-entry limit on iOS/Android (legacy helper). */
export const MAX_SECURE_SNAPSHOT_BYTES = 1800;
/** Upper bound for local file-backed offline snapshots in the app document directory (256 KB). */
export const MAX_FILE_SNAPSHOT_BYTES = 256 * 1024;
export const COLD_START_REFRESH_TIMEOUT_MS = 8_000;
export const FOREGROUND_TOKEN_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
export const ROUTE_UPGRADE_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_TRANSIENT_OVERLAY_THRESHOLD_MS = 2_000;
export const PREWARM_ORIGIN_TIMEOUT_MS = 2_500;
export const PREWARM_ORIGIN_DEDUPE_MS = 30_000;

const lastPrewarmAtByOrigin = new Map<string, number>();

/** Reset per-origin preconnect dedupe timestamps (test helper). */
export function resetPrewarmOriginCacheForTests(): void {
  lastPrewarmAtByOrigin.clear();
}

/**
 * Fire a lightweight non-blocking `HEAD ${origin}/build-id` request (2500ms AbortController timeout)
 * to pre-warm DNS + TCP + TLS 1.3 session tickets in parallel with React Native / WebView mount.
 * Deduped per normalized origin within 30s and silently swallows all errors.
 */
export async function prewarmOriginConnection(
  origin: string,
  fetchImpl: FetchLike = fetch,
  opts: { timeoutMs?: number; nowMs?: number } = {},
): Promise<boolean> {
  if (!origin || typeof origin !== "string") return false;
  const trimmed = origin.trim();
  if (!trimmed) return false;
  let normalizedOrigin: string;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    normalizedOrigin = parsed.origin;
  } catch {
    return false;
  }

  const nowMs = opts.nowMs ?? Date.now();
  const prevAt = lastPrewarmAtByOrigin.get(normalizedOrigin);
  if (prevAt !== undefined && nowMs - prevAt < PREWARM_ORIGIN_DEDUPE_MS) {
    return false;
  }
  lastPrewarmAtByOrigin.set(normalizedOrigin, nowMs);

  const timeoutMs = opts.timeoutMs ?? PREWARM_ORIGIN_TIMEOUT_MS;
  try {
    await fetchWithTimeout(
      `${normalizedOrigin}/build-id`,
      { method: "HEAD", cache: "no-store" },
      timeoutMs,
      fetchImpl,
    );
    return true;
  } catch {
    return false;
  }
}

/** Dedicated Keychain service shared between Expo SecureStore (JS) and iOS Live Activity native code. */
export const NATIVE_CREDENTIAL_KEYCHAIN_SERVICE = "com.ihasy.memento.native";
export const NATIVE_TOKEN_KEYCHAIN_KEY = "memento_token";
export const REFRESH_TOKEN_KEY = "memento.refresh_token";
export const SNAPSHOT_DIR_NAME = "memento_snapshots";

/**
 * Decide whether returning to the foreground should proactively refresh the 24h JWT.
 * Throttled (default 30 min) so quick app switches stay zero-overhead while multi-hour / overnight
 * background sessions refresh cleanly before WebView requests hit 401.
 */
export function shouldRefreshTokenOnResume(
  lastRefreshAtMs: number,
  nowMs = Date.now(),
  intervalMs = FOREGROUND_TOKEN_REFRESH_INTERVAL_MS,
): boolean {
  if (!Number.isFinite(lastRefreshAtMs) || lastRefreshAtMs <= 0) return true;
  return nowMs - lastRefreshAtMs >= intervalMs;
}

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).length;
}

function truncateStringToBytes(str: string, maxChars: number): string {
  const trimmed = str.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, Math.max(0, maxChars - 1))}…` : trimmed;
}

/** Map a logical snapshot key to a safe filename under the app document snapshot directory. */
export function snapshotFileName(key: string): string {
  const cleaned = (key || "snapshot")
    .trim()
    .replace(/\.{2,}/g, "_")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 80);
  return `${cleaned || "snapshot"}.json`;
}

/**
 * Compact and bound snapshot payloads before writing to SecureStore so we never exceed
 * its 2KB ceiling on Android Keystore / iOS Keychain.
 */
export function serializeBoundedSnapshot(data: unknown, maxBytes = MAX_SECURE_SNAPSHOT_BYTES): string | null {
  if (Array.isArray(data)) {
    const compact: OfflineSnapshotItem[] = [];
    for (const raw of data.slice(0, 5)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.slice(0, 64) : "";
      const title = typeof rec.title === "string" ? truncateStringToBytes(rec.title, 60) : "未命名会话";
      const time = typeof rec.time === "string" ? rec.time.slice(0, 32) : undefined;
      compact.push(time ? { id, title, time } : { id, title });
    }
    while (compact.length > 0) {
      const json = JSON.stringify(compact);
      if (utf8ByteLength(json) <= maxBytes) return json;
      compact.pop();
    }
    return null;
  }
  try {
    const json = JSON.stringify(data);
    return utf8ByteLength(json) <= maxBytes ? json : null;
  } catch {
    return null;
  }
}

/**
 * Serialize non-sensitive offline snapshots for local document-directory file storage
 * (no longer constrained by SecureStore's 2KB limit).
 */
export function serializeSnapshotPayload(data: unknown, maxBytes = MAX_FILE_SNAPSHOT_BYTES): string | null {
  if (Array.isArray(data)) {
    const items: OfflineSnapshotItem[] = [];
    for (const raw of data.slice(0, 50)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.slice(0, 128) : "";
      const title = typeof rec.title === "string" ? truncateStringToBytes(rec.title, 160) : "未命名会话";
      const time = typeof rec.time === "string" ? rec.time.slice(0, 64) : undefined;
      items.push(time ? { id, title, time } : { id, title });
    }
    while (items.length > 0) {
      const json = JSON.stringify(items);
      if (utf8ByteLength(json) <= maxBytes) return json;
      items.pop();
    }
    return null;
  }
  try {
    const json = JSON.stringify(data);
    return utf8ByteLength(json) <= maxBytes ? json : null;
  } catch {
    return null;
  }
}

/**
 * Pick an immediate zero-network optimistic route for standalone cold start so the WebView mounts
 * right away while `resolveBestStandaloneRoute` probes LAN / Tailscale / Relay concurrently in the background.
 */
export function pickOptimisticStandaloneRoute(
  profile: StandaloneProfile,
  savedServerUrl?: string | null,
): ResolvedRoute {
  const saved = (savedServerUrl || "").trim().replace(/\/+$/, "");
  const relayOrigin = (profile.uiOrigin || DEFAULT_UI_ORIGIN).replace(/\/+$/, "");

  if (saved) {
    if (profile.lanUrl && saved === profile.lanUrl.replace(/\/+$/, "")) {
      return { mode: "lan", webOrigin: profile.lanUrl, apiBase: profile.lanUrl, customApiBase: null };
    }
    if (profile.tsUrl && saved === profile.tsUrl.replace(/\/+$/, "")) {
      return { mode: "tailscale", webOrigin: profile.tsUrl, apiBase: profile.tsUrl, customApiBase: null };
    }
    if (profile.relayApiUrl && saved === relayOrigin) {
      return {
        mode: "relay",
        webOrigin: relayOrigin,
        apiBase: profile.relayApiUrl,
        customApiBase: profile.relayApiUrl,
      };
    }
  }

  if (profile.relayApiUrl) {
    return {
      mode: "relay",
      webOrigin: relayOrigin,
      apiBase: profile.relayApiUrl,
      customApiBase: profile.relayApiUrl,
    };
  }
  if (profile.tsUrl) {
    return { mode: "tailscale", webOrigin: profile.tsUrl, apiBase: profile.tsUrl, customApiBase: null };
  }
  return { mode: "lan", webOrigin: profile.lanUrl!, apiBase: profile.lanUrl!, customApiBase: null };
}

export type TokenRefreshOutcome =
  | { kind: "refreshed"; token: string; refreshToken?: string }
  | { kind: "unauthorized" }
  | { kind: "keep-existing"; token: string };

/** Validate a `/api/auth/me` or session summary payload against `@memento/core`'s shared auth contract. */
export function validateAuthSessionSummary(raw: unknown): AuthSessionSummary | null {
  if (!isAuthSessionSummary(raw)) return null;
  if (!isTokenScope(raw.scope)) return null;
  return raw;
}

/**
 * Refresh the persisted session via `POST /api/auth/refresh` with an 8s AbortController timeout so poor networks
 * never trap the mobile app on a permanent blank screen.
 * Sends `{ refresh_token }` in the JSON body when available (enabling permanent sliding login across >24h offline gaps),
 * while retaining the `Authorization: Bearer` header for legacy server fallback when `refreshToken` is absent.
 */
export async function refreshStoredToken(
  activeApi: string,
  storedToken: string,
  opts: { timeoutMs?: number; fetchImpl?: FetchLike; refreshToken?: string | null } = {},
): Promise<TokenRefreshOutcome> {
  const timeoutMs = opts.timeoutMs ?? COLD_START_REFRESH_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cleanRefresh = typeof opts.refreshToken === "string" ? opts.refreshToken.trim() : "";
  try {
    const base = activeApi.replace(/\/+$/, "");
    const headers: Record<string, string> = {};
    if (storedToken) {
      headers.Authorization = `Bearer ${storedToken}`;
    }
    const init: RequestInit = {
      method: "POST",
      headers,
    };
    if (cleanRefresh) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify({ refresh_token: cleanRefresh });
    }
    const res = await fetchWithTimeout(`${base}/api/auth/refresh`, init, timeoutMs, fetchImpl);
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as Partial<RefreshTokenPayload> | null;
      if (body?.access_token) {
        const rotatedRefresh =
          typeof body.refresh_token === "string" && body.refresh_token.trim() ? body.refresh_token.trim() : undefined;
        return {
          kind: "refreshed",
          token: body.access_token,
          ...(rotatedRefresh ? { refreshToken: rotatedRefresh } : {}),
        };
      }
      return { kind: "keep-existing", token: storedToken };
    }
    if (res.status === 401) {
      return { kind: "unauthorized" };
    }
    return { kind: "keep-existing", token: storedToken };
  } catch {
    return { kind: "keep-existing", token: storedToken };
  }
}

export interface ColdStartBackgroundOptions {
  initialApiBase: string;
  storedToken: string | null;
  standaloneProfile: StandaloneProfile | null;
  isCancelled: () => boolean;
  isTokenStillCurrent: (token: string) => boolean;
  resolveRoute: (profile: StandaloneProfile) => Promise<ResolvedRoute>;
  refreshToken: (apiBase: string, token: string) => Promise<TokenRefreshOutcome>;
  onRouteResolved: (route: ResolvedRoute) => Promise<void> | void;
  onTokenRefreshed: (apiBase: string, newToken: string, newRefreshToken?: string) => Promise<void> | void;
  onTokenKept: (apiBase: string, token: string) => Promise<void> | void;
  onUnauthorized: () => Promise<void> | void;
}

/**
 * Run standalone route probing and JWT refresh concurrently in the background AFTER `setReady(true)`
 * so poor networks never block initial WebView mount (eliminating up to 11.5s blank screen).
 */
export async function runColdStartBackgroundTasks(opts: ColdStartBackgroundOptions): Promise<void> {
  let latestApiBase = opts.initialApiBase;

  const hasStandalone = Boolean(
    opts.standaloneProfile &&
      (opts.standaloneProfile.lanUrl || opts.standaloneProfile.tsUrl || opts.standaloneProfile.relayApiUrl),
  );

  const routePromise: Promise<ResolvedRoute | null> = hasStandalone
    ? opts
        .resolveRoute(opts.standaloneProfile!)
        .then(async (resolved) => {
          if (opts.isCancelled()) return null;
          latestApiBase = resolved.apiBase;
          await opts.onRouteResolved(resolved);
          return resolved;
        })
        .catch(() => null)
    : Promise.resolve(null);

  const refreshPromise: Promise<void> = opts.storedToken
    ? (async () => {
        const stored = opts.storedToken!;
        const initialOutcome = await opts.refreshToken(opts.initialApiBase, stored);
        if (opts.isCancelled() || !opts.isTokenStillCurrent(stored)) return;

        if (initialOutcome.kind === "refreshed") {
          if (initialOutcome.refreshToken) {
            await opts.onTokenRefreshed(latestApiBase, initialOutcome.token, initialOutcome.refreshToken);
          } else {
            await opts.onTokenRefreshed(latestApiBase, initialOutcome.token);
          }
          return;
        }
        if (initialOutcome.kind === "unauthorized") {
          await opts.onUnauthorized();
          return;
        }

        // If the optimistic endpoint timed out / failed while route probing switched to a reachable channel, retry once there.
        const resolved = await routePromise;
        if (opts.isCancelled() || !opts.isTokenStillCurrent(stored)) return;

        if (resolved && resolved.apiBase !== opts.initialApiBase) {
          const retryOutcome = await opts.refreshToken(resolved.apiBase, stored);
          if (opts.isCancelled() || !opts.isTokenStillCurrent(stored)) return;
          if (retryOutcome.kind === "refreshed") {
            if (retryOutcome.refreshToken) {
              await opts.onTokenRefreshed(resolved.apiBase, retryOutcome.token, retryOutcome.refreshToken);
            } else {
              await opts.onTokenRefreshed(resolved.apiBase, retryOutcome.token);
            }
            return;
          }
          if (retryOutcome.kind === "unauthorized") {
            await opts.onUnauthorized();
            return;
          }
        }

        await opts.onTokenKept(latestApiBase, stored);
      })()
    : Promise.resolve();

  await Promise.allSettled([routePromise, refreshPromise]);
}

export type AppBackgroundReason = "background" | "inactive";

export interface AppBackgroundEvent {
  reason: AppBackgroundReason;
  ts: number;
}

export interface ForegroundTransitionClassification {
  fromBackground: boolean;
  isTransientOverlay: boolean;
}

/**
 * Distinguish true background returns or extended absences from brief iOS system overlays
 * (Notification Center, Control Center, Face ID, screenshots, permission alerts).
 * Only `!sawBackground && wasAwayMs < transientThresholdMs` is treated as a transient overlay.
 */
export function classifyForegroundTransition(opts: {
  sawBackground: boolean;
  wasAwayMs: number;
  transientThresholdMs?: number;
}): ForegroundTransitionClassification {
  const threshold = opts.transientThresholdMs ?? DEFAULT_TRANSIENT_OVERLAY_THRESHOLD_MS;
  const awayMs = Number.isFinite(opts.wasAwayMs) ? Math.max(0, opts.wasAwayMs) : 0;
  const fromBackground = Boolean(opts.sawBackground);
  const isTransientOverlay = !fromBackground && awayMs < threshold;
  return { fromBackground, isTransientOverlay };
}

export interface ImmediateForegroundEvent {
  fromBackground: boolean;
  wasAwayMs: number;
  isTransientOverlay: boolean;
  apiBase: string;
  token: string | null;
}

export interface AppStateTransitionResult {
  kind: "noop" | "left-active" | "entered-background" | "became-active";
  reason?: AppBackgroundReason;
  ts: number;
  fromBackground?: boolean;
  wasAwayMs?: number;
  isTransientOverlay?: boolean;
}

export interface AppStateLifecycleTracker {
  onStateChange(nextState: string, nowMs?: number): AppStateTransitionResult;
}

/**
 * Pure AppState transition tracker distinguishing `"background"` from `"inactive"` overlays:
 * - Entering `"background"` sets `enteredBackgroundAt` and `sawBackground = true` and emits `entered-background`.
 * - Leaving `"active"` to `"inactive"` sets `leftActiveAt` without setting `sawBackground`, emitting `left-active`.
 * - Intermediate `background -> inactive` transitions preserve `sawBackground` & `enteredBackgroundAt`.
 * - Returning to `"active"` computes `wasAwayMs = Math.max(0, now - (enteredBackgroundAt || leftActiveAt || now))`,
 *   classifies the transition, and resets all markers cleanly.
 */
export function createAppStateLifecycleTracker(
  initialState: string | null | undefined = "active",
  opts: { transientThresholdMs?: number; now?: () => number } = {},
): AppStateLifecycleTracker {
  const nowFn = opts.now ?? Date.now;
  let lastState = initialState || "active";
  let enteredBackgroundAt: number | null = lastState === "background" ? nowFn() : null;
  let leftActiveAt: number | null = lastState !== "active" ? nowFn() : null;
  let sawBackground = lastState === "background";

  return {
    onStateChange(nextState: string, nowMs = nowFn()): AppStateTransitionResult {
      if (nextState === "background") {
        if (enteredBackgroundAt === null) {
          enteredBackgroundAt = nowMs;
        }
        if (leftActiveAt === null) {
          leftActiveAt = nowMs;
        }
        sawBackground = true;
        const alreadyBackground = lastState === "background";
        lastState = nextState;
        if (alreadyBackground) {
          return { kind: "noop", ts: nowMs };
        }
        return { kind: "entered-background", reason: "background", ts: nowMs };
      }

      if (nextState !== "active") {
        const wasActive = lastState === "active";
        lastState = nextState;
        if (wasActive) {
          leftActiveAt = nowMs;
          return { kind: "left-active", reason: "inactive", ts: nowMs };
        }
        return { kind: "noop", ts: nowMs };
      }

      const wasActive = lastState === "active";
      lastState = "active";
      if (wasActive) {
        return { kind: "noop", ts: nowMs };
      }

      const anchor = enteredBackgroundAt || leftActiveAt || nowMs;
      const wasAwayMs = Math.max(0, nowMs - anchor);
      const { fromBackground, isTransientOverlay } = classifyForegroundTransition({
        sawBackground,
        wasAwayMs,
        transientThresholdMs: opts.transientThresholdMs,
      });

      enteredBackgroundAt = null;
      leftActiveAt = null;
      sawBackground = false;

      return {
        kind: "became-active",
        ts: nowMs,
        fromBackground,
        wasAwayMs,
        isTransientOverlay,
      };
    },
  };
}

export interface ForegroundResumeEvent {
  apiBase: string;
  token: string | null;
  route: ResolvedRoute | null;
  fromBackground?: boolean;
  wasAwayMs?: number;
  apiBaseChanged?: boolean;
  tokenChanged?: boolean;
}

export interface TwoPhaseForegroundWakeupOptions {
  fromBackground: boolean;
  wasAwayMs: number;
  isTransientOverlay: boolean;
  apiBase: string;
  token: string | null;
  onImmediate: (event: ImmediateForegroundEvent) => void;
  shouldRunPipeline?: () => boolean;
  runPipeline: () => Promise<ForegroundResumeEvent>;
}

export interface TwoPhaseForegroundWakeupResult {
  immediateEvent: ImmediateForegroundEvent;
  pipelinePromise: Promise<ForegroundResumeEvent | null>;
}

/**
 * Two-phase foreground wakeup decoupling 0ms UI wake from slow network/auth work:
 * - Phase 1 (0ms synchronous): invokes `onImmediate` right away so WebShell wakes SSE and UI instantly.
 * - Phase 2 (async background): skipped completely for transient system overlays (`isTransientOverlay === true`);
 *   otherwise runs the heavy route probe + throttled JWT refresh + native sync pipeline.
 */
export function runTwoPhaseForegroundWakeup(
  opts: TwoPhaseForegroundWakeupOptions,
): TwoPhaseForegroundWakeupResult {
  const immediateEvent: ImmediateForegroundEvent = {
    fromBackground: opts.fromBackground,
    wasAwayMs: opts.wasAwayMs,
    isTransientOverlay: opts.isTransientOverlay,
    apiBase: opts.apiBase,
    token: opts.token,
  };
  opts.onImmediate(immediateEvent);

  if (opts.isTransientOverlay || (opts.shouldRunPipeline && !opts.shouldRunPipeline())) {
    return {
      immediateEvent,
      pipelinePromise: Promise.resolve(null),
    };
  }

  return {
    immediateEvent,
    pipelinePromise: opts.runPipeline(),
  };
}

export interface ForegroundResumePipelineOptions {
  hasStandaloneProfile: boolean;
  getCurrentApiBase: () => string;
  reprobeRoute: () => Promise<ResolvedRoute | null>;
  refreshToken: (targetApiBase: string) => Promise<string | null>;
  syncNativeCredentials: (targetApiBase: string, token: string) => Promise<void> | void;
  onComplete: (event: ForegroundResumeEvent) => Promise<void> | void;
}

/**
 * Unified foreground resume pipeline executed in strict order:
 * 1) Re-probe standalone route (LAN > Tailscale > Relay) when paired so Wi-Fi -> 4G switches
 *    never waste 5 seconds hitting a dead LAN IP.
 * 2) Refresh the 24h JWT against the freshly resolved reachable `apiBase`.
 * 3) Sync updated credentials to the native Keychain/Live Activity layer.
 * 4) Notify `WebShell` to inject the updated token and dispatch `memento_app_active`.
 */
export async function runForegroundResumePipeline(
  opts: ForegroundResumePipelineOptions,
): Promise<ForegroundResumeEvent> {
  const resolved = opts.hasStandaloneProfile ? await opts.reprobeRoute().catch(() => null) : null;
  const targetApi = (resolved?.apiBase ?? opts.getCurrentApiBase()).replace(/\/+$/, "");
  const freshToken = await opts.refreshToken(targetApi);
  if (freshToken) {
    await opts.syncNativeCredentials(targetApi, freshToken);
  }
  const event: ForegroundResumeEvent = {
    apiBase: targetApi,
    token: freshToken,
    route: resolved,
  };
  await opts.onComplete(event);
  return event;
}

export interface ForegroundOnlyIntervalOptions {
  intervalMs: number;
  isActive: () => boolean;
  onTick: () => void;
  subscribeForeground: (cb: () => void) => () => void;
  subscribeBackground: (cb: () => void) => () => void;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

/**
 * Manage a repeating interval that only exists while the app is foregrounded:
 * completely clears the underlying timer when entering background (zero background JS timer wakeups)
 * and restarts cleanly upon returning to foreground.
 */
export function startForegroundOnlyInterval(opts: ForegroundOnlyIntervalOptions): () => void {
  const setInt = opts.setIntervalFn ?? setInterval;
  const clearInt = opts.clearIntervalFn ?? clearInterval;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const stop = () => {
    if (timer !== null) {
      clearInt(timer);
      timer = null;
    }
  };

  const start = () => {
    if (disposed || timer !== null || !opts.isActive()) return;
    timer = setInt(() => {
      if (disposed || !opts.isActive()) {
        stop();
        return;
      }
      opts.onTick();
    }, opts.intervalMs);
  };

  if (opts.isActive()) {
    start();
  }

  const unsubBg = opts.subscribeBackground(() => {
    stop();
  });
  const unsubFg = opts.subscribeForeground(() => {
    start();
  });

  return () => {
    disposed = true;
    stop();
    unsubBg();
    unsubFg();
  };
}

/**
 * Detect whether a server URL points to a standalone desktop channel (LAN private IP, loopback,
 * mDNS `.local`, Tailscale `.ts.net` / CGNAT `100.64.0.0/10`, or stateless blind relay `/api/relay/t/`).
 */
export function isStandaloneServerUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname.includes("/api/relay/t/")) return true;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return false;
    if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".ts.net")) {
      return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 10 || a === 127) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Resolve the server URL to retain (or reset back to `defaultServer`) on `signOut`:
 * - When `preserveStandaloneProfile` is true (e.g. 401 token expiry), keep the current server untouched.
 * - On full `signOut()` when previously in standalone mode (`standaloneProfile !== null` or `routeMode !== "cloud"`)
 *   or using a standalone/LAN server URL, reset both runtime `server` and persisted `SERVER_KEY` back to `defaultServer`
 *   so the login screen never gets stuck polling a dead LAN IP.
 * - On full `signOut()` from a normal self-hosted HTTPS server, preserve that server URL for quick re-login.
 */
export function resolvePostSignOutServer(opts: {
  preserveStandaloneProfile: boolean;
  currentServer: string;
  routeMode: RouteMode;
  standaloneProfile: StandaloneProfile | null;
  defaultServer: string;
}): { nextServer: string; shouldResetStoredServer: boolean } {
  if (opts.preserveStandaloneProfile) {
    return { nextServer: opts.currentServer, shouldResetStoredServer: false };
  }
  const wasStandalone =
    Boolean(opts.standaloneProfile) ||
    opts.routeMode !== "cloud" ||
    isStandaloneServerUrl(opts.currentServer);
  if (wasStandalone) {
    return { nextServer: opts.defaultServer, shouldResetStoredServer: true };
  }
  const cleanCurrent = opts.currentServer.trim().replace(/\/+$/, "");
  return {
    nextServer: cleanCurrent || opts.defaultServer,
    shouldResetStoredServer: false,
  };
}
