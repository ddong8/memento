import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationMutationTracker } from "../src/lib/ask/conversation-mutations";
import type { AskConversationSummary } from "../src/lib/api-client";

let fetchCalls = 0;
let fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;

beforeEach(() => {
  vi.resetModules();
  fetchCalls = 0;
  fetchImpl = async () => new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "dr_token" ? "tok" : null), removeItem: () => {} });
  vi.stubGlobal("window", {
    location: { href: "https://mem.ihasy.com/ask", origin: "https://mem.ihasy.com", protocol: "https:", hostname: "mem.ihasy.com", port: "", pathname: "/ask" },
  });
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    fetchCalls += 1;
    return fetchImpl(url, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mkConv(id: string, pinned = false, title = "会话"): AskConversationSummary {
  return {
    id,
    title,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    device_id: null,
    config: pinned ? { pinned: true } : {},
    message_count: 2,
  };
}

describe("conversation pin & rename cache invalidation", () => {
  it("invalidates the 60s conversation list cache and ETag when updateAskConversation toggles pinned", async () => {
    let pinned = false;
    fetchImpl = async (url, init) => {
      if ((init?.method || "GET").toUpperCase() === "PATCH") {
        const body = JSON.parse(String(init?.body || "{}")) as { pinned?: boolean };
        pinned = Boolean(body.pinned);
        return new Response(JSON.stringify({ ok: true, config: { pinned } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([mkConv("c1", pinned)]), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          ETag: pinned ? '"etag-pinned"' : '"etag-unpinned"',
        },
      });
    };

    const { api } = await import("../src/lib/api-client");

    // 1. Opening HistoryDrawer warms the 60s list cache
    const first = await api.listAskConversations("all", 500);
    expect(first[0]?.config?.pinned).toBeFalsy();
    expect(fetchCalls).toBe(1);

    // 2. Pin the conversation via PATCH
    await api.updateAskConversation("c1", { pinned: true });
    expect(fetchCalls).toBe(2);

    // 3. Reopening HistoryDrawer within 60s MUST NOT hit stale unpinned cache
    const afterPin = await api.listAskConversations("all", 500);
    expect(fetchCalls).toBe(3);
    expect(afterPin[0]?.config?.pinned).toBe(true);
  });

  it("prevents an in-flight pre-PATCH GET from poisoning the list cache after PATCH resolves", async () => {
    let resolveStaleGet!: (r: Response) => void;
    let getCount = 0;
    fetchImpl = (url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "PATCH") {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, config: { pinned: true } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      getCount += 1;
      if (getCount === 1) {
        return new Promise<Response>((r) => {
          resolveStaleGet = r;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify([mkConv("c1", true)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    };

    const { api } = await import("../src/lib/api-client");

    // 1. Pre-PATCH list fetch is in-flight
    const staleGetPromise = api.listAskConversations("all", 500);
    // 2. User pins c1 while that GET is still on the wire
    await api.updateAskConversation("c1", { pinned: true });
    // 3. Stale GET resolves AFTER PATCH completed
    resolveStaleGet(
      new Response(JSON.stringify([mkConv("c1", false)]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await staleGetPromise;

    // 4. Next list fetch must NOT receive the stale pre-PATCH response from _cache
    const fresh = await api.listAskConversations("all", 500);
    expect(getCount).toBe(2);
    expect(fresh[0]?.config?.pinned).toBe(true);
  });
});

describe("createConversationMutationTracker", () => {
  it("preserves optimistic pin across pre-PATCH and mid-PATCH list fetches, then yields to post-PATCH server truth", () => {
    const tracker = createConversationMutationTracker();

    // GET #1 starts before user clicks pin
    const get1Seq = tracker.currentSeq();
    const opSeq = tracker.beginPin("c1", true);

    // GET #2 starts while PATCH is in-flight
    const get2Seq = tracker.currentSeq();
    const reconciledMid = tracker.reconcileList([mkConv("c1", false)], get2Seq);
    expect(reconciledMid[0]?.config?.pinned).toBe(true);

    // PATCH completes on server
    tracker.finishPin("c1", opSeq);

    // GET #1 (started before PATCH) finally arrives with stale unpinned data -> still preserved!
    const reconciledStale1 = tracker.reconcileList([mkConv("c1", false)], get1Seq);
    expect(reconciledStale1[0]?.config?.pinned).toBe(true);

    // GET #2 (started before PATCH finished) arrives with stale unpinned data -> still preserved!
    const reconciledStale2 = tracker.reconcileList([mkConv("c1", false)], get2Seq);
    expect(reconciledStale2[0]?.config?.pinned).toBe(true);

    // GET #3 starts AFTER PATCH settled (e.g. another device later unpinned c1) -> server truth wins!
    const get3Seq = tracker.currentSeq();
    const reconciledFresh = tracker.reconcileList([mkConv("c1", false)], get3Seq);
    expect(reconciledFresh[0]?.config?.pinned).toBeFalsy();
  });

  it("handles rollback and rapid double-toggle without clobbering newer clicks or orthogonal renames", () => {
    const tracker = createConversationMutationTracker();

    const pinSeq1 = tracker.beginPin("c1", true);
    const titleSeq = tracker.beginTitle("c1", "新标题");
    // Rapid second click unpins before first PATCH fails
    const pinSeq2 = tracker.beginPin("c1", false);

    // Older failed PATCH must NOT roll back the newer click
    expect(tracker.rollbackPin("c1", pinSeq1)).toBe(false);
    expect(tracker.pendingPinOf("c1")).toBe(false);
    expect(tracker.pendingTitleOf("c1")).toBe("新标题");

    // Newer PATCH fails -> rolls back pin only, leaving orthogonal rename intact
    expect(tracker.rollbackPin("c1", pinSeq2)).toBe(true);
    expect(tracker.pendingPinOf("c1")).toBeUndefined();
    expect(tracker.pendingTitleOf("c1")).toBe("新标题");

    tracker.finishTitle("c1", titleSeq);
  });
});
