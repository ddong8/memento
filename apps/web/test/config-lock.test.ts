// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";

const { getAskConversationMock, listAskConversationsMock, getDevicesMock, getDevicesFreshMock, listProjectsMock, listAgentSessionsMock, getAgentCapabilitiesMock } = vi.hoisted(() => ({
  getAskConversationMock: vi.fn(),
  listAskConversationsMock: vi.fn(),
  getDevicesMock: vi.fn(),
  getDevicesFreshMock: vi.fn(),
  listProjectsMock: vi.fn(),
  listAgentSessionsMock: vi.fn(),
  getAgentCapabilitiesMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams("id=conv-locked-1"),
  usePathname: () => "/ask",
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/api-client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getAskConversation: (...args: unknown[]) => getAskConversationMock(...args),
      listAskConversations: (...args: unknown[]) => listAskConversationsMock(...args),
      getDevices: (...args: unknown[]) => getDevicesMock(...args),
      getDevicesFresh: (...args: unknown[]) => getDevicesFreshMock(...args),
      listProjects: (...args: unknown[]) => listProjectsMock(...args),
      listAgentSessions: (...args: unknown[]) => listAgentSessionsMock(...args),
      getAgentCapabilities: (...args: unknown[]) => getAgentCapabilitiesMock(...args),
      getAgentQuotas: vi.fn(async () => null),
      listAskRuns: vi.fn(async () => []),
      getAskRunStatus: vi.fn(async () => ({ ok: true, run: null })),
      updateAskConversation: vi.fn(async () => ({})),
      getMediaUploadConfig: vi.fn(async () => ({ max_attachment_mb: 500 })),
    },
  };
});

vi.mock("@/lib/live-events", () => ({
  onLiveEvent: () => () => {},
  onLiveStatus: () => () => {},
  useLiveConnected: () => true,
  isLiveConnected: () => true,
}));
vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));
vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => false, getPlugin: () => null }),
}));
vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), skin: "aurora" }),
}));
vi.mock("@/hooks/useClientEnv", () => ({
  useIsDesktopApp: () => false,
  useIsMacDesktop: () => false,
  useIsClient: () => true,
}));
vi.mock("@/lib/desktop", () => ({ desktop: () => null }));
vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
  sendLocalNotification: vi.fn(),
}));

import { conversationConfigLocked, filterLockedConfigPatch } from "../src/lib/ask/config-lock";
import { clearAllAskCaches } from "../src/lib/ask/cache";
import { AskEnvironmentToolbelt, type AskEnvironmentToolbeltProps } from "../src/components/ask/AskEnvironmentToolbelt";
import { SessionResumeBanner } from "../src/components/ask/SessionResumeBanner";
import AskPage from "../src/app/ask/page";
import zh from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MAC_DEVICE = {
  id: "d-mac",
  device_id: "mac-1",
  name: "Mac-mini (Darwin)",
  online: true,
  collector_version: "1.0.219",
  last_heartbeat: null,
  document_count: 0,
};
const WIN_DEVICE = {
  id: "d-win",
  device_id: "win-1",
  name: "DESKTOP-WIN (Windows)",
  online: true,
  collector_version: "1.0.219",
  last_heartbeat: null,
  document_count: 0,
};

describe("a started conversation keeps its agent, device, project and session", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearAllAskCaches();
    window.history.replaceState(null, "", "/ask?id=conv-locked-1");
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } })),
    );

    getDevicesMock.mockReset().mockResolvedValue([MAC_DEVICE, WIN_DEVICE]);
    getDevicesFreshMock.mockReset().mockResolvedValue([MAC_DEVICE, WIN_DEVICE]);
    listProjectsMock.mockReset().mockResolvedValue([
      { id: "proj-1", title: "memento", slug: "memento", source_path: "/repo" },
    ]);
    listAgentSessionsMock.mockReset().mockResolvedValue([
      { session_id: "sess-1", conversation_id: "c1", title: "Session 1", timestamp: "2026-12-19T00:00:00Z", message_count: 2, messages: [] },
    ]);
    getAgentCapabilitiesMock.mockReset().mockResolvedValue({
      tool: "claude",
      models: [
        { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
      ],
      default_model: "claude-sonnet-4-6",
      supports_effort: true,
      default_effort: "medium",
      effort_options: [
        { id: "low", name: "Low" },
        { id: "high", name: "High" },
      ],
    });
    listAskConversationsMock.mockReset().mockResolvedValue([
      {
        id: "conv-locked-1",
        title: "已开始的对话",
        created_at: "2026-12-19T00:00:00Z",
        updated_at: "2026-12-19T00:01:00Z",
        device_id: "mac-1",
        project_id: "proj-1",
        message_count: 2,
        config: { execution_mode: "claude", device_id: "mac-1", project_id: "proj-1", session_id: "sess-1", cwd: "/repo", model: "claude-sonnet-4-6" },
      },
    ]);
    getAskConversationMock.mockReset().mockResolvedValue({
      id: "conv-locked-1",
      title: "已开始的对话",
      device_id: "mac-1",
      project_id: "proj-1",
      execution_mode: "claude",
      model: "claude-sonnet-4-6",
      cwd: "/repo",
      session_id: "sess-1",
      total_turns: 2,
      active_run: null,
      config: { execution_mode: "claude", device_id: "mac-1", project_id: "proj-1", session_id: "sess-1", cwd: "/repo", model: "claude-sonnet-4-6" },
      turns: [
        { role: "user", content: "第一问", created_at: "2026-12-19T00:00:00Z" },
        { role: "assistant", content: "第一答", created_at: "2026-12-19T00:00:05Z" },
      ],
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    clearAllAskCaches();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is locked once it has a turn, open to any choice before", () => {
    expect(conversationConfigLocked([])).toBe(false);
    expect(conversationConfigLocked([{ role: "user", content: "hi" }])).toBe(true);
  });

  it("the agent, device, code device, project, session and folder can't be switched; model and effort still can", async () => {
    const setSelectedModel = vi.fn();
    const setSelectedEffort = vi.fn();
    const handleDeviceChange = vi.fn();
    const handleCodeDeviceChange = vi.fn();
    const handleSelectProject = vi.fn(async () => {});
    const handleSelectSession = vi.fn(async () => {});
    const noop = () => {};
    const ref = <T,>(current: T) => ({ current });

    const toolbeltProps: AskEnvironmentToolbeltProps = {
      deviceState: {
        devices: [MAC_DEVICE, WIN_DEVICE],
        selectedDevice: "mac-1",
        codeDevice: "win-1",
        localDesktopDeviceId: null,
        isCurrentDevOnline: true,
        cwd: "/repo",
        cwdRef: ref("/repo"),
        showCwd: true,
        worktreeMode: false,
        folderDev: (d) => d,
      },
      projectState: {
        projects: [{ id: "proj-1", title: "memento", slug: "memento", source_path: "/repo" } as never],
        selectedProjectId: "proj-1",
        selectedProjectIdRef: ref("proj-1"),
        selectedProjectTitle: "memento",
      },
      sessionState: {
        sessions: [
          {
            session_id: "sess-1",
            conversation_id: "c1",
            title: "Session 1",
            timestamp: "2026-12-19T00:00:00Z",
            message_count: 2,
            messages: [],
          },
        ],
        selectedSessionId: "sess-1",
        loadingSessions: false,
        sessionsReqRef: ref(0),
        conversations: [],
        activeConversation: undefined,
      },
      modelState: {
        executionMode: "claude",
        capabilities: {
          tool: "claude",
          models: [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
          ],
          default_model: "claude-sonnet-4-6",
          supports_effort: true,
          default_effort: "medium",
          effort_options: [
            { id: "low", name: "Low" },
            { id: "high", name: "High" },
          ],
        },
        quotasData: null,
        selectedModel: "claude-sonnet-4-6",
        selectedEffort: "medium",
        isCustomModel: false,
        isRefreshingCaps: false,
        permissionMode: "full",
      },
      actions: {
        handleDeviceChange,
        handleCodeDeviceChange,
        handleSelectProject,
        handleSelectSession,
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
        setSelectedModel,
        setSelectedEffort,
        setIsCustomModel: noop,
        setPermissionMode: noop,
      },
      configLocked: true,
      configLockedRef: ref(true),
      isZh: true,
      t: zh as AskEnvironmentToolbeltProps["t"],
    };

    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(AskEnvironmentToolbelt, toolbeltProps),
          React.createElement(SessionResumeBanner, {
            sessionId: "sess-1",
            sessions: toolbeltProps.sessionState.sessions,
            activeConversation: undefined,
            conversations: [],
            displayConvTitle: "已开始的对话",
            turns: [{ role: "user", content: "hi" }],
            totalTurns: 1,
            knownCost: undefined,
            compactMode: false,
            showContext: false,
            onToggleContext: noop,
            onExit: undefined,
            executionMode: "claude",
            inOpenConversation: true,
            picked: true,
          }),
        ),
      );
    });

    // Locked controls: device, project, session are disabled; folder input is readOnly; SessionResumeBanner hides exit button
    const deviceBtn = host.querySelector<HTMLButtonElement>('button[aria-label="执行设备"]');
    const projectBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关联项目代码库"]');
    const sessionBtn = host.querySelector<HTMLButtonElement>('button[aria-label="续接该项目下的历史会话"]');
    const cwdInput = host.querySelector<HTMLInputElement>('input[value="/repo"]');
    expect(deviceBtn?.disabled).toBe(true);
    expect(projectBtn?.disabled).toBe(true);
    expect(sessionBtn?.disabled).toBe(true);
    expect(cwdInput?.readOnly).toBe(true);
    expect(host.querySelector('button[aria-label*="退出续接"]')).toBeNull();

    // Model and effort remain unlocked and interactive
    const modelBtn = host.querySelector<HTMLButtonElement>('button[aria-label="选择调用的模型"]');
    const effortBtn = host.querySelector<HTMLButtonElement>('button[aria-label="推理思考强度"]');
    expect(modelBtn?.disabled).toBe(false);
    expect(effortBtn?.disabled).toBe(false);

    await act(async () => {
      modelBtn!.click();
    });
    const opusOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((o) =>
      o.textContent?.includes("Claude Opus 4.6"),
    );
    expect(opusOpt).toBeDefined();
    await act(async () => {
      opusOpt!.click();
    });
    expect(setSelectedModel).toHaveBeenCalledWith("claude-opus-4-6");

    await act(async () => {
      effortBtn!.click();
    });
    const highOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((o) =>
      o.textContent?.includes("High"),
    );
    expect(highOpt).toBeDefined();
    await act(async () => {
      highOpt!.click();
    });
    expect(setSelectedEffort).toHaveBeenCalledWith("high");

    // In AskPage with a started conversation, mode buttons filter to the locked active mode and disable switching
    localStorage.setItem("dr_token", "test-tok");
    localStorage.setItem("memento_ask_config_collapsed", "false");
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    await act(async () => {
      root.render(React.createElement(AskPage));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    const pressedModeBtns = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).filter(
      (b) => b.getAttribute("aria-pressed") === "true" && b.disabled,
    );
    expect(pressedModeBtns.length).toBeGreaterThanOrEqual(1);
    const otherAgentBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Codex") && b.hasAttribute("aria-pressed"),
    );
    expect(otherAgentBtn).toBeUndefined();
  });

  it("says why, with a way to a new chat", async () => {
    localStorage.setItem("dr_token", "test-tok");
    localStorage.setItem("memento_ask_config_collapsed", "false");
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    await act(async () => {
      root.render(React.createElement(AskPage));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });

    const lockNote = host.querySelector<HTMLElement>('[role="note"]');
    expect(lockNote).not.toBeNull();
    expect(lockNote!.textContent).toContain(zh.ask.configLocked);

    const newChatBtn = Array.from(lockNote!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(zh.ask.newChat),
    );
    expect(newChatBtn).toBeDefined();

    // Clicking "新建对话" starts a fresh unlocked conversation and dismisses the lock notice
    await act(async () => {
      newChatBtn!.click();
    });
    expect(host.querySelector('[role="note"]')).toBeNull();
  });

  it("strips locked topology fields from config patches while preserving model, effort, and explicit provider switches", () => {
    const dirtyProjectPatch = {
      project_id: "proj-easywork",
      session_id: "",
      cwd: "D:/dev/2026/0123/favorite_chat/easywork-copilot",
      device_id: "win-1",
      execution_mode: "codex",
      source_device_id: "win-1",
    };

    // Unlocked blank chat allows all fields freely
    expect(filterLockedConfigPatch(dirtyProjectPatch, false)).toEqual(dirtyProjectPatch);

    // Locked conversation strips all topology fields so post-stream/async cascades cannot corrupt DB
    expect(filterLockedConfigPatch(dirtyProjectPatch, true)).toEqual({});

    // Allowed fields (model/effort/permission_mode/worktree/pinned/compact_mode) pass through even when locked
    expect(
      filterLockedConfigPatch(
        { ...dirtyProjectPatch, model: "gemini-4-neon-xhigh", effort: "high", compact_mode: false },
        true,
      ),
    ).toEqual({ model: "gemini-4-neon-xhigh", effort: "high", compact_mode: false });

    // Non-empty session fill from tool_result is allowed, but empty session_id is still blocked
    expect(
      filterLockedConfigPatch({ session_id: "real-sid-1", _allowFillSession: true, compact_mode: false }, true),
    ).toEqual({ session_id: "real-sid-1", compact_mode: false });
    expect(
      filterLockedConfigPatch({ session_id: "", _allowFillSession: true, compact_mode: false }, true),
    ).toEqual({ compact_mode: false });

    // Explicit in-thread provider switch passes through intact
    expect(
      filterLockedConfigPatch({ provider_switch: true, execution_mode: "codex", session_id: "", model: "gpt-5.4" }, true),
    ).toEqual({ provider_switch: true, execution_mode: "codex", session_id: "", model: "gpt-5.4" });
  });
});
