import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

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
                } catch {
                  /* already closed */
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

  it("enforces main.ts multi-server origin-scoped clearing, quit skip-when-inactive, focus rebinding, watchdog cleanup, and to-local migration auto-start", () => {
    const mainTs = readFileSync(join(__dirname, "../src/main.ts"), "utf8");

    // 1) Never do an unscoped global clearStorageData across all origins
    const clearMatches = [...mainTs.matchAll(/clearStorageData\(\{([^}]+)\}\)/g)];
    expect(clearMatches.length).toBeGreaterThanOrEqual(2);
    for (const m of clearMatches) {
      expect(m[1]).toContain("origin:");
    }

    // 2) Quit handler and shutdown only stop embedded server when actually started/active in this session
    expect(mainTs).toContain("const needEmbeddedStop = localServer.embedded.isActive();");
    expect(mainTs).toContain("if (localServer.embedded.isActive())");
    expect(mainTs).not.toContain("const needEmbeddedStop = localServer.embedded.isAvailable();");

    // 3) Watchdog timer is saved and cleared during will-quit
    expect(mainTs).toContain("daemonWatchdogTimer = setInterval(");
    expect(mainTs).toContain("clearInterval(daemonWatchdogTimer)");

    // 4) Window focus listener is bound inside createWindow for every window instance
    const createWinStart = mainTs.indexOf("function createWindow(");
    const createWinEnd = mainTs.indexOf("async function navigateApp(", createWinStart);
    const createWinBody = mainTs.slice(createWinStart, createWinEnd);
    expect(createWinBody).toContain('win.on("focus"');
    expect(createWinBody).toContain("notificationController.onWindowFocus()");

    // 5) Server switches restart the notification controller and persist/restore server profiles
    const doSwitchStart = mainTs.indexOf("async function doSwitchServer(");
    const setupIpcStart = mainTs.indexOf("function setupIpc()", doSwitchStart);
    const doSwitchBody = mainTs.slice(doSwitchStart, setupIpcStart);
    expect(doSwitchBody).toContain("serverProfiles.save(");
    expect(doSwitchBody).toContain("serverProfiles.get(targetUrl)");
    expect(doSwitchBody).toContain("notificationController.restart()");

    // 6) to-local migration auto-starts local server and uses /api/auth/token-exchange + local collector token
    const migrateStart = mainTs.indexOf('handle("local-server:migrate"');
    const migrateEnd = mainTs.indexOf('handle("shell:open-external"', migrateStart);
    const migrateBody = mainTs.slice(migrateStart, migrateEnd);
    expect(migrateBody).toContain('direction === "to-local" && !(await localServer.healthy(localBase))');
    expect(migrateBody).toContain("await localServer.start(progress)");
    expect(migrateBody).toContain("/api/auth/token-exchange");
    expect(migrateBody).toContain("localServer.collectorToken()");
  });
});
