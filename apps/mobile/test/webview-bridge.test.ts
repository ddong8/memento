import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeState = vi.hoisted(() => {
  const files = new Map<string, string>();
  const secure = new Map<string, { value: string; options?: unknown }>();
  const settingsCalls: Array<Record<string, unknown>> = [];
  const secureSetSpy = vi.fn(async (key: string, value: string, options?: unknown) => {
    secure.set(key, { value, options });
  });
  const secureGetSpy = vi.fn(async (key: string) => secure.get(key)?.value ?? null);
  const secureDeleteSpy = vi.fn(async (key: string) => {
    secure.delete(key);
  });
  return {
    os: "ios" as "ios" | "android",
    files,
    secure,
    settingsCalls,
    secureSetSpy,
    secureGetSpy,
    secureDeleteSpy,
  };
});

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return nativeState.os;
    },
    select: <T,>(obj: Record<string, T>) => obj[nativeState.os] ?? obj.default,
  },
  Alert: { alert: vi.fn() },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Linking: { getInitialURL: vi.fn(async () => null), addEventListener: vi.fn(() => ({ remove: vi.fn() })), openURL: vi.fn(async () => {}) },
  Settings: {
    set: (payload: Record<string, unknown>) => {
      nativeState.settingsCalls.push(payload);
    },
  },
  useColorScheme: () => "light",
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK: "AFTER_FIRST_UNLOCK",
  setItemAsync: nativeState.secureSetSpy,
  getItemAsync: nativeState.secureGetSpy,
  deleteItemAsync: nativeState.secureDeleteSpy,
}));

vi.mock("expo-file-system", () => {
  class MockDirectory {
    readonly path: string;
    constructor(...parts: Array<string | { path: string }>) {
      this.path = parts.map((p) => (typeof p === "string" ? p : p.path)).join("/");
    }
    get exists(): boolean {
      const prefix = `${this.path}/`;
      for (const k of nativeState.files.keys()) {
        if (k.startsWith(prefix)) return true;
      }
      return false;
    }
    create(): void {}
    delete(): void {
      const prefix = `${this.path}/`;
      for (const k of [...nativeState.files.keys()]) {
        if (k.startsWith(prefix)) nativeState.files.delete(k);
      }
    }
  }
  class MockFile {
    readonly path: string;
    constructor(...parts: Array<string | { path: string }>) {
      this.path = parts.map((p) => (typeof p === "string" ? p : p.path)).join("/");
    }
    get exists(): boolean {
      return nativeState.files.has(this.path);
    }
    write(content: string): void {
      nativeState.files.set(this.path, content);
    }
    async text(): Promise<string> {
      return nativeState.files.get(this.path) ?? "";
    }
    delete(): void {
      nativeState.files.delete(this.path);
    }
  }
  return {
    Paths: { document: { path: "/mock-doc" } },
    Directory: MockDirectory,
    File: MockFile,
  };
});

vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationReceivedListener: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  getPermissionsAsync: vi.fn(async () => ({ status: "denied" })),
  requestPermissionsAsync: vi.fn(async () => ({ status: "denied" })),
  AndroidImportance: { MAX: 5 },
}));

import { ApiError, describeError, readApiErrorMessage } from "../src/lib/api";
import { getMobileDiagEntries, logMobileDiag, logMobileDiagIfUnexpected, mobileDiagLogger, resetMobileDiagState } from "../src/lib/diag-log";
import {
  clearLocalSnapshots,
  loadLocalSnapshot,
  loadPersistedThemeSnapshot,
  saveLocalSnapshot,
  savePersistedThemeSnapshot,
  SNAPSHOT_CONVOS_KEY,
  SNAPSHOT_THEME_KEY,
  syncCredentialsToNative,
} from "../src/lib/session";
import { NATIVE_CREDENTIAL_KEYCHAIN_SERVICE, NATIVE_TOKEN_KEYCHAIN_KEY, validateAuthSessionSummary } from "../src/lib/session-helpers";
import { getTheme } from "../src/lib/theme";
import {
  advanceFeedCursor,
  areThemeSnapshotsEqual,
  blendColorWithBlack,
  buildSinglePathNavigationScript,
  computeIosKeyboardHeight,
  computeTabBarBottom,
  computeTabBarInset,
  extractNotificationTargetUrl,
  FAST_RECOVERY_BASE_MS,
  FOREGROUND_FEED_POLL_FALLBACK_MS,
  FOREGROUND_FEED_POLL_HEALTHY_MS,
  FULL_TAB_BAR_HEIGHT,
  handleWebShellForegroundResume,
  isAllowedExternalUrl,
  isAllowedTopFrameBuiltInUrl,
  isTabBarHidden,
  isTrustedWebViewOrigin,
  matchTabForPath,
  MAX_FAST_RECOVERY_ATTEMPTS,
  MEMENTO_WEBVIEW_STATIC_PROPS,
  nextMonotonicLiveActivitySeq,
  normalizeThemeSnapshot,
  OFFLINE_PROBE_INTERVAL_MS,
  parseCssRgbColor,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
  probeOriginReachable,
  resolveNotifyFeedPollIntervalMs,
  resolveStatusBarSpacerBg,
  shouldIgnoreWebViewError,
  shouldTreatHttpErrorAsFatal,
  startOfflineRecoveryTimer,
  TAB_BAR_TOP_CLEARANCE,
  type PersistedThemeSnapshot,
} from "../src/lib/webview-bridge";

const require = createRequire(import.meta.url);

describe("mobile WebView bridge security, deep links, and native contracts", () => {
  beforeEach(() => {
    nativeState.os = "ios";
    nativeState.files.clear();
    nativeState.secure.clear();
    nativeState.settingsCalls.length = 0;
    nativeState.secureSetSpy.mockClear();
    nativeState.secureGetSpy.mockClear();
    nativeState.secureDeleteSpy.mockClear();
    resetMobileDiagState();
    mobileDiagLogger.setSink(null);
  });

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

  it("persists snapshots to expo-file-system (never SecureStore), syncs iOS Keychain without plaintext UserDefaults tokens, and verifies WebView security defaults", async () => {
    const script = buildSinglePathNavigationScript("https://mem.ihasy.com/ask?id=42");
    expect(script).toContain("__memento_navigate");
    expect(script).toContain("https://mem.ihasy.com/ask?id=42");
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.mediaCapturePermissionGrantType).toBe("prompt");
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.startInLoadingState).toBe(true);

    // 1) Offline snapshots persist to expo-file-system document dir (never SecureStore.setItemAsync)
    await saveLocalSnapshot(SNAPSHOT_CONVOS_KEY, [{ id: "c1", title: "会话一", time: "10:00" }]);
    expect(nativeState.secureSetSpy).not.toHaveBeenCalled();
    expect(await loadLocalSnapshot(SNAPSHOT_CONVOS_KEY)).toEqual([{ id: "c1", title: "会话一", time: "10:00" }]);

    // 2) clearLocalSnapshots wipes both document files and legacy SecureStore entries
    await clearLocalSnapshots();
    expect(await loadLocalSnapshot(SNAPSHOT_CONVOS_KEY)).toBeNull();
    expect(nativeState.secureDeleteSpy).toHaveBeenCalledWith(SNAPSHOT_CONVOS_KEY);

    // 3) syncCredentialsToNative writes JWT to iOS Keychain (AFTER_FIRST_UNLOCK) and wipes plaintext UserDefaults token
    await syncCredentialsToNative("https://mem.ihasy.com/", "jwt-secret-123", { triggerSync: true });
    expect(nativeState.secureSetSpy).toHaveBeenCalledWith(NATIVE_TOKEN_KEYCHAIN_KEY, "jwt-secret-123", {
      keychainService: NATIVE_CREDENTIAL_KEYCHAIN_SERVICE,
      keychainAccessible: "AFTER_FIRST_UNLOCK",
    });
    expect(nativeState.settingsCalls.at(-1)).toMatchObject({
      memento_server: "https://mem.ihasy.com",
      memento_token: "",
    });
    expect(typeof nativeState.settingsCalls.at(-1)?.memento_cred_sync_ts).toBe("string");

    // 4) Clearing token deletes from Keychain rather than leaving stale JWT behind
    await syncCredentialsToNative("https://mem.ihasy.com/", null);
    expect(nativeState.secureDeleteSpy).toHaveBeenCalledWith(NATIVE_TOKEN_KEYCHAIN_KEY, {
      keychainService: NATIVE_CREDENTIAL_KEYCHAIN_SERVICE,
      keychainAccessible: "AFTER_FIRST_UNLOCK",
    });
  });

  it("integrates @memento/core diagnostic logger, API error envelope parsing, and AuthSessionSummary validation", async () => {
    const lines: string[] = [];
    mobileDiagLogger.setSink((line) => lines.push(line));
    expect(logMobileDiag("session.test", new Error("Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig123456"), { token: "raw-secret" })).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[mobile:diag]");
    expect(lines[0]).not.toContain("raw-secret");
    expect(lines[0]).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(getMobileDiagEntries()).toHaveLength(1);

    // Benign AbortError stays silent via logMobileDiagIfUnexpected
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(logMobileDiagIfUnexpected("notify.feed_poll", abortErr)).toBe(false);

    // Shared @memento/core API error extraction handles FastAPI validation arrays and business detail strings
    const validationRes = new Response(
      JSON.stringify({ detail: [{ type: "string_too_short", loc: ["body", "password"], msg: "String should have at least 8 characters" }] }),
      { status: 422, headers: { "content-type": "application/json" } },
    );
    expect(await readApiErrorMessage(validationRes, "fallback")).toBe("password: String should have at least 8 characters");
    expect(describeError(new ApiError("bad request", 400))).toBe("bad request");
    expect(describeError({ detail: "账号已禁用" })).toBe("账号已禁用");

    // AuthSessionSummary contract guard
    expect(validateAuthSessionSummary({ user_id: "u1", role: "member", scope: "full" })).toEqual({
      user_id: "u1",
      role: "member",
      scope: "full",
    });
    expect(validateAuthSessionSummary({ user_id: "u1", role: "invalid", scope: "full" })).toBeNull();
    expect(validateAuthSessionSummary({ user_id: "u1", role: "member", scope: "unknown_scope" })).toBeNull();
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
    expect(FOREGROUND_FEED_POLL_HEALTHY_MS).toBe(300_000);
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
        webViewLoaded: true,
        webViewErrored: false,
      }),
    ).toBe(FOREGROUND_FEED_POLL_FALLBACK_MS);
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
      expo: {
        version: string;
        primaryColor?: string;
        ios?: { infoPlist?: Record<string, unknown> };
        android?: { permissions?: string[]; adaptiveIcon?: { backgroundColor?: string } };
        plugins?: Array<string | [string, Record<string, unknown>]>;
      };
    };
    expect(appJson.expo.android?.permissions ?? []).not.toContain("android.permission.PACKAGE_USAGE_STATS");
    expect(JSON.stringify(appJson.expo.plugins ?? [])).not.toContain('"usesCleartextTraffic":true');
    expect(JSON.stringify(appJson.expo.plugins ?? [])).not.toContain("enableSceneSupport");
    expect(JSON.stringify(appJson.expo.plugins ?? [])).toContain("./plugins/withAndroidSecurityAndQueries.js");

    // Verify Android network_security_config.xml + weixin <queries> plugin behavior directly
    const androidSecPlugin = require("../plugins/withAndroidSecurityAndQueries.js") as {
      NETWORK_SECURITY_CONFIG_XML: string;
      applyAndroidSecurityAndQueries: (manifest: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain('<base-config cleartextTrafficPermitted="false">');
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain('<domain includeSubdomains="false">localhost</domain>');
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain('<domain includeSubdomains="false">127.0.0.1</domain>');
    expect(androidSecPlugin.NETWORK_SECURITY_CONFIG_XML).toContain('<domain includeSubdomains="true">local</domain>');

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

    const mobilePkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as {
      version: string;
      dependencies?: Record<string, string>;
    };
    expect(appJson.expo.version).toBe(mobilePkg.version);
    // Unused heavy C++ native dependencies must remain excluded to reduce binary size & build time
    expect(mobilePkg.dependencies?.["react-native-reanimated"]).toBeUndefined();
    expect(mobilePkg.dependencies?.["react-native-worklets"]).toBeUndefined();
    expect(mobilePkg.dependencies?.["react-native-gesture-handler"]).toBeUndefined();

    // Splash, theme, and notification colors match unified design tokens; unused FaceID & microphone/speech strings removed
    expect(appJson.expo.primaryColor).toBe("#0071E3");
    expect(appJson.expo.android?.adaptiveIcon?.backgroundColor).toBe("#0071E3");
    expect(appJson.expo.ios?.infoPlist?.NSFaceIDUsageDescription).toBeUndefined();
    expect(appJson.expo.ios?.infoPlist?.NSMicrophoneUsageDescription).toBeUndefined();
    expect(appJson.expo.ios?.infoPlist?.NSSpeechRecognitionUsageDescription).toBeUndefined();

    // Android R8 minification, resource shrinking, legacy packaging, bundle compression, Fresco decoder pruning & ProGuard keep rules
    const buildPropsPlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-build-properties") as
      | [
          string,
          {
            android?: {
              enableMinifyInReleaseBuilds?: boolean;
              enableShrinkResourcesInReleaseBuilds?: boolean;
              useLegacyPackaging?: boolean;
              enableBundleCompression?: boolean;
              gifEnabled?: boolean;
              webpEnabled?: boolean;
              webpAnimated?: boolean;
              extraProguardRules?: string;
            };
          },
        ]
      | undefined;
    expect(buildPropsPlugin?.[1]?.android?.enableMinifyInReleaseBuilds).toBe(true);
    expect(buildPropsPlugin?.[1]?.android?.enableShrinkResourcesInReleaseBuilds).toBe(true);
    expect(buildPropsPlugin?.[1]?.android?.useLegacyPackaging).toBe(true);
    expect(buildPropsPlugin?.[1]?.android?.enableBundleCompression).toBe(true);
    expect(buildPropsPlugin?.[1]?.android?.gifEnabled).toBe(false);
    expect(buildPropsPlugin?.[1]?.android?.webpEnabled).toBe(false);
    expect(buildPropsPlugin?.[1]?.android?.webpAnimated).toBe(false);
    const proguard = buildPropsPlugin?.[1]?.android?.extraProguardRules ?? "";
    expect(proguard).toContain("com.ihasy.memento.**");
    expect(proguard).toContain("com.reactnativecommunity.webview.**");
    expect(proguard).toContain("@android.webkit.JavascriptInterface");
    expect(proguard).toContain("@com.facebook.react.bridge.ReactMethod");
    expect(proguard).toContain("expo.modules.**");
    expect(proguard).toContain("com.facebook.react.turbomodule.**");
    expect(proguard).toContain("androidx.core.content.FileProvider");
    expect(proguard).toContain("-dontwarn okhttp3.**");

    // Optimized ProGuard plugin is registered and idempotently upgrades proguard-android.txt -> proguard-android-optimize.txt
    expect(JSON.stringify(appJson.expo.plugins ?? [])).toContain("./plugins/withAndroidReleaseOptimize.js");
    const releaseOptPlugin = require("../plugins/withAndroidReleaseOptimize.js") as {
      enableOptimizedProguard: (contents: string) => string;
    };
    const sampleBuildGradle = 'proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"';
    const optimizedGradle = releaseOptPlugin.enableOptimizedProguard(sampleBuildGradle);
    expect(optimizedGradle).toBe(
      'proguardFiles getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"',
    );
    expect(releaseOptPlugin.enableOptimizedProguard(optimizedGradle)).toBe(optimizedGradle);

    const splashPlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-splash-screen") as
      | [string, { backgroundColor?: string; dark?: { backgroundColor?: string } }]
      | undefined;
    expect(splashPlugin?.[1]?.backgroundColor).toBe(getTheme("light").bg);
    expect(splashPlugin?.[1]?.dark?.backgroundColor).toBe(getTheme("dark").bg);

    const notifPlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-notifications") as
      | [string, { color?: string }]
      | undefined;
    expect(notifPlugin?.[1]?.color).toBe("#0071E3");

    // Disable auto-injected unused English Face ID & microphone permissions in app.json plugins
    const secureStorePlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-secure-store") as
      | [string, { faceIDPermission?: boolean }]
      | undefined;
    expect(secureStorePlugin?.[1]?.faceIDPermission).toBe(false);

    const cameraPlugin = appJson.expo.plugins?.find((p) => Array.isArray(p) && p[0] === "expo-camera") as
      | [string, { microphonePermission?: boolean; recordAudioAndroid?: boolean }]
      | undefined;
    expect(cameraPlugin?.[1]?.microphonePermission).toBe(false);
    expect(cameraPlugin?.[1]?.recordAudioAndroid).toBe(false);

    // `android/` and `ios/` are gitignored Expo prebuild outputs (only assert when `MEMENTO_VERIFY_PREBUILD=1`).
    if (process.env.MEMENTO_VERIFY_PREBUILD === "1") {
      const manifestPath = join(__dirname, "../android/app/src/main/AndroidManifest.xml");
      if (existsSync(manifestPath)) {
        expect(readFileSync(manifestPath, "utf8")).not.toContain("PACKAGE_USAGE_STATS");
      }
      const infoPlistPath = join(__dirname, "../ios/Memento/Info.plist");
      if (existsSync(infoPlistPath)) {
        const infoPlist = readFileSync(infoPlistPath, "utf8");
        expect(infoPlist).toMatch(/<key>CFBundleShortVersionString<\/key>\s*<string>\d+\.\d+\.\d+<\/string>/);
        expect(infoPlist).not.toContain("NSFaceIDUsageDescription");
      }
      const appDelegatePath = join(__dirname, "../ios/Memento/AppDelegate.swift");
      if (existsSync(appDelegatePath)) {
        const appDelegate = readFileSync(appDelegatePath, "utf8");
        expect(appDelegate).toContain("import Security");
        expect(appDelegate).toContain("kSecAttrAccessibleAfterFirstUnlock");
        expect(appDelegate).toContain("readAuthToken()");
      }
    }

    // Native iOS Swift Live Activity plugin & widget target security boundary checks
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
    expect(pluginSrc).toContain("shouldSkipContentUpdate(");
    expect(pluginSrc).toContain("pollIntervalSseHealthySec: TimeInterval = 30.0");
    expect(pluginSrc).toContain("pollIntervalFallbackSec: TimeInterval = 8.0");
    expect(pluginSrc).toContain("memento_web_sse_healthy");
    expect(pluginSrc).toContain("memento_cred_sync_ts");
    expect(pluginSrc).not.toContain("func applicationDidBecomeActive(");
    expect(pluginSrc).toContain("cachedPushToStartToken");
    expect(pluginSrc).toContain("memento_live_activity_queue");
    expect(pluginSrc).toContain("lastHandledCmdSeq");
    expect(pluginSrc).toContain("purgeStalePersistedCommands()");
    expect(pluginSrc.indexOf("purgeStalePersistedCommands()")).toBeLessThan(
      pluginSrc.indexOf("UserDefaults.didChangeNotification"),
    );
    expect(pluginSrc).toContain("UIApplication.didBecomeActiveNotification");
    expect(pluginSrc).toContain("beginBackgroundTask(");
    expect(pluginSrc).not.toContain('currentStep.contains("完成")');

    // iOS battery hygiene: stop pollTimer on resign-active (never accelerate to 8s in background),
    // re-schedule cleanly on didBecomeActive, and dirty-check Memento UserDefaults snapshot before Keychain/JSON work
    const resignMatch = pluginSrc.match(/@objc private func onAppWillResignActive\(\)\s*\{[\s\S]*?\n  \}/);
    expect(resignMatch).not.toBeNull();
    expect(resignMatch![0]).toContain("stopPollTimer()");
    expect(resignMatch![0]).toContain("isForegroundActive = false");
    expect(resignMatch![0]).not.toContain("reschedulePollTimerIfNeeded()");

    const activeMatch = pluginSrc.match(/@objc private func onAppDidBecomeActive\(\)\s*\{[\s\S]*?\n  \}/);
    expect(activeMatch).not.toBeNull();
    expect(activeMatch![0]).toContain("isForegroundActive = true");
    expect(activeMatch![0]).toContain("reschedulePollTimerIfNeeded()");

    expect(pluginSrc).toContain("private struct DefaultsSnapshot: Equatable");
    const defaultsChangedMatch = pluginSrc.match(/@objc private func onDefaultsChanged\(\)\s*\{[\s\S]*?\n  \}/);
    expect(defaultsChangedMatch).not.toBeNull();
    const defaultsBody = defaultsChangedMatch![0];
    expect(defaultsBody).toContain("if prev == snapshot");
    expect(defaultsBody.indexOf("if prev == snapshot")).toBeLessThan(defaultsBody.indexOf("readAuthToken()"));
    expect(defaultsBody.indexOf("if prev == snapshot")).toBeLessThan(defaultsBody.indexOf("JSONSerialization.jsonObject"));

    // Startup re-attaches observeActivityPushToken for pre-existing Live Activities and retries failed activityPushTokens on credential sync
    const setupObserversMatch = pluginSrc.match(/private func setupTokenObservers\(\)\s*\{[\s\S]*?\n  \}/);
    expect(setupObserversMatch).not.toBeNull();
    expect(setupObserversMatch![0]).toContain("for activity in Activity<MementoTaskAttributes>.activities");
    expect(setupObserversMatch![0]).toContain("self.observeActivityPushToken(activity)");
    expect(pluginSrc).toContain("pendingActivityPushTokens");
    expect(pluginSrc).toContain("cacheAndUploadActivityPushToken(");
    expect(pluginSrc).toContain("flushCachedActivityPushTokensIfReady()");
    expect(defaultsBody).toContain("flushCachedActivityPushTokensIfReady()");

    // PairScanner handles cold-start permission === null race via didAutoRequestRef + [visible, permission] deps
    const pairScannerSrc = readFileSync(join(__dirname, "../src/components/PairScanner.tsx"), "utf8");
    expect(pairScannerSrc).toContain("didAutoRequestRef");
    expect(pairScannerSrc).toContain("didAutoRequestRef.current = false");
    expect(pairScannerSrc).toContain("}, [visible, permission]);");

    const liveActivitySrc = readFileSync(
      join(__dirname, "../targets/MementoLiveActivity/MementoLiveActivity.swift"),
      "utf8",
    );
    expect(liveActivitySrc).not.toMatch(/URL\(string:[^)]+\)!/);
    expect(liveActivitySrc).toContain("addingPercentEncoding");
    expect(liveActivitySrc).toContain("@Environment(\\.colorScheme)");
    expect(liveActivitySrc).toContain("formatElapsed");
    // Apple Studio Daylight / Graphite Dark palette (no legacy purple tokens)
    expect(liveActivitySrc).toContain("red: 28.0 / 255.0, green: 28.0 / 255.0, blue: 30.0 / 255.0");
    expect(liveActivitySrc).toContain("red: 245.0 / 255.0, green: 245.0 / 255.0, blue: 247.0 / 255.0");
    expect(liveActivitySrc).toContain("red: 112.0 / 255.0, green: 188.0 / 255.0, blue: 255.0 / 255.0");
    expect(liveActivitySrc).not.toContain("red: 124.0 / 255.0");
    expect(liveActivitySrc).not.toContain("red: 167.0 / 255.0");
    expect(liveActivitySrc).not.toContain("red: 11.0 / 255.0");
    // Open-ended count-up timer past 8 hours (never capped at addingTimeInterval(28800) / 8:00:00)
    expect(liveActivitySrc).not.toContain("addingTimeInterval(28800)");
    expect(liveActivitySrc).not.toContain("timerInterval:");
    expect(liveActivitySrc).toContain("Text(startDate, style: .timer)");
    expect(liveActivitySrc).toContain("min(Date(), Date(timeIntervalSince1970: context.attributes.startedAtEpoch))");
    expect(pluginSrc).toContain("needsStaleRefresh");
    expect(pluginSrc).toContain("min(act.attributes.startedAtEpoch, startedAt)");
    expect(pluginSrc).toContain("Date().addingTimeInterval(3600)");
  });

  it("computes safe-area tab bar insets accurately and dims overlay status-bar colors", () => {
    // iOS: clears Home Indicator on Face ID models (max(16, round(inset * 0.56))) and leaves 10pt on non-bezel devices
    expect(computeTabBarBottom(0, "ios")).toBe(10);
    expect(computeTabBarBottom(21, "ios")).toBe(16);
    expect(computeTabBarBottom(34, "ios")).toBe(19);
    // Android: clears OS gesture / 3-button navigation bars with +6dp breathing room
    expect(computeTabBarBottom(0, "android")).toBe(8);
    expect(computeTabBarBottom(6, "android")).toBe(12);
    expect(computeTabBarBottom(24, "android")).toBe(30);
    expect(computeTabBarBottom(48, "android")).toBe(54);

    // Non-hidden inset includes TAB_BAR_TOP_CLEARANCE (8pt) so Web composer (inset - 2px) keeps a crisp 6px gap
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: false, platform: "ios" })).toBe(
      FULL_TAB_BAR_HEIGHT + 19 + TAB_BAR_TOP_CLEARANCE,
    );
    expect(computeTabBarInset({ insetBottom: 48, keyboardVisible: false, platform: "android" })).toBe(
      FULL_TAB_BAR_HEIGHT + 54 + TAB_BAR_TOP_CLEARANCE,
    );
    expect(computeTabBarInset({ insetBottom: 0, keyboardVisible: false, platform: "android" })).toBe(
      FULL_TAB_BAR_HEIGHT + 8 + TAB_BAR_TOP_CLEARANCE,
    );
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: true, platform: "ios" })).toBe(0);
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: false, hidden: true, platform: "ios" })).toBe(0);

    expect(parseCssRgbColor("#fff")).toEqual([255, 255, 255]);
    expect(parseCssRgbColor("#15131F")).toEqual([21, 19, 31]);
    expect(parseCssRgbColor("rgba(98, 70, 201, 0.4)")).toEqual([98, 70, 201]);
    expect(parseCssRgbColor("invalid")).toBeNull();

    expect(blendColorWithBlack("#FFFFFF", 0.55)).toBe("#737373");
    expect(blendColorWithBlack("#15131F", 0.5)).toBe("#0b0a10");
    expect(blendColorWithBlack("rgb(200, 100, 50)", 0.5)).toBe("#643219");
    expect(blendColorWithBlack("invalid", 0.55)).toBe("#111113");

    // WebShell invariants: SSE starts unhealthy until Web confirms, direct /ask cold start, unified AppState listener,
    // frozen beforeContentLoaded script (never rebuilt on keyboard/tabBarLayout/token changes), and offline recovery hooks
    const webShellSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(webShellSrc).toContain("webSseHealthyRef = useRef(false)");
    expect(webShellSrc).not.toContain("webSseHealthyRef = useRef(true)");
    expect(webShellSrc).not.toContain("webSseHealthyRef.current = true;");
    expect(webShellSrc).not.toContain("/auth/handoff#token=");
    expect(webShellSrc).not.toContain('AppState.addEventListener("change"');
    expect(webShellSrc).toContain("subscribeForegroundResume");
    expect(webShellSrc).toContain("handleWebShellForegroundResume(");
    expect(webShellSrc).toContain("startOfflineRecoveryTimer(");
    expect(webShellSrc).toContain("injectedJavaScriptBeforeContentLoaded={frozenBeforeContentLoadedScript}");
    expect(webShellSrc).toMatch(/frozenBeforeContentLoadedScript = useMemo\([\s\S]*?\}, \[origin, hasToken\]\);/);
    expect(webShellSrc).toContain("hideSplashOnce()");

    // Theme tokens align with Apple-inspired design palette (light #FFFFFF, dark #1C1C1E, Apple blue #0066CC/#0071E3/#70BCFF, semantic info)
    expect(getTheme("light").bg).toBe("#FFFFFF");
    expect(getTheme("dark").bg).toBe("#1C1C1E");
    expect(getTheme("light").accent).toBe("#0066CC");
    expect(getTheme("light").accentPrimary).toBe("#0071E3");
    expect(getTheme("light").success).toBe("#007D4F");
    expect(getTheme("dark").accent).toBe("#70BCFF");
    expect(getTheme("dark").accentPrimary).toBe("#0071E3");
    expect(getTheme("light").info).toBe("#0071A4");
    expect(getTheme("dark").info).toBe("#64D2FF");
  });

  it("recovers from offline error-page deadlock on foreground resume and probes /health gently after fast retries exhaust", async () => {
    // 1) Foreground resume while webViewErroredRef === true resets recoveryAttempts to 0 and immediately reconnects
    let attempts = MAX_FAST_RECOVERY_ATTEMPTS;
    const reconnectSpy = vi.fn();
    const recoverProcessSpy = vi.fn();
    const clearPendingSpy = vi.fn();

    const resumeRes = handleWebShellForegroundResume({
      pendingProcessRecovery: false,
      webViewErrored: true,
      currentOrigin: "https://mem.ihasy.com",
      nextRouteWebOrigin: "https://mem.ihasy.com",
      clearPendingProcessRecovery: clearPendingSpy,
      recoverWebViewProcess: recoverProcessSpy,
      resetRecoveryAttempts: () => {
        attempts = 0;
      },
      reconnect: reconnectSpy,
    });
    expect(resumeRes).toBe("reconnected");
    expect(attempts).toBe(0);
    expect(reconnectSpy).toHaveBeenCalledTimes(1);
    expect(recoverProcessSpy).not.toHaveBeenCalled();

    // If route probe already switched to a new origin, skip redundant reload on the old WebView (React remounts via key={origin})
    attempts = 3;
    reconnectSpy.mockClear();
    const switchedRes = handleWebShellForegroundResume({
      pendingProcessRecovery: false,
      webViewErrored: true,
      currentOrigin: "http://192.168.1.50:8770",
      nextRouteWebOrigin: "https://mem.ihasy.com",
      clearPendingProcessRecovery: clearPendingSpy,
      recoverWebViewProcess: recoverProcessSpy,
      resetRecoveryAttempts: () => {
        attempts = 0;
      },
      reconnect: reconnectSpy,
    });
    expect(switchedRes).toBe("origin-switched");
    expect(attempts).toBe(0);
    expect(reconnectSpy).not.toHaveBeenCalled();

    // 2) probeOriginReachable issues lightweight GET /health with cache: "no-store" and handles ok / 502 / network error
    const fetchMock = vi
      .fn<(input: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response('{"status":"ok"}', { status: 200 }))
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockRejectedValueOnce(new Error("offline"));

    expect(await probeOriginReachable("https://mem.ihasy.com/", { fetchImpl: fetchMock })).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://mem.ihasy.com/health",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(await probeOriginReachable("https://mem.ihasy.com", { fetchImpl: fetchMock })).toBe(false);
    expect(await probeOriginReachable("https://mem.ihasy.com", { fetchImpl: fetchMock })).toBe(false);

    // 3) startOfflineRecoveryTimer runs fast retry when attempts < 3, then gentle 15s /health probes when exhausted,
    //    auto-recovering when reachable and stopping completely when backgrounded/disposed
    vi.useFakeTimers();
    try {
      let currentAttempts = 0;
      let foreground = true;
      let errored = true;
      const fastReconnect = vi.fn();
      const probeMock = vi.fn<() => Promise<boolean>>();

      // Fast retry at 2.5s (attempt 0 -> 1)
      const stopFast = startOfflineRecoveryTimer({
        getRecoveryAttempts: () => currentAttempts,
        incrementRecoveryAttempts: () => {
          currentAttempts += 1;
        },
        resetRecoveryAttempts: () => {
          currentAttempts = 0;
        },
        isForegroundActive: () => foreground,
        isErrored: () => errored,
        isRecovering: () => false,
        probeReachable: probeMock,
        reconnect: fastReconnect,
      });
      vi.advanceTimersByTime(FAST_RECOVERY_BASE_MS - 1);
      expect(fastReconnect).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(fastReconnect).toHaveBeenCalledTimes(1);
      expect(currentAttempts).toBe(1);
      expect(probeMock).not.toHaveBeenCalled();
      stopFast();

      // Once 3 fast retries exhaust, gentle 15s reachability probe runs while foregrounded & errored
      currentAttempts = MAX_FAST_RECOVERY_ATTEMPTS;
      fastReconnect.mockClear();
      probeMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      const stopProbe = startOfflineRecoveryTimer({
        getRecoveryAttempts: () => currentAttempts,
        incrementRecoveryAttempts: () => {
          currentAttempts += 1;
        },
        resetRecoveryAttempts: () => {
          currentAttempts = 0;
        },
        isForegroundActive: () => foreground,
        isErrored: () => errored,
        isRecovering: () => false,
        probeReachable: probeMock,
        reconnect: fastReconnect,
      });

      // 1st probe at 15s -> still offline -> does not reconnect yet, schedules next 15s probe
      await vi.advanceTimersByTimeAsync(OFFLINE_PROBE_INTERVAL_MS);
      expect(probeMock).toHaveBeenCalledTimes(1);
      expect(fastReconnect).not.toHaveBeenCalled();

      // 2nd probe at 30s -> reachable -> resets recoveryAttempts to 0 and triggers reconnect automatically!
      await vi.advanceTimersByTimeAsync(OFFLINE_PROBE_INTERVAL_MS);
      expect(probeMock).toHaveBeenCalledTimes(2);
      expect(currentAttempts).toBe(0);
      expect(fastReconnect).toHaveBeenCalledTimes(1);
      stopProbe();

      // Backgrounding / cleanup stops probe immediately so zero probes run in background
      currentAttempts = MAX_FAST_RECOVERY_ATTEMPTS;
      probeMock.mockClear();
      fastReconnect.mockClear();
      const stopOnBg = startOfflineRecoveryTimer({
        getRecoveryAttempts: () => currentAttempts,
        incrementRecoveryAttempts: () => {
          currentAttempts += 1;
        },
        resetRecoveryAttempts: () => {
          currentAttempts = 0;
        },
        isForegroundActive: () => foreground,
        isErrored: () => errored,
        isRecovering: () => false,
        probeReachable: probeMock,
        reconnect: fastReconnect,
      });
      foreground = false;
      stopOnBg();
      await vi.advanceTimersByTimeAsync(OFFLINE_PROBE_INTERVAL_MS * 5);
      expect(probeMock).not.toHaveBeenCalled();
      expect(fastReconnect).not.toHaveBeenCalled();
      errored = false;
      expect(errored).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps every primary and secondary web sub-route to its parent native tab without false prefix matches", () => {
    // AI 执事 (ask)
    expect(matchTabForPath("/ask")).toBe("ask");
    expect(matchTabForPath("/ask/123")).toBe("ask");
    expect(matchTabForPath("/app")).toBe("ask");
    expect(matchTabForPath("/app/")).toBe("ask");
    expect(matchTabForPath("/studio")).toBe("ask");
    expect(matchTabForPath("/studio/ep-1")).toBe("ask");
    expect(matchTabForPath("/conversations")).toBe("ask");
    expect(matchTabForPath("/conversations/conv-42")).toBe("ask");

    // 认知大脑 (memory)
    expect(matchTabForPath("/memory")).toBe("memory");
    expect(matchTabForPath("/memory/persona")).toBe("memory");
    expect(matchTabForPath("/skills")).toBe("memory");
    expect(matchTabForPath("/skills/demo")).toBe("memory");
    expect(matchTabForPath("/search")).toBe("memory");
    expect(matchTabForPath("/search?q=memento")).toBe("memory");
    expect(matchTabForPath("/documents")).toBe("memory");
    expect(matchTabForPath("/documents/doc-99")).toBe("memory");
    expect(matchTabForPath("/tools")).toBe("memory");
    expect(matchTabForPath("/tools/claude-code")).toBe("memory");

    // 作息节律 (daily)
    expect(matchTabForPath("/daily")).toBe("daily");
    expect(matchTabForPath("/daily/2026-12-22")).toBe("daily");

    // 工作待办 & 任务与资产 (inbox)
    expect(matchTabForPath("/inbox")).toBe("inbox");
    expect(matchTabForPath("/tasks")).toBe("inbox");
    expect(matchTabForPath("/tasks/run-1")).toBe("inbox");
    expect(matchTabForPath("/plans")).toBe("inbox");
    expect(matchTabForPath("/plans/plan-7?tab=log")).toBe("inbox");
    expect(matchTabForPath("/projects")).toBe("inbox");
    expect(matchTabForPath("/projects/memento")).toBe("inbox");
    expect(matchTabForPath("/plugins")).toBe("inbox");
    expect(matchTabForPath("/plugins/filmkit")).toBe("inbox");

    // 个人中心 & 系统设备 (profile)
    expect(matchTabForPath("/profile")).toBe("profile");
    expect(matchTabForPath("/profile?tab=devices")).toBe("profile");
    expect(matchTabForPath("/devices")).toBe("profile");
    expect(matchTabForPath("/devices/mac-1")).toBe("profile");
    expect(matchTabForPath("/collector")).toBe("profile");
    expect(matchTabForPath("/collector/logs")).toBe("profile");
    expect(matchTabForPath("/status")).toBe("profile");
    expect(matchTabForPath("/admin")).toBe("profile");
    expect(matchTabForPath("/admin/users")).toBe("profile");

    // Public/auth routes & partial-prefix non-matches return null
    expect(matchTabForPath("/auth/login")).toBeNull();
    expect(matchTabForPath("/s/share-token")).toBeNull();
    expect(matchTabForPath("/applet")).toBeNull();
    expect(matchTabForPath("/planner")).toBeNull();
    expect(matchTabForPath("")).toBeNull();
  });

  it("hides native floating TabBar and zeroes inset when overlayActive is true, and uses explicit overlay bg for status-bar spacer", () => {
    expect(isTabBarHidden({ keyboardVisible: false, webViewErrored: false, overlayActive: false })).toBe(false);
    expect(isTabBarHidden({ keyboardVisible: true, webViewErrored: false, overlayActive: false })).toBe(true);
    expect(isTabBarHidden({ keyboardVisible: false, webViewErrored: true, overlayActive: false })).toBe(true);
    expect(isTabBarHidden({ keyboardVisible: false, webViewErrored: false, overlayActive: true })).toBe(true);

    // TabBar inset collapses to 0 when a Web overlay / fullscreen viewer is active
    expect(computeTabBarInset({ insetBottom: 34, keyboardVisible: false, overlayActive: true, platform: "ios" })).toBe(0);
    expect(computeTabBarInset({ insetBottom: 48, keyboardVisible: false, overlayActive: true, platform: "android" })).toBe(0);

    // Top status bar spacer honors explicit overlayState.bg (e.g. #000000 for fullscreen media) and falls back to dimmed surface
    expect(
      resolveStatusBarSpacerBg({
        baseTopBarBg: "#FFFFFF",
        dark: false,
        overlayState: { active: true, bg: "#000000", dark: true },
      }),
    ).toEqual({ bg: "#000000", statusBarIsLight: true });
    expect(
      resolveStatusBarSpacerBg({
        baseTopBarBg: "#FFFFFF",
        dark: false,
        overlayState: { active: true },
      }),
    ).toEqual({ bg: blendColorWithBlack("#FFFFFF", 0.55), statusBarIsLight: true });
    expect(
      resolveStatusBarSpacerBg({
        baseTopBarBg: "#242426",
        dark: true,
        overlayState: { active: true, bg: "transparent" },
      }),
    ).toEqual({ bg: blendColorWithBlack("#242426", 0.45), statusBarIsLight: true });
    expect(
      resolveStatusBarSpacerBg({
        baseTopBarBg: "#242426",
        dark: true,
        overlayState: null,
      }),
    ).toEqual({ bg: "#242426", statusBarIsLight: true });

    // WebShell wires overlay-driven TabBar hiding, status-bar spacer resolution, and cold-start theme hydration
    const webShellSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(webShellSrc).toContain("isTabBarHidden({ keyboardVisible, webViewErrored, overlayActive })");
    expect(webShellSrc).toContain("resolveStatusBarSpacerBg(");
    expect(webShellSrc).toContain("loadPersistedThemeSnapshot()");
    expect(webShellSrc).toContain("savePersistedThemeSnapshot(");
    expect(webShellSrc).toContain("themeHydrated");

    // iOS UIViewControllerBasedStatusBarAppearance=YES delegates preferredStatusBarStyle to react-native-screens'
    // RNSScreen, so Stack / Stack.Screen must explicitly sync statusBarStyle & statusBarHidden=false alongside <StatusBar>.
    const layoutSrc = readFileSync(join(__dirname, "../src/app/_layout.tsx"), "utf8");
    const loginSrc = readFileSync(join(__dirname, "../src/app/login.tsx"), "utf8");
    expect(layoutSrc).toContain("statusBarStyle");
    expect(layoutSrc).toContain("statusBarHidden: false");
    expect(webShellSrc).toContain("<Stack.Screen options={stackScreenOptions} />");
    expect(webShellSrc).toContain("statusBarStyle: desiredStatusBarStyle, statusBarHidden: false");
    expect(loginSrc).toContain("<Stack.Screen options={stackScreenOptions} />");
    expect(loginSrc).toContain("statusBarStyle, statusBarHidden: false");
  });

  it("round-trips persisted Web theme snapshot via file storage and rejects corrupt or transparent payloads", async () => {
    const sample: PersistedThemeSnapshot = {
      bg: "#242426",
      pageBg: "#1C1C1E",
      surface: "#242426",
      border: "rgba(255, 255, 255, 0.18)",
      accent: "#70BCFF",
      accentSoft: "rgba(112, 188, 255, 0.15)",
      fg: "#E5E5EA",
      dark: true,
      glass: false,
    };

    expect(await loadPersistedThemeSnapshot()).toBeNull();

    await savePersistedThemeSnapshot(sample);
    expect(nativeState.secureSetSpy).not.toHaveBeenCalled();
    expect(await loadPersistedThemeSnapshot()).toEqual(sample);
    expect(areThemeSnapshotsEqual(sample, { ...sample })).toBe(true);
    expect(areThemeSnapshotsEqual(sample, { ...sample, dark: false })).toBe(false);

    // Invalid / transparent / non-boolean / CSS Color 4 (oklch, lab, color, color-mix) payloads are rejected cleanly
    expect(normalizeThemeSnapshot(null)).toBeNull();
    expect(normalizeThemeSnapshot({ bg: "transparent", dark: true })).toBeNull();
    expect(normalizeThemeSnapshot({ bg: "rgba(0, 0, 0, 0)", dark: false })).toBeNull();
    expect(normalizeThemeSnapshot({ bg: "#191D2A", dark: "yes" })).toBeNull();
    expect(normalizeThemeSnapshot({ bg: "oklch(52.5% 0.195 256)", dark: false })).toBeNull();
    expect(
      normalizeThemeSnapshot({
        bg: " #FFFFFF ",
        pageBg: "transparent",
        topBarBg: "#F5F5F7",
        accent: "oklch(52.5% 0.195 256)",
        accentSoft: "rgba(0, 113, 227, 0.09)",
        fg: "color(display-p3 0.2 0.3 0.4)",
        dark: false,
        glass: true,
      }),
    ).toEqual({
      bg: "#FFFFFF",
      topBarBg: "#F5F5F7",
      accentSoft: "rgba(0, 113, 227, 0.09)",
      dark: false,
      glass: true,
    });

    // Clearing local snapshots wipes the persisted theme snapshot as well
    await clearLocalSnapshots();
    expect(await loadPersistedThemeSnapshot()).toBeNull();
    expect(nativeState.secureDeleteSpy).toHaveBeenCalledWith(SNAPSHOT_THEME_KEY);
  });

  it("filters iOS -999 cancel and sub-frame errors, detects fatal main-frame HTTP 5xx, and computes iOS keyboard height accurately", () => {
    const origin = "https://mem.ihasy.com";
    const mainUrl = "https://mem.ihasy.com/ask?id=42";

    // 1) iOS NSURLErrorCancelled (-999) and WebKit policy/plug-in interruptions (102/204) are always ignored
    expect(shouldIgnoreWebViewError({ code: -999, domain: "NSURLErrorDomain", url: mainUrl }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: false })).toBe(true);
    expect(shouldIgnoreWebViewError({ code: 102, domain: "WebKitErrorDomain", url: mainUrl }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);
    expect(shouldIgnoreWebViewError({ code: 204, domain: "WebKitErrorDomain", url: mainUrl }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);

    // 2) Cross-origin iframes, non-http(s) links, and static/API sub-resources are ignored
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://cdn.third-party.example/embed" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);
    expect(shouldIgnoreWebViewError({ code: -1002, url: "mailto:hello@ihasy.com" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://mem.ihasy.com/_next/static/chunk.js" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://mem.ihasy.com/api/files/123" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://mem.ihasy.com/assets/logo.png" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);

    // 3) Same-origin iframe on a different pathname while already loaded or navigable is ignored
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://mem.ihasy.com/s/preview-1", canGoBack: true }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(true);

    // 4) Real main-frame errors (matching pathname, initial load failure, or empty Android error URL) are NOT ignored
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://mem.ihasy.com/ask" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: false })).toBe(false);
    expect(shouldIgnoreWebViewError({ code: -1009, url: "https://mem.ihasy.com/ask?id=42" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: true })).toBe(false);
    expect(shouldIgnoreWebViewError({ code: -2, url: "" }, { expectedOrigin: origin, mainNavigationUrl: mainUrl, initialLoaded: false })).toBe(false);

    // 5) Fatal HTTP 5xx helper catches cold-start and reload 502/503/504 on main document while ignoring 4xx and sub-resources
    expect(
      shouldTreatHttpErrorAsFatal(
        { statusCode: 502, url: "https://mem.ihasy.com/ask" },
        { startUrl: "https://mem.ihasy.com/ask", mainNavigationUrl: "https://mem.ihasy.com/ask", initialLoaded: false, mainFrameLoading: true },
      ),
    ).toBe(true);
    expect(
      shouldTreatHttpErrorAsFatal(
        { statusCode: 503, url: "https://mem.ihasy.com/memory#top" },
        { startUrl: "https://mem.ihasy.com/ask", mainNavigationUrl: "https://mem.ihasy.com/memory", initialLoaded: true, mainFrameLoading: true },
      ),
    ).toBe(true);
    expect(
      shouldTreatHttpErrorAsFatal(
        { statusCode: 404, url: "https://mem.ihasy.com/ask" },
        { startUrl: "https://mem.ihasy.com/ask", mainNavigationUrl: "https://mem.ihasy.com/ask", initialLoaded: false, mainFrameLoading: true },
      ),
    ).toBe(false);
    expect(
      shouldTreatHttpErrorAsFatal(
        { statusCode: 502, url: "https://mem.ihasy.com/api/ask/conversations" },
        { startUrl: "https://mem.ihasy.com/ask", mainNavigationUrl: "https://mem.ihasy.com/ask", initialLoaded: false, mainFrameLoading: true },
      ),
    ).toBe(false);
    expect(
      shouldTreatHttpErrorAsFatal(
        { statusCode: 502, url: "https://mem.ihasy.com/ask?_rsc=abc123" },
        { startUrl: "https://mem.ihasy.com/ask", mainNavigationUrl: "https://mem.ihasy.com/ask", initialLoaded: true, mainFrameLoading: false },
      ),
    ).toBe(false);

    // 6) computeIosKeyboardHeight tracks show, CN candidate bar grow, emoji shrink, and off-screen dismiss cleanly
    expect(computeIosKeyboardHeight({ height: 336, screenY: 516 }, 852)).toBe(336);
    expect(computeIosKeyboardHeight({ height: 380, screenY: 472 }, 852)).toBe(380);
    expect(computeIosKeyboardHeight({ height: 291, screenY: 561 }, 852)).toBe(291);
    expect(computeIosKeyboardHeight({ height: 336, screenY: 852 }, 852)).toBe(0);
    expect(computeIosKeyboardHeight({ height: 336, screenY: 900 }, 852)).toBe(0);
    expect(computeIosKeyboardHeight({ height: 300 }, 852)).toBe(300);
    expect(computeIosKeyboardHeight(null, 852)).toBe(0);

    // 7) Verify WebShell wires all reliability & perf guards cleanly
    const webShellSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(webShellSrc).not.toContain("UIManager");
    expect(webShellSrc).not.toContain("setLayoutAnimationEnabledExperimental");
    expect(webShellSrc).not.toContain("LayoutAnimation");
    expect(webShellSrc).toContain('"keyboardWillChangeFrame"');
    expect(webShellSrc).toContain("computeIosKeyboardHeight(");
    expect(webShellSrc).toContain("setPage((prev) => (areThemeSnapshotsEqual(prev, nextSnapshot) ? prev : nextSnapshot))");
    expect(webShellSrc).toContain("overlayActiveRef.current");
    expect(webShellSrc).toContain("buildEscapeKeyEventScript()");
    expect(webShellSrc).toContain("shouldIgnoreWebViewError(");
    expect(webShellSrc).toContain("shouldTreatHttpErrorAsFatal(");
    expect(webShellSrc).toContain("buildWebViewAuthSyncScript(");
    expect(webShellSrc).toContain("{webViewErrored ? (");
  });
});
