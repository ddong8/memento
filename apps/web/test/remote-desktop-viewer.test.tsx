// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteDesktopCodecPreference,
  RemoteDesktopDeviceStatus,
  RemoteDesktopDisplayInfo,
  RemoteDesktopFsEntry,
  RemoteDesktopFsRoot,
  RemoteDesktopInputMessage,
} from "@memento/core";
import {
  RemoteDesktopClient,
  base64ToUint8Array,
  computeAutoFollowPan,
  computeRenderedVideoSubRect,
  createMouseMoveCoalescer,
  encodeImageBlobWithinLimit,
  mapPointerToVideoNormalized,
  mapPointerToVideoNormalizedRotated,
  mapVideoNormalizedToElementPercent,
  remapCrossOsKeyModifiers,
  rotateTrackpadDelta,
  type MouseMoveMessage,
  type RemoteDesktopClientOptions,
  type RemoteDesktopDownloadProgress,
  type RemoteDesktopFileProgress,
  type RemoteDesktopFsListResult,
  type RemoteDesktopSendFileOptions,
  type RemoteDesktopTelemetry,
} from "../src/lib/remote-desktop/client";
import {
  RemoteDesktopViewer,
  type RemoteDesktopClientLike,
} from "../src/components/devices/RemoteDesktopViewer";
import ExecutionCard, {
  isAuthExpiredExecutionError,
  type ToolCallItem,
} from "../src/components/ExecutionCard";
import { I18nContext, createSafeTranslationsProxy } from "../src/lib/i18n";
import {
  __resetMobileOverlayForTest,
  acquireMobileOverlay,
  setMobileOrientation,
} from "../src/lib/mobile-overlay";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function mockStatusResponse(status: RemoteDesktopDeviceStatus) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(JSON.stringify(status), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function createFakeClient(
  opts: RemoteDesktopClientOptions,
  overrides?: {
    displays?: RemoteDesktopDisplayInfo[];
    telemetry?: {
      rttMs: number;
      fps: number;
      bitrateKbps: number;
      codec: string;
      connectionType: "p2p" | "turn" | "unknown";
      width?: number;
      height?: number;
      pipeline?: "native" | "webrtc";
      encoder?: string | null;
      qualityLimitationReason?: string | null;
      encodeMs?: number | null;
    };
    fsMap?: Record<string, { parentPath?: string; roots?: RemoteDesktopFsRoot[]; entries: RemoteDesktopFsEntry[] }>;
    onDownloadFile?: (
      remotePath: string,
      onProgress?: (p: RemoteDesktopDownloadProgress) => void,
    ) => { transferId: string; cancel: () => void; promise: Promise<{ ok: true; name: string; blob: Blob; mime: string } | { ok: false; error: string }> };
  },
) {
  const sentInputs: RemoteDesktopInputMessage[] = [];
  const eventTimeline: string[] = [];
  const shortcuts: string[][] = [];
  const texts: string[] = [];
  const switchedDisplays: string[] = [];
  const qualityChanges: string[] = [];
  const codecChanges: RemoteDesktopCodecPreference[] = [];
  const audioChanges: boolean[] = [];
  const autoLockChanges: boolean[] = [];
  const privacyScreenChanges: boolean[] = [];
  const clipboardSyncChanges: boolean[] = [];
  const pushedClipboardTexts: Array<string | undefined> = [];
  const pushedClipboardImages: Blob[] = [];
  const uploadedFiles: File[] = [];
  const uploadTargetDirs: Array<string | undefined> = [];
  const listedPaths: Array<string | undefined> = [];
  const downloadedPaths: string[] = [];
  const nativeAcks: Array<{
    frameId: number;
    renderFps: number;
    decodeMs: number;
    queueSize: number;
    droppedFrames?: number;
  }> = [];
  const nativeFallbacks: string[] = [];
  const nativeRenderStats: Array<{ fps: number; width: number; height: number }> = [];
  let wakeCount = 0;
  let lockCount = 0;
  let keyframeCount = 0;
  let disconnectCount = 0;

  const client: RemoteDesktopClientLike = {
    connect: vi.fn(async () => {
      if (overrides?.displays) {
        opts.callbacks?.onDisplays?.(overrides.displays, overrides.displays[0]?.id);
      }
      opts.callbacks?.onStateChange?.("connected");
      opts.callbacks?.onTelemetry?.({
        rttMs: overrides?.telemetry?.rttMs ?? 24,
        fps: overrides?.telemetry?.fps ?? 60,
        bitrateKbps: overrides?.telemetry?.bitrateKbps ?? 4200,
        codec: overrides?.telemetry?.codec ?? "H.264",
        connectionType: overrides?.telemetry?.connectionType ?? "p2p",
        width: overrides?.telemetry?.width ?? 1920,
        height: overrides?.telemetry?.height ?? 1080,
        dataChannelOpen: true,
        pipeline: overrides?.telemetry?.pipeline ?? "webrtc",
        encoder: overrides?.telemetry?.encoder ?? null,
        qualityLimitationReason: overrides?.telemetry?.qualityLimitationReason ?? null,
        encodeMs: overrides?.telemetry?.encodeMs ?? null,
      });
    }),
    disconnect: vi.fn(async () => {
      disconnectCount += 1;
      opts.callbacks?.onStateChange?.("disconnected");
    }),
    sendInput: vi.fn((msg: RemoteDesktopInputMessage) => {
      sentInputs.push(msg);
      if (msg.type === "key_down" || msg.type === "key_up") {
        eventTimeline.push(`${msg.type}:${msg.code}`);
      } else {
        eventTimeline.push(msg.type);
      }
      return true;
    }),
    switchDisplay: vi.fn((displayId: string) => {
      switchedDisplays.push(displayId);
      return true;
    }),
    setQuality: vi.fn((quality) => {
      qualityChanges.push(quality);
      return true;
    }),
    setCodecPreference: vi.fn(async (pref: RemoteDesktopCodecPreference) => {
      codecChanges.push(pref);
      return true;
    }),
    setAudio: vi.fn((enabled: boolean) => {
      audioChanges.push(enabled);
      return true;
    }),
    setViewOnly: vi.fn(),
    syncClipboardToHost: vi.fn(async (text?: string) => {
      pushedClipboardTexts.push(text);
      eventTimeline.push(`clipboard_set:${text ?? ""}`);
      return true;
    }),
    syncClipboardImageToHost: vi.fn(async (blob: Blob) => {
      pushedClipboardImages.push(blob);
      eventTimeline.push(`clipboard_set_image:${blob.type}`);
      return true;
    }),
    pullClipboardFromHost: vi.fn(() => true),
    wakeDisplay: vi.fn(() => {
      wakeCount += 1;
      return true;
    }),
    lockScreen: vi.fn(() => {
      lockCount += 1;
      return true;
    }),
    setAutoLock: vi.fn((enabled: boolean) => {
      autoLockChanges.push(enabled);
      return true;
    }),
    setPrivacyScreen: vi.fn((enabled: boolean) => {
      privacyScreenChanges.push(enabled);
      return true;
    }),
    setClipboardSync: vi.fn((enabled: boolean) => {
      clipboardSyncChanges.push(enabled);
      return true;
    }),
    requestKeyframe: vi.fn(() => {
      keyframeCount += 1;
      return true;
    }),
    sendFile: vi.fn(
      (
        file: File,
        onProgressOrOpts?: ((p: RemoteDesktopFileProgress) => void) | RemoteDesktopSendFileOptions,
      ) => {
        const onProgress =
          typeof onProgressOrOpts === "function" ? onProgressOrOpts : onProgressOrOpts?.onProgress;
        const targetDir =
          typeof onProgressOrOpts === "function" ? undefined : onProgressOrOpts?.targetDir;
        uploadedFiles.push(file);
        uploadTargetDirs.push(targetDir);
        const transferId = `mock-ft-${uploadedFiles.length}`;
        onProgress?.({
          transferId,
          name: file.name,
          sentBytes: Math.floor(file.size / 2),
          totalBytes: file.size,
          status: "sending",
        });
        const baseDir = targetDir || "/Users/demo/Downloads";
        const promise = Promise.resolve({
          ok: true,
          savedPath: `${baseDir}/${file.name}`,
        }).then((res) => {
          onProgress?.({
            transferId,
            name: file.name,
            sentBytes: file.size,
            totalBytes: file.size,
            status: "done",
            savedPath: res.savedPath,
          });
          return res;
        });
        return {
          transferId,
          cancel: vi.fn(),
          promise,
        };
      },
    ),
    listRemoteDirectory: vi.fn(async (path?: string): Promise<RemoteDesktopFsListResult> => {
      listedPaths.push(path);
      const key = path ?? "__default__";
      const match = overrides?.fsMap?.[key] ?? overrides?.fsMap?.["__default__"];
      return {
        type: "fs_list_result",
        reqId: `req-${listedPaths.length}`,
        path: path || "/Users/demo",
        parentPath: match?.parentPath,
        roots: match?.roots,
        entries: match?.entries ?? [],
      };
    }),
    downloadRemoteFile: vi.fn((remotePath: string, onProgress?: (p: RemoteDesktopDownloadProgress) => void) => {
      downloadedPaths.push(remotePath);
      if (overrides?.onDownloadFile) {
        return overrides.onDownloadFile(remotePath, onProgress);
      }
      const name = remotePath.split("/").pop() || "file.bin";
      const transferId = `mock-dl-${downloadedPaths.length}`;
      const blob = new Blob(["downloaded-payload"], { type: "text/plain" });
      onProgress?.({
        transferId,
        name,
        receivedBytes: 9,
        totalBytes: 18,
        status: "downloading",
      });
      const promise = Promise.resolve({
        ok: true as const,
        name,
        blob,
        mime: "text/plain",
      }).then((res) => {
        onProgress?.({
          transferId,
          name,
          receivedBytes: 18,
          totalBytes: 18,
          status: "done",
        });
        return res;
      });
      return {
        transferId,
        cancel: vi.fn(),
        promise,
      };
    }),
    sendShortcut: vi.fn((keys: string[]) => {
      shortcuts.push(keys);
      return true;
    }),
    sendText: vi.fn((text: string) => {
      texts.push(text);
      return true;
    }),
    releaseAllKeys: vi.fn(() => true),
    sendNativeVideoAck: vi.fn((ack) => {
      nativeAcks.push(ack);
    }),
    requestNativeVideoFallback: vi.fn((reason: string) => {
      nativeFallbacks.push(reason);
    }),
    reportNativeRenderStats: vi.fn((stats) => {
      nativeRenderStats.push(stats);
    }),
  };

  return {
    client,
    sentInputs,
    eventTimeline,
    shortcuts,
    texts,
    switchedDisplays,
    qualityChanges,
    codecChanges,
    audioChanges,
    autoLockChanges,
    privacyScreenChanges,
    clipboardSyncChanges,
    pushedClipboardTexts,
    pushedClipboardImages,
    uploadedFiles,
    uploadTargetDirs,
    listedPaths,
    downloadedPaths,
    nativeAcks,
    nativeFallbacks,
    nativeRenderStats,
    getWakeCount: () => wakeCount,
    getLockCount: () => lockCount,
    getKeyframeCount: () => keyframeCount,
    getDisconnectCount: () => disconnectCount,
    options: opts,
  };
}

describe("mapPointerToVideoNormalized", () => {
  it("precisely strips top/bottom letterboxing for 16:9 video in a square container", () => {
    // 800x800 container with 1920x1080 (16:9) video -> rendered 800x450, offsetY = 175
    const rect = { left: 100, top: 50, width: 800, height: 800 };

    // Top letterbox bar
    const topBar = mapPointerToVideoNormalized(500, 100, rect, 1920, 1080, "contain");
    expect(topBar).toEqual({ x: 0.5, y: 0, inside: false });

    // Bottom letterbox bar
    const bottomBar = mapPointerToVideoNormalized(500, 750, rect, 1920, 1080, "contain");
    expect(bottomBar).toEqual({ x: 0.5, y: 1, inside: false });

    // Top-left corner of rendered video (left=100, top=50+175=225)
    const topLeft = mapPointerToVideoNormalized(100, 225, rect, 1920, 1080, "contain");
    expect(topLeft.inside).toBe(true);
    expect(topLeft.x).toBeCloseTo(0, 6);
    expect(topLeft.y).toBeCloseTo(0, 6);

    // Exact center (left=100+400=500, top=50+400=450)
    const center = mapPointerToVideoNormalized(500, 450, rect, 1920, 1080, "contain");
    expect(center.inside).toBe(true);
    expect(center.x).toBeCloseTo(0.5, 6);
    expect(center.y).toBeCloseTo(0.5, 6);

    // Bottom-right corner of rendered video (left=900, top=225+450=675)
    const bottomRight = mapPointerToVideoNormalized(900, 675, rect, 1920, 1080, "contain");
    expect(bottomRight.inside).toBe(true);
    expect(bottomRight.x).toBeCloseTo(1, 6);
    expect(bottomRight.y).toBeCloseTo(1, 6);
  });

  it("precisely strips left/right pillarboxing for 4:3 video in a 16:9 container", () => {
    // 1600x900 container with 1200x900 (4:3) video -> rendered 1200x900, offsetX = 200
    const rect = { left: 0, top: 0, width: 1600, height: 900 };

    const leftBar = mapPointerToVideoNormalized(100, 450, rect, 1200, 900, "contain");
    expect(leftBar).toEqual({ x: 0, y: 0.5, inside: false });

    const rightBar = mapPointerToVideoNormalized(1500, 450, rect, 1200, 900, "contain");
    expect(rightBar).toEqual({ x: 1, y: 0.5, inside: false });

    const topLeft = mapPointerToVideoNormalized(200, 0, rect, 1200, 900, "contain");
    expect(topLeft.inside).toBe(true);
    expect(topLeft.x).toBeCloseTo(0, 6);
    expect(topLeft.y).toBeCloseTo(0, 6);

    const quarter = mapPointerToVideoNormalized(500, 225, rect, 1200, 900, "contain");
    expect(quarter.inside).toBe(true);
    expect(quarter.x).toBeCloseTo(0.25, 6);
    expect(quarter.y).toBeCloseTo(0.25, 6);
  });

  it("maps actual 1:1 mode directly and rejects invalid zero-size rects", () => {
    const rect = { left: 20, top: 10, width: 1000, height: 500 };
    const pt = mapPointerToVideoNormalized(270, 260, rect, 1920, 1080, "actual");
    expect(pt.inside).toBe(true);
    expect(pt.x).toBeCloseTo(0.25, 6);
    expect(pt.y).toBeCloseTo(0.5, 6);

    expect(mapPointerToVideoNormalized(10, 10, { left: 0, top: 0, width: 0, height: 500 }, 1920, 1080, "contain")).toEqual({
      x: 0,
      y: 0,
      inside: false,
    });
  });
});

describe("createMouseMoveCoalescer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T08:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces burst pointer moves at 60Hz (16ms) keeping only the newest coordinates", () => {
    const sent: MouseMoveMessage[] = [];
    const coalescer = createMouseMoveCoalescer((msg) => sent.push(msg), 16);

    coalescer.push(0.1, 0.1, "disp-1");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ type: "mouse_move", x: 0.1, y: 0.1, displayId: "disp-1" });

    // Burst inside the same 16ms frame
    coalescer.push(0.2, 0.2, "disp-1");
    coalescer.push(0.3, 0.4, "disp-1");
    coalescer.push(0.75, 0.85, "disp-1");
    expect(sent).toHaveLength(1);
    expect(coalescer.hasPending()).toBe(true);

    vi.advanceTimersByTime(16);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: "mouse_move", x: 0.75, y: 0.85, displayId: "disp-1" });
    expect(coalescer.hasPending()).toBe(false);
  });

  it("flushes pending pointer coordinates immediately before clicks without duplicate sends", () => {
    const sent: MouseMoveMessage[] = [];
    const coalescer = createMouseMoveCoalescer((msg) => sent.push(msg), 16);

    coalescer.push(0.2, 0.2);
    coalescer.push(0.62, 0.48);
    expect(sent).toHaveLength(1);

    // Flush right before mouse_down
    coalescer.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: "mouse_move", x: 0.62, y: 0.48 });

    // Advancing timer must not duplicate the already-flushed move
    vi.advanceTimersByTime(32);
    expect(sent).toHaveLength(2);
  });

  it("adapts sampling interval dynamically (P2P 8ms vs TURN 16ms) and deduplicates identical coordinates", () => {
    const sent: MouseMoveMessage[] = [];
    const coalescer = createMouseMoveCoalescer((msg) => sent.push(msg), 8);

    coalescer.push(0.25, 0.25, "disp-1");
    // Identical coordinate emits zero redundant packets
    coalescer.push(0.25, 0.25, "disp-1");
    expect(sent).toHaveLength(1);
    expect(coalescer.hasPending()).toBe(false);

    // P2P 8ms pacing
    coalescer.push(0.3, 0.3, "disp-1");
    vi.advanceTimersByTime(8);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: "mouse_move", x: 0.3, y: 0.3, displayId: "disp-1" });

    // Switch dynamically to TURN 16ms pacing
    coalescer.setIntervalMs(16);
    coalescer.push(0.4, 0.4, "disp-1");
    vi.advanceTimersByTime(8);
    expect(sent).toHaveLength(2);
    vi.advanceTimersByTime(8);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ type: "mouse_move", x: 0.4, y: 0.4, displayId: "disp-1" });
  });
});

describe("RemoteDesktopViewer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    __resetMobileOverlayForTest();
  });

  it("shows clear offline guidance when the target device is offline", async () => {
    mockStatusResponse({
      device_id: "dev-offline",
      device_name: "Studio Mac (Darwin)",
      online: false,
      supported: true,
      platform: "darwin",
      displays: [],
      ice_servers: [],
      has_turn: false,
    });

    await act(async () => {
      root.render(<RemoteDesktopViewer deviceId="dev-offline" initialDeviceName="Studio Mac (Darwin)" />);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="rd-guide-offline"]')).toBeTruthy();
    expect(container.textContent).toContain("目标设备当前离线");
    expect(container.textContent).toContain("重新检测");
  });

  it("shows macOS Screen Recording and Accessibility guidance with view-only & terminal fallbacks", async () => {
    mockStatusResponse({
      device_id: "mac-1",
      device_name: "MacBook Pro (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [],
      permissions: {
        screenRecording: "denied",
        accessibility: false,
        inputSupported: false,
      },
      ice_servers: [],
      has_turn: false,
    });

    await act(async () => {
      root.render(<RemoteDesktopViewer deviceId="mac-1" />);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const screenGuide = container.querySelector('[data-testid="rd-guide-mac-screen"]');
    expect(screenGuide).toBeTruthy();
    expect(screenGuide!.textContent).toContain("屏幕录制");
    expect(screenGuide!.textContent).toContain("打开远程终端");

    // Now test Accessibility missing with Screen Recording granted -> click "仅观看模式继续"
    vi.restoreAllMocks();
    mockStatusResponse({
      device_id: "mac-2",
      device_name: "Mac mini (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [{ id: "d1", label: "Built-in", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true }],
      permissions: {
        screenRecording: "granted",
        accessibility: false,
        inputSupported: false,
      },
      ice_servers: [],
      has_turn: false,
    });

    let createdOpts: RemoteDesktopClientOptions | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          key="mac-2"
          deviceId="mac-2"
          clientFactory={(opts) => {
            createdOpts = opts;
            return createFakeClient(opts).client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const accessGuide = container.querySelector('[data-testid="rd-guide-mac-accessibility"]');
    expect(accessGuide).toBeTruthy();
    expect(accessGuide!.textContent).toContain("辅助功能");

    const viewOnlyBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("仅观看模式继续"),
    );
    expect(viewOnlyBtn).toBeTruthy();
    await act(async () => {
      viewOnlyBtn!.click();
    });

    expect(createdOpts).not.toBeNull();
    expect(createdOpts!.viewOnly).toBe(true);
    expect(container.querySelector('[data-testid="rd-toolbar-expanded"]')).toBeTruthy();
  });

  it("renders live telemetry, multi-display switching, quality menu, OS shortcuts, and 4s toolbar auto-collapse", async () => {
    vi.useFakeTimers();
    const displays: RemoteDesktopDisplayInfo[] = [
      { id: "d1", label: "Studio Display", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
      { id: "d2", label: "Side Monitor", width: 1920, height: 1080, x: 2560, y: 0, scaleFactor: 1, primary: false },
    ];
    mockStatusResponse({
      device_id: "mac-studio",
      device_name: "Mac Studio (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays,
      permissions: {
        screenRecording: "granted",
        accessibility: true,
        inputSupported: true,
      },
      ice_servers: [],
      has_turn: true,
    });

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-studio"
          clientFactory={(opts) => {
            fake = createFakeClient(opts, {
              displays,
              telemetry: { rttMs: 24, fps: 60, bitrateKbps: 5100, codec: "H.264", connectionType: "p2p" },
            });
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const badge = container.querySelector('[data-testid="rd-telemetry-badge"]');
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toContain("P2P 直连");
    expect(badge!.textContent).toContain("24ms");
    expect(badge!.textContent).toContain("60fps");
    expect(badge!.textContent).toContain("H.264");

    // Multi-display popover
    const displayBtn = container.querySelector('button[aria-label="显示器"]') as HTMLButtonElement | null;
    expect(displayBtn).toBeTruthy();
    await act(async () => {
      displayBtn!.click();
    });
    const sideBtn = [...container.querySelectorAll('[data-testid="rd-popover-display"] button')].find((b) =>
      b.textContent?.includes("Side Monitor"),
    ) as HTMLButtonElement | undefined;
    expect(sideBtn).toBeTruthy();
    await act(async () => {
      sideBtn!.click();
    });
    expect(fake!.switchedDisplays).toEqual(["d2"]);

    // Quality switch to ultra
    const qualityBtn = container.querySelector('button[aria-label="切换清晰度"]') as HTMLButtonElement | null;
    await act(async () => {
      qualityBtn!.click();
    });
    const ultraBtn = [...container.querySelectorAll('[data-testid="rd-popover-quality"] button')].find((b) =>
      b.textContent?.includes("原画 4K · 60fps"),
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      ultraBtn!.click();
    });
    expect(fake!.qualityChanges).toEqual(["ultra"]);

    // macOS shortcuts & wake display
    const shortcutBtn = container.querySelector('button[aria-label="快捷键"]') as HTMLButtonElement | null;
    await act(async () => {
      shortcutBtn!.click();
    });
    const cmdSpace = [...container.querySelectorAll('[data-testid="rd-popover-shortcuts"] button')].find(
      (b) => b.textContent?.trim() === "Cmd+Space",
    ) as HTMLButtonElement | undefined;
    expect(cmdSpace).toBeTruthy();
    await act(async () => {
      cmdSpace!.click();
    });
    expect(fake!.shortcuts).toContainEqual(["Meta", "Space"]);

    // Auto-collapse after 4 seconds of inactivity
    await act(async () => {
      vi.advanceTimersByTime(4100);
    });
    expect(container.querySelector('[data-testid="rd-toolbar-pill"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="rd-toolbar-expanded"]')).toBeNull();

    // Clicking pill re-expands toolbar
    await act(async () => {
      (container.querySelector('[data-testid="rd-toolbar-pill"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="rd-toolbar-expanded"]')).toBeTruthy();

    // Explicit 1-click minimize button immediately collapses toolbar without waiting 4s
    const collapseBtn = container.querySelector('[data-testid="rd-toolbar-collapse-btn"]') as HTMLButtonElement | null;
    expect(collapseBtn).toBeTruthy();
    await act(async () => {
      collapseBtn!.click();
    });
    expect(container.querySelector('[data-testid="rd-toolbar-pill"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="rd-toolbar-expanded"]')).toBeNull();

    // Hovering minimized edge pill does NOT unexpectedly explode toolbar over browser tabs
    const minimizedPill = container.querySelector('[data-testid="rd-toolbar-pill"]') as HTMLButtonElement;
    await act(async () => {
      minimizedPill.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="rd-toolbar-pill"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="rd-toolbar-expanded"]')).toBeNull();

    // Dragging minimized edge pill horizontally repositions it along top edge and persists to localStorage
    await act(async () => {
      minimizedPill.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 640 }));
      minimizedPill.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 1, clientX: 896 }));
      minimizedPill.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: 896 }));
    });
    const pillWrapper = minimizedPill.parentElement as HTMLElement;
    expect(pillWrapper.style.left).not.toBe("50%");
    expect(window.localStorage.getItem("memento_rd_toolbar_pill_x_v1")).toBeTruthy();

    vi.useRealTimers();
  });

  it("renders zero Chinese characters in en-US locale across guidance and connected states", async () => {
    const enContext = {
      locale: "en-US" as const,
      t: createSafeTranslationsProxy({}),
      setLocale: () => {},
    };

    mockStatusResponse({
      device_id: "mac-en",
      device_name: "Work MacBook (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [{ id: "d1", label: "Display 1", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
      permissions: {
        screenRecording: "granted",
        accessibility: false,
        inputSupported: false,
      },
      ice_servers: [],
      has_turn: false,
    });

    await act(async () => {
      root.render(
        <I18nContext.Provider value={enContext}>
          <RemoteDesktopViewer
            deviceId="mac-en"
            initialTouchMode={true}
            clientFactory={(opts) => createFakeClient(opts).client}
          />
        </I18nContext.Provider>,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // Guidance view in en-US must contain zero CJK characters
    expect(container.textContent).toContain("Accessibility");
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    // Connect in view-only mode and verify connected toolbar + touch bar have zero CJK characters
    const viewOnlyBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Continue in View-Only Mode"),
    );
    expect(viewOnlyBtn).toBeTruthy();
    await act(async () => {
      viewOnlyBtn!.click();
    });
    expect(container.querySelector('[data-testid="rd-toolbar-expanded"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="rd-touch-bar"]')).toBeTruthy();
    expect(container.textContent).toContain("P2P Direct");
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("supports mobile touch modifier latching (Ctrl+C) and native IME UTF-8 Chinese text sending", async () => {
    mockStatusResponse({
      device_id: "win-1",
      device_name: "Office PC (Windows)",
      online: true,
      supported: true,
      platform: "win32",
      displays: [{ id: "d1", label: "Primary", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
      permissions: {
        screenRecording: "granted",
        accessibility: true,
        inputSupported: true,
      },
      ice_servers: [],
      has_turn: false,
    });

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="win-1"
          initialTouchMode={true}
          clientFactory={(opts) => {
            fake = createFakeClient(opts);
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="rd-touch-bar"]')).toBeTruthy();

    // Tap Ctrl modifier to latch, then tap C in combo strip -> sends ["Control", "c"] and unlatches
    const ctrlBtn = container.querySelector('[data-testid="rd-mod-ctrl"]') as HTMLButtonElement;
    expect(ctrlBtn).toBeTruthy();
    await act(async () => {
      ctrlBtn.click();
    });
    expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
    const cBtn = container.querySelector('[data-testid="rd-combo-key-C"]') as HTMLButtonElement;
    expect(cBtn).toBeTruthy();
    await act(async () => {
      cBtn.click();
    });

    expect(fake!.shortcuts).toContainEqual(["Control", "c"]);
    expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");

    // Open real-time direct keyboard (zero Send button): typing Chinese / English streams immediately to host
    const kbBtn = container.querySelector('[data-testid="rd-touch-keyboard-btn"]') as HTMLButtonElement;
    await act(async () => {
      kbBtn.click();
    });
    const imeInput = container.querySelector('[data-testid="rd-ime-input"]') as HTMLInputElement;
    expect(imeInput).toBeTruthy();
    expect(container.querySelector('[data-testid="rd-ime-send-btn"]')).toBeNull();
    expect(document.activeElement).toBe(imeInput);

    // 1) Chinese Pinyin composition: intermediate pinyin letters are NOT sent; candidate commit streams instantly on compositionend
    await act(async () => {
      imeInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(imeInput, "\u200Bnihao");
      imeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(fake!.texts).toEqual([]);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(imeInput, "\u200B你好世界");
      const compEnd = new Event("compositionend", { bubbles: true });
      Object.defineProperty(compEnd, "data", { value: "你好世界" });
      imeInput.dispatchEvent(compEnd);
      // Trailing duplicate input event emitted by some Android keyboards must be ignored
      imeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(fake!.texts).toEqual(["你好世界"]);
    expect(imeInput.value).toBe("\u200B");

    // 2) Direct English typing streams character-by-character immediately with zero Send tap
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(imeInput, "\u200Ba");
      imeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(fake!.texts).toEqual(["你好世界", "a"]);
    expect(imeInput.value).toBe("\u200B");

    // 3) Mobile soft-keyboard Backspace deleting sentinel immediately sends Backspace keystroke and restores sentinel
    fake!.sentInputs.length = 0;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(imeInput, "");
      imeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(fake!.sentInputs).toContainEqual({ type: "key_down", code: "Backspace", key: "Backspace" });
    expect(fake!.sentInputs).toContainEqual({ type: "key_up", code: "Backspace", key: "Backspace" });
    expect(imeInput.value).toBe("\u200B");
  });
});

describe("ExecutionCard remote desktop auth recovery entry", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders '打开远程桌面处理' link when an agent call fails with OAuth/login expiration", () => {
    const call: ToolCallItem = {
      name: "run_on_device",
      device_id: "mac-studio-01",
      device_name: "Mac Studio",
      args: { action: "agent", binary: "claude", prompt: "跑测试", device_id: "mac-studio-01" },
      result: {
        action: "agent",
        status: "failed",
        exit_code: 1,
        error: "OAuth session expired. Manual authorization is required.",
      },
    };

    act(() => {
      root.render(<ExecutionCard call={call} />);
    });

    const link = container.querySelector('[data-testid="execution-open-remote-desktop"]') as HTMLAnchorElement | null;
    expect(link).toBeTruthy();
    expect(link!.textContent).toContain("打开远程桌面处理");
    expect(link!.getAttribute("href")).toBe("/devices/mac-studio-01/remote?name=Mac%20Studio");
  });

  it("detects Chinese & English auth-expiry signatures and hides button for non-auth failures or missing device_id", () => {
    expect(isAuthExpiredExecutionError({ error: "登录已失效，请重新登录" })).toBe(true);
    expect(isAuthExpiredExecutionError({ stderr: "Please set an Auth method before continuing" })).toBe(true);
    expect(isAuthExpiredExecutionError({ stdout: "Error: user is not authenticated" })).toBe(true);
    expect(isAuthExpiredExecutionError({ error: "SyntaxError: Unexpected token" })).toBe(false);

    const nonAuthCall: ToolCallItem = {
      name: "run_on_device",
      args: { action: "shell", command: "npm test", device_id: "mac-studio-01" },
      result: {
        action: "shell",
        status: "failed",
        exit_code: 1,
        error: "SyntaxError: Unexpected token",
      },
    };
    act(() => {
      root.render(<ExecutionCard call={nonAuthCall} />);
    });
    expect(container.querySelector('[data-testid="execution-open-remote-desktop"]')).toBeNull();

    const noDeviceCall: ToolCallItem = {
      name: "run_on_device",
      args: { action: "agent", binary: "claude", prompt: "test", device_id: "auto" },
      result: {
        action: "agent",
        status: "failed",
        exit_code: 1,
        error: "OAuth session expired",
      },
    };
    act(() => {
      root.render(<ExecutionCard call={noDeviceCall} />);
    });
    expect(container.querySelector('[data-testid="execution-open-remote-desktop"]')).toBeNull();
  });
});

describe("RemoteDesktopClient WebRTC telemetry & blur release_all", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("parses TURN vs P2P candidate pairs, codec, fps, and emits release_all on window blur", async () => {
    const dcMessages: string[] = [];
    const fakeDc = {
      readyState: "open",
      send: vi.fn((payload: string) => dcMessages.push(payload)),
      close: vi.fn(),
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      onmessage: null as null | ((ev: { data: string }) => void),
    };

    const statsMap = new Map<string, Record<string, unknown>>([
      ["t1", { type: "transport", selectedCandidatePairId: "pair-1" }],
      ["pair-1", { type: "candidate-pair", state: "succeeded", nominated: true, currentRoundTripTime: 0.036, localCandidateId: "lc-1", remoteCandidateId: "rc-1" }],
      ["lc-1", { type: "local-candidate", candidateType: "relay" }],
      ["rc-1", { type: "remote-candidate", candidateType: "srflx" }],
      ["v1", { type: "inbound-rtp", kind: "video", framesPerSecond: 58.6, frameWidth: 1920, frameHeight: 1080, bytesReceived: 500_000, timestamp: 1000, codecId: "c1" }],
      ["c1", { type: "codec", mimeType: "video/H264" }],
    ]);

    class FakePeerConnection {
      public iceConnectionState = "connected";
      public connectionState = "connected";
      public ontrack: ((ev: unknown) => void) | null = null;
      public onicecandidate: ((ev: unknown) => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public addTransceiver = vi.fn(() => ({ setCodecPreferences: vi.fn() }));
      public createDataChannel = vi.fn(() => fakeDc);
      public createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0-offer" }));
      public setLocalDescription = vi.fn(async () => {});
      public setRemoteDescription = vi.fn(async () => {});
      public addIceCandidate = vi.fn(async () => {});
      public getStats = vi.fn(async () => statsMap);
      public close = vi.fn();
    }

    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/remote-desktop/sessions")) {
        return new Response(
          JSON.stringify({
            session_id: "sess-1",
            device_id: "dev-1",
            ice_servers: [{ urls: "stun:stun.example.com:3478" }],
            has_turn: true,
            displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/offer")) {
        return new Response(
          JSON.stringify({
            ok: true,
            answer_sdp: "v=0-answer",
            displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
            active_display_id: "d1",
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const telemetryEvents: RemoteDesktopTelemetry[] = [];
    const client = new RemoteDesktopClient({
      deviceId: "dev-1",
      callbacks: {
        onTelemetry: (snap) => telemetryEvents.push(snap),
      },
    });

    await client.connect();
    const snap = await client.collectTelemetry();
    expect(snap.connectionType).toBe("turn");
    expect(snap.rttMs).toBe(36);
    expect(snap.fps).toBe(59);
    expect(snap.codec).toBe("H.264");
    expect(telemetryEvents.length).toBeGreaterThanOrEqual(1);

    // Window blur must automatically emit release_all to prevent stuck keys
    dcMessages.length = 0;
    window.dispatchEvent(new Event("blur"));
    expect(dcMessages.some((m) => JSON.parse(m).type === "release_all")).toBe(true);

    await client.disconnect({ notifyServer: true });
  });
});

describe("V2 Geometry, Rotation, Auto-Follow Pan & Cross-OS Modifier Helpers", () => {
  it("projects normalized cursor onto 16:9 video letterboxed inside a 390x844 portrait phone with 0px vertical error", () => {
    const phoneRect = { left: 0, top: 0, width: 390, height: 844 };
    const sub = computeRenderedVideoSubRect(phoneRect, 1920, 1080, "contain");
    expect(sub.width).toBeCloseTo(390, 5);
    expect(sub.height).toBeCloseTo(219.375, 5);
    expect(sub.top).toBeCloseTo(312.3125, 5);

    const topEdge = mapVideoNormalizedToElementPercent(0.5, 0, phoneRect, 1920, 1080, "contain");
    expect(topEdge.leftPct).toBeCloseTo(50, 5);
    expect((topEdge.topPct / 100) * phoneRect.height).toBeCloseTo(sub.top, 5);

    const center = mapVideoNormalizedToElementPercent(0.5, 0.5, phoneRect, 1920, 1080, "contain");
    expect(center.leftPct).toBeCloseTo(50, 5);
    expect(center.topPct).toBeCloseTo(50, 5);

    const bottomEdge = mapVideoNormalizedToElementPercent(1, 1, phoneRect, 1920, 1080, "contain");
    expect(bottomEdge.leftPct).toBeCloseTo(100, 5);
    expect((bottomEdge.topPct / 100) * phoneRect.height).toBeCloseTo(sub.top + sub.height, 5);

    // Actual 1:1 mode maps directly to 0%..100%
    const actualPt = mapVideoNormalizedToElementPercent(0.25, 0.75, phoneRect, 1920, 1080, "actual");
    expect(actualPt).toEqual({ leftPct: 25, topPct: 75 });
  });

  it("maps virtual 90° CW landscape touches and trackpad deltas accurately", () => {
    // Portrait phone screen 390x844 showing a rotated 844x390 landscape stage with 16:9 video (1920x1080)
    // Unrotated local container is 844x390 -> video 16:9 fits height=390, width=693.333, leftBar=75.333
    const rotatedRect = { left: 0, top: 0, width: 390, height: 844 };

    // Center of rotated screen -> exact center (0.5, 0.5)
    const center = mapPointerToVideoNormalizedRotated(195, 422, rotatedRect, 1920, 1080, "contain", true);
    expect(center.inside).toBe(true);
    expect(center.x).toBeCloseTo(0.5, 5);
    expect(center.y).toBeCloseTo(0.5, 5);

    // In 1:1 actual mode (fills 844x390 completely), verify all 4 corners of rotate(90deg) CW:
    // Top-right of portrait screen (x=390, y=0) -> remote top-left (0, 0)
    const tl = mapPointerToVideoNormalizedRotated(390, 0, rotatedRect, 1920, 1080, "actual", true);
    expect(tl.inside).toBe(true);
    expect(tl.x).toBeCloseTo(0, 5);
    expect(tl.y).toBeCloseTo(0, 5);

    // Bottom-right of portrait screen (x=390, y=844) -> remote top-right (1, 0)
    const tr = mapPointerToVideoNormalizedRotated(390, 844, rotatedRect, 1920, 1080, "actual", true);
    expect(tr.inside).toBe(true);
    expect(tr.x).toBeCloseTo(1, 5);
    expect(tr.y).toBeCloseTo(0, 5);

    // Top-left of portrait screen (x=0, y=0) -> remote bottom-left (0, 1)
    const bl = mapPointerToVideoNormalizedRotated(0, 0, rotatedRect, 1920, 1080, "actual", true);
    expect(bl.inside).toBe(true);
    expect(bl.x).toBeCloseTo(0, 5);
    expect(bl.y).toBeCloseTo(1, 5);

    // Bottom-left of portrait screen (x=0, y=844) -> remote bottom-right (1, 1)
    const br = mapPointerToVideoNormalizedRotated(0, 844, rotatedRect, 1920, 1080, "actual", true);
    expect(br.inside).toBe(true);
    expect(br.x).toBeCloseTo(1, 5);
    expect(br.y).toBeCloseTo(1, 5);

    // Trackpad delta rotation: 90° CW -> remoteDx = dy, remoteDy = -dx
    expect(rotateTrackpadDelta(12, 25, true)).toEqual({ dx: 25, dy: -12 });
    expect(rotateTrackpadDelta(12, 25, false)).toEqual({ dx: 12, dy: 25 });
    expect(rotateTrackpadDelta(0, 0, true)).toEqual({ dx: 0, dy: 0 });
  });

  it("keeps cursor inside zoomed viewport via computeAutoFollowPan and strictly clamps pan bounds", () => {
    const stage = { width: 400, height: 800 };

    // Below 1.05x zoom always resets pan to origin
    expect(computeAutoFollowPan({ x: 0.9, y: 0.9 }, 1.0, { x: 50, y: -40 }, stage)).toEqual({ x: 0, y: 0 });

    // Cursor inside safe inner zone (within 36% of center) leaves pan unchanged
    expect(computeAutoFollowPan({ x: 0.55, y: 0.5 }, 2, { x: 0, y: 0 }, stage)).toEqual({ x: 0, y: 0 });

    // Cursor near right edge (x=0.9 at 2x zoom: visX = 0.4 * 400 * 2 = 320 > safeHalfW 144 -> panX = -176)
    const nearRight = computeAutoFollowPan({ x: 0.9, y: 0.5 }, 2, { x: 0, y: 0 }, stage);
    expect(nearRight.x).toBeCloseTo(-176, 5);
    expect(nearRight.y).toBe(0);

    // Cursor at extreme edge (x=1, y=0) strictly clamps pan within [-maxPan, +maxPan] = [-200..200, -400..400]
    const extreme = computeAutoFollowPan({ x: 1, y: 0 }, 2, { x: 0, y: 0 }, stage);
    expect(extreme.x).toBe(-200);
    expect(extreme.y).toBe(400);
  });

  it("swaps Meta <-> Control codes, keys, and modifier flags cleanly when remapCrossOsKeyModifiers is enabled", () => {
    expect(
      remapCrossOsKeyModifiers("MetaLeft", "Meta", { meta: true, ctrl: false, alt: false, shift: false }, true),
    ).toEqual({
      code: "ControlLeft",
      key: "Control",
      modifiers: { meta: false, ctrl: true, alt: false, shift: false },
    });

    expect(
      remapCrossOsKeyModifiers("ControlRight", "Control", { meta: false, ctrl: true, alt: true, shift: false }, true),
    ).toEqual({
      code: "MetaRight",
      key: "Meta",
      modifiers: { meta: true, ctrl: false, alt: true, shift: false },
    });

    expect(
      remapCrossOsKeyModifiers("KeyC", "c", { meta: true, ctrl: false, alt: false, shift: false }, true),
    ).toEqual({
      code: "KeyC",
      key: "c",
      modifiers: { meta: false, ctrl: true, alt: false, shift: false },
    });

    // Disabled returns original untouched
    expect(
      remapCrossOsKeyModifiers("MetaLeft", "Meta", { meta: true, ctrl: false }, false),
    ).toEqual({
      code: "MetaLeft",
      key: "Meta",
      modifiers: { meta: true, ctrl: false },
    });
  });

  it("manages data-overlay-immersive and invokes mobile orientation bridge cleanly", () => {
    __resetMobileOverlayForTest();
    const release = acquireMobileOverlay({ bg: "#0B0D10", immersive: true });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.documentElement.getAttribute("data-overlay-bg")).toBe("#0B0D10");
    expect(document.documentElement.getAttribute("data-overlay-immersive")).toBe("1");

    const orientationSpy = vi.fn();
    (window as Window & { __memento_set_orientation?: (m: string) => void }).__memento_set_orientation = orientationSpy;
    setMobileOrientation("landscape");
    expect(orientationSpy).toHaveBeenCalledWith("landscape");
    delete (window as Window & { __memento_set_orientation?: (m: string) => void }).__memento_set_orientation;

    const postSpy = vi.fn();
    window.ReactNativeWebView = { postMessage: postSpy };
    setMobileOrientation("portrait");
    expect(postSpy).toHaveBeenCalledWith(JSON.stringify({ type: "orientation", mode: "portrait" }));
    delete window.ReactNativeWebView;

    release();
    expect(document.documentElement.getAttribute("data-overlay-immersive")).toBeNull();
    __resetMobileOverlayForTest();
  });
});

describe("RemoteDesktopClient V2 Auto-Reconnect, App Resume & File Transfer", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupMockWebRtcEnv(opts?: { failIceRestartOffers?: boolean }) {
    const dcMessages: string[] = [];
    const offerPayloads: Array<Record<string, unknown>> = [];
    const createdSessions: Array<Record<string, unknown>> = [];
    let sessionSeq = 0;

    const createFakeDc = () => ({
      readyState: "open" as string,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: vi.fn((payload: string) => {
        dcMessages.push(payload);
      }),
      close: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      onmessage: null as null | ((ev: { data: string }) => void),
    });

    const pcs: FakePc[] = [];
    const dcs: ReturnType<typeof createFakeDc>[] = [];

    class FakePc {
      public iceConnectionState = "connected";
      public connectionState = "connected";
      public ontrack: ((ev: unknown) => void) | null = null;
      public onicecandidate: ((ev: unknown) => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public addTransceiver = vi.fn(() => ({ setCodecPreferences: vi.fn() }));
      public restartIce = vi.fn();
      public createDataChannel = vi.fn((label?: string) => {
        const dc = createFakeDc();
        if (!label || label === "rd-control") {
          dcs.push(dc);
        }
        return dc;
      });
      public createOffer = vi.fn(async (_options?: RTCOfferOptions) => ({ type: "offer", sdp: "v=0-offer" }));
      public setLocalDescription = vi.fn(async () => {});
      public setRemoteDescription = vi.fn(async () => {});
      public addIceCandidate = vi.fn(async () => {});
      public getStats = vi.fn(async () => new Map());
      public close = vi.fn();

      constructor() {
        pcs.push(this);
      }
    }

    vi.stubGlobal("RTCPeerConnection", FakePc);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/remote-desktop/sessions")) {
        sessionSeq += 1;
        if (typeof init?.body === "string") {
          createdSessions.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response(
          JSON.stringify({
            session_id: `sess-${sessionSeq}`,
            device_id: "dev-v2",
            ice_servers: [{ urls: "stun:stun.example.com:3478" }],
            has_turn: true,
            displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/offer")) {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        offerPayloads.push(body);
        if (opts?.failIceRestartOffers && body.ice_restart === true) {
          return new Response(JSON.stringify({ detail: "session expired" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            answer_sdp: "v=0-answer",
            displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
            active_display_id: "d1",
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    return { pcs, dcs, dcMessages, offerPayloads, createdSessions };
  }

  it("performs automatic ICE restart on disconnected state and rebuilds session preserving preferences if ICE restarts fail", async () => {
    vi.useFakeTimers();
    const env = setupMockWebRtcEnv({ failIceRestartOffers: true });
    const states: string[] = [];

    const client = new RemoteDesktopClient({
      deviceId: "dev-v2",
      displayId: "d1",
      quality: "hd",
      audio: true,
      autoLock: true,
      clipboardSync: true,
      callbacks: {
        onStateChange: (s) => states.push(s),
      },
    });

    await client.connect();
    expect(client.getState()).toBe("connected");
    expect(env.createdSessions).toHaveLength(1);

    // Simulate WebRTC network drop -> enters reconnecting (NOT failed)
    const pc1 = env.pcs[0]!;
    pc1.iceConnectionState = "disconnected";
    pc1.connectionState = "disconnected";
    pc1.oniceconnectionstatechange?.();
    expect(client.getState()).toBe("reconnecting");

    // 800ms -> ICE restart attempt #1 (fails with 404)
    await vi.advanceTimersByTimeAsync(850);
    expect(pc1.createOffer).toHaveBeenCalledWith({ iceRestart: true });
    expect(env.offerPayloads.some((p) => p.ice_restart === true)).toBe(true);

    // 3000ms -> ICE restart attempt #2 (fails with 404) -> triggers seamless 1x full session rebuild
    await vi.advanceTimersByTimeAsync(3100);
    await flushMicrotasks(10);

    expect(env.createdSessions).toHaveLength(2);
    expect(env.createdSessions[1]).toMatchObject({
      device_id: "dev-v2",
      display_id: "d1",
      quality: "hd",
      audio: true,
      view_only: false,
    });
    expect(client.getSessionId()).toBe("sess-2");
    expect(client.getState()).toBe("connected");

    // When rebuilt DataChannel opens, autoLock and clipboardSync are restored automatically
    env.dcMessages.length = 0;
    env.dcs[1]!.onopen?.();
    const parsedRebuiltMsgs = env.dcMessages.map((m) => JSON.parse(m) as { type: string; enabled?: boolean });
    expect(parsedRebuiltMsgs).toContainEqual({ type: "set_auto_lock", enabled: true });
    expect(parsedRebuiltMsgs).toContainEqual({ type: "set_clipboard_sync", enabled: true });
    expect(states).not.toContain("failed");

    await client.disconnect({ notifyServer: true });
  });

  it("probes ping + request_keyframe on memento:app-active and triggers ICE restart if no pong arrives within 2000ms", async () => {
    vi.useFakeTimers();
    const env = setupMockWebRtcEnv();

    const client = new RemoteDesktopClient({ deviceId: "dev-v2" });
    await client.connect();

    env.dcMessages.length = 0;
    window.dispatchEvent(new Event("memento:app-active"));

    const sentTypes = env.dcMessages.map((m) => (JSON.parse(m) as { type: string }).type);
    expect(sentTypes).toContain("ping");
    expect(sentTypes).toContain("request_keyframe");

    // No pong arrives within 2000ms -> automatic ICE restart fires
    await vi.advanceTimersByTimeAsync(2050);
    await flushMicrotasks(8);

    expect(env.pcs[0]!.createOffer).toHaveBeenCalledWith({ iceRestart: true });
    expect(env.offerPayloads.some((p) => p.ice_restart === true)).toBe(true);

    await client.disconnect({ notifyServer: true });
  });

  it("streams multi-chunk files over DataChannel with base64 encoding and resolves on host file_ack", async () => {
    const env = setupMockWebRtcEnv();
    const acks: Array<{ transferId: string; status: string }> = [];

    const client = new RemoteDesktopClient({
      deviceId: "dev-v2",
      callbacks: {
        onFileAck: (ack) => acks.push({ transferId: ack.transferId, status: ack.status }),
      },
    });
    await client.connect();

    // 70 KB file -> 3 chunks (32KB + 32KB + 6KB)
    const payloadBytes = new Uint8Array(70 * 1024);
    for (let i = 0; i < payloadBytes.length; i++) {
      payloadBytes[i] = i % 251;
    }
    const file = new File([payloadBytes], "../secret/report.bin", { type: "application/octet-stream" });

    const progressUpdates: RemoteDesktopFileProgress[] = [];
    const handle = client.sendFile(file, (p) => progressUpdates.push(p));

    // Wait for async chunk loop to emit file_start, 3x file_chunk, file_end
    for (let i = 0; i < 30; i++) {
      await flushMicrotasks(4);
      if (env.dcMessages.some((m) => (JSON.parse(m) as { type: string }).type === "file_end")) break;
    }

    const parsed = env.dcMessages.map((m) => JSON.parse(m) as Record<string, unknown>);
    const startMsg = parsed.find((m) => m.type === "file_start");
    const chunkMsgs = parsed.filter((m) => m.type === "file_chunk");
    const endMsg = parsed.find((m) => m.type === "file_end");

    expect(startMsg).toMatchObject({
      type: "file_start",
      transferId: handle.transferId,
      name: "report.bin",
      size: 70 * 1024,
    });
    expect(chunkMsgs).toHaveLength(3);
    expect(chunkMsgs.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(endMsg).toEqual({ type: "file_end", transferId: handle.transferId });

    // Host sends file_ack done -> promise resolves cleanly with savedPath
    env.dcs[0]!.onmessage?.({
      data: JSON.stringify({
        type: "file_ack",
        transferId: handle.transferId,
        status: "done",
        savedPath: "/Users/demo/Downloads/report.bin",
      }),
    });

    const result = await handle.promise;
    expect(result).toEqual({ ok: true, savedPath: "/Users/demo/Downloads/report.bin" });
    expect(acks).toEqual([{ transferId: handle.transferId, status: "done" }]);
    expect(progressUpdates[progressUpdates.length - 1]).toMatchObject({
      status: "done",
      sentBytes: 70 * 1024,
      savedPath: "/Users/demo/Downloads/report.bin",
    });

    await client.disconnect({ notifyServer: true });
  });
});

describe("RemoteDesktopViewer V2 Mobile Compact Bar, Rotation, Security & File Drop UI", () => {
  let container: HTMLDivElement;
  let root: Root;
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origInnerWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origInnerHeight });
    delete (window as Window & { __memento_set_orientation?: unknown }).__memento_set_orientation;
    vi.restoreAllMocks();
    __resetMobileOverlayForTest();
  });

  it("renders compact mobile top bar on 390x844 phones, toggles virtual 90° landscape, and wires More sheet security & Shift latch", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
    const orientationSpy = vi.fn();
    (window as Window & { __memento_set_orientation?: (m: string) => void }).__memento_set_orientation = orientationSpy;

    mockStatusResponse({
      device_id: "mac-mobile",
      device_name: "Studio Mac (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 2, primary: true }],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
      ice_servers: [],
      has_turn: false,
    });

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-mobile"
          initialTouchMode={true}
          clientFactory={(opts) => {
            fake = createFakeClient(opts);
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // Mobile immersion attribute & auto orientation enabled on mount
    expect(document.documentElement.getAttribute("data-overlay-immersive")).toBe("1");
    expect(orientationSpy).toHaveBeenCalledWith("auto");

    // Compact mobile header rendered without cramming desktop controls
    const compactBar = container.querySelector('[data-testid="rd-toolbar-expanded"][data-compact-mobile="1"]');
    expect(compactBar).toBeTruthy();

    // Auto-clipboard sync enabled automatically on connect in control mode
    expect(fake!.clipboardSyncChanges).toContain(true);

    // Open More popover -> trigger Lock Screen, Auto-Lock toggle, and Refresh Screen
    const moreBtn = container.querySelector('[data-testid="rd-more-btn"]') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn.click();
    });
    expect(container.querySelector('[data-testid="rd-popover-more"]')).toBeTruthy();

    const autoLockBtn = container.querySelector('[data-testid="rd-auto-lock-toggle"]') as HTMLButtonElement;
    await act(async () => {
      autoLockBtn.click();
    });
    expect(fake!.autoLockChanges).toEqual([true]);

    const lockBtn = container.querySelector('[data-testid="rd-lock-screen-btn"]') as HTMLButtonElement;
    await act(async () => {
      lockBtn.click();
    });
    expect(fake!.getLockCount()).toBe(1);

    // Toggle Virtual 90° Landscape mode via rotate button
    const rotateBtn = container.querySelector('[data-testid="rd-rotate-btn"]') as HTMLButtonElement;
    expect(rotateBtn).toBeTruthy();
    await act(async () => {
      rotateBtn.click();
    });
    expect(orientationSpy).toHaveBeenCalledWith("landscape");
    expect(container.querySelector('[data-testid="remote-desktop-viewer"]')?.getAttribute("data-virtual-landscape")).toBe("1");

    // Shift modifier latch + quick 1x/2x zoom button in touch bar
    const shiftBtn = container.querySelector('[data-testid="rd-mod-shift"]') as HTMLButtonElement;
    expect(shiftBtn).toBeTruthy();
    await act(async () => {
      shiftBtn.click();
    });
    const zBtn = container.querySelector('[data-testid="rd-combo-key-Z"]') as HTMLButtonElement;
    await act(async () => {
      zBtn.click();
    });
    expect(fake!.shortcuts).toContainEqual(["Shift", "z"]);

    const zoomBtn = container.querySelector('[data-testid="rd-touch-zoom-btn"]') as HTMLButtonElement;
    expect(zoomBtn.textContent).toContain("1x");
    await act(async () => {
      zoomBtn.click();
    });
    expect(zoomBtn.textContent).toContain("2x");
  });

  it("supports file upload via hidden input and displays live transfer progress & saved path toast", async () => {
    mockStatusResponse({
      device_id: "mac-files",
      device_name: "Work Mac (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 2, primary: true }],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
      ice_servers: [],
      has_turn: false,
    });

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-files"
          initialTouchMode={false}
          clientFactory={(opts) => {
            fake = createFakeClient(opts);
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // Trigger file selection on hidden input
    const input = container.querySelector('[data-testid="rd-file-input"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const demoFile = new File(["hello remote desktop"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { configurable: true, value: [demoFile] });

    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await flushMicrotasks();
    });

    expect(fake!.uploadedFiles).toHaveLength(1);
    expect(fake!.uploadedFiles[0]!.name).toBe("notes.txt");
    expect(container.querySelector('[data-testid="rd-file-transfer-pill"]')).toBeTruthy();
    expect(container.textContent).toContain("/Users/demo/Downloads/notes.txt");

    // Manual keyframe refresh button on desktop toolbar
    const refreshBtn = container.querySelector('[data-testid="rd-refresh-frame-btn"]') as HTMLButtonElement;
    await act(async () => {
      refreshBtn.click();
    });
    expect(fake!.getKeyframeCount()).toBe(1);
  });
});

describe("RemoteDesktopClient V3 Clipboard Image, Privacy Screen, Cursor Shape & Remote File Browser", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupV3MockEnv() {
    const dcMessages: string[] = [];
    const fakeDc = {
      readyState: "open" as string,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: vi.fn((payload: string) => dcMessages.push(payload)),
      close: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      onmessage: null as null | ((ev: { data: string }) => void),
    };

    class FakePc {
      public iceConnectionState = "connected";
      public connectionState = "connected";
      public ontrack: ((ev: unknown) => void) | null = null;
      public onicecandidate: ((ev: unknown) => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public addTransceiver = vi.fn(() => ({ setCodecPreferences: vi.fn() }));
      public createDataChannel = vi.fn(() => fakeDc);
      public createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0-offer" }));
      public setLocalDescription = vi.fn(async () => {});
      public setRemoteDescription = vi.fn(async () => {});
      public addIceCandidate = vi.fn(async () => {});
      public getStats = vi.fn(async () => new Map());
      public close = vi.fn();
    }

    vi.stubGlobal("RTCPeerConnection", FakePc);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/remote-desktop/sessions")) {
        return new Response(
          JSON.stringify({
            session_id: "sess-v3",
            device_id: "dev-v3",
            ice_servers: [{ urls: "stun:stun.example.com:3478" }],
            has_turn: false,
            displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/offer")) {
        return new Response(
          JSON.stringify({
            ok: true,
            answer_sdp: "v=0-answer",
            displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 1, primary: true }],
            active_display_id: "d1",
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    return { fakeDc, dcMessages };
  }

  it("encodes clipboard images within limit directly or via progressive canvas downscale, and decodes base64 cleanly", async () => {
    const raw = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const pngBlob = new Blob([raw], { type: "image/png" });
    const direct = await encodeImageBlobWithinLimit(pngBlob);
    expect(direct).not.toBeNull();
    expect(direct!.mime).toBe("image/png");
    expect(Array.from(base64ToUint8Array(direct!.data))).toEqual(Array.from(raw));
    expect(base64ToUint8Array("")).toHaveLength(0);

    // Oversized image triggers progressive canvas scale + JPEG quality fallback
    const bigBytes = new Uint8Array(400).fill(7);
    const bigBlob = new Blob([bigBytes], { type: "image/png" });
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 2560, height: 1440, close: closeSpy })),
    );
    const origCreateElement = document.createElement.bind(document);
    const drawCalls: Array<{ w: number; h: number; q?: number }> = [];
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const fakeCanvas = {
          width: 0,
          height: 0,
          getContext: () => ({
            fillStyle: "",
            fillRect: vi.fn(),
            drawImage: vi.fn(),
          }),
          toDataURL: (_mime: string, q?: number) => {
            drawCalls.push({ w: fakeCanvas.width, h: fakeCanvas.height, q });
            // Fit once scaled down to 960px & quality 0.65
            if (fakeCanvas.width <= 960 && q === 0.65) {
              return "data:image/jpeg;base64,AAAA";
            }
            return `data:image/jpeg;base64,${"A".repeat(300)}`;
          },
        };
        return fakeCanvas as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement);

    const scaled = await encodeImageBlobWithinLimit(bigBlob, 64);
    expect(scaled).toEqual({ mime: "image/jpeg", data: "AAAA" });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(drawCalls.map((c) => `${c.w}x${c.h}@${c.q}`)).toEqual([
      "1280x720@0.82",
      "1280x720@0.65",
      "960x540@0.82",
      "960x540@0.65",
    ]);
  });

  it("handles V3 DataChannel messages: clipboard_image, privacy_state, cursor_shape, fs_list, streaming download, cancel & targetDir upload", async () => {
    const { fakeDc, dcMessages } = setupV3MockEnv();
    const receivedImages: Array<{ mime: string; data: string }> = [];
    const privacyStates: Array<{ enabled: boolean; supported: boolean; message?: string }> = [];
    const cursorShapes: string[] = [];

    const client = new RemoteDesktopClient({
      deviceId: "dev-v3",
      callbacks: {
        onClipboardImage: (mime, data) => receivedImages.push({ mime, data }),
        onPrivacyState: (state) => privacyStates.push(state),
        onCursorShape: (shape) => cursorShapes.push(shape),
      },
    });
    await client.connect();

    // 1) Outgoing & incoming clipboard image
    const imgBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
    expect(await client.syncClipboardImageToHost(imgBlob)).toBe(true);
    expect(dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "clipboard_set_image",
      mime: "image/png",
      data: "AQIDBA==",
    });

    fakeDc.onmessage?.({
      data: JSON.stringify({ type: "clipboard_image", mime: "image/webp", data: "AQIDBA==" }),
    });
    expect(receivedImages).toEqual([{ mime: "image/webp", data: "AQIDBA==" }]);

    // 2) Privacy screen command, reconnect preservation, and incoming privacy_state
    dcMessages.length = 0;
    expect(client.setPrivacyScreen(true)).toBe(true);
    expect(dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "set_privacy_screen",
      enabled: true,
    });
    dcMessages.length = 0;
    fakeDc.onopen?.();
    expect(dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "set_privacy_screen",
      enabled: true,
    });

    fakeDc.onmessage?.({
      data: JSON.stringify({ type: "privacy_state", enabled: true, supported: true }),
    });
    expect(privacyStates).toEqual([{ enabled: true, supported: true }]);

    // 3) Cursor shape normalization
    fakeDc.onmessage?.({ data: JSON.stringify({ type: "cursor_shape", shape: "ew-resize" }) });
    fakeDc.onmessage?.({ data: JSON.stringify({ type: "cursor_shape", shape: "invalid-cursor" }) });
    expect(cursorShapes).toEqual(["ew-resize", "default"]);

    // 4) Remote directory listing
    dcMessages.length = 0;
    const listPromise = client.listRemoteDirectory("/Users/demo/Desktop");
    const fsReq = JSON.parse(dcMessages[0]!) as { type: string; reqId: string; path: string };
    expect(fsReq.type).toBe("fs_list");
    expect(fsReq.path).toBe("/Users/demo/Desktop");

    fakeDc.onmessage?.({
      data: JSON.stringify({
        type: "fs_list_result",
        reqId: fsReq.reqId,
        path: "/Users/demo/Desktop",
        parentPath: "/Users/demo",
        roots: [{ label: "Home", path: "/Users/demo" }],
        entries: [{ name: "spec.pdf", path: "/Users/demo/Desktop/spec.pdf", isDir: false, size: 1024, mtimeMs: 1 }],
      }),
    });
    const listResult = await listPromise;
    expect(listResult.entries).toHaveLength(1);
    expect(listResult.entries[0]!.name).toBe("spec.pdf");

    // 5) Streaming remote file download with out-of-order chunk reassembly
    dcMessages.length = 0;
    const dlProgress: RemoteDesktopDownloadProgress[] = [];
    const dlHandle = client.downloadRemoteFile("/Users/demo/Desktop/hello.txt", (p) => dlProgress.push(p));
    const dlStart = JSON.parse(dcMessages[0]!) as { type: string; transferId: string; path: string };
    expect(dlStart).toEqual({
      type: "fs_download_start",
      transferId: dlHandle.transferId,
      path: "/Users/demo/Desktop/hello.txt",
    });

    fakeDc.onmessage?.({
      data: JSON.stringify({
        type: "fs_download_meta",
        transferId: dlHandle.transferId,
        name: "hello.txt",
        size: 11,
        mime: "text/plain",
      }),
    });
    // Deliver chunk 1 before chunk 0 to verify deterministic ordered reassembly
    fakeDc.onmessage?.({
      data: JSON.stringify({
        type: "fs_download_chunk",
        transferId: dlHandle.transferId,
        index: 1,
        data: btoa("world!"),
      }),
    });
    fakeDc.onmessage?.({
      data: JSON.stringify({
        type: "fs_download_chunk",
        transferId: dlHandle.transferId,
        index: 0,
        data: btoa("Hello "),
      }),
    });
    fakeDc.onmessage?.({
      data: JSON.stringify({
        type: "fs_download_end",
        transferId: dlHandle.transferId,
        totalBytes: 12,
      }),
    });

    const dlRes = await dlHandle.promise;
    expect(dlRes.ok).toBe(true);
    if (dlRes.ok) {
      expect(dlRes.name).toBe("hello.txt");
      expect(dlRes.mime).toBe("text/plain");
      expect(await dlRes.blob.text()).toBe("Hello world!");
    }
    expect(dlProgress[dlProgress.length - 1]?.status).toBe("done");

    // 6) Cancel in-flight download sends fs_download_cancel
    dcMessages.length = 0;
    const cancelHandle = client.downloadRemoteFile("/Users/demo/Desktop/big.zip");
    cancelHandle.cancel();
    expect(dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "fs_download_cancel",
      transferId: cancelHandle.transferId,
    });
    expect(await cancelHandle.promise).toEqual({ ok: false, error: "Download cancelled" });

    // 7) Upload with targetDir passes targetDir straight into file_start
    dcMessages.length = 0;
    const uploadFile = new File(["abc"], "upload.txt", { type: "text/plain" });
    const uploadHandle = client.sendFile(uploadFile, {
      targetDir: "/Users/demo/Desktop",
      onProgress: () => {},
    });
    for (let i = 0; i < 15; i++) {
      await flushMicrotasks(4);
      if (dcMessages.some((m) => (JSON.parse(m) as { type: string }).type === "file_end")) break;
    }
    const startPayload = dcMessages
      .map((m) => JSON.parse(m) as Record<string, unknown>)
      .find((m) => m.type === "file_start");
    expect(startPayload).toMatchObject({
      type: "file_start",
      name: "upload.txt",
      targetDir: "/Users/demo/Desktop",
    });

    // Disconnect cleanly settles pending fsList and active uploads
    const pendingList = client.listRemoteDirectory("/Users/demo");
    await client.disconnect({ notifyServer: true });
    expect((await pendingList).error).toBe("Connection closed");
    expect(await uploadHandle.promise).toEqual({ ok: false, error: "Connection closed" });
  });
});

describe("RemoteDesktopViewer V3 Zero-Race Pre-Paste, Image Clipboard, Hot Audio, Privacy, Cursor & File Browser", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    __resetMobileOverlayForTest();
  });

  function mockConnectedStatus(platform = "darwin") {
    mockStatusResponse({
      device_id: "mac-v3",
      device_name: platform === "darwin" ? "Studio Mac (Darwin)" : "Work PC (Windows)",
      online: true,
      supported: true,
      platform,
      displays: [{ id: "d1", label: "Main", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 2, primary: true }],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
      ice_servers: [],
      has_turn: false,
    });
  }

  it("syncs clipboard text BEFORE sending KeyV on Cmd+V and flushes queued key_up without stuck keys", async () => {
    mockConnectedStatus("darwin");

    let resolveReadText!: (value: string) => void;
    const readTextPromise = new Promise<string>((resolve) => {
      resolveReadText = resolve;
    });
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: vi.fn(() => readTextPromise),
        writeText: vi.fn(async () => {}),
      },
    });

    let fake: ReturnType<typeof createFakeClient> | null = null;
    try {
      await act(async () => {
        root.render(
          <RemoteDesktopViewer
            deviceId="mac-v3"
            initialTouchMode={false}
            clientFactory={(opts) => {
              fake = createFakeClient(opts);
              return fake.client;
            }}
          />,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLDivElement;
      expect(stage).toBeTruthy();
      stage.focus();

      // Press Cmd+V, then release V BEFORE readText() finishes
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true }),
        );
        window.dispatchEvent(
          new KeyboardEvent("keyup", { key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true }),
        );
      });

      // KeyV must NOT have been forwarded yet while clipboard push is pending
      expect(fake!.eventTimeline).toEqual([]);

      // Now clipboard text finishes reading -> clipboard_set sent FIRST, then key_down, then queued key_up
      await act(async () => {
        resolveReadText("zero-race clipboard");
        await flushMicrotasks(12);
      });

      expect(fake!.eventTimeline).toEqual([
        "clipboard_set:zero-race clipboard",
        "key_down:KeyV",
        "key_up:KeyV",
      ]);
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, "clipboard", origClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("syncs clipboard images on pre-paste and renders incoming host clipboard image preview in Clipboard popover", async () => {
    mockConnectedStatus("darwin");

    const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71, 5, 6])], { type: "image/png" });
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        read: vi.fn(async () => [
          {
            types: ["image/png"],
            getType: vi.fn(async () => pngBlob),
          },
        ]),
        readText: vi.fn(async () => ""),
        write: writeSpy,
        writeText: vi.fn(async () => {}),
      },
    });
    vi.stubGlobal(
      "ClipboardItem",
      class FakeClipboardItem {
        public items: Record<string, Blob>;
        constructor(items: Record<string, Blob>) {
          this.items = items;
        }
      },
    );

    let fake: ReturnType<typeof createFakeClient> | null = null;
    try {
      await act(async () => {
        root.render(
          <RemoteDesktopViewer
            deviceId="mac-v3"
            initialTouchMode={false}
            clientFactory={(opts) => {
              fake = createFakeClient(opts);
              return fake.client;
            }}
          />,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLDivElement;
      stage.focus();

      // Pre-paste with screenshot image in clipboard pushes image BEFORE KeyV
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(12);
      });
      expect(fake!.pushedClipboardImages).toHaveLength(1);
      expect(fake!.eventTimeline.slice(0, 2)).toEqual([
        "clipboard_set_image:image/png",
        "key_down:KeyV",
      ]);

      // Host pushes incoming clipboard image -> preview thumbnail & copy button appear in Clipboard popover
      await act(async () => {
        fake!.options.callbacks?.onClipboardImage?.("image/png", "iVBORw0KGgo=");
        await flushMicrotasks();
      });

      const clipBtn = container.querySelector('button[aria-label="剪贴板"]') as HTMLButtonElement;
      await act(async () => {
        clipBtn.click();
      });

      const previewBox = container.querySelector('[data-testid="rd-pulled-clipboard-image"]');
      expect(previewBox).toBeTruthy();
      const img = previewBox!.querySelector("img") as HTMLImageElement;
      expect(img.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");

      const copyImgBtn = container.querySelector('[data-testid="rd-copy-pulled-image-btn"]') as HTMLButtonElement;
      expect(copyImgBtn).toBeTruthy();
      await act(async () => {
        copyImgBtn.click();
        await flushMicrotasks();
      });
      expect(writeSpy).toHaveBeenCalled();

      // Manual push button pushes clipboard image when text clipboard is empty
      const pushBtn = container.querySelector('[data-testid="rd-push-clipboard-btn"]') as HTMLButtonElement;
      await act(async () => {
        pushBtn.click();
        await flushMicrotasks(8);
      });
      expect(fake!.pushedClipboardImages).toHaveLength(2);
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, "clipboard", origClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("hot-unmutes synchronously inside click gesture, toggles privacy screen with badge, and syncs remote cursor shape", async () => {
    mockConnectedStatus("darwin");

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-v3"
          initialTouchMode={false}
          clientFactory={(opts) => {
            fake = createFakeClient(opts);
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // 1) Hot audio unmute inside synchronous user gesture
    const video = container.querySelector('[data-testid="rd-video"]') as HTMLVideoElement;
    const playSpy = vi.fn(async () => {});
    video.play = playSpy;
    expect(video.muted).toBe(true);

    const audioBtn = container.querySelector('[data-testid="rd-audio-toggle-btn"]') as HTMLButtonElement;
    expect(audioBtn).toBeTruthy();
    await act(async () => {
      audioBtn.click();
    });
    expect(video.muted).toBe(false);
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(fake!.audioChanges).toEqual([true]);

    // 2) Single remote cursor by default (cursor="none" prevents double-cursor ghosting on PC/Mac),
    // while tracking data-remote-cursor-shape and syncing style.cursor when optional local cursor overlay is toggled ON
    const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLDivElement;
    expect(stage.style.cursor).toBe("none");
    expect(stage.getAttribute("data-remote-cursor-shape")).toBe("default");
    await act(async () => {
      fake!.options.callbacks?.onCursorShape?.("text");
    });
    expect(stage.style.cursor).toBe("none");
    expect(stage.getAttribute("data-remote-cursor-shape")).toBe("text");

    // 3) Privacy screen toggle + optional local cursor overlay toggle
    const shortcutBtn = container.querySelector('button[aria-label="快捷键"]') as HTMLButtonElement;
    await act(async () => {
      shortcutBtn.click();
    });
    const localCursorToggle = container.querySelector('[data-testid="rd-local-cursor-toggle"]') as HTMLButtonElement;
    expect(localCursorToggle).toBeTruthy();
    await act(async () => {
      localCursorToggle.click();
    });
    expect(stage.style.cursor).toBe("text");
    await act(async () => {
      fake!.options.callbacks?.onCursorShape?.("ew-resize");
    });
    expect(stage.style.cursor).toBe("ew-resize");
    await act(async () => {
      fake!.options.callbacks?.onCursorShape?.("pointer");
    });
    expect(stage.style.cursor).toBe("pointer");

    const privacyToggle = container.querySelector('[data-testid="rd-privacy-screen-toggle"]') as HTMLButtonElement;
    expect(privacyToggle).toBeTruthy();
    await act(async () => {
      privacyToggle.click();
    });
    expect(fake!.privacyScreenChanges).toEqual([true]);
    const badge = container.querySelector('[data-testid="rd-privacy-screen-badge"]');
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toContain("隐私黑屏中");

    // Host reports unsupported -> turns off cleanly and removes badge
    await act(async () => {
      fake!.options.callbacks?.onPrivacyState?.({
        enabled: false,
        supported: false,
        message: "Monitor privacy unavailable",
      });
    });
    expect(container.querySelector('[data-testid="rd-privacy-screen-badge"]')).toBeNull();
  });

  it("browses remote directories, downloads files to browser, and uploads directly into current targetDir", async () => {
    mockConnectedStatus("darwin");

    const createObjectUrlSpy = vi.fn(() => "blob:mock-remote-download");
    const revokeObjectUrlSpy = vi.fn();
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = revokeObjectUrlSpy;

    const fsMap: Record<string, { parentPath?: string; roots?: RemoteDesktopFsRoot[]; entries: RemoteDesktopFsEntry[] }> = {
      __default__: {
        parentPath: "/Users",
        roots: [
          { label: "Home", path: "/Users/demo" },
          { label: "Desktop", path: "/Users/demo/Desktop" },
        ],
        entries: [
          { name: "report.pdf", path: "/Users/demo/report.pdf", isDir: false, size: 2048, mtimeMs: 10 },
          { name: "Desktop", path: "/Users/demo/Desktop", isDir: true, size: 0, mtimeMs: 20 },
        ],
      },
      "/Users/demo/Desktop": {
        parentPath: "/Users/demo",
        roots: [
          { label: "Home", path: "/Users/demo" },
          { label: "Desktop", path: "/Users/demo/Desktop" },
        ],
        entries: [
          { name: "design.png", path: "/Users/demo/Desktop/design.png", isDir: false, size: 4096, mtimeMs: 30 },
          { name: "notes.md", path: "/Users/demo/Desktop/notes.md", isDir: false, size: 512, mtimeMs: 40 },
        ],
      },
    };

    let fake: ReturnType<typeof createFakeClient> | null = null;
    try {
      await act(async () => {
        root.render(
          <RemoteDesktopViewer
            deviceId="mac-v3"
            initialTouchMode={false}
            clientFactory={(opts) => {
              fake = createFakeClient(opts, { fsMap });
              return fake.client;
            }}
          />,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });

      // Open Remote File Browser
      const filesBtn = container.querySelector('[data-testid="rd-remote-files-btn"]') as HTMLButtonElement;
      expect(filesBtn).toBeTruthy();
      await act(async () => {
        filesBtn.click();
        await flushMicrotasks();
      });

      const browser = container.querySelector('[data-testid="rd-file-browser"]');
      expect(browser).toBeTruthy();
      expect(fake!.listedPaths).toEqual([undefined]);

      // Folders must sort before files
      const rows = [...browser!.querySelectorAll('[data-testid="rd-fs-folder-row"], [data-testid="rd-fs-file-row"]')];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.getAttribute("data-testid")).toBe("rd-fs-folder-row");
      expect(rows[0]!.textContent).toContain("Desktop");
      expect(rows[1]!.textContent).toContain("report.pdf");
      expect(rows[1]!.textContent).toContain("2.0 KB");

      // Tap folder row to navigate into /Users/demo/Desktop
      await act(async () => {
        (rows[0] as HTMLButtonElement).click();
        await flushMicrotasks();
      });
      expect(fake!.listedPaths).toEqual([undefined, "/Users/demo/Desktop"]);
      expect(browser!.querySelector('[data-testid="rd-fs-current-path"]')?.textContent).toBe("/Users/demo/Desktop");

      // Search filters visible files
      const searchInput = browser!.querySelector('[data-testid="rd-fs-search-input"]') as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        setter?.call(searchInput, "design");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const filteredFiles = browser!.querySelectorAll('[data-testid="rd-fs-file-row"]');
      expect(filteredFiles).toHaveLength(1);
      expect(filteredFiles[0]!.textContent).toContain("design.png");

      // 1-click download invokes downloadRemoteFile & triggers Blob download
      const downloadBtn = filteredFiles[0]!.querySelector('[data-testid="rd-fs-download-btn"]') as HTMLButtonElement;
      await act(async () => {
        downloadBtn.click();
        await flushMicrotasks(8);
      });
      expect(fake!.downloadedPaths).toEqual(["/Users/demo/Desktop/design.png"]);
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("文件下载完成");

      // Upload into current remote directory passes targetDir = /Users/demo/Desktop
      const uploadHereBtn = browser!.querySelector('[data-testid="rd-fs-upload-here-btn"]') as HTMLButtonElement;
      const hiddenInput = container.querySelector('[data-testid="rd-file-input"]') as HTMLInputElement;
      const clickSpy = vi.spyOn(hiddenInput, "click").mockImplementation(() => {});
      await act(async () => {
        uploadHereBtn.click();
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);

      const uploadFile = new File(["payload"], "local-upload.txt", { type: "text/plain" });
      Object.defineProperty(hiddenInput, "files", { configurable: true, value: [uploadFile] });
      await act(async () => {
        hiddenInput.dispatchEvent(new Event("change", { bubbles: true }));
        await flushMicrotasks(8);
      });
      expect(fake!.uploadedFiles).toHaveLength(1);
      expect(fake!.uploadTargetDirs).toEqual(["/Users/demo/Desktop"]);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it("keeps zero Chinese characters in en-US locale across V3 File Browser, Privacy Screen badge, and Clipboard Image preview", async () => {
    const enContext = {
      locale: "en-US" as const,
      t: createSafeTranslationsProxy({}),
      setLocale: () => {},
    };
    mockConnectedStatus("darwin");

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <I18nContext.Provider value={enContext}>
          <RemoteDesktopViewer
            deviceId="mac-v3"
            initialTouchMode={false}
            clientFactory={(opts) => {
              fake = createFakeClient(opts, {
                fsMap: {
                  __default__: {
                    parentPath: "/Users",
                    roots: [
                      { label: "主目录", path: "/Users/demo" },
                      { label: "桌面", path: "/Users/demo/Desktop" },
                    ],
                    entries: [
                      { name: "spec.txt", path: "/Users/demo/spec.txt", isDir: false, size: 64, mtimeMs: 1 },
                    ],
                  },
                },
              });
              return fake.client;
            }}
          />
        </I18nContext.Provider>,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      fake!.options.callbacks?.onPrivacyState?.({ enabled: true, supported: true });
      fake!.options.callbacks?.onClipboardImage?.("image/png", "iVBORw0KGgo=");
      await flushMicrotasks();
    });

    const filesBtn = container.querySelector('[data-testid="rd-remote-files-btn"]') as HTMLButtonElement;
    await act(async () => {
      filesBtn.click();
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="rd-file-browser"]')).toBeTruthy();
    expect(container.textContent).toContain("Home");
    expect(container.textContent).toContain("Desktop");
    expect(container.textContent).toContain("Privacy Screen On");
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe("RemoteDesktopClient V4 Clarity Engine: VP9/AV1 Codec Ranking, SDP Bitrate Hints & In-Place Codec Switch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const SAMPLE_VIDEO_OFFER_SDP = [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=video 9 UDP/TLS/RTP/SAVPF 98 96 102",
    "c=IN IP4 0.0.0.0",
    "a=rtpmap:98 VP9/90000",
    "a=fmtp:98 profile-id=0",
    "a=rtpmap:96 AV1/90000",
    "a=rtpmap:102 H264/90000",
    "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "c=IN IP4 0.0.0.0",
    "a=rtpmap:111 opus/48000/2",
  ].join("\r\n") + "\r\n";

  const SAMPLE_VIDEO_ANSWER_SDP = [
    "v=0",
    "o=- 2 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=video 9 UDP/TLS/RTP/SAVPF 98 102",
    "c=IN IP4 0.0.0.0",
    "a=rtpmap:98 VP9/90000",
    "a=fmtp:98 profile-id=0",
    "a=rtpmap:102 H264/90000",
  ].join("\r\n") + "\r\n";

  function setupV4CodecEnv(opts?: {
    codecs?: Array<{ mimeType: string; clockRate: number }>;
    rejectEnhancedRemoteSdpOnce?: boolean;
  }) {
    const dcMessages: string[] = [];
    const offerPayloads: Array<Record<string, unknown>> = [];
    const codecPreferenceCalls: Array<Array<{ mimeType: string }>> = [];
    const remoteDescriptionSdps: string[] = [];
    const createOfferOptions: Array<RTCOfferOptions | undefined> = [];
    const videoReceivers: Array<{ playoutDelayHint?: number; jitterBufferTarget?: number }> = [];
    let rejectedOnce = false;

    const fakeDc = {
      readyState: "open" as string,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: vi.fn((payload: string) => dcMessages.push(payload)),
      close: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      onmessage: null as null | ((ev: { data: string }) => void),
    };

    const codecs = opts?.codecs ?? [
      { mimeType: "video/VP8", clockRate: 90000 },
      { mimeType: "video/H264", clockRate: 90000 },
      { mimeType: "video/rtx", clockRate: 90000 },
      { mimeType: "video/AV1", clockRate: 90000 },
      { mimeType: "video/VP9", clockRate: 90000 },
    ];

    vi.stubGlobal("RTCRtpReceiver", {
      getCapabilities: vi.fn((kind: string) => (kind === "video" ? { codecs } : { codecs: [] })),
    });

    class FakePc {
      public iceConnectionState = "connected";
      public connectionState = "connected";
      public signalingState = "stable";
      public ontrack: ((ev: unknown) => void) | null = null;
      public onicecandidate: ((ev: unknown) => void) | null = null;
      public oniceconnectionstatechange: (() => void) | null = null;
      public onconnectionstatechange: (() => void) | null = null;
      public addTransceiver = vi.fn((kind: string) => {
        const receiver: { playoutDelayHint?: number; jitterBufferTarget?: number } = {
          playoutDelayHint: 0.2,
          jitterBufferTarget: 120,
        };
        if (kind === "video") videoReceivers.push(receiver);
        return {
          receiver,
          setCodecPreferences: vi.fn((ordered: Array<{ mimeType: string }>) => {
            codecPreferenceCalls.push(ordered);
          }),
        };
      });
      public createDataChannel = vi.fn(() => fakeDc);
      public createOffer = vi.fn(async (offerOpts?: RTCOfferOptions) => {
        createOfferOptions.push(offerOpts);
        return { type: "offer", sdp: SAMPLE_VIDEO_OFFER_SDP };
      });
      public setLocalDescription = vi.fn(async () => {});
      public setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
        remoteDescriptionSdps.push(desc.sdp ?? "");
        if (
          opts?.rejectEnhancedRemoteSdpOnce &&
          !rejectedOnce &&
          typeof desc.sdp === "string" &&
          desc.sdp.includes("x-google-start-bitrate=")
        ) {
          rejectedOnce = true;
          throw new Error("Simulated strict SDP parser rejection");
        }
      });
      public addIceCandidate = vi.fn(async () => {});
      public getStats = vi.fn(async () => new Map());
      public close = vi.fn();
    }

    vi.stubGlobal("RTCPeerConnection", FakePc);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/remote-desktop/sessions")) {
        return new Response(
          JSON.stringify({
            session_id: "sess-v4",
            device_id: "dev-v4",
            ice_servers: [{ urls: "stun:stun.example.com:3478" }],
            has_turn: false,
            displays: [
              { id: "d1", label: "5K Retina", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
            ],
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/offer")) {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        offerPayloads.push(body);
        return new Response(
          JSON.stringify({
            ok: true,
            answer_sdp: SAMPLE_VIDEO_ANSWER_SDP,
            displays: [
              { id: "d1", label: "5K Retina", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
            ],
            active_display_id: "d1",
            platform: "darwin",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/events")) {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    return { dcMessages, fakeDc, videoReceivers, offerPayloads, codecPreferenceCalls, remoteDescriptionSdps, createOfferOptions };
  }

  it("defaults to HW H.264 compat mode (60fps), injects SDP bitrate hints, applies 20ms playout jitter hint, and switches to sharp VP9/AV1 in-place with zero reconnect flicker", async () => {
    const env = setupV4CodecEnv();
    const stateHistory: string[] = [];

    const client = new RemoteDesktopClient({
      deviceId: "dev-v4",
      quality: "auto",
      callbacks: {
        onStateChange: (s) => stateHistory.push(s),
      },
    });

    await client.connect();
    expect(client.getCodecPreference()).toBe("compat");
    expect(client.getState()).toBe("connected");

    // 1) Initial codec ranking prefers H.264 (GPU hardware 60fps) -> VP9 -> AV1 -> VP8, and 20ms Wi-Fi anti-jitter hint is applied
    expect(env.videoReceivers[0]?.playoutDelayHint).toBe(0.02);
    expect(env.videoReceivers[0]?.jitterBufferTarget).toBe(20);
    // DataChannel backpressure skips stale mouse_move frames when bufferedAmount > 8192
    env.dcMessages.length = 0;
    env.fakeDc.bufferedAmount = 16384;
    client.sendInput({ type: "mouse_move", x: 0.123456, y: 0.654321 });
    expect(env.dcMessages).toHaveLength(0);
    env.fakeDc.bufferedAmount = 0;
    client.sendInput({ type: "mouse_move", x: 0.123456, y: 0.654321 });
    // Flushing via a click immediately emits the coalesced, 4-decimal-rounded mouse_move before mouse_down
    client.sendInput({ type: "mouse_down", x: 0.123456, y: 0.654321, button: "left" });
    expect(env.dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "mouse_move",
      x: 0.1235,
      y: 0.6543,
      displayId: "d1",
      seq: expect.any(Number),
    });
    expect(env.codecPreferenceCalls).toHaveLength(1);
    expect(env.codecPreferenceCalls[0]!.map((c) => c.mimeType)).toEqual([
      "video/H264",
      "video/VP9",
      "video/AV1",
      "video/VP8",
      "video/rtx",
    ]);

    // 2) Outgoing offer carries codec_preference="compat" and enhanced bitrate hints (auto: 600 / 8000 / 22000 kbps)
    expect(env.offerPayloads).toHaveLength(1);
    expect(env.offerPayloads[0]!.codec_preference).toBe("compat");
    const sentOfferSdp = String(env.offerPayloads[0]!.sdp);
    expect(sentOfferSdp).toContain("b=AS:22000");
    expect(sentOfferSdp).toContain("x-google-start-bitrate=8000");
    expect(sentOfferSdp).toContain("x-google-min-bitrate=600");
    expect(sentOfferSdp).toContain("x-google-max-bitrate=22000");

    // 3) Incoming answer SDP applied to pc.setRemoteDescription is also enhanced with bitrate hints
    expect(env.remoteDescriptionSdps).toHaveLength(1);
    expect(env.remoteDescriptionSdps[0]).toContain("b=AS:22000");
    expect(env.remoteDescriptionSdps[0]).toContain("x-google-start-bitrate=8000");

    // 4) setQuality forwards current codecPreference
    env.dcMessages.length = 0;
    client.setQuality("ultra");
    expect(env.dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "set_quality",
      quality: "ultra",
      codecPreference: "compat",
    });

    // 5) setCodecPreference("sharp") updates codec order to VP9 -> AV1 -> H.264 -> VP8, sends set_quality, and triggers fast in-place renegotiation WITHOUT reconnecting state flicker
    env.dcMessages.length = 0;
    stateHistory.length = 0;
    const switched = await client.setCodecPreference("sharp");
    expect(switched).toBe(true);
    expect(client.getCodecPreference()).toBe("sharp");

    expect(env.dcMessages.map((m) => JSON.parse(m))).toContainEqual({
      type: "set_quality",
      quality: "ultra",
      codecPreference: "sharp",
    });

    expect(env.codecPreferenceCalls).toHaveLength(2);
    expect(env.codecPreferenceCalls[1]!.map((c) => c.mimeType)).toEqual([
      "video/VP9",
      "video/AV1",
      "video/H264",
      "video/VP8",
      "video/rtx",
    ]);

    expect(env.createOfferOptions[1]).toEqual({ iceRestart: true });
    expect(env.offerPayloads).toHaveLength(2);
    expect(env.offerPayloads[1]).toMatchObject({
      ice_restart: true,
      codec_preference: "sharp",
      quality: "ultra",
    });
    // Ultra preset bitrate hints (1500 / 8000 / 22000 kbps)
    expect(String(env.offerPayloads[1]!.sdp)).toContain("b=AS:22000");
    expect(String(env.offerPayloads[1]!.sdp)).toContain("x-google-start-bitrate=8000");
    // Zero reconnect flicker: never entered "reconnecting"
    expect(stateHistory).not.toContain("reconnecting");
    expect(client.getState()).toBe("connected");

    await client.disconnect({ notifyServer: true });
  });

  it("falls back safely to H.264 when VP9/AV1 are absent and retries setRemoteDescription with normalized SDP if enhanced SDP is rejected", async () => {
    const env = setupV4CodecEnv({
      codecs: [
        { mimeType: "video/VP8", clockRate: 90000 },
        { mimeType: "video/H264", clockRate: 90000 },
        { mimeType: "video/rtx", clockRate: 90000 },
      ],
      rejectEnhancedRemoteSdpOnce: true,
    });

    const client = new RemoteDesktopClient({ deviceId: "dev-safari" });
    await client.connect();

    // Safari / H.264-only device cleanly selects H.264 first even under "sharp"
    expect(env.codecPreferenceCalls[0]!.map((c) => c.mimeType)).toEqual([
      "video/H264",
      "video/VP8",
      "video/rtx",
    ]);
    // First attempt used enhanced SDP, rejected -> second attempt succeeded with clean normalized SDP
    expect(env.remoteDescriptionSdps).toHaveLength(2);
    expect(env.remoteDescriptionSdps[0]).toContain("x-google-start-bitrate=");
    expect(env.remoteDescriptionSdps[1]).not.toContain("x-google-start-bitrate=");
    expect(client.getState()).toBe("connected");

    await client.disconnect({ notifyServer: true });
  });
});

describe("RemoteDesktopViewer V4 Clarity UI: 2K/4K Labels, Live Metrics, Codec Segmented Toggle & Crisp Rendering", () => {
  let container: HTMLDivElement;
  let root: Root;
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    try {
      window.localStorage.removeItem("memento_rd_codec_pref_v2");
    } catch {
      // Ignore storage cleanup error
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origInnerWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origInnerHeight });
    try {
      window.localStorage.removeItem("memento_rd_codec_pref_v2");
    } catch {
      // Ignore storage cleanup error
    }
    vi.restoreAllMocks();
    __resetMobileOverlayForTest();
  });

  function mockV4DeviceStatus() {
    mockStatusResponse({
      device_id: "mac-v4",
      device_name: "Studio Display Mac (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [
        { id: "d1", label: "Studio Display", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
      ],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
      ice_servers: [],
      has_turn: false,
    });
  }

  it("displays 2K/4K quality labels, live stream resolution & bitrate, crisp video rendering, and codec segmented toggle on Desktop", async () => {
    mockV4DeviceStatus();
    let fake: ReturnType<typeof createFakeClient> | null = null;

    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-v4"
          initialTouchMode={false}
          clientFactory={(opts) => {
            fake = createFakeClient(opts, {
              telemetry: {
                rttMs: 18,
                fps: 60,
                bitrateKbps: 8400,
                codec: "VP9",
                connectionType: "p2p",
                width: 2560,
                height: 1440,
              },
            });
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // Client initialized with default "compat" (HW H.264 60fps) codecPreference
    expect(fake!.options.codecPreference).toBe("compat");

    // Expanded desktop telemetry badge displays live resolution and compact bitrate (8.4M)
    const badge = container.querySelector('[data-testid="rd-telemetry-badge"]');
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toContain("2560×1440");
    expect(badge!.textContent).toContain("VP9");
    expect(badge!.textContent).toContain("8.4M");

    // <video> defaults to auto rendering in contain mode and switches to crisp-edges in 1:1 actual mode
    const video = container.querySelector('[data-testid="rd-video"]') as HTMLVideoElement;
    expect(video.style.imageRendering).toBe("auto");
    const fitBtn = container.querySelector('button[aria-label="自适应"]') as HTMLButtonElement;
    await act(async () => {
      fitBtn.click();
    });
    expect(video.style.imageRendering).toBe("crisp-edges");

    // Open Quality popover -> check 2K/4K labels, live metrics banner, and codec segmented toggle
    const qualityBtn = container.querySelector('button[aria-label="切换清晰度"]') as HTMLButtonElement;
    await act(async () => {
      qualityBtn.click();
    });
    const qualityPopover = container.querySelector('[data-testid="rd-popover-quality"]');
    expect(qualityPopover).toBeTruthy();
    expect(qualityPopover!.textContent).toContain("智能 (最高 3K)");
    expect(qualityPopover!.textContent).toContain("流畅 900p");
    expect(qualityPopover!.textContent).toContain("高清 3K");
    expect(qualityPopover!.textContent).toContain("原画 4K · 60fps");

    const metricsHeader = qualityPopover!.querySelector('[data-testid="rd-live-stream-metrics"]');
    expect(metricsHeader).toBeTruthy();
    expect(metricsHeader!.textContent).toContain("2560×1440 · VP9 · 8.4 Mbps");

    const sharpBtn = qualityPopover!.querySelector('[data-testid="rd-codec-sharp"]') as HTMLButtonElement;
    const compatBtn = qualityPopover!.querySelector('[data-testid="rd-codec-compat"]') as HTMLButtonElement;
    expect(sharpBtn).toBeTruthy();
    expect(compatBtn).toBeTruthy();
    expect(compatBtn.textContent).toContain("极速 60fps (硬件 HEVC/H.264)");
    expect(sharpBtn.textContent).toContain("低码率文字 (VP9/AV1)");
    expect(compatBtn.getAttribute("aria-pressed")).toBe("true");
    expect(sharpBtn.getAttribute("aria-pressed")).toBe("false");

    // Switch to Low-Bitrate Text (VP9/AV1) -> calls setCodecPreference, persists in localStorage, shows toast
    await act(async () => {
      sharpBtn.click();
      await flushMicrotasks();
    });
    expect(fake!.codecChanges).toEqual(["sharp"]);
    expect(window.localStorage.getItem("memento_rd_codec_pref_v2")).toBe("sharp");
    expect(sharpBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("已切换为低码率文字编码 (VP9/AV1)");

    // Switch back to HW H.264 60fps
    await act(async () => {
      compatBtn.click();
      await flushMicrotasks();
    });
    expect(fake!.codecChanges).toEqual(["sharp", "compat"]);
    expect(window.localStorage.getItem("memento_rd_codec_pref_v2")).toBe("compat");
    expect(container.textContent).toContain("已切换为硬件加速 60fps (HEVC/H.264)");
  });

  it("exposes live stream metrics and codec toggle inside Mobile More popover and keeps zero Chinese characters in en-US locale", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
    mockV4DeviceStatus();

    const enContext = {
      locale: "en-US" as const,
      t: createSafeTranslationsProxy({}),
      setLocale: () => {},
    };

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <I18nContext.Provider value={enContext}>
          <RemoteDesktopViewer
            deviceId="mac-v4"
            initialTouchMode={true}
            clientFactory={(opts) => {
              fake = createFakeClient(opts, {
                telemetry: {
                  rttMs: 22,
                  fps: 45,
                  bitrateKbps: 6200,
                  codec: "AV1",
                  connectionType: "p2p",
                  width: 2560,
                  height: 1600,
                },
              });
              return fake.client;
            }}
          />
        </I18nContext.Provider>,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const moreBtn = container.querySelector('[data-testid="rd-more-btn"]') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn.click();
    });

    const morePopover = container.querySelector('[data-testid="rd-popover-more"]');
    expect(morePopover).toBeTruthy();
    expect(morePopover!.textContent).toContain("Auto (up to 3K)");
    expect(morePopover!.textContent).toContain("Smooth 900p");
    expect(morePopover!.textContent).toContain("HD 3K");
    expect(morePopover!.textContent).toContain("Ultra 4K · 60fps");
    expect(morePopover!.textContent).toContain("2560×1600 · AV1 · 6.2 Mbps");
    expect(morePopover!.textContent).toContain("Codec Mode");
    expect(morePopover!.textContent).toContain("Smooth 60fps (HW HEVC/H.264)");
    expect(morePopover!.textContent).toContain("Low-Bitrate Text (VP9/AV1)");

    const sharpBtn = morePopover!.querySelector('[data-testid="rd-codec-sharp"]') as HTMLButtonElement;
    expect(sharpBtn).toBeTruthy();
    await act(async () => {
      sharpBtn.click();
      await flushMicrotasks();
    });
    expect(fake!.codecChanges).toEqual(["sharp"]);
    expect(container.textContent).toContain("Switched to Low-Bitrate Text codec (VP9/AV1)");
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe("RemoteDesktopViewer Mobile Touchscreen Polish (Portrait 1:1 Trackpad, Direct Long-Press Right-Click, Ripple, Anti-Zoom & Scroll)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    try {
      window.localStorage.clear();
    } catch {
      // Ignore storage cleanup error
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    try {
      window.localStorage.clear();
    } catch {
      // Ignore storage cleanup error
    }
    vi.restoreAllMocks();
    __resetMobileOverlayForTest();
  });

  function mockTouchStage(
    video: HTMLVideoElement,
    rect = { left: 0, top: 0, width: 390, height: 844 },
    videoSize = { width: 1920, height: 1080 },
  ) {
    Object.defineProperty(video, "clientWidth", { configurable: true, value: rect.width });
    Object.defineProperty(video, "clientHeight", { configurable: true, value: rect.height });
    Object.defineProperty(video, "videoWidth", { configurable: true, value: videoSize.width });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: videoSize.height });
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue({
      x: rect.left,
      y: rect.top,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => ({}),
    } as DOMRect);
  }

  function dispatchTouch(
    el: HTMLElement,
    type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
    touches: Array<{ clientX: number; clientY: number }>,
  ) {
    const evt = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(evt, "touches", { configurable: true, value: touches });
    Object.defineProperty(evt, "changedTouches", { configurable: true, value: touches });
    el.dispatchEvent(evt);
  }

  async function mountMobileViewer() {
    mockStatusResponse({
      device_id: "mac-touch",
      device_name: "Studio Mac (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [
        { id: "d1", label: "Display 1", width: 1920, height: 1080, x: 0, y: 0, scaleFactor: 2, primary: true },
      ],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
      ice_servers: [],
      has_turn: false,
    });

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-touch"
          initialTouchMode={true}
          clientFactory={(opts) => {
            fake = createFakeClient(opts, {
              telemetry: {
                rttMs: 16,
                fps: 60,
                bitrateKbps: 5400,
                codec: "VP9",
                connectionType: "p2p",
                width: 1920,
                height: 1080,
              },
            });
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLDivElement;
    const video = container.querySelector('[data-testid="rd-video"]') as HTMLVideoElement;
    mockTouchStage(video);
    return { fake: fake!, stage, video };
  }

  it("normalizes portrait trackpad X/Y speed against painted video sub-rect (1:1 physical feel), hides reticle when idle, and releases stuck drag on touchcancel", async () => {
    vi.useFakeTimers();
    const { fake, stage } = await mountMobileViewer();

    // Mobile opens in direct-touch mode by default; click mode toggle to switch to trackpad mode
    const modeBtn = container.querySelector('[data-testid="rd-touch-mode-btn"]') as HTMLButtonElement;
    expect(modeBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      modeBtn.click();
    });
    expect(modeBtn.getAttribute("aria-pressed")).toBe("false");

    // No permanent circular knob/reticle sits on top of the controlled screen when idle
    expect(container.querySelector('[data-testid="rd-virtual-cursor"]')).toBeNull();

    // 390x844 portrait container showing 16:9 video -> painted sub-rect is 390 x 219.375
    // Drag +10px right and +10px down -> visual displacement deltaX * 390 should equal deltaY * 219.375!
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 150, clientY: 400 }]);
      dispatchTouch(stage, "touchmove", [{ clientX: 152, clientY: 402 }]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(container.querySelector('[data-testid="rd-virtual-cursor"]')).toBeNull();

    const move = fake.sentInputs.find((m) => m.type === "mouse_move");
    expect(move).toBeTruthy();
    if (move && move.type === "mouse_move") {
      const dxNorm = move.x - 0.5;
      const dyNorm = move.y - 0.5;
      expect(dxNorm * 390).toBeCloseTo(dyNorm * (390 * (1080 / 1920)), 3);
    }

    // Long-press drag in trackpad mode shows active drag ring and touchcancel MUST emit mouse_up & hide ring
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 180, clientY: 400 }]);
      vi.advanceTimersByTime(400);
    });
    expect(fake.sentInputs.some((m) => m.type === "mouse_down" && m.button === "left")).toBe(true);
    expect(container.querySelector('[data-testid="rd-virtual-cursor"]')).toBeTruthy();

    await act(async () => {
      dispatchTouch(stage, "touchcancel", []);
    });
    expect(fake.sentInputs.some((m) => m.type === "mouse_up" && m.button === "left")).toBe(true);
    expect(container.querySelector('[data-testid="rd-virtual-cursor"]')).toBeNull();
  });

  it("defaults to direct-touch mode on mobile (tap anywhere clicks directly), supports long-press right-click, exact start-point drag, 2-finger midpoint right-click and scroll", async () => {
    vi.useFakeTimers();
    const { fake, stage } = await mountMobileViewer();

    // Defaults directly to direct-touch mode without needing any toggle click!
    const modeBtn = container.querySelector('[data-testid="rd-touch-mode-btn"]') as HTMLButtonElement;
    expect(modeBtn.getAttribute("aria-pressed")).toBe("true");

    // 0) Single direct tap at clientX=97.5 (x=0.25) immediately clicks right where the finger landed
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 97.5, clientY: 422 }]);
      dispatchTouch(stage, "touchend", []);
    });
    const tapDown = fake.sentInputs.find((m) => m.type === "mouse_down" && m.button === "left");
    expect(tapDown).toBeTruthy();
    if (tapDown && tapDown.type === "mouse_down") {
      expect(tapDown.x).toBeCloseTo(0.25, 2);
    }

    // 1) Long-press (420ms) inside painted video (top = (844 - 219.375)/2 = 312.3125, center Y = 422) -> right-click + ripple, no left click on release
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 422 }]);
      vi.advanceTimersByTime(430);
    });
    expect(fake.sentInputs.some((m) => m.type === "mouse_down" && m.button === "right")).toBe(true);
    expect(fake.sentInputs.some((m) => m.type === "mouse_up" && m.button === "right")).toBe(true);
    const ripple = container.querySelector('[data-testid="rd-touch-ripple"]');
    expect(ripple).toBeTruthy();
    expect(ripple!.getAttribute("data-ripple-kind")).toBe("right");

    const countBeforeLift = fake.sentInputs.length;
    await act(async () => {
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.length).toBe(countBeforeLift);

    // 2) Direct drag (>8px) after toggling off default 1-finger scroll emits mouse_down at initial start point (clientX=195 -> x=0.5), NOT at moved point (clientX=273 -> x=0.7)
    const scrollLockToggle = container.querySelector('[data-testid="rd-touch-scroll-lock-btn"]') as HTMLButtonElement;
    expect(scrollLockToggle.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      scrollLockToggle.click();
    });
    expect(scrollLockToggle.getAttribute("aria-pressed")).toBe("false");
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 422 }]);
      dispatchTouch(stage, "touchmove", [{ clientX: 273, clientY: 422 }]);
      dispatchTouch(stage, "touchend", []);
    });
    const down = fake.sentInputs.find((m) => m.type === "mouse_down");
    expect(down).toBeTruthy();
    if (down && down.type === "mouse_down") {
      expect(down.x).toBeCloseTo(0.5, 2);
    }

    // 3) Two-finger tap in direct mode right-clicks at midpoint of the two fingers (midX=97.5 -> x=0.25)
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [
        { clientX: 77.5, clientY: 422 },
        { clientX: 117.5, clientY: 422 },
      ]);
      dispatchTouch(stage, "touchend", []);
    });
    const rDown = fake.sentInputs.find((m) => m.type === "mouse_down" && m.button === "right");
    expect(rDown).toBeTruthy();
    if (rDown && rDown.type === "mouse_down") {
      expect(rDown.x).toBeCloseTo(0.25, 2);
    }
  });

  it("requires spatial proximity for double-tap, blocks browser-synthesized post-touch dblclick, locks iOS gestures, uses 16px inputs, and exposes scroll buttons", async () => {
    const { fake, stage } = await mountMobileViewer();

    // Already in direct-touch mode by default
    const modeBtn = container.querySelector('[data-testid="rd-touch-mode-btn"]') as HTMLButtonElement;
    expect(modeBtn.getAttribute("aria-pressed")).toBe("true");

    // 1) Two rapid taps 120px apart -> two separate left-clicks, ZERO mouse_dblclick
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 100, clientY: 422 }]);
      dispatchTouch(stage, "touchend", []);
      dispatchTouch(stage, "touchstart", [{ clientX: 220, clientY: 422 }]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.filter((m) => m.type === "mouse_dblclick")).toHaveLength(0);
    expect(fake.sentInputs.filter((m) => m.type === "mouse_down" && m.button === "left")).toHaveLength(2);

    // 2) Two rapid taps at same spot (far from step 1) -> ONE mouse_dblclick, and immediate synthetic dblclick is suppressed
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 300, clientY: 422 }]);
      dispatchTouch(stage, "touchend", []);
      dispatchTouch(stage, "touchstart", [{ clientX: 305, clientY: 424 }]);
      dispatchTouch(stage, "touchend", []);
      stage.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 305, clientY: 424 }));
    });
    expect(fake.sentInputs.filter((m) => m.type === "mouse_dblclick")).toHaveLength(1);
    const doubleRipple = container.querySelector('[data-testid="rd-touch-ripple"]');
    expect(doubleRipple?.getAttribute("data-ripple-kind")).toBe("double");

    // 3) iOS Safari gesturestart on stage is prevented so native browser pinch never hijacks 1x-4x canvas zoom
    const gestureEvt = new Event("gesturestart", { bubbles: true, cancelable: true });
    stage.dispatchEvent(gestureEvt);
    expect(gestureEvt.defaultPrevented).toBe(true);

    // 4) IME input stays >= 16px on mobile to prevent iOS Safari/WKWebView focus auto-zoom
    const kbBtn = container.querySelector('[data-testid="rd-touch-keyboard-btn"]') as HTMLButtonElement;
    await act(async () => {
      kbBtn.click();
    });
    const imeInput = container.querySelector('[data-testid="rd-ime-input"]') as HTMLInputElement;
    expect(imeInput.className).toContain("text-[16px]");

    // 5) Touch bar scroll up / scroll down buttons emit mouse_wheel events even while zoomed in
    fake.sentInputs.length = 0;
    const scrollUpBtn = container.querySelector('[data-testid="rd-touch-scroll-up"]') as HTMLButtonElement;
    const scrollDownBtn = container.querySelector('[data-testid="rd-touch-scroll-down"]') as HTMLButtonElement;
    expect(scrollUpBtn).toBeTruthy();
    expect(scrollDownBtn).toBeTruthy();
    await act(async () => {
      scrollUpBtn.click();
      scrollDownBtn.click();
    });
    const wheels = fake.sentInputs.filter((m) => m.type === "mouse_wheel");
    expect(wheels).toHaveLength(2);
    expect(wheels[0]).toMatchObject({ type: "mouse_wheel", deltaY: -240 });
    expect(wheels[1]).toMatchObject({ type: "mouse_wheel", deltaY: 240 });
  });

  it("handles smooth 120Hz two-finger vertical scrolling without accidental pinch-zoom hijack, scrolls while zoomed, and supports 1-finger scroll lock", async () => {
    const { fake, stage } = await mountMobileViewer();

    // 1) Smooth 120Hz two-finger vertical scroll: tiny 3px/frame moves + 24px natural finger spacing drift
    //    MUST lock intent to scroll (emitting positive deltaY to scroll down when swiping up) and NEVER zoom!
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [
        { clientX: 150, clientY: 450 },
        { clientX: 230, clientY: 450 },
      ]);
      for (let step = 1; step <= 12; step++) {
        // Vertical travel = 36px (3px/frame); spacing widens by 24px (> old 18px hijack threshold!)
        dispatchTouch(stage, "touchmove", [
          { clientX: 150 - step, clientY: 450 - step * 3 },
          { clientX: 230 + step, clientY: 450 - step * 3 },
        ]);
      }
      dispatchTouch(stage, "touchend", []);
    });
    const scrollEvents = fake.sentInputs.filter((m) => m.type === "mouse_wheel");
    expect(scrollEvents.length).toBeGreaterThanOrEqual(5);
    const totalDeltaY = scrollEvents.reduce((acc, ev) => acc + (ev.type === "mouse_wheel" ? ev.deltaY : 0), 0);
    expect(totalDeltaY).toBeGreaterThan(40);
    // Zoom button must remain at 1x (zero accidental zoom hijack)
    const zoomBtn = container.querySelector('[data-testid="rd-touch-zoom-btn"]') as HTMLButtonElement;
    expect(zoomBtn.textContent).toContain("1x");

    // 2) While zoomed in (2x), two-finger drag pans the zoomed canvas (no 3-finger needed, zero accidental wheel),
    //    while single-finger swipe still scrolls the remote page!
    await act(async () => {
      zoomBtn.click();
    });
    expect(zoomBtn.textContent).toContain("2x");
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [
        { clientX: 150, clientY: 400 },
        { clientX: 230, clientY: 400 },
      ]);
      dispatchTouch(stage, "touchmove", [
        { clientX: 170, clientY: 425 },
        { clientX: 250, clientY: 425 },
      ]);
      dispatchTouch(stage, "touchmove", [
        { clientX: 190, clientY: 450 },
        { clientX: 270, clientY: 450 },
      ]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.filter((m) => m.type === "mouse_wheel")).toHaveLength(0);
    const zoomWrapper = stage.firstElementChild as HTMLElement;
    expect(zoomWrapper.style.transform).toContain("translate3d(");
    expect(zoomWrapper.style.transform).toContain("scale(2)");
    expect(zoomWrapper.style.transform).not.toContain("translate3d(0px, 0px, 0)");

    // Single-finger vertical swipe while zoomed in (2x) still scrolls the remote page smoothly
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 450 }]);
      dispatchTouch(stage, "touchmove", [{ clientX: 195, clientY: 420 }]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.filter((m) => m.type === "mouse_wheel").length).toBeGreaterThanOrEqual(1);

    // 3) Reset zoom and verify intentional pinch-zoom (spread fingers apart without sliding) zooms without scrolling
    await act(async () => {
      zoomBtn.click();
    });
    expect(zoomBtn.textContent).toContain("1x");
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [
        { clientX: 160, clientY: 420 },
        { clientX: 220, clientY: 420 },
      ]);
      dispatchTouch(stage, "touchmove", [
        { clientX: 100, clientY: 420 },
        { clientX: 280, clientY: 420 },
      ]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.filter((m) => m.type === "mouse_wheel")).toHaveLength(0);
    expect(zoomBtn.textContent).not.toContain("1x");

    // 4) One-handed "单指滑屏" lock is ON by default: single-finger vertical swipe scrolls page, while single tap still clicks
    const scrollLockBtn = container.querySelector('[data-testid="rd-touch-scroll-lock-btn"]') as HTMLButtonElement;
    expect(scrollLockBtn).not.toBeNull();
    expect(scrollLockBtn.getAttribute("aria-pressed")).toBe("true");
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 460 }]);
      dispatchTouch(stage, "touchmove", [{ clientX: 195, clientY: 440 }]);
      dispatchTouch(stage, "touchmove", [{ clientX: 195, clientY: 410 }]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.filter((m) => m.type === "mouse_down")).toHaveLength(0);
    const singleFingerWheels = fake.sentInputs.filter((m) => m.type === "mouse_wheel");
    expect(singleFingerWheels.length).toBeGreaterThanOrEqual(1);
    expect(singleFingerWheels.reduce((acc, ev) => acc + (ev.type === "mouse_wheel" ? ev.deltaY : 0), 0)).toBeGreaterThan(30);

    // Quick single tap while scroll-lock is enabled still sends a left click
    fake.sentInputs.length = 0;
    await act(async () => {
      dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 422 }]);
      dispatchTouch(stage, "touchend", []);
    });
    expect(fake.sentInputs.some((m) => m.type === "mouse_down" && m.button === "left")).toBe(true);
    expect(fake.sentInputs.some((m) => m.type === "mouse_up" && m.button === "left")).toBe(true);

    // 5) Momentum inertia scrolling: a fast flick continues emitting decaying wheel ticks via rAF and brakes on next touchstart
    const rafQueue: Array<(ts: number) => void> = [];
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let nextRafId = 1;
    const cancelledIds = new Set<number>();
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push((ts) => {
        if (!cancelledIds.has(id)) cb(ts);
      });
      return id;
    });
    window.cancelAnimationFrame = vi.fn((id: number) => {
      cancelledIds.add(id);
    });
    try {
      fake.sentInputs.length = 0;
      await act(async () => {
        dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 480 }]);
        dispatchTouch(stage, "touchmove", [{ clientX: 195, clientY: 440 }]);
        dispatchTouch(stage, "touchmove", [{ clientX: 195, clientY: 380 }]);
        dispatchTouch(stage, "touchend", []);
      });
      const countAtRelease = fake.sentInputs.filter((m) => m.type === "mouse_wheel").length;
      expect(rafQueue.length).toBeGreaterThanOrEqual(1);

      // Step 2 animation frames -> inertia emits additional decaying scroll events
      const nowBase = performance.now();
      await act(async () => {
        rafQueue.shift()?.(nowBase + 16);
        rafQueue.shift()?.(nowBase + 32);
      });
      const countAfterGlide = fake.sentInputs.filter((m) => m.type === "mouse_wheel").length;
      expect(countAfterGlide).toBeGreaterThan(countAtRelease);

      // Touching screen again immediately brakes active inertia via cancelAnimationFrame
      await act(async () => {
        dispatchTouch(stage, "touchstart", [{ clientX: 195, clientY: 420 }]);
      });
      expect(window.cancelAnimationFrame).toHaveBeenCalled();

      // 6) Mobile overlay disables heavy backdrop-filter blur over 60fps video
      const toolbar = container.querySelector('[data-testid="rd-toolbar-expanded"]') as HTMLElement | null;
      expect(toolbar).not.toBeNull();
      expect(toolbar?.style.backdropFilter || "").toBe("");
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
    }
  });
});

describe("RemoteDesktopViewer V5 HyperStream Dual-Engine Canvas/Video Switching & Hardware Encoder Telemetry", () => {
  let container: HTMLDivElement;
  let root: Root;
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origInnerWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: origInnerHeight });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetMobileOverlayForTest();
  });

  function mockV5DeviceStatus() {
    mockStatusResponse({
      device_id: "mac-v5",
      device_name: "Mac Studio M4 (Darwin)",
      online: true,
      supported: true,
      platform: "darwin",
      displays: [
        { id: "d1", label: "Pro Display", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
      ],
      permissions: { screenRecording: "granted", accessibility: true, inputSupported: true },
      ice_servers: [],
      has_turn: false,
    });
  }

  it("switches seamlessly between <canvas> (native GPU WebCodecs) and <video> (WebRTC), maps canvas coordinates accurately, emits 500ms acks, and falls back on decoder error", async () => {
    vi.useFakeTimers();
    mockV5DeviceStatus();

    let decoderErrorCb: ((err: DOMException) => void) | null = null;
    let decoderOutputCb: ((frame: VideoFrame) => void) | null = null;
    const drawImageSpy = vi.fn();

    class FakeChunk {
      constructor(public init: EncodedVideoChunkInit) {}
    }
    class FakeDecoder {
      public state: CodecState = "unconfigured";
      public decodeQueueSize = 0;
      public configure = vi.fn(() => {
        this.state = "configured";
      });
      public decode = vi.fn();
      public close = vi.fn(() => {
        this.state = "closed";
      });
      constructor(init: VideoDecoderInit) {
        decoderOutputCb = init.output;
        decoderErrorCb = init.error;
      }
    }

    vi.stubGlobal("EncodedVideoChunk", FakeChunk);
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(performance.now());
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          deviceId="mac-v5"
          initialTouchMode={false}
          clientFactory={(opts) => {
            fake = createFakeClient(opts, {
              telemetry: {
                rttMs: 12,
                fps: 60,
                bitrateKbps: 6500,
                codec: "H.264",
                connectionType: "p2p",
                width: 2560,
                height: 1440,
                pipeline: "webrtc",
                encoder: "libx264",
              },
            });
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const video = container.querySelector('[data-testid="rd-video"]') as HTMLVideoElement;
    const canvas = container.querySelector('[data-testid="rd-native-canvas"]') as HTMLCanvasElement;
    expect(video).toBeTruthy();
    expect(canvas).toBeTruthy();

    // Initially in WebRTC mode -> <video> visible, <canvas> hidden
    expect(video.style.display).toBe("block");
    expect(canvas.style.display).toBe("none");

    // Mock 2D context & bounding rect on native canvas
    vi.spyOn(canvas, "getContext").mockReturnValue({
      drawImage: drawImageSpy,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 1280,
      height: 720,
      right: 1280,
      bottom: 720,
      toJSON: () => ({}),
    } as DOMRect);

    // Activate native GPU pipeline -> <canvas> visible, <video> hidden, GPU硬编 badge displayed
    await act(async () => {
      fake!.options.callbacks?.onNativeVideoState?.({
        active: true,
        codec: "h264",
        encoder: "VideoToolbox",
        width: 2560,
        height: 1440,
        fps: 60,
      });
    });

    expect(canvas.style.display).toBe("block");
    expect(video.style.display).toBe("none");
    const engineBadge = container.querySelector('[data-testid="rd-engine-badge"]');
    expect(engineBadge?.textContent).toContain("GPU硬编 · VideoToolbox H.264");

    // Feed an Annex-B H.264 IDR frame & emit decoded VideoFrame onto canvas
    const idrBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x4d, 0x00, 0x32,
      0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80,
      0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00,
    ]);
    const closeSpy = vi.fn();
    await act(async () => {
      fake!.options.callbacks?.onNativeVideoFrame?.({
        codec: "h264",
        isKeyFrame: true,
        isAnnexB: true,
        width: 2560,
        height: 1440,
        frameId: 7,
        timestampUs: 100_000,
        data: idrBytes,
      });
      decoderOutputCb?.({
        displayWidth: 2560,
        displayHeight: 1440,
        codedWidth: 2560,
        codedHeight: 1440,
        timestamp: 100_000,
        close: closeSpy,
      } as unknown as VideoFrame);
    });
    expect(drawImageSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(2560);
    expect(canvas.height).toBe(1440);

    // Pointer click on stage maps through active <canvas> with 0px error (clientX=320 / 1280 = 0.25, clientY=360 / 720 = 0.5)
    const stage = container.querySelector('[data-testid="rd-video-stage"]') as HTMLDivElement;
    fake!.sentInputs.length = 0;
    await act(async () => {
      const evt = new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        clientX: 320,
        clientY: 360,
        button: 0,
        pointerType: "mouse",
      });
      stage.dispatchEvent(evt);
    });
    expect(fake!.sentInputs).toContainEqual({
      type: "mouse_down",
      x: 0.25,
      y: 0.5,
      button: "left",
      displayId: "d1",
    });

    // Advance 500ms -> periodic native_video_ack and reportNativeRenderStats fire
    await act(async () => {
      vi.advanceTimersByTime(520);
    });
    expect(fake!.nativeAcks).toHaveLength(1);
    expect(fake!.nativeAcks[0]).toMatchObject({ frameId: 7, renderFps: 1 });
    expect(fake!.nativeRenderStats).toEqual([{ fps: 1, width: 2560, height: 1440 }]);

    // 1st transient WebCodecs decoder error self-heals (requests fresh IDR, stays on native <canvas>)
    await act(async () => {
      decoderErrorCb?.(new DOMException("GPU context lost", "AbortError"));
    });
    expect(fake!.nativeFallbacks).toHaveLength(0);
    expect(canvas.style.display).toBe("block");

    // Repeated WebCodecs decoder errors (>3 within 15s) escalate cleanly to WebRTC <video> fallback
    await act(async () => {
      decoderErrorCb?.(new DOMException("GPU context lost", "AbortError"));
      decoderErrorCb?.(new DOMException("GPU context lost", "AbortError"));
      decoderErrorCb?.(new DOMException("GPU context lost", "AbortError"));
    });
    expect(fake!.nativeFallbacks).toHaveLength(1);
    expect(fake!.nativeFallbacks[0]).toContain("GPU context lost");
    expect(video.style.display).toBe("block");
    expect(canvas.style.display).toBe("none");
  });

  it("renders HW GPU badge in en-US with zero CJK, WebRTC CPU/bandwidth limitation hints, and compact mobile GPU chip", async () => {
    mockV5DeviceStatus();
    const enContext = {
      locale: "en-US" as const,
      t: createSafeTranslationsProxy({}),
      setLocale: () => {},
    };

    let fake: ReturnType<typeof createFakeClient> | null = null;
    await act(async () => {
      root.render(
        <I18nContext.Provider value={enContext}>
          <RemoteDesktopViewer
            deviceId="mac-v5"
            initialTouchMode={false}
            clientFactory={(opts) => {
              fake = createFakeClient(opts, {
                telemetry: {
                  rttMs: 14,
                  fps: 60,
                  bitrateKbps: 7200,
                  codec: "H.264",
                  connectionType: "p2p",
                  width: 2560,
                  height: 1440,
                  pipeline: "native",
                  encoder: "VideoToolbox",
                },
              });
              return fake.client;
            }}
          />
        </I18nContext.Provider>,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const enBadge = container.querySelector('[data-testid="rd-telemetry-badge"]');
    expect(enBadge?.textContent).toContain("HW GPU · VideoToolbox H.264");
    expect(enBadge?.textContent).toContain("P2P Direct");
    expect(enBadge?.textContent).toContain("7.2Mbps");
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    // Switch to WebRTC with CPU limitation in zh-CN
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          key="zh-limit"
          deviceId="mac-v5"
          initialTouchMode={false}
          clientFactory={(opts) => {
            fake = createFakeClient(opts, {
              telemetry: {
                rttMs: 42,
                fps: 28,
                bitrateKbps: 2400,
                codec: "VP9",
                connectionType: "turn",
                width: 1920,
                height: 1080,
                pipeline: "webrtc",
                encoder: "libvpx",
                qualityLimitationReason: "cpu",
              },
            });
            return fake.client;
          }}
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="rd-engine-badge"]')?.textContent).toContain("WebRTC · libvpx VP9");
    expect(container.querySelector('[data-testid="rd-limitation-badge"]')?.textContent).toContain("CPU受限");

    // Compact mobile width (390px) with native GPU -> shows compact GPU硬编 badge cleanly
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 844 });
    await act(async () => {
      root.render(
        <RemoteDesktopViewer
          key="mobile-gpu"
          deviceId="mac-v5"
          initialTouchMode={true}
          clientFactory={(opts) =>
            createFakeClient(opts, {
              telemetry: {
                rttMs: 18,
                fps: 60,
                bitrateKbps: 5200,
                codec: "H.264",
                connectionType: "p2p",
                width: 1920,
                height: 1080,
                pipeline: "native",
                encoder: "h264_nvenc",
              },
            }).client
          }
        />,
      );
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="rd-toolbar-expanded"][data-compact-mobile="1"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="rd-engine-badge"]')?.textContent).toContain("GPU硬编");
  });
});
