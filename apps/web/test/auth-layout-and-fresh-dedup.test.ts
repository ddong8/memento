// @vitest-environment happy-dom
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { routerPushMock, routerReplaceMock, pathnameRef } = vi.hoisted(() => ({
  routerPushMock: vi.fn(),
  routerReplaceMock: vi.fn(),
  pathnameRef: { current: "/auth/login" },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameRef.current,
  useRouter: () => ({ push: routerPushMock, replace: routerReplaceMock }),
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...props }, children),
}));

vi.mock("@/lib/native-notify", () => ({
  startNotificationFeedPoller: () => () => {},
}));

vi.mock("@/lib/video-cache", () => ({
  clearVideoCache: vi.fn(async () => {}),
}));

import { isAuthedAppLayout } from "../src/app/client-layout";
import { api, invalidateApiCache } from "../src/lib/api-client";
import { AuthProvider, useAuth } from "../src/lib/auth-context";
import { AuroraBackdrop } from "../src/components/aurora/AuroraBackdrop";
import LoginPage from "../src/app/auth/login/page";
import RegisterPage from "../src/app/auth/register/page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createStorageMock() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  };
}

describe("first-login auth shell isolation", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    routerPushMock.mockReset();
    routerReplaceMock.mockReset();
    pathnameRef.current = "/auth/login";
    const { storage } = createStorageMock();
    vi.stubGlobal("localStorage", storage);
    invalidateApiCache();
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps plain layout on all /auth/*, landing, and share routes even after token is set", () => {
    expect(isAuthedAppLayout("/auth/login", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth/register", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth/handoff", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth/callback", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/auth", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/s", false, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/s/share-token", false, "jwt-token")).toBe(false);
  });

  it("renders authenticated app shell only on app routes with a loaded token", () => {
    expect(isAuthedAppLayout("/ask", false, "jwt-token")).toBe(true);
    expect(isAuthedAppLayout("/app", false, "jwt-token")).toBe(true);
    expect(isAuthedAppLayout("/projects", false, "jwt-token")).toBe(true);
    expect(isAuthedAppLayout("/ask", true, "jwt-token")).toBe(false);
    expect(isAuthedAppLayout("/ask", false, null)).toBe(false);
  });

  it("uses full reload after login/register and defers setToken until desktop handoff completes", async () => {
    // 1) AuroraBackdrop must render zero expensive CSS filter: blur(...) passes
    const backdropHtml = renderToStaticMarkup(React.createElement(AuroraBackdrop));
    expect(backdropHtml).not.toContain("blur(");

    // 2) AuthProvider.login awaits desktop signedIn IPC BEFORE publishing token, and LoginPage uses window.location.replace (not router.push)
    let releaseDesktopSignedIn!: () => void;
    const desktopSignedInGate = new Promise<void>((resolve) => {
      releaseDesktopSignedIn = resolve;
    });
    const signedInSpy = vi.fn(() => desktopSignedInGate);
    Object.defineProperty(window, "mementoDesktop", {
      configurable: true,
      value: { isDesktop: true, auth: { signedIn: signedInSpy } },
    });

    const locationReplaceSpy = vi.fn();
    const origLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...origLocation,
        href: "https://mem.ihasy.com/auth/login?next=%2Fprojects",
        origin: "https://mem.ihasy.com",
        pathname: "/auth/login",
        search: "?next=%2Fprojects",
        replace: locationReplaceSpy,
      },
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/registration-mode") || url.includes("/api/auth/options")) {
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
      if (url.includes("/api/auth/login")) {
        return new Response(JSON.stringify({ access_token: "jwt-after-handoff" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/auth/me")) {
        return new Response(
          JSON.stringify({
            id: "u1",
            email: "ada@example.com",
            name: "Ada",
            role: "owner",
            status: "active",
            collector_token: "col-tok-1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/auth/register")) {
        return new Response(
          JSON.stringify({
            id: "u2",
            email: "new@example.com",
            name: "New",
            role: "owner",
            status: "active",
            collector_token: "col-tok-2",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/auth/media-ticket")) {
        const ticket = "header." + Buffer.from(JSON.stringify({ scope: "media_ticket" })).toString("base64url") + ".sig";
        return new Response(JSON.stringify({ ticket, expires_in: 600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const observedTokens: Array<string | null> = [];
    function TokenObserver() {
      const { token } = useAuth();
      useEffect(() => {
        observedTokens.push(token);
      }, [token]);
      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          React.createElement(
            AuthProvider,
            null,
            React.createElement(TokenObserver),
            React.createElement(LoginPage),
          ),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      const emailInput = host.querySelector<HTMLInputElement>('input[type="email"]');
      const passInput = host.querySelector<HTMLInputElement>('input[type="password"]');
      const form = host.querySelector("form");
      expect(emailInput).not.toBeNull();
      expect(passInput).not.toBeNull();
      expect(form).not.toBeNull();

      const setInputValue = (el: HTMLInputElement, val: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };

      await act(async () => {
        setInputValue(emailInput!, "ada@example.com");
        setInputValue(passInput!, "secret123");
      });

      // Submit login: desktop signedIn is pending -> token MUST NOT be published yet!
      await act(async () => {
        form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(signedInSpy).toHaveBeenCalledWith("col-tok-1");
      expect(observedTokens.every((t) => t === null)).toBe(true);
      expect(locationReplaceSpy).not.toHaveBeenCalled();

      // Now complete desktop handoff -> token publishes and LoginPage triggers full reload to /projects
      await act(async () => {
        releaseDesktopSignedIn();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(observedTokens[observedTokens.length - 1]).toBe("jwt-after-handoff");
      expect(locationReplaceSpy).toHaveBeenCalledWith("/projects");
      expect(routerPushMock).not.toHaveBeenCalled();

      // 3) RegisterPage with an already-signed-in token navigates via window.location.replace("/ask"), never router.replace
      locationReplaceSpy.mockClear();
      routerReplaceMock.mockClear();
      pathnameRef.current = "/auth/register";
      await act(async () => {
        root.render(React.createElement(AuthProvider, null, React.createElement(RegisterPage)));
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(locationReplaceSpy).toHaveBeenCalledWith("/ask");
      expect(routerReplaceMock).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      Object.defineProperty(window, "location", { configurable: true, value: origLocation });
    }
  });
});

describe("fresh GET in-flight deduplication for HTTP/1.1 standalone", () => {
  const originalFetch = globalThis.fetch;
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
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
    invalidateApiCache();
    localStorage.setItem("dr_token", "test-jwt");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    store.clear();
    vi.unstubAllGlobals();
  });

  it("collapses concurrent getDevicesFresh and getDevices calls into a single network request", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      await gate;
      return new Response(JSON.stringify([{ id: "d1", device_id: "d1", name: "Mac", online: true }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const p1 = api.getDevicesFresh();
    const p2 = api.getDevicesFresh();
    const p3 = api.getDevicesFresh();
    const p4 = api.getDevices();

    release();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(calls).toBe(1);
    expect(r1).toHaveLength(1);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(r4).toEqual(r1);

    // Subsequent cached read reuses the fresh payload
    const r5 = await api.getDevices();
    expect(calls).toBe(1);
    expect(r5).toEqual(r1);

    // Within the 1.5s coalescing window, another fresh call reuses the just-landed payload
    const r5b = await api.getDevicesFresh();
    expect(calls).toBe(1);
    expect(r5b).toEqual(r1);

    // Once invalidated (e.g. SSE device_status), a fresh call fetches again immediately
    invalidateApiCache("/api/devices");
    const p6 = api.getDevicesFresh();
    const r6 = await p6;
    expect(calls).toBe(2);
    expect(r6).toEqual(r1);
  });
});
