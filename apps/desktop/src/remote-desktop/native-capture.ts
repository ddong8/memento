import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync as nodeExistsSync, statSync as nodeStatSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

import {
  REMOTE_DESKTOP_VIDEO_MAX_FRAME_BYTES,
  type RemoteDesktopNativeVideoCodec,
} from "@memento/core";

export const MFV1_MAGIC = 0x4d465631; // "MFV1"
export const MFV1_HEADER_BYTES = 24;
export const MFV1_MAX_PAYLOAD_BYTES = REMOTE_DESKTOP_VIDEO_MAX_FRAME_BYTES; // 4 MB
export const MFV1_FLAG_KEYFRAME = 0x01;
export const MFV1_FLAG_ANNEXB = 0x04;
export const MFV1_CODEC_H264 = 1;
export const MFV1_CODEC_HEVC = 2;

const DEFAULT_READY_TIMEOUT_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_STOP_FORCE_KILL_MS = 800;

export interface NativeCaptureFrame {
  codec: RemoteDesktopNativeVideoCodec;
  isKeyFrame: boolean;
  width: number;
  height: number;
  frameId: number;
  timestampUs: number;
  encodeMs: number;
  payload: Uint8Array;
}

export interface NativeCaptureReadyInfo {
  codec: RemoteDesktopNativeVideoCodec;
  encoder: string;
  width: number;
  height: number;
  fps: number;
}

export interface NativeCaptureProbeResult {
  available: boolean;
  backend: "sidecar" | "linux-ffmpeg" | "none";
  binaryPath?: string;
  codecs: RemoteDesktopNativeVideoCodec[];
  encoder?: string;
  ffmpegEncoder?: "h264_nvenc" | "h264_vaapi" | "libx264";
  ffmpegHevcEncoder?: "hevc_nvenc" | "hevc_vaapi";
  vaapiDevice?: string;
  reason?: string;
}

export interface ResolveNativeCaptureBinaryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  appRoot?: string;
  existsSync?: (path: string) => boolean;
}

export interface NativeCaptureStartOptions {
  displayId: string;
  x?: number;
  y?: number;
  width: number;
  height: number;
  sourceWidth?: number;
  sourceHeight?: number;
  fps: number;
  bitrateKbps: number;
  codec: RemoteDesktopNativeVideoCodec;
  hideCursor?: boolean;
  onFrame: (frame: NativeCaptureFrame) => void;
  onReady?: (info: NativeCaptureReadyInfo) => void;
  onReconfigured?: (info: Record<string, unknown>) => void;
  onError: (reason: string) => void;
}

export interface NativeCaptureReconfigureOptions {
  displayId?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  fps?: number;
  bitrateKbps?: number;
  codec?: RemoteDesktopNativeVideoCodec;
  hideCursor?: boolean;
}

export interface NativeCaptureControllerDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  appRoot?: string;
  readyTimeoutMs?: number;
  probeTimeoutMs?: number;
  stopForceKillMs?: number;
  log?: (line: string) => void;
  existsSync?: (path: string) => boolean;
  resolveBinary?: () => string | null;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
}

function isExistingRegularFile(filePath: string, customExists?: (p: string) => boolean): boolean {
  if (!filePath) return false;
  if (customExists) return customExists(filePath);
  try {
    if (!nodeExistsSync(filePath)) return false;
    return nodeStatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultAppRootCandidates(): string[] {
  const candidates: string[] = [];
  if (typeof __dirname === "string" && __dirname.length > 0) {
    // Bundled layout: apps/desktop/dist/main.cjs -> parent is apps/desktop
    candidates.push(resolvePath(__dirname, ".."));
    // Source/test layout: apps/desktop/src/remote-desktop -> grandparent is apps/desktop
    candidates.push(resolvePath(__dirname, "../.."));
  }
  return [...new Set(candidates)];
}

/**
 * Locates the platform-specific native GPU capture/encode sidecar binary in priority order:
 * 1. `process.env.MEMENTO_NATIVE_CAPTURE_BIN`
 * 2. `<resourcesPath>/native/<binName>` (packaged Electron extraResources)
 * 3. `<appRoot>/dist-native/<binName>` (local dev/build output)
 */
export function resolveNativeCaptureBinary(opts: ResolveNativeCaptureBinaryOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const binName = platform === "win32" ? "memento-capture.exe" : "memento-capture";
  const customExists = opts.existsSync;

  const envBin = typeof env.MEMENTO_NATIVE_CAPTURE_BIN === "string" ? env.MEMENTO_NATIVE_CAPTURE_BIN.trim() : "";
  if (envBin && isExistingRegularFile(envBin, customExists)) {
    return envBin;
  }

  const resourcesPath =
    opts.resourcesPath !== undefined
      ? opts.resourcesPath
      : typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
        ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
        : "";
  if (resourcesPath) {
    const packagedCandidate = join(resourcesPath, "native", binName);
    if (isExistingRegularFile(packagedCandidate, customExists)) {
      return packagedCandidate;
    }
  }

  const appRoots = opts.appRoot ? [opts.appRoot] : defaultAppRootCandidates();
  for (const root of appRoots) {
    const devCandidate = join(root, "dist-native", binName);
    if (isExistingRegularFile(devCandidate, customExists)) {
      return devCandidate;
    }
  }

  return null;
}

/**
 * Encodes a single `NativeCaptureFrame` into the 24-byte big-endian `MFV1` binary wire format.
 */
export function encodeMfv1Frame(frame: NativeCaptureFrame): Buffer {
  const payload = frame.payload;
  const packet = Buffer.allocUnsafe(MFV1_HEADER_BYTES + payload.byteLength);
  const flags = (frame.isKeyFrame ? MFV1_FLAG_KEYFRAME : 0) | MFV1_FLAG_ANNEXB;
  const codecId = frame.codec === "hevc" ? MFV1_CODEC_HEVC : MFV1_CODEC_H264;
  const width = Math.max(0, Math.min(0xffff, Math.round(frame.width)));
  const height = Math.max(0, Math.min(0xffff, Math.round(frame.height)));
  const frameId = frame.frameId >>> 0;
  const timestampUs = frame.timestampUs >>> 0;
  const encodeMsX10 = Math.max(0, Math.min(0xffff, Math.round(frame.encodeMs * 10)));

  packet.writeUInt32BE(MFV1_MAGIC, 0);
  packet.writeUInt8(flags, 4);
  packet.writeUInt8(codecId, 5);
  packet.writeUInt16BE(width, 6);
  packet.writeUInt16BE(height, 8);
  packet.writeUInt32BE(frameId, 10);
  packet.writeUInt32BE(timestampUs, 14);
  packet.writeUInt16BE(encodeMsX10, 18);
  packet.writeUInt32BE(payload.byteLength >>> 0, 20);
  packet.set(payload, MFV1_HEADER_BYTES);
  return packet;
}

/**
 * Streaming parser for the native sidecar stdout `MFV1` binary frame protocol.
 * Handles arbitrary TCP/pipe chunk splits, coalesced multi-frame bursts, magic validation,
 * and strict payload size caps (resetting state and throwing on corrupt or >4MB packets).
 */
export class Mfv1StreamParser {
  private readonly maxPayloadBytes: number;
  private readonly onFrame?: (frame: NativeCaptureFrame) => void;
  private pending: Buffer = Buffer.alloc(0);

  constructor(opts?: { maxPayloadBytes?: number; onFrame?: (frame: NativeCaptureFrame) => void }) {
    this.maxPayloadBytes = Math.max(1024, opts?.maxPayloadBytes ?? MFV1_MAX_PAYLOAD_BYTES);
    this.onFrame = opts?.onFrame;
  }

  get pendingBytes(): number {
    return this.pending.byteLength;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
  }

  push(chunk: Buffer | Uint8Array): NativeCaptureFrame[] {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    const work = this.pending.byteLength === 0 ? incoming : Buffer.concat([this.pending, incoming]);
    const frames: NativeCaptureFrame[] = [];
    let offset = 0;
    const totalLen = work.byteLength;

    while (totalLen - offset >= MFV1_HEADER_BYTES) {
      const magic = work.readUInt32BE(offset);
      if (magic !== MFV1_MAGIC) {
        this.reset();
        throw new Error(`Invalid MFV1 frame magic: 0x${magic.toString(16).padStart(8, "0")}`);
      }

      const flags = work.readUInt8(offset + 4);
      const codecId = work.readUInt8(offset + 5);
      let codec: RemoteDesktopNativeVideoCodec;
      if (codecId === MFV1_CODEC_H264) {
        codec = "h264";
      } else if (codecId === MFV1_CODEC_HEVC) {
        codec = "hevc";
      } else {
        this.reset();
        throw new Error(`Unsupported MFV1 codec id: ${codecId}`);
      }

      const width = work.readUInt16BE(offset + 6);
      const height = work.readUInt16BE(offset + 8);
      const frameId = work.readUInt32BE(offset + 10);
      const timestampUs = work.readUInt32BE(offset + 14);
      const encodeMsX10 = work.readUInt16BE(offset + 18);
      const payloadLen = work.readUInt32BE(offset + 20);

      if (payloadLen === 0 || payloadLen > this.maxPayloadBytes) {
        this.reset();
        throw new Error(`Invalid MFV1 payload length: ${payloadLen} (max ${this.maxPayloadBytes})`);
      }

      const frameBytes = MFV1_HEADER_BYTES + payloadLen;
      if (totalLen - offset < frameBytes) {
        break;
      }

      // Copy into an exact-sized Uint8Array so Electron IPC structured-clone never drags an oversized Node slab.
      const payload = new Uint8Array(payloadLen);
      payload.set(work.subarray(offset + MFV1_HEADER_BYTES, offset + frameBytes));

      const frame: NativeCaptureFrame = {
        codec,
        isKeyFrame: Boolean(flags & MFV1_FLAG_KEYFRAME),
        width,
        height,
        frameId,
        timestampUs,
        encodeMs: encodeMsX10 / 10,
        payload,
      };
      frames.push(frame);
      this.onFrame?.(frame);
      offset += frameBytes;
    }

    if (offset >= totalLen) {
      this.pending = Buffer.alloc(0);
    } else if (offset === 0 && work === this.pending) {
      // Keep existing pending buffer untouched when incomplete.
    } else {
      const remaining = totalLen - offset;
      const tail = Buffer.allocUnsafe(remaining);
      work.copy(tail, 0, offset, totalLen);
      this.pending = tail;
    }

    return frames;
  }
}

interface NalBoundary {
  start: number;
  headerOffset: number;
}

function findAnnexBStartCodes(buf: Buffer): NalBoundary[] {
  const result: NalBoundary[] = [];
  const len = buf.byteLength;
  let i = 0;
  while (i + 2 < len) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) {
        result.push({ start: i, headerOffset: i + 3 });
        i += 3;
        continue;
      }
      if (i + 3 < len && buf[i + 2] === 0 && buf[i + 3] === 1) {
        result.push({ start: i, headerOffset: i + 4 });
        i += 4;
        continue;
      }
    }
    i += 1;
  }
  return result;
}

/**
 * Splits a continuous raw H.264 Annex-B byte stream (e.g. from Linux `ffmpeg -f h264 pipe:1`)
 * into discrete access units (complete encoded video frames), caching SPS/PPS so every IDR
 * keyframe is self-contained for WebCodecs decoding.
 */
export class H264AnnexBAccessUnitSplitter {
  private readonly maxFrameBytes: number;
  private pending: Buffer = Buffer.alloc(0);
  private currentNals: Buffer[] = [];
  private currentBytes = 0;
  private currentHasVcl = false;
  private currentIsKeyFrame = false;
  private cachedSps: Buffer | null = null;
  private cachedPps: Buffer | null = null;

  constructor(maxFrameBytes = MFV1_MAX_PAYLOAD_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
    this.currentNals = [];
    this.currentBytes = 0;
    this.currentHasVcl = false;
    this.currentIsKeyFrame = false;
    this.cachedSps = null;
    this.cachedPps = null;
  }

  push(chunk: Buffer | Uint8Array): Array<{ isKeyFrame: boolean; payload: Uint8Array }> {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const work = this.pending.byteLength === 0 ? incoming : Buffer.concat([this.pending, incoming]);
    const codes = findAnnexBStartCodes(work);
    const emitted: Array<{ isKeyFrame: boolean; payload: Uint8Array }> = [];

    if (codes.length === 0) {
      if (work.byteLength > this.maxFrameBytes) {
        this.reset();
      } else {
        this.pending = Buffer.from(work);
      }
      return emitted;
    }

    // Complete NAL units are bounded between codes[k] and codes[k + 1]; the final NAL waits for the next start code.
    for (let k = 0; k < codes.length - 1; k++) {
      const cur = codes[k]!;
      const next = codes[k + 1]!;
      if (cur.headerOffset >= next.start) continue;
      const nalUnit = work.subarray(cur.start, next.start);
      const nalHeader = work[cur.headerOffset] ?? 0;
      const nalType = nalHeader & 0x1f;
      const firstSliceByte = cur.headerOffset + 1 < next.start ? (work[cur.headerOffset + 1] ?? 0) : 0;

      const isVcl = nalType === 1 || nalType === 5;
      const isNewSliceStart = isVcl && (firstSliceByte & 0x80) !== 0;
      const startsNewAu =
        this.currentHasVcl && (nalType === 9 || nalType === 7 || nalType === 8 || nalType === 6 || isNewSliceStart);

      if (startsNewAu) {
        const frame = this.flushCurrentAu();
        if (frame) emitted.push(frame);
      }

      if (nalType === 7) {
        this.cachedSps = Buffer.from(nalUnit);
      } else if (nalType === 8) {
        this.cachedPps = Buffer.from(nalUnit);
      }

      if (this.currentBytes + nalUnit.byteLength > this.maxFrameBytes) {
        this.currentNals = [];
        this.currentBytes = 0;
        this.currentHasVcl = false;
        this.currentIsKeyFrame = false;
        continue;
      }

      this.currentNals.push(Buffer.from(nalUnit));
      this.currentBytes += nalUnit.byteLength;
      if (isVcl) {
        this.currentHasVcl = true;
        if (nalType === 5) this.currentIsKeyFrame = true;
      }
    }

    const tailStart = codes[codes.length - 1]!.start;
    if (work.byteLength - tailStart > this.maxFrameBytes) {
      this.pending = Buffer.alloc(0);
    } else {
      const tail = Buffer.allocUnsafe(work.byteLength - tailStart);
      work.copy(tail, 0, tailStart, work.byteLength);
      this.pending = tail;
    }

    return emitted;
  }

  private flushCurrentAu(): { isKeyFrame: boolean; payload: Uint8Array } | null {
    if (!this.currentHasVcl || this.currentNals.length === 0) {
      this.currentNals = [];
      this.currentBytes = 0;
      this.currentHasVcl = false;
      this.currentIsKeyFrame = false;
      return null;
    }

    const parts: Buffer[] = [];
    if (this.currentIsKeyFrame) {
      const hasSps = this.currentNals.some((n) => (n[n[2] === 1 ? 3 : 4]! & 0x1f) === 7);
      const hasPps = this.currentNals.some((n) => (n[n[2] === 1 ? 3 : 4]! & 0x1f) === 8);
      if (!hasSps && this.cachedSps) parts.push(this.cachedSps);
      if (!hasPps && this.cachedPps) parts.push(this.cachedPps);
    }
    for (const nal of this.currentNals) parts.push(nal);

    let total = 0;
    for (const part of parts) total += part.byteLength;
    const payload = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      payload.set(part, offset);
      offset += part.byteLength;
    }

    const isKeyFrame = this.currentIsKeyFrame;
    this.currentNals = [];
    this.currentBytes = 0;
    this.currentHasVcl = false;
    this.currentIsKeyFrame = false;
    return { isKeyFrame, payload };
  }
}

/**
 * Splits a raw HEVC (H.265) Annex-B byte stream (from Linux ffmpeg `hevc_nvenc`/`hevc_vaapi`)
 * into individual Access Units, caching VPS/SPS/PPS and prepending them to IDR/CRA keyframes.
 */
export class HevcAnnexBAccessUnitSplitter {
  private readonly maxBufferBytes: number;
  private pending: Buffer = Buffer.alloc(0);
  private cachedVps: Buffer | null = null;
  private cachedSps: Buffer | null = null;
  private cachedPps: Buffer | null = null;
  private currentNals: Buffer[] = [];
  private currentBytes = 0;
  private currentHasVcl = false;
  private currentIsKeyFrame = false;

  constructor(maxBufferBytes = MFV1_MAX_PAYLOAD_BYTES) {
    this.maxBufferBytes = Math.max(65_536, maxBufferBytes);
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
    this.currentNals = [];
    this.currentBytes = 0;
    this.currentHasVcl = false;
    this.currentIsKeyFrame = false;
  }

  push(chunk: Buffer | Uint8Array): Array<{ isKeyFrame: boolean; payload: Uint8Array }> {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const work = this.pending.byteLength === 0 ? incoming : Buffer.concat([this.pending, incoming]);
    const frames: Array<{ isKeyFrame: boolean; payload: Uint8Array }> = [];

    const positions: Array<{ offset: number; len: number }> = [];
    for (let i = 0; i < work.byteLength - 2; i++) {
      if (work[i] === 0 && work[i + 1] === 0) {
        if (work[i + 2] === 1) {
          positions.push({ offset: i, len: 3 });
          i += 2;
        } else if (i + 3 < work.byteLength && work[i + 2] === 0 && work[i + 3] === 1) {
          positions.push({ offset: i, len: 4 });
          i += 3;
        }
      }
    }

    if (positions.length === 0) {
      this.pending = work.byteLength > this.maxBufferBytes ? Buffer.alloc(0) : work;
      return frames;
    }

    for (let p = 0; p < positions.length - 1; p++) {
      const start = positions[p]!;
      const next = positions[p + 1]!;
      const nalWithStartCode = work.subarray(start.offset, next.offset);
      const nalHeaderOffset = start.len;
      if (nalWithStartCode.byteLength <= nalHeaderOffset + 1) continue;
      const nalType = (nalWithStartCode[nalHeaderOffset]! >> 1) & 0x3f;
      const nalCopy = Buffer.from(nalWithStartCode);

      if (nalType === 32) {
        this.cachedVps = nalCopy;
      } else if (nalType === 33) {
        this.cachedSps = nalCopy;
      } else if (nalType === 34) {
        this.cachedPps = nalCopy;
      }

      const isDelimiter = nalType === 35 || nalType === 32 || nalType === 33 || nalType === 34 || nalType === 39;
      const isVcl = nalType <= 31;
      const isIdr = nalType === 19 || nalType === 20 || nalType === 21;

      if (this.currentHasVcl && (isDelimiter || isVcl)) {
        const flushed = this.flushCurrentAu();
        if (flushed) frames.push(flushed);
      }

      if (this.currentBytes + nalCopy.byteLength > this.maxBufferBytes) {
        this.currentNals = [];
        this.currentBytes = 0;
        this.currentHasVcl = false;
        this.currentIsKeyFrame = false;
      }
      this.currentNals.push(nalCopy);
      this.currentBytes += nalCopy.byteLength;
      if (isVcl) this.currentHasVcl = true;
      if (isIdr) this.currentIsKeyFrame = true;
    }

    const lastStart = positions[positions.length - 1]!;
    const tail = work.subarray(lastStart.offset);
    this.pending = tail.byteLength > this.maxBufferBytes ? Buffer.alloc(0) : Buffer.from(tail);
    return frames;
  }

  private flushCurrentAu(): { isKeyFrame: boolean; payload: Uint8Array } | null {
    if (!this.currentHasVcl || this.currentNals.length === 0) {
      this.currentNals = [];
      this.currentBytes = 0;
      this.currentHasVcl = false;
      this.currentIsKeyFrame = false;
      return null;
    }

    const parts: Buffer[] = [];
    if (this.currentIsKeyFrame) {
      const hasVps = this.currentNals.some((n) => ((n[n[2] === 1 ? 3 : 4]! >> 1) & 0x3f) === 32);
      const hasSps = this.currentNals.some((n) => ((n[n[2] === 1 ? 3 : 4]! >> 1) & 0x3f) === 33);
      const hasPps = this.currentNals.some((n) => ((n[n[2] === 1 ? 3 : 4]! >> 1) & 0x3f) === 34);
      if (!hasVps && this.cachedVps) parts.push(this.cachedVps);
      if (!hasSps && this.cachedSps) parts.push(this.cachedSps);
      if (!hasPps && this.cachedPps) parts.push(this.cachedPps);
    }
    for (const nal of this.currentNals) parts.push(nal);

    let total = 0;
    for (const part of parts) total += part.byteLength;
    const payload = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      payload.set(part, offset);
      offset += part.byteLength;
    }

    const isKeyFrame = this.currentIsKeyFrame;
    this.currentNals = [];
    this.currentBytes = 0;
    this.currentHasVcl = false;
    this.currentIsKeyFrame = false;
    return { isKeyFrame, payload };
  }
}

function parseCodecsList(raw: unknown): RemoteDesktopNativeVideoCodec[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteDesktopNativeVideoCodec[] = [];
  for (const item of raw) {
    const s = typeof item === "string" ? item.trim().toLowerCase() : "";
    if ((s === "h264" || s === "hevc") && !out.includes(s)) {
      out.push(s);
    }
  }
  return out;
}

function clampBitrateKbps(kbps: number): number {
  if (!Number.isFinite(kbps)) return 2400;
  return Math.max(300, Math.min(30_000, Math.round(kbps)));
}

function toEvenDimension(value: number, fallback: number): number {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
  const clamped = Math.max(320, Math.min(7680, n));
  return clamped % 2 === 0 ? clamped : Math.max(320, clamped - 1);
}

function clampFps(fps: number): number {
  if (!Number.isFinite(fps)) return 60;
  return Math.max(5, Math.min(120, Math.round(fps)));
}

/**
 * Manages the native GPU screen capture & hardware H.264/HEVC encoder sidecar child process
 * (`memento-capture` on macOS/Windows, or X11 `ffmpeg` NVENC/VAAPI/libx264 on Linux).
 * Handles capability probing, 5-second startup readiness gating, NDJSON control/status IPC,
 * binary `MFV1` stdout demuxing, and fail-fast error notification for seamless WebRTC fallback.
 */
export class NativeCaptureController {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly resourcesPath?: string;
  private readonly appRoot?: string;
  private readonly readyTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly stopForceKillMs: number;
  private readonly log: (line: string) => void;
  private readonly existsSyncFn?: (path: string) => boolean;
  private readonly resolveBinaryFn: () => string | null;
  private readonly spawnFn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

  private cachedProbe: NativeCaptureProbeResult | null = null;
  private child: ChildProcess | null = null;
  private activeBackend: "sidecar" | "linux-ffmpeg" | null = null;
  private activeOpts: NativeCaptureStartOptions | null = null;
  private currentConfig: {
    displayId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    sourceWidth?: number;
    sourceHeight?: number;
    fps: number;
    bitrateKbps: number;
    codec: RemoteDesktopNativeVideoCodec;
    hideCursor: boolean;
  } | null = null;
  private parser: Mfv1StreamParser | null = null;
  private annexBSplitter: H264AnnexBAccessUnitSplitter | HevcAnnexBAccessUnitSplitter | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private isReady = false;
  private errorEmitted = false;
  private encoderName = "";
  private activeCodec: RemoteDesktopNativeVideoCodec | null = null;
  private stderrLineBuf = "";
  private linuxFrameCounter = 0;
  private linuxStartTimeNs = 0n;
  private lastLinuxKeyframeAtMs = 0;
  private lastLinuxRestartAtMs = 0;
  private activeLinuxBitrateKbps = 0;

  constructor(deps: NativeCaptureControllerDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.resourcesPath = deps.resourcesPath;
    this.appRoot = deps.appRoot;
    this.readyTimeoutMs = Math.max(100, deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    this.probeTimeoutMs = Math.max(100, deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.stopForceKillMs = Math.max(50, deps.stopForceKillMs ?? DEFAULT_STOP_FORCE_KILL_MS);
    this.log = deps.log ?? (() => {});
    this.existsSyncFn = deps.existsSync;
    this.resolveBinaryFn =
      deps.resolveBinary ??
      (() =>
        resolveNativeCaptureBinary({
          platform: this.platform,
          env: this.env,
          resourcesPath: this.resourcesPath,
          appRoot: this.appRoot,
          existsSync: this.existsSyncFn,
        }));
    this.spawnFn = deps.spawn ?? ((cmd, args, options) => nodeSpawn(cmd, args, options));
  }

  get running(): boolean {
    return this.child !== null && !this.stopping;
  }

  get ready(): boolean {
    return this.isReady && this.running;
  }

  get encoder(): string {
    return this.encoderName;
  }

  get codec(): RemoteDesktopNativeVideoCodec | null {
    return this.activeCodec;
  }

  /** Probes host native GPU capture availability and caches the result. */
  async probe(opts?: { force?: boolean }): Promise<NativeCaptureProbeResult> {
    if (this.cachedProbe && !opts?.force) {
      return this.cachedProbe;
    }

    const binPath = this.resolveBinaryFn();
    if (binPath) {
      const result = await this.probeSidecarBinary(binPath);
      this.cachedProbe = result;
      return result;
    }

    if (this.platform === "linux") {
      const result = await this.probeLinuxFfmpeg();
      this.cachedProbe = result;
      return result;
    }

    const unavailable: NativeCaptureProbeResult = {
      available: false,
      backend: "none",
      codecs: [],
      reason: "native_capture_binary_not_found",
    };
    this.cachedProbe = unavailable;
    return unavailable;
  }

  private async probeSidecarBinary(binPath: string): Promise<NativeCaptureProbeResult> {
    return new Promise<NativeCaptureProbeResult>((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let proc: ChildProcess | null = null;

      const finish = (res: NativeCaptureProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (proc && !proc.killed) {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: "native_probe_timeout",
        });
      }, this.probeTimeoutMs);
      timer.unref?.();

      try {
        proc = this.spawnFn(binPath, ["--probe"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: `native_probe_spawn_failed:${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      proc.stdout?.on("data", (d: Buffer | string) => {
        stdout += d.toString();
      });
      proc.stderr?.on("data", (d: Buffer | string) => {
        stderr += d.toString();
      });
      proc.on("error", (err) => {
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: `native_probe_error:${err.message}`,
        });
      });
      proc.on("close", (code) => {
        const combined = `${stdout}\n${stderr}`.trim();
        const lines = combined
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (const line of lines) {
          if (!line.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const ok = parsed.available !== false && parsed.ok !== false;
            const codecs = parseCodecsList(parsed.codecs);
            const encoder = typeof parsed.encoder === "string" ? parsed.encoder.trim() : undefined;
            const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : undefined;
            if (ok) {
              finish({
                available: true,
                backend: "sidecar",
                binaryPath: binPath,
                codecs: codecs.length > 0 ? codecs : ["h264"],
                ...(encoder ? { encoder } : {}),
              });
              return;
            }
            finish({
              available: false,
              backend: "none",
              codecs: [],
              reason: reason || "native_probe_unavailable",
            });
            return;
          } catch {
            /* ignore non-JSON diagnostic lines */
          }
        }

        if (code === 0) {
          finish({
            available: true,
            backend: "sidecar",
            binaryPath: binPath,
            codecs: ["h264"],
          });
          return;
        }

        if (/unknown|unrecognized/i.test(combined)) {
          finish({
            available: true,
            backend: "sidecar",
            binaryPath: binPath,
            codecs: ["h264"],
          });
          return;
        }

        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: `native_probe_exit_${code ?? "unknown"}`,
        });
      });
    });
  }

  private async probeLinuxFfmpeg(): Promise<NativeCaptureProbeResult> {
    const displayEnv = typeof this.env.DISPLAY === "string" ? this.env.DISPLAY.trim() : "";
    if (!displayEnv) {
      return {
        available: false,
        backend: "none",
        codecs: [],
        reason: "linux_no_x11_display",
      };
    }

    return new Promise<NativeCaptureProbeResult>((resolve) => {
      let settled = false;
      let stdout = "";
      let proc: ChildProcess | null = null;

      const finish = (res: NativeCaptureProbeResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (proc && !proc.killed) {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
        resolve(res);
      };

      const timer = setTimeout(() => {
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: "linux_ffmpeg_probe_timeout",
        });
      }, this.probeTimeoutMs);
      timer.unref?.();

      try {
        proc = this.spawnFn("ffmpeg", ["-hide_banner", "-encoders"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: "linux_ffmpeg_not_found",
        });
        return;
      }

      proc.stdout?.on("data", (d: Buffer | string) => {
        stdout += d.toString();
      });
      proc.on("error", () => {
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: "linux_ffmpeg_not_found",
        });
      });
      proc.on("close", (code) => {
        if (code !== 0) {
          finish({
            available: false,
            backend: "none",
            codecs: [],
            reason: `linux_ffmpeg_exit_${code ?? "unknown"}`,
          });
          return;
        }
        const hasDevice = (dev: string): boolean => {
          try {
            return this.existsSyncFn ? this.existsSyncFn(dev) : nodeExistsSync(dev);
          } catch {
            return false;
          }
        };

        if (/\bh264_nvenc\b/.test(stdout) && hasDevice("/dev/nvidia0")) {
          const hasHevcNvenc = /\bhevc_nvenc\b/.test(stdout);
          finish({
            available: true,
            backend: "linux-ffmpeg",
            binaryPath: "ffmpeg",
            codecs: hasHevcNvenc ? ["hevc", "h264"] : ["h264"],
            encoder: hasHevcNvenc ? "NVENC HEVC/H.264 (FFmpeg)" : "NVENC H.264 (FFmpeg)",
            ffmpegEncoder: "h264_nvenc",
            ...(hasHevcNvenc ? { ffmpegHevcEncoder: "hevc_nvenc" } : {}),
          });
          return;
        }
        if (/\bh264_vaapi\b/.test(stdout)) {
          let vaapiDevice: string | undefined;
          for (let idx = 128; idx <= 135; idx++) {
            const candidate = `/dev/dri/renderD${idx}`;
            if (hasDevice(candidate)) {
              vaapiDevice = candidate;
              break;
            }
          }
          if (vaapiDevice) {
            const hasHevcVaapi = /\bhevc_vaapi\b/.test(stdout);
            finish({
              available: true,
              backend: "linux-ffmpeg",
              binaryPath: "ffmpeg",
              codecs: hasHevcVaapi ? ["hevc", "h264"] : ["h264"],
              encoder: hasHevcVaapi ? "VAAPI HEVC/H.264 (FFmpeg)" : "VAAPI H.264 (FFmpeg)",
              ffmpegEncoder: "h264_vaapi",
              vaapiDevice,
              ...(hasHevcVaapi ? { ffmpegHevcEncoder: "hevc_vaapi" } : {}),
            });
            return;
          }
        }
        if (/\blibx264\b/.test(stdout)) {
          finish({
            available: true,
            backend: "linux-ffmpeg",
            binaryPath: "ffmpeg",
            codecs: ["h264"],
            encoder: "libx264 Ultrafast (FFmpeg)",
            ffmpegEncoder: "libx264",
          });
          return;
        }
        finish({
          available: false,
          backend: "none",
          codecs: [],
          reason: "linux_ffmpeg_no_h264_encoder",
        });
      });
    });
  }

  /** Starts native GPU capture and resolves once the engine emits its `ready` state event. */
  async start(opts: NativeCaptureStartOptions): Promise<NativeCaptureReadyInfo> {
    await this.stop();

    const probe = await this.probe();
    if (!probe.available || !probe.binaryPath || probe.backend === "none") {
      const reason = probe.reason || "native_capture_unavailable";
      opts.onError(reason);
      throw new Error(reason);
    }

    const width = toEvenDimension(opts.width, 1920);
    const height = toEvenDimension(opts.height, 1080);
    const fps = clampFps(opts.fps);
    const bitrateKbps = clampBitrateKbps(opts.bitrateKbps);
    const codec: RemoteDesktopNativeVideoCodec =
      probe.codecs.includes(opts.codec) ? opts.codec : (probe.codecs[0] ?? "h264");

    this.stopping = false;
    this.isReady = false;
    this.errorEmitted = false;
    this.stderrLineBuf = "";
    this.activeOpts = opts;
    this.activeBackend = probe.backend;
    this.activeCodec = codec;
    this.encoderName = probe.encoder || "";
    this.currentConfig = {
      displayId: opts.displayId,
      x: Math.round(opts.x ?? 0),
      y: Math.round(opts.y ?? 0),
      width,
      height,
      ...(opts.sourceWidth !== undefined ? { sourceWidth: toEvenDimension(opts.sourceWidth, width) } : {}),
      ...(opts.sourceHeight !== undefined ? { sourceHeight: toEvenDimension(opts.sourceHeight, height) } : {}),
      fps,
      bitrateKbps,
      codec,
      hideCursor: Boolean(opts.hideCursor),
    };

    if (probe.backend === "linux-ffmpeg") {
      return this.startLinuxFfmpeg(probe, opts);
    }

    return this.startSidecar(probe.binaryPath, opts);
  }

  private startSidecar(binaryPath: string, opts: NativeCaptureStartOptions): Promise<NativeCaptureReadyInfo> {
    const cfg = this.currentConfig!;
    const args = [
      "--display-id",
      cfg.displayId,
      "--width",
      String(cfg.width),
      "--height",
      String(cfg.height),
      "--fps",
      String(cfg.fps),
      "--bitrate",
      String(cfg.bitrateKbps),
      "--codec",
      cfg.codec,
      ...((this.platform === "win32" || this.platform === "darwin") && cfg.hideCursor ? ["--hide-cursor"] : []),
    ];

    return new Promise<NativeCaptureReadyInfo>((resolve, reject) => {
      let settled = false;

      const failStart = (reason: string) => {
        if (settled) return;
        settled = true;
        this.clearReadyTimer();
        void this.stop();
        this.emitErrorOnce(reason);
        reject(new Error(reason));
      };

      const succeedStart = (info: NativeCaptureReadyInfo) => {
        if (settled) return;
        settled = true;
        this.clearReadyTimer();
        this.isReady = true;
        this.encoderName = info.encoder;
        this.activeCodec = info.codec;
        opts.onReady?.(info);
        resolve(info);
      };

      this.readyTimer = setTimeout(() => {
        failStart("native_capture_ready_timeout");
      }, this.readyTimeoutMs);
      this.readyTimer.unref?.();

      let proc: ChildProcess;
      try {
        proc = this.spawnFn(binaryPath, args, {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        failStart(`native_spawn_failed:${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      this.child = proc;
      this.parser = new Mfv1StreamParser({
        onFrame: (frame) => {
          if (this.stopping || this.child !== proc) return;
          opts.onFrame(frame);
        },
      });

      proc.stdout?.on("data", (chunk: Buffer | Uint8Array) => {
        if (this.stopping || this.child !== proc || !this.parser) return;
        try {
          this.parser.push(chunk);
        } catch (err) {
          const reason = `native_stream_corrupt:${err instanceof Error ? err.message : String(err)}`;
          if (!settled) {
            failStart(reason);
          } else {
            this.handleRuntimeFailure(proc, reason);
          }
        }
      });

      proc.stderr?.on("data", (chunk: Buffer | string) => {
        if (this.stopping || this.child !== proc) return;
        this.stderrLineBuf += chunk.toString();
        let nlIdx = this.stderrLineBuf.indexOf("\n");
        while (nlIdx !== -1) {
          const line = this.stderrLineBuf.slice(0, nlIdx).trim();
          this.stderrLineBuf = this.stderrLineBuf.slice(nlIdx + 1);
          if (line) {
            this.handleSidecarStderrLine(proc, line, opts, succeedStart, failStart);
          }
          nlIdx = this.stderrLineBuf.indexOf("\n");
        }
      });

      proc.on("error", (err) => {
        if (this.child !== proc) return;
        const reason = `native_process_error:${err.message}`;
        if (!settled) {
          failStart(reason);
        } else {
          this.handleRuntimeFailure(proc, reason);
        }
      });

      proc.on("exit", (code, signal) => {
        if (this.child !== proc) return;
        this.child = null;
        this.isReady = false;
        this.clearReadyTimer();
        if (this.stopping) return;
        const reason = `native_process_exited:${code ?? signal ?? "unknown"}`;
        if (!settled) {
          failStart(reason);
        } else {
          this.emitErrorOnce(reason);
        }
      });
    });
  }

  private handleSidecarStderrLine(
    proc: ChildProcess,
    line: string,
    opts: NativeCaptureStartOptions,
    succeedStart: (info: NativeCaptureReadyInfo) => void,
    failStart: (reason: string) => void,
  ): void {
    if (!line.startsWith("{")) {
      this.log(`[native-capture] ${line}`);
      return;
    }

    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log(`[native-capture] ${line}`);
      return;
    }

    const type = typeof evt.type === "string" ? evt.type : typeof evt.event === "string" ? evt.event : "";
    const cfg = this.currentConfig!;

    if (type === "ready") {
      const codecRaw = typeof evt.codec === "string" ? evt.codec.trim().toLowerCase() : "";
      const codec: RemoteDesktopNativeVideoCodec = codecRaw === "hevc" ? "hevc" : codecRaw === "h264" ? "h264" : cfg.codec;
      const encoder =
        typeof evt.encoder === "string" && evt.encoder.trim()
          ? evt.encoder.trim()
          : this.encoderName || `Native ${codec.toUpperCase()} HW`;
      const width = typeof evt.width === "number" && Number.isFinite(evt.width) && evt.width > 0 ? Math.round(evt.width) : cfg.width;
      const height = typeof evt.height === "number" && Number.isFinite(evt.height) && evt.height > 0 ? Math.round(evt.height) : cfg.height;
      const fps = typeof evt.fps === "number" && Number.isFinite(evt.fps) && evt.fps > 0 ? Math.round(evt.fps) : cfg.fps;
      succeedStart({ codec, encoder, width, height, fps });
      return;
    }

    if (type === "reconfigured") {
      if (typeof evt.encoder === "string" && evt.encoder.trim()) {
        this.encoderName = evt.encoder.trim();
      }
      opts.onReconfigured?.(evt);
      return;
    }

    if (type === "error") {
      const msg =
        (typeof evt.message === "string" && evt.message.trim()) ||
        (typeof evt.reason === "string" && evt.reason.trim()) ||
        (typeof evt.error === "string" && evt.error.trim()) ||
        "native_encoder_error";
      if (evt.fatal === false) {
        this.log(`[native-capture] non-fatal error: ${msg}`);
        return;
      }
      if (!this.isReady) {
        failStart(msg);
      } else {
        this.handleRuntimeFailure(proc, msg);
      }
    }
  }

  private startLinuxFfmpeg(
    probe: NativeCaptureProbeResult,
    opts: NativeCaptureStartOptions,
  ): Promise<NativeCaptureReadyInfo> {
    const cfg = this.currentConfig!;
    const displayEnv = typeof this.env.DISPLAY === "string" && this.env.DISPLAY.trim() ? this.env.DISPLAY.trim() : ":0";
    const useHevc = cfg.codec === "hevc" && Boolean(probe.ffmpegHevcEncoder);
    const activeCodec: RemoteDesktopNativeVideoCodec = useHevc ? "hevc" : "h264";
    const encoderKind = useHevc ? probe.ffmpegHevcEncoder! : (probe.ffmpegEncoder ?? "libx264");
    const inputTarget = `${displayEnv}+${Math.max(0, cfg.x)},${Math.max(0, cfg.y)}`;
    const captureW = cfg.sourceWidth !== undefined ? toEvenDimension(cfg.sourceWidth, cfg.width) : cfg.width;
    const captureH = cfg.sourceHeight !== undefined ? toEvenDimension(cfg.sourceHeight, cfg.height) : cfg.height;
    const needsScale = captureW !== cfg.width || captureH !== cfg.height;
    const gop = Math.max(30, cfg.fps * 2);
    const maxrateKbps = Math.round(cfg.bitrateKbps * 1.8);
    const bufKbps = Math.max(600, cfg.bitrateKbps);
    this.activeLinuxBitrateKbps = cfg.bitrateKbps;

    const args: string[] = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-fflags",
      "nobuffer",
      "-flags",
      "low_delay",
      "-probesize",
      "32",
      "-analyzeduration",
      "0",
      "-f",
      "x11grab",
      "-framerate",
      String(cfg.fps),
      "-video_size",
      `${captureW}x${captureH}`,
      "-draw_mouse",
      cfg.hideCursor ? "0" : "1",
      "-i",
      inputTarget,
    ];

    if (encoderKind === "hevc_nvenc" || encoderKind === "h264_nvenc") {
      args.push(
        ...(needsScale ? ["-vf", `scale=${cfg.width}:${cfg.height}:flags=lanczos`] : []),
        "-c:v",
        encoderKind,
        "-preset",
        "p3",
        "-tune",
        "ull",
        "-zerolatency",
        "1",
        "-rc-lookahead",
        "0",
        "-repeat-headers",
        "1",
        ...(encoderKind === "h264_nvenc" ? ["-profile:v", "high"] : ["-profile:v", "main"]),
        "-rc",
        "vbr",
        "-b:v",
        `${cfg.bitrateKbps}k`,
        "-maxrate",
        `${maxrateKbps}k`,
        "-bufsize",
        `${bufKbps}k`,
        "-g",
        String(gop),
        "-bf",
        "0",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
      );
    } else if (encoderKind === "hevc_vaapi" || encoderKind === "h264_vaapi") {
      const vaapiFilter = needsScale
        ? `format=nv12,hwupload,scale_vaapi=w=${cfg.width}:h=${cfg.height}`
        : "format=nv12,hwupload";
      args.push(
        "-vaapi_device",
        probe.vaapiDevice || "/dev/dri/renderD128",
        "-vf",
        vaapiFilter,
        "-c:v",
        encoderKind,
        "-async_depth",
        "1",
        "-compression_level",
        "1",
        "-rc_mode",
        "VBR",
        "-b:v",
        `${cfg.bitrateKbps}k`,
        "-maxrate",
        `${maxrateKbps}k`,
        "-bufsize",
        `${bufKbps}k`,
        "-g",
        String(gop),
        "-bf",
        "0",
      );
    } else {
      args.push(
        ...(needsScale ? ["-vf", `scale=${cfg.width}:${cfg.height}:flags=fast_bilinear`] : []),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "zerolatency",
        "-profile:v",
        "high",
        "-pix_fmt",
        "yuv420p",
        "-b:v",
        `${cfg.bitrateKbps}k`,
        "-maxrate",
        `${maxrateKbps}k`,
        "-bufsize",
        `${bufKbps}k`,
        "-g",
        String(gop),
        "-bf",
        "0",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
      );
    }
    args.push("-flush_packets", "1", "-f", activeCodec === "hevc" ? "hevc" : "h264", "pipe:1");

    return new Promise<NativeCaptureReadyInfo>((resolve, reject) => {
      let settled = false;
      const failStart = (reason: string) => {
        if (settled) return;
        settled = true;
        this.clearReadyTimer();
        void this.stop();
        this.emitErrorOnce(reason);
        reject(new Error(reason));
      };

      const markReady = () => {
        if (settled) return;
        settled = true;
        this.clearReadyTimer();
        this.isReady = true;
        const info: NativeCaptureReadyInfo = {
          codec: activeCodec,
          encoder: probe.encoder || `FFmpeg ${encoderKind}`,
          width: cfg.width,
          height: cfg.height,
          fps: cfg.fps,
        };
        this.encoderName = info.encoder;
        this.activeCodec = activeCodec;
        opts.onReady?.(info);
        resolve(info);
      };

      this.readyTimer = setTimeout(() => {
        failStart("linux_ffmpeg_ready_timeout");
      }, this.readyTimeoutMs);
      this.readyTimer.unref?.();

      let proc: ChildProcess;
      try {
        proc = this.spawnFn(probe.binaryPath || "ffmpeg", args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        failStart(`linux_ffmpeg_spawn_failed:${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      this.child = proc;
      this.linuxFrameCounter = 0;
      this.linuxStartTimeNs = process.hrtime.bigint();
      this.annexBSplitter =
        activeCodec === "hevc" ? new HevcAnnexBAccessUnitSplitter() : new H264AnnexBAccessUnitSplitter();

      proc.stdout?.on("data", (chunk: Buffer | Uint8Array) => {
        if (this.stopping || this.child !== proc || !this.annexBSplitter) return;
        const frames = this.annexBSplitter.push(chunk);
        if (frames.length > 0 && !settled) {
          markReady();
        }
        for (const au of frames) {
          if (au.isKeyFrame) {
            this.lastLinuxKeyframeAtMs = Date.now();
          }
          const elapsedUs = Number((process.hrtime.bigint() - this.linuxStartTimeNs) / 1000n) >>> 0;
          this.linuxFrameCounter = (this.linuxFrameCounter + 1) >>> 0;
          opts.onFrame({
            codec: activeCodec,
            isKeyFrame: au.isKeyFrame,
            width: cfg.width,
            height: cfg.height,
            frameId: this.linuxFrameCounter,
            timestampUs: elapsedUs,
            encodeMs: 0,
            payload: au.payload,
          });
        }
      });

      proc.stderr?.on("data", (chunk: Buffer | string) => {
        const msg = chunk.toString().trim();
        if (msg) this.log(`[native-capture:ffmpeg] ${msg}`);
      });

      proc.on("error", (err) => {
        if (this.child !== proc) return;
        const reason = `linux_ffmpeg_error:${err.message}`;
        if (!settled) {
          failStart(reason);
        } else {
          this.handleRuntimeFailure(proc, reason);
        }
      });

      proc.on("exit", (code, signal) => {
        if (this.child !== proc) return;
        this.child = null;
        this.isReady = false;
        this.clearReadyTimer();
        if (this.stopping) return;
        const reason = `linux_ffmpeg_exited:${code ?? signal ?? "unknown"}`;
        if (!settled) {
          failStart(reason);
        } else {
          this.emitErrorOnce(reason);
        }
      });
    });
  }

  private buildLinuxRestartOpts(): NativeCaptureStartOptions | null {
    if (!this.activeOpts || !this.currentConfig) return null;
    return {
      ...this.activeOpts,
      displayId: this.currentConfig.displayId,
      x: this.currentConfig.x,
      y: this.currentConfig.y,
      width: this.currentConfig.width,
      height: this.currentConfig.height,
      ...(this.currentConfig.sourceWidth !== undefined ? { sourceWidth: this.currentConfig.sourceWidth } : {}),
      ...(this.currentConfig.sourceHeight !== undefined ? { sourceHeight: this.currentConfig.sourceHeight } : {}),
      fps: this.currentConfig.fps,
      bitrateKbps: this.currentConfig.bitrateKbps,
      codec: this.currentConfig.codec,
      hideCursor: this.currentConfig.hideCursor,
    };
  }

  /** Sends a dynamic bitrate update command to the running native encoder. */
  setBitrate(kbps: number): void {
    const clamped = clampBitrateKbps(kbps);
    if (this.currentConfig) {
      this.currentConfig.bitrateKbps = clamped;
    }
    if (this.activeBackend === "sidecar") {
      this.writeStdinCommand({ cmd: "bitrate", kbps: clamped });
      return;
    }
    if (
      this.activeBackend === "linux-ffmpeg" &&
      this.activeOpts &&
      this.currentConfig &&
      this.activeLinuxBitrateKbps > 0
    ) {
      const relativeChange = Math.abs(clamped - this.activeLinuxBitrateKbps) / this.activeLinuxBitrateKbps;
      const now = Date.now();
      if (relativeChange >= 0.3 && now - this.lastLinuxRestartAtMs >= 4000) {
        const nextOpts = this.buildLinuxRestartOpts();
        if (!nextOpts) return;
        this.lastLinuxRestartAtMs = now;
        void this.start(nextOpts).catch(() => {
          /* start() already triggers onError on failure */
        });
      }
    }
  }

  /** Requests an immediate IDR keyframe from the running native encoder. */
  requestKeyframe(): void {
    if (this.activeBackend === "sidecar") {
      this.writeStdinCommand({ cmd: "keyframe" });
      return;
    }
    if (this.activeBackend === "linux-ffmpeg" && this.activeOpts && this.currentConfig) {
      const now = Date.now();
      if (now - this.lastLinuxKeyframeAtMs >= 1500 && now - this.lastLinuxRestartAtMs >= 3000) {
        const nextOpts = this.buildLinuxRestartOpts();
        if (!nextOpts) return;
        this.lastLinuxRestartAtMs = now;
        void this.start(nextOpts).catch(() => {
          /* start() already triggers onError on failure */
        });
      }
    }
  }

  /** Dynamically updates capture display, resolution, fps, bitrate, or codec. */
  reconfigure(opts: NativeCaptureReconfigureOptions): void {
    if (!this.currentConfig) return;
    const payload: Record<string, unknown> = { cmd: "reconfigure" };
    if (opts.displayId !== undefined) {
      this.currentConfig.displayId = opts.displayId;
      payload.displayId = opts.displayId;
    }
    if (opts.x !== undefined) {
      this.currentConfig.x = Math.round(opts.x);
      payload.x = this.currentConfig.x;
    }
    if (opts.y !== undefined) {
      this.currentConfig.y = Math.round(opts.y);
      payload.y = this.currentConfig.y;
    }
    if (opts.width !== undefined) {
      this.currentConfig.width = toEvenDimension(opts.width, this.currentConfig.width);
      payload.width = this.currentConfig.width;
    }
    if (opts.height !== undefined) {
      this.currentConfig.height = toEvenDimension(opts.height, this.currentConfig.height);
      payload.height = this.currentConfig.height;
    }
    if (opts.sourceWidth !== undefined) {
      this.currentConfig.sourceWidth = toEvenDimension(opts.sourceWidth, this.currentConfig.width);
    }
    if (opts.sourceHeight !== undefined) {
      this.currentConfig.sourceHeight = toEvenDimension(opts.sourceHeight, this.currentConfig.height);
    }
    if (opts.fps !== undefined) {
      this.currentConfig.fps = clampFps(opts.fps);
      payload.fps = this.currentConfig.fps;
    }
    if (opts.bitrateKbps !== undefined) {
      this.currentConfig.bitrateKbps = clampBitrateKbps(opts.bitrateKbps);
      payload.kbps = this.currentConfig.bitrateKbps;
    }
    if (opts.codec !== undefined) {
      this.currentConfig.codec = opts.codec;
      payload.codec = opts.codec;
    }
    if (opts.hideCursor !== undefined) {
      this.currentConfig.hideCursor = Boolean(opts.hideCursor);
      if (this.platform === "win32" || this.platform === "darwin" || this.platform === "linux") {
        payload.hideCursor = this.currentConfig.hideCursor;
      }
    }

    if (this.activeBackend === "sidecar") {
      this.writeStdinCommand(payload);
    } else if (this.activeBackend === "linux-ffmpeg" && this.activeOpts && this.cachedProbe) {
      const nextOpts = this.buildLinuxRestartOpts();
      if (!nextOpts) return;
      this.lastLinuxRestartAtMs = Date.now();
      void this.start(nextOpts).catch(() => {
        /* start() already triggers onError on failure */
      });
    }
  }

  /** Stops the native capture subprocess cleanly and guarantees zero orphan processes. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.isReady = false;
    this.clearReadyTimer();
    this.parser?.reset();
    this.parser = null;
    this.annexBSplitter?.reset();
    this.annexBSplitter = null;
    this.stderrLineBuf = "";

    const proc = this.child;
    this.child = null;
    this.activeBackend = null;
    if (!proc) return;

    try {
      if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
        proc.stdin.write(`${JSON.stringify({ cmd: "stop" })}\n`);
        proc.stdin.end();
      }
    } catch {
      /* ignore broken pipe during shutdown */
    }

    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.killed) {
        resolve();
        return;
      }

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(forceTimer);
        proc.removeListener("exit", finish);
        proc.removeListener("close", finish);
        resolve();
      };

      proc.once("exit", finish);
      proc.once("close", finish);

      try {
        proc.kill("SIGTERM");
      } catch {
        finish();
        return;
      }

      const forceTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        finish();
      }, this.stopForceKillMs);
      forceTimer.unref?.();
    });
  }

  private writeStdinCommand(cmd: Record<string, unknown>): void {
    const proc = this.child;
    if (!proc || this.stopping || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return;
    try {
      proc.stdin.write(`${JSON.stringify(cmd)}\n`);
    } catch (err) {
      this.log(`[native-capture] stdin write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handleRuntimeFailure(proc: ChildProcess, reason: string): void {
    if (this.child !== proc || this.stopping) return;
    void this.stop();
    this.emitErrorOnce(reason);
  }

  private emitErrorOnce(reason: string): void {
    if (this.errorEmitted) return;
    this.errorEmitted = true;
    const cb = this.activeOpts?.onError;
    if (cb) {
      try {
        cb(reason);
      } catch {
        /* ignore callback failure */
      }
    }
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }
}
