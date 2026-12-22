// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetMobileOverlayForTest } from "../src/lib/mobile-overlay";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "../src");

let mockIsMacDesktop = false;

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    className,
    style,
    onClick,
    "aria-label": ariaLabel,
  }: {
    href: string;
    children: ReactNode;
    className?: string;
    style?: React.CSSProperties;
    onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
    "aria-label"?: string;
  }) =>
    createElement("a", { href, className, style, onClick, "aria-label": ariaLabel }, children),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/app",
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => mockIsMacDesktop,
  useIsMacDesktop: () => mockIsMacDesktop,
  useIsClient: () => true,
}));

vi.mock("@/lib/i18n", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/i18n")>("../src/lib/i18n");
  const { locales } = await import("../src/lib/i18n/locales-sync");
  return {
    ...actual,
    useI18n: () => ({
      t: locales["zh-CN"].translations,
      locale: "zh-CN",
    }),
  };
});

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));

vi.mock("@/components/UserMenu", () => ({
  UserMenu: () => createElement("div", { "data-testid": "user-menu-stub" }),
}));

import { TopBar } from "../src/components/aurora/primitives";
import { InlineMarkdown } from "../src/components/ui/InlineMarkdown";
import { confirmDialog, GlobalDialogHost } from "../src/components/ui/ConfirmDialog";
import Sidebar from "../src/components/layout/Sidebar";
import AvatarOnboardingModal from "../src/components/persona/AvatarOnboardingModal";
import { ExcludeProjectDialog } from "../src/components/collector/ProjectExclusion";
import { SharedHeaderBar } from "../src/components/share/SharedHeaderBar";
import { SharedImageLightbox } from "../src/components/share/SharedMediaWidgets";
import AppDashboardLoading from "../src/app/app/loading";
import InboxLoading from "../src/app/inbox/loading";
import ProjectsLoading from "../src/app/projects/loading";
import ProfileLoading from "../src/app/profile/loading";
import PlanDetailLoading from "../src/app/plans/[id]/loading";
import ConversationDetailLoading from "../src/app/conversations/[id]/loading";
import DailyDetailLoading from "../src/app/daily/[date]/loading";

describe("Memento v1.0.236 Multi-Page Mobile & UI Consistency", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    mockIsMacDesktop = false;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    __resetMobileOverlayForTest();
  });

  it("wires data-overlay and memento-sheet-viewport in AvatarOnboardingModal with semantic buttons", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();

    await act(async () => {
      root.render(
        createElement(AvatarOnboardingModal, {
          isOpen: true,
          onClose,
          onSaved,
          isFirstTime: false,
        }),
      );
    });

    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    const sheet = document.body.querySelector(".memento-sheet-viewport");
    expect(sheet).not.toBeNull();
    expect(sheet?.querySelector("[data-sheet-panel]")).not.toBeNull();

    // Step 1 gender selectors are semantic buttons with aria-pressed
    const pressedButtons = Array.from(
      document.body.querySelectorAll('button[type="button"][aria-pressed]'),
    );
    expect(pressedButtons.length).toBeGreaterThanOrEqual(3);
    expect(pressedButtons.some((b) => b.getAttribute("aria-pressed") === "true")).toBe(true);

    // Move to Step 2 and verify preset cards are semantic buttons with aria-pressed
    const step2Btn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("形象塑造"),
    );
    await act(async () => {
      step2Btn?.click();
    });
    const presetButtons = Array.from(
      document.body.querySelectorAll('button[type="button"][aria-pressed]'),
    );
    expect(presetButtons.length).toBeGreaterThanOrEqual(2);

    // Move to Step 3 and verify color swatches & feature remove buttons have memento-touch-target
    const step3Btn = Array.from(document.body.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("心智确认"),
    );
    await act(async () => {
      step3Btn?.click();
    });
    const touchTargets = document.body.querySelectorAll("button.memento-touch-target");
    expect(touchTargets.length).toBeGreaterThanOrEqual(7);

    // Closing releases data-overlay
    await act(async () => {
      root.render(
        createElement(AvatarOnboardingModal, {
          isOpen: false,
          onClose,
          onSaved,
          isFirstTime: false,
        }),
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();
  });

  it("wires data-overlay for ConfirmDialog, Sidebar mobile drawer, ExcludeProjectDialog, and SharedImageLightbox", async () => {
    // 1) ConfirmDialog
    await act(async () => {
      root.render(createElement(GlobalDialogHost));
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();

    let pendingPromise!: Promise<boolean>;
    await act(async () => {
      pendingPromise = confirmDialog({ title: "确认", message: "继续？" });
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.body.querySelector(".memento-sheet-viewport [data-sheet-panel]")).not.toBeNull();

    const cancelBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "取消",
    );
    await act(async () => {
      cancelBtn?.click();
    });
    expect(await pendingPromise).toBe(false);
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();

    // 2) Sidebar mobile slide-over drawer
    await act(async () => {
      root.render(createElement(Sidebar, { open: true, onClose: vi.fn() }));
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");

    await act(async () => {
      root.render(createElement(Sidebar, { open: false, onClose: vi.fn() }));
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();

    // 3) ExcludeProjectDialog
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            key: "demo",
            names: ["demo"],
            documents: 1,
            messages: 5,
            memories: 0,
            skills: 0,
            corrections: 0,
            todos: 0,
            profile_rules: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    try {
      await act(async () => {
        root.render(
          createElement(ExcludeProjectDialog, {
            name: "demo",
            open: true,
            onClose: vi.fn(),
          }),
        );
      });
      expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
      expect(document.body.querySelector(".memento-sheet-viewport [data-sheet-panel]")).not.toBeNull();

      await act(async () => {
        root.render(
          createElement(ExcludeProjectDialog, {
            name: "demo",
            open: false,
            onClose: vi.fn(),
          }),
        );
      });
      expect(document.documentElement.getAttribute("data-overlay")).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }

    // 4) SharedImageLightbox
    await act(async () => {
      root.render(
        createElement(SharedImageLightbox, {
          image: { src: "/img/demo.png", name: "demo.png" },
          onClose: vi.fn(),
        }),
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.documentElement.getAttribute("data-overlay-bg")).toBe("#000000");
    expect(host.querySelector(".memento-sheet-viewport")).not.toBeNull();
  });

  it("applies macOS non-fullscreen pl-[86px] inset on SharedHeaderBar", async () => {
    const props = {
      kindLabel: "对话分享",
      isConversation: true,
      copiedAll: false,
      copiedLink: false,
      theme: "dark",
      onCopyFullMarkdown: vi.fn(),
      onDownloadMarkdown: vi.fn(),
      onCopyLink: vi.fn(),
      onToggleTheme: vi.fn(),
    };

    mockIsMacDesktop = false;
    await act(async () => {
      root.render(createElement(SharedHeaderBar, props));
    });
    expect(host.querySelector("header")?.className).not.toContain("pl-[86px]");

    mockIsMacDesktop = true;
    Object.defineProperty(window, "outerWidth", { configurable: true, value: 1200 });
    Object.defineProperty(window, "outerHeight", { configurable: true, value: 800 });
    Object.defineProperty(window.screen, "width", { configurable: true, value: 1920 });
    Object.defineProperty(window.screen, "height", { configurable: true, value: 1080 });

    await act(async () => {
      root.render(createElement(SharedHeaderBar, { ...props, theme: "light" }));
    });
    expect(host.querySelector("header")?.className).toContain("pl-[86px]");
  });

  it("removes hardcoded dark-mode low-contrast ink hexes, raw grays, 3D gradients, unicode glyphs & native title=", () => {
    const lowContrastHexRe = /#(?:92400E|B45309|BE123C|047857|B91C1C)\b/i;
    const target7 = [
      "app/conversations/[id]/page.tsx",
      "app/admin/AdminClient.tsx",
      "app/skills/SkillsClient.tsx",
      "app/profile/page.tsx",
      "components/todos/TodoPanel.tsx",
      "components/persona/CompletionGuard.tsx",
      "components/persona/LearnedCorrections.tsx",
    ];
    for (const rel of target7) {
      const src = readFileSync(join(SRC, rel), "utf8");
      expect(src, `${rel} should use --aurora-* semantic tokens`).not.toMatch(lowContrastHexRe);
    }

    const proactive = readFileSync(join(SRC, "components/profile/ProactiveAgentView.tsx"), "utf8");
    expect(proactive).not.toContain("bg-neutral-400");
    expect(proactive).toContain("--aurora-fg4");

    for (const rel of [
      "components/memory/MemoryGalaxy3D.tsx",
      "components/skills/SkillMatrix3D.tsx",
    ]) {
      const src = readFileSync(join(SRC, rel), "utf8");
      expect(src, `${rel} should not use createLinearGradient`).not.toContain("createLinearGradient");
      expect(src, `${rel} should read --font-sans from computed style`).toContain("--font-sans");
    }

    const avatar3d = readFileSync(join(SRC, "components/persona/CartoonAvatar3D.ts"), "utf8");
    expect(avatar3d).not.toMatch(/[✦✧✶✷♪♫⌁⌖]/);

    const daily = readFileSync(join(SRC, "app/daily/DailyClient.tsx"), "utf8");
    expect(daily).not.toMatch(/\btitle=\{cell\.date/);
    expect(daily).toContain("[@media(hover:hover)]:hover:scale-[1.04]");

    const tokenDisplay = readFileSync(join(SRC, "components/TokenDisplay.tsx"), "utf8");
    expect(tokenDisplay).not.toContain("title={token}");

    for (const rel of [
      "app/memory/loading.tsx",
      "app/memory/persona/loading.tsx",
      "app/skills/loading.tsx",
      "app/not-found.tsx",
    ]) {
      const src = readFileSync(join(SRC, rel), "utf8");
      expect(src, `${rel} should use 70dvh instead of 70vh`).not.toContain("70vh");
      expect(src).toContain("70dvh");
    }
  });

  it("hides duplicate TopBar H1 on mobile by default while preserving keepMobileTitle for standalone/detail pages", () => {
    const defaultHtml = renderToString(
      createElement(TopBar, { title: "作息节律", subtitle: "每日沉淀日历" }),
    );
    expect(defaultHtml).toContain("hidden md:block");
    expect(defaultHtml).toContain("每日沉淀日历");

    const standaloneHtml = renderToString(
      createElement(TopBar, { title: "隐私政策", subtitle: "生效日期", keepMobileTitle: true }),
    );
    expect(standaloneHtml).not.toContain("hidden md:block");
    expect(standaloneHtml).toContain("隐私政策");
  });

  it("renders InlineMarkdown cleanly without raw markdown syntax and blocks unsafe links", () => {
    const html = renderToString(
      createElement(InlineMarkdown, {
        text: "请先运行 `npm test` 并检查 **部署状态**，参考 [文档](https://example.com) 或 [坏链接](javascript:alert(1))",
        highlightQuery: "部署",
      }),
    );
    expect(html).toContain("<code");
    expect(html).toContain("npm test");
    expect(html).toContain("<strong");
    expect(html).toContain("<mark");
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("**");
  });

  it("renders all 7 new route-level loading.tsx skeletons cleanly with aria-busy and aurora-skeleton", () => {
    const loaders = [
      ["app/loading.tsx", AppDashboardLoading],
      ["inbox/loading.tsx", InboxLoading],
      ["projects/loading.tsx", ProjectsLoading],
      ["profile/loading.tsx", ProfileLoading],
      ["plans/[id]/loading.tsx", PlanDetailLoading],
      ["conversations/[id]/loading.tsx", ConversationDetailLoading],
      ["daily/[date]/loading.tsx", DailyDetailLoading],
    ] as const;

    for (const [label, Loader] of loaders) {
      const html = renderToString(createElement(Loader));
      expect(html, label).toContain('aria-busy="true"');
      expect(html, label).toContain("aurora-skeleton");
    }
  });
});
