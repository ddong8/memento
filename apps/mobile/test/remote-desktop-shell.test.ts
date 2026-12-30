import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeMocks = vi.hoisted(() => ({
  os: "ios" as "ios" | "android" | "web",
  settingsSet: vi.fn(),
  androidSetMode: vi.fn(),
  alert: vi.fn(),
  share: vi.fn(async () => ({ action: "sharedAction" })),
  saveLocalSnapshot: vi.fn(async () => {}),
  triggerLocalNotification: vi.fn(async () => {}),
  shareRemoteFileNatively: vi.fn(async () => ({ ok: true })),
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return nativeMocks.os;
    },
    select: <T,>(obj: Record<string, T>) => obj[nativeMocks.os] ?? obj.default,
  },
  Alert: { alert: nativeMocks.alert },
  Settings: { set: nativeMocks.settingsSet },
  Share: { share: nativeMocks.share },
  NativeModules: {
    MementoOrientation: {
      setMode: nativeMocks.androidSetMode,
    },
  },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Linking: {
    getInitialURL: vi.fn(async () => null),
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
    openURL: vi.fn(async () => {}),
  },
  useColorScheme: () => "light",
}));

vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(async () => {}),
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
}));

vi.mock("../src/lib/notifications", () => ({
  triggerLocalNotification: nativeMocks.triggerLocalNotification,
  markAsNotified: vi.fn(),
}));

vi.mock("../src/lib/session", () => ({
  SNAPSHOT_CONVOS_KEY: "memento_snapshot_convos",
  saveLocalSnapshot: nativeMocks.saveLocalSnapshot,
}));

vi.mock("../src/lib/file-share", () => ({
  shareRemoteFileNatively: nativeMocks.shareRemoteFileNatively,
}));

import { INJECTED_CLIENT_HELPERS } from "../src/lib/injected-client-helpers";
import {
  isRemoteDesktopPath,
  MEMENTO_WEBVIEW_STATIC_PROPS,
  normalizeOrientationMode,
  PRIVILEGED_BRIDGE_TYPES,
} from "../src/lib/webview-bridge";
import {
  applyNativeOrientationMode,
  dispatchWebViewBridgeMessage,
  type WebViewBridgeDispatchContext,
} from "../src/lib/webview-message-handler";

const require = createRequire(import.meta.url);

interface OrientationPluginModule {
  modifyInfoPlist: (infoPlist: Record<string, unknown>) => Record<string, unknown>;
  modifyAppDelegate: (contents: string) => string;
  patchMainApplicationKotlin: (contents: string) => string;
  ORIENTATION_CONTROLLER_SWIFT: string;
  ORIENTATION_MODULE_KT: string;
  ORIENTATION_PACKAGE_KT: string;
}

function makeBridgeContext(
  overrides: Partial<WebViewBridgeDispatchContext> = {},
): WebViewBridgeDispatchContext {
  return {
    origin: "https://mem.ihasy.com",
    activeApiBase: "https://mem.ihasy.com",
    getToken: () => "tok-remote",
    getGlassEnabled: () => true,
    liveActivitySeqRef: { current: 0 },
    liveActivityQueueRef: { current: [] },
    onThemeSnapshot: vi.fn(),
    onOverlayChange: vi.fn(),
    onOrientationChange: vi.fn(),
    onGlassChange: vi.fn(),
    onRouteChange: vi.fn(),
    onRouteHrefChange: vi.fn(),
    onPong: vi.fn(),
    onSseStatusChange: vi.fn(),
    onSwitchServer: vi.fn(),
    onSnapshotUpdate: vi.fn(),
    ...overrides,
  };
}

describe("mobile native Remote Desktop shell (orientation plugin, immersion bridge, and WebView controls)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeMocks.os = "ios";
  });

  it("withRemoteDesktopOrientation idempotently patches iOS Info.plist, AppDelegate.swift, and Android MainApplication/Kotlin modules", () => {
    const plugin = require("../plugins/withRemoteDesktopOrientation.js") as OrientationPluginModule;

    // 1) Info.plist adds iPhone orientations AND all 4 iPad orientations without duplicating existing entries
    const expectedIosOrientations = [
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ];
    const expectedIpadOrientations = [
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ];

    const plistFromPortrait = plugin.modifyInfoPlist({
      UISupportedInterfaceOrientations: ["UIInterfaceOrientationPortrait"],
    });
    expect(plistFromPortrait.UISupportedInterfaceOrientations).toEqual(expectedIosOrientations);
    expect(plistFromPortrait["UISupportedInterfaceOrientations~ipad"]).toEqual(expectedIpadOrientations);

    // Idempotent when called repeatedly
    const plistSecondPass = plugin.modifyInfoPlist(plistFromPortrait);
    expect(plistSecondPass.UISupportedInterfaceOrientations).toEqual(expectedIosOrientations);
    expect(plistSecondPass["UISupportedInterfaceOrientations~ipad"]).toEqual(expectedIpadOrientations);

    // Preserves partial existing UISupportedInterfaceOrientations~ipad entries without duplicating
    const plistFromPartialIpad = plugin.modifyInfoPlist({
      "UISupportedInterfaceOrientations~ipad": [
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationPortrait",
      ],
    });
    expect(plistFromPartialIpad["UISupportedInterfaceOrientations~ipad"]).toEqual([
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeRight",
    ]);

    // Handles missing orientation keys cleanly
    const plistFromEmpty = plugin.modifyInfoPlist({});
    expect(plistFromEmpty.UISupportedInterfaceOrientations).toEqual(expectedIosOrientations);
    expect(plistFromEmpty["UISupportedInterfaceOrientations~ipad"]).toEqual(expectedIpadOrientations);

    // 2) AppDelegate.swift injection: installs MementoOrientationController + supportedInterfaceOrientationsFor inside AppDelegate (before ReactNativeDelegate)
    const sampleAppDelegate = [
      "import React",
      "import UIKit",
      "@main",
      "class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {",
      "  public override func application(",
      "    _ application: UIApplication,",
      "    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil",
      "  ) -> Bool {",
      "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      "  }",
      "}",
      "",
      "class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {",
      "}",
    ].join("\n");

    const patchedAppDelegate = plugin.modifyAppDelegate(sampleAppDelegate);
    expect(patchedAppDelegate).toContain("class MementoOrientationController: NSObject");
    expect(patchedAppDelegate).toContain('private static let defaultsKey = "memento_orientation_mode"');
    expect(patchedAppDelegate).toContain('private var currentMode: String = "portrait"');
    expect(patchedAppDelegate).toContain("UserDefaults.didChangeNotification");
    // iPad allows all 4 orientations for portrait/auto/default and .landscape for landscape
    expect(patchedAppDelegate).toContain("if UIDevice.current.userInterfaceIdiom == .pad {");
    expect(patchedAppDelegate).toContain('case "portrait", "auto":\n        return .all');
    expect(patchedAppDelegate).toContain("return .all");
    // iPhone preserves portrait default, landscape override, and allButUpsideDown auto
    expect(patchedAppDelegate).toContain("return .portrait");
    expect(patchedAppDelegate).toContain("return .landscape");
    expect(patchedAppDelegate).toContain("return .allButUpsideDown");
    // iPad branch appears inside maskForMode before the iPhone fallback switch
    expect(patchedAppDelegate.indexOf("UIDevice.current.userInterfaceIdiom == .pad")).toBeLessThan(
      patchedAppDelegate.indexOf("return .allButUpsideDown"),
    );
    expect(patchedAppDelegate.indexOf("return .all")).toBeLessThan(
      patchedAppDelegate.indexOf("return .portrait"),
    );
    // Pre-iOS 16 fallback never forces an iPad back to portrait
    expect(patchedAppDelegate).toContain('else if mode == "portrait" && !isPad');
    expect(patchedAppDelegate).toContain("windowScene.requestGeometryUpdate(.iOS(interfaceOrientations: mask))");
    expect(patchedAppDelegate).toContain("setNeedsUpdateOfSupportedInterfaceOrientations()");
    expect(patchedAppDelegate).toContain("UIViewController.attemptRotationToDeviceOrientation()");
    expect(patchedAppDelegate).toContain("MementoOrientationController.shared.install()");
    expect(patchedAppDelegate).toContain("supportedInterfaceOrientationsFor window: UIWindow?");
    expect(patchedAppDelegate).toContain("return MementoOrientationController.shared.supportedMask");
    // Ensure the override is injected inside class AppDelegate, BEFORE class ReactNativeDelegate
    expect(patchedAppDelegate.indexOf("supportedInterfaceOrientationsFor")).toBeLessThan(
      patchedAppDelegate.indexOf("class ReactNativeDelegate"),
    );
    // 100% idempotent across repeated prebuild runs
    expect(plugin.modifyAppDelegate(patchedAppDelegate)).toBe(patchedAppDelegate);

    // 3) Android Kotlin module & MainApplication registration
    expect(plugin.ORIENTATION_MODULE_KT).toContain("package com.ihasy.memento");
    expect(plugin.ORIENTATION_MODULE_KT).toContain('override fun getName(): String = "MementoOrientation"');
    expect(plugin.ORIENTATION_MODULE_KT).toContain("@ReactMethod");
    expect(plugin.ORIENTATION_MODULE_KT).toContain("fun setMode(mode: String)");
    expect(plugin.ORIENTATION_MODULE_KT).toContain("ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE");
    expect(plugin.ORIENTATION_MODULE_KT).toContain("ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR");
    expect(plugin.ORIENTATION_MODULE_KT).toContain("ActivityInfo.SCREEN_ORIENTATION_PORTRAIT");
    expect(plugin.ORIENTATION_MODULE_KT).toContain("runOnUiThread");
    expect(plugin.ORIENTATION_PACKAGE_KT).toContain("MementoOrientationModule(reactContext)");

    const sampleMainApp = [
      "class MainApplication : Application(), ReactApplication {",
      "  override val reactHost: ReactHost by lazy {",
      "    ExpoReactHostFactory.getDefaultReactHost(",
      "      packageList = PackageList(this).packages.apply {",
      "        // add(MyReactNativePackage())",
      "      }",
      "    )",
      "  }",
      "}",
    ].join("\n");
    const patchedMainApp = plugin.patchMainApplicationKotlin(sampleMainApp);
    expect(patchedMainApp).toContain("add(MementoOrientationPackage())");
    expect(plugin.patchMainApplicationKotlin(patchedMainApp)).toBe(patchedMainApp);
  });

  it("validates isRemoteDesktopPath, normalizeOrientationMode, orientation privilege gate, and WebRTC autoplay static prop", () => {
    expect(PRIVILEGED_BRIDGE_TYPES.has("orientation")).toBe(true);
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.mediaPlaybackRequiresUserAction).toBe(false);
    expect(MEMENTO_WEBVIEW_STATIC_PROPS.allowsInlineMediaPlayback).toBe(true);

    // Remote desktop path matcher on relative paths & full URLs
    expect(isRemoteDesktopPath("/devices/mac-studio/remote")).toBe(true);
    expect(isRemoteDesktopPath("/devices/mac-studio/remote/")).toBe(true);
    expect(isRemoteDesktopPath("/devices/mac%20mini/remote?name=Mac%20Mini&viewOnly=1")).toBe(true);
    expect(isRemoteDesktopPath("https://mem.ihasy.com/devices/dev-1/remote?name=WorkMac#stage")).toBe(true);
    expect(isRemoteDesktopPath("http://192.168.1.50:8770/devices/local-1/remote")).toBe(true);

    // Non-remote paths, query-param lookalikes, and dangerous schemes rejected
    for (const nonRemote of [
      "",
      "/",
      "/ask",
      "/devices",
      "/devices/mac-1",
      "/devices/mac-1/remote-settings",
      "/devices//remote",
      "/ask?next=/devices/mac-1/remote",
      "https://mem.ihasy.com/ask?redirect=/devices/mac-1/remote",
      "javascript:alert('/devices/mac-1/remote')",
      "file:///devices/mac-1/remote",
      "devices/mac-1/remote",
    ]) {
      expect(isRemoteDesktopPath(nonRemote), `should reject ${nonRemote}`).toBe(false);
    }

    // Orientation mode normalization
    expect(normalizeOrientationMode("landscape")).toBe("landscape");
    expect(normalizeOrientationMode("  LANDSCAPE ")).toBe("landscape");
    expect(normalizeOrientationMode("auto")).toBe("auto");
    expect(normalizeOrientationMode("Auto")).toBe("auto");
    expect(normalizeOrientationMode("portrait")).toBe("portrait");
    expect(normalizeOrientationMode("upside-down")).toBe("portrait");
    expect(normalizeOrientationMode("")).toBe("portrait");
    expect(normalizeOrientationMode(null)).toBe("portrait");
    expect(normalizeOrientationMode(undefined)).toBe("portrait");
    expect(normalizeOrientationMode(123)).toBe("portrait");
  });

  it("dispatches orientation and immersive overlay bridge messages on both iOS and Android", () => {
    const ctx = makeBridgeContext();

    // 1) iOS orientation changes sync via Settings.set({ memento_orientation_mode })
    nativeMocks.os = "ios";
    dispatchWebViewBridgeMessage({ type: "orientation", mode: "landscape" }, ctx);
    expect(nativeMocks.settingsSet).toHaveBeenCalledWith({ memento_orientation_mode: "landscape" });
    expect(ctx.onOrientationChange).toHaveBeenCalledWith("landscape");

    dispatchWebViewBridgeMessage({ type: "orientation", mode: "auto" }, ctx);
    expect(nativeMocks.settingsSet).toHaveBeenCalledWith({ memento_orientation_mode: "auto" });
    expect(ctx.onOrientationChange).toHaveBeenCalledWith("auto");

    // Unknown mode falls back safely to portrait
    dispatchWebViewBridgeMessage({ type: "orientation", mode: "invalid-mode" }, ctx);
    expect(nativeMocks.settingsSet).toHaveBeenCalledWith({ memento_orientation_mode: "portrait" });
    expect(ctx.onOrientationChange).toHaveBeenCalledWith("portrait");

    // 2) Android orientation changes invoke NativeModules.MementoOrientation.setMode
    nativeMocks.os = "android";
    nativeMocks.settingsSet.mockClear();
    dispatchWebViewBridgeMessage({ type: "orientation", mode: "landscape" }, ctx);
    expect(nativeMocks.androidSetMode).toHaveBeenCalledWith("landscape");
    expect(nativeMocks.settingsSet).not.toHaveBeenCalled();

    applyNativeOrientationMode("portrait");
    expect(nativeMocks.androidSetMode).toHaveBeenCalledWith("portrait");

    // 3) Immersive overlay propagation and reset
    dispatchWebViewBridgeMessage(
      { type: "overlay", active: true, bg: "#0B0D10", dark: true, immersive: true },
      ctx,
    );
    expect(ctx.onOverlayChange).toHaveBeenCalledWith({
      active: true,
      bg: "#0B0D10",
      dark: true,
      immersive: true,
    });

    dispatchWebViewBridgeMessage({ type: "overlay", active: false, immersive: false }, ctx);
    expect(ctx.onOverlayChange).toHaveBeenCalledWith(null);
  });

  it("injected helpers sync data-overlay-immersive, expose __memento_set_orientation, and leave remote video touches unblocked", () => {
    const attrs = new Map<string, string>();
    const listeners: Record<string, (e: unknown) => void> = {};
    const html: Record<string, unknown> = {
      nodeType: 1,
      classList: { add: () => undefined },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      appendChild: () => undefined,
      style: { setProperty: () => undefined },
    };
    const doc: Record<string, unknown> = {
      documentElement: html,
      head: html,
      addEventListener: () => undefined,
      querySelector: () => null,
      createElement: () => ({ setAttribute: () => undefined, style: {}, innerHTML: "", name: "", content: "" }),
    };
    const posted: Array<Record<string, unknown>> = [];
    const observers: Array<{ cb: () => void; filter: string[] }> = [];
    class FakeObserver {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe(_target: unknown, options?: { attributeFilter?: string[] }) {
        observers.push({ cb: this.cb, filter: options?.attributeFilter ?? [] });
      }
      disconnect() {}
    }
    const win: Record<string, unknown> = {
      navigator: {},
      history: { pushState: () => undefined, replaceState: () => undefined },
      location: { pathname: "/devices/mac-1/remote", search: "" },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners[type] = fn;
      },
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ getPropertyValue: () => "" }),
      ReactNativeWebView: { postMessage: (m: string) => posted.push(JSON.parse(m) as Record<string, unknown>) },
    };

    new Function(
      "document",
      "window",
      "MutationObserver",
      "history",
      "location",
      "localStorage",
      "navigator",
      "getComputedStyle",
      INJECTED_CLIENT_HELPERS,
    )(doc, win, FakeObserver, win.history, win.location, { getItem: () => null }, {}, win.getComputedStyle);

    // 1) data-overlay-immersive ("1" and "true") emits immersive: true
    const overlayObserver = observers.find((o) => o.filter.includes("data-overlay-immersive"));
    expect(overlayObserver).toBeDefined();

    attrs.set("data-overlay", "1");
    attrs.set("data-overlay-bg", "#0B0D10");
    attrs.set("data-overlay-immersive", "1");
    overlayObserver!.cb();
    expect(posted.at(-1)).toEqual({
      type: "overlay",
      active: true,
      dark: true,
      bg: "#0B0D10",
      immersive: true,
    });

    attrs.set("data-overlay-immersive", "0");
    overlayObserver!.cb();
    expect(posted.at(-1)).toEqual({
      type: "overlay",
      active: true,
      dark: true,
      bg: "#0B0D10",
      immersive: false,
    });

    attrs.set("data-overlay-immersive", "true");
    overlayObserver!.cb();
    expect(posted.at(-1)).toEqual({
      type: "overlay",
      active: true,
      dark: true,
      bg: "#0B0D10",
      immersive: true,
    });

    // 2) window.__memento_set_orientation posts orientation bridge messages
    const setOrientation = win.__memento_set_orientation as (mode?: string) => void;
    expect(typeof setOrientation).toBe("function");
    setOrientation("landscape");
    expect(posted.at(-1)).toEqual({ type: "orientation", mode: "landscape" });
    setOrientation("auto");
    expect(posted.at(-1)).toEqual({ type: "orientation", mode: "auto" });
    setOrientation();
    expect(posted.at(-1)).toEqual({ type: "orientation", mode: "portrait" });

    // 3) Tapping the remote video stage (<video> / <div>) never triggers stray touch-haptic events
    posted.length = 0;
    const videoStageTarget = { closest: () => null };
    listeners.touchstart?.({ touches: [{ clientX: 200, clientY: 160 }] });
    listeners.touchend?.({ changedTouches: [{ clientX: 200, clientY: 160 }], target: videoStageTarget });
    expect(posted.filter((m) => m.type === "haptic")).toEqual([]);
  });

  it("wires WebShell index.tsx for remote desktop immersion, gesture locking, landscape status bar hide, and automatic portrait reset", () => {
    const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    expect(indexSrc).toContain("useWindowDimensions");
    expect(indexSrc).toContain("isRemoteDesktopPath(");
    expect(indexSrc).toContain("const isRemoteImmersive = Boolean(overlayState?.immersive) || isRemoteRoute;");
    expect(indexSrc).toContain("bounces={!isRemoteImmersive}");
    expect(indexSrc).toContain("allowsBackForwardNavigationGestures={!isRemoteImmersive}");
    expect(indexSrc).toContain("pullToRefreshEnabled={!isRemoteImmersive");
    expect(indexSrc).toContain("const hideStatusBar = isRemoteImmersive && isLandscape;");
    expect(indexSrc).toContain("statusBarHidden: hideStatusBar");
    expect(indexSrc).toContain("height: hideStatusBar ? 0 : insets.top");
    expect(indexSrc).toContain('"#0B0D10"');
    expect(indexSrc).toContain('applyNativeOrientationMode("portrait")');
    expect(indexSrc).toContain('setOrientationMode("portrait")');
    expect(indexSrc).toContain("onOrientationChange: setOrientationMode");
    expect(indexSrc.split("\n").length).toBeLessThan(1000);
  });
});
