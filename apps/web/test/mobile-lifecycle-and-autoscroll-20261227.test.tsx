// @vitest-environment happy-dom
import React, { act, useContext, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LayoutRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import type { CachedAskState } from "@/lib/ask/cache";
import { clearAskLocalStorageKeys } from "@/lib/ask/cache-reset";
import { ActiveStreamingTurnStore } from "@/lib/ask/streaming-turn-store";
import type { Turn } from "@/lib/ask/turns";
import zhCN from "@/lib/i18n/zh-CN";
import {
  APP_ACTIVE_EVENT,
  APP_BACKGROUND_EVENT,
  parseAppActiveEvent,
} from "@/lib/mobile-lifecycle";

vi.mock("@/components/viewers/MarkdownViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="md-body">{content}</div>,
}));
vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));
vi.mock("@/components/viewers/MediaInspectorContext", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMediaInspectorOpen: () => () => {},
  useMediaInspector: () => null,
}));
vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "dark" }),
}));
vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof import("three")>();
  class FakeWebGLRenderer {
    domElement: HTMLCanvasElement;
    toneMapping = 0;
    toneMappingExposure = 1;
    renderCount = 0;
    constructor() {
      this.domElement = document.createElement("canvas");
    }
    setSize() {}
    setPixelRatio() {}
    render() {
      this.renderCount += 1;
    }
    dispose() {}
    forceContextLoss() {}
  }
  return {
    ...actual,
    WebGLRenderer: FakeWebGLRenderer,
  };
});

import { AskMessageList } from "@/components/ask/AskMessageList";
import RouteKeepAlive from "@/components/layout/RouteKeepAlive";
import MemoryGalaxy3D from "@/components/memory/MemoryGalaxy3D";
import { ASK_DRAFT_STORAGE_KEY, useAskComposerDraft } from "@/hooks/ask/useAskComposerDraft";
import { useAskRunWatchdog } from "@/hooks/ask/useAskRunWatchdog";
import { useAskScrollGestures } from "@/hooks/ask/useAskScrollGestures";
import { useAskStreamingFlush } from "@/hooks/ask/useAskStreamingFlush";
import { api } from "@/lib/api-client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      get length() {
        return map.size;
      },
    },
  };
}

describe("mobile-lifecycle protocol parser", () => {
  it("treats bare Event and real background resumes as non-transient, and brief overlays as transient", () => {
    expect(parseAppActiveEvent(new Event(APP_ACTIVE_EVENT))).toMatchObject({
      fromBackground: true,
      isTransientOverlay: false,
      wasAwayMs: 0,
    });
    expect(
      parseAppActiveEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: false, wasAwayMs: 600 } }),
      ),
    ).toMatchObject({
      fromBackground: false,
      isTransientOverlay: true,
      wasAwayMs: 600,
    });
    expect(
      parseAppActiveEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: false, wasAwayMs: 2500 } }),
      ),
    ).toMatchObject({
      fromBackground: false,
      isTransientOverlay: false,
      wasAwayMs: 2500,
    });
    expect(
      parseAppActiveEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 400, immediate: true } }),
      ),
    ).toMatchObject({
      fromBackground: true,
      isTransientOverlay: false,
      wasAwayMs: 400,
      immediate: true,
    });
  });
});

describe("Auto-scroll fixes: empty->streaming RO, ActiveStreamingTurnStore follow, gesture guard & jump button", () => {
  type RoCallback = (entries: Array<{ target: Element; contentRect: { height: number } }>) => void;
  let roInstances: Array<{ cb: RoCallback; targets: Set<Element>; disconnected: boolean }> = [];
  const origRO = globalThis.ResizeObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    roInstances = [];
    class MockResizeObserver {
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
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let rafSeq = 0;
    const pendingRaf = new Map<number, ReturnType<typeof setTimeout>>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      const timer = setTimeout(() => {
        pendingRaf.delete(id);
        cb(performance.now());
      }, 16);
      pendingRaf.set(id, timer);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      const timer = pendingRaf.get(id);
      if (timer) {
        clearTimeout(timer);
        pendingRaf.delete(id);
      }
    }) as typeof cancelAnimationFrame;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    window.history.replaceState(null, "", "/ask?id=conv-auto");
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    globalThis.ResizeObserver = origRO;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps ResizeObserver bound after transitioning from empty state to streaming AskMessageList and compensates keyboard shrink", async () => {
    const store = new ActiveStreamingTurnStore();
    const cache: CachedAskState = {
      activeConversationId: null,
      turns: [],
      input: "",
      conversations: [],
      selectedDevice: "auto",
      cwd: "",
      executionMode: "claude",
      selectedModel: "",
      selectedEffort: "",
      worktreeMode: false,
      selectedProjectId: "",
      selectedSessionId: "",
      compactMode: false,
    };

    let startFirstMessage!: () => void;
    let sharedScrollRef!: React.MutableRefObject<HTMLDivElement | null>;
    let sharedScrolledAwayRef!: React.MutableRefObject<boolean>;
    let sharedProgrammaticRef!: React.MutableRefObject<number>;

    function EmptyToStreamingHarness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const bottomRef = useRef<HTMLDivElement | null>(null);
      const userScrolledAwayRef = useRef<boolean>(false);
      const isUserInteractingRef = useRef<boolean>(false);
      const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
      const programmaticScrollUntilRef = useRef<number>(0);
      const streamingRef = useRef<boolean>(false);
      const [turns, setTurns] = useState<Turn[]>([]);
      const [streaming, setStreaming] = useState<boolean>(false);
      const [visibleTailCount, setVisibleTailCount] = useState<number>(10);

      sharedScrollRef = chatScrollRef;
      sharedScrolledAwayRef = userScrolledAwayRef;
      sharedProgrammaticRef = programmaticScrollUntilRef;
      startFirstMessage = () => {
        streamingRef.current = true;
        store.set({ role: "assistant", content: "首条流式输出" });
        setTurns([{ id: "u1", role: "user", content: "你好" }]);
        setStreaming(true);
      };

      if (turns.length === 0 && !streaming) {
        return (
          <div ref={chatScrollRef} data-testid="empty-pane" className="overflow-y-auto">
            <div>空态欢迎页</div>
          </div>
        );
      }

      return (
        <AskMessageList
          chatScrollRef={chatScrollRef}
          bottomRef={bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={isUserInteractingRef}
          pendingPrependAnchorRef={pendingPrependAnchorRef}
          streamingRef={streamingRef}
          programmaticScrollUntilRef={programmaticScrollUntilRef}
          streamingTurnStore={store}
          getAskCache={() => cache}
          turns={turns}
          staticTurns={turns}
          previewTurns={[]}
          totalTurns={turns.length}
          hasMoreTurns={false}
          loadingMoreTurns={false}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          activeConversationId="conv-new-1"
          streaming={streaming}
          isReconnecting={false}
          selectTurnsMode={false}
          selectedTurnIndices={[]}
          sentFollowUpTexts={[]}
          handoffOrigin={null}
          initialConvId={null}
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

    await act(async () => {
      root.render(<EmptyToStreamingHarness />);
    });
    expect(host.querySelector('[data-testid="empty-pane"]')).not.toBeNull();
    expect(roInstances).toHaveLength(0);

    // Transition from empty state to first message streaming state -> mounts AskMessageList with a brand-new scroll div
    await act(async () => {
      startFirstMessage();
    });
    act(() => {
      vi.advanceTimersByTime(32);
    });

    const scrollEl = sharedScrollRef.current!;
    expect(scrollEl).not.toBeNull();
    const containerRo = roInstances.find((inst) => inst.targets.has(scrollEl));
    expect(containerRo).toBeDefined();
    expect(containerRo!.disconnected).toBe(false);
    // Also observes inner content container & turns container
    expect(containerRo!.targets.size).toBeGreaterThanOrEqual(2);

    let clientHeight = 600;
    let scrollHeight = 1400;
    Object.defineProperty(scrollEl, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(scrollEl, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    scrollEl.scrollTop = 0;

    // Content grows during streaming -> ResizeObserver scrolls straight to bottom & sets programmatic guard
    act(() => {
      containerRo!.cb([{ target: scrollEl.firstElementChild!, contentRect: { height: 1400 } }]);
      vi.advanceTimersByTime(20);
    });
    expect(scrollEl.scrollTop).toBe(1400);
    expect(cache.scrollTop).toBe(1400);
    expect(sharedProgrammaticRef.current).toBeGreaterThan(Date.now());

    // Subsequent chunk expands height further -> continues following seamlessly
    scrollHeight = 1950;
    act(() => {
      containerRo!.cb([{ target: scrollEl.firstElementChild!, contentRect: { height: 1950 } }]);
      vi.advanceTimersByTime(20);
    });
    expect(scrollEl.scrollTop).toBe(1950);

    // When user has scrolled away to read history and mobile keyboard shrinks viewport height, compensate scrollTop
    sharedScrolledAwayRef.current = true;
    scrollEl.scrollTop = 500;
    clientHeight = 360; // shrunk by 240px
    act(() => {
      containerRo!.cb([{ target: scrollEl, contentRect: { height: 360 } }]);
      vi.advanceTimersByTime(20);
    });
    expect(scrollEl.scrollTop).toBe(740);
  });

  it("auto-follows ActiveStreamingTurnStore chunks, ignores guard/bounce false positives, pauses on upward scroll, and resumes via bottom proximity or Latest button", async () => {
    const store = new ActiveStreamingTurnStore();
    const cache = { scrollTop: 0 } as CachedAskState;
    const baseTurns: Turn[] = [{ id: "u1", role: "user", content: "写一份总结" }];

    let scrollElRef!: React.MutableRefObject<HTMLDivElement | null>;
    let scrolledAwayRef!: React.MutableRefObject<boolean>;
    let interactingRef!: React.MutableRefObject<boolean>;
    let programmaticRef!: React.MutableRefObject<number>;

    function StreamingFollowHarness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const bottomRef = useRef<HTMLDivElement | null>(null);
      const userScrolledAwayRef = useRef<boolean>(false);
      const isUserInteractingRef = useRef<boolean>(false);
      const pendingScrollToBottomRef = useRef<boolean>(false);
      const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
      const programmaticScrollUntilRef = useRef<number>(0);
      const streamingRef = useRef<boolean>(true);
      const [visibleTailCount, setVisibleTailCount] = useState(10);

      scrollElRef = chatScrollRef;
      scrolledAwayRef = userScrolledAwayRef;
      interactingRef = isUserInteractingRef;
      programmaticRef = programmaticScrollUntilRef;

      const gestures = useAskScrollGestures({
        chatScrollRef,
        userScrolledAwayRef,
        isUserInteractingRef,
        pendingScrollToBottomRef,
        streamingRef,
        turns: baseTurns,
        activeConversationId: "conv-stream",
        getAskCache: () => cache,
        streamingTurnStore: store,
        programmaticScrollUntilRef,
      });

      return (
        <AskMessageList
          chatScrollRef={chatScrollRef}
          bottomRef={bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={isUserInteractingRef}
          pendingPrependAnchorRef={pendingPrependAnchorRef}
          streamingRef={streamingRef}
          programmaticScrollUntilRef={programmaticScrollUntilRef}
          streamingTurnStore={store}
          getAskCache={() => cache}
          onScrollToBottom={gestures.scrollConversationToBottom}
          turns={baseTurns}
          staticTurns={baseTurns}
          previewTurns={[]}
          totalTurns={baseTurns.length}
          hasMoreTurns={false}
          loadingMoreTurns={false}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          activeConversationId="conv-stream"
          streaming={true}
          isReconnecting={false}
          selectTurnsMode={false}
          selectedTurnIndices={[]}
          sentFollowUpTexts={[]}
          handoffOrigin={null}
          initialConvId="conv-stream"
          onTouchStart={gestures.handleTouchStart}
          onTouchEnd={gestures.handleTouchEnd}
          onTouchCancel={gestures.handleTouchCancel}
          onWheel={gestures.handleWheel}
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

    await act(async () => {
      root.render(<StreamingFollowHarness />);
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    const scrollEl = scrollElRef.current!;
    let scrollHeight = 1200;
    const clientHeight = 600;
    let currentScrollTop = 600;
    // Simulate real browser clamping scrollTop to [0, scrollHeight - clientHeight]
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(scrollEl, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (v: number) => {
        currentScrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight)));
      },
    });

    // 1) Token chunk emitted via ActiveStreamingTurnStore (top-level turns unchanged) -> rAF auto-follows
    scrollHeight = 1500;
    act(() => {
      store.set({ role: "assistant", content: "第一段流式块" });
      vi.advanceTimersByTime(20);
    });
    expect(scrollEl.scrollTop).toBe(900); // clamped to 1500 - 600
    expect(cache.scrollTop).toBe(900);
    expect(programmaticRef.current).toBeGreaterThan(Date.now());

    // 2) Asynchronous scroll event inside programmatic guard window MUST NOT trip userScrolledAwayRef
    scrollHeight = 1750; // sudden height expansion makes dist = 250 > 96 while scrollTop is still 900
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(scrolledAwayRef.current).toBe(false);

    // Advance beyond 140ms programmatic guard window
    vi.advanceTimersByTime(200);

    // 3) Casual touch tap without scrolling upward (or slight iOS bottom rubber-band bounce dist <= 96) MUST NOT pause auto-follow
    interactingRef.current = true;
    scrollEl.scrollTop = 1090; // dist = 1750 - 1090 - 600 = 60 <= 96
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(scrolledAwayRef.current).toBe(false);
    interactingRef.current = false;

    // 4) Explicit upward scroll well away from bottom (dist > 140) pauses auto-follow & shows "最新输出" button
    scrollEl.scrollTop = 600; // prevTop was 1090 -> moved upward by 490px, dist = 1750 - 600 - 600 = 550 > 140
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(scrolledAwayRef.current).toBe(true);
    const latestBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("最新输出"),
    );
    expect(latestBtn).toBeDefined();

    // New streaming chunks arrive while user is reading history -> MUST NOT hijack scrollTop
    scrollHeight = 2200;
    act(() => {
      store.set({ role: "assistant", content: "第一段流式块\n第二段流式块" });
      vi.advanceTimersByTime(40);
    });
    expect(scrollEl.scrollTop).toBe(600);

    // 5a) Scrolling manually back within 48px of bottom re-engages auto-follow seamlessly
    scrollEl.scrollTop = 1564; // dist = 2200 - 1564 - 600 = 36 <= 48
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(scrolledAwayRef.current).toBe(false);

    // 5b) Scroll up again to reveal "最新输出" button, click it -> locks onto latest bottom & resumes auto-follow
    vi.advanceTimersByTime(200);
    scrollEl.scrollTop = 700; // dist = 2200 - 700 - 600 = 900 > 140
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(scrolledAwayRef.current).toBe(true);

    const jumpBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("最新输出"),
    );
    expect(jumpBtn).toBeDefined();

    act(() => {
      jumpBtn!.click();
    });
    expect(scrolledAwayRef.current).toBe(false);
    expect(interactingRef.current).toBe(false);
    expect(scrollEl.scrollTop).toBe(1600); // immediately snapped to latest bottom (2200 - 600)

    // Subsequent streaming chunk continues auto-following without interruption
    scrollHeight = 2500;
    act(() => {
      store.set({ role: "assistant", content: "第一段流式块\n第二段流式块\n第三段流式块" });
      vi.advanceTimersByTime(20);
    });
    expect(scrollEl.scrollTop).toBe(1900);
  });

  it("flushes deferred hidden streaming chunks immediately on memento_app_active even if document.visibilityState stays hidden", async () => {
    const store = new ActiveStreamingTurnStore();
    const turnsRef = { current: [{ role: "user" as const, content: "hi" }] as Turn[] };
    const streamingTurnStoreRef = { current: store };
    const streamingRef = { current: true };
    const hiddenFlushTimerRef = { current: null as ReturnType<typeof setTimeout> | null };
    let patchLast!: ReturnType<typeof useAskStreamingFlush>["patchLast"];

    let visState: DocumentVisibilityState = "hidden";
    const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visState,
    });

    function FlushHarness() {
      const apiFlush = useAskStreamingFlush({
        turnsRef,
        streamingTurnStoreRef,
        streamingRef,
        hiddenFlushTimerRef,
      });
      patchLast = apiFlush.patchLast;
      return null;
    }

    try {
      await act(async () => {
        root.render(<FlushHarness />);
      });

      act(() => {
        patchLast((t) => ({ ...t, content: "后台累积的流式内容" }));
      });
      // Still deferred inside 200ms hidden timer; store has not received it yet
      expect(store.get()).toBeNull();

      // WKWebView returns to foreground via memento_app_active before visibilityState flips to visible
      act(() => {
        window.dispatchEvent(new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 3000 } }));
      });
      expect(store.get()?.content).toBe("后台累积的流式内容");
      visState = "visible";
    } finally {
      if (origVisDesc) {
        Object.defineProperty(document, "visibilityState", origVisDesc);
      } else {
        delete (document as unknown as { visibilityState?: unknown }).visibilityState;
      }
    }
  });
});

describe("Mobile lifecycle protocol: background suspension/flush/eviction & transient overlay vs real resume", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    window.history.replaceState(null, "", "/ask?id=conv-life");
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("clears stuck touch interaction on memento_app_background and preserves reading position on brief system overlays in useAskScrollGestures", async () => {
    const scrollEl = {
      scrollTop: 320,
      clientHeight: 600,
      scrollHeight: 2400,
    } as unknown as HTMLDivElement;

    const chatScrollRef = { current: scrollEl };
    const userScrolledAwayRef = { current: true };
    const isUserInteractingRef = { current: false };
    const pendingScrollToBottomRef = { current: false };
    const streamingRef = { current: false };
    let handles!: ReturnType<typeof useAskScrollGestures>;

    function Harness() {
      handles = useAskScrollGestures({
        chatScrollRef,
        userScrolledAwayRef,
        isUserInteractingRef,
        pendingScrollToBottomRef,
        streamingRef,
        turns: [{ role: "assistant", content: "历史长回复" }],
        activeConversationId: "conv-life",
        getAskCache: () => null,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    vi.runAllTimers();

    // Simulate home-bar swipe starting touch and OS dropping touchend when entering background
    act(() => {
      handles.handleTouchStart({ touches: [{ clientY: 500 }] } as unknown as React.TouchEvent);
    });
    expect(isUserInteractingRef.current).toBe(true);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
    });
    expect(isUserInteractingRef.current).toBe(false);

    // Brief system overlay (Control Center / Face ID: fromBackground=false, wasAwayMs=600):
    // clears any stuck touch state, but MUST NOT yank user's history scroll position to bottom
    scrollEl.scrollTop = 320;
    userScrolledAwayRef.current = true;
    isUserInteractingRef.current = true;

    act(() => {
      window.dispatchEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: false, wasAwayMs: 600 } }),
      );
      vi.advanceTimersByTime(700);
    });
    expect(isUserInteractingRef.current).toBe(false);
    expect(userScrolledAwayRef.current).toBe(true);
    expect(scrollEl.scrollTop).toBe(320);

    // Real background resume (fromBackground=true) -> jumps to latest bottom
    act(() => {
      window.dispatchEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 800 } }),
      );
      vi.advanceTimersByTime(30);
    });
    expect(userScrolledAwayRef.current).toBe(false);
    expect(scrollEl.scrollTop).toBe(2400);

    // Non-background resume with >= 2000ms away (e.g. long system modal) ALSO snaps back to latest bottom
    scrollEl.scrollTop = 400;
    userScrolledAwayRef.current = true;
    act(() => {
      window.dispatchEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: false, wasAwayMs: 2500 } }),
      );
      vi.advanceTimersByTime(30);
    });
    expect(userScrolledAwayRef.current).toBe(false);
    expect(scrollEl.scrollTop).toBe(2400);
  });

  it("records hiddenAt on memento_app_background and skips forceWake/jumpToBottom on brief overlay in useAskRunWatchdog", async () => {
    const existingTurns: Turn[] = [
      { role: "user", content: "跑任务" },
      { role: "assistant", content: "执行中..." },
    ];
    const getConvSpy = vi.spyOn(api, "getAskConversation").mockResolvedValue({
      id: "conv-wd",
      title: "test",
      turns: existingTurns,
      active_run: null,
      has_more: false,
      total_turns: 2,
    } as never);
    const getRunStatusSpy = vi.spyOn(api, "getAskRunStatus").mockResolvedValue({
      ok: true,
      run: {
        conversation_id: "conv-wd",
        title: "test",
        question: "跑任务",
        started_at: Math.floor(Date.now() / 1000),
        elapsed_seconds: 5,
        done: false,
        cancelled: false,
        failed: false,
        events: 3,
      },
    } as never);

    const scrollConversationToBottom = vi.fn();
    const kickStream = vi.fn();
    const streamingRef = { current: true };
    const abortRef = { current: new AbortController() };
    const lastStreamActivityRef = { current: Date.now() };
    const lastWakeAtRef = { current: Date.now() };

    function WatchdogHarness() {
      useAskRunWatchdog({
        activeConversationId: "conv-wd",
        activeConversationIdRef: { current: "conv-wd" },
        streamingRef,
        abortRef,
        lastStreamActivityRef,
        turnsRef: { current: existingTurns },
        pendingScrollToBottomRef: { current: false },
        activeRunCursorRef: { current: null },
        lastWakeAtRef,
        kickStreamRef: { current: kickStream },
        loadConversationRef: { current: vi.fn() },
        attachRunRef: { current: null },
        postNativeLiveActivityRef: { current: null },
        getAskCache: () => null,
        setTurns: vi.fn(),
        setStreaming: vi.fn(),
        setHasMoreTurns: vi.fn(),
        setTotalTurns: vi.fn(),
        scrollConversationToBottom,
        loadConversations: vi.fn(),
        wakeCoalesceMs: 3_000,
      });
      return null;
    }

    await act(async () => {
      root.render(<WatchdogHarness />);
    });

    // 1) Brief system overlay within wake coalesce window: must NOT forceWake, kick healthy stream, or jumpToBottom
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: false, wasAwayMs: 600 } }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getRunStatusSpy).not.toHaveBeenCalled();
    expect(getConvSpy).not.toHaveBeenCalled();
    expect(kickStream).not.toHaveBeenCalled();
    expect(scrollConversationToBottom).not.toHaveBeenCalled();

    // 2) True backgrounding via memento_app_background (even without document visibilitychange):
    // records hiddenAt, advances 2.6s (>= 2500ms kick threshold, < 3000ms fallback poll), then wakes ->
    // forces check, kicks frozen stream & jumps to bottom
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
    });
    vi.advanceTimersByTime(2_600);
    // Keep lastStreamActivityRef recent to prove hiddenAt (not silence timeout) drove the frozen-socket kick
    lastStreamActivityRef.current = Date.now() - 500;

    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 0 } }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getRunStatusSpy).toHaveBeenCalledTimes(1);
    expect(kickStream).toHaveBeenCalledTimes(1);
    expect(scrollConversationToBottom).toHaveBeenCalledWith(true, true);
  });

  it("live-events records hiddenAt on memento_app_background, preserves healthy SSE on brief overlay, and reopens frozen SSE on real resume", async () => {
    vi.resetModules();
    const winListeners = new Map<string, Set<(e?: Event) => void>>();
    const docListeners = new Map<string, Set<(e?: Event) => void>>();
    const calls: Array<{ ctrl?: ReadableStreamDefaultController<Uint8Array> }> = [];
    const enc = new TextEncoder();

    vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "dr_token" ? "tok-live" : null) });
    vi.stubGlobal("window", {
      location: {
        href: "https://mem.ihasy.com/ask",
        origin: "https://mem.ihasy.com",
        protocol: "https:",
        hostname: "mem.ihasy.com",
        port: "",
        pathname: "/ask",
      },
      addEventListener: (ev: string, fn: (e?: Event) => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: (e?: Event) => void) => winListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: (ev: string, fn: (e?: Event) => void) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: (e?: Event) => void) => docListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const call: { ctrl?: ReadableStreamDefaultController<Uint8Array> } = {};
      calls.push(call);
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
          try {
            call.ctrl?.error(new DOMException("aborted", "AbortError"));
          } catch {
            // already closed
          }
        });
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (call.ctrl = c) });
        resolve(new Response(body, { status: 200 }));
      });
    });

    const live = await import("../src/lib/live-events");
    live.onLiveStatus(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    calls[0]!.ctrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":1}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // 1) Brief system overlay (fromBackground: false, wasAwayMs: 600) must NOT disrupt healthy SSE socket
    await vi.advanceTimersByTimeAsync(600);
    const overlayEvent = new CustomEvent(APP_ACTIVE_EVENT, {
      detail: { fromBackground: false, wasAwayMs: 600 },
    });
    for (const fn of winListeners.get(APP_ACTIVE_EVENT) ?? []) fn(overlayEvent);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toHaveLength(1);
    expect(live.isLiveConnected()).toBe(true);

    // 2) memento_app_background records hiddenAt even when document.visibilityState stays "visible"
    const bgEvent = new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } });
    for (const fn of winListeners.get(APP_BACKGROUND_EVENT) ?? []) fn(bgEvent);
    await vi.advanceTimersByTimeAsync(3_000);

    // Resume from background -> awayMs >= 2500 triggers immediate reconnect without waiting 50s silence timeout
    const resumeEvent = new CustomEvent(APP_ACTIVE_EVENT, {
      detail: { fromBackground: true, wasAwayMs: 0 },
    });
    for (const fn of winListeners.get(APP_ACTIVE_EVENT) ?? []) fn(resumeEvent);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toHaveLength(2);
    calls[1]!.ctrl!.enqueue(enc.encode('data: {"type":"keepalive","data":{},"timestamp":2}\n\n'));
    await vi.advanceTimersByTimeAsync(0);
    expect(live.isLiveConnected()).toBe(true);

    // 3) detail.wasAwayMs >= 2500 on memento_app_active reopens even if hiddenAt was never set
    const detailAwayEvent = new CustomEvent(APP_ACTIVE_EVENT, {
      detail: { fromBackground: true, wasAwayMs: 3_000 },
    });
    for (const fn of winListeners.get(APP_ACTIVE_EVENT) ?? []) fn(detailAwayEvent);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toHaveLength(3);
    live.stopLiveEvents();
  });

  it("flushes queued Ask localStorage cache writes immediately on memento_app_background", async () => {
    vi.resetModules();
    const { map, storage } = makeMemoryStorage();
    const setItemSpy = vi.fn((k: string, v: string) => storage.setItem(k, v));
    const winListeners = new Map<string, Set<() => void>>();

    vi.stubGlobal("localStorage", { ...storage, setItem: setItemSpy });
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => winListeners.get(ev)?.delete(fn),
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    const cacheMod = await import("../src/lib/ask/cache");
    cacheMod.saveLocalConvSnapshot({
      id: "conv-bg-flush",
      turns: [{ role: "user", content: "切后台前未落盘的对话" }],
    });
    expect(setItemSpy).not.toHaveBeenCalled();

    // Native background event triggers immediate flush before idle timer elapses
    for (const fn of winListeners.get(APP_BACKGROUND_EVENT) ?? []) fn();
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(map.get(cacheMod.SNAPSHOT_KEY)).toContain("conv-bg-flush");
  });

  it("persists composer draft to sessionStorage on memento_app_background, restores on cold start, and clears on empty/submit or logout", async () => {
    const { map: sessionMap, storage: sessionStorageMock } = makeMemoryStorage();
    const { storage: localStorageMock } = makeMemoryStorage();
    vi.stubGlobal("sessionStorage", sessionStorageMock);
    vi.stubGlobal("localStorage", localStorageMock);

    let draftApi!: ReturnType<typeof useAskComposerDraft>;

    function DraftHarness({ cache }: { cache: CachedAskState | null }) {
      draftApi = useAskComposerDraft({
        getAskCache: () => cache,
        onAutoSubmit: vi.fn(),
      });
      return <div data-testid="draft-initial">{draftApi.initialInput}</div>;
    }

    // 1) Type draft & enter background -> written immediately to sessionStorage
    await act(async () => {
      root.render(<DraftHarness cache={null} />);
    });
    act(() => {
      draftApi.syncInputCache("正在输入中的长提示词，切后台不能丢");
    });
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
    });
    expect(sessionMap.get(ASK_DRAFT_STORAGE_KEY)).toBe("正在输入中的长提示词，切后台不能丢");

    // 2) Simulate iOS killing WebView & cold start with empty module cache -> restores draft automatically
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(<DraftHarness cache={null} />);
    });
    expect(host.querySelector('[data-testid="draft-initial"]')?.textContent).toBe(
      "正在输入中的长提示词，切后台不能丢",
    );
    expect(draftApi.inputCacheRef.current).toBe("正在输入中的长提示词，切后台不能丢");

    // 3) Submitting or clearing input removes sessionStorage draft
    act(() => {
      draftApi.setInput("");
    });
    expect(sessionMap.has(ASK_DRAFT_STORAGE_KEY)).toBe(false);

    // 4) pagehide also persists non-empty draft, and logout cleanup wipes it
    act(() => {
      draftApi.syncInputCache("切账号前草稿");
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(sessionMap.get(ASK_DRAFT_STORAGE_KEY)).toBe("切账号前草稿");
    clearAskLocalStorageKeys();
    expect(sessionMap.has(ASK_DRAFT_STORAGE_KEY)).toBe(false);
  });

  it("pauses MemoryGalaxy3D WebGL rAF loop immediately on memento_app_background and resumes on memento_app_active", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let rafIdSeq = 0;
    const cancelSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      const id = ++rafIdSeq;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );

    await act(async () => {
      root.render(
        <MemoryGalaxy3D
          nodes={[{ id: "n1", name: "Memento", type: "project", summary: "core" }]}
          edges={[]}
          isPanelCollapsed={true}
        />,
      );
    });

    // Initial render loop is scheduled
    expect(rafSpy).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(1);
    const activeAnimId = Array.from(rafCallbacks.keys())[0]!;

    // Enter native background -> immediately cancels active rAF and refuses to schedule new frames
    const callsBeforeBg = rafSpy.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
    });
    expect(cancelSpy).toHaveBeenCalledWith(activeAnimId);
    expect(rafCallbacks.size).toBe(0);
    expect(rafSpy.mock.calls.length).toBe(callsBeforeBg);

    // Return to foreground -> resumes rAF loop cleanly
    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_ACTIVE_EVENT, { detail: { fromBackground: true, wasAwayMs: 3000 } }));
    });
    expect(rafSpy.mock.calls.length).toBeGreaterThan(callsBeforeBg);
    expect(rafCallbacks.size).toBe(1);
  });

  it("evicts dormant WebGL routes immediately in RouteKeepAlive on mobile memento_app_background", async () => {
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });

    function MemoryPage() {
      return <div data-page="memory">3D Galaxy Page</div>;
    }
    function AskPageStub() {
      return <div data-page="ask">Ask Page</div>;
    }

    const pages: Record<string, () => React.JSX.Element> = {
      memory: MemoryPage,
      ask: AskPageStub,
    };

    function Slot() {
      const { segment } = useContext(LayoutRouterContext) as unknown as { segment: string };
      const Page = pages[segment]!;
      return <Page key={segment} />;
    }

    function Router({ url }: { url: string }) {
      const parsed = useMemo(() => new URL(url, "https://mem.test"), [url]);
      const layout = useMemo(() => ({ segment: parsed.pathname.split("/")[1] }), [parsed]);
      return (
        <LayoutRouterContext.Provider value={layout as never}>
          <PathnameContext.Provider value={parsed.pathname}>
            <SearchParamsContext.Provider value={parsed.searchParams}>
              <RouteKeepAlive>
                <Slot />
              </RouteKeepAlive>
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </LayoutRouterContext.Provider>
      );
    }

    try {
      // Visit /memory (heavy WebGL) then navigate to /ask (/memory stays mounted as a dormant KeepAlive pane)
      await act(async () => {
        root.render(<Router url="/memory" />);
      });
      await act(async () => {
        root.render(<Router url="/ask" />);
      });
      expect(host.querySelector('[data-memento-route-keepalive="/memory"]')).not.toBeNull();
      expect(host.querySelector('[data-page="memory"]')).not.toBeNull();
      expect(host.querySelector('[data-memento-route-keepalive="/ask"]')).not.toBeNull();

      // Mobile enters background -> dormant /memory WebGL route is immediately evicted to prevent iOS jetsam kill
      await act(async () => {
        window.dispatchEvent(new CustomEvent(APP_BACKGROUND_EVENT, { detail: { ts: Date.now() } }));
      });
      expect(host.querySelector('[data-memento-route-keepalive="/memory"]')).toBeNull();
      expect(host.querySelector('[data-page="memory"]')).toBeNull();
      expect(host.querySelector('[data-memento-route-keepalive="/ask"]')).not.toBeNull();
      expect(host.querySelector('[data-page="ask"]')).not.toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
    }
  });
});
