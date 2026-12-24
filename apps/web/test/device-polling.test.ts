// @vitest-environment happy-dom
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getDevicesMock, getDevicesFreshMock, getAgentQuotasMock, authFetchMock, invalidateApiCacheSpy } = vi.hoisted(() => ({
  getDevicesMock: vi.fn(),
  getDevicesFreshMock: vi.fn(),
  getAgentQuotasMock: vi.fn(),
  authFetchMock: vi.fn(),
  invalidateApiCacheSpy: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/ask",
}));

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: { href: string; children: ReactNode; prefetch?: boolean }) =>
    React.createElement("a", { href, ...props }, children),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    invalidateApiCache: (...args: unknown[]) => {
      invalidateApiCacheSpy(...args);
      return actual.invalidateApiCache(...(args as Parameters<typeof actual.invalidateApiCache>));
    },
    authFetch: (...args: unknown[]) => authFetchMock(...args),
    api: {
      ...actual.api,
      getDevicesFresh: (...args: unknown[]) => getDevicesFreshMock(...args),
      getDevices: (...args: unknown[]) => getDevicesMock(...args),
      getAgentQuotas: (...args: unknown[]) => getAgentQuotasMock(...args),
      listAskConversations: vi.fn(async () => []),
      listAskRuns: vi.fn(async () => []),
      getRecentActiveConversation: vi.fn(async () => null),
      listProjects: vi.fn(async () => []),
      getTodos: vi.fn(async () => ({ counts: { open: 0 } })),
      getMediaUploadConfig: vi.fn(async () => ({ max_attachment_mb: 500 })),
    },
  };
});

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));
vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => false, getPlugin: () => null }),
}));
vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), skin: "aurora" }),
}));
vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));
vi.mock("@/lib/desktop", () => ({ desktop: () => null }));
vi.mock("@/components/UserMenu", () => ({ UserMenu: () => React.createElement("div", { "data-testid": "user-menu" }) }));
vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
  sendLocalNotification: vi.fn(),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u1", email: "a@b.com", name: "Ada", role: "owner", status: "active" },
    token: "tok-poll",
    loading: false,
  }),
}));

import {
  createDeviceWarmupGuard,
  FAST_POLL_MS,
  SLOW_POLL_MS,
  startDevicePolling,
  type PolledDevice,
} from "../src/lib/ask/device-polling";
import { clearAllAskCaches } from "../src/lib/ask/cache";
import { DeviceProvider } from "../src/lib/device-context";
import AskPage from "../src/app/ask/page";
import { DevicesView } from "../src/components/devices/DevicesView";
import Sidebar from "../src/components/layout/Sidebar";
import { AgentQuotaPopover } from "../src/components/quota/AgentQuotaPopover";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// "单机版的第一次登录时显示设备离线" (2026-12-03) and
// "从单机版切换到官方云服务版后，首次登录，本机的设备显示不在线" (2026-12-05):
// the page read the device list once (or backed off to 30 s because other cloud devices were already online)
// while the local daemon was still starting; it now reacts immediately to SSE/daemon wakeups and keeps fast
// polling during post-login warmup until this machine is online.
describe("ask page device polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearAllAskCaches();
    window.history.replaceState(null, "", "/ask");
    const store = new Map<string, string>([["dr_token", "tok-poll"]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    getDevicesMock.mockReset().mockResolvedValue([
      { id: "d1", device_id: "mac-local", name: "Mac", online: false, last_heartbeat: null, document_count: 0, tools: [], created_at: "2026-12-01T00:00:00Z" },
    ]);
    getDevicesFreshMock.mockReset().mockResolvedValue([
      { id: "d1", device_id: "mac-local", name: "Mac", online: false, last_heartbeat: null, document_count: 0, tools: [], created_at: "2026-12-01T00:00:00Z" },
    ]);
    getAgentQuotasMock.mockReset().mockResolvedValue({ tools: {}, device_online: true });
    invalidateApiCacheSpy.mockReset();
    authFetchMock.mockReset().mockImplementation(async () =>
      new Response(JSON.stringify([{ id: "d1", device_id: "mac-local", name: "Mac", online: false, tools: [] }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAllAskCaches();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const setup = (responses: PolledDevice[][], visible = () => true) => {
    let list: PolledDevice[] = [{ device_id: "win", online: false, last_heartbeat: "2026-11-30T14:10:35Z" }];
    const fetch = vi.fn(async () => responses.shift() ?? list);
    const apply = vi.fn((next: PolledDevice[]) => {
      list = next;
    });
    let onVis: () => void = () => {};
    const stop = startDevicePolling({ fetch, current: () => list, apply, visible, onVisibilityChange: (fn) => ((onVis = fn), () => {}) });
    return { fetch, apply, stop, list: () => list, visibilityChanged: () => onVis() };
  };

  it("asks every 5 s until the device comes online, then every 30 s", async () => {
    const online = [{ device_id: "win", online: true, last_heartbeat: "2026-12-03T10:00:00Z" }];
    const t = setup([[{ device_id: "win", online: false, last_heartbeat: "2026-11-30T14:10:35Z" }], online]);
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.apply).not.toHaveBeenCalled(); // nothing changed: no re-render
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    expect(t.list()[0]?.online).toBe(true);
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 2);
    expect(t.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
    expect(t.fetch).toHaveBeenCalledTimes(3);
    t.stop();
  });

  it("a hidden window doesn't ask; coming back asks at once; stop ends it", async () => {
    let shown = false;
    const t = setup([], () => shown);
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 3);
    expect(t.fetch).not.toHaveBeenCalled();
    shown = true;
    t.visibilityChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    t.stop();
    await vi.advanceTimersByTimeAsync(SLOW_POLL_MS * 2);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps fast 5 s polling during warmup when other cloud devices are online but this computer is still offline", async () => {
    let list: PolledDevice[] = [
      { device_id: "vps3", online: true, last_heartbeat: "2026-12-05T12:20:30Z" },
      { device_id: "mac-local", online: false, last_heartbeat: "2026-12-04T13:10:09Z" },
    ];
    const responses: PolledDevice[][] = [
      list,
      [
        { device_id: "vps3", online: true, last_heartbeat: "2026-12-05T12:20:35Z" },
        { device_id: "mac-local", online: true, last_heartbeat: "2026-12-05T12:20:41Z" },
      ],
    ];
    const fetch = vi.fn(async () => responses.shift() ?? list);
    const apply = vi.fn((next: PolledDevice[]) => {
      list = next;
    });
    const stop = startDevicePolling({
      fetch,
      current: () => list,
      apply,
      visible: () => true,
      onVisibilityChange: () => () => {},
      shouldPollFast: createDeviceWarmupGuard({ warmupMs: 30_000, localDeviceId: () => "mac-local" }),
    });

    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(list.find((d) => d.device_id === "mac-local")?.online).toBe(false);

    // Even though vps3 was already online, fast 5 s polling continued until mac-local came online
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(list.find((d) => d.device_id === "mac-local")?.online).toBe(true);

    // Once mac-local is online, drops to slow 30 s cadence
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 2);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SLOW_POLL_MS);
    expect(fetch).toHaveBeenCalledTimes(3);
    stop();
  });

  it("wakes up immediately on external device_status / daemon events and queues one follow-up if triggered mid-fetch", async () => {
    let list: PolledDevice[] = [
      { device_id: "vps3", online: true },
      { device_id: "mac-local", online: false },
    ];
    let resolveFirst: ((v: PolledDevice[]) => void) | null = null;
    let call = 0;
    const fetch = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<PolledDevice[]>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve([
        { device_id: "vps3", online: true },
        { device_id: "mac-local", online: true },
      ]);
    });
    const apply = vi.fn((next: PolledDevice[]) => {
      list = next;
    });
    let triggerExt: () => void = () => {};
    const stop = startDevicePolling({
      fetch,
      current: () => list,
      apply,
      visible: () => true,
      onVisibilityChange: () => () => {},
      subscribe: (trigger) => {
        triggerExt = trigger;
        return () => {};
      },
    });

    // External wakeup before the 5 s timer fires -> starts fetch #1 immediately
    triggerExt();
    expect(fetch).toHaveBeenCalledTimes(1);

    // Second SSE event arrives while fetch #1 is still in flight -> queued, not dropped
    triggerExt();
    resolveFirst!([
      { device_id: "vps3", online: true },
      { device_id: "mac-local", online: false },
    ]);
    await vi.advanceTimersByTimeAsync(0);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(list.find((d) => d.device_id === "mac-local")?.online).toBe(true);
    stop();
  });

  it("the ask page uses it, bypassing the 60 s response cache", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(AskPage));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initialCalls = getDevicesFreshMock.mock.calls.length;

      // After FAST_POLL_MS (5 s) while device is offline, AskPage polls via api.getDevicesFresh() (not cached getDevices)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(FAST_POLL_MS + 50);
      });
      expect(getDevicesFreshMock.mock.calls.length).toBeGreaterThan(initialCalls);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("wires live device_status & quota invalidation across live-events, DevicesView, Sidebar and quota popover", async () => {
    // 1) live-events.ts invalidates /api/devices and /api/agent/quotas on SSE device_status
    vi.resetModules();
    const enc = new TextEncoder();
    let sseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/events/stream")) {
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          const body = new ReadableStream<Uint8Array>({ start: (c) => void (sseCtrl = c) });
          resolve(new Response(body, { status: 200 }));
        });
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const realLiveMod = await import("../src/lib/live-events");
    const offStatus = realLiveMod.onLiveEvent("device_status", () => {});
    await vi.advanceTimersByTimeAsync(0);
    invalidateApiCacheSpy.mockClear();
    sseCtrl!.enqueue(enc.encode('event: device_status\ndata: {"type":"device_status","data":{"device_id":"mac","online":true},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);

    expect(invalidateApiCacheSpy).toHaveBeenCalledWith("/api/devices");
    expect(invalidateApiCacheSpy).toHaveBeenCalledWith("/api/agent/quotas");
    offStatus();
    realLiveMod.resetLiveEvents();

    // 2) DevicesView fetches via api.getDevices/getDevicesFresh (no raw authFetch) and starts fast polling
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      authFetchMock.mockClear();
      getDevicesMock.mockClear();
      getDevicesFreshMock.mockClear();
      await act(async () => {
        root.render(React.createElement(DevicesView));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(authFetchMock).not.toHaveBeenCalled();
      expect(getDevicesMock.mock.calls.length + getDevicesFreshMock.mock.calls.length).toBeGreaterThanOrEqual(1);
      const initialFreshCalls = getDevicesFreshMock.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(FAST_POLL_MS + 50);
      });
      expect(getDevicesFreshMock.mock.calls.length).toBeGreaterThan(initialFreshCalls);

      // 3) DeviceProvider subscribes to device wakeups and refreshes via getDevicesFresh; Sidebar consumes useDevice()
      getDevicesMock.mockClear();
      getDevicesFreshMock.mockClear();
      await act(async () => {
        root.render(
          React.createElement(
            DeviceProvider,
            null,
            React.createElement(Sidebar, { open: true, onClose: vi.fn() }),
          ),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // Mount triggers DeviceProvider's single getDevices() (not an extra duplicate Sidebar getDevicesFresh)
      expect(getDevicesMock).toHaveBeenCalledTimes(1);
      expect(getDevicesFreshMock).toHaveBeenCalledTimes(0);
      const sidebarCallsBefore = getDevicesFreshMock.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new Event("memento_app_active"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getDevicesFreshMock.mock.calls.length).toBeGreaterThan(sidebarCallsBefore);

      // 4) AgentQuotaPopover calls api.getAgentQuotas with skipCache: true when opened
      getAgentQuotasMock.mockClear();
      await act(async () => {
        root.render(React.createElement(AgentQuotaPopover, { isOpen: true, onClose: vi.fn(), deviceId: "mac-local" }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(getAgentQuotasMock).toHaveBeenCalledWith("mac-local", expect.objectContaining({ skipCache: true }));
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
