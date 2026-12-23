// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";
import { VideoPlayer } from "../src/components/viewers/MediaPreview";
import { studioEpisodeVideoUrl } from "../src/lib/studio-api";
import {
  _resetVideoCacheForTests,
  acquireCachedVideoUrl,
  cacheVideoInBackground,
  clearVideoCache,
  evictCachedVideo,
  getCachedVideoUrl,
  getMemoryBlobPoolLimits,
  peekCachedVideoUrl,
  releaseCachedVideoUrl,
  videoCacheKey,
} from "../src/lib/video-cache";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMockCacheStorage() {
  const store = new Map<string, Response>();
  const cacheObj = {
    match: vi.fn(async (key: RequestInfo | URL) => {
      const k = typeof key === "string" ? key : key instanceof URL ? key.href : key.url;
      const found = store.get(k);
      return found ? found.clone() : undefined;
    }),
    put: vi.fn(async (key: RequestInfo | URL, resp: Response) => {
      const k = typeof key === "string" ? key : key instanceof URL ? key.href : key.url;
      store.set(k, resp.clone());
    }),
    delete: vi.fn(async (key: RequestInfo | URL) => {
      const k = typeof key === "string" ? key : key instanceof URL ? key.href : key.url;
      return store.delete(k);
    }),
    keys: vi.fn(async () => Array.from(store.keys()).map((u) => new Request(u))),
  };
  return {
    store,
    cacheObj,
    storage: {
      open: vi.fn(async () => cacheObj),
      delete: vi.fn(async () => {
        store.clear();
        return true;
      }),
    },
  };
}

describe("Video client cache and Studio deterministic URL", () => {
  let container: HTMLDivElement;
  let root: Root;
  let origCaches: unknown;
  let origFetch: typeof globalThis.fetch;
  let origCreateObjUrl: typeof URL.createObjectURL;
  let origRevokeObjUrl: typeof URL.revokeObjectURL;
  let blobSeq = 0;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const lsStore = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        lsStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        lsStore.delete(k);
      },
      clear: () => {
        lsStore.clear();
      },
    });
    _resetVideoCacheForTests();
    blobSeq = 0;
    origCaches = (globalThis as Record<string, unknown>).caches;
    origFetch = globalThis.fetch;
    origCreateObjUrl = URL.createObjectURL;
    origRevokeObjUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:memento-test-${++blobSeq}`);
    URL.revokeObjectURL = vi.fn();
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    window.HTMLMediaElement.prototype.pause = vi.fn();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    _resetVideoCacheForTests();
    (globalThis as Record<string, unknown>).caches = origCaches;
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("normalizes video cache keys by stripping rotating auth params while preserving origin and render version", () => {
    const k1 = videoCacheKey("/api/studio/episodes/ep1/latest-video?token=jwt_A&v=task_99");
    const k2 = videoCacheKey("/api/studio/episodes/ep1/latest-video?token=jwt_B&v=task_99#t=0.001");
    const k3 = videoCacheKey("/api/studio/episodes/ep1/latest-video?token=jwt_B&v=task_100");
    expect(k1).toMatch(/^https?:\/\/[^/]+\/api\/studio\/episodes\/ep1\/latest-video\?v=task_99$/);
    expect(k2).toBe(k1);
    expect(k3).not.toBe(k1);

    // Cross-server / cross-domain identical paths must never collide
    const serverA = videoCacheKey("https://server-a.example/api/media/video/a.mp4?token=t1");
    const serverB = videoCacheKey("https://server-b.example/api/media/video/a.mp4?token=t2");
    expect(serverA).toBe("https://server-a.example/api/media/video/a.mp4");
    expect(serverB).toBe("https://server-b.example/api/media/video/a.mp4");
    expect(serverA).not.toBe(serverB);

    const m1 = videoCacheKey("/api/media/video/videos/u/u1/a.mp4?exp=100&sig=aaa");
    const m2 = videoCacheKey("/api/media/video/videos/u/u1/a.mp4?exp=200&sig=bbb");
    expect(m1).toBe(m2);

    expect(videoCacheKey("blob:https://mem.ihasy.com/123")).toBeNull();
    expect(videoCacheKey("memento-media://local/a.mp4")).toBeNull();
  });

  it("never leaks JWT or same-origin credentials to third-party video origins and clears all cache on clearVideoCache", async () => {
    const mock = createMockCacheStorage();
    (globalThis as Record<string, unknown>).caches = mock.storage;
    localStorage.setItem("dr_token", "secret-jwt-token");
    localStorage.setItem("memento_custom_server", "https://mem.ihasy.com");

    const fakeMp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
    const calls: Array<{ url: string; headers: Record<string, string>; credentials?: RequestCredentials }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: { ...((init?.headers as Record<string, string>) || {}) },
        credentials: init?.credentials,
      });
      return new Response(fakeMp4, { status: 200, headers: { "Content-Type": "video/mp4" } });
    }) as unknown as typeof fetch;

    // 1. Third-party URL must NOT receive Authorization header or same-origin credentials
    const thirdPartyUrl = "https://cdn.third-party.example/media/demo.mp4";
    const thirdBlob = await cacheVideoInBackground(thirdPartyUrl);
    expect(thirdBlob).toBe("blob:memento-test-1");
    expect(calls[0]).toEqual({
      url: thirdPartyUrl,
      headers: {},
      credentials: "omit",
    });

    // 2. Own server URL receives Authorization Bearer + credentials: same-origin
    const ownUrl = "https://mem.ihasy.com/api/media/video/demo.mp4";
    const ownBlob = await cacheVideoInBackground(ownUrl);
    expect(ownBlob).toBe("blob:memento-test-2");
    expect(calls[1]).toEqual({
      url: ownUrl,
      headers: { Authorization: "Bearer secret-jwt-token" },
      credentials: "same-origin",
    });

    // 3. clearVideoCache revokes all ObjectURLs and empties memory + Cache Storage + LRU
    await clearVideoCache();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:memento-test-1");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:memento-test-2");
    expect(peekCachedVideoUrl(thirdPartyUrl)).toBeNull();
    expect(peekCachedVideoUrl(ownUrl)).toBeNull();
    expect(mock.storage.delete).toHaveBeenCalledWith("memento-video-cache-v1");
    expect(localStorage.getItem("memento_video_cache_lru_v1")).toBeNull();
    expect(await getCachedVideoUrl(ownUrl)).toBeNull();
  });

  it("builds deterministic studioEpisodeVideoUrl using version v instead of random timestamp", () => {
    localStorage.setItem("dr_token", "tok123");
    const urlA = studioEpisodeVideoUrl("ep1", "task_42");
    const urlB = studioEpisodeVideoUrl("ep1", "task_42");
    expect(urlA).toBe(urlB);
    expect(urlA).toContain("/api/studio/episodes/ep1/latest-video?");
    expect(urlA).toContain("v=task_42");
    expect(urlA).not.toContain("t=");
  });

  it("caches once after the first playback (not at play start) and serves from local cache on second mount without re-downloading", async () => {
    const mock = createMockCacheStorage();
    (globalThis as Record<string, unknown>).caches = mock.storage;

    const fakeMp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
    const fetchMock = vi.fn(async () => new Response(fakeMp4, { status: 200, headers: { "Content-Type": "video/mp4" } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const urlFirst = "/api/studio/episodes/ep1/latest-video?token=tok1&v=task_42";
    const urlSecond = "/api/studio/episodes/ep1/latest-video?token=tok2&v=task_42";

    // First mount: streams from remote URL initially
    await act(async () => {
      root.render(<VideoPlayer src={urlFirst} title="第1集" />);
    });
    const firstVideo = container.querySelector("video");
    expect(firstVideo?.getAttribute("src")).toContain("/api/studio/episodes/ep1/latest-video");
    expect(fetchMock).not.toHaveBeenCalled();

    // Starting playback must not start a second full download (it competes with playback on slow links)
    await act(async () => {
      firstVideo?.dispatchEvent(new Event("play"));
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Once playback ends the whole file is stored, once
    await act(async () => {
      firstVideo?.dispatchEvent(new Event("ended"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peekCachedVideoUrl(urlSecond)).toBe("blob:memento-test-1");
    expect(container.textContent).toContain("已缓存");

    // Simulate leaving the Studio tab / unmounting & remounting with a rotated token
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<VideoPlayer src={urlSecond} title="第1集" />);
    });

    const secondVideo = container.querySelector("video");
    expect(secondVideo?.getAttribute("src")).toBe("blob:memento-test-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Even after cold reload (in-memory pool cleared), persistent Cache API still serves without network fetch
    _resetVideoCacheForTests();
    const coldHit = await getCachedVideoUrl(urlSecond);
    expect(coldHit).toBe("blob:memento-test-2");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Deduplicated background caching does not re-fetch when already cached
    await cacheVideoInBackground(urlSecond);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Eviction clears both memory pool and persistent Cache API
    await evictCachedVideo(urlSecond);
    expect(peekCachedVideoUrl(urlSecond)).toBeNull();
    expect(await getCachedVideoUrl(urlSecond)).toBeNull();
  });

  it("applies lower 64MB / 2-entry Blob pool cap on mobile/touch WebViews vs 250MB / 3-entry on desktop", () => {
    const origUa = navigator.userAgent;
    const origInnerWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    try {
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36",
      });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
      delete (window as unknown as Record<string, unknown>).ReactNativeWebView;

      expect(getMemoryBlobPoolLimits()).toEqual({
        maxEntries: 3,
        maxBytes: 250 * 1024 * 1024,
      });

      // Mobile UA / coarse pointer / native WebView shell lowers cap to 64 MB / 2 entries
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      });
      expect(getMemoryBlobPoolLimits()).toEqual({
        maxEntries: 2,
        maxBytes: 64 * 1024 * 1024,
      });

      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36",
      });
      (window as unknown as Record<string, unknown>).ReactNativeWebView = { postMessage: vi.fn() };
      expect(getMemoryBlobPoolLimits()).toEqual({
        maxEntries: 2,
        maxBytes: 64 * 1024 * 1024,
      });
    } finally {
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: origUa });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      window.matchMedia = origMatchMedia;
      delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
    }
  });

  it("never revokes a pinned active <video> Blob URL during LRU eviction and flushes eviction once released", async () => {
    const mock = createMockCacheStorage();
    (globalThis as Record<string, unknown>).caches = mock.storage;
    const origUa = navigator.userAgent;
    const origInnerWidth = window.innerWidth;
    try {
      // Simulate mobile WebView with maxEntries = 2
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });

      const sampleMp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
      globalThis.fetch = vi.fn(
        async () => new Response(sampleMp4, { status: 200, headers: { "Content-Type": "video/mp4" } }),
      ) as unknown as typeof fetch;

      const u1 = "https://mem.ihasy.com/api/media/video/ep1.mp4";
      const u2 = "https://mem.ihasy.com/api/media/video/ep2.mp4";
      const u3 = "https://mem.ihasy.com/api/media/video/ep3.mp4";

      const b1 = await cacheVideoInBackground(u1);
      expect(b1).toBe("blob:memento-test-1");

      // Pin ep1 (simulates mounted <video> playing ep1)
      expect(acquireCachedVideoUrl(b1)).toBe("blob:memento-test-1");

      const b2 = await cacheVideoInBackground(u2);
      expect(b2).toBe("blob:memento-test-2");

      // Caching ep3 exceeds mobile maxEntries=2: ep2 (unpinned) is evicted instead of pinned ep1!
      const b3 = await cacheVideoInBackground(u3);
      expect(b3).toBe("blob:memento-test-3");
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:memento-test-1");
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:memento-test-2");
      expect(peekCachedVideoUrl(u1)).toBe("blob:memento-test-1");

      // Even caching ep4 while ep1 is pinned still keeps ep1 alive!
      const u4 = "https://mem.ihasy.com/api/media/video/ep4.mp4";
      await cacheVideoInBackground(u4);
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:memento-test-1");
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:memento-test-3");

      // Releasing ep1 drops pin to 0; caching ep5 can now safely evict ep1
      releaseCachedVideoUrl(b1);
      const u5 = "https://mem.ihasy.com/api/media/video/ep5.mp4";
      await cacheVideoInBackground(u5);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:memento-test-1");
    } finally {
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: origUa });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
    }
  });
});
