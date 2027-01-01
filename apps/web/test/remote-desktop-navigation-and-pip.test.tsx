// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopDeviceStatus } from "@memento/core";

import {
  buildRemoteDesktopHref,
  formatRemoteBackLabel,
  resolveSafeRemoteBackHref,
} from "@/lib/remote-desktop/navigation";
import {
  consumePendingRemoteAskPayload,
  REMOTE_ASK_BRIDGE_EVENT,
  sendRemoteScreenshotToAskAi,
  type RemoteAskBridgePayload,
} from "@/lib/remote-desktop/ask-bridge";
import {
  RemoteDesktopViewer,
  type RemoteDesktopClientLike,
} from "@/components/devices/RemoteDesktopViewer";
import { AskTopBar } from "@/components/ask/AskTopBar";
import { I18nProvider } from "@/lib/i18n";
import type { RemoteDesktopPortalContextValue } from "@/lib/remote-desktop/portal-context";
import type { RemoteDesktopClientOptions } from "@/lib/remote-desktop/client";
import { __resetMobileOverlayForTest } from "@/lib/mobile-overlay";

const portalMockRef: { current: RemoteDesktopPortalContextValue | null } = { current: null };

vi.mock("@/lib/remote-desktop/portal-context", () => ({
  useRemoteDesktopPortalOptional: () => portalMockRef.current,
}));

vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn() }),
}));

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn() }),
}));

vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => false }),
}));

vi.mock("@/lib/device-context", () => ({
  useDevice: () => ({ devices: [] }),
}));

vi.mock("@/lib/api/remote-desktop", () => ({
  getRemoteDesktopDeviceStatus: vi.fn(),
}));

import { getRemoteDesktopDeviceStatus } from "@/lib/api/remote-desktop";

const mockedGetStatus = vi.mocked(getRemoteDesktopDeviceStatus);

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeOnlineStatus(deviceId: string, name: string): RemoteDesktopDeviceStatus {
  return {
    device_id: deviceId,
    device_name: name,
    online: true,
    supported: true,
    platform: "darwin",
    displays: [
      { id: "d1", label: "Display 1", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2, primary: true },
    ],
    permissions: {
      screenRecording: "granted",
      accessibility: true,
      inputSupported: true,
      inputMethod: "macos-cgevent-jxa",
      audioSupported: true,
    },
    has_turn: false,
    ice_servers: [],
  };
}

function makeFakeClient(opts: RemoteDesktopClientOptions): RemoteDesktopClientLike & {
  sendInputSpy: ReturnType<typeof vi.fn>;
  disconnectSpy: ReturnType<typeof vi.fn>;
  setBackgroundThrottleSpy: ReturnType<typeof vi.fn>;
  setAudioSpy: ReturnType<typeof vi.fn>;
} {
  const sendInputSpy = vi.fn(() => true);
  const disconnectSpy = vi.fn(async () => undefined);
  const setBackgroundThrottleSpy = vi.fn(() => true);
  const setAudioSpy = vi.fn(() => true);

  return {
    sendInputSpy,
    disconnectSpy,
    setBackgroundThrottleSpy,
    setAudioSpy,
    connect: async () => {
      opts.callbacks?.onStateChange?.("connected");
      opts.callbacks?.onTelemetry?.({
        rttMs: 9,
        fps: 60,
        bitrateKbps: 8000,
        codec: "H.265",
        connectionType: "p2p",
        width: 1920,
        height: 1080,
        dataChannelOpen: true,
        pipeline: "native",
        encoder: "VideoToolbox HEVC HW",
        qualityLimitationReason: null,
        encodeMs: 2.1,
      });
    },
    disconnect: disconnectSpy,
    sendInput: sendInputSpy,
    switchDisplay: () => true,
    setQuality: () => true,
    setBackgroundThrottle: setBackgroundThrottleSpy,
    setAudio: setAudioSpy,
    setViewOnly: () => undefined,
    syncClipboardToHost: async () => true,
    pullClipboardFromHost: () => true,
    wakeDisplay: () => true,
    sendShortcut: () => true,
    sendText: () => true,
    releaseAllKeys: () => true,
  };
}

describe("remote-desktop navigation helpers", () => {
  it("validates safe same-origin back paths and rejects external URLs or recursive remote routes", () => {
    expect(resolveSafeRemoteBackHref("/ask")).toBe("/ask");
    expect(resolveSafeRemoteBackHref("/ask?id=conv_99")).toBe("/ask?id=conv_99");
    expect(resolveSafeRemoteBackHref("/projects/memento")).toBe("/projects/memento");
    expect(resolveSafeRemoteBackHref(null)).toBe("/devices");
    expect(resolveSafeRemoteBackHref("")).toBe("/devices");
    expect(resolveSafeRemoteBackHref("https://evil.example/phish")).toBe("/devices");
    expect(resolveSafeRemoteBackHref("//evil.example/phish")).toBe("/devices");
    expect(resolveSafeRemoteBackHref("/devices/mac-1/remote?name=Mac")).toBe("/devices");
    expect(resolveSafeRemoteBackHref("/ask\\evil")).toBe("/devices");
  });

  it("builds remote desktop URLs carrying name, safe from path, and viewOnly", () => {
    expect(
      buildRemoteDesktopHref("mac-1", { name: "MacBook Pro", from: "/ask?id=c1" }),
    ).toBe("/devices/mac-1/remote?name=MacBook%20Pro&from=%2Fask%3Fid%3Dc1");
    expect(
      buildRemoteDesktopHref("win-2", { name: "Windows", from: "https://evil.com", viewOnly: true }),
    ).toBe("/devices/win-2/remote?name=Windows&viewOnly=1");
  });

  it("formats contextual back button labels for AI Butler, Devices, and generic pages", () => {
    expect(formatRemoteBackLabel("/ask", false)).toBe("返回 AI 执事");
    expect(formatRemoteBackLabel("/ask?id=abc", true)).toBe("Back to AI Butler");
    expect(formatRemoteBackLabel("/devices", false)).toBe("返回设备");
    expect(formatRemoteBackLabel("/projects/p1", false)).toBe("返回上页");
  });
});

describe("RemoteDesktopViewer back-to-origin, background PiP, device switcher & sharpness", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockedGetStatus.mockResolvedValue(makeOnlineStatus("mac-1", "MacBook Pro"));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it("returns to originating AI Butler route, switches online devices, toggles sharpness, and supports zero-disconnect background PiP", async () => {
    let createdClient: ReturnType<typeof makeFakeClient> | null = null;
    const onMinimize = vi.fn();
    const onRestore = vi.fn();
    const onExit = vi.fn();
    const onSwitchDevice = vi.fn();

    const devices = [
      { id: "mac-1", device_id: "mac-1", name: "MacBook Pro", online: true },
      { id: "win-2", device_id: "win-2", name: "Windows Workstation", online: true },
      { id: "linux-3", device_id: "linux-3", name: "Linux Box", online: false },
    ];

    const renderViewer = async (backgroundMode: boolean) => {
      await act(async () => {
        root.render(
          <RemoteDesktopViewer
            deviceId="mac-1"
            initialDeviceName="MacBook Pro"
            initialTouchMode={false}
            backHref="/ask?id=conv_42"
            backgroundMode={backgroundMode}
            portalManaged
            availableDevices={devices}
            onMinimizeToBackground={onMinimize}
            onRestoreFromBackground={onRestore}
            onSwitchDevice={onSwitchDevice}
            onExitSession={onExit}
            clientFactory={(opts) => {
              createdClient = makeFakeClient(opts);
              return createdClient;
            }}
          />,
        );
      });
    };

    await renderViewer(false);
    await act(async () => {
      await Promise.resolve();
    });

    // 1) Back link points directly to /ask?id=conv_42 (not hardcoded /devices)
    const backLink = container.querySelector('[data-testid="rd-back-link"]') as HTMLAnchorElement | null;
    expect(backLink).not.toBeNull();
    expect(backLink?.getAttribute("href")).toBe("/ask?id=conv_42");
    expect(backLink?.getAttribute("aria-label")).toBe("返回 AI 执事");

    // 2) Text sharpness selector inside Quality popover persists preference
    const qualityBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.includes("清晰度"),
    );
    expect(qualityBtn).toBeDefined();
    await act(async () => {
      qualityBtn?.click();
    });
    const crispBtn = container.querySelector('[data-testid="rd-sharpness-crisp"]') as HTMLButtonElement | null;
    expect(crispBtn).not.toBeNull();
    await act(async () => {
      crispBtn?.click();
    });
    expect(window.localStorage.getItem("memento_rd_sharpness_v1")).toBe("crisp");
    expect(crispBtn?.getAttribute("aria-pressed")).toBe("true");

    // 3) Clicking Background button calls onMinimizeToBackground WITHOUT disconnecting
    const bgBtn = container.querySelector('[data-testid="rd-background-btn"]') as HTMLButtonElement | null;
    expect(bgBtn).not.toBeNull();
    await act(async () => {
      bgBtn?.click();
    });
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(createdClient!.disconnectSpy).not.toHaveBeenCalled();

    // 4) Switching to backgroundMode={true} keeps video/canvas mounted, throttles stream to 10fps,
    //    stops intercepting keyboard events, and supports collapse-to-pill + restore + close
    const videoElBefore = container.querySelector('[data-testid="rd-video"]');
    await renderViewer(true);
    expect(container.querySelector('[data-testid="rd-video"]')).toBe(videoElBefore);
    expect(createdClient!.setBackgroundThrottleSpy).toHaveBeenCalledWith(true);
    expect(container.querySelector('[data-testid="rd-pip-header"]')).not.toBeNull();

    // Keyboard events while backgrounded MUST NOT be forwarded to remote host (so AI Butler typing works cleanly)
    createdClient!.sendInputSpy.mockClear();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", bubbles: true }));
    });
    expect(createdClient!.sendInputSpy).not.toHaveBeenCalled();

    // Collapse PiP to compact pill and restore fullscreen
    const collapseBtn = container.querySelector('[data-testid="rd-pip-toggle-collapse-btn"]') as HTMLButtonElement;
    await act(async () => {
      collapseBtn.click();
    });
    expect(container.querySelector('[data-testid="rd-pip-pill"]')).not.toBeNull();

    const restoreBtn = container.querySelector('[data-testid="rd-pip-restore-btn"]') as HTMLButtonElement;
    await act(async () => {
      restoreBtn.click();
    });
    expect(onRestore).toHaveBeenCalledTimes(1);

    // Restoring to fullscreen resumes full 60fps
    await renderViewer(false);
    expect(createdClient!.setBackgroundThrottleSpy).toHaveBeenCalledWith(false);

    // 5) In-toolbar Device Switcher lists online/offline devices and switches cleanly
    const switchBtn = container.querySelector('[data-testid="rd-switch-device-btn"]') as HTMLButtonElement;
    expect(switchBtn).not.toBeNull();
    await act(async () => {
      switchBtn.click();
    });
    const offlineOpt = container.querySelector(
      '[data-testid="rd-switch-device-option-linux-3"]',
    ) as HTMLButtonElement;
    expect(offlineOpt.disabled).toBe(true);
    const winOpt = container.querySelector(
      '[data-testid="rd-switch-device-option-win-2"]',
    ) as HTMLButtonElement;
    await act(async () => {
      winOpt.click();
    });
    expect(onSwitchDevice).toHaveBeenCalledWith("win-2", "Windows Workstation");
  });

  it("supports Ask AI screenshot bridge, PiP size/mute toggles, and AskTopBar active background session resume card", async () => {
    // 1) ask-bridge dispatches CustomEvent and queues payload once for cold-mount consumers
    const receivedEvents: RemoteAskBridgePayload[] = [];
    const listener = (ev: Event) => {
      receivedEvents.push((ev as CustomEvent<RemoteAskBridgePayload>).detail);
    };
    window.addEventListener(REMOTE_ASK_BRIDGE_EVENT, listener);
    const sampleFile = new File([new Uint8Array([137, 80, 78, 71])], "snap.png", { type: "image/png" });
    sendRemoteScreenshotToAskAi(sampleFile, "看看报错");
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]?.files[0]?.name).toBe("snap.png");
    expect(receivedEvents[0]?.text).toBe("看看报错");
    expect(consumePendingRemoteAskPayload()?.text).toBe("看看报错");
    expect(consumePendingRemoteAskPayload()).toBeNull();
    window.removeEventListener(REMOTE_ASK_BRIDGE_EVENT, listener);

    // 2) RemoteDesktopViewer Ask AI button captures current video frame, fires ask-bridge event, and minimizes to /ask
    let createdClient: ReturnType<typeof makeFakeClient> | null = null;
    const onMinimize = vi.fn();
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback) => {
      cb(new Blob(["png"], { type: "image/png" }));
    }) as unknown as typeof HTMLCanvasElement.prototype.toBlob;

    const bridgeEvents: RemoteAskBridgePayload[] = [];
    const onBridge = (ev: Event) => bridgeEvents.push((ev as CustomEvent<RemoteAskBridgePayload>).detail);
    window.addEventListener(REMOTE_ASK_BRIDGE_EVENT, onBridge);

    try {
      const renderViewer = async (backgroundMode: boolean) => {
        await act(async () => {
          root.render(
            <RemoteDesktopViewer
              deviceId="mac-1"
              initialDeviceName="MacBook Pro"
              initialTouchMode={false}
              backHref="/devices"
              backgroundMode={backgroundMode}
              portalManaged
              onMinimizeToBackground={onMinimize}
              clientFactory={(opts) => {
                createdClient = makeFakeClient(opts);
                return createdClient;
              }}
            />,
          );
        });
      };

      await renderViewer(false);
      await act(async () => {
        await Promise.resolve();
      });

      const videoEl = container.querySelector('[data-testid="rd-video"]') as HTMLVideoElement;
      Object.defineProperty(videoEl, "videoWidth", { configurable: true, value: 1920 });
      Object.defineProperty(videoEl, "videoHeight", { configurable: true, value: 1080 });

      const askAiBtn = container.querySelector('[data-testid="rd-ask-ai-btn"]') as HTMLButtonElement | null;
      expect(askAiBtn).not.toBeNull();
      await act(async () => {
        askAiBtn?.click();
        await Promise.resolve();
      });

      expect(bridgeEvents).toHaveLength(1);
      expect(bridgeEvents[0]?.files[0]?.type).toBe("image/png");
      expect(bridgeEvents[0]?.text).toContain("MacBook Pro");
      expect(onMinimize).toHaveBeenCalledWith("/ask");
      expect(createdClient!.disconnectSpy).not.toHaveBeenCalled();

      // 3) PiP header supports desktop size toggle (320px -> 480px) & quick audio mute toggle
      await renderViewer(true);
      const viewerRoot = container.querySelector('[data-testid="remote-desktop-viewer"]') as HTMLElement;
      expect(viewerRoot.style.width).toBe("320px");

      const pipSizeBtn = container.querySelector('[data-testid="rd-pip-size-btn"]') as HTMLButtonElement | null;
      expect(pipSizeBtn).not.toBeNull();
      await act(async () => {
        pipSizeBtn?.click();
      });
      expect(viewerRoot.style.width).toBe("480px");
      expect(viewerRoot.style.height).toBe("310px");

      const pipMuteBtn = container.querySelector('[data-testid="rd-pip-mute-btn"]') as HTMLButtonElement | null;
      expect(pipMuteBtn).not.toBeNull();
      await act(async () => {
        pipMuteBtn?.click();
      });
      expect(createdClient!.setAudioSpy).toHaveBeenCalledWith(true);

      // 4) AskTopBar highlights Remote Desktop button and renders active background resume & disconnect controls
      const restoreFullscreen = vi.fn();
      const closeSession = vi.fn();
      portalMockRef.current = {
        session: {
          deviceId: "mac-1",
          deviceName: "MacBook Pro",
          backHref: "/ask",
          remoteHref: "/devices/mac-1/remote?from=%2Fask",
        },
        backgrounded: true,
        activateSession: vi.fn(),
        minimizeToBackground: vi.fn(),
        restoreFullscreen,
        switchDevice: vi.fn(),
        closeSession,
      };

      await act(async () => {
        root.render(
          <I18nProvider>
            <AskTopBar
              conversationCount={1}
              turnCount={1}
              activeConversationId="conv-1"
              title="测试对话"
              agent={{ id: "claude_code", name: "Claude Code", brandId: "claude_code" }}
              agentColor="#D97757"
              executionMode="claude"
              selectedDevice="mac-1"
              quotasData={null}
              selecting={false}
              onOpenHistory={vi.fn()}
              onOpenQuota={vi.fn()}
              onNewChat={vi.fn()}
              onToggleSelectTurns={vi.fn()}
              onExportMarkdown={vi.fn()}
              onShare={vi.fn()}
            />
          </I18nProvider>,
        );
      });

      const quickRestoreBtn = container.querySelector('[data-testid="ask-rd-quick-restore-btn"]') as HTMLButtonElement;
      expect(quickRestoreBtn).not.toBeNull();
      expect(quickRestoreBtn.textContent).toContain("远程后台");
      // Clicking the primary background pill immediately restores fullscreen in 1 tap (no dropdown required)
      await act(async () => {
        quickRestoreBtn.click();
      });
      expect(restoreFullscreen).toHaveBeenCalledTimes(1);

      // Adjacent chevron button still opens the dropdown menu with active resume & disconnect controls
      const topBarRdBtn = container.querySelector('[data-testid="ask-remote-desktop-btn"]') as HTMLButtonElement;
      await act(async () => {
        topBarRdBtn.click();
      });
      await vi.waitFor(() => {
        expect(document.body.querySelector('[data-testid="ask-rd-resume-active"]')).not.toBeNull();
      });
      const resumeCard = document.body.querySelector('[data-testid="ask-rd-resume-active"]');
      expect(resumeCard).not.toBeNull();
      expect(resumeCard?.textContent).toContain("MacBook Pro");

      const resumeBtn = document.body.querySelector('[data-testid="ask-rd-resume-btn"]') as HTMLButtonElement;
      await act(async () => {
        resumeBtn.click();
      });
      expect(restoreFullscreen).toHaveBeenCalledTimes(2);

      await act(async () => {
        topBarRdBtn.click();
      });
      await vi.waitFor(() => {
        expect(document.body.querySelector('[data-testid="ask-rd-close-bg-btn"]')).not.toBeNull();
      });
      const closeBgBtn = document.body.querySelector('[data-testid="ask-rd-close-bg-btn"]') as HTMLButtonElement;
      await act(async () => {
        closeBgBtn.click();
      });
      expect(closeSession).toHaveBeenCalledWith({ navigateBack: false });
    } finally {
      portalMockRef.current = null;
      window.removeEventListener(REMOTE_ASK_BRIDGE_EVENT, onBridge);
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
      consumePendingRemoteAskPayload();
    }
  });

  it("auto-shows local OS cursor for legacy Windows native hosts lacking cursorEmbedded, and hides it when cursorEmbedded=true", async () => {
    mockedGetStatus.mockResolvedValue({
      ...makeOnlineStatus("win-legacy", "DESKTOP-KR9IPP4"),
      platform: "win32",
    });

    let capturedCallbacks: RemoteDesktopClientOptions["callbacks"] | undefined;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="win-legacy"
          initialDeviceName="DESKTOP-KR9IPP4"
          initialTouchMode={false}
          clientFactory={(opts) => {
            capturedCallbacks = opts.callbacks;
            return makeFakeClient(opts);
          }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLElement;
    expect(stage).not.toBeNull();

    // Legacy Windows host (e.g. v1.0.299) enters native GPU mode WITHOUT cursorEmbedded: true -> local cursor MUST stay visible
    await act(async () => {
      capturedCallbacks?.onNativeVideoState?.({
        active: true,
        codec: "h264",
        encoder: "NVIDIA H.264 Encoder MFT",
        width: 1920,
        height: 1080,
        fps: 60,
      });
      capturedCallbacks?.onCursorShape?.("pointer");
    });
    expect(stage.style.cursor).toBe("pointer");

    // Upgraded Windows host (v1.0.308+) advertises cursorEmbedded: true -> local cursor hides automatically (single remote cursor)
    await act(async () => {
      capturedCallbacks?.onNativeVideoState?.({
        active: true,
        codec: "h264",
        encoder: "NVIDIA H.264 Encoder MFT",
        width: 1920,
        height: 1080,
        fps: 60,
        cursorEmbedded: true,
      });
    });
    expect(stage.style.cursor).toBe("none");
  });

  it("toggles non-intrusive Live Performance Diagnostics HUD when clicking telemetry badge", async () => {
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-1"
          initialDeviceName="MacBook Pro"
          initialTouchMode={false}
          clientFactory={(opts) => makeFakeClient(opts)}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Hidden by default
    expect(container.querySelector('[data-testid="rd-perf-hud"]')).toBeNull();

    const badge = container.querySelector('[data-testid="rd-telemetry-badge"]') as HTMLButtonElement | null;
    expect(badge).not.toBeNull();
    expect(badge?.tagName).toBe("BUTTON");
    expect(badge?.getAttribute("aria-pressed")).toBe("false");

    // Click badge -> opens diagnostics HUD showing live encoder, resolution/FPS, bitrate, RTT, encodeMs, healthy status
    await act(async () => {
      badge?.click();
    });
    expect(badge?.getAttribute("aria-pressed")).toBe("true");
    const hud = container.querySelector('[data-testid="rd-perf-hud"]') as HTMLElement | null;
    expect(hud).not.toBeNull();
    expect(hud?.textContent).toContain("实时性能诊断");
    expect(hud?.textContent).toContain("VideoToolbox HEVC HW");
    expect(hud?.textContent).toContain("1920×1080");
    expect(hud?.textContent).toContain("60fps");
    expect(hud?.textContent).toContain("9ms");
    expect(hud?.textContent).toContain("2.1ms");
    expect(hud?.textContent).toContain("正常");

    // Close button hides HUD cleanly
    const closeBtn = container.querySelector('[data-testid="rd-perf-hud-close"]') as HTMLButtonElement | null;
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn?.click();
    });
    expect(container.querySelector('[data-testid="rd-perf-hud"]')).toBeNull();
    expect(badge?.getAttribute("aria-pressed")).toBe("false");
  });

  it("persists quality/fit/audio/scrollLock/display preferences, reorders mobile touch bar with 1-tap display cycle, and handles local desktop hotkeys", async () => {
    mockedGetStatus.mockResolvedValue({
      ...makeOnlineStatus("mac-multi", "Studio Mac"),
      displays: [
        { id: "d1", label: "Built-in", x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2, primary: true },
        { id: "d2", label: "4K Monitor", x: 1920, y: 0, width: 3840, height: 2160, scaleFactor: 2, primary: false },
      ],
    });
    const switchDisplaySpy = vi.fn(() => true);
    const sendShortcutSpy = vi.fn(() => true);
    const sendInputSpy = vi.fn(() => true);
    const onMinimize = vi.fn();

    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-multi"
          initialDeviceName="Studio Mac"
          initialTouchMode={true}
          onMinimizeToBackground={onMinimize}
          clientFactory={(opts) => {
            const base = makeFakeClient(opts);
            return {
              ...base,
              switchDisplay: switchDisplaySpy,
              sendShortcut: sendShortcutSpy,
              sendInput: sendInputSpy,
            };
          }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1) Mobile touch bar puts high-frequency keys (Keyboard, ScrollLock, Mode, Zoom, SwitchDisplay, Paste, Copy) up front
    const touchBar = container.querySelector('[data-testid="rd-touch-bar"]') as HTMLElement;
    const orderedTestIds = Array.from(touchBar.querySelectorAll("button[data-testid]")).map((b) =>
      b.getAttribute("data-testid"),
    );
    const idxScrollLock = orderedTestIds.indexOf("rd-touch-scroll-lock-btn");
    const idxSwitchDisplay = orderedTestIds.indexOf("rd-touch-switch-display-btn");
    const idxPaste = orderedTestIds.indexOf("rd-touch-paste-btn");
    const idxCopy = orderedTestIds.indexOf("rd-touch-copy-btn");
    const idxSwitchApp = orderedTestIds.indexOf("rd-touch-switch-app-btn");
    const idxScrollUp = orderedTestIds.indexOf("rd-touch-scroll-up");
    expect(idxScrollLock).toBeGreaterThan(0);
    expect(idxSwitchDisplay).toBeGreaterThan(idxScrollLock);
    expect(idxPaste).toBeGreaterThan(idxSwitchDisplay);
    expect(idxCopy).toBeGreaterThan(idxPaste);
    expect(idxSwitchApp).toBeGreaterThan(idxCopy);
    expect(idxScrollUp).toBeGreaterThan(idxSwitchApp);

    // 2) Clicking 1-tap Switch Display cycles d1 -> d2 and persists per-device display preference
    const switchDisplayBtn = container.querySelector('[data-testid="rd-touch-switch-display-btn"]') as HTMLButtonElement;
    expect(switchDisplayBtn.textContent).toContain("1/2");
    await act(async () => {
      switchDisplayBtn.click();
    });
    expect(switchDisplaySpy).toHaveBeenCalledWith("d2");
    expect(switchDisplayBtn.textContent).toContain("2/2");

    // 3) Clicking 1-tap Switch App sends Meta+Tab on macOS host
    const switchAppBtn = container.querySelector('[data-testid="rd-touch-switch-app-btn"]') as HTMLButtonElement;
    await act(async () => {
      switchAppBtn.click();
    });
    expect(sendShortcutSpy).toHaveBeenCalledWith(["Meta", "Tab"]);

    // 4) Single-finger scroll lock defaults to ON and toggling persists in localStorage
    const scrollLockBtn = container.querySelector('[data-testid="rd-touch-scroll-lock-btn"]') as HTMLButtonElement;
    expect(scrollLockBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      scrollLockBtn.click();
    });
    expect(window.localStorage.getItem("memento_rd_scroll_lock_v1")).toBe("0");
    await act(async () => {
      scrollLockBtn.click();
    });
    expect(window.localStorage.getItem("memento_rd_scroll_lock_v1")).toBe("1");

    // 5) Desktop local hotkeys (Ctrl+Alt+Shift + P / D / B) work without leaking keys to remote host
    const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLElement;
    stage.focus();
    sendInputSpy.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyP", key: "P", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="rd-perf-hud"]')).not.toBeNull();
    expect(sendInputSpy).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyD", key: "D", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(switchDisplaySpy).toHaveBeenCalledWith("d1");
    expect(sendInputSpy).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { code: "KeyB", key: "B", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true }),
      );
    });
    expect(onMinimize).toHaveBeenCalledTimes(1);
    expect(sendInputSpy).not.toHaveBeenCalled();
  });
});
