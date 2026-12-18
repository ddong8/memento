"use client";

import { insertShortcut } from "@/components/ask/AskEmptyState";

import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { acpModesFor, isCliAgentMode } from "@/lib/ask/agent-modes";
import { clearRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import {
  PERMISSION_MODE_OPTIONS,
  permissionModeLabel,
  rememberPermissionMode,
  supportsPermissionModes,
} from "@/lib/ask/permission-mode";
import { api, forgetRunStatus, invalidateApiCache } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { Skeleton } from "@/components/aurora/primitives";
import { showInAppToast } from "@/lib/native-notify";
import {
  MediaInspectorProvider,
  useMediaInspector,
  useMediaInspectorActions,
} from "@/components/viewers/MediaInspectorContext";
import { SessionResumeBanner } from "@/components/ask/SessionResumeBanner";
import AiContextBar from "@/components/ask/AiContextBar";
import { OfflineCapsule } from "@/components/ask/StatusCapsules";
import { AskTopBar } from "@/components/ask/AskTopBar";
import { ActiveStreamingTurnStore, findWaitingQuestionInTurns } from "@/components/ask/ActiveStreamingTurnBubble";
import { AskComposer, type AskComposerHandle } from "@/components/ask/AskComposer";
import {
  ActiveWaitingQuestionBanner,
  AttachedImagesPreview,
  BackgroundTasksBanner,
  QueuedFollowUpsTray,
  SpeechHintPill,
} from "@/components/ask/AskInputBanners";
import { MultiSelectShareBar } from "@/components/ask/MultiSelectShareBar";
import { AskEnvironmentToolbelt } from "@/components/ask/AskEnvironmentToolbelt";
import { AskConfigSummaryBar } from "@/components/ask/AskConfigSummaryBar";
import { AskOverlays } from "@/components/ask/AskOverlays";
import { AskMessageList } from "@/components/ask/AskMessageList";
import {
  AskDragDropSurface,
  AskModeSelectorBar,
  AskVoiceRecordingBanner,
  type AskModeOption,
} from "@/components/ask/AskFooterParts";
import {
  hydrateCachedConversationForLoad,
  reconcileLoadedRunAndFollowUps,
  useAskConversationActions,
} from "@/components/ask/useAskConversationActions";
import {
  useAskConfigCollapsed,
  useAskLifecycleBridge,
  useAskMediaSync,
  useAskMemoryCacheSync,
  useAskWorkbenchControllers,
} from "@/components/ask/useAskWorkbenchControllers";
import { useAskWorkspaceCascade } from "@/components/ask/useAskWorkspaceCascade";
import { useMobileKeyboardOffset } from "@/hooks/useMobileKeyboardOffset";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { useAskQuotas } from "@/hooks/ask/useAskQuotas";
import { useAskNavigation } from "@/hooks/ask/useAskNavigation";
import { useAskRunWatchdog } from "@/hooks/ask/useAskRunWatchdog";
import { useAskConversationLoader } from "@/hooks/ask/useAskConversationLoader";
import { useAskScrollGestures } from "@/hooks/ask/useAskScrollGestures";
import { useAskStreamRunner } from "@/hooks/ask/useAskStreamRunner";
import { useAskTurnSelection } from "@/hooks/ask/useAskTurnSelection";
import { useAskVoiceInput } from "@/hooks/ask/useAskVoiceInput";
import { useAskAttachments, useDesktopSnapshots } from "@/hooks/ask/useAskAttachments";
import { useAskOverlaysState } from "@/hooks/ask/useAskOverlaysState";
import { useAskFollowUpQueue } from "@/hooks/ask/useAskFollowUpQueue";
import { useAskAiCompaction } from "@/hooks/ask/useAskAiCompaction";
import { useAskWorkspaceState } from "@/hooks/ask/useAskWorkspaceState";
import { modelQuotaOf } from "@/lib/ask/model-limits";
import { summarizeModeQuota } from "@/lib/ask/quota-status";
import {
  CachedAskState,
  getCachedProjects,
  getCachedSessions,
  getLocalCachedQuotas,
  prefetchConversationTurns,
  registerAskMemoryCacheResetter,
  saveCachedProjects,
  saveToRecentConvTurnsCache,
} from "@/lib/ask/cache";
import { createConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import { createDeviceWarmupGuard, startDevicePolling, subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { conversationConfigLocked } from "@/lib/ask/config-lock";
import { hasBlockingAskOverlay, resolveAskShortcut } from "@/lib/ask/shortcuts";
import type { RunStreamEvent } from "@/lib/ask/run-events";
import { isConcreteDevice } from "@/lib/ask/devices";
import { shouldAutoSelectDefaultProject } from "@/lib/ask/directory-picker";
import { AGENT_TOOL_ID, type Cascade, usableDevice } from "@/lib/ask/cascade";
import {
  buildAskHistoryPayload,
  computeAskPlaceholders,
  resolveQuestionForAttachments,
} from "@/lib/ask/page-helpers";
import {
  appendMissingRestoredProject,
  applyResolvedProjectSelection,
  markCacheStreamingStart,
  prepareOptimisticSendTurns,
  recoverMissingConversation,
  resolveConversationRunInfo,
  serializeNativeLiveActivity,
} from "@/lib/ask/page-runtime";
import { type ChatAttachment, ExecutionMode, RunCursor, Turn } from "@/lib/ask/turns";
import {
  resolveLiveActivityEngine,
  sanitizeLiveActivityStep,
  type LiveActivityAction,
} from "@/lib/ask/live-activity";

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

const NO_TURNS: Turn[] = [];
/** Conversations deleted in this page's lifetime: no list fetched later brings them back (see loadConversations). */
const deletedConversationIds = new Set<string>();
/** Guards optimistic pin/rename edits against in-flight list fetches started before PATCH settled. */
const conversationMutations = createConversationMutationTracker();
// Coming back to the page fires several wake events: within this long (or while one check runs) they're one
const WAKE_COALESCE_MS = 3_000;

function askShown(): boolean {
  return typeof window !== "undefined" && window.location.pathname.startsWith("/ask");
}

function replaceAskUrl(hiddenUrl: { current: string | null }, url: string) {
  if (!askShown()) {
    hiddenUrl.current = url;
    return;
  }
  hiddenUrl.current = null;
  window.history.replaceState(null, "", url);
}

let askCache: CachedAskState | null = null;
registerAskMemoryCacheResetter(() => {
  askCache = null;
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

  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");

  const ws = useAskWorkspaceState({ idParam, deviceParam, modeParam, initialCache: askCache });
  const {
    selectedModel,
    selectedSessionId,
    emptyConvId,
    executionMode,
    selectedDevice,
    permissionMode,
    sessionPreview,
    activeConversationIdRef,
    conversationsRef,
    executionModeRef,
    lastSentQuestionRef,
    selectedDeviceRef,
    streamingRef,
    userCancelledRef,
    isRestoringRef,
    cwdRef,
    selectedProjectIdRef,
    loadProjectsRef,
    folderDev,
    setProjects,
    setStreaming,
    setIsReconnecting,
    setBackgroundTasks,
    setPermissionMode,
    devicesRef,
    localDesktopDeviceIdRef,
    setDevices,
    setLocalDesktopDeviceId,
  } = ws;

  const inspectorActions = useMediaInspectorActions();
  const [streamingTurnStore] = useState<ActiveStreamingTurnStore>(() => new ActiveStreamingTurnStore());
  const streamingTurnStoreRef = useRef<ActiveStreamingTurnStore>(streamingTurnStore);
  const [staticTurns, setStaticTurns] = useState<Turn[]>(() => askCache?.turns || ws.initSnap?.turns || []);
  const turns = staticTurns;
  const setTurns = setStaticTurns;
  const turnsRef = useRef<Turn[]>([]);

  // A started conversation keeps its agent, device, project, session and folder (config-lock.ts)
  const configLocked = conversationConfigLocked(turns);
  const configLockedRef = useRef(configLocked);
  configLockedRef.current = configLocked;

  // Composer input lives inside isolated <AskComposer> so keystrokes never re-render AskPage.
  const composerRef = useRef<AskComposerHandle>(null);
  const inputCacheRef = useRef<string>(askCache?.input || "");
  const syncInputCache = useCallback((val: string) => {
    inputCacheRef.current = val;
    if (askCache) askCache.input = val;
  }, []);
  const setInput = useCallback((next: string | ((prev: string) => string)) => {
    if (composerRef.current) {
      composerRef.current.setValue(next);
      return;
    }
    const resolved = typeof next === "function" ? next(inputCacheRef.current) : next;
    inputCacheRef.current = resolved;
    if (askCache) askCache.input = resolved;
  }, []);

  const fq = useAskFollowUpQueue({ activeConversationIdRef: ws.activeConversationIdRef, turnsRef });
  const { followUps, waitingFollowUps } = fq;
  const sendFollowUp = fq.dispatchFollowUp;

  const aiComp = useAskAiCompaction({
    activeConversationIdRef: ws.activeConversationIdRef,
    streamingRef: ws.streamingRef,
    initialCompactMode: askCache?.compactMode || false,
    isZh,
  });

  const ov = useAskOverlaysState();
  const { quotaOpen } = ov;

  useAskMediaSync(turns, ws.streaming, inspectorActions?.syncTurnsMedia);

  const chatScrollRef = useRef<HTMLDivElement>(null);
  const { isConfigCollapsed, setIsConfigCollapsed, toggleConfigCollapsed } = useAskConfigCollapsed();
  const att = useAskAttachments(askShown);
  const viewportBottomOffset = useMobileKeyboardOffset();
  const { offline: isOffline, recovered: offlineRecovered } = useNetworkStatus();

  const quotaModelId = useMemo(() => {
    if (selectedModel) return selectedModel;
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (turn.model && (!turn.execution_mode || turn.execution_mode === executionMode)) return turn.model;
    }
    return "";
  }, [selectedModel, turns, executionMode]);

  const {
    quotasData,
    setQuotasData,
    refreshQuotasNowRef,
    conversationActiveTool,
    conversationRecentTools,
  } = useAskQuotas({
    selectedDevice,
    executionMode,
    turns,
    initialQuotas: askCache?.quotasData || getLocalCachedQuotas(ws.initSnap?.selectedDevice || selectedDevice),
  });

  const currentModelQuota = useMemo(
    () => modelQuotaOf(quotasData, executionMode, quotaModelId),
    [quotasData, executionMode, quotaModelId],
  );
  const getModeQuotaSummary = (mode: ExecutionMode) =>
    summarizeModeQuota(quotasData, mode, executionMode, currentModelQuota);

  useAskMemoryCacheSync(
    { ...ws, turns, compactMode: aiComp.compactMode, quotasData },
    { inputCacheRef, cascadeDoneRef: ws.cascadeDoneRef, getAskCache, setAskCache },
  );

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pendingScrollToBottomRef = useRef<boolean>(false);
  const lastStreamActivityRef = useRef<number>(Date.now());
  const kickStreamRef = useRef<(() => void) | null>(null);
  const activeRunCursorRef = useRef<{ convId: string; lastId: number; startedAtSec: number; question: string } | null>(null);
  const lastWakeAtRef = useRef<number>(0);
  const isUserInteractingRef = useRef<boolean>(false);
  const userScrolledAwayRef = useRef<boolean>(false);

  const scroll = useAskScrollGestures({
    chatScrollRef,
    userScrolledAwayRef,
    isUserInteractingRef,
    pendingScrollToBottomRef,
    streamingRef: ws.streamingRef,
    turns,
    activeConversationId: ws.activeConversationId,
    getAskCache,
  });

  // RAF-batched streaming: accumulate updates, flush once per frame (or throttled 200ms while tab is hidden)
  const rafIdRef = useRef<number>(0);
  const hiddenFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const turnsDirtyRef = useRef(false);

  const cancelScheduledTurnFlush = useCallback(() => {
    if (rafIdRef.current) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
    if (hiddenFlushTimerRef.current) {
      clearTimeout(hiddenFlushTimerRef.current);
      hiddenFlushTimerRef.current = null;
    }
    turnsDirtyRef.current = false;
  }, []);

  const sel = useAskTurnSelection({
    turns,
    totalTurns: ws.totalTurns,
    turnsRef,
    conversations: ws.conversations,
    activeConversationIdRef: ws.activeConversationIdRef,
    displayConvTitleRef: ws.displayConvTitleRef,
    executionMode,
    selectedDevice,
    isZh,
  });

  const { detachStream } = useAskLifecycleBridge({
    ...ws,
    chatScrollRef,
    turnsRef,
    streamingTurnStoreRef,
    activeRunCursorRef,
    abortRef,
    getAskCache,
    cancelScheduledTurnFlush,
    scrollConversationToBottom: scroll.scrollConversationToBottom,
  });

  const replaceAskUrlWithRef = useCallback(
    (url: string) => replaceAskUrl(ws.hiddenUrlRef, url),
    [ws.hiddenUrlRef],
  );
  const clearAskCache = useCallback(() => {
    askCache = null;
  }, []);
  const routerReplace = useCallback((url: string) => router.replace(url), [router]);

  const actions = useAskConversationActions({
    ...ws,
    ...aiComp,
    turns,
    setTurns,
    turnsRef,
    streamingTurnStoreRef,
    deletedConversationIds,
    conversationMutations,
    getAskCache,
    clearAskCache,
    askShown,
    replaceAskUrl: replaceAskUrlWithRef,
    routerReplace,
    detachStream,
    setInput,
    setHistoryOpen: ov.setHistoryOpen,
    setSourcesOpen: ov.setSourcesOpen,
    defaultAskTitle: t.ask.title,
    deleteConfirmMessage: t.ask.deleteConfirm,
    isZh,
  });

  useEffect(() => {
    ws.displayConvTitleRef.current = actions.displayConvTitle;
  }, [actions.displayConvTitle, ws.displayConvTitleRef]);

  const attachRunRef = useRef<
    | ((
        convId: string,
        question: string,
        baseTurns: Turn[],
        runImages?: string[],
        runStartedAt?: number | null,
        runEvents?: number | null,
        runAttachments?: ChatAttachment[],
      ) => Promise<void>)
    | null
  >(null);
  const loadConversationRef = useRef<
    (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => Promise<void>
  >(async () => {});
  const loadConversationsRef = useRef<(filterDev?: string, opts?: { force?: boolean }) => Promise<void>>(
    actions.loadConversations,
  );
  loadConversationsRef.current = actions.loadConversations;

  // Shows a cached conversation's whole cascade at once, with the lists cached for its device
  const applyCachedCascade = useCallback(
    (c: Cascade, mode: ExecutionMode) => {
      const dev = usableDevice(ws.normalizeDeviceId(c.device) || "auto", ws.devicesRef.current);
      ws.setSelectedDevice(dev);
      ws.selectedDeviceRef.current = dev;
      ws.setCwd(c.cwd);
      ws.setShowCwd(Boolean(c.cwd));
      ws.setSelectedProjectId(c.projectId);
      ws.selectedProjectIdRef.current = c.projectId;
      ws.setSelectedProjectTitle(c.projectTitle);
      ws.selectedProjectTitleRef.current = c.projectTitle;
      ws.setSelectedSessionId(c.sessionId);
      const codeDev = isConcreteDevice(dev) && c.codeDevice ? ws.normalizeDeviceId(c.codeDevice) : "";
      ws.setCodeDevice(codeDev);
      ws.codeDeviceRef.current = codeDev;
      const toolId = AGENT_TOOL_ID[mode];
      const devForQuery = isConcreteDevice(dev) ? dev : undefined;
      ws.setProjects(toolId ? getCachedProjects(toolId, codeDev || devForQuery) : []);
      ws.setSessions(toolId && c.projectId ? getCachedSessions(c.projectId, devForQuery) : []);
    },
    [ws],
  );

  const { upsertConversationSummary, restoreCascade, loadEarlierHistoryTurns } = useAskConversationLoader({
    ...ws,
    ...aiComp,
    idParam,
    qParam,
    turns,
    chatScrollRef,
    turnsRef,
    abortRef,
    pendingScrollToBottomRef,
    loadConversationRef,
    loadConversationsRef,
    attachRunRef,
    conversationMutations,
    getAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    scrollConversationToBottom: scroll.scrollConversationToBottom,
    setTurns,
  });

  const startNewChatRef = useRef<() => void>(() => {});
  const loadConversation = useCallback(
    async (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => {
      if (!id) return;
      const isSwitchingDifferentConv = Boolean(ws.activeConversationIdRef.current && ws.activeConversationIdRef.current !== id);
      if (ws.streamingRef.current && !options?.force && !isSwitchingDifferentConv) return;
      ws.isNewChatModeRef.current = false;
      const limitToUse = options?.limit !== undefined ? options.limit : 40;
      const preserveScroll = options?.preserveScroll ?? false;
      const gen = ws.beginRestore();
      ws.lastRestoredIdRef.current = id;
      ws.openedConvIdRef.current = id;
      replaceAskUrl(ws.hiddenUrlRef, `/ask?id=${id}`);
      setLastAskConversationId(id);
      try {
        if (options?.force || (ws.streamingRef.current && isSwitchingDifferentConv)) {
          invalidateApiCache(`/api/ask/conversations/${id}`);
          detachStream();
        }
        const forceRunCheck = Boolean(options?.force || isSwitchingDifferentConv);
        if (forceRunCheck) forgetRunStatus(id);

        streamingTurnStoreRef.current.set(null);
        ov.closeConversationOverlays();

        hydrateCachedConversationForLoad({
          ...ws,
          id,
          preserveScroll,
          turnsRef,
          pendingScrollToBottomRef,
          setTurns,
          setHistoryOpen: ov.setHistoryOpen,
          setSourcesOpen: ov.setSourcesOpen,
          applyCachedCascade,
          scrollConversationToBottom: scroll.scrollConversationToBottom,
        });

        const data = await api.getAskConversation(id, limitToUse);
        const { runStatusOk, runInfo } = await resolveConversationRunInfo(id, data, forceRunCheck);
        if (ws.lastRestoredIdRef.current !== id) return;
        upsertConversationSummary(data);
        ws.activeConversationIdRef.current = data.id;
        ws.setActiveConversationId(data.id);
        replaceAskUrl(ws.hiddenUrlRef, `/ask?id=${data.id}`);
        setLastAskConversationId(data.id);

        const loadedTurns = data.turns || [];
        ws.setEmptyConvId(loadedTurns.length === 0 ? data.id : null);
        ws.setHasMoreTurns(Boolean(data.has_more));
        ws.setTotalTurns(data.total_turns ?? loadedTurns.length);
        if (askCache && (askCache.activeConversationId !== data.id || !preserveScroll)) delete askCache.scrollTop;
        turnsRef.current = loadedTurns;
        setTurns(loadedTurns);
        if (!preserveScroll) {
          pendingScrollToBottomRef.current = true;
          scroll.scrollConversationToBottom(true);
        }
        ov.closeConversationOverlays();

        reconcileLoadedRunAndFollowUps({
          data,
          loadedTurns,
          runInfo,
          runStatusOk,
          attachRunRef,
          streamingRef: ws.streamingRef,
          activeConversationIdRef: ws.activeConversationIdRef,
          lastRestoredIdRef: ws.lastRestoredIdRef,
          followUpsRef: fq.followUpsRef,
          flushingFollowUpsRef: fq.flushingFollowUpsRef,
          getAskCache,
          setStreaming: ws.setStreaming,
          setInput,
        });
        saveToRecentConvTurnsCache(data.id, loadedTurns, data);

        if (gen !== ws.cascadeGenRef.current) return;
        await restoreCascade(data, loadedTurns, gen);
      } catch (e) {
        console.error("Failed to load conversation:", e);
        if (/^API 404\b/.test(e instanceof Error ? e.message : "") && !deletedConversationIds.has(id)) {
          await recoverMissingConversation({
            id,
            deletedConversationIds,
            getLastRestoredId: () => ws.lastRestoredIdRef.current,
            removeConversation: (cid) => ws.setConversations((prev) => prev.filter((c) => c.id !== cid)),
            onLoadNext: (nextId) => void loadConversationRef.current(nextId, { limit: 40 }),
            onStartNewChat: () => startNewChatRef.current(),
          });
        }
      } finally {
        ws.endRestore(gen);
      }
    },
    [
      applyCachedCascade,
      detachStream,
      fq.flushingFollowUpsRef,
      fq.followUpsRef,
      ov,
      restoreCascade,
      scroll,
      setInput,
      setTurns,
      upsertConversationSummary,
      ws,
    ],
  );
  loadConversationRef.current = loadConversation;

  const startNewChat = useCallback(() => {
    actions.performStartNewChat();
  }, [actions]);
  useEffect(() => {
    startNewChatRef.current = startNewChat;
  }, [startNewChat]);

  const togglePinConversation = useCallback(
    (e: React.MouseEvent, id: string, currentPinned?: boolean) =>
      actions.performTogglePinConversation(e, id, currentPinned),
    [actions],
  );

  const deleteConversation = useCallback(
    (e: React.MouseEvent, id: string) => actions.performDeleteConversation(e, id, startNewChat),
    [actions, startNewChat],
  );

  const openFromHistory = useCallback(
    (id: string) => {
      void loadConversation(id, { force: true });
    },
    [loadConversation],
  );

  // Keep online devices current via SSE device_status, desktop daemon IPC, and warmup polling
  useEffect(
    () =>
      startDevicePolling({
        fetch: () => api.getDevicesFresh(),
        current: () => devicesRef.current,
        apply: (list) => {
          devicesRef.current = list;
          setDevices(list);
        },
        visible: () => (typeof document === "undefined" || document.visibilityState === "visible") && askShown(),
        shouldPollFast: createDeviceWarmupGuard({
          localDeviceId: () => localDesktopDeviceIdRef.current,
        }),
        subscribe: (trigger) =>
          subscribeDeviceWakeups(trigger, {
            onLocalDeviceId: (id) => {
              localDesktopDeviceIdRef.current = id;
              setLocalDesktopDeviceId((prev) => (prev === id ? prev : id));
            },
          }),
      }),
    [devicesRef, localDesktopDeviceIdRef, setDevices, setLocalDesktopDeviceId],
  );

  useAskNavigation({
    streamingRef: ws.streamingRef,
    abortRef,
    activeConversationIdRef: ws.activeConversationIdRef,
    lastRestoredIdRef: ws.lastRestoredIdRef,
    pendingScrollToBottomRef,
    getAskCache,
    loadConversation,
    scrollConversationToBottom: scroll.scrollConversationToBottom,
  });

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
        if (isUserInteractingRef.current || ws.pendingPrependAnchorRef.current) return;
        if (!userScrolledAwayRef.current && (ws.streamingRef.current || distBefore < 40)) {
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
  }, [ws.pendingPrependAnchorRef, ws.streamingRef]);

  const postNativeLiveActivityRef = useRef<
    | ((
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
      ) => void)
    | null
  >(null);
  const onConversationFileSyncedRef = useRef<((toolId: string) => void) | null>(null);

  useAskRunWatchdog({
    ...ws,
    abortRef,
    lastStreamActivityRef,
    turnsRef,
    pendingScrollToBottomRef,
    activeRunCursorRef,
    lastWakeAtRef,
    kickStreamRef,
    loadConversationRef,
    attachRunRef,
    postNativeLiveActivityRef,
    getAskCache,
    setTurns,
    scrollConversationToBottom: scroll.scrollConversationToBottom,
    loadConversations: actions.loadConversations,
    onConversationFileSyncedRef,
    wakeCoalesceMs: WAKE_COALESCE_MS,
  });

  const syncVoiceInputCache = useCallback((nextVal: string) => {
    if (askCache) askCache.input = nextVal;
  }, []);
  const { isRecordingVoice, speechHint, clearSpeechHint, toggleVoiceInput } = useAskVoiceInput({
    isZh,
    composerRef,
    bottomRef,
    setInput,
    onInputSync: syncVoiceInputCache,
  });

  const flushActiveAssistantTurn = useCallback(() => {
    const currentLast = turnsRef.current[turnsRef.current.length - 1];
    if (currentLast?.role === "assistant") streamingTurnStoreRef.current.set(currentLast);
  }, []);

  // Throttled patchLast: mutate ref and notify decoupled streamingTurnStore without top-level AskPage re-renders
  const patchLast = useCallback(
    (fn: (turn: Turn) => Turn, immediate = false) => {
      const arr = turnsRef.current;
      const i = arr.length - 1;
      const activeTurn = i >= 0 && arr[i].role === "assistant"
        ? (arr[i] = fn(arr[i]))
        : (() => {
            const next = fn({ role: "assistant", content: "", toolCalls: [] });
            arr.push(next);
            return next;
          })();
      if (immediate) {
        cancelScheduledTurnFlush();
        streamingTurnStoreRef.current.set(activeTurn);
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        if (rafIdRef.current) {
          window.cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = 0;
        }
        if (!hiddenFlushTimerRef.current) {
          turnsDirtyRef.current = true;
          hiddenFlushTimerRef.current = setTimeout(() => {
            hiddenFlushTimerRef.current = null;
            turnsDirtyRef.current = false;
            flushActiveAssistantTurn();
          }, 200);
        }
        return;
      }
      if (hiddenFlushTimerRef.current) {
        clearTimeout(hiddenFlushTimerRef.current);
        hiddenFlushTimerRef.current = null;
        turnsDirtyRef.current = false;
      }
      if (!turnsDirtyRef.current) {
        turnsDirtyRef.current = true;
        rafIdRef.current = window.requestAnimationFrame(() => {
          rafIdRef.current = 0;
          turnsDirtyRef.current = false;
          flushActiveAssistantTurn();
        });
      }
    },
    [cancelScheduledTurnFlush, flushActiveAssistantTurn],
  );

  // Flush deferred hidden-tab streaming updates immediately on visibility change
  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibilityFlush = () => {
      if (document.visibilityState === "visible" && (hiddenFlushTimerRef.current || turnsDirtyRef.current)) {
        cancelScheduledTurnFlush();
        if (ws.streamingRef.current) flushActiveAssistantTurn();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityFlush);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityFlush);
      cancelScheduledTurnFlush();
    };
  }, [cancelScheduledTurnFlush, flushActiveAssistantTurn, ws.streamingRef]);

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
      try {
        const w = typeof window !== "undefined" ? window : null;
        if (!w?.ReactNativeWebView?.postMessage) return;
        const cid = patch.conversationId || activeConversationIdRef.current;
        if (!cid) return;
        const targetConv = conversationsRef.current.find((c) => c.id === cid);
        const convMode = targetConv?.config?.executionMode || targetConv?.config?.execution_mode;
        const engine = resolveLiveActivityEngine(
          patch.engine || patch.executionMode || convMode || executionModeRef.current,
          targetConv?.config?.model,
        );
        w.ReactNativeWebView.postMessage(
          serializeNativeLiveActivity({
            action,
            conversationId: cid,
            title: lastSentQuestionRef.current || targetConv?.title || "后台任务",
            engine,
            deviceId: selectedDeviceRef.current,
            status: patch.status,
            sanitizedStep: sanitizeLiveActivityStep(patch.currentStep, patch.status, action),
            stepCount: patch.stepCount,
            toolName: patch.toolName,
            startedAtEpoch: patch.startedAtEpoch,
          }),
        );
      } catch {}
    },
    [activeConversationIdRef, conversationsRef, executionModeRef, lastSentQuestionRef, selectedDeviceRef],
  );
  postNativeLiveActivityRef.current = postNativeLiveActivity;

  const handleStreamTerminalEvent = useCallback(
    (evt: RunStreamEvent) => {
      if (evt.type === "cancelled") {
        setBackgroundTasks([]);
      }
    },
    [setBackgroundTasks],
  );

  const { startAskStream, attachRun } = useAskStreamRunner({
    ...ws,
    locale,
    errorFallbackText: t.ask.error,
    attachSyncStepLabel: "正在同步任务进度...",
    turnsRef,
    streamingTurnStoreRef,
    abortRef,
    kickStreamRef,
    lastStreamActivityRef,
    activeRunCursorRef,
    pendingScrollToBottomRef,
    getAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    patchLast,
    cancelScheduledTurnFlush,
    setStaticTurns,
    setAiContext: aiComp.setAiContext,
    setCompactMode: aiComp.setCompactMode,
    persistCurrentConfig: actions.persistCurrentConfig,
    updateFollowUps: fq.updateFollowUps,
    postNativeLiveActivity,
    scrollConversationToBottom: scroll.scrollConversationToBottom,
    loadConversations: actions.loadConversations,
    onTerminalEvent: handleStreamTerminalEvent,
  });
  attachRunRef.current = attachRun;

  const stopRun = useCallback(() => {
    userCancelledRef.current = true;
    const convId = activeConversationIdRef.current;
    clearRunningTurnSnapshot(convId);
    activeRunCursorRef.current = null;
    abortRef.current?.abort();
    streamingRef.current = false;
    setStreaming(false);
    setIsReconnecting(false);
    if (askCache) {
      askCache.streaming = false;
      askCache.activeRun = null;
    }
    if (convId) {
      postNativeLiveActivity("end", { conversationId: convId, status: "cancelled", currentStep: "已停止" });
      api.cancelAskRun(convId).catch(() => {});
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("memento_ask_done", { detail: { conversation_id: convId } }));
      }
    }
  }, [activeConversationIdRef, postNativeLiveActivity, setIsReconnecting, setStreaming, streamingRef, userCancelledRef]);

  const sendWithText = useCallback(
    async (
      textToSend: string,
      options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] },
    ) => {
      const rawQuestion = textToSend.trim();
      const sendImages = options?.images || [];
      const sendAttachments = options?.attachments || [];
      if ((!rawQuestion && sendImages.length === 0 && sendAttachments.length === 0) || ws.streamingRef.current) return;
      const question = resolveQuestionForAttachments(rawQuestion, sendImages, sendAttachments, locale);
      ws.lastSentQuestionRef.current = question;
      ws.userCancelledRef.current = false;
      ws.isNewChatModeRef.current = false;

      const effectiveSessionId = options?.overrideSessionId !== undefined ? options.overrideSessionId : selectedSessionId;
      const history = buildAskHistoryPayload(turns);

      setInput("");
      if (askCache) askCache.input = "";
      if (typeof window !== "undefined" && window.innerWidth < 768) setIsConfigCollapsed(true);

      const { staticList, initialTurns, activeTurn, startedAtMs } = prepareOptimisticSendTurns({
        turns,
        question,
        sendImages,
        sendAttachments,
        activeConversationId: ws.activeConversationId,
        executionMode,
        selectedModel,
        selectedEffort: ws.selectedEffort,
        cwd: ws.cwd,
        selectedDevice,
        selectedProjectId: ws.selectedProjectId,
        selectedProjectTitle: ws.selectedProjectTitleRef.current,
        effectiveSessionId,
        worktreeMode: ws.worktreeMode,
        codeDevice: ws.codeDevice,
      });
      turnsRef.current = initialTurns;
      streamingTurnStoreRef.current.set(activeTurn);
      setStaticTurns(staticList);
      ws.streamingRef.current = true;
      ws.setStreaming(true);
      if (typeof window !== "undefined" && ws.activeConversationId) {
        window.dispatchEvent(new CustomEvent("memento_ask_start", { detail: { conversation_id: ws.activeConversationId } }));
      }
      scroll.scrollConversationToBottom(false, true);

      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const cursor: RunCursor = { lastId: 0, convId: ws.activeConversationId || null, executionMode };
      activeRunCursorRef.current = ws.activeConversationId
        ? { convId: ws.activeConversationId, lastId: 0, startedAtSec: startedAtMs / 1000, question }
        : null;
      markCacheStreamingStart(askCache, ws.activeConversationId, question, startedAtMs);
      if (ws.activeConversationId) {
        postNativeLiveActivity("start", {
          conversationId: ws.activeConversationId,
          status: "running",
          currentStep: "正在启动任务...",
          executionMode,
          startedAtEpoch: Math.floor(startedAtMs / 1000),
        });
      }

      await startAskStream(
        {
          question,
          images: sendImages.length > 0 ? sendImages : undefined,
          attachments: sendAttachments.length > 0 ? sendAttachments : undefined,
          request_id: crypto.randomUUID(),
          conversation_id: ws.activeConversationId || undefined,
          history,
          device_id: selectedDevice,
          cwd: ws.cwd.trim(),
          agent_mode: selectedDevice !== "ask_only",
          execution_mode: executionMode,
          model: selectedModel,
          effort: ws.selectedEffort,
          permission_mode: permissionMode,
          session_id: effectiveSessionId,
          compact_mode: options?.forceCompact || undefined,
          project_id: ws.selectedProjectId,
          worktree: ws.worktreeMode && isCliAgentMode(executionMode) ? true : undefined,
          source_device_id: isCliAgentMode(executionMode) && isConcreteDevice(selectedDevice) ? ws.codeDevice : undefined,
        },
        cursor,
        ctrl,
      );
    },
    [
      executionMode,
      locale,
      permissionMode,
      postNativeLiveActivity,
      scroll,
      selectedDevice,
      selectedModel,
      selectedSessionId,
      setInput,
      setIsConfigCollapsed,
      startAskStream,
      turns,
      ws,
    ],
  );
  const sendWithTextRef = useRef(sendWithText);
  sendWithTextRef.current = sendWithText;

  const wb = useAskWorkbenchControllers({
    ...ws,
    ...fq,
    ...att,
    activeConversation: actions.activeConversation,
    turnsRef,
    composerRef,
    sendWithTextRef,
    sendFollowUp,
    setTurns,
    setInput,
    setCompactMode: aiComp.setCompactMode,
    persistCurrentConfig: actions.persistCurrentConfig,
    loadConversations: actions.loadConversations,
    loadConversation,
    getAskCache,
    isZh,
  });

  const cascade = useAskWorkspaceCascade({
    ...ws,
    turns,
    setTurns,
    turnsRef,
    configLockedRef,
    pendingScrollToBottomRef,
    attachRunRef,
    refreshQuotasNowRef,
    onConversationFileSyncedRef,
    setCompactMode: aiComp.setCompactMode,
    persistCurrentConfig: actions.persistCurrentConfig,
    detachStream,
    startNewChat,
    loadConversation,
    loadConversations: actions.loadConversations,
    upsertConversationSummary,
    scrollConversationToBottom: scroll.scrollConversationToBottom,
    isZh,
  });

  // Real-time refresh when the local daemon finishes capability probe or tool/project discovery
  useEffect(() => {
    const offCaps = onLiveEvent("device_capabilities", () => {
      void cascade.reloadCapabilitiesRef.current?.(false);
    });
    const offDisc = onLiveEvent("device_discovery", () => {
      invalidateApiCache("/api/projects");
      if (isRestoringRef.current) return;
      const modeNow = executionModeRef.current;
      if (modeNow === "ai") {
        void api.listProjects().then((list) => Array.isArray(list) && list.length > 0 && setProjects(list)).catch(() => {});
      } else if (isCliAgentMode(modeNow)) {
        if (configLockedRef.current || streamingRef.current || (!selectedProjectIdRef.current && cwdRef.current.trim())) {
          const toolId = AGENT_TOOL_ID[modeNow];
          const listDev = folderDev(selectedDeviceRef.current);
          void api
            .listProjects(toolId, listDev)
            .then((list) => {
              if (Array.isArray(list)) {
                setProjects(list);
                if (toolId) saveCachedProjects(toolId, listDev, list);
              }
            })
            .catch(() => {});
        } else {
          void loadProjectsRef.current?.(modeNow, selectedDeviceRef.current);
        }
      }
    });
    return () => {
      offCaps();
      offDisc();
    };
  }, [cascade.reloadCapabilitiesRef, cwdRef, executionModeRef, folderDev, isRestoringRef, loadProjectsRef, selectedDeviceRef, selectedProjectIdRef, setProjects, streamingRef]);

  const loadProjectsForMode = useCallback(
    async (mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => {
      const toolId = AGENT_TOOL_ID[mode];
      const ticket = ++ws.projectsReqRef.current;
      const clearProject = () => {
        ++ws.sessionsReqRef.current;
        ws.setSelectedProjectId("");
        ws.selectedProjectIdRef.current = "";
        ws.setSessions([]);
        ws.setSelectedSessionId("");
      };
      if (!toolId) {
        if (!ws.isRestoringRef.current) {
          ws.setProjects([]);
          clearProject();
        }
        return;
      }
      const devToUse = targetDev !== undefined ? targetDev : ws.selectedDeviceRef.current;
      const listDev = ws.folderDev(devToUse);
      ws.setProjects(getCachedProjects(toolId, listDev));
      try {
        let list = (await api.listProjects(toolId, listDev)) || [];
        if (ticket !== ws.projectsReqRef.current) return;
        if (list.length === 0) {
          const fallbackAll = (await api.listProjects(undefined, listDev)) || [];
          if (ticket !== ws.projectsReqRef.current) return;
          list = fallbackAll.filter((p) => p.tool_id !== "obsidian");
        }
        const curProjId = ws.selectedProjectIdRef.current;
        const enriched = await appendMissingRestoredProject({
          list,
          curProjId,
          isRestoring: ws.isRestoringRef.current,
          isStillCurrent: () => ticket === ws.projectsReqRef.current,
          onTitleFound: (title) => {
            ws.setSelectedProjectTitle(title);
            ws.selectedProjectTitleRef.current = title;
          },
        });
        if (!enriched) return;
        list = enriched;
        ws.setProjects(list);
        saveCachedProjects(toolId, listDev, list);
        const isRestoringRef = ws.isRestoringRef;
        if (isRestoringRef.current || configLockedRef.current) return;

        applyResolvedProjectSelection({
          list,
          curProjId,
          preferredTitle,
          prevProjects: ws.projectsRef.current,
          allowAutoDefault: shouldAutoSelectDefaultProject({
            configLocked: configLockedRef.current,
            isRestoring: isRestoringRef.current,
            currentProjectId: curProjId,
            currentCwd: ws.cwdRef.current,
            concreteDevice: isConcreteDevice(devToUse),
          }),
          listDev,
          devToUse,
          currentCwd: ws.cwdRef.current,
          onSelectProject: (id, projList, dev) => void cascade.handleSelectProject(id, projList, dev),
          onUpdateCwd: (folder) => {
            ws.setCwd(folder);
            ws.setShowCwd(true);
          },
          onClearProject: () => {
            clearProject();
            ws.setCwd("");
            ws.setShowCwd(false);
            actions.persistCurrentConfig({ project_id: "", session_id: "", cwd: "" });
          },
        });
      } catch (e) {
        if (ticket !== ws.projectsReqRef.current) return;
        console.error("Failed to load projects:", e);
        if (!ws.isRestoringRef.current) {
          ws.setProjects([]);
          clearProject();
        }
      }
    },
    [actions, cascade, ws],
  );
  ws.loadProjectsRef.current = loadProjectsForMode;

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
        ws.activeConversationIdRef.current = id;
        ws.openedConvIdRef.current = id;
        ws.lastRestoredIdRef.current = id;
        ws.setActiveConversationId(id);
        replaceAskUrl(ws.hiddenUrlRef, `/ask?id=${id}`);
        setLastAskConversationId(id);
      };
      await cascade.performSelectSession(sid, openSessionConversation);
    },
    [cascade, ws],
  );

  useEffect(() => {
    if (qParam && !ws.initialSentRef.current && !ws.streaming) {
      ws.initialSentRef.current = true;
      void sendWithText(qParam);
    }
  }, [qParam, sendWithText, ws.initialSentRef, ws.streaming]);

  const {
    historyOpen,
    shortcutsOpen,
    sourcesOpen,
    toggleHistory,
    closeHistory,
    toggleShortcuts,
  } = ov;
  const { shareModalOpen, handleExportMarkdown } = sel;
  const { gitDiffOpen, handoffOpen, setGitDiffInit, setGitDiffOpen } = wb;
  const { persistCurrentConfig } = actions;

  // Global keyboard shortcuts & fill-input event listener
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleFillInput = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: unknown; autoSubmit?: unknown } | undefined>).detail;
      const text = detail?.text;
      if (typeof text === "string" && text.trim()) {
        setInput(text);
        if (detail?.autoSubmit) setTimeout(() => void sendWithText(text), 60);
        else composerRef.current?.focus();
      }
    };
    window.addEventListener("memento_fill_input", handleFillInput);

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (!askShown()) return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const hasOpenOverlay =
        quotaOpen ||
        shareModalOpen ||
        shortcutsOpen ||
        gitDiffOpen ||
        handoffOpen ||
        sourcesOpen ||
        hasBlockingAskOverlay();
      const action = resolveAskShortcut(e, {
        historyOpen,
        canStop: ws.streaming && Boolean(abortRef.current),
        permissionModes: supportsPermissionModes(executionModeRef.current),
        hasOpenOverlay,
      });
      if (!action) return;
      e.preventDefault();
      switch (action) {
        case "new-chat":
          startNewChat();
          break;
        case "export-markdown":
          handleExportMarkdown();
          break;
        case "toggle-history":
          toggleHistory();
          break;
        case "close-history":
          closeHistory();
          break;
        case "open-terminal":
          setGitDiffInit({ tab: "terminal" });
          setGitDiffOpen(true);
          break;
        case "open-git":
          setGitDiffInit(null);
          setGitDiffOpen(true);
          break;
        case "cycle-permission-mode":
          setPermissionMode((prev) => {
            const ids = PERMISSION_MODE_OPTIONS.map((o) => o.id);
            const next = ids[(ids.indexOf(prev) + 1) % ids.length]!;
            rememberPermissionMode(next);
            persistCurrentConfig({ permission_mode: next });
            showInAppToast(isZh ? "权限模式" : "Permission mode", permissionModeLabel(next, isZh));
            return next;
          });
          break;
        case "stop-run":
          stopRun();
          break;
        case "toggle-shortcuts":
          toggleShortcuts();
          break;
        case "focus-search": {
          const searchInput =
            document.querySelector<HTMLInputElement>('input[placeholder*="搜索"]') ||
            document.querySelector<HTMLInputElement>('input[placeholder*="Search"]');
          searchInput?.focus();
          break;
        }
        case "focus-input":
          composerRef.current?.focus();
          break;
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.removeEventListener("keydown", handleGlobalKeyDown);
      window.removeEventListener("memento_fill_input", handleFillInput);
    };
  }, [
    closeHistory,
    executionModeRef,
    gitDiffOpen,
    handleExportMarkdown,
    handoffOpen,
    historyOpen,
    isZh,
    persistCurrentConfig,
    quotaOpen,
    sendWithText,
    setGitDiffInit,
    setGitDiffOpen,
    setInput,
    setPermissionMode,
    shareModalOpen,
    shortcutsOpen,
    sourcesOpen,
    startNewChat,
    stopRun,
    toggleHistory,
    toggleShortcuts,
    ws.streaming,
  ]);

  // Expose global task cancellation for Native App / Live Activity bridge
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__memento_stop_task = (convId?: string) => {
      const targetId = convId || activeConversationIdRef.current;
      if (targetId) {
        postNativeLiveActivity("end", { conversationId: targetId, status: "cancelled", currentStep: "已停止" });
        api.cancelAskRun(targetId).catch(() => {});
        streamingRef.current = false;
        setStreaming(false);
        userCancelledRef.current = true;
        abortRef.current?.abort();
      }
    };
    return () => {
      delete window.__memento_stop_task;
      // Never end Live Activity on effect cleanup: runs outlive the page (R-RUN-OUTLIVES-PAGE)
    };
  }, [activeConversationIdRef, postNativeLiveActivity, setStreaming, streamingRef, userCancelledRef]);

  useDesktopSnapshots({ setAttachedImages: att.setAttachedImages, composerRef, isZh });

  const previewTurns =
    sessionPreview &&
    sessionPreview.convId === (ws.activeConversationId || "") &&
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
  const sessionPicked = !ws.activeConversationId || actions.activeConversation?.config?.origin_session_id === selectedSessionId;
  const hasAnyFollowUps = followUps.length > 0;

  const refreshHistoryConversations = useCallback(() => {
    void actions.loadConversations("all", { force: true });
  }, [actions]);
  const handleOpenFilePicker = useCallback(() => att.fileInputRef.current?.click(), [att.fileInputRef]);
  const handleFocusMobileCollapse = useCallback(() => setIsConfigCollapsed(true), [setIsConfigCollapsed]);

  const toolbeltDeviceState = useMemo(
    () => ({
      devices: ws.devices,
      selectedDevice,
      codeDevice: ws.codeDevice,
      localDesktopDeviceId: ws.localDesktopDeviceId,
      isCurrentDevOnline: cascade.isCurrentDevOnline,
      cwd: ws.cwd,
      cwdRef: ws.cwdRef,
      showCwd: ws.showCwd,
      worktreeMode: ws.worktreeMode,
      folderDev: ws.folderDev,
    }),
    [ws.devices, selectedDevice, ws.codeDevice, ws.localDesktopDeviceId, cascade.isCurrentDevOnline, ws.cwd, ws.cwdRef, ws.showCwd, ws.worktreeMode, ws.folderDev],
  );
  const toolbeltProjectState = useMemo(
    () => ({
      projects: ws.projects,
      selectedProjectId: ws.selectedProjectId,
      selectedProjectIdRef: ws.selectedProjectIdRef,
      selectedProjectTitle: ws.selectedProjectTitle,
    }),
    [ws.projects, ws.selectedProjectId, ws.selectedProjectIdRef, ws.selectedProjectTitle],
  );
  const toolbeltSessionState = useMemo(
    () => ({
      sessions: ws.sessions,
      selectedSessionId,
      loadingSessions: ws.loadingSessions,
      sessionsReqRef: ws.sessionsReqRef,
      conversations: ws.conversations,
      activeConversation: actions.activeConversation,
    }),
    [ws.sessions, selectedSessionId, ws.loadingSessions, ws.sessionsReqRef, ws.conversations, actions.activeConversation],
  );
  const toolbeltModelState = useMemo(
    () => ({
      executionMode,
      capabilities: ws.capabilities,
      quotasData,
      selectedModel,
      selectedEffort: ws.selectedEffort,
      isCustomModel: ws.isCustomModel,
      isRefreshingCaps: cascade.isRefreshingCaps,
      permissionMode,
    }),
    [executionMode, ws.capabilities, quotasData, selectedModel, ws.selectedEffort, ws.isCustomModel, cascade.isRefreshingCaps, permissionMode],
  );
  const toolbeltActions = useMemo(
    () => ({
      handleDeviceChange: stableHandleDeviceChange,
      handleCodeDeviceChange: stableHandleCodeDeviceChange,
      handleSelectProject: cascade.handleSelectProject,
      handleSelectSession,
      reloadCapabilities: cascade.reloadCapabilities,
      persistCurrentConfig: actions.persistCurrentConfig,
      takeOverCascade: ws.takeOverCascade,
      setCwd: ws.setCwd,
      setShowCwd: ws.setShowCwd,
      pinDeviceForCwd: cascade.pinDeviceForCwd,
      setWorktreeMode: ws.setWorktreeMode,
      setSelectedProjectId: ws.setSelectedProjectId,
      setSelectedSessionId: ws.setSelectedSessionId,
      setSessions: ws.setSessions,
      setSelectedModel: ws.setSelectedModel,
      setSelectedEffort: ws.setSelectedEffort,
      setIsCustomModel: ws.setIsCustomModel,
      setPermissionMode: ws.setPermissionMode,
    }),
    [actions.persistCurrentConfig, cascade, handleSelectSession, stableHandleCodeDeviceChange, stableHandleDeviceChange, ws],
  );

  const availableModes: AskModeOption[] = [
    { id: "ai" as const, label: t.ask.modeAi || "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" },
    { id: "claude" as const, label: t.ask.modeClaude || "Claude Code", brandId: "claude_code", color: "#D97757" },
    { id: "codex" as const, label: t.ask.modeCodex || "Codex", brandId: "codex", color: "#10A37F" },
    { id: "antigravity" as const, label: t.ask.modeAntigravity || "Antigravity", brandId: "antigravity", color: "#3186FF" },
    { id: "workbuddy" as const, label: "WorkBuddy", brandId: "workbuddy", color: "#0EC7A8" },
    ...acpModesFor(cascade.selectedDeviceAcpAgents, executionMode).map((m) => ({
      id: m.id,
      label: m.label,
      icon: "sparkles" as const,
      brandId: undefined,
      color: m.color,
    })),
    { id: "shell" as const, label: t.ask.modeShell || "Shell 终端", icon: "terminal" as const, color: "#38BDF8" },
  ].filter((m) => !configLocked || m.id === executionMode);

  return (
    <div className="w-full flex h-full rounded-none border-0 bg-[var(--aurora-bg)] overflow-hidden relative">
      <OfflineCapsule offline={isOffline} recovered={offlineRecovered} />

      <div className="ask-center-pane flex-1 flex flex-col h-full min-w-0 overflow-hidden relative bg-transparent">
        <AskTopBar
          conversationCount={ws.conversations.length}
          turnCount={turns.length}
          activeConversationId={ws.activeConversationId}
          title={actions.displayConvTitle}
          agent={actions.activeConvAgent}
          agentColor={actions.activeConvAgentColor}
          executionMode={executionMode}
          selectedDevice={selectedDevice}
          quotasData={quotasData}
          modelQuota={currentModelQuota}
          selecting={sel.selectTurnsMode}
          canReviewGit={wb.gitTarget.canReview}
          onOpenHistory={ov.openHistory}
          onOpenQuota={ov.openQuota}
          onOpenGitDiff={wb.handleOpenGitDiffTopBar}
          onOpenHandoff={wb.handleOpenHandoffTopBar}
          onNewChat={startNewChat}
          onToggleSelectTurns={sel.handleToggleSelectTurns}
          onExportMarkdown={sel.handleExportMarkdown}
          onShare={sel.handleShareActiveConversation}
        />

        <AskMessageList
          chatScrollRef={chatScrollRef}
          bottomRef={bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={isUserInteractingRef}
          pendingPrependAnchorRef={ws.pendingPrependAnchorRef}
          streamingTurnStore={streamingTurnStore}
          getAskCache={getAskCache}
          turns={turns}
          staticTurns={staticTurns}
          previewTurns={previewTurns}
          totalTurns={ws.totalTurns}
          hasMoreTurns={ws.hasMoreTurns}
          loadingMoreTurns={ws.loadingMoreTurns}
          visibleTailCount={ws.visibleTailCount}
          setVisibleTailCount={ws.setVisibleTailCount}
          activeConversationId={ws.activeConversationId}
          streaming={ws.streaming}
          isReconnecting={ws.isReconnecting}
          selectTurnsMode={sel.selectTurnsMode}
          selectedTurnIndices={sel.selectedTurnIndices}
          sentFollowUpTexts={fq.sentFollowUpTexts}
          handoffOrigin={wb.handoffOrigin}
          initialConvId={askCache?.activeConversationId || ws.initSnap?.id || null}
          onTouchStart={scroll.handleTouchStart}
          onTouchEnd={scroll.handleTouchEnd}
          onTouchCancel={scroll.handleTouchCancel}
          onWheel={scroll.handleWheel}
          onOpenFromHistory={openFromHistory}
          onPickEmptyPrompt={
            executionMode === "shell"
              ? undefined
              : (q) => {
                  composerRef.current?.resetHistory();
                  setInput((draft) => insertShortcut(draft, q));
                  composerRef.current?.focus();
                }
          }
          onLoadAllHistoryTurns={loadEarlierHistoryTurns}
          onToggleSelectTurn={sel.toggleSelectTurn}
          onSourcesClick={ov.handleSourcesClick}
          onSmartCompactAndRetry={wb.handleSmartCompactAndRetry}
          onRetryLastTurn={wb.handleRetryLastTurn}
          onShareAssistantTurn={sel.handleShareAssistantTurn}
          isZh={isZh}
          t={t}
        />

        {sel.selectTurnsMode && (
          <div className="shrink-0 bg-[var(--aurora-bg)] ask-gutter-x pt-1">
            <MultiSelectShareBar
              isZh={isZh}
              selectedCount={sel.selectedTurnIndices.length}
              totalCount={turns.length}
              onToggleSelectAll={sel.toggleSelectAllTurns}
              onShareSelected={sel.handleShareSelectedTurns}
              onCancel={sel.cancelSelectTurns}
            />
          </div>
        )}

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
          <div className="ask-content-column min-w-0" style={{ boxSizing: "border-box" }}>
            <AskDragDropSurface
              isDraggingOver={att.isDraggingOver}
              setIsDraggingOver={att.setIsDraggingOver}
              onDropFiles={(files) => void att.addFiles(files)}
              isZh={isZh}
            >
              <div
                className="ask-footer-extras"
                style={{
                  maxHeight: viewportBottomOffset > 0 ? "40dvh" : "min(72dvh, 760px)",
                  overflowY: "auto",
                  overflowX: "hidden",
                  overscrollBehavior: "contain",
                  width: "100%",
                  maxWidth: "100%",
                  minWidth: 0,
                  boxSizing: "border-box",
                }}
              >
                {isConfigCollapsed ? (
                  <AskConfigSummaryBar
                    t={t}
                    isZh={isZh}
                    executionMode={executionMode}
                    selectedDevice={selectedDevice}
                    currentDev={cascade.currentDev}
                    isCurrentDevOnline={cascade.isCurrentDevOnline}
                    selectedProjectId={ws.selectedProjectId}
                    selectedProjectTitle={ws.selectedProjectTitle}
                    projects={ws.projects}
                    cwd={ws.cwd}
                    selectedModel={selectedModel}
                    selectedEffort={ws.selectedEffort}
                    permissionMode={permissionMode}
                    selectedSessionId={selectedSessionId}
                    sessions={ws.sessions}
                    sessionPicked={sessionPicked}
                    displayConvTitle={actions.displayConvTitle}
                    activeConversationId={ws.activeConversationId}
                    getModeQuotaSummary={getModeQuotaSummary}
                    toggleConfigCollapsed={toggleConfigCollapsed}
                    setQuotaOpen={ov.setQuotaOpen}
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
                        className="flex items-center gap-2 mb-2 px-2.5 py-1.5 rounded-[10px] border text-[11.5px] min-w-0 box-border"
                        style={{
                          background: "var(--aurora-chip)",
                          borderColor: "var(--aurora-border)",
                          color: "var(--aurora-fg2)",
                        }}
                      >
                        <Icon name="lock" size={12} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                        <span className="flex-1 min-w-0 leading-[1.45]">{t.ask.configLocked}</span>
                        <button
                          type="button"
                          onClick={startNewChat}
                          className="inline-flex items-center gap-1 px-[9px] py-[3px] rounded-lg border text-[11.5px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
                          style={{
                            borderColor: "var(--aurora-accent)",
                            background: "var(--aurora-accent-soft)",
                            color: "var(--aurora-accent)",
                          }}
                        >
                          <Icon name="plus" size={11} />
                          {t.ask.newChat}
                        </button>
                        {ws.activeConversationId && turns.length > 0 && (
                          <button
                            type="button"
                            onClick={wb.handleOpenHandoffTopBar}
                            className="inline-flex items-center gap-1 px-[9px] py-[3px] rounded-lg border text-[11.5px] font-semibold cursor-pointer whitespace-nowrap shrink-0"
                            style={{
                              borderColor: "var(--aurora-border)",
                              background: "var(--aurora-surface-solid)",
                              color: "var(--aurora-fg1)",
                            }}
                          >
                            <Icon name="arrow_right" size={11} />
                            {isZh ? "移交智能体" : "Handoff"}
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
                        sessions={ws.sessions}
                        activeConversation={actions.activeConversation}
                        conversations={ws.conversations}
                        displayConvTitle={actions.displayConvTitle}
                        turns={turns}
                        totalTurns={ws.totalTurns}
                        knownCost={ws.sessionCosts[selectedSessionId]}
                        compactMode={aiComp.compactMode}
                        showContext={ws.showSessionContext}
                        onToggleContext={() => ws.setShowSessionContext(!ws.showSessionContext)}
                        onExit={configLocked ? undefined : () => handleSelectSession("")}
                        executionMode={executionMode}
                        inOpenConversation={Boolean(ws.activeConversationId)}
                        picked={sessionPicked}
                      />
                    )}
                  </div>
                )}
              </div>

              <AskVoiceRecordingBanner isRecordingVoice={isRecordingVoice} isZh={isZh} onStop={toggleVoiceInput} />
              <SpeechHintPill speechHint={speechHint} onDismiss={clearSpeechHint} />
              <BackgroundTasksBanner streaming={ws.streaming} backgroundTasks={ws.backgroundTasks} isZh={isZh} />

              {waitingFollowUps.length > 0 && (
                <QueuedFollowUpsTray items={waitingFollowUps} isZh={isZh} onRemove={fq.removeWaitingFollowUp} />
              )}

              <AttachedImagesPreview
                attachedImages={att.attachedImages}
                attachedFiles={att.attachedFiles}
                isZh={isZh}
                onRemove={att.removeAttachedImage}
                onRemoveFile={att.removeAttachedFile}
                onRetryFile={att.retryAttachedFile}
              />

              <ActiveWaitingQuestionBanner
                store={streamingTurnStore}
                staticWaitingQuestion={staticWaitingQuestion}
                isZh={isZh}
                bottomRef={bottomRef}
              />

              {executionMode === "ai" && (
                <AiContextBar
                  stats={aiComp.aiContext}
                  turnCount={turns.length}
                  canCompactNow={Boolean(ws.activeConversationId && turns.length >= 4)}
                  isCompacting={aiComp.isCompactingAi}
                  streaming={ws.streaming}
                  lastSavedText={aiComp.aiCompactSavedText}
                  isZh={isZh}
                  onCompactNow={aiComp.handleCompactAiNow}
                  onResetCheckpoint={ws.activeConversationId ? aiComp.handleResetAiCheckpoint : undefined}
                />
              )}

              <input ref={att.fileInputRef} type="file" multiple style={{ display: "none" }} onChange={att.handleFileChange} />

              <AskComposer
                ref={composerRef}
                initialValue={inputCacheRef.current}
                onCacheSync={syncInputCache}
                onSendText={wb.handleSendFromComposer}
                onStop={stopRun}
                onPaste={att.handlePaste}
                onOpenFilePicker={handleOpenFilePicker}
                onToggleVoice={toggleVoiceInput}
                onFocusMobileCollapse={handleFocusMobileCollapse}
                onWarmupAsk={actions.handleWarmupAsk}
                onDeviceSwitch={stableHandleDeviceChange}
                turnsRef={turnsRef}
                bottomRef={bottomRef}
                devices={ws.devices}
                selectedDevice={selectedDevice}
                configLocked={configLocked}
                executionMode={executionMode}
                streaming={ws.streaming}
                isReconnecting={ws.isReconnecting}
                isRecordingVoice={isRecordingVoice}
                attachedImageCount={att.attachedImages.length}
                attachedFileCount={att.attachedFiles.length}
                isUploadingAttachments={att.isUploadingAttachments}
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
          onClose={ov.closeQuota}
          deviceId={selectedDevice}
          initialData={quotasData}
          onDataChange={setQuotasData}
          activeTool={conversationActiveTool}
          recentTools={conversationRecentTools}
          activeModelId={currentModelQuota?.perModel ? currentModelQuota.modelId : quotaModelId}
        />
      )}

      <AskOverlays
        shareModalOpen={sel.shareModalOpen}
        shareTargetId={sel.shareTargetId}
        shareTitle={sel.shareTitle}
        shareContent={sel.shareContent}
        shareInitialTab={sel.shareInitialTab}
        onCloseShareModal={sel.closeShareModal}
        shortcutsOpen={ov.shortcutsOpen}
        onCloseShortcuts={ov.closeShortcuts}
        gitDiffOpen={wb.gitDiffOpen}
        onCloseGitDiff={() => wb.setGitDiffOpen(false)}
        effectiveGitDevice={wb.gitTarget.deviceId}
        effectiveGitDeviceName={wb.gitTarget.deviceName}
        effectiveGitCwd={wb.gitTarget.cwd}
        gitDiffInit={wb.gitDiffInit}
        onSendGitReviewComments={wb.handleSendGitReviewComments}
        handoffOpen={wb.handoffOpen}
        onCloseHandoff={() => wb.setHandoffOpen(false)}
        displayConvTitle={actions.displayConvTitle}
        executionMode={executionMode}
        onHandoffCreated={wb.handleHandoffCreated}
        onInThreadSwitch={wb.handleInThreadProviderSwitch}
        historyOpen={ov.historyOpen}
        onCloseHistory={ov.closeHistory}
        conversations={ws.conversations}
        activeConversationId={ws.activeConversationId}
        selectedDevice={selectedDevice}
        devices={ws.devices}
        projects={ws.projects}
        turns={turns}
        runningConversationIds={actions.runningConversationIds}
        onOpenFromHistory={openFromHistory}
        onStartNewChat={startNewChat}
        onDeleteConversation={deleteConversation}
        onRenameConversation={actions.renameConversation}
        onTogglePinConversation={togglePinConversation}
        onOpenSingleShare={sel.openSingleShare}
        onOpenBatchShare={sel.shareFromHistory}
        onPrefetchTurns={prefetchConversationTurns}
        onFilterDeviceChange={ov.handleHistoryFilterDeviceChange}
        onRefreshConversations={refreshHistoryConversations}
        setTurns={setTurns}
        setSelectedSessionId={ws.setSelectedSessionId}
        setWorktreeMode={ws.setWorktreeMode}
        loadConversation={loadConversation}
        loadConversations={actions.loadConversations}
        sourcesOpen={ov.sourcesOpen}
        selectedSources={ov.selectedSources}
        onCloseSources={ov.closeSources}
        isZh={isZh}
        t={t}
      />

      <ConditionalMediaInspectorPanel />
    </div>
  );
}

export default function AskPage() {
  return (
    <Suspense
      fallback={
        <div className="flex flex-col h-full w-full max-w-3xl mx-auto px-4 sm:px-6 pt-16 gap-4">
          <Skeleton width="36%" height={20} radius={8} />
          <Skeleton width="72%" height={68} radius={14} style={{ alignSelf: "flex-end" }} />
          <Skeleton width="100%" height={132} radius={14} />
          <Skeleton width="64%" height={56} radius={14} style={{ alignSelf: "flex-end" }} />
        </div>
      }
    >
      <MediaInspectorProvider>
        <AskPageContent />
      </MediaInspectorProvider>
    </Suspense>
  );
}
