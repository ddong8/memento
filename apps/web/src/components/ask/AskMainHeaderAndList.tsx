"use client";

import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import dynamic from "next/dynamic";
import { insertShortcut } from "@/components/ask/AskEmptyState";
import { AskMessageList } from "@/components/ask/AskMessageList";
import { AskTopBar } from "@/components/ask/AskTopBar";

const MultiSelectShareBar = dynamic(
  () => import("@/components/ask/MultiSelectShareBar").then((m) => m.MultiSelectShareBar),
  { ssr: false },
);
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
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

      <AskMessageList
        chatScrollRef={chatScrollRef}
        bottomRef={rt.bottomRef}
        userScrolledAwayRef={userScrolledAwayRef}
        isUserInteractingRef={rt.isUserInteractingRef}
        pendingPrependAnchorRef={rt.pendingPrependAnchorRef}
        streamingTurnStore={streamingTurnStore}
        getAskCache={getAskCache}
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
