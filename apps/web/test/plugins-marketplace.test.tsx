// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";

const { studioReadyRef } = vi.hoisted(() => ({
  studioReadyRef: { current: true },
}));

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/ask",
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({
    isPluginReady: (id: string) => id === "studio" && studioReadyRef.current,
    getPlugin: () => null,
  }),
}));

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));

vi.mock("@/lib/desktop", () => ({ desktop: () => null }));
vi.mock("@/components/UserMenu", () => ({ UserMenu: () => <div data-testid="user-menu" /> }));
vi.mock("@/lib/ask/device-polling", () => ({ subscribeDeviceWakeups: () => () => {} }));
vi.mock("@/lib/api-client", () => ({
  getApiBase: () => "",
  authFetch: vi.fn(),
  isOwnUrl: () => true,
  api: {
    getDevicesFresh: vi.fn().mockResolvedValue([]),
    getTodos: vi.fn().mockResolvedValue({ counts: { open: 0 } }),
    listProjects: vi.fn().mockResolvedValue([]),
    getDevices: vi.fn().mockResolvedValue([]),
    getAgentQuotas: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("@/components/viewers/MediaInspectorContext", () => ({
  useMediaInspector: () => ({
    isOpen: true,
    activeMedia: { id: "m1", url: "/tmp/doc.md", title: "doc.md", type: "markdown" as const },
    mediaList: [{ id: "m1", url: "/tmp/doc.md", title: "doc.md", type: "markdown" as const }],
    refreshKey: 0,
    closeInspector: vi.fn(),
    toggleInspector: vi.fn(),
    selectIndex: vi.fn(),
    nextMedia: vi.fn(),
    prevMedia: vi.fn(),
    refreshActiveMedia: vi.fn(),
    openMediaByUrl: vi.fn(),
  }),
  extractMediaFromMarkdown: () => [],
}));

vi.mock("@/components/viewers/MarkdownDocViewer", () => ({
  MarkdownDocViewer: () => <div data-testid="mock-md-doc" />,
}));
vi.mock("@/components/viewers/OfficeDocViewer", () => ({
  OfficeDocViewer: () => <div data-testid="mock-office-doc" />,
}));

import { WeChatPublishModal } from "../src/components/viewers/WeChatPublishModal";
import { resolveInternalAppLink } from "../src/components/viewers/media-utils";
import Sidebar from "../src/components/layout/Sidebar";
import { MediaInspectorPanel } from "../src/components/viewers/MediaInspectorPanel";
import { AskTopBar } from "../src/components/ask/AskTopBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Plugin Marketplace gating and dynamic WeChat publisher config", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    studioReadyRef.current = true;
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("recognizes /plugins as an in-app route without opening external browser", () => {
    expect(resolveInternalAppLink("https://mem.ihasy.com/plugins?highlight=studio", "https://mem.ihasy.com")).toBe(
      "/plugins?highlight=studio"
    );
    expect(resolveInternalAppLink("/plugins", "https://mem.ihasy.com")).toBe("/plugins");
  });

  it("uses pluginConfig api_base_url and default_cover_media_id instead of hardcoded personal URLs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, html: "<p>ok</p>" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, media_id: "draft_999" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      root.render(
        <WeChatPublishModal
          isOpen={true}
          onClose={() => {}}
          markdown={"# 测试标题\n\n正文内容足够长用于提取摘要。"}
          pluginConfig={{
            api_base_url: "https://selfhost-wx.example.com",
            default_author: "SelfHostAuthor",
            default_cover_media_id: "SELFHOST_COVER_ID",
            official_site_url: "https://selfhost.example.com",
          }}
        />
      );
    });

    const buttons = Array.from(document.body.querySelectorAll("button"));
    const publishBtn = buttons.find((b) => b.textContent?.includes("确认推送到草稿箱"));
    expect(publishBtn).toBeDefined();

    await act(async () => {
      publishBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://selfhost-wx.example.com/api/convert");
    expect(fetchMock.mock.calls[1][0]).toBe("https://selfhost-wx.example.com/api/wechat/draft");
    const draftBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body || "{}"));
    expect(draftBody.author).toBe("SelfHostAuthor");
    expect(draftBody.thumbMediaId).toBe("SELFHOST_COVER_ID");
  });

  it("keeps studio plugin inside workbench instead of left sidebar navigation", async () => {
    // 1) Sidebar must never link directly to /studio even when studio plugin is ready
    studioReadyRef.current = true;
    await act(async () => {
      root.render(<Sidebar open={true} onClose={vi.fn()} />);
    });
    expect(container.querySelector('a[href="/studio"]')).toBeNull();

    // 2) MediaInspectorPanel exposes /studio inside its portaled workbench menu only when studio plugin is ready
    await act(async () => {
      root.render(<MediaInspectorPanel />);
    });
    const moreBtn = container.querySelector('button[aria-label="更多操作"]') as HTMLButtonElement | null;
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn!.click();
    });
    expect(document.body.querySelector('[role="menu"] a[href="/studio"]')).not.toBeNull();

    // Re-render with studio plugin disabled -> workbench menu hides /studio link
    studioReadyRef.current = false;
    await act(async () => {
      root.render(<MediaInspectorPanel />);
    });
    expect(document.body.querySelector('[role="menu"] a[href="/studio"]')).toBeNull();

    // 3) AskTopBar gates the studio workbench button on isPluginReady("studio")
    const topBarProps = {
      conversationCount: 3,
      turnCount: 1,
      activeConversationId: "conv-1",
      title: "测试",
      agent: { id: "claude_code" as const, name: "Claude Code", brandId: "claude_code" as const },
      agentColor: "#D97757",
      executionMode: "claude" as const,
      selectedDevice: "mac-1",
      quotasData: null,
      selecting: false,
      onOpenHistory: vi.fn(),
      onOpenQuota: vi.fn(),
      onNewChat: vi.fn(),
      onToggleSelectTurns: vi.fn(),
      onExportMarkdown: vi.fn(),
      onShare: vi.fn(),
    };

    studioReadyRef.current = false;
    await act(async () => {
      root.render(<AskTopBar key="studio-off" {...topBarProps} />);
    });
    expect(container.querySelector('button[aria-label*="演播台"], button[aria-label*="Studio"]')).toBeNull();

    studioReadyRef.current = true;
    await act(async () => {
      root.render(<AskTopBar key="studio-on" {...topBarProps} />);
    });
    const studioBtn = container.querySelector('button[aria-label*="演播台"], button[aria-label*="Studio"]');
    expect(studioBtn).not.toBeNull();
  });
});
