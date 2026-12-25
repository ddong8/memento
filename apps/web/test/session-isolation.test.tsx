// @vitest-environment happy-dom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  clearVideoCacheMock,
  mockAuthState,
} = vi.hoisted(() => ({
  clearVideoCacheMock: vi.fn(async () => {}),
  mockAuthState: {
    user: { id: "user-A", email: "a@example.com", name: "User A", role: "owner" } as {
      id: string;
      email: string;
      name: string;
      role: string;
    } | null,
    token: "tok-user-A" as string | null,
    loading: false,
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/ask",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("@/lib/video-cache", () => ({
  clearVideoCache: () => clearVideoCacheMock(),
}));

vi.mock("@/lib/plugins-context", () => ({
  PluginProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/lib/device-context", () => ({
  DeviceProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useDevice: () => ({ devices: [], selectedDeviceId: null, setSelectedDeviceId: vi.fn(), deviceParam: "" }),
}));
vi.mock("@/lib/theme-context", () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/layout/Sidebar", () => ({ default: () => <nav data-testid="sidebar" /> }));
vi.mock("@/components/layout/Header", () => ({ default: () => <header data-testid="header" /> }));
vi.mock("@/components/agent/ActiveRunsMonitor", () => ({ default: () => null }));
vi.mock("@/components/ui/ConfirmDialog", () => ({ GlobalDialogHost: () => null }));
vi.mock("@/lib/build-update", () => ({
  watchForNewBuild: () => () => {},
  reloadIfNewBuild: () => {},
  installChunkErrorRecovery: () => () => {},
  isChunkLoadError: () => false,
  recoverFromChunkError: async () => false,
  clearSwStaticCacheBeforeReload: () => {},
  isNewBuildAvailable: () => false,
  subscribeNewBuildAvailable: () => () => {},
  applyPendingBuildUpdate: () => false,
}));

vi.mock("@/lib/auth-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/auth-context")>();
  return {
    ...actual,
    AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useAuth: () => ({
      user: mockAuthState.user,
      token: mockAuthState.token,
      loading: mockAuthState.loading,
      login: vi.fn(),
      setAccessToken: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      refreshMe: vi.fn(),
      setUser: vi.fn(),
    }),
  };
});

import { I18nContext } from "@/lib/i18n";
import { locales } from "@/lib/i18n/locales-sync";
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
import { api, invalidateApiCache } from "@/lib/api-client";
import { resetUserSessionState } from "@/lib/auth-context";
import { isServerSwitchingInProgress, setServerSwitchingInProgress } from "@/lib/server-endpoint";
import ServerSwitchModal from "@/components/server/ServerSwitchModal";
import ClientLayout from "@/app/client-layout";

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
    clearVideoCacheMock.mockClear();
    invalidateApiCache();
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
          } catch (err) {
            void err;
          }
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

  it("wires resetUserSessionState in auth-context and binds RouteKeepAlive key to user id in client-layout", async () => {
    const { store, storage } = createStorageMock();
    storage.setItem("dr_token", "tok-a");
    vi.stubGlobal("localStorage", storage);

    let fetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCount += 1;
        return new Response(JSON.stringify([{ id: "d1", device_id: "d1", name: "Mac", online: true }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    // Seed API cache + Ask caches, then invoke resetUserSessionState()
    await api.getDevices();
    expect(fetchCount).toBe(1);
    saveLocalConvSnapshot({ id: "conv-secret", turns: [{ role: "user", content: "private" }] });
    saveToRecentConvTurnsCache("conv-secret", [{ role: "user", content: "private" }]);

    resetUserSessionState();

    // All user-scoped caches are flushed: API re-fetches, Ask caches empty, lazy video cache cleared
    expect(conversationTurnsCache.size).toBe(0);
    expect(store.has(SNAPSHOT_KEY)).toBe(false);
    await vi.waitFor(() => {
      expect(clearVideoCacheMock).toHaveBeenCalledTimes(1);
    });
    await api.getDevices();
    expect(fetchCount).toBe(2);

    // Verify RouteKeepAlive inside ClientLayout remounts subtree cleanly when user.id changes
    let mountSeq = 0;
    function StatefulRouteChild() {
      const [instanceId] = useState(() => ++mountSeq);
      return <div data-testid="keepalive-instance">{instanceId}</div>;
    }

    mockAuthState.user = { id: "user-A", email: "a@example.com", name: "A", role: "owner" };
    mockAuthState.token = "tok-A";
    mockAuthState.loading = false;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <ClientLayout>
            <StatefulRouteChild />
          </ClientLayout>,
        );
      });
      // AuthenticatedAppShell is dynamically split out of ClientLayout; wait for the chunk promise to settle
      for (let i = 0; i < 10 && !host.querySelector('[data-testid="keepalive-instance"]'); i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
      }
      expect(host.querySelector('[data-testid="keepalive-instance"]')?.textContent).toBe("1");

      // Switch authenticated user -> RouteKeepAlive key={user?.id ?? "anon"} resets all cached route state
      mockAuthState.user = { id: "user-B", email: "b@example.com", name: "B", role: "owner" };
      await act(async () => {
        root.render(
          <ClientLayout>
            <StatefulRouteChild />
          </ClientLayout>,
        );
      });
      expect(host.querySelector('[data-testid="keepalive-instance"]')?.textContent).toBe("2");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
