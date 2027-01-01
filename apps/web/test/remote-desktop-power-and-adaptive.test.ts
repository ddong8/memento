// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopDeviceStatus } from "@memento/core";
import type { RemoteDesktopClientOptions } from "@/lib/remote-desktop/client";
import { __resetMobileOverlayForTest } from "@/lib/mobile-overlay";

const pipelineState = vi.hoisted(() => ({
  canUseWorker: true,
  metrics: {
    renderFps: 0,
    decodeMs: 3.24,
    queueSize: 0,
    droppedFrames: 0,
    coalescedFrames: 0,
    recoveries: 0,
    width: 1920,
    height: 1080,
    lastFrameId: 42,
  },
}));

vi.mock("@/lib/remote-desktop/webcodecs-worker-pipeline", () => ({
  canUseWebCodecsWorker: () => pipelineState.canUseWorker,
  WebCodecsWorkerPipeline: class MockWorkerPipeline {
    feedFrame = vi.fn();
    isDisposed = () => false;
    isConfigured = () => true;
    setSharpness = vi.fn();
    setZoomScale = vi.fn();
    setViewportSize = vi.fn();
    refreshViewportSize = vi.fn();
    captureSnapshotBlob = vi.fn(async () => null);
    getMetrics = () => ({ ...pipelineState.metrics });
    dispose = vi.fn();
  },
}));

vi.mock("@/lib/remote-desktop/webcodecs-player", () => ({
  WebCodecsVideoPipeline: class MockMainPipeline {
    feedFrame = vi.fn();
    isDisposed = () => false;
    isConfigured = () => true;
    setSharpness = vi.fn();
    setZoomScale = vi.fn();
    setViewportSize = vi.fn();
    refreshViewportSize = vi.fn();
    captureSnapshotBlob = vi.fn(async () => null);
    getMetrics = () => ({ ...pipelineState.metrics });
    dispose = vi.fn();
  },
  detectMobileViewport: () => false,
  probeNativeVideoCapabilities: vi.fn(async () => ({ supported: true, codecs: ["hevc", "h264"] })),
}));

vi.mock("@/lib/device-context", () => ({
  useDevice: () => ({ devices: [] }),
}));

vi.mock("@/lib/api/remote-desktop", () => ({
  getRemoteDesktopDeviceStatus: vi.fn(),
}));

import { getRemoteDesktopDeviceStatus } from "@/lib/api/remote-desktop";
import {
  RemoteDesktopViewer,
  type RemoteDesktopClientLike,
} from "@/components/devices/RemoteDesktopViewer";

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
      {
        id: "d1",
        label: "Display 1",
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        scaleFactor: 2,
        primary: true,
      },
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

interface FakeClientHandle extends RemoteDesktopClientLike {
  opts: RemoteDesktopClientOptions;
  setCustomFpsSpy: ReturnType<typeof vi.fn>;
  setBackgroundThrottleSpy: ReturnType<typeof vi.fn>;
  sendNativeVideoAckSpy: ReturnType<typeof vi.fn>;
  reportNativeRenderStatsSpy: ReturnType<typeof vi.fn>;
  disconnectSpy: ReturnType<typeof vi.fn>;
}

function makeFakeClient(opts: RemoteDesktopClientOptions, autoConnectNow = true): FakeClientHandle {
  const setCustomFpsSpy = vi.fn(() => true);
  const setBackgroundThrottleSpy = vi.fn(() => true);
  const sendNativeVideoAckSpy = vi.fn();
  const reportNativeRenderStatsSpy = vi.fn();
  const disconnectSpy = vi.fn(async () => undefined);

  return {
    opts,
    setCustomFpsSpy,
    setBackgroundThrottleSpy,
    sendNativeVideoAckSpy,
    reportNativeRenderStatsSpy,
    disconnectSpy,
    connect: async () => {
      if (!autoConnectNow) return;
      opts.callbacks?.onStateChange?.("connected");
      opts.callbacks?.onTelemetry?.({
        rttMs: 11,
        fps: 60,
        bitrateKbps: 9200,
        codec: "H.265",
        connectionType: "p2p",
        width: 1920,
        height: 1080,
        dataChannelOpen: true,
        pipeline: "native",
        encoder: "VideoToolbox HEVC HW",
        qualityLimitationReason: null,
        encodeMs: 1.9,
      });
    },
    disconnect: disconnectSpy,
    sendInput: () => true,
    switchDisplay: () => true,
    setQuality: () => true,
    setBackgroundThrottle: setBackgroundThrottleSpy,
    setCustomFps: setCustomFpsSpy,
    setAudio: () => true,
    setViewOnly: () => undefined,
    syncClipboardToHost: async () => true,
    pullClipboardFromHost: () => true,
    wakeDisplay: () => true,
    sendShortcut: () => true,
    sendText: () => true,
    releaseAllKeys: () => true,
    sendNativeVideoAck: sendNativeVideoAckSpy,
    reportNativeRenderStats: reportNativeRenderStatsSpy,
  };
}

describe("RemoteDesktopViewer power saving, mobile idle ACK slowdown, and live decode telemetry", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    window.localStorage.clear();
    pipelineState.canUseWorker = true;
    pipelineState.metrics = {
      renderFps: 0,
      decodeMs: 3.24,
      queueSize: 0,
      droppedFrames: 0,
      coalescedFrames: 0,
      recoveries: 0,
      width: 1920,
      height: 1080,
      lastFrameId: 42,
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockedGetStatus.mockResolvedValue(makeOnlineStatus("mac-power-1", "Studio Mac"));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("throttles background PiP to 10fps via setCustomFps/setBackgroundThrottle and restores full 60fps on fullscreen return or disconnect", async () => {
    let client: FakeClientHandle | null = null;

    const renderViewer = async (backgroundMode: boolean) => {
      await act(async () => {
        root.render(
          React.createElement(RemoteDesktopViewer, {
            deviceId: "mac-power-1",
            initialDeviceName: "Studio Mac",
            initialTouchMode: false,
            backgroundMode,
            portalManaged: true,
            clientFactory: (opts) => {
              client = makeFakeClient(opts);
              return client;
            },
          }),
        );
      });
    };

    await renderViewer(false);
    await act(async () => {
      await Promise.resolve();
    });

    expect(client).not.toBeNull();
    expect(client!.setCustomFpsSpy).not.toHaveBeenCalled();
    expect(client!.setBackgroundThrottleSpy).not.toHaveBeenCalled();

    // Enter background PiP -> drops to 10fps
    await renderViewer(true);
    expect(client!.setCustomFpsSpy).toHaveBeenCalledTimes(1);
    expect(client!.setCustomFpsSpy).toHaveBeenLastCalledWith(10);
    expect(client!.setBackgroundThrottleSpy).toHaveBeenLastCalledWith(true);

    // Return to fullscreen -> immediately snaps back to 60fps (null custom override)
    await renderViewer(false);
    expect(client!.setCustomFpsSpy).toHaveBeenCalledTimes(2);
    expect(client!.setCustomFpsSpy).toHaveBeenLastCalledWith(null);
    expect(client!.setBackgroundThrottleSpy).toHaveBeenLastCalledWith(false);

    // Re-enter background PiP -> drops to 10fps again, then disconnect restores override cleanly
    await renderViewer(true);
    expect(client!.setCustomFpsSpy).toHaveBeenCalledTimes(3);
    expect(client!.setCustomFpsSpy).toHaveBeenLastCalledWith(10);

    await act(async () => {
      client!.opts.callbacks?.onStateChange?.("disconnected");
    });
    expect(client!.setCustomFpsSpy).toHaveBeenCalledTimes(4);
    expect(client!.setCustomFpsSpy).toHaveBeenLastCalledWith(null);
  });

  it("slows mobile native ACKs from 500ms to 2000ms after 5s idle (renderFps <= 2, queueSize === 0) and snaps immediately back to 500ms on touch or frames", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T14:00:00.000Z"));

    let client: FakeClientHandle | null = null;
    await act(async () => {
      root.render(
        React.createElement(RemoteDesktopViewer, {
          deviceId: "mac-power-1",
          initialDeviceName: "Studio Mac",
          initialTouchMode: true,
          clientFactory: (opts) => {
            client = makeFakeClient(opts);
            return client;
          },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Activate native WebCodecs pipeline
    await act(async () => {
      client!.opts.callbacks?.onNativeVideoState?.({
        active: true,
        codec: "hevc",
        encoder: "VideoToolbox HEVC HW",
        width: 1920,
        height: 1080,
        fps: 60,
      });
    });

    // During first 4.5s (< 5s since mount interaction), ACKs fire every 500ms (9 ACKs)
    await act(async () => {
      vi.advanceTimersByTime(4500);
    });
    expect(client!.sendNativeVideoAckSpy).toHaveBeenCalledTimes(9);

    // Advance 4000ms while idle (>= 5s since last interaction, renderFps=0, queueSize=0):
    // 8 ticks at 500ms -> only 2 ACKs sent (once every 2000ms: at +2000ms and +4000ms)!
    client!.sendNativeVideoAckSpy.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(client!.sendNativeVideoAckSpy).toHaveBeenCalledTimes(2);

    // Touch the stage -> immediately snaps back to 500ms ACK cadence on next 500ms ticks!
    const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLElement;
    expect(stage).not.toBeNull();
    client!.sendNativeVideoAckSpy.mockClear();
    const touchEvent = new Event("touchstart", { bubbles: true });
    Object.defineProperty(touchEvent, "touches", {
      value: [{ clientX: 120, clientY: 120 }],
    });
    await act(async () => {
      stage.dispatchEvent(touchEvent);
      vi.advanceTimersByTime(1500);
    });
    expect(client!.sendNativeVideoAckSpy).toHaveBeenCalledTimes(3);

    // Go idle again (> 5s), then resume active video frames (renderFps = 30) -> snaps back to 500ms!
    await act(async () => {
      vi.advanceTimersByTime(5500);
    });
    client!.sendNativeVideoAckSpy.mockClear();
    pipelineState.metrics = { ...pipelineState.metrics, renderFps: 30 };
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(client!.sendNativeVideoAckSpy).toHaveBeenCalledTimes(3);

    // Desktop mode (touchBarEnabled = false) keeps standard 500ms ACK cadence even when screen is static
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    pipelineState.metrics = { ...pipelineState.metrics, renderFps: 0, queueSize: 0 };
    let desktopClient: FakeClientHandle | null = null;
    await act(async () => {
      root.render(
        React.createElement(RemoteDesktopViewer, {
          deviceId: "mac-power-1",
          initialDeviceName: "Studio Mac",
          initialTouchMode: false,
          clientFactory: (opts) => {
            desktopClient = makeFakeClient(opts);
            return desktopClient;
          },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      desktopClient!.opts.callbacks?.onNativeVideoState?.({
        active: true,
        codec: "hevc",
        encoder: "VideoToolbox HEVC HW",
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    desktopClient!.sendNativeVideoAckSpy.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(desktopClient!.sendNativeVideoAckSpy).toHaveBeenCalledTimes(4);
  });

  it("exposes rounded live decodeMs and Worker GPU / Main GPU pipeline engine labels in expanded HUD and Quality popover", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T14:10:00.000Z"));

    // 1) Worker GPU pipeline
    pipelineState.canUseWorker = true;
    pipelineState.metrics = { ...pipelineState.metrics, decodeMs: 3.24, renderFps: 60 };
    let workerClient: FakeClientHandle | null = null;

    await act(async () => {
      root.render(
        React.createElement(RemoteDesktopViewer, {
          deviceId: "mac-power-1",
          initialDeviceName: "Studio Mac",
          initialTouchMode: false,
          clientFactory: (opts) => {
            workerClient = makeFakeClient(opts);
            return workerClient;
          },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      workerClient!.opts.callbacks?.onNativeVideoState?.({
        active: true,
        codec: "hevc",
        encoder: "VideoToolbox HEVC HW",
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    // Open expanded telemetry HUD
    const telemetryBadge = container.querySelector('[data-testid="rd-telemetry-badge"]') as HTMLButtonElement;
    expect(telemetryBadge).not.toBeNull();
    await act(async () => {
      telemetryBadge.click();
    });
    const hud = container.querySelector('[data-testid="rd-perf-hud"]');
    expect(hud).not.toBeNull();
    expect(container.querySelector('[data-testid="rd-perf-hud-pipeline"]')?.textContent).toContain("Worker GPU");
    expect(container.querySelector('[data-testid="rd-perf-hud-decode-ms"]')?.textContent).toBe("3.2ms");

    // Open Quality popover -> shows Worker GPU badge and 3.2ms decode latency
    const qualityBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.includes("清晰度"),
    );
    expect(qualityBtn).toBeDefined();
    await act(async () => {
      qualityBtn!.click();
    });
    expect(container.querySelector('[data-testid="rd-pipeline-mode-badge"]')?.textContent).toBe("Worker GPU");
    expect(container.querySelector('[data-testid="rd-decode-latency-badge"]')?.textContent).toBe("3.2ms");

    // 2) Main GPU fallback pipeline (e.g. Safari/iOS where canUseWebCodecsWorker() is false)
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    pipelineState.canUseWorker = false;
    pipelineState.metrics = { ...pipelineState.metrics, decodeMs: 4.86, renderFps: 60 };
    let mainClient: FakeClientHandle | null = null;

    await act(async () => {
      root.render(
        React.createElement(RemoteDesktopViewer, {
          deviceId: "mac-power-1",
          initialDeviceName: "Studio Mac",
          initialTouchMode: false,
          clientFactory: (opts) => {
            mainClient = makeFakeClient(opts);
            return mainClient;
          },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      mainClient!.opts.callbacks?.onNativeVideoState?.({
        active: true,
        codec: "h264",
        encoder: "VideoToolbox H.264 HW",
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    const telemetryBadge2 = container.querySelector('[data-testid="rd-telemetry-badge"]') as HTMLButtonElement;
    await act(async () => {
      telemetryBadge2.click();
    });
    expect(container.querySelector('[data-testid="rd-perf-hud-pipeline"]')?.textContent).toContain("Main GPU");
    expect(container.querySelector('[data-testid="rd-perf-hud-decode-ms"]')?.textContent).toBe("4.9ms");
  });
});
