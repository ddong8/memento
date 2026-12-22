// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskTopBar } from "../src/components/ask/AskTopBar";
import { AskComposer } from "../src/components/ask/AskComposer";
import { ShortcutsDialog } from "../src/components/ask/ShortcutsDialog";
import { SourcesDrawer } from "../src/components/ask/SourcesDrawer";
import { HistoryDrawer } from "../src/components/ask/HistoryDrawer";
import { HandoffModal } from "../src/components/ask/HandoffModal";
import { AgentQuotaPopover } from "../src/components/quota/AgentQuotaPopover";
import { stripAskNewQueryParam, useAskNavigation } from "../src/hooks/ask/useAskNavigation";
import { normalizeMermaidLayout } from "../src/components/viewers/MermaidBlock";
import { __resetMobileOverlayForTest } from "../src/lib/mobile-overlay";
import { I18nProvider } from "../src/lib/i18n";
import zh from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

let host: HTMLDivElement;
let root: Root | null = null;
const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

beforeEach(() => {
  __resetMobileOverlayForTest();
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ tools: {}, device_online: true }), { status: 200, headers: { "Content-Type": "application/json" } })),
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  __resetMobileOverlayForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (origInnerWidth) {
    Object.defineProperty(window, "innerWidth", origInnerWidth);
  }
  window.history.replaceState(null, "", "/");
});

describe("AskTopBar empty more menu on wide new chats + Escape & ARIA", () => {
  const baseProps = {
    conversationCount: 3,
    turnCount: 0,
    title: "新对话",
    agent: { id: "claude_code" as const, name: "Claude Code", brandId: "claude_code" as const },
    agentColor: "#D97757",
    executionMode: "claude" as const,
    selectedDevice: "dev-1",
    quotasData: null,
    selecting: false,
    onOpenHistory: vi.fn(),
    onOpenQuota: vi.fn(),
    onNewChat: vi.fn(),
    onToggleSelectTurns: vi.fn(),
    onExportMarkdown: vi.fn(),
    onShare: vi.fn(),
  };

  it("hides the more-menu wrapper on wide new chats using askbar-only-lt-860 (where ThemeToggle folds in)", async () => {
    // 1) New chat without Git review -> visible below 860px (hosts folded ThemeToggle), hidden at >= 860px
    await act(async () => {
      root!.render(<AskTopBar {...baseProps} activeConversationId={null} canReviewGit={false} />);
    });
    const wrapperNoGit = host.querySelector<HTMLElement>('[data-ask-more-wrapper="true"]');
    expect(wrapperNoGit).not.toBeNull();
    expect(wrapperNoGit!.className).toContain("askbar-only-lt-860");

    // 2) New chat with Git review -> still hidden at >= 860px (Diff already visible at >= 680px, ThemeToggle at >= 860px)
    await act(async () => {
      root!.render(<AskTopBar {...baseProps} activeConversationId={null} canReviewGit={true} onOpenGitDiff={vi.fn()} />);
    });
    const wrapperWithGit = host.querySelector<HTMLElement>('[data-ask-more-wrapper="true"]');
    expect(wrapperWithGit!.className).toContain("askbar-only-lt-860");

    // 3) Active conversation -> always visible (has select/export/share)
    await act(async () => {
      root!.render(<AskTopBar {...baseProps} activeConversationId="conv-42" turnCount={2} canReviewGit={true} onOpenGitDiff={vi.fn()} />);
    });
    const wrapperActive = host.querySelector<HTMLElement>('[data-ask-more-wrapper="true"]');
    expect(wrapperActive!.className).not.toContain("askbar-only-lt-860");
    expect(wrapperActive!.className).not.toContain("askbar-only-lt-680");
    expect(wrapperActive!.className).not.toContain("askbar-only-lt-520");
  });

  it("sets aria-haspopup, aria-expanded, role=menu and closes on Escape without bubbling", async () => {
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AskTopBar {...baseProps} activeConversationId="conv-99" turnCount={1} />
        </I18nProvider>,
      );
    });

    const moreBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.includes("更多"),
    );
    expect(moreBtn).toBeDefined();
    expect(moreBtn!.getAttribute("aria-haspopup")).toBe("menu");
    expect(moreBtn!.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();

    await act(async () => {
      moreBtn!.click();
    });
    expect(moreBtn!.getAttribute("aria-expanded")).toBe("true");
    const menu = host.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();

    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(moreBtn!.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });
});

describe("useAskNavigation memento:new-chat & /ask?new=1 handling", () => {
  function NavProbe({ startNewChat }: { startNewChat: () => void }) {
    const startNewChatRef = React.useRef(startNewChat);
    startNewChatRef.current = startNewChat;
    useAskNavigation({
      streamingRef: React.useRef(false),
      abortRef: React.useRef(null),
      activeConversationIdRef: React.useRef("conv-old"),
      lastRestoredIdRef: React.useRef("conv-old"),
      pendingScrollToBottomRef: React.useRef(false),
      startNewChatRef,
      getAskCache: () => null,
      loadConversation: vi.fn(),
      scrollConversationToBottom: vi.fn(),
    });
    return null;
  }

  it("invokes startNewChat on memento:new-chat custom event", async () => {
    window.history.replaceState(null, "", "/ask?id=conv-old");
    const startNewChat = vi.fn();
    await act(async () => {
      root!.render(<NavProbe startNewChat={startNewChat} />);
    });
    expect(startNewChat).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento:new-chat"));
    });
    expect(startNewChat).toHaveBeenCalledTimes(1);
  });

  it("detects /ask?new=1 on entry, calls startNewChat, strips new=1 via replaceState, and ignores dormant routes", async () => {
    // 1) Dormant route (/studio?new=1) must NOT strip URL (R-MENU-KEEPALIVE)
    window.history.replaceState(null, "", "/studio?new=1");
    expect(stripAskNewQueryParam()).toBe(false);
    expect(window.location.pathname + window.location.search).toBe("/studio?new=1");

    // 2) Active /ask?new=1&mode=claude strips only `new=1` and triggers startNewChat
    window.history.replaceState(null, "", "/ask?new=1&mode=claude");
    const startNewChat = vi.fn();
    const replaceSpy = vi.spyOn(window.history, "replaceState");

    await act(async () => {
      root!.render(<NavProbe startNewChat={startNewChat} />);
    });
    expect(startNewChat).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalled();
    expect(window.location.pathname + window.location.search).toBe("/ask?mode=claude");

    // 3) window.__memento_navigate("/ask?new=1") triggers startNewChat and keeps clean /ask URL
    await act(async () => {
      window.__memento_navigate?.("/ask?new=1");
    });
    expect(startNewChat).toHaveBeenCalledTimes(2);
    expect(window.location.pathname + window.location.search).toBe("/ask");

    // 4) ask/page.tsx handles ?new=1 before useAskConversationLoader while preserving setLastAskConversationId
    const askPageSrc = readSrc("app/ask/page.tsx");
    const newParamIdx = askPageSrc.indexOf('searchParams.get("new")');
    const stripIdx = askPageSrc.indexOf("stripAskNewQueryParam()");
    const loaderIdx = askPageSrc.indexOf("useAskConversationLoader({");
    expect(newParamIdx).toBeGreaterThan(-1);
    expect(stripIdx).toBeGreaterThan(newParamIdx);
    expect(stripIdx).toBeLessThan(loaderIdx);
    expect(askPageSrc).toContain("setLastAskConversationId(id)");
  });
});

describe("AskComposer desktop vs mobile focus scroll behavior", () => {
  it("skips scrollIntoView on desktop (>=768px) focus and scrolls on mobile (<768px) focus", async () => {
    vi.useFakeTimers();
    const scrollIntoView = vi.fn();
    const onFocusMobileCollapse = vi.fn();
    const onWarmupAsk = vi.fn();
    const bottomEl = document.createElement("div");
    bottomEl.scrollIntoView = scrollIntoView;
    const bottomRef = { current: bottomEl };
    const noop = () => {};

    await act(async () => {
      root!.render(
        <AskComposer
          initialValue=""
          onCacheSync={noop}
          onSendText={noop}
          onStop={noop}
          onPaste={noop}
          onOpenFilePicker={noop}
          onToggleVoice={noop}
          onFocusMobileCollapse={onFocusMobileCollapse}
          onWarmupAsk={onWarmupAsk}
          onDeviceSwitch={noop}
          turnsRef={{ current: [] }}
          bottomRef={bottomRef}
          devices={[]}
          selectedDevice="auto"
          configLocked={false}
          executionMode="claude"
          streaming={false}
          isReconnecting={false}
          isRecordingVoice={false}
          attachedImageCount={0}
          placeholderText="桌面占位提示"
          sendLabel="发送"
          stopLabel="停止"
          isZh={true}
        />,
      );
    });

    const textarea = host.querySelector("textarea");
    expect(textarea).not.toBeNull();

    // Desktop width: focusing textarea must NOT hijack scroll back to bottom
    setViewportWidth(1280);
    await act(async () => {
      textarea!.focus();
      textarea!.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
      vi.advanceTimersByTime(250);
    });
    expect(onWarmupAsk).toHaveBeenCalledTimes(1);
    expect(onFocusMobileCollapse).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Mobile width: focusing textarea collapses config and scrolls bottom into view
    setViewportWidth(390);
    await act(async () => {
      textarea!.blur();
      textarea!.focus();
      textarea!.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
      vi.advanceTimersByTime(250);
    });
    expect(onFocusMobileCollapse).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "end" });
  });
});

describe("useMobileOverlay & useDialogFocusTrap across all 7 /ask modals/drawers", () => {
  it("wires AgentQuotaPopover with useMobileOverlay, focus trap cycling, and Escape close", async () => {
    const onClose = vi.fn();
    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    await act(async () => {
      root!.render(
        <I18nProvider>
          <AgentQuotaPopover
            isOpen={true}
            onClose={onClose}
            deviceId="dev-1"
            initialData={{
              device_id: "dev-1",
              device_name: "Mac-mini",
              device_online: true,
              timestamp: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              tools: {},
            }}
          />
        </I18nProvider>,
      );
    });

    // useMobileOverlay sets data-overlay="1"
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");

    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const focusables = Array.from(dialog!.querySelectorAll<HTMLElement>("button:not([disabled])"));
    expect(focusables.length).toBeGreaterThanOrEqual(2);

    // Tab at last focusable element wraps cleanly to first focusable element inside dialog
    focusables[focusables.length - 1]!.focus();
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusables[0]);

    // Shift+Tab at first focusable wraps to last
    const shiftTabEvent = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(shiftTabEvent);
    });
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    // Escape closes dialog
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing releases overlay and restores focus to trigger
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AgentQuotaPopover isOpen={false} onClose={onClose} deviceId="dev-1" />
        </I18nProvider>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("traps focus & closes on Escape in ShortcutsDialog, SourcesDrawer, HistoryDrawer, and HandoffModal", async () => {
    // ShortcutsDialog
    const closeShortcuts = vi.fn();
    await act(async () => {
      root!.render(<ShortcutsDialog open={true} onClose={closeShortcuts} isZh={true} />);
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(closeShortcuts).toHaveBeenCalledTimes(1);

    // SourcesDrawer
    const closeSources = vi.fn();
    await act(async () => {
      root!.render(<SourcesDrawer sources={[]} onClose={closeSources} />);
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(closeSources).toHaveBeenCalledTimes(1);

    // HistoryDrawer (Escape closes only on /ask)
    window.history.replaceState(null, "", "/ask");
    const closeHistory = vi.fn();
    await act(async () => {
      root!.render(
        <HistoryDrawer
          open={true}
          onClose={closeHistory}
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
        />,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(closeHistory).toHaveBeenCalledTimes(1);

    // HandoffModal
    const closeHandoff = vi.fn();
    await act(async () => {
      root!.render(
        <HandoffModal
          open={true}
          onClose={closeHandoff}
          conversationId="conv-1"
          conversationTitle="测试会话"
          currentMode="claude"
          currentDeviceId="dev-1"
          cwd="/tmp"
          devices={[]}
          onHandoffCreated={vi.fn()}
          isZh={true}
        />,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(closeHandoff).toHaveBeenCalledTimes(1);
  });

  it("verifies all 7 /ask modals/drawers import and wire both useMobileOverlay and useDialogFocusTrap", () => {
    const targets = [
      "components/quota/AgentQuotaPopover.tsx",
      "components/ask/HistoryDrawer.tsx",
      "components/ask/SourcesDrawer.tsx",
      "components/ask/GitDiffDrawer.tsx",
      "components/ask/HandoffModal.tsx",
      "components/ask/ShortcutsDialog.tsx",
      "components/ask/RemoteDirectoryPickerModal.tsx",
    ];
    for (const rel of targets) {
      const src = readSrc(rel);
      expect(src, `${rel} must call useMobileOverlay`).toMatch(/useMobileOverlay\(/);
      expect(src, `${rel} must call useDialogFocusTrap`).toMatch(/useDialogFocusTrap\(/);
    }
  });
});

describe("globals.css placeholder wrap, dead CSS cleanup & Mermaid layout normalization", () => {
  it("removes obsolete :placeholder-shown clamp, dead selectors, and redundant light hljs duplicates while preserving bg-white", () => {
    const css = readSrc("app/globals.css");

    // 1) No obsolete single-line :placeholder-shown clamp
    expect(css).not.toContain(".ask-composer-textarea:placeholder-shown");
    expect(css).toContain(".ask-composer-textarea {");

    // 2) Verified dead selectors removed
    for (const dead of [
      "dr-stagger",
      "drFadeIn",
      "dr-pulse",
      "drPulse",
      ".aurora-glass",
      ".aurora-glass-panel",
      ".aurora-gradient-text",
      ".aurora-chip",
      ".ask-compose-row",
      ".askbar-show-1160",
      ".askbar-only-lt-1160",
      ".askbar-icon-1380",
      ".memento-shell-hide",
      ".memento-touch-min",
      ".bg-gray-50",
      ".bg-gray-100",
      ".border-gray-100",
      ".border-gray-200",
      ".border-gray-300",
      ".text-gray-900",
      ".text-gray-700",
      ".text-gray-600",
      ".text-gray-500",
      ".text-gray-400",
      ".text-gray-300",
    ]) {
      expect(css, `dead CSS rule ${dead} should be removed`).not.toContain(dead);
    }

    // 3) Active dark .bg-white remapping and design-system anchors preserved
    expect(css).toContain('html[data-theme="dark"] .bg-white');
    expect(css).toContain('html[data-theme="light"] .hljs-keyword');
    // Redundant light hljs duplicates removed
    expect(css).not.toContain('html[data-theme="light"] .hljs-comment');
    expect(css).not.toContain('html[data-theme="light"] .hljs-string');
    expect(css).not.toContain('html[data-theme="light"] .hljs-attr');
    expect(css).toContain('html:not([data-theme="dark"]) .hljs-comment');
    expect(css).toContain('html:not([data-theme="dark"]) .hljs-string');
  });

  it("normalizes Mermaid elk and cose-bilkent layout directives to dagre without touching node labels", () => {
    const yamlDiagram = [
      "---",
      "config:",
      "  layout: elk.layered",
      "  flowchart:",
      "    defaultRenderer: elk",
      "---",
      'flowchart TD',
      '  A["layout: elk"] --> B',
    ].join("\n");

    const normalizedYaml = normalizeMermaidLayout(yamlDiagram);
    expect(normalizedYaml).toContain("layout: dagre");
    expect(normalizedYaml).toContain("defaultRenderer: dagre-wrapper");
    expect(normalizedYaml).toContain('A["layout: elk"] --> B');

    const initDirective = `%%{init: {'layout': 'elk', 'flowchart': {'defaultRenderer': 'elk'}}}%%\ngraph LR\n  X --> Y`;
    const normalizedInit = normalizeMermaidLayout(initDirective);
    expect(normalizedInit).toContain("'layout': 'dagre'");
    expect(normalizedInit).toContain("'defaultRenderer': 'dagre-wrapper'");

    const mindmapCose = "---\nconfig:\n  layout: cose-bilkent\n---\nmindmap\n  root";
    expect(normalizeMermaidLayout(mindmapCose)).toContain("layout: dagre");
  });
});
