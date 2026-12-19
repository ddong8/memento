import { logWebDiagIfUnexpected } from "@/lib/diag-log";
export const LAST_ASK_CONV_KEY = "memento_last_ask_conv_id";
export const ACTIVE_CHAT_CHANGE_EVENT = "memento_active_chat_change";

/**
 * Reads the last active AI 执事 conversation ID from localStorage safely.
 */
export function readLastAskConversationId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(LAST_ASK_CONV_KEY);
    const trimmed = raw?.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Formats an `/ask` URL for a given conversation ID (or plain `/ask` for blank new chat).
 */
export function buildAskHref(convId: string | null | undefined): string {
  const trimmed = typeof convId === "string" ? convId.trim() : "";
  return trimmed ? `/ask?id=${encodeURIComponent(trimmed)}` : "/ask";
}

/**
 * Resolves the live `/ask` href pointing to the user's most recent AI 执事 conversation
 * (or `/ask` when the user is on a blank new chat).
 */
export function getLastAskHref(): string {
  return buildAskHref(readLastAskConversationId());
}

/**
 * Persists (or clears) the active AI 执事 conversation ID and notifies same-window
 * listeners (`Sidebar`, `ActiveRunsMonitor`, etc.) after localStorage is updated.
 */
export function setLastAskConversationId(
  id: string | null | undefined,
  options?: { notify?: boolean },
): void {
  if (typeof window === "undefined") return;
  const normalized = typeof id === "string" && id.trim() ? id.trim() : null;
  const nextHref = buildAskHref(normalized);
  try {
    if (normalized) {
      localStorage.setItem(LAST_ASK_CONV_KEY, normalized);
    } else {
      localStorage.removeItem(LAST_ASK_CONV_KEY);
    }
    const curPath = window.location?.pathname || "";
    if (curPath === "/ask" || (curPath.startsWith("/ask/") && !curPath.startsWith("/ask/tools"))) {
      localStorage.setItem("memento_last_route", nextHref);
    }
    const lastMenu = localStorage.getItem("memento_last_menu_route") || "";
    if (lastMenu === "/ask" || lastMenu.startsWith("/ask?")) {
      localStorage.setItem("memento_last_menu_route", nextHref);
    }
  } catch (err) { logWebDiagIfUnexpected("last-conversation:setLastAskConversationId", err); }
  if (options?.notify !== false) {
    window.dispatchEvent(
      new CustomEvent(ACTIVE_CHAT_CHANGE_EVENT, { detail: { id: normalized } }),
    );
  }
}

export const SWITCH_CHAT_EVENT = "memento_switch_chat";

/**
 * Subscribes a React `useSyncExternalStore` consumer to any change that may
 * alter the latest AI 执事 conversation href (`memento_active_chat_change`,
 * `memento_switch_chat`, cross-tab `storage`, or browser `popstate`).
 */
export function subscribeLastAskHref(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handleStorage = (e: StorageEvent) => {
    if (!e.key || e.key === LAST_ASK_CONV_KEY) onStoreChange();
  };
  window.addEventListener("storage", handleStorage);
  window.addEventListener(ACTIVE_CHAT_CHANGE_EVENT, onStoreChange);
  window.addEventListener(SWITCH_CHAT_EVENT, onStoreChange);
  window.addEventListener("popstate", onStoreChange);
  return () => {
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(ACTIVE_CHAT_CHANGE_EVENT, onStoreChange);
    window.removeEventListener(SWITCH_CHAT_EVENT, onStoreChange);
    window.removeEventListener("popstate", onStoreChange);
  };
}

export function getServerAskHrefSnapshot(): string {
  return "/ask";
}
