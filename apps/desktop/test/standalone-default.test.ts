import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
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
  });

  it("detaches the old page before mutating serverUrl/clearing storage on switch so stale 401s cannot loop openExternal", () => {
    const mainTs = fs.readFileSync(path.resolve(__dirname, "../src/main.ts"), "utf8");
    const doSwitchStart = mainTs.indexOf("async function doSwitchServer(");
    const setupIpcStart = mainTs.indexOf("function setupIpc()", doSwitchStart);
    const doSwitchBody = mainTs.slice(doSwitchStart, setupIpcStart > doSwitchStart ? setupIpcStart : doSwitchStart + 3000);
    const detachIdx = doSwitchBody.indexOf("await detachWindowForSwitch(");
    const mutateIdx = doSwitchBody.indexOf("config.serverUrl = targetUrl;");
    const clearIdx = doSwitchBody.indexOf("clearStorageData(");
    expect(detachIdx).toBeGreaterThan(-1);
    expect(mutateIdx).toBeGreaterThan(detachIdx);
    expect(clearIdx).toBeGreaterThan(mutateIdx);
    expect(doSwitchBody).toContain("runWithTimeout(");

    const recoveryStart = mainTs.indexOf("async function switchToStandaloneFromRecovery(");
    const bootStart = mainTs.indexOf("async function bootEmbeddedAndLoad(", recoveryStart);
    const recoveryBody = mainTs.slice(recoveryStart, bootStart > recoveryStart ? bootStart : recoveryStart + 2400);
    const recDetachIdx = recoveryBody.indexOf("await detachWindowForSwitch(");
    const recMutateIdx = recoveryBody.indexOf("config = { ...config, serverUrl: embeddedUrl");
    const recClearIdx = recoveryBody.indexOf("clearStorageData(");
    expect(recDetachIdx).toBeGreaterThan(-1);
    expect(recMutateIdx).toBeGreaterThan(recDetachIdx);
    expect(recClearIdx).toBeGreaterThan(recMutateIdx);

    const bootingHtml = fs.readFileSync(path.resolve(__dirname, "../static/booting.html"), "utf8");
    expect(bootingHtml).toContain('bootMode === "switch"');
  });
});
