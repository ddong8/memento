import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const SW_ORIGIN = "https://mem.ihasy.com";
const STATIC_CACHE_NAME = "memento-static-v5";

interface MockMessageEvent {
  origin?: string;
  data?: unknown;
  ports?: Array<{ postMessage: (msg: unknown) => void }>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

function loadServiceWorker(origin = SW_ORIGIN) {
  const swPath = resolve(__dirname, "../public/sw.js");
  const swCode = readFileSync(swPath, "utf8");

  const listeners = new Map<string, Array<(event: MockMessageEvent) => void>>();
  const cacheStore = new Map<string, Map<string, Response>>([
    [STATIC_CACHE_NAME, new Map([["https://mem.ihasy.com/_next/static/chunks/app.js", new Response("ok")]])],
    ["memento-video-cache-v1", new Map([["https://mem.ihasy.com/api/media/demo.mp4", new Response("mp4")]])],
  ]);

  const deleteSpy = vi.fn(async (name: string) => cacheStore.delete(name));

  const cachesMock = {
    keys: async () => Array.from(cacheStore.keys()),
    delete: deleteSpy,
    open: async (name: string) => {
      let map = cacheStore.get(name);
      if (!map) {
        map = new Map();
        cacheStore.set(name, map);
      }
      return {
        put: async (req: Request, res: Response) => {
          map!.set(req.url, res);
        },
        keys: async () => Array.from(map!.keys()).map((u) => new Request(u)),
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

  const selfMock = {
    location: { origin },
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(async () => {}),
      get: vi.fn(async () => null),
      matchAll: vi.fn(async () => []),
    },
    addEventListener: (type: string, cb: (event: MockMessageEvent) => void) => {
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
      fetch: vi.fn(),
      Response,
      Request,
      URL,
      Promise,
      setTimeout,
      clearTimeout,
    },
    { filename: "sw.js" },
  );

  return {
    cacheStore,
    deleteSpy,
    selfMock,
    async dispatchMessage(event: MockMessageEvent | null | undefined) {
      const waits: Promise<unknown>[] = [];
      for (const fn of listeners.get("message") ?? []) {
        if (event && typeof event === "object") {
          fn({
            ...event,
            waitUntil: (p: Promise<unknown>) => {
              waits.push(p);
            },
          });
        } else {
          fn(event as unknown as MockMessageEvent);
        }
      }
      await Promise.all(waits);
    },
  };
}

describe("public/sw.js message origin check (CodeQL js/missing-origin-check)", () => {
  it("ignores cross-origin and missing-origin messages without clearing memento-static-v5", async () => {
    const sw = loadServiceWorker(SW_ORIGIN);
    const crossOriginReply = vi.fn();
    const missingOriginReply = vi.fn();
    const emptyOriginReply = vi.fn();
    const nullOriginReply = vi.fn();

    await sw.dispatchMessage({
      origin: "https://evil.example",
      data: { type: "memento-clear-static-cache" },
      ports: [{ postMessage: crossOriginReply }],
    });

    await sw.dispatchMessage({
      data: { type: "memento-clear-static-cache" },
      ports: [{ postMessage: missingOriginReply }],
    });

    await sw.dispatchMessage({
      origin: "",
      data: { type: "memento-clear-static-cache" },
      ports: [{ postMessage: emptyOriginReply }],
    });

    await sw.dispatchMessage({
      origin: "null",
      data: { type: "memento-clear-static-cache" },
      ports: [{ postMessage: nullOriginReply }],
    });

    await sw.dispatchMessage(null);

    expect(sw.deleteSpy).not.toHaveBeenCalled();
    expect(sw.cacheStore.has(STATIC_CACHE_NAME)).toBe(true);
    expect(sw.cacheStore.has("memento-video-cache-v1")).toBe(true);
    expect(crossOriginReply).not.toHaveBeenCalled();
    expect(missingOriginReply).not.toHaveBeenCalled();
    expect(emptyOriginReply).not.toHaveBeenCalled();
    expect(nullOriginReply).not.toHaveBeenCalled();
  });

  it("clears memento-static-v5 and replies { ok: true } on event.ports[0] for same-origin messages", async () => {
    const sw = loadServiceWorker(SW_ORIGIN);
    const replyPort = vi.fn();

    await sw.dispatchMessage({
      origin: SW_ORIGIN,
      data: { type: "memento-clear-static-cache" },
      ports: [{ postMessage: replyPort }],
    });

    expect(sw.deleteSpy).toHaveBeenCalledTimes(1);
    expect(sw.deleteSpy).toHaveBeenCalledWith(STATIC_CACHE_NAME);
    expect(sw.cacheStore.has(STATIC_CACHE_NAME)).toBe(false);
    expect(sw.cacheStore.has("memento-video-cache-v1")).toBe(true);
    expect(replyPort).toHaveBeenCalledTimes(1);
    expect(replyPort).toHaveBeenCalledWith({ ok: true });
  });
});
