import * as electron from "electron";
import { execFileSync } from "node:child_process";
import { release as getOsRelease } from "node:os";
import type { RemoteDesktopPermissions, RemoteDesktopPermissionStatus } from "@memento/core";

import { logDesktopDiagIfUnexpected } from "../diag-log";

export const MACOS_PRIVACY_SETTINGS_URLS = {
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
} as const;

export const WINDOWS_UAC_NOTICE = "用户态模式暂不支持操作锁屏界面与 UAC 管理员弹窗";

export type LinuxInputTool = "xdotool" | "ydotool" | "none";

export interface SystemPreferencesLike {
  getMediaAccessStatus?: (mediaType: "microphone" | "camera" | "screen") => string;
  isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
}

export interface ShellLike {
  openExternal?: (url: string) => Promise<void> | void;
}

export interface ProbePermissionsOptions {
  platform?: NodeJS.Platform;
  osRelease?: string;
  systemPreferences?: SystemPreferencesLike;
  whichSync?: (binary: string) => boolean;
  env?: NodeJS.ProcessEnv;
  bypassCache?: boolean;
}

export interface OpenPermissionSettingsOptions {
  platform?: NodeJS.Platform;
  shell?: ShellLike;
}

interface ElectronPartialModule {
  systemPreferences?: SystemPreferencesLike;
  shell?: ShellLike;
}

function getElectronModule(): ElectronPartialModule {
  if (electron && typeof electron === "object") {
    return electron as unknown as ElectronPartialModule;
  }
  return {};
}

function normalizePermissionStatus(raw: unknown): RemoteDesktopPermissionStatus {
  if (raw === "granted" || raw === "denied" || raw === "restricted" || raw === "not-determined" || raw === "unknown") {
    return raw;
  }
  return "unknown";
}

/**
 * macOS 13 (Ventura) corresponds to Darwin kernel 22.x and introduces ScreenCaptureKit system audio capture.
 */
export function isMacOsAudioCaptureSupported(osReleaseStr: string = getOsRelease()): boolean {
  const major = Number.parseInt(osReleaseStr.split(".")[0] ?? "", 10);
  if (!Number.isFinite(major)) return true;
  return major >= 22;
}

function defaultWhichSync(binary: string): boolean {
  try {
    execFileSync("which", [binary], { stdio: "ignore", timeout: 1_500 });
    return true;
  } catch (err) {
    logDesktopDiagIfUnexpected("remote_desktop.which_probe", err, { binary });
    return false;
  }
}

let cachedLinuxInputTool: LinuxInputTool | null = null;

export function resetLinuxInputToolCacheForTests(): void {
  cachedLinuxInputTool = null;
}

/**
 * Detects an available Linux input automation binary (`xdotool` on X11/XWayland, `ydotool` on Wayland or fallback).
 * Caches the default system probe result so repeated permission status checks do not spawn `which`.
 */
export function detectLinuxInputTool(opts: {
  whichSync?: (binary: string) => boolean;
  env?: NodeJS.ProcessEnv;
  bypassCache?: boolean;
} = {}): LinuxInputTool {
  const useCache = !opts.whichSync && !opts.env && !opts.bypassCache;
  if (useCache && cachedLinuxInputTool !== null) {
    return cachedLinuxInputTool;
  }

  const whichFn = opts.whichSync ?? defaultWhichSync;
  const env = opts.env ?? process.env;
  const hasDisplay = Boolean(env.DISPLAY?.trim());
  const hasWayland = Boolean(env.WAYLAND_DISPLAY?.trim());
  const pureWayland = hasWayland && !hasDisplay;

  let detected: LinuxInputTool = "none";
  if (pureWayland) {
    if (whichFn("ydotool")) {
      detected = "ydotool";
    }
  } else if (whichFn("xdotool")) {
    detected = "xdotool";
  } else if (whichFn("ydotool")) {
    detected = "ydotool";
  }

  if (useCache) {
    cachedLinuxInputTool = detected;
  }
  return detected;
}

/**
 * Probes OS-level screen recording, accessibility, audio capture, and input injection capabilities
 * for Remote Desktop host readiness.
 */
export function probeRemoteDesktopPermissions(opts: ProbePermissionsOptions = {}): RemoteDesktopPermissions {
  const platform = opts.platform ?? process.platform;

  if (platform === "darwin") {
    const sysPrefs = opts.systemPreferences ?? getElectronModule().systemPreferences;
    let screenRecording: RemoteDesktopPermissionStatus = "unknown";
    let accessibility = false;

    if (sysPrefs && typeof sysPrefs.getMediaAccessStatus === "function") {
      try {
        screenRecording = normalizePermissionStatus(sysPrefs.getMediaAccessStatus("screen"));
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.macos_screen_perm", err);
      }
    }

    if (sysPrefs && typeof sysPrefs.isTrustedAccessibilityClient === "function") {
      try {
        accessibility = Boolean(sysPrefs.isTrustedAccessibilityClient(false));
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.macos_accessibility_perm", err);
      }
    }

    return {
      screenRecording,
      accessibility,
      inputSupported: true,
      inputMethod: "macos-cgevent-jxa",
      audioSupported: isMacOsAudioCaptureSupported(opts.osRelease),
    };
  }

  if (platform === "win32") {
    return {
      screenRecording: "granted",
      accessibility: true,
      inputSupported: true,
      inputMethod: "win32-sendinput",
      audioSupported: true,
      uacNotice: WINDOWS_UAC_NOTICE,
    };
  }

  if (platform === "linux") {
    const tool = detectLinuxInputTool({
      whichSync: opts.whichSync,
      env: opts.env,
      bypassCache: opts.bypassCache,
    });
    const inputSupported = tool !== "none";
    const inputMethod = tool === "none" ? "none" : `linux-${tool}`;

    return {
      screenRecording: "granted",
      accessibility: true,
      inputSupported,
      inputMethod,
      audioSupported: false,
    };
  }

  return {
    screenRecording: "unknown",
    accessibility: false,
    inputSupported: false,
    inputMethod: "unsupported",
    audioSupported: false,
  };
}

/**
 * Opens the relevant OS Privacy / Security preference pane (macOS Screen Recording or Accessibility).
 */
export function openSystemPermissionSettings(
  kind: "screen" | "accessibility",
  opts: OpenPermissionSettingsOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return;

  const url = MACOS_PRIVACY_SETTINGS_URLS[kind];
  const shellApi = opts.shell ?? getElectronModule().shell;
  if (!shellApi || typeof shellApi.openExternal !== "function") return;

  try {
    const res = shellApi.openExternal(url);
    if (res && typeof (res as Promise<void>).catch === "function") {
      void (res as Promise<void>).catch((err) => {
        logDesktopDiagIfUnexpected("remote_desktop.open_permission_settings", err, { kind });
      });
    }
  } catch (err) {
    logDesktopDiagIfUnexpected("remote_desktop.open_permission_settings", err, { kind });
  }
}
