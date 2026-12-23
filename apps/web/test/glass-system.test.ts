// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { openServerSwitchModalSpy, authOptionsRef, registrationModeRef, getWechatTicketMock } = vi.hoisted(() => ({
  openServerSwitchModalSpy: vi.fn(),
  authOptionsRef: {
    current: {
      github_enabled: false,
      wechat_enabled: false,
      sso_enabled: false,
      sso_name: "",
      password_login: true,
      has_any_user: true,
    },
  },
  registrationModeRef: {
    current: {
      mode: "invite_only" as "open" | "invite_only" | "closed",
      has_any_user: false,
      password_login: true,
    },
  },
  getWechatTicketMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/auth/login",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) =>
    React.createElement("a", { href, ...props }, children),
}));

vi.mock("next/image", () => ({
  default: ({ src, alt, priority: _priority, unoptimized: _unoptimized, ...props }: { src: string; alt: string; priority?: boolean; unoptimized?: boolean }) =>
    React.createElement("img", { src, alt, ...props }),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "Ada", email: "ada@example.com", role: "owner" },
    token: null,
    loading: false,
    login: vi.fn(),
    register: vi.fn(),
    setAccessToken: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock("@/lib/server-endpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/server-endpoint")>();
  return {
    ...actual,
    getApiBase: () => "http://127.0.0.1:8001",
    openServerSwitchModal: (...args: unknown[]) => openServerSwitchModalSpy(...args),
  };
});

vi.mock("@/lib/api/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api/auth")>();
  return {
    ...actual,
    authApi: {
      ...actual.authApi,
      getRegistrationMode: vi.fn(async () => registrationModeRef.current),
      getWechatTicket: (...args: unknown[]) => getWechatTicketMock(...args),
      pollWechatTicket: vi.fn(async () => ({ status: "pending" })),
    },
  };
});

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    getApiBase: () => "http://127.0.0.1:8001",
    openServerSwitchModal: (...args: unknown[]) => openServerSwitchModalSpy(...args),
    api: {
      ...actual.api,
      getRegistrationMode: vi.fn(async () => registrationModeRef.current),
      getWechatTicket: (...args: unknown[]) => getWechatTicketMock(...args),
      pollWechatTicket: vi.fn(async () => ({ status: "pending" })),
    },
  };
});

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));

vi.mock("@/lib/desktop", () => ({
  desktop: () => null,
}));

vi.mock("@/app/auth/github-login", () => ({
  GithubLoginSection: () => null,
  SsoLoginButton: () => null,
  useAuthOptions: () => authOptionsRef.current,
  useOauthErrorMessage: () => "",
}));

import { PLATFORM_SCRIPT } from "../src/lib/platform-script";
import { ThemeProvider, useTheme } from "../src/lib/theme-context";
import { applyMediaSessionMetadata } from "../src/components/viewers/media-session";
import { UserMenu } from "../src/components/UserMenu";
import { AskConfigSummaryBar, type AskConfigSummaryBarProps } from "../src/components/ask/AskConfigSummaryBar";
import { AskComposer } from "../src/components/ask/AskComposer";
import { PublicPageFrame } from "../src/components/layout/PublicPageFrame";
import { WechatLoginSection } from "../src/app/auth/wechat-login";
import LoginPage from "../src/app/auth/login/page";
import RegisterPage from "../src/app/auth/register/page";
import ServerSwitchModal from "../src/components/server/ServerSwitchModal";
import zhCN from "../src/lib/i18n/zh-CN";
import enUS from "../src/lib/i18n/en-US";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO_ROOT = path.resolve(__dirname, "../../..");
const readStatic = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("frosted glass architecture", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    openServerSwitchModalSpy.mockReset();
    authOptionsRef.current = {
      github_enabled: false,
      wechat_enabled: false,
      sso_enabled: false,
      sso_name: "",
      password_login: true,
      has_any_user: true,
    };
    registrationModeRef.current = {
      mode: "invite_only",
      has_any_user: false,
      password_login: true,
    };
    getWechatTicketMock.mockReset().mockResolvedValue({
      ticket: "654321",
      expires_in: 300,
      qr_url: "/qr.png",
    });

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
    document.documentElement.removeAttribute("data-glass");
    document.documentElement.removeAttribute("data-native-glass");
    delete (window as unknown as Record<string, unknown>).mementoDesktop;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sets data-glass and data-native-glass before first paint in PLATFORM_SCRIPT", () => {
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      platform: "darwin",
      nativeGlass: true,
    };
    new Function(PLATFORM_SCRIPT)();
    expect(document.documentElement.getAttribute("data-glass")).toBe("on");
    expect(document.documentElement.getAttribute("data-native-glass")).toBe("1");

    localStorage.setItem("dr_glass", "off");
    new Function(PLATFORM_SCRIPT)();
    expect(document.documentElement.getAttribute("data-glass")).toBe("off");
  });

  it("unifies desktop sidebar and main pane background and keeps Ask composer crisp solid", () => {
    const css = readStatic("apps/web/src/app/globals.css");

    // Existing macOS clients with data-native-glass="1" still render unified opaque sidebar + main pane
    expect(css).toContain('html[data-client="desktop"][data-native-glass="1"][data-glass="on"]');
    expect(css).toContain("background: var(--aurora-sidebar) !important;");
    expect(css).toContain(".memento-main-pane");
    // Ask composer card stays crisp solid (never translucent over smeared chat text)
    expect(css).toContain(".ask-footer-card {\n  background: var(--aurora-surface-solid) !important;");
    // Mobile keeps list cards blur-free while unlocking .memento-glass-chrome matching active skin surface
    expect(css).toContain('html[data-glass="on"] .memento-glass-chrome');
    expect(css).toContain("color-mix(in srgb, var(--aurora-surface-solid) 95%, transparent)");
    // User toggle off cleanly disables blur
    expect(css).toContain('html[data-glass="off"] .memento-glass-chrome');
    // Floating mobile glass tabbar reserves live bottom inset
    expect(css).toContain("html.memento-glass-tabbar .memento-scroll-main");
    expect(css).toContain("--memento-tabbar-inset");
    // 3D cognitive stage pages adapt to --memento-tabbar-inset & fullscreen panels hide active runs dock
    expect(css).toContain("html.memento-glass-tabbar .memento-stage-shell");
    expect(css).toContain("html.memento-glass-tabbar .memento-stage-main");
    expect(css).toContain("body:has(.memento-fullscreen-panel) .memento-active-runs-dock");
    // Phone composer & full-width tab bar CSS invariants
    expect(css).toContain("padding-bottom: max(2px, calc(var(--memento-tabbar-inset, 0px) - 2px))");
    expect(css).toContain("html.memento-glass-tabbar .ask-footer-card {\n  border-radius: 22px");
    expect(css).toContain("--memento-tabbar-compact-ok: 0;");
    expect(css).not.toContain("--memento-tabbar-compact-ok: 1;");
    expect(css).not.toContain('memento-tabbar-compact footer[data-ask-footer="true"]');
    // Scrollbar hiding, popovers solid opaque, lightbox & workbench topbar clearance rules
    expect(css).toContain(".no-scrollbar,");
    expect(css).toContain(".scrollbar-none {");
    expect(css).toContain("input:not([type]),");
    expect(css).toContain(".memento-popover-solid {\n  background: var(--aurora-surface-solid) !important;");
    expect(css).toContain('html[data-client="desktop"][data-os="mac"] [data-image-viewer-topbar]');
    expect(css).toContain('html[data-client="desktop"][data-os="windows"] [data-image-viewer-topbar]');
    expect(css).toContain("container-name: inspectorbar;");
    expect(css).toContain("height: 32px;");
    expect(css).toContain(".askbar-icon-1020");
    expect(css).toContain(".inspectorbar-title-show");
    // Global CSS explicitly resets app-region on html/body and honors data-cursor="pointer"
    expect(css).toContain("html,\nbody {\n  -webkit-app-region: no-drag;\n}");
    expect(css).toContain('html[data-client="desktop"] [data-cursor="pointer"]');
  });

  it("exposes frosted glass toggle in UserMenu and syncs data-glass attribute via ThemeProvider", async () => {
    await act(async () => {
      root.render(React.createElement(ThemeProvider, null, React.createElement(UserMenu, { variant: "sidebar" })));
    });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain("毛玻璃质感");

    const closeBtn = Array.from(menu!.querySelectorAll("button")).find((b) => b.textContent?.trim() === "关闭");
    expect(closeBtn).toBeDefined();
    await act(async () => {
      closeBtn!.click();
    });
    expect(document.documentElement.getAttribute("data-glass")).toBe("off");
  });

  it("keeps Ask footer in solid flex flow with clean device formatting and compact mobile composer controls", async () => {
    const summaryProps: AskConfigSummaryBarProps = {
      t: zhCN as AskConfigSummaryBarProps["t"],
      isZh: true,
      executionMode: "claude",
      selectedDevice: "dev-mac",
      currentDev: {
        id: "1",
        name: "haixingdeMac-mini.local (Darwin)",
        device_id: "dev-mac",
        online: true,
        last_heartbeat: null,
      } as AskConfigSummaryBarProps["currentDev"],
      isCurrentDevOnline: true,
      selectedProjectId: "",
      selectedProjectTitle: "",
      projects: [],
      cwd: "",
      selectedModel: "claude-opus-5-5",
      selectedEffort: "high",
      permissionMode: "full",
      selectedSessionId: "",
      sessions: [],
      sessionPicked: false,
      displayConvTitle: "",
      activeConversationId: null,
      getModeQuotaSummary: () => null,
      toggleConfigCollapsed: vi.fn(),
      setQuotaOpen: vi.fn(),
    };

    await act(async () => {
      root.render(React.createElement(AskConfigSummaryBar, summaryProps));
    });
    // Strips trailing OS parenthetical before .local -> clean device label; formats model cleanly on all viewports
    expect(host.textContent).toContain("Mac mini");
    expect(host.textContent).not.toContain("(Darwin)");
    expect(host.textContent).not.toContain(".local");
    expect(host.textContent).toContain("Opus 5.5");
    expect(host.textContent).not.toContain("opus-5-5");

    // Composer supports compact mobile placeholder and touch-friendly action button sizes
    const noop = () => {};
    await act(async () => {
      root.render(
        React.createElement(AskComposer, {
          initialValue: "",
          onCacheSync: noop,
          onSendText: noop,
          onStop: noop,
          onPaste: noop,
          onOpenFilePicker: noop,
          onToggleVoice: noop,
          onFocusMobileCollapse: noop,
          onWarmupAsk: noop,
          onDeviceSwitch: noop,
          turnsRef: { current: [] },
          bottomRef: { current: null },
          devices: [],
          selectedDevice: "auto",
          configLocked: false,
          executionMode: "claude",
          streaming: false,
          isReconnecting: false,
          isRecordingVoice: false,
          attachedImageCount: 0,
          placeholderText: "很长的桌面占位提示文案",
          compactPlaceholderText: "简短移动提示",
          sendLabel: "发送",
          stopLabel: "停止",
          isZh: true,
        }),
      );
    });
    expect(host.innerHTML).toContain("memento-touch-target");
    expect(host.innerHTML).toContain("w-9 h-9");
    expect(host.innerHTML).not.toContain("sm:w-[42px] sm:h-[42px]");
  });

  it("preserves brand contrast on public pages and keeps WeChat passcode single-line without undefined bg3", async () => {
    const publicHtml = renderToStaticMarkup(
      React.createElement(PublicPageFrame, null, React.createElement("div", null, "help")),
    );
    expect(publicHtml).toContain("<svg");
    expect(publicHtml).toContain("var(--aurora-primary-grad)");

    await act(async () => {
      root.render(React.createElement(WechatLoginSection));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.innerHTML).not.toContain("var(--aurora-bg3)");
    expect(host.textContent).toContain("6 5 4 3 2 1");
    expect(host.innerHTML).toContain("white-space: nowrap");
  });

  it("keeps official App Icon consistent across favicon.ico, sw.js, media-session, ThemeProvider, and standalone auth pages", async () => {
    // 1) Binary favicon.ico parity with desktop icon
    const webIco = fs.readFileSync(path.join(REPO_ROOT, "apps/web/src/app/favicon.ico"));
    const desktopIco = fs.readFileSync(path.join(REPO_ROOT, "apps/desktop/build/icon.ico"));
    expect(webIco.equals(desktopIco)).toBe(true);

    // 2) Service worker static caching bypasses icon paths
    const sw = readStatic("apps/web/public/sw.js");
    expect(sw).toContain('CACHE_NAME = "memento-static-v5"');
    expect(sw).toContain("BYPASS_ICON_PATH");
    expect(sw).toContain("memento-artwork");

    // 3) applyMediaSessionMetadata sets /memento-artwork-512.png?v=3
    let capturedMeta: { artwork?: Array<{ src: string }> } | null = null;
    vi.stubGlobal(
      "MediaMetadata",
      class {
        artwork: Array<{ src: string }>;
        constructor(init: { artwork?: Array<{ src: string }> }) {
          this.artwork = init.artwork ?? [];
        }
      },
    );
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: {
        set metadata(m: { artwork?: Array<{ src: string }> } | null) {
          capturedMeta = m;
        },
        get metadata() {
          return capturedMeta;
        },
        playbackState: "none",
      },
    });
    applyMediaSessionMetadata({ title: "Demo" });
    expect(capturedMeta).not.toBeNull();
    expect(capturedMeta!.artwork?.some((a) => a.src.includes("/memento-artwork-512.png?v=3"))).toBe(true);

    // 4) ThemeProvider always uses official /favicon-aurora.svg?v=4 across every skin
    function SkinDriver() {
      const { setSkin } = useTheme();
      return React.createElement(
        "button",
        { type: "button", "data-testid": "switch-arc", onClick: () => setSkin("arc") },
        "arc",
      );
    }
    await act(async () => {
      root.render(React.createElement(ThemeProvider, null, React.createElement(SkinDriver)));
    });
    const iconLink = document.head.querySelector<HTMLLinkElement>("link[rel~='icon'][data-skin-icon]");
    expect(iconLink?.getAttribute("href")).toContain("/favicon-aurora.svg?v=4");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="switch-arc"]')?.click();
    });
    expect(iconLink?.getAttribute("href")).toContain("/favicon-aurora.svg?v=4");

    // 5) Static SVG / manifest / icon bundles parity
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/web/public/favicon-arc.svg"))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/web/public/favicon-baseline.svg"))).toBe(false);
    const favSvg = readStatic("apps/web/public/favicon.svg");
    const favAuroraSvg = readStatic("apps/web/public/favicon-aurora.svg");
    expect(favSvg).toBe(favAuroraSvg);
    expect(favSvg).toContain("translate(-14, -11.5)");

    const manifest = JSON.parse(readStatic("apps/web/public/manifest.json")) as {
      icons: Array<{ src: string; purpose?: string }>;
    };
    expect(manifest.icons.some((i) => i.purpose === "any")).toBe(true);
    expect(manifest.icons.some((i) => i.purpose === "maskable")).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/web/public/notification-badge.png"))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/desktop/build/AppIcon.icon/icon.json"))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/mobile/assets/notification-icon.png"))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/mobile/assets/icon-dark.png"))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, "apps/mobile/assets/icon-tinted.png"))).toBe(true);

    // 6) Direct i18n module assertions for standalone-first copy
    const zhSerialized = JSON.stringify(zhCN);
    const enSerialized = JSON.stringify(enUS);
    expect(zhSerialized).not.toContain("FastAPI + PostgreSQL");
    expect(enSerialized).not.toContain("FastAPI + PostgreSQL");
    expect(zhSerialized).toContain("默认单机模式");
    expect(enSerialized).toContain("Standalone by Default");

    // 7) Standalone login hides WeChat tab when disabled; first-user register hides invite code & opens server switch modal
    await act(async () => {
      root.render(React.createElement(LoginPage));
    });
    expect(host.textContent).not.toContain("微信扫码");
    expect(host.querySelector('[data-cursor="pointer"]')).not.toBeNull();

    await act(async () => {
      root.render(React.createElement(RegisterPage));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.querySelector(".app-region-no-drag")).not.toBeNull();
    expect(host.querySelector('[data-cursor="pointer"]')).not.toBeNull();
    expect(host.textContent).not.toContain(zhCN.auth.inviteCodeRequired);
    const switchServerBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("切到服务端") || b.textContent?.includes("切换服务器"),
    );
    expect(switchServerBtn).toBeDefined();
    await act(async () => {
      switchServerBtn!.click();
    });
    expect(openServerSwitchModalSpy).toHaveBeenCalled();

    // 8) ServerSwitchModal portals into document.body with explicit app-region-no-drag protection
    await act(async () => {
      root.render(React.createElement(ServerSwitchModal, { initialOpen: true }));
    });
    const switchDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(switchDialog).not.toBeNull();
    expect(switchDialog!.closest(".app-region-no-drag") || switchDialog!.querySelector(".app-region-no-drag")).not.toBeNull();

    // 9) Desktop static HTML boot/offline pages opt body out of window drag
    for (const staticHtml of ["apps/desktop/static/booting.html", "apps/desktop/static/offline.html"]) {
      const html = readStatic(staticHtml);
      const bodyMatch = html.match(/body\s*\{[\s\S]*?\}/);
      expect(bodyMatch?.[0], `${staticHtml} body must explicitly opt out of drag`).toContain("-webkit-app-region: no-drag");
      expect(bodyMatch?.[0], `${staticHtml} body must not set full-window drag`).not.toContain("-webkit-app-region: drag");
      expect(html).toContain(".titlebar-drag");
    }
  });
});
