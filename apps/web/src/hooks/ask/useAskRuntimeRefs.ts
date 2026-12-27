"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import type { AskConversationDetail } from "@/lib/api-client";
import type { CachedAskState } from "@/lib/ask/cache";
import type { LiveActivityAction } from "@/lib/ask/live-activity";
import type { ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";

export type AttachRunFn = (
  convId: string,
  question: string,
  baseTurns: Turn[],
  runImages?: string[],
  runStartedAt?: number | null,
  runEvents?: number | null,
  runAttachments?: ChatAttachment[],
) => Promise<void>;

export type LoadConversationFn = (
  id: string,
  options?: { limit?: number; preserveScroll?: boolean; force?: boolean; prefetched?: Promise<AskConversationDetail> },
) => Promise<void>;

export type LoadConversationsFn = (filterDev?: string, opts?: { force?: boolean }) => Promise<void>;

export type PostNativeLiveActivityFn = (
  action: LiveActivityAction,
  patch: {
    conversationId?: string | null;
    status: string;
    currentStep: string;
    toolName?: string | null;
    stepCount?: number;
    startedAtEpoch?: number;
    executionMode?: string | null;
    engine?: string | null;
  },
) => void;

/**
 * Shared mutable refs across AskPage's streaming, watchdog, loader, and workspace hooks.
 * Spreading this object into sub-hooks eliminates hundreds of lines of repetitive ref forwarding.
 */
export function useAskRuntimeRefs(askCache: CachedAskState | null) {
  const turnsRef = useRef<Turn[]>([]);
  const streamingRef = useRef<boolean>(Boolean(askCache?.streaming || askCache?.activeRun));
  const isNewChatModeRef = useRef<boolean>(false);
  const lastRestoredIdRef = useRef<string | null>(askCache?.activeConversationId || null);
  const openedConvIdRef = useRef<string | null>(null);
  const awayFromAskRef = useRef<boolean>(false);
  const leftAskAtRef = useRef<number>(0);
  const hiddenUrlRef = useRef<string | null>(null);
  const isUnmountedRef = useRef<boolean>(false);
  const userCancelledRef = useRef<boolean>(false);
  const displayConvTitleRef = useRef<string>("");
  const lastSentQuestionRef = useRef<string>(askCache?.activeRun?.question || "");
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pendingScrollToBottomRef = useRef<boolean>(false);
  const programmaticScrollUntilRef = useRef<number>(0);
  const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const lastStreamActivityRef = useRef<number>(0);
  useEffect(() => {
    if (lastStreamActivityRef.current === 0) {
      lastStreamActivityRef.current = Date.now();
    }
  }, []);
  const kickStreamRef = useRef<(() => void) | null>(null);
  const activeRunCursorRef = useRef<{ convId: string; lastId: number; startedAtSec: number; question: string } | null>(
    null,
  );
  const lastWakeAtRef = useRef<number>(0);
  const isUserInteractingRef = useRef<boolean>(false);
  const loadProjectsRef = useRef<
    ((mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => Promise<void>) | null
  >(null);
  const attachRunRef = useRef<AttachRunFn | null>(null);
  const loadConversationRef = useRef<LoadConversationFn>(async () => {});
  const loadConversationsRef = useRef<LoadConversationsFn>(async () => {});
  const startNewChatRef = useRef<() => void>(() => {});
  const postNativeLiveActivityRef = useRef<PostNativeLiveActivityFn | null>(null);
  const onConversationFileSyncedRef = useRef<((toolId: string) => void) | null>(null);
  const initialSentRef = useRef<boolean>(false);

  const beginLoadConversation = useCallback((id: string) => {
    isNewChatModeRef.current = false;
    lastRestoredIdRef.current = id;
    openedConvIdRef.current = id;
  }, []);

  const markSessionConversationOpened = useCallback((id: string) => {
    openedConvIdRef.current = id;
    lastRestoredIdRef.current = id;
  }, []);

  const prepareSendRuntime = useCallback((question: string) => {
    lastSentQuestionRef.current = question;
    userCancelledRef.current = false;
    isNewChatModeRef.current = false;
  }, []);

  const abortActiveRun = useCallback(() => {
    userCancelledRef.current = true;
    activeRunCursorRef.current = null;
    abortRef.current?.abort();
    streamingRef.current = false;
  }, []);

  const claimInitialQuerySend = useCallback(() => {
    if (initialSentRef.current) return false;
    initialSentRef.current = true;
    return true;
  }, []);

  const getTurns = useCallback(() => turnsRef.current, []);
  const getLastSentQuestion = useCallback(() => lastSentQuestionRef.current, []);

  const syncHandlers = useCallback(
    (handlers: {
      loadConversation?: LoadConversationFn;
      startNewChat?: () => void;
      postNativeLiveActivity?: PostNativeLiveActivityFn | null;
      attachRun?: AttachRunFn | null;
      loadProjects?: ((mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => Promise<void>) | null;
    }) => {
      if (handlers.loadConversation !== undefined) loadConversationRef.current = handlers.loadConversation;
      if (handlers.startNewChat !== undefined) startNewChatRef.current = handlers.startNewChat;
      if (handlers.postNativeLiveActivity !== undefined) {
        postNativeLiveActivityRef.current = handlers.postNativeLiveActivity;
      }
      if (handlers.attachRun !== undefined) attachRunRef.current = handlers.attachRun;
      if (handlers.loadProjects !== undefined) loadProjectsRef.current = handlers.loadProjects;
    },
    [],
  );

  return useMemo(
    () => ({
      turnsRef,
      streamingRef,
      isNewChatModeRef,
      lastRestoredIdRef,
      openedConvIdRef,
      awayFromAskRef,
      leftAskAtRef,
      hiddenUrlRef,
      isUnmountedRef,
      userCancelledRef,
      displayConvTitleRef,
      lastSentQuestionRef,
      abortRef,
      bottomRef,
      pendingScrollToBottomRef,
      programmaticScrollUntilRef,
      pendingPrependAnchorRef,
      lastStreamActivityRef,
      kickStreamRef,
      activeRunCursorRef,
      lastWakeAtRef,
      isUserInteractingRef,
      loadProjectsRef,
      attachRunRef,
      loadConversationRef,
      loadConversationsRef,
      startNewChatRef,
      postNativeLiveActivityRef,
      onConversationFileSyncedRef,
      initialSentRef,
      beginLoadConversation,
      markSessionConversationOpened,
      prepareSendRuntime,
      abortActiveRun,
      claimInitialQuerySend,
      getTurns,
      getLastSentQuestion,
      syncHandlers,
    }),
    [
      beginLoadConversation,
      markSessionConversationOpened,
      prepareSendRuntime,
      abortActiveRun,
      claimInitialQuerySend,
      getTurns,
      getLastSentQuestion,
      syncHandlers,
    ],
  );
}
