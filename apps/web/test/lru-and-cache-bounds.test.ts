// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LruMap } from "../src/lib/lru-map";
import { conversationTurnsCache } from "../src/lib/ask/cache";
import {
  _resetVideoCacheForTests,
  cacheVideoInBackground,
  peekCachedVideoUrl,
} from "../src/lib/video-cache";

describe("bounded LRU caches and video Blob URL pool eviction", () => {
  it("LruMap evicts least-recently-used entries and calls onEvict on eviction and clearAndEvict", () => {
    const disposed: string[] = [];
    const cache = new LruMap<string, { id: string; dispose: () => void }>(2, (v) => v.dispose());
    const mk = (id: string) => ({ id, dispose: () => disposed.push(id) });

    cache.set("a", mk("a"));
    cache.set("b", mk("b"));
    // Refresh "a" so "b" becomes least-recently-used
    expect(cache.get("a")?.id).toBe("a");
    cache.set("c", mk("c"));

    expect(cache.has("b")).toBe(false);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("c")).toBe(true);
    expect(disposed).toEqual(["b"]);

    cache.clearAndEvict();
    expect(cache.size).toBe(0);
    expect(disposed).toEqual(["b", "a", "c"]);
  });

  it("caps conversationTurnsCache at 30 conversations", () => {
    conversationTurnsCache.clear();
    for (let i = 1; i <= 35; i++) {
      conversationTurnsCache.set(`conv-${i}`, { turns: [] });
    }
    expect(conversationTurnsCache.size).toBe(30);
    expect(conversationTurnsCache.has("conv-1")).toBe(false);
    expect(conversationTurnsCache.has("conv-5")).toBe(false);
    expect(conversationTurnsCache.has("conv-6")).toBe(true);
    expect(conversationTurnsCache.has("conv-35")).toBe(true);
    conversationTurnsCache.clear();
  });

  describe("video-cache in-memory Blob URL pool cap", () => {
    let origCaches: unknown;
    let origFetch: typeof globalThis.fetch;
    let origCreate: typeof URL.createObjectURL;
    let origRevoke: typeof URL.revokeObjectURL;
    let seq = 0;

    beforeEach(() => {
      _resetVideoCacheForTests();
      seq = 0;
      origCaches = (globalThis as Record<string, unknown>).caches;
      origFetch = globalThis.fetch;
      origCreate = URL.createObjectURL;
      origRevoke = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn(() => `blob:mem-${++seq}`);
      URL.revokeObjectURL = vi.fn();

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
      };
      (globalThis as Record<string, unknown>).caches = { open: vi.fn(async () => cacheObj) };
    });

    afterEach(() => {
      _resetVideoCacheForTests();
      (globalThis as Record<string, unknown>).caches = origCaches;
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      vi.restoreAllMocks();
    });

    it("evicts oldest Blob URLs once the 3-entry memory pool cap is exceeded and revokes them", async () => {
      const payload = new Uint8Array([1, 2, 3, 4]);
      globalThis.fetch = vi.fn(async () => new Response(payload, { status: 200, headers: { "Content-Type": "video/mp4" } })) as unknown as typeof fetch;

      await cacheVideoInBackground("/api/media/video/v1.mp4");
      await cacheVideoInBackground("/api/media/video/v2.mp4");
      await cacheVideoInBackground("/api/media/video/v3.mp4");
      expect(peekCachedVideoUrl("/api/media/video/v1.mp4")).toBe("blob:mem-1");
      // Touching v1 made v2 the oldest entry
      await cacheVideoInBackground("/api/media/video/v4.mp4");

      expect(peekCachedVideoUrl("/api/media/video/v2.mp4")).toBeNull();
      expect(peekCachedVideoUrl("/api/media/video/v1.mp4")).toBe("blob:mem-1");
      expect(peekCachedVideoUrl("/api/media/video/v3.mp4")).toBe("blob:mem-3");
      expect(peekCachedVideoUrl("/api/media/video/v4.mp4")).toBe("blob:mem-4");
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mem-2");
    });
  });
});
