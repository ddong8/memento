// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sidebarMountSpy, sidebarRenderProps, pathnameRef, prefetchMock } = vi.hoisted(() => ({
  sidebarMountSpy: vi.fn(),
  sidebarRenderProps: { current: null as { open: boolean; onClose: () => void } | null },
  pathnameRef: { current: "/ask" },
  prefetchMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameRef.current,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: prefetchMock }),
}));

vi.mock("@/components/layout/Sidebar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/layout/Sidebar")>();
  return {
    ...actual,
    default: function MockSidebar(props: { open: boolean; onClose: () => void }) {
      React.useEffect(() => {
        sidebarMountSpy();
      }, []);
      sidebarRenderProps.current = props;
      return React.createElement(
        "aside",
        { "data-testid": "lazy-sidebar-probe", "data-open": String(props.open) },
        React.createElement("button", { type: "button", "data-testid": "close-sidebar-probe", onClick: props.onClose }, "close"),
      );
    },
  };
});

vi.mock("@/components/ask/AskMessageList", () => ({
  AskMessageList: () => null,
}));

vi.mock("@/components/layout/Header", () => ({
  default: ({ onMenuToggle }: { onMenuToggle: () => void }) =>
    React.createElement("button", { type: "button", "data-testid": "header-menu-toggle", onClick: onMenuToggle }, "menu"),
}));

vi.mock("@/components/layout/RouteKeepAlive", () => ({
  default: ({ children }: { children: ReactNode }) => React.createElement("div", { "data-testid": "keepalive" }, children),
}));

vi.mock("@/components/layout/MobilePullToRefresh", () => ({
  MobilePullToRefresh: () => null,
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  GlobalDialogHost: () => null,
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u1", name: "Ada", email: "ada@example.com", role: "owner" },
    token: "tok-1",
    loading: false,
  }),
}));

vi.mock("@/lib/plugins-context", () => ({
  PluginProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
  usePlugins: () => ({ isPluginReady: () => false }),
}));

vi.mock("@/lib/device-context", () => ({
  DeviceProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
  useDevice: () => ({
    devices: [
      { id: "d1", device_id: "mac-mini", name: "Mac mini", online: true, last_heartbeat: null },
    ],
    selectedDeviceId: null,
    setSelectedDeviceId: vi.fn(),
    deviceParam: "",
  }),
}));

vi.mock("@/lib/remote-desktop/portal-context", () => ({
  RemoteDesktopPortalProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
  useRemoteDesktopPortalOptional: () => null,
}));

vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), skin: "aurora" }),
}));

vi.mock("@/lib/sidebar-context", () => ({
  SidebarProvider: ({ children }: { children: ReactNode }) => React.createElement(React.Fragment, null, children),
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));

vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));

import AuthenticatedAppShell, { type AuthenticatedAppShellProps } from "../src/components/layout/AuthenticatedAppShell";
import { MobileRoutePrewarmer, getIdlePrewarmRoutes as getPrewarmerRoutes } from "../src/components/layout/MobileRoutePrewarmer";
import { getIdlePrewarmRoutes as getSidebarReexportedRoutes } from "../src/components/layout/Sidebar";
import { AskTopBar } from "../src/components/ask/AskTopBar";
import { preloadAskMessageList } from "../src/components/ask/AskMainHeaderAndList";
import { I18nProvider } from "../src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Shell = AuthenticatedAppShell as React.FC<
  Omit<AuthenticatedAppShellProps, "children"> & { children?: ReactNode }
>;

const WEB_SRC = path.resolve(__dirname, "../src");
const readSrc = (rel: string) => fs.readFileSync(path.join(WEB_SRC, rel), "utf8").replace(/\r\n/g, "\n");

function stubMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  const mql = {
    media: "(min-width: 1024px)",
    get matches() {
      return matches;
    },
    addEventListener: (_type: string, cb: () => void) => {
      listeners.add(cb);
    },
    removeEventListener: (_type: string, cb: () => void) => {
      listeners.delete(cb);
    },
    addListener: (cb: () => void) => {
      listeners.add(cb);
    },
    removeListener: (cb: () => void) => {
      listeners.delete(cb);
    },
    dispatchEvent: () => true,
  };
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => mql),
  );
  return {
    setMatches(next: boolean) {
      matches = next;
      for (const cb of listeners) cb();
    },
  };
}

describe("mobile-first bundle, CSS, waterfall & sidebar lazy-mount optimizations", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    sidebarMountSpy.mockReset();
    sidebarRenderProps.current = null;
    pathnameRef.current = "/ask";
    prefetchMock.mockReset();

    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })),
    );

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("splits .hljs CSS rules out of globals.css into viewers/markdown/hljs.css imported on demand by highlight.ts", () => {
    const globalsCss = readSrc("app/globals.css");
    const hljsCss = readSrc("components/viewers/markdown/hljs.css");
    const highlightTs = readSrc("components/viewers/markdown/highlight.ts");

    // 1) globals.css no longer emits any .hljs rule blocks while preserving glass-system invariants
    expect(globalsCss).not.toMatch(/^\s*\.hljs\s*\{/m);
    expect(globalsCss).not.toMatch(/^\s*html\[data-theme="dark"\]\s+\.hljs-comment/m);
    expect(globalsCss).not.toMatch(/^\s*\.hljs-emphasis\s*\{/m);
    expect(globalsCss).toContain('html[data-glass="on"] .memento-glass-chrome');
    expect(globalsCss).toContain("color-mix(in srgb, var(--aurora-surface-solid) 95%, transparent)");

    // 2) hljs.css holds the complete light + dark syntax token palette
    expect(hljsCss).toContain(".hljs {");
    expect(hljsCss).toContain(".hljs-emphasis");
    expect(hljsCss).toContain('html[data-theme="light"] .hljs-keyword');
    expect(hljsCss).toContain('html[data-theme="dark"] .hljs-keyword');
    expect(hljsCss).toContain('html:not([data-theme="dark"]) .hljs-comment');
    expect(hljsCss).toContain('html[data-theme="dark"] .hljs-addition');

    // 3) highlight.ts imports ./hljs.css so MarkdownViewer, ConfigViewer, OfficeDocViewer load it on demand
    expect(highlightTs).toMatch(/^import "\.\/hljs\.css";/m);
  });

  it("eliminates the /ask AskMessageList serial waterfall with a singleton preloader triggered in ask/page.tsx", async () => {
    const headerListSrc = readSrc("components/ask/AskMainHeaderAndList.tsx");
    const askPageSrc = readSrc("app/ask/page.tsx");

    expect(headerListSrc).toContain("export const loadAskMessageList");
    expect(headerListSrc).toContain("export function preloadAskMessageList");
    expect(headerListSrc).toContain("loadAskMessageList().then((m) => m.AskMessageList)");
    expect(askPageSrc).toContain("preloadAskMessageList");
    expect(askPageSrc).toContain("void preloadAskMessageList()");

    // Singleton deduplication: consecutive preload calls return the exact same Promise
    const p1 = preloadAskMessageList();
    const p2 = preloadAskMessageList();
    expect(p1).toBe(p2);
    await p1;
  });

  it("keeps AskTopBar slim by lazy-splitting AskTopBarRemoteMenu and mounting its portal only when opened", async () => {
    const topBarSrc = readSrc("components/ask/AskTopBar.tsx");
    expect(topBarSrc).toContain('dynamic(() => import("./AskTopBarRemoteMenu"), { ssr: false })');
    expect(topBarSrc).not.toContain('from "react-dom"');
    expect(topBarSrc).not.toContain("PlatformGlyph");
    expect(topBarSrc).not.toContain("readRecentRemoteDeviceIds");
    expect(topBarSrc).not.toContain("buildRemoteDesktopHref");

    const navigated: string[] = [];
    (window as unknown as { __memento_navigate?: (href: string) => void }).__memento_navigate = (href) => {
      navigated.push(href);
    };

    try {
      await act(async () => {
        root.render(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(AskTopBar, {
              conversationCount: 2,
              turnCount: 1,
              activeConversationId: "conv-1",
              title: "测试",
              agent: { id: "claude_code", name: "Claude Code", brandId: "claude_code" },
              agentColor: "#D97757",
              executionMode: "claude",
              selectedDevice: "mac-mini",
              quotasData: null,
              selecting: false,
              onOpenHistory: vi.fn(),
              onOpenQuota: vi.fn(),
              onNewChat: vi.fn(),
              onToggleSelectTurns: vi.fn(),
              onExportMarkdown: vi.fn(),
              onShare: vi.fn(),
            }),
          ),
        );
      });

      // Cold start: popover portal is NOT mounted
      expect(document.body.querySelector('[data-testid="ask-remote-desktop-popover"]')).toBeNull();

      // Open remote menu -> lazy chunk loads and mounts portal popover into document.body
      const rdBtn = host.querySelector<HTMLButtonElement>('[data-testid="ask-remote-desktop-btn"]');
      expect(rdBtn).not.toBeNull();
      await act(async () => {
        rdBtn!.click();
      });

      for (let i = 0; i < 20 && !document.body.querySelector('[data-testid="ask-remote-desktop-popover"]'); i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
      }
      expect(document.body.querySelector('[data-testid="ask-remote-desktop-popover"]')).not.toBeNull();

      const deviceBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="ask-rd-device-mac-mini"]');
      expect(deviceBtn).not.toBeNull();
      const manageAll = document.body.querySelector<HTMLButtonElement>('[data-testid="ask-rd-manage-all"]');
      expect(manageAll).not.toBeNull();
      await act(async () => {
        manageAll!.click();
      });
      expect(navigated).toEqual(["/devices"]);
    } finally {
      delete (window as unknown as { __memento_navigate?: (href: string) => void }).__memento_navigate;
    }
  });

  it("extracts idle route prewarming into zero-DOM MobileRoutePrewarmer and re-exports getIdlePrewarmRoutes from Sidebar", async () => {
    expect(getSidebarReexportedRoutes).toBe(getPrewarmerRoutes);
    expect(getPrewarmerRoutes(true, "/ask")).toEqual(["/memory", "/daily", "/inbox", "/profile"]);
    expect(getPrewarmerRoutes(false, "/ask")).toEqual(["/app", "/inbox", "/projects", "/memory"]);

    const sidebarSrc = readSrc("components/layout/Sidebar.tsx");
    expect(sidebarSrc).toContain('export { getIdlePrewarmRoutes } from "@/components/layout/MobileRoutePrewarmer"');
    expect(sidebarSrc).not.toContain("requestIdleCallback");

    await act(async () => {
      root.render(React.createElement(MobileRoutePrewarmer));
    });
    expect(host.innerHTML).toBe("");
  });

  it("skips mounting Sidebar on mobile cold start (<1024px) until drawer opens, while mounting immediately on desktop (>=1024px)", async () => {
    // 1) Mobile cold start (< 1024px): Sidebar is NOT mounted at all
    const mm = stubMatchMedia(false);
    await act(async () => {
      root.render(
        React.createElement(
          Shell,
          { locale: "zh-CN", onLocaleChange: vi.fn() },
          React.createElement("div", { "data-testid": "page-content" }, "hello"),
        ),
      );
    });

    expect(host.querySelector('[data-testid="page-content"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="lazy-sidebar-probe"]')).toBeNull();
    expect(sidebarMountSpy).not.toHaveBeenCalled();

    // Opening drawer via memento_toggle_sidebar mounts Sidebar on demand with open=true
    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento_toggle_sidebar"));
    });
    const mountedSidebar = host.querySelector('[data-testid="lazy-sidebar-probe"]');
    expect(mountedSidebar).not.toBeNull();
    expect(mountedSidebar?.getAttribute("data-open")).toBe("true");
    expect(sidebarMountSpy).toHaveBeenCalledTimes(1);

    // Closing drawer transitions open=false without unmounting abruptly mid-transition
    const closeBtn = host.querySelector<HTMLButtonElement>('[data-testid="close-sidebar-probe"]');
    await act(async () => {
      closeBtn!.click();
    });
    expect(host.querySelector('[data-testid="lazy-sidebar-probe"]')?.getAttribute("data-open")).toBe("false");

    // 2) Desktop cold start (>= 1024px): Sidebar mounts immediately on first render with zero flash
    act(() => root.unmount());
    sidebarMountSpy.mockReset();
    mm.setMatches(true);
    root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          Shell,
          { locale: "zh-CN", onLocaleChange: vi.fn() },
          React.createElement("div", { "data-testid": "page-content" }, "desktop"),
        ),
      );
    });
    expect(host.querySelector('[data-testid="lazy-sidebar-probe"]')).not.toBeNull();
    expect(sidebarMountSpy).toHaveBeenCalledTimes(1);
  });
});
