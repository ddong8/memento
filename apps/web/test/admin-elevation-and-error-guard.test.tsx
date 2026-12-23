// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nContext } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import {
  isCollectorExchangeForbiddenError,
  resolveJwtTokenScope,
} from "../src/lib/media-ticket";

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), "utf-8")
      .toString("base64")
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

const authState = {
  user: { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", status: "active" },
  token: "test-jwt" as string | null,
  loading: false,
  login: vi.fn(async () => {}),
  setAccessToken: vi.fn(async () => authState.user),
};

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => authState,
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  confirmDialog: vi.fn(async () => true),
}));

import AdminClient from "../src/app/admin/AdminClient";

function renderAdmin(container: HTMLElement) {
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nContext.Provider
        value={{
          locale: "zh-CN",
          t: locales["zh-CN"].translations,
          setLocale: () => {},
        }}
      >
        <AdminClient />
      </I18nContext.Provider>,
    );
  });
  return root;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("admin console elevation gate and non-2xx crash protection", () => {
  const originalFetch = globalThis.fetch;
  const store = new Map<string, string>();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    store.clear();
    authState.user = { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", status: "active" };
    authState.token = makeJwt({ sub: "u1", role: "owner", exp: Math.floor(Date.now() / 1000) + 3600 });
    authState.loading = false;
    authState.login = vi.fn(async () => {
      authState.token = makeJwt({ sub: "u1", role: "owner", exp: Math.floor(Date.now() / 1000) + 3600 });
    });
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
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    store.clear();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("accurately resolves JWT scopes and detects collector_exchange 403 errors", () => {
    expect(resolveJwtTokenScope(makeJwt({ sub: "u1", scope: "collector_exchange" }))).toBe("collector_exchange");
    expect(resolveJwtTokenScope(makeJwt({ sub: "u1" }))).toBe("full");
    expect(resolveJwtTokenScope(makeJwt({ sub: "u1", scope: "full" }))).toBe("full");
    expect(resolveJwtTokenScope("opaque-test-token")).toBe("full");
    expect(resolveJwtTokenScope(null)).toBe("full");

    expect(
      isCollectorExchangeForbiddenError("Collector-exchanged tokens cannot access privileged endpoints", 403),
    ).toBe(true);
    expect(
      isCollectorExchangeForbiddenError(new Error("API 403: Collector-exchanged tokens cannot access privileged endpoints")),
    ).toBe(true);
    expect(isCollectorExchangeForbiddenError("Insufficient permissions", 403)).toBe(false);
    expect(
      isCollectorExchangeForbiddenError("Collector-exchanged tokens cannot access privileged endpoints", 500),
    ).toBe(false);
  });

  it("shows AdminElevationGate immediately for collector_exchange desktop sessions without crashing or hitting /api/admin/users", async () => {
    const collectorJwt = makeJwt({
      sub: "u1",
      role: "owner",
      scope: "collector_exchange",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    authState.token = collectorJwt;
    store.set("dr_token", collectorJwt);

    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/api/auth/registration-mode")) {
        return new Response(
          JSON.stringify({
            mode: "open",
            has_any_user: true,
            github_enabled: false,
            wechat_enabled: false,
            sso_enabled: false,
            password_login: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderAdmin(container);

    try {
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="admin-elevation-gate"]')).not.toBeNull();
      expect(container.textContent).toContain("请验证管理员身份");
      expect(container.textContent).toContain("owner@example.com");
      // Must NOT issue failing /api/admin/users requests while scope is collector_exchange
      expect(requestedUrls.some((u) => u.includes("/api/admin/users"))).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("falls back cleanly to AdminElevationGate (never crashing users.map) when /api/admin/users returns 403 collector-exchanged error", async () => {
    // Opaque token (simulating edge case where client couldn't pre-decode scope)
    authState.token = "opaque-token";
    store.set("dr_token", "opaque-token");

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/users")) {
        return new Response(
          JSON.stringify({ detail: "Collector-exchanged tokens cannot access privileged endpoints" }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/auth/registration-mode")) {
        return new Response(
          JSON.stringify({ mode: "open", has_any_user: true, password_login: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderAdmin(container);

    try {
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="admin-elevation-gate"]')).not.toBeNull();
      expect(container.textContent).toContain("请验证管理员身份");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("renders inline error card and recovers on retry when /api/admin/users returns HTTP 500 JSON object", async () => {
    let attempt = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/users")) {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ detail: "Database temporarily unavailable" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: "u1",
              email: "owner@example.com",
              name: "Owner",
              role: "owner",
              status: "active",
              created_at: "2026-12-01T00:00:00Z",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = renderAdmin(container);

    try {
      await flushMicrotasks();
      expect(container.textContent).toContain("Database temporarily unavailable");
      const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("重试"),
      );
      expect(retryBtn).toBeTruthy();

      await act(async () => {
        retryBtn!.click();
      });
      await flushMicrotasks();

      expect(container.textContent).toContain("owner@example.com");
      expect(attempt).toBe(2);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
