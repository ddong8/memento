// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// "单机版，手机登录时没有二维码可扫" (2026-12-03): the pairing QR was three clicks deep inside 切换服务器.
// In 单机模式 the user menu opens it directly in its own window; on a server it explains phones just sign in.
const bridge = {
  isStandalone: true,
  status: vi.fn(async () => ({ isStandalone: bridge.isStandalone })),
  createPair: vi.fn(async () => ({ ok: true, pairUrl: "memento://pair?v=1&code=ABC123", expiresIn: 90 })),
};
vi.mock("next/link", () => ({ default: ({ href, children, ...p }: { href: string; children: React.ReactNode }) => <a href={href} {...p}>{children}</a> }));
vi.mock("next/navigation", () => ({ usePathname: () => "/app" }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { name: "Ada", email: "ada@example.com", role: "owner" }, logout: vi.fn() }) }));
vi.mock("@/lib/i18n", () => ({
  locales: { "zh-CN": { label: "中文" } },
  useI18n: () => ({ locale: "zh-CN", setLocale: vi.fn(), t: { profile: { title: "个人设置", tabs: {}, logout: "退出登录" }, nav: {}, serverSwitch: { title: "切换服务器" } } }),
}));
vi.mock("@/lib/theme-context", () => ({ useTheme: () => ({ skin: "aurora", theme: "light", setSkin: vi.fn() }) }));
vi.mock("@/hooks/useClientEnv", () => ({ useIsDesktopApp: () => true }));
vi.mock("@/lib/desktop", () => ({ desktop: () => ({ isDesktop: true, mobileConnect: bridge }) }));
vi.mock("@/lib/api-client", () => ({ openServerSwitchModal: vi.fn() }));

import { UserMenu } from "../src/components/UserMenu";
import MobileConnectModal from "../src/components/server/MobileConnectModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = async () => {
  await act(async () =>
    root.render(
      <>
        <UserMenu variant="sidebar" />
        <MobileConnectModal />
      </>,
    ),
  );
  await act(async () => (host.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement).click());
};

describe("phone pairing entry", () => {
  it("in 单机模式 the user menu opens the QR window directly", async () => {
    bridge.isStandalone = true;
    await render();
    const entry = document.body.querySelector('[data-testid="user-menu-mobile-connect"]') as HTMLButtonElement;
    expect(entry).not.toBeNull();
    await act(async () => entry.click());
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-connect-modal"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="mobile-connect-panel"]')).not.toBeNull();
    expect(bridge.createPair).toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="mobile-connect-panel"] svg')).not.toBeNull();
  });

  it("on a server the menu has no QR entry, and the window (from the tray) says phones just sign in", async () => {
    bridge.isStandalone = false;
    await render();
    expect(document.body.querySelector('[data-testid="user-menu-mobile-connect"]')).toBeNull();
    await act(async () => window.dispatchEvent(new CustomEvent("memento:open-mobile-connect")));
    const modal = document.body.querySelector('[data-testid="mobile-connect-modal"]') as HTMLElement;
    expect(modal.textContent).toContain("同一个账号登录");
    expect(document.body.querySelector('[data-testid="mobile-connect-panel"]')).toBeNull();
  });
});
