import type { RefreshTokenPayload } from "@memento/core";
import * as FileSystem from "expo-file-system";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, AppState, type AppStateStatus, Linking, Platform, Settings } from "react-native";

import { ApiError, fetchWithTimeout, readApiErrorMessage } from "./api";
import { isPairingDeepLink, subscribePairingDeepLink } from "./deeplink";
import { logMobileDiagIfUnexpected } from "./diag-log";
import {
  clearAppBadgeAsync,
  createPushTokenSyncCoordinator,
  refreshNotificationPermissionStatus,
  registerForPushNotificationsAsync,
  serializeDevicePushTokenData,
  syncPushTokenToServer,
  unregisterPushTokenFromServer,
} from "./notifications";
import {
  type AppBackgroundEvent,
  createAppStateLifecycleTracker,
  type ForegroundResumeEvent,
  type ImmediateForegroundEvent,
  NATIVE_CREDENTIAL_KEYCHAIN_SERVICE,
  NATIVE_TOKEN_KEYCHAIN_KEY,
  pickOptimisticStandaloneRoute,
  prewarmOriginConnection,
  REFRESH_TOKEN_KEY,
  refreshStoredToken,
  resolvePostSignOutServer,
  ROUTE_UPGRADE_POLL_INTERVAL_MS,
  runColdStartBackgroundTasks,
  runForegroundResumePipeline,
  runTwoPhaseForegroundWakeup,
  serializeSnapshotPayload,
  shouldRefreshTokenOnResume,
  SNAPSHOT_DIR_NAME,
  snapshotFileName,
  startForegroundOnlyInterval,
} from "./session-helpers";
import {
  buildPairingConfirmPrompt,
  claimPairingCode,
  maybeUpgradeStandaloneRoute,
  parsePairingUrl,
  resolveBestStandaloneRoute,
  type ResolvedRoute,
  type RouteMode,
  type StandaloneProfile,
} from "./standalone-route";
import { normalizeThemeSnapshot, type PersistedThemeSnapshot } from "./webview-bridge";

export const DEFAULT_SERVER = "https://mem.ihasy.com";
const SERVER_KEY = "memento.server";
const TOKEN_KEY = "memento.token";
const PUSH_TOKEN_KEY = "memento.push_token";
const STANDALONE_PROFILE_KEY = "memento.standalone_profile";
export const SNAPSHOT_CONVOS_KEY = "memento.snapshot.conversations";
export const SNAPSHOT_TODOS_KEY = "memento.snapshot.todos";
export const SNAPSHOT_THEME_KEY = "memento.snapshot.theme";

const NATIVE_KEYCHAIN_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainService: NATIVE_CREDENTIAL_KEYCHAIN_SERVICE,
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
};

let persistedThemeSnapshotPromise: Promise<PersistedThemeSnapshot | null> | null = null;
let cachedThemeSnapshot: PersistedThemeSnapshot | null | undefined = undefined;
let themeSnapshotEpoch = 0;

/** Synchronously read the in-memory cached theme snapshot if already hydrated (`undefined` while still loading). */
export function getCachedPersistedThemeSnapshot(): PersistedThemeSnapshot | null | undefined {
  return cachedThemeSnapshot;
}

/** Reset the module-level persisted theme snapshot singleton (test helper). */
export function resetPersistedThemeSnapshotCacheForTests(): void {
  themeSnapshotEpoch += 1;
  persistedThemeSnapshotPromise = null;
  cachedThemeSnapshot = undefined;
}

/** Persist non-sensitive offline snapshots in the app document directory (bypassing SecureStore's 2KB cap). */
export async function saveLocalSnapshot(key: string, data: unknown): Promise<void> {
  if (key === SNAPSHOT_THEME_KEY) {
    const normalized = normalizeThemeSnapshot(data);
    themeSnapshotEpoch += 1;
    cachedThemeSnapshot = normalized;
    persistedThemeSnapshotPromise = Promise.resolve(normalized);
  }
  try {
    const serialized = serializeSnapshotPayload(data);
    if (!serialized) return;
    const dir = new FileSystem.Directory(FileSystem.Paths.document, SNAPSHOT_DIR_NAME);
    try {
      dir.create({ intermediates: true, idempotent: true });
    } catch (err) {
      logMobileDiagIfUnexpected("session.snapshot_dir_create", err, undefined, { extraExpectedCodes: ["EEXIST"] });
    }
    const file = new FileSystem.File(dir, snapshotFileName(key));
    file.write(serialized);
  } catch (err) {
    logMobileDiagIfUnexpected("session.snapshot_save", err, { key });
  }
}

/** Load offline snapshots from the app document directory, transparently migrating any legacy SecureStore entry. */
export async function loadLocalSnapshot<T>(key: string): Promise<T | null> {
  try {
    const file = new FileSystem.File(FileSystem.Paths.document, SNAPSHOT_DIR_NAME, snapshotFileName(key));
    if (file.exists) {
      const raw = await file.text();
      if (raw) return JSON.parse(raw) as T;
    }
  } catch (err) {
    logMobileDiagIfUnexpected("session.snapshot_load_file", err, { key }, { ignoreSyntaxError: true });
  }
  try {
    const legacy = await SecureStore.getItemAsync(key);
    if (legacy) {
      const parsed = JSON.parse(legacy) as T;
      void saveLocalSnapshot(key, parsed);
      void SecureStore.deleteItemAsync(key).catch(() => {});
      return parsed;
    }
  } catch (err) {
    logMobileDiagIfUnexpected("session.snapshot_load_legacy", err, { key }, { ignoreSyntaxError: true });
  }
  return null;
}

/** Persist the latest Web theme snapshot to local file storage and update the shared singleton cache immediately. */
export async function savePersistedThemeSnapshot(snapshot: PersistedThemeSnapshot): Promise<void> {
  const normalized = normalizeThemeSnapshot(snapshot);
  if (!normalized) return;
  themeSnapshotEpoch += 1;
  cachedThemeSnapshot = normalized;
  persistedThemeSnapshotPromise = Promise.resolve(normalized);
  await saveLocalSnapshot(SNAPSHOT_THEME_KEY, normalized);
}

/**
 * Load and validate the last persisted Web theme snapshot via a shared module-level singleton Promise
 * so `_layout.tsx`, `SessionProvider`, `index.tsx`, and `login.tsx` share a single cold-start disk read.
 */
export function loadPersistedThemeSnapshot(): Promise<PersistedThemeSnapshot | null> {
  if (persistedThemeSnapshotPromise) return persistedThemeSnapshotPromise;
  const epoch = themeSnapshotEpoch;
  const pending = loadLocalSnapshot<unknown>(SNAPSHOT_THEME_KEY)
    .then((raw) => {
      const normalized = normalizeThemeSnapshot(raw);
      if (epoch === themeSnapshotEpoch) {
        cachedThemeSnapshot = normalized;
        return normalized;
      }
      return cachedThemeSnapshot ?? null;
    })
    .catch(() => {
      if (epoch === themeSnapshotEpoch) {
        persistedThemeSnapshotPromise = null;
      }
      return null;
    });
  persistedThemeSnapshotPromise = pending;
  return pending;
}

/** Remove all locally persisted offline snapshot files and any legacy SecureStore snapshot entries. */
export async function clearLocalSnapshots(): Promise<void> {
  themeSnapshotEpoch += 1;
  cachedThemeSnapshot = null;
  persistedThemeSnapshotPromise = Promise.resolve(null);
  try {
    const dir = new FileSystem.Directory(FileSystem.Paths.document, SNAPSHOT_DIR_NAME);
    if (dir.exists) {
      dir.delete();
    }
  } catch (dirErr) {
    logMobileDiagIfUnexpected("session.snapshot_clear_dir", dirErr);
    // Fallback: best-effort delete known snapshot files individually if directory removal failed
    try {
      const dir = new FileSystem.Directory(FileSystem.Paths.document, SNAPSHOT_DIR_NAME);
      for (const key of [SNAPSHOT_CONVOS_KEY, SNAPSHOT_TODOS_KEY, SNAPSHOT_THEME_KEY]) {
        const file = new FileSystem.File(dir, snapshotFileName(key));
        if (file.exists) file.delete();
      }
    } catch (err) {
      logMobileDiagIfUnexpected("session.snapshot_clear_fallback", err);
    }
  }
  await Promise.all([
    SecureStore.deleteItemAsync(SNAPSHOT_CONVOS_KEY).catch(() => {}),
    SecureStore.deleteItemAsync(SNAPSHOT_TODOS_KEY).catch(() => {}),
    SecureStore.deleteItemAsync(SNAPSHOT_THEME_KEY).catch(() => {}),
  ]);
}

/**
 * Sync server origin & JWT to iOS native Live Activity layer:
 * - JWT is stored securely in iOS Keychain (`kSecAttrAccessibleAfterFirstUnlock`), never plaintext UserDefaults.
 * - Any legacy plaintext `memento_token` in UserDefaults is actively wiped.
 * - Passing `triggerSync: true` bumps `memento_cred_sync_ts` after Keychain write completes so Swift syncs with a fresh token.
 */
export async function syncCredentialsToNative(
  apiBase: string,
  token: string | null,
  opts: { triggerSync?: boolean } = {},
): Promise<void> {
  if (Platform.OS !== "ios") return;
  const cleanServer = (apiBase.trim() || DEFAULT_SERVER).replace(/\/+$/, "");
  try {
    if (token) {
      await SecureStore.setItemAsync(NATIVE_TOKEN_KEYCHAIN_KEY, token, NATIVE_KEYCHAIN_OPTIONS);
    } else {
      await SecureStore.deleteItemAsync(NATIVE_TOKEN_KEYCHAIN_KEY, NATIVE_KEYCHAIN_OPTIONS);
    }
  } catch (e) {
    console.warn("Failed to sync JWT to iOS Keychain:", e);
  }
  try {
    Settings.set({
      memento_server: cleanServer,
      memento_token: "",
      ...(opts.triggerSync ? { memento_cred_sync_ts: String(Date.now()) } : {}),
    });
  } catch (e) {
    console.warn("Failed to sync native server metadata:", e);
  }
}

export interface SignOutOptions {
  /** Keep the paired standalone desktop profile in SecureStore (used on 401 token expiry so the user never loses pairing). */
  preserveStandaloneProfile?: boolean;
}

interface Session {
  ready: boolean;
  /** Web origin loaded in WebView (equals apiBase for cloud/LAN/Tailscale, or uiOrigin for blind relay). */
  server: string;
  /** Active API endpoint (cloud, LAN, Tailscale, or stateless blind relay `/api/relay/t/<id>`). */
  apiBase: string;
  /** Non-null only when running over stateless blind relay (injected into WebView localStorage). */
  customApiBase: string | null;
  routeMode: RouteMode;
  standaloneProfile: StandaloneProfile | null;
  pairingBusy: boolean;
  pairingError: string | null;
  token: string | null;
  refreshToken: string | null;
  /** Epoch ms when the current token was freshly obtained via login, pairing, or refresh (0 on unrefreshed cold start). */
  tokenUpdatedAt: number;
  signIn(server: string, email: string, password: string): Promise<void>;
  signInWithToken(server: string, token: string, refreshToken?: string | null): Promise<void>;
  pairFromUrl(rawUrl: string): Promise<void>;
  reprobeRoute(): Promise<ResolvedRoute | null>;
  refreshSessionToken(opts?: { force?: boolean; apiBaseOverride?: string; timeoutMs?: number }): Promise<string | null>;
  subscribeImmediateForeground(listener: (event: ImmediateForegroundEvent) => void): () => void;
  subscribeForegroundResume(listener: (event: ForegroundResumeEvent) => void): () => void;
  subscribeAppBackground(listener: (event: AppBackgroundEvent) => void): () => void;
  signOut(opts?: SignOutOptions): Promise<void>;
  expireAuthSession(): Promise<void>;
  switchServer(server: string, resetAuth?: boolean): Promise<void>;
  deleteAccount(confirmation: string): Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

/** The signed-in user's server, standalone multi-route profile and JWT, kept in the device keychain. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [apiBase, setApiBase] = useState(DEFAULT_SERVER);
  const [customApiBase, setCustomApiBase] = useState<string | null>(null);
  const [routeMode, setRouteMode] = useState<RouteMode>("cloud");
  const [standaloneProfile, setStandaloneProfile] = useState<StandaloneProfile | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState<string | null>(null);
  const [tokenUpdatedAt, setTokenUpdatedAt] = useState(0);
  const handledPairCodesRef = useRef<Set<string>>(new Set());
  const tokenRef = useRef<string | null>(null);
  tokenRef.current = token;
  const refreshTokenRef = useRef<string | null>(null);
  refreshTokenRef.current = refreshToken;
  const pushTokenSyncRef = useRef(
    createPushTokenSyncCoordinator({
      persistToken: (tok) => SecureStore.setItemAsync(PUSH_TOKEN_KEY, tok),
      syncToServer: syncPushTokenToServer,
    }),
  );
  const serverRef = useRef<string>(DEFAULT_SERVER);
  serverRef.current = server;
  const apiBaseRef = useRef<string>(DEFAULT_SERVER);
  apiBaseRef.current = apiBase;
  const routeModeRef = useRef<RouteMode>("cloud");
  routeModeRef.current = routeMode;
  const profileRef = useRef<StandaloneProfile | null>(null);
  profileRef.current = standaloneProfile;
  const lastTokenRefreshAtRef = useRef<number>(0);
  const refreshInFlightRef = useRef<Promise<string | null> | null>(null);
  const resumeInFlightRef = useRef<Promise<ForegroundResumeEvent> | null>(null);
  const immediateForegroundListenersRef = useRef<Set<(event: ImmediateForegroundEvent) => void>>(new Set());
  const foregroundResumeListenersRef = useRef<Set<(event: ForegroundResumeEvent) => void>>(new Set());
  const appBackgroundListenersRef = useRef<Set<(event: AppBackgroundEvent) => void>>(new Set());
  const expireAuthSessionRef = useRef<() => Promise<void>>(async () => {});

  const subscribeImmediateForeground = useCallback((listener: (event: ImmediateForegroundEvent) => void) => {
    immediateForegroundListenersRef.current.add(listener);
    return () => {
      immediateForegroundListenersRef.current.delete(listener);
    };
  }, []);

  const subscribeForegroundResume = useCallback((listener: (event: ForegroundResumeEvent) => void) => {
    foregroundResumeListenersRef.current.add(listener);
    return () => {
      foregroundResumeListenersRef.current.delete(listener);
    };
  }, []);

  const subscribeAppBackground = useCallback((listener: (event: AppBackgroundEvent) => void) => {
    appBackgroundListenersRef.current.add(listener);
    return () => {
      appBackgroundListenersRef.current.delete(listener);
    };
  }, []);

  // Clear any lingering desktop badge count immediately on cold start mount.
  useEffect(() => {
    void clearAppBadgeAsync();
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Kick off the shared theme snapshot read in parallel with Keychain reads so WebShell
      // renders with the hydrated theme immediately on cold start without duplicate disk I/O.
      void loadPersistedThemeSnapshot();
      const [s, t, rt, rawProfile] = await Promise.all([
        SecureStore.getItemAsync(SERVER_KEY),
        SecureStore.getItemAsync(TOKEN_KEY),
        SecureStore.getItemAsync(REFRESH_TOKEN_KEY),
        SecureStore.getItemAsync(STANDALONE_PROFILE_KEY),
      ]);
      if (cancelled) return;

      let activeWeb = s || DEFAULT_SERVER;
      let activeApi = activeWeb;
      let activeCustom: string | null = null;
      let activeMode: RouteMode = "cloud";
      let parsedProfile: StandaloneProfile | null = null;

      if (rawProfile) {
        try {
          parsedProfile = JSON.parse(rawProfile) as StandaloneProfile;
        } catch {
          parsedProfile = null;
        }
      }

      if (parsedProfile && (parsedProfile.lanUrl || parsedProfile.tsUrl || parsedProfile.relayApiUrl)) {
        setStandaloneProfile(parsedProfile);
        profileRef.current = parsedProfile;
        // Optimistic zero-network route so WebView mounts immediately; real probe runs concurrently below.
        const optimistic = pickOptimisticStandaloneRoute(parsedProfile, s);
        activeWeb = optimistic.webOrigin;
        activeApi = optimistic.apiBase;
        activeCustom = optimistic.customApiBase;
        activeMode = optimistic.mode;
      }

      // Warm DNS + TCP + TLS 1.3 session tickets immediately while React Native & WebView mount in parallel.
      void prewarmOriginConnection(activeWeb);

      setServer(activeWeb);
      setApiBase(activeApi);
      apiBaseRef.current = activeApi;
      setCustomApiBase(activeCustom);
      setRouteMode(activeMode);
      if (rt) {
        refreshTokenRef.current = rt;
        setRefreshToken(rt);
      }
      if (t) {
        tokenRef.current = t;
        setToken(t);
      }
      // Mount WebView immediately without waiting on 3.5s route probe or 8s token refresh.
      setReady(true);

      // Run standalone route probing and sliding JWT refresh concurrently in the background.
      void runColdStartBackgroundTasks({
        initialApiBase: activeApi,
        storedToken: t,
        standaloneProfile: parsedProfile,
        isCancelled: () => cancelled,
        isTokenStillCurrent: (stored) => tokenRef.current === stored,
        resolveRoute: (profile) => resolveBestStandaloneRoute(profile),
        refreshToken: (targetApi, stored) =>
          refreshStoredToken(targetApi, stored, { refreshToken: refreshTokenRef.current }),
        onRouteResolved: async (resolved) => {
          apiBaseRef.current = resolved.apiBase;
          setServer((prev) => (prev === resolved.webOrigin ? prev : resolved.webOrigin));
          setApiBase((prev) => (prev === resolved.apiBase ? prev : resolved.apiBase));
          setCustomApiBase((prev) => (prev === resolved.customApiBase ? prev : resolved.customApiBase));
          setRouteMode((prev) => (prev === resolved.mode ? prev : resolved.mode));
          await SecureStore.setItemAsync(SERVER_KEY, resolved.webOrigin).catch(() => {});
        },
        onTokenRefreshed: async (targetApi, freshToken, freshRefreshToken) => {
          const now = Date.now();
          lastTokenRefreshAtRef.current = now;
          const writes: Array<Promise<void>> = [SecureStore.setItemAsync(TOKEN_KEY, freshToken)];
          if (freshRefreshToken) {
            writes.push(SecureStore.setItemAsync(REFRESH_TOKEN_KEY, freshRefreshToken));
          }
          await Promise.all(writes);
          await syncCredentialsToNative(targetApi, freshToken, { triggerSync: true });
          tokenRef.current = freshToken;
          if (freshRefreshToken) {
            refreshTokenRef.current = freshRefreshToken;
            setRefreshToken(freshRefreshToken);
          }
          setTokenUpdatedAt(now);
          setToken(freshToken);
        },
        onTokenKept: async (targetApi, keptToken) => {
          await syncCredentialsToNative(targetApi, keptToken, { triggerSync: true });
        },
        onUnauthorized: async () => {
          // Only clear the expired token; preserve STANDALONE_PROFILE_KEY so pairing survives 401.
          await expireAuthSessionRef.current();
        },
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const reprobeRoute = useCallback(async (): Promise<ResolvedRoute | null> => {
    const profile = profileRef.current;
    if (!profile) return null;
    const resolved = await resolveBestStandaloneRoute(profile);
    apiBaseRef.current = resolved.apiBase;
    setServer((prev) => (prev === resolved.webOrigin ? prev : resolved.webOrigin));
    setApiBase((prev) => (prev === resolved.apiBase ? prev : resolved.apiBase));
    setCustomApiBase((prev) => (prev === resolved.customApiBase ? prev : resolved.customApiBase));
    setRouteMode((prev) => (prev === resolved.mode ? prev : resolved.mode));
    return resolved;
  }, []);

  const signOut = useCallback(async (opts: SignOutOptions = {}) => {
    const preserveStandalone = opts.preserveStandaloneProfile === true;
    try {
      const [storedToken, pushTok] = await Promise.all([
        SecureStore.getItemAsync(TOKEN_KEY),
        SecureStore.getItemAsync(PUSH_TOKEN_KEY),
      ]);
      if (storedToken && pushTok) {
        await unregisterPushTokenFromServer(apiBaseRef.current, storedToken, pushTok);
      }
    } catch (err) {
      logMobileDiagIfUnexpected("session.signout_unregister_push", err);
    }
    const { nextServer, shouldResetStoredServer } = resolvePostSignOutServer({
      preserveStandaloneProfile: preserveStandalone,
      currentServer: serverRef.current,
      routeMode: routeModeRef.current,
      standaloneProfile: profileRef.current,
      defaultServer: DEFAULT_SERVER,
    });
    const storageOps: Array<Promise<void>> = [
      SecureStore.deleteItemAsync(TOKEN_KEY),
      SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
      SecureStore.deleteItemAsync(PUSH_TOKEN_KEY),
      clearLocalSnapshots(),
    ];
    if (!preserveStandalone) {
      storageOps.push(SecureStore.deleteItemAsync(STANDALONE_PROFILE_KEY));
      if (shouldResetStoredServer) {
        storageOps.push(SecureStore.setItemAsync(SERVER_KEY, nextServer));
      }
    }
    await Promise.all(storageOps);
    pushTokenSyncRef.current.reset();
    lastTokenRefreshAtRef.current = 0;
    tokenRef.current = null;
    refreshTokenRef.current = null;
    if (preserveStandalone) {
      await syncCredentialsToNative(apiBaseRef.current, null);
    } else {
      await syncCredentialsToNative(nextServer, null);
      profileRef.current = null;
      serverRef.current = nextServer;
      apiBaseRef.current = nextServer;
      routeModeRef.current = "cloud";
      setStandaloneProfile(null);
      setCustomApiBase(null);
      setRouteMode("cloud");
      setServer(nextServer);
      setApiBase(nextServer);
    }
    setTokenUpdatedAt(0);
    setRefreshToken(null);
    setToken(null);
  }, []);

  const expireAuthSession = useCallback(() => signOut({ preserveStandaloneProfile: true }), [signOut]);
  expireAuthSessionRef.current = expireAuthSession;

  const refreshSessionToken = useCallback(
    async (opts: { force?: boolean; apiBaseOverride?: string; timeoutMs?: number } = {}): Promise<string | null> => {
      const currentToken = tokenRef.current;
      if (!currentToken) return null;
      if (!opts.force && !shouldRefreshTokenOnResume(lastTokenRefreshAtRef.current)) {
        return currentToken;
      }
      if (refreshInFlightRef.current) {
        return refreshInFlightRef.current;
      }
      const activeApi = (opts.apiBaseOverride || apiBaseRef.current).replace(/\/+$/, "");
      const task = (async (): Promise<string | null> => {
        const outcome = await refreshStoredToken(activeApi, currentToken, {
          timeoutMs: opts.timeoutMs ?? 6_000,
          refreshToken: refreshTokenRef.current,
        });
        if (tokenRef.current !== currentToken) {
          return tokenRef.current;
        }
        if (outcome.kind === "refreshed") {
          const now = Date.now();
          lastTokenRefreshAtRef.current = now;
          const writes: Array<Promise<void>> = [SecureStore.setItemAsync(TOKEN_KEY, outcome.token)];
          if (outcome.refreshToken) {
            writes.push(SecureStore.setItemAsync(REFRESH_TOKEN_KEY, outcome.refreshToken));
          }
          await Promise.all(writes);
          await syncCredentialsToNative(activeApi, outcome.token, { triggerSync: true });
          tokenRef.current = outcome.token;
          if (outcome.refreshToken) {
            refreshTokenRef.current = outcome.refreshToken;
            setRefreshToken(outcome.refreshToken);
          }
          setTokenUpdatedAt(now);
          setToken(outcome.token);
          return outcome.token;
        }
        if (outcome.kind === "unauthorized") {
          await expireAuthSession();
          return null;
        }
        return currentToken;
      })().finally(() => {
        if (refreshInFlightRef.current === task) {
          refreshInFlightRef.current = null;
        }
      });
      refreshInFlightRef.current = task;
      return task;
    },
    [expireAuthSession],
  );

  const hasToken = Boolean(token);

  // Single unified foreground/background lifecycle pipeline:
  // - Leaving active distinguishes brief "inactive" system overlays from true "background" entries.
  // - Returning to active clears app badge & triggers 0ms immediate foreground wakeup first;
  //   only non-transient returns proceed to async route probe -> throttled JWT refresh -> Keychain sync
  //   -> notification permission refresh & push token retry -> WebShell phase-2 sync.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const tracker = createAppStateLifecycleTracker(AppState.currentState);
    const sub = AppState.addEventListener("change", (nextState: AppStateStatus) => {
      if (cancelled) return;
      const transition = tracker.onStateChange(nextState);

      if (transition.kind === "entered-background" || transition.kind === "left-active") {
        const bgEvent: AppBackgroundEvent = {
          reason: transition.reason ?? (nextState === "background" ? "background" : "inactive"),
          ts: transition.ts,
        };
        for (const listener of appBackgroundListenersRef.current) {
          try {
            listener(bgEvent);
          } catch (err) {
            logMobileDiagIfUnexpected("session.app_background_listener", err);
          }
        }
        return;
      }

      if (transition.kind !== "became-active") {
        return;
      }

      void clearAppBadgeAsync();

      if (!tokenRef.current) return;

      const fromBackground = Boolean(transition.fromBackground);
      const wasAwayMs = transition.wasAwayMs ?? 0;
      const isTransientOverlay = Boolean(transition.isTransientOverlay);
      const beforeApiBase = apiBaseRef.current.replace(/\/+$/, "");
      const beforeToken = tokenRef.current;

      runTwoPhaseForegroundWakeup({
        fromBackground,
        wasAwayMs,
        isTransientOverlay,
        apiBase: beforeApiBase,
        token: beforeToken,
        onImmediate: (immEvent) => {
          for (const listener of immediateForegroundListenersRef.current) {
            try {
              listener(immEvent);
            } catch (err) {
              logMobileDiagIfUnexpected("session.immediate_foreground_listener", err);
            }
          }
        },
        shouldRunPipeline: () => !resumeInFlightRef.current,
        runPipeline: () => {
          const task = runForegroundResumePipeline({
            hasStandaloneProfile: Boolean(profileRef.current),
            getCurrentApiBase: () => apiBaseRef.current,
            reprobeRoute,
            refreshToken: (targetApi) => refreshSessionToken({ apiBaseOverride: targetApi, timeoutMs: 5_000 }),
            syncNativeCredentials: (targetApi, freshToken) =>
              syncCredentialsToNative(targetApi, freshToken, { triggerSync: true }),
            onComplete: async (rawEvent) => {
              if (cancelled) return;
              await refreshNotificationPermissionStatus();
              if (cancelled) return;
              if (rawEvent.token) {
                void pushTokenSyncRef.current.retryIfNeeded({
                  apiBase: rawEvent.apiBase,
                  authToken: rawEvent.token,
                  registerIfMissing: registerForPushNotificationsAsync,
                });
              }
              const enrichedEvent: ForegroundResumeEvent = {
                ...rawEvent,
                fromBackground,
                wasAwayMs,
                apiBaseChanged: rawEvent.apiBase.replace(/\/+$/, "") !== beforeApiBase,
                tokenChanged: rawEvent.token !== beforeToken,
              };
              for (const listener of foregroundResumeListenersRef.current) {
                try {
                  listener(enrichedEvent);
                } catch (err) {
                  logMobileDiagIfUnexpected("session.foreground_resume_listener", err);
                }
              }
            },
          }).finally(() => {
            if (resumeInFlightRef.current === task) {
              resumeInFlightRef.current = null;
            }
          });
          resumeInFlightRef.current = task;
          return task;
        },
      });
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [ready, reprobeRoute, refreshSessionToken]);

  // Gently check for higher-priority route upgrade (e.g. arriving on home Wi-Fi) while on Tailscale/Relay.
  // Pauses the interval cleanly when entering background (zero background JS wakeups) and restarts on foreground resume.
  useEffect(() => {
    if (!ready || !standaloneProfile || !token) return;
    if (routeMode !== "relay" && routeMode !== "tailscale") return;
    return startForegroundOnlyInterval({
      intervalMs: ROUTE_UPGRADE_POLL_INTERVAL_MS,
      isActive: () => AppState.currentState === "active",
      onTick: () => {
        if (!profileRef.current) return;
        void maybeUpgradeStandaloneRoute(profileRef.current, routeMode).then((upgraded) => {
          if (!upgraded) return;
          apiBaseRef.current = upgraded.apiBase;
          setServer((prev) => (prev === upgraded.webOrigin ? prev : upgraded.webOrigin));
          setApiBase((prev) => (prev === upgraded.apiBase ? prev : upgraded.apiBase));
          setCustomApiBase((prev) => (prev === upgraded.customApiBase ? prev : upgraded.customApiBase));
          setRouteMode(upgraded.mode);
        });
      },
      subscribeForeground: (cb) => subscribeImmediateForeground(() => cb()),
      subscribeBackground: (cb) => subscribeAppBackground(() => cb()),
    });
  }, [ready, standaloneProfile, token, routeMode, subscribeImmediateForeground, subscribeAppBackground]);

  // Whenever a valid user token is available, ensure mobile push token is registered & synced to the server
  useEffect(() => {
    if (!ready || !token) return;
    let cancelled = false;
    void (async () => {
      try {
        const pushToken = await registerForPushNotificationsAsync();
        if (!cancelled && pushToken) {
          await pushTokenSyncRef.current.syncToken({ apiBase, authToken: token, pushToken });
        }
      } catch (err) {
        console.warn("Mobile push token auto-register failed:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, apiBase, token]);

  // Listen for OS APNs/FCM push token rotations so rotated tokens persist and immediately re-sync to the backend
  useEffect(() => {
    if (!ready || !hasToken || Platform.OS === "web") return;
    let active = true;
    const sub = Notifications.addPushTokenListener((event) => {
      if (!active) return;
      const rotated = serializeDevicePushTokenData(event?.data);
      const authTok = tokenRef.current;
      const targetApi = apiBaseRef.current;
      if (!rotated || !authTok || !targetApi) return;
      void pushTokenSyncRef.current.syncToken({
        apiBase: targetApi,
        authToken: authTok,
        pushToken: rotated,
      });
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, [ready, hasToken]);

  // Keep iOS native Keychain + server URL mirror updated without racing an unverified cold-start sync
  useEffect(() => {
    if (!ready) return;
    void syncCredentialsToNative(apiBase, token, { triggerSync: false });
  }, [ready, apiBase, token]);

  const pairFromUrl = useCallback(async (rawUrl: string) => {
    const parsed = parsePairingUrl(rawUrl);
    if (!parsed) {
      throw new ApiError("配对链接格式无效，请在电脑端单机模式重新生成二维码", 400);
    }
    setPairingBusy(true);
    setPairingError(null);
    try {
      const { accessToken, refreshToken: pairedRefresh, route, profile } = await claimPairingCode(parsed.profile, parsed.code);
      const cleanRefresh = pairedRefresh?.trim() || null;
      await Promise.all([
        SecureStore.setItemAsync(SERVER_KEY, route.webOrigin),
        SecureStore.setItemAsync(TOKEN_KEY, accessToken),
        cleanRefresh
          ? SecureStore.setItemAsync(REFRESH_TOKEN_KEY, cleanRefresh)
          : SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
        SecureStore.setItemAsync(STANDALONE_PROFILE_KEY, JSON.stringify(profile)),
      ]);
      await syncCredentialsToNative(route.apiBase, accessToken, { triggerSync: true });
      const now = Date.now();
      lastTokenRefreshAtRef.current = now;
      profileRef.current = profile;
      serverRef.current = route.webOrigin;
      apiBaseRef.current = route.apiBase;
      routeModeRef.current = route.mode;
      tokenRef.current = accessToken;
      refreshTokenRef.current = cleanRefresh;
      setStandaloneProfile(profile);
      setServer(route.webOrigin);
      setApiBase(route.apiBase);
      setCustomApiBase(route.customApiBase);
      setRouteMode(route.mode);
      setTokenUpdatedAt(now);
      setRefreshToken(cleanRefresh);
      setToken(accessToken);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "连接单机桌面失败";
      setPairingError(msg);
      throw e;
    } finally {
      setPairingBusy(false);
    }
  }, []);

  // Listen globally for native camera QR deep links (`memento://pair?v=1&...`) from any screen
  useEffect(() => {
    const handleIncomingPair = (rawUrl: string) => {
      if (!isPairingDeepLink(rawUrl)) return;
      const parsed = parsePairingUrl(rawUrl);
      if (!parsed) return;
      // Deduplicate against cold-start double delivery (+native-intent + Linking.getInitialURL)
      if (handledPairCodesRef.current.has(parsed.code)) return;
      handledPairCodesRef.current.add(parsed.code);

      const run = () => {
        void pairFromUrl(rawUrl).catch((err) => {
          const msg = err instanceof Error ? err.message : "配对失败";
          Alert.alert("连接单机桌面失败", msg);
        });
      };

      // Always require explicit user confirmation displaying both Web UI and API target domains,
      // even when currently signed out (prevents silent WebView origin hijacking via malicious deep links).
      const prompt = buildPairingConfirmPrompt(parsed.profile, Boolean(tokenRef.current));
      Alert.alert(prompt.title, prompt.message, [
        {
          text: "取消",
          style: "cancel",
          onPress: () => {
            handledPairCodesRef.current.delete(parsed.code);
          },
        },
        { text: "确认连接", onPress: run },
      ]);
    };

    const unsub = subscribePairingDeepLink(handleIncomingPair);
    void Linking.getInitialURL().then((url) => {
      if (url) handleIncomingPair(url);
    });
    const linkSub = Linking.addEventListener("url", (event) => {
      if (event?.url) handleIncomingPair(event.url);
    });
    return () => {
      unsub();
      linkSub.remove();
    };
  }, [pairFromUrl]);

  const signIn = useCallback(async (serverUrl: string, email: string, password: string) => {
    const base = (serverUrl.trim() || DEFAULT_SERVER).replace(/\/+$/, "");
    const res = await fetchWithTimeout(
      `${base}/api/auth/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password }),
      },
      15_000,
    );
    if (!res.ok) {
      const msg = res.status === 401 ? "邮箱或密码不对" : await readApiErrorMessage(res, `登录失败（${res.status}）`);
      throw new ApiError(msg, res.status);
    }
    const { access_token, refresh_token } = (await res.json()) as RefreshTokenPayload;
    const cleanRefresh = typeof refresh_token === "string" && refresh_token.trim() ? refresh_token.trim() : null;
    await Promise.all([
      SecureStore.setItemAsync(SERVER_KEY, base),
      SecureStore.setItemAsync(TOKEN_KEY, access_token),
      cleanRefresh
        ? SecureStore.setItemAsync(REFRESH_TOKEN_KEY, cleanRefresh)
        : SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
      SecureStore.deleteItemAsync(STANDALONE_PROFILE_KEY),
    ]);
    await syncCredentialsToNative(base, access_token, { triggerSync: true });
    const now = Date.now();
    lastTokenRefreshAtRef.current = now;
    profileRef.current = null;
    serverRef.current = base;
    apiBaseRef.current = base;
    routeModeRef.current = "cloud";
    tokenRef.current = access_token;
    refreshTokenRef.current = cleanRefresh;
    setStandaloneProfile(null);
    setCustomApiBase(null);
    setRouteMode("cloud");
    setServer(base);
    setApiBase(base);
    setTokenUpdatedAt(now);
    setRefreshToken(cleanRefresh);
    setToken(access_token);
  }, []);

  const signInWithToken = useCallback(async (serverUrl: string, accessToken: string, nextRefreshToken?: string | null) => {
    const base = (serverUrl.trim() || DEFAULT_SERVER).replace(/\/+$/, "");
    const cleanRefresh =
      typeof nextRefreshToken === "string" && nextRefreshToken.trim() ? nextRefreshToken.trim() : null;
    await Promise.all([
      SecureStore.setItemAsync(SERVER_KEY, base),
      SecureStore.setItemAsync(TOKEN_KEY, accessToken),
      cleanRefresh
        ? SecureStore.setItemAsync(REFRESH_TOKEN_KEY, cleanRefresh)
        : SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
      SecureStore.deleteItemAsync(STANDALONE_PROFILE_KEY),
    ]);
    await syncCredentialsToNative(base, accessToken, { triggerSync: true });
    const now = Date.now();
    lastTokenRefreshAtRef.current = now;
    profileRef.current = null;
    serverRef.current = base;
    apiBaseRef.current = base;
    routeModeRef.current = "cloud";
    tokenRef.current = accessToken;
    refreshTokenRef.current = cleanRefresh;
    setStandaloneProfile(null);
    setCustomApiBase(null);
    setRouteMode("cloud");
    setServer(base);
    setApiBase(base);
    setTokenUpdatedAt(now);
    setRefreshToken(cleanRefresh);
    setToken(accessToken);
  }, []);

  const switchServer = useCallback(async (newServerUrl: string, resetAuth = true) => {
    const base = (newServerUrl.trim() || DEFAULT_SERVER).replace(/\/+$/, "");
    await SecureStore.deleteItemAsync(STANDALONE_PROFILE_KEY);
    profileRef.current = null;
    serverRef.current = base;
    apiBaseRef.current = base;
    routeModeRef.current = "cloud";
    setStandaloneProfile(null);
    setCustomApiBase(null);
    setRouteMode("cloud");
    if (resetAuth) {
      await Promise.all([
        SecureStore.setItemAsync(SERVER_KEY, base),
        SecureStore.deleteItemAsync(TOKEN_KEY),
        SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY),
        SecureStore.deleteItemAsync(PUSH_TOKEN_KEY),
        clearLocalSnapshots(),
      ]);
      pushTokenSyncRef.current.reset();
      await syncCredentialsToNative(base, null);
      tokenRef.current = null;
      refreshTokenRef.current = null;
      setServer(base);
      setApiBase(base);
      setTokenUpdatedAt(0);
      setRefreshToken(null);
      setToken(null);
    } else {
      await SecureStore.setItemAsync(SERVER_KEY, base);
      await syncCredentialsToNative(base, token, { triggerSync: true });
      setServer(base);
      setApiBase(base);
    }
  }, [token]);

  const deleteAccount = useCallback(async (confirmation: string) => {
    if (!token) throw new ApiError("未登录", 401);
    const res = await fetchWithTimeout(
      `${apiBase}/api/profile/account`,
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ confirmation }),
      },
      15_000,
    );
    if (!res.ok) {
      throw new ApiError(await readApiErrorMessage(res, `注销失败（${res.status}）`), res.status);
    }
    await signOut();
  }, [apiBase, token, signOut]);

  const value = useMemo(
    () => ({
      ready,
      server,
      apiBase,
      customApiBase,
      routeMode,
      standaloneProfile,
      pairingBusy,
      pairingError,
      token,
      refreshToken,
      tokenUpdatedAt,
      signIn,
      signInWithToken,
      pairFromUrl,
      reprobeRoute,
      refreshSessionToken,
      subscribeImmediateForeground,
      subscribeForegroundResume,
      subscribeAppBackground,
      signOut,
      expireAuthSession,
      switchServer,
      deleteAccount,
    }),
    [
      ready,
      server,
      apiBase,
      customApiBase,
      routeMode,
      standaloneProfile,
      pairingBusy,
      pairingError,
      token,
      refreshToken,
      tokenUpdatedAt,
      signIn,
      signInWithToken,
      pairFromUrl,
      reprobeRoute,
      refreshSessionToken,
      subscribeImmediateForeground,
      subscribeForegroundResume,
      subscribeAppBackground,
      signOut,
      expireAuthSession,
      switchServer,
      deleteAccount,
    ],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}
