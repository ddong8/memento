import type { DeviceSummary } from "../api-client";
import { isConcreteDevice, isDeviceOnline } from "./devices";

export type DeviceOsKind = "windows" | "posix" | null;

export type DirectoryPickerDecision =
  | { mode: "native"; lockDeviceId?: string }
  | { mode: "remote"; deviceId: string; deviceName: string; os: DeviceOsKind }
  | { mode: "manual" };

/** Infer a device's OS family from its registered display name (e.g. `haixingdeMac-mini.local (Darwin)`). */
export function inferDeviceOs(device?: Pick<DeviceSummary, "name" | "device_id"> | null): DeviceOsKind {
  const name = (device?.name || "").toLowerCase();
  if (!name) return null;
  if (/\(windows\)/.test(name) || name.includes("windows")) return "windows";
  if (/\((?:darwin|macos|linux)\)/.test(name) || name.includes("mac") || name.includes("linux")) return "posix";
  return null;
}

/** Detect when a working directory path clearly uses another OS's path format than the selected target device. */
export function detectCrossOsCwdMismatch(
  rawCwd: string,
  device?: Pick<DeviceSummary, "name" | "device_id"> | null,
  isZh = true,
): string | null {
  const cwd = rawCwd.trim();
  if (!cwd) return null;
  const os = inferDeviceOs(device);
  if (!os) return null;
  const isWinPath = /^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\]+\\[^\\]+/.test(cwd);
  const isPosixPath = /^\/(?:Users|home|var|opt|etc|tmp|root|srv|Volumes|Applications|Library)(?:\/|$)/.test(cwd);
  const devLabel = device?.name || (isZh ? "目标设备" : "target device");
  if (os === "posix" && isWinPath) {
    return isZh
      ? `该路径为 Windows 格式，无法在 ${devLabel}（macOS/Linux）上使用`
      : `Windows path cannot be used on ${devLabel} (macOS/Linux)`;
  }
  if (os === "windows" && isPosixPath) {
    return isZh
      ? `该路径为 macOS/Linux 格式，无法在 ${devLabel}（Windows）上使用`
      : `POSIX path cannot be used on ${devLabel} (Windows)`;
  }
  return null;
}

function findDeviceRecord(devices: DeviceSummary[], devId: string): DeviceSummary | undefined {
  if (!devId) return undefined;
  return devices.find((d) => d.device_id === devId || d.id === devId || d.name === devId);
}

/**
 * Decide which folder picker to open when the user clicks "工作目录 / 浏览":
 * - Native Electron picker is ONLY allowed when the target folder device is provably THIS local desktop machine
 *   (or `auto` with this local machine online, in which case selecting a local folder also pins `selectedDevice`
 *   to this machine so the server never dispatches a local path to another OS).
 * - Whenever targeting another concrete online device (e.g. Windows desktop targeting Mac mini, or Web/Mobile
 *   targeting any online device), open the remote directory browser modal against that target device.
 */
export function resolveDirectoryPickerMode(opts: {
  targetDeviceId: string;
  devices: DeviceSummary[];
  localDesktopDeviceId: string | null;
  hasNativePicker: boolean;
}): DirectoryPickerDecision {
  const { targetDeviceId, devices, localDesktopDeviceId, hasNativePicker } = opts;
  const localDev = localDesktopDeviceId ? findDeviceRecord(devices, localDesktopDeviceId) : undefined;

  if (isConcreteDevice(targetDeviceId)) {
    const targetDev = findDeviceRecord(devices, targetDeviceId);
    const matchesLocal = Boolean(
      localDesktopDeviceId &&
        (targetDeviceId === localDesktopDeviceId ||
          (targetDev && localDev && (targetDev.device_id === localDev.device_id || targetDev.id === localDev.id)) ||
          (targetDev && targetDev.id === localDesktopDeviceId)),
    );
    if (hasNativePicker && matchesLocal) {
      return { mode: "native" };
    }
    if (targetDev && isDeviceOnline(targetDev)) {
      return {
        mode: "remote",
        deviceId: targetDev.device_id,
        deviceName: targetDev.name,
        os: inferDeviceOs(targetDev),
      };
    }
    return { mode: "manual" };
  }

  if (targetDeviceId === "auto") {
    if (hasNativePicker && localDev && isDeviceOnline(localDev)) {
      return { mode: "native", lockDeviceId: localDev.device_id };
    }
    const online = devices.filter((d) => isDeviceOnline(d));
    if (online.length === 1) {
      const only = online[0]!;
      return {
        mode: "remote",
        deviceId: only.device_id,
        deviceName: only.name,
        os: inferDeviceOs(only),
      };
    }
    return { mode: "manual" };
  }

  return { mode: "manual" };
}

export interface PathCrumb {
  label: string;
  path: string;
}

/** Split an absolute POSIX or Windows path into clickable breadcrumb segments. */
export function buildDirectoryBreadcrumbs(fullPath: string, sep = "/"): PathCrumb[] {
  const clean = fullPath.trim();
  if (!clean) return [];

  // Windows drive path (e.g. C:\Users\Admin\Downloads)
  const winDrive = /^([A-Za-z]:)(?:[\\/](.*))?$/.exec(clean);
  if (winDrive) {
    const drive = `${winDrive[1]}\\`;
    const crumbs: PathCrumb[] = [{ label: winDrive[1]!, path: drive }];
    const rest = (winDrive[2] || "").replace(/[\\/]+$/, "");
    if (!rest) return crumbs;
    let acc = winDrive[1]!;
    for (const part of rest.split(/[\\/]+/).filter(Boolean)) {
      acc = `${acc}\\${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  // POSIX absolute path (e.g. /Users/haixingdong/dev)
  if (clean.startsWith("/")) {
    const crumbs: PathCrumb[] = [{ label: "/", path: "/" }];
    const trimmed = clean.replace(/\/+$/, "");
    if (!trimmed) return crumbs;
    let acc = "";
    for (const part of trimmed.slice(1).split("/").filter(Boolean)) {
      acc += `/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  // Fallback relative/unknown format
  const s = sep || "/";
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  let acc = "";
  return parts.map((part) => {
    acc = acc ? `${acc}${s}${part}` : part;
    return { label: part, path: acc };
  });
}

/**
 * Guard against background project refreshes clobbering a locked conversation or a user's manually chosen/created cwd.
 */
export function shouldAutoSelectDefaultProject(opts: {
  configLocked: boolean;
  isRestoring: boolean;
  currentProjectId: string;
  currentCwd: string;
  concreteDevice: boolean;
}): boolean {
  if (opts.configLocked || opts.isRestoring) return false;
  if (opts.currentProjectId.trim()) return false;
  if (opts.currentCwd.trim()) return false;
  return opts.concreteDevice;
}
