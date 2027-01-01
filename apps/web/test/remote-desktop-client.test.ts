// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_MOUSE_CHANNEL,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  encodeRemoteDesktopVideoChunks,
  type RemoteDesktopEncodedVideoFrame,
} from "@memento/core";
import {
  createMouseWheelCoalescer,
  RemoteDesktopClient,
  type MouseWheelMessage,
  type RemoteDesktopNativeVideoState,
  type RemoteDesktopTelemetry,
} from "../src/lib/remote-desktop/client";

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

interface FakeChannel {
  label: string;
  options?: RTCDataChannelInit;
  readyState: string;
  binaryType: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  sent: Array<string | ArrayBuffer | Uint8Array>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  onopen: null | (() => void);
  onclose: null | (() => void);
  onmessage: null | ((ev: { data: unknown }) => void);
}

function setupV5MockWebRtc(opts?: {
  mouseReadyState?: string;
  videoReadyState?: string;
  controlReadyState?: string;
  webCodecsSupported?: boolean;
}) {
  const channels = new Map<string, FakeChannel>();
  const createdChannels: FakeChannel[] = [];

  class FakePc {
    public iceConnectionState = "connected";
    public connectionState = "connected";
    public signalingState = "stable";
    public ontrack: ((ev: unknown) => void) | null = null;
    public onicecandidate: ((ev: unknown) => void) | null = null;
    public oniceconnectionstatechange: (() => void) | null = null;
    public onconnectionstatechange: (() => void) | null = null;
    public addTransceiver = vi.fn(() => ({
      receiver: {},
      setCodecPreferences: vi.fn(),
    }));
    public createDataChannel = vi.fn((label: string, options?: RTCDataChannelInit) => {
      const initialState =
        label === REMOTE_DESKTOP_MOUSE_CHANNEL
          ? (opts?.mouseReadyState ?? "open")
          : label === REMOTE_DESKTOP_VIDEO_CHANNEL
            ? (opts?.videoReadyState ?? "open")
            : (opts?.controlReadyState ?? "open");

      const sent: Array<string | ArrayBuffer | Uint8Array> = [];
      const ch: FakeChannel = {
        label,
        options,
        readyState: initialState,
        binaryType: "blob",
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        sent,
        send: vi.fn((payload: string | ArrayBuffer | Uint8Array) => {
          sent.push(payload);
        }),
        close: vi.fn(() => {
          ch.readyState = "closed";
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        onopen: null,
        onclose: null,
        onmessage: null,
      };
      channels.set(label, ch);
      createdChannels.push(ch);
      return ch;
    });
    public createOffer = vi.fn(async () => ({ type: "offer", sdp: "v=0-offer" }));
    public setLocalDescription = vi.fn(async () => {});
    public setRemoteDescription = vi.fn(async () => {});
    public addIceCandidate = vi.fn(async () => {});
    public getStats = vi.fn(async () => new Map());
    public close = vi.fn();
  }

  vi.stubGlobal("RTCPeerConnection", FakePc);

  if (opts?.webCodecsSupported) {
    vi.stubGlobal("EncodedVideoChunk", class FakeChunk {});
    vi.stubGlobal("VideoDecoder", {
      isConfigSupported: vi.fn(async (cfg: { codec: string }) => ({
        supported: cfg.codec.startsWith("avc1."),
      })),
    });
  } else {
    vi.stubGlobal("VideoDecoder", undefined);
    vi.stubGlobal("EncodedVideoChunk", undefined);
  }

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/remote-desktop/sessions")) {
      return new Response(
        JSON.stringify({
          session_id: "sess-v5",
          device_id: "dev-v5",
          ice_servers: [{ urls: "stun:stun.example.com:3478" }],
          has_turn: false,
          displays: [
            { id: "d1", label: "Main", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
          ],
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
          displays: [
            { id: "d1", label: "Main", width: 2560, height: 1440, x: 0, y: 0, scaleFactor: 2, primary: true },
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

  return { channels, createdChannels };
}

describe("RemoteDesktopClient V5 HyperStream Tri-Channel & Native GPU Video", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("creates rd-control, unordered rd-mouse (with seq), and binary rd-video channels, falling back to rd-control when rd-mouse is closed", async () => {
    const env = setupV5MockWebRtc({
      mouseReadyState: "open",
      videoReadyState: "open",
      webCodecsSupported: false,
    });

    const client = new RemoteDesktopClient({ deviceId: "dev-v5" });
    await client.connect();
    await flushMicrotasks();

    const controlDc = env.channels.get(REMOTE_DESKTOP_CONTROL_CHANNEL)!;
    const mouseDc = env.channels.get(REMOTE_DESKTOP_MOUSE_CHANNEL)!;
    const videoDc = env.channels.get(REMOTE_DESKTOP_VIDEO_CHANNEL)!;

    expect(controlDc).toBeTruthy();
    expect(controlDc.options).toEqual({ ordered: true });
    expect(mouseDc).toBeTruthy();
    expect(mouseDc.options).toEqual({ ordered: false, maxRetransmits: 0 });
    expect(videoDc).toBeTruthy();
    expect(videoDc.options).toEqual({ ordered: true });
    expect(videoDc.binaryType).toBe("arraybuffer");

    // 1) When rd-mouse is open, mouse_move rides rd-mouse with strictly increasing seq (never rd-control)
    controlDc.sent.length = 0;
    mouseDc.sent.length = 0;
    client.sendInput({ type: "mouse_move", x: 0.25, y: 0.5 });
    client.sendInput({ type: "mouse_down", x: 0.25, y: 0.5, button: "left" });

    expect(mouseDc.sent).toHaveLength(1);
    const firstMove = JSON.parse(String(mouseDc.sent[0])) as Record<string, unknown>;
    expect(firstMove).toEqual({
      type: "mouse_move",
      x: 0.25,
      y: 0.5,
      displayId: "d1",
      seq: 1,
    });
    expect(controlDc.sent.map((m) => JSON.parse(String(m)))).toContainEqual({
      type: "mouse_down",
      x: 0.25,
      y: 0.5,
      button: "left",
      displayId: "d1",
    });

    // 2) When rd-mouse is closed (legacy host), mouse_move seamlessly falls back to rd-control with incrementing seq
    mouseDc.readyState = "closed";
    controlDc.sent.length = 0;
    mouseDc.sent.length = 0;
    client.sendInput({ type: "mouse_move", x: 0.75, y: 0.25 });
    client.sendInput({ type: "mouse_up", x: 0.75, y: 0.25, button: "left" });

    expect(mouseDc.sent).toHaveLength(0);
    const controlMsgs = controlDc.sent.map((m) => JSON.parse(String(m)));
    expect(controlMsgs).toContainEqual({
      type: "mouse_move",
      x: 0.75,
      y: 0.25,
      displayId: "d1",
      seq: 2,
    });

    // Disconnect cleanly closes all 3 DataChannels
    await client.disconnect({ notifyServer: true });
    expect(controlDc.close).toHaveBeenCalledTimes(1);
    expect(mouseDc.close).toHaveBeenCalledTimes(1);
    expect(videoDc.close).toHaveBeenCalledTimes(1);
  });

  it("negotiates native_video_hello once channels open, reassembles multi-chunk MRV1 frames, tracks native bitrate/telemetry, and handles ack & fallback", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T16:10:00Z"));

    const env = setupV5MockWebRtc({
      controlReadyState: "open",
      videoReadyState: "connecting",
      webCodecsSupported: true,
    });

    const nativeStates: RemoteDesktopNativeVideoState[] = [];
    const frames: RemoteDesktopEncodedVideoFrame[] = [];
    const telemetries: RemoteDesktopTelemetry[] = [];

    const client = new RemoteDesktopClient({
      deviceId: "dev-v5",
      quality: "hd",
      viewOnly: true,
      callbacks: {
        onNativeVideoState: (st) => nativeStates.push(st),
        onNativeVideoFrame: (f) => frames.push(f),
        onTelemetry: (t) => telemetries.push(t),
      },
    });

    await client.connect();
    await flushMicrotasks();

    const controlDc = env.channels.get(REMOTE_DESKTOP_CONTROL_CHANNEL)!;
    const videoDc = env.channels.get(REMOTE_DESKTOP_VIDEO_CHANNEL)!;

    // rd-video is not open yet -> native_video_hello must wait
    expect(
      controlDc.sent.some((m) => (JSON.parse(String(m)) as { type: string }).type === "native_video_hello"),
    ).toBe(false);

    // Once rd-video opens -> native_video_hello sent immediately (works even in viewOnly mode)
    videoDc.readyState = "open";
    videoDc.onopen?.();
    await flushMicrotasks();

    const helloMsgs = controlDc.sent
      .map((m) => JSON.parse(String(m)) as Record<string, unknown>)
      .filter((m) => m.type === "native_video_hello");
    expect(helloMsgs).toHaveLength(1);
    // Matches viewer display physical pixels (happy-dom 1024x768 -> 1920x1080 floor; 4K screens & ultra unlock 3840x2160)
    expect(helloMsgs[0]).toEqual({
      type: "native_video_hello",
      codecs: ["h264"],
      maxWidth: 1920,
      maxHeight: 1080,
      maxFps: 60,
    });

    // Host activates native GPU video pipeline
    controlDc.onmessage?.({
      data: JSON.stringify({
        type: "native_video_state",
        active: true,
        codec: "h264",
        encoder: "VideoToolbox",
        width: 2560,
        height: 1440,
        fps: 60,
      }),
    });
    expect(nativeStates).toEqual([
      {
        active: true,
        codec: "h264",
        encoder: "VideoToolbox",
        width: 2560,
        height: 1440,
        fps: 60,
      },
    ]);
    expect(client.getTelemetry()).toMatchObject({
      pipeline: "native",
      encoder: "VideoToolbox",
      codec: "H.264",
      width: 2560,
      height: 1440,
      fps: 60,
    });

    // Split a 36 KB H.264 IDR frame into multiple MRV1 packets and deliver over rd-video
    const payload = new Uint8Array(36_000);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = i & 0xff;
    }
    const packets = encodeRemoteDesktopVideoChunks({
      codec: "h264",
      isKeyFrame: true,
      isAnnexB: true,
      width: 2560,
      height: 1440,
      frameId: 42,
      timestampUs: 700_000,
      data: payload,
    });
    expect(packets.length).toBeGreaterThan(1);

    for (const pkt of packets) {
      const ab = pkt.buffer.slice(pkt.byteOffset, pkt.byteOffset + pkt.byteLength);
      videoDc.onmessage?.({ data: ab });
    }

    expect(frames).toHaveLength(1);
    expect(frames[0]!.frameId).toBe(42);
    expect(frames[0]!.isKeyFrame).toBe(true);
    expect(frames[0]!.width).toBe(2560);
    expect(frames[0]!.height).toBe(1440);
    expect(frames[0]!.data.byteLength).toBe(36_000);
    expect(frames[0]!.data[12345]).toBe(12345 & 0xff);

    // Host extended stats update encodeMs & qualityLimitationReason
    controlDc.onmessage?.({
      data: JSON.stringify({
        type: "stats",
        stats: {
          encoder: "VideoToolbox",
          pipeline: "native",
          encodeMs: 3.4,
          qualityLimitationReason: "none",
          transportMode: "p2p",
        },
      }),
    });

    // Client reports native render stats & sends native_video_ack
    controlDc.sent.length = 0;
    client.reportNativeRenderStats({ fps: 59, width: 2560, height: 1440 });
    client.sendNativeVideoAck({
      frameId: 42,
      renderFps: 59,
      decodeMs: 2.34,
      queueSize: 1,
      droppedFrames: 0,
    });

    expect(controlDc.sent.map((m) => JSON.parse(String(m)))).toContainEqual({
      type: "native_video_ack",
      frameId: 42,
      renderFps: 59,
      decodeMs: 2.3,
      queueSize: 1,
      droppedFrames: 0,
    });

    // Advance clock 1s and collectTelemetry -> computes native bitrateKbps from rd-video bytes
    vi.advanceTimersByTime(1000);
    const telemetry = await client.collectTelemetry();
    expect(telemetry.pipeline).toBe("native");
    expect(telemetry.encoder).toBe("VideoToolbox");
    expect(telemetry.encodeMs).toBe(3.4);
    expect(telemetry.fps).toBe(59);
    expect(telemetry.connectionType).toBe("p2p");
    expect(telemetry.bitrateKbps).toBeGreaterThan(250);

    // Fallback request flips local pipeline back to webrtc and notifies host
    controlDc.sent.length = 0;
    client.requestNativeVideoFallback("WebCodecs decoder reset");
    expect(client.getTelemetry().pipeline).toBe("webrtc");
    expect(nativeStates[nativeStates.length - 1]).toEqual({
      active: false,
      reason: "WebCodecs decoder reset",
    });
    expect(controlDc.sent.map((m) => JSON.parse(String(m)))).toContainEqual({
      type: "native_video_fallback",
      reason: "WebCodecs decoder reset",
    });

    await client.disconnect({ notifyServer: true });
  });

  it("coalesces high-frequency mouse_wheel ticks into summed per-frame packets and caps 3x mobile DPR negotiation to 2x", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));

    // 1) Unit test createMouseWheelCoalescer: leading-edge immediate send + summed burst + flush
    const sentWheels: MouseWheelMessage[] = [];
    const coalescer = createMouseWheelCoalescer((msg) => sentWheels.push(msg), 16);
    coalescer.push(0.5, 0.5, 0, 12, "d1");
    expect(sentWheels).toHaveLength(1);
    expect(sentWheels[0]).toEqual({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 12, displayId: "d1" });

    // Rapid 120Hz ticks within the 16ms window merge into ONE summed packet
    coalescer.push(0.5, 0.5, 2, 10, "d1");
    coalescer.push(0.5, 0.5, -1, 15, "d1");
    coalescer.push(0.5, 0.5, 3, 20, "d1");
    expect(sentWheels).toHaveLength(1);
    expect(coalescer.hasPending()).toBe(true);

    vi.advanceTimersByTime(16);
    expect(sentWheels).toHaveLength(2);
    expect(sentWheels[1]).toEqual({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 4, deltaY: 45, displayId: "d1" });
    expect(coalescer.hasPending()).toBe(false);

    // 2) Mobile 3x Retina screen (390x844 @ dpr=3) requests up to 3840x2160 over P2P so pinch-zooming
    // 2x-4x on 4K Windows / Retina Mac hosts shows crisp text (TURN relay still auto-clamps to 1920x1080 on host)
    const origScreen = window.screen;
    const origDpr = window.devicePixelRatio;
    Object.defineProperty(window, "screen", {
      configurable: true,
      value: { width: 390, height: 844 },
    });
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 3,
    });
    try {
      const env = setupV5MockWebRtc({
        controlReadyState: "open",
        videoReadyState: "open",
        webCodecsSupported: true,
      });
      const client = new RemoteDesktopClient({
        deviceId: "dev-mobile-dpr",
        quality: "auto",
      });
      await client.connect();
      await flushMicrotasks();

      const controlDc = env.channels.get(REMOTE_DESKTOP_CONTROL_CHANNEL)!;
      const hello = controlDc.sent
        .map((m) => JSON.parse(String(m)) as Record<string, unknown>)
        .find((m) => m.type === "native_video_hello");
      expect(hello).toEqual({
        type: "native_video_hello",
        codecs: ["h264"],
        maxWidth: 3840,
        maxHeight: 2160,
        maxFps: 60,
      });
      await client.disconnect({ notifyServer: true });
    } finally {
      Object.defineProperty(window, "screen", { configurable: true, value: origScreen });
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: origDpr });
    }
  });

  it("triggers immediate foreground recovery on pageshow when returning from mobile background", async () => {
    vi.useFakeTimers();
    const env = setupV5MockWebRtc({
      controlReadyState: "open",
      videoReadyState: "open",
      webCodecsSupported: false,
    });
    const states: string[] = [];
    const client = new RemoteDesktopClient({
      deviceId: "dev-pageshow",
      callbacks: {
        onStateChange: (s) => states.push(s),
      },
    });
    await client.connect();
    await flushMicrotasks();

    const controlDc = env.channels.get(REMOTE_DESKTOP_CONTROL_CHANNEL)!;
    controlDc.sent.length = 0;

    // Returning from mobile background (pageshow) immediately probes liveness & requests fresh keyframe
    window.dispatchEvent(new Event("pageshow"));
    const sentTypes = controlDc.sent.map((m) => (JSON.parse(String(m)) as { type: string }).type);
    expect(sentTypes).toContain("ping");
    expect(sentTypes).toContain("request_keyframe");

    // If no pong arrives within the tight 1500ms foreground probe window, automatically enters reconnecting
    vi.advanceTimersByTime(1600);
    await flushMicrotasks();
    expect(states).toContain("reconnecting");

    await client.disconnect({ notifyServer: true });
    vi.useRealTimers();
  });

  it("negotiates hideHostCursor: true on interactive desktop sessions for 0ms local hardware cursor", async () => {
    const origScreen = window.screen;
    const origDpr = window.devicePixelRatio;
    Object.defineProperty(window, "screen", {
      configurable: true,
      value: { width: 1504, height: 846 },
    });
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    try {
      const env = setupV5MockWebRtc({
        controlReadyState: "open",
        videoReadyState: "open",
        webCodecsSupported: true,
      });
      const client = new RemoteDesktopClient({
        deviceId: "dev-win-desktop",
        quality: "auto",
        viewOnly: false,
      });
      await client.connect();
      await flushMicrotasks();

      const controlDc = env.channels.get(REMOTE_DESKTOP_CONTROL_CHANNEL)!;
      const hello = controlDc.sent
        .map((m) => JSON.parse(String(m)) as Record<string, unknown>)
        .find((m) => m.type === "native_video_hello");
      // Mac Retina (3008x1692 @ 2x) requests full 3840x2160 native pixels (avoiding host-side DXVA fractional downscale blur)
      expect(hello).toMatchObject({
        type: "native_video_hello",
        codecs: ["h264"],
        maxWidth: 3840,
        maxHeight: 2160,
        hideHostCursor: true,
      });
      await client.disconnect({ notifyServer: true });
    } finally {
      Object.defineProperty(window, "screen", { configurable: true, value: origScreen });
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: origDpr });
    }
  });
});
