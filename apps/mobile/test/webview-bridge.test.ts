import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  advanceFeedCursor,
  buildSinglePathNavigationScript,
  extractNotificationTargetUrl,
  isTrustedWebViewOrigin,
  parseDeepLinkNavigation,
  PRIVILEGED_BRIDGE_TYPES,
} from "../src/lib/webview-bridge";

describe("mobile WebView bridge security, deep links, and native contracts", () => {
  it("enforces same-origin / bundled local page check across all sensitive bridge message types", () => {
    for (const type of ["notify", "share", "live_activity", "route", "server:switch", "haptic", "theme"]) {
      expect(PRIVILEGED_BRIDGE_TYPES.has(type)).toBe(true);
    }

    const origin = "https://mem.ihasy.com";
    expect(isTrustedWebViewOrigin("https://mem.ihasy.com/ask?id=1", origin)).toBe(true);
    expect(isTrustedWebViewOrigin("https://MEM.IHASY.COM/profile", origin)).toBe(true);
    expect(isTrustedWebViewOrigin("file:///var/mobile/app/offline.html", origin)).toBe(true);

    // Untrusted origins, lookalike subdomains, empty URLs, and non-HTTP schemes are rejected
    expect(isTrustedWebViewOrigin("https://mem.ihasy.com.evil.com/ask", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("https://evil.example.com/", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("http://mem.ihasy.com/ask", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("about:blank", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("javascript:alert(1)", origin)).toBe(false);
    expect(isTrustedWebViewOrigin("", origin)).toBe(false);
    expect(isTrustedWebViewOrigin(undefined, origin)).toBe(false);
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

    const loginSrc = readFileSync(join(__dirname, "../src/app/login.tsx"), "utf8");
    expect(loginSrc).not.toContain("AbortSignal.timeout");
    expect(loginSrc).toContain("fetchWithTimeout");
    expect(loginSrc).toContain("扫码连接电脑");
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
    expect(JSON.stringify(appJson.expo.plugins ?? [])).toContain('"usesCleartextTraffic":true');

    // `android/` and `ios/` are gitignored Expo prebuild outputs (present locally after prebuild, absent on clean CI).
    const manifestPath = join(__dirname, "../android/app/src/main/AndroidManifest.xml");
    if (existsSync(manifestPath)) {
      const manifest = readFileSync(manifestPath, "utf8");
      expect(manifest).not.toContain("PACKAGE_USAGE_STATS");
      expect(manifest).toContain('android:usesCleartextTraffic="true"');
    }

    const infoPlistPath = join(__dirname, "../ios/Memento/Info.plist");
    if (existsSync(infoPlistPath)) {
      const infoPlist = readFileSync(infoPlistPath, "utf8");
      expect(infoPlist).toContain(`<key>CFBundleShortVersionString</key>\n\t<string>${appJson.expo.version}</string>`);
    }

    const appDelegatePath = join(__dirname, "../ios/Memento/AppDelegate.swift");
    if (existsSync(appDelegatePath)) {
      const appDelegate = readFileSync(appDelegatePath, "utf8");
      expect(appDelegate).toContain("cachedPushToStartToken");
      expect(appDelegate).toContain("flushCachedPushToStartTokenIfReady");
      expect(appDelegate).toContain("memento_live_activity_queue");
      expect(appDelegate).toContain("lastHandledCmdSeq");
      expect(appDelegate).toContain("removeObservedActivity");
      expect(appDelegate).toContain("isSyncingRuns");
      expect(appDelegate).toContain("(200...299).contains(http.statusCode)");
      expect(appDelegate).not.toContain('currentStep.contains("完成")');
    }

    const pluginSrc = readFileSync(join(__dirname, "../plugins/withLiveActivity.js"), "utf8");
    expect(pluginSrc).not.toContain("const WIDGET_SWIFT");
    expect(pluginSrc).not.toContain("const WIDGET_PLIST");
    expect(pluginSrc).toContain("targets/MementoLiveActivity/MementoTaskAttributes.swift");
    expect(pluginSrc).toContain("cachedPushToStartToken");
    expect(pluginSrc).toContain("flushCachedPushToStartTokenIfReady");
    expect(pluginSrc).toContain("memento_live_activity_queue");
    expect(pluginSrc).toContain("lastHandledCmdSeq");
    expect(pluginSrc).toContain("removeObservedActivity");
    expect(pluginSrc).toContain("isSyncingRuns");
    expect(pluginSrc).toContain("(200...299).contains(http.statusCode)");
    expect(pluginSrc).not.toContain('currentStep.contains("完成")');
  });
});
