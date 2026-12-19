import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  advanceFeedCursor,
  blendColorWithBlack,
  buildSinglePathNavigationScript,
  computeTabBarBottom,
  computeTabBarInset,
  extractNotificationTargetUrl,
  FOREGROUND_FEED_POLL_FALLBACK_MS,
  FOREGROUND_FEED_POLL_HEALTHY_MS,
  FULL_TAB_BAR_HEIGHT,
  isAllowedExternalUrl,
  isAllowedTopFrameBuiltInUrl,
  isTrustedWebViewOrigin,
  nextMonotonicLiveActivitySeq,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
  resolveNotifyFeedPollIntervalMs,
  TAB_BAR_TOP_CLEARANCE,
} from "../src/lib/webview-bridge";

const require = createRequire(import.meta.url);

describe("mobile WebView bridge security, deep links, and native contracts", () => {
  it("enforces same-origin / bundled local page check across all sensitive bridge message types", () => {
    for (const type of ["alert", "notify", "share", "live_activity", "route", "server:switch", "haptic", "theme", "overlay"]) {
      expect(PRIVILEGED_BRIDGE_TYPES.has(type)).toBe(true);
    }

    const origin = "https://mem.ihasy.com";
    expect(isTrustedWebViewOrigin("https://mem.ihasy.com/ask?id=1", origin)).toBe(true);
    expect(isTrustedWebViewOrigin("https://MEM.IHASY.COM/profile", origin)).toBe(true);
    // Bundled read-only offline pages inside Android asset dir or iOS .app bundle are trusted
    expect(isTrustedWebViewOrigin("file:///android_asset/offline.html", origin)).toBe(true);
    expect(
      isTrustedWebViewOrigin(
        "file:///var/containers/Bundle/Application/12345678-ABCD-1234-ABCD-1234567890AB/Memento.app/offline.html",
        origin,
      ),
    ).toBe(true);
    expect(
      isTrustedWebViewOrigin("file:///custom-app-bundle/offline.html", origin, {
        allowedFilePrefixes: ["file:///custom-app-bundle/"],
      }),
    ).toBe(true);

    // Arbitrary writable or traversal file:// paths are strictly rejected (no blanket file:// trust)
    expect(isTrustedWebViewOrigin("file:///etc/passwd", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("file:///var/mobile/Documents/evil.html", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("file:///sdcard/Download/evil.html", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("file:///tmp/evil.html", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("file:///android_asset/../data/evil.html", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("file:///android_asset/offline.txt", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("file://evil.example/android_asset/offline.html", origin)).toBe(false);

    // Untrusted origins, lookalike subdomains, empty URLs, and non-HTTP schemes are rejected
    expect(isTrustedWebViewOrigin("https://mem.ihasy.com.evil.com/ask", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("https://evil.example.com/", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("http://mem.ihasy.com/ask", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("about:blank", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("javascript:alert(1)", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("", origin)).toBe(false);
    expect(isTrustedWebViewOrigin(undefined, origin)).toBe(false);
  });

  it("strictly allowlists cross-origin external URL schemes and blocks dangerous protocols & top-frame data: loads", () => {
    // Allowed external schemes
    expect(isAllowedExternalUrl("https://github.com/ddong8/memento")).toBe(true);
    expect(isAllowedExternalUrl("http://example.com/docs")).toBe(true);
    expect(isAllowedExternalUrl("mailto:support@ihasy.com")).toBe(true);
    expect(isAllowedExternalUrl("tel:+86-13800138000")).toBe(true);

    // Blocked dangerous schemes
    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "file:///etc/passwd",
      "intent://scan/#Intent;scheme=zxing;package=com.evil;end",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "content://com.android.providers.contacts/contacts",
      "itms-services://?action=download-manifest&url=https://evil.example/app.plist",
      "blob:https://evil.example/123",
      "https://example.com\nX-Injected: 1",
      "mailto:not-an-email",
      "tel:javascript:alert(1)",
      "",
      null,
      undefined,
    ]) {
      expect(isAllowedExternalUrl(bad), `should block external URL ${String(bad)}`).toBe(false);
    }

    // Top-frame built-in loads allow about:blank & same-origin blob:, never data: or cross-origin blob:
    const origin = "https://mem.ihasy.com";
    expect(isAllowedTopFrameBuiltInUrl("about:blank", origin)).toBe(true);
    expect(isAllowedTopFrameBuiltInUrl("blob:https://mem.ihasy.com/1234-5678", origin)).toBe(true);
    expect(isAllowedTopFrameBuiltInUrl("blob:https://evil.example/1234-5678", origin)).toBe(false);
    expect(isAllowedTopFrameBuiltInUrl("data:text/html,<script>alert(1)</script>", origin)).toBe(false);
  });

  it("safely parses deep-link navigation targets without crashing on malformed or cross-origin URLs", () => {
    const origin = "https://mem.ihasy.com";
    expect(parseDeepLinkNavigation("memento://ask?id=abc", origin)).toEqual({
      fullUrl: "https://mem.ihasy.com/ask?id=abc",
      pathname: "/ask",
    });
    expect(parseDeepLinkNavigation("https://mem.ihasy.com/daily?tab=1", origin)).toEqual({
      fullUrl: "https://mem.ihasy.com/daily?tab=1",
      pathname: "/daily",
    });
    // Cross-origin absolute links and malformed URLs return null safely instead of throwing
    expect(parseDeepLinkNavigation("https://evil.com/phish", origin)).toBeNull();
    expect(() => parseDeepLinkNavigation("http://[::1:bad-url", origin)).not.toThrow();
    expect(parseDeepLinkNavigation("http://[::1:bad-url", origin)).toBeNull();
  });

  it("uses single-path deep-link navigation and removes as any, dual navigation, and WebView customApiBase remount", () => {
    const script = buildSinglePathNavigationScript("https://mem.ihasy.com/ask?id=42");
    expect(script).toContain("__memento_navigate");
    expect(script).toContain("https://mem.ihasy.com/ask?id=42");

    const shellSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(shellSrc).not.toContain("as any");
    expect(shellSrc).not.toContain('type: "deep_link"');
    expect(shellSrc).toContain("key={origin}");
    expect(shellSrc).not.toContain("key={`${origin}|${customApiBase");
    expect(shellSrc).not.toContain("let lastSeen = new Date().toISOString()");
    expect(shellSrc).toContain("handleUrlRef.current");
    expect(shellSrc).toContain("nextMonotonicLiveActivitySeq(");
    expect(shellSrc).toContain("expireAuthSession()");
    expect(shellSrc).toContain("recoverWebViewProcess");
    expect(shellSrc).toContain("resolveNotifyFeedPollIntervalMs(");
    // Security hardening in WebShell: prompt for media capture, external scheme allowlist, cancel confirmation
    expect(shellSrc).toContain('mediaCapturePermissionGrantType="prompt"');
    expect(shellSrc).not.toContain('mediaCapturePermissionGrantType="grant"');
    expect(shellSrc).toContain("isAllowedExternalUrl(");
    expect(shellSrc).toContain("isAllowedTopFrameBuiltInUrl(");
    expect(shellSrc).toContain("requiresDeepLinkActionConfirmation(");
    expect(shellSrc).toContain("buildDeepLinkActionConfirmPrompt(");

    const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");
    expect(sessionSrc).toContain("preserveStandaloneProfile");
    expect(sessionSrc).toContain("shouldRefreshTokenOnResume(");
    expect(sessionSrc).toContain("expireAuthSession");
    // Unauthenticated & authenticated pairing deep links MUST both show Alert.alert with target domains
    expect(sessionSrc).toContain("buildPairingConfirmPrompt(");
    expect(sessionSrc).not.toMatch(/if\s*\(\s*tokenRef\.current\s*\)\s*\{[\s\S]*?\}\s*else\s*\{\s*run\(\);/);
    // Sign-out and auth-reset server switch MUST purge local offline snapshots
    expect(sessionSrc).toContain("export async function clearLocalSnapshots()");
    expect(sessionSrc).toContain("clearLocalSnapshots()");
    // Instant cold-start: setReady(true) happens BEFORE non-blocking background route probe + token refresh
    expect(sessionSrc).toContain("pickOptimisticStandaloneRoute(");
    expect(sessionSrc).toContain("runColdStartBackgroundTasks(");
    expect(sessionSrc.indexOf("setReady(true)")).toBeLessThan(sessionSrc.indexOf("runColdStartBackgroundTasks("));
    // Native JWT stored in Keychain (AFTER_FIRST_UNLOCK) rather than plaintext UserDefaults; snapshots moved to expo-file-system
    expect(sessionSrc).toContain("SecureStore.AFTER_FIRST_UNLOCK");
    expect(sessionSrc).toContain("NATIVE_CREDENTIAL_KEYCHAIN_SERVICE");
    expect(sessionSrc).toContain('memento_token: ""');
    expect(sessionSrc).not.toContain("memento_token: token ||");
    expect(sessionSrc).toContain('import("expo-file-system")');
    expect(sessionSrc).toContain("fsMod.Paths.document");
    expect(sessionSrc).not.toContain("SecureStore.setItemAsync(key, serialized)");

    expect(shellSrc).toContain("memento_web_sse_healthy");

    const loginSrc = readFileSync(join(__dirname, "../src/app/login.tsx"), "utf8");
    expect(loginSrc).not.toContain("AbortSignal.timeout");
    expect(loginSrc).toContain("fetchWithTimeout");
    expect(loginSrc).toContain("扫码连接电脑");
  });

  it("generates monotonic epoch-backed Live Activity sequences and throttles healthy foreground feed polling", () => {
    const t0 = 1_797_000_000_000;
    const s1 = nextMonotonicLiveActivitySeq(0, t0);
    const s2 = nextMonotonicLiveActivitySeq(s1, t0);
    const s3 = nextMonotonicLiveActivitySeq(0, t0 + 5); // simulates WebShell remount resetting local ref to 0
    expect(s1).toBe(t0 * 1000);
    expect(s2).toBe(s1 + 1);
    expect(s3).toBeGreaterThan(s2);
    expect(Number.isSafeInteger(s3)).toBe(true);

    expect(
      resolveNotifyFeedPollIntervalMs({
        appState: "background",
        webViewLoaded: true,
        webViewErrored: false,
        webSseHealthy: true,
      }),
    ).toBeNull();
    expect(
      resolveNotifyFeedPollIntervalMs({
        appState: "active",
        webViewLoaded: true,
        webViewErrored: false,
        webSseHealthy: true,
      }),
    ).toBe(FOREGROUND_FEED_POLL_HEALTHY_MS);
    expect(
      resolveNotifyFeedPollIntervalMs({
        appState: "active",
        webViewLoaded: false,
        webViewErrored: false,
        webSseHealthy: true,
      }),
    ).toBe(FOREGROUND_FEED_POLL_FALLBACK_MS);
    expect(
      resolveNotifyFeedPollIntervalMs({
        appState: "active",
        webViewLoaded: true,
        webViewErrored: false,
        webSseHealthy: false,
      }),
    ).toBe(FOREGROUND_FEED_POLL_FALLBACK_MS);
    expect(
      resolveNotifyFeedPollIntervalMs({
        appState: "active",
        webViewLoaded: true,
        webViewErrored: true,
        webSseHealthy: true,
      }),
    ).toBe(FOREGROUND_FEED_POLL_FALLBACK_MS);
  });

  it("advances notification feed cursor strictly from server created_at timestamps and extracts notification URLs safely", () => {
    expect(advanceFeedCursor(null, [])).toBeNull();
    const c1 = advanceFeedCursor(null, [
      { created_at: "2026-12-09T01:00:00.000Z" },
      { created_at: "2026-12-09T01:05:00.000Z" },
      { created_at: "2026-12-09T01:02:00.000Z" },
    ]);
    expect(c1).toBe("2026-12-09T01:05:00.000Z");
    // Older item never rolls cursor backwards
    expect(advanceFeedCursor(c1, [{ created_at: "2026-12-09T01:03:00.000Z" }])).toBe("2026-12-09T01:05:00.000Z");
    // Newer item advances cursor
    expect(advanceFeedCursor(c1, [{ created_at: "2026-12-09T01:09:00.000Z" }])).toBe("2026-12-09T01:09:00.000Z");

    expect(extractNotificationTargetUrl({ data: { url: "/ask?id=9" } })).toBe("/ask?id=9");
    expect(extractNotificationTargetUrl({ data: {}, url: "/tasks" })).toBe("/tasks");
    expect(extractNotificationTargetUrl({ data: {} })).toBeUndefined();
  });

  it("aligns native Android/iOS configs and Live Activity native layer contracts", () => {
    const appJson = JSON.parse(readFileSync(join(__dirname, "../app.json"), "utf8")) as {
      expo: { version: string; android?: { permissions?: string[] }; plugins?: unknown[] };
    };
    expect(appJson.expo.android?.permissions ?? []).not.toContain("android.permission.PACKAGE_USAGE_STATS");
    expect(JSON.stringify(appJson.expo.plugins ?? [])).not.toContain('"usesCleartextTraffic":true');
    expect(JSON.stringify(appJson.expo.plugins ?? [])).toContain("./plugins/withAndroidSecurityAndQueries.js");

    // Verify Android network_security_config.xml + weixin <queries> plugin behavior directly
    const androidSecPlugin = require("../plugins/withAndroidSecurityAndQueries.js") as {
      NETWORK_SECURITY_CONFIG_XML: string;
      applyAndroidSecurityAndQueries: (manifest: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain('<base-config cleartextTrafficPermitted="false">');
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain("<domain includeSubdomains=\"false\">localhost</domain>");
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain("<domain includeSubdomains=\"false\">127.0.0.1</domain>");
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain("<domain includeSubdomains=\"true\">local</domain>");

    const mockManifest = {
      manifest: {
        application: [{ $: { "android:name": ".MainApplication", "android:usesCleartextTraffic": "true" } }],
        queries: [{ intent: [{ action: [{ $: { "android:name": "android.intent.action.VIEW" } }], data: [{ $: { "android:scheme": "https" } }] }] }],
      },
    };
    androidSecPlugin.applyAndroidSecurityAndQueries(mockManifest);
    // Re-running must be idempotent
    androidSecPlugin.applyAndroidSecurityAndQueries(mockManifest);
    const appAttrs = mockManifest.manifest.application[0]!.$ as Record<string, unknown>;
    expect(appAttrs["android:networkSecurityConfig"]).toBe("@xml/network_security_config");
    expect(appAttrs["android:usesCleartextTraffic"]).toBeUndefined();
    const weixinIntents = mockManifest.manifest.queries[0]!.intent.filter((i) =>
      i.data.some((d) => d.$["android:scheme"] === "weixin"),
    );
    expect(weixinIntents).toHaveLength(1);
    expect(weixinIntents[0]!.action[0]!.$["android:name"]).toBe("android.intent.action.VIEW");

    const mobilePkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as { version: string };
    expect(appJson.expo.version).toBe(mobilePkg.version);

    // `android/` and `ios/` are gitignored Expo prebuild outputs (may be absent on clean CI or stale on dev machines).
    // Only assert against generated prebuild artifacts when `MEMENTO_VERIFY_PREBUILD=1` is explicitly enabled.
    if (process.env.MEMENTO_VERIFY_PREBUILD === "1") {
      const manifestPath = join(__dirname, "../android/app/src/main/AndroidManifest.xml");
      if (existsSync(manifestPath)) {
        const manifest = readFileSync(manifestPath, "utf8");
        expect(manifest).not.toContain("PACKAGE_USAGE_STATS");
      }

      const infoPlistPath = join(__dirname, "../ios/Memento/Info.plist");
      if (existsSync(infoPlistPath)) {
        const infoPlist = readFileSync(infoPlistPath, "utf8");
        expect(infoPlist).toMatch(/<key>CFBundleShortVersionString<\/key>\s*<string>\d+\.\d+\.\d+<\/string>/);
      }

      const appDelegatePath = join(__dirname, "../ios/Memento/AppDelegate.swift");
      if (existsSync(appDelegatePath)) {
        const appDelegate = readFileSync(appDelegatePath, "utf8");
        expect(appDelegate).toContain("import Security");
        expect(appDelegate).toContain("kSecAttrAccessibleAfterFirstUnlock");
        expect(appDelegate).toContain("readAuthToken()");
        expect(appDelegate).toContain("writeTokenToKeychain(");
        expect(appDelegate).toContain("CachedContentSignature");
        expect(appDelegate).toContain("shouldSkipContentUpdate(");
        expect(appDelegate).toContain("pollIntervalSseHealthySec: TimeInterval = 30.0");
        expect(appDelegate).toContain("memento_web_sse_healthy");
        expect(appDelegate).toContain("memento_cred_sync_ts");
        expect(appDelegate).not.toContain("func applicationDidBecomeActive(");
        expect(appDelegate).toContain("cachedPushToStartToken");
        expect(appDelegate).toContain("flushCachedPushToStartTokenIfReady");
        expect(appDelegate).toContain("memento_live_activity_queue");
        expect(appDelegate).toContain("lastHandledCmdSeq");
        expect(appDelegate).toContain("removeObservedActivity");
        expect(appDelegate).toContain("isSyncingRuns");
        expect(appDelegate).toContain("(200...299).contains(http.statusCode)");
        expect(appDelegate).not.toContain('currentStep.contains("完成")');
      }
    }

    const pluginSrc = readFileSync(join(__dirname, "../plugins/withLiveActivity.js"), "utf8");
    expect(pluginSrc).not.toContain("const WIDGET_SWIFT");
    expect(pluginSrc).not.toContain("const WIDGET_PLIST");
    expect(pluginSrc).toContain("targets/MementoLiveActivity/MementoTaskAttributes.swift");
    expect(pluginSrc).toContain("import Security");
    expect(pluginSrc).toContain("kSecAttrAccessibleAfterFirstUnlock");
    expect(pluginSrc).toContain("readAuthToken()");
    expect(pluginSrc).toContain("writeTokenToKeychain(");
    expect(pluginSrc).toContain('defaults.removeObject(forKey: "memento_token")');
    expect(pluginSrc).toContain("CachedContentSignature");
    expect(pluginSrc).toContain("lastContentByActivityId");
    expect(pluginSrc).toContain("shouldSkipContentUpdate(");
    expect(pluginSrc).toContain("pollIntervalSseHealthySec: TimeInterval = 30.0");
    expect(pluginSrc).toContain("pollIntervalFallbackSec: TimeInterval = 8.0");
    expect(pluginSrc).toContain("memento_web_sse_healthy");
    expect(pluginSrc).toContain("reschedulePollTimerIfNeeded()");
    expect(pluginSrc).toContain("memento_cred_sync_ts");
    expect(pluginSrc).not.toContain("func applicationDidBecomeActive(");
    expect(pluginSrc).toContain("cachedPushToStartToken");
    expect(pluginSrc).toContain("flushCachedPushToStartTokenIfReady");
    expect(pluginSrc).toContain("memento_live_activity_queue");
    expect(pluginSrc).toContain("lastHandledCmdSeq");
    expect(pluginSrc).toContain("removeObservedActivity");
    expect(pluginSrc).toContain("isSyncingRuns");
    expect(pluginSrc).toContain("(200...299).contains(http.statusCode)");
    expect(pluginSrc).toContain("purgeStalePersistedCommands()");
    expect(pluginSrc).toContain("staleCommandAgeMs: Double = 90_000.0");
    expect(pluginSrc).toContain("isStaleCommand(");
    expect(pluginSrc.indexOf("purgeStalePersistedCommands()")).toBeLessThan(
      pluginSrc.indexOf("UserDefaults.didChangeNotification"),
    );
    // Scene-safe lifecycle observers, active-state filtering, atomic engine swap, dedup, and startup grace
    expect(pluginSrc).toContain("UIApplication.didBecomeActiveNotification");
    expect(pluginSrc).toContain("UIApplication.willResignActiveNotification");
    expect(pluginSrc).toContain("normalizeEngine(");
    expect(pluginSrc).toContain("deduplicateActiveActivities(");
    expect(pluginSrc).toContain("replacingActivityIds");
    expect(pluginSrc).toContain("$0.activityState == .active || $0.activityState == .stale");
    expect(pluginSrc).toContain("UIApplication.shared.applicationState == .active");
    expect(pluginSrc).toContain("startupGraceWindowSec");
    expect(pluginSrc).toContain("beginBackgroundTask(");
    expect(pluginSrc).not.toContain('currentStep.contains("完成")');
  });

  it("computes safe-area tab bar insets accurately and dims overlay status-bar colors", () => {
    // iOS: hugs bottom bezel concentrically (8pt Face ID / 6pt non-bezel) with no 34pt dead zone
    expect(computeTabBarBottom(0, "ios")).toBe(6);
    expect(computeTabBarBottom(34, "ios")).toBe(8);
    // Android: clears OS gesture / 3-button navigation bars
    expect(computeTabBarBottom(0, "android")).toBe(8);
    expect(computeTabBarBottom(6, "android")).toBe(10);
    expect(computeTabBarBottom(24, "android")).toBe(24);
    expect(computeTabBarBottom(48, "android")).toBe(48);

    // Non-hidden inset includes TAB_BAR_TOP_CLEARANCE (8pt) so Web composer (inset - 2px) keeps a crisp 6px gap
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: false, platform: "ios" })).toBe(
      FULL_TAB_BAR_HEIGHT + 8 + TAB_BAR_TOP_CLEARANCE,
    );
    expect(computeTabBarInset({ insetBottom: 48, keyboardVisible: false, platform: "android" })).toBe(
      FULL_TAB_BAR_HEIGHT + 48 + TAB_BAR_TOP_CLEARANCE,
    );
    expect(computeTabBarInset({ insetBottom: 0, keyboardVisible: false, platform: "android" })).toBe(
      FULL_TAB_BAR_HEIGHT + 8 + TAB_BAR_TOP_CLEARANCE,
    );
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: true, platform: "ios" })).toBe(0);
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: false, hidden: true, platform: "ios" })).toBe(0);

    expect(blendColorWithBlack("#FFFFFF", 0.55)).toBe("#737373");
    expect(blendColorWithBlack("#15131F", 0.5)).toBe("#0b0a10");
    expect(blendColorWithBlack("rgb(200, 100, 50)", 0.5)).toBe("#643219");
    expect(blendColorWithBlack("invalid", 0.55)).toBe("#09080E");
  });

  it("verifies mobile native UI polish across login, shell, scanner, glass, splash, and Live Activity", () => {
    const loginSrc = readFileSync(join(__dirname, "../src/app/login.tsx"), "utf8");
    expect(loginSrc).toContain("ScrollView");
    expect(loginSrc).toContain('keyboardShouldPersistTaps="handled"');
    expect(loginSrc).toContain('Platform.OS === "ios" ? "padding" : "height"');
    expect(loginSrc).toContain('<Note tone="info">');
    expect(loginSrc).not.toContain("#07C160");
    expect(loginSrc).not.toContain("✓");
    expect(loginSrc).toContain('<Icon name="check"');
    expect(loginSrc).toContain("Platform.select");
    expect(loginSrc).not.toMatch(/^\s*[123]\.\s/m);

    const layoutSrc = readFileSync(join(__dirname, "../src/app/_layout.tsx"), "utf8");
    expect(layoutSrc).toContain("backgroundColor: t.bg");
    expect(layoutSrc).not.toContain("#15151F");

    const shellSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(shellSrc).toContain("startInLoadingState={true}");
    expect(shellSrc).toContain("LayoutAnimation.configureNext");
    expect(shellSrc).toContain("正在连接…");
    expect(shellSrc).toContain("正在重连…");
    expect(shellSrc).toContain("切换服务器 / 退出登录");
    expect(shellSrc).toContain("setPage(null)");
    expect(shellSrc).toContain("!tabBarHidden");

    const scannerSrc = readFileSync(join(__dirname, "../src/components/PairScanner.tsx"), "utf8");
    expect(scannerSrc).toContain('<StatusBar style="light" />');

    const glassSrc = readFileSync(join(__dirname, "../src/components/GlassSurface.tsx"), "utf8");
    expect(glassSrc).not.toContain("liquidBase");
    expect(glassSrc).not.toContain("0.98");
    expect(glassSrc).not.toContain("0.96");

    // Repo-tracked Expo source config (`app.json`) is the single source of truth for splash/theme/FaceID.
    // Untracked gitignored local `android/` & `ios/` prebuild outputs may be stale on developer machines,
    // so only assert against generated native outputs when `MEMENTO_VERIFY_PREBUILD=1` is explicitly enabled.
    const appJson = JSON.parse(readFileSync(join(__dirname, "../app.json"), "utf8")) as {
      expo: {
        primaryColor?: string;
        ios?: { infoPlist?: Record<string, unknown> };
        android?: { adaptiveIcon?: { backgroundColor?: string } };
        plugins?: Array<string | [string, Record<string, unknown>]>;
      };
    };
    expect(appJson.expo.primaryColor).toBe("#6246C9");
    expect(appJson.expo.android?.adaptiveIcon?.backgroundColor).toBe("#6246C9");
    expect(appJson.expo.ios?.infoPlist?.NSFaceIDUsageDescription).toBe("用于通过面容 ID 快速解锁 Memento");

    const splashPlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-splash-screen") as
      | [string, { backgroundColor?: string; dark?: { backgroundColor?: string } }]
      | undefined;
    expect(splashPlugin?.[1]?.backgroundColor).toBe("#F7F9FC");
    expect(splashPlugin?.[1]?.dark?.backgroundColor).toBe("#10121B");

    const notifPlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-notifications") as
      | [string, { color?: string }]
      | undefined;
    expect(notifPlugin?.[1]?.color).toBe("#6246C9");

    const appJsonSrc = readFileSync(join(__dirname, "../app.json"), "utf8");
    expect(appJsonSrc).not.toContain("#F6F5FB");
    expect(appJsonSrc).not.toContain("#0B0B12");

    if (process.env.MEMENTO_VERIFY_PREBUILD === "1") {
      const androidColorsPath = join(__dirname, "../android/app/src/main/res/values/colors.xml");
      if (existsSync(androidColorsPath)) {
        const colorsXml = readFileSync(androidColorsPath, "utf8");
        expect(colorsXml).toContain("#F7F9FC");
        expect(colorsXml).toContain('<color name="colorPrimary">#6246C9</color>');
      }
      const androidNightColorsPath = join(__dirname, "../android/app/src/main/res/values-night/colors.xml");
      if (existsSync(androidNightColorsPath)) {
        const nightColorsXml = readFileSync(androidNightColorsPath, "utf8");
        expect(nightColorsXml).toContain("#10121B");
      }
      const infoPlistPath = join(__dirname, "../ios/Memento/Info.plist");
      if (existsSync(infoPlistPath)) {
        const infoPlist = readFileSync(infoPlistPath, "utf8");
        expect(infoPlist).toContain("用于通过面容 ID 快速解锁 Memento");
      }
    }

    const liveActivitySrc = readFileSync(
      join(__dirname, "../targets/MementoLiveActivity/MementoLiveActivity.swift"),
      "utf8",
    );
    expect(liveActivitySrc).not.toMatch(/URL\(string:[^)]+\)!/);
    expect(liveActivitySrc).toContain("addingPercentEncoding");
    expect(liveActivitySrc).toContain("@Environment(\\.colorScheme)");
    expect(liveActivitySrc).toContain("formatElapsed");
    expect(liveActivitySrc).not.toContain("width: 42");
  });
});
