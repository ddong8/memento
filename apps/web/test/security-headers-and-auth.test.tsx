// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";
import {
  SiSinaweibo,
  SiWechat,
  SiXiaohongshu,
  SiZhihu,
} from "../src/components/icons/BrandIcons";
import { clearAllAskCaches, registerAskMemoryCacheResetter } from "../src/lib/ask/cache";

const loginMock = vi.hoisted(() => vi.fn());
const getMeMock = vi.hoisted(() => vi.fn());
const refreshTokenMock = vi.hoisted(() => vi.fn());
const registerMock = vi.hoisted(() => vi.fn());
const getRegistrationModeMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  usePathname: () => "/auth/login",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/lib/api/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/auth")>();
  return {
    ...actual,
    authApi: {
      ...actual.authApi,
      login: loginMock,
      getMe: getMeMock,
      refreshToken: refreshTokenMock,
      register: registerMock,
      getRegistrationMode: getRegistrationModeMock,
    },
  };
});

vi.mock("@/lib/api-client", () => ({
  getApiBase: () => "https://mem.ihasy.com",
  openServerSwitchModal: vi.fn(),
  api: {
    login: loginMock,
    getMe: getMeMock,
    refreshToken: refreshTokenMock,
    register: registerMock,
    getRegistrationMode: getRegistrationModeMock,
  },
  invalidateApiCache: vi.fn(),
}));

vi.mock("@/lib/native-notify", () => ({
  startNotificationFeedPoller: () => () => {},
}));

vi.mock("@/lib/video-cache", () => ({
  clearVideoCache: vi.fn(async () => {}),
}));

import { AuthProvider, useAuth } from "../src/lib/auth-context";
import RegisterPage from "../src/app/auth/register/page";
import { GithubLoginSection } from "../src/app/auth/github-login";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("next.config.ts security headers", () => {
  it("applies clickjacking, MIME sniffing, referrer, and permissions headers to all paths while keeping HTML no-cache", async () => {
    expect(typeof nextConfig.headers).toBe("function");
    const rules = await nextConfig.headers!();
    const globalRule = rules.find((r) => r.source === "/:path*");
    expect(globalRule).toBeDefined();

    const headerMap = new Map(globalRule!.headers.map((h) => [h.key, h.value]));
    expect(headerMap.get("X-Frame-Options")).toBe("DENY");
    expect(headerMap.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(headerMap.get("Content-Security-Policy")).toContain("object-src 'none'");
    expect(headerMap.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headerMap.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headerMap.get("Permissions-Policy")).toBe("camera=(self), microphone=(), geolocation=()");

    const askRule = rules.find((r) => r.source === "/ask");
    expect(askRule?.headers).toEqual([{ key: "Cache-Control", value: "no-cache, must-revalidate" }]);
  });
});

describe("auth-context removes legacy Tauri postMessage while preserving Electron IPC", () => {
  const originalParent = window.parent;
  let parentPostMessage: ReturnType<typeof vi.fn>;
  let electronSignedIn: ReturnType<typeof vi.fn>;

  const createMemoryStorage = (): Storage => {
    const store = new Map<string, string>();
    return {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => void store.delete(k),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
    };
  };

  beforeEach(() => {
    loginMock.mockReset();
    getMeMock.mockReset();
    refreshTokenMock.mockReset();
    registerMock.mockReset();
    getRegistrationModeMock.mockReset().mockResolvedValue({ mode: "open", has_any_user: true, password_login: true });
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ticket: "mt_test", expires_in: 600 }), { status: 200 })),
    );

    parentPostMessage = vi.fn();
    electronSignedIn = vi.fn(async () => {});

    window.history.replaceState(null, "", "/auth/login?embed=memento");
    sessionStorage.setItem("memento_embed", "1");
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: { postMessage: parentPostMessage },
    });
    Object.defineProperty(window, "mementoDesktop", {
      configurable: true,
      value: { isDesktop: true, auth: { signedIn: electronSignedIn } },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: originalParent,
    });
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
    vi.unstubAllGlobals();
  });

  it("never broadcasts collector_token to window.parent on login or setAccessToken, and still calls Electron signedIn IPC", async () => {
    loginMock.mockResolvedValue({ access_token: "jwt-1" });
    getMeMock.mockResolvedValue({
      id: "u1",
      email: "ada@example.com",
      name: "Ada",
      role: "owner",
      collector_token: "col-secret-token",
    });

    const authHolder: { current: ReturnType<typeof useAuth> | null } = { current: null };
    function Probe({ onAuth }: { onAuth: (ctx: ReturnType<typeof useAuth>) => void }) {
      const ctx = useAuth();
      useEffect(() => {
        onAuth(ctx);
      }, [ctx, onAuth]);
      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <AuthProvider>
            <Probe onAuth={(ctx) => { authHolder.current = ctx; }} />
          </AuthProvider>,
        );
      });

      await act(async () => {
        await authHolder.current!.login("ada@example.com", "secret");
      });
      await act(async () => {
        await authHolder.current!.setAccessToken("jwt-2");
      });

      expect(parentPostMessage).not.toHaveBeenCalled();
      expect(electronSignedIn).toHaveBeenCalledTimes(2);
      expect(electronSignedIn).toHaveBeenCalledWith("col-secret-token");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Web P1/P2 security, cache hygiene, BrandIcons, and lazy viewer guards", () => {
  const originalParent = window.parent;

  afterEach(() => {
    Object.defineProperty(window, "parent", { configurable: true, value: originalParent });
    vi.unstubAllGlobals();
  });

  it("removes all legacy Tauri postMessage markers and clears deletedConversationIds on session reset", async () => {
    const parentPostMessage = vi.fn();
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: { postMessage: parentPostMessage },
    });
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    getRegistrationModeMock.mockResolvedValue({ mode: "open", has_any_user: true, password_login: true });
    registerMock.mockResolvedValue({
      id: "u-new",
      email: "new@example.com",
      name: "New",
      role: "owner",
      status: "active",
      collector_token: "col-secret-new",
    });
    loginMock.mockResolvedValue({ access_token: "jwt-new" });
    getMeMock.mockResolvedValue({
      id: "u-new",
      email: "new@example.com",
      name: "New",
      role: "owner",
      status: "active",
      collector_token: "col-secret-new",
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <AuthProvider>
            <RegisterPage />
            <GithubLoginSection />
          </AuthProvider>,
        );
      });
      expect(parentPostMessage).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }

    // Verify registerAskMemoryCacheResetter hooks run on clearAllAskCaches() (clearing module-level deletedConversationIds)
    const deletedSet = new Set<string>(["conv-deleted-1"]);
    const unregister = registerAskMemoryCacheResetter(() => {
      deletedSet.clear();
    });
    try {
      expect(deletedSet.has("conv-deleted-1")).toBe(true);
      clearAllAskCaches();
      expect(deletedSet.size).toBe(0);
    } finally {
      unregister();
    }
  });

  it("renders lightweight SVG BrandIcons with size and className passthrough and keeps heavy viewers lazy-loaded", async () => {
    const icons = [SiWechat, SiZhihu, SiSinaweibo, SiXiaohongshu];
    for (const BrandIcon of icons) {
      const html = renderToString(<BrandIcon size={18} className="text-emerald-500" />);
      expect(html).toContain("<svg");
      expect(html).toContain('viewBox="0 0 24 24"');
      expect(html).toContain('width="18"');
      expect(html).toContain('height="18"');
      expect(html).toContain('class="text-emerald-500"');
      expect(html).toContain("<path");
    }

    // Verify ConfigViewer and OfficeDocViewer are NOT statically imported by DocumentViewClient or MediaInspectorPanel
    vi.resetModules();
    const poison = (name: string) => () => {
      throw new Error(`Forbidden eager static import: ${name}`);
    };
    vi.doMock("@/components/viewers/ConfigViewer", poison("ConfigViewer"));
    vi.doMock("@/components/viewers/OfficeDocViewer", poison("OfficeDocViewer"));

    try {
      const docClientMod = await import("@/components/documents/DocumentViewClient");
      expect(typeof docClientMod.DocumentViewClient).toBe("function");
      const inspectorMod = await import("@/components/viewers/MediaInspectorPanel");
      expect(typeof inspectorMod.MediaInspectorPanel).toBe("function");
    } finally {
      vi.doUnmock("@/components/viewers/ConfigViewer");
      vi.doUnmock("@/components/viewers/OfficeDocViewer");
    }
  });
});
