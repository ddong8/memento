import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch, isPublicSharePathname } from "../src/lib/server-endpoint";
import { apiFetch } from "../src/lib/api/http";
import { directMediaUrl, viaRelay } from "../src/lib/p2p";
import { resolveMediaUrl } from "../src/components/viewers/media-utils";

describe("public share page (/s/*) auth-redirect & media stream guards", () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = globalThis.localStorage;
  const originalRTC = (globalThis as Record<string, unknown>).RTCPeerConnection;

  let assignMock: ReturnType<typeof vi.fn>;
  let store: Map<string, string>;

  function installMockBrowser(pathname: string, token?: string) {
    assignMock = vi.fn();
    store = new Map<string, string>();
    if (token) store.set("dr_token", token);

    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    };

    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        location: {
          origin: "https://mem.ihasy.com",
          protocol: "https:",
          host: "mem.ihasy.com",
          hostname: "mem.ihasy.com",
          href: `https://mem.ihasy.com${pathname}`,
          pathname,
          search: "",
          assign: assignMock,
        },
        localStorage: storage,
        dispatchEvent: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MicroMessenger/3.9.10",
        serviceWorker: {
          controller: {},
          addEventListener: vi.fn(),
        },
      },
      configurable: true,
      writable: true,
    });
    (globalThis as Record<string, unknown>).RTCPeerConnection = vi.fn();
  }

  beforeEach(() => {
    installMockBrowser("/s/l7khsxngjcpfwsrjq6efh6mt5igslmypo2lxm3y");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, "fetch", { value: originalFetch, configurable: true, writable: true });
    Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
    (globalThis as Record<string, unknown>).RTCPeerConnection = originalRTC;
  });

  it("identifies /s and /s/<token> as public share routes", () => {
    expect(isPublicSharePathname("/s")).toBe(true);
    expect(isPublicSharePathname("/s/abc123")).toBe(true);
    expect(isPublicSharePathname("/ask")).toBe(false);
    expect(isPublicSharePathname("/settings")).toBe(false);
    expect(isPublicSharePathname("/studio")).toBe(false);
  });

  it("never redirects to /auth/login when authFetch or apiFetch receives 401 on /s/<token>", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "Not authenticated" }), { status: 401 }));
    Object.defineProperty(globalThis, "fetch", { value: fetchMock, configurable: true, writable: true });

    const r1 = await authFetch("https://mem.ihasy.com/api/devices/auto/files/locate?path=%2FUsers%2Fa%2Fb.png");
    expect(r1.status).toBe(401);
    expect(assignMock).not.toHaveBeenCalled();

    await expect(apiFetch("/api/auth/me")).rejects.toThrow("Unauthorized");
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("still redirects to /auth/login when authFetch receives 401 on authenticated app routes like /ask", async () => {
    installMockBrowser("/ask", "expired-jwt");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: "Expired" }), { status: 401 }));
    Object.defineProperty(globalThis, "fetch", { value: fetchMock, configurable: true, writable: true });

    await authFetch("https://mem.ihasy.com/api/devices");
    expect(assignMock).toHaveBeenCalledTimes(1);
    expect(String(assignMock.mock.calls[0]?.[0] ?? "")).toContain("/auth/login");
  });

  it("skips WebRTC /files/locate probe in PC WeChat on /s/<token>, when unauthenticated, or for share-signed stream URLs", async () => {
    const fetchMock = vi.fn();
    Object.defineProperty(globalThis, "fetch", { value: fetchMock, configurable: true, writable: true });

    const unsignedRelay = "https://mem.ihasy.com/api/devices/auto/files/stream/chart.png?path=%2FUsers%2Fa%2Fchart.png";
    expect(viaRelay({ playUrl: unsignedRelay, relayUrl: unsignedRelay })).toBe(false);
    expect(await directMediaUrl(unsignedRelay)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Even when logged in on /ask, a share-signed stream URL must not trigger /files/locate
    installMockBrowser("/ask", "valid-jwt");
    const signedShareRelay =
      "https://mem.ihasy.com/api/devices/dev-mac/files/stream/chart.png?path=%2FUsers%2Fa%2Fchart.png&share_token=tok&file_exp=9999999999&file_sig=abcd";
    expect(viaRelay({ playUrl: signedShareRelay, relayUrl: signedShareRelay })).toBe(false);
    expect(await directMediaUrl(signedShareRelay)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves signed /api/devices/.../files/stream URLs cleanly without classifying them as local disk paths", () => {
    const signedPath =
      "/api/devices/memento-mac-1/files/stream/token_usage_dashboard.png?path=%2FUsers%2Fhaixingdong%2Ftoken_usage_dashboard.png&share_token=pubtok&file_exp=1800000000&file_sig=0123456789abcdef";
    const resolved = resolveMediaUrl(signedPath);
    expect(resolved.isLocal).toBe(false);
    expect(resolved.relayUrl).toBeUndefined();
    expect(resolved.filename).toBe("token_usage_dashboard.png");
    expect(resolved.playUrl).toBe(`https://mem.ihasy.com${signedPath}`);
    expect(resolved.downloadUrl).toBe(`https://mem.ihasy.com${signedPath}`);
  });
});
