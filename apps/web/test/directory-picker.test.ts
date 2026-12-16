import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import type { DeviceSummary } from "@/lib/api-client";
import {
  buildDirectoryBreadcrumbs,
  detectCrossOsCwdMismatch,
  resolveDirectoryPickerMode,
  shouldAutoSelectDefaultProject,
} from "@/lib/ask/directory-picker";

const MAC_DEV: DeviceSummary = {
  id: "uuid-mac",
  device_id: "memento-mac-001",
  name: "haixingdeMac-mini.local (Darwin)",
  online: true,
  collector_version: "1.0.213",
  last_heartbeat: null,
  document_count: 0,
};

const WIN_DEV: DeviceSummary = {
  id: "uuid-win",
  device_id: "memento-win-001",
  name: "DESKTOP-KR9IPP4 (Windows)",
  online: true,
  collector_version: "1.0.213",
  last_heartbeat: null,
  document_count: 0,
};

const OFFLINE_DEV: DeviceSummary = {
  id: "uuid-off",
  device_id: "memento-linux-001",
  name: "vps3 (Linux)",
  online: false,
  collector_version: "1.0.213",
  last_heartbeat: null,
  document_count: 0,
};

describe("directory-picker cross-device & new-folder safeguards", () => {
  it("opens remote picker (never local Electron dialog) when Windows desktop targets a remote Mac", () => {
    expect(
      resolveDirectoryPickerMode({
        targetDeviceId: MAC_DEV.device_id,
        devices: [MAC_DEV, WIN_DEV],
        localDesktopDeviceId: WIN_DEV.device_id,
        hasNativePicker: true,
      }),
    ).toEqual({
      mode: "remote",
      deviceId: MAC_DEV.device_id,
      deviceName: MAC_DEV.name,
      os: "posix",
    });

    // Even before localDesktopDeviceId finishes hydrating, never gamble with local native dialog
    expect(
      resolveDirectoryPickerMode({
        targetDeviceId: MAC_DEV.device_id,
        devices: [MAC_DEV, WIN_DEV],
        localDesktopDeviceId: null,
        hasNativePicker: true,
      }),
    ).toEqual({
      mode: "remote",
      deviceId: MAC_DEV.device_id,
      deviceName: MAC_DEV.name,
      os: "posix",
    });
  });

  it("opens native picker only when targeting the confirmed local desktop machine, and locks device in auto mode", () => {
    expect(
      resolveDirectoryPickerMode({
        targetDeviceId: WIN_DEV.device_id,
        devices: [MAC_DEV, WIN_DEV],
        localDesktopDeviceId: WIN_DEV.device_id,
        hasNativePicker: true,
      }),
    ).toEqual({ mode: "native" });

    // In auto mode with local machine online, picking a local folder locks execution to the local device
    expect(
      resolveDirectoryPickerMode({
        targetDeviceId: "auto",
        devices: [MAC_DEV, WIN_DEV],
        localDesktopDeviceId: WIN_DEV.device_id,
        hasNativePicker: true,
      }),
    ).toEqual({ mode: "native", lockDeviceId: WIN_DEV.device_id });

    // Web/mobile browsers without native picker open remote picker for concrete online devices
    expect(
      resolveDirectoryPickerMode({
        targetDeviceId: MAC_DEV.device_id,
        devices: [MAC_DEV, WIN_DEV],
        localDesktopDeviceId: null,
        hasNativePicker: false,
      }),
    ).toEqual({
      mode: "remote",
      deviceId: MAC_DEV.device_id,
      deviceName: MAC_DEV.name,
      os: "posix",
    });

    // Offline concrete target falls back to manual path input
    expect(
      resolveDirectoryPickerMode({
        targetDeviceId: OFFLINE_DEV.device_id,
        devices: [MAC_DEV, OFFLINE_DEV],
        localDesktopDeviceId: WIN_DEV.device_id,
        hasNativePicker: true,
      }),
    ).toEqual({ mode: "manual" });
  });

  it("detects cross-OS working directory mismatches cleanly", () => {
    expect(detectCrossOsCwdMismatch("C:\\Users\\Admin\\Downloads\\123", MAC_DEV, true)).toContain("Windows 格式");
    expect(detectCrossOsCwdMismatch("/Users/haixingdong/dev/123", WIN_DEV, true)).toContain("macOS/Linux 格式");
    expect(detectCrossOsCwdMismatch("/Users/haixingdong/dev/123", MAC_DEV, true)).toBeNull();
    expect(detectCrossOsCwdMismatch("D:\\dev\\123", WIN_DEV, true)).toBeNull();
  });

  it("splits both POSIX and Windows paths into navigable breadcrumbs", () => {
    expect(buildDirectoryBreadcrumbs("/Users/haixingdong/dev/123", "/")).toEqual([
      { label: "/", path: "/" },
      { label: "Users", path: "/Users" },
      { label: "haixingdong", path: "/Users/haixingdong" },
      { label: "dev", path: "/Users/haixingdong/dev" },
      { label: "123", path: "/Users/haixingdong/dev/123" },
    ]);

    expect(buildDirectoryBreadcrumbs("C:\\Users\\Admin\\Downloads\\123", "\\")).toEqual([
      { label: "C:", path: "C:\\" },
      { label: "Users", path: "C:\\Users" },
      { label: "Admin", path: "C:\\Users\\Admin" },
      { label: "Downloads", path: "C:\\Users\\Admin\\Downloads" },
      { label: "123", path: "C:\\Users\\Admin\\Downloads\\123" },
    ]);
  });

  it("never auto-selects list[0] project when user already chose a custom/new cwd or conversation is locked", () => {
    expect(
      shouldAutoSelectDefaultProject({
        configLocked: false,
        isRestoring: false,
        currentProjectId: "",
        currentCwd: "/Users/haixingdong/dev/123",
        concreteDevice: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoSelectDefaultProject({
        configLocked: true,
        isRestoring: false,
        currentProjectId: "",
        currentCwd: "",
        concreteDevice: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoSelectDefaultProject({
        configLocked: false,
        isRestoring: false,
        currentProjectId: "",
        currentCwd: "",
        concreteDevice: true,
      }),
    ).toBe(true);
  });

  it("regression guard: AskEnvironmentToolbelt and ask/page.tsx wire remote picker and protect new cwd", () => {
    const toolbeltSrc = readFileSync(resolve(__dirname, "../src/components/ask/AskEnvironmentToolbelt.tsx"), "utf8");
    const pageSrc = readFileSync(resolve(__dirname, "../src/app/ask/page.tsx"), "utf8");

    expect(toolbeltSrc).toContain("resolveDirectoryPickerMode");
    expect(toolbeltSrc).toContain("RemoteDirectoryPickerModal");
    expect(toolbeltSrc).toContain("detectCrossOsCwdMismatch");
    expect(pageSrc).toContain("shouldAutoSelectDefaultProject");
    expect(pageSrc).toContain("if (isRestoringRef.current || configLockedRef.current) return;");
  });
});
