import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ComponentRef, ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  os: "android" as "ios" | "android" | "web",
  liquidGlassAvailable: false,
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mockState.os;
    },
  },
  StyleSheet: {
    absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
    hairlineWidth: 0.5,
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
  },
  Alert: { alert: vi.fn() },
  NativeModules: {},
  Settings: { set: vi.fn() },
  Share: { share: vi.fn(async () => ({})) },
  View: "View",
}));

vi.mock("expo-blur", () => ({
  BlurView: "BlurView",
}));

vi.mock("expo-glass-effect", () => ({
  GlassView: "GlassView",
  isLiquidGlassAvailable: () => mockState.liquidGlassAvailable,
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
  impactAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
}));

vi.mock("../src/lib/notifications", () => ({
  triggerLocalNotification: vi.fn(async () => undefined),
}));

vi.mock("../src/lib/file-share", () => ({
  shareRemoteFileNatively: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../src/lib/session", () => ({
  saveLocalSnapshot: vi.fn(async () => undefined),
  SNAPSHOT_CONVOS_KEY: "memento.snapshot.conversations",
}));

import {
  GlassSurface,
  resetLiquidGlassAvailabilityCacheForTest,
  resolveMobileGlassMode,
} from "../src/components/GlassSurface";
import { INJECTED_CLIENT_HELPERS } from "../src/lib/injected-client-helpers";
import {
  PREWARM_ORIGIN_DEDUPE_MS,
  prewarmOriginConnection,
  resetPrewarmOriginCacheForTests,
} from "../src/lib/session-helpers";
import {
  MEMENTO_WEBVIEW_STATIC_PROPS,
  PRIVILEGED_BRIDGE_TYPES,
} from "../src/lib/webview-bridge";
import { dispatchWebViewBridgeMessage } from "../src/lib/webview-message-handler";

const require = createRequire(import.meta.url);

function collectStyles(style: unknown): Record<string, unknown>[] {
  if (!style) return [];
  if (Array.isArray(style)) return style.flatMap(collectStyles);
  if (typeof style === "object") return [style as Record<string, unknown>];
  return [];
}

function runInjectedHelpersWithUa(userAgent: string) {
  const html: Record<string, unknown> = {
    nodeType: 1,
    classList: { add: () => undefined },
    getAttribute: () => null,
    appendChild: () => undefined,
    style: { setProperty: () => undefined },
  };
  const doc: Record<string, unknown> = {
    documentElement: html,
    head: html,
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ setAttribute: () => undefined, style: {}, innerHTML: "", name: "", content: "" }),
  };

  class NoopObserver {
    observe() {}
    disconnect() {}
  }

  const posted: Array<Record<string, unknown>> = [];
  const winListeners: Array<{
    event: string;
    handler: () => void;
    opts?: { passive?: boolean; capture?: boolean };
  }> = [];
  const locationObj = { pathname: "/ask", search: "" };
  const historyObj = {
    pushState: () => undefined,
    replaceState: () => undefined,
  };
  const navObj = { userAgent };
  const win: Record<string, unknown> = {
    navigator: navObj,
    history: historyObj,
    location: locationObj,
    addEventListener: (
      event: string,
      handler: () => void,
      opts?: { passive?: boolean; capture?: boolean },
    ) => {
      winListeners.push({ event, handler, opts });
    },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    ReactNativeWebView: { postMessage: (m: string) => posted.push(JSON.parse(m)) },
  };

  new Function(
    "document",
    "window",
    "MutationObserver",
    "history",
    "location",
    "localStorage",
    "navigator",
    "setTimeout",
    "clearTimeout",
    "requestAnimationFrame",
    "getComputedStyle",
    INJECTED_CLIENT_HELPERS,
  )(
    doc,
    win,
    NoopObserver,
    historyObj,
    locationObj,
    { getItem: () => null, setItem: () => undefined },
    navObj,
    globalThis.setTimeout,
    globalThis.clearTimeout,
    win.requestAnimationFrame,
    win.getComputedStyle,
  );

  return { posted, winListeners };
}

describe("mobile native shell performance optimizations", () => {
  beforeEach(() => {
    mockState.os = "android";
    mockState.liquidGlassAvailable = false;
    resetLiquidGlassAvailabilityCacheForTest();
    resetPrewarmOriginCacheForTests();
  });

  it("registers withIosUrlCacheOptimize plugin without WKAppBoundDomains and idempotently patches Swift & ObjC AppDelegate templates", () => {
    const appJsonRaw = readFileSync(join(__dirname, "../app.json"), "utf8");
    const appJson = JSON.parse(appJsonRaw) as {
      expo: { plugins: Array<string | [string, Record<string, unknown>]>; ios?: { infoPlist?: Record<string, unknown> } };
    };
    expect(appJson.expo.plugins).toContain("./plugins/withIosUrlCacheOptimize.js");
    expect(appJsonRaw).not.toContain("WKAppBoundDomains");
    expect(appJson.expo.ios?.infoPlist?.WKAppBoundDomains).toBeUndefined();

    const plugin = require("../plugins/withIosUrlCacheOptimize.js") as {
      MARKER: string;
      SWIFT_URL_CACHE_LINE: string;
      OBJC_URL_CACHE_ALLOC: string;
      OBJC_URL_CACHE_SET: string;
      modifyAppDelegate: (contents: string, language?: string) => string;
    };

    // 1) Swift AppDelegate.swift (Expo SDK 54/58)
    const swiftTemplate = [
      "import Expo",
      "import React",
      "@main",
      "class AppDelegate: ExpoAppDelegate {",
      "  public override func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {",
      "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      "  }",
      "}",
    ].join("\n");

    const swiftPatched = plugin.modifyAppDelegate(swiftTemplate, "swift");
    expect(swiftPatched).toContain(plugin.MARKER);
    expect(swiftPatched).toContain(
      "URLCache.shared = URLCache(memoryCapacity: 32 * 1024 * 1024, diskCapacity: 150 * 1024 * 1024, directory: nil)",
    );
    expect(swiftPatched.indexOf(plugin.SWIFT_URL_CACHE_LINE)).toBeLessThan(
      swiftPatched.indexOf("return super.application("),
    );
    expect(swiftPatched).not.toContain("WKAppBoundDomains");
    // Idempotent across repeated prebuild runs
    expect(plugin.modifyAppDelegate(swiftPatched, "swift")).toBe(swiftPatched);

    // 2) ObjC++ AppDelegate.mm
    const objcTemplate = [
      '#import "AppDelegate.h"',
      "#import <React/RCTBundleURLProvider.h>",
      "",
      "@implementation AppDelegate",
      "",
      "- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions",
      "{",
      '  self.moduleName = @"main";',
      "  return [super application:application didFinishLaunchingWithOptions:launchOptions];",
      "}",
      "",
      "@end",
    ].join("\n");

    const objcPatched = plugin.modifyAppDelegate(objcTemplate, "objcpp");
    expect(objcPatched).toContain(plugin.MARKER);
    expect(objcPatched).toContain(plugin.OBJC_URL_CACHE_ALLOC);
    expect(objcPatched).toContain(plugin.OBJC_URL_CACHE_SET);
    expect(objcPatched.indexOf(plugin.OBJC_URL_CACHE_SET)).toBeLessThan(
      objcPatched.indexOf("return [super application:"),
    );
    // Idempotent across repeated prebuild runs (even without explicit language arg)
    expect(plugin.modifyAppDelegate(objcPatched)).toBe(objcPatched);
  });

  it("prewarmOriginConnection fires non-blocking HEAD /build-id with AbortController timeout, 30s per-origin dedupe, and silent error handling", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchOk = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    });

    // First call fires HEAD /build-id
    const first = await prewarmOriginConnection("https://mem.ihasy.com/", fetchOk, { nowMs: 1_000 });
    expect(first).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://mem.ihasy.com/build-id");
    expect(calls[0]!.init?.method).toBe("HEAD");
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);

    // Same normalized origin within 30s is deduped
    const deduped = await prewarmOriginConnection("https://mem.ihasy.com/ask?id=1", fetchOk, {
      nowMs: 1_000 + PREWARM_ORIGIN_DEDUPE_MS - 1,
    });
    expect(deduped).toBe(false);
    expect(calls).toHaveLength(1);

    // Distinct origin is NOT blocked by another origin's dedupe window
    const lan = await prewarmOriginConnection("http://192.168.1.50:8770", fetchOk, { nowMs: 2_000 });
    expect(lan).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toBe("http://192.168.1.50:8770/build-id");

    // Same origin after 30s fires again
    const afterWindow = await prewarmOriginConnection("https://mem.ihasy.com", fetchOk, {
      nowMs: 1_000 + PREWARM_ORIGIN_DEDUPE_MS,
    });
    expect(afterWindow).toBe(true);
    expect(calls).toHaveLength(3);

    // Invalid or non-http(s) origins are safely ignored
    expect(await prewarmOriginConnection("", fetchOk, { nowMs: 50_000 })).toBe(false);
    expect(await prewarmOriginConnection("javascript:alert(1)", fetchOk, { nowMs: 50_000 })).toBe(false);
    expect(calls).toHaveLength(3);

    // Network errors and timeouts are silently swallowed
    const fetchReject = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(
      prewarmOriginConnection("https://offline.example.com", fetchReject, { nowMs: 60_000 }),
    ).resolves.toBe(false);

    vi.useFakeTimers();
    try {
      let aborted = false;
      const slowFetch = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      });
      const pending = prewarmOriginConnection("https://slow.example.com", slowFetch, {
        timeoutMs: 2_500,
        nowMs: 70_000,
      });
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(pending).resolves.toBe(false);
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // Verify SessionProvider triggers prewarmOriginConnection(activeWeb) before setReady(true)
    const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");
    const prewarmIdx = sessionSrc.indexOf("void prewarmOriginConnection(activeWeb);");
    const readyIdx = sessionSrc.indexOf("setReady(true);");
    expect(prewarmIdx).toBeGreaterThan(-1);
    expect(readyIdx).toBeGreaterThan(prewarmIdx);
  });

  it("suspends Android BlurView GPU readback with translucent frosted tint during scroll without affecting iOS", () => {
    expect(resolveMobileGlassMode("android", false, true, false)).toBe("android-blur");
    expect(resolveMobileGlassMode("android", false, true, true)).toBe("solid");
    expect(resolveMobileGlassMode("ios", true, true, true)).toBe("liquid-glass");
    expect(resolveMobileGlassMode("ios", false, true, true)).toBe("ios-blur");

    const blurTarget = { current: null } as unknown as React.RefObject<
      ComponentRef<typeof import("react-native").View> | null
    >;

    // Android scrolling -> skips BlurView and renders translucent frosted solid tint (0.92 dark / 0.94 light)
    mockState.os = "android";
    const darkSuspended = GlassSurface({
      enabled: true,
      dark: true,
      surfaceColor: "#242426",
      blurTarget,
      suspendAndroidBlur: true,
      children: "tabs",
    }) as ReactElement<{ style?: unknown }>;
    expect(darkSuspended.type).toBe("View");
    expect(collectStyles(darkSuspended.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(36, 36, 38, 0.92)" }),
    );

    const lightSuspended = GlassSurface({
      enabled: true,
      dark: false,
      surfaceColor: "#FFFFFF",
      blurTarget,
      suspendAndroidBlur: true,
      children: "tabs",
    }) as ReactElement<{ style?: unknown }>;
    expect(lightSuspended.type).toBe("View");
    expect(collectStyles(lightSuspended.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "rgba(255, 255, 255, 0.94)" }),
    );

    // Android idle -> resumes hardware BlurView
    const androidIdle = GlassSurface({
      enabled: true,
      dark: false,
      surfaceColor: "#FFFFFF",
      blurTarget,
      suspendAndroidBlur: false,
      children: "tabs",
    }) as ReactElement<{ blurMethod?: string }>;
    expect(androidIdle.type).toBe("BlurView");
    expect(androidIdle.props.blurMethod).toBe("dimezisBlurViewSdk31Plus");

    // iOS unaffected even if suspendAndroidBlur=true
    mockState.os = "ios";
    mockState.liquidGlassAvailable = true;
    resetLiquidGlassAvailabilityCacheForTest();
    const iosEl = GlassSurface({
      enabled: true,
      dark: false,
      surfaceColor: "#FFFFFF",
      suspendAndroidBlur: true,
      children: "tabs",
    }) as ReactElement;
    expect(iosEl.type).toBe("GlassView");
  });

  it("emits debounced transition-only scroll_activity bridge events on Android only and wires bridge dispatch + shell invariants", () => {
    vi.useFakeTimers();
    try {
      // 1) iOS: zero scroll listeners attached, zero scroll_activity messages
      const iosEnv = runInjectedHelpersWithUa(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      );
      expect(iosEnv.winListeners.filter((l) => l.event === "scroll")).toHaveLength(0);

      // 2) Android: single passive capture scroll listener emitting at most 2 messages per scroll gesture
      const androidEnv = runInjectedHelpersWithUa(
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
      );
      const scrollListeners = androidEnv.winListeners.filter((l) => l.event === "scroll");
      expect(scrollListeners).toHaveLength(1);
      expect(scrollListeners[0]!.opts).toEqual({ passive: true, capture: true });

      const scrollMsgs = () => androidEnv.posted.filter((m) => m.type === "scroll_activity");
      expect(scrollMsgs()).toHaveLength(0);

      // Burst of scroll events posts active:true only once
      scrollListeners[0]!.handler();
      vi.advanceTimersByTime(80);
      scrollListeners[0]!.handler();
      vi.advanceTimersByTime(100);
      scrollListeners[0]!.handler();
      expect(scrollMsgs()).toEqual([{ type: "scroll_activity", active: true }]);

      // Still active before 220ms debounce elapses
      vi.advanceTimersByTime(200);
      expect(scrollMsgs()).toEqual([{ type: "scroll_activity", active: true }]);

      // After 220ms idle, emits active:false once
      vi.advanceTimersByTime(25);
      expect(scrollMsgs()).toEqual([
        { type: "scroll_activity", active: true },
        { type: "scroll_activity", active: false },
      ]);
    } finally {
      vi.useRealTimers();
    }

    // 3) Bridge type + dispatcher wiring
    expect(PRIVILEGED_BRIDGE_TYPES.has("scroll_activity")).toBe(true);
    const onScrollActivityChange = vi.fn();
    const ctx = {
      origin: "https://mem.ihasy.com",
      activeApiBase: "https://mem.ihasy.com",
      getToken: () => "tok-1",
      getGlassEnabled: () => true,
      liveActivitySeqRef: { current: 0 },
      liveActivityQueueRef: { current: [] as Array<Record<string, unknown>> },
      onThemeSnapshot: vi.fn(),
      onOverlayChange: vi.fn(),
      onGlassChange: vi.fn(),
      onRouteChange: vi.fn(),
      onScrollActivityChange,
      onSseStatusChange: vi.fn(),
      onSwitchServer: vi.fn(),
      onSnapshotUpdate: vi.fn(),
    };
    dispatchWebViewBridgeMessage({ type: "scroll_activity", active: true }, ctx);
    expect(onScrollActivityChange).toHaveBeenNthCalledWith(1, true);
    dispatchWebViewBridgeMessage({ type: "scroll_activity", active: false }, ctx);
    expect(onScrollActivityChange).toHaveBeenNthCalledWith(2, false);
    // Route change resets active scroll suppression
    dispatchWebViewBridgeMessage({ type: "route", path: "/memory" }, ctx);
    expect(onScrollActivityChange).toHaveBeenNthCalledWith(3, false);

    // 4) Explicit WebView caching props & shell invariants
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.cacheEnabled).toBe(true);
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.domStorageEnabled).toBe(true);

    const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    const chromeSrc = readFileSync(join(__dirname, "../src/components/WebShellChrome.tsx"), "utf8");
    expect(indexSrc.split("\n").length).toBeLessThan(1000);
    expect(indexSrc).toContain("suspendAndroidBlur={androidScrolling}");
    expect(indexSrc).toContain("pullToRefreshEnabled={!isRemoteImmersive && false}");
    expect(indexSrc).not.toContain("LayoutAnimation");
    expect(indexSrc).not.toContain("UIManager");
    expect(indexSrc).not.toContain("keyboardHeightAnim");
    expect(indexSrc).not.toContain("useNativeDriver: false");
    expect(chromeSrc).toContain("suspendAndroidBlur={suspendAndroidBlur}");
  });
});
