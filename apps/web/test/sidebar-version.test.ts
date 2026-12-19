// @vitest-environment happy-dom
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { authFetchMock, desktopRef } = vi.hoisted(() => ({
  authFetchMock: vi.fn(),
  desktopRef: {
    current: null as null | {
      info: () => Promise<{ version: string; platform: string }>;
      onUpdateProgress?: () => () => void;
    },
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/ask",
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) =>
    React.createElement("a", { href, ...props }, children),
}));
vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn() }),
}));
vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => Boolean(desktopRef.current),
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));
vi.mock("@/lib/desktop", () => ({ desktop: () => desktopRef.current }));
vi.mock("@/components/UserMenu", () => ({ UserMenu: () => React.createElement("div", { "data-testid": "user-menu" }) }));
vi.mock("@/lib/ask/device-polling", () => ({ subscribeDeviceWakeups: () => () => {} }));
vi.mock("@/lib/api-client", () => ({
  getApiBase: () => "https://mem.ihasy.com",
  authFetch: (...args: unknown[]) => authFetchMock(...args),
  api: {
    getDevicesFresh: vi.fn().mockResolvedValue([]),
    getTodos: vi.fn().mockResolvedValue({ counts: { open: 0 } }),
    listProjects: vi.fn().mockResolvedValue([]),
    getDevices: vi.fn().mockResolvedValue([]),
  },
}));

import Sidebar, { formatVersionTag, parseMobileAppVersion } from "../src/components/layout/Sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("sidebar client version resolution", () => {
  const origUserAgent = navigator.userAgent;

  beforeEach(() => {
    authFetchMock.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ has_update: true, latest_version: "9.9.9" }),
    });
    desktopRef.current = null;
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: origUserAgent });
    vi.unstubAllGlobals();
  });

  it("parses the real installed mobile app version from MementoMobile/<version> UA", () => {
    expect(
      parseMobileAppVersion(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 MementoMobile/1.0.172",
      ),
    ).toBe("1.0.172");
    expect(
      parseMobileAppVersion(
        "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36 MementoMobile/1.0.175",
      ),
    ).toBe("1.0.175");
    expect(parseMobileAppVersion("Mozilla/5.0 MementoMobile/0")).toBeNull();
    expect(parseMobileAppVersion("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBeNull();
    expect(parseMobileAppVersion(undefined)).toBeNull();
  });

  it("normalizes version labels with a single v prefix", () => {
    expect(formatVersionTag("1.0.172")).toBe("v1.0.172");
    expect(formatVersionTag("v1.0.172")).toBe("v1.0.172");
    expect(formatVersionTag(" 1.0.172 ")).toBe("v1.0.172");
  });

  it("reads mobile UA version and restricts desktop update checks to Electron", async () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 MementoMobile/1.0.172",
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // Mobile WebView (no Electron desktop bridge): shows parsed mobile UA version and NEVER triggers desktop updater check
      await act(async () => {
        root.render(React.createElement(Sidebar, { open: true, onClose: vi.fn() }));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(host.textContent).toContain("v1.0.172");
      expect(authFetchMock).not.toHaveBeenCalled();

      // Electron desktop client: calls desktop.info() and triggers /api/system/update/check
      desktopRef.current = {
        info: async () => ({ version: "1.0.218", platform: "darwin" }),
      };
      act(() => root.unmount());
      const root2 = createRoot(host);
      try {
        await act(async () => {
          root2.render(React.createElement(Sidebar, { open: true, onClose: vi.fn() }));
        });
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(authFetchMock).toHaveBeenCalledWith(
          expect.stringContaining("/api/system/update/check?platform=darwin&version=1.0.218"),
        );
        expect(host.textContent).toContain("v1.0.218");
      } finally {
        act(() => root2.unmount());
      }
    } finally {
      host.remove();
    }
  });

  it("keeps apps/web/package.json version synced with desktop/mobile release version", () => {
    const webPkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as { version: string };
    const desktopPkgPath = join(__dirname, "../../desktop/package.json");
    const mobilePkgPath = join(__dirname, "../../mobile/package.json");
    if (existsSync(desktopPkgPath)) {
      const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf8")) as { version: string };
      expect(webPkg.version).toBe(desktopPkg.version);
    }
    if (existsSync(mobilePkgPath)) {
      const mobilePkg = JSON.parse(readFileSync(mobilePkgPath, "utf8")) as { version: string };
      expect(webPkg.version).toBe(mobilePkg.version);
    }
  });
});
