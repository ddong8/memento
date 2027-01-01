// @vitest-environment happy-dom
import React, { act, useContext, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LayoutRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { APP_ACTIVE_EVENT, APP_BACKGROUND_EVENT } from "@/lib/mobile-lifecycle";
import type { AskRunSummary } from "@/lib/api-client";

const harness = vi.hoisted(() => ({
  pathname: "/ask",
  token: "tok-mobile-perf" as string | null,
  user: { id: "u-perf", email: "perf@test.local", name: "Perf", role: "owner", status: "active" } as {
    id: string;
    email: string;
    name: string;
    role: string;
    status: string;
  } | null,
  authLoading: false,
  apiBase: "https://mem.test",
  getDevices: vi.fn(),
  getDevicesFresh: vi.fn(),
  authFetch: vi.fn(),
  listAskRuns: vi.fn(),
  cancelAskRun: vi.fn(),
  deviceWakeupListeners: new Set<() => void>(),
  liveEventListeners: new Map<string, Set<(e: { type: string; data: Record<string, unknown> }) => void>>(),
  liveStatusListeners: new Set<(up: boolean) => void>(),
  liveConnected: false,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => harness.pathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    token: harness.token,
    user: harness.user,
    loading: harness.authLoading,
  }),
}));

vi.mock("@/lib/api-client", () => ({
  getApiBase: () => harness.apiBase,
  authFetch: (...args: unknown[]) => harness.authFetch(...args),
  forgetRunStatus: vi.fn(),
  api: {
    getDevices: (...args: unknown[]) => harness.getDevices(...args),
    getDevicesFresh: (...args: unknown[]) => harness.getDevicesFresh(...args),
    listAskRuns: (...args: unknown[]) => harness.listAskRuns(...args),
    cancelAskRun: (...args: unknown[]) => harness.cancelAskRun(...args),
  },
}));

vi.mock("@/lib/ask/device-polling", () => ({
  subscribeDeviceWakeups: (cb: () => void) => {
    harness.deviceWakeupListeners.add(cb);
    return () => {
      harness.deviceWakeupListeners.delete(cb);
    };
  },
}));

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false }),
}));

vi.mock("@/lib/native-notify", () => ({
  sendLocalNotification: vi.fn(),
}));

vi.mock("@/lib/live-events", () => ({
  onLiveEvent: (type: string, cb: (e: { type: string; data: Record<string, unknown> }) => void) => {
    let set = harness.liveEventListeners.get(type);
    if (!set) {
      set = new Set();
      harness.liveEventListeners.set(type, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  },
  onLiveStatus: (cb: (up: boolean) => void) => {
    harness.liveStatusListeners.add(cb);
    return () => {
      harness.liveStatusListeners.delete(cb);
    };
  },
  useLiveConnected: () => harness.liveConnected,
}));

import {
  DEVICES_CACHE_KEY,
  DEVICES_CACHE_TTL_MS,
  DEVICES_MOBILE_FALLBACK_DELAY_MS,
  DEVICES_MOBILE_IDLE_TIMEOUT_MS,
  DeviceProvider,
  clearCachedDevices,
  readCachedDevices,
  saveCachedDevices,
  useDevice,
  type Device,
} from "../src/lib/device-context";
import {
  PLUGINS_CACHE_KEY,
  PLUGINS_MOBILE_FALLBACK_DELAY_MS,
  PLUGINS_MOBILE_IDLE_TIMEOUT_MS,
  PluginProvider,
  usePlugins,
  type PluginItem,
  type PluginsResponse,
} from "../src/lib/plugins-context";
import ActiveRunsMonitor, {
  ACTIVE_RUNS_MOBILE_COLD_START_DELAY_MS,
  ACTIVE_RUNS_MOBILE_IDLE_TIMEOUT_MS,
  shouldDeferInitialRunsFetch,
} from "../src/components/agent/ActiveRunsMonitor";
import RouteKeepAlive, {
  DESKTOP_MAX_CACHED_ROUTES,
  MOBILE_BACKGROUND_EVICT_DELAY_MS,
  MOBILE_MAX_CACHED_ROUTES,
  computeBackgroundEvictedKeepAliveKeys,
  computeRetainedKeepAliveKeys,
} from "../src/components/layout/RouteKeepAlive";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createStorageMock() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      get length() {
        return map.size;
      },
    },
  };
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
}

function setMobileClientAttr(enabled: boolean) {
  if (enabled) {
    document.documentElement.setAttribute("data-client", "mobile");
  } else {
    document.documentElement.removeAttribute("data-client");
  }
}

function emitLiveEvent(type: string, data: Record<string, unknown>) {
  for (const cb of harness.liveEventListeners.get(type) ?? []) {
    cb({ type, data });
  }
}

function emitLiveStatus(up: boolean) {
  for (const cb of harness.liveStatusListeners) {
    cb(up);
  }
}

function makePlugin(id: string): PluginItem {
  return {
    id,
    name: id,
    version: "1.0.0",
    category: "media",
    icon: "sparkles",
    entry_route: `/${id}`,
    summary: "summary",
    highlights: [],
    fields: [],
    installed: true,
    enabled: true,
    configured: true,
    ready: true,
    config: {},
  };
}

describe("Mobile cold-start throttling & memory lifecycle optimizations", () => {
  const origInnerWidth = window.innerWidth;
  const origRic = (window as Window & { requestIdleCallback?: unknown }).requestIdleCallback;
  const origCic = (window as Window & { cancelIdleCallback?: unknown }).cancelIdleCallback;
  let host: HTMLDivElement;
  let root: Root;
  let storageMock: ReturnType<typeof createStorageMock>;

  beforeEach(() => {
    vi.useFakeTimers();
    harness.pathname = "/ask";
    harness.token = "tok-mobile-perf";
    harness.user = { id: "u-perf", email: "perf@test.local", name: "Perf", role: "owner", status: "active" };
    harness.authLoading = false;
    harness.apiBase = "https://mem.test";
    harness.liveConnected = false;
    harness.getDevices.mockReset().mockResolvedValue([]);
    harness.getDevicesFresh.mockReset().mockResolvedValue([]);
    harness.authFetch.mockReset().mockResolvedValue(
      new Response(JSON.stringify({ plugins: [makePlugin("studio")], server_capabilities: { studio: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    harness.listAskRuns.mockReset().mockResolvedValue([]);
    harness.cancelAskRun.mockReset().mockResolvedValue({});
    harness.deviceWakeupListeners.clear();
    harness.liveEventListeners.clear();
    harness.liveStatusListeners.clear();

    storageMock = createStorageMock();
    storageMock.storage.setItem("dr_token", "tok-mobile-perf");
    vi.stubGlobal("localStorage", storageMock.storage);

    setMobileClientAttr(false);
    setViewportWidth(1024);
    const winRecord = window as unknown as Record<string, unknown>;
    delete winRecord.requestIdleCallback;
    delete winRecord.cancelIdleCallback;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setMobileClientAttr(false);
    setViewportWidth(origInnerWidth);
    const winRecord = window as unknown as Record<string, unknown>;
    if (origRic !== undefined) {
      winRecord.requestIdleCallback = origRic;
    } else {
      delete winRecord.requestIdleCallback;
    }
    if (origCic !== undefined) {
      winRecord.cancelIdleCallback = origCic;
    } else {
      delete winRecord.cancelIdleCallback;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("1) DeviceProvider cache & mobile idle deferral", () => {
    it("caches sanitized device fields scoped by apiBase with 10-minute soft TTL", () => {
      const now = Date.UTC(2027, 0, 1, 10, 0, 0);
      saveCachedDevices(
        [
          {
            id: "d1",
            name: "Mac Studio",
            device_id: "mac-studio",
            last_heartbeat: "2027-01-01T09:59:30.000Z",
            online: true,
            // Extra sensitive/extraneous fields must be stripped before writing to localStorage
            collector_token: "SECRET_SHOULD_NOT_PERSIST",
            document_count: 999,
          } as unknown as Device,
        ],
        now,
        "https://mem.test",
      );

      const raw = storageMock.map.get(DEVICES_CACHE_KEY) ?? "";
      expect(raw).not.toContain("SECRET_SHOULD_NOT_PERSIST");
      expect(raw).not.toContain("document_count");

      // Valid within 10-minute soft TTL on matching apiBase
      expect(readCachedDevices(now + DEVICES_CACHE_TTL_MS - 1_000, "https://mem.test")).toEqual([
        {
          id: "d1",
          name: "Mac Studio",
          device_id: "mac-studio",
          last_heartbeat: "2027-01-01T09:59:30.000Z",
          online: true,
        },
      ]);

      // Different apiBase -> cache miss
      expect(readCachedDevices(now + 1_000, "https://other.test")).toBeNull();

      // Expired past 10-minute soft TTL -> cache miss
      expect(readCachedDevices(now + DEVICES_CACHE_TTL_MS + 1, "https://mem.test")).toBeNull();

      clearCachedDevices();
      expect(storageMock.map.has(DEVICES_CACHE_KEY)).toBe(false);
    });

    it("hydrates cached devices optimistically on mobile and defers getDevices() via fallback timer & requestIdleCallback", async () => {
      const now = Date.now();
      saveCachedDevices(
        [{ id: "d1", name: "Cached Mac", device_id: "mac-1", last_heartbeat: new Date(now).toISOString(), online: true }],
        now,
        harness.apiBase,
      );
      harness.getDevices.mockResolvedValue([
        { id: "d1", name: "Fresh Mac", device_id: "mac-1", last_heartbeat: new Date(now).toISOString(), online: true },
      ]);

      setViewportWidth(390);
      function Probe() {
        const { devices } = useDevice();
        return React.createElement("div", { "data-testid": "dev-names" }, devices.map((d) => d.name).join(","));
      }

      // Case A: setTimeout fallback (iOS WKWebView without requestIdleCallback)
      await act(async () => {
        root.render(React.createElement(DeviceProvider, null, React.createElement(Probe)));
      });
      // Immediately hydrated from cache with ZERO network call on cold start
      expect(host.querySelector('[data-testid="dev-names"]')?.textContent).toBe("Cached Mac");
      expect(harness.getDevices).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEVICES_MOBILE_FALLBACK_DELAY_MS - 50);
      });
      expect(harness.getDevices).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(harness.getDevices).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-testid="dev-names"]')?.textContent).toBe("Fresh Mac");

      // Case B: requestIdleCallback path (Android / Chromium)
      act(() => root.unmount());
      root = createRoot(host);
      harness.getDevices.mockClear();

      let idleCb: (() => void) | null = null;
      let idleOpts: { timeout?: number } | undefined;
      const ricMock = vi.fn((cb: () => void, opts?: { timeout?: number }) => {
        idleCb = cb;
        idleOpts = opts;
        return 42;
      });
      const cicMock = vi.fn();
      (window as Window & { requestIdleCallback?: unknown }).requestIdleCallback = ricMock;
      (window as Window & { cancelIdleCallback?: unknown }).cancelIdleCallback = cicMock;

      setViewportWidth(1024);
      setMobileClientAttr(true);

      await act(async () => {
        root.render(React.createElement(DeviceProvider, null, React.createElement(Probe)));
      });
      expect(ricMock).toHaveBeenCalledTimes(1);
      expect(idleOpts).toEqual({ timeout: DEVICES_MOBILE_IDLE_TIMEOUT_MS });
      expect(harness.getDevices).not.toHaveBeenCalled();

      await act(async () => {
        idleCb?.();
        await Promise.resolve();
      });
      expect(harness.getDevices).toHaveBeenCalledTimes(1);
    });

    it("cancels deferred mobile revalidation and refreshes immediately on wakeup events, fetches immediately when cache is empty, and clears cache on logout", async () => {
      const now = Date.now();
      saveCachedDevices(
        [{ id: "d1", name: "Cached Mac", device_id: "mac-1", last_heartbeat: null, online: false }],
        now,
        harness.apiBase,
      );
      harness.getDevicesFresh.mockResolvedValue([
        { id: "d1", name: "Woken Mac", device_id: "mac-1", last_heartbeat: new Date(now).toISOString(), online: true },
      ]);
      setMobileClientAttr(true);

      function Probe() {
        const { devices } = useDevice();
        return React.createElement("div", { "data-testid": "dev-count" }, String(devices.length));
      }

      await act(async () => {
        root.render(React.createElement(DeviceProvider, null, React.createElement(Probe)));
      });
      expect(harness.getDevices).not.toHaveBeenCalled();

      // Wakeup event arrives before 900ms deferral -> cancels deferral and immediately calls getDevicesFresh()
      await act(async () => {
        for (const fn of harness.deviceWakeupListeners) fn();
        await Promise.resolve();
      });
      expect(harness.getDevicesFresh).toHaveBeenCalledTimes(1);

      // Advancing past 900ms must NOT fire a duplicate getDevices()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEVICES_MOBILE_FALLBACK_DELAY_MS + 200);
      });
      expect(harness.getDevices).not.toHaveBeenCalled();

      // Logout clears cached devices & state
      harness.token = null;
      storageMock.storage.removeItem("dr_token");
      await act(async () => {
        root.render(React.createElement(DeviceProvider, null, React.createElement(Probe)));
      });
      expect(storageMock.map.has(DEVICES_CACHE_KEY)).toBe(false);
      expect(host.querySelector('[data-testid="dev-count"]')?.textContent).toBe("0");

      // Empty cache on mobile fetches immediately on login
      harness.token = "tok-new-account";
      storageMock.storage.setItem("dr_token", "tok-new-account");
      harness.getDevices.mockClear().mockResolvedValue([]);
      await act(async () => {
        root.render(React.createElement(DeviceProvider, null, React.createElement(Probe)));
      });
      expect(harness.getDevices).toHaveBeenCalledTimes(1);
    });
  });

  describe("2) PluginProvider mobile idle revalidation deferral", () => {
    it("defers /api/plugins revalidation on mobile when cache exists, survives user resolution, and fetches immediately when cache is absent", async () => {
      const cached: PluginsResponse = {
        plugins: [makePlugin("studio")],
        server_capabilities: { studio: true },
      };
      storageMock.storage.setItem(PLUGINS_CACHE_KEY, JSON.stringify(cached));
      setViewportWidth(390);
      harness.user = null;

      function Probe() {
        const { plugins, loaded } = usePlugins();
        return React.createElement("div", { "data-loaded": String(loaded) }, plugins.map((p) => p.id).join(","));
      }

      // 1) Mobile with cache (fallback timer): 0 fetches on mount, hydrated immediately
      await act(async () => {
        root.render(React.createElement(PluginProvider, null, React.createElement(Probe)));
      });
      expect(host.querySelector("[data-loaded]")?.getAttribute("data-loaded")).toBe("true");
      expect(host.textContent).toBe("studio");
      expect(harness.authFetch).not.toHaveBeenCalled();

      // User resolves shortly after token mount -> must NOT cancel pending deferred revalidation
      harness.user = { id: "u-perf", email: "perf@test.local", name: "Perf", role: "owner", status: "active" };
      await act(async () => {
        root.render(React.createElement(PluginProvider, null, React.createElement(Probe)));
        await vi.advanceTimersByTimeAsync(PLUGINS_MOBILE_FALLBACK_DELAY_MS - 100);
      });
      expect(harness.authFetch).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(harness.authFetch).toHaveBeenCalledTimes(1);
      expect(String(harness.authFetch.mock.calls[0]?.[0])).toContain("/api/plugins");

      // 2) Mobile with cache + requestIdleCallback uses { timeout: 2500 } and cancels cleanly on unmount
      act(() => root.unmount());
      root = createRoot(host);
      harness.authFetch.mockClear();

      let idleOpts: { timeout?: number } | undefined;
      const ricMock = vi.fn((_cb: () => void, opts?: { timeout?: number }) => {
        idleOpts = opts;
        return 77;
      });
      const cicMock = vi.fn();
      (window as Window & { requestIdleCallback?: unknown }).requestIdleCallback = ricMock;
      (window as Window & { cancelIdleCallback?: unknown }).cancelIdleCallback = cicMock;

      await act(async () => {
        root.render(React.createElement(PluginProvider, null, React.createElement(Probe)));
      });
      expect(ricMock).toHaveBeenCalledTimes(1);
      expect(idleOpts).toEqual({ timeout: PLUGINS_MOBILE_IDLE_TIMEOUT_MS });
      expect(harness.authFetch).not.toHaveBeenCalled();

      act(() => root.unmount());
      expect(cicMock).toHaveBeenCalledWith(77);
      expect(harness.authFetch).not.toHaveBeenCalled();

      // 3) Mobile with NO cache fetches immediately as before
      root = createRoot(host);
      storageMock.storage.removeItem(PLUGINS_CACHE_KEY);
      await act(async () => {
        root.render(React.createElement(PluginProvider, null, React.createElement(Probe)));
      });
      expect(harness.authFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("3) ActiveRunsMonitor cold-start deferral & background timer pausing", () => {
    const sampleRun: AskRunSummary = {
      conversation_id: "conv-bg-1",
      title: "后台任务",
      question: "跑测试",
      device_name: "Mac",
      started_at: Math.floor(Date.now() / 1000) - 10,
      elapsed_seconds: 10,
      done: false,
      cancelled: false,
      failed: false,
      events: 2,
    };

    it("gates cold-start deferral properly across mobile client, mobile /ask viewport, and desktop", () => {
      setMobileClientAttr(false);
      setViewportWidth(1280);
      expect(shouldDeferInitialRunsFetch("/ask")).toBe(false);

      setViewportWidth(390);
      expect(shouldDeferInitialRunsFetch("/ask")).toBe(true);
      expect(shouldDeferInitialRunsFetch("/")).toBe(true);
      expect(shouldDeferInitialRunsFetch("/memory")).toBe(false);

      setViewportWidth(1280);
      setMobileClientAttr(true);
      expect(shouldDeferInitialRunsFetch("/memory")).toBe(true);
      expect(shouldDeferInitialRunsFetch("/ask")).toBe(true);
    });

    it("defers cold-start fetchRuns on mobile /ask until idle/650ms, ignores initial SSE connect, and immediately syncs on ask_run or memento_app_active", async () => {
      setViewportWidth(390);
      harness.pathname = "/ask";
      harness.listAskRuns.mockResolvedValue([sampleRun]);

      // A) Fallback 650ms deferral + initial onLiveStatus(true) does not cancel deferral
      await act(async () => {
        root.render(React.createElement(ActiveRunsMonitor));
      });
      expect(harness.listAskRuns).not.toHaveBeenCalled();

      await act(async () => {
        emitLiveStatus(true);
        await vi.advanceTimersByTimeAsync(ACTIVE_RUNS_MOBILE_COLD_START_DELAY_MS - 50);
      });
      expect(harness.listAskRuns).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(harness.listAskRuns).toHaveBeenCalledTimes(1);

      // B) SSE ask_run event cancels deferral immediately & syncs without duplicate later fetch
      act(() => root.unmount());
      root = createRoot(host);
      harness.listAskRuns.mockClear();

      let ricOpts: { timeout?: number } | undefined;
      const ricMock = vi.fn((_cb: () => void, opts?: { timeout?: number }) => {
        ricOpts = opts;
        return 91;
      });
      const cicMock = vi.fn();
      (window as Window & { requestIdleCallback?: unknown }).requestIdleCallback = ricMock;
      (window as Window & { cancelIdleCallback?: unknown }).cancelIdleCallback = cicMock;

      await act(async () => {
        root.render(React.createElement(ActiveRunsMonitor));
      });
      expect(ricMock).toHaveBeenCalledTimes(1);
      expect(ricOpts).toEqual({ timeout: ACTIVE_RUNS_MOBILE_IDLE_TIMEOUT_MS });
      expect(harness.listAskRuns).not.toHaveBeenCalled();

      await act(async () => {
        emitLiveEvent("ask_run", { conversation_id: "conv-bg-1", done: false });
        await Promise.resolve();
      });
      expect(cicMock).toHaveBeenCalledWith(91);
      expect(harness.listAskRuns).toHaveBeenCalledTimes(1);

      // C) memento_app_active cancels deferral immediately & syncs via resume path
      act(() => root.unmount());
      root = createRoot(host);
      harness.listAskRuns.mockClear();
      cicMock.mockClear();

      await act(async () => {
        root.render(React.createElement(ActiveRunsMonitor));
      });
      expect(harness.listAskRuns).not.toHaveBeenCalled();

      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 3000 } }));
        await Promise.resolve();
      });
      expect(cicMock).toHaveBeenCalled();
      expect(harness.listAskRuns).toHaveBeenCalledWith(300, { force: true });
    });

    it("pauses both 1000ms ticker and fallback polling interval in background and leaks zero timers on unmount", async () => {
      setViewportWidth(1280);
      harness.pathname = "/memory";
      harness.liveConnected = false;
      harness.listAskRuns.mockResolvedValue([sampleRun]);

      await act(async () => {
        root.render(React.createElement(ActiveRunsMonitor));
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(harness.listAskRuns).toHaveBeenCalledTimes(1);

      // While visible with active run & SSE down, polling runs every 2000ms
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(harness.listAskRuns).toHaveBeenCalledTimes(2);

      // Enter mobile background -> stops both ticker and 2000ms polling interval completely
      const callsBeforeBg = harness.listAskRuns.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
      });
      expect(vi.getTimerCount()).toBe(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(harness.listAskRuns.mock.calls.length).toBe(callsBeforeBg);

      // Return to foreground -> polling resumes cleanly
      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 10_000 } }));
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(harness.listAskRuns.mock.calls.length).toBeGreaterThan(callsBeforeBg);

      // Unmount leaves zero leaked timers
      act(() => root.unmount());
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("4) RouteKeepAlive mobile LRU cap=3 & 30s background dormant-tab eviction", () => {
    it("pure helpers enforce mobile maxCached=3 (retaining currentKey, /ask, and 1 MRU sibling) and background eviction", () => {
      expect(MOBILE_MAX_CACHED_ROUTES).toBe(3);
      expect(DESKTOP_MAX_CACHED_ROUTES).toBe(6);
      expect(MOBILE_BACKGROUND_EVICT_DELAY_MS).toBe(30_000);

      // Mobile LRU with /ask at tail: retains currentKey (/daily), 1 MRU sibling (/projects), and /ask — evicts /inbox
      expect(computeRetainedKeepAliveKeys(["/daily", "/projects", "/inbox", "/ask"], "/daily", true)).toEqual([
        "/daily",
        "/projects",
        "/ask",
      ]);

      // Desktop LRU retains up to 6
      expect(
        computeRetainedKeepAliveKeys(["/daily", "/projects", "/inbox", "/tasks", "/plans", "/profile", "/ask"], "/daily", false),
      ).toEqual(["/daily", "/projects", "/inbox", "/tasks", "/plans", "/ask"]);

      // Background eviction keeps only currentKey and /ask
      expect(computeBackgroundEvictedKeepAliveKeys(["/daily", "/projects", "/ask"], "/daily")).toEqual([
        "/daily",
        "/ask",
      ]);
      expect(computeBackgroundEvictedKeepAliveKeys(["/daily", "/projects", "/ask"], null)).toEqual(["/ask"]);
    });

    it("enforces mobile LRU=3 in DOM, cancels 30s eviction on quick foreground return, and evicts dormant tabs after 30s background", async () => {
      setViewportWidth(390);

      function makeStubPage(name: string) {
        return function StubPage() {
          return React.createElement("div", { "data-page": name }, name);
        };
      }
      const pages: Record<string, () => React.JSX.Element> = {
        ask: makeStubPage("ask"),
        inbox: makeStubPage("inbox"),
        projects: makeStubPage("projects"),
        daily: makeStubPage("daily"),
      };

      function Slot() {
        const { segment } = useContext(LayoutRouterContext) as unknown as { segment: string };
        const Page = pages[segment]!;
        return React.createElement(Page, { key: segment });
      }

      function Router({ url }: { url: string }) {
        const parsed = useMemo(() => new URL(url, "https://mem.test"), [url]);
        const layout = useMemo(() => ({ segment: parsed.pathname.split("/")[1] }), [parsed]);
        return React.createElement(
          LayoutRouterContext.Provider,
          { value: layout as never },
          React.createElement(
            PathnameContext.Provider,
            { value: parsed.pathname },
            React.createElement(
              SearchParamsContext.Provider,
              { value: parsed.searchParams },
              React.createElement(RouteKeepAlive, null, React.createElement(Slot)),
            ),
          ),
        );
      }

      const go = async (url: string) => {
        harness.pathname = new URL(url, "https://mem.test").pathname;
        await act(async () => {
          root.render(React.createElement(Router, { url }));
          await Promise.resolve();
        });
      };

      const mountedRoutes = () =>
        Array.from(host.querySelectorAll("[data-memento-route-keepalive]")).map((el) =>
          el.getAttribute("data-memento-route-keepalive"),
        );

      // Visit 4 tabs on mobile: /ask -> /inbox -> /projects -> /daily
      await go("/ask");
      await go("/inbox");
      await go("/projects");
      await go("/daily");

      // Mobile maxCached=3 retains /daily (current), /projects (1 MRU sibling), and /ask; /inbox is evicted
      expect(mountedRoutes().sort()).toEqual(["/ask", "/daily", "/projects"]);

      // Brief app switch (< 30s): returning to foreground cancels cleanup timer -> /projects stays mounted
      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(mountedRoutes().sort()).toEqual(["/ask", "/daily", "/projects"]);

      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 15_000 } }));
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(mountedRoutes().sort()).toEqual(["/ask", "/daily", "/projects"]);

      // Sustained background (>= 30s): evicts dormant /projects, preserving /daily (current) and /ask
      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
        await vi.advanceTimersByTimeAsync(MOBILE_BACKGROUND_EVICT_DELAY_MS - 100);
      });
      expect(mountedRoutes().sort()).toEqual(["/ask", "/daily", "/projects"]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(mountedRoutes().sort()).toEqual(["/ask", "/daily"]);
    });
  });
});
