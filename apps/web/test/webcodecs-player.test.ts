// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopEncodedVideoFrame } from "@memento/core";
import {
  WebCodecsVideoPipeline,
  buildAvcCDescription,
  buildHvcCDescription,
  codecStringFromHevcSps,
  codecStringFromSps,
  computeCanvasBackingScale,
  detectMobileViewport,
  extractH264ParamSets,
  extractHevcParamSets,
  nalusToAvcc,
  parseAnnexBNalus,
  probeNativeVideoCapabilities,
} from "../src/lib/remote-desktop/webcodecs-player";

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const SC4 = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
const SC3 = new Uint8Array([0x00, 0x00, 0x01]);
const SAMPLE_SPS = new Uint8Array([0x67, 0x4d, 0x00, 0x32, 0x9a, 0x74, 0x03, 0xc0]);
const SAMPLE_SPS_HIGH = new Uint8Array([0x67, 0x64, 0x00, 0x33, 0xac, 0xd9, 0x40, 0x50]);
const SAMPLE_PPS = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
const SAMPLE_SEI = new Uint8Array([0x06, 0x05, 0x02, 0xaa, 0xbb]);
const SAMPLE_IDR = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x33]);
const SAMPLE_P_SLICE = new Uint8Array([0x41, 0x9a, 0x22, 0x11]);
const SAMPLE_AUD = new Uint8Array([0x09, 0xf0]);

interface MockVideoFrame {
  displayWidth: number;
  displayHeight: number;
  codedWidth: number;
  codedHeight: number;
  timestamp: number;
  closed: boolean;
  close: ReturnType<typeof vi.fn>;
}

function createMockVideoFrame(width: number, height: number, timestamp: number): MockVideoFrame {
  const frame: MockVideoFrame = {
    displayWidth: width,
    displayHeight: height,
    codedWidth: width,
    codedHeight: height,
    timestamp,
    closed: false,
    close: vi.fn(() => {
      frame.closed = true;
    }),
  };
  return frame;
}

function createMockCanvas() {
  const drawImage = vi.fn();
  const ctx = { drawImage };
  const getContext = vi.fn(() => ctx as unknown as CanvasRenderingContext2D);
  const canvas = {
    width: 0,
    height: 0,
    getContext,
  } as unknown as HTMLCanvasElement;
  return { canvas, ctx, drawImage, getContext };
}

describe("H.264 Annex-B / AVCC / avcC pure TypeScript converter", () => {
  it("parses mixed 4-byte and 3-byte Annex-B start codes accurately without corrupting payloads", () => {
    const stream = concatBytes(
      SC4,
      SAMPLE_SPS,
      SC4,
      SAMPLE_PPS,
      SC3,
      SAMPLE_SEI,
      SC3,
      SAMPLE_IDR,
    );
    const nalus = parseAnnexBNalus(stream);
    expect(nalus).toHaveLength(4);
    expect(Array.from(nalus[0]!)).toEqual(Array.from(SAMPLE_SPS));
    expect(Array.from(nalus[1]!)).toEqual(Array.from(SAMPLE_PPS));
    expect(Array.from(nalus[2]!)).toEqual(Array.from(SAMPLE_SEI));
    expect(Array.from(nalus[3]!)).toEqual(Array.from(SAMPLE_IDR));

    // Handles empty/short buffers and consecutive start codes cleanly
    expect(parseAnnexBNalus(new Uint8Array(0))).toEqual([]);
    expect(parseAnnexBNalus(new Uint8Array([0, 0, 1]))).toEqual([]);
    const withEmptyGap = concatBytes(SC4, SC3, SAMPLE_P_SLICE);
    const gapNalus = parseAnnexBNalus(withEmptyGap);
    expect(gapNalus).toHaveLength(1);
    expect(Array.from(gapNalus[0]!)).toEqual(Array.from(SAMPLE_P_SLICE));
  });

  it("extracts SPS/PPS and preserves VCL + SEI NALUs while skipping AUD", () => {
    const extracted = extractH264ParamSets([
      SAMPLE_AUD,
      SAMPLE_SPS,
      SAMPLE_PPS,
      SAMPLE_SEI,
      SAMPLE_IDR,
    ]);
    expect(Array.from(extracted.sps!)).toEqual(Array.from(SAMPLE_SPS));
    expect(Array.from(extracted.pps!)).toEqual(Array.from(SAMPLE_PPS));
    expect(extracted.hasIdr).toBe(true);
    expect(extracted.vclNalus).toHaveLength(2);
    expect(Array.from(extracted.vclNalus[0]!)).toEqual(Array.from(SAMPLE_SEI));
    expect(Array.from(extracted.vclNalus[1]!)).toEqual(Array.from(SAMPLE_IDR));

    const deltaExtracted = extractH264ParamSets([SAMPLE_P_SLICE]);
    expect(deltaExtracted.sps).toBeNull();
    expect(deltaExtracted.pps).toBeNull();
    expect(deltaExtracted.hasIdr).toBe(false);
    expect(deltaExtracted.vclNalus).toHaveLength(1);
  });

  it("builds standard ISO/IEC 14496-15 avcC description box and RFC 6381 codec string", () => {
    expect(codecStringFromSps(SAMPLE_SPS)).toBe("avc1.4d0032");
    expect(codecStringFromSps(SAMPLE_SPS_HIGH)).toBe("avc1.640033");
    expect(codecStringFromSps(new Uint8Array([0x67, 0x42, 0xe0, 0x28]))).toBe("avc1.42e028");
    expect(codecStringFromSps(new Uint8Array([0x67]))).toBe("avc1.4d0032");

    const avcC = buildAvcCDescription(SAMPLE_SPS, SAMPLE_PPS);
    expect(avcC.byteLength).toBe(11 + SAMPLE_SPS.byteLength + SAMPLE_PPS.byteLength);
    expect(avcC[0]).toBe(0x01); // configurationVersion
    expect(avcC[1]).toBe(0x4d); // profile
    expect(avcC[2]).toBe(0x00); // compat
    expect(avcC[3]).toBe(0x32); // level
    expect(avcC[4]).toBe(0xff); // lengthSizeMinusOne
    expect(avcC[5]).toBe(0xe1); // numOfSequenceParameterSets (1)
    expect((avcC[6]! << 8) | avcC[7]!).toBe(SAMPLE_SPS.byteLength);
    expect(Array.from(avcC.subarray(8, 8 + SAMPLE_SPS.byteLength))).toEqual(Array.from(SAMPLE_SPS));

    const ppsOffset = 8 + SAMPLE_SPS.byteLength;
    expect(avcC[ppsOffset]).toBe(0x01); // numOfPictureParameterSets (1)
    expect((avcC[ppsOffset + 1]! << 8) | avcC[ppsOffset + 2]!).toBe(SAMPLE_PPS.byteLength);
    expect(Array.from(avcC.subarray(ppsOffset + 3))).toEqual(Array.from(SAMPLE_PPS));

    expect(() => buildAvcCDescription(new Uint8Array([0x67, 0x4d]), SAMPLE_PPS)).toThrow();
    expect(() => buildAvcCDescription(SAMPLE_SPS, new Uint8Array(0))).toThrow();
  });

  it("converts NALUs to 4-byte big-endian length-prefixed AVCC payload", () => {
    const avcc = nalusToAvcc([SAMPLE_SEI, SAMPLE_IDR]);
    expect(avcc.byteLength).toBe(4 + SAMPLE_SEI.byteLength + 4 + SAMPLE_IDR.byteLength);
    const view = new DataView(avcc.buffer, avcc.byteOffset, avcc.byteLength);

    expect(view.getUint32(0, false)).toBe(SAMPLE_SEI.byteLength);
    expect(Array.from(avcc.subarray(4, 4 + SAMPLE_SEI.byteLength))).toEqual(Array.from(SAMPLE_SEI));

    const secondOffset = 4 + SAMPLE_SEI.byteLength;
    expect(view.getUint32(secondOffset, false)).toBe(SAMPLE_IDR.byteLength);
    expect(Array.from(avcc.subarray(secondOffset + 4))).toEqual(Array.from(SAMPLE_IDR));

    expect(nalusToAvcc([]).byteLength).toBe(0);
  });
});

describe("probeNativeVideoCapabilities", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns empty array cleanly when WebCodecs APIs are unavailable", async () => {
    vi.stubGlobal("VideoDecoder", undefined);
    vi.stubGlobal("EncodedVideoChunk", undefined);
    expect(await probeNativeVideoCapabilities()).toEqual([]);
  });

  it("probes prefer-hardware first then falls back to no-preference, detecting H.264 and HEVC", async () => {
    const calls: Array<{ codec: string; hardwareAcceleration?: string }> = [];
    vi.stubGlobal("EncodedVideoChunk", class FakeChunk {});
    vi.stubGlobal("VideoDecoder", {
      isConfigSupported: vi.fn(async (cfg: { codec: string; hardwareAcceleration?: string }) => {
        calls.push({ codec: cfg.codec, hardwareAcceleration: cfg.hardwareAcceleration });
        if (cfg.codec === "avc1.640032" && cfg.hardwareAcceleration === "no-preference") {
          return { supported: true };
        }
        if (cfg.codec === "hvc1.1.6.L120.90" && cfg.hardwareAcceleration === "prefer-hardware") {
          return { supported: true };
        }
        return { supported: false };
      }),
    });

    const codecs = await probeNativeVideoCapabilities();
    expect(codecs).toEqual(["hevc", "h264"]);
    expect(calls[0]).toEqual({ codec: "hvc1.1.6.L150.90", hardwareAcceleration: "prefer-hardware" });
    expect(calls.some((c) => c.codec === "hvc1.1.6.L120.90" && c.hardwareAcceleration === "prefer-hardware")).toBe(true);
    expect(calls.some((c) => c.codec === "avc1.640032" && c.hardwareAcceleration === "no-preference")).toBe(true);
  });

  it("returns empty array when no codec config is supported or isConfigSupported rejects", async () => {
    vi.stubGlobal("EncodedVideoChunk", class FakeChunk {});
    vi.stubGlobal("VideoDecoder", {
      isConfigSupported: vi.fn(async () => {
        throw new Error("Hardware codec missing");
      }),
    });

    expect(await probeNativeVideoCapabilities()).toEqual([]);
  });
});

describe("WebCodecsVideoPipeline", () => {
  let rafCallbacks: Array<FrameRequestCallback>;
  let decoders: FakeVideoDecoder[];
  let failPreferHardware = false;
  let throwOnDecode = false;

  class FakeEncodedVideoChunk {
    public readonly type: EncodedVideoChunkType;
    public readonly timestamp: number;
    public readonly data: Uint8Array;

    constructor(init: EncodedVideoChunkInit) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      if (init.data instanceof ArrayBuffer) {
        this.data = new Uint8Array(init.data);
      } else {
        const view = init.data as ArrayBufferView;
        this.data = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      }
    }
  }

  class FakeVideoDecoder {
    public state: CodecState = "unconfigured";
    public decodeQueueSize = 0;
    public readonly configuredConfigs: VideoDecoderConfig[] = [];
    public readonly decodedChunks: FakeEncodedVideoChunk[] = [];
    public readonly close = vi.fn(() => {
      this.state = "closed";
    });
    public readonly outputCb: (frame: VideoFrame) => void;
    public readonly errorCb: (err: DOMException) => void;

    constructor(init: VideoDecoderInit) {
      this.outputCb = init.output;
      this.errorCb = init.error;
      decoders.push(this);
    }

    public configure = vi.fn((config: VideoDecoderConfig) => {
      if (failPreferHardware && config.hardwareAcceleration === "prefer-hardware") {
        throw new Error("prefer-hardware rejected");
      }
      this.configuredConfigs.push(config);
      this.state = "configured";
    });

    public decode = vi.fn((chunk: FakeEncodedVideoChunk) => {
      if (throwOnDecode) {
        throw new Error("Simulated decode failure");
      }
      this.decodedChunks.push(chunk);
    });

    public emitFrame(frame: MockVideoFrame): void {
      this.outputCb(frame as unknown as VideoFrame);
    }

    public emitError(message: string): void {
      this.errorCb(new DOMException(message, "EncodingError"));
    }
  }

  beforeEach(() => {
    rafCallbacks = [];
    decoders = [];
    failPreferHardware = false;
    throwOnDecode = false;
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function flushRaf() {
    const queue = rafCallbacks.splice(0);
    for (const cb of queue) {
      cb(performance.now());
    }
  }

  function makeIdrFrame(
    frameId: number,
    sps = SAMPLE_SPS,
    width = 1920,
    height = 1080,
  ): RemoteDesktopEncodedVideoFrame {
    return {
      codec: "h264",
      isKeyFrame: true,
      isAnnexB: true,
      width,
      height,
      frameId,
      timestampUs: frameId * 16_667,
      data: concatBytes(SC4, sps, SC4, SAMPLE_PPS, SC4, SAMPLE_IDR),
    };
  }

  function makeDeltaFrame(frameId: number, width = 1920, height = 1080): RemoteDesktopEncodedVideoFrame {
    return {
      codec: "h264",
      isKeyFrame: false,
      isAnnexB: true,
      width,
      height,
      frameId,
      timestampUs: frameId * 16_667,
      data: concatBytes(SC3, SAMPLE_P_SLICE),
    };
  }

  it("drops pre-IDR delta frames, configures avcC on first IDR, converts to AVCC, renders on rAF and closes frames immediately", () => {
    const { canvas, drawImage, getContext } = createMockCanvas();
    const onRequestKeyframe = vi.fn();
    const onDimensionsChange = vi.fn();

    const pipeline = new WebCodecsVideoPipeline({
      canvas,
      onRequestKeyframe,
      onDimensionsChange,
    });

    expect(getContext).toHaveBeenCalledWith("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    expect(getContext).toHaveBeenCalledWith("2d", { alpha: false });
    expect(getContext).not.toHaveBeenCalledWith("2d", { alpha: false, desynchronized: true });

    // Pre-IDR delta frame must be dropped and request a keyframe
    pipeline.feedFrame(makeDeltaFrame(1));
    expect(decoders).toHaveLength(0);
    expect(onRequestKeyframe).toHaveBeenCalledTimes(1);
    expect(pipeline.getMetrics().droppedFrames).toBe(1);

    // First IDR configures VideoDecoder with avcC description & codec string avc1.4d0032
    pipeline.feedFrame(makeIdrFrame(2));
    expect(decoders).toHaveLength(1);
    const dec = decoders[0]!;
    expect(dec.configuredConfigs).toHaveLength(1);
    const cfg = dec.configuredConfigs[0]!;
    expect(cfg.codec).toBe("avc1.4d0032");
    expect(cfg.hardwareAcceleration).toBe("prefer-hardware");
    expect(cfg.optimizeForLatency).toBe(true);
    expect(cfg.colorSpace).toEqual({
      primaries: "bt709",
      transfer: "bt709",
      matrix: "bt709",
      fullRange: false,
    });
    expect(cfg.description).toBeInstanceOf(Uint8Array);
    expect((cfg.description as Uint8Array)[0]).toBe(0x01);

    // Decoded chunk payload is 4-byte length-prefixed AVCC (only IDR, no SPS/PPS)
    expect(dec.decodedChunks).toHaveLength(1);
    expect(dec.decodedChunks[0]!.type).toBe("key");
    const chunkView = new DataView(
      dec.decodedChunks[0]!.data.buffer,
      dec.decodedChunks[0]!.data.byteOffset,
      dec.decodedChunks[0]!.data.byteLength,
    );
    expect(chunkView.getUint32(0, false)).toBe(SAMPLE_IDR.byteLength);

    // Subsequent P-frame decodes as delta AVCC
    pipeline.feedFrame(makeDeltaFrame(3));
    expect(dec.decodedChunks).toHaveLength(2);
    expect(dec.decodedChunks[1]!.type).toBe("delta");

    // Output two VideoFrames before rAF fires (normal WAN micro-jitter burst) -> BOTH are preserved in the
    // 6-frame pacing FIFO and rendered smoothly across 2 consecutive VSyncs with ZERO dropped/coalesced frames!
    const f1 = createMockVideoFrame(1920, 1080, 2 * 16_667);
    const f2 = createMockVideoFrame(1920, 1080, 3 * 16_667);
    dec.emitFrame(f1);
    dec.emitFrame(f2);
    expect(f1.close).toHaveBeenCalledTimes(0);
    expect(f2.close).toHaveBeenCalledTimes(0);

    // First VSync draws f1 & pre-arms next VSync for f2; second VSync draws f2 & closes it
    flushRaf();
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(f1, 0, 0);
    expect(canvas.width).toBe(1920);
    expect(canvas.height).toBe(1080);
    expect(onDimensionsChange).toHaveBeenCalledWith(1920, 1080);
    expect(f1.close).toHaveBeenCalledTimes(1);
    expect(f2.close).toHaveBeenCalledTimes(0);

    flushRaf();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenLastCalledWith(f2, 0, 0);
    expect(f2.close).toHaveBeenCalledTimes(1);

    // 5-frame 53ms WAN SCTP retransmit burst fits inside the 6-frame pacing FIFO with ZERO coalescing;
    // a real stall backlog (7 frames before rAF) trims oldest 3 down to newest 4 immediately (zero VRAM leak!)
    const s1 = createMockVideoFrame(1920, 1080, 4 * 16_667);
    const s2 = createMockVideoFrame(1920, 1080, 5 * 16_667);
    const s3 = createMockVideoFrame(1920, 1080, 6 * 16_667);
    const s4 = createMockVideoFrame(1920, 1080, 7 * 16_667);
    const s5 = createMockVideoFrame(1920, 1080, 8 * 16_667);
    const s6 = createMockVideoFrame(1920, 1080, 9 * 16_667);
    const s7 = createMockVideoFrame(1920, 1080, 10 * 16_667);
    dec.emitFrame(s1);
    dec.emitFrame(s2);
    dec.emitFrame(s3);
    dec.emitFrame(s4);
    dec.emitFrame(s5);
    expect(s1.close).toHaveBeenCalledTimes(0);
    expect(s5.close).toHaveBeenCalledTimes(0);
    dec.emitFrame(s6);
    expect(s1.close).toHaveBeenCalledTimes(0);
    dec.emitFrame(s7);
    expect(s1.close).toHaveBeenCalledTimes(1);
    expect(s2.close).toHaveBeenCalledTimes(1);
    expect(s3.close).toHaveBeenCalledTimes(1);
    expect(s4.close).toHaveBeenCalledTimes(0);
    expect(s5.close).toHaveBeenCalledTimes(0);
    expect(s6.close).toHaveBeenCalledTimes(0);
    expect(s7.close).toHaveBeenCalledTimes(0);

    for (const expectedFrame of [s4, s5, s6, s7]) {
      flushRaf();
      expect(drawImage).toHaveBeenLastCalledWith(expectedFrame, 0, 0);
      expect(expectedFrame.close).toHaveBeenCalledTimes(1);
    }

    // Bounded VSync warm keep-alive runs 12 empty ticks then goes 0% idle
    expect(rafCallbacks).toHaveLength(1);
    for (let i = 0; i < 12; i++) {
      flushRaf();
    }
    expect(rafCallbacks).toHaveLength(0);

    const metrics = pipeline.getMetrics();
    expect(metrics.renderFps).toBe(6);
    expect(metrics.rafHz).toBeGreaterThanOrEqual(6);
    expect(metrics.maxBurst).toBe(7);
    expect(metrics.width).toBe(1920);
    expect(metrics.height).toBe(1080);
    expect(metrics.lastFrameId).toBe(3);
    // Backlog coalescing before rAF MUST NOT inflate droppedFrames (prevents host ABR false bitrate crush!)
    expect(metrics.droppedFrames).toBe(1); // ONLY the 1 pre-IDR delta drop
    expect(metrics.coalescedFrames).toBe(3); // 3 stale stall-backlog frames trimmed

    pipeline.dispose();
    expect(dec.close).toHaveBeenCalledTimes(1);
  });

  it("reconfigures seamlessly on SPS/resolution change and retries no-preference if prefer-hardware throws", () => {
    failPreferHardware = true;
    const { canvas } = createMockCanvas();
    const pipeline = new WebCodecsVideoPipeline({ canvas });

    pipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS, 1920, 1080));
    const dec = decoders[0]!;
    expect(dec.configuredConfigs).toHaveLength(1);
    expect(dec.configuredConfigs[0]!.codec).toBe("avc1.4d0032");
    expect(dec.configuredConfigs[0]!.hardwareAcceleration).toBe("no-preference");

    // Resolution & SPS profile change on new IDR -> reconfigures cleanly with new avcC
    pipeline.feedFrame(makeIdrFrame(2, SAMPLE_SPS_HIGH, 2560, 1440));
    expect(dec.configuredConfigs).toHaveLength(2);
    expect(dec.configuredConfigs[1]!.codec).toBe("avc1.640033");
    expect(dec.configuredConfigs[1]!.codedWidth).toBe(2560);
    expect(dec.configuredConfigs[1]!.codedHeight).toBe(1440);

    pipeline.dispose();
  });

  it("allows natural 4-frame HW decode pipeline and drops delta frames when decodeQueueSize > 5 to prevent latency buildup", () => {
    const { canvas } = createMockCanvas();
    const onRequestKeyframe = vi.fn();
    const pipeline = new WebCodecsVideoPipeline({
      canvas,
      onRequestKeyframe,
      keyframeRequestIntervalMs: 50,
    });

    pipeline.feedFrame(makeIdrFrame(1));
    const dec = decoders[0]!;
    expect(dec.decodedChunks).toHaveLength(1);

    // Windows D3D11 HW decoders & WAN SCTP retransmit bursts naturally pipeline 4-10 frames -> must NOT trigger false drops
    dec.decodeQueueSize = 8;
    pipeline.feedFrame(makeDeltaFrame(2));
    expect(dec.decodedChunks).toHaveLength(2);
    expect(onRequestKeyframe).not.toHaveBeenCalled();

    // Simulate real decoder congestion (decodeQueueSize = 13 > 12)
    dec.decodeQueueSize = 13;
    pipeline.feedFrame(makeDeltaFrame(3));
    expect(dec.decodedChunks).toHaveLength(2); // Dropped!
    expect(onRequestKeyframe).toHaveBeenCalledTimes(1);
    expect(pipeline.getMetrics().droppedFrames).toBe(1);

    // Even after queue drains, delta frames stay dropped until fresh keyframe arrives
    dec.decodeQueueSize = 0;
    pipeline.feedFrame(makeDeltaFrame(4));
    expect(dec.decodedChunks).toHaveLength(2);
    expect(pipeline.getMetrics().droppedFrames).toBe(2);

    // New IDR arrives -> resumes decoding immediately
    pipeline.feedFrame(makeIdrFrame(5));
    expect(dec.decodedChunks).toHaveLength(3);
    pipeline.feedFrame(makeDeltaFrame(5));
    expect(dec.decodedChunks).toHaveLength(3);

    pipeline.dispose();
  });

  it("self-heals transient VideoDecoder errors via decoder rebuild + IDR request and escalates to onFatalError after repeated failures", () => {
    const { canvas } = createMockCanvas();
    const onFatalError = vi.fn();
    const onRequestKeyframe = vi.fn();
    const pipeline = new WebCodecsVideoPipeline({
      canvas,
      onFatalError,
      onRequestKeyframe,
      maxRecoveriesBeforeFatal: 2,
    });

    pipeline.feedFrame(makeIdrFrame(1));
    const dec1 = decoders[0]!;
    const pendingFrame = createMockVideoFrame(1920, 1080, 16_667);
    dec1.emitFrame(pendingFrame);

    // 1st transient VideoDecoder error -> cleans up frame & broken decoder, requests fresh IDR, NO fatal fallback!
    dec1.emitError("Decoder failure");
    expect(pendingFrame.close).toHaveBeenCalledTimes(1);
    expect(dec1.close).toHaveBeenCalledTimes(1);
    expect(onFatalError).not.toHaveBeenCalled();
    expect(onRequestKeyframe).toHaveBeenCalledTimes(1);
    expect(pipeline.getMetrics().recoveries).toBe(1);

    // Feeding a fresh IDR seamlessly rebuilds VideoDecoder and resumes decoding!
    pipeline.feedFrame(makeIdrFrame(2));
    expect(decoders).toHaveLength(2);
    const dec2 = decoders[1]!;
    expect(dec2.configuredConfigs[0]!.hardwareAcceleration).toBe("prefer-hardware");

    // 2nd transient error switches to no-preference automatically before giving up
    dec2.emitError("Hardware decode session lost");
    expect(onFatalError).not.toHaveBeenCalled();
    expect(pipeline.getMetrics().recoveries).toBe(2);
    pipeline.feedFrame(makeIdrFrame(3));
    expect(decoders).toHaveLength(3);
    const dec3 = decoders[2]!;
    expect(dec3.configuredConfigs[0]!.hardwareAcceleration).toBe("no-preference");

    // 3rd error within 15s exceeds maxRecoveriesBeforeFatal (2) -> escalates cleanly to onFatalError
    dec3.emitError("Persistent decode failure");
    expect(onFatalError).toHaveBeenCalledTimes(1);
    expect(onFatalError.mock.calls[0]![0]).toContain("Persistent decode failure");

    // Subsequent frames are ignored safely after fatal error
    pipeline.feedFrame(makeIdrFrame(4));
    expect(decoders).toHaveLength(3);

    // Missing Canvas 2D context also triggers onFatalError cleanly so caller falls back to WebRTC
    const nullCtxCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => null),
    } as unknown as HTMLCanvasElement;
    const onCtxError = vi.fn();
    const brokenPipeline = new WebCodecsVideoPipeline({
      canvas: nullCtxCanvas,
      onFatalError: onCtxError,
    });
    brokenPipeline.feedFrame(makeIdrFrame(3));
    expect(onCtxError).toHaveBeenCalledTimes(1);
    expect(onCtxError.mock.calls[0]![0]).toContain("Canvas 2D context");
  });

  it("blocks orphaned delta frames on frameId discontinuity and builds ISO hvcC description for HEVC", () => {
    const { canvas } = createMockCanvas();
    const onRequestKeyframe = vi.fn();
    const pipeline = new WebCodecsVideoPipeline({ canvas, onRequestKeyframe, keyframeRequestIntervalMs: 50 });

    // Sequence gap guard: IDR #1 -> delta #2 OK -> delta #4 (missing #3!) MUST be blocked + request IDR
    pipeline.feedFrame(makeIdrFrame(1));
    pipeline.feedFrame(makeDeltaFrame(2));
    const dec = decoders[0]!;
    expect(dec.decodedChunks).toHaveLength(2);

    pipeline.feedFrame(makeDeltaFrame(4));
    expect(dec.decodedChunks).toHaveLength(2); // Orphaned P-frame NOT fed to VideoDecoder!
    expect(onRequestKeyframe).toHaveBeenCalledTimes(1);
    expect(pipeline.getMetrics().droppedFrames).toBe(1);

    // Build realistic HEVC VPS (32), SPS (33, Main L5.0 = 150, compat 0x60000000, constraint 0x90), PPS (34), IDR (19)
    const hevcVps = new Uint8Array([0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x01, 0x60]);
    const hevcSps = new Uint8Array([
      0x42, 0x01, // NAL header (type 33)
      0x01, // vps_id=0, max_sub_layers=0, temporal_nesting=1
      0x01, // profile_space=0, tier=0 (L), profile_idc=1 (Main)
      0x60, 0x00, 0x00, 0x00, // profile_compatibility_flags -> reversed = 6
      0x90, 0x00, 0x00, 0x00, 0x00, 0x00, // constraint_indicator_flags -> 90
      0x96, // level_idc = 150 (Level 5.0)
      0xaa, 0xbb,
    ]);
    const hevcPps = new Uint8Array([0x44, 0x01, 0xc1, 0x72, 0xb4, 0x62, 0x40]);
    const hevcIdr = new Uint8Array([0x26, 0x01, 0xaf, 0x11, 0x22]);

    const extractedHevc = extractHevcParamSets([hevcVps, hevcSps, hevcPps, hevcIdr]);
    expect(extractedHevc.hasIdr).toBe(true);
    expect(extractedHevc.vps).toEqual(hevcVps);
    expect(extractedHevc.sps).toEqual(hevcSps);
    expect(extractedHevc.pps).toEqual(hevcPps);
    expect(extractedHevc.vclNalus).toEqual([hevcIdr]);

    expect(codecStringFromHevcSps(hevcSps)).toBe("hvc1.1.6.L150.90");
    const hvcC = buildHvcCDescription(hevcVps, hevcSps, hevcPps);
    expect(hvcC[0]).toBe(0x01); // configurationVersion
    expect(hvcC[21]).toBe(0x0f); // lengthSizeMinusOne = 3 (4-byte lengths)
    expect(hvcC[22]).toBe(0x03); // 3 arrays: VPS, SPS, PPS

    pipeline.feedFrame({
      codec: "hevc",
      isKeyFrame: true,
      isAnnexB: true,
      width: 3008,
      height: 1692,
      frameId: 5,
      timestampUs: 5 * 16_667,
      data: concatBytes(SC4, hevcVps, SC4, hevcSps, SC4, hevcPps, SC4, hevcIdr),
    });

    const latestCfg = dec.configuredConfigs[dec.configuredConfigs.length - 1]!;
    expect(latestCfg.codec).toBe("hvc1.1.6.L150.90");
    expect(latestCfg.description).toBeInstanceOf(Uint8Array);
    expect((latestCfg.description as Uint8Array)[0]).toBe(0x01);
    expect(dec.decodedChunks).toHaveLength(3);
    expect(dec.decodedChunks[2]!.type).toBe("key");

    pipeline.dispose();
  });

  it("falls back to annexb format when H.264 IDR has no inline SPS/PPS and supports HEVC", () => {
    const { canvas } = createMockCanvas();
    const pipeline = new WebCodecsVideoPipeline({ canvas });

    // H.264 IDR without SPS/PPS -> annexb fallback
    pipeline.feedFrame({
      codec: "h264",
      isKeyFrame: true,
      isAnnexB: true,
      width: 1280,
      height: 720,
      frameId: 1,
      timestampUs: 1000,
      data: concatBytes(SC4, SAMPLE_IDR),
    });
    const dec = decoders[0]!;
    expect((dec.configuredConfigs[0] as VideoDecoderConfig & { avc?: { format: string } }).avc?.format).toBe("annexb");

    // HEVC keyframe switches cleanly to hvc1
    pipeline.feedFrame({
      codec: "hevc",
      isKeyFrame: true,
      isAnnexB: true,
      width: 1920,
      height: 1080,
      frameId: 2,
      timestampUs: 2000,
      data: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf]),
    });
    expect(dec.configuredConfigs[1]!.codec).toBe("hvc1.1.6.L120.90");

    pipeline.dispose();
  });

  it("uses zero-copy WebGL2 GPU texture upload when available and cleans up GL resources on dispose", () => {
    const texImage2D = vi.fn();
    const drawArrays = vi.fn();
    const viewport = vi.fn();
    const deleteTexture = vi.fn();
    const deleteProgram = vi.fn();
    const uniform1f = vi.fn();
    const listeners = new Map<string, EventListener>();

    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR: 0x2601,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      TRIANGLE_STRIP: 0x0005,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => ({ id: "prog" })),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      deleteProgram,
      createTexture: vi.fn(() => ({ id: "tex" })),
      deleteTexture,
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      getUniformLocation: vi.fn((_prog: unknown, name: string) => ({ id: name })),
      uniform1i: vi.fn(),
      uniform1f,
      viewport,
      texImage2D,
      drawArrays,
    };

    const getContext = vi.fn((type: string) => (type === "webgl2" ? mockGl : null));
    const canvas = {
      width: 0,
      height: 0,
      getContext,
      addEventListener: vi.fn((type: string, cb: EventListener) => listeners.set(type, cb)),
      removeEventListener: vi.fn((type: string) => listeners.delete(type)),
    } as unknown as HTMLCanvasElement;

    const pipeline = new WebCodecsVideoPipeline({ canvas });
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(getContext).toHaveBeenCalledWith("webgl2", expect.objectContaining({ alpha: false, powerPreference: "high-performance" }));

    pipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 3008, 1692));
    const dec = decoders[0]!;
    const frame = createMockVideoFrame(3008, 1692, 16_667);
    dec.emitFrame(frame);
    flushRaf();

    expect(canvas.width).toBe(3008);
    expect(canvas.height).toBe(1692);
    expect(viewport).toHaveBeenCalledWith(0, 0, 3008, 1692);
    expect(uniform1f).toHaveBeenCalledWith({ id: "u_sharpness" }, expect.any(Number));
    expect(texImage2D).toHaveBeenCalledWith(mockGl.TEXTURE_2D, 0, mockGl.RGBA, mockGl.RGBA, mockGl.UNSIGNED_BYTE, frame);
    expect(drawArrays).toHaveBeenCalledWith(mockGl.TRIANGLE_STRIP, 0, 4);
    expect(frame.close).toHaveBeenCalledTimes(1);

    // Context lost prevents GL calls without throwing fatal error
    const lostEvt = { preventDefault: vi.fn() } as unknown as Event;
    listeners.get("webglcontextlost")?.(lostEvt);
    expect(lostEvt.preventDefault).toHaveBeenCalledTimes(1);
    const frameDuringLost = createMockVideoFrame(3008, 1692, 33_334);
    dec.emitFrame(frameDuringLost);
    flushRaf();
    expect(texImage2D).toHaveBeenCalledTimes(1);
    expect(frameDuringLost.close).toHaveBeenCalledTimes(1);

    pipeline.dispose();
    expect(deleteTexture).toHaveBeenCalledTimes(1);
    expect(deleteProgram).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it("captures a non-black PNG snapshot directly from the live VideoFrame on demand", async () => {
    const { canvas } = createMockCanvas();
    const fakeBlob = new Blob(["fake-png-bytes"], { type: "image/png" });
    const offscreenDrawImage = vi.fn();
    const mockOffscreenCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: offscreenDrawImage })),
      toBlob: vi.fn((cb: (b: Blob | null) => void) => cb(fakeBlob)),
    };
    const origDocument = globalThis.document;
    vi.stubGlobal("document", {
      createElement: vi.fn((tag: string) => (tag === "canvas" ? mockOffscreenCanvas : null)),
    });

    try {
      const pipeline = new WebCodecsVideoPipeline({ canvas });
      pipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 1920, 1080));
      const dec = decoders[0]!;

      const snapPromise = pipeline.captureSnapshotBlob({ mime: "image/png", timeoutMs: 500 });
      const frame = createMockVideoFrame(1920, 1080, 16_667);
      dec.emitFrame(frame);
      flushRaf();

      const blob = await snapPromise;
      expect(blob).toBe(fakeBlob);
      expect(offscreenDrawImage).toHaveBeenCalledWith(frame, 0, 0, 1920, 1080);
      expect(frame.close).toHaveBeenCalledTimes(1);
      pipeline.dispose();
    } finally {
      if (origDocument !== undefined) {
        vi.stubGlobal("document", origDocument);
      }
    }
  });

  it("preserves full 2x physical Retina backing buffer on Mac desktop viewing 4K, while capping mobile 3x DPR backing pixels", () => {
    const createGlHarness = (clientWidth: number, clientHeight: number) => {
      const viewport = vi.fn();
      const uniform1f = vi.fn();
      const mockGl = {
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        TEXTURE0: 0x84c0,
        TEXTURE_2D: 0x0de1,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        CLAMP_TO_EDGE: 0x812f,
        LINEAR: 0x2601,
        RGBA: 0x1908,
        UNSIGNED_BYTE: 0x1401,
        TRIANGLE_STRIP: 0x0005,
        createShader: vi.fn(() => ({})),
        shaderSource: vi.fn(),
        compileShader: vi.fn(),
        getShaderParameter: vi.fn(() => true),
        deleteShader: vi.fn(),
        createProgram: vi.fn(() => ({ id: "prog" })),
        attachShader: vi.fn(),
        linkProgram: vi.fn(),
        getProgramParameter: vi.fn(() => true),
        deleteProgram: vi.fn(),
        createTexture: vi.fn(() => ({ id: "tex" })),
        deleteTexture: vi.fn(),
        useProgram: vi.fn(),
        activeTexture: vi.fn(),
        bindTexture: vi.fn(),
        texParameteri: vi.fn(),
        getUniformLocation: vi.fn((_prog: unknown, name: string) => ({ id: name })),
        uniform1i: vi.fn(),
        uniform1f,
        viewport,
        texImage2D: vi.fn(),
        drawArrays: vi.fn(),
      };
      const canvas = {
        width: 0,
        height: 0,
        clientWidth,
        clientHeight,
        getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLCanvasElement;
      return { canvas, viewport, uniform1f };
    };

    const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    const origMatchMedia = window.matchMedia;
    const origUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");

    try {
      // (a) Desktop MacBook Pro Retina (CSS 1504x846 @ 2x -> 3008x1692 physical) viewing Windows 4K 3840x2160
      Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
      window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36",
        configurable: true,
      });

      const desktop = createGlHarness(1504, 846);
      const desktopPipeline = new WebCodecsVideoPipeline({ canvas: desktop.canvas });
      desktopPipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 3840, 2160));
      decoders[decoders.length - 1]!.emitFrame(createMockVideoFrame(3840, 2160, 16_667));
      flushRaf();

      expect(desktop.canvas.width).toBe(3008);
      expect(desktop.canvas.height).toBe(1692);
      expect(desktop.viewport).toHaveBeenCalledWith(0, 0, 3008, 1692);
      expect(desktop.uniform1f).toHaveBeenCalledWith({ id: "u_bicubic" }, 1.0);
      desktopPipeline.dispose();

      // (b) Mobile iPhone 3x DPR (pointer: coarse) in landscape (844x390) viewing 1080p keeps full 1920x1080 native pixels
      Object.defineProperty(window, "devicePixelRatio", { value: 3, configurable: true });
      window.matchMedia = vi.fn((q: string) => ({ matches: q === "(pointer: coarse)" }) as MediaQueryList);
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
        configurable: true,
      });

      const mobileLandscape = createGlHarness(844, 390);
      const mobileLandscapePipeline = new WebCodecsVideoPipeline({ canvas: mobileLandscape.canvas });
      mobileLandscapePipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 1920, 1080));
      decoders[decoders.length - 1]!.emitFrame(createMockVideoFrame(1920, 1080, 16_667));
      flushRaf();

      expect(mobileLandscape.canvas.width).toBe(1920);
      expect(mobileLandscape.canvas.height).toBe(1080);
      expect(mobileLandscape.viewport).toHaveBeenCalledWith(0, 0, 1920, 1080);
      mobileLandscapePipeline.dispose();

      // (c) Mobile iPhone 3x DPR in portrait (390x844) viewing 4K: renders full 3x physical Retina pixels (1170x658)
      // at 1x zoom, AND instantaneously expands + redraws from existing GPU texture up to 3840x2160 when zoomed 4x!
      const mobilePortrait = createGlHarness(390, 844);
      const mobilePortraitPipeline = new WebCodecsVideoPipeline({ canvas: mobilePortrait.canvas });
      mobilePortraitPipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 3840, 2160));
      decoders[decoders.length - 1]!.emitFrame(createMockVideoFrame(3840, 2160, 16_667));
      flushRaf();

      expect(mobilePortrait.canvas.width).toBe(1170);
      expect(mobilePortrait.canvas.height).toBe(658);

      // Pinch-zooming 2x on a completely static screen immediately resizes & redraws to 2340x1316 without waiting for a new frame
      mobilePortraitPipeline.setZoomScale(2, true);
      expect(mobilePortrait.canvas.width).toBe(2340);
      expect(mobilePortrait.canvas.height).toBe(1316);
      expect(mobilePortrait.viewport).toHaveBeenLastCalledWith(0, 0, 2340, 1316);

      // Zooming 3.5x unlocks full 1:1 native 4K 3840x2160 pixels with CAS sharpening
      mobilePortraitPipeline.setZoomScale(3.5, true);
      expect(mobilePortrait.canvas.width).toBe(3840);
      expect(mobilePortrait.canvas.height).toBe(2160);
      expect(mobilePortrait.uniform1f).toHaveBeenLastCalledWith({ id: "u_bicubic" }, 0.0);
      mobilePortraitPipeline.dispose();

      // (d) Mobile 2D canvas fallback preserves full native decoded pixels (never shrinks bitmap before CSS zoom)
      const drawImage2d = vi.fn();
      const canvas2d = {
        width: 0,
        height: 0,
        clientWidth: 390,
        clientHeight: 844,
        getContext: vi.fn((type: string) => (type === "2d" ? { drawImage: drawImage2d } : null)),
      } as unknown as HTMLCanvasElement;
      const mobile2dPipeline = new WebCodecsVideoPipeline({ canvas: canvas2d });
      mobile2dPipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 1920, 1080));
      const frame2d = createMockVideoFrame(1920, 1080, 16_667);
      decoders[decoders.length - 1]!.emitFrame(frame2d);
      flushRaf();

      expect(canvas2d.width).toBe(1920);
      expect(canvas2d.height).toBe(1080);
      expect(drawImage2d).toHaveBeenCalledWith(frame2d, 0, 0);
      mobile2dPipeline.dispose();
    } finally {
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      window.matchMedia = origMatchMedia;
      if (origUa) Object.defineProperty(navigator, "userAgent", origUa);
    }
  });

  it("caches viewport size to eliminate 60Hz clientWidth/clientHeight layout reads, updates immediately via setViewportSize, and eliminates redundant WebGL state churn", () => {
    const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    const origMatchMedia = window.matchMedia;
    const origUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");

    try {
      Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
      window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/131.0.0.0",
        configurable: true,
      });

      let widthReads = 0;
      let heightReads = 0;
      let backingCssW = 1504;
      let backingCssH = 846;

      const useProgram = vi.fn();
      const activeTexture = vi.fn();
      const bindTexture = vi.fn();
      const viewport = vi.fn();
      const uniform1f = vi.fn();
      const texImage2D = vi.fn();
      const drawArrays = vi.fn();
      const mockGl = {
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        TEXTURE0: 0x84c0,
        TEXTURE_2D: 0x0de1,
        TEXTURE_WRAP_S: 0x2802,
        TEXTURE_WRAP_T: 0x2803,
        TEXTURE_MIN_FILTER: 0x2801,
        TEXTURE_MAG_FILTER: 0x2800,
        CLAMP_TO_EDGE: 0x812f,
        LINEAR: 0x2601,
        RGBA: 0x1908,
        UNSIGNED_BYTE: 0x1401,
        TRIANGLE_STRIP: 0x0005,
        createShader: vi.fn(() => ({})),
        shaderSource: vi.fn(),
        compileShader: vi.fn(),
        getShaderParameter: vi.fn(() => true),
        deleteShader: vi.fn(),
        createProgram: vi.fn(() => ({ id: "prog" })),
        attachShader: vi.fn(),
        linkProgram: vi.fn(),
        getProgramParameter: vi.fn(() => true),
        deleteProgram: vi.fn(),
        createTexture: vi.fn(() => ({ id: "tex" })),
        deleteTexture: vi.fn(),
        useProgram,
        activeTexture,
        bindTexture,
        texParameteri: vi.fn(),
        getUniformLocation: vi.fn((_prog: unknown, name: string) => ({ id: name })),
        uniform1i: vi.fn(),
        uniform1f,
        viewport,
        texImage2D,
        drawArrays,
      };

      const canvas = {
        width: 0,
        height: 0,
        get clientWidth() {
          widthReads += 1;
          return backingCssW;
        },
        get clientHeight() {
          heightReads += 1;
          return backingCssH;
        },
        getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLCanvasElement;

      const pipeline = new WebCodecsVideoPipeline({ canvas });
      // Seed viewport size from ResizeObserver -> zero layout reads on frame 1..N!
      pipeline.setViewportSize(1504, 846);
      expect(widthReads).toBe(0);
      expect(heightReads).toBe(0);

      // Reset init GL binding call counts to observe steady-state 60Hz frame churn
      useProgram.mockClear();
      activeTexture.mockClear();
      bindTexture.mockClear();

      pipeline.feedFrame(makeIdrFrame(1, SAMPLE_SPS_HIGH, 3840, 2160));
      const dec = decoders[decoders.length - 1]!;
      for (let i = 1; i <= 5; i++) {
        dec.emitFrame(createMockVideoFrame(3840, 2160, i * 16_667));
        flushRaf();
      }

      // Zero DOM layout reads across 5 rendered frames!
      expect(widthReads).toBe(0);
      expect(heightReads).toBe(0);
      expect(canvas.width).toBe(3008);
      expect(canvas.height).toBe(1692);

      // Steady-state GL calls: zero redundant useProgram/activeTexture/bindTexture,
      // viewport set once, uniforms set once, while all 5 frames uploaded & drawn
      expect(useProgram).toHaveBeenCalledTimes(0);
      expect(activeTexture).toHaveBeenCalledTimes(0);
      expect(bindTexture).toHaveBeenCalledTimes(0);
      expect(viewport).toHaveBeenCalledTimes(1);
      expect(uniform1f).toHaveBeenCalledTimes(2); // u_sharpness + u_bicubic once
      expect(texImage2D).toHaveBeenCalledTimes(5);
      expect(drawArrays).toHaveBeenCalledTimes(5);

      // setViewportSize immediately resizes & redraws from existing GPU texture without reading DOM getters
      pipeline.setViewportSize(1920, 1080);
      expect(widthReads).toBe(0);
      expect(heightReads).toBe(0);
      expect(canvas.width).toBe(3840);
      expect(canvas.height).toBe(2160);
      expect(viewport).toHaveBeenLastCalledWith(0, 0, 3840, 2160);
      expect(uniform1f).toHaveBeenLastCalledWith({ id: "u_bicubic" }, 0.0);
      expect(drawArrays).toHaveBeenCalledTimes(6);

      // refreshViewportSize re-reads clientWidth/clientHeight into cache and redraws
      backingCssW = 1280;
      backingCssH = 720;
      pipeline.refreshViewportSize();
      expect(widthReads).toBe(1);
      expect(heightReads).toBe(1);
      expect(canvas.width).toBe(2560);
      expect(canvas.height).toBe(1440);
      expect(drawArrays).toHaveBeenCalledTimes(7);

      // Subsequent frames continue using the refreshed cache with zero layout reads
      dec.emitFrame(createMockVideoFrame(3840, 2160, 6 * 16_667));
      flushRaf();
      expect(widthReads).toBe(1);
      expect(heightReads).toBe(1);

      pipeline.dispose();
    } finally {
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      window.matchMedia = origMatchMedia;
      if (origUa) Object.defineProperty(navigator, "userAgent", origUa);
    }
  });
});

describe("computeCanvasBackingScale & detectMobileViewport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps exact desktop DPR clamped to [1, 3] regardless of CSS/video dimensions", () => {
    // MacBook Pro Retina 2x viewing 4K
    expect(
      computeCanvasBackingScale({
        rawDpr: 2,
        isMobileViewport: false,
        cssWidth: 1504,
        cssHeight: 846,
        videoWidth: 3840,
        videoHeight: 2160,
      }),
    ).toBe(2);

    // 3x desktop monitor stays 3x; >3 clamps to 3; <1 or NaN clamps to 1
    expect(
      computeCanvasBackingScale({
        rawDpr: 3,
        isMobileViewport: false,
        cssWidth: 1280,
        cssHeight: 720,
        videoWidth: 3840,
        videoHeight: 2160,
      }),
    ).toBe(3);
    expect(
      computeCanvasBackingScale({
        rawDpr: 4,
        isMobileViewport: false,
        cssWidth: 1280,
        cssHeight: 720,
        videoWidth: 3840,
        videoHeight: 2160,
      }),
    ).toBe(3);
    expect(
      computeCanvasBackingScale({
        rawDpr: 0.75,
        isMobileViewport: false,
        cssWidth: 1280,
        cssHeight: 720,
        videoWidth: 1920,
        videoHeight: 1080,
      }),
    ).toBe(1);
    expect(
      computeCanvasBackingScale({
        rawDpr: Number.NaN,
        isMobileViewport: false,
        cssWidth: 1280,
        cssHeight: 720,
        videoWidth: 1920,
        videoHeight: 1080,
      }),
    ).toBe(1);
  });

  it("preserves full native mobile Retina DPR and multiplies by pinch zoomScale for crisp zoomed text", () => {
    // iPhone 3x portrait at 1x zoom keeps full 3x Retina DPR (never crushed to 1.28x or 2x)
    expect(
      computeCanvasBackingScale({
        rawDpr: 3,
        isMobileViewport: true,
        cssWidth: 390,
        cssHeight: 844,
        videoWidth: 1920,
        videoHeight: 1080,
      }),
    ).toBe(3);

    // Pinch-zooming 2.5x scales backing factor cleanly (clamped up to 8x)
    expect(
      computeCanvasBackingScale({
        rawDpr: 3,
        isMobileViewport: true,
        cssWidth: 390,
        cssHeight: 844,
        videoWidth: 3840,
        videoHeight: 2160,
        zoomScale: 2.5,
      }),
    ).toBe(7.5);

    // Extreme zoom clamps cleanly at 8x * dpr
    expect(
      computeCanvasBackingScale({
        rawDpr: 3,
        isMobileViewport: true,
        cssWidth: 390,
        cssHeight: 844,
        videoWidth: 3840,
        videoHeight: 2160,
        zoomScale: 20,
      }),
    ).toBe(24);

    // Mobile device with native 1.5x DPR stays at 1.5x at 1x zoom
    expect(
      computeCanvasBackingScale({
        rawDpr: 1.5,
        isMobileViewport: true,
        cssWidth: 844,
        cssHeight: 390,
        videoWidth: 3840,
        videoHeight: 2160,
      }),
    ).toBe(1.5);
  });

  it("detects mobile viewports via coarse pointer media query or mobile user agent", () => {
    const origMatchMedia = window.matchMedia;
    const origUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    try {
      window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36",
        configurable: true,
      });
      expect(detectMobileViewport()).toBe(false);

      window.matchMedia = vi.fn((q: string) => ({ matches: q === "(pointer: coarse)" }) as MediaQueryList);
      expect(detectMobileViewport()).toBe(true);

      window.matchMedia = vi.fn(() => ({ matches: false }) as MediaQueryList);
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile",
        configurable: true,
      });
      expect(detectMobileViewport()).toBe(true);
    } finally {
      window.matchMedia = origMatchMedia;
      if (origUa) Object.defineProperty(navigator, "userAgent", origUa);
    }
  });
});
