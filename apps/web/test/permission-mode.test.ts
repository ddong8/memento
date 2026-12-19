// @vitest-environment happy-dom
import React, { act, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", () => ({
  api: {
    getDevices: vi.fn(async () => []),
    listProjects: vi.fn(async () => []),
    listAgentSessions: vi.fn(async () => []),
    updateAskConversation: vi.fn(async () => ({})),
    listAskConversations: vi.fn(async () => []),
    getAskConversation: vi.fn(async () => null),
    listAskRuns: vi.fn(async () => []),
  },
}));

import {
  PERMISSION_MODE_OPTIONS,
  normalizePermissionMode,
  permissionModeLabel,
  type PermissionMode,
} from "../src/lib/ask/permission-mode";
import { buildAskStreamPayload } from "../src/lib/ask/page-actions";
import { AskConfigSummaryBar, type AskConfigSummaryBarProps } from "../src/components/ask/AskConfigSummaryBar";
import { AskEnvironmentToolbelt, type AskEnvironmentToolbeltProps } from "../src/components/ask/AskEnvironmentToolbelt";
import { useAskConversationLoader } from "../src/hooks/ask/useAskConversationLoader";
import { createConversationMutationTracker } from "../src/lib/ask/conversation-mutations";
import zh from "../src/lib/i18n/zh-CN";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("permission modes", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    vi.unstubAllGlobals();
  });

  it("offers the four modes, full access first (how memento always ran), and falls back to it", () => {
    expect(PERMISSION_MODE_OPTIONS.map((o) => o.id)).toEqual(["full", "auto_edits", "auto", "supervised"]);
    expect(normalizePermissionMode("supervised")).toBe("supervised");
    expect(normalizePermissionMode("yolo")).toBe("full");
    expect(normalizePermissionMode(undefined)).toBe("full");
    expect(permissionModeLabel("supervised", true)).toBe("每步都问");
  });

  it("is sent with every ask, restored with the conversation and shown in the summary bar when it asks", async () => {
    // 1) Sent with every ask stream payload
    const payload = buildAskStreamPayload({
      question: "检查权限模式",
      images: [],
      attachments: [],
      activeConversationId: "conv-perm-1",
      history: [],
      selectedDevice: "mac-1",
      cwd: "/repo",
      executionMode: "claude",
      selectedModel: "claude-sonnet-4-6",
      selectedEffort: "",
      permissionMode: "supervised",
      effectiveSessionId: "",
      selectedProjectId: "",
      worktreeMode: false,
      codeDevice: "",
    });
    expect(payload.permission_mode).toBe("supervised");

    // 2) Restored with the conversation via useAskConversationLoader.restoreCascade
    const restoredModes: PermissionMode[] = [];
    const restoreFnHolder: {
      current: ReturnType<typeof useAskConversationLoader>["restoreCascade"] | null;
    } = { current: null };

    function LoaderHarness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const turnsRef = useRef([]);
      const devicesRef = useRef([]);
      const devicesLoadedRef = useRef(null);
      const projectsRef = useRef([]);
      const selectedDeviceRef = useRef("auto");
      const codeDeviceRef = useRef("");
      const executionModeRef = useRef<"claude">("claude");
      const selectedProjectIdRef = useRef("");
      const selectedProjectTitleRef = useRef("");
      const projectsReqRef = useRef(0);
      const sessionsReqRef = useRef(0);
      const cascadeGenRef = useRef(1);
      const cascadeDoneRef = useRef(false);
      const activeConversationIdRef = useRef<string | null>(null);
      const openedConvIdRef = useRef<string | null>(null);
      const lastRestoredIdRef = useRef<string | null>(null);
      const initialRestoredFromSnapshotRef = useRef(false);
      const isNewChatModeRef = useRef(false);
      const streamingRef = useRef(false);
      const abortRef = useRef<AbortController | null>(null);
      const awayFromAskRef = useRef(false);
      const leftAskAtRef = useRef(0);
      const isUnmountedRef = useRef(false);
      const userCancelledRef = useRef(false);
      const pendingScrollToBottomRef = useRef(false);
      const loadConversationRef = useRef(async () => {});
      const loadConversationsRef = useRef(async () => {});
      const attachRunRef = useRef(null);
      const noop = () => {};

      const loader = useAskConversationLoader({
        idParam: null,
        qParam: null,
        loadingMoreTurns: false,
        totalTurns: 0,
        turns: [],
        chatScrollRef,
        turnsRef,
        devicesRef,
        devicesLoadedRef,
        projectsRef,
        selectedDeviceRef,
        codeDeviceRef,
        executionModeRef,
        selectedProjectIdRef,
        selectedProjectTitleRef,
        projectsReqRef,
        sessionsReqRef,
        cascadeGenRef,
        cascadeDoneRef,
        activeConversationIdRef,
        openedConvIdRef,
        lastRestoredIdRef,
        initialRestoredFromSnapshotRef,
        isNewChatModeRef,
        streamingRef,
        abortRef,
        awayFromAskRef,
        leftAskAtRef,
        isUnmountedRef,
        userCancelledRef,
        pendingScrollToBottomRef,
        loadConversationRef,
        loadConversationsRef,
        attachRunRef,
        conversationMutations: createConversationMutationTracker(),
        getAskCache: () => null,
        replaceAskUrl: noop,
        folderDev: (d) => d,
        normalizeDeviceId: (d) => d || "auto",
        beginRestore: () => 1,
        endRestore: noop,
        scrollConversationToBottom: noop,
        setConversations: noop,
        setTurns: noop,
        setVisibleTailCount: noop,
        setHasMoreTurns: noop,
        setTotalTurns: noop,
        setLoadingMoreTurns: noop,
        setActiveConversationId: noop,
        setStreaming: noop,
        setExecutionMode: noop,
        setSelectedModel: noop,
        setIsCustomModel: noop,
        setSelectedEffort: noop,
        setPermissionMode: (val) => {
          if (typeof val === "string") restoredModes.push(val);
        },
        setWorktreeMode: noop,
        setCodeDevice: noop,
        setCompactMode: noop,
        setAiContext: noop,
        setAiCompactSavedText: noop,
        setSelectedProjectTitle: noop,
        setSelectedDevice: noop,
        setCwd: noop,
        setShowCwd: noop,
        setProjects: noop,
        setSelectedProjectId: noop,
        setSessions: noop,
        setSelectedSessionId: noop,
        setLoadingSessions: noop,
      });

      useEffect(() => {
        restoreFnHolder.current = loader.restoreCascade;
      }, [loader.restoreCascade]);
      return null;
    }

    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(LoaderHarness));
      });
      await act(async () => {
        await restoreFnHolder.current?.(
          {
            id: "conv-perm-1",
            title: "权限测试",
            execution_mode: "claude",
            permission_mode: "auto_edits",
            turns: [],
            config: { execution_mode: "claude", permission_mode: "auto_edits" },
          } as never,
          [],
          1,
        );
      });
      expect(restoredModes).toContain("auto_edits");

      // 3) Shown in AskConfigSummaryBar only when permissionMode !== "full" and executionMode supports it
      const summaryBase: AskConfigSummaryBarProps = {
        t: zh as AskConfigSummaryBarProps["t"],
        isZh: true,
        executionMode: "claude",
        selectedDevice: "mac-1",
        currentDev: { id: "1", name: "Mac", device_id: "mac-1", online: true, last_heartbeat: null } as AskConfigSummaryBarProps["currentDev"],
        isCurrentDevOnline: true,
        selectedProjectId: "",
        selectedProjectTitle: "",
        projects: [],
        cwd: "",
        selectedModel: "claude-sonnet-4-6",
        selectedEffort: "",
        permissionMode: "supervised",
        selectedSessionId: "",
        sessions: [],
        sessionPicked: false,
        displayConvTitle: "",
        activeConversationId: null,
        getModeQuotaSummary: () => null,
        toggleConfigCollapsed: vi.fn(),
        setQuotaOpen: vi.fn(),
      };
      await act(async () => {
        root.render(React.createElement(AskConfigSummaryBar, summaryBase));
      });
      expect(host.textContent).toContain("每步都问");

      await act(async () => {
        root.render(React.createElement(AskConfigSummaryBar, { ...summaryBase, permissionMode: "full" }));
      });
      expect(host.textContent).not.toContain("每步都问");
      expect(host.textContent).not.toContain("完全信任");

      // 4) Exposed in AskEnvironmentToolbelt with data-testid="ask-permission-mode" and invokes setPermissionMode on change
      const setPermissionModeSpy = vi.fn();
      const persistSpy = vi.fn();
      const noop = () => {};
      const ref = <T,>(current: T) => ({ current });
      const toolbeltProps: AskEnvironmentToolbeltProps = {
        deviceState: {
          devices: [],
          selectedDevice: "auto",
          codeDevice: "",
          localDesktopDeviceId: null,
          isCurrentDevOnline: true,
          cwd: "",
          cwdRef: ref(""),
          showCwd: false,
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
          persistCurrentConfig: persistSpy,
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
          setPermissionMode: setPermissionModeSpy,
        },
        configLocked: false,
        configLockedRef: ref(false),
        isZh: true,
        t: zh as AskEnvironmentToolbeltProps["t"],
      };

      await act(async () => {
        root.render(React.createElement(AskEnvironmentToolbelt, toolbeltProps));
      });
      const permBox = host.querySelector('[data-testid="ask-permission-mode"]');
      expect(permBox).not.toBeNull();
      const permBtn = permBox!.querySelector("button");
      await act(async () => {
        permBtn!.click();
      });
      const supervisedOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((o) =>
        o.textContent?.includes("每步都问"),
      );
      expect(supervisedOpt).toBeDefined();
      await act(async () => {
        supervisedOpt!.click();
      });
      expect(setPermissionModeSpy).toHaveBeenCalledWith("supervised");
      expect(persistSpy).toHaveBeenCalledWith({ permission_mode: "supervised" });
    } finally {
      act(() => root.unmount());
    }
  });
});
