import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { CollectorConfig } from "@memento/daemon";

vi.mock("electron", () => ({
  shell: { openExternal: vi.fn() },
}));

import type { DaemonHost } from "../src/daemon-host";
import { performServerSwitch, performStandaloneRecoverySwitch } from "../src/desktop-navigation";
import {
  describeServerConfigSource,
  hasConfiguredServer,
  isBundledStaticPage,
  isSameLocalOrigin,
  resolveDefaultDesktopRoute,
  resolveStartupMode,
} from "../src/helpers";

describe("desktop standalone-by-default startup", () => {
  const EMBEDDED = "http://127.0.0.1:8770";

  it("starts fresh new-user installs in zero-Docker standalone mode by default", () => {
    expect(
      resolveStartupMode({
        embeddedAvailable: true,
        hasSavedServerConfig: false,
        configServerUrl: "https://mem.ihasy.com",
        embeddedUrl: EMBEDDED,
      }),
    ).toBe("embedded-fresh");
  });

  it("stays in standalone mode when config points to local embedded server (127.0.0.1 or localhost)", () => {
    expect(
      resolveStartupMode({
        embeddedAvailable: true,
        hasSavedServerConfig: true,
        configServerUrl: "http://localhost:8770",
        embeddedUrl: EMBEDDED,
      }),
    ).toBe("embedded-existing");
    expect(isSameLocalOrigin("http://localhost:8770", "http://127.0.0.1:8770")).toBe(true);
    expect(isSameLocalOrigin("https://mem.ihasy.com", "http://127.0.0.1:8770")).toBe(false);
  });

  it("uses server mode only when user explicitly switched to a remote server, managed IT policy, or env override", () => {
    expect(
      resolveStartupMode({
        embeddedAvailable: true,
        hasSavedServerConfig: true,
        configServerUrl: "https://mem.ihasy.com",
        embeddedUrl: EMBEDDED,
      }),
    ).toBe("server");

    expect(
      resolveStartupMode({
        embeddedAvailable: true,
        managedServerUrl: "https://corp.example.com",
        hasSavedServerConfig: false,
        embeddedUrl: EMBEDDED,
      }),
    ).toBe("server");

    expect(
      resolveStartupMode({
        embeddedAvailable: true,
        envServerUrl: "https://custom.example.com",
        hasSavedServerConfig: false,
        embeddedUrl: EMBEDDED,
      }),
    ).toBe("server");
  });

  it("treats empty or broken config files as fresh installs rather than server mode", () => {
    expect(hasConfiguredServer(undefined)).toBe(false);
    expect(hasConfiguredServer("")).toBe(false);
    expect(hasConfiguredServer("{}")).toBe(false);
    expect(hasConfiguredServer('{"glass_enabled":true}')).toBe(false);
    expect(hasConfiguredServer('{"server_url":"https://mem.ihasy.com"}')).toBe(true);
    expect(hasConfiguredServer('{"token":"tok_123"}')).toBe(true);
    expect(hasConfiguredServer('url = "https://mem.ihasy.com"\n')).toBe(true);
  });

  it("routes unauthenticated desktop launches to /auth/login (never the marketing landing page)", () => {
    expect(resolveDefaultDesktopRoute({ hasToken: false })).toBe("/auth/login");
    expect(resolveDefaultDesktopRoute({ hasToken: false, lastRoute: "/ask" })).toBe("/auth/login");
    expect(resolveDefaultDesktopRoute({ hasToken: true })).toBe("/ask");
    expect(resolveDefaultDesktopRoute({ hasToken: true, lastRoute: "/" })).toBe("/ask");
    expect(resolveDefaultDesktopRoute({ hasToken: true, lastRoute: "/memory" })).toBe("/memory");
    expect(resolveDefaultDesktopRoute({ hasToken: false, target: "/auth/register" })).toBe("/auth/register");
  });

  it("restricts offline/boot recovery IPCs strictly to bundled static HTML pages", () => {
    const staticDir = path.resolve(__dirname, "../static");
    const offlineUrl = `${pathToFileURL(path.join(staticDir, "offline.html")).href}?server=http%3A%2F%2F192.168.1.239%3A8001`;
    const bootingUrl = pathToFileURL(path.join(staticDir, "booting.html")).href;
    const outsideUrl = pathToFileURL(path.resolve(staticDir, "../package.json")).href;

    expect(isBundledStaticPage(offlineUrl, staticDir)).toBe(true);
    expect(isBundledStaticPage(bootingUrl, staticDir)).toBe(true);
    expect(isBundledStaticPage(outsideUrl, staticDir)).toBe(false);
    expect(isBundledStaticPage("https://mem.ihasy.com/ask", staticDir)).toBe(false);
    expect(isBundledStaticPage("http://192.168.1.239:8001/ask", staticDir)).toBe(false);
    expect(isBundledStaticPage(undefined, staticDir)).toBe(false);
  });

  it("explains where an unreachable server URL came from and exposes standalone/server recovery on offline.html", () => {
    expect(describeServerConfigSource({ managedServerUrl: "https://corp.example.com" })).toContain("managed.json");
    expect(describeServerConfigSource({ envServerUrl: "http://192.168.1.239:8001" })).toContain("MEMENTO_SERVER_URL");
    expect(describeServerConfigSource({ isLocalStandalone: true })).toContain("单机服务");
    expect(describeServerConfigSource({ savedConfigFile: "collector.json" })).toContain("~/.memento/collector.json");
    expect(describeServerConfigSource({})).toBe("");

    const offlineHtml = fs.readFileSync(path.resolve(__dirname, "../static/offline.html"), "utf8");
    expect(offlineHtml).toContain("offlineUseStandalone");
    expect(offlineHtml).toContain("offlineRetry");
    expect(offlineHtml).toContain("offlineSwitchServer");
    expect(offlineHtml).toContain("memento:open-server-switch");
    expect(offlineHtml).toContain("改用单机模式（本机运行）");
    expect(offlineHtml).toContain("切换服务器");

    const bootingHtml = fs.readFileSync(path.resolve(__dirname, "../static/booting.html"), "utf8");
    expect(bootingHtml).toContain('bootMode === "switch"');
  });

  it("detaches the old page before mutating serverUrl/clearing storage on switch so stale 401s cannot loop openExternal", async () => {
    // 1) Normal performServerSwitch execution order
    const switchEvents: string[] = [];
    const cfg: CollectorConfig = {
      serverUrl: "https://old.example.com",
      token: "old-tok",
      lastRoute: "/ask",
    } as CollectorConfig;
    const clearStorageCalls: Array<Record<string, unknown>> = [];
    const fakeWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      webContents: {
        session: {
          clearStorageData: vi.fn(async (opts: Record<string, unknown>) => {
            switchEvents.push("clearStorageData");
            clearStorageCalls.push(opts);
          }),
        },
      },
    } as unknown as Electron.BrowserWindow;
    const fakeDaemon = {
      mode: "stopped",
      log: vi.fn(),
      stopAll: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      setNoToken: vi.fn(),
    } as unknown as DaemonHost;

    await performServerSwitch({
      cleanUrl: "https://new.example.com",
      resetAuth: true,
      getConfig: () => cfg,
      saveConfig: async (next) => {
        switchEvents.push(`saveConfig:${next.serverUrl}`);
      },
      serverProfiles: {
        save: vi.fn(),
        get: vi.fn(() => null),
        delete: vi.fn(),
      },
      recordPreviousOrigins: () => switchEvents.push("recordPreviousOrigins"),
      embeddedUrl: () => EMBEDDED,
      detachWindowForSwitch: async () => {
        switchEvents.push("detachWindow");
      },
      ensureEmbeddedForSwitch: async (url) => url,
      restartNotifications: () => switchEvents.push("restartNotifications"),
      daemon: fakeDaemon,
      refreshTray: () => switchEvents.push("refreshTray"),
      getWindow: () => fakeWin,
      loadApp: async (target) => {
        switchEvents.push(`loadApp:${target ?? ""}`);
      },
    });

    const detachIdx = switchEvents.indexOf("detachWindow");
    const saveIdx = switchEvents.indexOf("saveConfig:https://new.example.com");
    const clearIdx = switchEvents.indexOf("clearStorageData");
    const loadIdx = switchEvents.indexOf("loadApp:/auth/login");
    expect(detachIdx).toBeGreaterThan(-1);
    expect(saveIdx).toBeGreaterThan(detachIdx);
    expect(clearIdx).toBeGreaterThan(saveIdx);
    expect(loadIdx).toBeGreaterThan(clearIdx);
    expect(clearStorageCalls).toEqual([{ origin: "https://new.example.com", storages: ["cookies", "localstorage"] }]);

    // 2) performStandaloneRecoverySwitch execution order
    const recEvents: string[] = [];
    let recCfg: CollectorConfig = { serverUrl: "https://dead.example.com", token: "dead-tok" } as CollectorConfig;
    let switchingFlag = false;
    const recClearWin = {
      isDestroyed: () => false,
      webContents: {
        session: {
          clearStorageData: vi.fn(async (opts: Record<string, unknown>) => {
            recEvents.push(`clearStorageData:${String(opts.origin)}`);
          }),
        },
      },
    } as unknown as Electron.BrowserWindow;

    const recRes = await performStandaloneRecoverySwitch({
      embeddedAvailable: true,
      embeddedUrl: () => EMBEDDED,
      getConfig: () => recCfg,
      setConfig: (next) => {
        recCfg = next;
      },
      saveConfig: async (next) => {
        recEvents.push(`saveConfig:${next.serverUrl}`);
      },
      serverProfiles: { save: vi.fn(), get: vi.fn(() => null) },
      recordPreviousOrigins: () => recEvents.push("recordPreviousOrigins"),
      detachWindowForSwitch: async () => {
        recEvents.push("detachWindow");
      },
      restartNotifications: () => recEvents.push("restartNotifications"),
      daemon: fakeDaemon,
      refreshTray: () => recEvents.push("refreshTray"),
      getWindow: () => recClearWin,
      bootEmbeddedAndLoad: async () => {
        recEvents.push("bootEmbeddedAndLoad");
      },
      setSwitchingServer: (active) => {
        switchingFlag = active;
      },
    });
    expect(recRes).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(switchingFlag).toBe(false);

    const recDetachIdx = recEvents.indexOf("detachWindow");
    const recSaveIdx = recEvents.indexOf(`saveConfig:${EMBEDDED}`);
    const recClearIdx = recEvents.indexOf(`clearStorageData:${EMBEDDED}`);
    expect(recDetachIdx).toBeGreaterThan(-1);
    expect(recSaveIdx).toBeGreaterThan(recDetachIdx);
    expect(recClearIdx).toBeGreaterThan(recSaveIdx);
  });
});
