"use client";

import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { clearRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import { supportsPermissionModes } from "@/lib/ask/permission-mode";
import { api, forgetRunStatus, invalidateApiCache, type AskConversationDetail } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import {
  MediaInspectorProvider,
  useMediaInspector,
  useMediaInspectorActions,
} from "@/components/viewers/MediaInspectorContext";
import { OfflineCapsule } from "@/components/ask/StatusCapsules";
import {
  ActiveStreamingTurnStore,
  findWaitingQuestionInTurns,
  type ActiveWaitingQuestion,
} from "@/lib/ask/streaming-turn-store";
import { AskConfigSummaryBar } from "@/components/ask/AskConfigSummaryBar";
import { AskMainHeaderAndList, preloadAskMessageList } from "@/components/ask/AskMainHeaderAndList";
import { AskComposerDock } from "@/components/ask/AskComposerDock";
import { AskPageSkeleton } from "@/components/ask/AskPageSkeleton";
import { AskDragDropSurface, AskModeSelectorBar } from "@/components/ask/AskFooterParts";
import { hydrateCachedConversationForLoad } from "@/components/ask/useAskConversationActions";
import { useAskConfigCollapsed, useAskMediaSync } from "@/components/ask/useAskWorkbenchControllers";
import { useMobileKeyboardOffset } from "@/hooks/useMobileKeyboardOffset";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { useAskConversationLoader } from "@/hooks/ask/useAskConversationLoader";
import { stripAskNewQueryParam } from "@/hooks/ask/useAskNavigation";
import { useAskStreamRunner } from "@/hooks/ask/useAskStreamRunner";
import { useAskAttachments, useDesktopSnapshots } from "@/hooks/ask/useAskAttachments";
import {
  consumePendingRemoteAskPayload,
  REMOTE_ASK_BRIDGE_EVENT,
  type RemoteAskBridgePayload,
} from "@/lib/remote-desktop/ask-bridge";
import { useAskAiCompaction } from "@/hooks/ask/useAskAiCompaction";
import { useAskFollowUpQueue } from "@/hooks/ask/useAskFollowUpQueue";
import { useAskComposerDraft } from "@/hooks/ask/useAskComposerDraft";
import { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import { useAskRuntimeRefs } from "@/hooks/ask/useAskRuntimeRefs";
import { useAskStreamingFlush } from "@/hooks/ask/useAskStreamingFlush";
import { useAskToolbeltProps } from "@/hooks/ask/useAskToolbeltProps";
import { useAskCoreHelpers, useAskInteractiveControllers } from "@/hooks/ask/useAskAuxiliaryControllers";
import {
  applyCascadeSnapshotToSelection,
  commitLoadedConversation,
  prepareOptimisticAskSend,
} from "@/hooks/ask/useAskConversationOrchestrator";
import { modelQuotaOf } from "@/lib/ask/model-limits";
import {
  type CachedAskState,
  type LocalConvSnapshot,
  getCachedProjects,
  isUuidOrHash,
  registerAskMemoryCacheResetter,
  saveCachedProjects,
} from "@/lib/ask/cache";
import { createConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import { createDeviceWarmupGuard, startDevicePolling, subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { conversationConfigLocked } from "@/lib/ask/config-lock";
import { hasBlockingAskOverlay, resolveAskShortcut } from "@/lib/ask/shortcuts";
import type { RunStreamEvent } from "@/lib/ask/run-events";
import { isConcreteDevice, pathWithin, projectPathOn } from "@/lib/ask/devices";
import { shouldAutoSelectDefaultProject } from "@/lib/ask/directory-picker";
import { AGENT_TOOL_ID, type Cascade } from "@/lib/ask/cascade";
import {
  buildAskHistoryPayload,
  computeAskPlaceholders,
  normalizeDeviceIdFromList,
  resolveQuestionForAttachments,
} from "@/lib/ask/page-helpers";
import {
  applyResolvedProjectSelection,
  applyStopRunSideEffects,
  askShown,
  buildAllAskModeOptions,
  buildAskStreamPayload,
  fetchRestoredProjectFallback,
  matchProjectTarget,
  postNativeWebViewLiveActivity,
  recoverFromDeletedConversation404,
  refreshProjectsAfterDiscovery,
  replaceAskUrl,
  resolveLiveActivityMeta,
  restoreInitialAskSnapshot,
  runAskShortcutAction,
} from "@/lib/ask/page-actions";
import type { ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";
import { resolveLiveActivityEngine, sanitizeLiveActivityStep, type LiveActivityAction } from "@/lib/ask/live-activity";

const MediaInspectorPanel = dynamic(
  () => import("@/components/viewers/MediaInspectorPanel").then((m) => m.MediaInspectorPanel),
  { ssr: false },
);

/** Only mounts the dynamic MediaInspectorPanel chunk once the user actually opens an active media item. */
const ConditionalMediaInspectorPanel = memo(function ConditionalMediaInspectorPanel() {
  const inspector = useMediaInspector();
  if (!inspector || !inspector.isOpen || !inspector.activeMedia) {
    return null;
  }
  return <MediaInspectorPanel />;
});

const AgentQuotaPopover = dynamic(
  () => import("@/components/quota/AgentQuotaPopover").then((m) => m.AgentQuotaPopover),
  { ssr: false },
);

const SessionResumeBanner = dynamic(
  () => import("@/components/ask/SessionResumeBanner").then((m) => m.SessionResumeBanner),
  { ssr: false },
);

const BackgroundTasksBanner = dynamic(
  () => import("@/components/ask/AskInputBanners").then((m) => m.BackgroundTasksBanner),
  { ssr: false },
);

const ActiveWaitingQuestionBanner = dynamic(
  () => import("@/components/ask/AskInputBanners").then((m) => m.ActiveWaitingQuestionBanner),
  { ssr: false },
);

const AskFooterBanners = dynamic(
  () => import("@/components/ask/AskFooterBanners").then((m) => m.AskFooterBanners),
  { ssr: false },
);

const AskPageOverlaysSection = dynamic(
  () => import("@/components/ask/AskPageOverlaysSection").then((m) => m.AskPageOverlaysSection),
  { ssr: false },
);

const getServerWaitingQuestion = (): ActiveWaitingQuestion | null => null;

/**
 * Subscribes directly to the isolated ActiveStreamingTurnStore so live `kind: "question"` events
 * trigger mounting the dynamic ActiveWaitingQuestionBanner chunk without re-rendering AskPageContent
 * or downloading AskInputBanners during idle cold starts.
 */
const ConditionalWaitingQuestionBanner = memo(function ConditionalWaitingQuestionBanner({
  store,
  staticWaitingQuestion,
  isZh,
  bottomRef,
}: {
  store: ActiveStreamingTurnStore;
  staticWaitingQuestion: ActiveWaitingQuestion | null;
  isZh: boolean;
  bottomRef: RefObject<HTMLDivElement | null>;
}) {
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(() => onStoreChange()),
    [store],
  );
  const getSnapshot = useCallback(() => store.getWaitingQuestion(), [store]);
  const liveWaitingQuestion = useSyncExternalStore(subscribe, getSnapshot, getServerWaitingQuestion);
  const activeWaitingQuestion = liveWaitingQuestion ?? staticWaitingQuestion;

  if (!activeWaitingQuestion) return null;
  return (
    <ActiveWaitingQuestionBanner
      store={store}
      staticWaitingQuestion={staticWaitingQuestion}
      isZh={isZh}
      bottomRef={bottomRef}
    />
  );
});

const AskEnvironmentToolbelt = dynamic(
  () => import("@/components/ask/AskEnvironmentToolbelt").then((m) => m.AskEnvironmentToolbelt),
  {
    ssr: false,
    loading: () => (
      <div
        aria-hidden="true"
        className="h-9 w-full rounded-[10px] border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 animate-pulse"
      />
    ),
  },
);

const NO_TURNS: Turn[] = [];
/** Conversations deleted in this page's lifetime: no list fetched later brings them back (see loadConversations). */
const deletedConversationIds = new Set<string>();
/** Guards optimistic pin/rename edits against in-flight list fetches started before PATCH settled. */
const conversationMutations = createConversationMutationTracker();
const WAKE_COALESCE_MS = 3_000;

let askCache: CachedAskState | null = null;
registerAskMemoryCacheResetter(() => {
  askCache = null;
  deletedConversationIds.clear();
  conversationMutations.clear();
});
function getAskCache(): CachedAskState | null {
  return askCache;
}
function setAskCache(next: CachedAskState | null) {
  askCache = next;
}

function AskPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const idParam = searchParams.get("id");
  const qParam = searchParams.get("q");
  const newParam = searchParams.get("new");
  const deviceParam = searchParams.get("device");
  const modeParam = searchParams.get("mode") as ExecutionMode | null;

  const [initSnap] = useState<LocalConvSnapshot | null>(() => restoreInitialAskSnapshot(idParam, askCache));
  const initialRestoredFromSnapshotRef = useRef<boolean>(Boolean(initSnap));

  const inspectorActions = useMediaInspectorActions();
  const [streamingTurnStore] = useState<ActiveStreamingTurnStore>(() => new ActiveStreamingTurnStore());
  const streamingTurnStoreRef = useRef<ActiveStreamingTurnStore>(streamingTurnStore);
  const [staticTurns, setStaticTurns] = useState<Turn[]>(() => askCache?.turns || initSnap?.turns || []);
  const turns = staticTurns;
  const setTurns = setStaticTurns;
  const [visibleTailCount, setVisibleTailCount] = useState<number>(10);

  // A started conversation keeps its agent, device, project, session and folder (config-lock.ts)
  const configLocked = conversationConfigLocked(turns);
  const configLockedRef = useRef(configLocked);
  useLayoutEffect(() => {
    configLockedRef.current = configLocked;
  });

  const selection = useAskSelectionState({ askCache, initSnap, idParam, deviceParam, modeParam });
  const selectionHandles = selection.handles;
  const {
    selectedDevice,
    executionMode,
    selectedModel,
    selectedSessionId,
    permissionMode,
    sessionPreview,
    emptyConvId,
    activeConversationId,
    quotaOpen,
  } = selection;

  // Download AskMessageList in parallel with conversation fetch instead of serially after turns arrive
  const shouldPreloadMessageList = Boolean(
    idParam || initSnap || activeConversationId || askCache?.turns?.length || turns.length > 0,
  );
  useEffect(() => {
    if (!shouldPreloadMessageList) return;
    void preloadAskMessageList().catch(() => {});
  }, [shouldPreloadMessageList]);

  const rt = useAskRuntimeRefs(askCache);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const userScrolledAwayRef = useRef<boolean>(false);
  // Passed into useAskStreamingFlush to throttle hidden-tab updates and flush on visibilitychange
  const hiddenFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");

  const [streaming, setStreaming] = useState<boolean>(() => Boolean(askCache?.streaming || askCache?.activeRun));
  const fq = useAskFollowUpQueue({
    activeConversationIdRef: selection.activeConversationIdRef,
    turnsRef: rt.turnsRef,
  });
  const {
    followUps,
    waitingFollowUps,
    sentFollowUps,
    sentFollowUpTexts,
    followUpsRef,
    flushingFollowUpsRef,
    followUpConvRef,
    updateFollowUps,
  } = fq;
  const sendFollowUp = fq.dispatchFollowUp;
  const hasAnyFollowUps = followUps.length > 0;

  const aiComp = useAskAiCompaction({
    activeConversationIdRef: selection.activeConversationIdRef,
    streamingRef: rt.streamingRef,
    initialCompactMode: askCache?.compactMode || false,
    isZh,
  });

  const [backgroundTasks, setBackgroundTasks] = useState<Array<{ id: string; description?: string }>>([]);
  const [prevStreaming, setPrevStreaming] = useState<boolean>(streaming);
  if (streaming !== prevStreaming) {
    setPrevStreaming(streaming);
    if (!streaming) setBackgroundTasks([]);
  }
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);

  useAskMediaSync(turns, streaming, inspectorActions?.syncTurnsMedia);

  const { isConfigCollapsed, setIsConfigCollapsed, toggleConfigCollapsed } = useAskConfigCollapsed();
  const attachments = useAskAttachments(askShown);
  const viewportBottomOffset = useMobileKeyboardOffset();
  const { offline: isOffline, recovered: offlineRecovered } = useNetworkStatus();

  const sendWithTextRef = useRef<
    (
      textToSend: string,
      options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] },
    ) => Promise<void>
  >(async () => {});

  const { composerRef, initialInput, inputCacheRef, syncInputCache, setInput } = useAskComposerDraft({
    getAskCache,
    onAutoSubmit: (text) => void sendWithTextRef.current(text),
  });

  // Receive Remote Desktop "Ask AI" screenshot + contextual prompt without auto-submitting
  useEffect(() => {
    const applyPayload = (payload: RemoteAskBridgePayload | null) => {
      if (!payload || !payload.files.length) return;
      void attachments.addFiles(payload.files);
      if (payload.text) {
        const currentText = (composerRef.current?.getValue?.() || inputCacheRef.current || "").trim();
        if (!currentText) {
          setInput(payload.text);
        } else if (!currentText.includes(payload.text)) {
          setInput(`${currentText}\n${payload.text}`);
        }
      }
      composerRef.current?.focus();
    };

    const queued = consumePendingRemoteAskPayload();
    if (queued) applyPayload(queued);

    const onBridgeEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<RemoteAskBridgePayload>).detail;
      // Consume the module slot as well so a later remount does not duplicate the attachment
      consumePendingRemoteAskPayload();
      applyPayload(detail ?? null);
    };
    window.addEventListener(REMOTE_ASK_BRIDGE_EVENT, onBridgeEvent);
    return () => window.removeEventListener(REMOTE_ASK_BRIDGE_EVENT, onBridgeEvent);
  }, [attachments, composerRef, inputCacheRef, setInput]);
  const { patchLast, cancelScheduledTurnFlush } = useAskStreamingFlush({
    turnsRef: rt.turnsRef,
    streamingTurnStoreRef,
    streamingRef: rt.streamingRef,
    hiddenFlushTimerRef,
  });

  const replaceAskUrlWithRef = useCallback((url: string) => replaceAskUrl(rt.hiddenUrlRef, url), [rt.hiddenUrlRef]);
  const clearAskCache = useCallback(() => {
    askCache = null;
  }, []);
  const routerReplace = useCallback((url: string) => router.replace(url), [router]);

  const { quotas, scrollGestures, turnSel, detachStream, convActions } = useAskCoreHelpers({
    selection,
    aiComp,
    rt,
    askCache,
    initSnap,
    chatScrollRef,
    userScrolledAwayRef,
    streamingTurnStoreRef,
    inputCacheRef,
    turns,
    setTurns,
    streaming,
    setStreaming,
    setIsReconnecting,
    deletedConversationIds,
    conversationMutations,
    getAskCache,
    setAskCache,
    clearAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    routerReplace,
    cancelScheduledTurnFlush,
    setInput,
    defaultAskTitle: t.ask.title,
    deleteConfirmMessage: t.ask.deleteConfirm,
    isZh,
  });
  const { quotasData, setQuotasData, refreshQuotasNowRef, conversationActiveTool, conversationRecentTools } = quotas;
  const { scrollConversationToBottom } = scrollGestures;
  const {
    persistCurrentConfig,
    clearPendingConfigPatch,
    loadConversations,
    performStartNewChat,
    performTogglePinConversation,
    performDeleteConversation,
    activeConversation,
    displayConvTitle,
  } = convActions;

  const quotaModelId = useMemo(() => {
    if (selectedModel) return selectedModel;
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (turn.model && (!turn.execution_mode || turn.execution_mode === executionMode)) return turn.model;
    }
    return "";
  }, [selectedModel, turns, executionMode]);

  const currentModelQuota = useMemo(
    () => modelQuotaOf(quotasData, executionMode, quotaModelId),
    [quotasData, executionMode, quotaModelId],
  );

  const normalizeDeviceId = useCallback(
    (devStr?: string | null) => normalizeDeviceIdFromList(devStr, selectionHandles.devicesRef.current),
    [selectionHandles.devicesRef],
  );
  const applyCachedCascade = useCallback(
    (c: Cascade, mode: ExecutionMode) => applyCascadeSnapshotToSelection(c, mode, selectionHandles, normalizeDeviceId),
    [normalizeDeviceId, selectionHandles],
  );

  // Handle `/ask?new=1` BEFORE useAskConversationLoader's restoration effect runs so entering or
  // updating `/ask?new=1` always opens a fresh chat, strips `new=1` via history.replaceState, and
  // never steals focus or mutates URL/last-conv while `/ask` is dormant in RouteKeepAlive.
  const wantsNewChat = newParam === "1";
  useEffect(() => {
    if (!wantsNewChat || !askShown()) return;
    stripAskNewQueryParam();
    performStartNewChat();
  }, [wantsNewChat, performStartNewChat]);

  const { upsertConversationSummary, restoreCascade, loadEarlierHistoryTurns } = useAskConversationLoader({
    ...selection,
    ...aiComp,
    ...rt,
    idParam,
    qParam,
    turns,
    chatScrollRef,
    initialRestoredFromSnapshotRef,
    conversationMutations,
    getAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    normalizeDeviceId,
    scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
    setTurns,
    setVisibleTailCount,
    setStreaming,
  });

  const loadConversation = useCallback(
    async (
      id: string,
      options?: { limit?: number; preserveScroll?: boolean; force?: boolean; prefetched?: Promise<AskConversationDetail> },
    ) => {
      if (!id) return;
      const isSwitchingDifferentConv = Boolean(
        selectionHandles.activeConversationIdRef.current && selectionHandles.activeConversationIdRef.current !== id,
      );
      if (rt.streamingRef.current && !options?.force && !isSwitchingDifferentConv) return;
      clearPendingConfigPatch();
      rt.beginLoadConversation(id);
      const limitToUse = options?.limit !== undefined ? options.limit : 40;
      const preserveScroll = options?.preserveScroll ?? false;
      const gen = selectionHandles.beginRestore();
      replaceAskUrl(rt.hiddenUrlRef, `/ask?id=${id}`);
      setLastAskConversationId(id);
      try {
        if (options?.force || (rt.streamingRef.current && isSwitchingDifferentConv)) {
          invalidateApiCache(`/api/ask/conversations/${id}`);
          detachStream();
        }
        const forceRunCheck = Boolean(options?.force || isSwitchingDifferentConv);
        if (forceRunCheck) forgetRunStatus(id);
        streamingTurnStoreRef.current.set(null);
        selectionHandles.setHistoryOpen(false);
        selectionHandles.setSourcesOpen(false);
        hydrateCachedConversationForLoad({
          ...selectionHandles,
          id,
          preserveScroll,
          turnsRef: rt.turnsRef,
          pendingScrollToBottomRef: rt.pendingScrollToBottomRef,
          setTurns,
          applyCachedCascade,
          scrollConversationToBottom,
        });

        const data = await (options?.prefetched ?? api.getAskConversation(id, limitToUse));
        let runStatusOk = true;
        let runInfo = data.active_run ?? null;
        if (data.active_run === undefined) {
          const fallback = await api
            .getAskRunStatus(id, undefined, forceRunCheck ? { force: true } : undefined)
            .catch(() => ({ ok: false as const, run: null }));
          runStatusOk = fallback.ok;
          runInfo = fallback.run;
        }
        if (rt.lastRestoredIdRef.current !== id) return;
        await commitLoadedConversation({
          data,
          runInfo,
          runStatusOk,
          preserveScroll,
          gen,
          selection: selectionHandles,
          rt,
          followUpsRef,
          flushingFollowUpsRef,
          getAskCache,
          replaceAskUrl: replaceAskUrlWithRef,
          setLastAskConversationId,
          upsertConversationSummary,
          setTurns,
          setStreaming,
          setInput,
          scrollConversationToBottom,
          restoreCascade,
        });
      } catch (e) {
        console.error("Failed to load conversation:", e);
        if (/^API 404\b/.test(e instanceof Error ? e.message : "") && rt.lastRestoredIdRef.current === id) {
          if (!deletedConversationIds.has(id)) {
            await recoverFromDeletedConversation404({
              id,
              deletedIds: deletedConversationIds,
              removeConversation: (cid) => selectionHandles.setConversations((prev) => prev.filter((c) => c.id !== cid)),
              isStillCurrent: () => rt.lastRestoredIdRef.current === id,
              loadNext: (nextId) => void rt.loadConversationRef.current(nextId, { limit: 40 }),
              startNewChat: () => rt.startNewChatRef.current(),
            });
          }
        }
      } finally {
        selectionHandles.endRestore(gen);
      }
    },
    [
      applyCachedCascade,
      clearPendingConfigPatch,
      detachStream,
      flushingFollowUpsRef,
      followUpsRef,
      replaceAskUrlWithRef,
      restoreCascade,
      rt,
      scrollConversationToBottom,
      selectionHandles,
      setInput,
      setTurns,
      upsertConversationSummary,
    ],
  );
  const startNewChat = useCallback(() => performStartNewChat(), [performStartNewChat]);

  const togglePinConversation = useCallback(
    (e: React.MouseEvent, id: string, currentPinned?: boolean) => performTogglePinConversation(e, id, currentPinned),
    [performTogglePinConversation],
  );
  const deleteConversation = useCallback(
    (e: React.MouseEvent, id: string) => performDeleteConversation(e, id, startNewChat),
    [performDeleteConversation, startNewChat],
  );
  const openFromHistory = useCallback((id: string) => void loadConversation(id, { force: true }), [loadConversation]);

  // Keep online devices current via SSE device_status, desktop daemon IPC, and warmup polling
  useEffect(
    () =>
      startDevicePolling({
        fetch: () => api.getDevicesFresh(),
        current: () => selectionHandles.devicesRef.current,
        apply: (list) => selectionHandles.applyPolledDevices(list),
        visible: () => (typeof document === "undefined" || document.visibilityState === "visible") && askShown(),
        shouldPollFast: createDeviceWarmupGuard({ localDeviceId: () => selectionHandles.localDesktopDeviceIdRef.current }),
        subscribe: (trigger) =>
          subscribeDeviceWakeups(trigger, {
            onLocalDeviceId: (id) => selectionHandles.applyLocalDesktopDeviceId(id),
          }),
      }),
    [selectionHandles],
  );

  const postNativeLiveActivity = useCallback(
    (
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
    ) => {
      const liveCtx = selectionHandles.getLiveActivityContext();
      const cid = patch.conversationId || liveCtx.activeConversationId;
      if (!cid) return;
      const meta = resolveLiveActivityMeta({
        cid,
        conversations: liveCtx.conversations,
        lastSentQuestion: rt.getLastSentQuestion(),
        executionMode: liveCtx.executionMode,
        selectedDevice: liveCtx.selectedDevice,
        patchEngine: patch.engine,
        patchExecutionMode: patch.executionMode,
        resolveEngine: resolveLiveActivityEngine,
      });
      postNativeWebViewLiveActivity({
        action,
        conversationId: cid,
        title: meta.title,
        engine: meta.engine,
        deviceName: meta.deviceName,
        status: patch.status,
        currentStep: sanitizeLiveActivityStep(patch.currentStep, patch.status, action),
        stepCount: patch.stepCount,
        toolName: patch.toolName,
        startedAtEpoch: patch.startedAtEpoch,
      });
    },
    [rt, selectionHandles],
  );

  const handleStreamTerminalEvent = useCallback((evt: RunStreamEvent) => {
    if (evt.type === "cancelled") setBackgroundTasks([]);
  }, []);

  const { startAskStream, attachRun } = useAskStreamRunner({
    ...selection,
    ...aiComp,
    ...rt,
    locale,
    errorFallbackText: t.ask.error,
    attachSyncStepLabel: t.ask.syncingProgress || "正在同步任务进度...",
    streamingTurnStoreRef,
    getAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    patchLast,
    cancelScheduledTurnFlush,
    setStaticTurns,
    setStreaming,
    setIsReconnecting,
    setBackgroundTasks,
    normalizeDeviceId,
    persistCurrentConfig,
    updateFollowUps,
    postNativeLiveActivity,
    scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
    loadConversations,
    onTerminalEvent: handleStreamTerminalEvent,
  });

  const stopRun = useCallback(() => {
    rt.abortActiveRun();
    setStreaming(false);
    setIsReconnecting(false);
    applyStopRunSideEffects({
      convId: selectionHandles.getActiveConversationId(),
      cache: askCache,
      clearSnapshot: clearRunningTurnSnapshot,
      postLiveActivityEnd: (convId) =>
        postNativeLiveActivity("end", { conversationId: convId, status: "cancelled", currentStep: t.ask.stoppedStep }),
    });
  }, [postNativeLiveActivity, rt, selectionHandles, t.ask.stoppedStep]);

  const sendWithText = useCallback(
    async (
      textToSend: string,
      options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] },
    ) => {
      const rawQuestion = textToSend.trim();
      const sendImages = options?.images || [];
      const sendAttachments = options?.attachments || [];
      if ((!rawQuestion && sendImages.length === 0 && sendAttachments.length === 0) || rt.streamingRef.current) return;
      const question = resolveQuestionForAttachments(rawQuestion, sendImages, sendAttachments, locale);
      rt.prepareSendRuntime(question);

      const effectiveSessionId = options?.overrideSessionId !== undefined ? options.overrideSessionId : selectedSessionId;
      const history = buildAskHistoryPayload(turns);
      const { ctrl, cursor } = prepareOptimisticAskSend({
        question,
        sendImages,
        sendAttachments,
        turns,
        effectiveSessionId,
        selection,
        rt,
        streamingTurnStoreRef,
        getAskCache,
        setInput,
        setIsConfigCollapsed,
        setStaticTurns,
        setStreaming,
        scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
        postNativeLiveActivity,
      });

      const payload = buildAskStreamPayload({
        question,
        images: sendImages,
        attachments: sendAttachments,
        activeConversationId,
        history,
        selectedDevice,
        cwd: selection.cwd,
        executionMode,
        selectedModel,
        selectedEffort: selection.selectedEffort,
        permissionMode,
        effectiveSessionId,
        forceCompact: options?.forceCompact,
        selectedProjectId: selection.selectedProjectId,
        worktreeMode: selection.worktreeMode,
        codeDevice: selection.codeDevice,
      });
      await startAskStream({ ...payload, permission_mode: permissionMode, }, cursor, ctrl);
    },
    [
      activeConversationId,
      executionMode,
      locale,
      permissionMode,
      postNativeLiveActivity,
      rt,
      scrollGestures,
      selectedDevice,
      selectedModel,
      selectedSessionId,
      selection,
      setInput,
      setIsConfigCollapsed,
      startAskStream,
      turns,
    ],
  );
  useLayoutEffect(() => {
    sendWithTextRef.current = sendWithText;
  });

  const { workbench, cascade } = useAskInteractiveControllers({
    selection,
    aiComp,
    rt,
    attachments,
    scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
    convActions,
    refreshQuotasNowRef,
    turns,
    setTurns,
    streaming,
    setStreaming,
    configLockedRef,
    followUpsRef,
    flushingFollowUpsRef,
    followUpConvRef,
    composerRef,
    sendWithTextRef,
    sendFollowUp,
    updateFollowUps,
    setInput,
    normalizeDeviceId,
    detachStream,
    startNewChat,
    loadConversation,
    upsertConversationSummary,
    getAskCache,
    wakeCoalesceMs: WAKE_COALESCE_MS,
    isZh,
  });

  const cascadeActions = cascade.actions;

  useEffect(() => {
    const offCaps = onLiveEvent("device_capabilities", () => void cascadeActions.reloadCapabilitiesRef.current?.(false));
    const offDisc = onLiveEvent("device_discovery", () => {
      invalidateApiCache("/api/projects");
      refreshProjectsAfterDiscovery({
        isRestoring: selectionHandles.isRestoringRef.current,
        configLocked: configLockedRef.current,
        streaming: rt.streamingRef.current,
        modeNow: selectionHandles.executionModeRef.current,
        selectedProjectId: selectionHandles.selectedProjectIdRef.current,
        cwd: selectionHandles.cwdRef.current,
        selectedDevice: selectionHandles.selectedDeviceRef.current,
        folderDev: selectionHandles.folderDev,
        setProjects: selectionHandles.setProjects,
        saveCachedProjects,
        reloadProjectsForMode: (m, d) => rt.loadProjectsRef.current?.(m, d),
      });
    });
    return () => {
      offCaps();
      offDisc();
    };
  }, [cascadeActions.reloadCapabilitiesRef, rt.loadProjectsRef, rt.streamingRef, selectionHandles]);

  const loadProjectsForMode = useCallback(
    async (mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => {
      const toolId = AGENT_TOOL_ID[mode];
      const ticket = selectionHandles.nextProjectsTicket();
      const clearProject = selectionHandles.clearSelectedProjectAndSessions;
      if (!toolId) {
        if (!selectionHandles.isRestoringRef.current) {
          selectionHandles.setProjects([]);
          clearProject();
        }
        return;
      }
      const devToUse = targetDev !== undefined ? targetDev : selectionHandles.selectedDeviceRef.current;
      const listDev = selectionHandles.folderDev(devToUse);
      const startConvId = selectionHandles.activeConversationIdRef.current;
      selectionHandles.setProjects(getCachedProjects(toolId, listDev));
      try {
        let list = (await api.listProjects(toolId, listDev)) || [];
        if (ticket !== selectionHandles.projectsReqRef.current) return;
        let usedCrossToolFallback = false;
        if (list.length === 0) {
          const fallbackAll = (await api.listProjects(undefined, listDev)) || [];
          if (ticket !== selectionHandles.projectsReqRef.current) return;
          list = fallbackAll.filter((p) => p.tool_id !== "obsidian");
          usedCrossToolFallback = true;
        }
        const curProjId = selectionHandles.selectedProjectIdRef.current;
        const isRestoringRef = selectionHandles.isRestoringRef;
        if (isRestoringRef.current && curProjId) {
          const merged = await fetchRestoredProjectFallback(
            list,
            curProjId,
            () => ticket === selectionHandles.projectsReqRef.current,
            (title) => selectionHandles.applySelectedProjectTitle(title),
            isUuidOrHash,
          );
          if (!merged) return;
          list = merged;
        }
        selectionHandles.setProjects(list);
        saveCachedProjects(toolId, listDev, list);
        // Abort auto-selection if restoring, locked (sync turnsRef check), switched conversation,
        // or if the list came from an unfiltered cross-tool fallback (never auto-pick another tool's project).
        if (
          isRestoringRef.current ||
          configLockedRef.current ||
          rt.turnsRef.current.length > 0 ||
          selectionHandles.activeConversationIdRef.current !== startConvId ||
          usedCrossToolFallback
        ) {
          return;
        }

        let target = matchProjectTarget(list, curProjId, preferredTitle, selectionHandles.projectsRef.current);
        if (
          !target &&
          shouldAutoSelectDefaultProject({
            configLocked: configLockedRef.current || rt.turnsRef.current.length > 0,
            isRestoring: isRestoringRef.current,
            currentProjectId: curProjId,
            currentCwd: selectionHandles.cwdRef.current,
            concreteDevice: isConcreteDevice(devToUse),
          })
        ) {
          target = list[0];
        }
        applyResolvedProjectSelection({
          target,
          list,
          curProjId,
          devToUse,
          listDev,
          currentCwd: selectionHandles.cwdRef.current,
          onSelectProject: (id, l, d) => void cascadeActions.handleSelectProject(id, l, d),
          setCwd: selectionHandles.setCwd,
          setShowCwd: selectionHandles.setShowCwd,
          clearProject,
          persistCleared: () => persistCurrentConfig({ project_id: "", session_id: "", cwd: "" }),
          resolvePath: projectPathOn,
          isWithin: pathWithin,
        });
      } catch (e) {
        if (ticket !== selectionHandles.projectsReqRef.current) return;
        console.error("Failed to load projects:", e);
        if (!selectionHandles.isRestoringRef.current && !configLockedRef.current && rt.turnsRef.current.length === 0) {
          selectionHandles.setProjects([]);
          clearProject();
        }
      }
    },
    [cascadeActions, persistCurrentConfig, rt.turnsRef, selectionHandles],
  );
  useLayoutEffect(() => {
    rt.syncHandlers({
      loadConversation,
      startNewChat,
      postNativeLiveActivity,
      attachRun,
      loadProjects: loadProjectsForMode,
    });
  });

  const handleDeviceChange = (newDev: string) => {
    if (configLockedRef.current) return;
    cascade.performDeviceChange(newDev);
  };

  const handleCodeDeviceChange = (next: string) => {
    if (configLockedRef.current) return;
    cascade.performCodeDeviceChange(next);
  };

  const handleSelectMode = (mode: ExecutionMode) => {
    if (configLockedRef.current) return;
    cascade.performSelectMode(mode);
  };

  const handleDeviceChangeRef = useRef(handleDeviceChange);
  const handleCodeDeviceChangeRef = useRef(handleCodeDeviceChange);
  useLayoutEffect(() => {
    handleDeviceChangeRef.current = handleDeviceChange;
    handleCodeDeviceChangeRef.current = handleCodeDeviceChange;
  });
  const stableHandleDeviceChange = useCallback((newDev: string) => handleDeviceChangeRef.current(newDev), []);
  const stableHandleCodeDeviceChange = useCallback((next: string) => handleCodeDeviceChangeRef.current(next), []);

  const handleSelectSession = useCallback(
    async (sid: string) => {
      const openSessionConversation = (id: string) => {
        selectionHandles.activateSessionConversationId(id);
        rt.markSessionConversationOpened(id);
        replaceAskUrl(rt.hiddenUrlRef, `/ask?id=${id}`);
        setLastAskConversationId(id);
      };
      await cascadeActions.performSelectSession(sid, openSessionConversation);
    },
    [cascadeActions, rt, selectionHandles],
  );

  useEffect(() => {
    if (qParam && !streaming && rt.claimInitialQuerySend()) {
      void sendWithText(qParam);
    }
  }, [qParam, rt, sendWithText, streaming]);

  // Global keyboard shortcuts (reads latest overlay/handler snapshot via ref so listener never tears down)
  const shortcutCtxRef = useRef({
    quotaOpen,
    shareModalOpen: turnSel.shareModalOpen,
    shortcutsOpen: selection.shortcutsOpen,
    gitDiffOpen: workbench.gitDiffOpen,
    handoffOpen: workbench.handoffOpen,
    sourcesOpen: selection.sourcesOpen,
    historyOpen: selection.historyOpen,
    streaming,
    startNewChat,
    handleExportMarkdown: turnSel.handleExportMarkdown,
    setGitDiffInit: workbench.setGitDiffInit,
    setGitDiffOpen: workbench.setGitDiffOpen,
    persistCurrentConfig,
    stopRun,
    isZh,
  });
  useLayoutEffect(() => {
    shortcutCtxRef.current = {
      quotaOpen,
      shareModalOpen: turnSel.shareModalOpen,
      shortcutsOpen: selection.shortcutsOpen,
      gitDiffOpen: workbench.gitDiffOpen,
      handoffOpen: workbench.handoffOpen,
      sourcesOpen: selection.sourcesOpen,
      historyOpen: selection.historyOpen,
      streaming,
      startNewChat,
      handleExportMarkdown: turnSel.handleExportMarkdown,
      setGitDiffInit: workbench.setGitDiffInit,
      setGitDiffOpen: workbench.setGitDiffOpen,
      persistCurrentConfig,
      stopRun,
      isZh,
    };
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (!askShown()) return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const cur = shortcutCtxRef.current;
      const hasOpenOverlay =
        cur.quotaOpen ||
        cur.shareModalOpen ||
        cur.shortcutsOpen ||
        cur.gitDiffOpen ||
        cur.handoffOpen ||
        cur.sourcesOpen ||
        hasBlockingAskOverlay();
      const action = resolveAskShortcut(e, {
        historyOpen: cur.historyOpen,
        canStop: cur.streaming && Boolean(rt.abortRef.current),
        permissionModes: supportsPermissionModes(selectionHandles.executionModeRef.current),
        hasOpenOverlay,
      });
      if (!action) return;
      e.preventDefault();
      runAskShortcutAction(action, {
        startNewChat: cur.startNewChat,
        handleExportMarkdown: cur.handleExportMarkdown,
        toggleHistory: () => selectionHandles.setHistoryOpen((prev) => !prev),
        closeHistory: () => selectionHandles.setHistoryOpen(false),
        openTerminal: () => {
          cur.setGitDiffInit({ tab: "terminal" });
          cur.setGitDiffOpen(true);
        },
        openGit: () => {
          cur.setGitDiffInit(null);
          cur.setGitDiffOpen(true);
        },
        setPermissionMode: selectionHandles.setPermissionMode,
        persistPermissionMode: (next) => cur.persistCurrentConfig({ permission_mode: next }),
        stopRun: cur.stopRun,
        toggleShortcuts: () => selectionHandles.setShortcutsOpen((v) => !v),
        focusComposer: () => composerRef.current?.focus(),
        isZh: cur.isZh,
      });
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [composerRef, rt.abortRef, selectionHandles]);

  // Expose global task cancellation for Native App / Live Activity bridge
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__memento_stop_task = (convId?: string) => {
      const targetId = convId || selectionHandles.activeConversationIdRef.current;
      if (targetId) {
        postNativeLiveActivity("end", { conversationId: targetId, status: "cancelled", currentStep: t.ask.stoppedStep });
        api.cancelAskRun(targetId).catch((err) => {
          logWebDiag("ask.native_stop_cancel_run_failed", err, { targetId });
        });
        rt.abortActiveRun();
        setStreaming(false);
      }
    };
    return () => {
      delete window.__memento_stop_task;
      // Never end Live Activity on effect cleanup: runs outlive the page (R-RUN-OUTLIVES-PAGE)
    };
  }, [postNativeLiveActivity, rt, selectionHandles, t.ask.stoppedStep]);

  useDesktopSnapshots({ setAttachedImages: attachments.setAttachedImages, composerRef, isZh });

  const previewTurns =
    sessionPreview &&
    sessionPreview.convId === (activeConversationId || "") &&
    sessionPreview.convId === emptyConvId &&
    sessionPreview.sid === selectedSessionId
      ? sessionPreview.turns
      : NO_TURNS;

  const { placeholderText, compactPlaceholderText } = computeAskPlaceholders({
    executionMode,
    selectedDevice,
    currentDev: cascade.currentDev,
    isZh,
    labels: t.ask,
  });
  const staticWaitingQuestion = useMemo(() => findWaitingQuestionInTurns(turns), [turns]);
  const sessionPicked = !activeConversationId || activeConversation?.config?.origin_session_id === selectedSessionId;

  const refreshHistoryConversations = useCallback(() => void loadConversations("all", { force: true }), [loadConversations]);
  const { fileInputRef } = attachments;
  const handleOpenFilePicker = useCallback(() => fileInputRef.current?.click(), [fileInputRef]);
  const handleFocusMobileCollapse = useCallback(() => setIsConfigCollapsed(true), [setIsConfigCollapsed]);

  const { toolbeltDeviceState, toolbeltProjectState, toolbeltSessionState, toolbeltModelState } = useAskToolbeltProps({
    selection,
    isCurrentDevOnline: cascade.isCurrentDevOnline,
    isRefreshingCaps: cascade.isRefreshingCaps,
    quotasData,
    activeConversation,
  });
  const toolbeltActions = useMemo(
    () => ({
      handleDeviceChange: stableHandleDeviceChange,
      handleCodeDeviceChange: stableHandleCodeDeviceChange,
      handleSelectProject: cascadeActions.handleSelectProject,
      handleSelectSession,
      refreshSessionsOnOpen: cascadeActions.refreshSessionsOnOpen,
      reloadCapabilities: cascadeActions.reloadCapabilities,
      persistCurrentConfig,
      takeOverCascade: selectionHandles.takeOverCascade,
      setCwd: selectionHandles.setCwd,
      setShowCwd: selectionHandles.setShowCwd,
      pinDeviceForCwd: cascadeActions.pinDeviceForCwd,
      setWorktreeMode: selectionHandles.setWorktreeMode,
      setSelectedProjectId: selectionHandles.setSelectedProjectId,
      setSelectedSessionId: selectionHandles.setSelectedSessionId,
      setSessions: selectionHandles.setSessions,
      setSelectedModel: selectionHandles.setSelectedModel,
      setSelectedEffort: selectionHandles.setSelectedEffort,
      setIsCustomModel: selectionHandles.setIsCustomModel,
      setPermissionMode: selectionHandles.setPermissionMode,
    }),
    [stableHandleDeviceChange, stableHandleCodeDeviceChange, cascadeActions, handleSelectSession, persistCurrentConfig, selectionHandles],
  );

  const availableModes = [
    ...buildAllAskModeOptions(t.ask, cascade.selectedDeviceAcpAgents, executionMode),
  ].filter((m) => !configLocked || m.id === executionMode);

  const toolbarLeftSlot = useMemo(
    () =>
      isConfigCollapsed ? (
        <AskConfigSummaryBar
          t={t}
          isZh={isZh}
          executionMode={executionMode}
          selectedDevice={selectedDevice}
          currentDev={cascade.currentDev}
          devices={selection.devices}
          isCurrentDevOnline={cascade.isCurrentDevOnline}
          selectedProjectId={selection.selectedProjectId}
          selectedProjectTitle={selection.selectedProjectTitle}
          projects={selection.projects}
          cwd={selection.cwd}
          selectedModel={selectedModel}
          selectedEffort={selection.selectedEffort}
          permissionMode={permissionMode}
          selectedSessionId={selectedSessionId}
          sessions={selection.sessions}
          sessionPicked={sessionPicked}
          displayConvTitle={displayConvTitle}
          activeConversationId={activeConversationId}
          toggleConfigCollapsed={toggleConfigCollapsed}
          setQuotaOpen={selection.setQuotaOpen}
        />
      ) : (
        <button
          type="button"
          onClick={toggleConfigCollapsed}
          aria-expanded={true}
          aria-label={isZh ? "收起完整配置面板" : "Collapse configuration panel"}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium text-[var(--aurora-fg2)] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:text-[var(--aurora-fg1)] transition-[background-color,color,border-color,transform] duration-150 active:scale-[0.97] cursor-pointer"
        >
          <Icon name="sliders" size={12.5} />
          <span>{isZh ? "收起高级配置" : "Hide Config"}</span>
          <Icon name="chevron_up" size={11.5} />
        </button>
      ),
    [
      isConfigCollapsed,
      t,
      isZh,
      executionMode,
      selectedDevice,
      cascade.currentDev,
      selection.devices,
      cascade.isCurrentDevOnline,
      selection.selectedProjectId,
      selection.selectedProjectTitle,
      selection.projects,
      selection.cwd,
      selectedModel,
      selection.selectedEffort,
      permissionMode,
      selectedSessionId,
      selection.sessions,
      sessionPicked,
      displayConvTitle,
      activeConversationId,
      toggleConfigCollapsed,
      selection.setQuotaOpen,
    ],
  );

  const hasFooterBanners =
    waitingFollowUps.length > 0 ||
    attachments.attachedImages.length > 0 ||
    attachments.attachedFiles.length > 0 ||
    (executionMode === "ai" && (turns.length > 0 || Boolean(aiComp.aiContext?.has_checkpoint)));

  const hasOpenAskOverlay =
    turnSel.shareModalOpen ||
    selection.shortcutsOpen ||
    workbench.gitDiffOpen ||
    workbench.handoffOpen ||
    selection.historyOpen ||
    selection.sourcesOpen;

  return (
    <div
      data-ask-streaming={streaming ? "1" : undefined}
      className="w-full flex h-full rounded-none border-0 bg-[var(--aurora-bg)] overflow-hidden relative"
    >
      <OfflineCapsule offline={isOffline} recovered={offlineRecovered} />

      <div className="ask-center-pane flex-1 flex flex-col h-full min-w-0 overflow-hidden relative bg-transparent">
        <AskMainHeaderAndList
          selection={selection}
          rt={rt}
          scrollGestures={scrollGestures}
          turnSel={turnSel}
          workbench={workbench}
          convActions={convActions}
          chatScrollRef={chatScrollRef}
          userScrolledAwayRef={userScrolledAwayRef}
          streamingTurnStore={streamingTurnStore}
          composerRef={composerRef}
          setInput={setInput}
          getAskCache={getAskCache}
          turns={turns}
          staticTurns={staticTurns}
          previewTurns={previewTurns}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          streaming={streaming}
          isReconnecting={isReconnecting}
          sentFollowUps={sentFollowUps}
          sentFollowUpTexts={sentFollowUpTexts}
          quotasData={quotasData}
          currentModelQuota={currentModelQuota}
          initialConvId={askCache?.activeConversationId || initSnap?.id || null}
          onOpenHistory={selection.openHistory}
          onOpenQuota={selection.openQuota}
          onNewChat={startNewChat}
          onOpenFromHistory={openFromHistory}
          onLoadAllHistoryTurns={loadEarlierHistoryTurns}
          isZh={isZh}
          t={t}
        />

        <footer
          data-ask-footer="true"
          data-has-followups={hasAnyFollowUps ? "true" : undefined}
          className="shrink-0 ask-gutter-x pt-1.5 sm:pt-2 bg-[var(--aurora-bg)]"
          style={{
            ["--ask-kb-offset" as string]: `${viewportBottomOffset}px`,
            paddingBottom:
              viewportBottomOffset > 0
                ? `${viewportBottomOffset + 4}px`
                : "max(0.625rem, calc(env(safe-area-inset-bottom, 0px) + 0.375rem))",
            transition: "padding-bottom 0.15s cubic-bezier(0.16, 1, 0.3, 1)",
          }}
        >
          <div className="ask-content-column min-w-0 box-border">
            {streaming && backgroundTasks.length > 0 && (
              <BackgroundTasksBanner streaming={streaming} backgroundTasks={backgroundTasks} isZh={isZh} />
            )}
            <AskDragDropSurface
              isDraggingOver={attachments.isDraggingOver}
              setIsDraggingOver={attachments.setIsDraggingOver}
              onDropFiles={(files) => void attachments.addFiles(files)}
              isZh={isZh}
            >
              {hasFooterBanners && (
                <AskFooterBanners
                  streaming={streaming}
                  waitingFollowUps={waitingFollowUps}
                  onRemoveFollowUp={fq.removeWaitingFollowUp}
                  attachedImages={attachments.attachedImages}
                  attachedFiles={attachments.attachedFiles}
                  onRemoveImage={attachments.removeAttachedImage}
                  onRemoveFile={attachments.removeAttachedFile}
                  onRetryFile={attachments.retryAttachedFile}
                  executionMode={executionMode}
                  aiContext={aiComp.aiContext}
                  turnCount={turns.length}
                  activeConversationId={activeConversationId}
                  isCompactingAi={aiComp.isCompactingAi}
                  aiCompactSavedText={aiComp.aiCompactSavedText}
                  onCompactAiNow={aiComp.handleCompactAiNow}
                  onResetAiCheckpoint={aiComp.handleResetAiCheckpoint}
                  isZh={isZh}
                />
              )}

              <ConditionalWaitingQuestionBanner
                store={streamingTurnStore}
                staticWaitingQuestion={staticWaitingQuestion}
                isZh={isZh}
                bottomRef={rt.bottomRef}
              />

              <AskComposerDock
                composerRef={composerRef}
                fileInputRef={attachments.fileInputRef}
                initialValue={initialInput}
                onCacheSync={syncInputCache}
                onSendText={workbench.handleSendFromComposer}
                onStop={stopRun}
                onFileChange={attachments.handleFileChange}
                onPaste={attachments.handlePaste}
                onOpenFilePicker={handleOpenFilePicker}
                onFocusMobileCollapse={handleFocusMobileCollapse}
                onWarmupAsk={convActions.handleWarmupAsk}
                onDeviceSwitch={stableHandleDeviceChange}
                turnsRef={rt.turnsRef}
                bottomRef={rt.bottomRef}
                devices={selection.devices}
                selectedDevice={selectedDevice}
                configLocked={configLocked}
                executionMode={executionMode}
                streaming={streaming}
                isReconnecting={isReconnecting}
                attachedImageCount={attachments.attachedImages.length}
                attachedFileCount={attachments.attachedFiles.length}
                isUploadingAttachments={attachments.isUploadingAttachments}
                placeholderText={placeholderText}
                compactPlaceholderText={compactPlaceholderText}
                sendLabel={t.ask.send}
                stopLabel={t.ask.stop}
                isZh={isZh}
                toolbarLeftSlot={toolbarLeftSlot}
              />

              <div
                className="ask-footer-extras w-full max-w-full min-w-0 box-border overflow-y-auto overflow-x-hidden overscroll-contain"
                style={{ maxHeight: viewportBottomOffset > 0 ? "40dvh" : "min(72dvh, 760px)" }}
              >
                {!isConfigCollapsed && (
                  <div className="w-full max-w-full min-w-0 overflow-x-hidden box-border pt-2.5 pb-2 mt-2 border-t border-[var(--aurora-border)]/50">
                    <AskModeSelectorBar
                      modes={availableModes}
                      executionMode={executionMode}
                      configLocked={configLocked}
                      onSelectMode={handleSelectMode}
                      isZh={isZh}
                    />

                    {configLocked && (
                      <div
                        role="note"
                        className="flex flex-wrap items-center gap-x-2 gap-y-1.5 mb-2 px-2.5 py-1.5 rounded-[10px] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[11.5px] text-[var(--aurora-fg2)] min-w-0 box-border"
                      >
                        <div className="flex items-start gap-1.5 flex-1 min-w-[200px]">
                          <Icon name="lock" size={12} style={{ color: "var(--aurora-fg3)", flexShrink: 0, marginTop: 2 }} />
                          <span className="flex-1 min-w-0 leading-[1.45]">{t.ask.configLocked}</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                          <button
                            type="button"
                            onClick={startNewChat}
                            className="inline-flex items-center gap-1 px-2.5 py-[3px] rounded-lg border border-transparent bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:opacity-90 text-[11.5px] font-semibold cursor-pointer whitespace-nowrap shrink-0 transition-opacity"
                          >
                            <Icon name="plus" size={11} />
                            {t.ask.newChat}
                          </button>
                          {activeConversationId && turns.length > 0 && (
                            <button
                              type="button"
                              onClick={workbench.handleOpenHandoffTopBar}
                              className="inline-flex items-center gap-1 px-2.5 py-[3px] rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] text-[11.5px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
                            >
                              <Icon name="arrow_right" size={11} />
                              {t.ask.handoffAgent}
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    <AskEnvironmentToolbelt
                      deviceState={toolbeltDeviceState}
                      projectState={toolbeltProjectState}
                      sessionState={toolbeltSessionState}
                      modelState={toolbeltModelState}
                      actions={toolbeltActions}
                      configLocked={configLocked}
                      configLockedRef={configLockedRef}
                      isZh={isZh}
                      t={t}
                    />

                    {selectedSessionId && (
                      <SessionResumeBanner
                        sessionId={selectedSessionId}
                        sessions={selection.sessions}
                        activeConversation={activeConversation}
                        conversations={selection.conversations}
                        displayConvTitle={displayConvTitle}
                        turns={turns}
                        totalTurns={selection.totalTurns}
                        knownCost={selection.sessionCosts[selectedSessionId]}
                        compactMode={aiComp.compactMode}
                        showContext={selection.showSessionContext}
                        onToggleContext={() => selection.setShowSessionContext(!selection.showSessionContext)}
                        onExit={configLocked ? undefined : () => handleSelectSession("")}
                        executionMode={executionMode}
                        inOpenConversation={Boolean(activeConversationId)}
                        picked={sessionPicked}
                      />
                    )}
                  </div>
                )}
              </div>
            </AskDragDropSurface>
          </div>
        </footer>
      </div>

      {quotaOpen && (
        <AgentQuotaPopover
          isOpen={quotaOpen}
          onClose={selection.closeQuota}
          deviceId={selectedDevice}
          initialData={quotasData}
          onDataChange={setQuotasData}
          activeTool={conversationActiveTool}
          recentTools={conversationRecentTools}
          activeModelId={currentModelQuota?.perModel ? currentModelQuota.modelId : quotaModelId}
        />
      )}

      {hasOpenAskOverlay && (
        <AskPageOverlaysSection
          selection={selection}
          turnSel={turnSel}
          workbench={workbench}
          convActions={convActions}
          turns={turns}
          setTurns={setTurns}
          onOpenFromHistory={openFromHistory}
          onStartNewChat={startNewChat}
          onDeleteConversation={deleteConversation}
          onTogglePinConversation={togglePinConversation}
          onRefreshConversations={refreshHistoryConversations}
          loadConversation={loadConversation}
          loadConversations={loadConversations}
          isZh={isZh}
          t={t}
        />
      )}

      <ConditionalMediaInspectorPanel />
    </div>
  );
}

export default function AskPage() {
  return (
    <Suspense fallback={<AskPageSkeleton />}>
      <MediaInspectorProvider>
        <AskPageContent />
      </MediaInspectorProvider>
    </Suspense>
  );
}
