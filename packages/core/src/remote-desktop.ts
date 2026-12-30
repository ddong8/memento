/**
 * Shared protocol contracts, quality presets, coordinate clamping, and message validators
 * for Memento's built-in WebRTC Remote Desktop across Server, Daemon, Desktop, and Web/Mobile.
 */

export type RemoteDesktopQuality = "auto" | "smooth" | "hd" | "ultra";

export type RemoteDesktopCodecPreference = "sharp" | "compat";

export interface RemoteDesktopQualityPreset {
  id: RemoteDesktopQuality;
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
  maxBitrateKbps: number;
  minBitrateKbps: number;
  startBitrateKbps: number;
  contentHint: "detail" | "motion";
}

export const REMOTE_DESKTOP_QUALITY_PRESETS: Readonly<Record<RemoteDesktopQuality, RemoteDesktopQualityPreset>> = {
  smooth: {
    id: "smooth",
    maxWidth: 1600,
    maxHeight: 1000,
    maxFps: 30,
    maxBitrateKbps: 3000,
    minBitrateKbps: 1200,
    startBitrateKbps: 2200,
    contentHint: "motion",
  },
  hd: {
    id: "hd",
    maxWidth: 2560,
    maxHeight: 1600,
    maxFps: 60,
    maxBitrateKbps: 10000,
    minBitrateKbps: 3000,
    startBitrateKbps: 6500,
    contentHint: "motion",
  },
  ultra: {
    id: "ultra",
    maxWidth: 3840,
    maxHeight: 2160,
    maxFps: 60,
    maxBitrateKbps: 20000,
    minBitrateKbps: 5000,
    startBitrateKbps: 10000,
    contentHint: "motion",
  },
  auto: {
    id: "auto",
    maxWidth: 2560,
    maxHeight: 1600,
    maxFps: 60,
    maxBitrateKbps: 16000,
    minBitrateKbps: 3000,
    startBitrateKbps: 8000,
    contentHint: "motion",
  },
};

export interface RemoteDesktopDisplayInfo {
  id: string;
  label: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scaleFactor: number;
  primary: boolean;
}

export type RemoteDesktopPermissionStatus =
  | "granted"
  | "denied"
  | "restricted"
  | "not-determined"
  | "unknown";

export interface RemoteDesktopPermissions {
  screenRecording: RemoteDesktopPermissionStatus;
  accessibility: boolean;
  inputSupported: boolean;
  inputMethod?: string;
  audioSupported?: boolean;
  uacNotice?: string;
}

export interface RemoteDesktopIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RemoteDesktopDeviceStatus {
  device_id: string;
  device_name?: string;
  online: boolean;
  supported: boolean;
  platform?: string;
  displays: RemoteDesktopDisplayInfo[];
  permissions?: RemoteDesktopPermissions;
  ice_servers: RemoteDesktopIceServer[];
  has_turn: boolean;
  reason?: string;
}

export type RemoteDesktopMouseButton = "left" | "right" | "middle";

export interface RemoteDesktopModifiers {
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  meta?: boolean;
}

export type RemoteDesktopCursorShape =
  | "default"
  | "pointer"
  | "text"
  | "move"
  | "ew-resize"
  | "ns-resize"
  | "nesw-resize"
  | "nwse-resize"
  | "grab"
  | "grabbing"
  | "not-allowed"
  | "wait"
  | "crosshair";

export type RemoteDesktopClipboardImageMime = "image/png" | "image/jpeg" | "image/webp";

export interface RemoteDesktopFsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

export interface RemoteDesktopFsRoot {
  label: string;
  path: string;
}

export type RemoteDesktopInputMessage =
  | {
      type: "mouse_move";
      x: number;
      y: number;
      displayId?: string;
    }
  | {
      type: "mouse_down" | "mouse_up" | "mouse_dblclick";
      x: number;
      y: number;
      button: RemoteDesktopMouseButton;
      displayId?: string;
    }
  | {
      type: "mouse_wheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      displayId?: string;
    }
  | {
      type: "key_down" | "key_up";
      code: string;
      key?: string;
      modifiers?: RemoteDesktopModifiers;
    }
  | {
      type: "shortcut";
      keys: string[];
    }
  | {
      type: "text";
      text: string;
    }
  | {
      type: "clipboard_set";
      text: string;
    }
  | {
      type: "clipboard_set_image";
      mime: RemoteDesktopClipboardImageMime;
      data: string;
    }
  | {
      type: "clipboard_get";
    }
  | {
      type: "switch_display";
      displayId: string;
    }
  | {
      type: "set_quality";
      quality: RemoteDesktopQuality;
      maxFps?: number;
      maxBitrateKbps?: number;
      codecPreference?: RemoteDesktopCodecPreference;
    }
  | {
      type: "set_audio";
      enabled: boolean;
    }
  | {
      type: "wake_display";
    }
  | {
      type: "lock_screen";
    }
  | {
      type: "set_auto_lock";
      enabled: boolean;
    }
  | {
      type: "set_privacy_screen";
      enabled: boolean;
    }
  | {
      type: "set_clipboard_sync";
      enabled: boolean;
    }
  | {
      type: "request_keyframe";
    }
  | {
      type: "file_start";
      transferId: string;
      name: string;
      size: number;
      mime?: string;
      targetDir?: string;
    }
  | {
      type: "file_chunk";
      transferId: string;
      index: number;
      data: string;
    }
  | {
      type: "file_end";
      transferId: string;
    }
  | {
      type: "file_cancel";
      transferId: string;
    }
  | {
      type: "fs_list";
      reqId: string;
      path?: string;
    }
  | {
      type: "fs_download_start";
      transferId: string;
      path: string;
    }
  | {
      type: "fs_download_cancel";
      transferId: string;
    }
  | {
      type: "release_all";
    }
  | {
      type: "ping";
      ts: number;
    };

export interface RemoteDesktopHostStats {
  fps?: number;
  bitrateKbps?: number;
  width?: number;
  height?: number;
  codec?: string;
  quality?: RemoteDesktopQuality;
}

export type RemoteDesktopHostMessage =
  | {
      type: "pong";
      ts: number;
      hostTs: number;
    }
  | {
      type: "clipboard";
      text: string;
    }
  | {
      type: "clipboard_image";
      mime: RemoteDesktopClipboardImageMime;
      data: string;
    }
  | {
      type: "privacy_state";
      enabled: boolean;
      supported: boolean;
      message?: string;
    }
  | {
      type: "cursor_shape";
      shape: RemoteDesktopCursorShape;
    }
  | {
      type: "fs_list_result";
      reqId: string;
      path: string;
      parentPath?: string;
      roots?: RemoteDesktopFsRoot[];
      entries: RemoteDesktopFsEntry[];
      error?: string;
    }
  | {
      type: "fs_download_meta";
      transferId: string;
      name: string;
      size: number;
      mime?: string;
      error?: string;
    }
  | {
      type: "fs_download_chunk";
      transferId: string;
      index: number;
      data: string;
    }
  | {
      type: "fs_download_end";
      transferId: string;
      totalBytes: number;
    }
  | {
      type: "displays";
      displays: RemoteDesktopDisplayInfo[];
      activeDisplayId: string;
    }
  | {
      type: "stats";
      stats: RemoteDesktopHostStats;
    }
  | {
      type: "permissions";
      permissions: RemoteDesktopPermissions;
    }
  | {
      type: "notice";
      level: "info" | "warn" | "error";
      message: string;
    }
  | {
      type: "file_ack";
      transferId: string;
      status: "ready" | "progress" | "done" | "error";
      receivedBytes?: number;
      savedPath?: string;
      error?: string;
    }
  | {
      type: "ended";
      reason: string;
    };

export const REMOTE_DESKTOP_CONTROL_CHANNEL = "rd-control";
export const REMOTE_DESKTOP_MAX_TEXT_CHARS = 8192;
export const REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS = 262_144;
export const REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64 = 196_608;
export const REMOTE_DESKTOP_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const REMOTE_DESKTOP_FILE_CHUNK_BYTES = 32 * 1024;
export const REMOTE_DESKTOP_MAX_FILE_CHUNK_B64 = 65_536;
export const REMOTE_DESKTOP_MAX_FS_ENTRIES = 500;
export const REMOTE_DESKTOP_MAX_FS_PATH_CHARS = 1024;

const VALID_CURSOR_SHAPES = new Set<RemoteDesktopCursorShape>([
  "default",
  "pointer",
  "text",
  "move",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "grab",
  "grabbing",
  "not-allowed",
  "wait",
  "crosshair",
]);

export function normalizeRemoteDesktopCursorShape(raw: unknown): RemoteDesktopCursorShape {
  if (typeof raw === "string" && VALID_CURSOR_SHAPES.has(raw as RemoteDesktopCursorShape)) {
    return raw as RemoteDesktopCursorShape;
  }
  return "default";
}

function normalizeClipboardImageMime(raw: unknown): RemoteDesktopClipboardImageMime | null {
  if (raw === "image/png" || raw === "image/jpeg" || raw === "image/webp") return raw;
  return null;
}

/**
 * Sanitizes an untrusted filename for remote desktop file drop transfers:
 * strips directory components, path traversal segments, null/control characters,
 * and Windows/POSIX illegal filename characters.
 */
export function sanitizeRemoteDesktopFileName(raw: unknown): string {
  const s = typeof raw === "string" ? raw : "";
  const base = s.split(/[\\/]/).pop() ?? "";
  let cleaned = "";
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    const ch = base[i]!;
    if (code < 0x20 || code === 0x7f || '<>:"|?*'.includes(ch)) {
      cleaned += "_";
    } else {
      cleaned += ch;
    }
  }
  cleaned = cleaned.replace(/^\.+/, "").trim().slice(0, 128);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "memento-transfer.bin";
  }
  return cleaned;
}

export function clampNormalizedCoord(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

export function normalizeRemoteDesktopQuality(raw: unknown): RemoteDesktopQuality {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "smooth" || s === "hd" || s === "ultra" || s === "auto") return s;
  return "auto";
}

export function normalizeRemoteDesktopCodecPreference(raw: unknown): RemoteDesktopCodecPreference {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "sharp" || s === "vp9" || s === "av1") return "sharp";
  return "compat";
}

/**
 * Enhances the video media section of a WebRTC SDP with high start/min/max bitrate hints
 * (`b=AS`, `b=TIAS`, and `x-google-start-bitrate` / `x-google-min-bitrate` / `x-google-max-bitrate`)
 * so Chromium libwebrtc starts crisp from the very first second instead of ramping slowly from 300 kbps.
 * Always preserves strict RFC 4566 CRLF endings and trailing `\r\n`.
 */
export function enhanceRemoteDesktopVideoSdp(
  rawSdp: string,
  opts: { startBitrateKbps: number; minBitrateKbps: number; maxBitrateKbps: number },
): string {
  if (typeof rawSdp !== "string") return "";
  const lines = rawSdp
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";

  const maxKbps = Math.max(500, Math.min(25_000, Math.round(opts.maxBitrateKbps)));
  const minKbps = Math.max(300, Math.min(maxKbps, Math.round(opts.minBitrateKbps)));
  const startKbps = Math.max(minKbps, Math.min(maxKbps, Math.round(opts.startBitrateKbps)));

  // Collect primary video payload types (VP9, AV1, H264, VP8 — skip rtx/red/ulpfec/flexfec)
  const videoCodecPts = new Set<string>();
  let inVideo = false;
  for (const line of lines) {
    if (line.startsWith("m=")) {
      inVideo = line.startsWith("m=video ");
      continue;
    }
    if (!inVideo) continue;
    const rtpmap = /^a=rtpmap:(\d+)\s+([A-Za-z0-9_-]+)\//.exec(line);
    if (rtpmap?.[1] && rtpmap[2]) {
      const codec = rtpmap[2].toUpperCase();
      if (codec === "VP9" || codec === "AV1" || codec === "H264" || codec === "VP8") {
        videoCodecPts.add(rtpmap[1]);
      }
    }
  }

  const out: string[] = [];
  const seenFmtpPts = new Set<string>();
  let bwInsertedForVideo = false;
  inVideo = false;

  const injectBitrateParams = (params: string): string => {
    const kept = params
      .split(";")
      .map((p) => p.trim())
      .filter(
        (p) =>
          p.length > 0 &&
          !/^x-google-(?:start|min|max)-bitrate=/i.test(p),
      );
    kept.push(
      `x-google-min-bitrate=${minKbps}`,
      `x-google-start-bitrate=${startKbps}`,
      `x-google-max-bitrate=${maxKbps}`,
    );
    return kept.join(";");
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("m=")) {
      if (inVideo) {
        for (const pt of videoCodecPts) {
          if (!seenFmtpPts.has(pt)) {
            out.push(`a=fmtp:${pt} ${injectBitrateParams("")}`);
          }
        }
      }
      inVideo = line.startsWith("m=video ");
      bwInsertedForVideo = false;
      out.push(line);
      continue;
    }

    if (!inVideo) {
      out.push(line);
      continue;
    }

    if (line.startsWith("b=AS:") || line.startsWith("b=TIAS:")) {
      continue;
    }

    if (line.startsWith("c=")) {
      out.push(line);
      if (!bwInsertedForVideo) {
        out.push(`b=AS:${maxKbps}`);
        out.push(`b=TIAS:${maxKbps * 1000}`);
        bwInsertedForVideo = true;
      }
      continue;
    }

    const fmtp = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
    if (fmtp?.[1] && videoCodecPts.has(fmtp[1])) {
      seenFmtpPts.add(fmtp[1]);
      out.push(`a=fmtp:${fmtp[1]} ${injectBitrateParams(fmtp[2] ?? "")}`);
      continue;
    }

    out.push(line);
  }

  if (inVideo) {
    for (const pt of videoCodecPts) {
      if (!seenFmtpPts.has(pt)) {
        out.push(`a=fmtp:${pt} ${injectBitrateParams("")}`);
      }
    }
  }

  return `${out.join("\r\n")}\r\n`;
}

function isMouseButton(raw: unknown): raw is RemoteDesktopMouseButton {
  return raw === "left" || raw === "right" || raw === "middle";
}

function parseModifiers(raw: unknown): RemoteDesktopModifiers | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  return {
    ...(r.shift === true ? { shift: true } : {}),
    ...(r.ctrl === true ? { ctrl: true } : {}),
    ...(r.alt === true ? { alt: true } : {}),
    ...(r.meta === true ? { meta: true } : {}),
  };
}

/**
 * Validates and normalizes an untrusted JSON message received over the `rd-control`
 * DataChannel (or out-of-band control API). Returns null for malformed or unsupported payloads.
 */
export function parseRemoteDesktopInputMessage(raw: unknown): RemoteDesktopInputMessage | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (!raw || raw.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS + 4096) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const m = obj as Record<string, unknown>;
  const type = typeof m.type === "string" ? m.type : "";
  const displayId = typeof m.displayId === "string" && m.displayId.trim() ? m.displayId.trim().slice(0, 64) : undefined;

  switch (type) {
    case "mouse_move":
      return {
        type: "mouse_move",
        x: clampNormalizedCoord(m.x),
        y: clampNormalizedCoord(m.y),
        ...(displayId ? { displayId } : {}),
      };
    case "mouse_down":
    case "mouse_up":
    case "mouse_dblclick": {
      const button = isMouseButton(m.button) ? m.button : "left";
      return {
        type,
        x: clampNormalizedCoord(m.x),
        y: clampNormalizedCoord(m.y),
        button,
        ...(displayId ? { displayId } : {}),
      };
    }
    case "mouse_wheel": {
      const dx = typeof m.deltaX === "number" && Number.isFinite(m.deltaX) ? Math.max(-2400, Math.min(2400, m.deltaX)) : 0;
      const dy = typeof m.deltaY === "number" && Number.isFinite(m.deltaY) ? Math.max(-2400, Math.min(2400, m.deltaY)) : 0;
      return {
        type: "mouse_wheel",
        x: clampNormalizedCoord(m.x),
        y: clampNormalizedCoord(m.y),
        deltaX: dx,
        deltaY: dy,
        ...(displayId ? { displayId } : {}),
      };
    }
    case "key_down":
    case "key_up": {
      const code = typeof m.code === "string" ? m.code.trim().slice(0, 48) : "";
      if (!code || !/^[A-Za-z0-9_]+$/.test(code)) return null;
      const key = typeof m.key === "string" ? m.key.slice(0, 32) : undefined;
      const modifiers = parseModifiers(m.modifiers);
      return {
        type,
        code,
        ...(key ? { key } : {}),
        ...(modifiers ? { modifiers } : {}),
      };
    }
    case "shortcut": {
      if (!Array.isArray(m.keys) || m.keys.length === 0 || m.keys.length > 6) return null;
      const keys = m.keys
        .map((k) => (typeof k === "string" ? k.trim().slice(0, 32) : ""))
        .filter((k) => k.length > 0 && /^[A-Za-z0-9_+-]+$/.test(k));
      if (keys.length === 0) return null;
      return { type: "shortcut", keys };
    }
    case "text": {
      if (typeof m.text !== "string" || m.text.length === 0) return null;
      return { type: "text", text: m.text.slice(0, REMOTE_DESKTOP_MAX_TEXT_CHARS) };
    }
    case "clipboard_set": {
      if (typeof m.text !== "string") return null;
      return { type: "clipboard_set", text: m.text.slice(0, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) };
    }
    case "clipboard_set_image": {
      const mime = normalizeClipboardImageMime(m.mime);
      const data = typeof m.data === "string" ? m.data.trim() : "";
      if (!mime || !data || data.length > REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64) return null;
      if (!/^[A-Za-z0-9+/=]+$/.test(data)) return null;
      return { type: "clipboard_set_image", mime, data };
    }
    case "clipboard_get":
      return { type: "clipboard_get" };
    case "switch_display": {
      if (!displayId) return null;
      return { type: "switch_display", displayId };
    }
    case "set_quality": {
      const quality = normalizeRemoteDesktopQuality(m.quality);
      const maxFps = typeof m.maxFps === "number" && Number.isFinite(m.maxFps) ? Math.max(5, Math.min(60, Math.round(m.maxFps))) : undefined;
      const maxBitrateKbps =
        typeof m.maxBitrateKbps === "number" && Number.isFinite(m.maxBitrateKbps)
          ? Math.max(250, Math.min(25_000, Math.round(m.maxBitrateKbps)))
          : undefined;
      const codecPreference =
        m.codecPreference === "sharp" || m.codecPreference === "compat" ? m.codecPreference : undefined;
      return {
        type: "set_quality",
        quality,
        ...(maxFps !== undefined ? { maxFps } : {}),
        ...(maxBitrateKbps !== undefined ? { maxBitrateKbps } : {}),
        ...(codecPreference !== undefined ? { codecPreference } : {}),
      };
    }
    case "set_audio":
      return { type: "set_audio", enabled: Boolean(m.enabled) };
    case "wake_display":
      return { type: "wake_display" };
    case "lock_screen":
      return { type: "lock_screen" };
    case "set_auto_lock":
      return { type: "set_auto_lock", enabled: Boolean(m.enabled) };
    case "set_privacy_screen":
      return { type: "set_privacy_screen", enabled: Boolean(m.enabled) };
    case "set_clipboard_sync":
      return { type: "set_clipboard_sync", enabled: Boolean(m.enabled) };
    case "request_keyframe":
      return { type: "request_keyframe" };
    case "file_start": {
      const transferId = typeof m.transferId === "string" ? m.transferId.trim().slice(0, 64) : "";
      if (!transferId || !/^[A-Za-z0-9_-]+$/.test(transferId)) return null;
      const size = typeof m.size === "number" && Number.isFinite(m.size) ? Math.floor(m.size) : -1;
      if (size < 0 || size > REMOTE_DESKTOP_MAX_FILE_BYTES) return null;
      const name = sanitizeRemoteDesktopFileName(m.name);
      const mime = typeof m.mime === "string" && m.mime.trim() ? m.mime.trim().slice(0, 128) : undefined;
      const rawTargetDir =
        typeof m.targetDir === "string" && m.targetDir.trim() && !m.targetDir.includes("\0")
          ? m.targetDir.trim().slice(0, REMOTE_DESKTOP_MAX_FS_PATH_CHARS)
          : undefined;
      return {
        type: "file_start",
        transferId,
        name,
        size,
        ...(mime ? { mime } : {}),
        ...(rawTargetDir ? { targetDir: rawTargetDir } : {}),
      };
    }
    case "file_chunk": {
      const transferId = typeof m.transferId === "string" ? m.transferId.trim().slice(0, 64) : "";
      if (!transferId || !/^[A-Za-z0-9_-]+$/.test(transferId)) return null;
      const index = typeof m.index === "number" && Number.isInteger(m.index) && m.index >= 0 ? m.index : -1;
      if (index < 0) return null;
      const data = typeof m.data === "string" ? m.data : "";
      if (data.length === 0 || data.length > REMOTE_DESKTOP_MAX_FILE_CHUNK_B64) return null;
      return { type: "file_chunk", transferId, index, data };
    }
    case "file_end":
    case "file_cancel": {
      const transferId = typeof m.transferId === "string" ? m.transferId.trim().slice(0, 64) : "";
      if (!transferId || !/^[A-Za-z0-9_-]+$/.test(transferId)) return null;
      return { type, transferId };
    }
    case "fs_list": {
      const reqId = typeof m.reqId === "string" ? m.reqId.trim().slice(0, 64) : "";
      if (!reqId || !/^[A-Za-z0-9_-]+$/.test(reqId)) return null;
      const rawPath =
        typeof m.path === "string" && m.path.trim() && !m.path.includes("\0")
          ? m.path.trim().slice(0, REMOTE_DESKTOP_MAX_FS_PATH_CHARS)
          : undefined;
      return {
        type: "fs_list",
        reqId,
        ...(rawPath ? { path: rawPath } : {}),
      };
    }
    case "fs_download_start": {
      const transferId = typeof m.transferId === "string" ? m.transferId.trim().slice(0, 64) : "";
      if (!transferId || !/^[A-Za-z0-9_-]+$/.test(transferId)) return null;
      const rawPath = typeof m.path === "string" ? m.path.trim() : "";
      if (!rawPath || rawPath.length > REMOTE_DESKTOP_MAX_FS_PATH_CHARS || rawPath.includes("\0")) return null;
      return { type: "fs_download_start", transferId, path: rawPath };
    }
    case "fs_download_cancel": {
      const transferId = typeof m.transferId === "string" ? m.transferId.trim().slice(0, 64) : "";
      if (!transferId || !/^[A-Za-z0-9_-]+$/.test(transferId)) return null;
      return { type: "fs_download_cancel", transferId };
    }
    case "release_all":
      return { type: "release_all" };
    case "ping": {
      const ts = typeof m.ts === "number" && Number.isFinite(m.ts) ? m.ts : Date.now();
      return { type: "ping", ts };
    }
    default:
      return null;
  }
}

/**
 * Projects normalized [0..1] display coordinates into absolute OS pixel coordinates
 * for the active display (handling negative offsets on multi-monitor layouts).
 */
export function projectDisplayCoords(
  display: Pick<RemoteDesktopDisplayInfo, "x" | "y" | "width" | "height">,
  normX: number,
  normY: number,
): { x: number; y: number } {
  const cx = clampNormalizedCoord(normX);
  const cy = clampNormalizedCoord(normY);
  const w = Math.max(1, Math.round(display.width));
  const h = Math.max(1, Math.round(display.height));
  return {
    x: Math.round(display.x + cx * (w - 1)),
    y: Math.round(display.y + cy * (h - 1)),
  };
}
