// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockPathname,
  mockAuthState,
  chromeCrashFlags,
} = vi.hoisted(() => ({
  mockPathname: { current: "/ask" },
  mockAuthState: {
    user: { id: "u1", email: "ada@example.com", name: "Ada", role: "owner" } as {
      id: string;
      email: string;
      name: string;
      role: string;
    } | null,
    token: "jwt-token" as string | null,
    loading: false,
  },
  chromeCrashFlags: {
    sidebar: false,
    header: false,
    monitor: false,
    provider: false,
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname.current,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<{ default: React.ComponentType<Record<string, unknown>> }>) => {
    const src = loader.toString();
    if (src.includes("AuthenticatedAppShell")) {
      return function DynamicAuthedShell(props: Record<string, unknown>) {
        return React.createElement(AuthenticatedAppShell, props as never);
      };
    }
    if (src.includes("Sidebar")) {
      return function DynamicSidebar() {
        if (chromeCrashFlags.sidebar) throw new Error("ChunkLoadError: Loading chunk sidebar failed.");
        return <nav data-testid="mock-sidebar" />;
      };
    }
    if (src.includes("Header")) {
      return function DynamicHeader() {
        if (chromeCrashFlags.header) throw new Error("Failed to fetch dynamically imported module: header.js");
        return <header data-testid="mock-header" />;
      };
    }
    if (src.includes("ActiveRunsMonitor")) {
      return function DynamicMonitor() {
        if (chromeCrashFlags.monitor) throw new Error("Importing a module script failed.");
        return <div data-testid="mock-monitor" />;
      };
    }
    return function DynamicNoop() {
      return null;
    };
  },
}));

vi.mock("@/lib/auth-context", () => ({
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
}));

vi.mock("@/lib/plugins-context", () => ({
  PluginProvider: ({ children }: { children: ReactNode }) => {
    if (chromeCrashFlags.provider) {
      throw new Error("AppShell unexpected provider crash");
    }
    return <>{children}</>;
  },
}));
vi.mock("@/lib/device-context", () => ({
  DeviceProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useDevice: () => ({ devices: [], selectedDeviceId: null, setSelectedDeviceId: vi.fn(), deviceParam: "" }),
}));
vi.mock("@/components/layout/Sidebar", () => ({
  default: () => {
    if (chromeCrashFlags.sidebar) throw new Error("ChunkLoadError: Loading chunk sidebar failed.");
    return <nav data-testid="mock-sidebar" />;
  },
}));
vi.mock("@/components/layout/Header", () => ({
  default: () => {
    if (chromeCrashFlags.header) throw new Error("Failed to fetch dynamically imported module: header.js");
    return <header data-testid="mock-header" />;
  },
}));
vi.mock("@/lib/theme-context", () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/ui/ConfirmDialog", () => ({
  GlobalDialogHost: () => null,
}));

import {
  clearSwStaticCacheBeforeReload,
  installChunkErrorRecovery,
  isChunkLoadError,
  recoverFromChunkError,
  reloadIfNewBuild,
  resetBuildUpdateStateForTests,
  watchForNewBuild,
} from "../src/lib/build-update";
import { ErrorBoundary, ErrorFallbackView } from "../src/components/aurora/ErrorBoundary";
import { I18nContext } from "../src/lib/i18n";
import { enUS } from "../src/lib/i18n/locales-sync";
import AppError from "../src/app/error";
import GlobalError from "../src/app/global-error";
import ClientLayout, { isPublicRoutePath } from "../src/app/client-layout";
import AuthenticatedAppShell from "../src/components/layout/AuthenticatedAppShell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => void store.delete(k),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
  };
}

function setOnline(online: boolean): void {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

describe("1) ChunkLoadError detection, offline safety & loop-safe auto-recovery", () => {
  let reloadMock: ReturnType<typeof vi.fn>;
  let swPostMessageMock: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let servedBuildId: string;
  let servedStatus: number;
  let servedContentType: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T06:00:00.000Z"));
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("localStorage", createMemoryStorage());
    resetBuildUpdateStateForTests();
    setOnline(true);

    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        origin: "https://mem.ihasy.com",
        pathname: "/ask",
        search: "",
        reload: reloadMock,
        assign: vi.fn(),
      },
    });

    swPostMessageMock = vi.fn((_msg: unknown, ports?: MessagePort[]) => {
      ports?.[0]?.postMessage({ ok: true });
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { postMessage: swPostMessageMock },
        register: vi.fn(async () => ({})),
      },
    });

    servedBuildId = "build-v2";
    servedStatus = 200;
    servedContentType = "text/plain; charset=utf-8";
    fetchMock = vi.fn(async () =>
      new Response(servedBuildId, {
        status: servedStatus,
        headers: { "content-type": servedContentType },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    document.body.innerHTML = "";
  });

  afterEach(() => {
    resetBuildUpdateStateForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("isChunkLoadError accurately classifies bundler/browser chunk errors vs normal app/API errors", () => {
    const chunkErrByName = new Error("something went wrong");
    chunkErrByName.name = "ChunkLoadError";

    expect(isChunkLoadError(chunkErrByName)).toBe(true);
    expect(isChunkLoadError(new Error("Loading chunk 482 failed. (missing: /_next/static/chunks/482.js)"))).toBe(true);
    expect(isChunkLoadError(new Error("Loading CSS chunk app/layout failed."))).toBe(true);
    expect(
      isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://mem.ihasy.com/_next/static/chunks/abc.js")),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new TypeError("error loading dynamically imported module: /_next/static/chunks/x.js"))).toBe(true);
    expect(isChunkLoadError(new Error("Unable to preload CSS for /_next/static/css/app.css"))).toBe(true);
    expect(isChunkLoadError({ code: "CSS_CHUNK_LOAD_FAILED" })).toBe(true);
    expect(isChunkLoadError(new Error("wrapper", { cause: chunkErrByName }))).toBe(true);
    expect(isChunkLoadError("ChunkLoadError: Loading chunk 12 failed")).toBe(true);

    // Must return false for normal application / network / API errors
    expect(isChunkLoadError(new TypeError("Failed to fetch"))).toBe(false);
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isChunkLoadError(new Error("NetworkError when attempting to fetch resource."))).toBe(false);
    expect(isChunkLoadError(new Error("HTTP 500 Internal Server Error"))).toBe(false);
    expect(isChunkLoadError(new Error("Unauthorized"))).toBe(false);
    expect(isChunkLoadError(new DOMException("The user aborted a request.", "AbortError"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError(42)).toBe(false);
    expect(isChunkLoadError({})).toBe(false);
  });

  it("never reloads while offline in probeBuild or reloadIfNewBuild, and clears SW static cache when reloading online", async () => {
    const stop = watchForNewBuild("build-v1");
    try {
      // Offline during interval check: must neither fetch nor reload
      setOnline(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(reloadMock).not.toHaveBeenCalled();

      // Come online while typing in textarea: marks stale=true without reloading over draft
      setOnline(true);
      document.body.innerHTML = "<textarea></textarea>";
      document.querySelector("textarea")!.value = "draft text";
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(reloadMock).not.toHaveBeenCalled();

      // User clears draft, but goes offline before route transition -> reloadIfNewBuild must NOT reload
      document.querySelector("textarea")!.value = "";
      setOnline(false);
      reloadIfNewBuild();
      expect(reloadMock).not.toHaveBeenCalled();

      // Back online -> reloadIfNewBuild clears SW static cache and reloads once acked
      setOnline(true);
      reloadIfNewBuild();
      await vi.advanceTimersByTimeAsync(350);
      expect(swPostMessageMock).toHaveBeenCalledWith({ type: "memento-clear-static-cache" }, expect.any(Array));
      expect(reloadMock).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("recoverFromChunkError enforces 1/30s and 2/120s sessionStorage loop guards, reachability, and writing protection", async () => {
    const chunkErr = new TypeError("Failed to fetch dynamically imported module: /_next/static/chunks/foo.js");
    const stop = watchForNewBuild("build-v2");
    try {
      // Non-chunk error -> ignored
      expect(await recoverFromChunkError(new Error("API 500"))).toBe(false);
      expect(reloadMock).not.toHaveBeenCalled();

      // Offline -> ignored
      setOnline(false);
      expect(await recoverFromChunkError(chunkErr)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      setOnline(true);

      // Server unreachable (502 or HTML error page) -> does not reload and does not consume guard quota
      servedStatus = 502;
      expect(await recoverFromChunkError(chunkErr)).toBe(false);
      servedStatus = 200;
      servedBuildId = "<!DOCTYPE html><html>502 Bad Gateway</html>";
      servedContentType = "text/html";
      expect(await recoverFromChunkError(chunkErr)).toBe(false);
      expect(reloadMock).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("memento_chunk_reload_guard")).toBeNull();

      // Restore healthy server (even with matching build-id "build-v2", transient chunk glitch still recovers)
      servedBuildId = "build-v2";
      servedContentType = "text/plain";

      // User writing without forceEvenIfWriting -> defers reload
      document.body.innerHTML = "<textarea></textarea>";
      document.querySelector("textarea")!.value = "unsent prompt";
      expect(await recoverFromChunkError(chunkErr)).toBe(false);
      expect(reloadMock).not.toHaveBeenCalled();

      // 1st reload at t=0 with forceEvenIfWriting: true -> succeeds
      expect(await recoverFromChunkError(chunkErr, { forceEvenIfWriting: true })).toBe(true);
      expect(swPostMessageMock).toHaveBeenCalledWith({ type: "memento-clear-static-cache" }, expect.any(Array));
      expect(reloadMock).toHaveBeenCalledTimes(1);

      document.querySelector("textarea")!.value = "";

      // 2nd attempt at t=10s (<30s cooldown) -> blocked
      vi.advanceTimersByTime(10_000);
      expect(await recoverFromChunkError(chunkErr)).toBe(false);
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // 3rd attempt at t=31s (>=30s, 1 prior in 120s) -> succeeds (2nd reload)
      vi.advanceTimersByTime(21_000);
      expect(await recoverFromChunkError(chunkErr)).toBe(true);
      expect(reloadMock).toHaveBeenCalledTimes(2);

      // 4th attempt at t=70s (>=30s since 31s, but already 2 in 120s window) -> blocked!
      vi.advanceTimersByTime(39_000);
      expect(await recoverFromChunkError(chunkErr)).toBe(false);
      expect(reloadMock).toHaveBeenCalledTimes(2);

      // 5th attempt at t=125s (t=0 entry expired >120s ago; only t=31s remains) -> succeeds again
      vi.advanceTimersByTime(55_000);
      expect(await recoverFromChunkError(chunkErr)).toBe(true);
      expect(reloadMock).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it("installChunkErrorRecovery captures script/link chunk resource errors, JS ChunkLoadError, and unhandledrejection", async () => {
    const uninstall = installChunkErrorRecovery();
    try {
      // 1) Failed <script src="/_next/static/chunks/app.js"> in capture phase
      const script = document.createElement("script");
      script.type = "application/x-memento-chunk";
      script.src = "https://mem.ihasy.com/_next/static/chunks/app-123.js";
      document.head.appendChild(script);
      script.dispatchEvent(new Event("error", { bubbles: false }));
      await vi.advanceTimersByTimeAsync(350);
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // Non-chunk resource should NOT trigger recovery even after cooldown
      vi.advanceTimersByTime(35_000);
      const otherScript = document.createElement("script");
      otherScript.type = "application/x-memento-chunk";
      otherScript.src = "https://example.com/analytics.js";
      document.head.appendChild(otherScript);
      otherScript.dispatchEvent(new Event("error", { bubbles: false }));
      await vi.advanceTimersByTimeAsync(350);
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // 2) Failed <link href="/_next/static/chunks/layout.css"> in capture phase
      const link = document.createElement("link");
      link.rel = "preload";
      link.href = "https://mem.ihasy.com/_next/static/chunks/layout-456.css";
      document.head.appendChild(link);
      link.dispatchEvent(new Event("error", { bubbles: false }));
      await vi.advanceTimersByTimeAsync(350);
      expect(reloadMock).toHaveBeenCalledTimes(2);

      // Advance past 120s window so guard allows next recovery
      vi.advanceTimersByTime(130_000);

      // 3) unhandledrejection with dynamic import failure
      const rejEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejEvent, "reason", {
        value: new TypeError("Failed to fetch dynamically imported module: /_next/static/chunks/page.js"),
      });
      window.dispatchEvent(rejEvent);
      await vi.advanceTimersByTimeAsync(350);
      expect(reloadMock).toHaveBeenCalledTimes(3);

      // Cleanup detaches listeners cleanly
      uninstall();
      vi.advanceTimersByTime(130_000);
      const errEvent = new ErrorEvent("error", {
        error: new Error("Loading chunk 99 failed"),
        message: "Loading chunk 99 failed",
      });
      window.dispatchEvent(errEvent);
      await vi.advanceTimersByTimeAsync(0);
      expect(reloadMock).toHaveBeenCalledTimes(3);
    } finally {
      uninstall();
    }
  });

  it("clearSwStaticCacheBeforeReload safely no-ops when SW controller is absent or throws", () => {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {
          postMessage: () => {
            throw new Error("controller gone");
          },
        },
      },
    });
    expect(() => clearSwStaticCacheBeforeReload()).not.toThrow();

    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    expect(() => clearSwStaticCacheBeforeReload()).not.toThrow();
  });
});

describe("2) ErrorBoundary, AppError, GlobalError & ClientLayout chrome isolation", () => {
  let host: HTMLDivElement;
  let root: Root;
  let reloadMock: ReturnType<typeof vi.fn>;
  let swPostMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("localStorage", createMemoryStorage());
    resetBuildUpdateStateForTests();
    setOnline(true);

    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        origin: "https://mem.ihasy.com",
        pathname: "/ask",
        search: "",
        reload: reloadMock,
        assign: vi.fn(),
      },
    });

    swPostMessageMock = vi.fn((_msg: unknown, ports?: MessagePort[]) => {
      ports?.[0]?.postMessage({ ok: true });
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { postMessage: swPostMessageMock },
        register: vi.fn(async () => ({})),
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("build-v3", { status: 200, headers: { "content-type": "text/plain" } })),
    );

    mockPathname.current = "/ask";
    mockAuthState.user = { id: "u1", email: "ada@example.com", name: "Ada", role: "owner" };
    mockAuthState.token = "jwt-token";
    mockAuthState.loading = false;
    chromeCrashFlags.sidebar = false;
    chromeCrashFlags.header = false;
    chromeCrashFlags.monitor = false;
    chromeCrashFlags.provider = false;

    document.documentElement.lang = "zh";
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    resetBuildUpdateStateForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ErrorBoundary auto-recovers on ChunkLoadError (even with draft text) and displays update-reload UI with manual button", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const draft = document.createElement("textarea");
    draft.value = "user typing";
    document.body.appendChild(draft);

    function ChunkBoom(): ReactNode {
      const err = new Error("Loading chunk 777 failed.");
      err.name = "ChunkLoadError";
      throw err;
    }

    try {
      await act(async () => {
        root.render(
          <ErrorBoundary variant="page" label="Workspace">
            <ChunkBoom />
          </ErrorBoundary>,
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      // Auto-recovery triggered with forceEvenIfWriting=true
      expect(reloadMock).toHaveBeenCalledTimes(1);
      expect(swPostMessageMock).toHaveBeenCalledWith({ type: "memento-clear-static-cache" }, expect.any(Array));

      // Friendly update message + manual "立即刷新" button rendered
      expect(host.textContent).toContain("检测到界面版本更新，正在自动刷新恢复…");
      const manualBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("立即刷新"),
      );
      expect(manualBtn).toBeTruthy();

      reloadMock.mockClear();
      swPostMessageMock.mockClear();
      await act(async () => {
        manualBtn!.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(swPostMessageMock).toHaveBeenCalledWith({ type: "memento-clear-static-cache" }, expect.any(Array));
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // Verify English copy too
      await act(async () => {
        root.render(
          <I18nContext.Provider value={{ locale: "en-US", t: enUS, setLocale: () => {} }}>
            <ErrorFallbackView
              error={new Error("Failed to fetch dynamically imported module")}
              variant="card"
            />
          </I18nContext.Provider>,
        );
      });
      expect(host.textContent).toContain("App update detected, reloading to recover...");
      expect(host.textContent).toContain("Reload now");
    } finally {
      draft.remove();
      errSpy.mockRestore();
    }
  });

  it("AppError and GlobalError auto-recover on ChunkLoadError and stay calm on ordinary errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Ordinary error in AppError -> does NOT auto-reload
      await act(async () => {
        root.render(<AppError error={new Error("Regular runtime bug")} reset={vi.fn()} />);
        await Promise.resolve();
      });
      expect(reloadMock).not.toHaveBeenCalled();

      // ChunkLoadError in AppError -> auto-reloads
      await act(async () => {
        root.render(<AppError error={new Error("Loading chunk 99 failed")} reset={vi.fn()} />);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(reloadMock).toHaveBeenCalledTimes(1);

      // Reset guard & test GlobalError with ChunkLoadError
      resetBuildUpdateStateForTests();
      reloadMock.mockClear();
      const globalHost = document.createElement("div");
      document.body.appendChild(globalHost);
      const globalRoot = createRoot(globalHost);
      try {
        await act(async () => {
          globalRoot.render(
            <GlobalError error={new TypeError("Importing a module script failed.")} reset={vi.fn()} />,
          );
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(reloadMock).toHaveBeenCalledTimes(1);
        expect(globalHost.textContent).toContain("检测到界面版本更新，正在自动刷新恢复…");
        expect(globalHost.textContent).toContain("立即刷新");
      } finally {
        act(() => globalRoot.unmount());
        globalHost.remove();
      }
    } finally {
      errSpy.mockRestore();
    }
  });

  it("isolates crashes in Sidebar, Header, and ActiveRunsMonitor so main page stays alive, and catches AppShell crashes at outer ErrorBoundary", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Simulate Sidebar, Header, AND ActiveRunsMonitor all failing their dynamic chunks!
      chromeCrashFlags.sidebar = true;
      chromeCrashFlags.header = true;
      chromeCrashFlags.monitor = true;
      mockPathname.current = "/memory";

      await act(async () => {
        root.render(
          <ClientLayout>
            <div data-testid="main-content-alive">still-alive</div>
          </ClientLayout>,
        );
        await Promise.resolve();
      });

      // Live shell marker is present and main content did NOT white-screen!
      expect(host.querySelector('[data-memento-shell="1"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="main-content-alive"]')?.textContent).toBe("still-alive");

      // Now simulate an uncaught crash inside AppShell itself -> outer ErrorBoundary catches it cleanly
      chromeCrashFlags.sidebar = false;
      chromeCrashFlags.header = false;
      chromeCrashFlags.monitor = false;
      chromeCrashFlags.provider = true;

      const shellHost = document.createElement("div");
      document.body.appendChild(shellHost);
      const shellRoot = createRoot(shellHost);
      try {
        await act(async () => {
          shellRoot.render(
            <ClientLayout>
              <div data-testid="main-content-alive">hello</div>
            </ClientLayout>,
          );
        });
        expect(shellHost.querySelector('[data-testid="error-boundary-fallback"]')).not.toBeNull();
        expect(shellHost.textContent).toContain("AppShell");
      } finally {
        act(() => shellRoot.unmount());
        shellHost.remove();
      }
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("3) Service Worker (public/sw.js) cache versioning, pruning, message clear & MIME/offline safety", () => {
  type Listener = (event: unknown) => void;

  function bootServiceWorker(fetchImpl: (req: Request) => Promise<Response>) {
    const swPath = resolve(__dirname, "../public/sw.js");
    const swCode = readFileSync(swPath, "utf8");

    const listeners = new Map<string, Listener[]>();
    const cacheStore = new Map<string, Map<string, Response>>();

    function getCacheHandle(name: string) {
      let map = cacheStore.get(name);
      if (!map) {
        map = new Map();
        cacheStore.set(name, map);
      }
      return {
        put: async (req: Request, res: Response) => {
          map!.set(req.url, res);
        },
        keys: async () => Array.from(map!.keys()).map((url) => new Request(url)),
        delete: async (req: Request) => map!.delete(req.url),
        match: async (req: Request) => map!.get(req.url),
      };
    }

    const cachesMock = {
      keys: async () => Array.from(cacheStore.keys()),
      delete: async (name: string) => cacheStore.delete(name),
      open: async (name: string) => getCacheHandle(name),
      match: async (req: Request) => {
        for (const map of cacheStore.values()) {
          const hit = map.get(req.url);
          if (hit) return hit;
        }
        return undefined;
      },
    };

    const selfMock = {
      location: { origin: "https://mem.ihasy.com" },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(async () => {}),
        get: vi.fn(async () => null),
        matchAll: vi.fn(async () => []),
      },
      addEventListener: (type: string, cb: Listener) => {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
    };

    const sandbox = {
      self: selfMock,
      caches: cachesMock,
      fetch: fetchImpl,
      Response,
      Request,
      URL,
      Promise,
      setTimeout,
      clearTimeout,
    };

    vm.runInNewContext(swCode, sandbox, { filename: "sw.js" });

    return {
      listeners,
      cacheStore,
      selfMock,
      async dispatchActivate() {
        const promises: Promise<unknown>[] = [];
        for (const fn of listeners.get("activate") ?? []) {
          fn({ waitUntil: (p: Promise<unknown>) => promises.push(p) });
        }
        await Promise.all(promises);
      },
      async dispatchMessage(data: unknown, origin: string | undefined = selfMock.location.origin) {
        const promises: Promise<unknown>[] = [];
        for (const fn of listeners.get("message") ?? []) {
          fn({ origin, data, waitUntil: (p: Promise<unknown>) => promises.push(p) });
        }
        await Promise.all(promises);
      },
      async dispatchFetch(url: string): Promise<Response | undefined> {
        let responded: Promise<Response> | undefined;
        const req = new Request(url, { method: "GET" });
        for (const fn of listeners.get("fetch") ?? []) {
          fn({
            request: req,
            respondWith: (p: Promise<Response>) => {
              responded = p;
            },
          });
        }
        return responded ? await responded : undefined;
      },
    };
  }

  it("purges old memento-static-v4 on activate, clears v5 on message, blocks HTML poisoning, catches network errors, and bounds cache to 220", async () => {
    let nextResponse: () => Promise<Response> = async () =>
      new Response("console.log('ok')", { status: 200, headers: { "content-type": "application/javascript" } });

    const sw = bootServiceWorker(() => nextResponse());

    // Seed old cache v4 + current v5 -> activate deletes v4 and keeps v5
    sw.cacheStore.set("memento-static-v4", new Map([["https://mem.ihasy.com/_next/static/chunks/old.js", new Response("old")]]));
    sw.cacheStore.set("memento-static-v5", new Map());
    await sw.dispatchActivate();
    expect(sw.cacheStore.has("memento-static-v4")).toBe(false);
    expect(sw.cacheStore.has("memento-static-v5")).toBe(true);

    // 1) HTML fallback (200 text/html) for a .js or .css chunk must NEVER poison cache
    nextResponse = async () =>
      new Response("<!DOCTYPE html><html>404</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const htmlPoisonJs = await sw.dispatchFetch("https://mem.ihasy.com/_next/static/chunks/stale.js");
    expect(htmlPoisonJs?.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(sw.cacheStore.get("memento-static-v5")?.has("https://mem.ihasy.com/_next/static/chunks/stale.js")).toBe(false);

    const htmlPoisonCss = await sw.dispatchFetch("https://mem.ihasy.com/_next/static/chunks/stale.css");
    expect(htmlPoisonCss?.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(sw.cacheStore.get("memento-static-v5")?.has("https://mem.ihasy.com/_next/static/chunks/stale.css")).toBe(false);

    // 2) Valid JS asset IS cached
    nextResponse = async () =>
      new Response("export const ok = 1;", {
        status: 200,
        headers: { "content-type": "application/javascript; charset=utf-8" },
      });
    const validJs = await sw.dispatchFetch("https://mem.ihasy.com/_next/static/chunks/good.js");
    expect(validJs?.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(sw.cacheStore.get("memento-static-v5")?.has("https://mem.ihasy.com/_next/static/chunks/good.js")).toBe(true);

    // 3) Network rejection resolves cleanly to Response.error() without unhandled promise rejection
    nextResponse = async () => {
      throw new TypeError("Failed to fetch");
    };
    const offlineRes = await sw.dispatchFetch("https://mem.ihasy.com/_next/static/chunks/offline.js");
    expect(offlineRes).toBeDefined();
    expect(offlineRes?.type).toBe("error");

    // 4) Bounded pruning trims oldest entries when exceeding MAX_STATIC_CACHE_ENTRIES (480)
    const v5 = sw.cacheStore.get("memento-static-v5")!;
    v5.clear();
    for (let i = 0; i < 482; i += 1) {
      v5.set(`https://mem.ihasy.com/_next/static/chunks/chunk-${i}.js`, new Response(`// ${i}`));
    }
    nextResponse = async () =>
      new Response("// newest", { status: 200, headers: { "content-type": "application/javascript" } });
    await sw.dispatchFetch("https://mem.ihasy.com/_next/static/chunks/newest.js");
    await new Promise((r) => setTimeout(r, 15));
    expect(v5.size).toBe(480);
    expect(v5.has("https://mem.ihasy.com/_next/static/chunks/chunk-0.js")).toBe(false);
    expect(v5.has("https://mem.ihasy.com/_next/static/chunks/chunk-1.js")).toBe(false);
    expect(v5.has("https://mem.ihasy.com/_next/static/chunks/chunk-2.js")).toBe(false);
    expect(v5.has("https://mem.ihasy.com/_next/static/chunks/newest.js")).toBe(true);

    // 5) message { type: "memento-clear-static-cache" } clears memento-static-v5
    await sw.dispatchMessage({ type: "memento-clear-static-cache" });
    expect(sw.cacheStore.has("memento-static-v5")).toBe(false);
  });
});

describe("4) Auth-transition skeleton shell vs public routes", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("localStorage", createMemoryStorage());
    resetBuildUpdateStateForTests();
    chromeCrashFlags.sidebar = false;
    chromeCrashFlags.header = false;
    chromeCrashFlags.monitor = false;
    chromeCrashFlags.provider = false;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("classifies public routes accurately and renders data-memento-shell='public' with children intact", async () => {
    const publicRoutes = ["/", "/auth/login", "/auth/register", "/s/share-1", "/privacy", "/support"];
    mockAuthState.token = null;
    mockAuthState.loading = true;

    for (const route of publicRoutes) {
      expect(isPublicRoutePath(route)).toBe(true);
      mockPathname.current = route;

      await act(async () => {
        root.render(
          <ClientLayout>
            <div data-testid="public-child">{route}</div>
          </ClientLayout>,
        );
      });

      const main = host.querySelector('main[data-memento-shell="public"]');
      expect(main, `route ${route} should render public shell`).not.toBeNull();
      expect(host.querySelector('[data-testid="public-child"]')?.textContent).toBe(route);
      expect(host.querySelector('[data-memento-shell="loading"]')).toBeNull();
    }
  });

  it("renders theme-aware loading skeleton (data-memento-shell='loading') on protected routes during auth boot/redirect, then swaps to live shell", async () => {
    const protectedRoutes = ["/ask", "/memory", "/profile", "/projects"];
    for (const route of protectedRoutes) {
      expect(isPublicRoutePath(route)).toBe(false);
    }

    // State A: auth loading=true on /ask
    mockPathname.current = "/ask";
    mockAuthState.loading = true;
    mockAuthState.token = "jwt-token";

    await act(async () => {
      root.render(
        <ClientLayout>
          <div data-testid="protected-page">secret-ask</div>
        </ClientLayout>,
      );
    });

    const loadingShell = host.querySelector('[data-memento-shell="loading"]');
    expect(loadingShell).not.toBeNull();
    expect(loadingShell?.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelectorAll(".aurora-skeleton").length).toBeGreaterThanOrEqual(6);
    expect(host.innerHTML.toLowerCase()).not.toContain("gradient");
    expect(host.innerHTML).not.toMatch(/\b(bg|text|border)-(gray|slate|zinc|neutral)-/);
    expect(host.querySelector('[data-testid="protected-page"]')).toBeNull();

    // State B: unauthenticated redirect gap (!token, loading=false) on /memory
    mockPathname.current = "/memory";
    mockAuthState.loading = false;
    mockAuthState.token = null;

    await act(async () => {
      root.render(
        <ClientLayout>
          <div data-testid="protected-page">secret-memory</div>
        </ClientLayout>,
      );
    });
    expect(host.querySelector('[data-memento-shell="loading"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="protected-page"]')).toBeNull();

    // State C: authenticated -> live shell data-memento-shell="1" with children rendered
    mockAuthState.token = "jwt-token";
    mockAuthState.loading = false;
    await act(async () => {
      root.render(
        <ClientLayout>
          <div data-testid="protected-page">secret-memory</div>
        </ClientLayout>,
      );
    });
    expect(host.querySelector('[data-memento-shell="1"]')).not.toBeNull();
    expect(host.querySelector('[data-memento-shell="loading"]')).toBeNull();
    expect(host.querySelector('[data-testid="protected-page"]')?.textContent).toBe("secret-memory");
  });

  it("recovers when any /_next/static/* JS/CSS manifest fails to load and bounds authApi.getMe with a timeout", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      vi.stubGlobal("sessionStorage", storage);
      resetBuildUpdateStateForTests();
      setOnline(true);

      const reloadMock = vi.fn();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: {
          ...window.location,
          origin: "https://mem.ihasy.com",
          pathname: "/ask",
          search: "",
          reload: reloadMock,
        },
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("new-build-id", { status: 200, headers: { "content-type": "text/plain" } })),
      );

      const uninstall = installChunkErrorRecovery();
      try {
        const script = document.createElement("script");
        script.setAttribute("src", "/_next/static/0AHtXfJp4alkKspsdPn8o/_buildManifest.js");
        document.head.appendChild(script);
        script.dispatchEvent(new Event("error", { bubbles: false }));
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(350);
        expect(reloadMock).toHaveBeenCalledTimes(1);
        script.remove();
      } finally {
        uninstall();
      }

      // Verify authApi.getMe passes an AbortSignal timeout (guards against wake-from-sleep hung sockets)
      const authSrc = readFileSync(resolve(__dirname, "../src/lib/api/auth.ts"), "utf8");
      expect(authSrc).toMatch(/getMe:[\s\S]*timeoutMs:\s*8_000/);
      const authCtxSrc = readFileSync(resolve(__dirname, "../src/lib/auth-context.tsx"), "utf8");
      expect(authCtxSrc).toContain('window.location.replace("/auth/login")');

      // Verify watchForNewBuild does NOT reload on routine Alt+Tab focus or while an AI response is streaming
      reloadMock.mockClear();
      const fetchSpy = vi.fn(async () => new Response("new-build-id-2", { status: 200, headers: { "content-type": "text/plain" } }));
      vi.stubGlobal("fetch", fetchSpy);
      resetBuildUpdateStateForTests();
      const stopWatch = watchForNewBuild("old-build-id");
      try {
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
        await Promise.resolve();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(reloadMock).not.toHaveBeenCalled();

        // While streaming is active, visibilitychange marks stale without interrupting the stream
        document.body.innerHTML = '<div data-ask-streaming="1"></div>';
        Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
        await Promise.resolve();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(reloadMock).not.toHaveBeenCalled();

        // Rapid second visibilitychange within 30s cooldown does not spam /build-id
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        // Once streaming finishes, route change reloadIfNewBuild reloads cleanly
        document.body.innerHTML = "";
        reloadIfNewBuild();
        await vi.advanceTimersByTimeAsync(350);
        expect(reloadMock).toHaveBeenCalledTimes(1);
      } finally {
        stopWatch();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
