"use client";

import { memo, useEffect, useRef, useSyncExternalStore } from "react";

import { Icon } from "@/components/aurora/Icon";
import { AssistantBubble, UserBubble, type AssistantBubbleProps } from "@/components/ask/bubbles";
import type { Turn } from "@/lib/ask/turns";

/** External store so toggling multi-select checkboxes only re-renders the toggled turn row. */
export class TurnSelectionStore {
  private selectMode = false;
  private selected = new Set<number>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  update(selectMode: boolean, indices: readonly number[]) {
    const next = selectMode ? new Set(indices) : new Set<number>();
    if (this.selectMode === selectMode && next.size === this.selected.size) {
      let same = true;
      for (const n of next) {
        if (!this.selected.has(n)) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.selectMode = selectMode;
    this.selected = next;
    for (const l of this.listeners) l();
  }

  /** 0 = not in select mode, 1 = select mode unselected, 2 = select mode selected */
  rowState(index: number): 0 | 1 | 2 {
    if (!this.selectMode) return 0;
    return this.selected.has(index) ? 2 : 1;
  }
}

export interface AskTurnRowProps {
  turn: Turn;
  /** Index in the conversation's turns */
  index: number;
  /** The question this reply answers (the turn before it, when that is the user's) */
  prevUser?: Turn;
  isLast: boolean;
  /** Among the last three: drawn always; earlier rows let the browser skip off-screen layout */
  isNearEnd: boolean;
  streaming: boolean;
  isReconnecting: boolean;
  selectMode: boolean;
  selected: boolean;
  onToggleSelect: (index: number) => void;
  onSourcesClick: AssistantBubbleProps["onSourcesClick"];
  onSmartCompactAndRetry: AssistantBubbleProps["onSmartCompactAndRetry"];
  onRetry?: () => void;
  onShareTurn?: (index: number) => void;
  t: AssistantBubbleProps["t"];
}

/** One turn of the conversation: the user's bubble or the reply, with its checkbox while picking turns to share. */
export const AskTurnRow = memo(function AskTurnRow({
  turn,
  index,
  prevUser,
  isLast,
  isNearEnd,
  streaming,
  isReconnecting,
  selectMode,
  selected,
  onToggleSelect,
  onSourcesClick,
  onSmartCompactAndRetry,
  onRetry,
  onShareTurn,
  t,
}: AskTurnRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);

  // Measure real rendered height and write back to contain-intrinsic-block-size so
  // content-visibility: auto rows never cause scrollbar jump when scrolling rapidly upward.
  useEffect(() => {
    const el = rowRef.current;
    if (!el || isNearEnd || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.borderBoxSize?.[0]?.blockSize ?? entries[0]?.contentRect?.height ?? 0;
      if (h > 20) {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          el.style.containIntrinsicBlockSize = `${Math.round(h)}px`;
        });
      }
    });
    ro.observe(el);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [isNearEnd]);

  return (
    <div
      ref={rowRef}
      className={selectMode ? "flex items-start gap-2.5 my-1.5 transition-colors group/turn-row" : ""}
      style={!isNearEnd ? { contentVisibility: "auto", containIntrinsicSize: "0 140px" } : undefined}
    >
      {selectMode && (
        <div
          onClick={() => onToggleSelect(index)}
          className="memento-touch-target pt-2 sm:pt-3 shrink-0 cursor-pointer select-none flex items-center justify-center min-h-[32px] min-w-[32px]"
          aria-label={selected ? "取消选择" : "选择此条消息"}
        >
          <div
            className={`w-5 h-5 rounded-md border flex items-center justify-center transition-colors ${
              selected
                ? "bg-[var(--aurora-accent)] border-[var(--aurora-accent)] text-white shadow-sm"
                : "border-[var(--aurora-border-strong)] bg-[var(--aurora-chip)] hover:border-[var(--aurora-accent)] text-transparent"
            }`}
          >
            <Icon name="check" size={13} style={{ strokeWidth: 3 }} />
          </div>
        </div>
      )}
      <div className="flex-1 min-w-0">
        {turn.role === "user" ? (
          <UserBubble
            index={index}
            content={turn.content}
            images={turn.images}
            attachments={turn.attachments}
            createdAt={turn.created_at}
            origin={turn.origin}
          />
        ) : (
          <AssistantBubble
            index={index}
            turn={turn}
            isLast={isLast}
            streaming={isLast ? streaming : false}
            isReconnecting={isLast ? isReconnecting : false}
            prevUserCreatedAt={prevUser?.created_at}
            prevUserContent={prevUser?.content}
            onSourcesClick={onSourcesClick}
            onSmartCompactAndRetry={onSmartCompactAndRetry}
            onRetry={isLast ? onRetry : undefined}
            onShareTurn={onShareTurn}
            t={t}
          />
        )}
      </div>
    </div>
  );
});

export type ConnectedAskTurnRowProps = Omit<AskTurnRowProps, "selectMode" | "selected"> & {
  selectionStore: TurnSelectionStore;
};

/** Connects an AskTurnRow to TurnSelectionStore so only the row whose checkbox changed re-renders. */
export const ConnectedAskTurnRow = memo(function ConnectedAskTurnRow({
  selectionStore,
  ...rest
}: ConnectedAskTurnRowProps) {
  const state = useSyncExternalStore(
    selectionStore.subscribe,
    () => selectionStore.rowState(rest.index),
    () => 0 as const,
  );
  return <AskTurnRow {...rest} selectMode={state !== 0} selected={state === 2} />;
});
