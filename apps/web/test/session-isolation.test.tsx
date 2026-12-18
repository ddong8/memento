// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nContext, locales } from "@/lib/i18n";
import {
  CONVERSATIONS_CACHE_KEY,
  QUOTAS_CACHE_KEY,
  RECENT_TURNS_CACHE_KEY,
  SNAPSHOT_KEY,
  clearAllAskCaches,
  conversationTurnsCache,
  getCachedProjects,
  getCachedSessions,
  getImmediateCapabilities,
  saveCachedConversations,
  saveCachedProjects,
  saveCachedSessions,
  saveCapabilitiesCache,
  saveLocalConvSnapshot,
  saveToRecentConvTurnsCache,
} from "@/lib/ask/cache";
import { isServerSwitchingInProgress, setServerSwitchingInProgress } from "@/lib/server-endpoint";
import ServerSwitchModal from "@/components/server/ServerSwitchModal";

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
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    },
  };
}

describe("multi-account & server-switch session isolation", () => {
  afterEach(() => {
    setServerSwitchingInProgress(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("clearAllAskCaches empties memory maps and user-scoped localStorage keys", () => {
    const { store, storage } = createStorageMock();
    vi.stubGlobal("localStorage", storage);

    saveLocalConvSnapshot({ id: "conv-1", turns: [{ role: "user", content: "secret" }] });
    saveToRecentConvTurnsCache("conv-1", [{ role: "user", content: "secret" }]);
    saveCachedConversations([{ id: "conv-1", title: "old", updated_at: "2026-01-01T00:00:00Z" } as never]);
    saveCachedProjects("claude", "dev-1", [{ id: "p1", title: "SecretRepo" } as never]);
    saveCachedSessions("p1", "dev-1", [{ id: "s1", title: "Session1" } as never]);
    saveCapabilitiesCache("claude", "dev-1", {
      tool: "claude",
      models: [{ id: "opus", name: "Opus" }],
      default_model: "opus",
      supports_effort: true,
      default_effort: "high",
      effort_options: [{ id: "high", name: "High" }],
    });
    localStorage.setItem(QUOTAS_CACHE_KEY, JSON.stringify({ ok: true }));
    localStorage.setItem(`${QUOTAS_CACHE_KEY}_dev-1`, JSON.stringify({ ok: true }));
    localStorage.setItem("memento_last_route", "/ask?id=conv-1");
    // Unrelated preference must survive
    localStorage.setItem("dr_locale", "zh-CN");

    expect(conversationTurnsCache.has("conv-1")).toBe(true);
    expect(getCachedProjects("claude", "dev-1")).toHaveLength(1);
    expect(getCachedSessions("p1", "dev-1")).toHaveLength(1);

    clearAllAskCaches();

    expect(conversationTurnsCache.size).toBe(0);
    expect(getCachedProjects("claude", "dev-1")).toEqual([]);
    expect(getCachedSessions("p1", "dev-1")).toEqual([]);
    expect(getImmediateCapabilities("claude", "dev-1")?.default_model).toBe("");
    expect(store.has(SNAPSHOT_KEY)).toBe(false);
    expect(store.has(CONVERSATIONS_CACHE_KEY)).toBe(false);
    expect(store.has(RECENT_TURNS_CACHE_KEY)).toBe(false);
    expect(store.has(QUOTAS_CACHE_KEY)).toBe(false);
    expect(store.has(`${QUOTAS_CACHE_KEY}_dev-1`)).toBe(false);
    expect(store.has("memento_last_route")).toBe(false);
    expect(Array.from(store.keys()).some((k) => k.startsWith("memento_cached_projs_v2_"))).toBe(false);
    expect(Array.from(store.keys()).some((k) => k.startsWith("memento_cached_sess_v2_"))).toBe(false);
    expect(Array.from(store.keys()).some((k) => k.startsWith("memento_caps_v2_"))).toBe(false);
    expect(store.get("dr_locale")).toBe("zh-CN");
  });

  it("resetLiveEvents aborts SSE, drops Last-Event-ID, sets connected=false, and stops reconnects until woken", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const enc = new TextEncoder();
    const calls: Array<{ headers: Record<string, string>; aborted: boolean; ctrl?: ReadableStreamDefaultController<Uint8Array> }> = [];
    const { storage } = createStorageMock();
    storage.setItem("dr_token", "tok-user-A");
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const call: (typeof calls)[number] = {
        headers: { ...(init.headers as Record<string, string>) },
        aborted: false,
      };
      calls.push(call);
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          call.aborted = true;
          reject(new DOMException("aborted", "AbortError"));
          try {
            call.ctrl?.error(new DOMException("aborted", "AbortError"));
          } catch {}
        });
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (call.ctrl = c) });
        resolve(new Response(body, { status: 200 }));
      });
    });

    const live = await import("../src/lib/live-events");
    const received: string[] = [];
    live.onLiveEvent("ask_run", (e) => received.push(String((e.data as { id?: string }).id)));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.Authorization).toBe("Bearer tok-user-A");

    calls[0]!.ctrl!.enqueue(enc.encode('id: 9001\ndata: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // Account switch / logout: resetLiveEvents must abort SSE, clear Last-Event-ID, and NOT reconnect while stopped
    live.resetLiveEvents();
    expect(live.isLiveConnected()).toBe(false);
    expect(calls[0]!.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);

    // New user signs in -> wakeLiveEvents starts fresh SSE with new token and NO stale Last-Event-ID
    storage.setItem("dr_token", "tok-user-B");
    live.wakeLiveEvents();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers.Authorization).toBe("Bearer tok-user-B");
    expect(calls[1]!.headers["Last-Event-ID"]).toBeUndefined();
  });

  it("Web ServerSwitchModal enables serverSwitchingInProgress before clearing dr_token", async () => {
    const { store, storage } = createStorageMock();
    storage.setItem("dr_token", "tok-old");
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <I18nContext.Provider value={{ locale: "zh-CN", t: locales["zh-CN"].translations, setLocale: () => {} }}>
            <ServerSwitchModal initialOpen />
          </I18nContext.Provider>,
        );
        await Promise.resolve();
      });

      let switchingFlagWhenTokenCleared = false;
      const origRemove = storage.removeItem;
      storage.removeItem = (k: string) => {
        if (k === "dr_token") {
          switchingFlagWhenTokenCleared = isServerSwitchingInProgress();
        }
        origRemove(k);
      };

      const officialCard = document.body.querySelector<HTMLElement>('[data-testid="preset-official-cloud"]');
      expect(officialCard).not.toBeNull();
      await act(async () => {
        officialCard!.click();
        await Promise.resolve();
      });

      expect(switchingFlagWhenTokenCleared).toBe(true);
      expect(isServerSwitchingInProgress()).toBe(true);
      expect(store.has("dr_token")).toBe(false);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("wires resetUserSessionState in auth-context and binds RouteKeepAlive key to user id in client-layout", () => {
    const authCtx = readFileSync(join(__dirname, "../src/lib/auth-context.tsx"), "utf8");
    const layout = readFileSync(join(__dirname, "../src/app/client-layout.tsx"), "utf8");

    expect(authCtx).toContain("export function resetUserSessionState()");
    expect(authCtx).toContain("invalidateApiCache()");
    expect(authCtx).toContain("resetLiveEvents()");
    expect(authCtx).toContain("clearAllAskCaches()");
    expect(authCtx).toContain("clearVideoCache()");
    expect(layout).toContain('<RouteKeepAlive key={user?.id ?? "anon"}>');
  });
});
