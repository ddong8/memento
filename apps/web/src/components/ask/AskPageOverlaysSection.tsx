"use client";

import type { Dispatch, MouseEvent, SetStateAction } from "react";
import { AskOverlays } from "@/components/ask/AskOverlays";
import type { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import type { useAskTurnSelection } from "@/hooks/ask/useAskTurnSelection";
import type { useAskWorkbenchControllers } from "@/components/ask/useAskWorkbenchControllers";
import type { useAskConversationActions } from "@/components/ask/useAskConversationActions";
import type { LoadConversationFn, LoadConversationsFn } from "@/hooks/ask/useAskRuntimeRefs";
import { prefetchConversationTurns } from "@/lib/ask/cache";
import type { Turn } from "@/lib/ask/turns";
import type { Translations } from "@/lib/i18n/zh-CN";

export interface AskPageOverlaysSectionProps {
  selection: ReturnType<typeof useAskSelectionState>;
  turnSel: ReturnType<typeof useAskTurnSelection>;
  workbench: ReturnType<typeof useAskWorkbenchControllers>;
  convActions: ReturnType<typeof useAskConversationActions>;
  turns: Turn[];
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  onOpenFromHistory: (id: string) => void;
  onStartNewChat: () => void;
  onDeleteConversation: (e: MouseEvent, id: string) => Promise<void>;
  onTogglePinConversation: (e: MouseEvent, id: string, currentPinned?: boolean) => Promise<void>;
  onRefreshConversations: () => void;
  loadConversation: LoadConversationFn;
  loadConversations: LoadConversationsFn;
  isZh: boolean;
  t: Translations;
}

export function AskPageOverlaysSection({
  selection,
  turnSel,
  workbench,
  convActions,
  turns,
  setTurns,
  onOpenFromHistory,
  onStartNewChat,
  onDeleteConversation,
  onTogglePinConversation,
  onRefreshConversations,
  loadConversation,
  loadConversations,
  isZh,
  t,
}: AskPageOverlaysSectionProps) {
  const {
    deviceId: effectiveGitDevice,
    deviceName: effectiveGitDeviceName,
    cwd: effectiveGitCwd,
  } = workbench.gitTarget;

  return (
    <AskOverlays
      shareModalOpen={turnSel.shareModalOpen}
      shareTargetId={turnSel.shareTargetId}
      shareTitle={turnSel.shareTitle}
      shareContent={turnSel.shareContent}
      shareInitialTab={turnSel.shareInitialTab}
      onCloseShareModal={turnSel.closeShareModal}
      shortcutsOpen={selection.shortcutsOpen}
      onCloseShortcuts={() => selection.setShortcutsOpen(false)}
      gitDiffOpen={workbench.gitDiffOpen}
      onCloseGitDiff={() => workbench.setGitDiffOpen(false)}
      effectiveGitDevice={effectiveGitDevice}
      effectiveGitDeviceName={effectiveGitDeviceName}
      effectiveGitCwd={effectiveGitCwd}
      gitDiffInit={workbench.gitDiffInit}
      onSendGitReviewComments={workbench.handleSendGitReviewComments}
      handoffOpen={workbench.handoffOpen}
      onCloseHandoff={() => workbench.setHandoffOpen(false)}
      displayConvTitle={convActions.displayConvTitle}
      executionMode={selection.executionMode}
      onHandoffCreated={workbench.handleHandoffCreated}
      onInThreadSwitch={workbench.handleInThreadProviderSwitch}
      historyOpen={selection.historyOpen}
      onCloseHistory={selection.closeHistory}
      conversations={selection.conversations}
      activeConversationId={selection.activeConversationId}
      selectedDevice={selection.selectedDevice}
      devices={selection.devices}
      projects={selection.projects}
      turns={turns}
      runningConversationIds={convActions.runningConversationIds}
      onOpenFromHistory={onOpenFromHistory}
      onStartNewChat={onStartNewChat}
      onDeleteConversation={onDeleteConversation}
      onRenameConversation={convActions.renameConversation}
      onTogglePinConversation={onTogglePinConversation}
      onOpenSingleShare={turnSel.openSingleShare}
      onOpenBatchShare={turnSel.shareFromHistory}
      onPrefetchTurns={prefetchConversationTurns}
      onFilterDeviceChange={selection.handleHistoryFilterDeviceChange}
      onRefreshConversations={onRefreshConversations}
      setTurns={setTurns}
      setSelectedSessionId={selection.setSelectedSessionId}
      setWorktreeMode={selection.setWorktreeMode}
      loadConversation={loadConversation}
      loadConversations={loadConversations}
      sourcesOpen={selection.sourcesOpen}
      selectedSources={selection.selectedSources}
      onCloseSources={() => selection.setSourcesOpen(false)}
      isZh={isZh}
      t={t}
    />
  );
}
