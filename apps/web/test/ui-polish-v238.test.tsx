// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockInspectorState } = vi.hoisted(() => ({
  mockInspectorState: {
    current: {
      isOpen: true,
      activeMedia: {
        id: "doc-1",
        url: "/Users/demo/BUSINESS_BLUEPRINT.md",
        title: "BUSINESS_BLUEPRINT.md",
        type: "markdown" as const,
      },
      mediaList: [
        {
          id: "doc-1",
          url: "/Users/demo/BUSINESS_BLUEPRINT.md",
          title: "BUSINESS_BLUEPRINT.md",
          type: "markdown" as const,
        },
        {
          id: "log-1",
          url: "/tmp/memento-task/task-2977.log",
          title: "task-2977.log",
          type: "document" as const,
        },
        {
          id: "log-2",
          url: "/tmp/output.txt",
          title: "output.txt",
          type: "document" as const,
        },
      ],
      refreshKey: 0,
      closeInspector: vi.fn(),
      toggleInspector: vi.fn(),
      selectIndex: vi.fn(),
      nextMedia: vi.fn(),
      prevMedia: vi.fn(),
      refreshActiveMedia: vi.fn(),
      openMediaByUrl: vi.fn(),
    },
  },
}));

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) =>
    React.createElement("a", { href, ...props }, children),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/ask",
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => false, getPlugin: () => null }),
}));
vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));
vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));
vi.mock("@/components/viewers/MediaInspectorContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/viewers/MediaInspectorContext")>();
  return {
    ...actual,
    useMediaInspector: () => mockInspectorState.current,
  };
});

import { MementoMark } from "../src/components/aurora/MementoMark";
import { AskComposer } from "../src/components/ask/AskComposer";
import { AskConfigSummaryBar, formatCompactModelName } from "../src/components/ask/AskConfigSummaryBar";
import {
  MediaInspectorPanel,
  getArtifactActionCopy,
  isPlayableMediaType,
  isTransientLogArtifact,
} from "../src/components/viewers/MediaInspectorPanel";
import { OfficeDocViewer } from "../src/components/viewers/OfficeDocViewer";
import zhCN from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

describe("v1.0.238 UI, UX & Palette Polish", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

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
      vi.fn(async () => new Response("line 1\nline 2\nline 3", { status: 200 })),
    );
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("restores official App Icon gradient stops in MementoMark with unique per-instance gradient IDs", () => {
    const html = renderToString(
      createElement(
        "div",
        null,
        createElement(MementoMark, { size: 28 }),
        createElement(MementoMark, { size: 40 }),
      ),
    );
    const ids = [...html.matchAll(/<linearGradient id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
    expect(html).toContain("#7C3AED");
    expect(html).toContain("#EC4899");
    expect(html).toContain("#06B6D4");
    expect(html).toContain(`url(#${ids[0]})`);
    expect(html).toContain(`url(#${ids[1]})`);
  });

  it("separates center canvas from sidebar surfaces and neutralizes primary/nav/avatar chrome across Aurora/Arc/Baseline", () => {
    const css = readSrc("app/globals.css");
    // Aurora Light: Apple Studio Daylight canvas (#FFFFFF) vs grouped/sidebar (#F5F5F7), Apple Blue CTA & send button
    expect(css).toContain("--aurora-bg: #FFFFFF;");
    expect(css).toContain("--aurora-bg-grouped: #F5F5F7;");
    expect(css).toContain("--aurora-sidebar: #F5F5F7;");
    expect(css).toContain("--aurora-accent: #0066CC;");
    expect(css).toContain("--aurora-primary-grad: #0071E3;");
    expect(css).toContain("--aurora-send-bg: #0071E3;");
    expect(css).toContain("--aurora-nav-active-bg:");
    expect(css).toContain("--aurora-avatar-bg:");

    // Aurora Dark: Apple macOS Graphite Dark canvas (#1C1C1E) vs grouped/sidebar (#161618) and crisp Apple blue send button
    expect(css).toContain("--aurora-bg: #1C1C1E;");
    expect(css).toContain("--aurora-bg-grouped: #161618;");
    expect(css).toContain("--aurora-sidebar: #161618;");
    expect(css).toContain("--aurora-accent: #70BCFF;");
    expect(css).toContain("--aurora-send-bg: #0071E3;");
    expect(css).toContain("--aurora-send-fg: #FFFFFF;");

    // Sidebar strips cramped "AI 编程记忆" subtitle and uses neutral active nav styling
    const sidebarSrc = readSrc("components/layout/Sidebar.tsx");
    expect(sidebarSrc).not.toContain("t.app.subtitle");
    expect(sidebarSrc).toContain("--aurora-nav-active-bg");
    expect(sidebarSrc).not.toContain("t.nav.onlineCount");

    // UserMenu avatar uses neutral slate token instead of saturated primary purple
    const userMenuSrc = readSrc("components/UserMenu.tsx");
    expect(userMenuSrc).toContain("var(--aurora-avatar-bg)");
    expect(userMenuSrc).toContain("var(--aurora-avatar-fg)");
  });

  it("formats long model IDs compactly and uses an icon-only circular send button so 3-column composers never truncate model names to 'g'", async () => {
    expect(formatCompactModelName("gemini-4-neon-xhigh")).toBe("Neon XHigh");
    expect(formatCompactModelName("gemini-3.1-pro-high")).toBe("3.1 Pro High");
    expect(formatCompactModelName("gemini-2.5-flash")).toBe("2.5 Flash");
    expect(formatCompactModelName("claude-opus-4-6")).toBe("Opus 4.6");
    expect(formatCompactModelName("claude-sonnet-4-6-20260514")).toBe("Sonnet 4.6");
    expect(formatCompactModelName("gpt-5.4")).toBe("GPT-5.4");
    expect(formatCompactModelName("gpt-5.3-codex")).toBe("GPT-5.3 Codex");
    expect(formatCompactModelName("deepseek-r1-20260120")).toBe("deepseek-r1");

    const noop = () => {};
    await act(async () => {
      root!.render(
        <AskComposer
          initialValue="hello"
          onSendText={noop}
          onStop={noop}
          onPaste={noop}
          onOpenFilePicker={noop}
          onToggleVoice={noop}
          onFocusMobileCollapse={noop}
          onWarmupAsk={noop}
          onDeviceSwitch={noop}
          turnsRef={{ current: [] }}
          bottomRef={{ current: null }}
          devices={[]}
          selectedDevice="auto"
          configLocked={false}
          executionMode="antigravity"
          streaming={false}
          isReconnecting={false}
          isRecordingVoice={false}
          attachedImageCount={0}
          placeholderText="输入任务"
          sendLabel="发送"
          stopLabel="停止"
          isZh={true}
          toolbarLeftSlot={
            <AskConfigSummaryBar
              t={zhCN}
              isZh={true}
              executionMode="antigravity"
              selectedDevice="mac-1"
              currentDev={{
                id: "1",
                name: "haixing Mac mini",
                device_id: "mac-1",
                online: true,
                last_heartbeat: null,
              } as never}
              isCurrentDevOnline={true}
              selectedProjectId="p1"
              selectedProjectTitle="memento"
              projects={[]}
              cwd=""
              selectedModel="gemini-4-neon-xhigh"
              selectedEffort=""
              permissionMode="full"
              selectedSessionId=""
              sessions={[]}
              sessionPicked={false}
              displayConvTitle=""
              activeConversationId={null}
              toggleConfigCollapsed={noop}
              setQuotaOpen={noop}
            />
          }
        />,
      );
    });

    const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="ask-send-btn"]');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.getAttribute("aria-label")).toBe("发送");
    expect(sendBtn!.className).toContain("rounded-full");
    expect(sendBtn!.textContent?.trim()).toBe("");

    // Desktop model label displays readable "Neon XHigh" instead of raw overflowing string
    const desktopModel = host.querySelector(".hidden.sm\\:inline");
    expect(host.textContent).toContain("Neon XHigh");
    expect(desktopModel).not.toBeNull();
  });

  it("uses document/media-aware action copy, collapses transient logs cleanly, and avoids duplicate filename headers in plain-text preview", async () => {
    // 1) Action copy distinguishes playable media vs documents/logs
    expect(isPlayableMediaType("video")).toBe(true);
    expect(isPlayableMediaType("audio")).toBe(true);
    expect(isPlayableMediaType("markdown")).toBe(false);
    expect(isPlayableMediaType("document")).toBe(false);

    expect(getArtifactActionCopy("video", true)).toBe("播放中");
    expect(getArtifactActionCopy("audio", false)).toBe("播放");
    expect(getArtifactActionCopy("markdown", true)).toBe("预览中");
    expect(getArtifactActionCopy("document", false)).toBe("查看");

    // 2) Transient log detection
    expect(isTransientLogArtifact({ id: "1", url: "/tmp/task-2977.log", title: "task-2977.log", type: "document" })).toBe(true);
    expect(isTransientLogArtifact({ id: "2", url: "/tmp/output.txt", title: "output.txt", type: "document" })).toBe(true);
    expect(isTransientLogArtifact({ id: "3", url: "/Users/demo/BUSINESS_BLUEPRINT.md", title: "BUSINESS_BLUEPRINT.md", type: "markdown" })).toBe(false);

    // 3) MediaInspectorPanel renders semantic artifact list (no "点击任一切换播放" or "播放" on markdown/logs) and groups transient logs
    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });
    expect(host.textContent).toContain("本次对话产物清单");
    expect(host.textContent).not.toContain("点击任一切换播放");
    expect(host.textContent).toContain("预览中");
    expect(host.textContent).not.toContain("播放中");
    expect(host.textContent).toContain("运行日志");
    expect(host.textContent).toContain("2");

    // Expanding the log group reveals the grouped log items with "查看"
    const logGroupBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("运行日志"),
    );
    expect(logGroupBtn).toBeDefined();
    await act(async () => {
      logGroupBtn!.click();
    });
    expect(host.textContent).toContain("task-2977.log");
    expect(host.textContent).toContain("output.txt");
    expect(host.textContent).toContain("查看");

    // 4) Plain-text OfficeDocViewer omits redundant filename header bar and shows compact format + stats bar
    await act(async () => {
      root!.render(
        <OfficeDocViewer
          item={{
            id: "txt-1",
            url: "https://mem.ihasy.com/files/output.txt",
            title: "output.txt",
            type: "document",
          }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toContain("TXT");
    expect(host.textContent).toContain("3 行");
    expect(host.textContent).toContain("复制内容");
    expect(host.textContent).not.toContain("output.txt");
  });

  it("renames aurora skin display label to 现代 across UserMenu & CommandPalette, unifies all 3 skins, fixes FollowUpBubble, asksummary container query, Windows inspector actions, and secondary pages", () => {
    const css = readSrc("app/globals.css");
    // 1) All 3 skins use crisp tinted user bubbles (no dull gray washout) + container queries & Windows compact inspector bar
    expect(css).toContain("--aurora-user-bubble: #EAF4FF;");
    expect(css).toContain("--aurora-user-bubble: #FDF3EA;");
    expect(css).toContain("--aurora-primary-grad: #C85103;");
    expect(css).toContain("--aurora-user-bubble: #ECFDF5;");
    expect(css).toContain("container-name: asksummary;");
    expect(css).toContain("@container asksummary (min-width: 640px)");
    expect(css).toContain("[data-inspector-actions]");

    // 2) UserMenu: 现代/纸感/经典 + 外观主题 toggle + neutral role/tiles (zero "极光" label)
    const userMenuSrc = readSrc("components/UserMenu.tsx");
    expect(userMenuSrc).toContain('label: "现代"');
    expect(userMenuSrc).not.toContain('label: "极光"');
    expect(userMenuSrc).toContain("外观主题");
    expect(userMenuSrc).toContain("var(--aurora-chip)");

    // 3) CommandPalette: 现代/纸感/经典 & neutral selection highlight
    const cmdSrc = readSrc("components/CommandPalette.tsx");
    expect(cmdSrc).toContain("切换风格：现代");
    expect(cmdSrc).not.toContain("极光晨曦");
    expect(cmdSrc).not.toContain("极夜暗黑");
    expect(cmdSrc).toContain("var(--aurora-nav-active-bg)");

    // 4) FollowUpBubble uses unified neutral --aurora-user-bubble matching UserBubble
    const bubblesSrc = readSrc("components/ask/bubbles.tsx");
    const followUpIdx = bubblesSrc.indexOf("const FollowUpBubble");
    expect(followUpIdx).toBeGreaterThan(-1);
    const followUpSlice = bubblesSrc.slice(followUpIdx, followUpIdx + 1600);
    expect(followUpSlice).toContain('background: "var(--aurora-user-bubble)"');
    expect(followUpSlice).not.toContain('background: "var(--aurora-accent-soft)"');

    // 5) AskConfigSummaryBar uses container-query classes instead of global md:inline-flex for session badge
    const summarySrc = readSrc("components/ask/AskConfigSummaryBar.tsx");
    expect(summarySrc).toContain("ask-summary-strip");
    expect(summarySrc).toContain("asksummary-show-640");
    expect(summarySrc).toContain("asksummary-show-560");

    // 6) MediaInspectorPanel wires Windows compact header hooks
    const inspectorSrc = readSrc("components/viewers/MediaInspectorPanel.tsx");
    expect(inspectorSrc).toContain('data-inspector-actions="true"');
    expect(inspectorSrc).toContain("inspector-pager");
    expect(inspectorSrc).toContain("inspector-action-btn");

    // 7) Secondary pages & chrome align with unified neutral/obsidian palette
    expect(readSrc("components/layout/Header.tsx")).not.toContain("var(--aurora-accent-soft)");
    expect(readSrc("components/aurora/ErrorBoundary.tsx")).toContain("bg-[var(--aurora-send-bg)]");
    expect(readSrc("app/profile/page.tsx")).toContain("var(--aurora-avatar-bg)");
    expect(readSrc("app/profile/page.tsx")).toContain("var(--aurora-nav-active-bg)");
    expect(readSrc("components/notify/NotifySettings.tsx")).toContain("bg-[var(--aurora-send-bg)]");
    expect(readSrc("components/profile/ProactiveAgentView.tsx")).not.toContain("极光");
    expect(readSrc("components/ask/history/HistoryDrawerHeader.tsx")).not.toContain("var(--aurora-accent)");
    expect(readSrc("components/ask/history/ConversationItem.tsx")).not.toContain("var(--aurora-accent)");
  });

  it("enforces v1.0.241 4-tier tactile elevation tokens, physical keycaps, segmented tracks, borderless header, and popover micro-motion", () => {
    const css = readSrc("app/globals.css");
    for (const token of [
      "--aurora-rim-top:",
      "--aurora-surface-elevated:",
      "--aurora-inset-shadow:",
      "--aurora-composer-shadow:",
      "--aurora-composer-shadow-focus:",
      "--aurora-popover-shadow:",
      "--aurora-code-shadow:",
    ]) {
      expect(css, `Missing token ${token}`).toContain(token);
    }
    expect(css).toContain(".memento-pop-in");
    expect(css).toContain(".memento-kbd");
    expect(css).toContain(".memento-segmented-track");
    expect(css).toContain(".memento-segmented-pill");

    // Sidebar recessed search & physical keycap + active indicator rail
    const sidebar = readSrc("components/layout/Sidebar.tsx");
    expect(sidebar).toContain("memento-kbd");
    expect(sidebar).toContain("--aurora-inset-shadow");

    // Ask composer rounded-[20px] shell & recessed mode selector track
    const footerParts = readSrc("components/ask/AskFooterParts.tsx");
    expect(footerParts).toContain("rounded-[20px]");
    expect(footerParts).toContain("--aurora-inset-shadow");

    // Floating overlays carry tactile pop-in entrance
    expect(readSrc("components/UserMenu.tsx")).toContain("memento-pop-in");
    expect(readSrc("components/CommandPalette.tsx")).toContain("memento-pop-in");
    expect(readSrc("components/ui/CustomSelect.tsx")).toContain("memento-pop-in");
    expect(readSrc("components/ui/ConfirmDialog.tsx")).toContain("memento-pop-in");
  });
});
