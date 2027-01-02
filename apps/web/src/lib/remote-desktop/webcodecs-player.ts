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

export interface ExtractedHevcParamSets {
  vps: Uint8Array | null;
  sps: Uint8Array | null;
  pps: Uint8Array | null;
  vclNalus: Uint8Array[];
  hasIdr: boolean;
}

export interface CanvasBackingScaleInput {
  rawDpr: number;
  isMobileViewport: boolean;
  cssWidth: number;
  cssHeight: number;
  videoWidth: number;
  videoHeight: number;
  zoomScale?: number;
}

/**
 * Detects whether the current runtime is a touch/mobile viewport.
 */
export function detectMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) {
      return true;
    }
  } catch {
    // Ignore matchMedia errors in restricted environments
  }
  const ua = typeof navigator !== "undefined" && typeof navigator.userAgent === "string" ? navigator.userAgent : "";
  return /Mobi|Android|iPhone/i.test(ua);
}

/**
 * Computes the effective backing-buffer scale factor for Remote Desktop `<canvas>` rendering.
 * - Preserves full native Retina DPR (`clamp(rawDpr, 1, 3)`) on BOTH desktop and mobile so 3x iPhone/Android
 *   Retina screens never blur text by downscaling below native display pixels (never cap mobile to 2x or divide
 *   across letterbox black bars!).
 * - Multiplies by `zoomScale` (`[1..8]`) so pinch-zooming on mobile scales the WebGL2 backing buffer up to
 *   full 1:1 decoded source pixels (`videoWidth x videoHeight`) instead of stretching a tiny pre-zoom bitmap.
 */
export function computeCanvasBackingScale({
  rawDpr,
  zoomScale = 1,
}: CanvasBackingScaleInput): number {
  const safeDpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  const clampedDpr = Math.max(1, Math.min(3, safeDpr));
  const safeZoom = Number.isFinite(zoomScale) && zoomScale > 1 ? Math.min(8, zoomScale) : 1;
  return clampedDpr * safeZoom;
}

export interface WebCodecsPipelineMetrics {
  renderFps: number;
  decodeMs: number;
  queueSize: number;
  droppedFrames: number;
  coalescedFrames: number;
  recoveries: number;
  width: number;
  height: number;
  lastFrameId: number;
  rafHz?: number;
  maxBurst?: number;
  rxGapMs?: number;
  rafGapMs?: number;
}

export interface WebCodecsVideoPipelineOptions {
  canvas: HTMLCanvasElement;
  onRequestKeyframe?: () => void;
  onFatalError?: (message: string) => void;
  onDimensionsChange?: (width: number, height: number) => void;
  maxQueueSize?: number;
  keyframeRequestIntervalMs?: number;
  maxRecoveriesBeforeFatal?: number;
  sharpness?: number;
  zoomScale?: number;
}

interface ExtendedVideoDecoderConfig extends VideoDecoderConfig {
  avc?: { format: "annexb" | "avc" };
  hevc?: { format: "annexb" | "hevc" };
}

const H264_PROBE_CODECS = ["avc1.640032", "avc1.4d0032", "avc1.42e028"] as const;
const HEVC_PROBE_CODECS = ["hvc1.1.6.L150.90", "hvc1.1.6.L120.90"] as const;
const DEFAULT_MAX_DECODE_QUEUE = 12;
const DEFAULT_KEYFRAME_THROTTLE_MS = 250;
const DEFAULT_MAX_RECOVERIES_BEFORE_FATAL = 3;
const DECODER_RECOVERY_WINDOW_MS = 15_000;
const MAX_SUBMIT_TRACK_ENTRIES = 64;
const MAX_PACING_QUEUE = 6;
const PACING_TRIM_TARGET = 4;
const PACING_HIGH_WATER_DEPTH = 4;
const PACING_HIGH_WATER_TICKS = 10;
const RAF_KEEPALIVE_EMPTY_TICKS = 12;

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

// Fast 5-tap hardware-bilinear Catmull-Rom bicubic resampler (4x fewer texture fetches than 16+4 tap)
// for 60fps 4K -> 1:1 Retina downscaling, falling back to 5-tap CAS only when rendered 1:1 without downscaling.
const WEBGL2_FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform float u_sharpness;
uniform float u_bicubic;
in vec2 v_uv;
out vec4 outColor;

vec3 sampleCatmullRom5(vec2 uv, vec2 texSize, vec2 invTexSize) {
  vec2 samplePos = uv * texSize;
  vec2 texPos1 = floor(samplePos - 0.5) + 0.5;
  vec2 f = samplePos - texPos1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 offset12 = w2 / max(w12, vec2(0.0001));

  vec2 texPos0 = (texPos1 - 1.0) * invTexSize;
  vec2 texPos3 = (texPos1 + 2.0) * invTexSize;
  vec2 texPos12 = (texPos1 + offset12) * invTexSize;

  vec3 result = vec3(0.0);
  result += texture(u_tex, vec2(texPos12.x, texPos0.y)).rgb * (w12.x * w0.y);
  result += texture(u_tex, vec2(texPos0.x, texPos12.y)).rgb * (w0.x * w12.y);
  result += texture(u_tex, vec2(texPos12.x, texPos12.y)).rgb * (w12.x * w12.y);
  result += texture(u_tex, vec2(texPos3.x, texPos12.y)).rgb * (w3.x * w12.y);
  result += texture(u_tex, vec2(texPos12.x, texPos3.y)).rgb * (w12.x * w3.y);
  float weightSum = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return clamp(result / max(weightSum, 0.0001), 0.0, 1.0);
}

void main() {
  vec2 texSize = max(vec2(textureSize(u_tex, 0)), vec2(1.0));
  vec2 invTexSize = 1.0 / texSize;
  if (u_bicubic > 0.5) {
    outColor = vec4(sampleCatmullRom5(v_uv, texSize, invTexSize), 1.0);
    return;
  }
  vec3 e = texture(u_tex, v_uv).rgb;
  if (u_sharpness <= 0.001) {
    outColor = vec4(e, 1.0);
    return;
  }
  vec3 b = texture(u_tex, v_uv + vec2(0.0, -invTexSize.y)).rgb;
  vec3 d = texture(u_tex, v_uv + vec2(-invTexSize.x, 0.0)).rgb;
  vec3 f = texture(u_tex, v_uv + vec2(invTexSize.x, 0.0)).rgb;
  vec3 h = texture(u_tex, v_uv + vec2(0.0, invTexSize.y)).rgb;
  vec3 mn = min(min(min(b, d), min(f, h)), e);
  vec3 mx = max(max(max(b, d), max(f, h)), e);
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.0001)), 0.0, 1.0));
  float peak = -mix(0.08, 0.18, clamp(u_sharpness, 0.0, 1.0));
  vec3 w = amp * peak;
  vec3 sharpened = clamp((e + (b + d + f + h) * w) / (1.0 + 4.0 * w), 0.0, 1.0);
  outColor = vec4(sharpened, 1.0);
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

/**
 * Extracts HEVC VPS (NAL type 32), SPS (33), PPS (34), and non-parameter-set NAL units
 * (preserving IDR/CRA slices 19/20/21, trailing slices, SEI, etc. while skipping AUD 35).
 */
export function extractHevcParamSets(nalus: Uint8Array[]): ExtractedHevcParamSets {
  let vps: Uint8Array | null = null;
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  const vclNalus: Uint8Array[] = [];
  let hasIdr = false;

  for (const nalu of nalus) {
    if (nalu.byteLength < 2) continue;
    const nalType = (nalu[0]! >> 1) & 0x3f;
    if (nalType === 32) {
      vps = nalu;
    } else if (nalType === 33) {
      sps = nalu;
    } else if (nalType === 34) {
      pps = nalu;
    } else if (nalType === 35) {
      continue;
    } else {
      if (nalType === 19 || nalType === 20 || nalType === 21) {
        hasIdr = true;
      }
      vclNalus.push(nalu);
    }
  }

  return { vps, sps, pps, vclNalus, hasIdr };
}

function stripEmulationPreventionBytes(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.byteLength);
  let outLen = 0;
  let zeroCount = 0;
  for (let i = 0; i < src.byteLength; i++) {
    const b = src[i]!;
    if (zeroCount === 2 && b === 0x03) {
      zeroCount = 0;
      continue;
    }
    out[outLen++] = b;
    zeroCount = b === 0x00 ? zeroCount + 1 : 0;
  }
  return out.subarray(0, outLen);
}

function reverseBits32(v: number): number {
  let x = v >>> 0;
  x = ((x >>> 1) & 0x55555555) | ((x & 0x55555555) << 1);
  x = ((x >>> 2) & 0x33333333) | ((x & 0x33333333) << 2);
  x = ((x >>> 4) & 0x0f0f0f0f) | ((x & 0x0f0f0f0f) << 4);
  x = ((x >>> 8) & 0x00ff00ff) | ((x & 0x00ff00ff) << 8);
  return ((x >>> 16) | (x << 16)) >>> 0;
}

function extractHevcProfileTierLevelBytes(sps: Uint8Array): Uint8Array | null {
  if (sps.byteLength < 15) return null;
  const rbsp = stripEmulationPreventionBytes(sps.subarray(2));
  // rbsp[0] = vps_id(4) | max_sub_layers_minus1(3) | temporal_id_nesting(1)
  // rbsp[1..12] = 12-byte profile_tier_level
  if (rbsp.byteLength < 13) return null;
  return rbsp.subarray(1, 13);
}

/**
 * Formats an RFC 6381 / ISO 14496-15 §E.3 HEVC codec string (`hvc1.1.6.L150.90`) from an HEVC SPS NALU.
 */
export function codecStringFromHevcSps(sps: Uint8Array): string {
  const ptl = extractHevcProfileTierLevelBytes(sps);
  if (!ptl) return "hvc1.1.6.L120.90";

  const profileSpace = (ptl[0]! >> 6) & 0x03;
  const tierFlag = (ptl[0]! >> 5) & 0x01;
  const profileIdc = ptl[0]! & 0x1f;
  const spacePrefix = profileSpace === 1 ? "A" : profileSpace === 2 ? "B" : profileSpace === 3 ? "C" : "";

  const compatRaw =
    (((ptl[1]! << 24) | (ptl[2]! << 16) | (ptl[3]! << 8) | ptl[4]!) >>> 0);
  const compatReversedHex = reverseBits32(compatRaw).toString(16).toUpperCase();

  const tierChar = tierFlag ? "H" : "L";
  const levelIdc = ptl[11]!;

  let lastConstraintIdx = 5;
  while (lastConstraintIdx > 0 && ptl[5 + lastConstraintIdx] === 0) {
    lastConstraintIdx -= 1;
  }
  const constraintParts: string[] = [];
  for (let i = 0; i <= lastConstraintIdx; i++) {
    constraintParts.push(ptl[5 + i]!.toString(16).toUpperCase());
  }

  return `hvc1.${spacePrefix}${profileIdc}.${compatReversedHex}.${tierChar}${levelIdc}.${constraintParts.join(".")}`;
}

/**
 * Builds an ISO/IEC 14496-15 §8.3.3.1.2 `hvcC` HEVCDecoderConfigurationRecord box
 * from VPS, SPS, and PPS NALUs for universal Safari / iOS / Chrome / Edge hardware HEVC decoding.
 */
export function buildHvcCDescription(
  vps: Uint8Array,
  sps: Uint8Array,
  pps: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (vps.byteLength < 2 || sps.byteLength < 2 || pps.byteLength < 2) {
    throw new Error("Invalid HEVC parameter sets: VPS/SPS/PPS must each be at least 2 bytes");
  }
  if (vps.byteLength > 0xffff || sps.byteLength > 0xffff || pps.byteLength > 0xffff) {
    throw new Error("Invalid HEVC parameter set: exceeds 16-bit length limit");
  }

  const ptl =
    extractHevcProfileTierLevelBytes(sps) ??
    new Uint8Array([0x01, 0x60, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x78]);

  const arrays: Array<{ type: number; data: Uint8Array }> = [
    { type: 32, data: vps },
    { type: 33, data: sps },
    { type: 34, data: pps },
  ];
  const headerLen = 23;
  const arraysLen = arrays.reduce((sum, item) => sum + 5 + item.data.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(headerLen + arraysLen));
  let offset = 0;

  out[offset++] = 0x01; // configurationVersion = 1
  out.set(ptl, offset);
  offset += 12;
  out[offset++] = 0xf0; // reserved(4) + min_spatial_segmentation_idc high
  out[offset++] = 0x00; // min_spatial_segmentation_idc low
  out[offset++] = 0xfc; // reserved(6) + parallelismType(2)
  out[offset++] = 0xfd; // reserved(6) + chromaFormat=1 (4:2:0)
  out[offset++] = 0xf8; // reserved(5) + bitDepthLumaMinus8=0 (8-bit)
  out[offset++] = 0xf8; // reserved(5) + bitDepthChromaMinus8=0 (8-bit)
  out[offset++] = 0x00; // avgFrameRate high
  out[offset++] = 0x00; // avgFrameRate low
  out[offset++] = 0x0f; // constantFrameRate=0, numTemporalLayers=1, temporalIdNested=1, lengthSizeMinusOne=3 (4B)
  out[offset++] = arrays.length; // numOfArrays = 3

  for (const item of arrays) {
    out[offset++] = 0x80 | (item.type & 0x3f); // array_completeness=1 | nal_unit_type
    out[offset++] = 0x00; // numNalus high
    out[offset++] = 0x01; // numNalus low (1)
    out[offset++] = (item.data.byteLength >> 8) & 0xff;
    out[offset++] = item.data.byteLength & 0xff;
    out.set(item.data, offset);
    offset += item.data.byteLength;
  }

  return out;
}

async function isCodecSupported(
  codecList: readonly string[],
  accelerations: readonly HardwareAcceleration[] = ["prefer-hardware", "no-preference"],
): Promise<boolean> {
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
 * Probes browser WebCodecs hardware decoding capabilities, preferring hardware-accelerated HEVC
 * (35-45% sharper at identical bitrate, especially over 3 Mbps TURN) with H.264 universal fallback.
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

  // Only prioritize HEVC when true hardware decoding is available (never prefer SW HEVC over HW H.264)
  if (await isCodecSupported(HEVC_PROBE_CODECS, ["prefer-hardware"])) {
    codecs.push("hevc");
  }

  if (await isCodecSupported(H264_PROBE_CODECS)) {
    codecs.push("h264");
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
  private glSharpnessLoc: WebGLUniformLocation | null = null;
  private glBicubicLoc: WebGLUniformLocation | null = null;
  private glContextLost = false;
  private hasGlFrame = false;
  private glStateBound = false;
  private lastGlViewportWidth = 0;
  private lastGlViewportHeight = 0;
  private lastGlSharpness = Number.NaN;
  private lastGlBicubic = Number.NaN;
  private cachedCssWidth = 0;
  private cachedCssHeight = 0;
  private zoomScale = 1;
  private sharpnessOverride: number | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private readonly onContextLost: (event: Event) => void;
  private readonly onContextRestored: () => void;
  private readonly onRequestKeyframe?: () => void;
  private readonly onFatalError?: (message: string) => void;
  private readonly onDimensionsChange?: (width: number, height: number) => void;
  private readonly maxQueueSize: number;
  private readonly keyframeRequestIntervalMs: number;
  private readonly maxRecoveriesBeforeFatal: number;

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
  private lastHevcVps: Uint8Array<ArrayBuffer> | null = null;
  private lastHevcSps: Uint8Array<ArrayBuffer> | null = null;
  private lastHevcPps: Uint8Array<ArrayBuffer> | null = null;
  private pendingHevcVps: Uint8Array<ArrayBuffer> | null = null;
  private pendingHevcSps: Uint8Array<ArrayBuffer> | null = null;
  private pendingHevcPps: Uint8Array<ArrayBuffer> | null = null;
  private configuredWidth = 0;
  private configuredHeight = 0;

  private readonly frameQueue: VideoFrame[] = [];
  private pacingHighWaterTicks = 0;
  private rafEmptyTicks = 0;
  private maxBurst = 0;
  private prevMaxBurst = 0;
  private lastFeedAt = 0;
  private windowRxGapMs = 0;
  private prevRxGapMs = 0;
  private lastRafTickAt = 0;
  private windowRafGapMs = 0;
  private prevRafGapMs = 0;
  private gapWindowResetAt = 0;
  private readonly rafTimestamps: number[] = [];
  private rafId: number | null = null;
  private fallbackTimerId: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private fatalTriggered = false;

  private width = 0;
  private height = 0;
  private lastFrameId = 0;
  private lastDecodedFrameId: number | null = null;
  private droppedFrames = 0;
  private coalescedFrames = 0;
  private totalRecoveries = 0;
  private decodeMs = 0;
  private lastKeyframeRequestAt = -Infinity;
  private readonly recoveryTimestamps: number[] = [];
  private readonly renderTimestamps: number[] = [];
  private readonly submitTimes: Array<{ ts: number; submittedAt: number }> = [];
  private snapshotWaiters: Array<{
    mime: "image/png" | "image/jpeg";
    quality: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (blob: Blob | null) => void;
  }> = [];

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
    this.maxRecoveriesBeforeFatal = Math.max(
      0,
      options.maxRecoveriesBeforeFatal ?? DEFAULT_MAX_RECOVERIES_BEFORE_FATAL,
    );
    if (typeof options.sharpness === "number" && Number.isFinite(options.sharpness)) {
      this.sharpnessOverride = Math.max(0, Math.min(1, options.sharpness));
    }
    if (typeof options.zoomScale === "number" && Number.isFinite(options.zoomScale) && options.zoomScale > 1) {
      this.zoomScale = Math.min(8, options.zoomScale);
    }

    this.onContextLost = (event: Event) => {
      if (typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      this.glContextLost = true;
      this.hasGlFrame = false;
      this.resetGlStateCache();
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

  public setSharpness(level: number | null): void {
    if (level === null) {
      this.sharpnessOverride = null;
      return;
    }
    if (Number.isFinite(level)) {
      this.sharpnessOverride = Math.max(0, Math.min(1, level));
    }
  }

  /**
   * Updates the viewer's active CSS zoom scale (`[1..8]`) and immediately resizes + redraws the
   * WebGL2 backing buffer from the already-uploaded GPU texture so zooming into a static desktop
   * screen sharpens instantaneously up to full 1:1 native source resolution with zero flicker.
   */
  public setZoomScale(scale: number, commit = true): void {
    const nextScale = Number.isFinite(scale) && scale > 1 ? Math.min(8, scale) : 1;
    this.zoomScale = nextScale;
    this.syncBackingBufferAndRedraw(commit);
  }

  /**
   * Updates cached CSS viewport dimensions (typically from a ResizeObserver) and immediately
   * resizes + redraws the WebGL2 backing buffer from the existing GPU texture without causing
   * per-frame forced layout reads.
   */
  public setViewportSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.cachedCssWidth = width;
    this.cachedCssHeight = height;
    this.syncBackingBufferAndRedraw(true);
  }

  /**
   * Re-reads the canvas CSS viewport dimensions into cache and redraws the latest GPU texture
   * immediately if backing dimensions changed.
   */
  public refreshViewportSize(): void {
    const rawW = this.canvas.clientWidth;
    const rawH = this.canvas.clientHeight;
    const cssW = typeof rawW === "number" ? rawW : 0;
    const cssH = typeof rawH === "number" ? rawH : 0;
    if (cssW > 0 && cssH > 0) {
      this.cachedCssWidth = cssW;
      this.cachedCssHeight = cssH;
    }
    this.syncBackingBufferAndRedraw(true);
  }

  private getEffectiveCssSize(): { width: number; height: number } {
    if (this.cachedCssWidth > 0 && this.cachedCssHeight > 0) {
      return { width: this.cachedCssWidth, height: this.cachedCssHeight };
    }
    const rawW = this.canvas.clientWidth;
    const rawH = this.canvas.clientHeight;
    const cssW = typeof rawW === "number" ? rawW : 0;
    const cssH = typeof rawH === "number" ? rawH : 0;
    if (cssW > 0 && cssH > 0) {
      this.cachedCssWidth = cssW;
      this.cachedCssHeight = cssH;
    }
    return { width: cssW, height: cssH };
  }

  private resetGlStateCache(): void {
    this.glStateBound = false;
    this.lastGlViewportWidth = 0;
    this.lastGlViewportHeight = 0;
    this.lastGlSharpness = Number.NaN;
    this.lastGlBicubic = Number.NaN;
  }

  private syncBackingBufferAndRedraw(commit: boolean): void {
    if (
      this.disposed ||
      this.fatalTriggered ||
      !this.gl ||
      !this.glTexture ||
      !this.glProgram ||
      this.glContextLost ||
      !this.hasGlFrame ||
      this.width <= 0 ||
      this.height <= 0
    ) {
      return;
    }
    const isMobileViewport = detectMobileViewport();
    const backing = this.computeCanvasBackingSize(this.width, this.height, isMobileViewport);
    const curW = this.canvas.width || 0;
    const curH = this.canvas.height || 0;
    if (backing.width === curW && backing.height === curH) {
      return;
    }
    // During continuous pinch gestures (`commit === false`), skip tiny <12% reallocations unless
    // reaching full native source resolution, then snap cleanly on pinch release (`commit === true`).
    if (!commit && curW > 0 && curH > 0 && backing.width !== this.width && backing.height !== this.height) {
      const relW = Math.abs(backing.width - curW) / curW;
      const relH = Math.abs(backing.height - curH) / curH;
      if (relW < 0.12 && relH < 0.12) {
        return;
      }
    }
    this.canvas.width = backing.width;
    this.canvas.height = backing.height;
    this.drawCurrentGlTexture(this.width, this.height, backing.width, backing.height, backing.downscaled, isMobileViewport);
  }

  /**
   * Captures a guaranteed non-black snapshot Blob directly from the next rendered `VideoFrame`
   * (avoiding WebGL2's `preserveDrawingBuffer: false` black-screen artifact with zero permanent VRAM cost).
   * Requests an immediate fresh keyframe and falls back cleanly to canvas readback on timeout.
   */
  public captureSnapshotBlob(opts?: {
    mime?: "image/png" | "image/jpeg";
    quality?: number;
    timeoutMs?: number;
  }): Promise<Blob | null> {
    if (this.disposed || this.fatalTriggered) {
      return Promise.resolve(null);
    }
    const mime: "image/png" | "image/jpeg" = opts?.mime ?? "image/png";
    const quality = typeof opts?.quality === "number" ? Math.max(0.1, Math.min(1, opts.quality)) : 0.92;
    const timeoutMs = Math.max(50, Math.min(2000, opts?.timeoutMs ?? 350));

    return new Promise<Blob | null>((resolve) => {
      const waiter = {
        mime,
        quality,
        resolve,
        timer: setTimeout(() => {
          const idx = this.snapshotWaiters.indexOf(waiter);
          if (idx >= 0) {
            this.snapshotWaiters.splice(idx, 1);
          }
          void this.exportCanvasToBlob(this.canvas, mime, quality).then(resolve);
        }, timeoutMs),
      };
      this.snapshotWaiters.push(waiter);
      // Prompt encoder for an immediate fresh frame so even a static desktop snapshots within ~20-50ms
      this.onRequestKeyframe?.();
    });
  }

  private exportCanvasToBlob(
    canvas: HTMLCanvasElement,
    mime: "image/png" | "image/jpeg",
    quality: number,
  ): Promise<Blob | null> {
    return new Promise<Blob | null>((resolve) => {
      try {
        if (typeof canvas.toBlob === "function") {
          canvas.toBlob((blob) => resolve(blob), mime, quality);
          return;
        }
      } catch {
        // Fall through to dataURL fallback
      }
      resolve(null);
    });
  }

  private flushSnapshotWaitersWithFrame(frame: VideoFrame, w: number, h: number): void {
    if (this.snapshotWaiters.length === 0) return;
    const waiters = this.snapshotWaiters.splice(0, this.snapshotWaiters.length);
    for (const wItem of waiters) {
      clearTimeout(wItem.timer);
    }

    if (typeof document === "undefined" || typeof document.createElement !== "function" || w <= 0 || h <= 0) {
      for (const wItem of waiters) wItem.resolve(null);
      return;
    }

    try {
      const offscreen = document.createElement("canvas");
      offscreen.width = w;
      offscreen.height = h;
      const ctx2d = offscreen.getContext("2d");
      if (!ctx2d) {
        for (const wItem of waiters) wItem.resolve(null);
        return;
      }
      ctx2d.drawImage(frame as unknown as CanvasImageSource, 0, 0, w, h);
      for (const wItem of waiters) {
        void this.exportCanvasToBlob(offscreen, wItem.mime, wItem.quality).then(wItem.resolve);
      }
    } catch {
      for (const wItem of waiters) wItem.resolve(null);
    }
  }

  public getMetrics(): WebCodecsPipelineMetrics {
    const now = nowMs();
    this.pruneRenderTimestamps(now);
    const queueSize =
      this.decoder && this.decoder.state === "configured" ? this.decoder.decodeQueueSize : 0;

    this.rotateGapWindowIfNeeded(now);
    return {
      renderFps: this.renderTimestamps.length,
      decodeMs: Math.round(this.decodeMs * 10) / 10,
      queueSize,
      droppedFrames: this.droppedFrames,
      coalescedFrames: this.coalescedFrames,
      recoveries: this.totalRecoveries,
      width: this.width,
      height: this.height,
      lastFrameId: this.lastFrameId,
      rafHz: this.rafTimestamps.length,
      maxBurst: Math.max(this.prevMaxBurst, this.maxBurst),
      rxGapMs: Math.round(Math.max(this.prevRxGapMs, this.windowRxGapMs)),
      rafGapMs: Math.round(Math.max(this.prevRafGapMs, this.windowRafGapMs)),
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
    const feedNow = nowMs();
    this.rotateGapWindowIfNeeded(feedNow);
    if (this.lastFeedAt > 0) {
      const feedGap = feedNow - this.lastFeedAt;
      if (feedGap >= 0 && feedGap < 1000 && feedGap > this.windowRxGapMs) {
        this.windowRxGapMs = feedGap;
      }
    }
    this.lastFeedAt = feedNow;

    // Drop delta frames until a valid keyframe has configured/synced the decoder
    if ((!this.configured || this.awaitingKeyFrame) && !frame.isKeyFrame) {
      this.droppedFrames += 1;
      this.requestKeyframeThrottled();
      return;
    }

    // Discontinuity guard: if a delta frame arrives after a missing frameId gap, never feed
    // an orphaned P-frame with a missing reference into VideoDecoder (which crashes HW decode!)
    if (!frame.isKeyFrame && this.lastDecodedFrameId !== null && frame.frameId > 0) {
      const expectedNext = this.lastDecodedFrameId === 0xffffffff ? 1 : this.lastDecodedFrameId + 1;
      if (frame.frameId !== expectedNext) {
        this.awaitingKeyFrame = true;
        this.droppedFrames += 1;
        this.requestKeyframeThrottled();
        return;
      }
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
      } else if (frame.codec === "hevc" && frame.isAnnexB !== false) {
        const nalus = parseAnnexBNalus(frame.data);
        const extracted = extractHevcParamSets(nalus);

        if (extracted.vps) {
          this.pendingHevcVps = copyBytes(extracted.vps);
        }
        if (extracted.sps) {
          this.pendingHevcSps = copyBytes(extracted.sps);
        }
        if (extracted.pps) {
          this.pendingHevcPps = copyBytes(extracted.pps);
        }
        if (extracted.hasIdr) {
          isKey = true;
        }

        const effectiveVps = extracted.vps ?? this.pendingHevcVps;
        const effectiveSps = extracted.sps ?? this.pendingHevcSps;
        const effectivePps = extracted.pps ?? this.pendingHevcPps;

        const dimensionsChanged =
          frame.width > 0 &&
          frame.height > 0 &&
          this.configuredWidth > 0 &&
          this.configuredHeight > 0 &&
          (frame.width !== this.configuredWidth || frame.height !== this.configuredHeight);

        if (effectiveVps && effectiveSps && effectivePps) {
          const paramSetChanged =
            !bytesEqual(effectiveVps, this.lastHevcVps) ||
            !bytesEqual(effectiveSps, this.lastHevcSps) ||
            !bytesEqual(effectivePps, this.lastHevcPps);
          const needsConfigure =
            !this.configured ||
            this.activeCodec !== "hevc" ||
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
            const hvcC = buildHvcCDescription(effectiveVps, effectiveSps, effectivePps);
            const codecStr = codecStringFromHevcSps(effectiveSps);
            this.configureDecoder({
              codec: codecStr,
              description: hvcC,
              optimizeForLatency: true,
              ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
              ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
            });
            this.lastHevcVps = copyBytes(effectiveVps);
            this.lastHevcSps = copyBytes(effectiveSps);
            this.lastHevcPps = copyBytes(effectivePps);
            this.activeCodec = "hevc";
            this.useAnnexBFallback = false;
            this.configuredWidth = frame.width;
            this.configuredHeight = frame.height;
            this.configured = true;
          }

          if (extracted.vclNalus.length === 0) {
            return;
          }
          chunkData = nalusToAvcc(extracted.vclNalus);
        } else {
          // HEVC Annex-B fallback when inline VPS/SPS/PPS are absent
          const needsConfigure =
            !this.configured ||
            this.activeCodec !== "hevc" ||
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
              codec: "hvc1.1.6.L120.90",
              hevc: { format: "annexb" },
              optimizeForLatency: true,
              ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
              ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
            });
            this.activeCodec = "hevc";
            this.useAnnexBFallback = true;
            this.configuredWidth = frame.width;
            this.configuredHeight = frame.height;
            this.configured = true;
          }
          chunkData = toArrayBufferView(frame.data);
        }
      } else if (frame.codec === "hevc") {
        // Pre-formatted HVCC HEVC frame
        const dimensionsChanged =
          frame.width > 0 &&
          frame.height > 0 &&
          this.configuredWidth > 0 &&
          this.configuredHeight > 0 &&
          (frame.width !== this.configuredWidth || frame.height !== this.configuredHeight);
        if (!this.configured || this.activeCodec !== "hevc" || dimensionsChanged) {
          if (!isKey) {
            this.awaitingKeyFrame = true;
            this.droppedFrames += 1;
            this.requestKeyframeThrottled();
            return;
          }
          const description =
            this.pendingHevcVps && this.pendingHevcSps && this.pendingHevcPps
              ? buildHvcCDescription(this.pendingHevcVps, this.pendingHevcSps, this.pendingHevcPps)
              : undefined;
          const codecStr = this.pendingHevcSps
            ? codecStringFromHevcSps(this.pendingHevcSps)
            : "hvc1.1.6.L120.90";
          this.configureDecoder({
            codec: codecStr,
            ...(description ? { description } : {}),
            optimizeForLatency: true,
            ...(frame.width > 0 ? { codedWidth: frame.width } : {}),
            ...(frame.height > 0 ? { codedHeight: frame.height } : {}),
          });
          this.activeCodec = "hevc";
          this.useAnnexBFallback = false;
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
      this.lastDecodedFrameId = frame.frameId;
      if (isKey) {
        this.awaitingKeyFrame = false;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleRecoverableDecoderError(`WebCodecs decode error: ${msg}`);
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
        this.handleRecoverableDecoderError(`VideoDecoder error: ${msg}`);
      },
    });
    this.decoder = decoder;
    return decoder;
  }

  private configureDecoder(baseConfig: Omit<ExtendedVideoDecoderConfig, "hardwareAcceleration">): void {
    const decoder = this.ensureDecoder();
    const withColorSpace: Omit<ExtendedVideoDecoderConfig, "hardwareAcceleration"> = {
      colorSpace: {
        primaries: "bt709",
        transfer: "bt709",
        matrix: "bt709",
        fullRange: false,
      },
      ...baseConfig,
    };

    if (!this.preferHardwareFailed) {
      try {
        decoder.configure({
          ...withColorSpace,
          hardwareAcceleration: "prefer-hardware",
        });
        return;
      } catch {
        this.preferHardwareFailed = true;
      }
    }

    const retryDecoder = this.ensureDecoder();
    retryDecoder.configure({
      ...withColorSpace,
      hardwareAcceleration: "no-preference",
    });
  }

  private clearFrameQueue(): void {
    while (this.frameQueue.length > 0) {
      const stale = this.frameQueue.shift();
      if (stale) this.closeFrameSafely(stale);
    }
    this.pacingHighWaterTicks = 0;
    this.rafEmptyTicks = 0;
  }

  private handleDecodedFrame(frame: VideoFrame): void {
    if (this.disposed || this.fatalTriggered) {
      this.closeFrameSafely(frame);
      return;
    }

    this.recordDecodeLatency(frame.timestamp);

    this.frameQueue.push(frame);
    if (this.frameQueue.length > this.maxBurst) {
      this.maxBurst = this.frameQueue.length;
    }
    // Adaptive 6-frame micro-jitter pacing FIFO absorbs 50ms+ WAN SCTP arrival bursts into locked
    // 60fps with zero dropped frames; trim down to 4 immediately if a real stall backs up >=7 frames.
    if (this.frameQueue.length > MAX_PACING_QUEUE) {
      while (this.frameQueue.length > PACING_TRIM_TARGET) {
        const stale = this.frameQueue.shift();
        if (stale) this.closeFrameSafely(stale);
        this.coalescedFrames += 1;
      }
      this.pacingHighWaterTicks = 0;
    }
    this.rafEmptyTicks = 0;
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
      const uSharpness = candidate.getUniformLocation(program, "u_sharpness");
      const uBicubic = candidate.getUniformLocation(program, "u_bicubic");

      this.gl = candidate;
      this.glProgram = program;
      this.glTexture = texture;
      this.glSharpnessLoc = uSharpness;
      this.glBicubicLoc = uBicubic;
      this.glContextLost = false;
      this.resetGlStateCache();
      this.glStateBound = true;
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
    this.glSharpnessLoc = null;
    this.glBicubicLoc = null;
    this.hasGlFrame = false;
    this.resetGlStateCache();
  }

  /**
   * Computes optimal backing dimensions for the WebGL2 canvas:
   * - Uses full native Retina DPR (`[1..3]`) multiplied by active CSS `zoomScale` so both desktop
   *   HiDPI displays and mobile pinch-zoomed screens always render crisp 1:1 physical pixels up to
   *   full decoded source resolution (`videoWidth x videoHeight`).
   */
  private computeCanvasBackingSize(
    videoWidth: number,
    videoHeight: number,
    isMobileViewport: boolean,
  ): { width: number; height: number; downscaled: boolean } {
    if (videoWidth <= 0 || videoHeight <= 0) {
      return { width: videoWidth, height: videoHeight, downscaled: false };
    }
    const { width: cssW, height: cssH } = this.getEffectiveCssSize();
    if (cssW <= 0 || cssH <= 0) {
      return { width: videoWidth, height: videoHeight, downscaled: false };
    }
    const rawDpr =
      typeof window !== "undefined" && typeof window.devicePixelRatio === "number" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const effectiveScale = computeCanvasBackingScale({
      rawDpr,
      isMobileViewport,
      cssWidth: cssW,
      cssHeight: cssH,
      videoWidth,
      videoHeight,
      zoomScale: this.zoomScale,
    });
    const fitScale = Math.min(cssW / videoWidth, cssH / videoHeight);
    const physW = Math.round(videoWidth * fitScale * effectiveScale);
    const physH = Math.round(videoHeight * fitScale * effectiveScale);
    // Only shrink backing buffer when the physical (zoom-adjusted) viewport is genuinely smaller than
    // the decoded video (avoiding tiny transient layout collapse or unnecessary upscaling).
    if (physW >= 64 && physH >= 64 && (physW + 8 < videoWidth || physH + 8 < videoHeight)) {
      return {
        width: Math.min(videoWidth, physW),
        height: Math.min(videoHeight, physH),
        downscaled: true,
      };
    }
    return { width: videoWidth, height: videoHeight, downscaled: false };
  }

  private resolveEffectiveSharpness(
    videoWidth: number,
    videoHeight: number,
    bicubicDownscaled: boolean,
    isMobileViewport: boolean,
  ): number {
    if (this.sharpnessOverride !== null) {
      return this.sharpnessOverride;
    }
    if (bicubicDownscaled) {
      // Catmull-Rom negative lobes already add crispness; keep CAS gentle so thin CJK strokes never ring/halo
      return 0.28;
    }
    const { width: cssW, height: cssH } = this.getEffectiveCssSize();
    const rawDpr = typeof window !== "undefined" && typeof window.devicePixelRatio === "number" ? window.devicePixelRatio : 1;
    const effectiveScale = computeCanvasBackingScale({
      rawDpr,
      isMobileViewport,
      cssWidth: cssW,
      cssHeight: cssH,
      videoWidth,
      videoHeight,
      zoomScale: this.zoomScale,
    });
    if (cssW > 0 && cssH > 0 && videoWidth > 0 && videoHeight > 0) {
      const displayPhysW = cssW * effectiveScale;
      const displayPhysH = cssH * effectiveScale;
      const isScaled = Math.abs(displayPhysW - videoWidth) > 24 || Math.abs(displayPhysH - videoHeight) > 24;
      return isScaled ? 0.36 : 0.22;
    }
    return 0.28;
  }

  private drawCurrentGlTexture(
    videoWidth: number,
    videoHeight: number,
    backingWidth: number,
    backingHeight: number,
    downscaled: boolean,
    isMobileViewport: boolean,
  ): void {
    if (!this.gl || !this.glTexture || !this.glProgram || this.glContextLost) return;
    if (!this.glStateBound) {
      this.gl.useProgram(this.glProgram);
      this.gl.activeTexture(this.gl.TEXTURE0);
      this.gl.bindTexture(this.gl.TEXTURE_2D, this.glTexture);
      this.glStateBound = true;
    }
    const vpW = this.canvas.width || backingWidth || videoWidth;
    const vpH = this.canvas.height || backingHeight || videoHeight;
    if (vpW !== this.lastGlViewportWidth || vpH !== this.lastGlViewportHeight) {
      this.gl.viewport(0, 0, vpW, vpH);
      this.lastGlViewportWidth = vpW;
      this.lastGlViewportHeight = vpH;
    }
    const nextSharpness = this.resolveEffectiveSharpness(
      videoWidth,
      videoHeight,
      downscaled,
      isMobileViewport,
    );
    if (
      this.glSharpnessLoc !== null &&
      typeof this.gl.uniform1f === "function" &&
      nextSharpness !== this.lastGlSharpness
    ) {
      this.gl.uniform1f(this.glSharpnessLoc, nextSharpness);
      this.lastGlSharpness = nextSharpness;
    }
    const nextBicubic = downscaled ? 1.0 : 0.0;
    if (
      this.glBicubicLoc !== null &&
      typeof this.gl.uniform1f === "function" &&
      nextBicubic !== this.lastGlBicubic
    ) {
      this.gl.uniform1f(this.glBicubicLoc, nextBicubic);
      this.lastGlBicubic = nextBicubic;
    }
    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4);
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
    const tickNow = nowMs();
    this.rotateGapWindowIfNeeded(tickNow);
    if (this.lastRafTickAt > 0 && this.frameQueue.length > 0) {
      const rafGap = tickNow - this.lastRafTickAt;
      if (rafGap >= 0 && rafGap < 1000 && rafGap > this.windowRafGapMs) {
        this.windowRafGapMs = rafGap;
      }
    }
    this.lastRafTickAt = tickNow;
    this.rafTimestamps.push(tickNow);
    this.pruneRenderTimestamps(tickNow);

    if (this.frameQueue.length === 0) {
      this.pacingHighWaterTicks = 0;
      this.rafEmptyTicks += 1;
      if (this.rafEmptyTicks < RAF_KEEPALIVE_EMPTY_TICKS && !this.disposed && !this.fatalTriggered) {
        this.scheduleRender();
      }
      return;
    }
    this.rafEmptyTicks = 0;

    if (this.frameQueue.length >= PACING_HIGH_WATER_DEPTH) {
      this.pacingHighWaterTicks += 1;
      if (this.pacingHighWaterTicks >= PACING_HIGH_WATER_TICKS) {
        const stale = this.frameQueue.shift();
        if (stale) this.closeFrameSafely(stale);
        this.coalescedFrames += 1;
        this.pacingHighWaterTicks = 0;
      }
    } else if (this.frameQueue.length <= 1) {
      this.pacingHighWaterTicks = 0;
    }
    const frame = this.frameQueue.shift();
    if (!frame) return;

    if (!this.disposed && !this.fatalTriggered) {
      this.scheduleRender();
    }

    try {
      if (this.disposed || this.fatalTriggered) {
        return;
      }

      const w = frame.displayWidth || frame.codedWidth || this.configuredWidth || this.width;
      const h = frame.displayHeight || frame.codedHeight || this.configuredHeight || this.height;
      let dimsChanged = false;
      const useWebGl = Boolean(this.gl && this.glTexture && this.glProgram && !this.glContextLost);
      const isMobileViewport = detectMobileViewport();
      // Keep 2D canvas fallback at full native decoded resolution so zooming never stretches a shrunken bitmap.
      const backing = useWebGl
        ? this.computeCanvasBackingSize(w, h, isMobileViewport)
        : { width: w, height: h, downscaled: false };

      if (w > 0 && h > 0) {
        if (this.canvas.width !== backing.width || this.canvas.height !== backing.height) {
          this.canvas.width = backing.width;
          this.canvas.height = backing.height;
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
        if (!this.glStateBound) {
          this.gl.useProgram(this.glProgram);
          this.gl.activeTexture(this.gl.TEXTURE0);
          this.gl.bindTexture(this.gl.TEXTURE_2D, this.glTexture);
          this.glStateBound = true;
        }
        this.gl.texImage2D(
          this.gl.TEXTURE_2D,
          0,
          this.gl.RGBA,
          this.gl.RGBA,
          this.gl.UNSIGNED_BYTE,
          frame as unknown as TexImageSource,
        );
        this.hasGlFrame = true;
        this.drawCurrentGlTexture(w, h, backing.width, backing.height, backing.downscaled, isMobileViewport);
      } else if (this.ctx) {
        this.ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0);
      }

      if (this.snapshotWaiters.length > 0) {
        this.flushSnapshotWaitersWithFrame(frame, this.canvas.width || w, this.canvas.height || h);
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

  private rotateGapWindowIfNeeded(now: number): void {
    if (this.gapWindowResetAt === 0) {
      this.gapWindowResetAt = now;
      return;
    }
    if (now - this.gapWindowResetAt >= 2000) {
      this.prevMaxBurst = this.maxBurst;
      this.maxBurst = 0;
      this.prevRxGapMs = this.windowRxGapMs;
      this.windowRxGapMs = 0;
      this.prevRafGapMs = this.windowRafGapMs;
      this.windowRafGapMs = 0;
      this.gapWindowResetAt = now;
    }
  }

  private pruneRenderTimestamps(now: number): void {
    const cutoff = now - 1000;
    while (this.renderTimestamps.length > 0 && this.renderTimestamps[0]! < cutoff) {
      this.renderTimestamps.shift();
    }
    while (this.rafTimestamps.length > 0 && this.rafTimestamps[0]! < cutoff) {
      this.rafTimestamps.shift();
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

  private handleRecoverableDecoderError(message: string): void {
    if (this.fatalTriggered || this.disposed) return;

    const now = nowMs();
    while (
      this.recoveryTimestamps.length > 0 &&
      now - this.recoveryTimestamps[0]! > DECODER_RECOVERY_WINDOW_MS
    ) {
      this.recoveryTimestamps.shift();
    }
    this.recoveryTimestamps.push(now);

    // Tear down broken decoder & queued frames cleanly before deciding recovery vs fatal
    this.clearFrameQueue();
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") {
          this.decoder.close();
        }
      } catch {
        // Ignore close error on already-errored VideoDecoder
      }
      this.decoder = null;
    }
    this.configured = false;
    this.awaitingKeyFrame = true;
    this.lastDecodedFrameId = null;
    this.lastSps = null;
    this.lastPps = null;
    this.lastHevcVps = null;
    this.lastHevcSps = null;
    this.lastHevcPps = null;
    this.submitTimes.length = 0;

    if (this.recoveryTimestamps.length > this.maxRecoveriesBeforeFatal) {
      this.handleFatalError(message);
      return;
    }

    this.totalRecoveries += 1;
    // After 2 consecutive HW decode failures in window, fall back to no-preference before giving up
    if (this.recoveryTimestamps.length >= 2) {
      this.preferHardwareFailed = true;
    }
    // Request a fresh IDR immediately (bypass normal throttle for fast <100ms self-healing)
    this.lastKeyframeRequestAt = -Infinity;
    this.requestKeyframeThrottled();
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
    if (this.snapshotWaiters.length > 0) {
      const pending = this.snapshotWaiters.splice(0, this.snapshotWaiters.length);
      for (const item of pending) {
        clearTimeout(item.timer);
        item.resolve(null);
      }
    }
    this.clearFrameQueue();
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
    this.lastHevcVps = null;
    this.lastHevcSps = null;
    this.lastHevcPps = null;
    this.pendingHevcVps = null;
    this.pendingHevcSps = null;
    this.pendingHevcPps = null;
    this.lastDecodedFrameId = null;
    this.submitTimes.length = 0;
    this.renderTimestamps.length = 0;
    this.rafTimestamps.length = 0;
    this.maxBurst = 0;
  }
}
