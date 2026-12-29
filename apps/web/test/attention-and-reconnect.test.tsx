// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskEvent } from "@memento/core";

const {
  mockGetAttentionFeed,
  mockDismissAttentionItem,
  mockRestoreAttentionItem,
  mockShowToast,
} = vi.hoisted(() => ({
  mockGetAttentionFeed: vi.fn(),
  mockDismissAttentionItem: vi.fn(),
  mockRestoreAttentionItem: vi.fn(),
  mockShowToast: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api/attention", () => ({
  getAttentionFeed: mockGetAttentionFeed,
  dismissAttentionItem: mockDismissAttentionItem,
  restoreAttentionItem: mockRestoreAttentionItem,
  attentionApi: {
    getAttentionFeed: mockGetAttentionFeed,
    dismissAttentionItem: mockDismissAttentionItem,
    restoreAttentionItem: mockRestoreAttentionItem,
  },
}));

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: mockShowToast,
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/components/viewers/MarkdownViewer", () => ({
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

import TaskTimeline, {
  collapseTransientReconnectEvents,
  isTransientReconnectError,
} from "../src/components/TaskTimeline";
import AttentionPanel from "../src/components/todos/AttentionPanel";
import { PullRequestsPanel } from "../src/components/ask/PullRequestsPanel";
import { api } from "../src/lib/api-client";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import type { AttentionItem } from "../src/lib/api/attention";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("TaskTimeline transient reconnect folding & recovery UX", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
    vi.clearAllMocks();
  });

  it("identifies structured and legacy transient reconnect errors without misclassifying fatal errors", () => {
    expect(
      isTransientReconnectError({ kind: "error", message: "Reconnecting... 2/5" }),
    ).toBe(true);
    expect(
      isTransientReconnectError({
        kind: "error",
        message: "Codex 请求暂忙或超时，正在自动重试 (3/5)",
      }),
    ).toBe(true);
    expect(
      isTransientReconnectError({
        kind: "error",
        message: "Antigravity 接口暂时波动，正在重试",
      }),
    ).toBe(true);
    expect(
      isTransientReconnectError({
        kind: "error",
        message: "Antigravity 模型首字响应超时，准备重试",
      }),
    ).toBe(true);
    expect(
      isTransientReconnectError({
        kind: "error",
        message: "云端目录重试中",
      }),
    ).toBe(true);
    expect(
      isTransientReconnectError({
        kind: "error",
        message: "upstream 503",
        transient: true,
      } as TaskEvent),
    ).toBe(true);
    expect(
      isTransientReconnectError({
        kind: "error",
        message: "retry attempt",
        retry_group: "reconnect",
      } as TaskEvent),
    ).toBe(true);

    // Genuine fatal errors and non-error events must NOT be classified as transient reconnect
    expect(
      isTransientReconnectError({ kind: "error", message: "Permission denied: /etc/shadow" }),
    ).toBe(false);
    expect(
      isTransientReconnectError({ kind: "tool", id: "t1", name: "Read", detail: "a.ts", status: "done" }),
    ).toBe(false);
  });

  it("collapses 4 consecutive Codex reconnect errors into 1 amber row while running, then flips to 1 green recovered row when tool/usage arrives while keeping fatal errors red", () => {
    const burst: TaskEvent[] = [
      { kind: "error", message: "Reconnecting... 2/5" },
      { kind: "error", message: "Reconnecting... 3/5" },
      { kind: "error", message: "Reconnecting... 4/5" },
      { kind: "error", message: "Reconnecting... 5/5" },
    ];

    // 1) Actively retrying while running=true -> single gentle amber row
    const collapsedActive = collapseTransientReconnectEvents(burst, true);
    expect(collapsedActive).toHaveLength(1);
    expect(collapsedActive[0]).toMatchObject({
      kind: "reconnect_summary",
      count: 4,
      recovered: false,
      latestMessage: "Reconnecting... 5/5",
    });

    act(() => {
      root!.render(<TaskTimeline events={burst} running={true} taskId="task-retry" />);
    });

    const summaryNodes = host.querySelectorAll('[data-testid="reconnect-summary"]');
    expect(summaryNodes).toHaveLength(1);
    expect(summaryNodes[0]?.getAttribute("data-reconnect-state")).toBe("retrying");
    expect(summaryNodes[0]?.getAttribute("data-reconnect-count")).toBe("4");
    const retryingText = host.textContent || "";
    expect(retryingText).toContain("网络波动，正在自动重连（已重试 4 次）");
    expect(retryingText).toContain("Reconnecting... 5/5");
    // Must not render stacked red danger error icons for transient retries
    expect(host.innerHTML).not.toContain("var(--aurora-danger)");
    expect(host.innerHTML).toContain("var(--aurora-warn)");

    // 2) Subsequent tool event arrives -> automatically turns into 1 calm green recovered row
    const recoveredWithTool: TaskEvent[] = [
      ...burst,
      { kind: "tool", id: "tool_after", name: "Read", detail: "src/app.ts", status: "done" },
    ];

    act(() => {
      root!.render(<TaskTimeline events={recoveredWithTool} running={true} taskId="task-retry" />);
    });

    const recoveredNodes = host.querySelectorAll('[data-testid="reconnect-summary"]');
    expect(recoveredNodes).toHaveLength(1);
    expect(recoveredNodes[0]?.getAttribute("data-reconnect-state")).toBe("recovered");
    expect(host.textContent || "").toContain("网络短暂波动，已自动重连恢复（共重试 4 次）");
    expect(host.textContent || "").toContain("app.ts");
    expect(host.innerHTML).toContain("var(--aurora-success)");
    expect(host.innerHTML).not.toContain("var(--aurora-danger)");

    // 3) Subsequent usage event alone also marks recovery
    const recoveredWithUsage: TaskEvent[] = [
      ...burst,
      { kind: "usage", input_tokens: 1200, duration_ms: 4000 },
    ];
    const collapsedUsage = collapseTransientReconnectEvents(recoveredWithUsage, true);
    expect(collapsedUsage[0]).toMatchObject({
      kind: "reconnect_summary",
      count: 4,
      recovered: true,
    });

    // 4) Genuine fatal error after burst keeps red danger error untouched, and burst stays unrecovered
    const fatalAfterBurst: TaskEvent[] = [
      ...burst,
      { kind: "error", message: "API quota exceeded permanently" },
    ];
    act(() => {
      root!.render(<TaskTimeline events={fatalAfterBurst} running={false} taskId="task-fatal" />);
    });

    const unrecoveredNode = host.querySelector('[data-testid="reconnect-summary"]');
    expect(unrecoveredNode?.getAttribute("data-reconnect-state")).toBe("unrecovered");
    expect(host.textContent || "").toContain("API quota exceeded permanently");
    expect(host.innerHTML).toContain("var(--aurora-danger)");
  });

  it("renders reconnect summary in English without Chinese characters when locale is en-US", () => {
    const events: TaskEvent[] = [
      { kind: "error", message: "Reconnecting... 2/5" },
      { kind: "error", message: "Reconnecting... 3/5" },
      { kind: "tool", id: "t1", name: "Bash", detail: "npm test", status: "done" },
    ];
    act(() => {
      root!.render(
        <I18nContext.Provider value={{ locale: "en-US", t: locales["en-US"].translations, setLocale: () => {} }}>
          <TaskTimeline events={events} running={false} taskId="task-en-retry" />
        </I18nContext.Provider>,
      );
    });
    const text = host.textContent || "";
    expect(text).toContain("Brief network hiccup, reconnected automatically (2 retries)");
    expect(/[\u4e00-\u9fff]/.test(text)).toBe(false);
  });
});

describe("AttentionPanel unified inbox center", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  const sampleItems: AttentionItem[] = [
    {
      key: "waiting:conv-1",
      kind: "waiting_input",
      severity: "urgent",
      title: "请确认是否执行数据库迁移",
      summary: "智能体在 **Mac-Studio** 等待你确认 `migrate.ts` 变更。",
      href: "/ask?conv=conv-1",
      device_name: "Mac-Studio.local",
      conversation_id: "conv-1",
      occurred_at: new Date(Date.now() - 3 * 60_000).toISOString(),
    },
    {
      key: "interrupted:task-2",
      kind: "interrupted_task",
      severity: "warn",
      title: "部署脚本异常中断",
      summary: "退出码 137，点击回到原对话查看现场并继续。",
      href: "/ask?conv=conv-2",
      device_name: "Linux-Build",
      conversation_id: "conv-2",
      occurred_at: new Date(Date.now() - 25 * 60_000).toISOString(),
    },
    {
      key: "pr:watch-42",
      kind: "pr_attention",
      severity: "info",
      title: "PR #42 CI 检查失败",
      summary: "web-ci 在 attention-and-reconnect.test.tsx 失败，需介入处理。",
      href: "/ask?conv=conv-42",
      device_name: "MacBook-Pro",
      pr_number: 42,
      occurred_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    },
  ];

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    mockGetAttentionFeed.mockResolvedValue({ items: sampleItems, total: sampleItems.length });
    mockDismissAttentionItem.mockResolvedValue({ ok: true });
    mockRestoreAttentionItem.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
    vi.clearAllMocks();
  });

  it("renders waiting_input / interrupted_task / pr_attention items, filters by category, links to /ask?conv=..., and removes an item cleanly on clicking 已处理", async () => {
    await act(async () => {
      root!.render(<AttentionPanel />);
    });

    // Header & badge count
    expect(host.textContent).toContain("等我处理");
    expect(host.querySelector('[data-testid="attention-count-badge"]')?.textContent?.trim()).toBe("3");

    // All 3 categories rendered
    const renderedItems = host.querySelectorAll('[data-testid="attention-item"]');
    expect(renderedItems).toHaveLength(3);
    expect(host.textContent).toContain("请确认是否执行数据库迁移");
    expect(host.textContent).toContain("部署脚本异常中断");
    expect(host.textContent).toContain("PR #42 CI 检查失败");

    // No raw markdown asterisks leaked into summary
    expect(host.textContent).not.toContain("**Mac-Studio**");
    expect(host.textContent).toContain("Mac-Studio");

    // Links straight to /ask?conv=...
    const hrefs = Array.from(host.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/ask?conv=conv-1");
    expect(hrefs).toContain("/ask?conv=conv-2");
    expect(hrefs).toContain("/ask?conv=conv-42");

    // Category filter chips appear because >1 category exists
    const filterBar = host.querySelector('[data-testid="attention-filter-chips"]');
    expect(filterBar).not.toBeNull();
    const prTab = Array.from(filterBar!.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes("PR 动态"),
    ) as HTMLButtonElement | undefined;
    expect(prTab).toBeDefined();

    await act(async () => {
      prTab!.click();
    });
    expect(host.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(1);
    expect(host.textContent).toContain("PR #42 CI 检查失败");
    expect(host.textContent).not.toContain("部署脚本异常中断");

    // Switch back to 全部
    const allTab = Array.from(filterBar!.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes("全部"),
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      allTab!.click();
    });
    expect(host.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(3);

    // Click 已处理 on the first item -> calls dismissAttentionItem and removes item immediately
    const firstCard = host.querySelector('[data-attention-key="waiting:conv-1"]')!;
    const doneBtn = Array.from(firstCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("已处理"),
    ) as HTMLButtonElement;
    expect(doneBtn).toBeDefined();

    await act(async () => {
      doneBtn.click();
    });

    expect(mockDismissAttentionItem).toHaveBeenCalledWith("waiting:conv-1");
    expect(host.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(2);
    expect(host.querySelector('[data-attention-key="waiting:conv-1"]')).toBeNull();
    expect(host.querySelector('[data-testid="attention-count-badge"]')?.textContent?.trim()).toBe("2");

    // Click Undo -> calls restoreAttentionItem and brings the item back
    const undoBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("撤销")) as HTMLButtonElement;
    expect(undoBtn).toBeDefined();
    await act(async () => {
      undoBtn.click();
    });
    expect(mockRestoreAttentionItem).toHaveBeenCalledWith("waiting:conv-1");
    expect(host.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(3);
  });

  it("shows clean empty state when 0 items need attention and rolls back on dismiss failure", async () => {
    mockGetAttentionFeed.mockResolvedValueOnce({ items: [], total: 0 });
    await act(async () => {
      root!.render(<AttentionPanel />);
    });
    expect(host.querySelector('[data-testid="attention-empty"]')?.textContent).toContain(
      "暂无待你处理的事项，一切运行平稳",
    );

    // Re-mount with 1 item and simulate dismiss failure -> must roll back
    mockGetAttentionFeed.mockResolvedValueOnce({ items: [sampleItems[0]!], total: 1 });
    mockDismissAttentionItem.mockRejectedValueOnce(new Error("network down"));

    act(() => {
      root!.unmount();
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<AttentionPanel />);
    });
    expect(host.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(1);

    const doneBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("已处理"),
    ) as HTMLButtonElement;
    await act(async () => {
      doneBtn.click();
    });
    // Rolled back cleanly
    expect(host.querySelectorAll('[data-testid="attention-item"]')).toHaveLength(1);
    expect(host.textContent).toContain("请确认是否执行数据库迁移");
  });
});

describe("PullRequestsPanel conversation linking & active watch controls", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    window.history.replaceState({}, "", "/ask?conv=conv-from-url");
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("links conversation_id from URL query when watching CI and allows stopping an active watch", async () => {
    vi.spyOn(api, "listPullRequests").mockResolvedValue({
      prs: [
        {
          number: 77,
          title: "统一等我处理中心",
          author: "ddong8",
          headRefName: "feat/attention",
          baseRefName: "main",
          isDraft: false,
          updatedAt: "",
          url: "https://github.com/org/repo/pull/77",
          checks: { state: "pending", passed: 1, failed: 0, pending: 1, total: 2 },
        },
      ],
    });
    vi.spyOn(api, "getPullRequest").mockResolvedValue({
      number: 77,
      title: "统一等我处理中心",
      author: "ddong8",
      headRefName: "feat/attention",
      baseRefName: "main",
      isDraft: false,
      updatedAt: "",
      url: "https://github.com/org/repo/pull/77",
      checks: { state: "pending", passed: 1, failed: 0, pending: 1, total: 2 },
      body: "新增等我处理面板",
      state: "OPEN",
      check_runs: [{ name: "ci / test", status: "IN_PROGRESS", conclusion: "", url: "" }],
      diff: "",
      diff_truncated: false,
    });
    vi.spyOn(api, "listPullRequestWatches").mockResolvedValue({ watches: [] });
    const watchSpy = vi.spyOn(api, "watchPullRequestChecks").mockResolvedValue({
      ok: true,
      watching: true,
      watch_id: "watch-77",
      status: "watching",
    });
    const stopSpy = vi.spyOn(api, "stopPullRequestWatch").mockResolvedValue({ ok: true });

    await act(async () => {
      root!.render(<PullRequestsPanel deviceId="mac-1" cwd="/repo" isZh={true} />);
    });

    const prBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("#77"))!;
    await act(async () => {
      prBtn.click();
    });

    const watchBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("盯 CI"))!;
    await act(async () => {
      watchBtn.click();
    });

    expect(watchSpy).toHaveBeenCalledWith({
      device_id: "mac-1",
      cwd: "/repo",
      number: 77,
      conversation_id: "conv-from-url",
    });

    // Active watch indicator and stop button now appear
    expect(host.querySelector('[data-testid="pr-active-watch"]')?.textContent).toContain("监听中");
    const stopBtn = host.querySelector('[data-testid="pr-stop-watch"]') as HTMLButtonElement;
    expect(stopBtn).not.toBeNull();

    await act(async () => {
      stopBtn.click();
    });

    expect(stopSpy).toHaveBeenCalledWith("watch-77");
    expect(host.querySelector('[data-testid="pr-active-watch"]')).toBeNull();
  });
});
