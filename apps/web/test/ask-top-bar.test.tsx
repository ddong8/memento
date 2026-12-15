// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskTopBar } from "../src/components/ask/AskTopBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
});

describe("AskTopBar button placement", () => {
  it("renders history button next to new chat button and invokes onOpenHistory", async () => {
    const onOpenHistory = vi.fn();
    const onNewChat = vi.fn();

    root = createRoot(host);
    await act(async () => {
      root!.render(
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

    // Verify more menu dropdown does NOT duplicate the history button
    const moreMenuDropdown = host.querySelector(".animate-in");
    expect(moreMenuDropdown).toBeDefined();
    const dropdownText = moreMenuDropdown?.textContent ?? "";
    expect(dropdownText).not.toContain("历史对话");
  });

  it("uses @container askbar responsive tiers and Windows titlebar safe clearance so ThemeToggle never overlaps caption buttons", () => {
    const srcRoot = path.resolve(__dirname, "../src");
    const css = fs.readFileSync(path.join(srcRoot, "app/globals.css"), "utf-8");
    const topBarSrc = fs.readFileSync(path.join(srcRoot, "components/ask/AskTopBar.tsx"), "utf-8");
    const historySrc = fs.readFileSync(path.join(srcRoot, "components/ask/HistoryDrawer.tsx"), "utf-8");
    const sourcesSrc = fs.readFileSync(path.join(srcRoot, "components/ask/SourcesDrawer.tsx"), "utf-8");

    // 1) AskTopBar wraps its content in .ask-topbar-inner (@container askbar) instead of viewport xl:/2xl: rules
    //    so a 1280px Windows desktop window (1040px center pane - 148px titleBarOverlay = ~868px usable)
    //    collapses secondary actions and keeps ThemeToggle clear of Windows minimize "—".
    expect(topBarSrc).toContain("ask-topbar-inner");
    expect(topBarSrc).toContain("askbar-show-1160");
    expect(topBarSrc).toContain("askbar-only-lt-1160");
    expect(topBarSrc).not.toContain("hidden xl:flex");
    expect(topBarSrc).not.toContain("block xl:hidden");

    // 2) globals.css defines @container askbar tiers and enforces >=148px Windows caption-button right clearance
    expect(css).toContain("container-name: askbar;");
    expect(css).toContain("@container askbar (min-width: 860px)");
    expect(css).toContain("@container askbar (min-width: 1160px)");
    expect(css).toContain("max(calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 10px), 148px)");

    // 3) Fixed right-edge drawers also clear Windows' top-right caption buttons
    expect(css).toContain('html[data-client="desktop"][data-os="windows"] [data-window-controls-top]');
    expect(historySrc).toContain("data-window-controls-top");
    expect(sourcesSrc).toContain("data-window-controls-top");
  });
});
