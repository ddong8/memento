// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { terminalMountSpy } = vi.hoisted(() => ({
  terminalMountSpy: vi.fn(),
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@/components/ask/TerminalPanel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/ask/TerminalPanel")>();
  return {
    ...actual,
    TerminalPanel: (props: { deviceId: string; cwd: string }) => {
      terminalMountSpy(props);
      return React.createElement("div", { "data-testid": "mounted-terminal-panel" }, `${props.deviceId}:${props.cwd}`);
    },
  };
});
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

import { INPUT_BATCH_MS, parseSseFrames, terminalStorageKey } from "../src/components/ask/TerminalPanel";
import { GitDiffDrawer } from "../src/components/ask/GitDiffDrawer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("terminal panel", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    terminalMountSpy.mockClear();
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

  it("reads output frames out of the SSE stream, keeping a half frame for the next read", () => {
    const { events, rest } = parseSseFrames('data: {"type":"ready"}\n\n: keepalive\n\ndata: {"type":"output","data":"ls\\r\\n"}\n\ndata: {"type":"out');
    expect(events).toEqual([{ type: "ready" }, { type: "output", data: "ls\r\n" }]);
    expect(rest).toBe('data: {"type":"out');
  });

  it("batches keystrokes briefly and remembers one terminal per device and folder", () => {
    expect(INPUT_BATCH_MS).toBeLessThanOrEqual(16);
    expect(terminalStorageKey("mini", "/repo")).not.toBe(terminalStorageKey("mini", "/other"));
  });

  it("sits in the code drawer as its own tab, loaded only when opened", async () => {
    await act(async () => {
      root.render(
        React.createElement(GitDiffDrawer, {
          open: true,
          onClose: vi.fn(),
          deviceId: "mini",
          deviceName: "Mac mini",
          cwd: "/repo",
          onSendReviewComments: vi.fn(),
          isZh: true,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const termTab = document.body.querySelector<HTMLButtonElement>('[data-testid="git-tab-terminal"]');
    expect(termTab).not.toBeNull();
    // On default diff tab, TerminalPanel is NOT mounted yet
    expect(terminalMountSpy).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="mounted-terminal-panel"]')).toBeNull();

    // Switching to the terminal tab lazily loads and mounts TerminalPanel
    await act(async () => {
      termTab!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(terminalMountSpy).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "mini", cwd: "/repo" }));
    expect(document.body.querySelector('[data-testid="mounted-terminal-panel"]')).not.toBeNull();
  });
});
