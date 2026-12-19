// @vitest-environment happy-dom
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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

const loginMock = vi.hoisted(() => vi.fn());
const getMeMock = vi.hoisted(() => vi.fn());
const refreshTokenMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  usePathname: () => "/auth/login",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/lib/api-client", () => ({
  api: {
    login: loginMock,
    getMe: getMeMock,
    refreshToken: refreshTokenMock,
    register: vi.fn(),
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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("next.config.ts security headers", () => {
  it("applies clickjacking, MIME sniffing, referrer, and permissions headers to all paths while keeping HTML no-cache", async () => {
    expect(typeof nextConfig.headers).toBe("function");
    const rules = await nextConfig.headers!();
    const globalRule = rules.find((r) => r.source === "/:path*");
    expect(globalRule).toBeDefined();

    const headerMap = new Map(globalRule!.headers.map((h) => [h.key, h.value]));
    expect(headerMap.get("X-Frame-Options")).toBe("DENY");
    expect(headerMap.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(headerMap.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headerMap.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headerMap.get("Permissions-Policy")).toBe("camera=(self), microphone=(self), geolocation=()");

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
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("sessionStorage", createMemoryStorage());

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
  it("removes all legacy Tauri postMessage markers and clears deletedConversationIds on session reset", () => {
    const authCtx = readFileSync(join(__dirname, "../src/lib/auth-context.tsx"), "utf8");
    const registerPage = readFileSync(join(__dirname, "../src/app/auth/register/page.tsx"), "utf8");
    const githubLogin = readFileSync(join(__dirname, "../src/app/auth/github-login.tsx"), "utf8");
    const askPage = readFileSync(join(__dirname, "../src/app/ask/page.tsx"), "utf8");

    for (const src of [authCtx, registerPage, githubLogin]) {
      expect(src).not.toContain("memento:token");
      expect(src).not.toContain("maybePostTokenToDesktop");
      expect(src).not.toContain("memento_embed");
      expect(src).not.toContain("window.parent.postMessage");
    }

    // F-DELETE rule symbol stays intact and is cleared on logout / account switch via registerAskMemoryCacheResetter
    expect(askPage).toContain("const deletedConversationIds = new Set<string>();");
    expect(askPage).toContain("deletedConversationIds.has(");
    expect(askPage).toMatch(/registerAskMemoryCacheResetter\(\(\) => \{[\s\S]*deletedConversationIds\.clear\(\)/);
  });

  it("renders lightweight SVG BrandIcons with size and className passthrough and zero react-icons imports", () => {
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

    const docPage = readFileSync(join(__dirname, "../src/app/documents/[id]/page.tsx"), "utf8");
    const inspector = readFileSync(join(__dirname, "../src/components/viewers/MediaInspectorPanel.tsx"), "utf8");
    expect(docPage).toContain('dynamic(() => import("@/components/viewers/ConfigViewer")');
    expect(docPage).not.toMatch(/^import ConfigViewer from/m);
    expect(inspector).toContain('import("./OfficeDocViewer")');
    expect(inspector).not.toMatch(/^import \{ OfficeDocViewer \} from/m);

    // Zero react-icons imports anywhere in apps/web/src
    const srcDir = join(__dirname, "../src");
    const reactIconHits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx|js|jsx)$/.test(entry)) {
          const text = readFileSync(full, "utf8");
          if (/["']react-icons(?:\/[^"']*)?["']/.test(text)) {
            reactIconHits.push(full.slice(srcDir.length + 1));
          }
        }
      }
    };
    walk(srcDir);
    expect(reactIconHits).toEqual([]);
  });
});
