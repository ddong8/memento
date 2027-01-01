// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React, { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "@/lib/ask/turns";
import type { EntityDetail } from "@/lib/memory-entity";
import type { GalaxyNode } from "@/components/memory/MemoryGalaxy3D";
import type { MemoryTreeNode } from "@/components/memory/memory-types";
import zhCN from "@/lib/i18n/zh-CN";

vi.mock("@/components/viewers/MarkdownViewer", () => ({
  default: ({ content }: { content: string }) => React.createElement("div", { "data-testid": "md-body" }, content),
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
vi.mock("@/components/todos/AttentionPanel", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-attention" }),
}));
vi.mock("@/components/todos/TodoPanel", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-todos" }),
}));
vi.mock("@/components/todos/ScheduledTasksPanel", () => ({
  default: () => React.createElement("div", { "data-testid": "mock-scheduled" }),
}));
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useI18n: () => ({ t: zhCN, locale: "zh-CN", setLocale: vi.fn() }),
}));

const mockAuthFetch = vi.fn();
const mockGetMemoryTiers = vi.fn();
const mockGetDreamJournals = vi.fn();
const mockGetDreamJournal = vi.fn();
const mockGetCoreMemories = vi.fn();

vi.mock("@/lib/api-client", () => ({
  getApiBase: () => "http://localhost:8770",
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
  api: {
    getMemoryTiers: (...args: unknown[]) => mockGetMemoryTiers(...args),
    getDreamJournals: (...args: unknown[]) => mockGetDreamJournals(...args),
    getDreamJournal: (...args: unknown[]) => mockGetDreamJournal(...args),
    getCoreMemories: (...args: unknown[]) => mockGetCoreMemories(...args),
    triggerDream: vi.fn(),
    triggerDreamBackfill: vi.fn(),
    getDreamBackfillStatus: vi.fn(),
    bootstrapMemories: vi.fn(),
    reviveCoreMemory: vi.fn(),
  },
}));

import { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import { AskMessageList } from "@/components/ask/AskMessageList";
import InboxPage from "@/app/inbox/InboxClient";
import { MemoryEntityTab } from "@/components/memory/MemoryEntityTab";
import { MemoryTreeTab } from "@/components/memory/MemoryTreeTab";
import { MemoryHolographicInspector } from "@/components/memory/MemoryHolographicInspector";
import DreamingPanel from "@/components/memory/DreamingPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTurns(count: number): Turn[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `turn-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `第 ${i} 轮消息内容，包含历史上下文用于验证离屏绘制跳过与高度记忆。`,
    created_at: `2026-12-31T10:00:${String(i % 60).padStart(2, "0")}Z`,
  }));
}

describe("AskMessageList off-screen content-visibility: auto & ResizeObserver safety", () => {
  type RoEntry = {
    target: Element;
    contentRect: { height: number };
    borderBoxSize?: Array<{ blockSize: number }>;
  };
  type RoCallback = (entries: RoEntry[]) => void;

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

  it("applies content-visibility: auto + contain-intrinsic-size only to historical non-pinned turns, skips tail/streaming/pinned turns, and syncs measured heights without feedback loops", async () => {
    const turns = makeTurns(12);
    // Turn #3 has an unanswered waiting question -> must NOT be display-locked
    turns[3] = {
      ...turns[3]!,
      role: "assistant",
      toolCalls: [
        {
          id: "tc-wait",
          name: "ask",
          args: {},
          result: {
            events: [{ kind: "question", id: "q-3", status: "waiting", question: "是否继续？" }],
          },
        },
      ],
    };

    const streamingStore = new ActiveStreamingTurnStore();
    streamingStore.set({ role: "assistant", content: "实时流式输出正文", toolCalls: [] });

    function Harness() {
      const chatScrollRef = useRef<HTMLDivElement | null>(null);
      const bottomRef = useRef<HTMLDivElement | null>(null);
      const userScrolledAwayRef = useRef(false);
      const isUserInteractingRef = useRef(false);
      const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
      const [visibleTailCount, setVisibleTailCount] = useState(12);

      return React.createElement(AskMessageList, {
        chatScrollRef,
        bottomRef,
        userScrolledAwayRef,
        isUserInteractingRef,
        pendingPrependAnchorRef,
        streamingTurnStore: streamingStore,
        getAskCache: () => null,
        turns,
        staticTurns: turns,
        previewTurns: [],
        totalTurns: turns.length,
        hasMoreTurns: false,
        loadingMoreTurns: false,
        visibleTailCount,
        setVisibleTailCount,
        activeConversationId: "conv-cv",
        streaming: true,
        isReconnecting: false,
        selectTurnsMode: false,
        selectedTurnIndices: [],
        sentFollowUpTexts: [],
        handoffOrigin: null,
        initialConvId: "conv-cv",
        targetTurnIndex: 2,
        pinnedTurnIndices: [4],
        onTouchStart: () => {},
        onTouchEnd: () => {},
        onTouchCancel: () => {},
        onWheel: () => {},
        onOpenFromHistory: () => {},
        onLoadAllHistoryTurns: () => {},
        onToggleSelectTurn: () => {},
        onSourcesClick: () => {},
        onSmartCompactAndRetry: () => {},
        onRetryLastTurn: () => {},
        onShareAssistantTurn: () => {},
        isZh: true,
        t: zhCN,
      });
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(React.createElement(Harness));
      });

      // Historical non-pinned turns (e.g., 0, 1, 5, 6, 7, 8) get content-visibility: auto + auto <px> intrinsic size
      for (const idx of [0, 1, 5, 6, 7, 8]) {
        const slot = host.querySelector<HTMLDivElement>(`[data-turn-index="${idx}"]`);
        expect(slot).not.toBeNull();
        expect(slot!.style.contentVisibility).toBe("auto");
        expect(slot!.style.containIntrinsicSize).toMatch(/^auto \d+px$/);
      }

      // Target turn (#2), waiting-question turn (#3), pinned turn (#4), and trailing 3 turns (9, 10, 11) skip content-visibility
      for (const idx of [2, 3, 4, 9, 10, 11]) {
        const slot = host.querySelector<HTMLDivElement>(`[data-turn-index="${idx}"]`);
        expect(slot).not.toBeNull();
        expect(slot!.style.contentVisibility || "").toBe("");
      }

      // ResizeObserver measurement updates slot containIntrinsicSize to "auto 248px" in Phase 2
      const slot0 = host.querySelector<HTMLDivElement>('[data-turn-index="0"]')!;
      const sharedRo = roInstances.find((inst) => inst.targets.has(slot0));
      expect(sharedRo).toBeDefined();

      await act(async () => {
        sharedRo!.cb([{ target: slot0, contentRect: { height: 248 }, borderBoxSize: [{ blockSize: 248 }] }]);
      });
      expect(slot0.style.containIntrinsicSize).toBe("auto 248px");
      expect((slot0.firstElementChild as HTMLElement).style.containIntrinsicBlockSize).toBe("248px");

      // Re-emitting the exact same measured height is an idempotent no-op (no ResizeObserver feedback loop)
      const beforeSize = slot0.style.containIntrinsicSize;
      await act(async () => {
        sharedRo!.cb([{ target: slot0, contentRect: { height: 248 }, borderBoxSize: [{ blockSize: 248 }] }]);
      });
      expect(slot0.style.containIntrinsicSize).toBe(beforeSize);

      // Guard: AskTurnRow itself still never uses contentVisibility (protects Blink DisplayLock guard)
      const turnRowSrc = readFileSync(resolve(__dirname, "../src/components/ask/AskTurnRow.tsx"), "utf8");
      expect(turnRowSrc).not.toContain("contentVisibility");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});

describe("Mobile card list content-visibility: auto in /inbox and /memory", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockGetMemoryTiers.mockReset();
    mockGetDreamJournals.mockReset();
    mockGetDreamJournal.mockReset();
    mockGetCoreMemories.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies content-visibility: auto on /inbox rows only when list exceeds 8 items", async () => {
    const makeItems = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        token: `tok-${i}`,
        kind: "timeline",
        target_id: `doc-${i}`,
        title: `分享会话 ${i}`,
        expires_at: null,
        created_at: "2026-12-30T00:00:00Z",
        owner_label: "alice",
      }));

    // 5 items -> no content-visibility
    mockAuthFetch.mockResolvedValueOnce({ json: async () => makeItems(5) });
    const hostShort = document.createElement("div");
    document.body.appendChild(hostShort);
    const rootShort = createRoot(hostShort);
    await act(async () => {
      rootShort.render(React.createElement(InboxPage));
    });
    expect(hostShort.innerHTML).not.toContain("content-visibility");
    await act(async () => rootShort.unmount());
    hostShort.remove();

    // 12 items -> content-visibility: auto + contain-intrinsic-size: auto 68px
    mockAuthFetch.mockResolvedValueOnce({ json: async () => makeItems(12) });
    const hostLong = document.createElement("div");
    document.body.appendChild(hostLong);
    const rootLong = createRoot(hostLong);
    await act(async () => {
      rootLong.render(React.createElement(InboxPage));
    });
    const rowsWithCv = Array.from(hostLong.querySelectorAll<HTMLElement>("div")).filter(
      (el) => el.style.contentVisibility === "auto",
    );
    expect(rowsWithCv.length).toBe(12);
    expect(rowsWithCv[0]!.style.containIntrinsicSize).toBe("auto 68px");
    await act(async () => rootLong.unmount());
    hostLong.remove();
  });

  it("applies content-visibility: auto on MemoryEntityTab & MemoryTreeTab cards when > 8 items and omits it for small lists", async () => {
    const nodes: GalaxyNode[] = Array.from({ length: 10 }, (_, i) => ({
      id: `node-${i}`,
      name: `Entity ${i}`,
      type: "project",
      summary: `Summary ${i}`,
      mention_count: 2,
    }));

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      // > 8 entity cards -> contentVisibility: auto
      await act(async () => {
        root.render(
          React.createElement(MemoryEntityTab, {
            selectedEntity: null,
            totalNodesCount: 10,
            filteredEntityNodes: nodes,
            visibleEntityNodes: nodes,
            entitySearchQuery: "",
            entityVisibleCount: 20,
            filterType: "",
            onSelectNode: () => {},
            onJumpToEntity: () => {},
            onSearchQueryChange: () => {},
            onFilterTypeChange: () => {},
            onLoadMore: () => {},
          }),
        );
      });
      const entityCards = Array.from(host.querySelectorAll<HTMLElement>("div")).filter(
        (el) => el.style.contentVisibility === "auto",
      );
      expect(entityCards.length).toBe(10);
      expect(entityCards[0]!.style.containIntrinsicSize).toBe("auto 64px");

      // <= 8 entity cards -> no contentVisibility: auto
      await act(async () => {
        root.render(
          React.createElement(MemoryEntityTab, {
            selectedEntity: null,
            totalNodesCount: 4,
            filteredEntityNodes: nodes.slice(0, 4),
            visibleEntityNodes: nodes.slice(0, 4),
            entitySearchQuery: "",
            entityVisibleCount: 20,
            filterType: "",
            onSelectNode: () => {},
            onJumpToEntity: () => {},
            onSearchQueryChange: () => {},
            onFilterTypeChange: () => {},
            onLoadMore: () => {},
          }),
        );
      });
      const fewEntityCards = Array.from(host.querySelectorAll<HTMLElement>("div")).filter(
        (el) => el.style.contentVisibility === "auto",
      );
      expect(fewEntityCards.length).toBe(0);

      // MemoryTreeTab with 10 leaf children -> contentVisibility: auto
      const tree: MemoryTreeNode[] = [
        {
          id: "root-1",
          name: "rules",
          title: "工程铁律",
          tree_path: "/rules",
          category: "rules",
          is_folder: true,
          children: Array.from({ length: 10 }, (_, i) => ({
            id: `leaf-${i}`,
            name: `rule-${i}`,
            key: `rule-${i}`,
            title: `准则 ${i}`,
            tree_path: `/rules/rule-${i}`,
            category: "rules",
            content: `准则正文内容 ${i}`,
            is_folder: false,
          })),
        },
      ];
      await act(async () => {
        root.render(
          React.createElement(MemoryTreeTab, {
            tree,
            isLoading: false,
            selectedDimension: null,
            expandedPaths: new Set(["/rules"]),
            copyFeedback: null,
            onSelectDimension: () => {},
            onTogglePath: () => {},
            onCopyPath: () => {},
            onJumpToEntity: () => {},
          }),
        );
      });
      const treeCards = Array.from(host.querySelectorAll<HTMLElement>("div")).filter(
        (el) => el.style.contentVisibility === "auto",
      );
      expect(treeCards.length).toBe(10);
      expect(treeCards[0]!.style.containIntrinsicSize).toBe("auto 112px");

      // MemoryHolographicInspector with 10 observations -> contentVisibility: auto
      const entityDetail: EntityDetail = {
        id: "ent-1",
        name: "Memento",
        type: "project",
        summary: "Core memory platform",
        outgoing_relations: [],
        incoming_relations: [],
        observations: Array.from({ length: 10 }, (_, i) => ({
          content: `Observation ${i}`,
          observed_at: "2026-12-31T08:00:00Z",
        })),
      };
      await act(async () => {
        root.render(
          React.createElement(MemoryHolographicInspector, {
            entity: entityDetail,
            onClose: () => {},
            onJumpToEntity: () => {},
            onCopyName: () => {},
            onOpenSidePanel: () => {},
          }),
        );
      });
      const obsCards = Array.from(host.querySelectorAll<HTMLElement>("div")).filter(
        (el) => el.style.contentVisibility === "auto",
      );
      expect(obsCards.length).toBe(10);
      expect(obsCards[0]!.style.containIntrinsicSize).toBe("auto 84px");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("applies content-visibility: auto to collapsed DreamingPanel journals (> 8) and unlocks the expanded journal", async () => {
    const journals = Array.from({ length: 10 }, (_, i) => ({
      id: `j-${i}`,
      dream_date: `2026-12-${String(20 + (i % 10)).padStart(2, "0")}`,
      summary_snippet: `梦境摘要 ${i}`,
      stage_metrics: { scanned_items: 12, promoted_count: 3 },
    }));
    mockGetMemoryTiers.mockResolvedValue({
      l1_working: { conversations: 10 },
      l2_episodic: { daily_summaries: 5 },
      l3_core: { core_memories: 20 },
    });
    mockGetDreamJournals.mockResolvedValue({ journals });
    mockGetDreamJournal.mockResolvedValue({ report_markdown: "详细梦境报告" });
    mockGetCoreMemories.mockResolvedValue([]);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(React.createElement(DreamingPanel));
      });

      const initialCv = Array.from(host.querySelectorAll<HTMLElement>("div")).filter(
        (el) => el.style.contentVisibility === "auto",
      );
      expect(initialCv.length).toBe(10);

      // Click the first journal to expand it -> unlocked (9 remaining collapsed journals keep content-visibility: auto)
      const firstJournalBtn = initialCv[0]!.querySelector("button");
      expect(firstJournalBtn).not.toBeNull();
      await act(async () => {
        firstJournalBtn!.click();
      });

      const afterExpandCv = Array.from(host.querySelectorAll<HTMLElement>("div")).filter(
        (el) => el.style.contentVisibility === "auto",
      );
      expect(afterExpandCv.length).toBe(9);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
