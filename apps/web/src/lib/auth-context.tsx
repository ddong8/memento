"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { authApi } from "./api/auth";
import { invalidateApiCache } from "./api/http";
import type { UserInfo } from "./api-types";
import { clearRegisteredAskCaches, clearRegisteredAskMemoryCaches } from "./ask/cache-reset";
import { desktop } from "./desktop";
import { logWebDiagIfUnexpected } from "./diag-log";
import { clearMediaTicket, ensureMediaTicket, startMediaTicketRenewal } from "./media-ticket";
import {
  _getToken,
  clearStoredRefreshToken,
  getApiBase,
  getStoredRefreshToken,
  isServerSwitchingInProgress,
  resetRefreshFlight,
  setStoredRefreshToken,
  subscribeAuthSessionChange,
  trySingleFlightRefresh,
} from "./server-endpoint";

async function clearVideoCacheLazy(): Promise<void> {
  try {
    const mod = await import("./video-cache");
    await mod.clearVideoCache();
  } catch (err) {
    logWebDiagIfUnexpected("auth-context:clear-video-cache", err);
  }
}

function resetLiveEventsLazy(): void {
  void import("./live-events")
    .then((mod) => mod.resetLiveEvents())
    .catch((err) => {
      logWebDiagIfUnexpected("auth-context:reset-live-events", err);
    });
}

function wakeLiveEventsLazy(): void {
  void import("./live-events")
    .then((mod) => mod.wakeLiveEvents())
    .catch((err) => {
      logWebDiagIfUnexpected("auth-context:wake-live-events", err);
    });
}

export const AUTH_USER_SNAPSHOT_KEY = "memento_auth_user_snapshot_v1";
export const LAST_REFRESH_AT_KEY = "memento_auth_last_refresh_at_v1";
export const SLIDING_REFRESH_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUTH_USER_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ACCESS_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface JwtExpiryInfo {
  exp: number;
  iat?: number;
}

function parseJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    let jsonStr: string;
    if (typeof atob === "function") {
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      jsonStr = new TextDecoder().decode(bytes);
    } else if (typeof Buffer !== "undefined") {
      jsonStr = Buffer.from(padded, "base64").toString("utf8");
    } else {
      return null;
    }
    const payload = JSON.parse(jsonStr);
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Decode JWT payload `exp` (and optional `iat`) on the client without signature verification.
 * Used strictly for optimistic cold-start rendering and refresh throttling; server remains authoritative.
 */
export function parseJwtExpiry(token: string | null | undefined): JwtExpiryInfo | null {
  const payload = parseJwtPayload(token);
  if (!payload) return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
  const iat = typeof payload.iat === "number" && Number.isFinite(payload.iat) ? payload.iat : undefined;
  return { exp: payload.exp, iat };
}

/** Decode JWT subject/user identifier without signature verification for cross-tab account-switch detection. */
export function parseJwtSubject(token: string | null | undefined): string | null {
  const payload = parseJwtPayload(token);
  if (!payload) return null;
  for (const key of ["sub", "user_id", "uid", "id"] as const) {
    const val = payload[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return null;
}

/** True only when the token is a JWT with a numeric `exp` strictly in the future beyond `leewaySec`. */
export function isJwtUnexpired(token: string | null | undefined, nowMs = Date.now(), leewaySec = 30): boolean {
  const info = parseJwtExpiry(token);
  if (!info) return false;
  return info.exp * 1000 > nowMs + leewaySec * 1000;
}

interface StoredUserSnapshot {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  avatar_url?: string | null;
  api_base?: string;
  saved_at: number;
}

function getSafeLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function" ? localStorage : null;
  } catch {
    return null;
  }
}

let clientUserSnapshotInitialized = false;
let clientUserSnapshotValue: UserInfo | null = null;
const userSnapshotListeners = new Set<() => void>();

function notifyUserSnapshotListeners(): void {
  for (const cb of userSnapshotListeners) cb();
}

export function readCachedUserSnapshot(nowMs = Date.now()): UserInfo | null {
  const storage = getSafeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(AUTH_USER_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredUserSnapshot> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.id !== "string" || !parsed.id || typeof parsed.role !== "string" || !parsed.role) {
      return null;
    }
    if (typeof parsed.saved_at !== "number" || !Number.isFinite(parsed.saved_at)) return null;
    if (nowMs - parsed.saved_at > AUTH_USER_SNAPSHOT_TTL_MS || nowMs + 60_000 < parsed.saved_at) {
      return null;
    }
    const currentBase = getApiBase();
    if (parsed.api_base && parsed.api_base !== currentBase) {
      return null;
    }
    return {
      id: parsed.id,
      email: typeof parsed.email === "string" ? parsed.email : "",
      name: typeof parsed.name === "string" ? parsed.name : null,
      role: parsed.role,
      status: typeof parsed.status === "string" ? parsed.status : "active",
      avatar_url: typeof parsed.avatar_url === "string" ? parsed.avatar_url : null,
    };
  } catch {
    return null;
  }
}

/** Store only non-sensitive profile identity fields (never `collector_token`) for optimistic cold-start paint. */
export function saveCachedUserSnapshot(user: UserInfo, nowMs = Date.now()): void {
  const sanitized: UserInfo = {
    id: user.id,
    email: user.email,
    name: user.name ?? null,
    role: user.role,
    status: user.status,
    avatar_url: user.avatar_url ?? null,
  };
  clientUserSnapshotInitialized = true;
  clientUserSnapshotValue = sanitized;
  const storage = getSafeLocalStorage();
  if (storage && typeof storage.setItem === "function") {
    try {
      const payload: StoredUserSnapshot = {
        ...sanitized,
        api_base: getApiBase(),
        saved_at: nowMs,
      };
      storage.setItem(AUTH_USER_SNAPSHOT_KEY, JSON.stringify(payload));
    } catch (err) {
      logWebDiagIfUnexpected("auth-context:save-user-snapshot", err);
    }
  }
  notifyUserSnapshotListeners();
}

export function clearCachedUserSnapshot(): void {
  clientUserSnapshotInitialized = true;
  clientUserSnapshotValue = null;
  const storage = getSafeLocalStorage();
  if (storage && typeof storage.removeItem === "function") {
    try {
      storage.removeItem(AUTH_USER_SNAPSHOT_KEY);
    } catch (err) {
      logWebDiagIfUnexpected("auth-context:clear-user-snapshot", err);
    }
  }
  notifyUserSnapshotListeners();
}

function syncClientUserSnapshotInMemory(override?: UserInfo | null): UserInfo | null {
  const next = override !== undefined ? override : readCachedUserSnapshot();
  clientUserSnapshotInitialized = true;
  clientUserSnapshotValue = next;
  notifyUserSnapshotListeners();
  return next;
}

function subscribeUserSnapshot(cb: () => void) {
  userSnapshotListeners.add(cb);
  return () => {
    userSnapshotListeners.delete(cb);
    if (userSnapshotListeners.size === 0) {
      clientUserSnapshotInitialized = false;
      clientUserSnapshotValue = null;
    }
  };
}

function getClientUserSnapshot(): UserInfo | null {
  if (!clientUserSnapshotInitialized && typeof window !== "undefined") {
    clientUserSnapshotInitialized = true;
    clientUserSnapshotValue = readCachedUserSnapshot();
  }
  return clientUserSnapshotValue;
}

function getServerUserSnapshot(): UserInfo | null {
  return null;
}

export function readLastRefreshAt(): number | null {
  const storage = getSafeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_REFRESH_AT_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function recordLastRefreshAt(nowMs = Date.now()): void {
  const storage = getSafeLocalStorage();
  if (!storage || typeof storage.setItem !== "function") return;
  try {
    storage.setItem(LAST_REFRESH_AT_KEY, String(nowMs));
  } catch (err) {
    logWebDiagIfUnexpected("auth-context:write-last-refresh", err);
  }
}

export function clearLastRefreshAt(): void {
  const storage = getSafeLocalStorage();
  if (!storage || typeof storage.removeItem !== "function") return;
  try {
    storage.removeItem(LAST_REFRESH_AT_KEY);
  } catch (err) {
    logWebDiagIfUnexpected("auth-context:clear-last-refresh", err);
  }
}

/**
 * Throttle mount-time sliding refreshes to avoid unnecessary `POST /api/auth/refresh` DB writes:
 * skip if refreshed within the last 6 hours OR if JWT still has > 50% of its lifetime remaining.
 */
export function shouldSkipSlidingRefresh(
  token: string | null | undefined,
  nowMs = Date.now(),
  opts?: { lastRefreshAt?: number | null; defaultTtlMs?: number },
): boolean {
  const lastAt = opts?.lastRefreshAt !== undefined ? opts.lastRefreshAt : readLastRefreshAt();
  if (lastAt && nowMs >= lastAt && nowMs - lastAt < SLIDING_REFRESH_MIN_INTERVAL_MS) {
    return true;
  }
  const jwt = parseJwtExpiry(token);
  if (!jwt) return false;
  const remainingMs = jwt.exp * 1000 - nowMs;
  if (remainingMs <= 0) return false;
  const totalMs =
    jwt.iat !== undefined && jwt.exp > jwt.iat
      ? (jwt.exp - jwt.iat) * 1000
      : (opts?.defaultTtlMs ?? DEFAULT_ACCESS_TOKEN_TTL_MS);
  return remainingMs > totalMs * 0.5;
}

/**
 * Flush only in-memory user-scoped caches & live connections for the current tab without
 * erasing localStorage keys freshly written by a peer tab (e.g. during cross-tab account/server switch).
 */
function resetLocalTabSessionCaches(): void {
  resetRefreshFlight();
  clearMediaTicket();
  invalidateApiCache();
  resetLiveEventsLazy();
  clearRegisteredAskMemoryCaches();
  void clearVideoCacheLazy();
}

/**
 * Flush all user-scoped in-memory caches, ETag tables, live SSE connections,
 * Ask local snapshots, refresh tokens, scoped media tickets, and video cache entries
 * when signing out or switching accounts.
 */
export function resetUserSessionState(): void {
  clearCachedUserSnapshot();
  clearLastRefreshAt();
  clearStoredRefreshToken();
  clearMediaTicket();
  invalidateApiCache();
  resetLiveEventsLazy();
  clearRegisteredAskCaches();
  void clearVideoCacheLazy();
}

interface AuthState {
  user: UserInfo | null;
  token: string | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  setAccessToken: (token: string, refreshToken?: string | null) => Promise<UserInfo>;
  register: (email: string, password: string, name?: string, inviteCode?: string) => Promise<UserInfo>;
  logout: () => void;
  refreshMe: () => Promise<UserInfo | null>;
  setUser: (u: UserInfo | null) => void;
}

const AuthContext = createContext<AuthState | null>(null);

/** Routes that don't require authentication — landing and auth pages.
 *  /auth/desktop does its own token check (it reads dr_token straight from
 *  localStorage): AuthProvider must not bounce it to /auth/login mid-handoff. */
const PUBLIC_PATHS = [
  "/",
  "/auth/login",
  "/auth/register",
  "/auth/handoff",
  "/auth/callback",
  "/auth/desktop",
  // The login page links them, and the App Store lists them: readable without an account
  "/privacy",
  "/support",
];

function isAuth401Error(err: unknown): boolean {
  const errMsg = err instanceof Error ? err.message : String(err || "");
  return errMsg === "Unauthorized" || errMsg.includes("401");
}

/** Notify Electron main right after sign-in so the local daemon starts before /ask mounts. */
async function notifyDesktopSignedIn(collectorToken: string | null | undefined): Promise<void> {
  const fn = desktop()?.auth?.signedIn;
  if (!fn) return;
  try {
    await Promise.race([
      fn(collectorToken ?? undefined).catch((err) => {
        logWebDiagIfUnexpected("auth-context:desktop-signed-in", err);
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 800)),
    ]);
  } catch (err) {
    /* fallback: main.ts also watches navigation */
    logWebDiagIfUnexpected("auth-context:desktop-signed-in-race", err);
  }
}

const noopSubscribe = () => () => {};
const getHydratedTrue = () => true;
const getHydratedFalse = () => false;

let clientTokenInitialized = false;
let clientTokenValue: string | null = null;
const authTokenListeners = new Set<() => void>();

function subscribeAuthToken(cb: () => void) {
  authTokenListeners.add(cb);
  return () => {
    authTokenListeners.delete(cb);
    if (authTokenListeners.size === 0) {
      clientTokenInitialized = false;
      clientTokenValue = null;
    }
  };
}

function getClientAuthToken(): string | null {
  if (!clientTokenInitialized && typeof window !== "undefined") {
    clientTokenInitialized = true;
    try {
      clientTokenValue = localStorage.getItem("dr_token");
    } catch (err) {
      logWebDiagIfUnexpected("auth-context:read-dr-token", err);
      clientTokenValue = null;
    }
  }
  return clientTokenValue;
}

function getServerAuthToken(): string | null {
  return null;
}

function publishAuthToken(next: string | null) {
  clientTokenInitialized = true;
  clientTokenValue = next;
  for (const cb of authTokenListeners) cb();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<UserInfo | null>(null);
  // Hydrate with SSR's (token=null, loading=true) first, then switch immediately to the client's
  // stored token + lightweight user snapshot via useSyncExternalStore — avoids React #418 hydration
  // mismatch on "/" and auth pages while unblocking cold-start workspace paint when JWT is unexpired.
  const hydrated = useSyncExternalStore(noopSubscribe, getHydratedTrue, getHydratedFalse);
  const token = useSyncExternalStore(subscribeAuthToken, getClientAuthToken, getServerAuthToken);
  const cachedSnapshot = useSyncExternalStore(
    subscribeUserSnapshot,
    getClientUserSnapshot,
    getServerUserSnapshot,
  );
  const setToken = useCallback((next: string | null) => {
    publishAuthToken(next);
  }, []);
  const setUser = useCallback((next: UserInfo | null) => {
    setUserState(next);
    if (next) {
      saveCachedUserSnapshot(next);
    } else {
      clearCachedUserSnapshot();
    }
  }, []);
  const [mePending, setMePending] = useState<boolean>(true);
  const pathname = usePathname();
  const router = useRouter();
  const isHandoffPath = pathname === "/auth/handoff" || pathname === "/auth/desktop";
  const hasRecoverableRefresh = hydrated && Boolean(getStoredRefreshToken());
  const optimisticUser =
    hydrated && !user && token && cachedSnapshot && isJwtUnexpired(token) ? cachedSnapshot : null;
  const effectiveUser = user ?? optimisticUser;
  const loading =
    !hydrated ||
    (!isHandoffPath && (Boolean(token) || hasRecoverableRefresh) && !effectiveUser && mePending);
  const didVerifyMountRef = useRef(false);
  const latestUserRef = useRef<UserInfo | null>(null);
  const latestTokenRef = useRef<string | null>(null);
  const storageSyncSeqRef = useRef<number>(0);

  useEffect(() => {
    latestUserRef.current = user;
    latestTokenRef.current = token;
  }, [user, token]);

  const persistRefreshedSession = useCallback(
    (nextAccess: string, nextRefresh?: string | null, prevAccess?: string | null) => {
      if (nextAccess && nextAccess !== prevAccess) {
        localStorage.setItem("dr_token", nextAccess);
        setToken(nextAccess);
      }
      if (nextRefresh) {
        setStoredRefreshToken(nextRefresh);
      }
      if (nextAccess) {
        recordLastRefreshAt();
        void ensureMediaTicket(nextAccess);
        wakeLiveEventsLazy();
      }
    },
    [setToken],
  );

  const refreshSlidingSession = useCallback(
    async (activeToken: string, diagTag: string, opts?: { force?: boolean }) => {
      if (!opts?.force && shouldSkipSlidingRefresh(activeToken)) {
        return;
      }
      try {
        if (getStoredRefreshToken()) {
          const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: activeToken });
          if (refreshed.status === "refreshed" && refreshed.accessToken) {
            recordLastRefreshAt();
            void ensureMediaTicket(refreshed.accessToken);
            wakeLiveEventsLazy();
          }
          return;
        }
        const res = await authApi.refreshToken(activeToken);
        persistRefreshedSession(res.access_token, res.refresh_token, activeToken);
      } catch (err) {
        logWebDiagIfUnexpected(diagTag, err);
      }
    },
    [persistRefreshedSession],
  );

  // Stay in sync when background apiFetch/authFetch silently rotates or revokes tokens on 401.
  useEffect(() => {
    return subscribeAuthSessionChange((event) => {
      if (event.type === "refreshed") {
        recordLastRefreshAt();
        setToken(event.accessToken);
        wakeLiveEventsLazy();
        return;
      }
      setUser(null);
      setMePending(false);
      setToken(null);
    });
  }, [setToken, setUser]);

  // Cross-tab synchronization via localStorage `storage` events: when another tab logs out,
  // switches accounts, rotates credentials, or switches server endpoints, immediately flush
  // stale in-memory user state / caches and tear down or rebuild the live stream here too.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const clearTabAuthState = () => {
      storageSyncSeqRef.current += 1;
      resetLocalTabSessionCaches();
      syncClientUserSnapshotInMemory(null);
      setUserState(null);
      setMePending(false);
      setToken(null);
    };

    const rehydrateTabWithToken = (nextToken: string, seq: number) => {
      setUserState(null);
      setMePending(true);
      setToken(nextToken);
      void authApi
        .getMe(nextToken)
        .then((me) => {
          if (storageSyncSeqRef.current !== seq) return;
          setUser(me);
          void ensureMediaTicket(nextToken);
          wakeLiveEventsLazy();
        })
        .catch((err) => {
          if (storageSyncSeqRef.current !== seq) return;
          if (isAuth401Error(err)) {
            const latest = _getToken();
            if (!latest || latest === nextToken) {
              resetLocalTabSessionCaches();
              syncClientUserSnapshotInMemory(null);
              setUserState(null);
              setToken(null);
            }
          } else {
            logWebDiagIfUnexpected("auth-context:storage-sync-me", err);
          }
        })
        .finally(() => {
          if (storageSyncSeqRef.current === seq) {
            setMePending(false);
          }
        });
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        clearTabAuthState();
        return;
      }

      if (event.key === "memento_custom_server") {
        if (event.newValue === event.oldValue) return;
        const seq = ++storageSyncSeqRef.current;
        resetLocalTabSessionCaches();
        syncClientUserSnapshotInMemory();
        try {
          window.dispatchEvent(new CustomEvent("memento_api_base_changed"));
        } catch (err) {
          logWebDiagIfUnexpected("auth-context:storage-api-base-event", err);
        }
        const nextToken = _getToken();
        if (!nextToken) {
          syncClientUserSnapshotInMemory(null);
          setUserState(null);
          setMePending(false);
          setToken(null);
          return;
        }
        rehydrateTabWithToken(nextToken, seq);
        return;
      }

      if (event.key === "dr_token") {
        if (event.newValue === event.oldValue) return;
        const nextToken = event.newValue && event.newValue.trim() ? event.newValue : null;
        if (!nextToken) {
          clearTabAuthState();
          return;
        }
        const prevToken = event.oldValue ?? latestTokenRef.current;
        const prevSub = parseJwtSubject(prevToken);
        const nextSub = parseJwtSubject(nextToken);
        const currentUserId = latestUserRef.current?.id ?? null;
        const snap = readCachedUserSnapshot();
        const snapshotChangedAccount = Boolean(snap && currentUserId && snap.id !== currentUserId);
        const isSameAccountRefresh =
          Boolean(prevToken) &&
          !snapshotChangedAccount &&
          ((Boolean(prevSub) && Boolean(nextSub) && prevSub === nextSub) ||
            (Boolean(currentUserId) && Boolean(nextSub) && currentUserId === nextSub));

        if (isSameAccountRefresh) {
          setToken(nextToken);
          void ensureMediaTicket(nextToken);
          wakeLiveEventsLazy();
          return;
        }

        const seq = ++storageSyncSeqRef.current;
        resetLocalTabSessionCaches();
        syncClientUserSnapshotInMemory();
        rehydrateTabWithToken(nextToken, seq);
        return;
      }

      if (event.key === AUTH_USER_SNAPSHOT_KEY) {
        if (event.newValue === event.oldValue) return;
        const nextSnap = syncClientUserSnapshotInMemory();
        if (!nextSnap) {
          if (!_getToken()) {
            clearTabAuthState();
          }
          return;
        }
        if (latestUserRef.current && nextSnap.id !== latestUserRef.current.id) {
          const seq = ++storageSyncSeqRef.current;
          resetLocalTabSessionCaches();
          const currentStored = _getToken();
          if (currentStored) {
            rehydrateTabWithToken(currentStored, seq);
          } else {
            setUserState(null);
            setMePending(false);
            setToken(null);
          }
        }
      }
    };

    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [setToken, setUser]);

  useEffect(() => {
    if (!hydrated || didVerifyMountRef.current) return;
    didVerifyMountRef.current = true;
    // Skip token validation on auth handoff pages — they receive a new token
    // via URL fragment and immediately navigate to their destination.
    if (isHandoffPath) return;

    const verifyMountSession = async () => {
      try {
        // Recover from a stored refresh token even if access token is missing.
        if (!token) {
          const storedRefresh = getStoredRefreshToken();
          if (!storedRefresh) return;
          const refreshed = await trySingleFlightRefresh();
          if (refreshed.status === "refreshed" && refreshed.accessToken) {
            const me = await authApi.getMe(refreshed.accessToken);
            setUser(me);
            setToken(refreshed.accessToken);
            void ensureMediaTicket(refreshed.accessToken);
            wakeLiveEventsLazy();
          } else if (refreshed.status === "revoked") {
            resetUserSessionState();
            setToken(null);
          }
          return;
        }

        try {
          const me = await authApi.getMe(token);
          setUser(me);
          const activeToken = _getToken() || token;
          if (activeToken !== token) {
            setToken(activeToken);
          }
          void ensureMediaTicket(activeToken);

          // Sliding window: ask the server for a fresh JWT + refresh token on every app
          // mount so active users stay logged in indefinitely. Best-effort — /me already succeeded.
          void refreshSlidingSession(activeToken, "auth-context:mount-sliding-refresh");
        } catch (err) {
          // Only clear credentials if the server explicitly returned 401 Unauthorized.
          // Aborted requests (e.g. user clicked reload or page navigated away),
          // network timeouts, or transient 5xx errors must NEVER log the user out!
          if (!isAuth401Error(err)) {
            logWebDiagIfUnexpected("auth-context:mount-me", err);
            return;
          }

          const latestToken = _getToken();
          if (latestToken && latestToken !== token) {
            try {
              const me = await authApi.getMe(latestToken);
              setUser(me);
              setToken(latestToken);
              void ensureMediaTicket(latestToken);
              wakeLiveEventsLazy();
              return;
            } catch (retryErr) {
              if (!isAuth401Error(retryErr)) {
                logWebDiagIfUnexpected("auth-context:mount-retry-me", retryErr);
                return;
              }
            }
          }

          const storedRefresh = getStoredRefreshToken();
          if (storedRefresh) {
            const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: latestToken || token });
            if (refreshed.status === "refreshed" && refreshed.accessToken) {
              try {
                const me = await authApi.getMe(refreshed.accessToken);
                setUser(me);
                setToken(refreshed.accessToken);
                void ensureMediaTicket(refreshed.accessToken);
                wakeLiveEventsLazy();
                return;
              } catch (refreshMeErr) {
                if (!isAuth401Error(refreshMeErr)) {
                  logWebDiagIfUnexpected("auth-context:mount-401-refresh-me", refreshMeErr);
                  return;
                }
              }
            } else if (refreshed.status === "transient_error") {
              return;
            }
          }

          const finalStored = _getToken();
          if (!finalStored || finalStored === token || finalStored === latestToken) {
            localStorage.removeItem("dr_token");
            resetUserSessionState();
            setUserState(null);
            setToken(null);
          }
        }
      } finally {
        setMePending(false);
      }
    };

    void verifyMountSession();
  }, [hydrated, isHandoffPath, token, setToken, setUser, refreshSlidingSession]);

  // Periodic refresh while the tab stays open. Keeps long-running web
  // sessions (Memento dashboard left open across days) from hitting the
  // 30-day wall. 12 h cadence — well under the expiry window but rare
  // enough that it costs essentially nothing.
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => {
      const activeToken = _getToken() || token;
      void refreshSlidingSession(activeToken, "auth-context:periodic-refresh");
    }, 12 * 60 * 60 * 1000);
    return () => clearInterval(id);
  }, [token, refreshSlidingSession]);

  useEffect(() => {
    if (!token || typeof window === "undefined") return;
    return startMediaTicketRenewal();
  }, [token]);

  // Start real-time local native notification feed listener across all pages
  useEffect(() => {
    if (!effectiveUser) return;
    let cancelled = false;
    let stopPoller: (() => void) | undefined;
    void import("./native-notify")
      .then((mod) => {
        if (cancelled) return;
        stopPoller = mod.startNotificationFeedPoller();
      })
      .catch((err) => {
        logWebDiagIfUnexpected("auth-context:start-notify-poller", err);
      });
    return () => {
      cancelled = true;
      stopPoller?.();
    };
  }, [effectiveUser]);

  // Redirect to login if not authenticated and not on a public page.
  // /s/<token> is a share URL — recipient has no account, must stay public.
  // Also arm a 4s hard-navigation fallback in case a stale App Router RSC transition stalls.
  useEffect(() => {
    const isSharePrefix = pathname.startsWith("/s/") || pathname === "/s";
    if (!loading && !token && !PUBLIC_PATHS.includes(pathname) && !isSharePrefix) {
      router.replace("/auth/login");
      const fallbackTimer = window.setTimeout(() => {
        if (isServerSwitchingInProgress()) return;
        const curPath = window.location.pathname;
        if (!PUBLIC_PATHS.includes(curPath) && !curPath.startsWith("/s/") && curPath !== "/s") {
          window.location.replace("/auth/login");
        }
      }, 4_000);
      return () => window.clearTimeout(fallbackTimer);
    }
  }, [loading, token, pathname, router]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await authApi.login(email, password);
    resetUserSessionState();
    localStorage.setItem("dr_token", res.access_token);
    if (res.refresh_token) {
      setStoredRefreshToken(res.refresh_token);
    }
    recordLastRefreshAt();
    void ensureMediaTicket(res.access_token);
    wakeLiveEventsLazy();
    const me = await authApi.getMe(res.access_token);
    // Desktop hand-off: start the local daemon via Electron IPC BEFORE flipping React auth state,
    // so auto-redirect effects on /auth/* never abort the IPC handoff or race ahead of daemon boot.
    await notifyDesktopSignedIn(me.collector_token);
    setUser(me);
    setMePending(false);
    setToken(res.access_token);
  }, [setToken, setUser]);

  const setAccessToken = useCallback(async (newToken: string, newRefreshToken?: string | null) => {
    resetUserSessionState();
    localStorage.setItem("dr_token", newToken);
    if (newRefreshToken) {
      setStoredRefreshToken(newRefreshToken);
    }
    recordLastRefreshAt();
    void ensureMediaTicket(newToken);
    wakeLiveEventsLazy();
    const me = await authApi.getMe(newToken);
    await notifyDesktopSignedIn(me.collector_token);
    setUser(me);
    setMePending(false);
    setToken(newToken);
    return me;
  }, [setToken, setUser]);

  const register = useCallback(async (email: string, password: string, name?: string, inviteCode?: string) => {
    const res = await authApi.register(email, password, name, inviteCode);
    if (res && "refresh_token" in res && typeof res.refresh_token === "string" && res.refresh_token) {
      setStoredRefreshToken(res.refresh_token);
    }
    return res;
  }, []);

  const logout = useCallback(() => {
    const currentToken = token ?? getClientAuthToken();
    if (currentToken) {
      void authApi.logout(currentToken).catch((err) => {
        logWebDiagIfUnexpected("auth-context:logout", err);
      });
    }
    localStorage.removeItem("dr_token");
    resetUserSessionState();
    setUserState(null);
    setMePending(false);
    setToken(null);
    router.replace("/auth/login");
  }, [router, setToken, token]);

  const refreshMe = useCallback(async () => {
    if (!token) return null;
    try {
      const me = await authApi.getMe(token);
      setUser(me);
      return me;
    } catch (err) {
      logWebDiagIfUnexpected("auth-context:refresh-me", err);
      return null;
    }
  }, [token, setUser]);

  const contextValue = useMemo(
    () => ({ user: effectiveUser, token, loading, login, setAccessToken, register, logout, refreshMe, setUser }),
    [effectiveUser, token, loading, login, setAccessToken, register, logout, refreshMe, setUser],
  );

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
