// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import {
  AskEnvironmentToolbelt,
  type AskEnvironmentToolbeltProps,
  type ToolbeltActions,
  type ToolbeltDeviceState,
  type ToolbeltModelState,
  type ToolbeltProjectState,
  type ToolbeltSessionState,
} from "../src/components/ask/AskEnvironmentToolbelt";
import type { DeviceSummary } from "../src/lib/api-client";
import zh from "../src/lib/i18n/zh-CN";

// Split out of the ask page (2026-12-04): the device / folder / model / project / session row renders on its own,
// lists the devices with their state, hands a choice back to the page, and is fixed once the conversation started.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const device = (id: string, name: string, online: boolean): DeviceSummary => ({
  id,
  name,
  device_id: id,
  collector_version: "1.0.181",
  last_heartbeat: null,
  online,
  document_count: 0,
});

interface PropsOverrides {
  deviceState?: Partial<ToolbeltDeviceState>;
  projectState?: Partial<ToolbeltProjectState>;
  sessionState?: Partial<ToolbeltSessionState>;
  modelState?: Partial<ToolbeltModelState>;
  actions?: Partial<ToolbeltActions>;
  configLocked?: boolean;
  configLockedRef?: AskEnvironmentToolbeltProps["configLockedRef"];
  isZh?: boolean;
}

function props(over: PropsOverrides = {}): AskEnvironmentToolbeltProps {
  const noop = () => {};
  const ref = <T,>(current: T) => ({ current });
  return {
    deviceState: {
      devices: [device("mac", "haixingdeMac-mini.local (Darwin)", true), device("win", "DESKTOP-KR9IPP4 (Windows)", false)],
      selectedDevice: "mac",
      codeDevice: "",
      localDesktopDeviceId: null,
      isCurrentDevOnline: true,
      cwd: "",
      cwdRef: ref(""),
      showCwd: false,
      worktreeMode: false,
      folderDev: (d) => d,
      ...over.deviceState,
    },
    projectState: {
      projects: [],
      selectedProjectId: "",
      selectedProjectIdRef: ref(""),
      selectedProjectTitle: "",
      ...over.projectState,
    },
    sessionState: {
      sessions: [],
      selectedSessionId: "",
      loadingSessions: false,
      sessionsReqRef: ref(0),
      conversations: [],
      activeConversation: undefined,
      ...over.sessionState,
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
      ...over.modelState,
    },
    actions: {
      handleDeviceChange: noop,
      handleCodeDeviceChange: noop,
      handleSelectProject: async () => {},
      handleSelectSession: async () => {},
      reloadCapabilities: async () => {},
      persistCurrentConfig: noop,
      takeOverCascade: noop,
      setCwd: noop,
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
      ...over.actions,
    },
    configLocked: over.configLocked ?? false,
    configLockedRef: over.configLockedRef ?? ref(over.configLocked ?? false),
    isZh: over.isZh ?? true,
    t: zh as AskEnvironmentToolbeltProps["t"],
  };
}

async function render(p: AskEnvironmentToolbeltProps) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<AskEnvironmentToolbelt {...p} />));
  return { host, done: () => act(async () => root.unmount()).then(() => host.remove()) };
}

describe("ask environment toolbelt", () => {
  it("lists the devices with their state and hands a new choice to the page", async () => {
    const handleDeviceChange = vi.fn();
    const { host, done } = await render(props({ actions: { handleDeviceChange } }));
    const trigger = host.querySelector('button[aria-label="执行设备"]') as HTMLButtonElement | null;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger!.click();
    });
    const optionEls = [...document.body.querySelectorAll('[role="option"]')] as HTMLButtonElement[];
    const options = optionEls.map((o) => o.textContent ?? "");
    expect(options.find((o) => o.includes("haixingdeMac-mini"))).toContain("在线");
    expect(options.find((o) => o.includes("DESKTOP-KR9IPP4"))).toContain("离线");
    const winOption = optionEls.find((o) => (o.textContent ?? "").includes("DESKTOP-KR9IPP4"));
    expect(winOption).toBeTruthy();
    await act(async () => {
      winOption!.click();
    });
    expect(handleDeviceChange).toHaveBeenCalledWith("win");
    await done();
  });

  it("can't switch device once the conversation started", async () => {
    const { host, done } = await render(props({ configLocked: true, configLockedRef: { current: true } }));
    const trigger = host.querySelector('button[aria-label="执行设备"]') as HTMLButtonElement | null;
    expect(trigger).toBeTruthy();
    expect(trigger!.disabled).toBe(true);
    await done();
  });
});
