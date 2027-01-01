// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskTopBar } from "../src/components/ask/AskTopBar";
import { HistoryDrawer } from "../src/components/ask/HistoryDrawer";
import { SourcesDrawer } from "../src/components/ask/SourcesDrawer";
import { I18nProvider } from "../src/lib/i18n";
import zh from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } })),
  );
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

describe("AskTopBar button placement", () => {
  it("renders history button next to new chat button and invokes onOpenHistory", async () => {
    const onOpenHistory = vi.fn();
    const onNewChat = vi.fn();

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AskTopBar
            conversationCount={12}
            turnCount={2}
            activeConversationId="conv-123"
            title="在吗"
            agent={{ id: "antigravity", name: "Antigravity", brandId: "antigravity" }}
            agentColor="#3186FF"
            executionMode="antigravity"
            selectedDevice="DESKTOP-KR9IPP4"
            quotasData={null}
            selecting={false}
            onOpenHistory={onOpenHistory}
            onOpenQuota={vi.fn()}
            onNewChat={onNewChat}
            onToggleSelectTurns={vi.fn()}
            onExportMarkdown={vi.fn()}
            onShare={vi.fn()}
          />
        </I18nProvider>
      );
    });

    // Check history button is present with count 12
    const buttons = Array.from(host.querySelectorAll("button"));
    const historyBtn = buttons.find((b) => b.getAttribute("aria-label")?.includes("历史对话"));
    expect(historyBtn).toBeDefined();
    expect(historyBtn?.textContent).toContain("12");

    // Check new chat button is present
    const newChatBtn = buttons.find((b) => b.getAttribute("aria-label")?.includes("新建") || b.getAttribute("aria-label")?.includes("New"));
    expect(newChatBtn).toBeDefined();

    // Verify historyBtn is placed next to newChatBtn (same parent container)
    expect(historyBtn?.parentElement).toBe(newChatBtn?.parentElement);

    // Click history button
    await act(async () => {
      historyBtn?.click();
    });
    expect(onOpenHistory).toHaveBeenCalledTimes(1);

    // Open more menu
    const moreBtn = buttons.find((b) => b.getAttribute("aria-label")?.includes("更多"));
    expect(moreBtn).toBeDefined();
    await act(async () => {
      moreBtn?.click();
    });

    // Verify more menu dropdown does NOT duplicate the history or quota buttons, marks itself open for ActiveRunsMonitor coordination, and localizes theme name
    const moreMenuDropdown = host.querySelector('[role="menu"]');
    expect(moreMenuDropdown).toBeDefined();
    expect(moreMenuDropdown?.className).toContain("memento-pop-in");
    expect(moreMenuDropdown?.getAttribute("data-ask-more-menu-open")).toBe("true");
    const dropdownText = moreMenuDropdown?.textContent ?? "";
    expect(dropdownText).not.toContain("历史对话");
    expect(dropdownText).not.toContain("AI 额度");
    expect(dropdownText).toContain("浅色");
    expect(dropdownText).not.toMatch(/\bLight\b|\bDark\b/);

    // Verify AI quota trigger is ALWAYS directly visible in the top bar (never hidden behind askbar-show-520 on mobile)
    // and never falsely reports "未启动" while quotasData is still null.
    const quotaWrap = host.querySelector('[data-ask-quota-trigger-wrap="true"]');
    expect(quotaWrap).not.toBeNull();
    expect(quotaWrap?.className).not.toContain("askbar-show-520");
    expect(quotaWrap?.textContent).not.toContain("未启动");
  });

  it("uses @container askbar responsive tiers and Windows titlebar safe clearance so ThemeToggle never overlaps caption buttons", async () => {
    root = createRoot(host);

    // 1) Render AskTopBar -> wraps content in .ask-topbar-inner (@container askbar) with container tiers instead of xl: viewport breakpoints
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AskTopBar
            conversationCount={5}
            turnCount={2}
            activeConversationId="conv-win-1"
            title="架构审阅"
            agent={{ id: "claude_code", name: "Claude Code", brandId: "claude_code" }}
            agentColor="#D97757"
            executionMode="claude"
            selectedDevice="DESKTOP-WIN"
            quotasData={null}
            selecting={false}
            canReviewGit={true}
            onOpenHistory={vi.fn()}
            onOpenQuota={vi.fn()}
            onOpenGitDiff={vi.fn()}
            onOpenHandoff={vi.fn()}
            onNewChat={vi.fn()}
            onToggleSelectTurns={vi.fn()}
            onExportMarkdown={vi.fn()}
            onShare={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelector(".ask-topbar-inner")).not.toBeNull();
    expect(host.querySelector(".askbar-show-520")).not.toBeNull();
    expect(host.querySelector(".askbar-show-680")).not.toBeNull();
    expect(host.querySelector(".askbar-show-860")).not.toBeNull();
    expect(host.querySelector(".askbar-show-1020")).not.toBeNull();
    expect(host.innerHTML).not.toContain("hidden xl:flex");
    expect(host.innerHTML).not.toContain("block xl:hidden");

    // Secondary actions (handoff, multi-select, export, share) live cleanly in the More menu
    const moreBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.includes("更多"),
    );
    expect(moreBtn).toBeDefined();
    await act(async () => {
      moreBtn?.click();
    });
    const dropdownText = host.querySelector('[role="menu"]')?.textContent ?? "";
    expect(dropdownText).toContain("移交");
    expect(dropdownText).toContain("导出");
    expect(dropdownText).toContain("分享");

    // 2) Render HistoryDrawer & SourcesDrawer -> both mark top header with data-window-controls-top for Windows caption clearance
    await act(async () => {
      root!.render(
        <>
          <HistoryDrawer
            open={true}
            onClose={vi.fn()}
            conversations={[]}
            activeConversationId={null}
            selectedDevice="auto"
            devices={[]}
            projects={[]}
            onSelectConversation={vi.fn()}
            onStartNewChat={vi.fn()}
            onDeleteConversation={vi.fn()}
            onRenameConversation={vi.fn()}
            onTogglePinConversation={vi.fn()}
            onOpenSingleShare={vi.fn()}
            onOpenBatchShare={vi.fn()}
            onPrefetchTurns={vi.fn()}
            onFilterDeviceChange={vi.fn()}
            onRefreshConversations={vi.fn()}
            isZh={true}
            t={zh as never}
          />
          <SourcesDrawer sources={[]} onClose={vi.fn()} />
        </>,
      );
    });

    const clearedDrawers = document.body.querySelectorAll("[data-window-controls-top]");
    expect(clearedDrawers.length).toBeGreaterThanOrEqual(2);

    // 3) globals.css defines @container askbar tiers and enforces >=148px Windows caption-button right clearance
    const css = fs.readFileSync(path.resolve(__dirname, "../src/app/globals.css"), "utf-8");
    expect(css).toContain("container-name: askbar;");
    expect(css).toContain("@container askbar (min-width: 860px)");
    expect(css).toContain("@container askbar (min-width: 1020px)");
    expect(css).toContain("max(calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 10px), 148px)");
    expect(css).toContain('html[data-client="desktop"][data-os="windows"] [data-window-controls-top]');
  });

  it("exposes an always-visible Remote Desktop button & quick-connect popover in the workspace top bar", async () => {
    const navigated: string[] = [];
    (window as unknown as { __memento_navigate?: (href: string) => void }).__memento_navigate = (href) => {
      navigated.push(href);
    };

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AskTopBar
            conversationCount={3}
            turnCount={1}
            activeConversationId="conv-rd"
            title="远程操控"
            agent={{ id: "claude_code", name: "Claude Code", brandId: "claude_code" }}
            agentColor="#D97757"
            executionMode="claude"
            selectedDevice="mac-mini"
            quotasData={null}
            selecting={false}
            onOpenHistory={vi.fn()}
            onOpenQuota={vi.fn()}
            onNewChat={vi.fn()}
            onToggleSelectTurns={vi.fn()}
            onExportMarkdown={vi.fn()}
            onShare={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    // Always directly visible in top bar (never hidden behind askbar-show-520 on phones)
    const rdWrap = host.querySelector('[data-ask-remote-desktop-wrap="true"]');
    expect(rdWrap).not.toBeNull();
    expect(rdWrap?.className).not.toContain("askbar-show-520");

    const rdBtn = host.querySelector('[data-testid="ask-remote-desktop-btn"]') as HTMLButtonElement | null;
    expect(rdBtn).not.toBeNull();
    expect(rdBtn?.textContent).toContain("远程桌面");

    await act(async () => {
      rdBtn?.click();
    });
    // Popover portals to document.body (lazy-loaded via AskTopBarRemoteMenu) with viewport-safe clamping so narrow phones NEVER clip the left edge
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="ask-remote-desktop-popover"]')).not.toBeNull();
    });
    const popover = document.body.querySelector('[data-testid="ask-remote-desktop-popover"]') as HTMLElement | null;
    expect(popover).not.toBeNull();
    expect(popover?.className).toContain("fixed");
    expect(popover?.className).toContain("z-[80]");
    const leftPx = Number.parseFloat(popover?.style.left || "0");
    expect(leftPx).toBeGreaterThanOrEqual(12);

    const manageAllBtn = document.body.querySelector('[data-testid="ask-rd-manage-all"]') as HTMLButtonElement | null;
    expect(manageAllBtn).not.toBeNull();
    await act(async () => {
      manageAllBtn?.click();
    });
    expect(navigated).toEqual(["/devices"]);

    delete (window as unknown as { __memento_navigate?: (href: string) => void }).__memento_navigate;
  });
});
