/**
 * Shared protocol contracts, quality presets, coordinate clamping, and message validators
 * for Memento's built-in WebRTC Remote Desktop across Server, Daemon, Desktop, and Web/Mobile.
 */

export type RemoteDesktopQuality = "auto" | "smooth" | "hd" | "ultra";

export interface RemoteDesktopQualityPreset {
  id: RemoteDesktopQuality;
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
  maxBitrateKbps: number;
  contentHint: "detail" | "motion";
}

export const REMOTE_DESKTOP_QUALITY_PRESETS: Readonly<Record<RemoteDesktopQuality, RemoteDesktopQualityPreset>> = {
  smooth: {
    id: "smooth",
    maxWidth: 1280,
    maxHeight: 720,
    maxFps: 30,
    maxBitrateKbps: 1500,
    contentHint: "detail",
  },
  hd: {
    id: "hd",
    maxWidth: 1920,
    maxHeight: 1080,
    maxFps: 30,
    maxBitrateKbps: 4000,
    contentHint: "detail",
  },
  ultra: {
    id: "ultra",
    maxWidth: 2560,
    maxHeight: 1440,
    maxFps: 60,
    maxBitrateKbps: 10000,
    contentHint: "motion",
  },
  auto: {
    id: "auto",
    maxWidth: 1920,
    maxHeight: 1080,
    maxFps: 45,
    maxBitrateKbps: 5000,
    contentHint: "detail",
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
    }
  | {
      type: "set_audio";
      enabled: boolean;
    }
  | {
      type: "wake_display";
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
      type: "ended";
      reason: string;
    };

export const REMOTE_DESKTOP_CONTROL_CHANNEL = "rd-control";
export const REMOTE_DESKTOP_MAX_TEXT_CHARS = 8192;
export const REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS = 262_144;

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
          ? Math.max(250, Math.min(20_000, Math.round(m.maxBitrateKbps)))
          : undefined;
      return {
        type: "set_quality",
        quality,
        ...(maxFps !== undefined ? { maxFps } : {}),
        ...(maxBitrateKbps !== undefined ? { maxBitrateKbps } : {}),
      };
    }
    case "set_audio":
      return { type: "set_audio", enabled: Boolean(m.enabled) };
    case "wake_display":
      return { type: "wake_display" };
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
