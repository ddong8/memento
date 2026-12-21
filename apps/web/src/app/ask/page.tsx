"use client";

import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { clearRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import { supportsPermissionModes } from "@/lib/ask/permission-mode";
import { api, forgetRunStatus, invalidateApiCache } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import {
  MediaInspectorProvider,
  useMediaInspector,
  useMediaInspectorActions,
} from "@/components/viewers/MediaInspectorContext";
import { OfflineCapsule } from "@/components/ask/StatusCapsules";
import { ActiveStreamingTurnStore, findWaitingQuestionInTurns } from "@/components/ask/ActiveStreamingTurnBubble";
import { ActiveWaitingQuestionBanner } from "@/components/ask/AskInputBanners";
import { AskEnvironmentToolbelt } from "@/components/ask/AskEnvironmentToolbelt";
import { AskConfigSummaryBar } from "@/components/ask/AskConfigSummaryBar";
import { AskFooterBanners } from "@/components/ask/AskFooterBanners";
import { AskMainHeaderAndList } from "@/components/ask/AskMainHeaderAndList";
import { AskComposerDock } from "@/components/ask/AskComposerDock";
import { AskPageOverlaysSection } from "@/components/ask/AskPageOverlaysSection";
import { AskPageSkeleton } from "@/components/ask/AskPageSkeleton";
import { AskDragDropSurface, AskModeSelectorBar } from "@/components/ask/AskFooterParts";
import { hydrateCachedConversationForLoad } from "@/components/ask/useAskConversationActions";
import { useAskConfigCollapsed, useAskMediaSync } from "@/components/ask/useAskWorkbenchControllers";
import { useMobileKeyboardOffset } from "@/hooks/useMobileKeyboardOffset";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { useAskConversationLoader } from "@/hooks/ask/useAskConversationLoader";
import { useAskStreamRunner } from "@/hooks/ask/useAskStreamRunner";
import { useAskAttachments, useDesktopSnapshots } from "@/hooks/ask/useAskAttachments";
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
import { summarizeModeQuota } from "@/lib/ask/quota-status";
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

/** Only mounts the dynamic MediaInspectorPanel chunk once opened or when the conversation has media. */
const ConditionalMediaInspectorPanel = memo(function ConditionalMediaInspectorPanel() {
  const inspector = useMediaInspector();
  if (!inspector || (!inspector.isOpen && inspector.mediaList.length === 0)) {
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
  const { persistCurrentConfig, clearPendingConfigPatch, loadConversations, activeConversation, displayConvTitle } = convActions;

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
  const getModeQuotaSummary = (mode: ExecutionMode) =>
    summarizeModeQuota(quotasData, mode, executionMode, currentModelQuota);

  const normalizeDeviceId = useCallback(
    (devStr?: string | null) => normalizeDeviceIdFromList(devStr, selection.devicesRef.current),
    [selection.devicesRef],
  );
  const applyCachedCascade = useCallback(
    (c: Cascade, mode: ExecutionMode) => applyCascadeSnapshotToSelection(c, mode, selection, normalizeDeviceId),
    [normalizeDeviceId, selection],
  );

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
    async (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => {
      if (!id) return;
      const isSwitchingDifferentConv = Boolean(
        selection.activeConversationIdRef.current && selection.activeConversationIdRef.current !== id,
      );
      if (rt.streamingRef.current && !options?.force && !isSwitchingDifferentConv) return;
      clearPendingConfigPatch();
      rt.beginLoadConversation(id);
      const limitToUse = options?.limit !== undefined ? options.limit : 40;
      const preserveScroll = options?.preserveScroll ?? false;
      const gen = selection.beginRestore();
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
        selection.setHistoryOpen(false);
        selection.setSourcesOpen(false);
        hydrateCachedConversationForLoad({
          ...selection,
          id,
          preserveScroll,
          turnsRef: rt.turnsRef,
          pendingScrollToBottomRef: rt.pendingScrollToBottomRef,
          setTurns,
          applyCachedCascade,
          scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
        });

        const data = await api.getAskConversation(id, limitToUse);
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
          selection,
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
          scrollConversationToBottom: scrollGestures.scrollConversationToBottom,
          restoreCascade,
        });
      } catch (e) {
        console.error("Failed to load conversation:", e);
        if (/^API 404\b/.test(e instanceof Error ? e.message : "") && rt.lastRestoredIdRef.current === id) {
          if (!deletedConversationIds.has(id)) {
            await recoverFromDeletedConversation404({
              id,
              deletedIds: deletedConversationIds,
              removeConversation: (cid) => selection.setConversations((prev) => prev.filter((c) => c.id !== cid)),
              isStillCurrent: () => rt.lastRestoredIdRef.current === id,
              loadNext: (nextId) => void rt.loadConversationRef.current(nextId, { limit: 40 }),
              startNewChat: () => rt.startNewChatRef.current(),
            });
          }
        }
      } finally {
        selection.endRestore(gen);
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
      scrollGestures,
      selection,
      setInput,
      setTurns,
      upsertConversationSummary,
    ],
  );
  const startNewChat = useCallback(() => convActions.performStartNewChat(), [convActions]);

  const togglePinConversation = useCallback(
    (e: React.MouseEvent, id: string, currentPinned?: boolean) => convActions.performTogglePinConversation(e, id, currentPinned),
    [convActions],
  );
  const deleteConversation = useCallback(
    (e: React.MouseEvent, id: string) => convActions.performDeleteConversation(e, id, startNewChat),
    [convActions, startNewChat],
  );
  const openFromHistory = useCallback((id: string) => void loadConversation(id, { force: true }), [loadConversation]);

  // Keep online devices current via SSE device_status, desktop daemon IPC, and warmup polling
  useEffect(
    () =>
      startDevicePolling({
        fetch: () => api.getDevicesFresh(),
        current: () => selection.devicesRef.current,
        apply: (list) => selection.applyPolledDevices(list),
        visible: () => (typeof document === "undefined" || document.visibilityState === "visible") && askShown(),
        shouldPollFast: createDeviceWarmupGuard({ localDeviceId: () => selection.localDesktopDeviceIdRef.current }),
        subscribe: (trigger) =>
          subscribeDeviceWakeups(trigger, {
            onLocalDeviceId: (id) => selection.applyLocalDesktopDeviceId(id),
          }),
      }),
    [selection],
  );

  // Keep the bottom in view as message content or footer size changes
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let prevHeight = el.clientHeight;
    let prevScrollHeight = el.scrollHeight;
    let rafId = 0;
    const ro = new ResizeObserver(() => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const h = el.clientHeight;
        const shrunk = prevHeight - h;
        const distBefore = prevScrollHeight - el.scrollTop - prevHeight;
        prevHeight = h;
        prevScrollHeight = el.scrollHeight;
        if (rt.isUserInteractingRef.current || rt.pendingPrependAnchorRef.current) return;
        if (!userScrolledAwayRef.current && (rt.streamingRef.current || distBefore < 40)) {
          const maxTop = el.scrollHeight - el.clientHeight;
          if (maxTop > 0 && maxTop - el.scrollTop > 1) el.scrollTop = el.scrollHeight;
          return;
        }
        if (shrunk > 0) el.scrollTop += shrunk;
      });
    });
    ro.observe(el);
    const content = el.firstElementChild;
    if (content) ro.observe(content);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [rt.isUserInteractingRef, rt.pendingPrependAnchorRef, rt.streamingRef]);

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
      const liveCtx = selection.getLiveActivityContext();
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
    [rt, selection],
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
      convId: selection.getActiveConversationId(),
      cache: askCache,
      clearSnapshot: clearRunningTurnSnapshot,
      postLiveActivityEnd: (convId) =>
        postNativeLiveActivity("end", { conversationId: convId, status: "cancelled", currentStep: t.ask.stoppedStep }),
    });
  }, [postNativeLiveActivity, rt, selection, t.ask.stoppedStep]);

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

  const { voice, workbench, cascade } = useAskInteractiveControllers({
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

  useEffect(() => {
    const offCaps = onLiveEvent("device_capabilities", () => void cascade.reloadCapabilitiesRef.current?.(false));
    const offDisc = onLiveEvent("device_discovery", () => {
      invalidateApiCache("/api/projects");
      refreshProjectsAfterDiscovery({
        isRestoring: selection.isRestoringRef.current,
        configLocked: configLockedRef.current,
        streaming: rt.streamingRef.current,
        modeNow: selection.executionModeRef.current,
        selectedProjectId: selection.selectedProjectIdRef.current,
        cwd: selection.cwdRef.current,
        selectedDevice: selection.selectedDeviceRef.current,
        folderDev: selection.folderDev,
        setProjects: selection.setProjects,
        saveCachedProjects,
        reloadProjectsForMode: (m, d) => rt.loadProjectsRef.current?.(m, d),
      });
    });
    return () => {
      offCaps();
      offDisc();
    };
  }, [cascade.reloadCapabilitiesRef, rt.loadProjectsRef, rt.streamingRef, selection]);

  const loadProjectsForMode = useCallback(
    async (mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => {
      const toolId = AGENT_TOOL_ID[mode];
      const ticket = selection.nextProjectsTicket();
      const clearProject = selection.clearSelectedProjectAndSessions;
      if (!toolId) {
        if (!selection.isRestoringRef.current) {
          selection.setProjects([]);
          clearProject();
        }
        return;
      }
      const devToUse = targetDev !== undefined ? targetDev : selection.selectedDeviceRef.current;
      const listDev = selection.folderDev(devToUse);
      const startConvId = selection.activeConversationIdRef.current;
      selection.setProjects(getCachedProjects(toolId, listDev));
      try {
        let list = (await api.listProjects(toolId, listDev)) || [];
        if (ticket !== selection.projectsReqRef.current) return;
        let usedCrossToolFallback = false;
        if (list.length === 0) {
          const fallbackAll = (await api.listProjects(undefined, listDev)) || [];
          if (ticket !== selection.projectsReqRef.current) return;
          list = fallbackAll.filter((p) => p.tool_id !== "obsidian");
          usedCrossToolFallback = true;
        }
        const curProjId = selection.selectedProjectIdRef.current;
        const isRestoringRef = selection.isRestoringRef;
        if (isRestoringRef.current && curProjId) {
          const merged = await fetchRestoredProjectFallback(
            list,
            curProjId,
            () => ticket === selection.projectsReqRef.current,
            (title) => selection.applySelectedProjectTitle(title),
            isUuidOrHash,
          );
          if (!merged) return;
          list = merged;
        }
        selection.setProjects(list);
        saveCachedProjects(toolId, listDev, list);
        // Abort auto-selection if restoring, locked (sync turnsRef check), switched conversation,
        // or if the list came from an unfiltered cross-tool fallback (never auto-pick another tool's project).
        if (
          isRestoringRef.current ||
          configLockedRef.current ||
          rt.turnsRef.current.length > 0 ||
          selection.activeConversationIdRef.current !== startConvId ||
          usedCrossToolFallback
        ) {
          return;
        }

        let target = matchProjectTarget(list, curProjId, preferredTitle, selection.projectsRef.current);
        if (
          !target &&
          shouldAutoSelectDefaultProject({
            configLocked: configLockedRef.current || rt.turnsRef.current.length > 0,
            isRestoring: isRestoringRef.current,
            currentProjectId: curProjId,
            currentCwd: selection.cwdRef.current,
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
          currentCwd: selection.cwdRef.current,
          onSelectProject: (id, l, d) => void cascade.handleSelectProject(id, l, d),
          setCwd: selection.setCwd,
          setShowCwd: selection.setShowCwd,
          clearProject,
          persistCleared: () => persistCurrentConfig({ project_id: "", session_id: "", cwd: "" }),
          resolvePath: projectPathOn,
          isWithin: pathWithin,
        });
      } catch (e) {
        if (ticket !== selection.projectsReqRef.current) return;
        console.error("Failed to load projects:", e);
        if (!selection.isRestoringRef.current && !configLockedRef.current && rt.turnsRef.current.length === 0) {
          selection.setProjects([]);
          clearProject();
        }
      }
    },
    [cascade, persistCurrentConfig, rt.turnsRef, selection],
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
        selection.activateSessionConversationId(id);
        rt.markSessionConversationOpened(id);
        replaceAskUrl(rt.hiddenUrlRef, `/ask?id=${id}`);
        setLastAskConversationId(id);
      };
      await cascade.performSelectSession(sid, openSessionConversation);
    },
    [cascade, rt, selection],
  );

  useEffect(() => {
    if (qParam && !streaming && rt.claimInitialQuerySend()) {
      void sendWithText(qParam);
    }
  }, [qParam, rt, sendWithText, streaming]);

  // Global keyboard shortcuts
  useEffect(() => {
    if (typeof window === "undefined") return;
    const executionModeRef = selection.executionModeRef;
    const setGitDiffInit = workbench.setGitDiffInit;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (!askShown()) return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const hasOpenOverlay =
        quotaOpen ||
        turnSel.shareModalOpen ||
        selection.shortcutsOpen ||
        workbench.gitDiffOpen ||
        workbench.handoffOpen ||
        selection.sourcesOpen ||
        hasBlockingAskOverlay();
      const action = resolveAskShortcut(e, {
        historyOpen: selection.historyOpen,
        canStop: streaming && Boolean(rt.abortRef.current),
        permissionModes: supportsPermissionModes(executionModeRef.current),
        hasOpenOverlay,
      });
      if (!action) return;
      e.preventDefault();
      runAskShortcutAction(action, {
        startNewChat,
        handleExportMarkdown: turnSel.handleExportMarkdown,
        toggleHistory: () => selection.setHistoryOpen((prev) => !prev),
        closeHistory: () => selection.setHistoryOpen(false),
        openTerminal: () => {
          setGitDiffInit({ tab: "terminal" });
          workbench.setGitDiffOpen(true);
        },
        openGit: () => {
          setGitDiffInit(null);
          workbench.setGitDiffOpen(true);
        },
        setPermissionMode: selection.setPermissionMode,
        persistPermissionMode: (next) => persistCurrentConfig({ permission_mode: next }),
        stopRun,
        toggleShortcuts: () => selection.setShortcutsOpen((v) => !v),
        focusComposer: () => composerRef.current?.focus(),
        isZh,
      });
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [composerRef, isZh, persistCurrentConfig, quotaOpen, rt.abortRef, selection, startNewChat, stopRun, streaming, turnSel, workbench]);

  // Expose global task cancellation for Native App / Live Activity bridge
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__memento_stop_task = (convId?: string) => {
      const targetId = convId || selection.activeConversationIdRef.current;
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
  }, [postNativeLiveActivity, rt, selection, t.ask.stoppedStep]);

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
      handleSelectProject: cascade.handleSelectProject,
      handleSelectSession,
      refreshSessionsOnOpen: cascade.refreshSessionsOnOpen,
      reloadCapabilities: cascade.reloadCapabilities,
      persistCurrentConfig,
      takeOverCascade: selection.takeOverCascade,
      setCwd: selection.setCwd,
      setShowCwd: selection.setShowCwd,
      pinDeviceForCwd: cascade.pinDeviceForCwd,
      setWorktreeMode: selection.setWorktreeMode,
      setSelectedProjectId: selection.setSelectedProjectId,
      setSelectedSessionId: selection.setSelectedSessionId,
      setSessions: selection.setSessions,
      setSelectedModel: selection.setSelectedModel,
      setSelectedEffort: selection.setSelectedEffort,
      setIsCustomModel: selection.setIsCustomModel,
      setPermissionMode: selection.setPermissionMode,
    }),
    [stableHandleDeviceChange, stableHandleCodeDeviceChange, cascade, handleSelectSession, persistCurrentConfig, selection],
  );

  const availableModes = [
    ...buildAllAskModeOptions(t.ask, cascade.selectedDeviceAcpAgents, executionMode),
  ].filter((m) => !configLocked || m.id === executionMode);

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
            <AskDragDropSurface
              isDraggingOver={attachments.isDraggingOver}
              setIsDraggingOver={attachments.setIsDraggingOver}
              onDropFiles={(files) => void attachments.addFiles(files)}
              isZh={isZh}
            >
              <div
                className="ask-footer-extras w-full max-w-full min-w-0 box-border overflow-y-auto overflow-x-hidden overscroll-contain"
                style={{ maxHeight: viewportBottomOffset > 0 ? "40dvh" : "min(72dvh, 760px)" }}
              >
                {isConfigCollapsed ? (
                  <AskConfigSummaryBar
                    t={t}
                    isZh={isZh}
                    executionMode={executionMode}
                    selectedDevice={selectedDevice}
                    currentDev={cascade.currentDev}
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
                    getModeQuotaSummary={getModeQuotaSummary}
                    toggleConfigCollapsed={toggleConfigCollapsed}
                    setQuotaOpen={selection.setQuotaOpen}
                  />
                ) : (
                  <div className="w-full max-w-full min-w-0 overflow-x-hidden box-border">
                    <AskModeSelectorBar
                      modes={availableModes}
                      executionMode={executionMode}
                      configLocked={configLocked}
                      getModeQuotaSummary={getModeQuotaSummary}
                      onSelectMode={handleSelectMode}
                      onToggleCollapse={toggleConfigCollapsed}
                      isZh={isZh}
                    />

                    {configLocked && (
                      <div
                        role="note"
                        className="flex items-center gap-2 mb-2 px-2.5 py-1.5 rounded-[10px] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[11.5px] text-[var(--aurora-fg2)] min-w-0 box-border"
                      >
                        <Icon name="lock" size={12} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                        <span className="flex-1 min-w-0 leading-[1.45]">{t.ask.configLocked}</span>
                        <button
                          type="button"
                          onClick={startNewChat}
                          className="inline-flex items-center gap-1 px-2.5 py-[3px] rounded-lg border border-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] text-[11.5px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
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

              <AskFooterBanners
                isRecordingVoice={voice.isRecordingVoice}
                onStopVoice={voice.toggleVoiceInput}
                speechHint={voice.speechHint}
                onDismissSpeechHint={voice.clearSpeechHint}
                streaming={streaming}
                backgroundTasks={backgroundTasks}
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

              <ActiveWaitingQuestionBanner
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
                onToggleVoice={voice.toggleVoiceInput}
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
                isRecordingVoice={voice.isRecordingVoice}
                attachedImageCount={attachments.attachedImages.length}
                attachedFileCount={attachments.attachedFiles.length}
                isUploadingAttachments={attachments.isUploadingAttachments}
                placeholderText={placeholderText}
                compactPlaceholderText={compactPlaceholderText}
                sendLabel={t.ask.send}
                stopLabel={t.ask.stop}
                isZh={isZh}
              />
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
