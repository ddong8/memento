// @vitest-environment happy-dom
/**
 * Critical end-to-end user journey regression tests covering:
 * 1) WeChat ticket + challenge polling -> authenticated session -> logout revocation (POST /api/auth/logout)
 * 2) Auth client contract alignment with @memento/core (TokenScope / WechatTicketPayload / clampPagination)
 * 3) Share/Ask markdown rendering pipeline XSS defense combined with legitimate KaTeX & code formatting
 * 4) Full-site security headers and build route safety invariants
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canAccessAdminScope,
  clampPagination,
  isWechatTicketPayload,
  parseManagedPolicySchema,
} from "@memento/core";
import nextConfig from "../next.config";
import { authApi } from "../src/lib/api/auth";
import MarkdownViewer, { loadRehypeExtras } from "../src/components/viewers/MarkdownViewer";

const logoutMock = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const loginMock = vi.hoisted(() => vi.fn());
const getMeMock = vi.hoisted(() => vi.fn());
const replaceMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  usePathname: () => "/ask",
  useRouter: () => ({ replace: replaceMock, push: vi.fn() }),
}));

vi.mock("@/lib/api/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/auth")>();
  return {
    ...actual,
    authApi: {
      ...actual.authApi,
      login: loginMock,
      getMe: getMeMock,
      logout: logoutMock,
      refreshToken: vi.fn(),
      register: vi.fn(),
    },
  };
});

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      login: loginMock,
      getMe: getMeMock,
      logout: logoutMock,
      refreshToken: vi.fn(),
      register: vi.fn(),
    },
    invalidateApiCache: vi.fn(),
  };
});

vi.mock("@/lib/native-notify", () => ({
  startNotificationFeedPoller: () => () => {},
}));

vi.mock("@/lib/video-cache", () => ({
  clearVideoCache: vi.fn(async () => {}),
}));

import { AuthProvider, useAuth } from "../src/lib/auth-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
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
}

describe("critical path E2E journeys", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    loginMock.mockReset();
    getMeMock.mockReset();
    logoutMock.mockReset();
    logoutMock.mockResolvedValue({ ok: true });
    replaceMock.mockReset();
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("sessionStorage", createMemoryStorage());
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
  });

  it("completes WeChat ticket + challenge polling -> auth session -> logout revocation E2E", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/auth/wechat/ticket")) {
        return new Response(
          JSON.stringify({
            ticket: "654321",
            challenge: "ch-192bit-secret-token",
            nonce: "ch-192bit-secret-token",
            expires_in: 300,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/auth/wechat/poll")) {
        expect(url).toContain("ticket=654321");
        expect(url).toContain("challenge=ch-192bit-secret-token");
        return new Response(
          JSON.stringify({
            status: "success",
            access_token: "jwt-wechat-session-1",
            user_id: "u-e2e-1",
            role: "member",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const ticketPayload = await authApi.getWechatTicket();
    expect(isWechatTicketPayload(ticketPayload)).toBe(true);
    const poll = await authApi.pollWechatTicket(ticketPayload.ticket, ticketPayload.challenge);
    expect(poll.status).toBe("success");
    expect(poll.access_token).toBe("jwt-wechat-session-1");
    expect(requestedUrls.some((u) => u.includes("challenge=ch-192bit-secret-token"))).toBe(true);

    // Hydrate AuthProvider with the issued token, then log out and confirm server-side revocation fires
    getMeMock.mockResolvedValue({
      id: "u-e2e-1",
      email: "e2e@example.com",
      name: "E2E User",
      role: "member",
      collector_token: "ct-e2e-1",
    });

    let ctxRef: ReturnType<typeof useAuth> | null = null;
    function Harness() {
      const ctx = useAuth();
      useEffect(() => {
        ctxRef = ctx;
      }, [ctx]);
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <AuthProvider>
            <Harness />
          </AuthProvider>,
        );
      });

      await act(async () => {
        await ctxRef!.setAccessToken("jwt-wechat-session-1");
      });
      expect(localStorage.getItem("dr_token")).toBe("jwt-wechat-session-1");

      await act(async () => {
        ctxRef!.logout();
      });

      expect(logoutMock).toHaveBeenCalledWith("jwt-wechat-session-1");
      expect(localStorage.getItem("dr_token")).toBeNull();
      expect(replaceMock).toHaveBeenCalledWith("/auth/login");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("enforces shared @memento/core RBAC scope, pagination, and managed-policy contracts", () => {
    expect(canAccessAdminScope("owner", "full")).toBe(true);
    expect(canAccessAdminScope("owner", "collector_exchange")).toBe(false);
    expect(canAccessAdminScope("admin", "collector_exchange")).toBe(false);
    expect(canAccessAdminScope("member", "full")).toBe(false);

    expect(clampPagination({ limit: 999_999, offset: -50 }, { maxLimit: 200 })).toEqual({
      limit: 200,
      offset: 0,
    });

    const parsed = parseManagedPolicySchema({
      server_url: "https://mem.ihasy.com",
      remote_tasks: "agent",
      allowed_roots: ["/workspace", "bad\u0000path"],
    });
    expect(parsed).toEqual({
      serverUrl: "https://mem.ihasy.com",
      remoteTasks: "agent",
      allowedRoots: ["/workspace"],
    });
  });

  it("sanitizes malicious shared markdown content end-to-end while keeping safe structure and headers", async () => {
    await loadRehypeExtras();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const maliciousShareContent = [
      "# Safe Heading",
      "",
      "<iframe srcdoc='<script>window.pwned=1</script>'></iframe>",
      "<svg onload='window.pwned=2'><script>alert(1)</script></svg>",
      "[Click](javascript:alert(3))",
      "",
      "<details><summary>Summary</summary><p>Allowed detail</p></details>",
    ].join("\n");

    try {
      await act(async () => {
        root.render(<MarkdownViewer content={maliciousShareContent} />);
      });
      // Allow async rehype-extras effect settle
      await act(async () => {
        await Promise.resolve();
      });

      expect(container.querySelector("iframe")).toBeNull();
      expect(container.querySelector("script")).toBeNull();
      expect(container.querySelector("svg")).toBeNull();
      const links = Array.from(container.querySelectorAll("a"));
      for (const a of links) {
        expect((a.getAttribute("href") || "").toLowerCase()).not.toContain("javascript:");
      }
      expect(container.textContent).toContain("Safe Heading");
      expect(container.textContent).toContain("Allowed detail");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }

    const rules = await nextConfig.headers!();
    const globalHeaders = new Map(
      (rules.find((r) => r.source === "/:path*")?.headers ?? []).map((h) => [h.key, h.value]),
    );
    expect(globalHeaders.get("X-Frame-Options")).toBe("DENY");
    expect(globalHeaders.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(globalHeaders.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
