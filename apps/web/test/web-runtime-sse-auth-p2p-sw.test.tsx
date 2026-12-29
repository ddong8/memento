// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createStorage() {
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

describe("Workstream 1A: SSE focus-switch storm & 401 token refresh recovery (live-events.ts)", () => {
  interface StreamCall {
    url: string;
    headers: Record<string, string>;
    ctrl?: ReadableStreamDefaultController<Uint8Array>;
  }

  const enc = new TextEncoder();

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps healthy SSE alive on brief desktop blur/focus while reopening on true hidden >=2.5s or long away >=30s", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let visState: DocumentVisibilityState = "visible";
    const calls: StreamCall[] = [];
    const { storage } = createStorage();
    storage.setItem("dr_token", "tok-1");

    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.ihasy.com/ask",
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        pathname: "/ask",
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => winListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("document", {
      get visibilityState() {
        return visState;
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => docListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      const call: StreamCall = { url, headers: { ...(init.headers as Record<string, string>) } };
      calls.push(call);
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
          try {
            call.ctrl?.error(new DOMException("aborted", "AbortError"));
          } catch {
            // already closed
          }
        });
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (call.ctrl = c) });
        resolve(new Response(body, { status: 200 }));
      });
    });

    const live = await import("../src/lib/live-events");
    live.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    calls[0]!.ctrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // 1) Brief desktop Alt/Cmd-Tab (blur -> 15s -> focus, visibilityState stays "visible") must NOT tear down healthy SSE!
    for (const fn of winListeners.get("blur") ?? []) fn();
    await vi.advanceTimersByTimeAsync(15_000);
    for (const fn of winListeners.get("focus") ?? []) fn();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toHaveLength(1);
    expect(live.isLiveConnected()).toBe(true);

    // 2) Long OS sleep / away >=30s on blur->focus DOES reopen
    for (const fn of winListeners.get("blur") ?? []) fn();
    await vi.advanceTimersByTimeAsync(31_000);
    for (const fn of winListeners.get("focus") ?? []) fn();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toHaveLength(2);
    calls[1]!.ctrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":2}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // 3) Actual visibilityState === "hidden" for >=2.5s DOES reopen on visible
    visState = "hidden";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    await vi.advanceTimersByTimeAsync(3_000);
    visState = "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toHaveLength(3);
  });

  it("recovers from SSE HTTP 401 when dr_token already rotated or via trySingleFlightRefresh, and stops on revoked refresh", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const { store, storage } = createStorage();
    store.set("dr_token", "tok-expired");
    store.set("dr_refresh_token", "rt-valid");

    const streamAuths: string[] = [];
    let refreshCalls = 0;
    let refreshStatus = 200;

    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.ihasy.com/ask",
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        pathname: "/ask",
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/refresh")) {
        refreshCalls += 1;
        if (refreshStatus !== 200) {
          return new Response("revoked", { status: refreshStatus });
        }
        return new Response(
          JSON.stringify({ access_token: "tok-refreshed", refresh_token: "rt-next" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const auth = (init?.headers as Record<string, string>)?.Authorization || "";
      streamAuths.push(auth);
      // 1st attempt: simulate another tab rotating dr_token while SSE 401 was in flight
      if (streamAuths.length === 1) {
        store.set("dr_token", "tok-rotated-externally");
        return new Response("unauthorized", { status: 401 });
      }
      // 2nd attempt: tok-rotated-externally ALSO 401s (unchanged in storage) -> triggers single-flight refresh!
      if (streamAuths.length === 2) {
        return new Response("unauthorized", { status: 401 });
      }
      // 3rd attempt: tok-refreshed succeeds!
      const body = new ReadableStream<Uint8Array>({ start: (c) => void controllers.push(c) });
      return new Response(body, { status: 200 });
    });

    const live = await import("../src/lib/live-events");
    live.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(20);

    expect(streamAuths).toEqual([
      "Bearer tok-expired",
      "Bearer tok-rotated-externally",
      "Bearer tok-refreshed",
    ]);
    expect(refreshCalls).toBe(1);
    expect(store.get("dr_token")).toBe("tok-refreshed");
    controllers[0]!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // Now test revoked refresh: SSE gets 401 and refresh returns 401 -> stops cleanly without retry loop
    vi.resetModules();
    store.clear();
    store.set("dr_token", "tok-dead");
    store.set("dr_refresh_token", "rt-dead");
    streamAuths.length = 0;
    refreshCalls = 0;
    refreshStatus = 401;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/refresh")) {
        refreshCalls += 1;
        return new Response("revoked", { status: 401 });
      }
      streamAuths.push((init?.headers as Record<string, string>)?.Authorization || "");
      return new Response("unauthorized", { status: 401 });
    });

    const live2 = await import("../src/lib/live-events");
    live2.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(120_000);
    expect(streamAuths).toEqual(["Bearer tok-dead"]);
    expect(refreshCalls).toBe(1);
    expect(live2.isLiveConnected()).toBe(false);
  });
});

describe("Workstream 1B: Concurrent 401 race protection, landing exemption & auth-context sliding refresh", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("apiFetch & authFetch retry once with newer dr_token before refreshing, never clobber a newer session, and exempt landing '/' from login redirect", async () => {
    vi.resetModules();
    const { store, storage } = createStorage();
    const assignMock = vi.fn();
    let pathname = "/ask";

    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", {
      location: {
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        get pathname() {
          return pathname;
        },
        get href() {
          return `https://mem.ihasy.com${pathname}`;
        },
        assign: assignMock,
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    const { apiFetch } = await import("../src/lib/api/http");
    const { authFetch } = await import("../src/lib/server-endpoint");

    // Case 1: dr_token rotates in storage while request is in flight -> retries once with newer token without calling /api/auth/refresh
    store.set("dr_token", "tok-old");
    store.set("dr_refresh_token", "rt-1");
    let refreshHits = 0;
    const seenAuth: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/refresh")) {
        refreshHits += 1;
        return new Response("unexpected", { status: 500 });
      }
      const auth = (init?.headers as Record<string, string>)?.Authorization || "";
      seenAuth.push(auth);
      if (auth === "Bearer tok-old") {
        store.set("dr_token", "tok-fresh");
        return new Response("unauthorized", { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const apiRes = await apiFetch<{ ok: boolean }>("/api/profile", { skipCache: true });
    expect(apiRes.ok).toBe(true);
    expect(seenAuth).toEqual(["Bearer tok-old", "Bearer tok-fresh"]);
    expect(refreshHits).toBe(0);

    seenAuth.length = 0;
    store.set("dr_token", "tok-old");
    const rawRes = await authFetch("https://mem.ihasy.com/api/profile");
    expect(rawRes.status).toBe(200);
    expect(seenAuth).toEqual(["Bearer tok-old", "Bearer tok-fresh"]);
    expect(refreshHits).toBe(0);

    // Case 2: Concurrent login replaces dr_token after retry also 401s -> MUST NOT revoke newer token or redirect!
    store.clear();
    store.set("dr_token", "tok-stale-a");
    assignMock.mockClear();
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization || "";
      if (auth === "Bearer tok-stale-a") {
        // Simulate concurrent login to Account B arriving just before 401 handling finishes
        store.set("dr_token", "tok-account-b");
        return new Response("unauthorized", { status: 401 });
      }
      // Even if retry with tok-account-b saw a race where Account C logged in
      store.set("dr_token", "tok-account-c");
      return new Response("unauthorized", { status: 401 });
    });

    await expect(apiFetch("/api/projects", { skipCache: true })).rejects.toThrow("Unauthorized");
    expect(store.get("dr_token")).toBe("tok-account-c");
    expect(assignMock).not.toHaveBeenCalled();

    store.set("dr_token", "tok-stale-a");
    const r2 = await authFetch("https://mem.ihasy.com/api/projects");
    expect(r2.status).toBe(401);
    expect(store.get("dr_token")).toBe("tok-account-c");
    expect(assignMock).not.toHaveBeenCalled();

    // Case 3: authFetch on landing page ("/") never redirects to /auth/login on 401 (matching apiFetch)
    pathname = "/";
    store.clear();
    store.set("dr_token", "tok-expired-on-landing");
    assignMock.mockClear();
    vi.stubGlobal("fetch", async () => new Response("unauthorized", { status: 401 }));
    const landingRes = await authFetch("https://mem.ihasy.com/api/dashboard");
    expect(landingRes.status).toBe(401);
    expect(store.has("dr_token")).toBe(false);
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("AuthProvider routes mount sliding refresh and 12h periodic refresh through trySingleFlightRefresh and wakes live events", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const wakeSpy = vi.fn();
    vi.doMock("next/navigation", () => ({
      usePathname: () => "/ask",
      useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
    }));
    vi.doMock("@/lib/live-events", () => ({
      resetLiveEvents: vi.fn(),
      wakeLiveEvents: wakeSpy,
    }));
    vi.doMock("@/lib/native-notify", () => ({
      startNotificationFeedPoller: () => () => {},
    }));
    vi.doMock("@/lib/video-cache", () => ({
      clearVideoCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/media-ticket", () => ({
      clearMediaTicket: vi.fn(),
      ensureMediaTicket: vi.fn(async () => null),
      startMediaTicketRenewal: () => () => {},
    }));

    const { store, storage } = createStorage();
    store.set("dr_token", "tok-initial");
    store.set("dr_refresh_token", "rt-initial");
    vi.stubGlobal("localStorage", storage);

    let refreshCount = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/api/auth/me")) {
        return new Response(
          JSON.stringify({ id: "u1", email: "a@example.com", name: "A", role: "owner" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/auth/refresh")) {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            access_token: `tok-v${refreshCount}`,
            refresh_token: `rt-v${refreshCount}`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/media/ticket")) {
        return new Response(JSON.stringify({ ticket: "mt-1", expires_in: 600 }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    const { AuthProvider, useAuth } = await import("../src/lib/auth-context");
    let latestToken: string | null = null;
    function Probe() {
      const ctx = useAuth();
      useEffect(() => {
        latestToken = ctx.token;
      }, [ctx.token]);
      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <AuthProvider>
            <Probe />
          </AuthProvider>,
        );
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(refreshCount).toBe(1);
      expect(latestToken).toBe("tok-v1");
      expect(wakeSpy).toHaveBeenCalled();

      wakeSpy.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000 + 50);
      });
      expect(refreshCount).toBe(2);
      expect(latestToken).toBe("tok-v2");
      expect(wakeSpy).toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.doUnmock("next/navigation");
      vi.doUnmock("@/lib/live-events");
      vi.doUnmock("@/lib/native-notify");
      vi.doUnmock("@/lib/video-cache");
      vi.doUnmock("@/lib/media-ticket");
    }
  });
});

describe("Workstream 3A: WebRTC P2P direct fetch hardening (p2p.ts)", () => {
  class FakeDataChannel {
    readyState: RTCDataChannelState = "connecting";
    binaryType: BinaryType = "arraybuffer";
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    sent: string[] = [];
    private listeners = new Map<string, Set<() => void>>();

    addEventListener(type: string, cb: () => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(cb);
    }
    removeEventListener(type: string, cb: () => void) {
      this.listeners.get(type)?.delete(cb);
    }
    emit(type: string) {
      for (const cb of [...(this.listeners.get(type) ?? [])]) cb();
      if (type === "close") this.onclose?.();
      if (type === "error") this.onerror?.();
    }
    send(data: string) {
      this.sent.push(data);
    }
  }

  class FakePeerConnection {
    static instances: FakePeerConnection[] = [];
    iceGatheringState: RTCIceGatheringState = "complete";
    connectionState: RTCPeerConnectionState = "new";
    localDescription: RTCSessionDescriptionInit | null = null;
    onconnectionstatechange: (() => void) | null = null;
    closed = false;
    dc = new FakeDataChannel();
    private listeners = new Map<string, Set<() => void>>();

    constructor() {
      FakePeerConnection.instances.push(this);
    }
    createDataChannel() {
      return this.dc;
    }
    async createOffer() {
      return { type: "offer" as RTCSdpType, sdp: "v=0-offer" };
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc;
    }
    async setRemoteDescription() {
      // noop
    }
    addEventListener(type: string, cb: () => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(cb);
    }
    removeEventListener(type: string, cb: () => void) {
      this.listeners.get(type)?.delete(cb);
    }
    setConnectionState(next: RTCPeerConnectionState) {
      this.connectionState = next;
      for (const cb of [...(this.listeners.get("connectionstatechange") ?? [])]) cb();
      this.onconnectionstatechange?.();
    }
    close() {
      this.closed = true;
      this.connectionState = "closed";
    }
  }

  beforeEach(() => {
    FakePeerConnection.instances = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("times out stalled read(), rejects dc close/pc failed while awaiting open, closes orphan PCs on locate timeout, returns 416 on out-of-range serve, and caps media LRU at 128", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const { store, storage } = createStorage();
    store.set("dr_token", "tok-p2p");
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);

    const swMessageListeners: Array<(ev: MessageEvent) => void> = [];
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {},
        addEventListener: (type: string, cb: (ev: MessageEvent) => void) => {
          if (type === "message") swMessageListeners.push(cb);
        },
        startMessages: () => {},
      },
    });

    const p2p = await import("../src/lib/p2p");
    p2p.resetP2pStateForTests();

    // 1) Stalled read() times out cleanly (~18s) and falls back (returns null) instead of hanging forever
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/files/locate")) {
        return new Response(JSON.stringify({ local: false, device: "dev-stall", size: 100, ice_servers: [] }), {
          status: 200,
        });
      }
      if (url.includes("/p2p/offer")) {
        queueMicrotask(() => {
          const pc = FakePeerConnection.instances[FakePeerConnection.instances.length - 1]!;
          pc.dc.readyState = "open";
          pc.dc.emit("open");
        });
        return new Response(JSON.stringify({ sdp: "v=0-answer" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const stalledPromise = p2p.directFetch("https://mem.ihasy.com/api/devices/dev-stall/files/stream/a.md?path=/a.md");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await stalledPromise).toBeNull();

    // 2) While awaiting dc.open, pc connectionState -> "failed" rejects immediately and closes pc
    p2p.resetP2pStateForTests();
    FakePeerConnection.instances = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/files/locate")) {
        return new Response(JSON.stringify({ local: false, device: "dev-fail", size: 100, ice_servers: [] }), {
          status: 200,
        });
      }
      if (url.includes("/p2p/offer")) {
        queueMicrotask(() => {
          const pc = FakePeerConnection.instances[FakePeerConnection.instances.length - 1]!;
          pc.setConnectionState("failed");
        });
        return new Response(JSON.stringify({ sdp: "v=0-answer" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const failedPromise = p2p.directFetch("https://mem.ihasy.com/api/devices/dev-fail/files/stream/b.md?path=/b.md");
    await vi.advanceTimersByTimeAsync(100);
    expect(await failedPromise).toBeNull();
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);

    // 3) Timed-out locate()/session() closes orphan RTCPeerConnection cleanly
    p2p.resetP2pStateForTests();
    FakePeerConnection.instances = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url.includes("/files/locate")) {
        return Promise.resolve(
          new Response(JSON.stringify({ local: false, device: "dev-hang", size: 100, ice_servers: [] }), {
            status: 200,
          }),
        );
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });

    const hangPromise = p2p.directFetch("https://mem.ihasy.com/api/devices/dev-hang/files/stream/c.md?path=/c.md");
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await hangPromise).toBeNull();
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(FakePeerConnection.instances[0]!.closed).toBe(true);

    // 4) serve() returns HTTP 416 when start >= m.size, AND media Map is bounded to 128 LRU entries
    p2p.resetP2pStateForTests();
    FakePeerConnection.instances = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/files/locate")) {
        return new Response(JSON.stringify({ local: false, device: "dev-ok", size: 50, ice_servers: [] }), {
          status: 200,
        });
      }
      if (url.includes("/p2p/offer")) {
        queueMicrotask(() => {
          const pc = FakePeerConnection.instances[FakePeerConnection.instances.length - 1]!;
          pc.dc.readyState = "open";
          pc.dc.emit("open");
        });
        return new Response(JSON.stringify({ sdp: "v=0-answer" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    let lastUrl = "";
    for (let i = 0; i < 140; i += 1) {
      const u = await p2p.directMediaUrl(
        `https://mem.ihasy.com/api/devices/dev-ok/files/stream/f${i}.mp4?path=/f${i}.mp4`,
      );
      expect(u).toBeTruthy();
      lastUrl = u!;
    }
    expect(p2p.getDirectMediaCacheSizeForTests()).toBe(128);

    // Send a memento-p2p-read with start >= size (bytes=50-100 on 50-byte file) -> must return 416
    const key = lastUrl.split("/")[3]!;
    let reply: { status?: number; headers?: Record<string, string>; body?: ArrayBuffer } | null = null;
    const fakePort = {
      postMessage: (msg: { status?: number; headers?: Record<string, string>; body?: ArrayBuffer }) => {
        reply = msg;
      },
    };
    swMessageListeners[swMessageListeners.length - 1]!({
      data: { type: "memento-p2p-read", key, range: "bytes=50-100" },
      ports: [fakePort],
    } as unknown as MessageEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect(reply).not.toBeNull();
    expect(reply!.status).toBe(416);
    expect(reply!.headers?.["Content-Range"]).toBe("bytes */50");
  });
});

describe("Workstream 3B: Service Worker SWR & port1 cleanup + build-update cache-clear await", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("public/sw.js closes channel.port1 on settle & timeout, uses SWR for unhashed public assets, and acks memento-clear-static-cache", async () => {
    vi.useFakeTimers();
    const swPath = resolve(__dirname, "../public/sw.js");
    const swCode = readFileSync(swPath, "utf8");

    type Listener = (ev: unknown) => void;
    const listeners = new Map<string, Listener[]>();
    const cacheStore = new Map<string, Map<string, Response>>();
    const port1CloseSpy = vi.fn();

    class SpyMessageChannel {
      port1: { onmessage: ((e: { data: unknown }) => void) | null; close: () => void };
      port2: { postMessage: (d: unknown) => void };
      constructor() {
        const port1 = {
          onmessage: null as ((e: { data: unknown }) => void) | null,
          close: () => {
            port1CloseSpy();
          },
        };
        const port2 = {
          postMessage: (data: unknown) => {
            port1.onmessage?.({ data });
          },
        };
        this.port1 = port1;
        this.port2 = port2;
      }
    }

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

    let fetchCount = 0;
    let nextBody = "v1-qr";
    let clientBehavior: "reply" | "hang" = "reply";

    const fakeClient = {
      postMessage: (_msg: unknown, ports?: Array<{ postMessage: (d: unknown) => void }>) => {
        if (clientBehavior === "reply") {
          ports?.[0]?.postMessage({
            status: 200,
            headers: { "Content-Type": "text/plain" },
            body: new TextEncoder().encode("p2p-ok").buffer,
          });
        }
      },
    };

    const selfMock = {
      location: { origin: "https://mem.ihasy.com" },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(async () => {}),
        get: vi.fn(async () => fakeClient),
        matchAll: vi.fn(async () => [fakeClient]),
      },
      addEventListener: (type: string, cb: Listener) => {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
    };

    vm.runInNewContext(
      swCode,
      {
        self: selfMock,
        caches: cachesMock,
        fetch: async () => {
          fetchCount += 1;
          return new Response(nextBody, { status: 200, headers: { "content-type": "image/png" } });
        },
        MessageChannel: SpyMessageChannel,
        Response,
        Request,
        URL,
        Promise,
        setTimeout,
        clearTimeout,
      },
      { filename: "sw.js" },
    );

    const dispatchFetch = async (url: string, clientId?: string) => {
      let responded: Promise<Response> | undefined;
      const waitTasks: Promise<unknown>[] = [];
      for (const fn of listeners.get("fetch") ?? []) {
        fn({
          clientId,
          request: new Request(url, { method: "GET" }),
          respondWith: (p: Promise<Response>) => {
            responded = p;
          },
          waitUntil: (p: Promise<unknown>) => {
            waitTasks.push(p);
          },
        });
      }
      const res = responded ? await responded : undefined;
      await Promise.all(waitTasks);
      return res;
    };

    // 1) askClient closes port1 on normal reply AND on 30s timeout
    clientBehavior = "reply";
    const p2pRes1 = await dispatchFetch("https://mem.ihasy.com/p2p/media/k1/a.txt", "c1");
    expect(p2pRes1?.status).toBe(200);
    expect(port1CloseSpy).toHaveBeenCalledTimes(1);

    clientBehavior = "hang";
    const p2pPending = dispatchFetch("https://mem.ihasy.com/p2p/media/k2/b.txt", "c1");
    await vi.advanceTimersByTimeAsync(30_100);
    const p2pRes2 = await p2pPending;
    expect(p2pRes2?.status).toBe(404);
    expect(port1CloseSpy).toHaveBeenCalledTimes(2);

    // 2) Stale-While-Revalidate for unhashed public static assets (/qr.png) vs Cache-First for /_next/static/
    const qr1 = await dispatchFetch("https://mem.ihasy.com/qr.png");
    expect(await qr1?.text()).toBe("v1-qr");
    expect(fetchCount).toBe(1);

    // Second fetch returns stale v1-qr immediately, while background revalidation refreshes cache to v2-qr!
    nextBody = "v2-qr";
    const qr2 = await dispatchFetch("https://mem.ihasy.com/qr.png");
    expect(await qr2?.text()).toBe("v1-qr");
    expect(fetchCount).toBe(2);

    // Third fetch now serves refreshed v2-qr from cache!
    const qr3 = await dispatchFetch("https://mem.ihasy.com/qr.png");
    expect(await qr3?.text()).toBe("v2-qr");

    // 3) Content-hashed /_next/static/* stays strictly Cache-First (zero background re-fetch on hit)
    const beforeNextFetchCount = fetchCount;
    nextBody = "chunk-v1";
    const chunk1 = await dispatchFetch("https://mem.ihasy.com/_next/static/chunks/abc123.js");
    expect(await chunk1?.text()).toBe("chunk-v1");
    expect(fetchCount).toBe(beforeNextFetchCount + 1);

    nextBody = "chunk-v2";
    const chunk2 = await dispatchFetch("https://mem.ihasy.com/_next/static/chunks/abc123.js");
    expect(await chunk2?.text()).toBe("chunk-v1");
    expect(fetchCount).toBe(beforeNextFetchCount + 1);

    // 4) message "memento-clear-static-cache" replies on MessageChannel port after deleting cache
    const ackMock = vi.fn();
    const waitMsg: Promise<unknown>[] = [];
    for (const fn of listeners.get("message") ?? []) {
      fn({
        origin: selfMock.location.origin,
        data: { type: "memento-clear-static-cache" },
        ports: [{ postMessage: ackMock }],
        waitUntil: (p: Promise<unknown>) => waitMsg.push(p),
      });
    }
    await Promise.all(waitMsg);
    expect(cacheStore.has("memento-static-v5")).toBe(false);
    expect(ackMock).toHaveBeenCalledWith({ ok: true });
  });

  it("build-update awaits static caches.delete() BEFORE invoking window.location.reload() and bounds hung SW at 300ms", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const events: string[] = [];
    let resolveDelete!: (v: boolean) => void;
    const deleteGate = new Promise<boolean>((r) => {
      resolveDelete = r;
    });

    vi.stubGlobal("caches", {
      keys: async () => ["memento-static-v5", "memento-video-cache-v1"],
      delete: vi.fn(async (key: string) => {
        events.push(`delete:start:${key}`);
        const ok = await deleteGate;
        events.push(`delete:done:${key}`);
        return ok;
      }),
    });

    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {
          // Simulate hung SW that never replies -> must still reload after ~300ms bound
          postMessage: vi.fn(),
        },
      },
    });

    const reloadMock = vi.fn(() => {
      events.push("reload");
    });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, reload: reloadMock },
    });
    vi.stubGlobal("fetch", async () => new Response("new-build", { status: 200 }));

    const mod = await import("../src/lib/build-update");
    mod.resetBuildUpdateStateForTests();
    const stop = mod.watchForNewBuild("old-build");

    const checkPromise = mod.checkForNewBuildNow();
    await vi.advanceTimersByTimeAsync(10);

    // Reload MUST NOT have fired while caches.delete is still pending!
    expect(events).toEqual(["delete:start:memento-static-v5"]);
    expect(reloadMock).not.toHaveBeenCalled();

    // Finish caches.delete; SW still hung -> bounded 300ms timer completes and reloads
    resolveDelete(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(await checkPromise).toBe(true);
    expect(events).toEqual([
      "delete:start:memento-static-v5",
      "delete:done:memento-static-v5",
      "reload",
    ]);
    stop();
  });
});
