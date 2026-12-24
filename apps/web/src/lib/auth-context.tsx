"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { authApi } from "./api/auth";
import { invalidateApiCache } from "./api/http";
import type { UserInfo } from "./api-types";
import { clearRegisteredAskCaches } from "./ask/cache-reset";
import { desktop } from "./desktop";
import { logWebDiagIfUnexpected } from "./diag-log";
import { clearMediaTicket, ensureMediaTicket, startMediaTicketRenewal } from "./media-ticket";
import {
  _getToken,
  clearStoredRefreshToken,
  getStoredRefreshToken,
  isServerSwitchingInProgress,
  setStoredRefreshToken,
  subscribeAuthSessionChange,
  trySingleFlightRefresh,
} from "./server-endpoint";
import { clearVideoCache } from "./video-cache";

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

/**
 * Flush all user-scoped in-memory caches, ETag tables, live SSE connections,
 * Ask local snapshots, refresh tokens, scoped media tickets, and video cache entries
 * when signing out or switching accounts.
 */
export function resetUserSessionState(): void {
  clearStoredRefreshToken();
  clearMediaTicket();
  invalidateApiCache();
  resetLiveEventsLazy();
  clearRegisteredAskCaches();
  void clearVideoCache();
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
  const [user, setUser] = useState<UserInfo | null>(null);
  // Hydrate with SSR's (token=null, loading=true) first, then switch immediately to the client's
  // stored token via useSyncExternalStore — avoids React #418 hydration mismatch on "/" and auth pages.
  const hydrated = useSyncExternalStore(noopSubscribe, getHydratedTrue, getHydratedFalse);
  const token = useSyncExternalStore(subscribeAuthToken, getClientAuthToken, getServerAuthToken);
  const setToken = useCallback((next: string | null) => {
    publishAuthToken(next);
  }, []);
  const [mePending, setMePending] = useState<boolean>(true);
  const pathname = usePathname();
  const router = useRouter();
  const isHandoffPath = pathname === "/auth/handoff" || pathname === "/auth/desktop";
  const hasRecoverableRefresh = hydrated && Boolean(getStoredRefreshToken());
  const loading = !hydrated || (!isHandoffPath && (Boolean(token) || hasRecoverableRefresh) && !user && mePending);
  const didVerifyMountRef = useRef(false);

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
        void ensureMediaTicket(nextAccess);
        wakeLiveEventsLazy();
      }
    },
    [setToken],
  );

  const refreshSlidingSession = useCallback(
    async (activeToken: string, diagTag: string) => {
      try {
        if (getStoredRefreshToken()) {
          const refreshed = await trySingleFlightRefresh({ fallbackAccessToken: activeToken });
          if (refreshed.status === "refreshed" && refreshed.accessToken) {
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
        setToken(event.accessToken);
        wakeLiveEventsLazy();
        return;
      }
      setUser(null);
      setMePending(false);
      setToken(null);
    });
  }, [setToken]);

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
            setToken(null);
          }
        }
      } finally {
        setMePending(false);
      }
    };

    void verifyMountSession();
  }, [hydrated, isHandoffPath, token, setToken, refreshSlidingSession]);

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
    if (!user) return;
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
  }, [user]);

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
    void ensureMediaTicket(res.access_token);
    wakeLiveEventsLazy();
    const me = await authApi.getMe(res.access_token);
    // Desktop hand-off: start the local daemon via Electron IPC BEFORE flipping React auth state,
    // so auto-redirect effects on /auth/* never abort the IPC handoff or race ahead of daemon boot.
    await notifyDesktopSignedIn(me.collector_token);
    setUser(me);
    setMePending(false);
    setToken(res.access_token);
  }, [setToken]);

  const setAccessToken = useCallback(async (newToken: string, newRefreshToken?: string | null) => {
    resetUserSessionState();
    localStorage.setItem("dr_token", newToken);
    if (newRefreshToken) {
      setStoredRefreshToken(newRefreshToken);
    }
    void ensureMediaTicket(newToken);
    wakeLiveEventsLazy();
    const me = await authApi.getMe(newToken);
    await notifyDesktopSignedIn(me.collector_token);
    setUser(me);
    setMePending(false);
    setToken(newToken);
    return me;
  }, [setToken]);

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
    setUser(null);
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
  }, [token]);

  const contextValue = useMemo(
    () => ({ user, token, loading, login, setAccessToken, register, logout, refreshMe, setUser }),
    [user, token, loading, login, setAccessToken, register, logout, refreshMe],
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
