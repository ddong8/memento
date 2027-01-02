import {
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_FILE_CHUNK_BYTES,
  REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64,
  REMOTE_DESKTOP_MAX_FILE_BYTES,
  REMOTE_DESKTOP_MOUSE_CHANNEL,
  REMOTE_DESKTOP_QUALITY_PRESETS,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopVideoFrameAssembler,
  clampNormalizedCoord,
  enhanceRemoteDesktopVideoSdp,
  normalizeRemoteDesktopCodecPreference,
  normalizeRemoteDesktopCursorShape,
  sanitizeRemoteDesktopFileName,
  type RemoteDesktopClipboardImageMime,
  type RemoteDesktopCodecPreference,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopEncodedVideoFrame,
  type RemoteDesktopHostMessage,
  type RemoteDesktopHostStats,
  type RemoteDesktopIceServer,
  type RemoteDesktopInputMessage,
  type RemoteDesktopModifiers,
  type RemoteDesktopNativeVideoCodec,
  type RemoteDesktopPermissions,
  type RemoteDesktopQuality,
  type RemoteDesktopVideoPipeline,
} from "@memento/core";
import {
  closeRemoteDesktopSession,
  createRemoteDesktopSession,
  sendRemoteDesktopControl,
  sendRemoteDesktopIceCandidate,
  sendRemoteDesktopOffer,
  subscribeRemoteDesktopEvents,
} from "../api/remote-desktop";
import { probeNativeVideoCapabilities } from "./webcodecs-player";

export interface VideoRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MappedVideoPoint {
  x: number;
  y: number;
  inside: boolean;
}

/**
 * Computes the exact painted video rectangle inside the `<video>` element
 * (excluding letterbox top/bottom or pillarbox left/right black bars in `"contain"` mode).
 */
export function computeRenderedVideoSubRect(
  videoRect: VideoRectLike,
  videoWidth: number,
  videoHeight: number,
  fitMode: "contain" | "actual",
): VideoRectLike {
  const safeLeft = Number.isFinite(videoRect.left) ? videoRect.left : 0;
  const safeTop = Number.isFinite(videoRect.top) ? videoRect.top : 0;
  const safeWidth = Number.isFinite(videoRect.width) && videoRect.width > 0 ? videoRect.width : 0;
  const safeHeight = Number.isFinite(videoRect.height) && videoRect.height > 0 ? videoRect.height : 0;

  if (
    safeWidth <= 0 ||
    safeHeight <= 0 ||
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0 ||
    fitMode === "actual"
  ) {
    return {
      left: safeLeft,
      top: safeTop,
      width: safeWidth,
      height: safeHeight,
    };
  }

  const containerAspect = safeWidth / safeHeight;
  const videoAspect = videoWidth / videoHeight;
  if (videoAspect > containerAspect) {
    // Letterboxing: black bars on top & bottom
    const renderWidth = safeWidth;
    const renderHeight = safeWidth / videoAspect;
    return {
      left: safeLeft,
      top: safeTop + (safeHeight - renderHeight) / 2,
      width: renderWidth,
      height: renderHeight,
    };
  }

  // Pillarboxing: black bars on left & right
  const renderHeight = safeHeight;
  const renderWidth = safeHeight * videoAspect;
  return {
    left: safeLeft + (safeWidth - renderWidth) / 2,
    top: safeTop,
    width: renderWidth,
    height: renderHeight,
  };
}

/**
 * Maps browser client pointer coordinates onto normalized [0..1] remote display coordinates.
 * In `"contain"` mode, computes the exact rendered media sub-rectangle inside the element,
 * eliminating letterbox (top/bottom) and pillarbox (left/right) offsets with 0px click error.
 */
export function mapPointerToVideoNormalized(
  clientX: number,
  clientY: number,
  videoRect: VideoRectLike,
  videoWidth: number,
  videoHeight: number,
  fitMode: "contain" | "actual",
): MappedVideoPoint {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(videoRect.width) ||
    !Number.isFinite(videoRect.height) ||
    videoRect.width <= 0 ||
    videoRect.height <= 0 ||
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return { x: 0, y: 0, inside: false };
  }

  const sub = computeRenderedVideoSubRect(videoRect, videoWidth, videoHeight, fitMode);
  if (sub.width <= 0 || sub.height <= 0) {
    return { x: 0, y: 0, inside: false };
  }

  const relX = clientX - sub.left;
  const relY = clientY - sub.top;
  const inside = relX >= 0 && relX <= sub.width && relY >= 0 && relY <= sub.height;

  return {
    x: clampNormalizedCoord(relX / sub.width),
    y: clampNormalizedCoord(relY / sub.height),
    inside,
  };
}

/**
 * Projects a normalized [0..1] remote cursor position onto CSS percentage offsets
 * (`leftPct`, `topPct`) relative to the `<video>` element box so virtual cursors
 * align with 0px error even when letterboxed on tall portrait phones.
 */
export function mapVideoNormalizedToElementPercent(
  normX: number,
  normY: number,
  videoRect: VideoRectLike,
  videoWidth: number,
  videoHeight: number,
  fitMode: "contain" | "actual",
): { leftPct: number; topPct: number } {
  const cx = clampNormalizedCoord(normX);
  const cy = clampNormalizedCoord(normY);

  if (
    !Number.isFinite(videoRect.width) ||
    !Number.isFinite(videoRect.height) ||
    videoRect.width <= 0 ||
    videoRect.height <= 0 ||
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return { leftPct: cx * 100, topPct: cy * 100 };
  }

  const sub = computeRenderedVideoSubRect(videoRect, videoWidth, videoHeight, fitMode);
  const leftPx = sub.left - videoRect.left + cx * sub.width;
  const topPx = sub.top - videoRect.top + cy * sub.height;
  return {
    leftPct: (leftPx / videoRect.width) * 100,
    topPct: (topPx / videoRect.height) * 100,
  };
}

/**
 * Maps screen pointer coordinates to normalized [0..1] remote display coordinates,
 * supporting CSS `rotate(90deg)` CW virtual landscape mode on portrait screens.
 */
export function mapPointerToVideoNormalizedRotated(
  clientX: number,
  clientY: number,
  videoRect: VideoRectLike,
  videoWidth: number,
  videoHeight: number,
  fitMode: "contain" | "actual",
  rotated90Cw: boolean,
): MappedVideoPoint {
  if (!rotated90Cw) {
    return mapPointerToVideoNormalized(clientX, clientY, videoRect, videoWidth, videoHeight, fitMode);
  }
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(videoRect.left) ||
    !Number.isFinite(videoRect.top) ||
    !Number.isFinite(videoRect.width) ||
    !Number.isFinite(videoRect.height) ||
    videoRect.width <= 0 ||
    videoRect.height <= 0 ||
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return { x: 0, y: 0, inside: false };
  }

  // For CSS rotate(90deg) CW:
  // Local +X points along screen +Y (top -> bottom of videoRect)
  // Local +Y points along screen -X (right -> left of videoRect)
  const localWidth = videoRect.height;
  const localHeight = videoRect.width;
  const localX = clientY - videoRect.top;
  const localY = videoRect.left + videoRect.width - clientX;

  return mapPointerToVideoNormalized(
    localX,
    localY,
    { left: 0, top: 0, width: localWidth, height: localHeight },
    videoWidth,
    videoHeight,
    fitMode,
  );
}

/**
 * Converts portrait screen touch deltas into remote landscape trackpad deltas
 * when virtual 90° CW landscape mode is active (`remoteDx = dy`, `remoteDy = -dx`).
 */
export function rotateTrackpadDelta(
  dx: number,
  dy: number,
  rotated90Cw: boolean,
): { dx: number; dy: number } {
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  if (!rotated90Cw) {
    return {
      dx: safeDx === 0 ? 0 : safeDx,
      dy: safeDy === 0 ? 0 : safeDy,
    };
  }
  return {
    dx: safeDy === 0 ? 0 : safeDy,
    dy: safeDx === 0 ? 0 : -safeDx,
  };
}

/**
 * Smoothly shifts `panOffset` whenever the virtual cursor approaches within 14%
 * of the visible edge while zoomed (`zoomScale > 1.05`), keeping the cursor
 * inside the screen and clamping pan strictly within zoomed viewport bounds.
 */
export function computeAutoFollowPan(
  cursorNorm: { x: number; y: number },
  zoomScale: number,
  currentPan: { x: number; y: number },
  stageSize: { width: number; height: number },
): { x: number; y: number } {
  if (
    !Number.isFinite(zoomScale) ||
    zoomScale <= 1.05 ||
    !Number.isFinite(stageSize.width) ||
    !Number.isFinite(stageSize.height) ||
    stageSize.width <= 0 ||
    stageSize.height <= 0
  ) {
    return { x: 0, y: 0 };
  }

  const maxPanX = Math.max(0, ((zoomScale - 1) * stageSize.width) / 2);
  const maxPanY = Math.max(0, ((zoomScale - 1) * stageSize.height) / 2);
  const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));

  let panX = clamp(Number.isFinite(currentPan.x) ? currentPan.x : 0, -maxPanX, maxPanX);
  let panY = clamp(Number.isFinite(currentPan.y) ? currentPan.y : 0, -maxPanY, maxPanY);

  const cx = clampNormalizedCoord(cursorNorm.x);
  const cy = clampNormalizedCoord(cursorNorm.y);
  const edgeMarginRatio = 0.14;
  const safeHalfW = stageSize.width * (0.5 - edgeMarginRatio);
  const safeHalfH = stageSize.height * (0.5 - edgeMarginRatio);

  const visX = (cx - 0.5) * stageSize.width * zoomScale + panX;
  const visY = (cy - 0.5) * stageSize.height * zoomScale + panY;

  if (visX > safeHalfW) {
    panX += safeHalfW - visX;
  } else if (visX < -safeHalfW) {
    panX += -safeHalfW - visX;
  }

  if (visY > safeHalfH) {
    panY += safeHalfH - visY;
  } else if (visY < -safeHalfH) {
    panY += -safeHalfH - visY;
  }

  const finalX = clamp(panX, -maxPanX, maxPanX);
  const finalY = clamp(panY, -maxPanY, maxPanY);
  return {
    x: finalX === 0 ? 0 : finalX,
    y: finalY === 0 ? 0 : finalY,
  };
}

/**
 * Transparently swaps Meta (Cmd/Win) <-> Control keys and modifier flags when
 * cross-OS modifier swapping is enabled (e.g. Windows/Linux controlling macOS or vice versa).
 */
export function remapCrossOsKeyModifiers(
  code: string,
  key: string,
  modifiers: RemoteDesktopModifiers | undefined,
  swapCmdCtrl: boolean,
): { code: string; key: string; modifiers?: RemoteDesktopModifiers } {
  if (!swapCmdCtrl) {
    return modifiers !== undefined ? { code, key, modifiers } : { code, key };
  }

  let nextCode = code;
  if (code === "MetaLeft") nextCode = "ControlLeft";
  else if (code === "MetaRight") nextCode = "ControlRight";
  else if (code === "ControlLeft") nextCode = "MetaLeft";
  else if (code === "ControlRight") nextCode = "MetaRight";

  let nextKey = key;
  if (key === "Meta" || key === "OS") nextKey = "Control";
  else if (key === "Control") nextKey = "Meta";

  if (modifiers === undefined) {
    return { code: nextCode, key: nextKey };
  }

  const nextModifiers: RemoteDesktopModifiers = {
    ...modifiers,
    ctrl: Boolean(modifiers.meta),
    meta: Boolean(modifiers.ctrl),
  };
  return { code: nextCode, key: nextKey, modifiers: nextModifiers };
}

export type MouseMoveMessage = Extract<RemoteDesktopInputMessage, { type: "mouse_move" }>;
export type MouseWheelMessage = Extract<RemoteDesktopInputMessage, { type: "mouse_wheel" }>;

export interface MouseMoveCoalescer {
  push: (x: number, y: number, displayId?: string) => void;
  flush: () => void;
  cancel: () => void;
  hasPending: () => boolean;
  setIntervalMs: (nextMs: number) => void;
}

export interface MouseWheelCoalescer {
  push: (x: number, y: number, deltaX: number, deltaY: number, displayId?: string) => void;
  flush: () => void;
  cancel: () => void;
  hasPending: () => boolean;
  setIntervalMs: (nextMs: number) => void;
}

/**
 * Coalesces high-frequency pointer moves (8ms / 120Hz on P2P, 16ms / 60Hz on TURN)
 * and skips zero-change duplicate coordinates so slow networks never accumulate stale
 * cursor queues. Call `flush()` immediately before clicks or button releases so they
 * always land on the exact latest pointer position.
 */
export function createMouseMoveCoalescer(
  sendFn: (msg: MouseMoveMessage) => unknown,
  intervalMs = 16,
): MouseMoveCoalescer {
  let stepMs = Math.max(1, intervalMs);
  let lastSentAt = -Infinity;
  let lastSent: { x: number; y: number; displayId?: string } | null = null;
  let pending: { x: number; y: number; displayId?: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const isSamePoint = (
    a: { x: number; y: number; displayId?: string } | null,
    b: { x: number; y: number; displayId?: string },
  ) => Boolean(a && a.x === b.x && a.y === b.y && a.displayId === b.displayId);

  const emit = (point: { x: number; y: number; displayId?: string }) => {
    lastSentAt = Date.now();
    const delivered = sendFn({
      type: "mouse_move",
      x: clampNormalizedCoord(point.x),
      y: clampNormalizedCoord(point.y),
      ...(point.displayId ? { displayId: point.displayId } : {}),
    });
    if (delivered !== false) {
      lastSent = point;
    }
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    const next = pending;
    pending = null;
    if (isSamePoint(lastSent, next)) return;
    emit(next);
  };

  const push = (x: number, y: number, displayId?: string) => {
    const point = {
      x: clampNormalizedCoord(x),
      y: clampNormalizedCoord(y),
      ...(displayId ? { displayId } : {}),
    };
    if (!pending && isSamePoint(lastSent, point)) {
      return;
    }
    const now = Date.now();
    const elapsed = now - lastSentAt;
    if (elapsed >= stepMs && timer === null) {
      pending = null;
      emit(point);
      return;
    }
    pending = point;
    if (timer === null) {
      const wait = Math.max(1, stepMs - Math.max(0, elapsed));
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, wait);
    }
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending = null;
    lastSent = null;
  };

  const setIntervalMs = (nextMs: number) => {
    if (Number.isFinite(nextMs) && nextMs >= 1) {
      stepMs = Math.max(1, Math.round(nextMs));
    }
  };

  return {
    push,
    flush,
    cancel,
    hasPending: () => pending !== null,
    setIntervalMs,
  };
}

/**
 * Coalesces high-frequency touch/trackpad wheel ticks (8ms on P2P, 16ms on TURN)
 * by summing `deltaX`/`deltaY` within each frame window so 120Hz mobile swipes never
 * flood the WebRTC DataChannel with redundant micro-packets while preserving exact
 * cumulative scroll distance and 0ms leading-edge responsiveness.
 */
export function createMouseWheelCoalescer(
  sendFn: (msg: MouseWheelMessage) => unknown,
  intervalMs = 16,
): MouseWheelCoalescer {
  let stepMs = Math.max(1, intervalMs);
  let lastSentAt = -Infinity;
  let pending: { x: number; y: number; deltaX: number; deltaY: number; displayId?: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const emit = (item: { x: number; y: number; deltaX: number; deltaY: number; displayId?: string }) => {
    const dx = Math.round(item.deltaX);
    const dy = Math.round(item.deltaY);
    if (dx === 0 && dy === 0) return;
    lastSentAt = Date.now();
    sendFn({
      type: "mouse_wheel",
      x: clampNormalizedCoord(item.x),
      y: clampNormalizedCoord(item.y),
      deltaX: dx,
      deltaY: dy,
      ...(item.displayId ? { displayId: item.displayId } : {}),
    });
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    const next = pending;
    pending = null;
    emit(next);
  };

  const push = (x: number, y: number, deltaX: number, deltaY: number, displayId?: string) => {
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || (deltaX === 0 && deltaY === 0)) {
      return;
    }
    const now = Date.now();
    const elapsed = now - lastSentAt;
    if (!pending && elapsed >= stepMs && timer === null) {
      emit({ x, y, deltaX, deltaY, displayId });
      return;
    }
    if (pending) {
      pending.x = clampNormalizedCoord(x);
      pending.y = clampNormalizedCoord(y);
      pending.deltaX += deltaX;
      pending.deltaY += deltaY;
      if (displayId) pending.displayId = displayId;
    } else {
      pending = {
        x: clampNormalizedCoord(x),
        y: clampNormalizedCoord(y),
        deltaX,
        deltaY,
        ...(displayId ? { displayId } : {}),
      };
    }
    if (timer === null) {
      const wait = Math.max(1, stepMs - Math.max(0, elapsed));
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, wait);
    }
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending = null;
  };

  const setIntervalMs = (nextMs: number) => {
    if (Number.isFinite(nextMs) && nextMs >= 1) {
      stepMs = Math.max(1, Math.round(nextMs));
    }
  };

  return {
    push,
    flush,
    cancel,
    hasPending: () => pending !== null,
    setIntervalMs,
  };
}

/**
 * Smooth pointer acceleration curve for mobile virtual trackpad mode:
 * fine slow drags stay 1:1 for clicking small controls, while rapid swipes
 * accelerate smoothly across high-DPI desktop monitors.
 */
export function applyTrackpadAcceleration(dx: number, dy: number): { dx: number; dy: number } {
  const speed = Math.hypot(dx, dy);
  if (speed <= 0.001) return { dx: 0, dy: 0 };
  const gain = speed < 3 ? 1 : Math.min(2.8, 1 + Math.pow(speed - 3, 0.72) * 0.14);
  return {
    dx: dx * gain,
    dy: dy * gain,
  };
}

export type RemoteDesktopConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed";

export interface RemoteDesktopTelemetry {
  rttMs: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  codec: string | null;
  connectionType: "p2p" | "turn" | "unknown";
  width: number | null;
  height: number | null;
  dataChannelOpen: boolean;
  pipeline: RemoteDesktopVideoPipeline;
  encoder: string | null;
  qualityLimitationReason: string | null;
  encodeMs: number | null;
}

export interface RemoteDesktopNativeVideoState {
  active: boolean;
  codec?: RemoteDesktopNativeVideoCodec;
  encoder?: string;
  width?: number;
  height?: number;
  fps?: number;
  cursorEmbedded?: boolean;
  reason?: string;
}

export interface RemoteDesktopFileProgress {
  transferId: string;
  name: string;
  sentBytes: number;
  totalBytes: number;
  status: "sending" | "done" | "error";
  savedPath?: string;
  error?: string;
}

export interface RemoteDesktopFileTransferResult {
  ok: boolean;
  savedPath?: string;
  error?: string;
}

export interface RemoteDesktopFileTransferHandle {
  transferId: string;
  cancel: () => void;
  promise: Promise<RemoteDesktopFileTransferResult>;
}

export interface RemoteDesktopSendFileOptions {
  onProgress?: (progress: RemoteDesktopFileProgress) => void;
  targetDir?: string;
}

export interface RemoteDesktopPrivacyState {
  enabled: boolean;
  supported: boolean;
  message?: string;
}

export type RemoteDesktopFsListResult = Extract<RemoteDesktopHostMessage, { type: "fs_list_result" }>;

export interface RemoteDesktopDownloadProgress {
  transferId: string;
  name: string;
  receivedBytes: number;
  totalBytes: number;
  status: "downloading" | "done" | "error";
  error?: string;
}

export type RemoteDesktopDownloadResult =
  | { ok: true; name: string; blob: Blob; mime: string }
  | { ok: false; error: string };

export interface RemoteDesktopDownloadHandle {
  transferId: string;
  cancel: () => void;
  promise: Promise<RemoteDesktopDownloadResult>;
}

export type RemoteDesktopFileAckMessage = Extract<RemoteDesktopHostMessage, { type: "file_ack" }>;

export interface RemoteDesktopClientCallbacks {
  onStateChange?: (state: RemoteDesktopConnectionState, detail?: string) => void;
  onStream?: (stream: MediaStream) => void;
  onTelemetry?: (telemetry: RemoteDesktopTelemetry) => void;
  onDisplays?: (displays: RemoteDesktopDisplayInfo[], activeDisplayId?: string) => void;
  onPermissions?: (permissions: RemoteDesktopPermissions) => void;
  onClipboard?: (text: string) => void;
  onClipboardImage?: (mime: RemoteDesktopClipboardImageMime, data: string) => void;
  onPrivacyState?: (state: RemoteDesktopPrivacyState) => void;
  onCursorShape?: (shape: RemoteDesktopCursorShape) => void;
  onNotice?: (level: "info" | "warn" | "error", message: string) => void;
  onFileAck?: (ack: RemoteDesktopFileAckMessage) => void;
  onNativeVideoState?: (state: RemoteDesktopNativeVideoState) => void;
  onNativeVideoFrame?: (frame: RemoteDesktopEncodedVideoFrame) => void;
  onEnded?: (reason: string) => void;
}

export interface RemoteDesktopClientOptions {
  deviceId: string;
  displayId?: string;
  quality?: RemoteDesktopQuality;
  codecPreference?: RemoteDesktopCodecPreference;
  audio?: boolean;
  viewOnly?: boolean;
  autoLock?: boolean;
  clipboardSync?: boolean;
  privacyScreen?: boolean;
  callbacks?: RemoteDesktopClientCallbacks;
}

const VIEW_ONLY_ALLOWED_TYPES = new Set<RemoteDesktopInputMessage["type"]>([
  "switch_display",
  "set_quality",
  "set_audio",
  "clipboard_get",
  "wake_display",
  "request_keyframe",
  "release_all",
  "ping",
  "native_video_hello",
  "native_video_ack",
  "native_video_fallback",
]);

const HTTP_CONTROL_FALLBACK_TYPES = new Set<RemoteDesktopInputMessage["type"]>([
  "switch_display",
  "set_quality",
  "set_audio",
  "clipboard_set",
  "clipboard_get",
  "wake_display",
  "lock_screen",
  "set_auto_lock",
  "set_privacy_screen",
  "set_clipboard_sync",
  "request_keyframe",
  "release_all",
  "shortcut",
  "text",
]);

const FILE_BACKPRESSURE_LIMIT_BYTES = 256 * 1024;
const FILE_BACKPRESSURE_LOW_BYTES = 64 * 1024;
const LIVENESS_WATCHDOG_MS = 2000;
const FS_LIST_TIMEOUT_MS = 10_000;
const DOWNLOAD_INACTIVITY_TIMEOUT_MS = 20_000;
const DEFAULT_CLIPBOARD_IMAGE_MAX_B64 = 184_320;
const CLIPBOARD_IMAGE_SCALE_WIDTHS = [1280, 960, 720] as const;
const CLIPBOARD_IMAGE_JPEG_QUALITIES = [0.82, 0.65] as const;
const ICE_RESTART_DELAYS_MS = [800, 3000] as const;
const MAX_ICE_RESTART_ATTEMPTS = 2;
const MAX_SESSION_REBUILD_ATTEMPTS = 1;

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const SLICE = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += SLICE) {
    const end = Math.min(bytes.length, i + SLICE);
    let chunk = "";
    for (let j = i; j < end; j++) {
      chunk += String.fromCharCode(bytes[j]!);
    }
    binary += chunk;
  }
  return btoa(binary);
}

/**
 * Decodes a base64 string into a Uint8Array backed by a clean ArrayBuffer.
 */
export function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const cleaned = b64.replace(/\s+/g, "");
  if (!cleaned) return new Uint8Array(new ArrayBuffer(0));
  const binary = atob(cleaned);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error("Failed to read file slice"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file slice"));
    reader.readAsArrayBuffer(blob);
  });
}

function normalizeSupportedImageMime(raw: string | undefined): RemoteDesktopClipboardImageMime | null {
  const cleaned = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleaned === "image/png" || cleaned === "image/jpeg" || cleaned === "image/webp") {
    return cleaned;
  }
  return null;
}

/**
 * Encodes an image Blob as base64 within `maxB64Len` (defaults to 184,320,
 * strictly below `REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64`).
 * If raw bytes exceed the limit or use an unsupported image MIME, progressively
 * downscales & re-encodes via canvas JPEG (1280 -> 960 -> 720, quality 0.82 -> 0.65).
 */
export async function encodeImageBlobWithinLimit(
  blob: Blob,
  maxB64Len = DEFAULT_CLIPBOARD_IMAGE_MAX_B64,
): Promise<{ mime: RemoteDesktopClipboardImageMime; data: string } | null> {
  const effectiveMax = Math.min(
    REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64,
    Math.max(0, Math.floor(maxB64Len)),
  );
  if (effectiveMax <= 0) return null;

  const supportedMime = normalizeSupportedImageMime(blob.type);
  try {
    const rawBytes = await readBlobBytes(blob);
    if (rawBytes.length === 0) return null;
    if (supportedMime) {
      const rawB64 = uint8ArrayToBase64(rawBytes);
      if (rawB64.length > 0 && rawB64.length <= effectiveMax) {
        return { mime: supportedMime, data: rawB64 };
      }
    }
  } catch {
    return null;
  }

  if (
    typeof createImageBitmap !== "function" ||
    typeof document === "undefined" ||
    typeof document.createElement !== "function"
  ) {
    return null;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const srcW = bitmap.width;
    const srcH = bitmap.height;
    if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) {
      return null;
    }

    const canvas = document.createElement("canvas");
    if (typeof canvas.getContext !== "function" || typeof canvas.toDataURL !== "function") {
      return null;
    }

    for (const maxWidth of CLIPBOARD_IMAGE_SCALE_WIDTHS) {
      const scale = Math.min(1, maxWidth / Math.max(srcW, srcH));
      const targetW = Math.max(1, Math.round(srcW * scale));
      const targetH = Math.max(1, Math.round(srcH * scale));
      canvas.width = targetW;
      canvas.height = targetH;

      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);

      for (const quality of CLIPBOARD_IMAGE_JPEG_QUALITIES) {
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
        if (match?.[1] && match[2] && match[2].length <= effectiveMax) {
          return {
            mime: match[1] as RemoteDesktopClipboardImageMime,
            data: match[2],
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      bitmap?.close?.();
    } catch {
      // Ignore bitmap close errors
    }
  }
}

interface PendingFsListWaiter {
  reqId: string;
  path: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: RemoteDesktopFsListResult) => void;
}

interface ActiveDownloadTransfer {
  transferId: string;
  name: string;
  mime: string;
  totalBytes: number;
  receivedBytes: number;
  chunks: Map<number, Uint8Array<ArrayBuffer>>;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  onProgress?: (progress: RemoteDesktopDownloadProgress) => void;
  resolve: (result: RemoteDesktopDownloadResult) => void;
}

interface ActiveFileTransfer {
  transferId: string;
  name: string;
  totalBytes: number;
  sentBytes: number;
  cancelled: boolean;
  settled: boolean;
  onProgress?: (progress: RemoteDesktopFileProgress) => void;
  resolve: (result: RemoteDesktopFileTransferResult) => void;
}

function normalizeCodecName(mimeType: string | undefined): string | null {
  if (!mimeType) return null;
  const lower = mimeType.toLowerCase();
  if (lower.includes("h264")) return "H.264";
  if (lower.includes("h265") || lower.includes("hevc")) return "H.265";
  if (lower.includes("vp9")) return "VP9";
  if (lower.includes("vp8")) return "VP8";
  if (lower.includes("av1")) return "AV1";
  const parts = mimeType.split("/");
  return parts[1]?.toUpperCase() ?? mimeType;
}

function normalizeSdp(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  return `${lines.join("\r\n")}\r\n`;
}

function rankVideoCodec(mimeType: string, codecPreference: RemoteDesktopCodecPreference): number {
  const lower = mimeType.toLowerCase();
  if (codecPreference === "compat") {
    if (lower === "video/h264") return 0;
    if (lower === "video/vp9") return 1;
    if (lower === "video/av1") return 2;
    if (lower === "video/vp8") return 3;
    return 4;
  }
  if (lower === "video/vp9") return 0;
  if (lower === "video/av1") return 1;
  if (lower === "video/h264") return 2;
  if (lower === "video/vp8") return 3;
  return 4;
}

function applyLowLatencyVideoReceiver(receiver: RTCRtpReceiver | undefined | null): void {
  if (!receiver) return;
  const r = receiver as RTCRtpReceiver & {
    playoutDelayHint?: number;
    jitterBufferTarget?: number | null;
  };
  // 20ms (~1 single 60Hz frame) absorbs Wi-Fi micro-jitter cleanly while staying 6-8x faster than browser defaults
  try {
    r.playoutDelayHint = 0.02;
  } catch {
    // Ignore runtimes that disallow playoutDelayHint
  }
  try {
    r.jitterBufferTarget = 20;
  } catch {
    // Ignore runtimes that disallow jitterBufferTarget
  }
}

function preferVideoCodec(
  transceiver: RTCRtpTransceiver,
  codecPreference: RemoteDesktopCodecPreference,
): void {
  if (typeof transceiver.setCodecPreferences !== "function") return;
  if (typeof RTCRtpReceiver === "undefined" || typeof RTCRtpReceiver.getCapabilities !== "function") return;
  try {
    const caps = RTCRtpReceiver.getCapabilities("video");
    if (!caps?.codecs?.length) return;
    const ordered = caps.codecs
      .map((codec, idx) => ({
        codec,
        idx,
        rank: rankVideoCodec(codec.mimeType, codecPreference),
      }))
      .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
      .map((item) => item.codec);
    if (ordered.length > 0) {
      transceiver.setCodecPreferences(ordered);
    }
  } catch {
    // Browser rejected codec preference order; fall back to default SDP negotiation
  }
}

export class RemoteDesktopClient {
  private readonly deviceId: string;
  private readonly callbacks: RemoteDesktopClientCallbacks;
  private displayId?: string;
  private quality: RemoteDesktopQuality;
  private codecPreference: RemoteDesktopCodecPreference;
  private audio: boolean;
  private viewOnly: boolean;
  private autoLock: boolean;
  private autoLockConfigured: boolean;
  private clipboardSync: boolean;
  private clipboardSyncConfigured: boolean;
  private privacyScreen: boolean;
  private privacyScreenConfigured: boolean;

  private sessionId: string | null = null;
  private platform: string | undefined;
  private displays: RemoteDesktopDisplayInfo[] = [];
  private permissions: RemoteDesktopPermissions | undefined;
  private iceServers: RemoteDesktopIceServer[] = [];
  private hasTurn = false;
  private state: RemoteDesktopConnectionState = "idle";

  private pc: RTCPeerConnection | null = null;
  private videoTransceiver: RTCRtpTransceiver | null = null;
  private dc: RTCDataChannel | null = null;
  private mouseDc: RTCDataChannel | null = null;
  private videoDc: RTCDataChannel | null = null;
  private readonly videoFrameAssembler = new RemoteDesktopVideoFrameAssembler();
  private mouseMoveSeq = 0;
  private probedNativeCodecs: RemoteDesktopNativeVideoCodec[] | null = null;
  private nativeHelloSentForDc: RTCDataChannel | null = null;
  private nativeVideoActive = false;
  private nativeVideoCodec: RemoteDesktopNativeVideoCodec | null = null;
  private nativeEncoder: string | null = null;
  private nativeRenderFps: number | null = null;
  private nativeRenderWidth: number | null = null;
  private nativeRenderHeight: number | null = null;
  private nativeVideoBytesReceived = 0;
  private prevNativeVideoBytes: number | null = null;
  private prevNativeVideoTimestamp: number | null = null;
  private mediaStream: MediaStream | null = null;
  private unsubscribeSse: (() => void) | null = null;
  private pendingRemoteIce: RTCIceCandidateInit[] = [];
  private remoteDescriptionApplied = false;
  private codecRenegotiationSeq = 0;

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private prevVideoBytes: number | null = null;
  private prevVideoTimestamp: number | null = null;
  private lastPongRttMs: number | null = null;
  private lastHostStats: RemoteDesktopHostStats | null = null;
  private lastTelemetry: RemoteDesktopTelemetry = {
    rttMs: null,
    fps: null,
    bitrateKbps: null,
    codec: null,
    connectionType: "unknown",
    width: null,
    height: null,
    dataChannelOpen: false,
    pipeline: "webrtc",
    encoder: null,
    qualityLimitationReason: null,
    encodeMs: null,
  };

  private readonly mouseCoalescer: MouseMoveCoalescer;
  private readonly wheelCoalescer: MouseWheelCoalescer;
  private boundBlur: (() => void) | null = null;
  private boundVisibility: (() => void) | null = null;
  private boundOnline: (() => void) | null = null;
  private boundAppActive: (() => void) | null = null;
  private boundPageShow: (() => void) | null = null;
  private boundConnectionChange: (() => void) | null = null;
  private closed = false;

  private iceRestartAttempts = 0;
  private sessionRebuildAttempts = 0;
  private recoveryInFlight = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private iceVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingLivenessPong = false;

  private fileTransferSeq = 0;
  private readonly activeFileTransfers = new Map<string, ActiveFileTransfer>();
  private fsReqSeq = 0;
  private readonly pendingFsLists = new Map<string, PendingFsListWaiter>();
  private downloadSeq = 0;
  private readonly activeDownloads = new Map<string, ActiveDownloadTransfer>();

  constructor(options: RemoteDesktopClientOptions) {
    this.deviceId = options.deviceId;
    this.displayId = options.displayId;
    this.quality = options.quality ?? "auto";
    this.codecPreference = normalizeRemoteDesktopCodecPreference(options.codecPreference);
    this.audio = options.audio ?? false;
    this.viewOnly = options.viewOnly ?? false;
    this.autoLock = options.autoLock ?? false;
    this.autoLockConfigured = options.autoLock !== undefined;
    this.clipboardSync = options.clipboardSync ?? false;
    this.clipboardSyncConfigured = options.clipboardSync !== undefined;
    this.privacyScreen = options.privacyScreen ?? false;
    this.privacyScreenConfigured = options.privacyScreen !== undefined;
    this.callbacks = options.callbacks ?? {};

    this.mouseCoalescer = createMouseMoveCoalescer((msg) => {
      const seq = (this.mouseMoveSeq = (this.mouseMoveSeq + 1) >>> 0);
      return this.transmitMouseMove({
        ...msg,
        x: Math.round(msg.x * 10000) / 10000,
        y: Math.round(msg.y * 10000) / 10000,
        seq,
      });
    }, 4);

    this.wheelCoalescer = createMouseWheelCoalescer((msg) => {
      return this.transmitRaw(
        {
          ...msg,
          x: Math.round(msg.x * 10000) / 10000,
          y: Math.round(msg.y * 10000) / 10000,
        },
        true,
      );
    }, 8);
  }

  public getState(): RemoteDesktopConnectionState {
    return this.state;
  }

  public getSessionId(): string | null {
    return this.sessionId;
  }

  public getPlatform(): string | undefined {
    return this.platform;
  }

  public getDisplays(): RemoteDesktopDisplayInfo[] {
    return this.displays;
  }

  public getActiveDisplayId(): string | undefined {
    return this.displayId;
  }

  public getPermissions(): RemoteDesktopPermissions | undefined {
    return this.permissions;
  }

  public getTelemetry(): RemoteDesktopTelemetry {
    return this.lastTelemetry;
  }

  public hasTurnRelay(): boolean {
    return this.hasTurn;
  }

  public getCodecPreference(): RemoteDesktopCodecPreference {
    return this.codecPreference;
  }

  private enhanceSdpForCurrentQuality(rawSdp: string | undefined | null): string {
    const normalized = normalizeSdp(rawSdp);
    if (!normalized) return "";
    const preset = REMOTE_DESKTOP_QUALITY_PRESETS[this.quality] ?? REMOTE_DESKTOP_QUALITY_PRESETS.auto;
    return enhanceRemoteDesktopVideoSdp(normalized, {
      startBitrateKbps: preset.startBitrateKbps,
      minBitrateKbps: preset.minBitrateKbps,
      maxBitrateKbps: preset.maxBitrateKbps,
    });
  }

  private async applyRemoteAnswerSdp(pc: RTCPeerConnection, rawAnswerSdp: string): Promise<void> {
    const enhanced = this.enhanceSdpForCurrentQuality(rawAnswerSdp);
    try {
      await pc.setRemoteDescription({ type: "answer", sdp: enhanced });
    } catch {
      await pc.setRemoteDescription({ type: "answer", sdp: normalizeSdp(rawAnswerSdp) });
    }
  }

  private setState(next: RemoteDesktopConnectionState, detail?: string): void {
    if (this.state === next && !detail) return;
    this.state = next;
    this.callbacks.onStateChange?.(next, detail);
  }

  private clearRecoveryTimers(): void {
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.iceVerifyTimer !== null) {
      clearTimeout(this.iceVerifyTimer);
      this.iceVerifyTimer = null;
    }
    if (this.livenessTimer !== null) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
    this.awaitingLivenessPong = false;
  }

  private installFocusGuards(): void {
    if (typeof window === "undefined") return;
    this.removeFocusGuards();
    this.boundBlur = () => {
      this.releaseAllKeys();
    };
    this.boundVisibility = () => {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "hidden") {
        this.releaseAllKeys();
      } else if (document.visibilityState === "visible") {
        this.handleForegroundResume();
      }
    };
    this.boundOnline = () => {
      this.handleForegroundResume();
    };
    this.boundAppActive = () => {
      this.handleForegroundResume();
    };
    this.boundPageShow = () => {
      this.handleForegroundResume();
    };
    this.boundConnectionChange = () => {
      this.handleForegroundResume();
    };
    window.addEventListener("blur", this.boundBlur);
    window.addEventListener("online", this.boundOnline);
    window.addEventListener("memento:app-active", this.boundAppActive);
    window.addEventListener("pageshow", this.boundPageShow);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.boundVisibility);
    }
    const navConn = (
      navigator as Navigator & {
        connection?: {
          addEventListener?: (type: string, listener: () => void) => void;
          removeEventListener?: (type: string, listener: () => void) => void;
        };
      }
    ).connection;
    navConn?.addEventListener?.("change", this.boundConnectionChange);
  }

  private removeFocusGuards(): void {
    if (typeof window !== "undefined") {
      if (this.boundBlur) window.removeEventListener("blur", this.boundBlur);
      if (this.boundOnline) window.removeEventListener("online", this.boundOnline);
      if (this.boundAppActive) window.removeEventListener("memento:app-active", this.boundAppActive);
      if (this.boundPageShow) window.removeEventListener("pageshow", this.boundPageShow);
    }
    if (typeof document !== "undefined" && this.boundVisibility) {
      document.removeEventListener("visibilitychange", this.boundVisibility);
    }
    if (typeof navigator !== "undefined" && this.boundConnectionChange) {
      const navConn = (
        navigator as Navigator & {
          connection?: {
            removeEventListener?: (type: string, listener: () => void) => void;
          };
        }
      ).connection;
      navConn?.removeEventListener?.("change", this.boundConnectionChange);
    }
    this.boundBlur = null;
    this.boundVisibility = null;
    this.boundOnline = null;
    this.boundAppActive = null;
    this.boundPageShow = null;
    this.boundConnectionChange = null;
  }

  private handleForegroundResume(): void {
    if (this.closed || !this.sessionId) return;
    if (this.state === "idle" || this.state === "disconnected" || this.state === "connecting") return;

    const pc = this.pc;
    const ice = pc?.iceConnectionState;
    const conn = pc?.connectionState;
    const isBroken =
      this.state === "failed" ||
      !pc ||
      conn === "disconnected" ||
      conn === "failed" ||
      conn === "closed" ||
      ice === "disconnected" ||
      ice === "failed" ||
      ice === "closed";

    if (isBroken) {
      // Fresh foreground resume or Wi-Fi<->5G switch resets retry budget so returning from mobile background reconnects immediately
      this.iceRestartAttempts = 0;
      this.sessionRebuildAttempts = 0;
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      this.scheduleRecovery(true);
      return;
    }

    const isConnected = conn === "connected" || ice === "connected" || ice === "completed";
    if (isConnected && this.dc?.readyState === "open") {
      this.transmitRaw({ type: "ping", ts: Date.now() }, false);
      this.transmitRaw({ type: "request_keyframe" }, true);
      this.awaitingLivenessPong = true;
      if (this.livenessTimer !== null) {
        clearTimeout(this.livenessTimer);
      }
      const foregroundProbeMs = Math.min(1500, LIVENESS_WATCHDOG_MS);
      this.livenessTimer = setTimeout(() => {
        this.livenessTimer = null;
        if (this.closed || !this.awaitingLivenessPong) return;
        this.awaitingLivenessPong = false;
        this.iceRestartAttempts = 0;
        this.sessionRebuildAttempts = 0;
        this.scheduleRecovery(true);
      }, foregroundProbeMs);
    } else if (isConnected) {
      this.iceRestartAttempts = 0;
      this.sessionRebuildAttempts = 0;
      this.scheduleRecovery(true);
    }
  }

  private scheduleRecovery(immediate: boolean): void {
    if (this.closed || this.recoveryInFlight) return;
    if (this.iceVerifyTimer !== null) {
      clearTimeout(this.iceVerifyTimer);
      this.iceVerifyTimer = null;
    }

    if (this.iceRestartAttempts < MAX_ICE_RESTART_ATTEMPTS) {
      if (this.recoveryTimer !== null) {
        if (!immediate) return;
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      this.setState("reconnecting");
      const delay = immediate ? 0 : (ICE_RESTART_DELAYS_MS[this.iceRestartAttempts] ?? 3000);
      if (delay <= 0) {
        void this.attemptIceRestart();
      } else {
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = null;
          void this.attemptIceRestart();
        }, delay);
      }
      return;
    }

    if (this.sessionRebuildAttempts < MAX_SESSION_REBUILD_ATTEMPTS) {
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      this.setState("reconnecting");
      void this.attemptSessionRebuild();
      return;
    }

    this.setState("failed", "WebRTC peer connection failed");
  }

  private async attemptIceRestart(): Promise<void> {
    if (this.closed || this.recoveryInFlight) return;
    const pc = this.pc;
    const sessionId = this.sessionId;
    if (!pc || !sessionId) {
      await this.attemptSessionRebuild();
      return;
    }

    this.recoveryInFlight = true;
    this.iceRestartAttempts += 1;
    this.setState("reconnecting");

    try {
      if (this.videoTransceiver) {
        preferVideoCodec(this.videoTransceiver, this.codecPreference);
      }
      if (typeof pc.restartIce === "function") {
        pc.restartIce();
      }
      const offer = await pc.createOffer({ iceRestart: true });
      if (this.closed || this.pc !== pc) {
        this.recoveryInFlight = false;
        return;
      }
      await pc.setLocalDescription(offer);

      const answer = await sendRemoteDesktopOffer(sessionId, {
        sdp: this.enhanceSdpForCurrentQuality(offer.sdp),
        ...(this.displayId ? { display_id: this.displayId } : {}),
        quality: this.quality,
        codec_preference: this.codecPreference,
        audio: this.audio,
        view_only: this.viewOnly,
        ice_restart: true,
      });

      if (this.closed || this.pc !== pc) {
        this.recoveryInFlight = false;
        return;
      }

      if (answer.platform) this.platform = answer.platform;
      if (Array.isArray(answer.displays) && answer.displays.length > 0) {
        this.displays = answer.displays;
        if (answer.active_display_id) this.displayId = answer.active_display_id;
        this.callbacks.onDisplays?.(this.displays, this.displayId);
      }
      if (answer.permissions) {
        this.permissions = answer.permissions;
        this.callbacks.onPermissions?.(answer.permissions);
      }

      await this.applyRemoteAnswerSdp(pc, answer.answer_sdp);
      this.remoteDescriptionApplied = true;
      this.recoveryInFlight = false;

      if (this.closed || this.pc !== pc) return;
      const connectedNow =
        pc.connectionState === "connected" ||
        pc.iceConnectionState === "connected" ||
        pc.iceConnectionState === "completed";
      if (connectedNow) {
        this.iceRestartAttempts = 0;
        this.sessionRebuildAttempts = 0;
        this.setState("connected");
      } else {
        this.iceVerifyTimer = setTimeout(() => {
          this.iceVerifyTimer = null;
          if (this.closed || this.pc !== pc) return;
          const stillNotConnected =
            pc.connectionState !== "connected" &&
            pc.iceConnectionState !== "connected" &&
            pc.iceConnectionState !== "completed";
          if (stillNotConnected) {
            this.scheduleRecovery(false);
          }
        }, 3500);
      }
    } catch {
      this.recoveryInFlight = false;
      if (this.closed) return;
      if (this.iceRestartAttempts < MAX_ICE_RESTART_ATTEMPTS) {
        this.scheduleRecovery(false);
      } else if (this.sessionRebuildAttempts < MAX_SESSION_REBUILD_ATTEMPTS) {
        await this.attemptSessionRebuild();
      } else {
        this.setState("failed", "WebRTC peer connection failed");
      }
    }
  }

  private async attemptSessionRebuild(): Promise<void> {
    if (this.closed || this.recoveryInFlight) return;
    if (this.sessionRebuildAttempts >= MAX_SESSION_REBUILD_ATTEMPTS) {
      this.setState("failed", "WebRTC peer connection failed");
      return;
    }

    this.recoveryInFlight = true;
    this.sessionRebuildAttempts += 1;
    this.setState("reconnecting");

    const oldSessionId = this.sessionId;
    this.sessionId = null;
    this.cleanupLocalResources();
    if (oldSessionId) {
      void closeRemoteDesktopSession(oldSessionId).catch(() => {
        // Old session may already have expired on host/server
      });
    }

    this.iceRestartAttempts = 0;
    try {
      await this.connectInternal(true);
      this.recoveryInFlight = false;
    } catch (err) {
      this.recoveryInFlight = false;
      if (this.closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.setState("failed", msg);
    }
  }

  public async connect(): Promise<void> {
    if (this.closed) {
      this.closed = false;
    }
    this.iceRestartAttempts = 0;
    this.sessionRebuildAttempts = 0;
    this.recoveryInFlight = false;
    await this.connectInternal(false);
  }

  private async connectInternal(isRebuild: boolean): Promise<void> {
    if (typeof RTCPeerConnection === "undefined") {
      this.setState("failed", "WebRTC is not supported in this browser");
      throw new Error("WebRTC is not supported in this browser");
    }

    this.setState(isRebuild ? "reconnecting" : "connecting");
    this.remoteDescriptionApplied = false;
    this.pendingRemoteIce = [];

    try {
      const session = await createRemoteDesktopSession({
        device_id: this.deviceId,
        ...(this.displayId ? { display_id: this.displayId } : {}),
        quality: this.quality,
        audio: this.audio,
        view_only: this.viewOnly,
      });

      if (this.closed) {
        void closeRemoteDesktopSession(session.session_id).catch(() => {
          // Best-effort cleanup after race with disconnect
        });
        return;
      }

      this.sessionId = session.session_id;
      this.iceServers = Array.isArray(session.ice_servers) ? session.ice_servers : [];
      this.hasTurn = Boolean(session.has_turn);
      this.platform = session.platform;
      if (Array.isArray(session.displays)) {
        this.displays = session.displays;
        const primary = session.displays.find((d) => d.primary) ?? session.displays[0];
        if (!this.displayId && primary) this.displayId = primary.id;
        this.callbacks.onDisplays?.(this.displays, this.displayId);
      }
      if (session.permissions) {
        this.permissions = session.permissions;
        this.callbacks.onPermissions?.(session.permissions);
      }

      // Open SSE signaling before sending offer so early host trickle ICE is queued safely
      this.unsubscribeSse = subscribeRemoteDesktopEvents(session.session_id, {
        onIce: (candidate) => {
          void this.handleRemoteIceCandidate(candidate);
        },
        onState: (state, detail, permissions) => {
          if (permissions) {
            this.permissions = permissions;
            this.callbacks.onPermissions?.(permissions);
          }
          if (state === "error" || state === "failed") {
            this.setState("failed", detail);
          }
        },
        onDisplays: (displays, activeDisplayId) => {
          this.displays = displays;
          if (activeDisplayId) this.displayId = activeDisplayId;
          this.callbacks.onDisplays?.(displays, this.displayId);
        },
        onEnded: (reason) => {
          const msg = reason || "Session ended by remote host";
          this.callbacks.onEnded?.(msg);
          this.cleanupLocalResources();
          this.setState("disconnected", msg);
        },
        onError: (err) => {
          if (this.state === "connecting") {
            this.callbacks.onNotice?.("warn", err.message);
          }
        },
      });

      const pc = new RTCPeerConnection({
        iceServers: this.iceServers as RTCIceServer[],
        iceCandidatePoolSize: 4,
      });
      this.pc = pc;

      const videoTransceiver = pc.addTransceiver("video", { direction: "recvonly" });
      this.videoTransceiver = videoTransceiver;
      applyLowLatencyVideoReceiver(videoTransceiver.receiver);
      pc.addTransceiver("audio", { direction: "recvonly" });
      preferVideoCodec(videoTransceiver, this.codecPreference);

      const dc = pc.createDataChannel(REMOTE_DESKTOP_CONTROL_CHANNEL, {
        ordered: true,
      });
      this.dc = dc;
      this.bindDataChannel(dc);

      const mouseDc = pc.createDataChannel(REMOTE_DESKTOP_MOUSE_CHANNEL, {
        ordered: false,
        maxRetransmits: 0,
      });
      if (mouseDc && mouseDc !== dc) {
        this.mouseDc = mouseDc;
        this.bindMouseDataChannel(mouseDc);
      }

      const videoDc = pc.createDataChannel(REMOTE_DESKTOP_VIDEO_CHANNEL, {
        ordered: true,
      });
      if (videoDc && videoDc !== dc && videoDc !== mouseDc) {
        this.videoDc = videoDc;
        this.bindVideoDataChannel(videoDc);
      }

      this.mediaStream = typeof MediaStream !== "undefined" ? new MediaStream() : null;
      pc.ontrack = (event) => {
        if (event.track?.kind === "video") {
          applyLowLatencyVideoReceiver(event.receiver);
        }
        if (event.streams && event.streams[0]) {
          this.mediaStream = event.streams[0];
          this.callbacks.onStream?.(event.streams[0]);
          return;
        }
        if (this.mediaStream && event.track) {
          this.mediaStream.addTrack(event.track);
          this.callbacks.onStream?.(this.mediaStream);
        }
      };

      pc.onicecandidate = (event) => {
        if (!event.candidate || !this.sessionId || this.closed) return;
        const json =
          typeof event.candidate.toJSON === "function"
            ? event.candidate.toJSON()
            : {
                candidate: event.candidate.candidate,
                sdpMid: event.candidate.sdpMid,
                sdpMLineIndex: event.candidate.sdpMLineIndex,
              };
        void sendRemoteDesktopIceCandidate(this.sessionId, json).catch(() => {
          // Non-fatal trickle ICE send error
        });
      };

      const syncConnectionState = () => {
        if (this.closed || this.pc !== pc) return;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        if (conn === "connected" || ice === "connected" || ice === "completed") {
          this.clearRecoveryTimers();
          this.iceRestartAttempts = 0;
          this.sessionRebuildAttempts = 0;
          this.recoveryInFlight = false;
          this.setState("connected");
        } else if (conn === "disconnected" || ice === "disconnected" || conn === "failed" || ice === "failed") {
          this.scheduleRecovery(false);
        } else if (conn === "closed" || ice === "closed") {
          this.setState("disconnected");
        }
      };
      pc.oniceconnectionstatechange = syncConnectionState;
      pc.onconnectionstatechange = syncConnectionState;

      const offer = await pc.createOffer();
      if (this.closed || this.pc !== pc) return;
      await pc.setLocalDescription(offer);

      const answer = await sendRemoteDesktopOffer(session.session_id, {
        sdp: this.enhanceSdpForCurrentQuality(offer.sdp),
        ...(this.displayId ? { display_id: this.displayId } : {}),
        quality: this.quality,
        codec_preference: this.codecPreference,
        audio: this.audio,
        view_only: this.viewOnly,
      });

      if (this.closed || this.pc !== pc) return;

      if (answer.platform) this.platform = answer.platform;
      if (Array.isArray(answer.displays) && answer.displays.length > 0) {
        this.displays = answer.displays;
        if (answer.active_display_id) this.displayId = answer.active_display_id;
        this.callbacks.onDisplays?.(this.displays, this.displayId);
      }
      if (answer.permissions) {
        this.permissions = answer.permissions;
        this.callbacks.onPermissions?.(answer.permissions);
      }

      await this.applyRemoteAnswerSdp(pc, answer.answer_sdp);
      this.remoteDescriptionApplied = true;

      const queued = this.pendingRemoteIce.splice(0);
      for (const candidate of queued) {
        await this.addIceSafely(pc, candidate);
      }

      this.installFocusGuards();
      this.startTelemetryLoop();
      this.startNativeVideoNegotiation(pc);
      if (
        pc.connectionState === "connected" ||
        pc.iceConnectionState === "connected" ||
        pc.iceConnectionState === "completed"
      ) {
        syncConnectionState();
      }
    } catch (err) {
      if (this.closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.cleanupLocalResources();
      if (!isRebuild) {
        this.setState("failed", msg);
      }
      throw err;
    }
  }

  private async handleRemoteIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (this.closed) return;
    if (!this.pc || !this.remoteDescriptionApplied) {
      this.pendingRemoteIce.push(candidate);
      return;
    }
    await this.addIceSafely(this.pc, candidate);
  }

  private async addIceSafely(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Ignore late or duplicate ICE candidates during state transitions
    }
  }

  private bindMouseDataChannel(mouseDc: RTCDataChannel): void {
    mouseDc.onclose = () => {
      if (this.mouseDc !== mouseDc) return;
      this.mouseDc = null;
    };
  }

  private bindVideoDataChannel(videoDc: RTCDataChannel): void {
    try {
      videoDc.binaryType = "arraybuffer";
    } catch {
      // Ignore read-only binaryType in minimal shims
    }

    videoDc.onopen = () => {
      if (this.videoDc !== videoDc || this.closed) return;
      this.maybeSendNativeVideoHello();
    };

    videoDc.onclose = () => {
      if (this.videoDc !== videoDc) return;
      this.videoFrameAssembler.reset();
    };

    videoDc.onmessage = (event) => {
      if (this.videoDc !== videoDc || this.closed) return;
      const data: unknown = event.data;
      if (data instanceof ArrayBuffer) {
        this.handleNativeVideoChunk(data);
      } else if (ArrayBuffer.isView(data)) {
        this.handleNativeVideoChunk(
          new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        );
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        void readBlobBytes(data)
          .then((bytes) => {
            if (this.videoDc !== videoDc || this.closed) return;
            this.handleNativeVideoChunk(bytes);
          })
          .catch(() => {
            // Ignore malformed binary blob chunk
          });
      }
    };
  }

  private handleNativeVideoChunk(raw: ArrayBuffer | Uint8Array): void {
    this.nativeVideoBytesReceived += raw.byteLength;
    const frame = this.videoFrameAssembler.push(raw);
    if (frame) {
      this.callbacks.onNativeVideoFrame?.(frame);
    }
  }

  private startNativeVideoNegotiation(pc: RTCPeerConnection): void {
    const probe =
      this.probedNativeCodecs !== null
        ? Promise.resolve(this.probedNativeCodecs)
        : probeNativeVideoCapabilities()
            .then((codecs) => {
              this.probedNativeCodecs = codecs;
              return codecs;
            })
            .catch(() => {
              this.probedNativeCodecs = [];
              return [];
            });

    void probe.then(() => {
      if (this.closed || this.pc !== pc) return;
      this.maybeSendNativeVideoHello();
    });
  }

  private maybeSendNativeVideoHello(): void {
    if (this.closed) return;
    if (!this.dc || this.dc.readyState !== "open") return;
    if (!this.videoDc || this.videoDc.readyState !== "open") return;
    if (!this.probedNativeCodecs || this.probedNativeCodecs.length === 0) return;
    if (this.nativeHelloSentForDc === this.dc) return;

    this.nativeHelloSentForDc = this.dc;
    const preset = REMOTE_DESKTOP_QUALITY_PRESETS[this.quality] ?? REMOTE_DESKTOP_QUALITY_PRESETS.auto;
    // Match the viewer display's actual physical pixels in auto/hd mode (clamped [1920..3840] x [1080..2160])
    // so a 1080p/2K Windows monitor controlling a 3.5K/5K Retina Mac does not waste 3x GPU/network/decode
    // bandwidth encoding pixels that get downscaled away, while 4K monitors & explicit `ultra` still get full 4K.
    let targetMaxWidth = Math.max(3840, preset.maxWidth);
    let targetMaxHeight = Math.max(2160, preset.maxHeight);
    let isMobileViewport = false;
    if (typeof window !== "undefined") {
      const hasScreen =
        Boolean(window.screen) &&
        Number.isFinite(window.screen.width) &&
        Number.isFinite(window.screen.height) &&
        window.screen.width > 0 &&
        window.screen.height > 0;
      isMobileViewport =
        (hasScreen && Math.min(window.screen.width, window.screen.height) <= 520) ||
        (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
      if (this.quality !== "ultra" && hasScreen) {
        const dpr =
          typeof window.devicePixelRatio === "number" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
            ? Math.min(3, window.devicePixelRatio)
            : 1;
        const physLong = Math.round(Math.max(window.screen.width, window.screen.height) * dpr);
        const physShort = Math.round(Math.min(window.screen.width, window.screen.height) * dpr);
        // On HiDPI / Retina desktop displays (e.g. Mac 3008x1692 @ 2x) AND mobile phones (where users
        // pinch-zoom 2x-4x to read small desktop code/UI fonts), avoid host-side downscaling to 1080p
        // on P2P connections. Request up to native 4K (host-manager still caps TURN relay to 1920x1080
        // and respects explicit `smooth`/`hd` presets) and let client WebGL2 bicubic/zoom render sharply.
        if (isMobileViewport || (dpr >= 1.5 && physLong >= 2560)) {
          targetMaxWidth = 3840;
          targetMaxHeight = 2160;
        } else {
          const clampedW = Math.max(1920, Math.min(3840, physLong)) & ~1;
          const clampedH = Math.max(1080, Math.min(2160, physShort)) & ~1;
          targetMaxWidth = clampedW;
          targetMaxHeight = clampedH;
        }
      }
    }
    const hideHostCursor = !this.viewOnly && !isMobileViewport;
    this.transmitRaw(
      {
        type: "native_video_hello",
        codecs: [...this.probedNativeCodecs],
        maxWidth: targetMaxWidth,
        maxHeight: targetMaxHeight,
        maxFps: 60,
        ...(hideHostCursor ? { hideHostCursor: true } : {}),
      },
      false,
    );
  }

  private bindDataChannel(dc: RTCDataChannel): void {
    dc.onopen = () => {
      if (this.dc !== dc || this.closed) return;
      this.lastTelemetry = { ...this.lastTelemetry, dataChannelOpen: true };
      this.callbacks.onTelemetry?.(this.lastTelemetry);
      this.transmitRaw({ type: "ping", ts: Date.now() }, false);
      if (this.autoLockConfigured) {
        this.transmitRaw({ type: "set_auto_lock", enabled: this.autoLock }, false);
      }
      if (this.clipboardSyncConfigured) {
        this.transmitRaw({ type: "set_clipboard_sync", enabled: this.clipboardSync }, false);
      }
      if (this.privacyScreenConfigured && this.privacyScreen && !this.viewOnly) {
        this.transmitRaw({ type: "set_privacy_screen", enabled: true }, false);
      }
      this.maybeSendNativeVideoHello();
    };

    dc.onclose = () => {
      if (this.dc !== dc) return;
      this.lastTelemetry = { ...this.lastTelemetry, dataChannelOpen: false };
      this.callbacks.onTelemetry?.(this.lastTelemetry);
    };

    dc.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let parsed: RemoteDesktopHostMessage;
      try {
        parsed = JSON.parse(event.data) as RemoteDesktopHostMessage;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      switch (parsed.type) {
        case "pong": {
          this.awaitingLivenessPong = false;
          if (this.livenessTimer !== null) {
            clearTimeout(this.livenessTimer);
            this.livenessTimer = null;
          }
          if (typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
            this.lastPongRttMs = Math.max(1, Math.round(Date.now() - parsed.ts));
          }
          break;
        }
        case "clipboard": {
          if (typeof parsed.text === "string") {
            this.callbacks.onClipboard?.(parsed.text);
          }
          break;
        }
        case "clipboard_image": {
          const mime = normalizeSupportedImageMime(parsed.mime);
          if (
            mime &&
            typeof parsed.data === "string" &&
            parsed.data.length > 0 &&
            parsed.data.length <= REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64
          ) {
            this.callbacks.onClipboardImage?.(mime, parsed.data);
          }
          break;
        }
        case "privacy_state": {
          const enabled = Boolean(parsed.enabled);
          const supported = Boolean(parsed.supported);
          this.privacyScreen = enabled;
          this.privacyScreenConfigured = true;
          this.callbacks.onPrivacyState?.({
            enabled,
            supported,
            ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
          });
          break;
        }
        case "cursor_shape": {
          this.callbacks.onCursorShape?.(normalizeRemoteDesktopCursorShape(parsed.shape));
          break;
        }
        case "fs_list_result": {
          this.handleFsListResult(parsed);
          break;
        }
        case "fs_download_meta": {
          this.handleFsDownloadMeta(parsed);
          break;
        }
        case "fs_download_chunk": {
          this.handleFsDownloadChunk(parsed);
          break;
        }
        case "fs_download_end": {
          this.handleFsDownloadEnd(parsed);
          break;
        }
        case "displays": {
          if (Array.isArray(parsed.displays)) {
            this.displays = parsed.displays;
            this.displayId = parsed.activeDisplayId;
            this.callbacks.onDisplays?.(parsed.displays, parsed.activeDisplayId);
          }
          break;
        }
        case "stats": {
          if (parsed.stats && typeof parsed.stats === "object") {
            this.lastHostStats = parsed.stats;
            const nextPipeline: RemoteDesktopVideoPipeline = this.nativeVideoActive
              ? "native"
              : parsed.stats.pipeline === "native" || parsed.stats.pipeline === "webrtc"
                ? parsed.stats.pipeline
                : this.lastTelemetry.pipeline;
            const nextEncoder = this.nativeVideoActive
              ? (this.nativeEncoder ?? parsed.stats.encoder ?? this.lastTelemetry.encoder)
              : (parsed.stats.encoder ?? this.lastTelemetry.encoder);
            const nextLimit =
              typeof parsed.stats.qualityLimitationReason === "string"
                ? parsed.stats.qualityLimitationReason
                : this.lastTelemetry.qualityLimitationReason;
            const nextEncodeMs =
              typeof parsed.stats.encodeMs === "number" && Number.isFinite(parsed.stats.encodeMs)
                ? parsed.stats.encodeMs
                : this.lastTelemetry.encodeMs;
            const nextConnectionType =
              this.lastTelemetry.connectionType === "unknown" &&
              (parsed.stats.transportMode === "p2p" || parsed.stats.transportMode === "turn")
                ? parsed.stats.transportMode
                : this.lastTelemetry.connectionType;

            this.lastTelemetry = {
              ...this.lastTelemetry,
              pipeline: nextPipeline,
              encoder: nextEncoder,
              qualityLimitationReason: nextLimit,
              encodeMs: nextEncodeMs,
              connectionType: nextConnectionType,
              ...(parsed.stats.codec && !this.nativeVideoActive
                ? { codec: normalizeCodecName(parsed.stats.codec) ?? this.lastTelemetry.codec }
                : {}),
            };
            this.mouseCoalescer.setIntervalMs(nextConnectionType === "turn" ? 16 : 8);
            this.wheelCoalescer.setIntervalMs(nextConnectionType === "turn" ? 16 : 8);
            this.callbacks.onTelemetry?.(this.lastTelemetry);
          }
          break;
        }
        case "native_video_state": {
          const active = Boolean(parsed.active);
          this.nativeVideoActive = active;
          if (active) {
            this.nativeVideoCodec = parsed.codec ?? this.nativeVideoCodec ?? "h264";
            this.nativeEncoder =
              typeof parsed.encoder === "string" && parsed.encoder.trim()
                ? parsed.encoder.trim()
                : this.nativeEncoder;
            if (typeof parsed.width === "number" && parsed.width > 0) {
              this.nativeRenderWidth = Math.round(parsed.width);
            }
            if (typeof parsed.height === "number" && parsed.height > 0) {
              this.nativeRenderHeight = Math.round(parsed.height);
            }
            if (typeof parsed.fps === "number" && parsed.fps > 0 && this.nativeRenderFps === null) {
              this.nativeRenderFps = Math.round(parsed.fps);
            }
            this.prevNativeVideoBytes = this.nativeVideoBytesReceived;
            this.prevNativeVideoTimestamp = Date.now();
          } else {
            this.nativeVideoCodec = null;
            this.nativeEncoder = null;
            this.nativeRenderFps = null;
            this.nativeRenderWidth = null;
            this.nativeRenderHeight = null;
            this.prevNativeVideoBytes = null;
            this.prevNativeVideoTimestamp = null;
            this.videoFrameAssembler.reset();
          }
          this.lastTelemetry = {
            ...this.lastTelemetry,
            pipeline: active ? "native" : "webrtc",
            encoder: active ? this.nativeEncoder : (this.lastHostStats?.encoder ?? null),
            codec: active
              ? this.nativeVideoCodec === "hevc"
                ? "H.265"
                : "H.264"
              : this.lastTelemetry.codec,
            ...(active && this.nativeRenderWidth ? { width: this.nativeRenderWidth } : {}),
            ...(active && this.nativeRenderHeight ? { height: this.nativeRenderHeight } : {}),
            ...(active && this.nativeRenderFps !== null ? { fps: this.nativeRenderFps } : {}),
          };
          this.callbacks.onTelemetry?.(this.lastTelemetry);
          this.callbacks.onNativeVideoState?.({
            active,
            ...(parsed.codec ? { codec: parsed.codec } : {}),
            ...(parsed.encoder ? { encoder: parsed.encoder } : {}),
            ...(typeof parsed.width === "number" ? { width: parsed.width } : {}),
            ...(typeof parsed.height === "number" ? { height: parsed.height } : {}),
            ...(typeof parsed.fps === "number" ? { fps: parsed.fps } : {}),
            ...(typeof parsed.cursorEmbedded === "boolean"
              ? { cursorEmbedded: parsed.cursorEmbedded }
              : {}),
            ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
          });
          break;
        }
        case "permissions": {
          if (parsed.permissions) {
            this.permissions = parsed.permissions;
            this.callbacks.onPermissions?.(parsed.permissions);
          }
          break;
        }
        case "notice": {
          if (typeof parsed.message === "string") {
            this.callbacks.onNotice?.(parsed.level ?? "info", parsed.message);
          }
          break;
        }
        case "file_ack": {
          this.callbacks.onFileAck?.(parsed);
          this.handleFileAck(parsed);
          break;
        }
        case "ended": {
          const reason = parsed.reason || "Session ended by remote host";
          this.callbacks.onEnded?.(reason);
          this.cleanupLocalResources();
          this.setState("disconnected", reason);
          break;
        }
      }
    };
  }

  private handleFileAck(ack: RemoteDesktopFileAckMessage): void {
    const transfer = this.activeFileTransfers.get(ack.transferId);
    if (!transfer || transfer.settled) return;

    if (ack.status === "progress") {
      const received = typeof ack.receivedBytes === "number" ? ack.receivedBytes : transfer.sentBytes;
      transfer.sentBytes = Math.min(transfer.totalBytes, Math.max(transfer.sentBytes, received));
      transfer.onProgress?.({
        transferId: transfer.transferId,
        name: transfer.name,
        sentBytes: transfer.sentBytes,
        totalBytes: transfer.totalBytes,
        status: "sending",
      });
      return;
    }

    if (ack.status === "done") {
      transfer.settled = true;
      transfer.sentBytes = transfer.totalBytes;
      this.activeFileTransfers.delete(ack.transferId);
      transfer.onProgress?.({
        transferId: transfer.transferId,
        name: transfer.name,
        sentBytes: transfer.totalBytes,
        totalBytes: transfer.totalBytes,
        status: "done",
        savedPath: ack.savedPath,
      });
      transfer.resolve({ ok: true, savedPath: ack.savedPath });
      return;
    }

    if (ack.status === "error") {
      transfer.settled = true;
      this.activeFileTransfers.delete(ack.transferId);
      const errMsg = ack.error || "File transfer failed on host";
      transfer.onProgress?.({
        transferId: transfer.transferId,
        name: transfer.name,
        sentBytes: transfer.sentBytes,
        totalBytes: transfer.totalBytes,
        status: "error",
        error: errMsg,
      });
      transfer.resolve({ ok: false, error: errMsg });
    }
  }

  private handleFsListResult(msg: RemoteDesktopFsListResult): void {
    const waiter = this.pendingFsLists.get(msg.reqId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pendingFsLists.delete(msg.reqId);
    waiter.resolve(msg);
  }

  private refreshDownloadTimeout(entry: ActiveDownloadTransfer): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.failDownload(entry, "Download timed out", true);
    }, DOWNLOAD_INACTIVITY_TIMEOUT_MS);
  }

  private failDownload(entry: ActiveDownloadTransfer, error: string, sendCancel: boolean): void {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    this.activeDownloads.delete(entry.transferId);
    if (sendCancel && this.dc?.readyState === "open") {
      this.transmitRaw({ type: "fs_download_cancel", transferId: entry.transferId }, false);
    }
    entry.onProgress?.({
      transferId: entry.transferId,
      name: entry.name,
      receivedBytes: entry.receivedBytes,
      totalBytes: entry.totalBytes,
      status: "error",
      error,
    });
    entry.resolve({ ok: false, error });
  }

  private handleFsDownloadMeta(
    meta: Extract<RemoteDesktopHostMessage, { type: "fs_download_meta" }>,
  ): void {
    const entry = this.activeDownloads.get(meta.transferId);
    if (!entry || entry.settled) return;
    if (meta.error) {
      this.failDownload(entry, meta.error, false);
      return;
    }
    const size = typeof meta.size === "number" && Number.isFinite(meta.size) ? Math.max(0, Math.floor(meta.size)) : 0;
    if (size > REMOTE_DESKTOP_MAX_FILE_BYTES) {
      this.failDownload(entry, "File exceeds 50 MB limit", true);
      return;
    }
    if (typeof meta.name === "string" && meta.name.trim()) {
      entry.name = sanitizeRemoteDesktopFileName(meta.name);
    }
    entry.totalBytes = size;
    if (typeof meta.mime === "string" && meta.mime.trim()) {
      entry.mime = meta.mime.trim();
    }
    this.refreshDownloadTimeout(entry);
    entry.onProgress?.({
      transferId: entry.transferId,
      name: entry.name,
      receivedBytes: entry.receivedBytes,
      totalBytes: entry.totalBytes,
      status: "downloading",
    });
  }

  private handleFsDownloadChunk(
    chunk: Extract<RemoteDesktopHostMessage, { type: "fs_download_chunk" }>,
  ): void {
    const entry = this.activeDownloads.get(chunk.transferId);
    if (!entry || entry.settled) return;
    if (!Number.isInteger(chunk.index) || chunk.index < 0 || typeof chunk.data !== "string") {
      this.failDownload(entry, "Invalid download chunk", true);
      return;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = base64ToUint8Array(chunk.data);
    } catch {
      this.failDownload(entry, "Failed to decode download chunk", true);
      return;
    }
    const prev = entry.chunks.get(chunk.index);
    const nextReceived = entry.receivedBytes - (prev?.byteLength ?? 0) + bytes.byteLength;
    if (nextReceived > REMOTE_DESKTOP_MAX_FILE_BYTES) {
      this.failDownload(entry, "File exceeds 50 MB limit", true);
      return;
    }
    entry.chunks.set(chunk.index, bytes);
    entry.receivedBytes = nextReceived;
    this.refreshDownloadTimeout(entry);
    entry.onProgress?.({
      transferId: entry.transferId,
      name: entry.name,
      receivedBytes: entry.receivedBytes,
      totalBytes: Math.max(entry.totalBytes, entry.receivedBytes),
      status: "downloading",
    });
  }

  private handleFsDownloadEnd(
    endMsg: Extract<RemoteDesktopHostMessage, { type: "fs_download_end" }>,
  ): void {
    const entry = this.activeDownloads.get(endMsg.transferId);
    if (!entry || entry.settled) return;

    const indices = [...entry.chunks.keys()].sort((a, b) => a - b);
    for (let i = 0; i < indices.length; i++) {
      if (indices[i] !== i) {
        this.failDownload(entry, "Incomplete download (missing chunks)", false);
        return;
      }
    }

    const parts: Uint8Array<ArrayBuffer>[] = [];
    let assembledBytes = 0;
    for (const idx of indices) {
      const part = entry.chunks.get(idx)!;
      parts.push(part);
      assembledBytes += part.byteLength;
    }

    entry.settled = true;
    clearTimeout(entry.timer);
    this.activeDownloads.delete(entry.transferId);

    const finalBytes = Math.max(assembledBytes, Number.isFinite(endMsg.totalBytes) ? endMsg.totalBytes : 0);
    const blob = new Blob(parts, { type: entry.mime });
    entry.onProgress?.({
      transferId: entry.transferId,
      name: entry.name,
      receivedBytes: finalBytes,
      totalBytes: finalBytes,
      status: "done",
    });
    entry.resolve({
      ok: true,
      name: entry.name,
      blob,
      mime: entry.mime,
    });
  }

  private startTelemetryLoop(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.statsTimer = setInterval(() => {
      void this.collectTelemetry();
    }, 2000);
  }

  public async collectTelemetry(): Promise<RemoteDesktopTelemetry> {
    const pc = this.pc;
    const dcOpen = this.dc?.readyState === "open";
    if (dcOpen) {
      this.transmitRaw({ type: "ping", ts: Date.now() }, false);
    }

    let rttMs: number | null = this.lastPongRttMs;
    let fps: number | null = this.lastHostStats?.fps ?? null;
    let bitrateKbps: number | null = this.lastHostStats?.bitrateKbps ?? null;
    let codec: string | null = this.lastHostStats?.codec ? normalizeCodecName(this.lastHostStats.codec) : null;
    let width: number | null = this.lastHostStats?.width ?? null;
    let height: number | null = this.lastHostStats?.height ?? null;
    let connectionType: "p2p" | "turn" | "unknown" = this.lastTelemetry.connectionType;

    if (pc && typeof pc.getStats === "function") {
      try {
        const stats = await pc.getStats();
        const reports = new Map<string, Record<string, unknown>>();
        stats.forEach((value, key) => {
          reports.set(key, value as unknown as Record<string, unknown>);
        });

        let selectedPairId: string | null = null;
        for (const report of reports.values()) {
          if (report.type === "transport" && typeof report.selectedCandidatePairId === "string") {
            selectedPairId = report.selectedCandidatePairId;
            break;
          }
        }

        let chosenPair: Record<string, unknown> | null = selectedPairId ? (reports.get(selectedPairId) ?? null) : null;

        for (const report of reports.values()) {
          if (report.type === "inbound-rtp" && (report.kind === "video" || report.mediaType === "video")) {
            if (typeof report.framesPerSecond === "number" && Number.isFinite(report.framesPerSecond)) {
              fps = Math.round(report.framesPerSecond);
            }
            if (typeof report.frameWidth === "number" && report.frameWidth > 0) {
              width = report.frameWidth;
            }
            if (typeof report.frameHeight === "number" && report.frameHeight > 0) {
              height = report.frameHeight;
            }
            if (typeof report.bytesReceived === "number" && typeof report.timestamp === "number") {
              if (this.prevVideoBytes !== null && this.prevVideoTimestamp !== null) {
                const dtSec = (report.timestamp - this.prevVideoTimestamp) / 1000;
                const dBytes = report.bytesReceived - this.prevVideoBytes;
                if (dtSec > 0 && dBytes >= 0) {
                  bitrateKbps = Math.round((dBytes * 8) / (dtSec * 1000));
                }
              }
              this.prevVideoBytes = report.bytesReceived;
              this.prevVideoTimestamp = report.timestamp;
            }
            if (typeof report.codecId === "string") {
              const codecReport = reports.get(report.codecId);
              if (codecReport && typeof codecReport.mimeType === "string") {
                codec = normalizeCodecName(codecReport.mimeType);
              }
            }
          } else if (
            !chosenPair &&
            report.type === "candidate-pair" &&
            report.state === "succeeded" &&
            (report.nominated === true || report.selected === true)
          ) {
            chosenPair = report;
          }
        }

        if (chosenPair) {
          if (
            rttMs === null &&
            typeof chosenPair.currentRoundTripTime === "number" &&
            Number.isFinite(chosenPair.currentRoundTripTime)
          ) {
            rttMs = Math.max(1, Math.round(chosenPair.currentRoundTripTime * 1000));
          }
          const localCand =
            typeof chosenPair.localCandidateId === "string"
              ? reports.get(chosenPair.localCandidateId)
              : undefined;
          const remoteCand =
            typeof chosenPair.remoteCandidateId === "string"
              ? reports.get(chosenPair.remoteCandidateId)
              : undefined;
          const localType = typeof localCand?.candidateType === "string" ? localCand.candidateType : "";
          const remoteType = typeof remoteCand?.candidateType === "string" ? remoteCand.candidateType : "";

          if (localType === "relay" || remoteType === "relay") {
            connectionType = "turn";
          } else if (
            ["host", "srflx", "prflx"].includes(localType) ||
            ["host", "srflx", "prflx"].includes(remoteType)
          ) {
            connectionType = "p2p";
          }
        }
      } catch {
        // Ignore transient getStats errors during teardown
      }
    }

    if (connectionType === "unknown") {
      if (this.lastHostStats?.transportMode === "p2p" || this.lastHostStats?.transportMode === "turn") {
        connectionType = this.lastHostStats.transportMode;
      }
    }

    if (this.nativeVideoActive) {
      const now = Date.now();
      if (this.prevNativeVideoBytes !== null && this.prevNativeVideoTimestamp !== null) {
        const dtSec = (now - this.prevNativeVideoTimestamp) / 1000;
        const dBytes = this.nativeVideoBytesReceived - this.prevNativeVideoBytes;
        if (dtSec > 0 && dBytes >= 0) {
          bitrateKbps = Math.round((dBytes * 8) / (dtSec * 1000));
        }
      }
      this.prevNativeVideoBytes = this.nativeVideoBytesReceived;
      this.prevNativeVideoTimestamp = now;

      fps = this.nativeRenderFps ?? this.lastHostStats?.fps ?? fps;
      width = this.nativeRenderWidth ?? this.lastHostStats?.width ?? width;
      height = this.nativeRenderHeight ?? this.lastHostStats?.height ?? height;
      codec =
        this.nativeVideoCodec === "hevc"
          ? "H.265"
          : this.nativeVideoCodec === "h264"
            ? "H.264"
            : (codec ?? "H.264");
    }

    const pipeline: RemoteDesktopVideoPipeline = this.nativeVideoActive
      ? "native"
      : (this.lastHostStats?.pipeline ?? "webrtc");
    const encoder: string | null = this.nativeVideoActive
      ? (this.nativeEncoder ?? this.lastHostStats?.encoder ?? null)
      : (this.lastHostStats?.encoder ?? null);
    const qualityLimitationReason: string | null =
      typeof this.lastHostStats?.qualityLimitationReason === "string"
        ? this.lastHostStats.qualityLimitationReason
        : null;
    const encodeMs: number | null =
      typeof this.lastHostStats?.encodeMs === "number" && Number.isFinite(this.lastHostStats.encodeMs)
        ? this.lastHostStats.encodeMs
        : null;

    const snapshot: RemoteDesktopTelemetry = {
      rttMs,
      fps,
      bitrateKbps,
      codec,
      connectionType,
      width,
      height,
      dataChannelOpen: dcOpen,
      pipeline,
      encoder,
      qualityLimitationReason,
      encodeMs,
    };
    this.lastTelemetry = snapshot;
    this.mouseCoalescer.setIntervalMs(connectionType === "turn" ? 16 : 4);
    this.wheelCoalescer.setIntervalMs(connectionType === "turn" ? 16 : 8);
    this.callbacks.onTelemetry?.(snapshot);
    return snapshot;
  }

  private transmitMouseMove(msg: MouseMoveMessage): boolean {
    if (this.closed) return false;
    if (this.mouseDc && this.mouseDc.readyState === "open") {
      if (typeof this.mouseDc.bufferedAmount === "number" && this.mouseDc.bufferedAmount > 8192) {
        return false;
      }
      try {
        this.mouseDc.send(JSON.stringify(msg));
        return true;
      } catch {
        // Fall back to ordered rd-control channel if rd-mouse send fails
      }
    }
    if (this.dc && typeof this.dc.bufferedAmount === "number" && this.dc.bufferedAmount > 8192) {
      return false;
    }
    return this.transmitRaw(msg, false);
  }

  public sendNativeVideoAck(ack: {
    frameId: number;
    renderFps: number;
    decodeMs: number;
    queueSize: number;
    droppedFrames?: number;
    coalescedFrames?: number;
    rafHz?: number;
    maxBurst?: number;
    rxGapMs?: number;
    rafGapMs?: number;
  }): void {
    if (this.closed) return;
    this.transmitRaw(
      {
        type: "native_video_ack",
        frameId: Math.max(0, Math.floor(ack.frameId)),
        renderFps: Math.max(0, Math.round(ack.renderFps)),
        decodeMs: Math.max(0, Math.round(ack.decodeMs * 10) / 10),
        queueSize: Math.max(0, Math.round(ack.queueSize)),
        ...(ack.droppedFrames !== undefined
          ? { droppedFrames: Math.max(0, Math.floor(ack.droppedFrames)) }
          : {}),
        ...(ack.coalescedFrames !== undefined
          ? { coalescedFrames: Math.max(0, Math.floor(ack.coalescedFrames)) }
          : {}),
        ...(ack.rafHz !== undefined && Number.isFinite(ack.rafHz)
          ? { rafHz: Math.max(0, Math.round(ack.rafHz)) }
          : {}),
        ...(ack.maxBurst !== undefined && Number.isFinite(ack.maxBurst)
          ? { maxBurst: Math.max(0, Math.floor(ack.maxBurst)) }
          : {}),
        ...(ack.rxGapMs !== undefined && Number.isFinite(ack.rxGapMs)
          ? { rxGapMs: Math.max(0, Math.round(ack.rxGapMs)) }
          : {}),
        ...(ack.rafGapMs !== undefined && Number.isFinite(ack.rafGapMs)
          ? { rafGapMs: Math.max(0, Math.round(ack.rafGapMs)) }
          : {}),
      },
      false,
    );
  }

  public requestNativeVideoFallback(reason: string): void {
    if (this.closed) return;
    const cleanReason = typeof reason === "string" ? reason.trim().slice(0, 256) : "";
    this.nativeVideoActive = false;
    this.nativeVideoCodec = null;
    this.nativeEncoder = null;
    this.nativeRenderFps = null;
    this.nativeRenderWidth = null;
    this.nativeRenderHeight = null;
    this.prevNativeVideoBytes = null;
    this.prevNativeVideoTimestamp = null;
    this.videoFrameAssembler.reset();
    this.lastTelemetry = {
      ...this.lastTelemetry,
      pipeline: "webrtc",
      encoder: this.lastHostStats?.encoder ?? null,
    };
    this.callbacks.onTelemetry?.(this.lastTelemetry);
    this.callbacks.onNativeVideoState?.({
      active: false,
      ...(cleanReason ? { reason: cleanReason } : {}),
    });
    this.transmitRaw(
      {
        type: "native_video_fallback",
        ...(cleanReason ? { reason: cleanReason } : {}),
      },
      false,
    );
  }

  public reportNativeRenderStats(stats: { fps: number; width: number; height: number }): void {
    if (this.closed) return;
    if (Number.isFinite(stats.fps) && stats.fps >= 0) {
      this.nativeRenderFps = Math.round(stats.fps);
    }
    if (Number.isFinite(stats.width) && stats.width > 0) {
      this.nativeRenderWidth = Math.round(stats.width);
    }
    if (Number.isFinite(stats.height) && stats.height > 0) {
      this.nativeRenderHeight = Math.round(stats.height);
    }
    if (this.nativeVideoActive) {
      const nextFps = this.nativeRenderFps ?? this.lastTelemetry.fps;
      const nextWidth = this.nativeRenderWidth ?? this.lastTelemetry.width;
      const nextHeight = this.nativeRenderHeight ?? this.lastTelemetry.height;
      if (
        this.lastTelemetry.pipeline === "native" &&
        this.lastTelemetry.fps === nextFps &&
        this.lastTelemetry.width === nextWidth &&
        this.lastTelemetry.height === nextHeight
      ) {
        return;
      }
      this.lastTelemetry = {
        ...this.lastTelemetry,
        pipeline: "native",
        fps: nextFps,
        width: nextWidth,
        height: nextHeight,
      };
      this.callbacks.onTelemetry?.(this.lastTelemetry);
    }
  }

  private transmitRaw(msg: RemoteDesktopInputMessage, allowHttpFallback: boolean): boolean {
    if (this.closed) return false;
    if (this.dc && this.dc.readyState === "open") {
      try {
        this.dc.send(JSON.stringify(msg));
        return true;
      } catch {
        // Fall through to HTTP fallback if applicable
      }
    }
    if (allowHttpFallback && this.sessionId && HTTP_CONTROL_FALLBACK_TYPES.has(msg.type)) {
      void sendRemoteDesktopControl(this.sessionId, msg).catch(() => {
        // Best-effort control channel fallback
      });
      return true;
    }
    return false;
  }

  public sendInput(msg: RemoteDesktopInputMessage): boolean {
    if (this.closed) return false;
    if (this.viewOnly && !VIEW_ONLY_ALLOWED_TYPES.has(msg.type)) {
      return false;
    }

    if (msg.type === "mouse_move") {
      this.mouseCoalescer.push(msg.x, msg.y, msg.displayId ?? this.displayId);
      return true;
    }

    if (msg.type === "mouse_wheel") {
      this.mouseCoalescer.flush();
      this.wheelCoalescer.push(msg.x, msg.y, msg.deltaX, msg.deltaY, msg.displayId ?? this.displayId);
      return true;
    }

    if (
      msg.type === "mouse_down" ||
      msg.type === "mouse_up" ||
      msg.type === "mouse_dblclick" ||
      msg.type === "key_down" ||
      msg.type === "key_up"
    ) {
      this.mouseCoalescer.flush();
      this.wheelCoalescer.flush();
    }

    const enriched: RemoteDesktopInputMessage =
      ("x" in msg && !msg.displayId && this.displayId
        ? { ...msg, displayId: this.displayId }
        : msg) as RemoteDesktopInputMessage;

    return this.transmitRaw(enriched, true);
  }

  public switchDisplay(displayId: string): boolean {
    this.displayId = displayId;
    return this.sendInput({ type: "switch_display", displayId });
  }

  public setQuality(quality: RemoteDesktopQuality): boolean {
    this.quality = quality;
    return this.sendInput({
      type: "set_quality",
      quality,
      codecPreference: this.codecPreference,
    });
  }

  /**
   * Lowers capture/stream frame rate to 10fps when the viewer is minimized into background PiP
   * (saving ~80% CPU and bandwidth while keeping the live preview smooth), and immediately restores
   * full 60fps + fresh keyframe on resume.
   */
  public setBackgroundThrottle(throttled: boolean): boolean {
    if (this.closed) return false;
    const sent = this.sendInput({
      type: "set_quality",
      quality: this.quality,
      maxFps: throttled ? 10 : 60,
      codecPreference: this.codecPreference,
    });
    if (!throttled) {
      this.requestKeyframe();
    }
    return sent;
  }

  public async setCodecPreference(pref: RemoteDesktopCodecPreference): Promise<boolean> {
    this.codecPreference = normalizeRemoteDesktopCodecPreference(pref);
    if (this.closed) return false;

    const sent = this.sendInput({
      type: "set_quality",
      quality: this.quality,
      codecPreference: this.codecPreference,
    });

    const pc = this.pc;
    const transceiver = this.videoTransceiver;
    const sessionId = this.sessionId;
    if (!pc || !transceiver || !sessionId || this.recoveryInFlight) {
      return sent;
    }
    if (pc.signalingState === "closed" || pc.connectionState === "closed") {
      return sent;
    }

    preferVideoCodec(transceiver, this.codecPreference);
    const seq = ++this.codecRenegotiationSeq;
    try {
      const offer = await pc.createOffer({ iceRestart: true });
      if (
        this.closed ||
        this.pc !== pc ||
        this.sessionId !== sessionId ||
        seq !== this.codecRenegotiationSeq
      ) {
        return sent;
      }
      await pc.setLocalDescription(offer);

      const answer = await sendRemoteDesktopOffer(sessionId, {
        sdp: this.enhanceSdpForCurrentQuality(offer.sdp),
        ...(this.displayId ? { display_id: this.displayId } : {}),
        quality: this.quality,
        codec_preference: this.codecPreference,
        audio: this.audio,
        view_only: this.viewOnly,
        ice_restart: true,
      });
      if (
        this.closed ||
        this.pc !== pc ||
        this.sessionId !== sessionId ||
        seq !== this.codecRenegotiationSeq
      ) {
        return sent;
      }

      if (answer.platform) this.platform = answer.platform;
      if (Array.isArray(answer.displays) && answer.displays.length > 0) {
        this.displays = answer.displays;
        if (answer.active_display_id) this.displayId = answer.active_display_id;
        this.callbacks.onDisplays?.(this.displays, this.displayId);
      }
      if (answer.permissions) {
        this.permissions = answer.permissions;
        this.callbacks.onPermissions?.(answer.permissions);
      }

      await this.applyRemoteAnswerSdp(pc, answer.answer_sdp);
      this.remoteDescriptionApplied = true;
      return true;
    } catch {
      return sent;
    }
  }

  public setAudio(enabled: boolean): boolean {
    this.audio = enabled;
    return this.sendInput({ type: "set_audio", enabled });
  }

  public setViewOnly(viewOnly: boolean): void {
    this.viewOnly = viewOnly;
    if (viewOnly) {
      this.releaseAllKeys();
    }
  }

  public async syncClipboardToHost(explicitText?: string): Promise<boolean> {
    if (this.viewOnly) return false;
    let text = explicitText;
    if (text === undefined) {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        return false;
      }
      text = await navigator.clipboard.readText();
    }
    return this.sendInput({ type: "clipboard_set", text });
  }

  public async syncClipboardImageToHost(blob: Blob): Promise<boolean> {
    if (this.closed || this.viewOnly) return false;
    const encoded = await encodeImageBlobWithinLimit(blob);
    if (!encoded) return false;
    return this.sendInput({
      type: "clipboard_set_image",
      mime: encoded.mime,
      data: encoded.data,
    });
  }

  public pullClipboardFromHost(): boolean {
    return this.sendInput({ type: "clipboard_get" });
  }

  public wakeDisplay(): boolean {
    return this.sendInput({ type: "wake_display" });
  }

  public lockScreen(): boolean {
    return this.sendInput({ type: "lock_screen" });
  }

  public setAutoLock(enabled: boolean): boolean {
    this.autoLock = enabled;
    this.autoLockConfigured = true;
    return this.sendInput({ type: "set_auto_lock", enabled });
  }

  public setPrivacyScreen(enabled: boolean): boolean {
    if (this.viewOnly) return false;
    this.privacyScreen = Boolean(enabled);
    this.privacyScreenConfigured = true;
    return this.sendInput({ type: "set_privacy_screen", enabled: this.privacyScreen });
  }

  public setClipboardSync(enabled: boolean): boolean {
    this.clipboardSync = enabled;
    this.clipboardSyncConfigured = true;
    return this.sendInput({ type: "set_clipboard_sync", enabled });
  }

  public listRemoteDirectory(path?: string): Promise<RemoteDesktopFsListResult> {
    const reqId = `fs_${Date.now().toString(36)}_${(++this.fsReqSeq).toString(36)}`;
    const cleanPath =
      typeof path === "string" && path.trim() && !path.includes("\0") ? path.trim() : undefined;

    if (this.closed) {
      return Promise.resolve({
        type: "fs_list_result",
        reqId,
        path: cleanPath ?? "",
        entries: [],
        error: "Connection closed",
      });
    }
    if (this.viewOnly) {
      return Promise.resolve({
        type: "fs_list_result",
        reqId,
        path: cleanPath ?? "",
        entries: [],
        error: "File browsing disabled in view-only mode",
      });
    }
    if (!this.dc || this.dc.readyState !== "open") {
      return Promise.resolve({
        type: "fs_list_result",
        reqId,
        path: cleanPath ?? "",
        entries: [],
        error: "Control channel is not open",
      });
    }

    return new Promise<RemoteDesktopFsListResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingFsLists.has(reqId)) return;
        this.pendingFsLists.delete(reqId);
        resolve({
          type: "fs_list_result",
          reqId,
          path: cleanPath ?? "",
          entries: [],
          error: "Directory listing timed out",
        });
      }, FS_LIST_TIMEOUT_MS);

      this.pendingFsLists.set(reqId, {
        reqId,
        path: cleanPath ?? "",
        timer,
        resolve,
      });

      const sent = this.transmitRaw(
        {
          type: "fs_list",
          reqId,
          ...(cleanPath ? { path: cleanPath } : {}),
        },
        false,
      );
      if (!sent) {
        clearTimeout(timer);
        this.pendingFsLists.delete(reqId);
        resolve({
          type: "fs_list_result",
          reqId,
          path: cleanPath ?? "",
          entries: [],
          error: "Failed to request directory listing",
        });
      }
    });
  }

  public downloadRemoteFile(
    remotePath: string,
    onProgress?: (progress: RemoteDesktopDownloadProgress) => void,
  ): RemoteDesktopDownloadHandle {
    const transferId = `dl_${Date.now().toString(36)}_${(++this.downloadSeq).toString(36)}`;
    const cleanPath = typeof remotePath === "string" ? remotePath.trim() : "";
    const fallbackName = sanitizeRemoteDesktopFileName(cleanPath);

    const failImmediate = (error: string): RemoteDesktopDownloadHandle => {
      onProgress?.({
        transferId,
        name: fallbackName,
        receivedBytes: 0,
        totalBytes: 0,
        status: "error",
        error,
      });
      return {
        transferId,
        cancel: () => {
          // Already failed immediately
        },
        promise: Promise.resolve({ ok: false, error }),
      };
    };

    if (this.closed) return failImmediate("Connection closed");
    if (this.viewOnly) return failImmediate("File download disabled in view-only mode");
    if (!cleanPath || cleanPath.includes("\0")) return failImmediate("Invalid remote file path");
    if (!this.dc || this.dc.readyState !== "open") {
      return failImmediate("Control channel is not open");
    }

    let resolvePromise!: (result: RemoteDesktopDownloadResult) => void;
    const promise = new Promise<RemoteDesktopDownloadResult>((resolve) => {
      resolvePromise = resolve;
    });

    const timer = setTimeout(() => {
      const current = this.activeDownloads.get(transferId);
      if (current) {
        this.failDownload(current, "Download timed out", true);
      }
    }, DOWNLOAD_INACTIVITY_TIMEOUT_MS);

    const entry: ActiveDownloadTransfer = {
      transferId,
      name: fallbackName,
      mime: "application/octet-stream",
      totalBytes: 0,
      receivedBytes: 0,
      chunks: new Map(),
      settled: false,
      timer,
      onProgress,
      resolve: resolvePromise,
    };
    this.activeDownloads.set(transferId, entry);

    const started = this.transmitRaw(
      {
        type: "fs_download_start",
        transferId,
        path: cleanPath,
      },
      false,
    );
    if (!started) {
      this.failDownload(entry, "Failed to start remote download", false);
      return {
        transferId,
        cancel: () => {
          // Already failed
        },
        promise,
      };
    }

    onProgress?.({
      transferId,
      name: fallbackName,
      receivedBytes: 0,
      totalBytes: 0,
      status: "downloading",
    });

    return {
      transferId,
      cancel: () => {
        this.failDownload(entry, "Download cancelled", true);
      },
      promise,
    };
  }

  public requestKeyframe(): boolean {
    return this.sendInput({ type: "request_keyframe" });
  }

  private async waitForDataChannelDrain(
    dc: RTCDataChannel,
    shouldAbort: () => boolean,
  ): Promise<void> {
    while (
      !shouldAbort() &&
      !this.closed &&
      dc.readyState === "open" &&
      typeof dc.bufferedAmount === "number" &&
      dc.bufferedAmount >= FILE_BACKPRESSURE_LIMIT_BYTES
    ) {
      try {
        dc.bufferedAmountLowThreshold = FILE_BACKPRESSURE_LOW_BYTES;
      } catch {
        // Some WebRTC shims expose read-only bufferedAmountLowThreshold
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (typeof dc.removeEventListener === "function") {
            dc.removeEventListener("bufferedamountlow", finish);
          }
          resolve();
        };
        const timer = setTimeout(finish, 20);
        if (typeof dc.addEventListener === "function") {
          dc.addEventListener("bufferedamountlow", finish, { once: true });
        }
      });
    }
  }

  public sendFile(
    file: File,
    onProgressOrOpts?:
      | ((progress: RemoteDesktopFileProgress) => void)
      | RemoteDesktopSendFileOptions,
  ): RemoteDesktopFileTransferHandle {
    const onProgress =
      typeof onProgressOrOpts === "function" ? onProgressOrOpts : onProgressOrOpts?.onProgress;
    const rawTargetDir =
      typeof onProgressOrOpts === "function" ? undefined : onProgressOrOpts?.targetDir;
    const targetDir =
      typeof rawTargetDir === "string" && rawTargetDir.trim() && !rawTargetDir.includes("\0")
        ? rawTargetDir.trim()
        : undefined;
    const transferId = `ft_${Date.now().toString(36)}_${(++this.fileTransferSeq).toString(36)}`;
    const safeName = sanitizeRemoteDesktopFileName(file.name);
    const totalBytes = Math.max(0, Math.floor(file.size || 0));

    const failImmediate = (error: string): RemoteDesktopFileTransferHandle => {
      onProgress?.({
        transferId,
        name: safeName,
        sentBytes: 0,
        totalBytes,
        status: "error",
        error,
      });
      return {
        transferId,
        cancel: () => {
          // Already failed immediately
        },
        promise: Promise.resolve({ ok: false, error }),
      };
    };

    if (this.closed) return failImmediate("Connection closed");
    if (this.viewOnly) return failImmediate("File transfer disabled in view-only mode");
    if (totalBytes > REMOTE_DESKTOP_MAX_FILE_BYTES) {
      return failImmediate("File exceeds 50 MB limit");
    }
    const dc = this.dc;
    if (!dc || dc.readyState !== "open") {
      return failImmediate("Control channel is not open");
    }

    let resolvePromise!: (res: RemoteDesktopFileTransferResult) => void;
    const promise = new Promise<RemoteDesktopFileTransferResult>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: ActiveFileTransfer = {
      transferId,
      name: safeName,
      totalBytes,
      sentBytes: 0,
      cancelled: false,
      settled: false,
      onProgress,
      resolve: resolvePromise,
    };
    this.activeFileTransfers.set(transferId, entry);

    const settleError = (error: string, sendCancel: boolean) => {
      if (entry.settled) return;
      entry.settled = true;
      entry.cancelled = true;
      this.activeFileTransfers.delete(transferId);
      if (sendCancel && this.dc?.readyState === "open") {
        this.transmitRaw({ type: "file_cancel", transferId }, false);
      }
      entry.onProgress?.({
        transferId,
        name: safeName,
        sentBytes: entry.sentBytes,
        totalBytes,
        status: "error",
        error,
      });
      entry.resolve({ ok: false, error });
    };

    const cancel = () => {
      if (entry.settled) return;
      settleError("Transfer cancelled", true);
    };

    void (async () => {
      try {
        const started = this.transmitRaw(
          {
            type: "file_start",
            transferId,
            name: safeName,
            size: totalBytes,
            ...(file.type ? { mime: file.type } : {}),
            ...(targetDir ? { targetDir } : {}),
          },
          false,
        );
        if (!started) {
          settleError("Failed to start file transfer", false);
          return;
        }

        entry.onProgress?.({
          transferId,
          name: safeName,
          sentBytes: 0,
          totalBytes,
          status: "sending",
        });

        let offset = 0;
        let index = 0;
        while (offset < totalBytes) {
          if (entry.cancelled || entry.settled || this.closed) return;
          if (!this.dc || this.dc.readyState !== "open") {
            settleError("Control channel closed during transfer", false);
            return;
          }

          await this.waitForDataChannelDrain(this.dc, () => entry.cancelled || entry.settled);
          if (entry.cancelled || entry.settled || this.closed) return;

          const end = Math.min(totalBytes, offset + REMOTE_DESKTOP_FILE_CHUNK_BYTES);
          const bytes = await readBlobBytes(file.slice(offset, end));
          if (entry.cancelled || entry.settled || this.closed) return;

          const b64 = uint8ArrayToBase64(bytes);
          const ok = this.transmitRaw(
            {
              type: "file_chunk",
              transferId,
              index,
              data: b64,
            },
            false,
          );
          if (!ok) {
            settleError("Failed to send file chunk", false);
            return;
          }

          offset = end;
          index += 1;
          entry.sentBytes = offset;
          entry.onProgress?.({
            transferId,
            name: safeName,
            sentBytes: offset,
            totalBytes,
            status: "sending",
          });
        }

        if (entry.cancelled || entry.settled || this.closed) return;
        const ended = this.transmitRaw({ type: "file_end", transferId }, false);
        if (!ended) {
          settleError("Failed to finalize file transfer", false);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        settleError(msg, true);
      }
    })();

    return { transferId, cancel, promise };
  }

  public sendShortcut(keys: string[]): boolean {
    if (!keys.length) return false;
    return this.sendInput({ type: "shortcut", keys });
  }

  public sendText(text: string): boolean {
    if (!text) return false;
    return this.sendInput({ type: "text", text });
  }

  public releaseAllKeys(): boolean {
    this.mouseCoalescer.cancel();
    this.wheelCoalescer.cancel();
    return this.transmitRaw({ type: "release_all" }, true);
  }

  private cleanupLocalResources(): void {
    this.clearRecoveryTimers();
    this.removeFocusGuards();
    this.mouseCoalescer.cancel();
    this.wheelCoalescer.cancel();
    for (const transfer of this.activeFileTransfers.values()) {
      if (!transfer.settled) {
        transfer.settled = true;
        transfer.cancelled = true;
        transfer.onProgress?.({
          transferId: transfer.transferId,
          name: transfer.name,
          sentBytes: transfer.sentBytes,
          totalBytes: transfer.totalBytes,
          status: "error",
          error: "Connection closed",
        });
        transfer.resolve({ ok: false, error: "Connection closed" });
      }
    }
    this.activeFileTransfers.clear();
    for (const waiter of this.pendingFsLists.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({
        type: "fs_list_result",
        reqId: waiter.reqId,
        path: waiter.path,
        entries: [],
        error: "Connection closed",
      });
    }
    this.pendingFsLists.clear();
    for (const dl of this.activeDownloads.values()) {
      if (!dl.settled) {
        dl.settled = true;
        clearTimeout(dl.timer);
        dl.onProgress?.({
          transferId: dl.transferId,
          name: dl.name,
          receivedBytes: dl.receivedBytes,
          totalBytes: dl.totalBytes,
          status: "error",
          error: "Connection closed",
        });
        dl.resolve({ ok: false, error: "Connection closed" });
      }
    }
    this.activeDownloads.clear();
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.unsubscribeSse) {
      this.unsubscribeSse();
      this.unsubscribeSse = null;
    }
    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        // Ignore close error
      }
      this.dc = null;
    }
    if (this.mouseDc) {
      try {
        this.mouseDc.close();
      } catch {
        // Ignore close error
      }
      this.mouseDc = null;
    }
    if (this.videoDc) {
      try {
        this.videoDc.close();
      } catch {
        // Ignore close error
      }
      this.videoDc = null;
    }
    this.videoFrameAssembler.reset();
    this.nativeHelloSentForDc = null;
    this.nativeVideoActive = false;
    this.nativeVideoCodec = null;
    this.nativeEncoder = null;
    this.nativeRenderFps = null;
    this.nativeRenderWidth = null;
    this.nativeRenderHeight = null;
    this.nativeVideoBytesReceived = 0;
    this.prevNativeVideoBytes = null;
    this.prevNativeVideoTimestamp = null;
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // Ignore close error
      }
      this.pc = null;
    }
    this.videoTransceiver = null;
    if (this.mediaStream && typeof this.mediaStream.getTracks === "function") {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop error
        }
      }
    }
    this.mediaStream = null;
    this.pendingRemoteIce = [];
    this.remoteDescriptionApplied = false;
    this.prevVideoBytes = null;
    this.prevVideoTimestamp = null;
  }

  public async disconnect(opts?: { notifyServer?: boolean }): Promise<void> {
    if (this.closed) return;
    this.releaseAllKeys();
    this.closed = true;
    const sid = this.sessionId;
    this.sessionId = null;
    this.cleanupLocalResources();
    this.setState("disconnected");
    if (opts?.notifyServer !== false && sid) {
      try {
        await closeRemoteDesktopSession(sid);
      } catch {
        // Best-effort remote session cleanup
      }
    }
  }
}
