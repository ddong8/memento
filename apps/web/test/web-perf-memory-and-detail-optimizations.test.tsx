// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import hljs from "highlight.js/lib/core";
import "../src/lib/i18n/zh-CN";
import zhCN from "@/lib/i18n/zh-CN";
import type { ConversationMessage, DeviceSummary, ProjectSummary, AgentCapabilities } from "@/lib/api-client";
import type { AgentSessionItem } from "@/lib/ask/sessions";
import type { ExecutionMode, Turn } from "@/lib/ask/turns";
import { SharedHeaderBar } from "@/components/share/SharedHeaderBar";
import { SharedConversationView } from "@/components/share/SharedConversationView";
import { SharedDailyView, SharedMemoryView } from "@/components/share/SharedDailyMemoryView";
import { SharedTimelineView } from "@/components/share/SharedTimelineView";
import { SharedImageLightbox } from "@/components/share/SharedMediaWidgets";
import { SharedPageClient } from "@/components/share/SharedPageClient";
import { AskComposerDock } from "@/components/ask/AskComposerDock";
import { AskMessageList } from "@/components/ask/AskMessageList";
import { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import { ThinkingBlock } from "@/components/ask/bubbles";
import { useAskWorkspaceCascade } from "@/components/ask/useAskWorkspaceCascade";
import ConfigViewer from "@/components/viewers/ConfigViewer";
import { inferDiffLanguage, renderHighlightedDiffLine } from "@/components/ask/git-diff/diff-highlight";
import { MobileConnectPanel } from "@/components/server/MobileConnectPanel";
import TodoPanel from "@/components/todos/TodoPanel";
import { AgentLoginModal } from "@/components/devices/AgentLogin";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB_ROOT = path.resolve(__dirname, "..");
const readWebSrc = (rel: string) => fs.readFileSync(path.join(WEB_ROOT, "src", rel), "utf8");

function makeStorage() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  };
}

describe("Item 1: Public share page parallel fetch, zero-rerender scroll progress & memoized views", () => {
  const origFetch = globalThis.fetch;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    const { storage } = makeStorage();
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("wraps all 4 shared view components and SharedHeaderBar in React.memo", () => {
    const memoSymbol = Symbol.for("react.memo");
    expect((SharedConversationView as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((SharedDailyView as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((SharedMemoryView as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((SharedTimelineView as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    expect((SharedHeaderBar as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
  });

  it("parallelizes meta & /data fetches, updates reading progress bar imperatively with 0 scroll re-renders, and aborts /data on 404", async () => {
    const callOrder: string[] = [];
    let releaseMeta!: () => void;
    const metaGate = new Promise<void>((r) => {
      releaseMeta = r;
    });
    const dataSignals: AbortSignal[] = [];

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/share/public/tok-par/data")) {
        callOrder.push("data:start");
        if (init?.signal) dataSignals.push(init.signal);
        return new Response(
          JSON.stringify({
            kind: "conversation",
            data: {
              total_conversations: 1,
              conversations: [
                {
                  id: "c1",
                  title: "并行加载验证",
                  type: "ask",
                  created_at: "2026-12-23T08:00:00Z",
                  turns: [
                    { role: "user", content: "测试问题" },
                    { role: "assistant", content: "测试回复正文" },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/share/public/tok-par")) {
        callOrder.push("meta:start");
        await metaGate;
        callOrder.push("meta:end");
        return new Response(
          JSON.stringify({
            kind: "conversation",
            target_id: "c1",
            title: "并行加载验证",
            owner_name: "测试者",
            expires_at: null,
            created_at: "2026-12-23T08:00:00Z",
            view_count: 1,
            directed: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/share/public/tok-404/data")) {
        if (init?.signal) dataSignals.push(init.signal);
        return new Promise<Response>(() => {});
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SharedPageClient token="tok-par" />);
        await Promise.resolve();
      });

      // /data fetch started BEFORE meta resolved (true parallel Promise.all!)
      expect(callOrder).toEqual(["meta:start", "data:start"]);

      await act(async () => {
        releaseMeta();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(host.textContent).toContain("并行加载验证");

      // Scroll updates progress bar DOM transform directly without React state
      Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 2000 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
      Object.defineProperty(window, "scrollY", { configurable: true, value: 300 });
      await act(async () => {
        window.dispatchEvent(new Event("scroll"));
      });

      const bar = host.querySelector<HTMLDivElement>('[data-testid="share-read-progress-bar"]');
      expect(bar).not.toBeNull();
      expect(bar!.style.transform).toBe("scaleX(0.25)");
      expect(bar!.style.opacity).toBe("1");

      // Verify SharedPageClient has no readProgress React state
      const shareClientSrc = readWebSrc("components/share/SharedPageClient.tsx");
      expect(shareClientSrc).not.toContain("setReadProgress");

      // Verify 404 meta cleanly aborts /data request and renders unavailable state
      const before404Count = dataSignals.length;
      await act(async () => {
        root.render(<SharedPageClient token="tok-404" />);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(dataSignals.length).toBe(before404Count + 1);
      expect(dataSignals[dataSignals.length - 1]?.aborted).toBe(true);
      expect(host.textContent).toContain(zhCN.share.unavailableTitle);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("memoizes splitReplyWithFollowUps in SharedConversationView across unrelated local state updates", async () => {
    const followupsMod = await import("@/lib/ask/followups");
    const splitSpy = vi.spyOn(followupsMod, "splitReplyWithFollowUps");

    const data = {
      total_conversations: 1,
      conversations: [
        {
          id: "c-split",
          title: "追问缓存测试",
          type: "ask" as const,
          created_at: "2026-12-23T08:00:00Z",
          turns: [
            { role: "user", content: "第一问" },
            { role: "assistant", content: "前段答复\n\n[输入] 中途补充要求\n\n后段答复" },
            { role: "user", content: "第二问" },
            { role: "assistant", content: "第二轮答复" },
          ],
        },
      ],
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<SharedConversationView data={data} onOpenImage={vi.fn()} />);
      });
      expect(splitSpy).toHaveBeenCalledTimes(1);

      // Toggle the inline outline open & closed -> re-renders ConversationEditorialBlock with ZERO extra splits!
      const outlineBtn = Array.from(host.querySelectorAll("button")).find((b) => b.hasAttribute("aria-expanded"));
      expect(outlineBtn).toBeDefined();
      await act(async () => {
        outlineBtn!.click();
      });
      await act(async () => {
        outlineBtn!.click();
      });
      expect(splitSpy).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Item 2: AskMessageList two-phase RO, Ask hidden heartbeat/thinking pause & memoized toolbarLeftSlot", () => {
  type RoEntry = {
    target: Element;
    contentRect: { height: number };
    borderBoxSize?: Array<{ blockSize: number }>;
  };
  type RoCallback = (entries: RoEntry[]) => void;

  const origRO = globalThis.ResizeObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.ResizeObserver = origRO;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    globalThis.fetch = origFetch;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("AskMessageList skips sync getBoundingClientRect in observeSlot, runs strict Phase1-reads -> Phase2-writes, and keeps container RO across turn additions", async () => {
    const roInstances: Array<{ cb: RoCallback; targets: Set<Element>; disconnected: boolean }> = [];
    class SpyResizeObserver {
      cb: RoCallback;
      targets = new Set<Element>();
      disconnected = false;
      constructor(cb: RoCallback) {
        this.cb = cb;
        roInstances.push(this);
      }
      observe(el: Element) {
        this.targets.add(el);
      }
      unobserve(el: Element) {
        this.targets.delete(el);
      }
      disconnect() {
        this.disconnected = true;
        this.targets.clear();
      }
    }
    globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    const streamingStore = new ActiveStreamingTurnStore();
    const initialTurns: Turn[] = Array.from({ length: 6 }, (_, i) => ({
      id: `t-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `消息 ${i}`,
    }));

    let addTurn!: () => void;
    let scrollElRef: HTMLDivElement | null = null;

    function Harness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const bottomRef = useRef<HTMLDivElement | null>(null);
      const userScrolledAwayRef = useRef(true);
      const isUserInteractingRef = useRef(false);
      const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
      const [turns, setTurns] = useState<Turn[]>(initialTurns);
      const [visibleTailCount, setVisibleTailCount] = useState(20);
      addTurn = () =>
        setTurns((prev) => [...prev, { id: `t-${prev.length}`, role: "assistant", content: `新消息 ${prev.length}` }]);

      useEffect(() => {
        scrollElRef = chatScrollRef.current;
      });

      return (
        <AskMessageList
          chatScrollRef={chatScrollRef}
          bottomRef={bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={isUserInteractingRef}
          pendingPrependAnchorRef={pendingPrependAnchorRef}
          streamingTurnStore={streamingStore}
          getAskCache={() => null}
          turns={turns}
          staticTurns={turns}
          previewTurns={[]}
          totalTurns={turns.length}
          hasMoreTurns={false}
          loadingMoreTurns={false}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          activeConversationId="conv-two-phase"
          streaming={false}
          isReconnecting={false}
          selectTurnsMode={false}
          selectedTurnIndices={[]}
          sentFollowUpTexts={[]}
          handoffOrigin={null}
          initialConvId="conv-two-phase"
          onTouchStart={() => {}}
          onTouchEnd={() => {}}
          onTouchCancel={() => {}}
          onWheel={() => {}}
          onOpenFromHistory={() => {}}
          onLoadAllHistoryTurns={() => {}}
          onToggleSelectTurn={() => {}}
          onSourcesClick={() => {}}
          onSmartCompactAndRetry={() => {}}
          onRetryLastTurn={() => {}}
          onShareAssistantTurn={() => {}}
          isZh={true}
          t={zhCN}
        />
      );
    }

    const slotRectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<Harness />);
      });

      // Slot elements must NOT trigger sync getBoundingClientRect inside observeSlot
      const slotCallsOnMount = slotRectSpy.mock.instances.filter(
        (el) => el instanceof HTMLElement && el.hasAttribute("data-virtual-mounted"),
      );
      expect(slotCallsOnMount).toHaveLength(0);

      // Adding a new turn must NOT disconnect/recreate the container ResizeObserver
      const observerCountBefore = roInstances.length;
      const containerRo = roInstances.find((inst) => scrollElRef && inst.targets.has(scrollElRef));
      expect(containerRo).toBeDefined();

      await act(async () => {
        addTurn();
      });
      expect(roInstances.length).toBe(observerCountBefore);
      expect(containerRo!.disconnected).toBe(false);

      // Verify strict Phase 1 (all reads) -> Phase 2 (all writes, single scrollTop update)
      const sharedRowRo = roInstances.find((inst) => inst !== containerRo);
      expect(sharedRowRo).toBeDefined();

      const slot0 = host.querySelector<HTMLDivElement>('[data-turn-index="0"]')!;
      const slot1 = host.querySelector<HTMLDivElement>('[data-turn-index="1"]')!;
      const ops: string[] = [];

      const origScrollTopDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
      let currentScrollTop = 500;
      Object.defineProperty(scrollElRef!, "scrollTop", {
        configurable: true,
        get: () => currentScrollTop,
        set: (v: number) => {
          ops.push(`write:scrollTop=${v}`);
          currentScrollTop = v;
        },
      });
      scrollElRef!.getBoundingClientRect = () => {
        ops.push("read:scrollRect");
        return { top: 200, bottom: 800, left: 0, right: 800, width: 800, height: 600, x: 0, y: 200, toJSON: () => ({}) };
      };
      for (const [idx, slot] of [slot0, slot1].entries()) {
        slot.getBoundingClientRect = () => {
          ops.push(`read:slotRect:${idx}`);
          return { top: 50 + idx * 40, bottom: 150, left: 0, right: 800, width: 800, height: 100, x: 0, y: 50, toJSON: () => ({}) };
        };
        const rowChild = slot.firstElementChild as HTMLElement;
        const rawStyle = rowChild.style;
        Object.defineProperty(rowChild, "style", {
          configurable: true,
          value: new Proxy(rawStyle, {
            set(target, prop, value) {
              if (prop === "containIntrinsicBlockSize") {
                ops.push(`write:intrinsic:${idx}=${String(value)}`);
              }
              return Reflect.set(target, prop, value);
            },
          }),
        });
      }

      await act(async () => {
        sharedRowRo!.cb([
          { target: slot0, contentRect: { height: 220 }, borderBoxSize: [{ blockSize: 220 }] },
          { target: slot1, contentRect: { height: 260 }, borderBoxSize: [{ blockSize: 260 }] },
        ]);
      });

      const firstWriteIdx = ops.findIndex((o) => o.startsWith("write:"));
      const lastReadIdx = ops.reduce((acc, o, i) => (o.startsWith("read:") ? i : acc), -1);
      expect(firstWriteIdx).toBeGreaterThan(-1);
      expect(lastReadIdx).toBeLessThan(firstWriteIdx);
      expect(ops.filter((o) => o.startsWith("write:scrollTop="))).toHaveLength(1);
      expect(ops.filter((o) => o === "read:scrollRect")).toHaveLength(1);

      Object.defineProperty(scrollElRef!, "scrollTop", origScrollTopDesc);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("useAskWorkspaceCascade skips 30s re-renders while /ask is hidden or online status is unchanged, and flips once on expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T10:00:00.000Z"));
    const { storage } = makeStorage();
    storage.setItem("dr_token", "tok");
    vi.stubGlobal("localStorage", storage);

    const heartbeatDevice: DeviceSummary = {
      id: "d-hb",
      device_id: "mac-hb",
      name: "Mac HB",
      collector_version: "1.0.258",
      last_heartbeat: "2026-12-23T09:59:00.000Z", // 60s old -> online until 10:02:00
      document_count: 0,
    };
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify([heartbeatDevice]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;

    let renderCount = 0;
    let latestOnline = true;

    function Harness() {
      renderCount += 1;
      const [devices, setDevices] = useState<DeviceSummary[]>([heartbeatDevice]);
      const [selectedDevice, setSelectedDevice] = useState("mac-hb");
      const [executionMode, setExecutionMode] = useState<ExecutionMode>("ai");
      const [selectedModel, setSelectedModel] = useState("");
      const [isCustomModel, setIsCustomModel] = useState(false);
      const [, setCapabilities] = useState<AgentCapabilities | null>(null);
      const [projects, setProjects] = useState<ProjectSummary[]>([]);
      const [sessions, setSessions] = useState<AgentSessionItem[]>([]);
      const [selectedSessionId, setSelectedSessionId] = useState("");
      const [turns, setTurns] = useState<Turn[]>([]);

      const res = useAskWorkspaceCascade({
        devices,
        setDevices,
        devicesRef: useRef(devices),
        devicesLoadedRef: useRef(null),
        selectedDevice,
        setSelectedDevice,
        selectedDeviceRef: useRef("mac-hb"),
        codeDeviceRef: useRef(""),
        setCodeDevice: () => {},
        executionMode,
        setExecutionMode,
        executionModeRef: useRef<ExecutionMode>("ai"),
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
        activeConversationId: "c1",
        activeConversationIdRef: useRef("c1"),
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
        refreshQuotasNowRef: useRef(null),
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

      latestOnline = res.isCurrentDevOnline;
      return null;
    }

    window.history.replaceState(null, "", "/ask");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latestOnline).toBe(true);
      const settledRenders = renderCount;

      // Advance 60s (10:01:00 -> still < 180s old): 0 extra re-renders because online status didn't flip!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(renderCount).toBe(settledRenders);
      expect(latestOnline).toBe(true);

      // Navigate away from /ask (/memory) and advance past 180s expiry (to 10:03:00): 0 re-renders while hidden!
      window.history.replaceState(null, "", "/memory");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(renderCount).toBe(settledRenders);
      expect(latestOnline).toBe(true);

      // Return to /ask and wake: flips online -> offline ONCE!
      window.history.replaceState(null, "", "/ask");
      await act(async () => {
        window.dispatchEvent(new CustomEvent("memento_wake_stream"));
      });
      expect(latestOnline).toBe(false);
      expect(renderCount).toBe(settledRenders + 1);

      // Further 60s ticks while already offline cause 0 extra re-renders
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(renderCount).toBe(settledRenders + 1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("ThinkingDurationMeta pauses 250ms ticks when /ask is hidden and snaps elapsed seconds immediately on return", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T10:00:00.000Z"));
    window.history.replaceState(null, "", "/ask");

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <ThinkingBlock
            thinking="深度推演中"
            isLive={true}
            startedAt="2026-12-23T09:59:58.000Z"
          />,
        );
      });
      expect(host.textContent).toContain("2.0s");

      // Ticks normally while on /ask
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(host.textContent).toContain("3.0s");

      // Leave /ask -> interval stops and elapsed display freezes
      window.history.replaceState(null, "", "/memory");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(host.textContent).toContain("3.0s");

      // Return to /ask -> snaps immediately to 8.0s and resumes ticking
      window.history.replaceState(null, "", "/ask");
      await act(async () => {
        window.dispatchEvent(new CustomEvent("memento_wake_stream"));
      });
      expect(host.textContent).toContain("8.0s");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(host.textContent).toContain("9.0s");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("memoizes toolbarLeftSlot, wraps AskComposerDock in React.memo, and lazy-loads AskEnvironmentToolbelt in /ask", () => {
    expect((AskComposerDock as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    const askPageSrc = readWebSrc("app/ask/page.tsx");
    expect(askPageSrc).not.toMatch(/import\s*\{[^}]*AskEnvironmentToolbelt[^}]*\}\s*from/);
    expect(askPageSrc).toContain('import("@/components/ask/AskEnvironmentToolbelt")');
    expect(askPageSrc).toContain("const toolbarLeftSlot = useMemo(");
    expect(askPageSrc).toContain("toolbarLeftSlot={toolbarLeftSlot}");
  });
});

describe("Item 3: Unified highlight.js registry & /search server redirect", () => {
  it("keeps highlight.js imports exclusively in highlight.ts and highlights ConfigViewer & diff lines without mutating global hljs", () => {
    const diffSrc = readWebSrc("components/ask/git-diff/diff-highlight.tsx");
    const configSrc = readWebSrc("components/viewers/ConfigViewer.tsx");
    expect(diffSrc).not.toContain("highlight.js");
    expect(configSrc).not.toContain("highlight.js");
    expect(hljs.listLanguages()).toEqual([]);

    // ConfigViewer highlights JSON, TOML, and handles plaintext/unknown safely
    const jsonHtml = renderToString(<ConfigViewer content={'{"ok": true, "n": 42}'} language="json" />);
    expect(jsonHtml).toContain("hljs-attr");
    expect(jsonHtml).toContain("hljs-literal");

    const plainHtml = renderToString(<ConfigViewer content="plain text line" language="plaintext" />);
    expect(plainHtml).toContain("language-plaintext hljs");
    expect(plainHtml).toContain("plain text line");

    const unknownHtml = renderToString(<ConfigViewer content="raw bytes" language="nonexistent_lang" />);
    expect(unknownHtml).toContain("language-plaintext hljs");
    expect(unknownHtml).toContain("raw bytes");

    // Diff highlighter still infers language and renders data-diff-token spans
    expect(inferDiffLanguage("src/app.tsx")).toBe("typescript");
    expect(inferDiffLanguage("Dockerfile.prod")).toBe("dockerfile");
    expect(inferDiffLanguage("styles/theme.less")).toBe("css");
    const diffHtml = renderToString(
      <span>{renderHighlightedDiffLine("export const answer = 42;", "typescript")}</span>,
    );
    expect(diffHtml).toContain('data-diff-token="keyword"');
    expect(diffHtml).toContain('data-diff-token="number"');

    // Global hljs singleton remains completely untouched
    expect(hljs.listLanguages()).toEqual([]);
  });

  it("redirects /search to /ask on the server while preserving ?q=", async () => {
    vi.resetModules();
    const redirectMock = vi.fn((url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });
    vi.doMock("next/navigation", () => ({ redirect: redirectMock }));

    try {
      const { default: SearchPage } = await import("@/app/search/page");
      await expect(SearchPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_REDIRECT:/ask");
      await expect(
        SearchPage({ searchParams: Promise.resolve({ q: "  memory graph  " }) }),
      ).rejects.toThrow("NEXT_REDIRECT:/ask?q=memory%20graph");
      expect(redirectMock).toHaveBeenNthCalledWith(1, "/ask");
      expect(redirectMock).toHaveBeenNthCalledWith(2, "/ask?q=memory%20graph");
    } finally {
      vi.doUnmock("next/navigation");
      vi.resetModules();
    }
  });
});

describe("Item 4: OfficePreview abort/blob cleanup, ConversationViewer shared RO & interval visibility guards", () => {
  const origFetch = globalThis.fetch;
  const origRO = globalThis.ResizeObserver;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  const origVisDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const origHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");

  const setHidden = (hidden: boolean) => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: hidden ? "hidden" : "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    globalThis.ResizeObserver = origRO;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
    if (origVisDesc) Object.defineProperty(document, "visibilityState", origVisDesc);
    if (origHiddenDesc) Object.defineProperty(document, "hidden", origHiddenDesc);
    delete (window as unknown as Record<string, unknown>).mementoDesktop;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("OfficePreview aborts stale fetchBytes when switching files and revokes Blob URLs strictly in useEffect cleanup", async () => {
    vi.resetModules();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const created: string[] = [];
    const revoked: string[] = [];

    URL.createObjectURL = vi.fn(() => {
      const u = `blob:office-${created.length + 1}`;
      created.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });

    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        resolvers.push(resolve);
      });
    }) as typeof fetch;

    vi.doMock("@/lib/office-preview", () => ({
      colName: (i: number) => String.fromCharCode(65 + i),
      imageMime: (p: string) => (p.endsWith(".png") ? "image/png" : null),
      officeKind: (ext: string) => (ext === "docx" ? "docx" : null),
      unzipOffice: vi.fn(async () => ({ "word/media/img1.png": new Uint8Array([1, 2, 3]) })),
      parseDocx: vi.fn(() => ({ blocks: [{ kind: "image", part: "word/media/img1.png" }] })),
      parsePptx: vi.fn(),
      parseXlsx: vi.fn(),
    }));

    const { OfficePreview } = await import("@/components/viewers/OfficePreview");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<OfficePreview url="https://cdn.example.com/a.docx" ext="docx" />);
        await Promise.resolve();
      });
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);

      // Switch to file B while file A is still downloading -> file A's AbortSignal aborts!
      await act(async () => {
        root.render(<OfficePreview url="https://cdn.example.com/b.docx" ext="docx" />);
        await Promise.resolve();
      });
      expect(signals[0]!.aborted).toBe(true);
      expect(signals).toHaveLength(2);
      expect(signals[1]!.aborted).toBe(false);

      // Resolve file B -> creates 1 Blob URL inside useEffect
      await act(async () => {
        resolvers[1]!(new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(created).toEqual(["blob:office-1"]);
      expect(host.querySelector('img[src="blob:office-1"]')).not.toBeNull();

      // Unmount -> revokes Blob URL cleanly
      await act(async () => {
        root.unmount();
      });
      expect(revoked).toEqual(["blob:office-1"]);
    } finally {
      host.remove();
      vi.doUnmock("@/lib/office-preview");
      vi.resetModules();
    }
  });

  it("ConversationViewer uses a single shared ResizeObserver for all virtualized message rows", async () => {
    vi.resetModules();
    const roInstances: Array<{ targets: Set<Element> }> = [];
    class CountingRO {
      targets = new Set<Element>();
      observe(el: Element) {
        this.targets.add(el);
      }
      unobserve(el: Element) {
        this.targets.delete(el);
      }
      disconnect() {
        this.targets.clear();
      }
      constructor() {
        roInstances.push(this);
      }
    }
    globalThis.ResizeObserver = CountingRO as unknown as typeof ResizeObserver;

    const msgs: ConversationMessage[] = Array.from({ length: 80 }, (_, i) => ({
      id: i + 1,
      line_number: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      message_type: i % 2 === 0 ? "user" : "assistant",
      content: `Row ${i}`,
      timestamp: "2026-12-23T10:00:00Z",
      metadata: {},
    }));

    vi.doMock("@/lib/api-client", () => ({
      api: {
        getMessages: vi.fn(async () => ({ messages: msgs, offset: 0, limit: 80, total: 80 })),
      },
    }));

    const { default: ConversationViewer } = await import("@/components/viewers/ConversationViewer");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<ConversationViewer documentId="doc-shared-ro" totalMessages={80} />);
        await Promise.resolve();
        await Promise.resolve();
      });

      // Only 2 ResizeObservers total: 1 for scroll container + 1 shared observer for ALL mounted message rows!
      expect(roInstances.length).toBe(2);
      const rowObserver = roInstances.find((inst) => inst.targets.size > 1);
      expect(rowObserver).toBeDefined();
      expect(rowObserver!.targets.size).toBeGreaterThan(5);
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.doUnmock("@/lib/api-client");
      vi.resetModules();
    }
  });

  it("MobileConnectPanel keeps stable intervals across ticks, pauses while hidden, and guards unmount", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    setHidden(false);

    const statusObj = {
      enabled: true,
      lanEnabled: true,
      lanRunning: true,
      lanUrls: ["http://192.168.1.2:8770"],
      relayEnabled: true,
      relayState: "connecting" as const,
      tailscale: { installed: false, running: false, serveUrl: null },
    };
    const statusMock = vi.fn(async () => ({ ...statusObj }));
    const createPairMock = vi.fn(async () => ({
      ok: true,
      pairUrl: "memento://pair?code=abc",
      expiresIn: 90,
      status: { ...statusObj },
    }));

    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      mobileConnect: {
        createPair: createPairMock,
        status: statusMock,
        update: vi.fn(),
        enableTailscale: vi.fn(),
      },
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<MobileConnectPanel />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.textContent).toContain("(90s)");
      const intervalsAfterInit = setIntervalSpy.mock.calls.length;
      expect(intervalsAfterInit).toBe(2); // 1 countdown + 1 relay status poller

      // Advance 5s while visible: intervals are NOT recreated on every countdown/status tick!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(setIntervalSpy.mock.calls.length).toBe(intervalsAfterInit);
      expect(host.textContent).toContain("(85s)");
      const statusCallsBeforeHide = statusMock.mock.calls.length;
      expect(statusCallsBeforeHide).toBeGreaterThanOrEqual(3);

      // Hide tab: relay status polling and countdown state updates pause completely
      setHidden(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(statusMock.mock.calls.length).toBe(statusCallsBeforeHide);
      expect(host.textContent).toContain("(85s)");

      // Return to visible: immediately catches up remaining wall-clock countdown (75s) and resumes poll
      await act(async () => {
        setHidden(false);
        await Promise.resolve();
      });
      expect(host.textContent).toContain("(75s)");
      expect(statusMock.mock.calls.length).toBe(statusCallsBeforeHide + 1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("TodoPanel uses useNow(60_000) and AgentLoginModal pauses intervals while document is hidden", async () => {
    const todoSrc = readWebSrc("components/todos/TodoPanel.tsx");
    expect(todoSrc).toContain("useNow(60_000)");
    expect(todoSrc).not.toContain("setInterval");
    expect(typeof TodoPanel).toBe("function");

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T10:00:00.000Z"));
    setHidden(false);
    const { storage } = makeStorage();
    storage.setItem("dr_token", "tok");
    vi.stubGlobal("localStorage", storage);

    let pollCount = 0;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.action === "status") {
        return new Response(
          JSON.stringify({
            agents: [
              {
                agent: "codex",
                state: "waiting",
                url: "https://auth.example.com/codex",
                user_code: "ABCD-1234",
                expires_at: Date.now() + 60_000,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (body.action === "poll") {
        pollCount += 1;
        return new Response(
          JSON.stringify({
            agent: "codex",
            state: "waiting",
            url: "https://auth.example.com/codex",
            user_code: "ABCD-1234",
            expires_at: Date.now() + 50_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<AgentLoginModal device={{ id: "dev-1", name: "Linux Box" }} onClose={() => {}} />);
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(pollCount).toBe(1);

      // Hide tab -> zero codex polls during 12s while hidden
      setHidden(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(pollCount).toBe(1);

      // Become visible -> immediate catch-up poll
      await act(async () => {
        setHidden(false);
        await Promise.resolve();
      });
      expect(pollCount).toBe(2);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("Item 5: SharedImageLightbox top safe-area & focus trap", () => {
  it("applies safe-area-inset-top padding and traps Tab focus inside SharedImageLightbox", async () => {
    // Verify SSR inline style emits exact safe-area-inset-top padding (happy-dom CSS parser drops CSS env())
    const ssrHtml = renderToString(
      <SharedImageLightbox
        image={{ src: "https://share.example.com/tall.png", name: "tall.png" }}
        onClose={() => {}}
      />,
    );
    expect(ssrHtml).toContain("padding-top:max(1rem, env(safe-area-inset-top, 0px))");

    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "Open";
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          <SharedImageLightbox
            image={{ src: "https://share.example.com/tall.png", name: "tall.png" }}
            onClose={() => {}}
          />,
        );
      });

      const dialog = host.querySelector<HTMLDivElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();

      const focusables = dialog!.querySelectorAll<HTMLElement>("button, a[href]");
      expect(focusables.length).toBeGreaterThanOrEqual(3);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      // Tab wraps from last -> first; Shift+Tab wraps from first -> last
      last.focus();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(first);

      first.focus();
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
      );
      expect(document.activeElement).toBe(last);

      // Closing restores focus to original trigger button
      await act(async () => {
        root.unmount();
      });
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      host.remove();
      triggerBtn.remove();
    }
  });
});
