// @vitest-environment happy-dom
import React, { act, useContext, useMemo, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LayoutRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";

const {
  pathnameRef,
  routerPushMock,
  setSkinMock,
  toggleThemeMock,
  activeRunsDataRef,
  sidebarCollapsedRef,
} = vi.hoisted(() => ({
  pathnameRef: { current: "/ask" },
  routerPushMock: vi.fn(),
  setSkinMock: vi.fn(),
  toggleThemeMock: vi.fn(),
  activeRunsDataRef: {
    current: [] as Array<Record<string, unknown>>,
  },
  sidebarCollapsedRef: { current: false },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameRef.current,
  useRouter: () => ({ push: routerPushMock, replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Ada", email: "ada@example.com", role: "owner" }, token: "tok-1" }),
  resetUserSessionState: vi.fn(),
}));

vi.mock("@/lib/device-context", () => ({
  useDevice: () => ({ selectedDeviceId: "all", setSelectedDeviceId: vi.fn(), devices: [] }),
}));

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: sidebarCollapsedRef.current, toggleCollapsed: vi.fn() }),
}));

vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({
    theme: "light",
    skin: "aurora",
    glass: true,
    setTheme: vi.fn(),
    setSkin: setSkinMock,
    setGlass: vi.fn(),
    toggleTheme: toggleThemeMock,
  }),
}));

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));

vi.mock("@/lib/live-events", () => ({
  onLiveEvent: () => () => {},
  onLiveStatus: () => () => {},
  useLiveConnected: () => true,
}));

vi.mock("@/lib/native-notify", () => ({
  sendLocalNotification: vi.fn(),
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/components/viewers/MediaInspectorContext", () => ({
  useMediaInspector: () => null,
  extractMediaFromMarkdown: () => [],
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    authFetch: vi.fn(async () => ({ ok: true, json: async () => [] })),
    openServerSwitchModal: vi.fn(),
    invalidateApiCache: vi.fn(),
    forgetRunStatus: vi.fn(),
    api: {
      ...actual.api,
      listAskRuns: vi.fn(async () => activeRunsDataRef.current),
      cancelAskRun: vi.fn(async () => ({ ok: true })),
    },
  };
});

import { InlineMarkdown } from "../src/components/ui/InlineMarkdown";
import { GlobalDialogHost, promptDialog } from "../src/components/ui/ConfirmDialog";
import CommandPalette from "../src/components/CommandPalette";
import ActiveRunsMonitor from "../src/components/agent/ActiveRunsMonitor";
import Header from "../src/components/layout/Header";
import RouteKeepAlive, { getRouteKeepAliveKey } from "../src/components/layout/RouteKeepAlive";
import { ShareModal } from "../src/components/ShareModal";
import ServerSwitchModal from "../src/components/server/ServerSwitchModal";
import MobileConnectModal from "../src/components/server/MobileConnectModal";
import { ImageViewerModal } from "../src/components/viewers/ImageViewerModal";
import { WeChatPublishModal } from "../src/components/viewers/WeChatPublishModal";
import { I18nContext } from "../src/lib/i18n";
import { enUS, zhCN } from "../src/lib/i18n/locales-sync";
import { PublicI18nProvider } from "../src/lib/i18n/public-provider";
import { useI18n } from "../src/lib/i18n/context";
import { __resetMobileOverlayForTest } from "../src/lib/mobile-overlay";
import { CONVERSATIONS_CACHE_KEY } from "../src/lib/ask/cache-reset";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createStorageMock() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  };
}

describe("Memento v1.0.237 Web Core Shell, InlineMarkdown, CommandPalette, Dialogs, Header & KeepAlive", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    pathnameRef.current = "/ask";
    sidebarCollapsedRef.current = false;
    activeRunsDataRef.current = [];
    routerPushMock.mockReset();
    setSkinMock.mockReset();
    toggleThemeMock.mockReset();
    __resetMobileOverlayForTest();
    const { storage } = createStorageMock();
    vi.stubGlobal("localStorage", storage);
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
    __resetMobileOverlayForTest();
    delete window.__memento_open_chat;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("InlineMarkdown preserves __init__, __name__, window.__memento_navigate while rendering __bold__ and **`code`**", () => {
    const html = renderToStaticMarkup(
      <InlineMarkdown text="Python __init__ 和 __name__ 与 window.__memento_navigate 及 foo__bar__baz 保持原样；同时支持 __bold__、__重点__ 与 **`code`** 及 **运行 `npm test`**" />,
    );
    // Dunders and identifier underscores must never be bolded or stripped
    expect(html).toContain("__init__");
    expect(html).toContain("__name__");
    expect(html).toContain("window.__memento_navigate");
    expect(html).toContain("foo__bar__baz");
    expect(html).not.toMatch(/<strong[^>]*>init<\/strong>/);
    expect(html).not.toMatch(/<strong[^>]*>name<\/strong>/);

    // Word-boundary underscore bold still works
    expect(html).toMatch(/<strong[^>]*>bold<\/strong>/);
    expect(html).toMatch(/<strong[^>]*>重点<\/strong>/);

    // Inline code nested inside bold renders bold <code> without leaking backticks
    expect(html).toMatch(/<strong[^>]*><code[^>]*>code<\/code><\/strong>/);
    expect(html).toMatch(/<strong[^>]*><span[^>]*>运行 <\/span><code[^>]*>npm test<\/code><\/strong>/);
    expect(html).not.toContain("`");

    // Inline code containing dunders preserves underscores
    const codeDunderHtml = renderToStaticMarkup(<InlineMarkdown text="调用 `__init__` 方法" />);
    expect(codeDunderHtml).toMatch(/<code[^>]*>__init__<\/code>/);
  });

  it("ConfirmDialog ignores IME composing Enter, keeps keydown listener stable while typing, and traps Tab focus", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    await act(async () => {
      root.render(<GlobalDialogHost />);
    });

    let resolved: string | null | undefined;
    let promptPromise!: Promise<string | null>;
    await act(async () => {
      promptPromise = promptDialog({ title: "重命名会话", message: "输入新标题", defaultValue: "初稿" });
      void promptPromise.then((v) => {
        resolved = v;
      });
    });

    const input = document.body.querySelector<HTMLInputElement>('input[type="text"]');
    expect(input).not.toBeNull();

    // Count keydown bindings after initial open, then type several characters -> must NOT rebind keydown
    const keydownAddsBefore = addSpy.mock.calls.filter(([ev]) => ev === "keydown").length;
    const keydownRemovesBefore = removeSpy.mock.calls.filter(([ev]) => ev === "keydown").length;

    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    for (const nextVal of ["测", "测试", "测试标题"]) {
      await act(async () => {
        valueSetter?.call(input, nextVal);
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    const keydownAddsAfter = addSpy.mock.calls.filter(([ev]) => ev === "keydown").length;
    const keydownRemovesAfter = removeSpy.mock.calls.filter(([ev]) => ev === "keydown").length;
    expect(keydownAddsAfter).toBe(keydownAddsBefore);
    expect(keydownRemovesAfter).toBe(keydownRemovesBefore);

    // IME composing Enter (isComposing=true OR keyCode=229) must NOT submit
    await act(async () => {
      const imeEv1 = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
      window.dispatchEvent(imeEv1);
      const imeEv2 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(imeEv2, "keyCode", { value: 229 });
      window.dispatchEvent(imeEv2);
      await Promise.resolve();
    });
    expect(resolved).toBeUndefined();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // Let ConfirmDialog's 20ms initial autofocus timer settle before testing Tab focus wrapping
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });

    // Focus trap: Tab on last button inside dialog wraps to first focusable element inside dialog
    const dialogPanel = document.body.querySelector<HTMLElement>("[data-sheet-panel]")!;
    const focusables = Array.from(
      dialogPanel.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"),
    );
    expect(focusables.length).toBeGreaterThanOrEqual(3);
    focusables[focusables.length - 1]!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(focusables[0]);

    // Real Enter outside IME submits the updated input value
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: false, bubbles: true }));
      await promptPromise;
    });
    expect(resolved).toBe("测试标题");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("CommandPalette wires overlay/focus trap, new-chat behavior, 14 primary nav routes, 5 recent chats, skins & quota", async () => {
    const cachedConvs = Array.from({ length: 7 }, (_, i) => ({
      id: `conv-${i + 1}`,
      title: `最近对话 #${i + 1}`,
      project_title: "memento",
      device_name: "Mac",
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-20T01:00:00Z",
      message_count: 4,
    }));
    localStorage.setItem(CONVERSATIONS_CACHE_KEY, JSON.stringify(cachedConvs));

    const openChatSpy = vi.fn();
    window.__memento_open_chat = openChatSpy;

    pathnameRef.current = "/ask";
    await act(async () => {
      root.render(
        <I18nContext.Provider value={{ locale: "zh-CN", t: zhCN, setLocale: () => {} }}>
          <CommandPalette initialOpen />
        </I18nContext.Provider>,
      );
    });

    // Mobile overlay attribute active while open
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");

    // Recent cached 5 conversations rendered before typing
    const recentNodes = host.querySelectorAll("[data-recent-chat-id]");
    expect(recentNodes).toHaveLength(5);
    expect(recentNodes[0]?.getAttribute("data-recent-chat-id")).toBe("conv-1");

    // All 14 primary sections are present in jump-to list
    const text = host.textContent || "";
    for (const route of [
      "/ask",
      "/daily",
      "/tasks",
      "/plans",
      "/projects",
      "/devices",
      "/memory",
      "/memory/persona",
      "/skills",
      "/studio",
      "/inbox",
      "/app",
      "/plugins",
      "/profile",
    ]) {
      expect(text, `Missing route badge ${route}`).toContain(route);
    }

    // Focus trap wraps Tab within dialog
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭命令面板"]')!;
    const input = dialog.querySelector<HTMLInputElement>("input")!;
    // Find last focusable element in dialog
    const dialogFocusables = Array.from(dialog.querySelectorAll<HTMLElement>("input, button"));
    dialogFocusables[dialogFocusables.length - 1]!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(input);
    expect(closeBtn).toBeTruthy();

    // Clicking a recent conversation uses 0ms window.__memento_open_chat
    await act(async () => {
      (recentNodes[1] as HTMLElement).click();
    });
    expect(openChatSpy).toHaveBeenCalledWith("conv-2");
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();

    // Re-open on /ask and click "新建会话" -> dispatches memento:new-chat, does NOT router.push
    const newChatSpy = vi.fn();
    window.addEventListener("memento:new-chat", newChatSpy);
    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento:open-search"));
    });
    const newChatRow = Array.from(host.querySelectorAll<HTMLElement>("[data-flat-idx]")).find((el) =>
      el.textContent?.includes("新建会话"),
    );
    expect(newChatRow).toBeTruthy();
    await act(async () => {
      newChatRow!.click();
    });
    expect(newChatSpy).toHaveBeenCalledTimes(1);
    expect(routerPushMock).not.toHaveBeenCalled();
    window.removeEventListener("memento:new-chat", newChatSpy);

    // Switch route to /projects -> "新建会话" navigates to /ask?new=1
    pathnameRef.current = "/projects";
    await act(async () => {
      root.render(
        <I18nContext.Provider value={{ locale: "zh-CN", t: zhCN, setLocale: () => {} }}>
          <CommandPalette initialOpen />
        </I18nContext.Provider>,
      );
      window.dispatchEvent(new CustomEvent("memento:open-search"));
    });
    const newChatRowOffAsk = Array.from(host.querySelectorAll<HTMLElement>("[data-flat-idx]")).find((el) =>
      el.textContent?.includes("新建会话"),
    );
    await act(async () => {
      newChatRowOffAsk!.click();
    });
    expect(routerPushMock).toHaveBeenCalledWith("/ask?new=1");

    // Skin switching command & AI Quota Monitor command
    const quotaSpy = vi.fn();
    window.addEventListener("memento:open-quota", quotaSpy);
    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento:open-search"));
    });
    const arcRow = Array.from(host.querySelectorAll<HTMLElement>("[data-flat-idx]")).find((el) =>
      el.textContent?.includes("Arc"),
    );
    expect(arcRow).toBeTruthy();
    await act(async () => {
      arcRow!.click();
    });
    expect(setSkinMock).toHaveBeenCalledWith("arc");

    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento:open-search"));
    });
    const quotaRow = Array.from(host.querySelectorAll<HTMLElement>("[data-flat-idx]")).find((el) =>
      el.textContent?.includes("AI 实时额度"),
    );
    expect(quotaRow).toBeTruthy();
    await act(async () => {
      quotaRow!.click();
    });
    expect(quotaSpy).toHaveBeenCalledTimes(1);
    window.removeEventListener("memento:open-quota", quotaSpy);
  });

  it("wires useMobileOverlay and useDialogFocusTrap on ShareModal, ServerSwitchModal, MobileConnectModal, ImageViewerModal & WeChatPublishModal", async () => {
    // 1) ShareModal
    await act(async () => {
      root.render(
        <I18nContext.Provider value={{ locale: "zh-CN", t: zhCN, setLocale: () => {} }}>
          <ShareModal open={true} onClose={vi.fn()} kind="conversation" targetId="c1" title="测试分享" />
        </I18nContext.Provider>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // 2) ServerSwitchModal
    await act(async () => {
      root.render(
        <I18nContext.Provider value={{ locale: "zh-CN", t: zhCN, setLocale: () => {} }}>
          <ServerSwitchModal initialOpen />
        </I18nContext.Provider>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    const serverDialog = document.body.querySelector<HTMLElement>('[data-testid="server-switch-modal"] [role="dialog"]')!;
    const serverBtns = Array.from(serverDialog.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"));
    serverBtns[serverBtns.length - 1]!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(serverBtns[0]);

    // 3) MobileConnectModal
    await act(async () => {
      root.render(<MobileConnectModal initialOpen />);
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");

    // 4) ImageViewerModal focus trap
    await act(async () => {
      root.render(<ImageViewerModal isOpen={true} onClose={vi.fn()} images={["https://example.com/a.png"]} />);
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    const imgDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const imgBtns = Array.from(imgDialog.querySelectorAll<HTMLElement>("button:not([disabled])"));
    imgBtns[imgBtns.length - 1]!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(imgBtns[0]);

    // 5) WeChatPublishModal focus trap
    await act(async () => {
      root.render(<WeChatPublishModal isOpen={true} onClose={vi.fn()} markdown="# Hello" />);
    });
    const wxDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const wxFocusables = Array.from(wxDialog.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"));
    wxFocusables[wxFocusables.length - 1]!.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(wxFocusables[0]);

    // Static check: AvatarOnboardingModal also wires useDialogFocusTrap
    const onboardingSrc = readFileSync(
      join(__dirname, "../src/components/persona/AvatarOnboardingModal.tsx"),
      "utf8",
    );
    expect(onboardingSrc).toContain("useDialogFocusTrap(");
  });

  it("ActiveRunsMonitor renders WorkBuddy/Shell/ACP badges, uses native <button> chip, and closes mobile sheet via Escape or backdrop", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    activeRunsDataRef.current = [
      { conversation_id: "r1", title: "WB任务", question: "WB", execution_mode: "workbuddy", started_at: nowSec - 30, done: false },
      { conversation_id: "r2", title: "SH任务", question: "SH", execution_mode: "shell", started_at: nowSec - 20, done: false },
      { conversation_id: "r3", title: "OC任务", question: "OC", execution_mode: "opencode", started_at: nowSec - 15, done: false },
      { conversation_id: "r4", title: "GC任务", question: "GC", execution_mode: "gemini", started_at: nowSec - 10, done: false },
      { conversation_id: "r5", title: "CU任务", question: "CU", execution_mode: "cursor", started_at: nowSec - 5, done: false },
    ];
    pathnameRef.current = "/memory";
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });

    await act(async () => {
      root.render(
        <I18nContext.Provider value={{ locale: "zh-CN", t: zhCN, setLocale: () => {} }}>
          <ActiveRunsMonitor />
        </I18nContext.Provider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const chip = host.querySelector('[data-testid="active-runs-chip"]') as HTMLElement | null;
    expect(chip).not.toBeNull();
    // Native <button type="button"> for full keyboard accessibility
    expect(chip!.tagName).toBe("BUTTON");
    expect(chip!.getAttribute("type")).toBe("button");

    // Expand mobile sheet
    await act(async () => {
      chip!.click();
    });
    const panel = host.querySelector('[data-testid="active-runs-panel"]') as HTMLElement | null;
    expect(panel).not.toBeNull();
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");

    // Check badges: WorkBuddy, Shell, OpenCode, Gemini CLI, Cursor — none mislabeled as Memento AI
    const panelText = panel!.textContent || "";
    expect(panelText).toContain("WorkBuddy");
    expect(panelText).toContain("Shell");
    expect(panelText).toContain("OpenCode");
    expect(panelText).toContain("Gemini CLI");
    expect(panelText).toContain("Cursor");
    expect(panelText).not.toContain("Memento AI");

    // Escape closes mobile sheet and releases overlay
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector('[data-testid="active-runs-panel"]')).toBeNull();
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();

    // Re-expand and close via backdrop click
    await act(async () => {
      (host.querySelector('[data-testid="active-runs-chip"]') as HTMLButtonElement).click();
    });
    const backdrop = host.querySelector('[data-testid="active-runs-backdrop"]') as HTMLElement | null;
    expect(backdrop).not.toBeNull();
    await act(async () => {
      backdrop!.click();
    });
    expect(host.querySelector('[data-testid="active-runs-panel"]')).toBeNull();
  });

  it("Header renders 100% localized English route titles & aria-labels with zero CJK in en-US mode", () => {
    sidebarCollapsedRef.current = true;
    const routes: Array<[string, string]> = [
      ["/ask", "AI Butler"],
      ["/studio", "Studio"],
      ["/plugins", "Plugins"],
      ["/memory/persona", "User Persona"],
      ["/memory", "Long-term Memory"],
      ["/daily", "Circadian Rhythm"],
      ["/inbox", "Work Inbox"],
      ["/tasks", "Work Inbox"],
      ["/plans", "Plans"],
      ["/profile", "Profile"],
      ["/projects", "Projects"],
      ["/skills", "Skill Evolution"],
      ["/app", "Overview"],
      ["/tools", "All Tools"],
      ["/devices", "Devices"],
      ["/search", "Search"],
      ["/status", "System Health"],
      ["/collector", "Collector"],
      ["/admin", "Admin"],
      ["/support", "Help & Support"],
      ["/privacy", "Privacy Policy"],
      ["/documents/doc-1", "Documents"],
      ["/conversations/c-1", "Conversations"],
    ];

    const headerSrc = readFileSync(join(__dirname, "../src/components/layout/Header.tsx"), "utf8");
    const nonCommentLines = headerSrc
      .split("\n")
      .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"));
    expect(nonCommentLines.join("\n")).not.toMatch(/[\u4e00-\u9fff]/);

    for (const [route, expectedTitle] of routes) {
      pathnameRef.current = route;
      const html = renderToStaticMarkup(
        <I18nContext.Provider value={{ locale: "en-US", t: enUS, setLocale: () => {} }}>
          <Header onMenuToggle={vi.fn()} />
        </I18nContext.Provider>,
      );
      // Verify route title & both Header button aria-labels are 100% localized English
      const decodedHtml = html.replace(/&amp;/g, "&");
      expect(decodedHtml, `Route ${route}`).toContain(expectedTitle);
      expect(decodedHtml).toContain('aria-label="Open navigation menu"');
      expect(decodedHtml).toContain('aria-label="Expand sidebar"');
      // Strip ThemeToggle (owned by aurora/primitives) and confirm Header's own markup has zero CJK
      const withoutThemeToggle = decodedHtml.replace(/aria-label="切换[^"]*"/g, "");
      expect(withoutThemeToggle, `Route ${route} leaked CJK`).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("RouteKeepAlive preserves /plans state across /plans <-> /ask switches while keeping /plans/[id] transient", () => {
    expect(getRouteKeepAliveKey("/plans")).toBe("/plans");
    expect(getRouteKeepAliveKey("/plans/plan-123")).toBeNull();

    function PlansPage() {
      const [goal, setGoal] = useState("initial");
      return (
        <div>
          <span data-testid="plan-goal">{goal}</span>
          <button type="button" data-testid="edit-goal" onClick={() => setGoal("Ship v1.0.237")}>
            edit
          </button>
        </div>
      );
    }

    function AskStub() {
      return <div data-testid="ask-stub">ask</div>;
    }

    function Slot() {
      const { segment } = useContext(LayoutRouterContext) as unknown as { segment: string };
      return segment === "plans" ? <PlansPage key="plans" /> : <AskStub key="ask" />;
    }

    function Harness({ url }: { url: string }) {
      const parsed = useMemo(() => new URL(url, "https://mem.test"), [url]);
      const layout = useMemo(() => ({ segment: parsed.pathname.split("/")[1] }), [parsed]);
      return (
        <LayoutRouterContext.Provider value={layout as never}>
          <PathnameContext.Provider value={parsed.pathname}>
            <SearchParamsContext.Provider value={parsed.searchParams}>
              <RouteKeepAlive>
                <Slot />
              </RouteKeepAlive>
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </LayoutRouterContext.Provider>
      );
    }

    pathnameRef.current = "/plans";
    act(() => root.render(<Harness url="/plans" />));
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="edit-goal"]')?.click();
    });
    expect(host.querySelector('[data-testid="plan-goal"]')?.textContent).toBe("Ship v1.0.237");

    // Switch to /ask -> /plans is kept dormant with drafted goal intact
    pathnameRef.current = "/ask";
    act(() => root.render(<Harness url="/ask" />));
    expect(host.querySelector('[data-testid="ask-stub"]')).not.toBeNull();

    // Switch back to /plans -> drafted goal is preserved without remounting
    pathnameRef.current = "/plans";
    act(() => root.render(<Harness url="/plans" />));
    expect(host.querySelector('[data-testid="plan-goal"]')?.textContent).toBe("Ship v1.0.237");
  });

  it("keeps public routes slimmed (leaf API imports, PublicI18nProvider safe fallback proxy, zero monolithic api-client)", async () => {
    function PublicI18nProbe() {
      const { t } = useI18n();
      return (
        <div>
          <span data-testid="pub-title">{t.app.title}</span>
          <span data-testid="pub-login">{t.auth.loginTitle}</span>
          <span data-testid="pub-unloaded">{t.studio.renderMaster}</span>
        </div>
      );
    }

    await act(async () => {
      root.render(
        <PublicI18nProvider locale="zh-CN">
          <PublicI18nProbe />
        </PublicI18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid="pub-title"]')?.textContent).toBe("Memento");
    expect(host.querySelector('[data-testid="pub-login"]')?.textContent).toBe("登录");
    // Unloaded authenticated slice safely returns empty string without throwing
    expect(host.querySelector('[data-testid="pub-unloaded"]')?.textContent).toBe("");

    // Source guards: auth-context & auth pages must use leaf API imports, never monolithic api-client
    const leafFiles = [
      "src/lib/auth-context.tsx",
      "src/app/auth/login/page.tsx",
      "src/app/auth/register/page.tsx",
      "src/app/auth/desktop/page.tsx",
      "src/app/auth/github-login.tsx",
      "src/app/auth/wechat-login.tsx",
      "src/components/server/ServerSwitchModal.tsx",
    ];
    for (const rel of leafFiles) {
      const src = readFileSync(join(__dirname, "..", rel), "utf8");
      expect(src, `${rel} should not import monolithic api-client`).not.toMatch(/from\s+["'](?:\.\/|@\/lib\/)api-client["']/);
    }

    // client-layout uses PublicI18nProvider and dynamic AuthenticatedAppShell
    const clientLayoutSrc = readFileSync(join(__dirname, "../src/app/client-layout.tsx"), "utf8");
    expect(clientLayoutSrc).toContain("PublicI18nProvider");
    expect(clientLayoutSrc).toContain('import("@/components/layout/AuthenticatedAppShell")');
    expect(clientLayoutSrc).not.toContain('from "@/lib/i18n/provider"');
  });
});
