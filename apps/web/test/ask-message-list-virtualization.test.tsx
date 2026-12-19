// @vitest-environment happy-dom
import React, { act, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "@/lib/ask/turns";
import {
  computeVirtualWindow,
  estimateTurnHeight,
  resolveTurnScrollOffset,
} from "@/lib/ask/virtual-window";
import zhCN from "@/lib/i18n/zh-CN";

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

import { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import { AskMessageList } from "@/components/ask/AskMessageList";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTurns(count: number): Turn[] {
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? {
          id: `turn-${i}`,
          role: "user",
          content: `第 ${i} 轮用户提问内容`,
          created_at: `2026-12-19T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        }
      : {
          id: `turn-${i}`,
          role: "assistant",
          content: `第 ${i} 轮助手回复正文，包含多段分析与详细说明。`,
          created_at: `2026-12-19T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        },
  );
}

describe("virtual-window pure helpers", () => {
  it("computes bidirectional window + overscan + keep-alive tail & pinned anchors for 200 turns", () => {
    const heights = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 90 : 180));
    const res = computeVirtualWindow({
      heights,
      gapPx: 16,
      scrollTop: 10_000,
      viewportHeight: 800,
      overscanPx: 400,
      keepAliveTailCount: 4,
      pinnedLocalIndices: [5, 199],
    });

    expect(res.virtualized).toBe(true);
    // Visible window is around scrollTop=10000 (~index 65..75), far fewer than 200 turns mounted
    expect(res.mountedIndices.size).toBeLessThan(35);
    expect(res.mountedIndices.size).toBeGreaterThan(8);
    // Pinned anchor turn #5 stays alive even though it is far above viewport
    expect(res.mountedIndices.has(5)).toBe(true);
    // Trailing 4 turns (196..199) stay alive even though viewport is in the middle
    for (const tailIdx of [196, 197, 198, 199]) {
      expect(res.mountedIndices.has(tailIdx)).toBe(true);
    }
    // Far off-screen non-pinned turns are recycled
    expect(res.mountedIndices.has(0)).toBe(false);
    expect(res.mountedIndices.has(140)).toBe(false);

    const jumpOffset = resolveTurnScrollOffset(res.offsets, heights, 50, 0, 800);
    expect(jumpOffset).toBeGreaterThan(0);
    expect(jumpOffset).toBeLessThan(res.totalHeight);
  });

  it("estimates larger heights for rich assistant turns with tools and images", () => {
    const shortUser = estimateTurnHeight({ role: "user", content: "hi" });
    const richAssistant = estimateTurnHeight({
      role: "assistant",
      content: "长回复\n".repeat(12),
      images: ["a.png", "b.png"],
      toolCalls: [
        { id: "1", name: "run", args: {} },
        { id: "2", name: "read", args: {} },
      ],
      thinking: "详细推理过程".repeat(40),
    });
    expect(richAssistant).toBeGreaterThan(shortUser * 2);
  });
});

describe("AskMessageList bidirectional virtualization & DOM recycling", () => {
  type RoCallback = (entries: Array<{ target: Element; contentRect: { height: number }; borderBoxSize?: Array<{ blockSize: number }> }>) => void;
  let roInstances: Array<{ cb: RoCallback; targets: Set<Element> }> = [];
  const origRO = globalThis.ResizeObserver;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    roInstances = [];
    class MockResizeObserver {
      cb: RoCallback;
      targets = new Set<Element>();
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
        this.targets.clear();
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    globalThis.ResizeObserver = origRO;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  });

  function emitResizeHeight(turnIndex: number, height: number) {
    for (const inst of roInstances) {
      for (const el of inst.targets) {
        if ((el as HTMLElement).dataset?.turnIndex === String(turnIndex)) {
          inst.cb([
            {
              target: el,
              contentRect: { height },
              borderBoxSize: [{ blockSize: height }],
            },
          ]);
        }
      }
    }
  }

  it("mounts only viewport + overscan + keep-alive turns for a 200-turn conversation, preserves exact measured placeholder height on recycle, and pins streaming + target anchor turns", async () => {
    const turns200 = makeTurns(200);
    // Add a pending waiting question on turn #31 to verify automatic keep-alive
    turns200[31] = {
      ...turns200[31]!,
      toolCalls: [
        {
          id: "tc-q",
          name: "ask",
          args: {},
          result: {
            events: [{ kind: "question", id: "q-31", status: "waiting", question: "继续执行？" }],
          },
        },
      ],
    };

    const streamingStore = new ActiveStreamingTurnStore();
    streamingStore.set({
      role: "assistant",
      content: "正在流式输出的最新回复正文",
      toolCalls: [],
    });

    let scrollElRef: HTMLDivElement | null = null;
    const controls: { setTarget: ((idx: number | null) => void) | null } = { setTarget: null };

    function Harness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const bottomRef = useRef<HTMLDivElement | null>(null);
      const userScrolledAwayRef = useRef(true);
      const isUserInteractingRef = useRef(false);
      const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
      const [visibleTailCount, setVisibleTailCount] = useState(200);
      const [targetTurnIndex, setTargetTurnIndex] = useState<number | null>(null);
      useEffect(() => {
        controls.setTarget = setTargetTurnIndex;
      }, []);

      return (
        <AskMessageList
          chatScrollRef={(node => {
            // keep RefObject interface while capturing scroll element for test control
            void node;
            return chatScrollRef;
          })(null)}
          bottomRef={bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={isUserInteractingRef}
          pendingPrependAnchorRef={pendingPrependAnchorRef}
          streamingTurnStore={streamingStore}
          getAskCache={() => null}
          turns={turns200}
          staticTurns={turns200}
          previewTurns={[]}
          totalTurns={200}
          hasMoreTurns={false}
          loadingMoreTurns={false}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          activeConversationId="conv-200"
          streaming={true}
          isReconnecting={false}
          selectTurnsMode={false}
          selectedTurnIndices={[]}
          sentFollowUpTexts={[]}
          handoffOrigin={null}
          initialConvId="conv-200"
          targetTurnIndex={targetTurnIndex}
          pinnedTurnIndices={[12]}
          overscanPx={300}
          keepAliveTailCount={4}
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

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness />);
    });

    scrollElRef = host.querySelector(".overflow-y-auto") as HTMLDivElement;
    expect(scrollElRef).toBeTruthy();

    // Give the scroll container a realistic 720px viewport and scroll to top (scrollTop = 0)
    Object.defineProperty(scrollElRef, "clientHeight", { value: 720, configurable: true });
    Object.defineProperty(scrollElRef, "scrollHeight", { value: 30_000, configurable: true });
    scrollElRef.scrollTop = 0;

    await act(async () => {
      scrollElRef!.dispatchEvent(new Event("scroll"));
    });

    const listContainer = host.querySelector("[data-virtualized]") as HTMLElement;
    expect(listContainer.dataset.virtualized).toBe("true");
    expect(Number(listContainer.dataset.totalSliceTurns)).toBe(200);

    const mountedAtTop = host.querySelectorAll('[data-virtual-mounted="true"]');
    const placeholdersAtTop = host.querySelectorAll('[data-virtual-placeholder="true"]');
    // Only visible window + overscan + tail(4) + pinned(12, 31) are mounted -> far below 200
    expect(mountedAtTop.length).toBeLessThan(35);
    expect(mountedAtTop.length + placeholdersAtTop.length).toBe(200);

    // Turn 0 is visible at top, turn 12 (pinned), turn 31 (waiting question), and tail turns 196..199 stay mounted
    expect(host.querySelector('[data-turn-index="0"][data-virtual-mounted="true"]')).toBeTruthy();
    expect(host.querySelector('[data-turn-index="12"][data-virtual-mounted="true"]')).toBeTruthy();
    expect(host.querySelector('[data-turn-index="31"][data-virtual-mounted="true"]')).toBeTruthy();
    expect(host.querySelector('[data-turn-index="199"][data-virtual-mounted="true"]')).toBeTruthy();
    // Active streaming bubble remains live even when scrolled all the way to the top
    expect(host.textContent).toContain("正在流式输出的最新回复正文");
    // Mid-conversation turn #100 is recycled as an off-screen placeholder
    expect(host.querySelector('[data-turn-index="100"][data-virtual-placeholder="true"]')).toBeTruthy();

    // Record exact ResizeObserver measured height (347px) for turn #2 while it is mounted
    await act(async () => {
      emitResizeHeight(2, 347);
    });

    // Scroll far down into the middle of the 200-turn conversation (turn ~100)
    await act(async () => {
      scrollElRef!.scrollTop = 12_000;
      scrollElRef!.dispatchEvent(new Event("scroll"));
    });

    // Turn #2 is now off-screen and recycled into a lightweight placeholder with its EXACT measured height (347px)
    const recycledTurn2 = host.querySelector('[data-turn-index="2"][data-virtual-placeholder="true"]') as HTMLElement | null;
    expect(recycledTurn2).toBeTruthy();
    expect(recycledTurn2!.style.height).toBe("347px");
    expect(recycledTurn2!.childElementCount).toBe(0);

    // Pinned turn #12 and tail/streaming turns stay alive even while viewing the middle
    expect(host.querySelector('[data-turn-index="12"][data-virtual-mounted="true"]')).toBeTruthy();
    expect(host.querySelector('[data-turn-index="199"][data-virtual-mounted="true"]')).toBeTruthy();
    expect(host.textContent).toContain("正在流式输出的最新回复正文");

    // Jump to target anchor turn #150 -> scrolls viewport and pins turn #150 alive
    await act(async () => {
      controls.setTarget!(150);
    });
    expect(host.querySelector('[data-turn-index="150"][data-virtual-mounted="true"]')).toBeTruthy();
    expect(scrollElRef!.scrollTop).toBeGreaterThan(10_000);

    // Scroll back to top: target anchor turn #150 MUST stay alive because it is the active target anchor
    await act(async () => {
      scrollElRef!.scrollTop = 0;
      scrollElRef!.dispatchEvent(new Event("scroll"));
    });
    expect(host.querySelector('[data-turn-index="150"][data-virtual-mounted="true"]')).toBeTruthy();

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("mounts short conversations without virtualization overhead and clears cached measurements when switching conversations", async () => {
    const shortTurns = makeTurns(10);
    const otherLongTurns = makeTurns(60);
    const streamingStore = new ActiveStreamingTurnStore();

    const switchControls: {
      switchConv: ((id: string, turns: Turn[], tail: number) => void) | null;
    } = { switchConv: null };

    function SwitchHarness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const bottomRef = useRef<HTMLDivElement | null>(null);
      const userScrolledAwayRef = useRef(false);
      const isUserInteractingRef = useRef(false);
      const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
      const [convId, setConvId] = useState("conv-short");
      const [turns, setTurns] = useState<Turn[]>(shortTurns);
      const [visibleTailCount, setVisibleTailCount] = useState(10);

      useEffect(() => {
        switchControls.switchConv = (nextId, nextTurns, nextTail) => {
          setConvId(nextId);
          setTurns(nextTurns);
          setVisibleTailCount(nextTail);
        };
      }, []);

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
          activeConversationId={convId}
          streaming={false}
          isReconnecting={false}
          selectTurnsMode={false}
          selectedTurnIndices={[]}
          sentFollowUpTexts={[]}
          handoffOrigin={null}
          initialConvId="conv-short"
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

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<SwitchHarness />);
    });

    const scrollEl = host.querySelector(".overflow-y-auto") as HTMLDivElement;
    Object.defineProperty(scrollEl, "clientHeight", { value: 720, configurable: true });
    Object.defineProperty(scrollEl, "scrollHeight", { value: 4000, configurable: true });
    await act(async () => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    const listEl = host.querySelector("[data-virtualized]") as HTMLElement;
    expect(listEl.dataset.virtualized).toBe("false");
    expect(host.querySelectorAll('[data-virtual-mounted="true"]').length).toBe(10);
    expect(host.querySelectorAll('[data-virtual-placeholder="true"]').length).toBe(0);

    // Switch to another conversation -> resets tail window to initial default (10 on desktop)
    await act(async () => {
      switchControls.switchConv!("conv-other", otherLongTurns, 60);
    });
    expect(Number(listEl.dataset.totalSliceTurns)).toBeLessThanOrEqual(10);

    await act(async () => {
      root.unmount();
    });
    host.remove();
  });
});
