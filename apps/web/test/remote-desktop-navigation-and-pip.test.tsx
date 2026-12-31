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
  RemoteDesktopViewer,
  type RemoteDesktopClientLike,
} from "@/components/devices/RemoteDesktopViewer";
import type { RemoteDesktopClientOptions } from "@/lib/remote-desktop/client";
import { __resetMobileOverlayForTest } from "@/lib/mobile-overlay";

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
} {
  const sendInputSpy = vi.fn(() => true);
  const disconnectSpy = vi.fn(async () => undefined);
  const setBackgroundThrottleSpy = vi.fn(() => true);

  return {
    sendInputSpy,
    disconnectSpy,
    setBackgroundThrottleSpy,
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
    setAudio: () => true,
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
});
