import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  share: vi.fn(async () => ({ action: "sharedAction" })),
  settingsSet: vi.fn(),
  hapticSelection: vi.fn(async () => {}),
  hapticImpact: vi.fn(async () => {}),
  hapticNotification: vi.fn(async () => {}),
  saveLocalSnapshot: vi.fn(async () => {}),
  triggerLocalNotification: vi.fn(async () => {}),
  shareRemoteFileNatively: vi.fn(async () => ({ ok: true })),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: <T,>(obj: Record<string, T>) => obj.ios ?? obj.default },
  Alert: { alert: mocks.alert },
  Settings: { set: mocks.settingsSet },
  Share: { share: mocks.share },
  AppState: { currentState: "active", addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
  Linking: { getInitialURL: vi.fn(async () => null), addEventListener: vi.fn(() => ({ remove: vi.fn() })), openURL: vi.fn(async () => {}) },
  useColorScheme: () => "light",
}));

vi.mock("expo-haptics", () => ({
  selectionAsync: mocks.hapticSelection,
  impactAsync: mocks.hapticImpact,
  notificationAsync: mocks.hapticNotification,
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
}));

vi.mock("../src/lib/notifications", () => ({
  triggerLocalNotification: mocks.triggerLocalNotification,
  markAsNotified: vi.fn(),
}));

vi.mock("../src/lib/session", () => ({
  SNAPSHOT_CONVOS_KEY: "memento_snapshot_convos",
  saveLocalSnapshot: mocks.saveLocalSnapshot,
}));

vi.mock("../src/lib/file-share", () => ({
  shareRemoteFileNatively: mocks.shareRemoteFileNatively,
}));

import {
  buildPendingUrlNavigationScript,
  dispatchWebViewBridgeMessage,
  isLoginPage,
  sameOrigin,
  tabBarLayoutKey,
} from "../src/lib/webview-message-handler";

const REPO_ROOT = join(__dirname, "../../..");

describe("capstone round 10 infra, release pipelines, K8s headers/probes, and mobile shell decomposition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("desktop-release.yml builds web standalone once in build-web (ubuntu-latest), defaults macOS runner to macos-latest, and shares artifact cleanly", () => {
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/desktop-release.yml"), "utf8");

    // 1) Never triggers on pull_request (self-hosted macOS runner security iron rule)
    expect(workflow).not.toMatch(/^\s*pull_request\s*:/m);
    expect(workflow).toContain('tags:\n      - "v*"');

    // 2) macos_runner defaults to macos-latest (both workflow_dispatch default & push-tag fallback) and retains macos-15 & self-hosted-macos-arm64
    expect(workflow).toMatch(/macos_runner:[\s\S]*?default:\s*"macos-latest"/);
    expect(workflow).toContain("- macos-15");
    expect(workflow).toContain("- macos-latest");
    expect(workflow).toContain("- self-hosted-macos-arm64");
    expect(workflow).toContain("os: ${{ inputs.macos_runner || 'macos-latest' }}");

    // 3) Dedicated Linux build-web job verifies zero native binaries & tars standalone + static + public
    const buildWebStart = workflow.indexOf("  build-web:\n");
    const buildElectronStart = workflow.indexOf("  build-electron:\n");
    expect(buildWebStart).toBeGreaterThan(-1);
    expect(buildElectronStart).toBeGreaterThan(buildWebStart);

    const buildWebSection = workflow.slice(buildWebStart, buildElectronStart);
    expect(buildWebSection).toContain("runs-on: ubuntu-latest");
    expect(buildWebSection).toContain("npm run build -w web");
    expect(buildWebSection).toContain("*.node");
    expect(buildWebSection).toContain("*.dylib");
    expect(buildWebSection).toContain("*.so");
    expect(buildWebSection).toContain("*.dll");
    expect(buildWebSection).toContain("tar -czf");
    expect(buildWebSection).toContain("apps/web/.next/standalone");
    expect(buildWebSection).toContain("apps/web/.next/static");
    expect(buildWebSection).toContain("apps/web/public");
    expect(buildWebSection).toContain("name: web-standalone");

    // 4) build-electron depends on build-web, downloads & untars web-standalone, skips redundant web build & workspace install, and caches npm on macOS too
    const androidStart = workflow.indexOf("  android:\n");
    const buildElectronSection = workflow.slice(buildElectronStart, androidStart);
    expect(buildElectronSection).toContain("needs: [build-web]");
    expect(buildElectronSection).toContain("name: web-standalone");
    expect(buildElectronSection).toContain("tar -xzf");
    expect(buildElectronSection).not.toContain("npm run build -w web");
    const npmCiLines = buildElectronSection.split("\n").filter((l) => /^\s*run:\s*npm ci\b/.test(l));
    expect(npmCiLines).toHaveLength(1);
    expect(npmCiLines[0]).not.toContain("--workspace web");
    expect(buildElectronSection).not.toContain("if: matrix.os == 'ubuntu-latest' || matrix.os == 'windows-latest'");
    expect(buildElectronSection).toContain("runner.os == 'macOS'");
  });

  it("ios-testflight.yml enforces workflow_dispatch + ios-release environment, 7-secret validation, clean PATH exportArchive, and altool upload", () => {
    const iosWorkflowPath = join(REPO_ROOT, ".github/workflows/ios-testflight.yml");
    expect(existsSync(iosWorkflowPath)).toBe(true);
    const workflow = readFileSync(iosWorkflowPath, "utf8");

    // Manual dispatch only, never PR-triggered, protected by ios-release environment
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).not.toMatch(/^\s*pull_request\s*:/m);
    expect(workflow).toContain("environment: ios-release");
    expect(workflow).toMatch(/macos_runner:[\s\S]*?default:\s*"macos-latest"/);
    expect(workflow).toContain("- self-hosted-macos-arm64");
    expect(workflow).toContain("runs-on: ${{ inputs.macos_runner || 'macos-latest' }}");

    // Validates all 7 required Secrets with clear Chinese guidance
    for (const secretName of [
      "ASC_KEY_ID",
      "ASC_ISSUER_ID",
      "ASC_API_KEY_P8",
      "IOS_CERT_P12_BASE64",
      "IOS_CERT_PASSWORD",
      "IOS_PROVISION_PROFILE_BASE64",
      "IOS_LIVE_ACTIVITY_PROFILE_BASE64",
    ]) {
      expect(workflow, `missing secret check for ${secretName}`).toContain(secretName);
    }
    expect(workflow).toContain("Settings -> Environments -> ios-release -> Environment secrets");

    // Full Expo prebuild -> pod install -> xcodebuild archive -> clean-PATH -exportArchive -> altool upload
    expect(workflow).toContain("npx expo prebuild --platform ios --clean");
    expect(workflow).toContain("pod install");
    expect(workflow).toContain("xcodebuild archive");
    expect(workflow).toContain('PATH="/usr/bin:/bin:/usr/sbin:/sbin" xcodebuild -exportArchive');
    expect(workflow).toContain("xcrun altool --upload-app");
    expect(workflow).toContain("com.ihasy.memento.MementoLiveActivity");
    expect(workflow).toContain("if: always()");
  });

  it("unifies Traefik security headers in deploy/k8s/ingress.yaml with apps/web/next.config.ts and adds /health/ready readinessProbe to api-worker.yaml", () => {
    const ingressYaml = readFileSync(join(REPO_ROOT, "deploy/k8s/ingress.yaml"), "utf8");
    const nextConfig = readFileSync(join(REPO_ROOT, "apps/web/next.config.ts"), "utf8");
    const apiWorkerYaml = readFileSync(join(REPO_ROOT, "deploy/k8s/api-worker.yaml"), "utf8");

    // Traefik ingress and Next.js security headers match 1:1 (DENY + microphone=())
    expect(nextConfig).toContain('{ key: "X-Frame-Options", value: "DENY" }');
    expect(nextConfig).toContain('{ key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" }');
    expect(ingressYaml).toContain("customFrameOptionsValue: DENY");
    expect(ingressYaml).not.toContain("customFrameOptionsValue: SAMEORIGIN");
    expect(ingressYaml).toContain("permissionsPolicy: camera=(self), microphone=(), geolocation=()");
    expect(ingressYaml).not.toContain("microphone=(self)");

    // api-worker listens on :8000 (/health/ready) and now has readinessProbe alongside startup/liveness probes
    expect(apiWorkerYaml).toContain("readinessProbe:");
    expect(apiWorkerYaml).toContain("httpGet: { path: /health/ready, port: 8000 }");
    expect(apiWorkerYaml).not.toContain("kind: Service");
    expect(apiWorkerYaml).not.toContain("kind: Ingress");
  });

  it("removes dead Python parity batch scripts while preserving legacy blueprint compatibility script", () => {
    expect(existsSync(join(REPO_ROOT, "scripts/python-parity/record_batch2.py"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "scripts/python-parity/record_all.py"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "scripts/legacy/project_blueprint.v20261123.mjs"))).toBe(true);
  });

  it("slims apps/mobile/src/app/index.tsx under 1,000 lines and preserves extracted WebView bridge handler contracts", () => {
    const indexSrc = readFileSync(join(REPO_ROOT, "apps/mobile/src/app/index.tsx"), "utf8");
    const lineCount = indexSrc.split("\n").length;
    expect(lineCount).toBeLessThan(1000);
    expect(indexSrc).toContain("export { tabBarInsetScript, type TabBarLayout };");
    expect(indexSrc).toContain("export default function WebShell()");
    expect(indexSrc).toContain("dispatchWebViewBridgeMessage(");
    expect(indexSrc).toContain("useNotifyFeedPoller(");
    expect(indexSrc).toContain("useDeepLinkSubscriptions(");
    expect(indexSrc).toContain("useWebViewNavigationAndRecovery(");

    // Pure helpers from extracted webview-message-handler.ts
    expect(sameOrigin("https://mem.ihasy.com/ask?id=1", "https://mem.ihasy.com")).toBe(true);
    expect(sameOrigin("https://mem.ihasy.com.evil.com/ask", "https://mem.ihasy.com")).toBe(false);
    expect(isLoginPage("https://mem.ihasy.com/auth/login?next=/ask", "https://mem.ihasy.com")).toBe(true);
    expect(isLoginPage("https://mem.ihasy.com/ask", "https://mem.ihasy.com")).toBe(false);
    expect(tabBarLayoutKey({ inset: 80, compact: false, side: 0, bottom: 16 })).toBe("80:0:0:16");
    expect(buildPendingUrlNavigationScript("https://mem.ihasy.com/tasks")).toContain("__memento_navigate");

    // Bridge dispatcher routes overlay, route, sse_status, live_activity, and snapshot identically
    const onOverlayChange = vi.fn();
    const onRouteChange = vi.fn();
    const onSseStatusChange = vi.fn();
    const onSnapshotUpdate = vi.fn();
    const seqRef = { current: 0 };
    const queueRef = { current: [] as Array<Record<string, unknown>> };
    const ctx = {
      origin: "https://mem.ihasy.com",
      activeApiBase: "https://mem.ihasy.com",
      getToken: () => "tok-1",
      getGlassEnabled: () => true,
      liveActivitySeqRef: seqRef,
      liveActivityQueueRef: queueRef,
      onThemeSnapshot: vi.fn(),
      onOverlayChange,
      onGlassChange: vi.fn(),
      onRouteChange,
      onSseStatusChange,
      onSwitchServer: vi.fn(),
      onSnapshotUpdate,
    };

    dispatchWebViewBridgeMessage({ type: "overlay", active: true, bg: "#000000", dark: true }, ctx);
    expect(onOverlayChange).toHaveBeenCalledWith({ active: true, bg: "#000000", dark: true });

    dispatchWebViewBridgeMessage({ type: "route", path: "/plans/p1" }, ctx);
    expect(onRouteChange).toHaveBeenCalledWith("inbox");

    dispatchWebViewBridgeMessage({ type: "sse_status", connected: true }, ctx);
    expect(onSseStatusChange).toHaveBeenCalledWith(true);

    dispatchWebViewBridgeMessage({ type: "live_activity", action: "start", conversationId: "c1" }, ctx);
    expect(seqRef.current).toBeGreaterThan(0);
    expect(queueRef.current).toHaveLength(1);
    expect(mocks.settingsSet).toHaveBeenCalled();

    dispatchWebViewBridgeMessage({ type: "snapshot", conversations: [{ id: "c1", title: "测试会话" }] }, ctx);
    expect(mocks.saveLocalSnapshot).toHaveBeenCalledWith("memento_snapshot_convos", [{ id: "c1", title: "测试会话" }]);
    expect(onSnapshotUpdate).toHaveBeenCalledWith([{ id: "c1", title: "测试会话" }]);
  });
});
