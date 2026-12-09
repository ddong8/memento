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
}

export interface AskShortcutState {
  historyOpen: boolean;
  /** A reply is running and this page can stop it */
  canStop: boolean;
  /** The agent has permission modes to cycle through (Claude Code) */
  permissionModes: boolean;
}

/**
 * The ask page's keyboard shortcuts (listed in ShortcutsDialog): Cmd/Ctrl+Shift+O new chat, +Shift+E export,
 * +Shift+H/S history, +J terminal, +Shift+G code changes, +Shift+A permission mode, +. stop, +/ this list,
 * +K focus (the history search while it is open), Escape closes the history or stops the reply.
 */
export function resolveAskShortcut(e: AskShortcutKey, state: AskShortcutState): AskShortcutAction | null {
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
    if (state.historyOpen) return "close-history";
    if (state.canStop) return "stop-run";
  }
  return null;
}
