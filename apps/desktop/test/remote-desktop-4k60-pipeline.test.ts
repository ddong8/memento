import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  DesktopCapturerSource,
  Display,
  IpcMainEvent,
} from "electron";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteDesktopVideoFrameAssembler } from "@memento/core";

vi.mock("electron", () => ({
  app: { getVersion: () => "1.0.289", isPackaged: false },
  BrowserWindow: vi.fn(),
  MessageChannelMain: undefined,
  ClipboardItem: vi.fn(),
  clipboard: {
    readText: vi.fn(() => ""),
    writeText: vi.fn(),
    readImage: vi.fn(() => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
      getSize: () => ({ width: 0, height: 0 }),
      resize: function () {
        return this;
      },
    })),
    writeImage: vi.fn(),
  },
  nativeImage: {
    createFromBuffer: vi.fn((buf: Buffer) => ({
      isEmpty: () => buf.length === 0,
      toPNG: () => buf,
      toJPEG: () => buf,
      getSize: () => ({ width: 100, height: 100 }),
      resize: function () {
        return this;
      },
    })),
  },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  ipcMain: new EventEmitter(),
  nativeTheme: { shouldUseDarkColors: false },
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
  screen: Object.assign(new EventEmitter(), {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => undefined),
  }),
  shell: { openExternal: vi.fn() },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => "granted"),
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
}));

import {
  REMOTE_HOST_IPC_CHANNELS,
  RemoteDesktopHostManager,
  type NativeCaptureControllerLike,
  type RemoteDesktopDaemonBridge,
  type RemoteDesktopInputInjectorLike,
} from "../src/remote-desktop/host-manager";
import type { NativeCaptureFrame, NativeCaptureStartOptions } from "../src/remote-desktop/native-capture";

const desktopRoot = join(__dirname, "..");

interface FakeWebContents {
  id: number;
  sent: Array<{ channel: string; payload: unknown }>;
  send: ReturnType<typeof vi.fn>;
}

class FakeBrowserWindow extends EventEmitter {
  static seq = 1;
  readonly webContents: FakeWebContents;
  destroyed = false;

  constructor(_options: BrowserWindowConstructorOptions) {
    super();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    this.webContents = {
      id: FakeBrowserWindow.seq++,
      sent,
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
    };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  async loadFile(): Promise<void> {
    return undefined;
  }

  show(): void {}
  showInactive(): void {}
  setAlwaysOnTop(): void {}
  setVisibleOnAllWorkspaces = vi.fn();
  setContentProtection = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  moveTop = vi.fn();
  setBounds(): void {}

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
  }
}

class FakeIpcMain extends EventEmitter {
  emitFrom(channel: string, sender: unknown, ...args: unknown[]): void {
    const fakeEvent = { sender } as unknown as IpcMainEvent;
    this.emit(channel, fakeEvent, ...args);
  }
}

interface HostHtmlHarness {
  sendCommand: (cmd: Record<string, unknown>) => void;
  sendFrame: (frame: Record<string, unknown>) => void;
  videoChannel: {
    label: string;
    readyState: string;
    binaryType: string;
    bufferedAmount: number;
    bufferedAmountLowThreshold: number;
    onbufferedamountlow: (() => void) | null;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  sentVideoPacketCopies: Uint8Array[];
  sentVideoPacketRawArgs: Uint8Array[];
  feedbackEvents: Array<{ sessionId: string; feedback: Record<string, unknown> }>;
  intervals: Array<{ id: number; fn: () => Promise<void> | void; ms: number; cleared: boolean }>;
  clearIntervalMock: ReturnType<typeof vi.fn>;
  setCandidateType: (next: "host" | "relay") => void;
  setRttSec: (next: number) => void;
  advanceTime: (ms: number) => void;
  setSctpMaxMessageSize: (bytes: number | undefined) => void;
  runStatsTick: () => Promise<void>;
}

async function createHostHtmlHarness(sessionId = "vm-4k60-1"): Promise<HostHtmlHarness> {
  const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
  if (!scriptMatch?.[1]) {
    throw new Error("remote-host.html script block not found");
  }

  type CmdCb = (cmd: Record<string, unknown>) => void;
  type FrameCb = (frame: Record<string, unknown>) => void;
  let onCmdCb: CmdCb | null = null;
  let onFrameCb: FrameCb | null = null;
  const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
  const feedbackEvents: Array<{ sessionId: string; feedback: Record<string, unknown> }> = [];
  const intervals: Array<{ id: number; fn: () => Promise<void> | void; ms: number; cleared: boolean }> = [];
  const sentVideoPacketCopies: Uint8Array[] = [];
  const sentVideoPacketRawArgs: Uint8Array[] = [];

  let fakeNow = 5_000_000;
  let candidateType: "host" | "relay" = "host";
  let rttSec = 0.012;

  const makeTrack = () => ({
    kind: "video",
    readyState: "live",
    enabled: true,
    contentHint: "",
    onended: null as (() => void) | null,
    stop: vi.fn(),
  });

  const createdPcs: FakeRTCPeerConnection[] = [];
  class FakeRTCPeerConnection {
    signalingState = "stable";
    connectionState = "connected";
    iceConnectionState = "connected";
    sctp: { maxMessageSize: number } | undefined = { maxMessageSize: 262_144 };
    ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;

    setRemoteDescription = vi.fn(async () => undefined);
    createAnswer = vi.fn(async () => ({ type: "answer", sdp: "v=0\r\nanswer\r\n" }));
    setLocalDescription = vi.fn(async () => undefined);
    addIceCandidate = vi.fn(async () => undefined);
    getTransceivers = vi.fn(() => []);
    close = vi.fn();
    getStats = vi.fn(async () => {
      const map = new Map<string, Record<string, unknown>>();
      map.set("local-c", { type: "local-candidate", candidateType });
      map.set("remote-c", { type: "remote-candidate", candidateType });
      map.set("pair-1", {
        type: "candidate-pair",
        selected: true,
        nominated: true,
        state: "succeeded",
        localCandidateId: "local-c",
        remoteCandidateId: "remote-c",
        currentRoundTripTime: rttSec,
      });
      return map;
    });
    addTrack = vi.fn(() => ({
      getParameters: vi.fn(() => ({ encodings: [{}] })),
      setParameters: vi.fn(async () => undefined),
      replaceTrack: vi.fn(async () => undefined),
    }));

    constructor() {
      createdPcs.push(this);
    }
  }

  let nextIntervalId = 1;
  const clearIntervalMock = vi.fn((id: number) => {
    const entry = intervals.find((it) => it.id === id);
    if (entry) entry.cleared = true;
  });

  const sandbox: Record<string, unknown> = {
    window: {
      mementoRemoteHost: {
        onCommand: (cb: CmdCb) => {
          onCmdCb = cb;
        },
        onVideoFrame: (cb: FrameCb) => {
          onFrameCb = cb;
        },
        sendVideoFeedback: (sid: string, feedback: Record<string, unknown>) => {
          feedbackEvents.push({ sessionId: sid, feedback });
        },
        sendAnswer: (sid: string, payload: Record<string, unknown>) => {
          answers.push({ sessionId: sid, payload });
        },
        sendIce: vi.fn(),
        sendInput: vi.fn(),
        sendState: vi.fn(),
        sendEnded: vi.fn(),
      },
    },
    navigator: {
      mediaDevices: {
        getDisplayMedia: vi.fn(async () => {
          const vt = makeTrack();
          return {
            getVideoTracks: () => [vt],
            getAudioTracks: () => [],
            getTracks: () => [vt],
          };
        }),
      },
    },
    RTCPeerConnection: FakeRTCPeerConnection,
    RTCRtpSender: {},
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval: (fn: () => Promise<void> | void, ms: number) => {
      const id = nextIntervalId++;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval: clearIntervalMock,
    Date: { now: () => fakeNow },
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Error,
    Uint8Array,
    ArrayBuffer,
    DataView,
  };

  runInNewContext(scriptMatch[1], sandbox);

  onCmdCb!({
    type: "start_offer",
    sessionId,
    sdp: "v=0\r\noffer\r\n",
    sourceId: "screen:101:0",
    quality: "auto",
    audio: false,
  });
  await vi.waitFor(() => {
    expect(answers).toHaveLength(1);
  });

  const controlChannel = {
    label: "rd-control",
    readyState: "open",
    send: vi.fn(),
    close: vi.fn(),
    onopen: null as (() => void) | null,
    onmessage: null as ((e: { data: string }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
  };
  const videoChannel = {
    label: "rd-video",
    readyState: "open",
    binaryType: "",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    onbufferedamountlow: null as (() => void) | null,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send: vi.fn((pkt: Uint8Array) => {
      sentVideoPacketRawArgs.push(pkt);
      sentVideoPacketCopies.push(new Uint8Array(pkt));
    }),
    close: vi.fn(),
  };

  const pc = createdPcs[0]!;
  pc.ondatachannel?.({ channel: controlChannel });
  pc.ondatachannel?.({ channel: videoChannel });
  controlChannel.onopen?.();

  onCmdCb!({
    type: "native_video_mode",
    sessionId,
    active: true,
    codec: "hevc",
    encoder: "VideoToolbox HEVC HW",
    width: 3840,
    height: 2160,
    fps: 60,
    bitrateKbps: 14_000,
  });
  await vi.waitFor(() => {
    expect(feedbackEvents.some((e) => e.feedback.type === "keyframe")).toBe(true);
  });
  feedbackEvents.length = 0;

  return {
    sendCommand: (cmd) => onCmdCb!(cmd),
    sendFrame: (frame) => onFrameCb!(frame),
    videoChannel,
    sentVideoPacketCopies,
    sentVideoPacketRawArgs,
    feedbackEvents,
    intervals,
    clearIntervalMock,
    setCandidateType: (next) => {
      candidateType = next;
    },
    setRttSec: (next) => {
      rttSec = next;
    },
    advanceTime: (ms) => {
      fakeNow += ms;
    },
    setSctpMaxMessageSize: (bytes) => {
      pc.sctp = bytes === undefined ? undefined : { maxMessageSize: bytes };
    },
    runStatsTick: async () => {
      const statsEntry = intervals[0];
      if (statsEntry && !statsEntry.cleared) {
        await statsEntry.fn();
      }
    },
  };
}

describe("remote-host.html 4K60 transport: event-driven backpressure, buffer tuning, and reusable MRV1 slab", () => {
  it("uses onbufferedamountlow for immediate drain recovery with 250ms fallback and cleans up on drain and close", async () => {
    const h = await createHostHtmlHarness("sess-drain-1");

    // Idle state: threshold synced to P2P resume limit (768KB) and no active resume listener/timer
    expect(h.videoChannel.bufferedAmountLowThreshold).toBe(768 * 1024);
    expect(h.videoChannel.onbufferedamountlow).toBeNull();

    // Hard drop on P2P (>= 6144KB) arms onbufferedamountlow + 250ms fallback (never 60ms)
    h.videoChannel.bufferedAmount = 6200 * 1024;
    h.sendFrame({
      sessionId: "sess-drain-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 10,
      timestampUs: 100_000,
      payload: new Uint8Array(4096),
    });

    expect(h.videoChannel.bufferedAmountLowThreshold).toBe(768 * 1024);
    expect(h.videoChannel.onbufferedamountlow).toBeTypeOf("function");
    const resumeIntervals = h.intervals.slice(1);
    expect(resumeIntervals).toHaveLength(1);
    expect(resumeIntervals[0]!.ms).toBe(250);
    expect(resumeIntervals[0]!.cleared).toBe(false);

    // The millisecond SCTP drains below 768KB and fires onbufferedamountlow -> immediate keyframe + clear both
    h.feedbackEvents.length = 0;
    h.videoChannel.bufferedAmount = 512 * 1024;
    h.videoChannel.onbufferedamountlow?.();

    expect(h.feedbackEvents).toContainEqual({
      sessionId: "sess-drain-1",
      feedback: { type: "keyframe" },
    });
    expect(resumeIntervals[0]!.cleared).toBe(true);
    expect(h.videoChannel.onbufferedamountlow).toBeNull();

    // Deliver IDR to exit awaiting-keyframe, then test 250ms fallback shim path (when onbufferedamountlow never fires)
    h.videoChannel.bufferedAmount = 0;
    h.sendFrame({
      sessionId: "sess-drain-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 11,
      timestampUs: 116_666,
      payload: new Uint8Array(4096),
    });

    h.videoChannel.bufferedAmount = 6500 * 1024;
    h.sendFrame({
      sessionId: "sess-drain-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 12,
      timestampUs: 133_333,
      payload: new Uint8Array(4096),
    });
    const fallbackTimer = h.intervals[h.intervals.length - 1]!;
    expect(fallbackTimer.ms).toBe(250);
    expect(fallbackTimer.cleared).toBe(false);

    h.feedbackEvents.length = 0;
    h.videoChannel.bufferedAmount = 256 * 1024;
    await fallbackTimer.fn();
    expect(h.feedbackEvents).toContainEqual({
      sessionId: "sess-drain-1",
      feedback: { type: "keyframe" },
    });
    expect(fallbackTimer.cleared).toBe(true);
    expect(h.videoChannel.onbufferedamountlow).toBeNull();

    // Closing channel while armed clears onbufferedamountlow and fallback timer
    h.videoChannel.bufferedAmount = 0;
    h.sendFrame({
      sessionId: "sess-drain-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 13,
      timestampUs: 150_000,
      payload: new Uint8Array(4096),
    });
    h.videoChannel.bufferedAmount = 6500 * 1024;
    h.sendFrame({
      sessionId: "sess-drain-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 14,
      timestampUs: 166_666,
      payload: new Uint8Array(4096),
    });
    const activeTimerBeforeClose = h.intervals[h.intervals.length - 1]!;
    expect(h.videoChannel.onbufferedamountlow).toBeTypeOf("function");
    h.videoChannel.onclose?.();
    expect(h.videoChannel.onbufferedamountlow).toBeNull();
    expect(activeTimerBeforeClose.cleared).toBe(true);

    h.sendCommand({ type: "stop", sessionId: "sess-drain-1" });
  });

  it("enforces P2P 4K60 buffer thresholds (2.5MB/6MB/768KB, stressed 1.25MB/2.5MB/384KB) while keeping TURN tight", async () => {
    const h = await createHostHtmlHarness("sess-limits-1");

    // 1) P2P healthy: 2.0 MB (< 2.5 MB soft) sends cleanly with ZERO bitrate throttle
    h.videoChannel.bufferedAmount = 2048 * 1024;
    h.advanceTime(1000);
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 1,
      timestampUs: 16_666,
      payload: new Uint8Array(2048),
    });
    expect(h.sentVideoPacketCopies).toHaveLength(1);
    expect(h.feedbackEvents.some((e) => e.feedback.type === "bitrate")).toBe(false);

    // 2) P2P healthy: 2.6 MB (>= 2.5 MB soft, < 6.0 MB hard) sends frame & soft-throttles
    h.videoChannel.bufferedAmount = 2600 * 1024;
    h.advanceTime(1000);
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 2,
      timestampUs: 33_333,
      payload: new Uint8Array(2048),
    });
    expect(h.sentVideoPacketCopies).toHaveLength(2);
    expect(h.feedbackEvents.some((e) => e.feedback.type === "bitrate")).toBe(true);

    // 3) P2P healthy: 5.5 MB (< 6.0 MB hard) STILL does NOT hard-drop 4K motion frames
    h.videoChannel.bufferedAmount = 5632 * 1024;
    h.advanceTime(1000);
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 3,
      timestampUs: 50_000,
      payload: new Uint8Array(2048),
    });
    expect(h.sentVideoPacketCopies).toHaveLength(3);

    // 4) Trigger P2P network_stress via RTT inflation (>= 70ms) -> limits tighten to 1280KB / 2560KB / 384KB
    h.videoChannel.bufferedAmount = 0;
    h.setRttSec(0.01);
    h.advanceTime(2000);
    await h.runStatsTick(); // baselineRttMs = 10ms
    h.setRttSec(0.095); // +85ms inflation >= 70ms
    h.advanceTime(2000);
    await h.runStatsTick();
    expect(h.videoChannel.bufferedAmountLowThreshold).toBe(384 * 1024);

    // On P2P stressed: 2.6 MB (>= 2560KB hard) now hard-drops P-frame!
    h.videoChannel.bufferedAmount = 2600 * 1024;
    const countBeforeStressedHard = h.sentVideoPacketCopies.length;
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 4,
      timestampUs: 66_666,
      payload: new Uint8Array(2048),
    });
    expect(h.sentVideoPacketCopies).toHaveLength(countBeforeStressedHard);
    expect(h.videoChannel.bufferedAmountLowThreshold).toBe(384 * 1024);

    // Drain below 384KB and recover with IDR
    h.videoChannel.bufferedAmount = 300 * 1024;
    h.videoChannel.onbufferedamountlow?.();
    h.videoChannel.bufferedAmount = 0;
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 5,
      timestampUs: 83_333,
      payload: new Uint8Array(2048),
    });

    // 5) Switch to TURN relay -> IDR-safe 192KB resume / 1280KB hard cap (stressed 128KB / 768KB)
    h.setCandidateType("relay");
    h.setRttSec(0.01);
    for (let i = 0; i < 4; i++) {
      h.advanceTime(2000);
      await h.runStatsTick();
    }
    expect(h.videoChannel.bufferedAmountLowThreshold).toBe(192 * 1024);

    // Single 471KB IDR burst (650KB < 1280KB hard) does NOT hard-drop on healthy TURN
    h.videoChannel.bufferedAmount = 650 * 1024;
    const countBeforeTurnMedium = h.sentVideoPacketCopies.length;
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 1920,
      height: 1080,
      frameId: 6,
      timestampUs: 100_000,
      payload: new Uint8Array(1024),
    });
    expect(h.sentVideoPacketCopies).toHaveLength(countBeforeTurnMedium + 1);

    // Real TURN congestion (>= 1280KB hard) hard-drops P-frames cleanly
    h.videoChannel.bufferedAmount = 1300 * 1024;
    const countBeforeTurnHard = h.sentVideoPacketCopies.length;
    h.sendFrame({
      sessionId: "sess-limits-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 1920,
      height: 1080,
      frameId: 7,
      timestampUs: 116_666,
      payload: new Uint8Array(1024),
    });
    expect(h.sentVideoPacketCopies).toHaveLength(countBeforeTurnHard);

    h.sendCommand({ type: "stop", sessionId: "sess-limits-1" });
  });

  it("reuses a single per-session MRV1 slab across consecutive frames with geometric growth and exact reassembly", async () => {
    const h = await createHostHtmlHarness("sess-slab-1");
    h.setSctpMaxMessageSize(262_144);
    const assembler = new RemoteDesktopVideoFrameAssembler();

    const makePayload = (size: number, seed: number) => {
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i++) buf[i] = (i * 37 + seed) & 0xff;
      return buf;
    };

    // Frame 1 (40KB) -> allocates initial 64KB slab
    const p1 = makePayload(40_000, 1);
    h.sendFrame({
      sessionId: "sess-slab-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 1,
      timestampUs: 16_666,
      payload: p1,
    });
    const slabBuf1 = h.sentVideoPacketRawArgs[0]!.buffer;
    expect(slabBuf1.byteLength).toBe(65_536);

    // Frame 2 (50KB) -> fits in existing 64KB slab -> ZERO reallocation (exact same ArrayBuffer!)
    const p2 = makePayload(50_000, 2);
    const rawIdx2 = h.sentVideoPacketRawArgs.length;
    h.sendFrame({
      sessionId: "sess-slab-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 2,
      timestampUs: 33_333,
      payload: p2,
    });
    expect(h.sentVideoPacketRawArgs[rawIdx2]!.buffer).toBe(slabBuf1);

    // Frame 3 (150KB, 3 chunks) -> grows geometrically to 256KB
    const p3 = makePayload(150_000, 3);
    const rawIdx3 = h.sentVideoPacketRawArgs.length;
    h.sendFrame({
      sessionId: "sess-slab-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 3,
      timestampUs: 50_000,
      payload: p3,
    });
    const slabBuf3 = h.sentVideoPacketRawArgs[rawIdx3]!.buffer;
    expect(slabBuf3).not.toBe(slabBuf1);
    expect(slabBuf3.byteLength).toBe(262_144);
    expect(h.sentVideoPacketRawArgs[rawIdx3 + 1]!.buffer).toBe(slabBuf3);
    expect(h.sentVideoPacketRawArgs[rawIdx3 + 2]!.buffer).toBe(slabBuf3);

    // Frame 4 (140KB, 3 chunks) -> reuses the exact 256KB slab with ZERO reallocation!
    const p4 = makePayload(140_000, 4);
    const rawIdx4 = h.sentVideoPacketRawArgs.length;
    h.sendFrame({
      sessionId: "sess-slab-1",
      codec: "hevc",
      isKeyFrame: false,
      width: 3840,
      height: 2160,
      frameId: 4,
      timestampUs: 66_666,
      payload: p4,
    });
    expect(h.sentVideoPacketRawArgs[rawIdx4]!.buffer).toBe(slabBuf3);
    expect(h.sentVideoPacketRawArgs[rawIdx4 + 1]!.buffer).toBe(slabBuf3);
    expect(h.sentVideoPacketRawArgs[rawIdx4 + 2]!.buffer).toBe(slabBuf3);

    // Every single copied packet (simulating Chromium C++ synchronous copy on ch.send) reassembles byte-exact
    const outFrames: Array<{ frameId: number; data: Uint8Array }> = [];
    for (const copy of h.sentVideoPacketCopies) {
      const assembled = assembler.push(copy);
      if (assembled) {
        outFrames.push({ frameId: assembled.frameId, data: assembled.data });
      }
    }
    expect(outFrames).toHaveLength(4);
    expect(outFrames[0]!.data).toEqual(p1);
    expect(outFrames[1]!.data).toEqual(p2);
    expect(outFrames[2]!.data).toEqual(p3);
    expect(outFrames[3]!.data).toEqual(p4);

    h.sendCommand({ type: "stop", sessionId: "sess-slab-1" });
  });

  it("adapts MRV1 chunk payload size between 60KB (LAN/Wi-Fi/domestic P2P <= 80ms RTT) and 16KB (high-RTT WAN > 80ms or TURN)", async () => {
    const h = await createHostHtmlHarness("sess-adaptive-chunk-1");
    h.setSctpMaxMessageSize(262_144);
    const assembler = new RemoteDesktopVideoFrameAssembler();

    const makePayload = (size: number, seed: number) => {
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i++) buf[i] = (i * 19 + seed) & 0xff;
      return buf;
    };

    const sendAndInspectChunks = (frameId: number, payload: Uint8Array) => {
      const before = h.sentVideoPacketCopies.length;
      h.sendFrame({
        sessionId: "sess-adaptive-chunk-1",
        codec: "hevc",
        isKeyFrame: true,
        width: 3840,
        height: 2160,
        frameId,
        timestampUs: frameId * 16_666,
        payload,
      });
      const packets = h.sentVideoPacketCopies.slice(before);
      let assembledData: Uint8Array | null = null;
      for (const pkt of packets) {
        const out = assembler.push(pkt);
        if (out) assembledData = out.data;
      }
      expect(assembledData).toEqual(payload);
      return packets;
    };

    // 1) Clean LAN P2P (RTT 12ms <= 80ms) -> full 60KB chunks (120KB => 2 packets)
    h.setCandidateType("host");
    h.setRttSec(0.012);
    h.advanceTime(2000);
    await h.runStatsTick();
    const lanPackets = sendAndInspectChunks(1, makePayload(120_000, 1));
    expect(lanPackets).toHaveLength(2);
    expect(lanPackets[0]!.byteLength).toBe(60_024);
    expect(lanPackets[1]!.byteLength).toBe(60_024);

    // 2) Normal Wi-Fi / cross-subnet P2P (RTT 35ms <= 80ms) -> STILL keeps full 60KB chunks (no 4x overhead drop!)
    h.setRttSec(0.035);
    h.advanceTime(2000);
    await h.runStatsTick();
    const wifiPackets = sendAndInspectChunks(2, makePayload(120_000, 2));
    expect(wifiPackets).toHaveLength(2);
    expect(wifiPackets[0]!.byteLength).toBe(60_024);

    // 3) High-latency WAN P2P (RTT 95ms > 80ms) -> drops to 16KB anti-loss chunks (120KB => 8 packets)
    h.setRttSec(0.095);
    h.advanceTime(2000);
    await h.runStatsTick();
    const wanPackets = sendAndInspectChunks(3, makePayload(120_000, 3));
    expect(wanPackets).toHaveLength(8);
    expect(wanPackets[0]!.byteLength).toBe(16_024);

    // 4) Return to clean P2P RTT (15ms <= 80ms) -> immediately restores 60KB chunks even before 3 stress-clear ticks
    h.setRttSec(0.015);
    h.advanceTime(2000);
    await h.runStatsTick();
    const recoveredLanPackets = sendAndInspectChunks(4, makePayload(120_000, 4));
    expect(recoveredLanPackets).toHaveLength(2);
    expect(recoveredLanPackets[0]!.byteLength).toBe(60_024);

    // 5) TURN relay -> always uses 16KB chunks even with low RTT
    h.setCandidateType("relay");
    h.setRttSec(0.010);
    for (let i = 0; i < 4; i++) {
      h.advanceTime(2000);
      await h.runStatsTick();
    }
    const turnPackets = sendAndInspectChunks(5, makePayload(120_000, 5));
    expect(turnPackets).toHaveLength(8);
    expect(turnPackets[0]!.byteLength).toBe(16_024);

    h.sendCommand({ type: "stop", sessionId: "sess-adaptive-chunk-1" });
  });

  it("ensures Windows native capture excludes HEVCVideoExtensionEncoder, verifies ActivateObject in probe, tunes SW MFT for 60fps, and pipelines sync SW encoding", () => {
    const winCaptureSrc = readFileSync(join(desktopRoot, "native/capture/windows/main.cpp"), "utf8");
    expect(winCaptureSrc).toContain("isExtensionOrSoftwareEncoderName");
    expect(winCaptureSrc).toContain("isVendorHardwareEncoderName");
    expect(winCaptureSrc).toContain("hevcvideoextension");
    expect(winCaptureSrc).toContain("timeBeginPeriod(1)");
    expect(winCaptureSrc).toContain("timeEndPeriod(1)");
    expect(winCaptureSrc).toContain("kNv12PoolSize = 8");
    expect(winCaptureSrc).toContain("selectFreeNv12Slot()");
    // Probe verifies ActivateObject() so orphaned GPU registry entries are skipped
    const findIdx = winCaptureSrc.indexOf("bool findEncoderMftName(");
    const probeActivateIdx = winCaptureSrc.indexOf("ActivateObject(IID_PPV_ARGS(testMft.GetAddressOf()))", findIdx);
    expect(findIdx).toBeGreaterThan(-1);
    expect(probeActivateIdx).toBeGreaterThan(findIdx);
    // Actual fallback codec is synced back to WindowsCaptureEngine config_.codec
    expect(winCaptureSrc).toContain("VideoCodec activeCodec() const");
    expect(winCaptureSrc).toContain("config_.codec = encoder_.activeCodec();");
    // Software CPU MFT uses QualityVsSpeed=0, multi-core worker threads, fast CBR, and dedicated parallel encode worker
    expect(winCaptureSrc).toContain("vQvs.ulVal = 0u;");
    expect(winCaptureSrc).toContain("CODECAPI_AVEncNumWorkerThreads");
    expect(winCaptureSrc).toContain("syncSwEncodeWorkerState();");
    expect(winCaptureSrc).toContain("enqueueSwEncodeSample(mfSample, forceKey);");
    // Ensure applyHotReconfigure stops SW worker & shuts down Async MFT BEFORE destroying NV12 pool
    const reconfIdx = winCaptureSrc.indexOf("void applyHotReconfigure(");
    const stopSwIdx = winCaptureSrc.indexOf("stopSwEncodeWorker();", reconfIdx);
    const shutdownIdx = winCaptureSrc.indexOf("encoder_.shutdown();", reconfIdx);
    const recreateIdx = winCaptureSrc.indexOf("recreateVideoProcessor(srcWidth_, srcHeight_);", reconfIdx);
    expect(reconfIdx).toBeGreaterThan(-1);
    expect(stopSwIdx).toBeGreaterThan(reconfIdx);
    expect(shutdownIdx).toBeGreaterThan(stopSwIdx);
    expect(recreateIdx).toBeGreaterThan(shutdownIdx);

    // GOP-safe MFV1Writer queue (never evict a middle P-frame leaving orphaned deltas) + macOS static refine uses P-frame
    expect(winCaptureSrc).toContain("kMaxQueuedFrames = 16");
    expect(winCaptureSrc).toContain("droppingUntilKeyframe_");
    // Driver-independent GPU HLSL BT.709 Studio Range (Y=16..235, UV=16..240) prevents white/light-gray UI border clipping
    expect(winCaptureSrc).toContain("kBgraToNv12Hlsl");
    expect(winCaptureSrc).toContain("PSMainY");
    expect(winCaptureSrc).toContain("PSMainUV");
    expect(winCaptureSrc).toContain("DXGI_FORMAT_R8_UNORM");
    expect(winCaptureSrc).toContain("DXGI_FORMAT_R8G8_UNORM");
    expect(winCaptureSrc).toContain("float3(0.18258588, 0.61423059, 0.06200706)");
    expect(winCaptureSrc).toContain("clamp(y, 16.0 / 255.0, 235.0 / 255.0)");
    expect(winCaptureSrc).toContain("DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709");
    expect(winCaptureSrc).toContain("DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709");
    expect(winCaptureSrc).toContain("outCs.RGB_Range = 1;");
    const macCaptureSrc = readFileSync(join(desktopRoot, "native/capture/macos/main.swift"), "utf8");
    expect(macCaptureSrc).toContain("maxQueuedFrames = 16");
    expect(macCaptureSrc).toContain("droppingUntilKeyframe");
    expect(macCaptureSrc).not.toContain("isStaticRefine && activeKbps >= 6000");
  });

  it("caps WAN P2P auto ramp by RTT and avoids blind 32Mbps ramp while SCTP buffer is non-empty", async () => {
    const h = await createHostHtmlHarness("sess-wan-abr-1");
    h.setCandidateType("host");
    h.setRttSec(0.025); // 25ms WAN P2P -> max 18000kbps, step +1500kbps, safeBuf 192KB

    // While bufferedAmount is 300KB (> 192KB safeBuf), do NOT ramp bitrate upward
    h.videoChannel.bufferedAmount = 300 * 1024;
    h.advanceTime(2000);
    await h.runStatsTick();
    expect(h.feedbackEvents.some((e) => e.feedback.type === "bitrate")).toBe(false);
    expect(h.feedbackEvents.some((e) => e.feedback.type === "telemetry_sample")).toBe(true);

    // When SCTP drains (< 192KB), WAN P2P ramps gently up to 18000kbps ceiling (never 32000kbps!)
    h.feedbackEvents.length = 0;
    h.videoChannel.bufferedAmount = 32 * 1024;
    for (let i = 0; i < 6; i++) {
      h.advanceTime(2000);
      await h.runStatsTick();
    }
    const bitrates = h.feedbackEvents
      .filter((e) => e.feedback.type === "bitrate")
      .map((e) => Number(e.feedback.bitrateKbps));
    expect(bitrates.length).toBeGreaterThan(0);
    expect(Math.max(...bitrates)).toBe(18_000);

    h.sendCommand({ type: "stop", sessionId: "sess-wan-abr-1" });
  });
});

describe("RemoteDesktopHostManager 4K60 anti-stall: 12-frame IPC depth & sustained-stress debounce", () => {
  let ipcMainFake: FakeIpcMain;
  let createdWindows: FakeBrowserWindow[];
  let activeStartOpts: NativeCaptureStartOptions | null;
  let fakeNativeCapture: NativeCaptureControllerLike & {
    probe: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    setBitrate: ReturnType<typeof vi.fn>;
    requestKeyframe: ReturnType<typeof vi.fn>;
    reconfigure: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  };
  let manager: RemoteDesktopHostManager;
  let hostWin: FakeBrowserWindow;
  const sessionId = "sess-4k60-mgr";

  const makeFrame = (frameId: number, isKeyFrame: boolean): NativeCaptureFrame => ({
    codec: "hevc",
    isKeyFrame,
    width: 3840,
    height: 2160,
    frameId,
    timestampUs: frameId * 16_666,
    encodeMs: 2.0,
    payload: new Uint8Array([0, 0, 0, 1, isKeyFrame ? 0x26 : 0x02, frameId & 0xff]),
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T12:00:00.000Z"));
    ipcMainFake = new FakeIpcMain();
    createdWindows = [];
    activeStartOpts = null;

    fakeNativeCapture = {
      probe: vi.fn(async () => ({
        available: true,
        backend: "sidecar" as const,
        binaryPath: "/app/resources/native/memento-capture",
        codecs: ["hevc" as const, "h264" as const],
        encoder: "VideoToolbox HEVC HW",
      })),
      start: vi.fn(async (opts: NativeCaptureStartOptions) => {
        activeStartOpts = opts;
        return {
          codec: opts.codec,
          encoder: "VideoToolbox HEVC HW",
          width: opts.width,
          height: opts.height,
          fps: opts.fps,
        };
      }),
      setBitrate: vi.fn(),
      requestKeyframe: vi.fn(),
      reconfigure: vi.fn(),
      stop: vi.fn(async () => undefined),
    };

    const display: Display = {
      id: 101,
      label: "4K Studio Display",
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 2,
    } as unknown as Display;
    const sources: DesktopCapturerSource[] = [
      { id: "screen:101:0", name: "4K Studio Display", display_id: "101" } as unknown as DesktopCapturerSource,
    ];
    const daemon: RemoteDesktopDaemonBridge = {
      call: vi.fn(async () => ({ ok: true })) as RemoteDesktopDaemonBridge["call"],
    };
    const fakeInjector: RemoteDesktopInputInjectorLike = {
      setViewOnly: vi.fn(),
      setActiveDisplay: vi.fn(),
      handleInput: vi.fn(),
      releaseAllKeys: vi.fn(),
      lockScreen: vi.fn(),
      dispose: vi.fn(),
    };

    manager = new RemoteDesktopHostManager({
      daemon,
      preloadPath: "/tmp/preload.cjs",
      staticDir: join(desktopRoot, "static"),
      platform: "darwin",
      probePermissions: async () => ({ screenRecording: "granted", accessibility: true }),
      createInputInjector: () => fakeInjector,
      getAllDisplays: () => [display],
      getPrimaryDisplay: () => display,
      getDesktopSources: async () => sources,
      powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
      ipcMain: ipcMainFake,
      screenEvents: new EventEmitter() as unknown as typeof import("electron").screen,
      createBrowserWindow: (opts) => {
        const win = new FakeBrowserWindow(opts);
        createdWindows.push(win);
        return win as unknown as BrowserWindow;
      },
      createNativeCapture: () => fakeNativeCapture,
      wakeDisplay: () => undefined,
      displayWakeRetryDelayMs: 0,
    });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-4k60",
      session_id: sessionId,
      sdp: "v=0\r\noffer\r\n",
      quality: "auto",
    });
    await vi.advanceTimersByTimeAsync(10);
    hostWin = createdWindows[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId,
      payload: { ok: true, sdp: "v=0\r\nanswer\r\n", type: "answer" },
    });
    await offerPromise;

    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
      sessionId,
      rawMessage: { type: "native_video_hello", codecs: ["hevc", "h264"], maxWidth: 3840, maxHeight: 2160, maxFps: 60 },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(fakeNativeCapture.start).toHaveBeenCalledTimes(1);
    expect(activeStartOpts?.width).toBe(3840);
    expect(activeStartOpts?.height).toBe(2160);
    expect(activeStartOpts?.fps).toBe(60);
  });

  afterEach(async () => {
    await manager.dispose();
    vi.useRealTimers();
  });

  it("allows up to 12 in-flight IPC frames (13th enters while <=12) before dropping P-frames, avoiding transient 60fps stalls", () => {
    const sentVideoFrames = () =>
      hostWin.webContents.sent.filter((item) => item.channel === REMOTE_HOST_IPC_CHANNELS.videoFrame);

    // 13 frames sent while previous frames are still in flight (120ms burst at 60fps = 7-8 frames) -> ZERO drops!
    activeStartOpts!.onFrame(makeFrame(1, true));
    for (let fid = 2; fid <= 13; fid++) {
      activeStartOpts!.onFrame(makeFrame(fid, false));
    }
    expect(sentVideoFrames()).toHaveLength(13);

    // 14th P-frame sees nativeInFlightFrames=13 (>12) -> drops & awaits keyframe
    activeStartOpts!.onFrame(makeFrame(14, false));
    expect(sentVideoFrames()).toHaveLength(13);

    // Subsequent P-frame also dropped while awaiting keyframe
    activeStartOpts!.onFrame(makeFrame(15, false));
    expect(sentVideoFrames()).toHaveLength(13);

    // Drain all 13 in-flight frames -> requests fresh keyframe at 0
    for (let fid = 1; fid <= 12; fid++) {
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
        sessionId,
        type: "frame_sent",
        frameId: fid,
      });
    }
    expect(fakeNativeCapture.requestKeyframe).not.toHaveBeenCalled();
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "frame_sent",
      frameId: 13,
    });
    expect(fakeNativeCapture.requestKeyframe).toHaveBeenCalledTimes(1);

    // Fresh IDR clears gate and resumes 60fps streaming
    activeStartOpts!.onFrame(makeFrame(16, true));
    expect(sentVideoFrames()).toHaveLength(14);
  });

  it("requires 3 consecutive P2P stressed ACKs (queue>=8 or decode>45ms) before dropping 60fps -> 30fps and recovers cleanly", () => {
    const sendAck = (ack: { queueSize: number; decodeMs: number; droppedFrames?: number }) => {
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
        sessionId,
        rawMessage: {
          type: "native_video_ack",
          frameId: 100,
          renderFps: 60,
          queueSize: ack.queueSize,
          decodeMs: ack.decodeMs,
          droppedFrames: ack.droppedFrames ?? 0,
        },
      });
    };

    // 1) Old thresholds (queueSize=6..7, decodeMs=36..45) do NOT trigger P2P FPS stress even after 5 consecutive ACKs
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(500);
      sendAck({ queueSize: 7, decodeMs: 44 });
    }
    expect(fakeNativeCapture.reconfigure).not.toHaveBeenCalled();

    // 2) 1-2 transient P2P stressed ACKs (queueSize=8 / decodeMs=50) do NOT drop 60fps -> 30fps
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 8, decodeMs: 20 });
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 3, decodeMs: 52 });
    expect(fakeNativeCapture.reconfigure).not.toHaveBeenCalled();

    // 3) Single non-stressed ACK resets strike counter back to 0!
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 2, decodeMs: 18 });

    // Another 2 stressed ACKs still do NOT trigger 30fps because counter was reset
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 9, decodeMs: 50 });
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 9, decodeMs: 50 });
    expect(fakeNativeCapture.reconfigure).not.toHaveBeenCalled();

    // 4) 3rd consecutive stressed ACK triggers sustained FPS adaptation (60fps -> 30fps)
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 9, decodeMs: 50 });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(1);
    expect(fakeNativeCapture.reconfigure).toHaveBeenLastCalledWith(expect.objectContaining({ fps: 30 }));

    // 5) Healthy ACK before 6000ms cooldown does not flap back immediately
    vi.advanceTimersByTime(3000);
    sendAck({ queueSize: 0, decodeMs: 8 });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(1);

    // 6) Healthy ACK after >= 6000ms cleanly restores 60fps
    vi.advanceTimersByTime(3500);
    sendAck({ queueSize: 1, decodeMs: 9 });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(2);
    expect(fakeNativeCapture.reconfigure).toHaveBeenLastCalledWith(expect.objectContaining({ fps: 60 }));
  });

  it("debounces P2P moderate congestion bitrate cuts (2 strikes at 0.88x) while reacting immediately to severe congestion, and keeps TURN tight (2-strike FPS)", () => {
    const sendAck = (ack: { queueSize: number; decodeMs: number; droppedFrames?: number }) => {
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
        sessionId,
        rawMessage: {
          type: "native_video_ack",
          frameId: 200,
          renderFps: 60,
          queueSize: ack.queueSize,
          decodeMs: ack.decodeMs,
          droppedFrames: ack.droppedFrames ?? 0,
        },
      });
    };

    // Initial P2P auto bitrate is 14,000 kbps
    // 1) Single P2P moderate ACK (queueSize=4, decodeMs=26) -> NO bitrate cut
    vi.advanceTimersByTime(700);
    sendAck({ queueSize: 4, decodeMs: 26 });
    expect(fakeNativeCapture.setBitrate).not.toHaveBeenCalled();

    // Healthy ACK resets moderate strike counter
    vi.advanceTimersByTime(700);
    sendAck({ queueSize: 1, decodeMs: 15 });
    expect(fakeNativeCapture.setBitrate).not.toHaveBeenCalled();

    // 2 consecutive P2P moderate ACKs -> 0.88x step-down (14000 * 0.88 = 12320)
    vi.advanceTimersByTime(700);
    sendAck({ queueSize: 4, decodeMs: 26 });
    expect(fakeNativeCapture.setBitrate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(700);
    sendAck({ queueSize: 4, decodeMs: 26 });
    expect(fakeNativeCapture.setBitrate).toHaveBeenCalledTimes(1);
    expect(fakeNativeCapture.setBitrate).toHaveBeenLastCalledWith(Math.round(14_000 * 0.88));

    // 2) Severe P2P congestion (queueSize >= 8 or decodeMs > 45) reacts IMMEDIATELY (0.70x) on single ACK
    vi.advanceTimersByTime(400);
    sendAck({ queueSize: 8, decodeMs: 48 });
    expect(fakeNativeCapture.setBitrate).toHaveBeenCalledTimes(2);
    expect(fakeNativeCapture.setBitrate).toHaveBeenLastCalledWith(Math.round(12_320 * 0.7));

    // 3) Switch to TURN relay -> tighter FPS thresholds (queue>=4 or decode>28) with 2 consecutive strikes
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "transport_mode",
      transportMode: "turn",
    });
    const reconfigCountAfterTurnSwitch = fakeNativeCapture.reconfigure.mock.calls.length;

    // 1st TURN stressed ACK -> stays at 60fps
    vi.advanceTimersByTime(5000);
    sendAck({ queueSize: 4, decodeMs: 20 });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(reconfigCountAfterTurnSwitch);

    // 2nd consecutive TURN stressed ACK -> drops to 30fps!
    vi.advanceTimersByTime(500);
    sendAck({ queueSize: 2, decodeMs: 30 });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(reconfigCountAfterTurnSwitch + 1);
    expect(fakeNativeCapture.reconfigure).toHaveBeenLastCalledWith(expect.objectContaining({ fps: 30 }));
  });

  it("keeps healthy TURN sessions at 60fps on transient 0ms-RTT IDR buffer spikes and caps WAN P2P auto bitrate by RTT", () => {
    // 1) Switch to TURN relay
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "transport_mode",
      transportMode: "turn",
    });
    const reconfigsAfterTurn = fakeNativeCapture.reconfigure.mock.calls.length;

    // 1st & 2nd transient TURN network_stress with rttInflationMs=0 (single IDR burst) -> MUST stay 60fps!
    vi.advanceTimersByTime(4500);
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "network_stress",
      stressed: true,
      rttInflationMs: 0,
    });
    vi.advanceTimersByTime(2000);
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "network_stress",
      stressed: true,
      rttInflationMs: 0,
    });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(reconfigsAfterTurn);

    // Real RTT inflation (>= 60ms) on TURN -> steps down cleanly to 30fps
    vi.advanceTimersByTime(2000);
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "network_stress",
      stressed: true,
      rttInflationMs: 65,
    });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(reconfigsAfterTurn + 1);
    expect(fakeNativeCapture.reconfigure).toHaveBeenLastCalledWith(expect.objectContaining({ fps: 30 }));

    // Clear stress & switch back to WAN P2P (24ms RTT) -> caps ACK bitrate ramp at 18,000 kbps
    vi.advanceTimersByTime(6500);
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "network_stress",
      stressed: false,
      rttInflationMs: 0,
    });
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "transport_mode",
      transportMode: "p2p",
    });
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId,
      type: "telemetry_sample",
      transportMode: "p2p",
      rttMs: 24,
      rttInflationMs: 2,
      bufferedBytes: 16 * 1024,
      hostFps: 60,
      bitrateKbps: 10_000,
      encodeMs: 2.1,
      hardDrops: 0,
    });

    fakeNativeCapture.setBitrate.mockClear();
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(1600);
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
        sessionId,
        rawMessage: {
          type: "native_video_ack",
          frameId: 300 + i,
          renderFps: 60,
          queueSize: 0,
          decodeMs: 4.0,
          droppedFrames: 0,
        },
      });
    }
    const maxRequested = Math.max(...fakeNativeCapture.setBitrate.mock.calls.map((c) => Number(c[0])));
    expect(maxRequested).toBe(18_000);
  });
});
