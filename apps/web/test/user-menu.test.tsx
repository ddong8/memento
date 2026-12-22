// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The account menu (2026-11-17 "很不好看，要美化一下"): one panel on every client (the desktop app used
// to show 20-odd plain system-menu rows), drawn above the page so nothing in the sidebar shows through it.
const { popupMenu, desktopRef } = vi.hoisted(() => {
  const fn = vi.fn();
  return {
    popupMenu: fn,
    desktopRef: { current: { popupMenu: fn } as { popupMenu: typeof fn } | null },
  };
});
vi.mock("next/link", () => ({
  default: ({ href, children, ...p }: { href: string; children: ReactNode }) => (
    <a href={href} {...p}>
      {children}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/app",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { name: "Ada", email: "ada@example.com", role: "owner" }, logout: vi.fn() }),
}));
vi.mock("@/lib/i18n", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/i18n")>("../src/lib/i18n");
  const { locales } = await import("../src/lib/i18n/locales-sync");
  return {
    ...actual,
    locales: { "zh-CN": { label: "中文", translations: locales["zh-CN"].translations }, "en-US": { label: "English", translations: locales["en-US"].translations } },
    useI18n: () => ({ locale: "zh-CN", setLocale: vi.fn(), t: locales["zh-CN"].translations }),
  };
});
vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ skin: "aurora", theme: "light", setSkin: vi.fn(), toggleTheme: vi.fn() }),
}));
vi.mock("@/lib/device-context", () => ({ useDevice: () => ({ selectedDeviceId: "all", setSelectedDeviceId: vi.fn(), devices: [] }) }));
vi.mock("@/lib/sidebar-context", () => ({ useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn() }) }));
vi.mock("@/lib/plugins-context", () => ({ usePlugins: () => ({ isPluginReady: () => false, getPlugin: () => null }) }));
vi.mock("@/components/viewers/MediaInspectorContext", () => ({ useMediaInspector: () => null }));
vi.mock("@/hooks/useClientEnv", () => ({ useIsDesktopApp: () => false, useIsMacDesktop: () => false, useIsClient: () => true }));
vi.mock("@/lib/desktop", () => ({ desktop: () => desktopRef.current }));
vi.mock("@/lib/live-events", () => ({ onLiveEvent: () => () => {} }));
vi.mock("@/lib/ask/device-polling", () => ({ subscribeDeviceWakeups: () => () => {} }));
vi.mock("@/lib/native-notify", () => ({ showInAppToast: vi.fn(), triggerHapticFeedback: vi.fn() }));
vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    openServerSwitchModal: vi.fn(),
    getApiBase: () => "",
    authFetch: vi.fn(async () => ({ ok: true, json: async () => [] })),
    invalidateApiCache: vi.fn(),
    api: {
      ...actual.api,
      getAgentQuotas: vi.fn(async () => ({ tools: {}, device_online: true })),
      getDevices: vi.fn(async () => []),
    },
  };
});

import { panelPosition, UserMenu } from "../src/components/UserMenu";
import CommandPalette from "../src/components/CommandPalette";
import { AgentQuotaPopover } from "../src/components/quota/AgentQuotaPopover";
import ServerSwitchModal from "../src/components/server/ServerSwitchModal";
import { ShareModal } from "../src/components/ShareModal";
import { AskTopBar } from "../src/components/ask/AskTopBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  popupMenu.mockReset();
  desktopRef.current = { popupMenu };
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })),
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("account menu", () => {
  it("opens the same panel in the desktop app, on top of the page, and closes on an outside click", async () => {
    await act(async () => root.render(<UserMenu variant="sidebar" />));
    await act(async () => (host.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement).click());
    expect(popupMenu).not.toHaveBeenCalled();
    const menu = document.body.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe("fixed");
    // Must stay crisp opaque solid (never translucent memento-glass-chrome bleeding sidebar text through)
    expect(menu.className).toContain("memento-popover-solid");
    expect(menu.className).not.toContain("memento-glass-chrome");
    expect(menu.style.background).toBe("var(--aurora-surface-solid)");
    const text = menu.textContent || "";
    for (const label of ["Ada", "AI 执事", "我的设备", "系统健康", "管理后台", "界面语言", "界面风格", "切换服务器", "退出登录"]) expect(text).toContain(label);

    await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  });

  it("sits above the sidebar card, beside it when collapsed, inside the window", () => {
    const card = { left: 10, right: 238, top: 820, bottom: 868 };
    expect(panelPosition(card, "sidebar", false, 1440, 900)).toEqual({ bottom: 88, left: 10, width: 288 });
    expect(panelPosition({ left: 10, right: 54, top: 820, bottom: 868 }, "sidebar", true, 1440, 900)).toEqual({ bottom: 32, left: 62, width: 288 });
    expect(panelPosition(card, "sidebar", false, 300, 900).width).toBe(284);
  });

  it("keeps floating popovers and modals solid opaque across the app", async () => {
    // 1) CommandPalette
    await act(async () => {
      root.render(<CommandPalette initialOpen />);
    });
    expect(document.body.querySelector(".memento-popover-solid")).not.toBeNull();

    // 2) AgentQuotaPopover
    await act(async () => {
      root.render(<AgentQuotaPopover isOpen={true} onClose={vi.fn()} initialData={{ tools: {}, device_online: true } as never} />);
    });
    expect(document.body.querySelector(".memento-popover-solid")).not.toBeNull();

    // 3) ServerSwitchModal
    await act(async () => {
      root.render(<ServerSwitchModal initialOpen />);
    });
    expect(document.body.querySelector(".memento-popover-solid")).not.toBeNull();

    // 4) ShareModal
    await act(async () => {
      root.render(<ShareModal open={true} onClose={vi.fn()} kind="conversation" targetId="c1" title="测试" />);
    });
    expect(document.body.querySelector(".memento-popover-solid")).not.toBeNull();

    // 5) AskTopBar more menu popover (in browser mode where HTML popover renders)
    desktopRef.current = null;
    await act(async () => {
      root.render(
        <AskTopBar
          conversationCount={2}
          turnCount={1}
          activeConversationId="c1"
          title="测试"
          agent={{ id: "claude_code", name: "Claude Code", brandId: "claude_code" }}
          agentColor="#D97757"
          executionMode="claude"
          selectedDevice="mac-1"
          quotasData={null}
          selecting={false}
          onOpenHistory={vi.fn()}
          onOpenQuota={vi.fn()}
          onNewChat={vi.fn()}
          onToggleSelectTurns={vi.fn()}
          onExportMarkdown={vi.fn()}
          onShare={vi.fn()}
        />,
      );
    });
    const moreBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.includes("更多"),
    );
    expect(moreBtn).toBeDefined();
    await act(async () => {
      moreBtn!.click();
    });
    expect(document.body.querySelector(".memento-popover-solid")).not.toBeNull();
  });
});
