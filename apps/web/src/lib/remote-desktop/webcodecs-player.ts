import type {
  RemoteDesktopEncodedVideoFrame,
  RemoteDesktopNativeVideoCodec,
} from "@memento/core";

export interface ExtractedH264ParamSets {
  sps: Uint8Array | null;
  pps: Uint8Array | null;
  vclNalus: Uint8Array[];
  hasIdr: boolean;
}

export interface WebCodecsPipelineMetrics {
  renderFps: number;
  decodeMs: number;
  queueSize: number;
  droppedFrames: number;
  coalescedFrames: number;
  width: number;
  height: number;
  lastFrameId: number;
}

export interface WebCodecsVideoPipelineOptions {
  canvas: HTMLCanvasElement;
  onRequestKeyframe?: () => void;
  onFatalError?: (message: string) => void;
  onDimensionsChange?: (width: number, height: number) => void;
  maxQueueSize?: number;
  keyframeRequestIntervalMs?: number;
}

interface ExtendedVideoDecoderConfig extends VideoDecoderConfig {
  avc?: { format: "annexb" | "avc" };
  hevc?: { format: "annexb" | "hevc" };
}

const H264_PROBE_CODECS = ["avc1.4d0032", "avc1.640032", "avc1.42e028"] as const;
const HEVC_PROBE_CODECS = ["hvc1.1.6.L120.90"] as const;
const DEFAULT_MAX_DECODE_QUEUE = 3;
const DEFAULT_KEYFRAME_THROTTLE_MS = 500;
const MAX_SUBMIT_TRACK_ENTRIES = 64;

const WEBGL2_VERTEX_SHADER = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : -1.0,
    (gl_VertexID >= 2) ? 1.0 : -1.0
  );
  v_uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const WEBGL2_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 outColor;
void main() {
  outColor = texture(u_tex, v_uv);
}
`;

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function copyBytes(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

function toArrayBufferView(src: Uint8Array): Uint8Array<ArrayBuffer> {
  if (src.buffer instanceof ArrayBuffer) {
    return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  }
  return copyBytes(src);
}

/**
 * Splits an H.264 / HEVC Annex-B byte stream into individual NAL units,
 * accurately handling both 3-byte (`00 00 01`) and 4-byte (`00 00 00 01`) start codes.
 */
export function parseAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const len = data.byteLength;
  if (len < 4) return [];

  const nalus: Uint8Array[] = [];
  let naluStart = -1;
  let i = 0;

  while (i < len) {
    let startCodeLen = 0;
    if (data[i] === 0 && i + 2 < len && data[i + 1] === 0) {
      if (i + 3 < len && data[i + 2] === 0 && data[i + 3] === 1) {
        startCodeLen = 4;
      } else if (data[i + 2] === 1) {
        startCodeLen = 3;
      }
    }

    if (startCodeLen > 0) {
      if (naluStart >= 0 && i > naluStart) {
        nalus.push(data.subarray(naluStart, i));
      }
      naluStart = i + startCodeLen;
      i = naluStart;
    } else {
      i += 1;
    }
  }

  if (naluStart >= 0 && naluStart < len) {
    nalus.push(data.subarray(naluStart, len));
  }

  return nalus;
}

/**
 * Extracts H.264 SPS (NAL type 7), PPS (NAL type 8), and non-parameter-set NAL units
 * (preserving IDR type 5, non-IDR slices type 1, SEI type 6, etc.).
 */
export function extractH264ParamSets(nalus: Uint8Array[]): ExtractedH264ParamSets {
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  const vclNalus: Uint8Array[] = [];
  let hasIdr = false;

  for (const nalu of nalus) {
    if (nalu.byteLength === 0) continue;
    const nalType = nalu[0]! & 0x1f;
    if (nalType === 7) {
      sps = nalu;
    } else if (nalType === 8) {
      pps = nalu;
    } else if (nalType === 9) {
      // Skip Access Unit Delimiter (AUD) when building AVCC access units
      continue;
    } else {
      if (nalType === 5) {
        hasIdr = true;
      }
      vclNalus.push(nalu);
    }
  }

  return { sps, pps, vclNalus, hasIdr };
}

/**
 * Formats an RFC 6381 H.264 codec string (`avc1.PPCCLL`, lowercase hex) from an SPS NALU.
 */
export function codecStringFromSps(sps: Uint8Array): string {
  if (sps.byteLength < 4) {
    return "avc1.4d0032";
  }
  const hex = (b: number) => b.toString(16).padStart(2, "0");
  return `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`;
}

/**
 * Builds an ISO/IEC 14496-15 `avcC` AVCDecoderConfigurationRecord box from SPS and PPS NALUs.
 * Required by macOS/iOS Safari VideoToolbox WebCodecs for hardware H.264 decoding.
 */
export function buildAvcCDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array<ArrayBuffer> {
  if (sps.byteLength < 4) {
    throw new Error("Invalid H.264 SPS: expected at least 4 bytes");
  }
  if (pps.byteLength < 1) {
    throw new Error("Invalid H.264 PPS: expected at least 1 byte");
  }
  if (sps.byteLength > 0xffff || pps.byteLength > 0xffff) {
    throw new Error("Invalid H.264 parameter set: exceeds 16-bit length limit");
  }

  const totalLen = 11 + sps.byteLength + pps.byteLength;
  const out = new Uint8Array(new ArrayBuffer(totalLen));
  let offset = 0;

  out[offset++] = 0x01; // configurationVersion = 1
  out[offset++] = sps[1]!; // AVCProfileIndication
  out[offset++] = sps[2]!; // profile_compatibility
  out[offset++] = sps[3]!; // AVCLevelIndication
  out[offset++] = 0xff; // 6 reserved 1-bits + lengthSizeMinusOne (3 => 4-byte lengths)
  out[offset++] = 0xe1; // 3 reserved 1-bits + numOfSequenceParameterSets (1)
  out[offset++] = (sps.byteLength >> 8) & 0xff;
  out[offset++] = sps.byteLength & 0xff;
  out.set(sps, offset);
  offset += sps.byteLength;

  out[offset++] = 0x01; // numOfPictureParameterSets = 1
  out[offset++] = (pps.byteLength >> 8) & 0xff;
  out[offset++] = pps.byteLength & 0xff;
  out.set(pps, offset);

  return out;
}

/**
 * Converts an array of raw NAL units into AVCC format (each NALU prefixed with a 4-byte big-endian length).
 */
export function nalusToAvcc(nalus: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let totalLen = 0;
  for (const nalu of nalus) {
    if (nalu.byteLength > 0) {
      totalLen += 4 + nalu.byteLength;
    }
  }
  if (totalLen === 0) {
    return new Uint8Array(new ArrayBuffer(0));
  }

  const out = new Uint8Array(new ArrayBuffer(totalLen));
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;

  for (const nalu of nalus) {
    if (nalu.byteLength === 0) continue;
    view.setUint32(offset, nalu.byteLength, false);
    offset += 4;
    out.set(nalu, offset);
    offset += nalu.byteLength;
  }

  return out;
}

async function isCodecSupported(
  codecList: readonly string[],
): Promise<boolean> {
  const accelerations: HardwareAcceleration[] = ["prefer-hardware", "no-preference"];

  for (const hardwareAcceleration of accelerations) {
    for (const codec of codecList) {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration,
          optimizeForLatency: true,
        });
        if (res?.supported) {
          return true;
        }
      } catch {
        // Retry without optimizeForLatency on strict browser implementations
        try {
          const fallbackRes = await VideoDecoder.isConfigSupported({
            codec,
            hardwareAcceleration,
          });
          if (fallbackRes?.supported) {
            return true;
          }
        } catch {
          // Codec or config unsupported in this runtime
        }
      }
    }
  }

  return false;
}

/**
 * Probes browser WebCodecs hardware decoding capabilities for H.264 and optionally HEVC.
 * Returns an empty array when WebCodecs or H.264/HEVC decoding is unavailable, allowing
 * the session to stay seamlessly on the WebRTC video track.
 */
export async function probeNativeVideoCapabilities(): Promise<RemoteDesktopNativeVideoCodec[]> {
  if (
    typeof VideoDecoder === "undefined" ||
    typeof EncodedVideoChunk === "undefined" ||
    typeof VideoDecoder.isConfigSupported !== "function"
  ) {
    return [];
  }

  const codecs: RemoteDesktopNativeVideoCodec[] = [];

  if (await isCodecSupported(H264_PROBE_CODECS)) {
    codecs.push("h264");
  }

  if (await isCodecSupported(HEVC_PROBE_CODECS)) {
    codecs.push("hevc");
  }

  return codecs;
}

/**
 * Zero-latency WebCodecs hardware video decoder + GPU-accelerated `<canvas>` renderer.
 * Converts Annex-B H.264 to AVCC + `avcC` for universal Safari / Chrome / Edge / iOS / Android
 * compatibility, drops stale frames to prevent latency buildup, and guarantees `VideoFrame.close()`.
 */
export class WebCodecsVideoPipeline {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private glProgram: WebGLProgram | null = null;
  private glTexture: WebGLTexture | null = null;
  private glContextLost = false;
  private ctx: CanvasRenderingContext2D | null = null;
  private readonly onContextLost: (event: Event) => void;
  private readonly onContextRestored: () => void;
  private readonly onRequestKeyframe?: () => void;
  private readonly onFatalError?: (message: string) => void;
  private readonly onDimensionsChange?: (width: number, height: number) => void;
  private readonly maxQueueSize: number;
  private readonly keyframeRequestIntervalMs: number;

  private decoder: VideoDecoder | null = null;
  private configured = false;
  private awaitingKeyFrame = true;
  private activeCodec: RemoteDesktopNativeVideoCodec | null = null;
  private useAnnexBFallback = false;
  private preferHardwareFailed = false;
  private lastSps: Uint8Array<ArrayBuffer> | null = null;
  private lastPps: Uint8Array<ArrayBuffer> | null = null;
  private pendingSps: Uint8Array<ArrayBuffer> | null = null;
  private pendingPps: Uint8Array<ArrayBuffer> | null = null;
  private configuredWidth = 0;
  private configuredHeight = 0;

  private latestFrame: VideoFrame | null = null;
  private rafId: number | null = null;
  private fallbackTimerId: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private fatalTriggered = false;

  private width = 0;
  private height = 0;
  private lastFrameId = 0;
  private droppedFrames = 0;
  private coalescedFrames = 0;
  private decodeMs = 0;
  private lastKeyframeRequestAt = -Infinity;
  private readonly renderTimestamps: number[] = [];
  private readonly submitTimes: Array<{ ts: number; submittedAt: number }> = [];

  constructor(options: WebCodecsVideoPipelineOptions) {
    this.canvas = options.canvas;
    this.onRequestKeyframe = options.onRequestKeyframe;
    this.onFatalError = options.onFatalError;
    this.onDimensionsChange = options.onDimensionsChange;
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_DECODE_QUEUE);
    this.keyframeRequestIntervalMs = Math.max(
      50,
      options.keyframeRequestIntervalMs ?? DEFAULT_KEYFRAME_THROTTLE_MS,
    );

    this.onContextLost = (event: Event) => {
      if (typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      this.glContextLost = true;
    };
    this.onContextRestored = () => {
      if (this.disposed || this.fatalTriggered) return;
      this.glContextLost = false;
      this.disposeGlResources();
      if (!this.tryInitWebGL2()) {
        this.gl = null;
        this.ctx =
          this.canvas.getContext("2d", { alpha: false }) ??
          this.canvas.getContext("2d");
      }
      this.requestKeyframeThrottled();
    };

    if (!this.tryInitWebGL2()) {
      // VSync-locked 2D context fallback (never use desynchronized: true — it breaks CVDisplayLink VSync on macOS)
      this.ctx =
        this.canvas.getContext("2d", { alpha: false }) ??
        this.canvas.getContext("2d");
    } else if (typeof this.canvas.addEventListener === "function") {
      this.canvas.addEventListener("webglcontextlost", this.onContextLost, false);
      this.canvas.addEventListener("webglcontextrestored", this.onContextRestored, false);
    }
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public isConfigured(): boolean {
    return this.configured;
  }

  public getMetrics(): WebCodecsPipelineMetrics {
    const now = nowMs();
    this.pruneRenderTimestamps(now);
    const queueSize =
      this.decoder && this.decoder.state === "configured" ? this.decoder.decodeQueueSize : 0;

    return {
      renderFps: this.renderTimestamps.length,
      decodeMs: Math.round(this.decodeMs * 10) / 10,
      queueSize,
      droppedFrames: this.droppedFrames,
      coalescedFrames: this.coalescedFrames,
      width: this.width,
      height: this.height,
      lastFrameId: this.lastFrameId,
    };
  }

  public feedFrame(frame: RemoteDesktopEncodedVideoFrame): void {
    if (this.disposed || this.fatalTriggered) return;
    if (!frame.data || frame.data.byteLength === 0) return;

    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
      this.handleFatalError("WebCodecs VideoDecoder is not available");
      return;
    }
    if (!this.gl && !this.ctx) {
      this.handleFatalError("Canvas 2D context is unavailable");
      return;
    }

    this.lastFrameId = frame.frameId;

    // Drop delta frames until a valid keyframe has configured/synced the decoder
    if ((!this.configured || this.awaitingKeyFrame) && !frame.isKeyFrame) {
      this.droppedFrames += 1;
      this.requestKeyframeThrottled();
      return;
    }

    // Zero-latency congestion guard: never allow decode queue buildup to accumulate lag
    if (
      this.decoder &&
      this.decoder.state === "configured" &&
      this.decoder.decodeQueueSize > this.maxQueueSize &&
      !frame.isKeyFrame
    ) {
      this.awaitingKeyFrame = true;
      this.droppedFrames += 1;
      this.requestKeyframeThrottled();
      return;
    }

    try {
      let chunkData: Uint8Array<ArrayBuffer>;
      let isKey = frame.isKeyFrame;

      if (frame.codec === "h264" && frame.isAnnexB !== false) {
        const nalus = parseAnnexBNalus(frame.data);
        const extracted = extractH264ParamSets(nalus);

        if (extracted.sps) {
          this.pendingSps = copyBytes(extracted.sps);
        }
        if (extracted.pps) {
          this.pendingPps = copyBytes(extracted.pps);
        }
        if (extracted.hasIdr) {
          isKey = true;
        }

        const effectiveSps = extracted.sps ?? this.pendingSps;
        const effectivePps = extracted.pps ?? this.pendingPps;

        const dimensionsChanged =
          frame.width > 0 &&
          frame.height > 0 &&
          this.configuredWidth > 0 &&
          this.configuredHeight > 0 &&
          (frame.width !== this.configuredWidth || frame.height !== this.configuredHeight);

        if (effectiveSps && effectivePps) {
          const paramSetChanged =
            !bytesEqual(effectiveSps, this.lastSps) || !bytesEqual(effectivePps, this.lastPps);
          const needsConfigure =
            !this.configured ||
            this.activeCodec !== "h264" ||
            this.useAnnexBFallback ||
            paramSetChanged ||
            dimensionsChanged;

          if (needsConfigure) {
            if (!isKey) {
              this.awaitingKeyFrame = true;
              this.droppedFrames += 1;
              this.requestKeyframeThrottled();
              return;
            }
            const avcC = buildAvcCDescription(effectiveSps, effectivePps);
            const codecStr = codecStringFromSps(effectiveSps);
            this.configureDecoder({
              codec: codecStr,
              description: avcC,
              optimizeForLatency: true,
              ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
              ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
            });
            this.lastSps = copyBytes(effectiveSps);
            this.lastPps = copyBytes(effectivePps);
            this.activeCodec = "h264";
            this.useAnnexBFallback = false;
            this.configuredWidth = frame.width;
            this.configuredHeight = frame.height;
            this.configured = true;
          }

          if (extracted.vclNalus.length === 0) {
            // Parameter-set-only AU (no slice payload to decode yet)
            return;
          }
          chunkData = nalusToAvcc(extracted.vclNalus);
        } else {
          // No SPS/PPS available -> Annex-B fallback path
          const needsConfigure =
            !this.configured ||
            this.activeCodec !== "h264" ||
            !this.useAnnexBFallback ||
            dimensionsChanged;

          if (needsConfigure) {
            if (!isKey) {
              this.awaitingKeyFrame = true;
              this.droppedFrames += 1;
              this.requestKeyframeThrottled();
              return;
            }
            this.configureDecoder({
              codec: "avc1.4d0032",
              avc: { format: "annexb" },
              optimizeForLatency: true,
              ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
              ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
            });
            this.activeCodec = "h264";
            this.useAnnexBFallback = true;
            this.configuredWidth = frame.width;
            this.configuredHeight = frame.height;
            this.configured = true;
          }

          chunkData = toArrayBufferView(frame.data);
        }
      } else if (frame.codec === "hevc") {
        const dimensionsChanged =
          frame.width > 0 &&
          frame.height > 0 &&
          this.configuredWidth > 0 &&
          this.configuredHeight > 0 &&
          (frame.width !== this.configuredWidth || frame.height !== this.configuredHeight);

        const needsConfigure = !this.configured || this.activeCodec !== "hevc" || dimensionsChanged;
        if (needsConfigure) {
          if (!isKey) {
            this.awaitingKeyFrame = true;
            this.droppedFrames += 1;
            this.requestKeyframeThrottled();
            return;
          }
          this.configureDecoder({
            codec: "hvc1.1.6.L120.90",
            ...(frame.isAnnexB !== false ? { hevc: { format: "annexb" } } : {}),
            optimizeForLatency: true,
            ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
            ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
          });
          this.activeCodec = "hevc";
          this.useAnnexBFallback = frame.isAnnexB !== false;
          this.configuredWidth = frame.width;
          this.configuredHeight = frame.height;
          this.configured = true;
        }
        chunkData = toArrayBufferView(frame.data);
      } else {
        // Pre-formatted AVCC H.264 frame
        if (!this.configured) {
          if (!isKey) {
            this.awaitingKeyFrame = true;
            this.droppedFrames += 1;
            this.requestKeyframeThrottled();
            return;
          }
          const description =
            this.pendingSps && this.pendingPps
              ? buildAvcCDescription(this.pendingSps, this.pendingPps)
              : undefined;
          const codecStr = this.pendingSps ? codecStringFromSps(this.pendingSps) : "avc1.4d0032";
          this.configureDecoder({
            codec: codecStr,
            ...(description ? { description } : {}),
            optimizeForLatency: true,
            ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
            ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
          });
          this.activeCodec = "h264";
          this.useAnnexBFallback = false;
          this.configuredWidth = frame.width;
          this.configuredHeight = frame.height;
          this.configured = true;
        }
        chunkData = toArrayBufferView(frame.data);
      }

      if (chunkData.byteLength === 0 || !this.decoder || this.decoder.state !== "configured") {
        return;
      }

      const timestamp = Number.isFinite(frame.timestampUs) ? Math.max(0, Math.round(frame.timestampUs)) : 0;
      this.recordSubmitTime(timestamp);

      const chunk = new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp,
        data: chunkData,
      });

      this.decoder.decode(chunk);
      if (isKey) {
        this.awaitingKeyFrame = false;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleFatalError(`WebCodecs decode error: ${msg}`);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseResources();
  }

  public destroy(): void {
    this.dispose();
  }

  private ensureDecoder(): VideoDecoder {
    if (this.decoder && this.decoder.state !== "closed") {
      return this.decoder;
    }

    const decoder = new VideoDecoder({
      output: (frame: VideoFrame) => {
        this.handleDecodedFrame(frame);
      },
      error: (err: DOMException) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.handleFatalError(`VideoDecoder error: ${msg}`);
      },
    });
    this.decoder = decoder;
    return decoder;
  }

  private configureDecoder(baseConfig: Omit<ExtendedVideoDecoderConfig, "hardwareAcceleration">): void {
    const decoder = this.ensureDecoder();

    if (!this.preferHardwareFailed) {
      try {
        decoder.configure({
          ...baseConfig,
          hardwareAcceleration: "prefer-hardware",
        });
        return;
      } catch {
        this.preferHardwareFailed = true;
      }
    }

    const retryDecoder = this.ensureDecoder();
    retryDecoder.configure({
      ...baseConfig,
      hardwareAcceleration: "no-preference",
    });
  }

  private handleDecodedFrame(frame: VideoFrame): void {
    if (this.disposed || this.fatalTriggered) {
      this.closeFrameSafely(frame);
      return;
    }

    this.recordDecodeLatency(frame.timestamp);

    if (this.latestFrame) {
      // Normal VSync phase coalescing when two decoded frames arrive before the same rAF tick.
      // Do NOT count as droppedFrames (which signals real decoder/network congestion to host ABR).
      this.closeFrameSafely(this.latestFrame);
      this.coalescedFrames += 1;
    }
    this.latestFrame = frame;
    this.scheduleRender();
  }

  private tryInitWebGL2(): boolean {
    try {
      const candidate = this.canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      }) as WebGL2RenderingContext | null;
      if (
        !candidate ||
        typeof candidate.createShader !== "function" ||
        typeof candidate.createProgram !== "function" ||
        typeof candidate.createTexture !== "function" ||
        typeof candidate.texImage2D !== "function" ||
        typeof candidate.drawArrays !== "function"
      ) {
        return false;
      }

      const vs = candidate.createShader(candidate.VERTEX_SHADER);
      const fs = candidate.createShader(candidate.FRAGMENT_SHADER);
      if (!vs || !fs) return false;

      candidate.shaderSource(vs, WEBGL2_VERTEX_SHADER);
      candidate.compileShader(vs);
      if (!candidate.getShaderParameter(vs, candidate.COMPILE_STATUS)) {
        candidate.deleteShader(vs);
        candidate.deleteShader(fs);
        return false;
      }

      candidate.shaderSource(fs, WEBGL2_FRAGMENT_SHADER);
      candidate.compileShader(fs);
      if (!candidate.getShaderParameter(fs, candidate.COMPILE_STATUS)) {
        candidate.deleteShader(vs);
        candidate.deleteShader(fs);
        return false;
      }

      const program = candidate.createProgram();
      if (!program) {
        candidate.deleteShader(vs);
        candidate.deleteShader(fs);
        return false;
      }
      candidate.attachShader(program, vs);
      candidate.attachShader(program, fs);
      candidate.linkProgram(program);
      candidate.deleteShader(vs);
      candidate.deleteShader(fs);

      if (!candidate.getProgramParameter(program, candidate.LINK_STATUS)) {
        candidate.deleteProgram(program);
        return false;
      }

      const texture = candidate.createTexture();
      if (!texture) {
        candidate.deleteProgram(program);
        return false;
      }

      candidate.useProgram(program);
      candidate.activeTexture(candidate.TEXTURE0);
      candidate.bindTexture(candidate.TEXTURE_2D, texture);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_WRAP_S, candidate.CLAMP_TO_EDGE);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_WRAP_T, candidate.CLAMP_TO_EDGE);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_MIN_FILTER, candidate.LINEAR);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_MAG_FILTER, candidate.LINEAR);
      const uTex = candidate.getUniformLocation(program, "u_tex");
      if (uTex !== null) {
        candidate.uniform1i(uTex, 0);
      }

      this.gl = candidate;
      this.glProgram = program;
      this.glTexture = texture;
      this.glContextLost = false;
      return true;
    } catch {
      this.disposeGlResources();
      this.gl = null;
      return false;
    }
  }

  private disposeGlResources(): void {
    if (this.gl) {
      try {
        if (this.glTexture) {
          this.gl.deleteTexture(this.glTexture);
        }
        if (this.glProgram) {
          this.gl.deleteProgram(this.glProgram);
        }
      } catch {
        // Ignore GL cleanup errors on lost context
      }
    }
    this.glTexture = null;
    this.glProgram = null;
  }

  private scheduleRender(): void {
    if (this.disposed || this.fatalTriggered) return;
    if (this.rafId !== null || this.fallbackTimerId !== null) return;

    if (typeof requestAnimationFrame === "function") {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.renderLatestFrame();
      });
    } else {
      this.fallbackTimerId = setTimeout(() => {
        this.fallbackTimerId = null;
        this.renderLatestFrame();
      }, 0);
    }
  }

  private renderLatestFrame(): void {
    const frame = this.latestFrame;
    this.latestFrame = null;
    if (!frame) return;

    try {
      if (this.disposed || this.fatalTriggered) {
        return;
      }

      const w = frame.displayWidth || frame.codedWidth || this.configuredWidth || this.width;
      const h = frame.displayHeight || frame.codedHeight || this.configuredHeight || this.height;
      let dimsChanged = false;

      if (w > 0 && h > 0) {
        if (this.canvas.width !== w || this.canvas.height !== h) {
          this.canvas.width = w;
          this.canvas.height = h;
          dimsChanged = true;
        }
        if (this.width !== w || this.height !== h) {
          this.width = w;
          this.height = h;
          dimsChanged = true;
        }
      }

      if (this.gl && this.glTexture && this.glProgram) {
        if (this.glContextLost) {
          return;
        }
        this.gl.viewport(0, 0, this.canvas.width || w, this.canvas.height || h);
        this.gl.useProgram(this.glProgram);
        this.gl.activeTexture(this.gl.TEXTURE0);
        this.gl.bindTexture(this.gl.TEXTURE_2D, this.glTexture);
        this.gl.texImage2D(
          this.gl.TEXTURE_2D,
          0,
          this.gl.RGBA,
          this.gl.RGBA,
          this.gl.UNSIGNED_BYTE,
          frame as unknown as TexImageSource,
        );
        this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4);
      } else if (this.ctx) {
        this.ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0);
      }

      const now = nowMs();
      this.renderTimestamps.push(now);
      this.pruneRenderTimestamps(now);

      if (dimsChanged) {
        this.onDimensionsChange?.(this.width, this.height);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleFatalError(`Canvas render error: ${msg}`);
    } finally {
      this.closeFrameSafely(frame);
    }
  }

  private recordSubmitTime(ts: number): void {
    this.submitTimes.push({ ts, submittedAt: nowMs() });
    if (this.submitTimes.length > MAX_SUBMIT_TRACK_ENTRIES) {
      this.submitTimes.splice(0, this.submitTimes.length - MAX_SUBMIT_TRACK_ENTRIES);
    }
  }

  private recordDecodeLatency(ts: number): void {
    const now = nowMs();
    const idx = this.submitTimes.findIndex((entry) => entry.ts === ts);
    if (idx >= 0) {
      const entry = this.submitTimes[idx]!;
      this.submitTimes.splice(0, idx + 1);
      const elapsed = Math.max(0, now - entry.submittedAt);
      this.decodeMs = this.decodeMs === 0 ? elapsed : this.decodeMs * 0.8 + elapsed * 0.2;
    }
  }

  private pruneRenderTimestamps(now: number): void {
    const cutoff = now - 1000;
    while (this.renderTimestamps.length > 0 && this.renderTimestamps[0]! < cutoff) {
      this.renderTimestamps.shift();
    }
  }

  private requestKeyframeThrottled(): void {
    const now = nowMs();
    if (now - this.lastKeyframeRequestAt < this.keyframeRequestIntervalMs) {
      return;
    }
    this.lastKeyframeRequestAt = now;
    this.onRequestKeyframe?.();
  }

  private closeFrameSafely(frame: VideoFrame): void {
    try {
      frame.close();
    } catch {
      // Frame may already have been closed
    }
  }

  private handleFatalError(message: string): void {
    if (this.fatalTriggered || this.disposed) return;
    this.fatalTriggered = true;
    this.releaseResources();
    this.onFatalError?.(message);
  }

  private releaseResources(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      try {
        cancelAnimationFrame(this.rafId);
      } catch {
        // Ignore cancelAnimationFrame error
      }
      this.rafId = null;
    }
    if (this.fallbackTimerId !== null) {
      clearTimeout(this.fallbackTimerId);
      this.fallbackTimerId = null;
    }
    if (this.latestFrame) {
      this.closeFrameSafely(this.latestFrame);
      this.latestFrame = null;
    }
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") {
          this.decoder.close();
        }
      } catch {
        // Ignore VideoDecoder close error
      }
      this.decoder = null;
    }
    if (typeof this.canvas.removeEventListener === "function") {
      this.canvas.removeEventListener("webglcontextlost", this.onContextLost, false);
      this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored, false);
    }
    this.disposeGlResources();
    this.gl = null;
    this.configured = false;
    this.awaitingKeyFrame = true;
    this.activeCodec = null;
    this.useAnnexBFallback = false;
    this.lastSps = null;
    this.lastPps = null;
    this.pendingSps = null;
    this.pendingPps = null;
    this.submitTimes.length = 0;
    this.renderTimestamps.length = 0;
  }
}
