import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { CollectorConfig } from "@memento/daemon";

vi.mock("electron", () => ({
  shell: { openExternal: vi.fn() },
}));

import {
  bindExplicitSignOutMonitor,
  ColdStartHandoffCoordinator,
  DebouncedRouteSaver,
  extractPersistableRouteFromUrl,
  handleDesktopPageNavigation,
  isAuthPageUrl,
  isJwtExpired,
  isLoginPageUrl,
  ROUTE_PERSIST_DEBOUNCE_MS,
  WebTokenCache,
} from "../src/desktop-auth";
import { loadAppUrlWithRetry, shutdownDesktopServices } from "../src/desktop-navigation";
import { loadDesktopPrefs, saveDesktopPrefs } from "../src/helpers";
import { ServerProfileStore } from "../src/server-profiles";
// @ts-expect-error Pure ESM helper script without a .d.ts file
import { shouldCopyEmbeddedPublicFile, shouldCopyNodeDatachannelFile } from "../scripts/packaging-filters.mjs";

const desktopRoot = join(__dirname, "..");

/** Build a synthetic 3-part JWT-like string for expiry tests without realistic secret prefixes. */
function makeDummyJwt(expEpochSeconds: number): string {
  const payload = Buffer.from(JSON.stringify({ sub: "test-user", exp: expEpochSeconds })).toString("base64url");
  return `dummy-hdr.${payload}.dummy-sig`;
}

describe("desktop packaging slimming & build hygiene", () => {
  it("electron-builder.yml configures electronLanguages [en, zh_CN], excludes all *.map and public/article files, and preserves productName Memento", () => {
    const yml = readFileSync(join(desktopRoot, "electron-builder.yml"), "utf8");
    expect(yml).toContain("productName: Memento");
    expect(yml).not.toMatch(/productName.*[Dd]esktop/);
    expect(yml).toMatch(/electronLanguages:\s*\n\s*-\s*en\s*\n\s*-\s*zh_CN/);
    expect(yml).toContain('"!**/*.map"');
    expect(yml).toContain('"!**/public/article/**"');
  });

  it("build.mjs enables compact output by default, keeps sourcemaps opt-in, and applies node-datachannel and embedded public filters", () => {
    const buildSrc = readFileSync(join(desktopRoot, "scripts/build.mjs"), "utf8");
    expect(buildSrc).toContain('process.env.MEMENTO_NO_MINIFY !== "1"');
    expect(buildSrc).toContain('process.env.MEMENTO_SOURCEMAPS === "1"');
    expect(buildSrc).toContain("shouldCopyNodeDatachannelFile");
    expect(buildSrc).toContain("shouldCopyEmbeddedPublicFile");
  });

  it("shouldCopyEmbeddedPublicFile skips public/article across POSIX and Windows paths while keeping runtime public assets", () => {
    const excludedPaths = [
      "public/article",
      "public/article/hero.png",
      "/repo/apps/web/public/article",
      "/repo/apps/web/public/article/hero.png",
      "/repo/apps/web/public/article/nested/memento_hero_cover.png",
      "/repo/apps/web/.next/standalone/apps/web/public/article/hero.png",
      "public\\article",
      "public\\article\\hero.png",
      "C:\\repo\\apps\\web\\public\\article",
      "C:\\repo\\apps\\web\\public\\article\\hero.png",
      "C:\\repo\\apps\\web\\.next\\standalone\\apps\\web\\public\\article\\hero.png",
    ];
    for (const assetPath of excludedPaths) {
      expect(shouldCopyEmbeddedPublicFile(assetPath), `must exclude ${assetPath}`).toBe(false);
    }

    const keptPaths = [
      "/repo/apps/web/public",
      "public/favicon.svg",
      "public/manifest.json",
      "public/sw.js",
      "public/apple-touch-icon.png",
      "/repo/apps/web/public/favicon.svg",
      "/repo/apps/web/public/manifest.json",
      "/repo/apps/web/public/sw.js",
      "/repo/apps/web/public/apple-touch-icon.png",
      "/repo/apps/web/public/landing/hero.png",
      "/repo/apps/web/public/article-icon.svg",
      "/repo/apps/web/public/articles/index.html",
      "/repo/apps/web/.next/server/app/article/page.js",
      "public\\favicon.svg",
      "public\\manifest.json",
      "public\\sw.js",
      "public\\apple-touch-icon.png",
      "C:\\repo\\apps\\web\\public\\favicon.svg",
      "C:\\repo\\apps\\web\\public\\manifest.json",
      "C:\\repo\\apps\\web\\public\\sw.js",
      "C:\\repo\\apps\\web\\public\\apple-touch-icon.png",
    ];
    for (const assetPath of keptPaths) {
      expect(shouldCopyEmbeddedPublicFile(assetPath), `must keep ${assetPath}`).toBe(true);
    }
  });

  it("shouldCopyNodeDatachannelFile keeps runtime binaries/JS/package.json and strips sources, tests, docs, maps, and TS files", () => {
    const rootPosix = "/repo/node_modules/node-datachannel";
    const keptPosix = [
      rootPosix,
      `${rootPosix}/package.json`,
      `${rootPosix}/LICENSE`,
      `${rootPosix}/dist`,
      `${rootPosix}/dist/cjs/lib/index.cjs`,
      `${rootPosix}/dist/cjs/lib/node-datachannel.cjs`,
      `${rootPosix}/dist/esm/lib/index.mjs`,
      `${rootPosix}/dist/esm/lib/node-datachannel.mjs`,
      `${rootPosix}/build/Release/node_datachannel.node`,
      `${rootPosix}/prebuilds/darwin-arm64/node_datachannel.node`,
      `${rootPosix}/lib/detect-libc.js`,
      `${rootPosix}/node_datachannel.node`,
    ];
    for (const p of keptPosix) {
      expect(shouldCopyNodeDatachannelFile(rootPosix, p), `must keep ${p}`).toBe(true);
    }

    const excludedPosix = [
      `${rootPosix}/src`,
      `${rootPosix}/src/cpp/main.cpp`,
      `${rootPosix}/src/lib/index.ts`,
      `${rootPosix}/CMakeLists.txt`,
      `${rootPosix}/jest.config.ts`,
      `${rootPosix}/rollup.config.mjs`,
      `${rootPosix}/tsconfig.json`,
      `${rootPosix}/test/unit.js`,
      `${rootPosix}/tests/basic.js`,
      `${rootPosix}/docs/guide.html`,
      `${rootPosix}/deps/libdatachannel/src/rtc.cpp`,
      `${rootPosix}/.github/workflows/ci.yml`,
      `${rootPosix}/.eslintrc.json`,
      `${rootPosix}/.clang-format`,
      `${rootPosix}/README.md`,
      `${rootPosix}/API.md`,
      `${rootPosix}/dist/types`,
      `${rootPosix}/dist/types/lib/index.d.ts`,
      `${rootPosix}/dist/cjs/lib/index.cjs.map`,
      `${rootPosix}/dist/esm/lib/index.mjs.map`,
      `${rootPosix}/build/Debug/node_datachannel.node`,
      `${rootPosix}/index.d.ts`,
    ];
    for (const p of excludedPosix) {
      expect(shouldCopyNodeDatachannelFile(rootPosix, p), `must exclude ${p}`).toBe(false);
    }

    // Windows backslash paths behave identically
    const rootWin = "C:\\repo\\node_modules\\node-datachannel";
    expect(shouldCopyNodeDatachannelFile(rootWin, `${rootWin}\\dist\\cjs\\lib\\index.cjs`)).toBe(true);
    expect(shouldCopyNodeDatachannelFile(rootWin, `${rootWin}\\prebuilds\\win32-x64\\node_datachannel.node`)).toBe(true);
    expect(shouldCopyNodeDatachannelFile(rootWin, `${rootWin}\\src\\cpp\\main.cpp`)).toBe(false);
    expect(shouldCopyNodeDatachannelFile(rootWin, `${rootWin}\\dist\\esm\\index.mjs.map`)).toBe(false);
    expect(shouldCopyNodeDatachannelFile(rootWin, `${rootWin}\\.github\\ci.yml`)).toBe(false);
  });
});

describe("desktop cold-start direct load, /auth/login one-time fallback, and explicit sign-out guard", () => {
  const tmpRoots: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-coldstart-"));
    tmpRoots.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
  });

  const ORIGIN = "https://mem.ihasy.com";
  const OTHER_ORIGIN = "http://127.0.0.1:8770";

  it("persists lastAuthOrigin in desktop-prefs.json with loopback normalization while preserving optional omission", () => {
    const dir = mkTmp();
    const prefsFile = join(dir, "desktop-prefs.json");
    saveDesktopPrefs(prefsFile, { themeSource: "dark", lastAuthOrigin: "http://localhost:8770/" });
    expect(loadDesktopPrefs(prefsFile)).toEqual({
      themeSource: "dark",
      lastAuthOrigin: "http://127.0.0.1:8770",
    });

    // Clearing lastAuthOrigin omits the key cleanly
    saveDesktopPrefs(prefsFile, { themeSource: "dark" });
    expect(loadDesktopPrefs(prefsFile)).toEqual({ themeSource: "dark" });
  });

  it("skips blocking token-exchange + /auth/handoff on cold start for an already-authenticated server, while running handoff on first login or server switch", async () => {
    const loadedUrls: string[] = [];
    const fakeWin = {
      isDestroyed: () => false,
      loadURL: vi.fn(async (url: string) => {
        loadedUrls.push(url);
      }),
      webContents: { getURL: () => loadedUrls.at(-1) ?? "", stop: vi.fn() },
    } as unknown as Electron.BrowserWindow;

    const handoffSpy = vi.fn(async (route: string) => `${ORIGIN}/auth/handoff#token=test-jwt-token&next=${encodeURIComponent(route)}`);

    // 1) First launch (no persisted lastAuthOrigin): runs normal handoff path
    const freshCoord = new ColdStartHandoffCoordinator(undefined);
    expect(freshCoord.canSkipHandoff(ORIGIN)).toBe(false);
    await loadAppUrlWithRetry({
      getWindow: () => fakeWin,
      lastRoute: "/memory",
      hasToken: true,
      serverOrigin: () => ORIGIN,
      handoffUrl: handoffSpy,
      skipHandoff: freshCoord.canSkipHandoff(ORIGIN),
      onDirectLoad: (route) => freshCoord.noteDirectLoad(ORIGIN, route),
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      loadOfflinePage: vi.fn(async () => {}),
    });
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(loadedUrls[0]).toBe(`${ORIGIN}/auth/handoff#token=test-jwt-token&next=%2Fmemory`);

    // 2) Normal cold start after previous authenticated launch on the SAME server: loads route directly, ZERO token-exchange
    handoffSpy.mockClear();
    loadedUrls.length = 0;
    const warmCoord = new ColdStartHandoffCoordinator(ORIGIN);
    expect(warmCoord.canSkipHandoff(ORIGIN)).toBe(true);
    await loadAppUrlWithRetry({
      getWindow: () => fakeWin,
      lastRoute: "/memory",
      hasToken: true,
      serverOrigin: () => ORIGIN,
      handoffUrl: handoffSpy,
      skipHandoff: warmCoord.canSkipHandoff(ORIGIN),
      onDirectLoad: (route) => warmCoord.noteDirectLoad(ORIGIN, route),
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      loadOfflinePage: vi.fn(async () => {}),
    });
    expect(handoffSpy).not.toHaveBeenCalled();
    expect(loadedUrls).toEqual([`${ORIGIN}/memory`]);

    // 3) Switching to a DIFFERENT server profile: lastAuthOrigin does not match, so normal handoff runs
    const otherHandoffSpy = vi.fn(async (route: string) => `${OTHER_ORIGIN}/auth/handoff#token=test-local-token&next=${encodeURIComponent(route)}`);
    loadedUrls.length = 0;
    expect(warmCoord.canSkipHandoff(OTHER_ORIGIN)).toBe(false);
    await loadAppUrlWithRetry({
      getWindow: () => fakeWin,
      lastRoute: "/inbox",
      hasToken: true,
      serverOrigin: () => OTHER_ORIGIN,
      handoffUrl: otherHandoffSpy,
      skipHandoff: warmCoord.canSkipHandoff(OTHER_ORIGIN),
      onDirectLoad: (route) => warmCoord.noteDirectLoad(OTHER_ORIGIN, route),
      isCurrentServerUrl: (u) => u.startsWith(OTHER_ORIGIN),
      loadOfflinePage: vi.fn(async () => {}),
    });
    expect(otherHandoffSpy).toHaveBeenCalledTimes(1);
    expect(loadedUrls[0]).toBe(`${OTHER_ORIGIN}/auth/handoff#token=test-local-token&next=%2Finbox`);

    // 4) Unauthenticated fresh install (hasToken: false): loads /auth/login directly without calling handoffUrl
    handoffSpy.mockClear();
    loadedUrls.length = 0;
    await loadAppUrlWithRetry({
      getWindow: () => fakeWin,
      hasToken: false,
      serverOrigin: () => ORIGIN,
      handoffUrl: handoffSpy,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      loadOfflinePage: vi.fn(async () => {}),
    });
    expect(handoffSpy).not.toHaveBeenCalled();
    expect(loadedUrls).toEqual([`${ORIGIN}/auth/login`]);
  });

  it("auto-recovers via one-time token-exchange when direct cold start lands on /auth/login, enforces single-attempt loop guard, and respects explicit sign-out", async () => {
    const coord = new ColdStartHandoffCoordinator(ORIGIN);
    coord.noteDirectLoad(ORIGIN, "/projects/p1");

    const handoffSpy = vi.fn(async (route: string) => `${ORIGIN}/auth/handoff#token=test-recovered-token&next=${encodeURIComponent(route)}`);
    const loadUrlSpy = vi.fn(async () => {});

    // 1) Expired session bounced to /auth/login -> recovers to the intended direct route ONCE
    const first = await coord.tryRecoverOnLoginPage({
      url: `${ORIGIN}/auth/login`,
      serverOrigin: ORIGIN,
      hasToken: true,
      lastRoute: "/ask",
      isSwitchingServer: false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      handoffUrl: handoffSpy,
      loadUrl: loadUrlSpy,
    });
    expect(first).toBe("recovered");
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(handoffSpy).toHaveBeenCalledWith("/projects/p1");
    expect(loadUrlSpy).toHaveBeenCalledWith(`${ORIGIN}/auth/handoff#token=test-recovered-token&next=%2Fprojects%2Fp1`);

    // 2) Loop guard: a second bounce to /auth/login on the same startup MUST NOT trigger another exchange
    const second = await coord.tryRecoverOnLoginPage({
      url: `${ORIGIN}/auth/login`,
      serverOrigin: ORIGIN,
      hasToken: true,
      lastRoute: "/ask",
      isSwitchingServer: false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      handoffUrl: handoffSpy,
      loadUrl: loadUrlSpy,
    });
    expect(second).toBe("skipped");
    expect(handoffSpy).toHaveBeenCalledTimes(1);

    // 3) OAuth error page (/auth/login?error=...) must never be clobbered by auto-recovery
    const errCoord = new ColdStartHandoffCoordinator(ORIGIN);
    const errRes = await errCoord.tryRecoverOnLoginPage({
      url: `${ORIGIN}/auth/login?error=github_oauth_failed`,
      serverOrigin: ORIGIN,
      hasToken: true,
      isSwitchingServer: false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      handoffUrl: handoffSpy,
      loadUrl: loadUrlSpy,
    });
    expect(errRes).toBe("skipped");

    // 4) Explicit sign-out via POST /api/auth/logout suppresses auto-recovery and clears persisted auth origin
    const signOutCoord = new ColdStartHandoffCoordinator(ORIGIN);
    let capturedListener: ((details: { method: string; url: string }, cb: (resp: Record<string, unknown>) => void) => void) | undefined;
    const fakeSession = {
      webRequest: {
        onBeforeRequest: vi.fn((_filter: unknown, listener: typeof capturedListener) => {
          capturedListener = listener;
        }),
      },
    } as unknown as Electron.Session;
    const bound = bindExplicitSignOutMonitor(fakeSession, {
      isAllowedLogoutUrl: (u) => u.startsWith(ORIGIN),
      onExplicitSignOut: () => {
        signOutCoord.markExplicitSignOut(ORIGIN);
      },
    });
    expect(bound).toBe(true);
    // Binding twice on the same session is idempotent
    expect(
      bindExplicitSignOutMonitor(fakeSession, {
        isAllowedLogoutUrl: (u) => u.startsWith(ORIGIN),
        onExplicitSignOut: () => {},
      }),
    ).toBe(false);

    const cbSpy = vi.fn();
    capturedListener!({ method: "POST", url: `${ORIGIN}/api/auth/logout` }, cbSpy);
    expect(cbSpy).toHaveBeenCalledWith({});
    expect(signOutCoord.isExplicitlySignedOut(ORIGIN)).toBe(true);
    expect(signOutCoord.getLastAuthOrigin()).toBeUndefined();

    const afterLogoutHandoff = vi.fn(async () => `${ORIGIN}/auth/handoff#token=test-nope`);
    const afterLogoutRes = await signOutCoord.tryRecoverOnLoginPage({
      url: `${ORIGIN}/auth/login`,
      serverOrigin: ORIGIN,
      hasToken: true,
      isSwitchingServer: false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      handoffUrl: afterLogoutHandoff,
      loadUrl: loadUrlSpy,
    });
    expect(afterLogoutRes).toBe("skipped");
    expect(afterLogoutHandoff).not.toHaveBeenCalled();

    // 5) Mid-flight race guard: if explicit sign-out arrives while token-exchange is awaiting network, loadUrl is aborted
    const raceCoord = new ColdStartHandoffCoordinator(ORIGIN);
    const raceLoadSpy = vi.fn(async () => {});
    const raceRes = await raceCoord.tryRecoverOnLoginPage({
      url: `${ORIGIN}/auth/login?next=%2Finbox`,
      serverOrigin: ORIGIN,
      hasToken: true,
      isSwitchingServer: false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      handoffUrl: async () => {
        raceCoord.markExplicitSignOut(ORIGIN);
        return `${ORIGIN}/auth/handoff#token=test-raced-token&next=%2Finbox`;
      },
      loadUrl: raceLoadSpy,
    });
    expect(raceRes).toBe("skipped");
    expect(raceLoadSpy).not.toHaveBeenCalled();

    // 6) Failed token-exchange (revoked collector token) clears lastAuthOrigin cleanly without looping
    const failedCoord = new ColdStartHandoffCoordinator(ORIGIN);
    const onOriginChanged = vi.fn();
    const failRes = await failedCoord.tryRecoverOnLoginPage({
      url: `${ORIGIN}/auth/login`,
      serverOrigin: ORIGIN,
      hasToken: true,
      isSwitchingServer: false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      handoffUrl: async () => undefined,
      loadUrl: vi.fn(async () => {}),
      onAuthOriginChanged: onOriginChanged,
    });
    expect(failRes).toBe("failed");
    expect(failedCoord.getLastAuthOrigin()).toBeUndefined();
    expect(onOriginChanged).toHaveBeenCalledWith(undefined);
  });
});

describe("debounced route persistence & zero-executeJavaScript SPA navigation tracking", () => {
  const tmpRoots: string[] = [];
  const mkTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "memento-routesave-"));
    tmpRoots.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
  });

  it("extracts persistable routes directly from URLs and classifies auth/login URLs accurately", () => {
    expect(extractPersistableRouteFromUrl("https://mem.ihasy.com/ask?id=conv_42")).toBe("/ask?id=conv_42");
    expect(extractPersistableRouteFromUrl("https://mem.ihasy.com/memory")).toBe("/memory");
    expect(extractPersistableRouteFromUrl("https://mem.ihasy.com/")).toBeNull();
    expect(extractPersistableRouteFromUrl("https://mem.ihasy.com/auth/login")).toBeNull();
    expect(extractPersistableRouteFromUrl("https://mem.ihasy.com/auth/handoff#token=test-token")).toBeNull();
    expect(extractPersistableRouteFromUrl("https://mem.ihasy.com/s/share-id")).toBeNull();
    expect(extractPersistableRouteFromUrl("file:///static/offline.html")).toBeNull();

    expect(isLoginPageUrl("https://mem.ihasy.com/auth/login")).toBe(true);
    expect(isLoginPageUrl("https://mem.ihasy.com/auth/login?next=%2Fask")).toBe(true);
    expect(isLoginPageUrl("https://mem.ihasy.com/auth/register")).toBe(false);
    expect(isAuthPageUrl("https://mem.ihasy.com/auth/handoff")).toBe(true);
    expect(isAuthPageUrl("https://mem.ihasy.com/ask")).toBe(false);
  });

  it("DebouncedRouteSaver coalesces rapid SPA route changes into one disk write and flushes immediately on close/quit", async () => {
    vi.useFakeTimers();
    try {
      const dir = mkTmp();
      const profiles = new ServerProfileStore(join(dir, "server-profiles.json"));
      profiles.save("https://mem.ihasy.com", { token: "test-collector-token", lastRoute: "/ask" });
      const updateRouteSpy = vi.spyOn(profiles, "updateRoute");
      const saveConfigSpy = vi.fn(async () => {});
      let cfg: CollectorConfig = {
        serverUrl: "https://mem.ihasy.com",
        token: "test-collector-token",
        lastRoute: "/ask",
      } as CollectorConfig;

      const saver = new DebouncedRouteSaver({
        getConfig: () => cfg,
        saveConfig: saveConfigSpy,
        serverProfiles: profiles,
        debounceMs: ROUTE_PERSIST_DEBOUNCE_MS,
      });

      // Rapid SPA clicks within <1500ms trigger ZERO disk writes immediately
      cfg = { ...cfg, lastRoute: "/memory" };
      saver.schedule(cfg.serverUrl, "/memory");
      await vi.advanceTimersByTimeAsync(400);
      cfg = { ...cfg, lastRoute: "/projects" };
      saver.schedule(cfg.serverUrl, "/projects");
      await vi.advanceTimersByTimeAsync(400);
      cfg = { ...cfg, lastRoute: "/ask?id=conv_9" };
      saver.schedule(cfg.serverUrl, "/ask?id=conv_9");

      expect(saveConfigSpy).not.toHaveBeenCalled();
      expect(updateRouteSpy).not.toHaveBeenCalled();

      // After debounce window, ONE single write persists the final route
      await vi.advanceTimersByTimeAsync(ROUTE_PERSIST_DEBOUNCE_MS + 10);
      expect(saveConfigSpy).toHaveBeenCalledTimes(1);
      expect(saveConfigSpy).toHaveBeenCalledWith(expect.objectContaining({ lastRoute: "/ask?id=conv_9" }));
      expect(updateRouteSpy).toHaveBeenCalledTimes(1);
      expect(profiles.get("https://mem.ihasy.com")?.lastRoute).toBe("/ask?id=conv_9");

      // Immediate flush on window close / before-quit persists pending route right away without losing it
      saveConfigSpy.mockClear();
      updateRouteSpy.mockClear();
      cfg = { ...cfg, lastRoute: "/inbox" };
      saver.schedule(cfg.serverUrl, "/inbox");
      expect(saver.hasPending()).toBe(true);

      await shutdownDesktopServices({
        flushPendingRoute: () => saver.flush(),
        stopNotifications: vi.fn(),
        disposeFrontmostWatcher: vi.fn(),
        stopMobileConnect: async () => {},
        daemonMode: "stopped",
        stopDaemon: async () => {},
        isEmbeddedActive: () => false,
        stopEmbedded: async () => {},
      });
      expect(saver.hasPending()).toBe(false);
      expect(saveConfigSpy).toHaveBeenCalledTimes(1);
      expect(saveConfigSpy).toHaveBeenCalledWith(expect.objectContaining({ lastRoute: "/inbox" }));
      expect(profiles.get("https://mem.ihasy.com")?.lastRoute).toBe("/inbox");

      // Server switch safety: stale scheduled route is never written onto a newly switched server
      saveConfigSpy.mockClear();
      updateRouteSpy.mockClear();
      saver.schedule("https://mem.ihasy.com", "/daily");
      cfg = { serverUrl: "http://127.0.0.1:8770", token: "test-local-token", lastRoute: "/ask" } as CollectorConfig;
      await saver.flush();
      expect(saveConfigSpy).not.toHaveBeenCalled();
      expect(updateRouteSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handleDesktopPageNavigation executes ZERO executeJavaScript calls on did-navigate-in-page when token cache is fresh and daemon is running, and refreshes when JWT is expired", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const freshJwt = makeDummyJwt(nowSec + 3600);
    const expiredJwt = makeDummyJwt(nowSec - 120);
    expect(isJwtExpired(freshJwt)).toBe(false);
    expect(isJwtExpired(expiredJwt)).toBe(true);
    expect(isJwtExpired("test-opaque-token")).toBe(false);

    const ORIGIN = "https://mem.ihasy.com";
    let currentUrl = `${ORIGIN}/ask`;
    let rendererToken: string | null = freshJwt;
    const execSpy = vi.fn(async (script: string) => {
      if (script.includes("dr_token")) return rendererToken;
      if (script.includes("memento_last_route")) return "/ask?id=fallback";
      return null;
    });
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        getURL: () => currentUrl,
        executeJavaScript: execSpy,
      },
    } as unknown as Electron.BrowserWindow;

    const tokenCache = new WebTokenCache({
      getWindow: () => fakeWin,
      getServerOrigin: () => ORIGIN,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
    });
    const authHandoff = new ColdStartHandoffCoordinator(undefined);
    const adoptSpy = vi.fn(async () => {});
    const saveConfigSpy = vi.fn(async () => {});
    const scheduleSpy = vi.fn();
    const onOriginChanged = vi.fn();
    let cfg: CollectorConfig = {
      serverUrl: ORIGIN,
      token: "test-collector-token",
      lastRoute: "/ask",
    } as CollectorConfig;

    // 1) Initial full page load (did-finish-load) hydrates WebTokenCache ONCE, marks origin authenticated, and reads route from URL (no 2nd executeJavaScript!)
    await handleDesktopPageNavigation({
      source: "finish-load",
      getWindow: () => fakeWin,
      isSwitchingServer: () => false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      getServerOrigin: () => ORIGIN,
      daemonMode: "running",
      webTokenCache: tokenCache,
      authHandoff,
      adoptWebLogin: adoptSpy,
      getConfig: () => cfg,
      setConfig: (next) => {
        cfg = next;
      },
      saveConfig: saveConfigSpy,
      serverProfiles: { updateRoute: vi.fn() },
      routeSaver: { schedule: scheduleSpy },
      handoffUrl: vi.fn(async () => undefined),
      loadUrl: vi.fn(async () => {}),
      onAuthOriginChanged: onOriginChanged,
    });
    expect(execSpy).toHaveBeenCalledTimes(1); // Only dr_token read; route came straight from URL!
    expect(tokenCache.hasFreshCachedToken()).toBe(true);
    expect(authHandoff.getLastAuthOrigin()).toBe(ORIGIN);
    expect(onOriginChanged).toHaveBeenCalledWith(ORIGIN);

    // 2) Subsequent SPA route transitions (did-navigate-in-page) make ZERO executeJavaScript calls and ZERO direct disk writes!
    execSpy.mockClear();
    adoptSpy.mockClear();
    scheduleSpy.mockClear();
    for (const nextUrl of [`${ORIGIN}/memory`, `${ORIGIN}/projects`, `${ORIGIN}/ask?id=conv_77`]) {
      currentUrl = nextUrl;
      await handleDesktopPageNavigation({
        source: "in-page",
        navigatedUrl: nextUrl,
        getWindow: () => fakeWin,
        isSwitchingServer: () => false,
        isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
        getServerOrigin: () => ORIGIN,
        daemonMode: "running",
        webTokenCache: tokenCache,
        authHandoff,
        adoptWebLogin: adoptSpy,
        getConfig: () => cfg,
        setConfig: (next) => {
          cfg = next;
        },
        saveConfig: saveConfigSpy,
        serverProfiles: { updateRoute: vi.fn() },
        routeSaver: { schedule: scheduleSpy },
        handoffUrl: vi.fn(async () => undefined),
        loadUrl: vi.fn(async () => {}),
      });
    }
    expect(execSpy).not.toHaveBeenCalled();
    expect(adoptSpy).not.toHaveBeenCalled();
    expect(saveConfigSpy).not.toHaveBeenCalled();
    expect(cfg.lastRoute).toBe("/ask?id=conv_77");
    expect(scheduleSpy).toHaveBeenLastCalledWith(ORIGIN, "/ask?id=conv_77");

    // 3) If cached JWT expires, did-navigate-in-page refreshes token from renderer cleanly
    rendererToken = expiredJwt;
    await tokenCache.refreshFromWindow();
    expect(tokenCache.hasFreshCachedToken()).toBe(false);
    execSpy.mockClear();
    rendererToken = freshJwt;
    currentUrl = `${ORIGIN}/inbox`;
    await handleDesktopPageNavigation({
      source: "in-page",
      navigatedUrl: currentUrl,
      getWindow: () => fakeWin,
      isSwitchingServer: () => false,
      isCurrentServerUrl: (u) => u.startsWith(ORIGIN),
      getServerOrigin: () => ORIGIN,
      daemonMode: "running",
      webTokenCache: tokenCache,
      authHandoff,
      adoptWebLogin: adoptSpy,
      getConfig: () => cfg,
      setConfig: (next) => {
        cfg = next;
      },
      saveConfig: saveConfigSpy,
      serverProfiles: { updateRoute: vi.fn() },
      routeSaver: { schedule: scheduleSpy },
      handoffUrl: vi.fn(async () => undefined),
      loadUrl: vi.fn(async () => {}),
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(tokenCache.hasFreshCachedToken()).toBe(true);
    expect(cfg.lastRoute).toBe("/inbox");
  });
});
