import { LAST_ASK_CONV_KEY } from "./last-conversation";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export const SNAPSHOT_KEY = "memento_last_conv_snapshot_v2";
export const LEGACY_SNAPSHOT_KEY = "memento_last_conv_snapshot";
export const CONVERSATIONS_CACHE_KEY = "memento_cached_ask_convs";
export const QUOTAS_CACHE_KEY = "memento_agent_quotas_cache";
export const RECENT_TURNS_CACHE_KEY = "memento_recent_conv_turns_cache_v1";
export const ASK_DRAFT_STORAGE_KEY = "memento_ask_draft_v1";

export const USER_LOCAL_STORAGE_EXACT_KEYS = [
  SNAPSHOT_KEY,
  LEGACY_SNAPSHOT_KEY,
  CONVERSATIONS_CACHE_KEY,
  RECENT_TURNS_CACHE_KEY,
  QUOTAS_CACHE_KEY,
  LAST_ASK_CONV_KEY,
  "memento_last_route",
  "memento_last_menu_route",
  "memento_pending_jump_conv_id",
  "memento_last_device",
  "memento_last_execution_mode",
];

export const USER_LOCAL_STORAGE_PREFIXES = [
  "memento_cached_projs_v2_",
  "memento_cached_sess_v2_",
  "memento_caps_v2_",
  `${QUOTAS_CACHE_KEY}_`,
];

const askCacheCleanups = new Set<() => void>();

/**
 * Register a synchronous cleanup handler invoked on logout / account switch.
 * Keeps `auth-context.tsx` decoupled from the full `lib/ask/cache.ts` module so
 * non-`/ask` routes never bundle Ask's cache helpers or fallback model tables.
 */
export function registerAskCacheCleanup(fn: () => void): () => void {
  askCacheCleanups.add(fn);
  return () => {
    askCacheCleanups.delete(fn);
  };
}

export function clearAskLocalStorageKeys(): void {
  if (typeof window === "undefined") return;
  try {
    for (const k of USER_LOCAL_STORAGE_EXACT_KEYS) {
      localStorage.removeItem(k);
    }
    const keysToRemove: string[] = [];
    if (typeof localStorage.length === "number" && typeof localStorage.key === "function") {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && USER_LOCAL_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
          keysToRemove.push(k);
        }
      }
    } else {
      for (const k of Object.keys(localStorage)) {
        if (USER_LOCAL_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
          keysToRemove.push(k);
        }
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
    if (typeof sessionStorage !== "undefined" && typeof sessionStorage.removeItem === "function") {
      sessionStorage.removeItem(ASK_DRAFT_STORAGE_KEY);
    }
  } catch (err) {
    logWebDiagIfUnexpected("cache-reset:clearAskLocalStorageKeys", err);
  }
}

export function clearRegisteredAskMemoryCaches(): void {
  for (const cleanup of askCacheCleanups) {
    try {
      cleanup();
    } catch (err) {
      logWebDiagIfUnexpected("cache-reset:clearRegisteredAskCaches", err);
    }
  }
}

export function clearRegisteredAskCaches(): void {
  clearRegisteredAskMemoryCaches();
  clearAskLocalStorageKeys();
}
