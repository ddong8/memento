// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeTaskEvent, type TaskEvent } from "@memento/core";

const { listGitReposMock, getGitDiffMock, suggestGitMessageMock, getAgentCapabilitiesMock } = vi.hoisted(() => ({
  listGitReposMock: vi.fn(),
  getGitDiffMock: vi.fn(),
  suggestGitMessageMock: vi.fn(),
  getAgentCapabilitiesMock: vi.fn(),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listGitRepos: (...args: unknown[]) => listGitReposMock(...args),
      getGitDiff: (...args: unknown[]) => getGitDiffMock(...args),
      suggestGitMessage: (...args: unknown[]) => suggestGitMessageMock(...args),
      getAgentCapabilities: (...args: unknown[]) => getAgentCapabilitiesMock(...args),
      getGitWorktreeStatus: vi.fn(async () => null),
    },
  };
});

vi.mock("@/lib/native-notify", () => ({ showInAppToast: vi.fn(), triggerHapticFeedback: vi.fn() }));
vi.mock("@/components/ask/WorkspaceFilesPanel", () => ({ WorkspaceFilesPanel: () => null }));
vi.mock("@/components/ask/PreviewPanel", () => ({ PreviewPanel: () => null }));
vi.mock("@/components/ask/PullRequestsPanel", () => ({ PullRequestsPanel: () => null }));
vi.mock("@/components/ask/TerminalPanel", () => ({ TerminalPanel: () => React.createElement("div", { "data-testid": "term" }) }));

import { gitApi } from "@/lib/api-client";
import { formatApiError, formatInlineReviewPrompt, handoffModeLabel } from "@/lib/ask/git-review";
import { GitDiffDrawer } from "@/components/ask/GitDiffDrawer";
import { HandoffModal } from "@/components/ask/HandoffModal";
import { ShortcutsDialog } from "@/components/ask/ShortcutsDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  listGitReposMock.mockReset().mockResolvedValue({ repos: ["/repo"] });
  getGitDiffMock.mockReset().mockResolvedValue({
    branch: "main",
    repo_root: "/repo",
    files: [
      { path: "src/a.ts", status: "M", additions: 5, deletions: 1, hunks: [] },
      { path: "src/b.ts", status: "A", additions: 12, deletions: 0, hunks: [] },
    ],
    commits: [],
  });
  suggestGitMessageMock.mockReset().mockResolvedValue({
    message: "feat(web): 优化代码审阅抽屉",
    pr_title: "feat(web): 优化代码审阅抽屉",
    pr_body: "## 改动说明\n- 支持多仓库切换",
  });
  getAgentCapabilitiesMock.mockReset().mockResolvedValue(null);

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
  vi.restoreAllMocks();
});

describe("git-review & cross-agent handoff helpers", () => {
  it("formats anchored inline diff comments with 1), 2) numbering and exact file:line locations", () => {
    const prompt = formatInlineReviewPrompt(
      [
        {
          id: "c1",
          path: "server/server/api/git_review.py",
          line: 48,
          side: "new",
          lineText: "if machine is None:",
          comment: "缺失设备时请返回更具体的错误提示",
        },
        {
          id: "c2",
          path: "apps/web/src/components/ask/GitDiffDrawer.tsx",
          line: 120,
          side: "old",
          lineText: "const oldVal = 1;",
          comment: "这段旧逻辑不要删，保留兼容",
        },
      ],
      { branch: "main", isZh: true },
    );

    expect(prompt).toContain("2 条逐行代码审阅意见");
    expect(prompt).toContain("分支 main 当前工作区");
    expect(prompt).toContain("1) server/server/api/git_review.py:48（行）");
    expect(prompt).toContain("2) apps/web/src/components/ask/GitDiffDrawer.tsx:120（旧行）");
    expect(prompt).toContain("缺失设备时请返回更具体的错误提示");
    expect(prompt).toContain("这段旧逻辑不要删，保留兼容");
  });

  it("returns empty string when no valid comments exist", () => {
    expect(formatInlineReviewPrompt([])).toBe("");
    expect(
      formatInlineReviewPrompt([
        { id: "x", path: "a.ts", line: 1, side: "new", lineText: "", comment: "   " },
      ]),
    ).toBe("");
  });

  it("merges checkpoint TaskEvents idempotently by checkpoint id", () => {
    const first: TaskEvent = {
      kind: "checkpoint",
      id: "cp-1",
      status: "created",
      branch: "main",
      before_ref: "refs/memento/checkpoints/cp-1/before",
      after_ref: "refs/memento/checkpoints/cp-1/after",
      files_changed: 2,
      insertions: 10,
      deletions: 3,
    };
    let list = mergeTaskEvent([], first);
    list = mergeTaskEvent(list, { ...first, files_changed: 3 });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "checkpoint", id: "cp-1", files_changed: 3 });
  });

  it("resolves human-readable labels for all handoff agent modes", () => {
    expect(handoffModeLabel("claude", true)).toBe("Claude Code");
    expect(handoffModeLabel("codex", true)).toBe("Codex");
    expect(handoffModeLabel("antigravity", true)).toBe("Antigravity");
    expect(handoffModeLabel("workbuddy", true)).toBe("WorkBuddy");
    expect(handoffModeLabel("ai", true)).toBe("AI 编排");
  });

  it("unwraps FastAPI JSON detail strings cleanly instead of showing raw JSON", () => {
    expect(formatApiError(new Error('API 504: {"detail":"设备 35 秒没有回应"}'))).toBe("设备 35 秒没有回应");
    expect(formatApiError(new Error('API 409: {"detail":"请升级客户端"}'))).toBe("请升级客户端");
    expect(formatApiError(new Error("普通网络异常"))).toBe("普通网络异常");
  });

  it("GitDiffDrawer and HandoffModal portal above Sidebar (escaping .memento-main-pane z-0) and clear mobile TabBar/safe areas/Windows controls", async () => {
    const diffProps = {
      open: true,
      onClose: vi.fn(),
      deviceId: "dev-1",
      deviceName: "Mac",
      cwd: "/repo",
      onSendReviewComments: vi.fn(),
      isZh: true,
    };
    const handoffProps = {
      open: true,
      onClose: vi.fn(),
      conversationId: "conv-1",
      conversationTitle: "审阅任务",
      currentMode: "claude",
      currentDeviceId: "dev-1",
      cwd: "/repo",
      devices: [],
      onHandoffCreated: vi.fn(),
      isZh: true,
    };

    // 1) Verify SSR inline CSS safe-area & tabbar-inset rules (preserved verbatim by renderToStaticMarkup)
    const savedDocument = globalThis.document;
    vi.stubGlobal("document", undefined);
    let diffSsr = "";
    let handoffSsr = "";
    try {
      diffSsr = renderToStaticMarkup(React.createElement(GitDiffDrawer, diffProps));
      handoffSsr = renderToStaticMarkup(React.createElement(HandoffModal, handoffProps));
    } finally {
      vi.stubGlobal("document", savedDocument);
    }
    expect(diffSsr).toContain("data-window-controls");
    expect(diffSsr).toContain("safe-area-inset-top");
    expect(diffSsr).toContain("overscroll-x-contain");
    expect(handoffSsr).toContain("--memento-tabbar-inset");
    expect(handoffSsr).toContain("safe-area-inset-bottom");

    // 2) Verify runtime portals directly into document.body with high z-index escaping .memento-main-pane z-0
    await act(async () => {
      root.render(React.createElement(GitDiffDrawer, diffProps));
    });
    const diffDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(diffDialog).not.toBeNull();
    expect(diffDialog!.parentElement).toBe(document.body);
    expect(diffDialog!.className).toContain("z-[90]");
    expect(diffDialog!.querySelector("[data-window-controls]")).not.toBeNull();

    await act(async () => {
      root.render(React.createElement(HandoffModal, handoffProps));
    });
    const handoffDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(handoffDialog).not.toBeNull();
    expect(handoffDialog!.parentElement).toBe(document.body);
    expect(handoffDialog!.className).toContain("z-[90]");

    await act(async () => {
      root.render(React.createElement(ShortcutsDialog, { open: true, onClose: vi.fn(), isZh: true }));
    });
    const shortcutsDialog = document.body.querySelector<HTMLElement>('[data-testid="shortcuts-dialog"]');
    expect(shortcutsDialog).not.toBeNull();
    expect(shortcutsDialog!.parentElement).toBe(document.body);
    expect(shortcutsDialog!.className).toContain("z-[95]");
  });
});

describe("AI-written commit message", () => {
  it("the commit tab asks the user's model for the message and PR text of the ticked files", async () => {
    // 1) Verify real gitApi.suggestGitMessage posts to /api/git/suggest-message
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ message: "feat: hi", pr_title: "title", pr_body: "body" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    localStorage.setItem("dr_token", "tok");
    await gitApi.suggestGitMessage({ device_id: "dev-1", cwd: "/repo", files: ["src/a.ts"] });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/api/git/suggest-message"),
      expect.objectContaining({ method: "POST" }),
    );

    // 2) Render GitDiffDrawer (closed -> open on deliver tab), click AI suggest, verify ticked files & PR body update
    const baseProps = {
      onClose: vi.fn(),
      deviceId: "dev-1",
      deviceName: "Mac",
      cwd: "/repo",
      onSendReviewComments: vi.fn(),
      isZh: true,
    };
    await act(async () => {
      root.render(React.createElement(GitDiffDrawer, { ...baseProps, open: false }));
    });
    await act(async () => {
      root.render(React.createElement(GitDiffDrawer, { ...baseProps, open: true, initialScope: { tab: "deliver" } }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const suggestBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="git-suggest-message"]');
    expect(suggestBtn).not.toBeNull();

    await act(async () => {
      suggestBtn!.click();
      await Promise.resolve();
    });

    expect(suggestGitMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        device_id: "dev-1",
        cwd: "/repo",
        files: ["src/a.ts", "src/b.ts"],
      }),
    );
    const textareas = Array.from(document.body.querySelectorAll("textarea"));
    expect(textareas.some((ta) => ta.value === "feat(web): 优化代码审阅抽屉")).toBe(true);
  });
});

describe("projects with several repositories", () => {
  it("the code drawer offers a repository picker and works on the one picked", async () => {
    listGitReposMock.mockResolvedValue({ repos: ["/workspace/repo-a", "/workspace/repo-b"] });

    await act(async () => {
      root.render(
        React.createElement(GitDiffDrawer, {
          open: true,
          onClose: vi.fn(),
          deviceId: "dev-1",
          deviceName: "Mac",
          cwd: "/workspace",
          onSendReviewComments: vi.fn(),
          isZh: true,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listGitReposMock).toHaveBeenCalledWith({ device_id: "dev-1", cwd: "/workspace" });
    const picker = document.body.querySelector<HTMLElement>('[data-testid="git-repo-picker"]');
    expect(picker).not.toBeNull();

    // Open CustomSelect dropdown and switch to repo-b
    const trigger = picker!.querySelector("button");
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    const repoBOption = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((opt) =>
      opt.textContent?.includes("repo-b"),
    );
    expect(repoBOption).toBeDefined();

    getGitDiffMock.mockClear();
    await act(async () => {
      repoBOption!.click();
      await Promise.resolve();
    });

    expect(getGitDiffMock).toHaveBeenCalledWith(expect.objectContaining({ device_id: "dev-1", cwd: "/workspace/repo-b" }));
  });
});
