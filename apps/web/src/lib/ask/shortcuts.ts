/** What a key press on the ask page does; null for keys the page leaves alone. */
export type AskShortcutAction =
  | "new-chat"
  | "export-markdown"
  | "toggle-history"
  | "open-terminal"
  | "open-git"
  | "cycle-permission-mode"
  | "stop-run"
  | "toggle-shortcuts"
  | "focus-search"
  | "focus-input"
  | "close-history";

export interface AskShortcutKey {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  keyCode?: number;
}

export interface AskShortcutState {
  historyOpen: boolean;
  /** A reply is running and this page can stop it */
  canStop: boolean;
  /** The agent has permission modes to cycle through (Claude Code) */
  permissionModes: boolean;
  /** Another modal, popover, drawer, menu, or fullscreen view sits above the base ask page */
  hasOpenOverlay?: boolean;
}

const BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"]:not([data-ask-history-drawer="true"]), [aria-modal="true"]:not([data-ask-history-drawer="true"]), [role="menu"], [role="listbox"]';

/**
 * True when another modal, popover, drawer, menu, or fullscreen view is open above the ask page.
 * Excludes the history drawer itself (marked with data-ask-history-drawer="true") so Escape can still close it
 * when nothing sits on top of it.
 */
export function hasBlockingAskOverlay(doc: Document | null | undefined = typeof document !== "undefined" ? document : null): boolean {
  if (!doc) return false;
  if (doc.fullscreenElement) return true;
  return Boolean(doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
}

/**
 * The ask page's keyboard shortcuts (listed in ShortcutsDialog): Cmd/Ctrl+Shift+O new chat, +Shift+E export,
 * +Shift+H/S history, +J terminal, +Shift+G code changes, +Shift+A permission mode, +. stop, +/ this list,
 * +K focus (the history search while it is open), Escape closes the history drawer when no higher overlay is open.
 *
 * Bare Escape intentionally never cancels a running agent task: users and scripts press Escape to dismiss
 * popovers, modals, IME composition, or focus, so stopping a remote run requires explicit Cmd/Ctrl+. or the Stop button.
 */
export function resolveAskShortcut(e: AskShortcutKey, state: AskShortcutState): AskShortcutAction | null {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return null;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (mod && e.shiftKey) {
    if (key === "o") return "new-chat";
    if (key === "e") return "export-markdown";
    if (key === "h" || key === "s") return "toggle-history";
    if (key === "g") return "open-git";
    if (key === "a" && state.permissionModes) return "cycle-permission-mode";
  }
  if (mod && !e.shiftKey && key === "j") return "open-terminal";
  if (mod && key === "." && state.canStop) return "stop-run";
  if (mod && key === "/") return "toggle-shortcuts";
  if (mod && key === "k") return state.historyOpen ? "focus-search" : "focus-input";
  if (e.key === "Escape") {
    if (state.hasOpenOverlay) return null;
    if (state.historyOpen) return "close-history";
  }
  return null;
}
