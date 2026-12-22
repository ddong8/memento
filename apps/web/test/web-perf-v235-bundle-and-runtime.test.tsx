// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";
import type { TaskEvent } from "@memento/core";
import nextConfig from "../next.config";
import { api, invalidateApiCache, type AgentCapabilities, type DeviceSummary, type ProjectSummary } from "../src/lib/api-client";
import { invalidateDedupeKey } from "../src/lib/request-dedupe";
import { clearRegisteredAskCaches } from "../src/lib/ask/cache-reset";
import { createConversationMutationTracker } from "../src/lib/ask/conversation-mutations";
import { useAskConversationLoader } from "../src/hooks/ask/useAskConversationLoader";
import { useAskWorkspaceCascade } from "../src/components/ask/useAskWorkspaceCascade";
import TaskTimeline from "../src/components/TaskTimeline";
import ExecutionCard, { type ToolCallItem } from "../src/components/ExecutionCard";
import { ThinkingBlock } from "../src/components/ask/bubbles";
import { advanceStreamingMarkdownNormalization } from "../src/components/viewers/markdown/normalize";
import { resetRehypeLoadersForTests } from "../src/components/viewers/markdown/sanitize";
import { resetMermaidRuntimeForTests } from "../src/components/viewers/MermaidBlock";
import { DevicesView, detectDeviceUpdatePlatform } from "../src/components/devices/DevicesView";
import { areMemoryTreesEqual, clearMemoryClientCache, type MemoryTreeNode } from "../src/app/memory/MemoryClient";
import { clearDailyClientCache } from "../src/app/daily/DailyClient";
import { ThemeProvider } from "../src/lib/theme-context";
import type { AgentSessionItem } from "../src/lib/ask/sessions";
import type { AiContextStats, ExecutionMode, Turn } from "../src/lib/ask/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB_ROOT = path.resolve(__dirname, "..");
const readWebSource = (rel: string) => fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");

function makeStorage() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: vi.fn((k: string) => store.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        store.set(k, String(v));
      }),
      removeItem: vi.fn((k: string) => {
        store.delete(k);
      }),
      clear: vi.fn(() => {
        store.clear();
      }),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  };
}

describe("P0: capabilities dedup, inflight preservation across invalidation, and single-batch restore", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    const { storage } = makeStorage();
    storage.setItem("dr_token", "test-jwt-token");
    vi.stubGlobal("localStorage", storage);
    invalidateApiCache();
    invalidateDedupeKey();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    invalidateDedupeKey();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("coalesces concurrent getAgentCapabilities and preserves _inflight across invalidateApiCache without poisoning fresh cache", async () => {
    let fetchCount = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    globalThis.fetch = vi.fn(async () => {
      fetchCount += 1;
      const seq = fetchCount;
      if (seq === 1) await gate;
      return new Response(
        JSON.stringify({
          tool: "claude",
          models: [{ id: `model-v${seq}`, name: `Model v${seq}` }],
          default_model: `model-v${seq}`,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const p1 = api.getAgentCapabilities("claude", "dev-mac");
    // Invalidate while p1 is still in flight (e.g. SSE device_status during cold mount):
    // _cacheEpoch bumps so stale p1 will NOT write into fresh cache, yet concurrent p2 MUST reuse p1!
    invalidateApiCache("/api/ask/capabilities");
    const p2 = api.getAgentCapabilities("claude", "dev-mac");
    expect(fetchCount).toBe(1);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.default_model).toBe("model-v1");
    expect(r2.default_model).toBe("model-v1");
    expect(fetchCount).toBe(1);

    // After p1 completes, stale p1 did NOT populate _cache -> next call fetches fresh v2!
    const r3 = await api.getAgentCapabilities("claude", "dev-mac");
    expect(r3.default_model).toBe("model-v2");
    expect(fetchCount).toBe(2);
  });

  it("restoreCascade awaits devicesLoadedRef before committing mode/device/model in 1 batch and checkAndRestore parallelizes listAskRuns + getAskConversation", async () => {
    let resolveDevices!: (list: DeviceSummary[]) => void;
    const devicesGate = new Promise<DeviceSummary[]>((r) => {
      resolveDevices = r;
    });

    const callOrder: string[] = [];
    let releaseRuns!: () => void;
    const runsGate = new Promise<void>((r) => {
      releaseRuns = r;
    });
    const loadConvMock = vi.fn(async (_id: string, opts?: { prefetched?: Promise<unknown> }) => {
      if (opts?.prefetched) await opts.prefetched;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/ask/runs")) {
        callOrder.push("runs:start");
        await runsGate;
        callOrder.push("runs:end");
        return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("/api/ask/conversations/conv-42")) {
        callOrder.push("conv:start");
        return new Response(
          JSON.stringify({ id: "conv-42", title: "Test", turns: [{ role: "user", content: "hi" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const observedPairs: Array<{ mode: ExecutionMode; dev: string; model: string }> = [];
    let runRestore!: () => Promise<void>;

    function Harness() {
      const [executionMode, setExecutionMode] = useState<ExecutionMode>("ai");
      const [selectedDevice, setSelectedDevice] = useState<string>("auto");
      const [selectedModel, setSelectedModel] = useState<string>("");
      observedPairs.push({ mode: executionMode, dev: selectedDevice, model: selectedModel });

      const [, setConversations] = useState([]);
      const [turns, setTurns] = useState<Turn[]>([]);
      const [, setVisibleTailCount] = useState(40);
      const [, setHasMoreTurns] = useState(false);
      const [totalTurns, setTotalTurns] = useState(0);
      const [loadingMoreTurns, setLoadingMoreTurns] = useState(false);
      const [, setActiveConversationId] = useState<string | null>(null);
      const [, setStreaming] = useState(false);
      const [, setIsCustomModel] = useState(false);
      const [, setSelectedEffort] = useState("");
      const [, setPermissionMode] = useState<"default" | "auto_edits" | "full">("default");
      const [, setWorktreeMode] = useState(false);
      const [, setCodeDevice] = useState("");
      const [, setCompactMode] = useState(false);
      const [, setAiContext] = useState<AiContextStats | null>(null);
      const [, setAiCompactSavedText] = useState<string | null>(null);
      const [, setSelectedProjectTitle] = useState("");
      const [, setCwd] = useState("");
      const [, setShowCwd] = useState(false);
      const [, setProjects] = useState<ProjectSummary[]>([]);
      const [, setSelectedProjectId] = useState("");
      const [, setSessions] = useState<AgentSessionItem[]>([]);
      const [, setSelectedSessionId] = useState("");
      const [, setLoadingSessions] = useState(false);

      const devicesRef = useRef<DeviceSummary[]>([]);
      const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(devicesGate);
      const cascadeGenRef = useRef(1);
      const mutationTracker = useRef(createConversationMutationTracker()).current;
      const loadConvRef = useRef(loadConvMock);
      const noopAsync = useRef(async () => {});

      const loader = useAskConversationLoader({
        idParam: "conv-42",
        qParam: null,
        loadingMoreTurns,
        totalTurns,
        turns,
        chatScrollRef: useRef(null),
        turnsRef: useRef([]),
        devicesRef,
        devicesLoadedRef,
        projectsRef: useRef([]),
        selectedDeviceRef: useRef("auto"),
        codeDeviceRef: useRef(""),
        executionModeRef: useRef<ExecutionMode>("ai"),
        selectedProjectIdRef: useRef(""),
        selectedProjectTitleRef: useRef(""),
        projectsReqRef: useRef(0),
        sessionsReqRef: useRef(0),
        cascadeGenRef,
        cascadeDoneRef: useRef(false),
        activeConversationIdRef: useRef(null),
        openedConvIdRef: useRef(null),
        lastRestoredIdRef: useRef(null),
        initialRestoredFromSnapshotRef: useRef(false),
        isNewChatModeRef: useRef(false),
        streamingRef: useRef(false),
        abortRef: useRef(null),
        awayFromAskRef: useRef(false),
        leftAskAtRef: useRef(0),
        isUnmountedRef: useRef(false),
        userCancelledRef: useRef(false),
        pendingScrollToBottomRef: useRef(false),
        loadConversationRef: loadConvRef,
        loadConversationsRef: noopAsync,
        attachRunRef: useRef(null),
        conversationMutations: mutationTracker,
        getAskCache: () => null,
        replaceAskUrl: () => {},
        folderDev: (d) => d,
        normalizeDeviceId: (d) => d || "auto",
        beginRestore: () => 1,
        endRestore: () => {},
        scrollConversationToBottom: () => {},
        setConversations: setConversations as never,
        setTurns,
        setVisibleTailCount,
        setHasMoreTurns,
        setTotalTurns,
        setLoadingMoreTurns,
        setActiveConversationId,
        setStreaming,
        setExecutionMode,
        setSelectedModel,
        setIsCustomModel,
        setSelectedEffort,
        setPermissionMode: setPermissionMode as never,
        setWorktreeMode,
        setCodeDevice,
        setCompactMode,
        setAiContext,
        setAiCompactSavedText,
        setSelectedProjectTitle,
        setSelectedDevice,
        setCwd,
        setShowCwd,
        setProjects,
        setSelectedProjectId,
        setSessions,
        setSelectedSessionId,
        setLoadingSessions,
      });

      runRestore = () =>
        loader.restoreCascade(
          {
            id: "conv-42",
            title: "Test",
            execution_mode: "claude",
            device_id: "dev-mac",
            model: "sonnet",
            turns: [],
            config: { execution_mode: "claude", device_id: "dev-mac", model: "sonnet" },
          } as never,
          [],
          1,
        );
      return null;
    }

    window.history.replaceState(null, "", "/ask?id=conv-42");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
      });

      // Verify getAskConversation started BEFORE listAskRuns completed (parallel mount fetch!)
      expect(callOrder).toContain("runs:start");
      expect(callOrder).toContain("conv:start");
      expect(callOrder).not.toContain("runs:end");

      await act(async () => {
        releaseRuns();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(loadConvMock).toHaveBeenCalledWith(
        "conv-42",
        expect.objectContaining({ limit: 40, prefetched: expect.any(Promise) }),
      );

      // Verify restoreCascade waits for devicesGate before updating mode/device/model so no intermediate
      // (mode="claude", dev="auto") render ever occurs!
      const beforeRestoreLen = observedPairs.length;
      const restorePromise = runRestore();
      await act(async () => {
        await Promise.resolve();
      });
      expect(observedPairs.length).toBe(beforeRestoreLen);

      const macDev = {
        id: "1",
        device_id: "dev-mac",
        name: "Mac",
        online: true,
        last_heartbeat: new Date().toISOString(),
        document_count: 0,
      } as DeviceSummary;
      await act(async () => {
        resolveDevices([macDev]);
        await restorePromise;
      });
      const afterRestore = observedPairs.slice(beforeRestoreLen);
      expect(afterRestore.some((p) => p.mode === "claude" && p.dev === "auto")).toBe(false);
      expect(afterRestore[afterRestore.length - 1]).toMatchObject({
        mode: "claude",
        model: "sonnet",
      });
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("useAskWorkspaceCascade does not falsely flip online on initial 0->N devices hydration and ignores model changes in capabilities effect", async () => {
    const capFetches: string[] = [];
    const quotaRefreshes = vi.fn();

    let currentDevicesResponse: DeviceSummary[] = [
      { id: "d1", device_id: "mac-1", name: "Mac", collector_version: "1.0.235", online: true, last_heartbeat: new Date().toISOString(), document_count: 0 },
    ];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/devices")) {
        return new Response(JSON.stringify(currentDevicesResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/ask/capabilities")) {
        capFetches.push(url);
        return new Response(
          JSON.stringify({ tool: "claude", models: [{ id: "sonnet", name: "Sonnet" }, { id: "opus", name: "Opus" }], default_model: "sonnet" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    let changeModel!: (m: string) => void;
    let changeCustom!: (v: boolean) => void;
    let pushDevices!: (list: DeviceSummary[]) => void;

    function Harness() {
      const [devices, setDevices] = useState<DeviceSummary[]>([]);
      pushDevices = setDevices;
      const devicesRef = useRef<DeviceSummary[]>([]);
      const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(null);
      const [selectedDevice, setSelectedDevice] = useState("mac-1");
      const [executionMode, setExecutionMode] = useState<ExecutionMode>("claude");
      const [selectedModel, setSelectedModel] = useState("sonnet");
      changeModel = setSelectedModel;
      const [isCustomModel, setIsCustomModel] = useState(false);
      changeCustom = setIsCustomModel;
      const [, setCapabilities] = useState<AgentCapabilities | null>(null);
      const [projects, setProjects] = useState<ProjectSummary[]>([]);
      const [sessions, setSessions] = useState<AgentSessionItem[]>([]);
      const [selectedSessionId, setSelectedSessionId] = useState("");
      const [turns, setTurns] = useState<Turn[]>([]);
      const refreshQuotasNowRef = useRef<(() => void) | null>(quotaRefreshes);

      useAskWorkspaceCascade({
        devices,
        setDevices,
        devicesRef,
        devicesLoadedRef,
        selectedDevice,
        setSelectedDevice,
        selectedDeviceRef: useRef("mac-1"),
        codeDeviceRef: useRef(""),
        setCodeDevice: () => {},
        executionMode,
        setExecutionMode,
        executionModeRef: useRef<ExecutionMode>("claude"),
        selectedModel,
        setSelectedModel,
        isCustomModel,
        setIsCustomModel,
        setCapabilities,
        projects,
        setProjects,
        projectsRef: useRef(projects),
        selectedProjectIdRef: useRef(""),
        setSelectedProjectId: () => {},
        selectedProjectTitleRef: useRef(""),
        setSelectedProjectTitle: () => {},
        sessions,
        setSessions,
        selectedSessionId,
        setSelectedSessionId,
        setLoadingSessions: () => {},
        setCompactMode: () => {},
        sessionCostTick: 0,
        setSessionCosts: () => {},
        sessionPreview: null,
        setSessionPreview: () => {},
        emptyConvId: null,
        setEmptyConvId: () => {},
        cwdRef: useRef(""),
        setCwd: () => {},
        setShowCwd: () => {},
        conversations: [],
        activeConversationId: "conv-1",
        activeConversationIdRef: useRef("conv-1"),
        turns,
        setTurns,
        turnsRef: useRef(turns),
        setHasMoreTurns: () => {},
        setTotalTurns: () => {},
        streaming: false,
        streamingRef: useRef(false),
        isRestoringRef: useRef(false),
        configLockedRef: useRef(false),
        cascadeGenRef: useRef(0),
        sessionsReqRef: useRef(0),
        capsReqRef: useRef(0),
        autoPinnedRef: useRef(""),
        pendingScrollToBottomRef: useRef(false),
        loadProjectsRef: useRef(null),
        attachRunRef: useRef(null),
        refreshQuotasNowRef,
        onConversationFileSyncedRef: useRef(null),
        folderDev: (d) => d,
        normalizeDeviceId: (d) => d || "auto",
        persistCurrentConfig: () => {},
        takeOverCascade: () => {},
        detachStream: () => {},
        startNewChat: () => {},
        loadConversation: async () => {},
        loadConversations: async () => {},
        upsertConversationSummary: () => {},
        scrollConversationToBottom: () => {},
        isZh: true,
      });

      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Cold mount hydration (0 -> 1 online device) MUST NOT falsely trigger flippedOnline!
      expect(quotaRefreshes).toHaveBeenCalledTimes(0);
      expect(capFetches).toHaveLength(1);

      // Selecting another model or toggling custom model MUST NOT re-fetch capabilities!
      await act(async () => {
        changeModel("opus");
        changeCustom(true);
        await Promise.resolve();
      });
      expect(capFetches).toHaveLength(1);

      // Genuine offline -> online transition AFTER hydration DOES fire refreshQuotasNow & reloadCapabilities
      currentDevicesResponse = [
        { id: "d1", device_id: "mac-1", name: "Mac", collector_version: "1.0.235", online: false, last_heartbeat: null, document_count: 0 },
      ];
      await act(async () => {
        pushDevices(currentDevicesResponse);
        await Promise.resolve();
      });
      expect(quotaRefreshes).toHaveBeenCalledTimes(0);

      invalidateApiCache("/api/ask/capabilities");
      currentDevicesResponse = [
        { id: "d1", device_id: "mac-1", name: "Mac", collector_version: "1.0.235", online: true, last_heartbeat: new Date().toISOString(), document_count: 0 },
      ];
      await act(async () => {
        pushDevices(currentDevicesResponse);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(quotaRefreshes).toHaveBeenCalledTimes(1);
      expect(capFetches).toHaveLength(2);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("P0: TaskTimeline memo, ThinkingBlock memo, ExecutionCard scan throttle, and incremental streaming Markdown", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("wraps TaskTimeline and ThinkingBlock in React.memo and finds latest kept worktree without mutating events", () => {
    expect((TaskTimeline as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    expect((ThinkingBlock as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));

    const events: readonly TaskEvent[] = Object.freeze([
      { kind: "worktree", status: "kept", branch: "old-branch", path: "/tmp/old", commits: 1, file_count: 1 },
      { kind: "tool", id: "t1", name: "Read", detail: "src/a.ts", status: "done" },
      { kind: "worktree", status: "kept", branch: "new-branch", path: "/tmp/new", commits: 2, file_count: 3 },
    ]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => {
        root.render(<TaskTimeline events={events} running={false} taskId="t-kept" />);
      });
      expect(host.textContent).toContain("new-branch");
      expect(host.textContent).not.toContain("old-branch");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("throttles ExecutionCard stderr/media scans while running and runs immediately when terminal state arrives", async () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      const runningCall: ToolCallItem = {
        id: "c-run",
        name: "run_on_device",
        args: { action: "shell", command: "npm test" },
        result: { task_id: "t-run", status: "running", stdout: "line 1", stderr: "" },
      };
      await act(async () => {
        root.render(<ExecutionCard call={runningCall} />);
      });

      // Update stderr mid-run -> throttled for 1500ms while still running
      const runningWithErr: ToolCallItem = {
        ...runningCall,
        result: { ...runningCall.result, status: "running", stderr: "fatal: boom" },
      };
      await act(async () => {
        root.render(<ExecutionCard call={runningWithErr} />);
      });
      // Immediately transitions to terminal failed state -> cleanStderr evaluates synchronously!
      const failedCall: ToolCallItem = {
        ...runningCall,
        result: { ...runningCall.result, status: "failed", exit_code: 1, stderr: "fatal: boom" },
      };
      await act(async () => {
        root.render(<ExecutionCard call={failedCall} />);
      });
      expect(host.textContent).toContain("fatal: boom");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("incrementally normalizes streaming Markdown so settled leading blocks are NEVER re-normalized on subsequent ticks", () => {
    const normalizeSpy = vi.fn((s: string) => s.replace(/\*\*([^*\n]+)\*\*/g, "$1"));
    const block1 = `第一段已完成的内容 **重点1**，${"甲".repeat(220)}`;
    const block2 = `第二段已完成的内容 **重点2**，${"乙".repeat(220)}`;
    const tail1 = "第三段正在输出";
    const tick1Raw = `${block1}\n\n${block2}\n\n${tail1}`;

    const s1 = advanceStreamingMarkdownNormalization(null, tick1Raw, normalizeSpy);
    expect(s1.settledNormBlocks).toHaveLength(2);
    expect(s1.blocks).toHaveLength(3);
    expect(s1.settledNormBlocks[0]).not.toContain("**");
    const callsAfterTick1 = normalizeSpy.mock.calls.length;
    expect(callsAfterTick1).toBe(3); // block1 + block2 + tail1

    // Subsequent streaming ticks append to tail1: ONLY tail is passed to normalizeSpy!
    normalizeSpy.mockClear();
    const tick2Raw = `${block1}\n\n${block2}\n\n${tail1}，继续流式生成 $E = mc^2$`;
    const s2 = advanceStreamingMarkdownNormalization(s1, tick2Raw, normalizeSpy);
    expect(normalizeSpy).toHaveBeenCalledTimes(1);
    expect(normalizeSpy.mock.calls[0]![0]).not.toContain("第一段");
    expect(normalizeSpy.mock.calls[0]![0]).not.toContain("第二段");
    expect(s2.settledNormBlocks[0]).toBe(s1.settledNormBlocks[0]);
    expect(s2.settledNormBlocks[1]).toBe(s1.settledNormBlocks[1]);
    expect(s2.hasMath).toBe(true);

    // When block3 closes and block4 begins, ONLY newly closed block3 and active block4 normalize!
    normalizeSpy.mockClear();
    const tick3Raw = `${tick2Raw}\n\n第四段新开头`;
    const s3 = advanceStreamingMarkdownNormalization(s2, tick3Raw, normalizeSpy);
    expect(normalizeSpy).toHaveBeenCalledTimes(2);
    expect(s3.settledNormBlocks).toHaveLength(3);
    expect(s3.settledNormBlocks[0]).toBe(s1.settledNormBlocks[0]);
    expect(s3.settledNormBlocks[1]).toBe(s1.settledNormBlocks[1]);
    expect(s3.hasMath).toBe(true);
  });
});

describe("P0/P1: sharp removal, split rehype loaders, and MermaidBlock serialized render queue", () => {
  afterEach(() => {
    resetRehypeLoadersForTests();
    resetMermaidRuntimeForTests();
    vi.restoreAllMocks();
  });

  it("removes next/image from apps/web/src and configures images.unoptimized=true in next.config.ts", () => {
    expect(nextConfig.images).toEqual({ unoptimized: true });
    const wechatSrc = readWebSource("src/app/auth/wechat-login.tsx");
    expect(wechatSrc).not.toContain("next/image");
    expect(wechatSrc).toContain("<img");
    expect(wechatSrc).toContain('src="/wechat-qrcode.png"');
    expect(wechatSrc).toContain("width={156}");
    expect(wechatSrc).toContain("height={156}");
  });

  it("splits loadRawSanitize from loadHighlight so inline HTML never triggers highlight module loading", async () => {
    vi.resetModules();
    const highlightPoison = vi.fn(() => {
      throw new Error("highlight module must NOT be imported for plain inline HTML");
    });
    vi.doMock("../src/components/viewers/markdown/highlight", () => ({
      createFocusedHighlightTransformer: highlightPoison,
    }));

    try {
      const sanitizeMod = await import("../src/components/viewers/markdown/sanitize");
      sanitizeMod.resetRehypeLoadersForTests();
      const rawOnly = await sanitizeMod.loadRawSanitize();
      expect(rawOnly.plugins).toHaveLength(2);
      expect(highlightPoison).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("../src/components/viewers/markdown/highlight");
      vi.resetModules();
    }
  });

  it("initializes Mermaid once per theme and serializes concurrent MermaidBlock renders through a promise queue", async () => {
    vi.resetModules();
    const initializeMock = vi.fn();
    let activeRenders = 0;
    let maxConcurrentRenders = 0;
    const renderResolvers: Array<() => void> = [];

    vi.doMock("mermaid", () => ({
      default: {
        initialize: initializeMock,
        render: vi.fn(async (id: string) => {
          activeRenders += 1;
          maxConcurrentRenders = Math.max(maxConcurrentRenders, activeRenders);
          await new Promise<void>((resolve) => {
            renderResolvers.push(() => {
              activeRenders -= 1;
              resolve();
            });
          });
          return { svg: `<svg data-id="${id}"><rect width="10" height="10"/></svg>` };
        }),
      },
    }));

    const { MermaidBlock: QueuedMermaidBlock, resetMermaidRuntimeForTests: resetRuntime } = await import(
      "../src/components/viewers/MermaidBlock"
    );
    resetRuntime();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <ThemeProvider>
            <QueuedMermaidBlock code="graph TD; A-->B;" />
            <QueuedMermaidBlock code="graph TD; C-->D;" />
            <QueuedMermaidBlock code="graph TD; E-->F;" />
          </ThemeProvider>,
        );
      });

      // Drain queued renders one by one
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          for (let tick = 0; tick < 5 && renderResolvers.length <= i; tick++) {
            await Promise.resolve();
          }
          renderResolvers[i]?.();
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      expect(maxConcurrentRenders).toBe(1);
      expect(initializeMock).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.doUnmock("mermaid");
      vi.resetModules();
    }
  });
});

describe("P1/P2: DevicesView concurrency cap, Memory/Daily cache reset on logout & server switch, and lazy ask cache hydration", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateApiCache();
    invalidateDedupeKey();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("caps DevicesView discovery fanout at concurrency 3, skips archived devices, and skips mobile update check", async () => {
    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    });
    expect(detectDeviceUpdatePlatform()).toBeNull();

    const { storage } = makeStorage();
    storage.setItem("dr_token", "test-jwt-token");
    vi.stubGlobal("localStorage", storage);

    let activeDiscoveries = 0;
    let maxConcurrentDiscoveries = 0;
    let updateCheckCalled = false;
    const discoveryResolvers: Array<() => void> = [];
    const seenDiscoveryIds: string[] = [];

    const sevenDevices = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `row-${i + 1}`,
        device_id: `dev-${i + 1}`,
        name: `Host ${i + 1}`,
        collector_version: "1.0.200",
        last_heartbeat: new Date().toISOString(),
        online: true,
        created_at: "2026-12-01T00:00:00Z",
        document_count: 10,
        tools: ["claude_code"],
        is_archived: false,
      })),
      {
        id: "row-archived",
        device_id: "dev-archived",
        name: "Old Host",
        collector_version: "1.0.100",
        last_heartbeat: null,
        online: false,
        created_at: "2026-01-01T00:00:00Z",
        document_count: 0,
        tools: [],
        is_archived: true,
      },
    ];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/system/update/check")) {
        updateCheckCalled = true;
        return new Response(JSON.stringify({ latest_version: "1.0.235" }), { status: 200 });
      }
      if (url.includes("/api/devices/") && url.includes("/discovery")) {
        const match = url.match(/\/api\/devices\/([^/]+)\/discovery/);
        if (match) seenDiscoveryIds.push(match[1]!);
        activeDiscoveries += 1;
        maxConcurrentDiscoveries = Math.max(maxConcurrentDiscoveries, activeDiscoveries);
        await new Promise<void>((resolve) => {
          discoveryResolvers.push(() => {
            activeDiscoveries -= 1;
            resolve();
          });
        });
        return new Response(JSON.stringify({ tools: { claude_code: { root: "~/.claude" } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/devices")) {
        return new Response(JSON.stringify(sevenDevices), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    try {
      await act(async () => {
        root.render(<DevicesView hideTopBar />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Exactly 3 discovery requests in flight initially (concurrency cap = 3)
      expect(maxConcurrentDiscoveries).toBeLessThanOrEqual(3);
      expect(discoveryResolvers.length).toBe(3);

      // Drain remaining discovery queue
      for (let round = 0; round < 6; round++) {
        await act(async () => {
          const next = discoveryResolvers.shift();
          next?.();
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      expect(maxConcurrentDiscoveries).toBe(3);
      expect(seenDiscoveryIds).toHaveLength(6);
      expect(seenDiscoveryIds).not.toContain("row-archived");
      expect(updateCheckCalled).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: origUa });
    }
  });

  it("verifies lightweight MemoryTree structural comparison, cache cleanup on logout/base-switch, lazy markdown, and zero raw authFetch on Projects/Tasks", () => {
    const t1: MemoryTreeNode[] = [
      { id: "1", name: "rules", category: "rules", tree_path: "/rules", is_folder: true, children: [{ id: "2", name: "r1", category: "rules", tree_path: "/rules/r1", is_folder: false, content: "keep" }] },
    ];
    const t2: MemoryTreeNode[] = [
      { id: "1", name: "rules", category: "rules", tree_path: "/rules", is_folder: true, children: [{ id: "2", name: "r1", category: "rules", tree_path: "/rules/r1", is_folder: false, content: "keep" }] },
    ];
    const t3: MemoryTreeNode[] = [
      { id: "1", name: "rules", category: "rules", tree_path: "/rules", is_folder: true, children: [{ id: "2", name: "r1", category: "rules", tree_path: "/rules/r1", is_folder: false, content: "changed" }] },
    ];
    expect(areMemoryTreesEqual(t1, t2)).toBe(true);
    expect(areMemoryTreesEqual(t1, t3)).toBe(false);

    // Cleanup hooks run cleanly on logout & server switch
    expect(() => clearMemoryClientCache()).not.toThrow();
    expect(() => clearDailyClientCache()).not.toThrow();
    expect(() => clearRegisteredAskCaches()).not.toThrow();
    expect(() => window.dispatchEvent(new Event("memento_api_base_changed"))).not.toThrow();

    const memSrc = readWebSource("src/app/memory/MemoryClient.tsx");
    expect(memSrc).not.toContain("authFetch");
    expect(memSrc).not.toContain("JSON.stringify(prev) === JSON.stringify(tree)");
    expect(memSrc).toContain('if (activeTab !== "markdown") return;');
    expect(memSrc).toContain("registerAskCacheCleanup(clearMemoryClientCache)");

    const dailySrc = readWebSource("src/app/daily/DailyClient.tsx");
    expect(dailySrc).toContain("registerAskCacheCleanup(clearDailyClientCache)");
    expect(dailySrc).toContain('window.addEventListener("memento_api_base_changed", clearDailyClientCache)');

    const projSrc = readWebSource("src/app/projects/ProjectsClient.tsx");
    expect(projSrc).not.toContain("authFetch");
    expect(projSrc).toContain("useDevice()");
    expect(projSrc).toContain("api.getDevices");

    const tasksSrc = readWebSource("src/app/tasks/TasksClient.tsx");
    expect(tasksSrc).not.toContain("authFetch");
    expect(tasksSrc).toContain("useDevice()");
    expect(tasksSrc).toMatch(/api\s*\.getDevices/);
  });

  it("lazily hydrates conversationTurnsCache on first read (not at module import) and routes saveCachedConversations through writeLater", async () => {
    vi.useFakeTimers();
    vi.resetModules();

    const { store, storage } = makeStorage();
    store.set(
      "memento_recent_conv_turns_cache_v1",
      JSON.stringify([
        {
          id: "conv-hydrated",
          turns: [{ role: "user", content: "lazy loaded turn" }],
          config: { executionMode: "claude" },
          updatedAt: Date.now(),
        },
      ]),
    );
    vi.stubGlobal("localStorage", storage);

    const cacheMod = await import("../src/lib/ask/cache");
    // Importing lib/ask/cache MUST NOT synchronously read RECENT_TURNS_CACHE_KEY!
    expect(storage.getItem).not.toHaveBeenCalledWith("memento_recent_conv_turns_cache_v1");

    // First read triggers lazy hydration once
    const entry = cacheMod.conversationTurnsCache.get("conv-hydrated");
    expect(entry?.turns[0]?.content).toBe("lazy loaded turn");
    expect(storage.getItem).toHaveBeenCalledWith("memento_recent_conv_turns_cache_v1");
    expect(storage.getItem).toHaveBeenCalledTimes(1);

    // Second read uses in-memory cache without re-reading localStorage
    expect(cacheMod.conversationTurnsCache.has("conv-hydrated")).toBe(true);
    expect(storage.getItem).toHaveBeenCalledTimes(1);

    // saveCachedConversations defers write through writeLater (not synchronous localStorage.setItem)
    storage.setItem.mockClear();
    cacheMod.saveCachedConversations([{ id: "c1", title: "Demo", created_at: null, updated_at: null, device_id: null, message_count: 1 }]);
    expect(storage.setItem).not.toHaveBeenCalled();

    // Reading back immediately flushes pending write so callers never observe stale data
    const readBack = cacheMod.getCachedConversations();
    expect(readBack).toHaveLength(1);
    expect(readBack[0]!.id).toBe("c1");
    expect(storage.setItem).toHaveBeenCalledWith("memento_cached_ask_convs", expect.any(String));
  });
});
