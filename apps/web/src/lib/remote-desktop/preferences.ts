import type { RemoteDesktopQuality } from "@memento/core";

const QUALITY_STORAGE_KEY = "memento_rd_quality_v1";
const FIT_MODE_STORAGE_KEY = "memento_rd_fit_mode_v1";
const AUDIO_STORAGE_KEY = "memento_rd_audio_v1";
const SCROLL_LOCK_STORAGE_KEY = "memento_rd_scroll_lock_v1";
const DISPLAY_MAP_STORAGE_KEY = "memento_rd_display_map_v1";
const RECENT_DEVICES_STORAGE_KEY = "memento_rd_recent_devices_v1";
const MAX_RECENT_DEVICES = 12;

export type RemoteDesktopFitMode = "contain" | "actual";

export function readStoredRemoteQuality(): RemoteDesktopQuality {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage?.getItem(QUALITY_STORAGE_KEY);
    if (raw === "auto" || raw === "smooth" || raw === "hd" || raw === "ultra") {
      return raw;
    }
    return "auto";
  } catch {
    return "auto";
  }
}

export function writeStoredRemoteQuality(quality: RemoteDesktopQuality): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(QUALITY_STORAGE_KEY, quality);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function readStoredFitMode(): RemoteDesktopFitMode {
  if (typeof window === "undefined") return "contain";
  try {
    const raw = window.localStorage?.getItem(FIT_MODE_STORAGE_KEY);
    if (raw === "contain" || raw === "actual") return raw;
    return "contain";
  } catch {
    return "contain";
  }
}

export function writeStoredFitMode(mode: RemoteDesktopFitMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(FIT_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors
  }
}

export function readStoredAudioEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage?.getItem(AUDIO_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeStoredAudioEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(AUDIO_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors
  }
}

export function readStoredTouchScrollLock(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage?.getItem(SCROLL_LOCK_STORAGE_KEY);
    if (raw === "0") return false;
    if (raw === "1") return true;
    return true;
  } catch {
    return true;
  }
}

export function writeStoredTouchScrollLock(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(SCROLL_LOCK_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors
  }
}

export function readStoredDisplayForDevice(deviceId: string): string | undefined {
  if (typeof window === "undefined" || !deviceId) return undefined;
  try {
    const raw = window.localStorage?.getItem(DISPLAY_MAP_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const val = parsed?.[deviceId];
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function writeStoredDisplayForDevice(deviceId: string, displayId: string): void {
  if (typeof window === "undefined" || !deviceId || !displayId) return;
  try {
    const raw = window.localStorage?.getItem(DISPLAY_MAP_STORAGE_KEY);
    let parsed: Record<string, string> = {};
    if (raw) {
      const maybe = JSON.parse(raw) as unknown;
      if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
        parsed = { ...(maybe as Record<string, string>) };
      }
    }
    parsed[deviceId] = displayId;
    const keys = Object.keys(parsed);
    if (keys.length > 32) {
      for (const stale of keys.slice(0, keys.length - 32)) {
        delete parsed[stale];
      }
    }
    window.localStorage?.setItem(DISPLAY_MAP_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage errors
  }
}

export function readRecentRemoteDeviceIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage?.getItem(RECENT_DEVICES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  } catch {
    return [];
  }
}

export function recordRecentRemoteDevice(deviceId: string): void {
  if (typeof window === "undefined" || !deviceId) return;
  const trimmed = deviceId.trim();
  if (!trimmed) return;
  try {
    const next = [trimmed, ...readRecentRemoteDeviceIds().filter((id) => id !== trimmed)].slice(
      0,
      MAX_RECENT_DEVICES,
    );
    window.localStorage?.setItem(RECENT_DEVICES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
}
