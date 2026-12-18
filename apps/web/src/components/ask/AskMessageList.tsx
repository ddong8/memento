"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  type TouchEventHandler,
  type WheelEventHandler,
} from "react";
import type { ConversationHandoffOrigin } from "@/lib/api-client";
import type { CachedAskState } from "@/lib/ask/cache";
import { handoffModeLabel } from "@/lib/ask/git-review";
import type { Source, Turn } from "@/lib/ask/turns";
import type { Translations } from "@/lib/i18n/zh-CN";
import { Icon } from "@/components/aurora/Icon";
import { AskTurnRow, ConnectedAskTurnRow, TurnSelectionStore } from "@/components/ask/AskTurnRow";
import { AskEmptyState } from "@/components/ask/AskEmptyState";
import {
  ActiveStreamingTurnBubble,
  type ActiveStreamingTurnStore,
} from "@/components/ask/ActiveStreamingTurnBubble";

const NO_OP = () => {};

function initialTailWindow(): number {
  return typeof window !== "undefined" && window.innerWidth < 768 ? 8 : 10;
}

export interface AskMessageListProps {
  chatScrollRef: RefObject<HTMLDivElement | null>;
  bottomRef: RefObject<HTMLDivElement | null>;
  userScrolledAwayRef: MutableRefObject<boolean>;
  isUserInteractingRef: MutableRefObject<boolean>;
  pendingPrependAnchorRef: MutableRefObject<{ scrollHeight: number; scrollTop: number } | null>;
  streamingTurnStore: ActiveStreamingTurnStore;
  getAskCache: () => CachedAskState | null;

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
  sentFollowUpTexts: string[];
  handoffOrigin: ConversationHandoffOrigin | null;
  initialConvId: string | null;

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
  streamingTurnStore,
  getAskCache,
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
  sentFollowUpTexts,
  handoffOrigin,
  initialConvId,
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
  const [showScrollBottom, setShowScrollBottom] = useState<boolean>(false);
  const showScrollBottomRef = useRef<boolean>(false);

  // Reset reverse-progressive window whenever switching to a different conversation
  useEffect(() => {
    if (prevTurnsConvIdRef.current !== activeConversationId) {
      prevTurnsConvIdRef.current = activeConversationId;
      pendingPrependAnchorRef.current = null;
      setVisibleTailCount(initialTailWindow());
    }
  }, [activeConversationId, pendingPrependAnchorRef, setVisibleTailCount]);

  const visibleTurnStart = selectTurnsMode ? 0 : Math.max(0, turns.length - visibleTailCount);
  const hiddenEarlierCount = visibleTurnStart;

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
  }, [visibleTurnStart, chatScrollRef, pendingPrependAnchorRef]);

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
    const slice = visibleTurnStart > 0 ? turns.slice(visibleTurnStart) : turns;
    const convKeyPrefix = activeConversationId || "new";
    return slice.map((turn, offset) => {
      const i = visibleTurnStart + offset;
      const prevUser =
        turn.role === "assistant" && i > 0 && turns[i - 1]?.role === "user" ? turns[i - 1] : undefined;
      const stableKey = `${convKeyPrefix}-${
        turn.id || (turn.created_at ? `${turn.role}-${turn.created_at}-${i}` : `turn-${i}`)
      }`;
      const isLast = i === turns.length - 1;
      return (
        <ConnectedAskTurnRow
          key={stableKey}
          selectionStore={turnSelectionStore}
          turn={turn}
          index={i}
          prevUser={prevUser}
          isLast={isLast}
          isNearEnd={i >= turns.length - 3}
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
    });
  }, [
    activeConversationId,
    turns,
    visibleTurnStart,
    streaming,
    isReconnecting,
    turnSelectionStore,
    onSourcesClick,
    onSmartCompactAndRetry,
    onRetryLastTurn,
    onToggleSelectTurn,
    onShareAssistantTurn,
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
          const prevTop = lastScrollTopRef.current;
          lastScrollTopRef.current = st;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const shouldShow = dist > 180;
          if (shouldShow !== showScrollBottomRef.current) {
            showScrollBottomRef.current = shouldShow;
            setShowScrollBottom(shouldShow);
          }
          // Away from the bottom only when the user moved it (wheel/touch, or the view went up: scrollbar,
          // keys); our own scrolls only go down, and content growing doesn't scroll at all.
          if (dist < 20) {
            userScrolledAwayRef.current = false;
          } else if (dist > 80 && (isUserInteractingRef.current || st < prevTop - 2)) {
            userScrolledAwayRef.current = true;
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

          {/* Conversation turns list */}
          <div className="flex flex-col gap-2 sm:gap-4 max-w-full min-w-0">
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
                    transition: "all 0.15s ease",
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
              pendingFollowUps={sentFollowUpTexts}
              t={t}
            />
          </div>
        </div>
        <div ref={bottomRef} style={{ height: 1, minHeight: 1, overflow: "hidden", pointerEvents: "none" }} />
      </div>

      {/* 回到底部悬浮快捷键 */}
      {showScrollBottom && turns.length > 0 && (
        <button
          type="button"
          onClick={() => {
            userScrolledAwayRef.current = false;
            isUserInteractingRef.current = false;
            chatScrollRef.current?.scrollTo({ top: chatScrollRef.current.scrollHeight, behavior: "smooth" });
          }}
          className="absolute bottom-4 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold shadow-xl transition-all transform hover:scale-105 cursor-pointer"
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
