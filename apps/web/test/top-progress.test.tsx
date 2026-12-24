// @vitest-environment happy-dom
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { pathnameRef, pushMock } = vi.hoisted(() => ({
  pathnameRef: { current: "/ask" },
  pushMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameRef.current,
  useRouter: () => ({ push: pushMock, replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    onClick,
    prefetch: _prefetch,
    ...props
  }: {
    href: string;
    children: ReactNode;
    onClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
    prefetch?: boolean;
  }) => (
    <a href={href} onClick={onClick} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/auth-context", () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAuth: () => ({ user: { id: "u1", name: "Ada", email: "ada@example.com", role: "owner" }, token: "tok", loading: false }),
}));
vi.mock("@/lib/plugins-context", () => ({ PluginProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@/lib/device-context", () => ({
  DeviceProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useDevice: () => ({ devices: [], selectedDeviceId: null, setSelectedDeviceId: vi.fn(), deviceParam: "" }),
}));
vi.mock("@/lib/theme-context", () => ({ ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("@/components/layout/Header", () => ({ default: () => <header data-testid="header" /> }));
vi.mock("@/components/agent/ActiveRunsMonitor", () => ({ default: () => null }));
vi.mock("@/components/ui/ConfirmDialog", () => ({ GlobalDialogHost: () => null }));
vi.mock("@/lib/build-update", () => ({
  watchForNewBuild: () => () => {},
  reloadIfNewBuild: () => {},
  installChunkErrorRecovery: () => () => {},
  isChunkLoadError: () => false,
  recoverFromChunkError: async () => false,
  clearSwStaticCacheBeforeReload: () => {},
  isNewBuildAvailable: () => false,
  subscribeNewBuildAvailable: () => () => {},
  applyPendingBuildUpdate: () => false,
}));
vi.mock("@/hooks/useClientEnv", () => ({ useIsDesktopApp: () => false, useIsMacDesktop: () => false, useIsClient: () => true }));
vi.mock("@/lib/desktop", () => ({ desktop: () => null }));
vi.mock("@/components/UserMenu", () => ({ UserMenu: () => <div data-testid="user-menu" /> }));
vi.mock("@/lib/ask/device-polling", () => ({ subscribeDeviceWakeups: () => () => {} }));
vi.mock("@/lib/api-client", () => ({
  getApiBase: () => "",
  authFetch: vi.fn(),
  api: {
    getDevicesFresh: vi.fn().mockResolvedValue([]),
    getTodos: vi.fn().mockResolvedValue({ counts: { open: 0 } }),
    listProjects: vi.fn().mockResolvedValue([]),
    getDevices: vi.fn().mockResolvedValue([]),
  },
}));

import ClientLayout from "../src/app/client-layout";
import Sidebar from "../src/components/layout/Sidebar";
import { LAST_ASK_CONV_KEY } from "../src/lib/ask/last-conversation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Regression guard: Web, Desktop (Electron), iOS and Android share apps/web's ClientLayout.
// A browser-style top progress bar across the top edge (removed 2026-11-28) made every client
// feel like a web page reloading and could get stuck at 80% on query-only links (?id= / ?tab=).
describe("no browser-style top progress bar", () => {
  const webRoot = resolve(__dirname, "..");
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    pushMock.mockReset();
    pathnameRef.current = "/ask";
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("does not keep TopProgressBar component or mount it in ClientLayout", async () => {
    expect(existsSync(resolve(webRoot, "src/components/layout/TopProgressBar.tsx"))).toBe(false);

    await act(async () => {
      root.render(
        <ClientLayout>
          <div data-testid="page-body">hello</div>
        </ClientLayout>,
      );
    });

    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="page-body"]')).not.toBeNull();
    });
    expect(document.body.querySelector('[role="progressbar"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain("top-progress");
  });

  it("does not dispatch memento:route-start from Sidebar and strips query params before comparing path", async () => {
    const routeStartSpy = vi.fn();
    window.addEventListener("memento:route-start", routeStartSpy);
    localStorage.setItem(LAST_ASK_CONV_KEY, "conv-123");
    pathnameRef.current = "/ask";

    try {
      await act(async () => {
        root.render(<Sidebar open={true} onClose={vi.fn()} />);
      });

      // Clicking AI 执事 (/ask?id=conv-123) while already on /ask matches after stripping ?id= and prevents redundant navigation
      const links = Array.from(host.querySelectorAll("a"));
      const askLink = links.find((a) => a.getAttribute("href") === "/ask?id=conv-123");
      expect(askLink).toBeDefined();
      const samePathEvt = new MouseEvent("click", { bubbles: true, cancelable: true });
      await act(async () => {
        askLink!.dispatchEvent(samePathEvt);
      });
      expect(samePathEvt.defaultPrevented).toBe(true);
      expect(pushMock).not.toHaveBeenCalled();

      // Clicking a different route link never dispatches the removed memento:route-start event
      const otherLink = links.find((a) => a.getAttribute("href") === "/memory");
      expect(otherLink).toBeDefined();
      await act(async () => {
        otherLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      expect(routeStartSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("memento:route-start", routeStartSpy);
    }
  });
});
