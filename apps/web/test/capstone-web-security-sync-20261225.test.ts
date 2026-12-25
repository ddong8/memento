// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import React, { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB_ROOT = path.resolve(__dirname, "..");
const readWebFile = (rel: string) => fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");

function makeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => void store.delete(k),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
    } as Storage,
  };
}

function dispatchStorageEvent(init: { key: string | null; oldValue?: string | null; newValue?: string | null }) {
  const ev = new Event("storage") as StorageEvent;
  Object.defineProperty(ev, "key", { value: init.key });
  Object.defineProperty(ev, "oldValue", { value: init.oldValue ?? null });
  Object.defineProperty(ev, "newValue", { value: init.newValue ?? null });
  window.dispatchEvent(ev);
}

describe("Capstone Round 10 (1): Cross-tab auth storage sync & lazy video-cache import", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("auth-context has no static import of video-cache and clears memory state/caches on cross-tab logout, account switch, and server switch", async () => {
    const authSrc = readWebFile("src/lib/auth-context.tsx");
    expect(authSrc).not.toMatch(/^\s*import\s+[^;\n]*from\s+["']\.\/video-cache["']/m);
    expect(authSrc).toContain('import("./video-cache")');

    vi.resetModules();
    const resetLiveEventsSpy = vi.fn();
    const wakeLiveEventsSpy = vi.fn();
    const clearVideoCacheSpy = vi.fn(async () => {});
    const invalidateApiCacheSpy = vi.fn();
    const clearMediaTicketSpy = vi.fn();
    const ensureMediaTicketSpy = vi.fn(async () => null);
    const askMemoryCleanupSpy = vi.fn();

    vi.doMock("next/navigation", () => ({
      usePathname: () => "/ask",
      useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
    }));
    vi.doMock("@/lib/live-events", () => ({
      resetLiveEvents: resetLiveEventsSpy,
      wakeLiveEvents: wakeLiveEventsSpy,
    }));
    vi.doMock("@/lib/video-cache", () => ({
      clearVideoCache: clearVideoCacheSpy,
    }));
    vi.doMock("@/lib/api/http", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/lib/api/http")>();
      return {
        ...actual,
        invalidateApiCache: (...args: Parameters<typeof actual.invalidateApiCache>) => {
          invalidateApiCacheSpy(...args);
          return actual.invalidateApiCache(...args);
        },
      };
    });
    vi.doMock("@/lib/media-ticket", () => ({
      clearMediaTicket: clearMediaTicketSpy,
      ensureMediaTicket: ensureMediaTicketSpy,
      startMediaTicketRenewal: () => () => {},
    }));
    vi.doMock("@/lib/native-notify", () => ({
      startNotificationFeedPoller: () => () => {},
    }));

    const { store, storage } = createMemoryStorage();
    const nowSec = Math.floor(Date.now() / 1000);
    const jwtA1 = makeJwt({ sub: "user-a", iat: nowSec - 60, exp: nowSec + 3600 });
    const jwtA2 = makeJwt({ sub: "user-a", iat: nowSec, exp: nowSec + 7200 });
    const jwtB = makeJwt({ sub: "user-b", iat: nowSec, exp: nowSec + 7200 });

    store.set("dr_token", jwtA1);
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("/api/auth/me")) {
          const auth = (init?.headers as Record<string, string>)?.Authorization || "";
          if (auth.includes(jwtB)) {
            return new Response(
              JSON.stringify({ id: "user-b", email: "b@example.com", name: "User B", role: "member", status: "active" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({ id: "user-a", email: "a@example.com", name: "User A", role: "owner", status: "active" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );

    const { registerAskCacheCleanup } = await import("../src/lib/ask/cache-reset");
    const unregisterAskCleanup = registerAskCacheCleanup(askMemoryCleanupSpy);
    const { AuthProvider, useAuth } = await import("../src/lib/auth-context");

    const observed: { userId: string | null; token: string | null } = { userId: null, token: null };
    function Probe() {
      const ctx = useAuth();
      useEffect(() => {
        observed.userId = ctx.user?.id ?? null;
        observed.token = ctx.token;
      }, [ctx.user, ctx.token]);
      return null;
    }

    const apiBaseChangedSpy = vi.fn();
    window.addEventListener("memento_api_base_changed", apiBaseChangedSpy);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
      });
      await vi.waitFor(() => {
        expect(observed.userId).toBe("user-a");
      });

      // 1) Same-account token rotation in peer tab updates token smoothly without flushing user state
      invalidateApiCacheSpy.mockClear();
      askMemoryCleanupSpy.mockClear();
      resetLiveEventsSpy.mockClear();
      store.set("dr_token", jwtA2);
      await act(async () => {
        dispatchStorageEvent({ key: "dr_token", oldValue: jwtA1, newValue: jwtA2 });
      });
      expect(observed.token).toBe(jwtA2);
      expect(observed.userId).toBe("user-a");
      expect(invalidateApiCacheSpy).not.toHaveBeenCalled();
      expect(askMemoryCleanupSpy).not.toHaveBeenCalled();

      // 2) Account switch in peer tab (user-a -> user-b) flushes caches/live stream and rehydrates user-b
      store.set("dr_token", jwtB);
      await act(async () => {
        dispatchStorageEvent({ key: "dr_token", oldValue: jwtA2, newValue: jwtB });
      });
      await vi.waitFor(() => {
        expect(observed.userId).toBe("user-b");
      });
      expect(observed.token).toBe(jwtB);
      expect(invalidateApiCacheSpy).toHaveBeenCalled();
      expect(clearMediaTicketSpy).toHaveBeenCalled();
      expect(askMemoryCleanupSpy).toHaveBeenCalled();
      expect(resetLiveEventsSpy).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(clearVideoCacheSpy).toHaveBeenCalled();
      });

      // 3) Server switch in peer tab flushes caches, emits memento_api_base_changed, and clears auth when token removed
      invalidateApiCacheSpy.mockClear();
      askMemoryCleanupSpy.mockClear();
      apiBaseChangedSpy.mockClear();
      store.set("memento_custom_server", "http://192.168.1.99:8770");
      store.delete("dr_token");
      await act(async () => {
        dispatchStorageEvent({
          key: "memento_custom_server",
          oldValue: null,
          newValue: "http://192.168.1.99:8770",
        });
      });
      expect(apiBaseChangedSpy).toHaveBeenCalledTimes(1);
      expect(invalidateApiCacheSpy).toHaveBeenCalled();
      expect(askMemoryCleanupSpy).toHaveBeenCalled();
      expect(observed.userId).toBeNull();
      expect(observed.token).toBeNull();

      // 4) Re-login and verify peer tab logout (dr_token -> null) immediately clears user & token
      store.set("dr_token", jwtA1);
      await act(async () => {
        dispatchStorageEvent({ key: "dr_token", oldValue: null, newValue: jwtA1 });
      });
      await vi.waitFor(() => {
        expect(observed.userId).toBe("user-a");
      });

      invalidateApiCacheSpy.mockClear();
      resetLiveEventsSpy.mockClear();
      store.delete("dr_token");
      await act(async () => {
        dispatchStorageEvent({ key: "dr_token", oldValue: jwtA1, newValue: null });
      });
      expect(observed.userId).toBeNull();
      expect(observed.token).toBeNull();
      expect(invalidateApiCacheSpy).toHaveBeenCalled();
      expect(resetLiveEventsSpy).toHaveBeenCalled();
    } finally {
      window.removeEventListener("memento_api_base_changed", apiBaseChangedSpy);
      unregisterAskCleanup();
      act(() => root.unmount());
      host.remove();
      vi.doUnmock("next/navigation");
      vi.doUnmock("@/lib/live-events");
      vi.doUnmock("@/lib/video-cache");
      vi.doUnmock("@/lib/api/http");
      vi.doUnmock("@/lib/media-ticket");
      vi.doUnmock("@/lib/native-notify");
    }
  });
});

describe("Capstone Round 10 (2): navigator.locks cross-tab refresh single-flight", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("acquires 'memento-auth-refresh' lock and reuses fresh dr_token rotated by a peer tab without calling /api/auth/refresh", async () => {
    vi.resetModules();
    const { store, storage } = createMemoryStorage();
    store.set("dr_token", "tok-expired");
    store.set("dr_refresh_token", "rt-old");
    vi.stubGlobal("localStorage", storage);

    const fetchSpy = vi.fn(async () => {
      throw new Error("Should not hit /api/auth/refresh when peer tab already rotated token");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const lockNames: string[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async <T,>(name: string, callback: () => Promise<T>): Promise<T> => {
          lockNames.push(name);
          // Simulate peer tab finishing refresh while this tab waited on the cross-tab lock
          store.set("dr_token", "tok-fresh-from-peer");
          store.set("dr_refresh_token", "rt-fresh-from-peer");
          return callback();
        },
      },
    });

    const { AUTH_REFRESH_LOCK_NAME, resetRefreshFlight, trySingleFlightRefresh } = await import(
      "../src/lib/server-endpoint"
    );
    resetRefreshFlight();

    const result = await trySingleFlightRefresh({ fallbackAccessToken: "tok-expired" });
    expect(lockNames).toEqual([AUTH_REFRESH_LOCK_NAME]);
    expect(AUTH_REFRESH_LOCK_NAME).toBe("memento-auth-refresh");
    expect(result).toEqual({
      status: "refreshed",
      accessToken: "tok-fresh-from-peer",
      refreshToken: "rt-fresh-from-peer",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Capstone Round 10 (3): live-events cross-tab cleanup & HTTP/1.1 Leader Tab coordination", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("coordinates plain HTTP tabs via BroadcastChannel lease with zero duplicate SSE, forwards events, takes over immediately on leader_bye, and stops on cross-tab logout", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const channels = new Map<string, Set<MockBroadcastChannel>>();
    class MockBroadcastChannel {
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      closed = false;
      constructor(name: string) {
        this.name = name;
        let set = channels.get(name);
        if (!set) {
          set = new Set();
          channels.set(name, set);
        }
        set.add(this);
      }
      postMessage(data: unknown) {
        if (this.closed) return;
        for (const peer of channels.get(this.name) ?? []) {
          if (peer !== this && !peer.closed) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        this.closed = true;
        channels.get(this.name)?.delete(this);
      }
    }

    const { store, storage } = createMemoryStorage();
    const apiBase = "http://192.168.1.50:8770";
    const token = "lan-token-1";
    store.set("dr_token", token);

    const winListeners = new Map<string, Set<(ev: Event) => void>>();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
    vi.stubGlobal("window", {
      location: {
        href: `${apiBase}/ask`,
        origin: apiBase,
        protocol: "http:",
        hostname: "192.168.1.50",
        port: "8770",
        pathname: "/ask",
      },
      addEventListener: (ev: string, fn: (e: Event) => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: (e: Event) => void) => winListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    const fetchCalls: string[] = [];
    const enc = new TextEncoder();
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      fetchCalls.push(url);
      return new Promise<Response>((resolve, reject) => {
        let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
          try {
            ctrl?.error(new DOMException("aborted", "AbortError"));
          } catch {
            // already closed
          }
        });
        const body = new ReadableStream<Uint8Array>({
          start: (c) => {
            ctrl = c;
            controllers.push(c);
          },
        });
        resolve(new Response(body, { status: 200 }));
      });
    });

    const live = await import("../src/lib/live-events");

    // Seed an active peer leader lease before this tab starts -> this tab MUST join as Follower with 0 SSE fetches
    const computeFp = (t: string) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < t.length; i += 1) {
        h ^= t.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
      }
      return (h >>> 0).toString(16).padStart(8, "0");
    };
    const fp = computeFp(token);
    store.set(
      `${live.LIVE_SSE_LEASE_PREFIX}${apiBase}`,
      JSON.stringify({
        id: "peer-leader-1",
        ts: Date.now(),
        claimedAt: Date.now() - 1_000,
        connected: true,
        tokenFp: fp,
      }),
    );

    const peerChannel = new MockBroadcastChannel(`${live.LIVE_SSE_CHANNEL_PREFIX}${apiBase}`);
    const receivedEvents: string[] = [];
    live.onLiveEvent("ask_run", (ev) => receivedEvents.push(String((ev.data as { id?: string }).id)));
    await vi.advanceTimersByTimeAsync(10);

    expect(live.getLiveCoordinatorRoleForTests()).toBe("follower");
    expect(fetchCalls).toHaveLength(0);
    expect(live.isLiveConnected()).toBe(true);

    // Leader relays an SSE event over BroadcastChannel -> Follower dispatches it locally
    peerChannel.postMessage({
      type: "event",
      leaderId: "peer-leader-1",
      tokenFp: fp,
      event: { type: "ask_run", data: { id: "run-from-leader" }, timestamp: Date.now() },
    });
    expect(receivedEvents).toEqual(["run-from-leader"]);

    // Leader closes tab -> deletes lease + broadcasts leader_bye -> Follower takes over IMMEDIATELY
    store.delete(`${live.LIVE_SSE_LEASE_PREFIX}${apiBase}`);
    peerChannel.postMessage({ type: "leader_bye", leaderId: "peer-leader-1", tokenFp: fp });
    await vi.advanceTimersByTimeAsync(0);

    expect(live.getLiveCoordinatorRoleForTests()).toBe("leader");
    expect(fetchCalls).toHaveLength(1);
    controllers[0]!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // Cross-tab logout storage event immediately stops the active stream
    store.delete("dr_token");
    const logoutEvent = { key: "dr_token", oldValue: token, newValue: null } as unknown as Event;
    for (const fn of winListeners.get("storage") ?? []) fn(logoutEvent);
    expect(live.isLiveConnected()).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchCalls).toHaveLength(1);
    peerChannel.close();
  });
});

describe("Capstone Round 10 (4): next.config.ts headers, CSP-Report-Only, SW/manifest no-store & HTML noCache", () => {
  it("keeps enforcing headers, adds full Content-Security-Policy-Report-Only, disables caching for /sw.js & /manifest.json, and covers /ask/:path* & /artifacts/:path*", async () => {
    const rules = await nextConfig.headers!();
    const bySource = new Map(rules.map((r) => [r.source, new Map(r.headers.map((h) => [h.key, h.value]))]));

    const globalHeaders = bySource.get("/:path*")!;
    expect(globalHeaders.get("X-Frame-Options")).toBe("DENY");
    expect(globalHeaders.get("Permissions-Policy")).toBe("camera=(self), microphone=(), geolocation=()");
    expect(globalHeaders.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");

    const reportOnly = globalHeaders.get("Content-Security-Policy-Report-Only") ?? "";
    expect(reportOnly).toContain("default-src 'self'");
    expect(reportOnly).toContain("object-src 'none'");
    expect(reportOnly).toContain("base-uri 'self'");
    expect(reportOnly).toContain("form-action 'self'");
    expect(reportOnly).toContain("frame-ancestors 'none'");
    expect(reportOnly).toContain("img-src 'self' data: blob:");
    expect(reportOnly).toContain("media-src 'self' data: blob:");
    expect(reportOnly).toContain("font-src 'self' data:");
    expect(reportOnly).toContain("style-src 'self' 'unsafe-inline'");
    expect(reportOnly).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'");
    expect(reportOnly).toContain("connect-src 'self' https: http: ws: wss:");
    expect(reportOnly).toContain("frame-src 'self' https://view.officeapps.live.com");

    expect(bySource.get("/sw.js")?.get("Cache-Control")).toBe("no-cache, no-store, must-revalidate");
    expect(bySource.get("/manifest.json")?.get("Cache-Control")).toBe("no-cache, no-store, must-revalidate");
    expect(bySource.get("/ask/:path*")?.get("Cache-Control")).toBe("no-cache, must-revalidate");
    expect(bySource.get("/artifacts/:path*")?.get("Cache-Control")).toBe("no-cache, must-revalidate");
  });
});

describe("Capstone Round 10 (5): Service Worker 480-entry cap & same-origin SWR guard", () => {
  it("raises MAX_STATIC_CACHE_ENTRIES to 480 and bypasses cross-origin static assets completely", async () => {
    const swCode = readWebFile("public/sw.js");
    expect(swCode).toContain("MAX_STATIC_CACHE_ENTRIES = 480");

    type Listener = (ev: unknown) => void;
    const listeners = new Map<string, Listener[]>();
    const cacheStore = new Map<string, Map<string, Response>>();

    const cachesMock = {
      keys: async () => [...cacheStore.keys()],
      delete: async (name: string) => cacheStore.delete(name),
      open: async (name: string) => {
        let map = cacheStore.get(name);
        if (!map) {
          map = new Map();
          cacheStore.set(name, map);
        }
        return {
          put: async (req: Request, res: Response) => void map!.set(req.url, res),
          keys: async () => [...map!.keys()].map((u) => new Request(u)),
          delete: async (req: Request) => map!.delete(req.url),
          match: async (req: Request) => map!.get(req.url),
        };
      },
      match: async (req: Request) => {
        for (const map of cacheStore.values()) {
          const hit = map.get(req.url);
          if (hit) return hit;
        }
        return undefined;
      },
    };

    const swFetchSpy = vi.fn(async () => new Response("asset-ok", { status: 200, headers: { "content-type": "image/png" } }));

    vm.runInNewContext(
      swCode,
      {
        self: {
          location: { origin: "https://mem.ihasy.com" },
          skipWaiting: vi.fn(),
          clients: { claim: vi.fn(async () => {}), get: vi.fn(), matchAll: vi.fn(async () => []) },
          addEventListener: (type: string, cb: Listener) => {
            const list = listeners.get(type) ?? [];
            list.push(cb);
            listeners.set(type, list);
          },
        },
        caches: cachesMock,
        fetch: swFetchSpy,
        Response,
        Request,
        URL,
        Promise,
        setTimeout,
        clearTimeout,
      },
      { filename: "sw.js" },
    );

    const runFetch = async (url: string) => {
      let intercepted = false;
      let responsePromise: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      for (const fn of listeners.get("fetch") ?? []) {
        fn({
          request: new Request(url, { method: "GET" }),
          respondWith: (p: Promise<Response>) => {
            intercepted = true;
            responsePromise = p;
          },
          waitUntil: (p: Promise<unknown>) => waits.push(p),
        });
      }
      const res = responsePromise ? await responsePromise : undefined;
      await Promise.all(waits);
      return { intercepted, res };
    };

    // Cross-origin static assets (images & foreign _next/static) must NOT be intercepted at all
    const crossImg = await runFetch("https://cdn.thirdparty.example/banner.png");
    expect(crossImg.intercepted).toBe(false);
    const crossChunk = await runFetch("https://cdn.thirdparty.example/_next/static/chunks/app.js");
    expect(crossChunk.intercepted).toBe(false);
    expect(swFetchSpy).not.toHaveBeenCalled();

    // Same-origin static image IS intercepted and cached via SWR
    const ownImg = await runFetch("https://mem.ihasy.com/wechat-qrcode.png");
    expect(ownImg.intercepted).toBe(true);
    expect(ownImg.res?.status).toBe(200);
    expect(swFetchSpy).toHaveBeenCalledTimes(1);

    // Trim cap keeps 480 entries (above full build chunk count)
    const v5 = cacheStore.get("memento-static-v5")!;
    v5.clear();
    for (let i = 0; i < 485; i += 1) {
      v5.set(`https://mem.ihasy.com/_next/static/chunks/c-${i}.js`, new Response(`// ${i}`));
    }
    swFetchSpy.mockResolvedValueOnce(
      new Response("// fresh", { status: 200, headers: { "content-type": "application/javascript" } }),
    );
    await runFetch("https://mem.ihasy.com/_next/static/chunks/c-fresh.js");
    expect(v5.size).toBe(480);
    expect(v5.has("https://mem.ihasy.com/_next/static/chunks/c-0.js")).toBe(false);
    expect(v5.has("https://mem.ihasy.com/_next/static/chunks/c-fresh.js")).toBe(true);
  });
});

describe("Capstone Round 10 (6): Static bundle leak guards for lib/p2p", () => {
  afterEach(() => {
    vi.doUnmock("@/lib/p2p");
    vi.resetModules();
  });

  it("MediaInspectorContext, media-utils, use-direct-src, and ImagePreview never statically pull lib/p2p", async () => {
    const mediaUtilsSrc = readWebFile("src/components/viewers/media-utils.ts");
    const inspectorCtxSrc = readWebFile("src/components/viewers/MediaInspectorContext.tsx");
    const useDirectSrcCode = readWebFile("src/components/viewers/use-direct-src.ts");

    expect(mediaUtilsSrc).not.toContain("@/lib/p2p");
    expect(inspectorCtxSrc).not.toContain("@/lib/p2p");
    expect(useDirectSrcCode).not.toMatch(/^\s*import\s+[^;\n]*from\s+["']@\/lib\/p2p["']/m);
    expect(useDirectSrcCode).toContain('import("@/lib/p2p")');

    vi.resetModules();
    vi.doMock("@/lib/p2p", () => {
      throw new Error("Forbidden static import of @/lib/p2p from initial bundle module");
    });

    const utilsMod = await import("../src/components/viewers/media-utils");
    const ctxMod = await import("../src/components/viewers/MediaInspectorContext");
    const directMod = await import("../src/components/viewers/use-direct-src");
    const imgMod = await import("../src/components/viewers/ImagePreview");

    expect(typeof utilsMod.detectMediaType).toBe("function");
    expect(typeof ctxMod.MediaInspectorProvider).toBe("function");
    expect(typeof directMod.useDirectSrc).toBe("function");
    expect(typeof imgMod.ImagePreview).toBe("function");
  });
});

describe("Capstone Round 10 (7): OfficeDocViewer stale textData reset & Office Online iframe hardening", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const { storage } = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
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

  it("clears previous textData immediately when switching files so stale content never flashes", async () => {
    let resolveSecond!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (String(url).includes("first.txt")) {
          return Promise.resolve(new Response("OLD_SECRET_FILE_CONTENT_12345", { status: 200 }));
        }
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      }),
    );

    const { OfficeDocViewer } = await import("../src/components/viewers/OfficeDocViewer");

    await act(async () => {
      root.render(
        React.createElement(OfficeDocViewer, {
          item: {
            id: "doc-1",
            url: "https://mem.ihasy.com/api/media/file/first.txt",
            title: "first.txt",
            type: "document",
          },
        }),
      );
    });

    await vi.waitFor(() => {
      expect(host.textContent).toContain("OLD_SECRET_FILE_CONTENT_12345");
    });

    // Switch to second.txt while its fetch is still pending: old content must disappear immediately
    await act(async () => {
      root.render(
        React.createElement(OfficeDocViewer, {
          item: {
            id: "doc-2",
            url: "https://mem.ihasy.com/api/media/file/second.txt",
            title: "second.txt",
            type: "document",
          },
        }),
      );
    });

    expect(host.textContent).not.toContain("OLD_SECRET_FILE_CONTENT_12345");
    expect(host.textContent).toContain("正在加载文件内容");

    await act(async () => {
      resolveSecond(new Response("NEW_SECOND_FILE_CONTENT_67890", { status: 200 }));
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain("NEW_SECOND_FILE_CONTENT_67890");
    });
    expect(host.textContent).not.toContain("OLD_SECRET_FILE_CONTENT_12345");
  });

  it("sets referrerPolicy='no-referrer' and minimal safe sandbox on external Microsoft Office Online iframes", async () => {
    const { OFFICE_ONLINE_IFRAME_SANDBOX, OfficeDocViewer } = await import(
      "../src/components/viewers/OfficeDocViewer"
    );

    expect(OFFICE_ONLINE_IFRAME_SANDBOX).toContain("allow-scripts");
    expect(OFFICE_ONLINE_IFRAME_SANDBOX).toContain("allow-same-origin");
    expect(OFFICE_ONLINE_IFRAME_SANDBOX).toContain("allow-forms");
    expect(OFFICE_ONLINE_IFRAME_SANDBOX).not.toContain("allow-top-navigation");

    await act(async () => {
      root.render(
        React.createElement(OfficeDocViewer, {
          item: {
            id: "ppt-1",
            url: "https://public-docs.example.com/deck.pptx",
            title: "deck.pptx",
            type: "presentation",
          },
        }),
      );
    });

    const officeTab = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("微软引擎"));
    expect(officeTab).toBeDefined();
    await act(async () => {
      officeTab!.click();
    });

    const iframe = host.querySelector('iframe[src*="view.officeapps.live.com"]') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe!.getAttribute("sandbox")).toBe(OFFICE_ONLINE_IFRAME_SANDBOX);
  });
});
