"use client";

import { useCallback, useEffect, useLayoutEffect, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import type { AskComposerHandle } from "@/components/ask/AskComposer";
import { useAskConversationActions } from "@/components/ask/useAskConversationActions";
import {
  useAskLifecycleBridge,
  useAskMemoryCacheSync,
  useAskWorkbenchControllers,
} from "@/components/ask/useAskWorkbenchControllers";
import { useAskWorkspaceCascade } from "@/components/ask/useAskWorkspaceCascade";
import type { useAskAiCompaction } from "@/hooks/ask/useAskAiCompaction";
import type { useAskAttachments } from "@/hooks/ask/useAskAttachments";
import { useAskNavigation } from "@/hooks/ask/useAskNavigation";
import { useAskQuotas } from "@/hooks/ask/useAskQuotas";
import type { LoadConversationFn, useAskRuntimeRefs } from "@/hooks/ask/useAskRuntimeRefs";
import { useAskRunWatchdog } from "@/hooks/ask/useAskRunWatchdog";
import { useAskScrollGestures } from "@/hooks/ask/useAskScrollGestures";
import type { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import { useAskTurnSelection } from "@/hooks/ask/useAskTurnSelection";
import { useAskVoiceInput } from "@/hooks/ask/useAskVoiceInput";
import type { AskConversationDetail } from "@/lib/api-client";
import { getLocalCachedQuotas, type CachedAskState, type LocalConvSnapshot } from "@/lib/ask/cache";
import type { createConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import type { FollowUp } from "@/lib/ask/followups";
import { askShown } from "@/lib/ask/page-actions";
import type { ChatAttachment, Turn } from "@/lib/ask/turns";

/**
 * Wires AskPage's non-streaming auxiliary controllers (quotas, memory cache mirror, scroll gestures,
 * turn selection, lifecycle bridge, and conversation CRUD actions) into a single structured return.
 */
export function useAskCoreHelpers(params: {
  selection: ReturnType<typeof useAskSelectionState>;
  aiComp: ReturnType<typeof useAskAiCompaction>;
  rt: ReturnType<typeof useAskRuntimeRefs>;
  askCache: CachedAskState | null;
  initSnap: LocalConvSnapshot | null;
  chatScrollRef: RefObject<HTMLDivElement | null>;
  userScrolledAwayRef: MutableRefObject<boolean>;
  streamingTurnStoreRef: MutableRefObject<ActiveStreamingTurnStore>;
  inputCacheRef: MutableRefObject<string>;
  turns: Turn[];
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  streaming: boolean;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setIsReconnecting: Dispatch<SetStateAction<boolean>>;
  deletedConversationIds: Set<string>;
  conversationMutations: ReturnType<typeof createConversationMutationTracker>;
  getAskCache: () => CachedAskState | null;
  setAskCache: (next: CachedAskState | null) => void;
  clearAskCache: () => void;
  replaceAskUrl: (url: string) => void;
  routerReplace: (url: string) => void;
  cancelScheduledTurnFlush: () => void;
  setInput: (next: string | ((prev: string) => string)) => void;
  defaultAskTitle: string;
  deleteConfirmMessage: string;
  isZh: boolean;
}) {
  const { selection, aiComp, rt, turns, streaming } = params;

  const quotas = useAskQuotas({
    selectedDevice: selection.selectedDevice,
    executionMode: selection.executionMode,
    turns,
    initialQuotas:
      params.askCache?.quotasData || getLocalCachedQuotas(params.initSnap?.selectedDevice || selection.selectedDevice),
  });

  useAskMemoryCacheSync(
    { ...selection, compactMode: aiComp.compactMode, turns, streaming, quotasData: quotas.quotasData },
    {
      inputCacheRef: params.inputCacheRef,
      cascadeDoneRef: selection.cascadeDoneRef,
      getAskCache: params.getAskCache,
      setAskCache: params.setAskCache,
    },
  );

  const scrollGestures = useAskScrollGestures({
    chatScrollRef: params.chatScrollRef,
    userScrolledAwayRef: params.userScrolledAwayRef,
    isUserInteractingRef: rt.isUserInteractingRef,
    pendingScrollToBottomRef: rt.pendingScrollToBottomRef,
    streamingRef: rt.streamingRef,
    turns,
    activeConversationId: selection.activeConversationId,
    getAskCache: params.getAskCache,
  });

  const turnSel = useAskTurnSelection({
    turns,
    totalTurns: selection.totalTurns,
    turnsRef: rt.turnsRef,
    conversations: selection.conversations,
    activeConversationIdRef: selection.activeConversationIdRef,
    displayConvTitleRef: rt.displayConvTitleRef,
    executionMode: selection.executionMode,
    selectedDevice: selection.selectedDevice,
    isZh: params.isZh,
  });

  const { detachStream } = useAskLifecycleBridge({
    ...rt,
    chatScrollRef: params.chatScrollRef,
    streamingTurnStoreRef: params.streamingTurnStoreRef,
    activeConversationIdRef: selection.activeConversationIdRef,
    getAskCache: params.getAskCache,
    cancelScheduledTurnFlush: params.cancelScheduledTurnFlush,
    setStreaming: params.setStreaming,
    setIsReconnecting: params.setIsReconnecting,
    scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
  });

  const convActions = useAskConversationActions({
    ...selection,
    ...aiComp,
    ...rt,
    turns,
    setTurns: params.setTurns,
    streamingTurnStoreRef: params.streamingTurnStoreRef,
    streaming,
    deletedConversationIds: params.deletedConversationIds,
    conversationMutations: params.conversationMutations,
    getAskCache: params.getAskCache,
    clearAskCache: params.clearAskCache,
    askShown,
    replaceAskUrl: params.replaceAskUrl,
    routerReplace: params.routerReplace,
    detachStream,
    setInput: params.setInput,
    defaultAskTitle: params.defaultAskTitle,
    deleteConfirmMessage: params.deleteConfirmMessage,
    isZh: params.isZh,
  });

  const { displayConvTitleRef, loadConversationsRef } = rt;
  useEffect(() => {
    displayConvTitleRef.current = convActions.displayConvTitle;
  }, [convActions.displayConvTitle, displayConvTitleRef]);
  useLayoutEffect(() => {
    loadConversationsRef.current = convActions.loadConversations;
  });

  return { quotas, scrollGestures, turnSel, detachStream, convActions };
}

/**
 * Wires post-load interactive controllers: navigation sync, run watchdog, voice input,
 * Git/Handoff workbench controllers, and workspace cascade manager.
 */
export function useAskInteractiveControllers(params: {
  selection: ReturnType<typeof useAskSelectionState>;
  aiComp: ReturnType<typeof useAskAiCompaction>;
  rt: ReturnType<typeof useAskRuntimeRefs>;
  attachments: ReturnType<typeof useAskAttachments>;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  convActions: ReturnType<typeof useAskConversationActions>;
  refreshQuotasNowRef: MutableRefObject<(() => void) | null>;
  turns: Turn[];
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  streaming: boolean;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  configLockedRef: MutableRefObject<boolean>;
  followUpsRef: MutableRefObject<FollowUp[]>;
  flushingFollowUpsRef: MutableRefObject<boolean>;
  followUpConvRef: MutableRefObject<string | null>;
  composerRef: RefObject<AskComposerHandle | null>;
  sendWithTextRef: MutableRefObject<
    (
      textToSend: string,
      options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] },
    ) => Promise<void>
  >;
  sendFollowUp: (text: string, images: string[], attachments?: ChatAttachment[]) => void;
  updateFollowUps: (fn: (items: FollowUp[]) => FollowUp[]) => void;
  setInput: (next: string | ((prev: string) => string)) => void;
  normalizeDeviceId: (devStr?: string | null) => string;
  detachStream: () => void;
  startNewChat: () => void;
  loadConversation: LoadConversationFn;
  upsertConversationSummary: (data: AskConversationDetail) => void;
  getAskCache: () => CachedAskState | null;
  wakeCoalesceMs: number;
  isZh: boolean;
}) {
  const { selection, aiComp, rt, convActions, getAskCache } = params;

  useAskNavigation({
    ...rt,
    activeConversationIdRef: selection.activeConversationIdRef,
    getAskCache,
    loadConversation: params.loadConversation,
    scrollConversationToBottom: params.scrollConversationToBottom,
  });

  useAskRunWatchdog({
    ...rt,
    activeConversationId: selection.activeConversationId,
    activeConversationIdRef: selection.activeConversationIdRef,
    getAskCache,
    setTurns: params.setTurns,
    setStreaming: params.setStreaming,
    setHasMoreTurns: selection.setHasMoreTurns,
    setTotalTurns: selection.setTotalTurns,
    scrollConversationToBottom: params.scrollConversationToBottom,
    loadConversations: convActions.loadConversations,
    wakeCoalesceMs: params.wakeCoalesceMs,
  });

  const syncVoiceInputCache = useCallback(
    (nextVal: string) => {
      const cache = getAskCache();
      if (cache) cache.input = nextVal;
    },
    [getAskCache],
  );
  const voice = useAskVoiceInput({
    isZh: params.isZh,
    composerRef: params.composerRef,
    bottomRef: rt.bottomRef,
    setInput: params.setInput,
    onInputSync: syncVoiceInputCache,
  });

  const workbench = useAskWorkbenchControllers({
    ...selection,
    ...aiComp,
    ...rt,
    ...params.attachments,
    activeConversation: convActions.activeConversation,
    streaming: params.streaming,
    followUpsRef: params.followUpsRef,
    flushingFollowUpsRef: params.flushingFollowUpsRef,
    followUpConvRef: params.followUpConvRef,
    composerRef: params.composerRef,
    sendWithTextRef: params.sendWithTextRef,
    sendFollowUp: params.sendFollowUp,
    updateFollowUps: params.updateFollowUps,
    setTurns: params.setTurns,
    setInput: params.setInput,
    persistCurrentConfig: convActions.persistCurrentConfig,
    loadConversations: convActions.loadConversations,
    loadConversation: params.loadConversation,
    getAskCache,
    isZh: params.isZh,
  });

  const cascade = useAskWorkspaceCascade({
    ...selection,
    ...aiComp,
    ...rt,
    turns: params.turns,
    setTurns: params.setTurns,
    streaming: params.streaming,
    configLockedRef: params.configLockedRef,
    refreshQuotasNowRef: params.refreshQuotasNowRef,
    normalizeDeviceId: params.normalizeDeviceId,
    persistCurrentConfig: convActions.persistCurrentConfig,
    detachStream: params.detachStream,
    startNewChat: params.startNewChat,
    loadConversation: params.loadConversation,
    loadConversations: convActions.loadConversations,
    upsertConversationSummary: params.upsertConversationSummary,
    scrollConversationToBottom: params.scrollConversationToBottom,
    isZh: params.isZh,
  });

  return { voice, workbench, cascade };
}
