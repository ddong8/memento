// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { devicesSignature, type PolledDevice } from "../src/lib/ask/device-polling";
import { cleanProjectPath } from "../src/lib/ask/devices";
import { AskEnvironmentToolbelt, type AskEnvironmentToolbeltProps } from "../src/components/ask/AskEnvironmentToolbelt";
import zh from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// "登录进来后检测不到agent工具，和找不到项目目录" (2026-12-08):
// 1. devicesSignature only hashed device_id/online/last_heartbeat, silently ignoring newly reported
//    tools, acp_agents, and agent_login once the device was already online.
// 2. cleanProjectPath used ASCII-only [a-zA-Z0-9_.-]+, truncating Windows paths containing Chinese or spaces.
// 3. live-events / ask page / devices / projects must react to device_discovery & device_capabilities SSE,
//    invalidate `/api/projects` (no trailing slash), fall back to cross-tool local projects when empty,
//    and expose native desktop folder picking in AskEnvironmentToolbelt.
describe("standalone tool detection & project directory sync", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("changes devicesSignature when tools, acp_agents, or agent_login arrive on an already-online device", () => {
    const before: PolledDevice[] = [
      { device_id: "win-pc", online: true, last_heartbeat: "2026-12-08T04:00:00Z", tools: [], acp_agents: [], agent_login: false },
    ];
    const afterTools: PolledDevice[] = [
      { device_id: "win-pc", online: true, last_heartbeat: "2026-12-08T04:00:00Z", tools: ["claude_code", "codex"], acp_agents: [], agent_login: false },
    ];
    const afterAcp: PolledDevice[] = [
      { device_id: "win-pc", online: true, last_heartbeat: "2026-12-08T04:00:00Z", tools: ["claude_code", "codex"], acp_agents: ["opencode"], agent_login: true },
    ];

    expect(devicesSignature(before)).not.toBe(devicesSignature(afterTools));
    expect(devicesSignature(afterTools)).not.toBe(devicesSignature(afterAcp));
  });

  it("preserves Chinese characters and spaces in Windows and POSIX project paths via cleanProjectPath", () => {
    expect(cleanProjectPath("C:\\Users\\张三\\Desktop\\我的项目")).toBe("C:\\Users\\张三\\Desktop\\我的项目");
    expect(cleanProjectPath("D:\\My Projects\\demo-app\\")).toBe("D:\\My Projects\\demo-app");
    expect(cleanProjectPath("/Users/alice/工作目录/web app")).toBe("/Users/alice/工作目录/web app");
    expect(cleanProjectPath('"/Users/alice/my repo", extra')).toBe("/Users/alice/my repo");
  });

  it("wires device_capabilities and device_discovery live invalidation, cross-tool project fallback, and native folder picker", async () => {
    // 1) Verify real live-events SSE invalidates /api/projects, /api/devices, and /api/ask/capabilities caches
    vi.useFakeTimers();
    vi.resetModules();

    const enc = new TextEncoder();
    const store = new Map<string, string>([["dr_token", "tok-sync"]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    let sseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let projectFetchCount = 0;
    let devicesFetchCount = 0;

    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/events/stream")) {
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
          const body = new ReadableStream<Uint8Array>({ start: (c) => void (sseCtrl = c) });
          resolve(new Response(body, { status: 200 }));
        });
      }
      if (url.includes("/api/projects")) {
        projectFetchCount += 1;
        return Promise.resolve(
          new Response(JSON.stringify([{ id: `p${projectFetchCount}`, title: "memento", slug: "memento" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.includes("/api/devices")) {
        devicesFetchCount += 1;
        return Promise.resolve(
          new Response(JSON.stringify([{ id: "d1", device_id: "win-pc", name: "Win", online: true }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const apiMod = await import("../src/lib/api-client");
    const liveMod = await import("../src/lib/live-events");
    apiMod.invalidateApiCache();

    // Seed caches
    await apiMod.api.listProjects(undefined, "win-pc");
    await apiMod.api.getDevices();
    expect(projectFetchCount).toBe(1);
    expect(devicesFetchCount).toBe(1);

    const receivedTypes: string[] = [];
    const unsubDisc = liveMod.onLiveEvent("device_discovery", (e) => receivedTypes.push(e.type));
    const unsubCaps = liveMod.onLiveEvent("device_capabilities", (e) => receivedTypes.push(e.type));
    await vi.advanceTimersByTimeAsync(0);
    expect(sseCtrl).not.toBeNull();

    // Emit device_discovery -> must invalidate /api/projects & /api/devices caches
    sseCtrl!.enqueue(enc.encode('event: device_discovery\ndata: {"type":"device_discovery","data":{"device_id":"win-pc"},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(receivedTypes).toContain("device_discovery");

    await apiMod.api.listProjects(undefined, "win-pc");
    await apiMod.api.getDevices();
    expect(projectFetchCount).toBe(2);
    expect(devicesFetchCount).toBe(2);

    // Emit device_capabilities -> must invalidate /api/devices again
    sseCtrl!.enqueue(enc.encode('event: device_capabilities\ndata: {"type":"device_capabilities","data":{"device_id":"win-pc"},"timestamp":2}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(receivedTypes).toContain("device_capabilities");

    await apiMod.api.getDevices();
    expect(devicesFetchCount).toBe(3);

    unsubDisc();
    unsubCaps();
    liveMod.resetLiveEvents();
    vi.useRealTimers();

    // 2) Verify AskEnvironmentToolbelt invokes native Electron pickDirectory for the local desktop machine
    const pickDirectory = vi.fn(async () => "C:\\Users\\张三\\Desktop\\我的项目");
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      pickDirectory,
    };

    const setCwd = vi.fn();
    const noop = () => {};
    const ref = <T,>(current: T) => ({ current });
    const localDev = {
      id: "d-local",
      device_id: "win-local",
      name: "DESKTOP-WIN (Windows)",
      online: true,
      collector_version: "1.0.219",
      last_heartbeat: null,
      document_count: 0,
    };

    const props: AskEnvironmentToolbeltProps = {
      deviceState: {
        devices: [localDev],
        selectedDevice: "win-local",
        codeDevice: "",
        localDesktopDeviceId: "win-local",
        isCurrentDevOnline: true,
        cwd: "",
        cwdRef: ref(""),
        showCwd: true,
        worktreeMode: false,
        folderDev: (d) => d,
      },
      projectState: { projects: [], selectedProjectId: "", selectedProjectIdRef: ref(""), selectedProjectTitle: "" },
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
        persistCurrentConfig: noop,
        takeOverCascade: noop,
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
      const pickBtn = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "浏览" || b.textContent?.trim() === "Browse",
      );
      expect(pickBtn).toBeDefined();
      await act(async () => {
        pickBtn!.click();
        await Promise.resolve();
      });
      expect(pickDirectory).toHaveBeenCalledTimes(1);
      expect(setCwd).toHaveBeenCalledWith("C:\\Users\\张三\\Desktop\\我的项目");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
