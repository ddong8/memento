// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ask/RemoteDirectoryPickerModal", () => ({
  RemoteDirectoryPickerModal: ({
    open,
    deviceId,
    deviceName,
    onSelect,
  }: {
    open: boolean;
    deviceId: string;
    deviceName: string;
    onSelect: (path: string) => void;
  }) =>
    open
      ? React.createElement(
          "div",
          { "data-testid": "remote-dir-picker", "data-device-id": deviceId },
          deviceName,
          React.createElement(
            "button",
            { type: "button", "data-testid": "pick-remote-confirm", onClick: () => onSelect("/Users/haixingdong/dev/new-folder") },
            "confirm",
          ),
        )
      : null,
}));

import type { DeviceSummary } from "@/lib/api-client";
import {
  buildDirectoryBreadcrumbs,
  detectCrossOsCwdMismatch,
  resolveDirectoryPickerMode,
  shouldAutoSelectDefaultProject,
} from "@/lib/ask/directory-picker";
import { AskEnvironmentToolbelt, type AskEnvironmentToolbeltProps } from "@/components/ask/AskEnvironmentToolbelt";
import zh from "@/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
  });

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

  it("regression guard: AskEnvironmentToolbelt wires remote picker, cross-OS mismatch warning, and protects new cwd", async () => {
    const pickDirectoryMock = vi.fn(async () => "C:\\should-not-be-called");
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      pickDirectory: pickDirectoryMock,
    };

    const setCwd = vi.fn();
    const persistCurrentConfig = vi.fn();
    const takeOverCascade = vi.fn();
    const noop = () => {};
    const ref = <T,>(current: T) => ({ current });

    const props: AskEnvironmentToolbeltProps = {
      deviceState: {
        devices: [MAC_DEV, WIN_DEV],
        selectedDevice: MAC_DEV.device_id,
        codeDevice: "",
        localDesktopDeviceId: WIN_DEV.device_id,
        isCurrentDevOnline: true,
        cwd: "C:\\Users\\Admin\\Downloads\\123",
        cwdRef: ref("C:\\Users\\Admin\\Downloads\\123"),
        showCwd: true,
        worktreeMode: false,
        folderDev: (d) => d,
      },
      projectState: {
        projects: [],
        selectedProjectId: "",
        selectedProjectIdRef: ref(""),
        selectedProjectTitle: "",
      },
      sessionState: {
        sessions: [],
        selectedSessionId: "",
        loadingSessions: false,
        sessionsReqRef: ref(0),
        conversations: [],
        activeConversation: undefined,
      },
      modelState: {
        executionMode: "claude",
        capabilities: null,
        quotasData: null,
        selectedModel: "",
        selectedEffort: "",
        isCustomModel: false,
        isRefreshingCaps: false,
        permissionMode: "full",
      },
      actions: {
        handleDeviceChange: noop,
        handleCodeDeviceChange: noop,
        handleSelectProject: async () => {},
        handleSelectSession: async () => {},
        reloadCapabilities: async () => {},
        persistCurrentConfig,
        takeOverCascade,
        setCwd,
        setShowCwd: noop,
        pinDeviceForCwd: noop,
        setWorktreeMode: noop,
        setSelectedProjectId: noop,
        setSelectedSessionId: noop,
        setSessions: noop,
        setSelectedModel: noop,
        setSelectedEffort: noop,
        setIsCustomModel: noop,
        setPermissionMode: noop,
      },
      configLocked: false,
      configLockedRef: ref(false),
      isZh: true,
      t: zh as AskEnvironmentToolbeltProps["t"],
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(AskEnvironmentToolbelt, props));
      });

      // Cross-OS mismatch warning renders when Windows path is set while targeting remote Mac
      expect(host.textContent).toContain("Windows 格式");
      const browseBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("浏览目标设备"),
      );
      expect(browseBtn).toBeDefined();

      // Clicking Browse opens RemoteDirectoryPickerModal instead of local Electron pickDirectory
      await act(async () => {
        browseBtn!.click();
      });
      expect(pickDirectoryMock).not.toHaveBeenCalled();
      const modal = host.querySelector('[data-testid="remote-dir-picker"]');
      expect(modal).not.toBeNull();
      expect(modal!.getAttribute("data-device-id")).toBe(MAC_DEV.device_id);

      // Selecting a remote directory updates cwd & persists config
      const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="pick-remote-confirm"]');
      await act(async () => {
        confirmBtn!.click();
      });
      expect(takeOverCascade).toHaveBeenCalled();
      expect(setCwd).toHaveBeenCalledWith("/Users/haixingdong/dev/new-folder");
      expect(persistCurrentConfig).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/Users/haixingdong/dev/new-folder" }),
      );
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
