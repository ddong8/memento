"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { api, invalidateApiCache, UserInfo } from "./api-client";
import { clearAllAskCaches } from "./ask/cache";
import { desktop } from "./desktop";
import { resetLiveEvents, wakeLiveEvents } from "./live-events";
import { startNotificationFeedPoller } from "./native-notify";
import { clearVideoCache } from "./video-cache";

/**
 * Flush all user-scoped in-memory caches, ETag tables, live SSE connections,
 * Ask local snapshots, and video cache entries when signing out or switching accounts.
 */
export function resetUserSessionState(): void {
  invalidateApiCache();
  resetLiveEvents();
  clearAllAskCaches();
  void clearVideoCache();
}

interface AuthState {
  user: UserInfo | null;
  token: string | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  setAccessToken: (token: string) => Promise<UserInfo>;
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

/// Post the user's collector token to the parent window (the Memento
/// desktop app) so it can configure + start the collector daemon. Only
/// fires when we know we're embedded by the desktop client: the URL
/// carries `?embed=memento` on first arrival, persisted via
/// sessionStorage so it survives the login redirect chain.
function maybePostTokenToDesktop(collectorToken: string | null | undefined) {
  if (typeof window === "undefined" || !collectorToken) return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("embed") === "memento") {
      sessionStorage.setItem("memento_embed", "1");
    }
    if (sessionStorage.getItem("memento_embed") !== "1") return;
    if (window.parent && window.parent !== window) {
      // targetOrigin "*": the parent is the desktop's tauri:// custom
      // protocol whose origin we can't reliably know — token also lives
      // in this iframe's localStorage so this hand-off doesn't widen
      // exposure beyond what the iframe itself already has.
      window.parent.postMessage(
        { type: "memento:token", collector_token: collectorToken },
        "*",
      );
    }
  } catch {
    /* sessionStorage / postMessage unavailable — silent */
  }
}

/** Notify Electron main right after sign-in so the local daemon starts before /ask mounts. */
async function notifyDesktopSignedIn(collectorToken: string | null | undefined): Promise<void> {
  const fn = desktop()?.auth?.signedIn;
  if (!fn) return;
  try {
    await Promise.race([
      fn(collectorToken ?? undefined).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 800)),
    ]);
  } catch {
    /* fallback: main.ts also watches navigation */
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
    } catch {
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
  const loading = !hydrated || (!isHandoffPath && Boolean(token) && !user && mePending);
  const didVerifyMountRef = useRef(false);

  // Sticky embed marker: the desktop loads the iframe with ?embed=memento
  // on the first request, but AuthProvider's redirect to /auth/login
  // strips query params. Stash it in sessionStorage on mount so login /
  // register success can still tell whether to post the token back.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("embed") === "memento") {
      try { sessionStorage.setItem("memento_embed", "1"); } catch { /* noop */ }
    }
  }, []);

  useEffect(() => {
    if (!hydrated || didVerifyMountRef.current) return;
    didVerifyMountRef.current = true;
    // Skip token validation on auth handoff pages — they receive a new token
    // via URL fragment and immediately navigate to their destination.
    if (isHandoffPath) return;

    // Only fetch /me if we have a token carried over from a previous session.
    if (!token) return;
    api.getMe(token)
      .then((me) => {
        setUser(me);
        // Sliding window: ask the server for a fresh JWT on every app
        // mount. With the default 30-day expiry, any user who opens the
        // app at least once a month stays logged in forever. Best-effort
        // — a stale token still gets caught by the /me 401 path above.
        api.refreshToken(token)
          .then((res) => {
            if (res.access_token && res.access_token !== token) {
              localStorage.setItem("dr_token", res.access_token);
              setToken(res.access_token);
            }
          })
          .catch(() => { /* keep the original token; /me already validated it */ });
      })
      .catch((err) => {
        // Only clear credentials if the server explicitly returned 401 Unauthorized.
        // Aborted requests (e.g. user clicked reload or page navigated away),
        // network timeouts, or transient 5xx errors must NEVER log the user out!
        const errMsg = err instanceof Error ? err.message : String(err || "");
        if (errMsg === "Unauthorized" || errMsg.includes("401")) {
          localStorage.removeItem("dr_token");
          resetUserSessionState();
          setToken(null);
        }
      })
      .finally(() => setMePending(false));
  }, [hydrated, isHandoffPath, token, setToken]);

  // Periodic refresh while the tab stays open. Keeps long-running web
  // sessions (Memento dashboard left open across days) from hitting the
  // 30-day wall. 12 h cadence — well under the expiry window but rare
  // enough that it costs essentially nothing.
  useEffect(() => {
    if (!token) return;
    const id = setInterval(() => {
      api.refreshToken(token)
        .then((res) => {
          if (res.access_token && res.access_token !== token) {
            localStorage.setItem("dr_token", res.access_token);
            setToken(res.access_token);
          }
        })
        .catch(() => { /* network blip — try again next tick */ });
    }, 12 * 60 * 60 * 1000);
    return () => clearInterval(id);
  }, [token, setToken]);

  // Start real-time local native notification feed listener across all pages
  useEffect(() => {
    if (!user) return;
    const stopPoller = startNotificationFeedPoller();
    return () => stopPoller();
  }, [user]);

  // Redirect to login if not authenticated and not on a public page.
  // /s/<token> is a share URL — recipient has no account, must stay public.
  useEffect(() => {
    const isSharePrefix = pathname.startsWith("/s/") || pathname === "/s";
    if (!loading && !token && !PUBLIC_PATHS.includes(pathname) && !isSharePrefix) {
      router.replace("/auth/login");
    }
  }, [loading, token, pathname, router]);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    resetUserSessionState();
    localStorage.setItem("dr_token", res.access_token);
    wakeLiveEvents();
    const me = await api.getMe(res.access_token);
    // Desktop hand-off: start the local daemon via Electron IPC BEFORE flipping React auth state,
    // so auto-redirect effects on /auth/* never abort the IPC handoff or race ahead of daemon boot.
    maybePostTokenToDesktop(me.collector_token);
    await notifyDesktopSignedIn(me.collector_token);
    setUser(me);
    setMePending(false);
    setToken(res.access_token);
  }, [setToken]);

  const setAccessToken = useCallback(async (newToken: string) => {
    resetUserSessionState();
    localStorage.setItem("dr_token", newToken);
    wakeLiveEvents();
    const me = await api.getMe(newToken);
    maybePostTokenToDesktop(me.collector_token);
    await notifyDesktopSignedIn(me.collector_token);
    setUser(me);
    setMePending(false);
    setToken(newToken);
    return me;
  }, [setToken]);

  const register = useCallback(async (email: string, password: string, name?: string, inviteCode?: string) => {
    return await api.register(email, password, name, inviteCode);
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem("dr_token");
    resetUserSessionState();
    setUser(null);
    setMePending(false);
    setToken(null);
    router.replace("/auth/login");
  }, [router, setToken]);

  const refreshMe = useCallback(async () => {
    if (!token) return null;
    try {
      const me = await api.getMe(token);
      setUser(me);
      return me;
    } catch {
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
