// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopEncodedVideoFrame } from "@memento/core";
import {
  WEBCODECS_WORKER_SOURCE,
  WebCodecsWorkerPipeline,
  canUseWebCodecsWorker,
} from "../src/lib/remote-desktop/webcodecs-worker-pipeline";

const SC4 = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
const SAMPLE_SPS_HIGH = new Uint8Array([0x67, 0x64, 0x00, 0x33, 0xac, 0xd9, 0x40, 0x50]);
const SAMPLE_PPS = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
const SAMPLE_IDR = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x33]);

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

describe("canUseWebCodecsWorker", () => {
  const origUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");
  const origTransfer = Object.getOwnPropertyDescriptor(
    HTMLCanvasElement.prototype,
    "transferControlToOffscreen",
  );

  function stubSupportedEnv(userAgent: string) {
    vi.stubGlobal("Worker", class FakeWorker {});
    vi.stubGlobal("OffscreenCanvas", class FakeOffscreenCanvas {});
    vi.stubGlobal("VideoDecoder", class FakeVideoDecoder {});
    vi.stubGlobal("Blob", Blob);
    Object.defineProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen", {
      value: vi.fn(),
      configurable: true,
    });
    Object.defineProperty(navigator, "userAgent", {
      value: userAgent,
      configurable: true,
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (origUa) Object.defineProperty(navigator, "userAgent", origUa);
    if (origTransfer) {
      Object.defineProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen", origTransfer);
    } else {
      delete (HTMLCanvasElement.prototype as { transferControlToOffscreen?: unknown })
        .transferControlToOffscreen;
    }
  });

  it("returns true on Chromium desktop, Android Chrome, Edge, and Firefox when all APIs are supported", () => {
    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    );
    expect(canUseWebCodecsWorker()).toBe(true);

    stubSupportedEnv(
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    );
    expect(canUseWebCodecsWorker()).toBe(true);

    stubSupportedEnv(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    );
    expect(canUseWebCodecsWorker()).toBe(true);

    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:132.0) Gecko/20100101 Firefox/132.0",
    );
    expect(canUseWebCodecsWorker()).toBe(true);
  });

  it("returns false on macOS Safari, iOS Safari, iOS Chrome (WKWebView), and iPadOS Safari", () => {
    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    );
    expect(canUseWebCodecsWorker()).toBe(false);

    stubSupportedEnv(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    );
    expect(canUseWebCodecsWorker()).toBe(false);

    stubSupportedEnv(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1",
    );
    expect(canUseWebCodecsWorker()).toBe(false);

    stubSupportedEnv(
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    );
    expect(canUseWebCodecsWorker()).toBe(false);
  });

  it("returns false when required APIs (Worker, OffscreenCanvas, transferControlToOffscreen, VideoDecoder) are missing", () => {
    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    );
    vi.stubGlobal("Worker", undefined);
    expect(canUseWebCodecsWorker()).toBe(false);

    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    );
    vi.stubGlobal("OffscreenCanvas", undefined);
    expect(canUseWebCodecsWorker()).toBe(false);

    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    );
    vi.stubGlobal("VideoDecoder", undefined);
    expect(canUseWebCodecsWorker()).toBe(false);

    stubSupportedEnv(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    );
    delete (HTMLCanvasElement.prototype as { transferControlToOffscreen?: unknown })
      .transferControlToOffscreen;
    expect(canUseWebCodecsWorker()).toBe(false);
  });
});

describe("WebCodecsWorkerPipeline", () => {
  interface PostedEntry {
    data: Record<string, unknown>;
    transfer?: Transferable[];
  }

  let workers: MockWorker[];
  let createObjectUrlSpy: ReturnType<typeof vi.fn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;

  class MockWorker {
    public onmessage: ((ev: MessageEvent) => void) | null = null;
    public onerror: ((ev: ErrorEvent) => void) | null = null;
    public onmessageerror: ((ev: MessageEvent) => void) | null = null;
    public readonly posted: PostedEntry[] = [];
    public readonly terminate = vi.fn();
    public readonly url: string;

    constructor(url: string) {
      this.url = url;
      workers.push(this);
    }

    public postMessage = vi.fn((data: Record<string, unknown>, transfer?: Transferable[]) => {
      this.posted.push({ data, transfer });
    });

    public emit(data: Record<string, unknown>) {
      this.onmessage?.({ data } as MessageEvent);
    }

    public emitError(message: string) {
      this.onerror?.({ message } as ErrorEvent);
    }
  }

  function createTransferCanvas(clientWidth = 1504, clientHeight = 846) {
    const offscreen = { id: "mock-offscreen" } as unknown as OffscreenCanvas;
    const transferControlToOffscreen = vi.fn(() => offscreen);
    const canvas = {
      width: 0,
      height: 0,
      clientWidth,
      clientHeight,
      transferControlToOffscreen,
    } as unknown as HTMLCanvasElement;
    return { canvas, offscreen, transferControlToOffscreen };
  }

  beforeEach(() => {
    workers = [];
    createObjectUrlSpy = vi.fn(() => "blob:mock-webcodecs-worker");
    revokeObjectUrlSpy = vi.fn();
    vi.stubGlobal("Worker", MockWorker);
    vi.spyOn(URL, "createObjectURL").mockImplementation(createObjectUrlSpy as unknown as typeof URL.createObjectURL);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeObjectUrlSpy as unknown as typeof URL.revokeObjectURL);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("transfers OffscreenCanvas on init, revokes Blob URL on ready, and uses zero-copy Transferable in feedFrame", () => {
    const { canvas, offscreen, transferControlToOffscreen } = createTransferCanvas(1504, 846);
    const onDimensionsChange = vi.fn();
    const onRequestKeyframe = vi.fn();

    const pipeline = new WebCodecsWorkerPipeline({
      canvas,
      sharpness: 0.85,
      zoomScale: 2,
      onDimensionsChange,
      onRequestKeyframe,
    });

    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(transferControlToOffscreen).toHaveBeenCalledTimes(1);
    expect(workers).toHaveLength(1);
    const worker = workers[0]!;
    expect(worker.posted).toHaveLength(1);
    expect(worker.posted[0]!.data).toMatchObject({
      type: "init",
      canvas: offscreen,
      cssWidth: 1504,
      cssHeight: 846,
      zoomScale: 2,
      sharpness: 0.85,
    });
    expect(worker.posted[0]!.transfer).toEqual([offscreen]);

    // Worker ready revokes Blob URL cleanly
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled();
    worker.emit({ type: "ready" });
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:mock-webcodecs-worker");

    // Standalone Uint8Array -> transferred zero-copy (exact same ArrayBuffer instance!)
    const standaloneBytes = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
    const standaloneBuf = standaloneBytes.buffer;
    const frame1: RemoteDesktopEncodedVideoFrame = {
      codec: "h264",
      isKeyFrame: true,
      isAnnexB: true,
      width: 3840,
      height: 2160,
      frameId: 10,
      timestampUs: 16_667,
      data: standaloneBytes,
    };
    pipeline.feedFrame(frame1);
    const msg1 = worker.posted[1]!;
    expect(msg1.data).toMatchObject({ type: "frame", frameId: 10, codec: "h264", isKeyFrame: true });
    expect(msg1.data.buffer).toBe(standaloneBuf);
    expect(msg1.transfer).toEqual([standaloneBuf]);
    expect(pipeline.getMetrics().lastFrameId).toBe(10);

    // Subarray view into a larger backing buffer -> sliced once into standalone transferable ArrayBuffer
    const sharedBuf = new Uint8Array([0xaa, 0xbb, 0x00, 0x00, 0x01, 0x41, 0x9a, 0xcc]);
    const subView = sharedBuf.subarray(2, 7);
    pipeline.feedFrame({
      codec: "h264",
      isKeyFrame: false,
      isAnnexB: true,
      width: 3840,
      height: 2160,
      frameId: 11,
      timestampUs: 33_334,
      data: subView,
    });
    const msg2 = worker.posted[2]!;
    const transferredBuf = msg2.data.buffer as ArrayBuffer;
    expect(transferredBuf).not.toBe(sharedBuf.buffer);
    expect(transferredBuf.byteLength).toBe(5);
    expect(Array.from(new Uint8Array(transferredBuf))).toEqual([0x00, 0x00, 0x01, 0x41, 0x9a]);
    expect(msg2.transfer).toEqual([transferredBuf]);

    // Viewport, zoom, sharpness controls forward to worker
    pipeline.setZoomScale(3.5, true);
    expect(worker.posted[3]!.data).toEqual({ type: "zoom", zoomScale: 3.5, commit: true });

    pipeline.setViewportSize(1920, 1080);
    expect(worker.posted[4]!.data).toMatchObject({ type: "viewport", cssWidth: 1920, cssHeight: 1080 });

    pipeline.setSharpness(0);
    expect(worker.posted[5]!.data).toEqual({ type: "sharpness", sharpness: 0 });

    // Worker metrics, dimensions, configured, keyframe sync back to main thread
    worker.emit({ type: "configured", configured: true });
    expect(pipeline.isConfigured()).toBe(true);

    worker.emit({ type: "dimensions", width: 3840, height: 2160, configured: true });
    expect(onDimensionsChange).toHaveBeenCalledWith(3840, 2160);
    expect(pipeline.getMetrics().width).toBe(3840);
    expect(pipeline.getMetrics().height).toBe(2160);

    worker.emit({
      type: "metrics",
      configured: true,
      metrics: {
        renderFps: 60,
        decodeMs: 2.3,
        queueSize: 1,
        droppedFrames: 0,
        coalescedFrames: 2,
        recoveries: 0,
        width: 3840,
        height: 2160,
        lastFrameId: 11,
        rafHz: 120,
        maxBurst: 3,
      },
    });
    expect(pipeline.getMetrics()).toEqual({
      renderFps: 60,
      decodeMs: 2.3,
      queueSize: 1,
      droppedFrames: 0,
      coalescedFrames: 2,
      recoveries: 0,
      width: 3840,
      height: 2160,
      lastFrameId: 11,
      rafHz: 120,
      maxBurst: 3,
    });

    worker.emit({ type: "keyframe" });
    expect(onRequestKeyframe).toHaveBeenCalledTimes(1);

    // Clean idempotent dispose
    pipeline.dispose();
    expect(pipeline.isDisposed()).toBe(true);
    expect(pipeline.isConfigured()).toBe(false);
    expect(worker.posted[worker.posted.length - 1]!.data).toEqual({ type: "dispose" });
    expect(worker.terminate).toHaveBeenCalledTimes(1);

    // Second dispose is a safe no-op
    pipeline.dispose();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("resolves captureSnapshotBlob from worker and handles fatal error & dispose cleanup", async () => {
    const { canvas } = createTransferCanvas(1280, 720);
    const onFatalError = vi.fn();
    const pipeline = new WebCodecsWorkerPipeline({ canvas, onFatalError });
    const worker = workers[0]!;

    const fakeBlob = new Blob(["png-data"], { type: "image/png" });
    const snapPromise = pipeline.captureSnapshotBlob({ mime: "image/png", quality: 0.9, timeoutMs: 400 });
    const snapReq = worker.posted[1]!.data;
    expect(snapReq).toMatchObject({ type: "snapshot", mime: "image/png", quality: 0.9, timeoutMs: 400 });

    worker.emit({ type: "snapshot", id: snapReq.id, blob: fakeBlob });
    expect(await snapPromise).toBe(fakeBlob);

    // Pending snapshot resolves cleanly to null when worker hits fatal error
    const pendingSnap = pipeline.captureSnapshot({ mime: "image/jpeg", timeoutMs: 400 });
    worker.emit({ type: "fatal", message: "GPU decode failed permanently" });
    expect(await pendingSnap).toBeNull();
    expect(onFatalError).toHaveBeenCalledTimes(1);
    expect(onFatalError).toHaveBeenCalledWith("GPU decode failed permanently");
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:mock-webcodecs-worker");

    // Further frames or snapshots after fatal are safely ignored
    expect(await pipeline.captureSnapshotBlob()).toBeNull();
    pipeline.feedFrame({
      codec: "h264",
      isKeyFrame: true,
      isAnnexB: true,
      width: 1920,
      height: 1080,
      frameId: 1,
      timestampUs: 0,
      data: new Uint8Array([0, 0, 0, 1, 0x65]),
    });
    expect(worker.posted).toHaveLength(4); // init, snapshot1, snapshot2, dispose
  });

  it("executes WEBCODECS_WORKER_SOURCE end-to-end (H.264 avcC decode, WebGL2 4K->Retina Catmull-Rom, instant zoom redraw, snapshot convertToBlob, and dispose)", async () => {
    const outbound: Array<Record<string, unknown>> = [];
    const rafQueue: Array<() => void> = [];
    const createdDecoders: Array<{
      state: string;
      decodeQueueSize: number;
      configured: Array<Record<string, unknown>>;
      decoded: Array<Record<string, unknown>>;
      output: (frame: Record<string, unknown>) => void;
      error: (err: Error) => void;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeChunk {
      public readonly type: string;
      public readonly timestamp: number;
      public readonly data: Uint8Array;
      constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    }

    class FakeDecoder {
      public state = "unconfigured";
      public decodeQueueSize = 0;
      public configured: Array<Record<string, unknown>> = [];
      public decoded: Array<Record<string, unknown>> = [];
      public output: (frame: Record<string, unknown>) => void;
      public error: (err: Error) => void;
      public close = vi.fn(() => {
        this.state = "closed";
      });

      constructor(init: { output: (f: Record<string, unknown>) => void; error: (e: Error) => void }) {
        this.output = init.output;
        this.error = init.error;
        createdDecoders.push(this);
      }

      configure(cfg: Record<string, unknown>) {
        this.configured.push(cfg);
        this.state = "configured";
      }

      decode(chunk: Record<string, unknown>) {
        this.decoded.push(chunk);
      }
    }

    const fakeSnapshotBlob = new Blob(["worker-png"], { type: "image/png" });
    class FakeOffscreenCanvas {
      public width: number;
      public height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return { drawImage: vi.fn() };
      }
      convertToBlob() {
        return Promise.resolve(fakeSnapshotBlob);
      }
    }

    const workerSelf: {
      onmessage: ((ev: { data: Record<string, unknown> }) => void) | null;
      postMessage: (msg: Record<string, unknown>) => void;
      requestAnimationFrame: (cb: () => void) => number;
      cancelAnimationFrame: ReturnType<typeof vi.fn>;
    } = {
      onmessage: null,
      postMessage: (msg) => outbound.push(msg),
      requestAnimationFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: vi.fn(),
    };

    const runWorker = new Function(
      "self",
      "VideoDecoder",
      "EncodedVideoChunk",
      "OffscreenCanvas",
      WEBCODECS_WORKER_SOURCE,
    );
    runWorker(workerSelf, FakeDecoder, FakeChunk, FakeOffscreenCanvas);
    expect(typeof workerSelf.onmessage).toBe("function");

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
      useProgram: vi.fn(),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      texParameteri: vi.fn(),
      getUniformLocation: vi.fn((_p: unknown, name: string) => ({ id: name })),
      uniform1i: vi.fn(),
      uniform1f,
      viewport,
      texImage2D,
      drawArrays,
    };

    const offscreen = {
      width: 0,
      height: 0,
      getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      convertToBlob: vi.fn(() => Promise.resolve(fakeSnapshotBlob)),
    };

    // Init with MacBook Pro Retina 2x CSS 1504x846
    workerSelf.onmessage!({
      data: {
        type: "init",
        canvas: offscreen,
        cssWidth: 1504,
        cssHeight: 846,
        dpr: 2,
        isMobileViewport: false,
        zoomScale: 1,
        sharpness: null,
        maxQueueSize: 5,
        keyframeRequestIntervalMs: 500,
        maxRecoveriesBeforeFatal: 2,
      },
    });
    expect(outbound.some((m) => m.type === "ready")).toBe(true);

    // Feed Annex-B H.264 4K IDR frame
    const idrData = concatBytes(SC4, SAMPLE_SPS_HIGH, SC4, SAMPLE_PPS, SC4, SAMPLE_IDR);
    workerSelf.onmessage!({
      data: {
        type: "frame",
        codec: "h264",
        isKeyFrame: true,
        isAnnexB: true,
        width: 3840,
        height: 2160,
        frameId: 1,
        timestampUs: 16_667,
        buffer: idrData.buffer,
      },
    });
    expect(createdDecoders).toHaveLength(1);
    const dec = createdDecoders[0]!;
    expect(dec.configured[0]!.codec).toBe("avc1.640033");
    expect(dec.decoded).toHaveLength(1);

    // Emit 5 frames before rAF (53ms WAN SCTP retransmit burst) -> ALL preserved in 6-frame pacing FIFO;
    // emitting 7 frames (real stall backlog) immediately trims oldest 3 down to newest 4 (zero VRAM leak!)
    const closes = Array.from({ length: 7 }, () => vi.fn());
    for (let i = 0; i < 6; i++) {
      dec.output({
        displayWidth: 3840,
        displayHeight: 2160,
        timestamp: (i + 1) * 16_667,
        close: closes[i]!,
      });
      expect(closes[0]).toHaveBeenCalledTimes(0);
    }
    dec.output({ displayWidth: 3840, displayHeight: 2160, timestamp: 7 * 16_667, close: closes[6]! });
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(closes[1]).toHaveBeenCalledTimes(1);
    expect(closes[2]).toHaveBeenCalledTimes(1);
    expect(closes[3]).toHaveBeenCalledTimes(0);
    expect(closes[4]).toHaveBeenCalledTimes(0);
    expect(closes[5]).toHaveBeenCalledTimes(0);
    expect(closes[6]).toHaveBeenCalledTimes(0);

    // Queue snapshot before rAF -> resolves directly from live VideoFrame
    workerSelf.onmessage!({
      data: { type: "snapshot", id: 42, mime: "image/png", quality: 0.92, timeoutMs: 350 },
    });

    // Flush rAF #1 -> renders f4 (4K -> 3008x1692 Catmull-Rom bicubic) & pre-arms next rAF
    const cb1 = rafQueue.shift()!;
    cb1();
    await Promise.resolve();
    await Promise.resolve();

    expect(offscreen.width).toBe(3008);
    expect(offscreen.height).toBe(1692);
    expect(viewport).toHaveBeenCalledWith(0, 0, 3008, 1692);
    expect(uniform1f).toHaveBeenCalledWith({ id: "u_bicubic" }, 1.0);
    expect(closes[3]).toHaveBeenCalledTimes(1);
    expect(closes[4]).toHaveBeenCalledTimes(0);
    for (const idx of [4, 5, 6]) {
      expect(rafQueue).toHaveLength(1);
      rafQueue.shift()!();
      expect(closes[idx]).toHaveBeenCalledTimes(1);
    }
    // Bounded VSync keep-alive runs 12 empty ticks then goes 0% idle
    expect(rafQueue).toHaveLength(1);
    for (let i = 0; i < 12; i++) {
      rafQueue.shift()!();
    }
    expect(rafQueue).toHaveLength(0);
    expect(outbound).toContainEqual({ type: "dimensions", width: 3840, height: 2160, configured: true });
    expect(outbound).toContainEqual({ type: "snapshot", id: 42, blob: fakeSnapshotBlob });

    // Instant zoom redraw on static screen expands to full 3840x2160 1:1 with CAS (u_bicubic = 0.0)
    workerSelf.onmessage!({ data: { type: "zoom", zoomScale: 2, commit: true } });
    expect(offscreen.width).toBe(3840);
    expect(offscreen.height).toBe(2160);
    expect(uniform1f).toHaveBeenLastCalledWith({ id: "u_bicubic" }, 0.0);

    // Clean dispose closes decoder and deletes GL resources
    workerSelf.onmessage!({ data: { type: "dispose" } });
    expect(dec.close).toHaveBeenCalledTimes(1);
    expect(mockGl.deleteTexture).toHaveBeenCalledTimes(1);
    expect(mockGl.deleteProgram).toHaveBeenCalledTimes(1);
  });

  it("pauses the 250ms metrics interval after 2s idle with one settled zero-FPS message and resumes immediately on next frame", () => {
    vi.useFakeTimers();
    try {
      const outbound: Array<Record<string, unknown>> = [];
      const rafQueue: Array<() => void> = [];
      const createdDecoders: Array<{
        state: string;
        decodeQueueSize: number;
        output: (frame: Record<string, unknown>) => void;
        close: ReturnType<typeof vi.fn>;
      }> = [];

      let now = 10_000;
      const fakePerformance = { now: () => now };
      const intervals: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
      let nextIntervalId = 1;
      const fakeSetInterval = vi.fn((fn: () => void, ms: number) => {
        const id = nextIntervalId++;
        intervals.push({ id, fn, ms, cleared: false });
        return id;
      });
      const fakeClearInterval = vi.fn((id: number) => {
        const entry = intervals.find((it) => it.id === id);
        if (entry) entry.cleared = true;
      });

      const tickIntervals = (stepMs: number) => {
        now += stepMs;
        for (const entry of [...intervals]) {
          if (!entry.cleared) {
            entry.fn();
          }
        }
      };

      class FakeChunk {
        public readonly type: string;
        public readonly timestamp: number;
        public readonly data: Uint8Array;
        constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
          this.type = init.type;
          this.timestamp = init.timestamp;
          this.data = init.data;
        }
      }

      class FakeDecoder {
        public state = "unconfigured";
        public decodeQueueSize = 0;
        public output: (frame: Record<string, unknown>) => void;
        public close = vi.fn(() => {
          this.state = "closed";
        });
        constructor(init: { output: (f: Record<string, unknown>) => void }) {
          this.output = init.output;
          createdDecoders.push(this);
        }
        configure() {
          this.state = "configured";
        }
        decode() {
          // handled via test output emission
        }
      }

      const workerSelf: {
        onmessage: ((ev: { data: Record<string, unknown> }) => void) | null;
        postMessage: (msg: Record<string, unknown>) => void;
        requestAnimationFrame: (cb: () => void) => number;
        cancelAnimationFrame: ReturnType<typeof vi.fn>;
      } = {
        onmessage: null,
        postMessage: (msg) => outbound.push(msg),
        requestAnimationFrame: (cb) => {
          rafQueue.push(cb);
          return rafQueue.length;
        },
        cancelAnimationFrame: vi.fn(),
      };

      const runWorker = new Function(
        "self",
        "VideoDecoder",
        "EncodedVideoChunk",
        "performance",
        "setInterval",
        "clearInterval",
        WEBCODECS_WORKER_SOURCE,
      );
      runWorker(
        workerSelf,
        FakeDecoder,
        FakeChunk,
        fakePerformance,
        fakeSetInterval,
        fakeClearInterval,
      );

      const offscreen = {
        width: 0,
        height: 0,
        getContext: vi.fn((type: string) => (type === "2d" ? { drawImage: vi.fn() } : null)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };

      workerSelf.onmessage!({
        data: {
          type: "init",
          canvas: offscreen,
          cssWidth: 1280,
          cssHeight: 720,
          dpr: 2,
          isMobileViewport: false,
          zoomScale: 1,
          sharpness: null,
        },
      });
      expect(fakeSetInterval).toHaveBeenCalledTimes(1);
      expect(intervals[0]!.ms).toBe(250);
      expect(intervals[0]!.cleared).toBe(false);

      // Feed and render an IDR frame -> active metrics ticks emit normally
      const idrData = concatBytes(SC4, SAMPLE_SPS_HIGH, SC4, SAMPLE_PPS, SC4, SAMPLE_IDR);
      workerSelf.onmessage!({
        data: {
          type: "frame",
          codec: "h264",
          isKeyFrame: true,
          isAnnexB: true,
          width: 1920,
          height: 1080,
          frameId: 1,
          timestampUs: 16_667,
          buffer: idrData.buffer,
        },
      });
      createdDecoders[0]!.output({
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: 16_667,
        close: vi.fn(),
      });
      rafQueue.shift()!();

      // Active ticks (< 2000ms since last frame activity) emit normal live metrics
      tickIntervals(250);
      const metricsMsgsAfterActive = outbound.filter((m) => m.type === "metrics");
      expect(metricsMsgsAfterActive).toHaveLength(1);
      expect((metricsMsgsAfterActive[0]!.metrics as { renderFps: number }).renderFps).toBe(1);
      expect(intervals[0]!.cleared).toBe(false);

      // Reach 2000ms of screen idle -> emits exactly one settled { renderFps: 0, queueSize: 0 } and clears interval!
      tickIntervals(1750);
      const metricsAtIdle = outbound.filter((m) => m.type === "metrics");
      expect(metricsAtIdle).toHaveLength(2);
      expect(metricsAtIdle[1]!.metrics).toMatchObject({ renderFps: 0, queueSize: 0 });
      expect(intervals[0]!.cleared).toBe(true);
      expect(fakeClearInterval).toHaveBeenCalledWith(intervals[0]!.id);

      // Stay idle for 10 more seconds -> 0 active intervals, 0 extra wakeups, 0 extra metrics messages!
      for (let i = 0; i < 40; i++) {
        tickIntervals(250);
      }
      expect(outbound.filter((m) => m.type === "metrics")).toHaveLength(2);

      // New frame arrives -> immediately resumes 250ms metrics interval and emits live metrics again!
      const idrData2 = concatBytes(SC4, SAMPLE_SPS_HIGH, SC4, SAMPLE_PPS, SC4, SAMPLE_IDR);
      workerSelf.onmessage!({
        data: {
          type: "frame",
          codec: "h264",
          isKeyFrame: true,
          isAnnexB: true,
          width: 1920,
          height: 1080,
          frameId: 2,
          timestampUs: 33_334,
          buffer: idrData2.buffer,
        },
      });
      expect(fakeSetInterval).toHaveBeenCalledTimes(2);
      expect(intervals[1]!.ms).toBe(250);
      expect(intervals[1]!.cleared).toBe(false);

      createdDecoders[0]!.output({
        displayWidth: 1920,
        displayHeight: 1080,
        timestamp: 33_334,
        close: vi.fn(),
      });
      rafQueue.shift()!();

      tickIntervals(250);
      const metricsAfterResume = outbound.filter((m) => m.type === "metrics");
      expect(metricsAfterResume).toHaveLength(3);
      expect((metricsAfterResume[2]!.metrics as { renderFps: number }).renderFps).toBe(1);

      workerSelf.onmessage!({ data: { type: "dispose" } });
      expect(intervals[1]!.cleared).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
