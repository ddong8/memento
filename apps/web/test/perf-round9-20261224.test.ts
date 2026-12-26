// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { pathnameRef, routerPushMock, routerReplaceMock, routerPrefetchMock } = vi.hoisted(() => ({
  pathnameRef: { current: "/ask" },
  routerPushMock: vi.fn(),
  routerReplaceMock: vi.fn(),
  routerPrefetchMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => pathnameRef.current,
  useRouter: () => ({
    push: routerPushMock,
    replace: routerReplaceMock,
    prefetch: routerPrefetchMock,
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    prefetch: _prefetch,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    prefetch?: boolean;
  }) => React.createElement("a", { href, ...props }, children),
}));

vi.mock("@/lib/native-notify", () => ({
  startNotificationFeedPoller: () => () => {},
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/lib/video-cache", () => ({
  clearVideoCache: vi.fn(async () => {}),
}));

vi.mock("@/components/viewers/MarkdownViewer", () => ({
  default: ({ content }: { content: string }) => React.createElement("div", { "data-md": "1" }, content),
}));

import nextConfig from "../next.config";
import {
  AUTH_USER_SNAPSHOT_KEY,
  AuthProvider,
  LAST_REFRESH_AT_KEY,
  SLIDING_REFRESH_MIN_INTERVAL_MS,
  clearCachedUserSnapshot,
  clearLastRefreshAt,
  isJwtUnexpired,
  parseJwtExpiry,
  readCachedUserSnapshot,
  recordLastRefreshAt,
  saveCachedUserSnapshot,
  shouldSkipSlidingRefresh,
  useAuth,
} from "../src/lib/auth-context";
import { api, invalidateApiCache } from "../src/lib/api-client";
import { DEVICES_FRESH_COALESCE_MS } from "../src/lib/api/devices";
import { notifyTodosChanged } from "../src/lib/api/memory";
import { invalidateDedupeKey } from "../src/lib/request-dedupe";
import { PROMO_POSTER_PATH } from "../src/components/landing/PromoVideoBlock";
import {
  SHARED_CONVERSATION_INITIAL_TURNS,
  SharedConversationView,
} from "../src/components/share/SharedConversationView";
import { DeviceProvider } from "../src/lib/device-context";
import { SidebarProvider } from "../src/lib/sidebar-context";
import Sidebar from "../src/components/layout/Sidebar";
import {
  I18nProvider,
  loadI18nNamespace,
  namespacesForPathname,
  resetLocaleCacheForTests,
  useI18n,
  type I18nProviderProps,
} from "../src/lib/i18n";
import zhCNCore, { zhCNCoreRaw } from "../src/lib/i18n/zh-CN-core";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB_ROOT = path.resolve(__dirname, "..");
const readWebFile = (rel: string) => fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");

function makeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function makeStorage() {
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

describe("Round 9 (1): JWT expiry, optimistic user snapshot & sliding refresh throttling", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    pathnameRef.current = "/ask";
    routerPushMock.mockReset();
    routerReplaceMock.mockReset();
    const { storage } = makeStorage();
    vi.stubGlobal("localStorage", storage);
    invalidateApiCache();
    invalidateDedupeKey();
    clearCachedUserSnapshot();
    clearLastRefreshAt();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    clearCachedUserSnapshot();
    clearLastRefreshAt();
    invalidateApiCache();
    invalidateDedupeKey();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses JWT exp/iat safely and enforces leeway on isJwtUnexpired", () => {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);
    const validJwt = makeJwt({ sub: "u1", iat: nowSec - 600, exp: nowSec + 3600 });
    const almostExpiredJwt = makeJwt({ sub: "u1", exp: nowSec + 10 });
    const expiredJwt = makeJwt({ sub: "u1", exp: nowSec - 5 });

    expect(parseJwtExpiry(validJwt)).toEqual({ exp: nowSec + 3600, iat: nowSec - 600 });
    expect(parseJwtExpiry("not-a-jwt")).toBeNull();
    expect(parseJwtExpiry(null)).toBeNull();

    expect(isJwtUnexpired(validJwt, nowMs)).toBe(true);
    expect(isJwtUnexpired(almostExpiredJwt, nowMs, 30)).toBe(false);
    expect(isJwtUnexpired(expiredJwt, nowMs)).toBe(false);
  });

  it("strips collector_token from persisted user snapshot and throttles sliding refresh cleanly", () => {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);

    saveCachedUserSnapshot(
      {
        id: "u-snap",
        email: "ada@example.com",
        name: "Ada",
        role: "owner",
        status: "active",
        avatar_url: "https://example.com/a.png",
        collector_token: "TOP_SECRET_COLLECTOR_TOKEN",
      },
      nowMs,
    );

    const rawStored = localStorage.getItem(AUTH_USER_SNAPSHOT_KEY) ?? "";
    expect(rawStored).not.toContain("TOP_SECRET_COLLECTOR_TOKEN");
    expect(readCachedUserSnapshot(nowMs)).toEqual({
      id: "u-snap",
      email: "ada@example.com",
      name: "Ada",
      role: "owner",
      status: "active",
      avatar_url: "https://example.com/a.png",
    });

    // 1) JWT with > 50% lifetime remaining -> skip refresh
    const freshJwt = makeJwt({ sub: "u-snap", iat: nowSec - 3600, exp: nowSec + 6 * 86400 });
    expect(shouldSkipSlidingRefresh(freshJwt, nowMs, { lastRefreshAt: null })).toBe(true);

    // 2) JWT with <= 50% lifetime remaining and no recent refresh -> DO refresh
    const agingJwt = makeJwt({ sub: "u-snap", iat: nowSec - 5 * 86400, exp: nowSec + 2 * 86400 });
    expect(shouldSkipSlidingRefresh(agingJwt, nowMs, { lastRefreshAt: null })).toBe(false);

    // 3) Even an aging JWT is throttled if refreshed < 6 hours ago
    recordLastRefreshAt(nowMs - SLIDING_REFRESH_MIN_INTERVAL_MS + 60_000);
    expect(shouldSkipSlidingRefresh(agingJwt, nowMs)).toBe(true);
    expect(localStorage.getItem(LAST_REFRESH_AT_KEY)).toBeTruthy();

    // 4) Once >= 6 hours have elapsed since last refresh, aging JWT refreshes again
    expect(
      shouldSkipSlidingRefresh(agingJwt, nowMs, {
        lastRefreshAt: nowMs - SLIDING_REFRESH_MIN_INTERVAL_MS - 1_000,
      }),
    ).toBe(false);
  });

  it("renders optimistically without loading block when unexpired JWT + snapshot exist, skips mount refresh, and clears snapshot on 401", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const unexpiredJwt = makeJwt({ sub: "u-opt", iat: nowSec - 300, exp: nowSec + 6 * 86400 });
    localStorage.setItem("dr_token", unexpiredJwt);
    saveCachedUserSnapshot({
      id: "u-opt",
      email: "opt@example.com",
      name: "Optimistic User",
      role: "owner",
      status: "active",
      avatar_url: null,
    });

    let resolveMe!: (res: Response) => void;
    let refreshCalls = 0;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/media-ticket")) {
        const fakeTicket = makeJwt({ scope: "media_ticket", exp: nowSec + 600 });
        return Promise.resolve(
          new Response(JSON.stringify({ ticket: fakeTicket, expires_in: 600 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.endsWith("/api/auth/me")) {
        return new Promise<Response>((resolve) => {
          resolveMe = resolve;
        });
      }
      if (url.includes("/api/auth/refresh")) {
        refreshCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: unexpiredJwt }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    }) as typeof fetch;

    const states: Array<{ loading: boolean; userId: string | null }> = [];
    function Probe() {
      const { loading, user } = useAuth();
      useEffect(() => {
        states.push({ loading, userId: user?.id ?? null });
      }, [loading, user]);
      return React.createElement("div", { "data-loading": String(loading) }, user?.name ?? "none");
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
      });

      // Immediately unblocked BEFORE /api/auth/me resolves!
      expect(host.querySelector("[data-loading]")?.getAttribute("data-loading")).toBe("false");
      expect(host.textContent).toBe("Optimistic User");
      expect(states[states.length - 1]).toEqual({ loading: false, userId: "u-opt" });

      // Resolve /api/auth/me with fresh profile -> updates user, skips mount /api/auth/refresh because >50% TTL left
      await act(async () => {
        resolveMe(
          new Response(
            JSON.stringify({
              id: "u-opt",
              email: "opt@example.com",
              name: "Verified User",
              role: "owner",
              status: "active",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(host.textContent).toBe("Verified User");
      expect(refreshCalls).toBe(0);
    } finally {
      act(() => root.unmount());
      host.remove();
    }

    // Now test 401 invalidation on a fresh cold start: cached snapshot must be wiped immediately on /api/auth/me 401
    invalidateApiCache();
    localStorage.setItem("dr_token", unexpiredJwt);
    saveCachedUserSnapshot({
      id: "u-opt",
      email: "opt@example.com",
      name: "Stale User",
      role: "owner",
      status: "active",
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/media-ticket")) {
        const fakeTicket = makeJwt({ scope: "media_ticket", exp: nowSec + 600 });
        return new Response(JSON.stringify({ ticket: fakeTicket, expires_in: 600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/me")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const host2 = document.createElement("div");
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    try {
      await act(async () => {
        root2.render(React.createElement(AuthProvider, null, React.createElement(Probe)));
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(localStorage.getItem(AUTH_USER_SNAPSHOT_KEY)).toBeNull();
      expect(localStorage.getItem("dr_token")).toBeNull();
      expect(host2.textContent).toBe("none");
    } finally {
      act(() => root2.unmount());
      host2.remove();
    }
  });
});

describe("Round 9 (2): /api/devices get/fresh cross-dedup, 1500ms coalescing & Sidebar polling removal", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    const { storage } = makeStorage();
    storage.setItem("dr_token", "test-jwt");
    vi.stubGlobal("localStorage", storage);
    invalidateApiCache();
    invalidateDedupeKey();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    invalidateApiCache();
    invalidateDedupeKey();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("coalesces concurrent getDevices() followed by getDevicesFresh() into 1 request and enforces 1500ms window", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await firstGate;
      return new Response(JSON.stringify([{ id: "d1", device_id: "mac-1", name: "Mac", online: true }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    // DeviceProvider calls getDevices() first, then Sidebar/Ask calls getDevicesFresh() concurrently
    const pGet = api.getDevices();
    const pFresh1 = api.getDevicesFresh();
    const pFresh2 = api.getDevicesFresh();
    expect(calls).toBe(1);

    releaseFirst();
    const [r1, r2, r3] = await Promise.all([pGet, pFresh1, pFresh2]);
    expect(calls).toBe(1);
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);

    // Within 1500ms after completion, a staggered mount getDevicesFresh() still reuses the response
    vi.advanceTimersByTime(DEVICES_FRESH_COALESCE_MS - 200);
    const r4 = await api.getDevicesFresh();
    expect(calls).toBe(1);
    expect(r4).toEqual(r1);

    // Once 1500ms elapses, getDevicesFresh() fetches fresh data from server
    vi.advanceTimersByTime(400);
    const r5 = await api.getDevicesFresh();
    expect(calls).toBe(2);
    expect(r5).toEqual(r1);
  });

  it("Sidebar derives online count from useDevice(), stops 60s /api/todos & /api/devices polling, and updates badge via todos-changed event", async () => {
    let devicesCalls = 0;
    let todosCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/auth/media-ticket")) {
        const fakeTicket = makeJwt({ scope: "media_ticket", exp: Math.floor(Date.now() / 1000) + 600 });
        return new Response(JSON.stringify({ ticket: fakeTicket, expires_in: 600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/me")) {
        return new Response(
          JSON.stringify({ id: "u1", email: "ada@example.com", name: "Ada", role: "owner", status: "active" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/devices")) {
        devicesCalls += 1;
        return new Response(
          JSON.stringify([
            { id: "d1", device_id: "mac-1", name: "Mac", online: true, last_heartbeat: new Date().toISOString() },
            { id: "d2", device_id: "win-1", name: "Win", online: false, last_heartbeat: null },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/todos")) {
        todosCalls += 1;
        return new Response(JSON.stringify({ counts: { open: 3 }, open: [{}, {}, {}] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          React.createElement(
            AuthProvider,
            null,
            React.createElement(
              SidebarProvider,
              null,
              React.createElement(
                DeviceProvider,
                null,
                React.createElement(Sidebar, { open: true, onClose: vi.fn() }),
              ),
            ),
          ),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(devicesCalls).toBe(1);
      expect(todosCalls).toBe(1);
      expect(host.textContent).toContain("1/2 台在线");
      expect(host.textContent).toContain("3");

      // Idle for 5 minutes: ZERO 60s polling bursts for /api/devices or /api/todos!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(devicesCalls).toBe(1);
      expect(todosCalls).toBe(1);

      // Todo mutation event with explicit openCount updates badge synchronously with ZERO network call!
      await act(async () => {
        notifyTodosChanged(7);
      });
      expect(host.textContent).toContain("7");
      expect(todosCalls).toBe(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Round 9 (3): SharedConversationView progressive rendering, outline jump & beforeprint + splitting", () => {
  afterEach(() => {
    resetLocaleCacheForTests();
    vi.restoreAllMocks();
  });

  it("mounts only the first 16 turns initially, expands on outline jump, and expands all turns on beforeprint", async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const turns = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: i % 2 === 0 ? `第 ${i / 2 + 1} 个提问内容` : `第 ${Math.floor(i / 2) + 1} 条答复内容`,
    }));

    const data = {
      total_conversations: 1,
      conversations: [
        {
          id: "c-long",
          title: "超长对话分享测试",
          type: "ask" as const,
          created_at: "2026-12-24T08:00:00Z",
          turns,
        },
      ],
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          React.createElement(SharedConversationView, {
            data,
            enableDesktopRail: true,
            onOpenImage: vi.fn(),
          }),
        );
      });

      // Only the first 16 turns (indices 0..15) are mounted initially
      expect(SHARED_CONVERSATION_INITIAL_TURNS).toBe(16);
      expect(host.querySelector("#c0-t-0")).not.toBeNull();
      expect(host.querySelector("#c0-t-15")).not.toBeNull();
      expect(host.querySelector("#c0-t-16")).toBeNull();
      expect(host.querySelector("#c0-t-28")).toBeNull();
      expect(host.querySelector('[data-testid="share-progressive-sentinel"]')).not.toBeNull();

      // Clicking outline entry for turn 24 (13th user prompt) auto-expands up to target turn & scrolls into view
      const outlineButtons = Array.from(host.querySelectorAll("aside nav button"));
      const targetBtn = outlineButtons.find((b) => b.textContent?.includes("第 13 个提问内容"));
      expect(targetBtn).toBeDefined();

      await act(async () => {
        (targetBtn as HTMLButtonElement).click();
      });
      expect(host.querySelector("#c0-t-24")).not.toBeNull();
      expect(host.querySelector("#c0-t-25")).not.toBeNull();
      expect(scrollIntoViewMock).toHaveBeenCalled();

      // Still hasn't mounted the tail turn 29 yet
      expect(host.querySelector("#c0-t-29")).toBeNull();

      // Triggering beforeprint expands every single turn so printing is complete
      await act(async () => {
        window.dispatchEvent(new Event("beforeprint"));
      });
      expect(host.querySelector("#c0-t-29")).not.toBeNull();
      expect(host.querySelector('[data-testid="share-progressive-sentinel"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("splits MarkdownViewer out of detail viewers, splits SharedPageClient views, and lazy-loads heavy i18n namespaces by route", async () => {
    const convViewerSrc = readWebFile("src/components/viewers/ConversationViewer.tsx");
    expect(convViewerSrc).not.toMatch(/^import\s+MarkdownViewer\s+from/m);
    expect(convViewerSrc).toContain('import("./MarkdownViewer")');

    const bpCardSrc = readWebFile("src/components/projects/BusinessBlueprintCard.tsx");
    expect(bpCardSrc).not.toMatch(/^import\s+MarkdownViewer\s+from/m);
    expect(bpCardSrc).toContain('import("@/components/viewers/MarkdownViewer")');

    const projConvSrc = readWebFile("src/app/projects/[id]/conversations/page.tsx");
    expect(projConvSrc).not.toMatch(/^import\s+MarkdownViewer\s+from/m);
    expect(projConvSrc).toContain('import("@/components/viewers/MarkdownViewer")');

    const projTimelineSrc = readWebFile("src/app/projects/[id]/timeline/page.tsx");
    expect(projTimelineSrc).not.toMatch(/^import\s+MarkdownViewer\s+from/m);
    expect(projTimelineSrc).toContain('import("@/components/viewers/MarkdownViewer")');

    const shareClientSrc = readWebFile("src/components/share/SharedPageClient.tsx");
    expect(shareClientSrc).toContain('import("./SharedConversationView")');
    expect(shareClientSrc).toContain('import("./SharedTimelineView")');
    expect(shareClientSrc).toContain('import("./SharedDailyMemoryView")');
    expect(shareClientSrc).not.toMatch(/^import\s+\{\s*SharedConversationView/m);

    const authedShellSrc = readWebFile("src/components/layout/AuthenticatedAppShell.tsx");
    expect(authedShellSrc).toContain('from "@/lib/i18n/zh-CN-core"');
    expect(authedShellSrc).not.toContain('from "@/lib/i18n/zh-CN"');
    expect(authedShellSrc).toContain('import Sidebar from "@/components/layout/Sidebar"');
    expect(authedShellSrc).toContain('import Header from "@/components/layout/Header"');

    // Verify route -> namespace mapping and runtime lazy loading in I18nProvider
    expect(namespacesForPathname("/admin")).toEqual(["admin"]);
    expect(namespacesForPathname("/memory/persona")).toEqual(["memory"]);
    expect(namespacesForPathname("/studio")).toEqual(["studio"]);
    expect(namespacesForPathname("/inbox")).toEqual(["tasks-plans"]);
    expect(namespacesForPathname("/ask")).toEqual(["tasks-plans"]);

    function I18nProbe() {
      const { t } = useI18n();
      return React.createElement(
        "div",
        null,
        React.createElement("span", { "data-testid": "core" }, t.nav.ask),
        React.createElement("span", { "data-testid": "admin" }, t.admin.title),
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const I18nProviderEl = I18nProvider as React.ComponentType<Omit<I18nProviderProps, "children">>;
      await act(async () => {
        root.render(
          React.createElement(
            I18nProviderEl,
            {
              locale: "zh-CN",
              initialTranslations: zhCNCore,
              coreBaseTranslations: zhCNCoreRaw as unknown as Record<string, unknown>,
              lazyNamespaces: true,
              pathname: "/admin",
            },
            React.createElement(I18nProbe),
          ),
        );
      });
      await act(async () => {
        await loadI18nNamespace("zh-CN", "admin");
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="core"]')?.textContent).toBeTruthy();
      expect(host.querySelector('[data-testid="admin"]')?.textContent).toBe("管理");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("reflects Sidebar hover-preloaded namespaces immediately on route change (/ask -> /studio) and auto-loads missing sections via proxy fallback", async () => {
    resetLocaleCacheForTests();
    const I18nProviderEl = I18nProvider as React.ComponentType<Omit<I18nProviderProps, "children">>;

    function StudioAndShareProbe({ readShare }: { readShare: boolean }) {
      const { t } = useI18n();
      return React.createElement(
        "div",
        null,
        React.createElement("span", { "data-testid": "studio-tab" }, t.studio.tabStoryboard),
        React.createElement("span", { "data-testid": "studio-render" }, t.studio.renderMaster),
        readShare ? React.createElement("span", { "data-testid": "share-title" }, t.share.title) : null,
      );
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      // 1) Mount on /ask first (loads tasks-plans only)
      await act(async () => {
        root.render(
          React.createElement(
            I18nProviderEl,
            {
              locale: "zh-CN",
              initialTranslations: zhCNCore,
              coreBaseTranslations: zhCNCoreRaw as unknown as Record<string, unknown>,
              lazyNamespaces: true,
              pathname: "/ask",
            },
            React.createElement("div", { "data-testid": "ask-only" }, "ask"),
          ),
        );
      });
      await act(async () => {
        await loadI18nNamespace("zh-CN", "tasks-plans");
      });

      // 2) Simulate Sidebar hover preloading "studio" BEFORE pathname changes to "/studio"
      await act(async () => {
        await loadI18nNamespace("zh-CN", "studio");
      });

      // 3) Navigate to /studio -> t.studio.* MUST render full Chinese labels immediately (never empty strings)
      await act(async () => {
        root.render(
          React.createElement(
            I18nProviderEl,
            {
              locale: "zh-CN",
              initialTranslations: zhCNCore,
              coreBaseTranslations: zhCNCoreRaw as unknown as Record<string, unknown>,
              lazyNamespaces: true,
              pathname: "/studio",
            },
            React.createElement(StudioAndShareProbe, { readShare: false }),
          ),
        );
      });
      expect(host.querySelector('[data-testid="studio-tab"]')?.textContent).toBe("分镜剧场 ({count})");
      expect(host.querySelector('[data-testid="studio-render"]')?.textContent).toBe("合成母带");

      // 4) Reset cache and test proxy auto-load self-healing when an unmapped route reads t.share.title
      await act(async () => {
        resetLocaleCacheForTests();
      });
      await act(async () => {
        root.render(
          React.createElement(
            I18nProviderEl,
            {
              locale: "zh-CN",
              initialTranslations: zhCNCore,
              coreBaseTranslations: zhCNCoreRaw as unknown as Record<string, unknown>,
              lazyNamespaces: true,
              pathname: "/ask",
            },
            React.createElement(StudioAndShareProbe, { readShare: true }),
          ),
        );
      });
      // Let microtask + dynamic import resolve and trigger useSyncExternalStore re-render
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(host.querySelector('[data-testid="share-title"]')?.textContent).toBe("分享链接");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Round 9 (4): Static cache headers, capsize exclusion, Tailwind @source not & WebP promo poster", () => {
  it("configures static asset cache headers and excludes capsize-font-metrics.json in next.config.ts", async () => {
    const rules = await nextConfig.headers!();
    const expectedCache = "public, max-age=604800, stale-while-revalidate=86400";

    for (const source of ["/landing/:path*", "/models/:path*", "/promo-poster.:ext*"]) {
      const rule = rules.find((r) => r.source === source);
      expect(rule, `Missing header rule for ${source}`).toBeDefined();
      expect(rule!.headers).toContainEqual({ key: "Cache-Control", value: expectedCache });
    }

    const excludes = nextConfig.outputFileTracingExcludes as Record<string, string[]>;
    expect(excludes["*"]).toContain("**/next/dist/server/capsize-font-metrics.json");
    expect(excludes["next-server"]).toContain("**/next/dist/server/capsize-font-metrics.json");
  });

  it("uses /promo-poster.webp in PromoVideoBlock and excludes test/e2e directories in globals.css", () => {
    expect(PROMO_POSTER_PATH).toBe("/promo-poster.webp");
    expect(fs.existsSync(path.join(WEB_ROOT, "public/promo-poster.webp"))).toBe(true);

    const css = readWebFile("src/app/globals.css");
    expect(css).toContain('@source not "../../test";');
    expect(css).toContain('@source not "../../e2e";');
  });
});

describe("Round 9 (5): Electron single-SSE bridge hooks in live-events.ts", () => {
  const enc = new TextEncoder();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports SSE connected/disconnected state and forwards notification payloads to window.mementoDesktop, while safely no-oping in plain browser", async () => {
    const reportSseState = vi.fn();
    const forwardNotification = vi.fn();
    let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const noop = () => {};

    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "dr_token" ? "tok-elec" : null) });
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.ihasy.com/ask",
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        pathname: "/ask",
      },
      mementoDesktop: {
        isDesktop: true,
        reportSseState,
        forwardNotification,
      },
      addEventListener: noop,
      removeEventListener: noop,
    });
    vi.stubGlobal("document", { visibilityState: "visible", addEventListener: noop, removeEventListener: noop });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            streamCtrl = c;
          },
        });
        resolve(new Response(body, { status: 200 }));
      });
    });

    const live = await import("../src/lib/live-events");
    live.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(reportSseState).not.toHaveBeenCalled();

    // First keepalive frame marks SSE connected -> reports true
    streamCtrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reportSseState).toHaveBeenCalledWith(true);

    // Incoming notification event -> forwarded to desktop main
    const notifPayload = {
      id: "notif-1",
      title: "任务完成",
      body: "第九轮优化完成",
      url: "/ask?id=c1",
      created_at: "2026-12-24T14:00:00Z",
    };
    streamCtrl!.enqueue(
      enc.encode(
        `id: 2\ndata: ${JSON.stringify({ type: "notification", data: notifPayload, timestamp: 2 })}\n\n`,
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(forwardNotification).toHaveBeenCalledTimes(1);
    expect(forwardNotification).toHaveBeenCalledWith(notifPayload);

    // Non-notification event must NOT trigger forwardNotification
    streamCtrl!.enqueue(
      enc.encode('id: 3\ndata: {"type":"ask_run","data":{"conversation_id":"c1"},"timestamp":3}\n\n'),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(forwardNotification).toHaveBeenCalledTimes(1);

    // Stopping / disconnecting SSE -> reports false
    live.stopLiveEvents();
    expect(reportSseState).toHaveBeenLastCalledWith(false);

    // Plain browser (no window.mementoDesktop): completely safe no-op
    vi.resetModules();
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.ihasy.com/ask",
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        pathname: "/ask",
      },
      addEventListener: noop,
      removeEventListener: noop,
    });
    const browserLive = await import("../src/lib/live-events");
    browserLive.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(0);
    streamCtrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    streamCtrl!.enqueue(
      enc.encode(
        `data: ${JSON.stringify({ type: "notification", data: notifPayload, timestamp: 2 })}\n\n`,
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(browserLive.isLiveConnected()).toBe(true);
    browserLive.stopLiveEvents();
    expect(browserLive.isLiveConnected()).toBe(false);
  });
});
