import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const notifMocks = vi.hoisted(() => ({
  os: "ios" as "ios" | "android" | "web",
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  scheduleNotificationAsync: vi.fn(),
  setNotificationChannelAsync: vi.fn(),
  setBadgeCountAsync: vi.fn(),
  alert: vi.fn(),
  settingsSet: vi.fn(),
  saveLocalSnapshot: vi.fn(async () => {}),
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: { extra: { eas: { projectId: "proj-test" } } },
    easConfig: {},
  },
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { MAX: 5 },
  setNotificationHandler: vi.fn(),
  addNotificationReceivedListener: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  addPushTokenListener: vi.fn(() => ({ remove: vi.fn() })),
  getPermissionsAsync: notifMocks.getPermissionsAsync,
  requestPermissionsAsync: notifMocks.requestPermissionsAsync,
  scheduleNotificationAsync: notifMocks.scheduleNotificationAsync,
  setNotificationChannelAsync: notifMocks.setNotificationChannelAsync,
  setBadgeCountAsync: notifMocks.setBadgeCountAsync,
  getExpoPushTokenAsync: vi.fn(),
  getDevicePushTokenAsync: vi.fn(),
}));

vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(async () => {}),
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK: "AFTER_FIRST_UNLOCK",
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));

vi.mock("expo-file-system", () => ({
  Paths: { document: { path: "/mock-doc" } },
  Directory: class {},
  File: class {},
}));

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return notifMocks.os;
    },
    select: <T,>(obj: Record<string, T>) => obj[notifMocks.os] ?? obj.default,
  },
  Alert: { alert: notifMocks.alert },
  Linking: { openSettings: vi.fn(), getInitialURL: vi.fn(async () => null), addEventListener: vi.fn(() => ({ remove: vi.fn() })), openURL: vi.fn(async () => {}) },
  Settings: { set: notifMocks.settingsSet },
  Share: { share: vi.fn(async () => ({ action: "sharedAction" })) },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  useColorScheme: () => "light",
}));

import { getMobileDiagEntries, resetMobileDiagState } from "../src/lib/diag-log";
import {
  buildAppActiveEventScript,
  buildAppBackgroundEventScript,
  buildWakeStreamEventScript,
  buildWebViewLivenessPingScript,
  INJECTED_CLIENT_HELPERS,
} from "../src/lib/injected-client-helpers";
import {
  clearAppBadgeAsync,
  refreshNotificationPermissionStatus,
  resetNotificationCacheForTest,
  resetNotificationPermissionPromptForTest,
  resetNotifyDedupeForTest,
  triggerLocalNotification,
} from "../src/lib/notifications";
import {
  classifyForegroundTransition,
  createAppStateLifecycleTracker,
  DEFAULT_TRANSIENT_OVERLAY_THRESHOLD_MS,
  runTwoPhaseForegroundWakeup,
} from "../src/lib/session-helpers";
import { resolveOriginSwitchRestoreUrl, syncWebViewAfterPhase2Resume } from "../src/lib/use-webview-recovery";
import {
  buildProcessRecoveryRestoreUrl,
  isTrackableLastKnownUrl,
  isTrustedWebViewOrigin,
  LIVENESS_PROBE_MIN_AWAY_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
  PRIVILEGED_BRIDGE_TYPES,
} from "../src/lib/webview-bridge";
import { dispatchWebViewBridgeMessage } from "../src/lib/webview-message-handler";

describe("round 12 mobile foreground/background app-switch experience optimizations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    notifMocks.os = "ios";
    resetMobileDiagState();
    resetNotifyDedupeForTest();
    resetNotificationPermissionPromptForTest();
    resetNotificationCacheForTest();
    notifMocks.getPermissionsAsync.mockResolvedValue({ status: "granted" });
    notifMocks.requestPermissionsAsync.mockResolvedValue({ status: "granted" });
    notifMocks.scheduleNotificationAsync.mockResolvedValue("notif-1");
    notifMocks.setNotificationChannelAsync.mockResolvedValue(undefined);
    notifMocks.setBadgeCountAsync.mockResolvedValue(true);
  });

  it("classifyForegroundTransition and AppState lifecycle tracker distinguish brief inactive overlays from true background returns", () => {
    expect(DEFAULT_TRANSIENT_OVERLAY_THRESHOLD_MS).toBe(2_000);

    // 1) Brief inactive overlay (<2000ms, never saw background) -> transient overlay
    expect(classifyForegroundTransition({ sawBackground: false, wasAwayMs: 0 })).toEqual({
      fromBackground: false,
      isTransientOverlay: true,
    });
    expect(classifyForegroundTransition({ sawBackground: false, wasAwayMs: 1_999 })).toEqual({
      fromBackground: false,
      isTransientOverlay: true,
    });

    // 2) Extended inactive stay (>=2000ms) -> not transient
    expect(classifyForegroundTransition({ sawBackground: false, wasAwayMs: 2_000 })).toEqual({
      fromBackground: false,
      isTransientOverlay: false,
    });

    // 3) True background entry -> NEVER treated as transient even if away for only 150ms
    expect(classifyForegroundTransition({ sawBackground: true, wasAwayMs: 150 })).toEqual({
      fromBackground: true,
      isTransientOverlay: false,
    });

    // 4) Custom threshold & negative/NaN safety
    expect(classifyForegroundTransition({ sawBackground: false, wasAwayMs: -50 })).toEqual({
      fromBackground: false,
      isTransientOverlay: true,
    });
    expect(classifyForegroundTransition({ sawBackground: false, wasAwayMs: Number.NaN })).toEqual({
      fromBackground: false,
      isTransientOverlay: true,
    });
    expect(classifyForegroundTransition({ sawBackground: false, wasAwayMs: 800, transientThresholdMs: 500 })).toEqual({
      fromBackground: false,
      isTransientOverlay: false,
    });

    // 5) Full iOS lifecycle sequence: active -> inactive (Notification Center) -> active (0.8s)
    let clock = 10_000;
    const tracker = createAppStateLifecycleTracker("active", { now: () => clock });
    expect(tracker.onStateChange("inactive", (clock = 10_500))).toEqual({
      kind: "left-active",
      reason: "inactive",
      ts: 10_500,
    });
    expect(tracker.onStateChange("active", (clock = 11_300))).toEqual({
      kind: "became-active",
      ts: 11_300,
      fromBackground: false,
      wasAwayMs: 800,
      isTransientOverlay: true,
    });

    // 6) Full iOS background return sequence: active -> inactive -> background -> inactive -> active
    //    Intermediate background -> inactive must preserve sawBackground & enteredBackgroundAt!
    expect(tracker.onStateChange("inactive", (clock = 20_000))).toEqual({
      kind: "left-active",
      reason: "inactive",
      ts: 20_000,
    });
    expect(tracker.onStateChange("background", (clock = 20_400))).toEqual({
      kind: "entered-background",
      reason: "background",
      ts: 20_400,
    });
    expect(tracker.onStateChange("inactive", (clock = 38_000))).toEqual({
      kind: "noop",
      ts: 38_000,
    });
    expect(tracker.onStateChange("active", (clock = 38_400))).toEqual({
      kind: "became-active",
      ts: 38_400,
      fromBackground: true,
      wasAwayMs: 18_000,
      isTransientOverlay: false,
    });

    // 7) Markers are cleanly reset after returning to active (next brief inactive must NOT inherit sawBackground)
    expect(tracker.onStateChange("inactive", (clock = 40_000))).toEqual({
      kind: "left-active",
      reason: "inactive",
      ts: 40_000,
    });
    expect(tracker.onStateChange("active", (clock = 40_600))).toEqual({
      kind: "became-active",
      ts: 40_600,
      fromBackground: false,
      wasAwayMs: 600,
      isTransientOverlay: true,
    });

    // 8) Android direct active -> background -> active with long inactive (>=2s) also works cleanly
    expect(tracker.onStateChange("background", (clock = 50_000))).toEqual({
      kind: "entered-background",
      reason: "background",
      ts: 50_000,
    });
    expect(tracker.onStateChange("active", (clock = 50_250))).toEqual({
      kind: "became-active",
      ts: 50_250,
      fromBackground: true,
      wasAwayMs: 250,
      isTransientOverlay: false,
    });
  });

  it("runs two-phase foreground wakeup with 0ms immediate callback ahead of slow pipeline, skips pipeline on transient overlay, and avoids duplicate memento_app_active", async () => {
    const timeline: string[] = [];

    // 1) True background return: immediate fires synchronously at 0ms BEFORE async route/token pipeline settles
    let resolvePipeline!: (value: { apiBase: string; token: string | null; route: null }) => void;
    const { immediateEvent, pipelinePromise } = runTwoPhaseForegroundWakeup({
      fromBackground: true,
      wasAwayMs: 9_000,
      isTransientOverlay: false,
      apiBase: "https://mem.ihasy.com",
      token: "jwt-v1",
      onImmediate: (ev) => {
        timeline.push(`immediate:${ev.fromBackground}:${ev.wasAwayMs}:${ev.isTransientOverlay}`);
      },
      runPipeline: () => {
        timeline.push("pipeline:start");
        return new Promise((resolve) => {
          resolvePipeline = resolve;
        });
      },
    });
    expect(immediateEvent).toEqual({
      fromBackground: true,
      wasAwayMs: 9_000,
      isTransientOverlay: false,
      apiBase: "https://mem.ihasy.com",
      token: "jwt-v1",
    });
    expect(timeline).toEqual(["immediate:true:9000:false", "pipeline:start"]);
    resolvePipeline({ apiBase: "https://mem.ihasy.com", token: "jwt-v1", route: null });
    await pipelinePromise;

    // 2) Brief transient overlay skips heavy network/token pipeline completely
    const skippedPipeline = vi.fn(async () => ({ apiBase: "https://mem.ihasy.com", token: "jwt-v1", route: null }));
    const immediateSpy = vi.fn();
    const transientRes = runTwoPhaseForegroundWakeup({
      fromBackground: false,
      wasAwayMs: 400,
      isTransientOverlay: true,
      apiBase: "https://mem.ihasy.com",
      token: "jwt-v1",
      onImmediate: immediateSpy,
      runPipeline: skippedPipeline,
    });
    expect(immediateSpy).toHaveBeenCalledTimes(1);
    expect(immediateSpy).toHaveBeenCalledWith(expect.objectContaining({ isTransientOverlay: true }));
    expect(skippedPipeline).not.toHaveBeenCalled();
    expect(await transientRes.pipelinePromise).toBeNull();

    // 3) Phase-2 sync skips second memento_app_active when token & apiBase are unchanged
    const injected: string[] = [];
    const fakeWeb = { current: { injectJavaScript: (s: string) => injected.push(s) } } as never;
    const lastAuthRef = { current: { token: "jwt-v1", refreshToken: "rt-1" } };
    const prevCustomRef = { current: null as string | null | undefined };

    syncWebViewAfterPhase2Resume({
      event: { apiBase: "https://mem.ihasy.com", token: "jwt-v1", route: null, apiBaseChanged: false, tokenChanged: false, wasAwayMs: 9_000 },
      resumeResult: "noop",
      dispatchedImmediateActive: true,
      origin: "https://mem.ihasy.com",
      refreshToken: "rt-1",
      tokenUpdatedAt: 1000,
      web: fakeWeb,
      initialLoaded: true,
      lastInjectedAuthRef: lastAuthRef,
      prevCustomApiBaseRef: prevCustomRef,
    });
    expect(injected).toEqual([]);

    // 4) Phase-2 sync injects rotated token and dispatches memento_wake_stream (NOT a duplicate memento_app_active)
    syncWebViewAfterPhase2Resume({
      event: { apiBase: "https://mem.ihasy.com", token: "jwt-v2", route: null, apiBaseChanged: false, tokenChanged: true, wasAwayMs: 9_000 },
      resumeResult: "noop",
      dispatchedImmediateActive: true,
      origin: "https://mem.ihasy.com",
      refreshToken: "rt-2",
      tokenUpdatedAt: 2000,
      web: fakeWeb,
      initialLoaded: true,
      lastInjectedAuthRef: lastAuthRef,
      prevCustomApiBaseRef: prevCustomRef,
    });
    expect(injected).toHaveLength(2);
    expect(injected[0]).toContain("jwt-v2");
    expect(injected[0]).toContain("rt-2");
    expect(injected[1]).toContain("memento_wake_stream");
    expect(injected[1]).not.toContain("memento_app_active");
  });

  it("builds safe native lifecycle and liveness ping scripts, syncs route href with query params, and gates pong by origin", () => {
    const dispatched: Array<{ type: string; detail?: unknown }> = [];
    const posted: Array<Record<string, unknown>> = [];

    class FakeCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
    class FakeEvent {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
    const fakeWin = {
      dispatchEvent: (ev: { type: string; detail?: unknown }) => {
        dispatched.push({ type: ev.type, detail: ev.detail });
        return true;
      },
      ReactNativeWebView: {
        postMessage: (raw: string) => {
          posted.push(JSON.parse(raw) as Record<string, unknown>);
        },
      },
    };

    const run = (script: string) => {
      const ret = new Function("window", "CustomEvent", "Event", `return (${script.replace(/;true;$/, "")}, true)`)(
        fakeWin,
        FakeCustomEvent,
        FakeEvent,
      );
      expect(ret).toBe(true);
    };

    run(buildAppBackgroundEventScript(1_735_276_800_123.9));
    expect(dispatched.at(-1)).toEqual({
      type: "memento_app_background",
      detail: { ts: 1_735_276_800_123 },
    });

    run(buildAppActiveEventScript({ wasAwayMs: 4_321.4, fromBackground: true, immediate: true }));
    expect(dispatched.at(-1)).toEqual({
      type: "memento_app_active",
      detail: { wasAwayMs: 4321, fromBackground: true, immediate: true },
    });

    run(buildWakeStreamEventScript({ force: true, wasAwayMs: 12_500 }));
    expect(dispatched.at(-1)).toEqual({
      type: "memento_wake_stream",
      detail: { force: true, wasAwayMs: 12500 },
    });

    run(buildWebViewLivenessPingScript(7));
    expect(posted).toEqual([{ type: "pong", id: 7 }]);

    // Verify LIVENESS constants and pong privilege enforcement
    expect(LIVENESS_PROBE_MIN_AWAY_MS).toBe(15_000);
    expect(LIVENESS_PROBE_TIMEOUT_MS).toBe(3_500);
    expect(PRIVILEGED_BRIDGE_TYPES.has("pong")).toBe(true);
    expect(isTrustedWebViewOrigin("https://mem.ihasy.com/ask?id=1", "https://mem.ihasy.com")).toBe(true);
    expect(isTrustedWebViewOrigin("https://evil.example/ask", "https://mem.ihasy.com")).toBe(false);

    // Verify postRoute() emits `href: pathname + search` when query params are present (e.g. /ask?id=conv-123)
    const routePosted: Array<Record<string, unknown>> = [];
    const loc = { pathname: "/ask", search: "?id=conv-123" };
    const hist = {
      pushState: (_s: unknown, _t: string, url?: string) => {
        if (url) {
          const [p, q] = url.split("?");
          loc.pathname = p || "/";
          loc.search = q ? `?${q}` : "";
        }
      },
      replaceState: () => undefined,
    };
    const html = {
      classList: { add: () => undefined },
      getAttribute: () => null,
      appendChild: () => undefined,
      style: { setProperty: () => undefined },
    };
    class NoopObserver {
      observe() {}
      disconnect() {}
    }
    new Function(
      "document",
      "window",
      "MutationObserver",
      "history",
      "location",
      "localStorage",
      "navigator",
      INJECTED_CLIENT_HELPERS,
    )(
      { documentElement: html, head: html, addEventListener: () => undefined, querySelector: () => null, createElement: () => ({ setAttribute: () => undefined, style: {} }) },
      {
        navigator: {},
        history: hist,
        location: loc,
        addEventListener: () => undefined,
        matchMedia: () => ({ matches: false }),
        ReactNativeWebView: { postMessage: (m: string) => routePosted.push(JSON.parse(m)) },
      },
      NoopObserver,
      hist,
      loc,
      { getItem: () => null },
      {},
    );
    expect(routePosted).toContainEqual({ type: "route", path: "/ask", href: "/ask?id=conv-123" });
    hist.pushState(null, "", "/ask?id=conv-456&tab=files");
    expect(routePosted).toContainEqual({ type: "route", path: "/ask", href: "/ask?id=conv-456&tab=files" });

    // Verify bridge dispatcher routes both href tracking and pong liveness callbacks
    const onRouteChange = vi.fn();
    const onRouteHrefChange = vi.fn();
    const onPong = vi.fn();
    const ctx = {
      origin: "https://mem.ihasy.com",
      activeApiBase: "https://mem.ihasy.com",
      getToken: () => "tok",
      getGlassEnabled: () => true,
      liveActivitySeqRef: { current: 0 },
      liveActivityQueueRef: { current: [] as Array<Record<string, unknown>> },
      onThemeSnapshot: vi.fn(),
      onOverlayChange: vi.fn(),
      onGlassChange: vi.fn(),
      onRouteChange,
      onRouteHrefChange,
      onPong,
      onSseStatusChange: vi.fn(),
      onSwitchServer: vi.fn(),
      onSnapshotUpdate: vi.fn(),
    };
    dispatchWebViewBridgeMessage({ type: "route", path: "/ask", href: "/ask?id=conv-123" }, ctx);
    expect(onRouteChange).toHaveBeenCalledWith("ask");
    expect(onRouteHrefChange).toHaveBeenCalledWith("/ask?id=conv-123");

    dispatchWebViewBridgeMessage({ type: "pong", id: 7 }, ctx);
    expect(onPong).toHaveBeenCalledWith(7);
  });

  it("buildProcessRecoveryRestoreUrl restores same-origin /ask?id=... with scroll=bottom and rejects untrusted/auth URLs", () => {
    const origin = "https://mem.ihasy.com";

    // Preserves /ask?id=... and appends scroll=bottom
    expect(buildProcessRecoveryRestoreUrl("https://mem.ihasy.com/ask?id=conv-123", origin)).toBe(
      "https://mem.ihasy.com/ask?id=conv-123&scroll=bottom",
    );
    expect(buildProcessRecoveryRestoreUrl("/ask?id=conv-9", origin)).toBe(
      "https://mem.ihasy.com/ask?id=conv-9&scroll=bottom",
    );
    // Does not duplicate scroll=bottom when already present
    expect(buildProcessRecoveryRestoreUrl("https://mem.ihasy.com/ask?id=conv-123&scroll=bottom", origin)).toBe(
      "https://mem.ihasy.com/ask?id=conv-123&scroll=bottom",
    );
    // Preserves other same-origin routes without injecting scroll=bottom
    expect(buildProcessRecoveryRestoreUrl("https://mem.ihasy.com/memory/persona?tab=1", origin)).toBe(
      "https://mem.ihasy.com/memory/persona?tab=1",
    );
    expect(buildProcessRecoveryRestoreUrl("https://mem.ihasy.com/ask", origin)).toBe("https://mem.ihasy.com/ask");

    // Rejects cross-origin, auth/login/handoff, dangerous schemes, empty, and malformed URLs -> fallback to /ask
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "https://evil.example/ask?id=1",
      "http://mem.ihasy.com/ask?id=1",
      "//evil.example/ask?id=1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://mem.ihasy.com/auth/login?next=/ask",
      "https://mem.ihasy.com/auth/register",
      "https://mem.ihasy.com/auth/handoff#token=abc",
      "https://mem.ihasy.com/ask?id=1\nX-Test: 1",
      "http://[::1:bad-url",
    ]) {
      expect(buildProcessRecoveryRestoreUrl(bad, origin), `should fallback for ${String(bad)}`).toBe(
        "https://mem.ihasy.com/ask",
      );
    }

    // Trackable URL guard matches same-origin non-auth routes only
    expect(isTrackableLastKnownUrl("https://mem.ihasy.com/ask?id=conv-1", origin)).toBe(true);
    expect(isTrackableLastKnownUrl("https://mem.ihasy.com/auth/login", origin)).toBe(false);
    expect(isTrackableLastKnownUrl("https://mem.ihasy.com/auth/handoff", origin)).toBe(false);
    expect(isTrackableLastKnownUrl("https://evil.example/ask", origin)).toBe(false);

    // Rebase lastKnownUrl across LAN <-> Relay origin switch
    expect(resolveOriginSwitchRestoreUrl("http://192.168.1.50:8770/ask?id=conv-77", "https://mem.ihasy.com")).toBe(
      "https://mem.ihasy.com/ask?id=conv-77&scroll=bottom",
    );
  });

  it("clearAppBadgeAsync safely zeroes desktop badge and refreshNotificationPermissionStatus syncs both grant and revocation", async () => {
    // 1) Native iOS/Android clears badge to 0
    await clearAppBadgeAsync();
    expect(notifMocks.setBadgeCountAsync).toHaveBeenCalledTimes(1);
    expect(notifMocks.setBadgeCountAsync).toHaveBeenCalledWith(0);

    // 2) Web platform is a clean no-op
    notifMocks.os = "web";
    notifMocks.setBadgeCountAsync.mockClear();
    await clearAppBadgeAsync();
    expect(notifMocks.setBadgeCountAsync).not.toHaveBeenCalled();

    // 3) Platform error is swallowed and logged via mobile diag logger
    notifMocks.os = "ios";
    notifMocks.setBadgeCountAsync.mockRejectedValueOnce(new Error("badge api unavailable"));
    await expect(clearAppBadgeAsync()).resolves.toBeUndefined();
    expect(getMobileDiagEntries().some((e) => e.key === "notifications.clear_badge")).toBe(true);

    // 4) Permission denied -> prompt shown once -> user enables in OS Settings -> refreshNotificationPermissionStatus returns true & resets prompt flag
    notifMocks.getPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    notifMocks.requestPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    await triggerLocalNotification("提醒 1", "权限未开", undefined, "perm-1");
    expect(notifMocks.alert).toHaveBeenCalledTimes(1);
    expect(notifMocks.scheduleNotificationAsync).not.toHaveBeenCalled();

    notifMocks.getPermissionsAsync.mockResolvedValueOnce({ status: "granted" });
    expect(await refreshNotificationPermissionStatus()).toBe(true);

    // Now cached as granted -> delivers without re-calling getPermissionsAsync
    notifMocks.getPermissionsAsync.mockClear();
    await triggerLocalNotification("提醒 2", "权限开启后立即送达", undefined, "perm-2");
    expect(notifMocks.getPermissionsAsync).not.toHaveBeenCalled();
    expect(notifMocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);

    // 5) User revokes permission in OS Settings -> refreshNotificationPermissionStatus clears stale true cache back to false!
    notifMocks.getPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    expect(await refreshNotificationPermissionStatus()).toBe(false);

    // Subsequent notification re-checks OS permission (does NOT skip because cache was reset to false) and can prompt again
    notifMocks.getPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    notifMocks.requestPermissionsAsync.mockResolvedValueOnce({ status: "denied" });
    await triggerLocalNotification("提醒 3", "权限已被关闭", undefined, "perm-3");
    expect(notifMocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    expect(notifMocks.alert).toHaveBeenCalledTimes(2);
  });

  it("enforces withLiveActivity.js bounded background flush contracts and wires all mobile lifecycle hooks cleanly", () => {
    const pluginSrc = readFileSync(join(__dirname, "../plugins/withLiveActivity.js"), "utf8");
    const sessionSrc = readFileSync(join(__dirname, "../src/lib/session.tsx"), "utf8");
    const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    const recoverySrc = readFileSync(join(__dirname, "../src/lib/use-webview-recovery.ts"), "utf8");

    // 1) withLiveActivity.js: no fixed 3.0s sleep, drains queue, backfills active server runs when idle,
    //    3.5s hard ceiling, thread-safe single endBackgroundTask via BackgroundTaskGuard, and NEVER forbidden completion literal
    expect(pluginSrc).not.toContain('currentStep.contains("完成")');
    expect(pluginSrc).not.toContain("deadline: .now() + 3.0");
    expect(pluginSrc).toContain("BackgroundTaskGuard");
    expect(pluginSrc).toContain("waitUntilCommandQueueDrained()");
    expect(pluginSrc).toContain("syncWithActiveServerRunsAsync(");
    expect(pluginSrc).toContain("deadline: .now() + 3.5");
    expect(pluginSrc).toContain("timeoutWork.cancel()");
    expect(pluginSrc).toContain("bgGuard.end()");

    const resignMatch = pluginSrc.match(/@objc private func onAppWillResignActive\(\)\s*\{[\s\S]*?\n  \}/);
    expect(resignMatch).not.toBeNull();
    const resignBody = resignMatch![0];
    expect(resignBody).toContain("stopPollTimer()");
    expect(resignBody).toContain("isForegroundActive = false");
    expect(resignBody).toContain("onDefaultsChanged()");
    expect(resignBody).toContain("waitUntilCommandQueueDrained()");
    expect(resignBody).toContain("hasActiveLiveActivity()");
    expect(resignBody).toContain("hasValidServerCredentials()");
    expect(resignBody).toContain("syncWithActiveServerRunsAsync(");
    expect(resignBody).not.toContain("reschedulePollTimerIfNeeded()");

    // 2) session.tsx wires cold-start & foreground badge clear, permission refresh, and two-phase wakeup
    expect(sessionSrc).toContain("clearAppBadgeAsync()");
    expect(sessionSrc).toContain("refreshNotificationPermissionStatus()");
    expect(sessionSrc).toContain("createAppStateLifecycleTracker(");
    expect(sessionSrc).toContain("runTwoPhaseForegroundWakeup(");
    expect(sessionSrc).toContain("subscribeImmediateForeground");

    // 3) index.tsx & use-webview-recovery.ts wire immediate wake, background event, seamless SplashHandoffView recovery,
    //    liveness probe, and preserve mandatory security checks
    expect(indexSrc).toContain("isTrustedWebViewOrigin(");
    expect(indexSrc).toContain("subscribeImmediateForeground(");
    expect(indexSrc).toContain("buildAppActiveEventScript(");
    expect(indexSrc).toContain("buildAppBackgroundEventScript(");
    expect(indexSrc).toContain("useWebViewLivenessProbe(");
    expect(indexSrc).toContain("processRecovering");
    expect(indexSrc).toContain('label="正在恢复…"');
    expect(indexSrc.split("\n").length).toBeLessThan(1000);

    // Background process termination does NOT immediately call setWebViewErrored(true) before deferred recovery return
    const recoverStart = recoverySrc.indexOf("const recoverWebViewProcess = useCallback");
    const deferredReturn = recoverySrc.indexOf("pendingProcessRecoveryRef.current = true;", recoverStart);
    expect(recoverStart).toBeGreaterThan(-1);
    expect(deferredReturn).toBeGreaterThan(recoverStart);
    const recoverHead = recoverySrc.slice(recoverStart, deferredReturn);
    expect(recoverHead).not.toContain("setWebViewErrored(true)");
    expect(recoverHead).toContain("setProcessRecovering(true)");
    expect(recoverySrc).toContain("buildProcessRecoveryRestoreUrl(");
  });
});
