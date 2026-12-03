// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { AskEnvironmentToolbelt, type AskEnvironmentToolbeltProps } from "../src/components/ask/AskEnvironmentToolbelt";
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

function props(over: Partial<AskEnvironmentToolbeltProps> = {}): AskEnvironmentToolbeltProps {
  const noop = () => {};
  const ref = <T,>(current: T) => ({ current });
  return {
    activeConversation: undefined,
    capabilities: null,
    codeDevice: "",
    configLocked: false,
    configLockedRef: ref(false),
    conversations: [],
    cwd: "",
    devices: [device("mac", "haixingdeMac-mini.local (Darwin)", true), device("win", "DESKTOP-KR9IPP4 (Windows)", false)],
    executionMode: "claude",
    folderDev: (d) => d,
    handleCodeDeviceChange: noop,
    handleDeviceChange: noop,
    handleSelectProject: async () => {},
    handleSelectSession: async () => {},
    isCurrentDevOnline: true,
    isCustomModel: false,
    isRefreshingCaps: false,
    isZh: true,
    loadingSessions: false,
    permissionMode: "full",
    persistCurrentConfig: noop,
    projects: [],
    quotasData: null,
    reloadCapabilities: async () => {},
    selectedDevice: "mac",
    selectedEffort: "",
    selectedModel: "",
    selectedProjectId: "",
    selectedProjectIdRef: ref(""),
    selectedProjectTitle: "",
    selectedSessionId: "",
    sessions: [],
    sessionsReqRef: ref(0),
    setCwd: noop,
    setIsCustomModel: noop,
    setPermissionMode: noop,
    setSelectedEffort: noop,
    setSelectedModel: noop,
    setSelectedProjectId: noop,
    setSelectedSessionId: noop,
    setSessions: noop,
    setShowCwd: noop,
    setWorktreeMode: noop,
    showCwd: false,
    t: zh as AskEnvironmentToolbeltProps["t"],
    takeOverCascade: noop,
    worktreeMode: false,
    ...over,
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
    const { host, done } = await render(props({ handleDeviceChange }));
    const select = [...host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "win"))!;
    expect(select).toBeTruthy();
    const options = [...select.options].map((o) => o.textContent ?? "");
    expect(options.find((o) => o.includes("haixingdeMac-mini"))).toContain("在线");
    expect(options.find((o) => o.includes("DESKTOP-KR9IPP4"))).toContain("离线");
    await act(async () => {
      select.value = "win";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(handleDeviceChange).toHaveBeenCalledWith("win");
    await done();
  });

  it("can't switch device once the conversation started", async () => {
    const { host, done } = await render(props({ configLocked: true, configLockedRef: { current: true } }));
    const select = [...host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "win"))!;
    expect(select.disabled).toBe(true);
    await done();
  });
});
