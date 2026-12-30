// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopDeviceStatus, RemoteDesktopDisplayInfo, RemoteDesktopInputMessage } from "@memento/core";
import {
  RemoteDesktopClient,
  createMouseMoveCoalescer,
  mapPointerToVideoNormalized,
  type MouseMoveMessage,
  type RemoteDesktopClientOptions,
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
import { __resetMobileOverlayForTest } from "../src/lib/mobile-overlay";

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
    };
  },
) {
  const sentInputs: RemoteDesktopInputMessage[] = [];
  const shortcuts: string[][] = [];
  const texts: string[] = [];
  const switchedDisplays: string[] = [];
  const qualityChanges: string[] = [];
  let wakeCount = 0;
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
        width: 1920,
        height: 1080,
        dataChannelOpen: true,
      });
    }),
    disconnect: vi.fn(async () => {
      disconnectCount += 1;
      opts.callbacks?.onStateChange?.("disconnected");
    }),
    sendInput: vi.fn((msg: RemoteDesktopInputMessage) => {
      sentInputs.push(msg);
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
    setAudio: vi.fn(() => true),
    setViewOnly: vi.fn(),
    syncClipboardToHost: vi.fn(async () => true),
    pullClipboardFromHost: vi.fn(() => true),
    wakeDisplay: vi.fn(() => {
      wakeCount += 1;
      return true;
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
  };

  return {
    client,
    sentInputs,
    shortcuts,
    texts,
    switchedDisplays,
    qualityChanges,
    getWakeCount: () => wakeCount,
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
      b.textContent?.includes("原画 60fps"),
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

    // Open IME keyboard input, type Chinese text, send -> sendText("你好世界")
    const kbBtn = container.querySelector('[data-testid="rd-touch-keyboard-btn"]') as HTMLButtonElement;
    await act(async () => {
      kbBtn.click();
    });
    const imeInput = container.querySelector('[data-testid="rd-ime-input"]') as HTMLInputElement;
    expect(imeInput).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(imeInput, "你好世界");
      imeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = container.querySelector('[data-testid="rd-ime-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });

    expect(fake!.texts).toEqual(["你好世界"]);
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
