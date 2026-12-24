import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { fetchWithTimeout } from "../src/lib/api";
import {
  FOREGROUND_TOKEN_REFRESH_INTERVAL_MS,
  isStandaloneServerUrl,
  MAX_FILE_SNAPSHOT_BYTES,
  MAX_SECURE_SNAPSHOT_BYTES,
  pickOptimisticStandaloneRoute,
  REFRESH_TOKEN_KEY,
  refreshStoredToken,
  resolvePostSignOutServer,
  ROUTE_UPGRADE_POLL_INTERVAL_MS,
  runColdStartBackgroundTasks,
  runForegroundResumePipeline,
  serializeBoundedSnapshot,
  serializeSnapshotPayload,
  shouldRefreshTokenOnResume,
  snapshotFileName,
  startForegroundOnlyInterval,
} from "../src/lib/session-helpers";
import type { StandaloneProfile } from "../src/lib/standalone-route";

describe("mobile session helpers (timeout, refresh, bounded SecureStore snapshots)", () => {
  it("fetchWithTimeout aborts hanging requests using AbortController", async () => {
    let sawAborted = false;
    await expect(
      fetchWithTimeout(
        "https://mem.ihasy.com/api/auth/refresh",
        { method: "POST" },
        35,
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              sawAborted = true;
              reject(new Error("aborted"));
            });
          }),
      ),
    ).rejects.toThrow("aborted");
    expect(sawAborted).toBe(true);
  });

  it("refreshStoredToken refreshes on 200, clears on 401, and keeps token on 500 or cold-start timeout", async () => {
    const refreshed = await refreshStoredToken("https://mem.ihasy.com/", "old-tok", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ access_token: "fresh-tok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(refreshed).toEqual({ kind: "refreshed", token: "fresh-tok" });

    const unauthorized = await refreshStoredToken("https://mem.ihasy.com", "expired-tok", {
      fetchImpl: async () => new Response(JSON.stringify({ detail: "expired" }), { status: 401 }),
    });
    expect(unauthorized).toEqual({ kind: "unauthorized" });

    const serverErr = await refreshStoredToken("https://mem.ihasy.com", "good-tok", {
      fetchImpl: async () => new Response("bad gateway", { status: 502 }),
    });
    expect(serverErr).toEqual({ kind: "keep-existing", token: "good-tok" });

    // Poor network / hanging server must resolve quickly via timeout rather than blocking splash/blank screen forever
    const t0 = Date.now();
    const timedOut = await refreshStoredToken("https://mem.ihasy.com", "offline-tok", {
      timeoutMs: 40,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
        }),
    });
    expect(timedOut).toEqual({ kind: "keep-existing", token: "offline-tok" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("serializeBoundedSnapshot enforces SecureStore <2KB byte ceiling on large conversation lists and objects", () => {
    const hugeList = Array.from({ length: 30 }, (_, i) => ({
      id: `conv-${i}-${"x".repeat(120)}`,
      title: `超长中文会话标题测试-${i}-${"测试内容".repeat(80)}`,
      time: "2026-12-09 10:00",
      extraBlob: "y".repeat(5000),
    }));
    const serialized = serializeBoundedSnapshot(hugeList);
    expect(serialized).not.toBeNull();
    expect(new TextEncoder().encode(serialized!).length).toBeLessThanOrEqual(MAX_SECURE_SNAPSHOT_BYTES);

    const parsed = JSON.parse(serialized!) as Array<{ id: string; title: string; extraBlob?: string }>;
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThanOrEqual(5);
    expect(parsed[0]!.extraBlob).toBeUndefined();
    expect(parsed[0]!.title.length).toBeLessThanOrEqual(60);

    // Oversized arbitrary object is rejected instead of blowing up SecureStore
    expect(serializeBoundedSnapshot({ huge: "a".repeat(3000) })).toBeNull();
  });

  it("shouldRefreshTokenOnResume throttles rapid foreground switches and triggers refresh after 30 minutes", () => {
    const base = 1_700_000_000_000;
    expect(shouldRefreshTokenOnResume(0, base)).toBe(true);
    expect(shouldRefreshTokenOnResume(base, base + 5 * 60_000)).toBe(false);
    expect(shouldRefreshTokenOnResume(base, base + FOREGROUND_TOKEN_REFRESH_INTERVAL_MS - 1)).toBe(false);
    expect(shouldRefreshTokenOnResume(base, base + FOREGROUND_TOKEN_REFRESH_INTERVAL_MS)).toBe(true);
    expect(shouldRefreshTokenOnResume(base, base + 24 * 60 * 60_000)).toBe(true);
  });

  it("pickOptimisticStandaloneRoute picks zero-network initial route honoring saved server URL", () => {
    const profile: StandaloneProfile = {
      deviceName: "Mac Studio",
      lanUrl: "http://192.168.1.50:8770",
      tsUrl: "https://mac.tail.ts.net",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/abc",
      uiOrigin: "https://mem.ihasy.com",
    };

    expect(pickOptimisticStandaloneRoute(profile, "http://192.168.1.50:8770/").mode).toBe("lan");
    expect(pickOptimisticStandaloneRoute(profile, "https://mac.tail.ts.net").mode).toBe("tailscale");
    expect(pickOptimisticStandaloneRoute(profile, "https://mem.ihasy.com")).toEqual({
      mode: "relay",
      webOrigin: "https://mem.ihasy.com",
      apiBase: "https://mem.ihasy.com/api/relay/t/abc",
      customApiBase: "https://mem.ihasy.com/api/relay/t/abc",
    });
    expect(pickOptimisticStandaloneRoute(profile, null).mode).toBe("relay");
    expect(
      pickOptimisticStandaloneRoute({ deviceName: "PC", lanUrl: "http://10.0.0.2:8770", uiOrigin: "https://mem.ihasy.com" }, null).mode,
    ).toBe("lan");
  });

  it("runColdStartBackgroundTasks runs route probing and token refresh concurrently and retries refresh on newly resolved route", async () => {
    const profile: StandaloneProfile = {
      deviceName: "Mac",
      lanUrl: "http://192.168.1.50:8770",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/abc",
      uiOrigin: "https://mem.ihasy.com",
    };

    // 1) Concurrent execution: two 40ms tasks overlap instead of running sequentially (80ms+)
    const events: string[] = [];
    const t0 = Date.now();
    await runColdStartBackgroundTasks({
      initialApiBase: "https://mem.ihasy.com/api/relay/t/abc",
      storedToken: "old-jwt",
      standaloneProfile: profile,
      isCancelled: () => false,
      isTokenStillCurrent: (tok) => tok === "old-jwt",
      resolveRoute: async () => {
        events.push("route:start");
        await new Promise((r) => setTimeout(r, 40));
        events.push("route:end");
        return { mode: "lan", webOrigin: "http://192.168.1.50:8770", apiBase: "http://192.168.1.50:8770", customApiBase: null };
      },
      refreshToken: async () => {
        events.push("refresh:start");
        await new Promise((r) => setTimeout(r, 40));
        events.push("refresh:end");
        return { kind: "refreshed", token: "fresh-jwt" };
      },
      onRouteResolved: (r) => {
        events.push(`route:applied:${r.mode}`);
      },
      onTokenRefreshed: (_api, tok) => {
        events.push(`token:refreshed:${tok}`);
      },
      onTokenKept: () => {
        events.push("token:kept");
      },
      onUnauthorized: () => {
        events.push("token:401");
      },
    });
    expect(events.slice(0, 2)).toEqual(["route:start", "refresh:start"]);
    expect(events).toContain("route:applied:lan");
    expect(events).toContain("token:refreshed:fresh-jwt");
    expect(Date.now() - t0).toBeLessThan(120);

    // 2) Initial optimistic LAN endpoint unreachable -> keep-existing -> retries on resolved relay and succeeds
    const onRefreshed = vi.fn();
    const onUnauthorized = vi.fn();
    const refreshMock = vi
      .fn<
        (
          apiBase: string,
          token: string,
        ) => Promise<{ kind: "refreshed"; token: string } | { kind: "unauthorized" } | { kind: "keep-existing"; token: string }>
      >()
      .mockResolvedValueOnce({ kind: "keep-existing", token: "old-jwt" })
      .mockResolvedValueOnce({ kind: "refreshed", token: "relay-fresh-jwt" });

    await runColdStartBackgroundTasks({
      initialApiBase: "http://192.168.1.50:8770",
      storedToken: "old-jwt",
      standaloneProfile: profile,
      isCancelled: () => false,
      isTokenStillCurrent: (tok) => tok === "old-jwt",
      resolveRoute: async () => ({
        mode: "relay",
        webOrigin: "https://mem.ihasy.com",
        apiBase: "https://mem.ihasy.com/api/relay/t/abc",
        customApiBase: "https://mem.ihasy.com/api/relay/t/abc",
      }),
      refreshToken: refreshMock,
      onRouteResolved: () => {},
      onTokenRefreshed: onRefreshed,
      onTokenKept: () => {},
      onUnauthorized,
    });
    expect(refreshMock).toHaveBeenCalledTimes(2);
    expect(refreshMock).toHaveBeenNthCalledWith(2, "https://mem.ihasy.com/api/relay/t/abc", "old-jwt");
    expect(onRefreshed).toHaveBeenCalledWith("https://mem.ihasy.com/api/relay/t/abc", "relay-fresh-jwt");
    expect(onUnauthorized).not.toHaveBeenCalled();

    // 3) 401 unauthorized triggers onUnauthorized
    const onUnauth2 = vi.fn();
    await runColdStartBackgroundTasks({
      initialApiBase: "https://mem.ihasy.com",
      storedToken: "expired-jwt",
      standaloneProfile: null,
      isCancelled: () => false,
      isTokenStillCurrent: () => true,
      resolveRoute: async () => ({ mode: "relay", webOrigin: "", apiBase: "", customApiBase: null }),
      refreshToken: async () => ({ kind: "unauthorized" }),
      onRouteResolved: () => {},
      onTokenRefreshed: () => {},
      onTokenKept: () => {},
      onUnauthorized: onUnauth2,
    });
    expect(onUnauth2).toHaveBeenCalledTimes(1);
  });

  it("snapshotFileName sanitizes paths and serializeSnapshotPayload stores >2KB offline snapshots for local files", () => {
    expect(snapshotFileName("memento.snapshot.conversations")).toBe("memento.snapshot.conversations.json");
    expect(snapshotFileName("../../../etc/passwd")).toBe("etc_passwd.json");
    expect(snapshotFileName("")).toBe("snapshot.json");

    const mediumList = Array.from({ length: 25 }, (_, i) => ({
      id: `conv-${i}`,
      title: `项目进度与架构重构详细会话记录第 ${i + 1} 轮讨论`,
      time: "2026-12-18 09:00",
    }));
    const payload = serializeSnapshotPayload(mediumList);
    expect(payload).not.toBeNull();
    const bytes = new TextEncoder().encode(payload!).length;
    expect(bytes).toBeGreaterThan(MAX_SECURE_SNAPSHOT_BYTES);
    expect(bytes).toBeLessThanOrEqual(MAX_FILE_SNAPSHOT_BYTES);
    expect((JSON.parse(payload!) as unknown[]).length).toBe(25);
  });

  it("runForegroundResumePipeline reprobes route before refreshing token so Wi-Fi to 4G never blocks on dead LAN", async () => {
    const order: string[] = [];
    const relayUrl = "https://mem.ihasy.com/api/relay/t/t_abcdefghijklmnopqrstuv";
    let currentApi = "http://192.168.1.50:8770";

    const refreshToken = vi.fn(async (targetApi: string) => {
      order.push(`refresh:${targetApi}`);
      return "fresh-4g-jwt";
    });
    const syncNative = vi.fn(async (targetApi: string, tok: string) => {
      order.push(`sync:${targetApi}:${tok}`);
    });
    const onComplete = vi.fn((event: { apiBase: string; token: string | null }) => {
      order.push(`wake:${event.apiBase}:${event.token}`);
    });

    const result = await runForegroundResumePipeline({
      hasStandaloneProfile: true,
      getCurrentApiBase: () => currentApi,
      reprobeRoute: async () => {
        order.push("reprobe");
        currentApi = relayUrl;
        return {
          mode: "relay",
          webOrigin: "https://mem.ihasy.com",
          apiBase: relayUrl,
          customApiBase: relayUrl,
        };
      },
      refreshToken,
      syncNativeCredentials: syncNative,
      onComplete,
    });

    // Strictly ordered: reprobe -> refresh against freshly resolved relay (never dead LAN) -> sync Keychain -> wake WebShell
    expect(order).toEqual([
      "reprobe",
      `refresh:${relayUrl}`,
      `sync:${relayUrl}:fresh-4g-jwt`,
      `wake:${relayUrl}:fresh-4g-jwt`,
    ]);
    expect(refreshToken).not.toHaveBeenCalledWith("http://192.168.1.50:8770");
    expect(result.apiBase).toBe(relayUrl);
    expect(result.token).toBe("fresh-4g-jwt");

    // Non-standalone mode skips reprobeRoute and refreshes against active cloud apiBase; 401 (null token) skips native sync
    const reprobeSpy = vi.fn();
    const syncSpy = vi.fn();
    const completeSpy = vi.fn();
    const cloudResult = await runForegroundResumePipeline({
      hasStandaloneProfile: false,
      getCurrentApiBase: () => "https://mem.ihasy.com/",
      reprobeRoute: reprobeSpy,
      refreshToken: async () => null,
      syncNativeCredentials: syncSpy,
      onComplete: completeSpy,
    });
    expect(reprobeSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
    expect(cloudResult).toEqual({ apiBase: "https://mem.ihasy.com", token: null, route: null });
    expect(completeSpy).toHaveBeenCalledWith(cloudResult);
  });

  it("pauses route-upgrade interval completely in background and restarts cleanly on foreground resume", () => {
    vi.useFakeTimers();
    try {
      let active = true;
      const fgListeners = new Set<() => void>();
      const bgListeners = new Set<() => void>();
      const onTick = vi.fn();
      const setIntSpy = vi.fn((fn: () => void, ms?: number) => setInterval(fn, ms));
      const clearIntSpy = vi.fn((id: ReturnType<typeof setInterval>) => clearInterval(id));

      const dispose = startForegroundOnlyInterval({
        intervalMs: ROUTE_UPGRADE_POLL_INTERVAL_MS,
        isActive: () => active,
        onTick,
        subscribeForeground: (cb) => {
          fgListeners.add(cb);
          return () => fgListeners.delete(cb);
        },
        subscribeBackground: (cb) => {
          bgListeners.add(cb);
          return () => bgListeners.delete(cb);
        },
        setIntervalFn: setIntSpy as unknown as typeof setInterval,
        clearIntervalFn: clearIntSpy as unknown as typeof clearInterval,
      });

      expect(setIntSpy).toHaveBeenCalledTimes(1);
      expect(clearIntSpy).toHaveBeenCalledTimes(0);

      // Fires while foregrounded
      vi.advanceTimersByTime(ROUTE_UPGRADE_POLL_INTERVAL_MS * 2);
      expect(onTick).toHaveBeenCalledTimes(2);

      // Transition to background immediately clears the interval -> zero background JS wakeups
      active = false;
      for (const cb of bgListeners) cb();
      expect(clearIntSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(ROUTE_UPGRADE_POLL_INTERVAL_MS * 10);
      expect(onTick).toHaveBeenCalledTimes(2);

      // Returning to foreground restarts the interval (duplicate foreground callbacks never double-schedule)
      active = true;
      for (const cb of fgListeners) cb();
      for (const cb of fgListeners) cb();
      expect(setIntSpy).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(ROUTE_UPGRADE_POLL_INTERVAL_MS);
      expect(onTick).toHaveBeenCalledTimes(3);

      // Cleanup clears timer and removes both subscriptions
      dispose();
      expect(clearIntSpy).toHaveBeenCalledTimes(2);
      expect(fgListeners.size).toBe(0);
      expect(bgListeners.size).toBe(0);

      // Verify session.tsx wires route upgrade polling through startForegroundOnlyInterval (no raw setInterval)
      const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");
      expect(sessionSrc).toContain("startForegroundOnlyInterval(");
      expect(sessionSrc).not.toContain("setInterval(");
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets standalone LAN/Tailscale/Relay server back to DEFAULT_SERVER on full signOut while preserving 401 pairing and regular self-hosted servers", () => {
    const defaultServer = "https://mem.ihasy.com";
    const profile: StandaloneProfile = {
      deviceName: "MacBook Pro",
      lanUrl: "http://192.168.1.50:8770",
      tsUrl: "https://mac.tail1234.ts.net",
      relayApiUrl: "https://mem.ihasy.com/api/relay/t/t_abc",
      uiOrigin: defaultServer,
    };

    // Standalone URL detection
    expect(isStandaloneServerUrl("http://192.168.1.50:8770")).toBe(true);
    expect(isStandaloneServerUrl("http://10.0.0.8:8770")).toBe(true);
    expect(isStandaloneServerUrl("http://172.20.10.2:8770")).toBe(true);
    expect(isStandaloneServerUrl("http://100.88.1.2:8770")).toBe(true);
    expect(isStandaloneServerUrl("http://127.0.0.1:8770")).toBe(true);
    expect(isStandaloneServerUrl("http://localhost:8770")).toBe(true);
    expect(isStandaloneServerUrl("http://mac.local:8770")).toBe(true);
    expect(isStandaloneServerUrl("https://mac.tail1234.ts.net")).toBe(true);
    expect(isStandaloneServerUrl("https://mem.ihasy.com/api/relay/t/t_abc")).toBe(true);
    expect(isStandaloneServerUrl("https://mem.ihasy.com")).toBe(false);
    expect(isStandaloneServerUrl("https://memento.corp.example")).toBe(false);

    // 1) Full sign-out from standalone LAN resets server + SecureStore SERVER_KEY back to DEFAULT_SERVER
    expect(
      resolvePostSignOutServer({
        preserveStandaloneProfile: false,
        currentServer: "http://192.168.1.50:8770",
        routeMode: "lan",
        standaloneProfile: profile,
        defaultServer,
      }),
    ).toEqual({ nextServer: defaultServer, shouldResetStoredServer: true });

    // 2) Full sign-out when standaloneProfile was already cleared but server is still a LAN IP also resets to DEFAULT_SERVER
    expect(
      resolvePostSignOutServer({
        preserveStandaloneProfile: false,
        currentServer: "http://192.168.1.50:8770",
        routeMode: "cloud",
        standaloneProfile: null,
        defaultServer,
      }),
    ).toEqual({ nextServer: defaultServer, shouldResetStoredServer: true });

    // 3) 401 expiry (preserveStandaloneProfile: true) keeps standalone server untouched
    expect(
      resolvePostSignOutServer({
        preserveStandaloneProfile: true,
        currentServer: "http://192.168.1.50:8770",
        routeMode: "lan",
        standaloneProfile: profile,
        defaultServer,
      }),
    ).toEqual({ nextServer: "http://192.168.1.50:8770", shouldResetStoredServer: false });

    // 4) Full sign-out from a normal self-hosted HTTPS server preserves that server URL
    expect(
      resolvePostSignOutServer({
        preserveStandaloneProfile: false,
        currentServer: "https://memento.corp.example/",
        routeMode: "cloud",
        standaloneProfile: null,
        defaultServer,
      }),
    ).toEqual({ nextServer: "https://memento.corp.example", shouldResetStoredServer: false });

    // Verify session.tsx calls resolvePostSignOutServer and resets SERVER_KEY when needed
    const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");
    expect(sessionSrc).toContain("resolvePostSignOutServer(");
    expect(sessionSrc).toContain("SecureStore.setItemAsync(SERVER_KEY, nextServer)");
    expect(sessionSrc).toContain("setServer(nextServer)");
  });

  it("persists and rotates refresh_token via JSON /api/auth/refresh body with legacy bearer fallback, and cleans up on signOut", async () => {
    expect(REFRESH_TOKEN_KEY).toBe("memento.refresh_token");

    // 1) When refreshToken is present, refreshStoredToken sends JSON { refresh_token } body and returns rotated refreshToken
    let capturedInit: RequestInit | undefined;
    const rotated = await refreshStoredToken("https://mem.ihasy.com/", "expired-access-jwt", {
      refreshToken: "rt-old-1",
      fetchImpl: async (_url, init) => {
        capturedInit = init;
        return new Response(
          JSON.stringify({ access_token: "fresh-access-jwt", refresh_token: "rt-rotated-2" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(rotated).toEqual({
      kind: "refreshed",
      token: "fresh-access-jwt",
      refreshToken: "rt-rotated-2",
    });
    expect(capturedInit?.method).toBe("POST");
    expect((capturedInit?.headers as Record<string, string>)?.["Content-Type"]).toBe("application/json");
    expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe("Bearer expired-access-jwt");
    expect(JSON.parse(String(capturedInit?.body))).toEqual({ refresh_token: "rt-old-1" });

    // 2) Legacy bearer-only fallback when refreshToken is absent omits JSON body yet captures newly issued refresh_token
    let legacyInit: RequestInit | undefined;
    const legacy = await refreshStoredToken("https://mem.ihasy.com", "active-access-jwt", {
      fetchImpl: async (_url, init) => {
        legacyInit = init;
        return new Response(
          JSON.stringify({ access_token: "new-access-jwt", refresh_token: "rt-bootstrapped-1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(legacy).toEqual({
      kind: "refreshed",
      token: "new-access-jwt",
      refreshToken: "rt-bootstrapped-1",
    });
    expect(legacyInit?.body).toBeUndefined();
    expect((legacyInit?.headers as Record<string, string>)?.Authorization).toBe("Bearer active-access-jwt");

    // 3) runColdStartBackgroundTasks forwards rotated refreshToken to onTokenRefreshed
    const onRefreshed = vi.fn();
    await runColdStartBackgroundTasks({
      initialApiBase: "https://mem.ihasy.com",
      storedToken: "old-jwt",
      standaloneProfile: null,
      isCancelled: () => false,
      isTokenStillCurrent: () => true,
      resolveRoute: async () => ({ mode: "relay", webOrigin: "", apiBase: "", customApiBase: null }),
      refreshToken: async () => ({ kind: "refreshed", token: "fresh-jwt", refreshToken: "rt-next" }),
      onRouteResolved: () => {},
      onTokenRefreshed: onRefreshed,
      onTokenKept: () => {},
      onUnauthorized: () => {},
    });
    expect(onRefreshed).toHaveBeenCalledWith("https://mem.ihasy.com", "fresh-jwt", "rt-next");

    // 4) session.tsx wires REFRESH_TOKEN_KEY persistence, rotation, signOut cleanup, and push token rotation/retry
    const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");
    expect(sessionSrc).toContain("SecureStore.getItemAsync(REFRESH_TOKEN_KEY)");
    expect(sessionSrc).toContain("SecureStore.setItemAsync(REFRESH_TOKEN_KEY");
    expect(sessionSrc).toContain("SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY)");
    expect(sessionSrc).toContain("Notifications.addPushTokenListener");
    expect(sessionSrc).toContain("pushTokenSyncRef.current.retryIfNeeded");
  });
});
