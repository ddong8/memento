// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authFetchMock, showInAppToastMock } = vi.hoisted(() => ({
  authFetchMock: vi.fn(),
  showInAppToastMock: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/api-client", () => ({
  authFetch: (...args: unknown[]) => authFetchMock(...args),
  getApiBase: () => "https://mem.ihasy.com",
  isOwnUrl: () => true,
}));

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: (...args: unknown[]) => showInAppToastMock(...args),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({
    isPluginReady: (id: string) => id === "studio",
    getPlugin: () => null,
  }),
}));

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({
    collapsed: false,
    setYielded: vi.fn(),
  }),
}));

vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/i18n")>();
  const { locales } = await import("../src/lib/i18n/locales-sync");
  return {
    ...actual,
    useI18n: () => ({
      locale: "zh-CN",
      t: {
        ...locales["zh-CN"].translations,
        share: {
          ...locales["zh-CN"].translations.share,
          title: "分享链接",
          targetTimeline: "项目时间线",
          targetDaily: "日报",
          targetMemory: "记忆",
          targetConversation: "对话分享",
          audiencePublic: "公开链接",
          audienceUser: "指定用户",
          recipient: "接收人",
          recipientHint: "仅指定用户可见",
          noRecipients: "暂无用户",
          pickRecipient: "请选择接收人",
          directedTo: "已分享给",
          directedHint: "需登录访问",
          expiresLabel: "有效期",
          days: "天",
          expiresHint: "0 或留空 = 永久",
          create: "生成分享链接",
          systemShare: "系统分享",
          systemShareTriggered: "已发起系统分享",
          copy: "复制链接",
          copied: "已复制",
          copyFail: "复制失败",
          openInTab: "打开",
          revoke: "撤销",
          revokeConfirm: "确认撤销？",
          viewCount: "访问数",
          expiresAt: "过期",
          loadViews: "查看访问者",
          viewsLoadFail: "加载失败",
          noViews: "暂无访问",
          when: "时间",
          from: "来自",
          ipAddr: "IP",
          geoCredit: "DB-IP",
        },
      },
    }),
  };
});

const activeMediaMock = {
  id: "media-1",
  url: "C:\\dev\\memento\\BUSINESS_BLUEPRINT.md",
  title: "BUSINESS_BLUEPRINT.md",
  type: "markdown" as const,
};

vi.mock("@/components/viewers/MediaInspectorContext", () => ({
  useMediaInspector: () => ({
    isOpen: true,
    activeMedia: activeMediaMock,
    mediaList: [
      activeMediaMock,
      { id: "media-2", url: "C:\\dev\\memento\\README.md", title: "README.md", type: "markdown" as const },
    ],
    refreshKey: 0,
    closeInspector: vi.fn(),
    selectIndex: vi.fn(),
    nextMedia: vi.fn(),
    prevMedia: vi.fn(),
    refreshActiveMedia: vi.fn(),
    openMediaByUrl: vi.fn(),
  }),
  useMediaInspectorActions: () => ({
    registerMedia: vi.fn(),
    openMediaByUrl: vi.fn(),
    setIsOpen: vi.fn(),
    closeInspector: vi.fn(),
    toggleInspector: vi.fn(),
  }),
  extractMediaFromMarkdown: () => [],
}));

vi.mock("@/components/viewers/MarkdownDocViewer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/viewers/MarkdownDocViewer")>();
  return {
    ...actual,
    MarkdownDocViewer: () => <div data-testid="mock-md-viewer">markdown content</div>,
    RealMarkdownDocViewer: actual.MarkdownDocViewer,
  };
});

vi.mock("@/components/viewers/OfficeDocViewer", () => ({
  OfficeDocViewer: () => <div data-testid="mock-office-viewer">office</div>,
}));

vi.mock("@/components/viewers/MediaPreview", () => ({
  AudioPlayer: () => <div />,
  ImagePreview: () => <div />,
  MediaAttachmentCard: () => <div />,
  VideoPlayer: () => <div />,
}));

import { ShareModal } from "@/components/ShareModal";
import { ThemeToggle } from "@/components/aurora/primitives";
import { computeInspectorMenuPosition, MediaInspectorPanel } from "@/components/viewers/MediaInspectorPanel";
import * as MdDocMod from "@/components/viewers/MarkdownDocViewer";
import {
  canUseDesktopSystemShareMenu,
  getConversationShareCapabilities,
  openSystemShareForLink,
  shareLinkToWeChat,
} from "@/lib/media-share";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function clearPlatformEnv() {
  delete (window as unknown as Record<string, unknown>).mementoDesktop;
  delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
  delete document.documentElement.dataset.os;
  Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => {}) },
  });
}

beforeEach(() => {
  clearPlatformEnv();
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    },
  });
  authFetchMock.mockReset();
  showInAppToastMock.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearPlatformEnv();
  vi.restoreAllMocks();
});

describe("workbench inspector portaled menu & non-overlapping cross-platform sharing", () => {
  it("clamps portaled inspector menu coordinates safely inside the viewport", () => {
    expect(
      computeInspectorMenuPosition({ left: 1180, right: 1210, top: 8, bottom: 40 }, 1280, 800),
    ).toEqual({ top: 46, left: 1002, width: 208 });

    // Tight left edge clamps to 8px margin
    expect(
      computeInspectorMenuPosition({ left: 10, right: 38, top: 8, bottom: 40 }, 360, 700).left,
    ).toBe(8);

    // Near bottom flips upward instead of overflowing off-screen
    const nearBottom = computeInspectorMenuPosition({ left: 260, right: 290, top: 640, bottom: 672 }, 400, 700, 260);
    expect(nearBottom.top).toBeLessThan(640);
  });

  it("renders workbench '...' menu via document.body portal with opaque surface and hides macOS system share on Windows", async () => {
    document.documentElement.dataset.os = "windows";
    // Even if an older Windows shell still exposes an openSystemShareMenu stub, it must stay hidden on Windows
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "win32",
      share: {
        canSystemShareMenu: false,
        copyFileForWeChat: vi.fn(async () => ({ ok: true, wechatOpened: true })),
        openSystemShareMenu: vi.fn(async () => ({ ok: false, unsupported: true })),
      },
    };

    expect(canUseDesktopSystemShareMenu()).toBe(false);

    await act(async () => {
      root.render(<MediaInspectorPanel />);
    });

    // Redundant MD extension badge is omitted when filename already ends in .md
    const header = host.querySelector("[data-window-controls]") as HTMLElement;
    expect(header.className).toContain("relative");
    expect(header.className).toContain("z-20");
    expect(header.className).not.toContain("backdrop-blur");
    expect(header.textContent).toContain("BUSINESS_BLUEPRINT.md");

    const trigger = host.querySelector('button[aria-label="更多操作"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const menu = document.body.querySelector('[role="menu"][aria-label="工作台更多操作"]') as HTMLElement;
    expect(menu).not.toBeNull();
    expect(menu.parentElement).toBe(document.body);
    expect(menu.className).toContain("memento-popover-solid");
    expect(menu.className).toContain("z-[100001]");
    expect(menu.textContent).toContain("发给微信");
    expect(menu.textContent).not.toContain("系统分享");

    // Pressing Escape dismisses the portaled menu
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="menu"][aria-label="工作台更多操作"]')).toBeNull();
  });

  it("shows clearly labeled macOS system share item in workbench menu on darwin", async () => {
    document.documentElement.dataset.os = "macos";
    const openSystemShareMenu = vi.fn(async () => ({ ok: true }));
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "darwin",
      share: {
        canSystemShareMenu: true,
        copyFileForWeChat: vi.fn(async () => ({ ok: true, wechatOpened: true })),
        openSystemShareMenu,
      },
    };

    expect(canUseDesktopSystemShareMenu()).toBe(true);

    await act(async () => {
      root.render(<MediaInspectorPanel />);
    });

    const trigger = host.querySelector('button[aria-label="更多操作"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const menu = document.body.querySelector('[role="menu"][aria-label="工作台更多操作"]') as HTMLElement;
    expect(menu.textContent).toContain("发给微信");
    expect(menu.textContent).toContain("系统分享（隔空投送等）");

    const sysBtn = Array.from(menu.querySelectorAll("button")).find((b) => b.textContent?.includes("系统分享"));
    await act(async () => {
      sysBtn?.click();
    });
    expect(openSystemShareMenu).toHaveBeenCalledTimes(1);
  });

  it("keeps MarkdownDocViewer toolbar free of stacking-context dot bleed traps and supports narrow wrap", async () => {
    const RealMarkdownDocViewer = (
      MdDocMod as unknown as { RealMarkdownDocViewer: typeof MdDocMod.MarkdownDocViewer }
    ).RealMarkdownDocViewer;

    // 1) Render real MarkdownDocViewer with inline content -> toolbar wraps cleanly & has zero stacking-context traps
    await act(async () => {
      root.render(
        <RealMarkdownDocViewer
          item={{
            id: "doc-inline-1",
            url: "https://mem.ihasy.com/docs/spec.md",
            title: "spec.md",
            type: "markdown",
            content: "# Title\n\n## Section 1\n\nHello world",
          }}
        />,
      );
    });

    const mdHtml = host.innerHTML;
    expect(mdHtml).not.toContain("ring-2 ring-offset-1 ring-offset-[var(--aurora-surface-solid)] ring-[var(--aurora-accent)] scale-110");
    expect(mdHtml).not.toContain("opacity-60 hover:opacity-100 hover:scale-105");
    expect(mdHtml).toContain("flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5");

    // 2) ThemeToggle uses uniform 32x32 top-bar button dimensions
    await act(async () => {
      root.render(<ThemeToggle />);
    });
    const toggleBtn = host.querySelector("button") as HTMLButtonElement | null;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn!.style.width).toBe("32px");
    expect(toggleBtn!.style.height).toBe("32px");

    // 3) MediaInspectorPanel uses compact h-8 w-8 / aurora-btn-sm buttons with no legacy fullscreen or h-9 bloat
    await act(async () => {
      root.render(<MediaInspectorPanel />);
    });
    const panelHtml = host.innerHTML;
    expect(panelHtml).toContain("h-8 w-8 inline-flex items-center justify-center");
    expect(panelHtml).toContain("aurora-btn aurora-btn-sm aurora-btn-glass");
    expect(panelHtml).not.toContain("全屏沉浸预览");
    expect(panelHtml).not.toContain("全屏放映");
    expect(panelHtml).not.toContain("min-h-9");
    expect(panelHtml).not.toContain("h-9 w-9");
  });

  it("returns non-overlapping conversation share capabilities across Windows, macOS, Mobile App, and Web Share browsers", async () => {
    // 1. Windows Desktop: single "发给微信", no broken system share
    document.documentElement.dataset.os = "windows";
    const winCopy = vi.fn(async () => ({ ok: true, wechatOpened: true }));
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "win32",
      share: {
        canSystemShareMenu: false,
        copyFileForWeChat: vi.fn(),
        copyTextForWeChat: winCopy,
      },
    };
    expect(getConversationShareCapabilities()).toEqual({
      useUnifiedSystemShare: false,
      showWeChatQuickShare: true,
      showDesktopSystemShare: false,
      isMac: false,
    });
    const winRes = await shareLinkToWeChat({ title: "测试会话", url: "https://mem.ihasy.com/s/win1" });
    expect(winRes).toEqual({ ok: true, channel: "desktop-wechat", wechatOpened: true });
    expect(winCopy).toHaveBeenCalledWith(expect.objectContaining({ url: "https://mem.ihasy.com/s/win1", openWeChat: true }));

    // 2. macOS Desktop: WeChat quick share + macOS native ShareMenu for links
    clearPlatformEnv();
    document.documentElement.dataset.os = "macos";
    const macLinkShare = vi.fn(async () => ({ ok: true }));
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "darwin",
      share: {
        canSystemShareMenu: true,
        copyFileForWeChat: vi.fn(),
        copyTextForWeChat: vi.fn(async () => ({ ok: true, wechatOpened: true })),
        openSystemShareLink: macLinkShare,
      },
    };
    expect(getConversationShareCapabilities()).toEqual({
      useUnifiedSystemShare: false,
      showWeChatQuickShare: true,
      showDesktopSystemShare: true,
      isMac: true,
    });
    const macSysRes = await openSystemShareForLink({ title: "测试会话", url: "https://mem.ihasy.com/s/mac1" });
    expect(macSysRes).toEqual({ ok: true, channel: "desktop-system-menu" });
    expect(macLinkShare).toHaveBeenCalledWith(expect.objectContaining({ url: "https://mem.ihasy.com/s/mac1" }));

    // 3. Mobile Native App: single unified system share button (includes WeChat directly, no overlap)
    clearPlatformEnv();
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).ReactNativeWebView = { postMessage };
    expect(getConversationShareCapabilities().useUnifiedSystemShare).toBe(true);
    expect(getConversationShareCapabilities().showWeChatQuickShare).toBe(false);
    const mobileRes = await openSystemShareForLink({ title: "手机会话", url: "https://mem.ihasy.com/s/mob1" });
    expect(mobileRes).toEqual({ ok: true, channel: "mobile-native" });
    const posted = JSON.parse(postMessage.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(posted).toMatchObject({ type: "share", title: "手机会话", url: "https://mem.ihasy.com/s/mob1" });
  });

  it("supports 1-click auto-create & share to WeChat/system share inside ShareModal without duplicate buttons", async () => {
    // Windows Desktop: 1-click "一键发给微信" creates share link and activates WeChat; no redundant "系统分享"
    document.documentElement.dataset.os = "windows";
    const copyTextForWeChat = vi.fn(async () => ({ ok: true, wechatOpened: true }));
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "win32",
      share: {
        canSystemShareMenu: false,
        copyFileForWeChat: vi.fn(),
        copyTextForWeChat,
      },
    };
    authFetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          token: "tok-win-1",
          expires_at: null,
          created_at: "2026-12-14T08:00:00Z",
          target_user_id: null,
          target_user_label: null,
        }),
      });

    await act(async () => {
      root.render(
        <ShareModal
          open={true}
          onClose={() => {}}
          kind="conversation"
          targetId="conv-1"
          title="架构设计讨论"
          initialTab="link"
        />,
      );
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("一键发给微信");
    expect(dialog.textContent).not.toContain("系统分享");

    const wechatBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("一键发给微信"));
    await act(async () => {
      wechatBtn?.click();
    });

    expect(copyTextForWeChat).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "架构设计讨论",
        url: expect.stringContaining("/s/tok-win-1"),
        openWeChat: true,
      }),
    );

    // Mobile App with turn content (publish tab): shows top "系统分享（微信等）" card without duplicate WeChat button
    act(() => root.unmount());
    root = createRoot(host);
    clearPlatformEnv();
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).ReactNativeWebView = { postMessage };
    authFetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => [] })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          token: "tok-mob-1",
          expires_at: null,
          created_at: "2026-12-14T08:00:00Z",
          target_user_id: null,
          target_user_label: null,
        }),
      });

    await act(async () => {
      root.render(
        <ShareModal
          open={true}
          onClose={() => {}}
          kind="conversation"
          targetId="conv-1:0,1"
          title="单轮回答分享"
          content={"这是一段足够长用于触发多平台分发面板的完整 AI 回答正文内容，用来验证对话内一键系统分享到微信。"}
          initialTab="publish"
        />,
      );
    });

    const mobDialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(mobDialog.textContent).toContain("系统分享（微信等）");
    expect(mobDialog.textContent).not.toContain("一键发给微信");

    const sysBtn = Array.from(mobDialog.querySelectorAll("button")).find((b) => b.textContent?.trim() === "系统分享");
    await act(async () => {
      sysBtn?.click();
    });

    expect(postMessage).toHaveBeenCalledTimes(1);
    const mobPayload = JSON.parse(postMessage.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(mobPayload.type).toBe("share");
    expect(String(mobPayload.url)).toContain("/s/tok-mob-1");
  });
});
