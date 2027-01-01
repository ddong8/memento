"use client";

import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import dynamic from "next/dynamic";
import { AskEmptyState, insertShortcut } from "@/components/ask/AskEmptyState";
import { AskTopBar } from "@/components/ask/AskTopBar";

type AskMessageListModule = typeof import("@/components/ask/AskMessageList");

let askMessageListPromise: Promise<AskMessageListModule> | null = null;

export const loadAskMessageList = (): Promise<AskMessageListModule> => {
  if (!askMessageListPromise) {
    askMessageListPromise = import("@/components/ask/AskMessageList").catch((err) => {
      askMessageListPromise = null;
      throw err;
    });
  }
  return askMessageListPromise;
};

/** Eagerly fetch the AskMessageList chunk in parallel with conversation fetch to eliminate serial waterfall. */
export function preloadAskMessageList(): Promise<AskMessageListModule> {
  return loadAskMessageList();
}

const AskMessageList = dynamic(
  () => loadAskMessageList().then((m) => m.AskMessageList),
  {
    ssr: false,
    loading: () => (
      <div className="flex-1 min-h-0 flex flex-col gap-3 ask-gutter-x py-6 max-w-[780px] w-full mx-auto">
        <div className="h-14 w-3/4 rounded-2xl bg-[var(--aurora-chip)]/70 animate-pulse" />
        <div className="h-24 w-full rounded-2xl bg-[var(--aurora-chip)]/50 animate-pulse" />
      </div>
    ),
  },
);

const MultiSelectShareBar = dynamic(
  () => import("@/components/ask/MultiSelectShareBar").then((m) => m.MultiSelectShareBar),
  { ssr: false },
);
import type { ActiveStreamingTurnStore } from "@/lib/ask/streaming-turn-store";
import type { AskComposerHandle } from "@/components/ask/AskComposer";
import type { useAskConversationActions } from "@/components/ask/useAskConversationActions";
import type { useAskWorkbenchControllers } from "@/components/ask/useAskWorkbenchControllers";
import type { useAskRuntimeRefs } from "@/hooks/ask/useAskRuntimeRefs";
import type { useAskScrollGestures } from "@/hooks/ask/useAskScrollGestures";
import type { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import type { useAskTurnSelection } from "@/hooks/ask/useAskTurnSelection";
import type { AgentQuotasResponse } from "@/lib/api-client";
import type { CachedAskState } from "@/lib/ask/cache";
import type { PendingFollowUpInput } from "@/lib/ask/followups";
import type { ModelQuota } from "@/lib/ask/model-limits";
import type { Turn } from "@/lib/ask/turns";
import type { Translations } from "@/lib/i18n/zh-CN";

export interface AskMainHeaderAndListProps {
  selection: ReturnType<typeof useAskSelectionState>;
  rt: ReturnType<typeof useAskRuntimeRefs>;
  scrollGestures: ReturnType<typeof useAskScrollGestures>;
  turnSel: ReturnType<typeof useAskTurnSelection>;
  workbench: ReturnType<typeof useAskWorkbenchControllers>;
  convActions: ReturnType<typeof useAskConversationActions>;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  userScrolledAwayRef: MutableRefObject<boolean>;
  streamingTurnStore: ActiveStreamingTurnStore;
  composerRef: RefObject<AskComposerHandle | null>;
  setInput: (next: string | ((prev: string) => string)) => void;
  getAskCache: () => CachedAskState | null;
  turns: Turn[];
  staticTurns: Turn[];
  previewTurns: Turn[];
  visibleTailCount: number;
  setVisibleTailCount: Dispatch<SetStateAction<number>>;
  streaming: boolean;
  isReconnecting: boolean;
  sentFollowUps?: readonly PendingFollowUpInput[];
  sentFollowUpTexts: string[];
  quotasData: AgentQuotasResponse | null;
  currentModelQuota: ModelQuota | undefined;
  initialConvId: string | null;
  onOpenHistory: () => void;
  onOpenQuota: () => void;
  onNewChat: () => void;
  onOpenFromHistory: (id: string) => void;
  onLoadAllHistoryTurns: () => void;
  isZh: boolean;
  t: Translations;
}

export function AskMainHeaderAndList({
  selection,
  rt,
  scrollGestures,
  turnSel,
  workbench,
  convActions,
  chatScrollRef,
  userScrolledAwayRef,
  streamingTurnStore,
  composerRef,
  setInput,
  getAskCache,
  turns,
  staticTurns,
  previewTurns,
  visibleTailCount,
  setVisibleTailCount,
  streaming,
  isReconnecting,
  sentFollowUps,
  sentFollowUpTexts,
  quotasData,
  currentModelQuota,
  initialConvId,
  onOpenHistory,
  onOpenQuota,
  onNewChat,
  onOpenFromHistory,
  onLoadAllHistoryTurns,
  isZh,
  t,
}: AskMainHeaderAndListProps) {
  return (
    <>
      <AskTopBar
        conversationCount={selection.conversations.length}
        turnCount={turns.length}
        activeConversationId={selection.activeConversationId}
        title={convActions.displayConvTitle}
        agent={convActions.activeConvAgent}
        agentColor={convActions.activeConvAgentColor}
        executionMode={selection.executionMode}
        selectedDevice={selection.selectedDevice}
        quotasData={quotasData}
        modelQuota={currentModelQuota}
        selecting={turnSel.selectTurnsMode}
        canReviewGit={workbench.gitTarget.canReview}
        onOpenHistory={onOpenHistory}
        onOpenQuota={onOpenQuota}
        onOpenGitDiff={workbench.handleOpenGitDiffTopBar}
        onOpenHandoff={workbench.handleOpenHandoffTopBar}
        onNewChat={onNewChat}
        onToggleSelectTurns={turnSel.handleToggleSelectTurns}
        onExportMarkdown={turnSel.handleExportMarkdown}
        onShare={turnSel.handleShareActiveConversation}
      />

      {turns.length === 0 &&
      previewTurns.length === 0 &&
      !streaming &&
      !selection.activeConversationId &&
      !initialConvId &&
      !workbench.handoffOrigin ? (
        <div
          ref={chatScrollRef}
          onTouchStart={scrollGestures.handleTouchStart}
          onTouchEnd={scrollGestures.handleTouchEnd}
          onTouchCancel={scrollGestures.handleTouchCancel}
          onWheel={scrollGestures.handleWheel}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-clip overscroll-contain flex flex-col"
        >
          <div className="flex-1 flex flex-col justify-center ask-gutter-x py-4 max-w-[780px] w-full mx-auto">
            {selection.executionMode !== "shell" && (
              <AskEmptyState
                onPick={(q: string) => {
                  composerRef.current?.resetHistory();
                  setInput((draft) => insertShortcut(draft, q));
                  composerRef.current?.focus();
                }}
              />
            )}
          </div>
        </div>
      ) : (
        <AskMessageList
          chatScrollRef={chatScrollRef}
          bottomRef={rt.bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={rt.isUserInteractingRef}
          pendingPrependAnchorRef={rt.pendingPrependAnchorRef}
          streamingRef={rt.streamingRef}
          programmaticScrollUntilRef={rt.programmaticScrollUntilRef}
          streamingTurnStore={streamingTurnStore}
          getAskCache={getAskCache}
          onScrollToBottom={scrollGestures.scrollConversationToBottom}
          turns={turns}
          staticTurns={staticTurns}
          previewTurns={previewTurns}
          totalTurns={selection.totalTurns}
          hasMoreTurns={selection.hasMoreTurns}
          loadingMoreTurns={selection.loadingMoreTurns}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          activeConversationId={selection.activeConversationId}
          streaming={streaming}
          isReconnecting={isReconnecting}
          selectTurnsMode={turnSel.selectTurnsMode}
          selectedTurnIndices={turnSel.selectedTurnIndices}
          sentFollowUps={sentFollowUps}
          sentFollowUpTexts={sentFollowUpTexts}
          handoffOrigin={workbench.handoffOrigin}
          initialConvId={initialConvId}
          onTouchStart={scrollGestures.handleTouchStart}
          onTouchEnd={scrollGestures.handleTouchEnd}
          onTouchCancel={scrollGestures.handleTouchCancel}
          onWheel={scrollGestures.handleWheel}
          onOpenFromHistory={onOpenFromHistory}
          onPickEmptyPrompt={
            selection.executionMode === "shell"
              ? undefined
              : (q) => {
                  composerRef.current?.resetHistory();
                  setInput((draft) => insertShortcut(draft, q));
                  composerRef.current?.focus();
                }
          }
          onLoadAllHistoryTurns={onLoadAllHistoryTurns}
          onToggleSelectTurn={turnSel.toggleSelectTurn}
          onSourcesClick={selection.handleSourcesClick}
          onSmartCompactAndRetry={workbench.handleSmartCompactAndRetry}
          onRetryLastTurn={workbench.handleRetryLastTurn}
          onShareAssistantTurn={turnSel.handleShareAssistantTurn}
          isZh={isZh}
          t={t}
        />
      )}

      {turnSel.selectTurnsMode && (
        <div className="shrink-0 bg-[var(--aurora-bg)] ask-gutter-x pt-1">
          <MultiSelectShareBar
            isZh={isZh}
            selectedCount={turnSel.selectedTurnIndices.length}
            totalCount={turns.length}
            onToggleSelectAll={turnSel.toggleSelectAllTurns}
            onShareSelected={turnSel.handleShareSelectedTurns}
            onCancel={turnSel.cancelSelectTurns}
          />
        </div>
      )}
    </>
  );
}
