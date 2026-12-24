import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { CollectorConfig } from "@memento/daemon";

vi.mock("electron", () => ({
  app: { getVersion: () => "1.0.219", isPackaged: false, getPath: () => tmpdir() },
  BrowserWindow: { fromWebContents: () => undefined },
  ipcMain: { handle: vi.fn() },
  net: { fetch: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
}));

import type { DaemonHost } from "../src/daemon-host";
import { WebTokenCache } from "../src/desktop-auth";
import { executeLocalServerMigration, registerDaemonIpc } from "../src/desktop-ipc-server";
import {
  performServerSwitch,
  recoverDesktopServicesAfterFailedExit,
  runDesktopStartupMode,
  shutdownDesktopServices,
} from "../src/desktop-navigation";
import type { LocalServer } from "../src/local-server";
import { DesktopNotificationController } from "../src/notification-controller";
import { normalizeServerProfileKey, ServerProfileStore } from "../src/server-profiles";

describe("desktop server profile persistence, notification SSE restart & lifecycle hygiene", () => {
  const tmpRoots: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-desktop-life-"));
    tmpRoots.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
  });

  it("persists per-server collector tokens and routes cleanly across standalone <-> cloud switches", () => {
    expect(normalizeServerProfileKey("http://localhost:8770/")).toBe("http://127.0.0.1:8770");
    expect(normalizeServerProfileKey("http://127.0.0.1:8770")).toBe("http://127.0.0.1:8770");
    expect(normalizeServerProfileKey("HTTPS://MEM.IHASY.COM:443/")).toBe("https://mem.ihasy.com");
    expect(normalizeServerProfileKey("http://192.168.1.50:80/")).toBe("http://192.168.1.50");

    const dir = mkTmp();
    const storePath = join(dir, "server-profiles.json");
    const store = new ServerProfileStore(storePath);

    store.save("https://mem.ihasy.com/", { token: "tok-cloud", lastRoute: "/ask" });
    store.save("http://localhost:8770", { token: "tok-local", lastRoute: "/memory" });

    // Loopback equivalents resolve to the same saved profile
    expect(store.get("http://127.0.0.1:8770")?.token).toBe("tok-local");
    expect(store.get("http://127.0.0.1:8770")?.lastRoute).toBe("/memory");
    expect(store.get("https://mem.ihasy.com")?.token).toBe("tok-cloud");
    expect(store.get("https://mem.ihasy.com")?.lastRoute).toBe("/ask");

    // Updating route preserves token; updating token preserves previous route when omitted
    store.updateRoute("https://mem.ihasy.com", "/inbox");
    expect(store.get("https://mem.ihasy.com")?.lastRoute).toBe("/inbox");
    store.save("https://mem.ihasy.com", { token: "tok-cloud-v2" });
    expect(store.get("https://mem.ihasy.com")?.token).toBe("tok-cloud-v2");
    expect(store.get("https://mem.ihasy.com")?.lastRoute).toBe("/inbox");

    // Re-opening from disk returns identical profiles and leaves no .tmp files
    const reopened = new ServerProfileStore(storePath);
    expect(reopened.get("https://mem.ihasy.com")?.token).toBe("tok-cloud-v2");
    expect(reopened.get("http://127.0.0.1:8770")?.token).toBe("tok-local");
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Explicit delete removes only that server's profile
    reopened.delete("http://localhost:8770");
    expect(reopened.get("http://127.0.0.1:8770")).toBeNull();
    expect(reopened.get("https://mem.ihasy.com")?.token).toBe("tok-cloud-v2");
  });

  it("aborts the old SSE stream, resets dedup state, and reconnects to the new server on restart()", async () => {
    let activeOrigin = "https://server-a.example";
    let clockMs = Date.parse("2026-12-12T10:00:00.000Z");
    const shown: Array<{ title: string; body: string; url?: string }> = [];
    const streamSignals: Array<{ origin: string; signal: AbortSignal; controller: ReadableStreamDefaultController<Uint8Array> }> = [];
    const feedRequests: string[] = [];

    const encoder = new TextEncoder();
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/events/stream")) {
        const origin = new URL(url).origin;
        const signal = init!.signal!;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamSignals.push({ origin, signal, controller });
            signal.addEventListener(
              "abort",
              () => {
                try {
                  controller.close();
                } catch (err) {
                  void err;
                }
              },
              { once: true },
            );
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/notify/feed")) {
        feedRequests.push(url);
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const ctrl = new DesktopNotificationController({
      getServerOrigin: () => activeOrigin,
      getAuthToken: async () => "jwt-test",
      isWindowActive: () => true,
      isQuitting: () => false,
      showNotification: (title, body, url) => shown.push({ title, body, url }),
      fetchImpl: fakeFetch,
      nowIso: () => new Date(clockMs).toISOString(),
    });

    try {
      ctrl.start();
      await new Promise((r) => setTimeout(r, 40));
      expect(streamSignals).toHaveLength(1);
      expect(streamSignals[0]!.origin).toBe("https://server-a.example");
      expect(streamSignals[0]!.signal.aborted).toBe(false);

      // Push a notification on server A (same ID twice -> deduplicated)
      const evA = JSON.stringify({
        type: "notification",
        data: { id: "n-1", title: "Server A", body: "Job done", url: "/ask", created_at: "2026-12-12T10:00:05.000Z" },
      });
      streamSignals[0]!.controller.enqueue(encoder.encode(`data: ${evA}\n\n`));
      streamSignals[0]!.controller.enqueue(encoder.encode(`data: ${evA}\n\n`));
      await new Promise((r) => setTimeout(r, 30));
      expect(shown).toHaveLength(1);
      expect(ctrl.getState().notifiedCount).toBe(1);
      expect(ctrl.getState().lastSeenNotifyTime).toBe("2026-12-12T10:00:05.000Z");

      // Switch to server B and restart notification channel
      activeOrigin = "http://127.0.0.1:8770";
      clockMs = Date.parse("2026-12-12T10:01:00.000Z");
      ctrl.restart();
      await new Promise((r) => setTimeout(r, 40));

      // Old SSE stream must be aborted, dedup state reset, and new stream connected to server B
      expect(streamSignals[0]!.signal.aborted).toBe(true);
      expect(streamSignals).toHaveLength(2);
      expect(streamSignals[1]!.origin).toBe("http://127.0.0.1:8770");
      expect(streamSignals[1]!.signal.aborted).toBe(false);
      expect(ctrl.getState().notifiedCount).toBe(0);
      expect(ctrl.getState().lastSeenNotifyTime).toBe("2026-12-12T10:01:00.000Z");

      // An event with the same ID "n-1" on server B must now be shown cleanly
      const evB = JSON.stringify({
        type: "notification",
        data: { id: "n-1", title: "Server B", body: "Local job done", url: "/ask", created_at: "2026-12-12T10:01:02.000Z" },
      });
      streamSignals[1]!.controller.enqueue(encoder.encode(`data: ${evB}\n\n`));
      await new Promise((r) => setTimeout(r, 30));
      expect(shown).toHaveLength(2);
      expect(shown[1]!.title).toBe("Server B");

      // Closing server B's SSE drops `live`, allowing onWindowFocus() to trigger a catch-up feed poll
      streamSignals[1]!.controller.close();
      await new Promise((r) => setTimeout(r, 30));
      const beforeFocusPolls = feedRequests.length;
      ctrl.onWindowFocus();
      await new Promise((r) => setTimeout(r, 220));
      expect(feedRequests.length).toBeGreaterThan(beforeFocusPolls);
      expect(feedRequests.at(-1)).toContain("http://127.0.0.1:8770/api/notify/feed");
    } finally {
      ctrl.stop();
      expect(ctrl.getState().running).toBe(false);
    }
  });

  it("enforces origin-scoped storage clearing, profile restoration, inactive embedded shutdown skip, and to-local migration auto-start at runtime", async () => {
    const dir = mkTmp();
    const store = new ServerProfileStore(join(dir, "profiles.json"));
    store.save("http://127.0.0.1:8770", { token: "local-saved-tok", lastRoute: "/memory" });

    // 1) Switching to a server WITH a saved profile restores token/route and skips clearStorageData
    const clearSpy = vi.fn(async () => {});
    const restartNotifySpy = vi.fn();
    const loadAppSpy = vi.fn(async () => {});
    const fakeWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: { session: { clearStorageData: clearSpy } },
    } as unknown as Electron.BrowserWindow;
    const fakeDaemon = {
      mode: "running",
      log: vi.fn(),
      stopAll: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      setNoToken: vi.fn(),
    } as unknown as DaemonHost;

    const cfg: CollectorConfig = { serverUrl: "https://mem.ihasy.com", token: "cloud-tok", lastRoute: "/ask" } as CollectorConfig;
    await performServerSwitch({
      cleanUrl: "http://127.0.0.1:8770",
      resetAuth: true,
      getConfig: () => cfg,
      saveConfig: async () => {},
      serverProfiles: store,
      recordPreviousOrigins: vi.fn(),
      embeddedUrl: () => "http://127.0.0.1:8770",
      detachWindowForSwitch: async () => {},
      ensureEmbeddedForSwitch: async (url) => url,
      restartNotifications: restartNotifySpy,
      daemon: fakeDaemon,
      refreshTray: vi.fn(),
      getWindow: () => fakeWin,
      loadApp: loadAppSpy,
    });
    expect(store.get("https://mem.ihasy.com")?.token).toBe("cloud-tok");
    expect(cfg.token).toBe("local-saved-tok");
    expect(cfg.lastRoute).toBe("/memory");
    expect(restartNotifySpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).not.toHaveBeenCalled();
    expect(loadAppSpy).toHaveBeenCalledWith(undefined);

    // 2) Switching to a brand-new server with resetAuth clears ONLY target origin (never unscoped global clear)
    await performServerSwitch({
      cleanUrl: "https://brand-new.example.com",
      resetAuth: true,
      getConfig: () => cfg,
      saveConfig: async () => {},
      serverProfiles: store,
      recordPreviousOrigins: vi.fn(),
      embeddedUrl: () => "http://127.0.0.1:8770",
      detachWindowForSwitch: async () => {},
      ensureEmbeddedForSwitch: async (url) => url,
      restartNotifications: restartNotifySpy,
      daemon: fakeDaemon,
      refreshTray: vi.fn(),
      getWindow: () => fakeWin,
      loadApp: loadAppSpy,
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith({
      origin: "https://brand-new.example.com",
      storages: ["cookies", "localstorage"],
    });
    expect(loadAppSpy).toHaveBeenLastCalledWith("/auth/login");

    // 3) shutdownDesktopServices skips embedded stop when inactive and invokes it when active
    const stopEmbeddedInactive = vi.fn(async () => ({ ok: true }));
    await shutdownDesktopServices({
      stopNotifications: vi.fn(),
      disposeFrontmostWatcher: vi.fn(),
      stopMobileConnect: async () => {},
      daemonMode: "stopped",
      stopDaemon: vi.fn(async () => {}),
      isEmbeddedActive: () => false,
      stopEmbedded: stopEmbeddedInactive,
    });
    expect(stopEmbeddedInactive).not.toHaveBeenCalled();

    const stopEmbeddedActive = vi.fn(async () => ({ ok: true }));
    await shutdownDesktopServices({
      stopNotifications: vi.fn(),
      disposeFrontmostWatcher: vi.fn(),
      stopMobileConnect: async () => {},
      daemonMode: "running",
      stopDaemon: vi.fn(async () => {}),
      isEmbeddedActive: () => true,
      stopEmbedded: stopEmbeddedActive,
    });
    expect(stopEmbeddedActive).toHaveBeenCalledTimes(1);

    // 3b) recoverDesktopServicesAfterFailedExit revives embedded server (if previously active), notifications, usage tracker, daemon, and tray
    const recoveredOrder: string[] = [];
    await recoverDesktopServicesAfterFailedExit({
      wasEmbeddedActive: true,
      isEmbeddedAvailable: () => true,
      startEmbedded: async () => {
        recoveredOrder.push("embedded:start");
        return { ok: true, url: "http://127.0.0.1:8770" };
      },
      startMobileConnect: async (url) => {
        recoveredOrder.push(`mobile:${url}`);
      },
      startNotifications: () => recoveredOrder.push("notifications:start"),
      startAppUsage: () => recoveredOrder.push("appUsage:start"),
      hasToken: true,
      ensureDaemon: async () => {
        recoveredOrder.push("daemon:ensure");
      },
      refreshTray: () => recoveredOrder.push("tray:refresh"),
    });
    expect(recoveredOrder).toEqual([
      "embedded:start",
      "mobile:http://127.0.0.1:8770",
      "notifications:start",
      "appUsage:start",
      "daemon:ensure",
      "tray:refresh",
    ]);

    const cloudOrder: string[] = [];
    await recoverDesktopServicesAfterFailedExit({
      wasEmbeddedActive: false,
      isEmbeddedAvailable: () => true,
      startEmbedded: async () => {
        cloudOrder.push("embedded:start");
        return { ok: true, url: "http://127.0.0.1:8770" };
      },
      startNotifications: () => cloudOrder.push("notifications:start"),
      startAppUsage: () => cloudOrder.push("appUsage:start"),
      hasToken: true,
      ensureDaemon: async () => {
        cloudOrder.push("daemon:ensure");
      },
      refreshTray: () => cloudOrder.push("tray:refresh"),
    });
    expect(cloudOrder).toEqual(["notifications:start", "appUsage:start", "daemon:ensure", "tray:refresh"]);

    // 4) executeLocalServerMigration auto-starts unhealthy local server for `to-local` and exchanges local collector token
    const startLocalSpy = vi.fn(async () => ({ ok: true, url: "http://127.0.0.1:8775" }));
    const migrateSpy = vi.fn(async () => ({ ok: true, counts: { documents: 4 } }));
    const exchangeSpy = vi.fn(async (_base: string, tok?: string | null) => (tok === "local-collector-tok" ? "local-jwt" : null));
    const confirmMigrationSpy = vi.fn(async () => ({ response: 0 }));

    const migRes = await executeLocalServerMigration(
      { direction: "to-local", remoteUrl: "https://mem.ihasy.com", remoteToken: "remote-jwt" },
      {
        localServer: {
          url: () => "http://127.0.0.1:8770",
          healthy: async () => false,
          start: startLocalSpy,
          collectorToken: () => "local-collector-tok",
        },
        getConfig: () => ({ serverUrl: "https://mem.ihasy.com" } as CollectorConfig),
        getWebToken: async () => null,
        serverProfiles: { get: () => null },
        onProgress: vi.fn(),
        managedServerUrl: "",
        confirmMigration: confirmMigrationSpy,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        exchangeFn: exchangeSpy,
        migrateFn: migrateSpy,
      },
    );
    expect(confirmMigrationSpy).toHaveBeenCalledTimes(1);
    expect(startLocalSpy).toHaveBeenCalledTimes(1);
    expect(exchangeSpy).toHaveBeenCalledWith("http://127.0.0.1:8775", "local-collector-tok");
    expect(migrateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        fromUrl: "https://mem.ihasy.com",
        fromToken: "remote-jwt",
        toUrl: "http://127.0.0.1:8775",
        toToken: "local-jwt",
      }),
    );
    expect(migRes.ok).toBe(true);
  });

  it("skips daemon:log-event IPC forwarding while window is hidden or minimized while keeping daemon logs intact", async () => {
    const fakeDaemon = Object.assign(new EventEmitter(), {
      mode: "running" as const,
      recentLogs: [] as string[],
      call: vi.fn(async () => ({ logs: ["line-1", "line-2"] })),
    });
    const sendSpy = vi.fn();
    let visible = false;
    let minimized = false;
    const fakeWin = {
      isDestroyed: () => false,
      isVisible: () => visible,
      isMinimized: () => minimized,
      webContents: { send: sendSpy },
    } as unknown as Electron.BrowserWindow;

    const handlers = new Map<string, (e: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
    registerDaemonIpc(
      (channel, fn) => {
        handlers.set(channel, fn);
      },
      {
        daemon: fakeDaemon as unknown as DaemonHost,
        getWindow: () => fakeWin,
        refreshTray: vi.fn(),
      },
    );

    // Hidden window: log event is NOT forwarded via IPC, buffer remains intact
    fakeDaemon.recentLogs.push("hidden-log");
    fakeDaemon.emit("log", "hidden-log");
    expect(sendSpy).not.toHaveBeenCalled();

    // Visible but minimized window: still skipped
    visible = true;
    minimized = true;
    fakeDaemon.recentLogs.push("minimized-log");
    fakeDaemon.emit("log", "minimized-log");
    expect(sendSpy).not.toHaveBeenCalled();

    // Visible & unminimized: forwarded cleanly
    minimized = false;
    fakeDaemon.recentLogs.push("visible-log");
    fakeDaemon.emit("log", "visible-log");
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith("daemon:log-event", "visible-log");

    // Opening /collector still gets full history via daemon:logs
    const logs = await handlers.get("daemon:logs")!({} as Electron.IpcMainInvokeEvent);
    expect(logs).toEqual(["line-1", "line-2"]);
  });

  it("sends Last-Event-ID on SSE reconnect, pauses retries on 401/403 until notifyAuthUpdated, and caches JWT in main process without waking throttled renderer", async () => {
    const encoder = new TextEncoder();
    let currentJwt: string | null = "jwt-initial";
    let rejectAuth = false;
    const streamHeaders: Array<Record<string, string>> = [];
    const streamControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    let feedCalls = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      if (url.includes("/api/events/stream")) {
        streamHeaders.push({ ...hdrs });
        if (rejectAuth) {
          return new Response("unauthorized", { status: 401 });
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamControllers.push(controller);
            init?.signal?.addEventListener(
              "abort",
              () => {
                try {
                  controller.close();
                } catch {
                  /* ignore */
                }
              },
              { once: true },
            );
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.includes("/api/notify/feed")) {
        feedCalls += 1;
        if (rejectAuth) return new Response("unauthorized", { status: 401 });
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const onAuthRejected = vi.fn();
    const ctrl = new DesktopNotificationController({
      getServerOrigin: () => "https://mem.ihasy.com",
      getAuthToken: async () => currentJwt,
      isWindowActive: () => false,
      isQuitting: () => false,
      showNotification: vi.fn(),
      onAuthRejected,
      fetchImpl: fakeFetch,
      initialReconnectDelayMs: 20,
      maxReconnectDelayMs: 40,
      noTokenRetryMs: 20,
    });

    try {
      ctrl.start();
      await new Promise((r) => setTimeout(r, 30));
      expect(streamHeaders).toHaveLength(1);
      expect(streamHeaders[0]!["Last-Event-ID"]).toBeUndefined();

      // Emit an SSE frame carrying `id:` and close the stream to trigger reconnect
      streamControllers[0]!.enqueue(
        encoder.encode(
          `id: 1766300001.123456\nevent: notification\ndata: ${JSON.stringify({
            type: "notification",
            data: { id: "ev-1", title: "T", body: "B", created_at: "2099-01-01T00:00:00.000Z" },
          })}\n\n`,
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrl.getState().lastEventId).toBe("1766300001.123456");

      streamControllers[0]!.close();
      await new Promise((r) => setTimeout(r, 60));
      expect(streamHeaders.length).toBeGreaterThanOrEqual(2);
      expect(streamHeaders[1]!["Last-Event-ID"]).toBe("1766300001.123456");

      // Trigger 401 on reconnect -> controller must pause ALL retries until notifyAuthUpdated()
      rejectAuth = true;
      streamControllers[1]!.close();
      await new Promise((r) => setTimeout(r, 80));
      expect(ctrl.getState().authPaused).toBe(true);
      expect(onAuthRejected).toHaveBeenCalledTimes(1);
      const streamCountWhenPaused = streamHeaders.length;
      const feedCountWhenPaused = feedCalls;

      // Waiting multiple reconnect windows must NOT issue more 401 requests (even onWindowFocus)
      ctrl.onWindowFocus();
      await new Promise((r) => setTimeout(r, 120));
      expect(streamHeaders.length).toBe(streamCountWhenPaused);
      expect(feedCalls).toBe(feedCountWhenPaused);

      // Fresh sign-in wakes the stream & poller immediately
      rejectAuth = false;
      currentJwt = "jwt-refreshed";
      ctrl.notifyAuthUpdated();
      await new Promise((r) => setTimeout(r, 50));
      expect(ctrl.getState().authPaused).toBe(false);
      expect(streamHeaders.length).toBeGreaterThan(streamCountWhenPaused);
      expect(streamHeaders.at(-1)?.Authorization).toBe("Bearer jwt-refreshed");
    } finally {
      ctrl.stop();
    }

    // WebTokenCache: background reads never invoke executeJavaScript; refreshes only on page load/auth
    let storedJwt: string | null = "jwt-cached-1";
    let origin = "https://mem.ihasy.com";
    const execSpy = vi.fn(async () => storedJwt);
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        getURL: () => `${origin}/ask`,
        executeJavaScript: execSpy,
      },
    } as unknown as Electron.BrowserWindow;
    const onTokenUpdated = vi.fn();

    const cache = new WebTokenCache({
      getWindow: () => fakeWin,
      getServerOrigin: () => origin,
      isCurrentServerUrl: (u) => u.startsWith(origin),
      onTokenUpdated,
    });

    // Before initial hydration, background read returns null without waking renderer
    expect(await cache.get({ allowRendererRead: false })).toBeNull();
    expect(execSpy).not.toHaveBeenCalled();

    // did-finish-load / auth refreshes cache once and notifies listeners
    expect(await cache.refreshFromWindow()).toBe("jwt-cached-1");
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(onTokenUpdated).toHaveBeenCalledWith("jwt-cached-1");

    // Repeated background reads hit cache with ZERO renderer wakeups
    expect(await cache.get({ allowRendererRead: false })).toBe("jwt-cached-1");
    expect(await cache.get({ allowRendererRead: true })).toBe("jwt-cached-1");
    expect(execSpy).toHaveBeenCalledTimes(1);

    // 401 invalidation drops cached token without waking renderer
    cache.invalidate();
    expect(await cache.get({ allowRendererRead: false })).toBeNull();
    expect(execSpy).toHaveBeenCalledTimes(1);

    // Fresh sign-in re-hydrates and re-fires onTokenUpdated even if same token or new token
    storedJwt = "jwt-cached-2";
    expect(await cache.refreshFromWindow()).toBe("jwt-cached-2");
    expect(onTokenUpdated).toHaveBeenCalledWith("jwt-cached-2");

    // Server switch clears cached credentials across origins
    origin = "http://127.0.0.1:8770";
    expect(await cache.get({ allowRendererRead: false })).toBeNull();
    cache.clear();
    expect(cache.getCached()).toBeNull();
  });

  it("runDesktopStartupMode does not block startup on an unresponsive daemon.start()", async () => {
    let resolveDaemonStart!: () => void;
    const daemonStartPromise = new Promise<void>((r) => {
      resolveDaemonStart = r;
    });
    const fakeDaemon = {
      start: vi.fn(() => daemonStartPromise),
      setNoToken: vi.fn(),
    } as unknown as DaemonHost;
    const fakeLocalServer = {
      embedded: {
        url: () => "http://127.0.0.1:8770",
        isAvailable: () => false,
      },
    } as unknown as LocalServer;

    const createWindow = vi.fn();
    const onDaemonReady = vi.fn();
    let cfg: CollectorConfig = { serverUrl: "https://mem.ihasy.com", token: "tok-1" } as CollectorConfig;

    // Must resolve immediately even though daemon.start() is still hung for seconds
    const settled = await Promise.race([
      runDesktopStartupMode({
        hidden: false,
        managedServerUrl: undefined,
        hasSavedServerConfig: true,
        envServerUrl: undefined,
        localServer: fakeLocalServer,
        daemon: fakeDaemon,
        getConfig: () => cfg,
        setConfig: (next) => {
          cfg = next;
        },
        saveConfig: async () => {},
        createWindow,
        bootEmbeddedAndLoad: async () => {},
        onDaemonReady,
      }).then(() => "resolved"),
      new Promise<string>((r) => setTimeout(() => r("timed-out"), 150)),
    ]);

    expect(settled).toBe("resolved");
    expect(createWindow).toHaveBeenCalledWith(true);
    expect(fakeDaemon.start).toHaveBeenCalledWith("https://mem.ihasy.com");
    expect(onDaemonReady).not.toHaveBeenCalled();

    // Once daemon.start() finishes later, onDaemonReady fires
    resolveDaemonStart();
    await new Promise((r) => setTimeout(r, 10));
    expect(onDaemonReady).toHaveBeenCalledTimes(1);
  });
});
