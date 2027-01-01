"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  type TouchEventHandler,
  type WheelEventHandler,
} from "react";
import type { ConversationHandoffOrigin } from "@/lib/api-client";
import type { CachedAskState } from "@/lib/ask/cache";
import {
  consumeProgrammaticScrollTop,
  isProgrammaticScrollActive,
  markProgrammaticScroll,
  recordProgrammaticScrollTop,
} from "@/lib/ask/scroll-guard";
import type { PendingFollowUpInput } from "@/lib/ask/followups";
import { handoffModeLabel } from "@/lib/ask/git-review";
import type { Source, Turn } from "@/lib/ask/turns";
import {
  computeVirtualWindow,
  DEFAULT_KEEP_ALIVE_TAIL,
  DEFAULT_OVERSCAN_PX,
  estimateTurnHeight,
  hasPendingQuestionInTurn,
  resolveTurnScrollOffset,
  VIRTUALIZE_TURN_THRESHOLD,
} from "@/lib/ask/virtual-window";
import type { Translations } from "@/lib/i18n/zh-CN";
import { Icon } from "@/components/aurora/Icon";
import { AskTurnRow, ConnectedAskTurnRow, TurnSelectionStore } from "@/components/ask/AskTurnRow";
import { AskEmptyState } from "@/components/ask/AskEmptyState";
import {
  ActiveStreamingTurnBubble,
  type ActiveStreamingTurnStore,
} from "@/components/ask/ActiveStreamingTurnBubble";

const NO_OP = () => {};
const SCROLL_METRIC_STEP_PX = 48;

function initialTailWindow(): number {
  return typeof window !== "undefined" && window.innerWidth < 768 ? 8 : 10;
}

function readListGapPx(): number {
  return typeof window !== "undefined" && window.innerWidth < 640 ? 8 : 16;
}

interface ObservedSlotMeta {
  turnKey: string;
  turnIndex: number;
  applyIntrinsicHeight: boolean;
  deferOffscreenPaint: boolean;
}

interface MeasuredTurnSlotProps {
  turnKey: string;
  turnIndex: number;
  applyIntrinsicHeight: boolean;
  deferOffscreenPaint: boolean;
  intrinsicHeightPx: number;
  observeSlot: (el: HTMLDivElement, meta: ObservedSlotMeta) => void;
  unobserveSlot: (el: HTMLDivElement) => void;
  children: ReactNode;
}

const MeasuredTurnSlot = memo(function MeasuredTurnSlot({
  turnKey,
  turnIndex,
  applyIntrinsicHeight,
  deferOffscreenPaint,
  intrinsicHeightPx,
  observeSlot,
  unobserveSlot,
  children,
}: MeasuredTurnSlotProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    observeSlot(el, { turnKey, turnIndex, applyIntrinsicHeight, deferOffscreenPaint });
    return () => unobserveSlot(el);
  }, [turnKey, turnIndex, applyIntrinsicHeight, deferOffscreenPaint, observeSlot, unobserveSlot]);

  const slotStyle = useMemo(() => {
    if (deferOffscreenPaint) {
      return {
        contentVisibility: "auto" as const,
        containIntrinsicSize: `auto ${Math.max(56, Math.round(intrinsicHeightPx))}px`,
      };
    }
    return applyIntrinsicHeight ? { contain: "layout style" as const } : undefined;
  }, [deferOffscreenPaint, intrinsicHeightPx, applyIntrinsicHeight]);

  return (
    <div
      ref={slotRef}
      data-turn-index={turnIndex}
      data-virtual-mounted="true"
      className="min-w-0 max-w-full"
      style={slotStyle}
    >
      {children}
    </div>
  );
});

export interface AskMessageListProps {
  chatScrollRef: RefObject<HTMLDivElement | null>;
  bottomRef: RefObject<HTMLDivElement | null>;
  userScrolledAwayRef: MutableRefObject<boolean>;
  isUserInteractingRef: MutableRefObject<boolean>;
  pendingPrependAnchorRef: MutableRefObject<{ scrollHeight: number; scrollTop: number } | null>;
  streamingRef?: MutableRefObject<boolean>;
  programmaticScrollUntilRef?: MutableRefObject<number>;
  streamingTurnStore: ActiveStreamingTurnStore;
  getAskCache: () => CachedAskState | null;
  onScrollToBottom?: (instant?: boolean, force?: boolean) => void;

  turns: Turn[];
  staticTurns: Turn[];
  previewTurns: Turn[];
  totalTurns: number;
  hasMoreTurns: boolean;
  loadingMoreTurns: boolean;
  visibleTailCount: number;
  setVisibleTailCount: Dispatch<SetStateAction<number>>;
  activeConversationId: string | null;
  streaming: boolean;
  isReconnecting: boolean;
  selectTurnsMode: boolean;
  selectedTurnIndices: number[];
  sentFollowUps?: readonly PendingFollowUpInput[];
  sentFollowUpTexts: string[];
  handoffOrigin: ConversationHandoffOrigin | null;
  initialConvId: string | null;

  /** Optional target turn index to jump to and keep alive off-screen. */
  targetTurnIndex?: number | null;
  /** Optional extra global turn indices that must stay mounted off-screen. */
  pinnedTurnIndices?: readonly number[];
  /** Extra vertical buffer above/below the viewport kept mounted (default 900px). */
  overscanPx?: number;
  /** Trailing turns pinned alive at the bottom of the list (default 4). */
  keepAliveTailCount?: number;

  onTouchStart: TouchEventHandler<HTMLDivElement>;
  onTouchEnd: TouchEventHandler<HTMLDivElement>;
  onTouchCancel: TouchEventHandler<HTMLDivElement>;
  onWheel: WheelEventHandler<HTMLDivElement>;
  onOpenFromHistory: (id: string) => void;
  onPickEmptyPrompt?: (q: string) => void;
  onLoadAllHistoryTurns: () => void;
  onToggleSelectTurn: (index: number) => void;
  onSourcesClick: (sources: Source[]) => void;
  onSmartCompactAndRetry: (targetSid?: string) => void;
  onRetryLastTurn: () => void;
  onShareAssistantTurn: (index: number) => void;

  isZh: boolean;
  t: Translations;
}

export function AskMessageList({
  chatScrollRef,
  bottomRef,
  userScrolledAwayRef,
  isUserInteractingRef,
  pendingPrependAnchorRef,
  streamingRef,
  programmaticScrollUntilRef,
  streamingTurnStore,
  getAskCache,
  onScrollToBottom,
  turns,
  staticTurns,
  previewTurns,
  totalTurns,
  hasMoreTurns,
  loadingMoreTurns,
  visibleTailCount,
  setVisibleTailCount,
  activeConversationId,
  streaming,
  isReconnecting,
  selectTurnsMode,
  selectedTurnIndices,
  sentFollowUps,
  sentFollowUpTexts,
  handoffOrigin,
  initialConvId,
  targetTurnIndex = null,
  pinnedTurnIndices,
  overscanPx = DEFAULT_OVERSCAN_PX,
  keepAliveTailCount = DEFAULT_KEEP_ALIVE_TAIL,
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
  onWheel,
  onOpenFromHistory,
  onPickEmptyPrompt,
  onLoadAllHistoryTurns,
  onToggleSelectTurn,
  onSourcesClick,
  onSmartCompactAndRetry,
  onRetryLastTurn,
  onShareAssistantTurn,
  isZh,
  t,
}: AskMessageListProps) {
  const prevTurnsConvIdRef = useRef<string | null>(initialConvId);
  const lastScrollTopRef = useRef<number>(0);
  const localProgrammaticScrollUntilRef = useRef<number>(0);
  const effectiveProgrammaticScrollUntilRef = programmaticScrollUntilRef ?? localProgrammaticScrollUntilRef;
  const [showScrollBottom, setShowScrollBottom] = useState<boolean>(false);
  const showScrollBottomRef = useRef<boolean>(false);

  const turnsContainerRef = useRef<HTMLDivElement | null>(null);
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const [measuredState, setMeasuredState] = useState<{
    convId: string | null;
    heights: ReadonlyMap<string, number>;
  }>(() => ({ convId: initialConvId, heights: new Map() }));
  const measuredHeights = useMemo(
    () => (measuredState.convId === activeConversationId ? measuredState.heights : new Map<string, number>()),
    [measuredState, activeConversationId],
  );
  const heightRevisionRafRef = useRef<number>(0);
  const heightRevisionPendingRef = useRef<boolean>(false);
  const scrollMetricsRafRef = useRef<number>(0);
  const scrollMetricsPendingRef = useRef<boolean>(false);
  const [viewportMetrics, setViewportMetrics] = useState<{
    scrollTop: number;
    viewportHeight: number;
    listOffsetTop: number;
  }>({ scrollTop: 0, viewportHeight: 0, listOffsetTop: 0 });
  const viewportMetricsRef = useRef(viewportMetrics);

  // Reset reverse-progressive window & height cache whenever switching to a different conversation
  useEffect(() => {
    if (prevTurnsConvIdRef.current !== activeConversationId) {
      prevTurnsConvIdRef.current = activeConversationId;
      pendingPrependAnchorRef.current = null;
      measuredHeightsRef.current.clear();
      setVisibleTailCount(initialTailWindow());
    }
  }, [activeConversationId, pendingPrependAnchorRef, setVisibleTailCount]);

  useEffect(() => {
    return () => {
      if (heightRevisionPendingRef.current && heightRevisionRafRef.current) {
        cancelAnimationFrame(heightRevisionRafRef.current);
      }
      heightRevisionPendingRef.current = false;
      if (scrollMetricsPendingRef.current && scrollMetricsRafRef.current) {
        cancelAnimationFrame(scrollMetricsRafRef.current);
      }
      scrollMetricsPendingRef.current = false;
    };
  }, []);

  // Ensure a jumped-to target turn is included inside the active slice.
  useEffect(() => {
    if (targetTurnIndex === null || targetTurnIndex === undefined) return;
    if (targetTurnIndex < 0 || targetTurnIndex >= turns.length) return;
    const requiredTail = turns.length - targetTurnIndex + 4;
    if (visibleTailCount < requiredTail) {
      setVisibleTailCount(requiredTail);
    }
  }, [targetTurnIndex, turns.length, visibleTailCount, setVisibleTailCount]);

  const visibleTurnStart = selectTurnsMode ? 0 : Math.max(0, turns.length - visibleTailCount);
  const hiddenEarlierCount = visibleTurnStart;
  const visibleSlice = useMemo(
    () => (visibleTurnStart > 0 ? turns.slice(visibleTurnStart) : turns),
    [turns, visibleTurnStart],
  );
  const convKeyPrefix = activeConversationId || "new";

  const stableKeys = useMemo(
    () =>
      visibleSlice.map((turn, offset) => {
        const i = visibleTurnStart + offset;
        return `${convKeyPrefix}-${
          turn.id || (turn.created_at ? `${turn.role}-${turn.created_at}-${i}` : `turn-${i}`)
        }`;
      }),
    [convKeyPrefix, visibleSlice, visibleTurnStart],
  );

  const readScrollMetrics = useCallback(() => {
    const scrollEl = chatScrollRef.current;
    if (!scrollEl) return null;
    const listEl = turnsContainerRef.current;
    let listOffsetTop = 0;
    if (listEl) {
      const scrollRect = scrollEl.getBoundingClientRect();
      const listRect = listEl.getBoundingClientRect();
      // In environments where layout rects are real, compute exact offset relative to scroll content top
      if (scrollRect.height > 0 || listRect.top !== 0 || scrollRect.top !== 0) {
        listOffsetTop = Math.max(0, Math.round(listRect.top - scrollRect.top + scrollEl.scrollTop));
      } else {
        listOffsetTop = listEl.offsetTop || 0;
      }
    }
    return {
      scrollTop: Math.max(0, scrollEl.scrollTop),
      viewportHeight: Math.max(0, scrollEl.clientHeight),
      listOffsetTop,
    };
  }, [chatScrollRef]);

  const commitViewportMetrics = useCallback(
    (force = false) => {
      const next = readScrollMetrics();
      if (!next) return;
      const prev = viewportMetricsRef.current;
      const topBoundaryCrossed = (next.scrollTop <= SCROLL_METRIC_STEP_PX) !== (prev.scrollTop <= SCROLL_METRIC_STEP_PX);
      const changed =
        force ||
        topBoundaryCrossed ||
        Math.abs(next.scrollTop - prev.scrollTop) >= SCROLL_METRIC_STEP_PX ||
        Math.abs(next.viewportHeight - prev.viewportHeight) >= 16 ||
        Math.abs(next.listOffsetTop - prev.listOffsetTop) >= 16;
      if (changed) {
        viewportMetricsRef.current = next;
        setViewportMetrics(next);
      }
    },
    [readScrollMetrics],
  );

  const measureCtxRef = useRef({
    activeConversationId,
    visibleTurnStart,
    visibleSlice,
    chatScrollRef,
    userScrolledAwayRef,
    pendingPrependAnchorRef,
    isUserInteractingRef,
    streamingRef,
    streaming,
    getAskCache,
  });
  useLayoutEffect(() => {
    measureCtxRef.current = {
      activeConversationId,
      visibleTurnStart,
      visibleSlice,
      chatScrollRef,
      userScrolledAwayRef,
      pendingPrependAnchorRef,
      isUserInteractingRef,
      streamingRef,
      streaming,
      getAskCache,
    };
  });

  // Measure viewport on mount and follow content growth / container shrink (e.g. mobile keyboard)
  // directly inside AskMessageList so empty-state -> message-list transitions never orphan the observer.
  useLayoutEffect(() => {
    const raf = requestAnimationFrame(() => commitViewportMetrics(true));
    const scrollEl = chatScrollRef.current;
    if (!scrollEl || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(raf);
    }
    let prevHeight = scrollEl.clientHeight;
    let prevScrollHeight = scrollEl.scrollHeight;
    lastScrollTopRef.current = scrollEl.scrollTop;
    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      commitViewportMetrics(false);
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        const el = chatScrollRef.current;
        if (!el) return;
        const h = el.clientHeight;
        const nextScrollHeight = el.scrollHeight;
        const shrunk = prevHeight - h;
        const grew = nextScrollHeight > prevScrollHeight;
        const distBefore = prevScrollHeight - el.scrollTop - prevHeight;
        prevHeight = h;
        prevScrollHeight = nextScrollHeight;
        const ctx = measureCtxRef.current;
        if (ctx.isUserInteractingRef.current || ctx.pendingPrependAnchorRef.current) return;
        const isStreamingNow = Boolean(ctx.streamingRef?.current || ctx.streaming);
        if (!ctx.userScrolledAwayRef.current && (isStreamingNow || distBefore < 48)) {
          const maxTop = nextScrollHeight - h;
          if (maxTop > 0 && (maxTop - el.scrollTop > 1 || (grew && el.scrollTop < nextScrollHeight))) {
            markProgrammaticScroll(el, effectiveProgrammaticScrollUntilRef);
            el.scrollTop = nextScrollHeight;
            lastScrollTopRef.current = el.scrollTop;
            recordProgrammaticScrollTop(el, el.scrollTop);
            const cache = ctx.getAskCache();
            if (cache) cache.scrollTop = el.scrollTop;
          }
          return;
        }
        if (shrunk > 0) {
          markProgrammaticScroll(el, effectiveProgrammaticScrollUntilRef);
          el.scrollTop += shrunk;
          lastScrollTopRef.current = el.scrollTop;
          recordProgrammaticScrollTop(el, el.scrollTop);
        }
      });
    });
    ro.observe(scrollEl);
    const content = scrollEl.firstElementChild;
    if (content) ro.observe(content);
    const turnsEl = turnsContainerRef.current;
    if (turnsEl && turnsEl !== content) ro.observe(turnsEl);
    return () => {
      cancelAnimationFrame(raf);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
    };
  }, [chatScrollRef, commitViewportMetrics, activeConversationId, effectiveProgrammaticScrollUntilRef]);

  const turnHeights = useMemo(() => {
    return visibleSlice.map((turn, offset) => {
      const key = stableKeys[offset]!;
      const measured = measuredHeights.get(key);
      return measured !== undefined ? measured : estimateTurnHeight(turn);
    });
  }, [visibleSlice, stableKeys, measuredHeights]);

  const pinnedLocalIndices = useMemo(() => {
    const pinned: number[] = [];
    if (targetTurnIndex !== null && targetTurnIndex !== undefined) {
      const local = targetTurnIndex - visibleTurnStart;
      if (local >= 0 && local < visibleSlice.length) pinned.push(local);
    }
    if (pinnedTurnIndices?.length) {
      for (const globalIdx of pinnedTurnIndices) {
        const local = globalIdx - visibleTurnStart;
        if (local >= 0 && local < visibleSlice.length) pinned.push(local);
      }
    }
    if (streaming && visibleSlice.length > 0) {
      pinned.push(visibleSlice.length - 1);
    }
    for (let offset = 0; offset < visibleSlice.length; offset++) {
      if (hasPendingQuestionInTurn(visibleSlice[offset]!)) {
        pinned.push(offset);
      }
    }
    return pinned;
  }, [targetTurnIndex, pinnedTurnIndices, streaming, visibleSlice, visibleTurnStart]);

  const gapPx = readListGapPx();

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        heights: turnHeights,
        gapPx,
        scrollTop: viewportMetrics.scrollTop,
        viewportHeight: viewportMetrics.viewportHeight,
        listOffsetTop: viewportMetrics.listOffsetTop,
        overscanPx,
        keepAliveTailCount,
        pinnedLocalIndices,
        virtualizeThreshold: VIRTUALIZE_TURN_THRESHOLD,
      }),
    [
      turnHeights,
      gapPx,
      viewportMetrics.scrollTop,
      viewportMetrics.viewportHeight,
      viewportMetrics.listOffsetTop,
      overscanPx,
      keepAliveTailCount,
      pinnedLocalIndices,
    ],
  );

  // Scroll smoothly/precisely to a requested target turn anchor once it is in the active slice
  const lastScrolledTargetRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (targetTurnIndex === null || targetTurnIndex === undefined) {
      lastScrolledTargetRef.current = null;
      return;
    }
    if (lastScrolledTargetRef.current === targetTurnIndex) return;
    const local = targetTurnIndex - visibleTurnStart;
    if (local < 0 || local >= visibleSlice.length) return;
    const scrollEl = chatScrollRef.current;
    if (!scrollEl) return;
    lastScrolledTargetRef.current = targetTurnIndex;

    const targetScrollTop = resolveTurnScrollOffset(
      virtualWindow.offsets,
      turnHeights,
      local,
      viewportMetricsRef.current.listOffsetTop,
      scrollEl.clientHeight || viewportMetricsRef.current.viewportHeight,
    );
    userScrolledAwayRef.current = true;
    scrollEl.scrollTop = targetScrollTop;
    const raf = requestAnimationFrame(() => commitViewportMetrics(true));
    return () => cancelAnimationFrame(raf);
  }, [
    targetTurnIndex,
    visibleTurnStart,
    visibleSlice.length,
    virtualWindow.offsets,
    turnHeights,
    chatScrollRef,
    userScrolledAwayRef,
    commitViewportMetrics,
  ]);

  // Single shared ResizeObserver for all mounted turn rows in this list (eliminates N*2 observers
  // and enforces strict two-phase read-then-write batching to prevent layout thrashing).
  const slotMetaMapRef = useRef<Map<Element, ObservedSlotMeta>>(new Map());
  const sharedRowObserverRef = useRef<ResizeObserver | null>(null);

  const getSharedRowObserver = useCallback((): ResizeObserver | null => {
    if (typeof ResizeObserver === "undefined") return null;
    if (!sharedRowObserverRef.current) {
      sharedRowObserverRef.current = new ResizeObserver((entries) => {
        const ctx = measureCtxRef.current;
        const cache = measuredHeightsRef.current;
        const scrollEl = ctx.chatScrollRef.current;
        const canAnchorScroll = Boolean(
          scrollEl &&
            ctx.userScrolledAwayRef.current &&
            !ctx.pendingPrependAnchorRef.current &&
            !ctx.isUserInteractingRef.current,
        );

        // Phase 1 (reads only): collect entry sizes, compute height deltas & total scrollDelta
        let scrollTopRect: number | null = null;
        let totalScrollDelta = 0;
        let heightsChanged = false;
        const intrinsicWrites: Array<{
          slotEl: HTMLDivElement;
          rowEl: HTMLElement | null;
          height: number;
          applyIntrinsicHeight: boolean;
          deferOffscreenPaint: boolean;
        }> = [];

        for (const entry of entries) {
          const el = entry.target as HTMLDivElement;
          const meta = slotMetaMapRef.current.get(el);
          if (!meta) continue;
          const raw =
            entry.borderBoxSize?.[0]?.blockSize ??
            entry.contentRect?.height ??
            el.getBoundingClientRect().height ??
            0;
          const rounded = Math.round(raw);
          if (rounded <= 0) continue;

          const prevMeasured = cache.get(meta.turnKey);
          if (prevMeasured === undefined || Math.abs(prevMeasured - rounded) >= 1) {
            const localIdx = meta.turnIndex - ctx.visibleTurnStart;
            const prevHeight =
              prevMeasured ??
              (localIdx >= 0 && localIdx < ctx.visibleSlice.length
                ? estimateTurnHeight(ctx.visibleSlice[localIdx]!)
                : rounded);
            const delta = rounded - prevHeight;
            cache.set(meta.turnKey, rounded);
            heightsChanged = true;

            if (canAnchorScroll && scrollEl && Math.abs(delta) >= 2) {
              if (scrollTopRect === null) {
                scrollTopRect = scrollEl.getBoundingClientRect().top;
              }
              if (el.getBoundingClientRect().top < scrollTopRect) {
                totalScrollDelta += delta;
              }
            }
          }

          if ((meta.applyIntrinsicHeight || meta.deferOffscreenPaint) && rounded > 20) {
            const rowEl = meta.applyIntrinsicHeight ? (el.firstElementChild as HTMLElement | null) : null;
            intrinsicWrites.push({
              slotEl: el,
              rowEl,
              height: rounded,
              applyIntrinsicHeight: meta.applyIntrinsicHeight,
              deferOffscreenPaint: meta.deferOffscreenPaint,
            });
          }
        }

        // Phase 2 (writes only): apply containIntrinsicSize/containIntrinsicBlockSize styles and a single scrollTop compensation
        for (const { slotEl, rowEl, height, applyIntrinsicHeight, deferOffscreenPaint } of intrinsicWrites) {
          if (applyIntrinsicHeight && rowEl) {
            const nextValue = `${height}px`;
            if (rowEl.style.containIntrinsicBlockSize !== nextValue) {
              rowEl.style.containIntrinsicBlockSize = nextValue;
            }
          }
          if (deferOffscreenPaint) {
            const nextSlotSize = `auto ${height}px`;
            if (slotEl.style.containIntrinsicSize !== nextSlotSize) {
              slotEl.style.containIntrinsicSize = nextSlotSize;
            }
          }
        }
        if (scrollEl && Math.abs(totalScrollDelta) >= 2) {
          scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + totalScrollDelta);
        }

        if (heightsChanged && ctx.visibleSlice.length >= VIRTUALIZE_TURN_THRESHOLD && !heightRevisionPendingRef.current) {
          heightRevisionPendingRef.current = true;
          heightRevisionRafRef.current = requestAnimationFrame(() => {
            heightRevisionPendingRef.current = false;
            heightRevisionRafRef.current = 0;
            setMeasuredState({
              convId: measureCtxRef.current.activeConversationId,
              heights: new Map(measuredHeightsRef.current),
            });
          });
        }
      });
    }
    return sharedRowObserverRef.current;
  }, []);

  const observeSlot = useCallback(
    (el: HTMLDivElement, meta: ObservedSlotMeta) => {
      const alreadyTracked = slotMetaMapRef.current.has(el);
      slotMetaMapRef.current.set(el, meta);
      if (!alreadyTracked) {
        getSharedRowObserver()?.observe(el);
      }
    },
    [getSharedRowObserver],
  );

  const unobserveSlot = useCallback((el: HTMLDivElement) => {
    slotMetaMapRef.current.delete(el);
    sharedRowObserverRef.current?.unobserve(el);
  }, []);

  useEffect(() => {
    const metaMap = slotMetaMapRef.current;
    return () => {
      sharedRowObserverRef.current?.disconnect();
      sharedRowObserverRef.current = null;
      metaMap.clear();
    };
  }, []);

  const expandEarlierLocalTurns = useCallback(
    (step = 12) => {
      const el = chatScrollRef.current;
      if (el) {
        pendingPrependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
      }
      setVisibleTailCount((prev) => prev + step);
    },
    [chatScrollRef, pendingPrependAnchorRef, setVisibleTailCount],
  );

  // Keep reading position pinned when earlier turns prepend above the viewport
  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current;
    if (!anchor) return;
    pendingPrependAnchorRef.current = null;
    const el = chatScrollRef.current;
    if (!el) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta;
    }
    const raf = requestAnimationFrame(() => commitViewportMetrics(true));
    return () => cancelAnimationFrame(raf);
  }, [visibleTurnStart, chatScrollRef, pendingPrependAnchorRef, commitViewportMetrics]);

  // If the initial tail turns are very short and don't fill the viewport yet, automatically reveal more
  useEffect(() => {
    if (hiddenEarlierCount <= 0) return;
    const el = chatScrollRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      if (el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 240) {
        setVisibleTailCount((prev) => prev + 8);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [hiddenEarlierCount, turns.length, activeConversationId, chatScrollRef, setVisibleTailCount]);

  const [turnSelectionStore] = useState(() => new TurnSelectionStore());
  useEffect(() => {
    turnSelectionStore.update(selectTurnsMode, selectedTurnIndices);
  }, [turnSelectionStore, selectTurnsMode, selectedTurnIndices]);

  const renderedPreview = useMemo(
    () =>
      previewTurns.map((turn, i) => (
        <AskTurnRow
          key={`preview-${turn.role}-${turn.created_at || ""}-${i}`}
          turn={turn}
          index={i}
          prevUser={
            turn.role === "assistant" && i > 0 && previewTurns[i - 1]?.role === "user"
              ? previewTurns[i - 1]
              : undefined
          }
          isLast={false}
          isNearEnd={false}
          streaming={false}
          isReconnecting={false}
          selectMode={false}
          selected={false}
          onToggleSelect={NO_OP}
          onSourcesClick={onSourcesClick}
          onSmartCompactAndRetry={onSmartCompactAndRetry}
          t={t}
        />
      )),
    [previewTurns, onSourcesClick, onSmartCompactAndRetry, t],
  );

  const renderedTurns = useMemo(() => {
    const { virtualized, mountedIndices } = virtualWindow;
    return visibleSlice.map((turn, offset) => {
      const i = visibleTurnStart + offset;
      const stableKey = stableKeys[offset]!;
      const isMounted = !virtualized || mountedIndices.has(offset);

      if (!isMounted) {
        const placeholderHeight = Math.max(56, Math.round(turnHeights[offset] || estimateTurnHeight(turn)));
        return (
          <div
            key={stableKey}
            data-turn-index={i}
            data-virtual-placeholder="true"
            aria-hidden="true"
            style={{
              height: `${placeholderHeight}px`,
              minHeight: `${placeholderHeight}px`,
              contain: "strict",
            }}
          />
        );
      }

      const prevUser =
        turn.role === "assistant" && i > 0 && turns[i - 1]?.role === "user" ? turns[i - 1] : undefined;
      const isLast = i === turns.length - 1;
      const isNearEnd = i >= turns.length - 3;
      const isPinnedTurn =
        i === targetTurnIndex ||
        Boolean(pinnedTurnIndices?.includes(i)) ||
        hasPendingQuestionInTurn(turn);
      const deferOffscreenPaint = !isNearEnd && !(isLast && streaming) && !isPinnedTurn;
      const intrinsicHeightPx = Math.max(56, Math.round(turnHeights[offset] || estimateTurnHeight(turn)));
      const row = (
        <ConnectedAskTurnRow
          selectionStore={turnSelectionStore}
          turn={turn}
          index={i}
          prevUser={prevUser}
          isLast={isLast}
          isNearEnd={isNearEnd}
          virtualized={virtualized}
          streaming={isLast && streaming}
          isReconnecting={isLast && isReconnecting}
          onToggleSelect={onToggleSelectTurn}
          onSourcesClick={onSourcesClick}
          onSmartCompactAndRetry={onSmartCompactAndRetry}
          onRetry={onRetryLastTurn}
          onShareTurn={onShareAssistantTurn}
          t={t}
        />
      );

      return (
        <MeasuredTurnSlot
          key={stableKey}
          turnKey={stableKey}
          turnIndex={i}
          applyIntrinsicHeight={!virtualized && !isNearEnd}
          deferOffscreenPaint={deferOffscreenPaint}
          intrinsicHeightPx={intrinsicHeightPx}
          observeSlot={observeSlot}
          unobserveSlot={unobserveSlot}
        >
          {row}
        </MeasuredTurnSlot>
      );
    });
  }, [
    virtualWindow,
    visibleSlice,
    visibleTurnStart,
    stableKeys,
    turnHeights,
    turns,
    targetTurnIndex,
    pinnedTurnIndices,
    streaming,
    isReconnecting,
    turnSelectionStore,
    onSourcesClick,
    onSmartCompactAndRetry,
    onRetryLastTurn,
    onToggleSelectTurn,
    onShareAssistantTurn,
    observeSlot,
    unobserveSlot,
    t,
  ]);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={chatScrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const cache = getAskCache();
          if (cache) {
            cache.scrollTop = el.scrollTop;
          }
          const st = el.scrollTop;
          const syncedProgrammaticTop = consumeProgrammaticScrollTop(el);
          const prevTop = syncedProgrammaticTop !== undefined ? syncedProgrammaticTop : lastScrollTopRef.current;
          lastScrollTopRef.current = st;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const shouldShow = dist > 140;
          if (shouldShow !== showScrollBottomRef.current) {
            showScrollBottomRef.current = shouldShow;
            setShowScrollBottom(shouldShow);
          }
          // Re-engage auto-follow seamlessly near the bottom; only pause auto-follow outside the
          // programmatic scroll guard window when the user clearly moves upward away from the bottom,
          // preventing content expansion, casual taps, or iOS overscroll bounce from disabling follow.
          const inProgrammaticGuard = isProgrammaticScrollActive(el, effectiveProgrammaticScrollUntilRef);
          if (dist <= 48) {
            userScrolledAwayRef.current = false;
          } else if (
            !inProgrammaticGuard &&
            dist > 96 &&
            (st < prevTop - 4 || (isUserInteractingRef.current && st <= prevTop - 2))
          ) {
            userScrolledAwayRef.current = true;
          }
          // Update bidirectional virtualization window (coalesced per animation frame)
          if (visibleSlice.length >= VIRTUALIZE_TURN_THRESHOLD && !scrollMetricsPendingRef.current) {
            scrollMetricsPendingRef.current = true;
            scrollMetricsRafRef.current = requestAnimationFrame(() => {
              scrollMetricsPendingRef.current = false;
              scrollMetricsRafRef.current = 0;
              commitViewportMetrics(false);
            });
          }
          // Reveal earlier already-fetched turns seamlessly as the user scrolls toward the top
          if (
            hiddenEarlierCount > 0 &&
            st < 1000 &&
            !pendingPrependAnchorRef.current &&
            (userScrolledAwayRef.current || isUserInteractingRef.current || st < prevTop - 2)
          ) {
            expandEarlierLocalTurns(12);
          }
        }}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        onWheel={onWheel}
        className="flex-1 overflow-y-auto ask-gutter-x pt-1.5 pb-2 sm:pt-4 sm:pb-2 select-text"
        style={{
          overscrollBehaviorY: "contain",
          touchAction: "pan-y",
          userSelect: "text",
          WebkitUserSelect: "text",
        }}
      >
        <div
          className="ask-content-column space-y-2 sm:space-y-4 select-text"
          data-empty={(turns.length === 0 && previewTurns.length === 0 && !handoffOrigin && !streaming) || undefined}
          style={{ userSelect: "text", WebkitUserSelect: "text" }}
        >
          {handoffOrigin && (
            <div className="px-3 py-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex flex-wrap items-center justify-between gap-2 text-[12px]">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Icon name="arrow_right" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
                <span className="text-[var(--aurora-fg2)] truncate">
                  {isZh
                    ? `移交自《${handoffOrigin.title || "前序会话"}》（${handoffModeLabel(handoffOrigin.execution_mode, true)}）`
                    : `Handed off from "${handoffOrigin.title || "Previous thread"}" (${handoffModeLabel(handoffOrigin.execution_mode, false)})`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenFromHistory(handoffOrigin.conversation_id)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-semibold text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] cursor-pointer shrink-0"
                style={{ border: "1px solid color-mix(in srgb, var(--aurora-accent) 28%, transparent)" }}
              >
                <Icon name="arrow_left" size={11.5} />
                <span>{isZh ? "返回原会话" : "Open source"}</span>
              </button>
            </div>
          )}

          {onPickEmptyPrompt && !streaming && turns.length === 0 && previewTurns.length === 0 && (
            <AskEmptyState onPick={onPickEmptyPrompt} />
          )}

          {previewTurns.length > 0 && (
            <div className="flex flex-col gap-2 sm:gap-4 max-w-full min-w-0">
              <div className="text-center text-xs text-[var(--aurora-fg4)] py-1">
                {isZh
                  ? `会话最近 ${previewTurns.length} 条消息（仅供查看，不算在本对话里）`
                  : `The session's latest ${previewTurns.length} messages (preview only, not part of this conversation)`}
              </div>
              {renderedPreview}
              {turns.length > 0 && <div className="border-t border-[var(--aurora-border)] my-1" />}
            </div>
          )}

          {/* Conversation turns list (bidirectionally virtualized when long) */}
          <div
            ref={turnsContainerRef}
            data-virtualized={virtualWindow.virtualized ? "true" : "false"}
            data-mounted-turns={virtualWindow.mountedIndices.size}
            data-total-slice-turns={visibleSlice.length}
            className="flex flex-col gap-2 sm:gap-4 max-w-full min-w-0"
          >
            {hiddenEarlierCount > 0 && (
              <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
                <button
                  type="button"
                  onClick={() => expandEarlierLocalTurns(16)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "6px 14px",
                    borderRadius: 16,
                    fontSize: 12,
                    color: "var(--aurora-fg2)",
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    cursor: "pointer",
                    transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.15s ease",
                  }}
                >
                  <Icon name="clock" size={13} />
                  <span>
                    {isZh
                      ? `展开更早消息 (上方还有 ${hiddenEarlierCount + Math.max(0, totalTurns - turns.length)} 条)`
                      : `Show earlier messages (${hiddenEarlierCount + Math.max(0, totalTurns - turns.length)} more)`}
                  </span>
                </button>
              </div>
            )}
            {hiddenEarlierCount === 0 && hasMoreTurns && (
              <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
                <button
                  type="button"
                  onClick={onLoadAllHistoryTurns}
                  disabled={loadingMoreTurns}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12px] text-[var(--aurora-fg2)] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors enabled:cursor-pointer enabled:hover:border-[var(--aurora-accent)] enabled:hover:text-[var(--aurora-accent)] disabled:cursor-default disabled:opacity-70"
                >
                  {loadingMoreTurns ? (
                    <>
                      <Icon name="refresh" size={13} className="animate-spin" />
                      <span>{isZh ? "正在加载更早历史..." : "Loading earlier history..."}</span>
                    </>
                  ) : (
                    <>
                      <Icon name="clock" size={13} />
                      <span>
                        {isZh
                          ? `加载更早的历史记录 (${totalTurns > turns.length ? `${totalTurns - turns.length} 条` : "全部"})`
                          : `Load earlier history (${totalTurns > turns.length ? `${totalTurns - turns.length} more` : "all"})`}
                      </span>
                    </>
                  )}
                </button>
              </div>
            )}
            {renderedTurns}
            <ActiveStreamingTurnBubble
              store={streamingTurnStore}
              index={staticTurns.length}
              isReconnecting={isReconnecting}
              prevUserCreatedAt={
                staticTurns.length > 0 && staticTurns[staticTurns.length - 1]?.role === "user"
                  ? staticTurns[staticTurns.length - 1].created_at
                  : undefined
              }
              prevUserContent={
                staticTurns.length > 0 && staticTurns[staticTurns.length - 1]?.role === "user"
                  ? staticTurns[staticTurns.length - 1].content
                  : undefined
              }
              onSourcesClick={onSourcesClick}
              onSmartCompactAndRetry={onSmartCompactAndRetry}
              onShareTurn={onShareAssistantTurn}
              pendingFollowUps={sentFollowUps ?? sentFollowUpTexts}
              t={t}
            />
          </div>
        </div>
        <div ref={bottomRef} style={{ height: 1, minHeight: 1, overflow: "hidden", pointerEvents: "none" }} />
      </div>

      {/* 回到底部悬浮快捷键 */}
      {showScrollBottom && (turns.length > 0 || streaming) && (
        <button
          type="button"
          onClick={() => {
            userScrolledAwayRef.current = false;
            isUserInteractingRef.current = false;
            const el = chatScrollRef.current;
            if (el) {
              markProgrammaticScroll(el, effectiveProgrammaticScrollUntilRef, 240);
              el.scrollTop = el.scrollHeight;
              lastScrollTopRef.current = el.scrollTop;
              recordProgrammaticScrollTop(el, el.scrollTop);
              const cache = getAskCache();
              if (cache) cache.scrollTop = el.scrollTop;
            }
            showScrollBottomRef.current = false;
            setShowScrollBottom(false);
            onScrollToBottom?.(true, true);
          }}
          className="absolute bottom-4 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold shadow-xl transition-[background-color,border-color,color,transform,opacity] duration-150 hover:scale-105 active:scale-95 cursor-pointer"
          style={{
            right: "var(--ask-gutter, 16px)",
            background: "var(--aurora-surface-solid)",
            border: "1px solid var(--aurora-border-strong)",
            color: "var(--aurora-accent)",
            boxShadow: "0 4px 16px rgba(0,0,0,0.16)",
          }}
        >
          <Icon name="arrow_down" size={13} />
          <span>{streaming ? (isZh ? "最新输出" : "Latest") : isZh ? "回到底部" : "Bottom"}</span>
        </button>
      )}
    </div>
  );
}
