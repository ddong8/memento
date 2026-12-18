import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dedupeFetch, invalidateDedupeKey } from "../src/lib/request-dedupe";

describe("request-dedupe", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invalidateDedupeKey();
  });

  afterEach(() => {
    invalidateDedupeKey();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("coalesces concurrent in-flight calls with the same key into a single fetch", async () => {
    let calls = 0;
    let resolveReq!: (v: string) => void;
    const fetcher = () => {
      calls += 1;
      return new Promise<string>((resolve) => {
        resolveReq = resolve;
      });
    };

    const p1 = dedupeFetch("devices:list", fetcher, 2_000);
    const p2 = dedupeFetch("devices:list", fetcher, 2_000);
    expect(calls).toBe(1);
    expect(p1).toBe(p2);

    resolveReq("ok-payload");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe("ok-payload");
    expect(r2).toBe("ok-payload");
  });

  it("serves cached result within TTL and refetches once TTL expires", async () => {
    let calls = 0;
    const fetcher = async () => `v-${++calls}`;

    expect(await dedupeFetch("projects:all", fetcher, 3_000)).toBe("v-1");
    vi.advanceTimersByTime(1_500);
    expect(await dedupeFetch("projects:all", fetcher, 3_000)).toBe("v-1");
    expect(calls).toBe(1);

    vi.advanceTimersByTime(2_000);
    expect(await dedupeFetch("projects:all", fetcher, 3_000)).toBe("v-2");
    expect(calls).toBe(2);
  });

  it("does not cache failed requests so subsequent callers retry cleanly", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return "recovered";
    };

    await expect(dedupeFetch("quotas:dev1", fetcher, 5_000)).rejects.toThrow("boom");
    expect(await dedupeFetch("quotas:dev1", fetcher, 5_000)).toBe("recovered");
    expect(calls).toBe(2);
  });

  it("invalidates by prefix and prevents an older in-flight request from poisoning the cache", async () => {
    let resolveStale!: (v: string) => void;
    let calls = 0;
    const stalePromise = dedupeFetch(
      "get:https://mem.test/api/agent/quotas",
      () => {
        calls += 1;
        return new Promise<string>((resolve) => {
          resolveStale = resolve;
        });
      },
      5_000,
    );

    invalidateDedupeKey("/api/agent/quotas");

    // Stale in-flight resolves after invalidation: must not populate TTL cache
    resolveStale("stale-value");
    expect(await stalePromise).toBe("stale-value");

    const freshValue = await dedupeFetch(
      "get:https://mem.test/api/agent/quotas",
      async () => {
        calls += 1;
        return "fresh-value";
      },
      5_000,
    );
    expect(freshValue).toBe("fresh-value");
    expect(calls).toBe(2);
  });

  it("integrates with api.getDevices, api.listProjects, api.getAgentQuotas and invalidateApiCache", async () => {
    vi.resetModules();
    let fetchCount = 0;
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === "dr_token" ? "tok" : null),
      removeItem: () => {},
    });
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.test/ask",
        origin: "https://mem.test",
        protocol: "https:",
        hostname: "mem.test",
        port: "",
        pathname: "/ask",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        fetchCount += 1;
        const url = String(input);
        if (url.includes("/api/agent/quotas")) {
          return new Response(JSON.stringify({ devices: [], fetched_at: fetchCount }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify([{ id: `item-${fetchCount}` }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const { api, invalidateApiCache } = await import("../src/lib/api-client");

    // Concurrent calls to getDevices collapse into one HTTP request
    const [d1, d2] = await Promise.all([api.getDevices(), api.getDevices()]);
    expect(d1).toEqual(d2);
    expect(fetchCount).toBe(1);

    // Invalidating /api/devices forces a real refetch
    invalidateApiCache("/api/devices");
    await api.getDevices();
    expect(fetchCount).toBe(2);

    // listProjects deduplicates within short TTL and invalidates properly
    await Promise.all([api.listProjects("claude_code", "dev-1"), api.listProjects("claude_code", "dev-1")]);
    expect(fetchCount).toBe(3);
    invalidateApiCache("/api/projects");
    await api.listProjects("claude_code", "dev-1");
    expect(fetchCount).toBe(4);

    // getAgentQuotas caches within short TTL, refreshAgentQuotas busts it
    await api.getAgentQuotas("dev-1");
    await api.getAgentQuotas("dev-1");
    expect(fetchCount).toBe(5);
    await api.refreshAgentQuotas("dev-1");
    expect(fetchCount).toBe(6);
    await api.getAgentQuotas("dev-1");
    expect(fetchCount).toBe(7);
  });
});
