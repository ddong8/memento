// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({
  api: {
    listGitRepos: vi.fn(async () => ({ repos: ["/repo"] })),
    getGitDiff: vi.fn(async () => ({ branch: "main", repo_root: "/repo", files: [], commits: [] })),
    getGitWorktreeStatus: vi.fn(async () => null),
  },
}));
vi.mock("@/lib/native-notify", () => ({ showInAppToast: vi.fn(), triggerHapticFeedback: vi.fn() }));
vi.mock("@/components/ask/WorkspaceFilesPanel", () => ({ WorkspaceFilesPanel: () => null }));
vi.mock("@/components/ask/PreviewPanel", () => ({ PreviewPanel: () => null }));
vi.mock("@/components/ask/PullRequestsPanel", () => ({ PullRequestsPanel: () => null }));
vi.mock("@/components/ask/TerminalPanel", () => ({
  TerminalPanel: () => React.createElement("div", { "data-testid": "terminal-tab-content" }, "terminal"),
}));

import { ASK_SHORTCUTS, ShortcutsDialog, keyLabel } from "../src/components/ask/ShortcutsDialog";
import { GitDiffDrawer } from "../src/components/ask/GitDiffDrawer";
import { hasBlockingAskOverlay, resolveAskShortcut } from "../src/lib/ask/shortcuts";
import { supportsPermissionModes } from "../src/lib/ask/permission-mode";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("keyboard shortcuts on the AI 执事 page", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("lists every shortcut the page handles, with the platform's modifier", async () => {
    // Each listed combination resolves to a real action in lib/ask/shortcuts.ts for Cmd and Ctrl alike
    const able = { historyOpen: false, canStop: true, permissionModes: true };
    const actions = new Set<string>();
    for (const s of ASK_SHORTCUTS) {
      const key = s.keys.filter((k) => k !== "Mod" && k !== "Shift").pop()!;
      for (const mac of [true, false]) {
        const action = resolveAskShortcut({ key, metaKey: mac, ctrlKey: !mac, shiftKey: s.keys.includes("Shift") }, able);
        expect(action, s.keys.join("+")).not.toBeNull();
        if (action) actions.add(action);
      }
    }
    expect(actions.has("open-terminal")).toBe(true);
    expect(actions.has("cycle-permission-mode")).toBe(true);
    expect(actions.has("stop-run")).toBe(true);

    // Permission mode cycling is gated on agent capability (Claude supports it, plain AI does not)
    expect(supportsPermissionModes("claude")).toBe(true);
    expect(supportsPermissionModes("ai")).toBe(false);
    expect(
      resolveAskShortcut(
        { key: "a", metaKey: true, ctrlKey: false, shiftKey: true },
        { historyOpen: false, canStop: false, permissionModes: supportsPermissionModes("ai") },
      ),
    ).toBeNull();

    // IME composition and defaultPrevented events are ignored
    expect(resolveAskShortcut({ key: "k", metaKey: true, ctrlKey: false, shiftKey: false, isComposing: true }, able)).toBeNull();
    expect(resolveAskShortcut({ key: "k", metaKey: true, ctrlKey: false, shiftKey: false, keyCode: 229 }, able)).toBeNull();
    expect(resolveAskShortcut({ key: "k", metaKey: true, ctrlKey: false, shiftKey: false, defaultPrevented: true }, able)).toBeNull();

    // ShortcutsDialog renders all listed shortcuts and counts as a blocking overlay
    expect(hasBlockingAskOverlay(document)).toBe(false);
    await act(async () => {
      root.render(React.createElement(ShortcutsDialog, { open: true, onClose: vi.fn(), isZh: true }));
    });
    expect(hasBlockingAskOverlay(document)).toBe(true);
    expect(
      resolveAskShortcut(
        { key: "Escape", metaKey: false, ctrlKey: false, shiftKey: false },
        { historyOpen: true, canStop: true, permissionModes: true, hasOpenOverlay: hasBlockingAskOverlay(document) },
      ),
    ).toBeNull();

    const dialog = document.body.querySelector('[data-testid="shortcuts-dialog"]');
    expect(dialog).not.toBeNull();
    for (const s of ASK_SHORTCUTS) {
      expect(dialog!.textContent).toContain(s.zh);
    }

    expect(ASK_SHORTCUTS.length).toBeGreaterThanOrEqual(9);
    const stopItem = ASK_SHORTCUTS.find((s) => s.keys.includes("."));
    expect(stopItem?.zh).not.toContain("Esc");
    expect(stopItem?.en).not.toContain("Esc");
    expect(keyLabel("Mod", true)).toBe("⌘");
    expect(keyLabel("Mod", false)).toBe("Ctrl");
    expect(keyLabel("Shift", true)).toBe("⇧");
  });

  it("the code drawer opens on the tab asked for", async () => {
    const baseProps = {
      onClose: vi.fn(),
      deviceId: "dev-1",
      deviceName: "Mac",
      cwd: "/repo",
      onSendReviewComments: vi.fn(),
      isZh: true,
    };

    // Mount closed first (matching AskPage lifecycle), then open on terminal tab
    await act(async () => {
      root.render(React.createElement(GitDiffDrawer, { ...baseProps, open: false }));
    });
    await act(async () => {
      root.render(React.createElement(GitDiffDrawer, { ...baseProps, open: true, initialScope: { tab: "terminal" } }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.body.querySelector('[data-testid="terminal-tab-content"]')).not.toBeNull();

    // Re-open on deliver tab -> AI suggest button appears immediately
    await act(async () => {
      root.render(React.createElement(GitDiffDrawer, { ...baseProps, open: true, initialScope: { tab: "deliver" } }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.querySelector('[data-testid="git-suggest-message"]')).not.toBeNull();
  });
});
