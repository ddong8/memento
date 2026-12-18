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
  defaultPermissionMode,
  permissionModeLabel,
  rememberPermissionMode,
  supportsPermissionModes,
  type PermissionMode,
} from "@/lib/ask/permission-mode";
import {
  getApiBase,
  authFetch,
  api,
  forgetRunStatus,
  DeviceSummary,
  AskConversationSummary,
  ProjectSummary,
  seedApiEtagCache,
  invalidateApiCache,
  type AgentCapabilities,
  type SessionResumeCost,
} from "@/lib/api-client";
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
import { modelQuotaOf } from "@/lib/ask/model-limits";
import { summarizeModeQuota } from "@/lib/ask/quota-status";
import type { AgentSessionItem } from "@/lib/ask/sessions";
import {
  CachedAskState,
  LocalConvSnapshot,
  conversationTurnsCache,
  getCachedConversations,
  getCachedProjects,
  getCachedSessions,
  getImmediateCapabilities,
  getLocalCachedQuotas,
  getLocalConvSnapshot,
  isUuidOrHash,
  prefetchConversationTurns,
  registerAskMemoryCacheResetter,
  saveCachedProjects,
  saveToRecentConvTurnsCache,
  forgetConversation,
} from "@/lib/ask/cache";
import { createConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import { createDeviceWarmupGuard, startDevicePolling, subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { conversationConfigLocked } from "@/lib/ask/config-lock";
import { hasBlockingAskOverlay, resolveAskShortcut } from "@/lib/ask/shortcuts";
import type { RunStreamEvent } from "@/lib/ask/run-events";
import { isConcreteDevice, pathWithin, projectPathOn } from "@/lib/ask/devices";
import { shouldAutoSelectDefaultProject } from "@/lib/ask/directory-picker";
import { AGENT_TOOL_ID, type Cascade, usableDevice } from "@/lib/ask/cascade";
import {
  buildAskHistoryPayload,
  computeAskPlaceholders,
  normalizeDeviceIdFromList,
  resolveQuestionForAttachments,
} from "@/lib/ask/page-helpers";
import { type FollowUp, steerableTaskId } from "@/lib/ask/followups";
import { AiContextStats, type ChatAttachment, ExecutionMode, RunCursor, Source, Turn } from "@/lib/ask/turns";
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

// The page goes on while another menu is open (src/components/layout/RouteKeepAlive.tsx): the keys and
// pastes there aren't for it
function askShown(): boolean {
  return typeof window !== "undefined" && window.location.pathname.startsWith("/ask");
}

// Next follows history.replaceState into its router: setting the address from the page while hidden took
// the user back to it. Kept for when it's shown again instead.
function replaceAskUrl(hiddenUrl: { current: string | null }, url: string) {
  if (!askShown()) {
    hiddenUrl.current = url;
    return;
  }
  hiddenUrl.current = null;
  window.history.replaceState(null, "", url);
}

// Module-level in-memory cache to preserve state when switching menus in-app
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

  const initialSnapshotRef = useRef<LocalConvSnapshot | null>(null);
  if (initialSnapshotRef.current === null && !askCache && typeof window !== "undefined") {
    const snap = getLocalConvSnapshot();
    if (snap && Boolean(idParam && idParam === snap.id)) {
      initialSnapshotRef.current = snap;
      if (snap.etag && snap.convDetail) {
        seedApiEtagCache(`/api/ask/conversations/${snap.id}?limit=40`, snap.etag, snap.convDetail);
        seedApiEtagCache(`/api/ask/conversations/${snap.id}`, snap.etag, snap.convDetail);
      }
    }
  }
  const initSnap = initialSnapshotRef.current;
  const initialRestoredFromSnapshotRef = useRef<boolean>(Boolean(initSnap));

  const inspectorActions = useMediaInspectorActions();
  const syncTurnsMedia = inspectorActions?.syncTurnsMedia;
  const [streamingTurnStore] = useState<ActiveStreamingTurnStore>(() => new ActiveStreamingTurnStore());
  const streamingTurnStoreRef = useRef<ActiveStreamingTurnStore>(streamingTurnStore);
  const [staticTurns, setStaticTurns] = useState<Turn[]>(() => askCache?.turns || initSnap?.turns || []);
  const turns = staticTurns;
  const setTurns = setStaticTurns;
  const [visibleTailCount, setVisibleTailCount] = useState<number>(10);
  const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  // A started conversation keeps its agent, device, project, session and folder (config-lock.ts)
  const configLocked = conversationConfigLocked(turns);
  const configLockedRef = useRef(configLocked);
  configLockedRef.current = configLocked;

  const [sessionPreview, setSessionPreview] = useState<{ convId: string; sid: string; turns: Turn[] } | null>(null);
  const [emptyConvId, setEmptyConvId] = useState<string | null>(null);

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

  const [streaming, setStreaming] = useState<boolean>(() => Boolean(askCache?.streaming || askCache?.activeRun));
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const followUpsRef = useRef<FollowUp[]>([]);
  const flushingFollowUpsRef = useRef(false);
  const followUpConvRef = useRef<string | null>(null);
  const waitingFollowUps = useMemo(() => followUps.filter((f) => f.status !== "sent"), [followUps]);
  const sentFollowUpTexts = useMemo(() => followUps.filter((f) => f.status === "sent").map((f) => f.text), [followUps]);
  const updateFollowUps = useCallback((fn: (items: FollowUp[]) => FollowUp[]) => {
    followUpsRef.current = fn(followUpsRef.current);
    setFollowUps(followUpsRef.current);
  }, []);

  const [backgroundTasks, setBackgroundTasks] = useState<Array<{ id: string; description?: string }>>([]);
  useEffect(() => {
    if (!streaming) setBackgroundTasks([]);
  }, [streaming]);
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);

  useAskMediaSync(turns, streaming, syncTurnsMedia);

  const lastSentQuestionRef = useRef<string>(askCache?.activeRun?.question || "");
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>(
    () =>
      askCache?.selectedDevice ||
      initSnap?.selectedDevice ||
      (typeof window !== "undefined" ? localStorage.getItem("memento_last_device") : null) ||
      "auto",
  );
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    () =>
      askCache?.executionMode ||
      initSnap?.executionMode ||
      (typeof window !== "undefined" ? (localStorage.getItem("memento_last_execution_mode") as ExecutionMode) : null) ||
      "claude",
  );
  const [cwd, setCwd] = useState<string>(() => askCache?.cwd || initSnap?.cwd || "");
  const [showCwd, setShowCwd] = useState<boolean>(false);
  const chatScrollRef = useRef<HTMLDivElement>(null);

  // Agent Context: Model, Project & Session selection
  const [selectedModel, setSelectedModel] = useState<string>(() => askCache?.selectedModel ?? initSnap?.selectedModel ?? "");
  const [worktreeMode, setWorktreeMode] = useState<boolean>(() => askCache?.worktreeMode ?? initSnap?.worktreeMode ?? false);
  const [codeDevice, setCodeDevice] = useState<string>(() => askCache?.codeDevice ?? initSnap?.codeDevice ?? "");
  const [selectedEffort, setSelectedEffort] = useState<string>(() => askCache?.selectedEffort ?? initSnap?.selectedEffort ?? "");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => defaultPermissionMode());
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(
    () => askCache?.capabilities || getImmediateCapabilities(initSnap?.executionMode || "ai", initSnap?.selectedDevice),
  );
  const [isCustomModel, setIsCustomModel] = useState<boolean>(false);
  const [projects, setProjects] = useState<ProjectSummary[]>(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) return [];
    return askCache?.projects || [];
  });
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => askCache?.selectedProjectId || initSnap?.selectedProjectId || "",
  );
  const [selectedProjectTitle, setSelectedProjectTitle] = useState<string>(
    () => askCache?.projectTitle || initSnap?.selectedProjectTitle || "",
  );
  const [sessions, setSessions] = useState<AgentSessionItem[]>(() => askCache?.sessions || []);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(() =>
    idParam ? askCache?.selectedSessionId || initSnap?.selectedSessionId || "" : "",
  );
  const [compactMode, setCompactMode] = useState<boolean>(() => askCache?.compactMode || false);
  const [aiContext, setAiContext] = useState<AiContextStats | null>(null);
  const [aiCompactSavedText, setAiCompactSavedText] = useState<string | null>(null);
  const [sessionCosts, setSessionCosts] = useState<Record<string, SessionResumeCost>>({});
  const [sessionCostTick, setSessionCostTick] = useState(0);
  const [hasMoreTurns, setHasMoreTurns] = useState<boolean>(() => askCache?.hasMoreTurns ?? initSnap?.hasMoreTurns ?? false);
  const [totalTurns, setTotalTurns] = useState<number>(
    () => askCache?.totalTurns ?? initSnap?.totalTurns ?? (initSnap?.turns?.length || 0),
  );
  const [loadingMoreTurns, setLoadingMoreTurns] = useState<boolean>(false);
  const [loadingSessions, setLoadingSessions] = useState<boolean>(false);
  const [showSessionContext, setShowSessionContext] = useState<boolean>(
    () => !(typeof window !== "undefined" && window.innerWidth < 768),
  );
  const { isConfigCollapsed, setIsConfigCollapsed, toggleConfigCollapsed } = useAskConfigCollapsed();

  const {
    attachedImages,
    setAttachedImages,
    attachedImagesRef,
    attachedFiles,
    setAttachedFiles,
    attachedFilesRef,
    isUploadingAttachments,
    isDraggingOver,
    setIsDraggingOver,
    fileInputRef,
    addFiles,
    handleFileChange,
    removeAttachedImage,
    removeAttachedFile,
    retryAttachedFile,
    handlePaste,
  } = useAskAttachments(askShown);
  const viewportBottomOffset = useMobileKeyboardOffset();

  const projectsRef = useRef<ProjectSummary[]>([]);
  projectsRef.current = projects;
  const devicesRef = useRef<DeviceSummary[]>(devices);
  if (devices.length > 0 || devicesRef.current.length === 0) devicesRef.current = devices;
  const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(null);
  const selectedDeviceRef = useRef<string>(selectedDevice);
  selectedDeviceRef.current = selectedDevice;
  const codeDeviceRef = useRef<string>(codeDevice);
  codeDeviceRef.current = codeDevice;
  const folderDev = useCallback(
    (dev: string) => (codeDeviceRef.current && isConcreteDevice(dev) ? codeDeviceRef.current : dev),
    [],
  );
  const cwdRef = useRef<string>(cwd);
  cwdRef.current = cwd;
  const autoPinnedRef = useRef<string>("");
  const executionModeRef = useRef<ExecutionMode>(executionMode);
  executionModeRef.current = executionMode;
  const loadProjectsRef = useRef<((mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => Promise<void>) | null>(null);
  const projectsReqRef = useRef(0);
  const sessionsReqRef = useRef(0);
  const capsReqRef = useRef(0);
  const selectedProjectIdRef = useRef<string>("");
  selectedProjectIdRef.current = selectedProjectId;
  const selectedProjectTitleRef = useRef<string>("");
  selectedProjectTitleRef.current = selectedProjectTitle;
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;

  // Conversation history state
  const [conversations, setConversations] = useState<AskConversationSummary[]>(
    () => askCache?.conversations || getCachedConversations(),
  );
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    () => askCache?.activeConversationId || (idParam ? initSnap?.id || idParam : null),
  );
  const activeConversationIdRef = useRef<string | null>(
    askCache?.activeConversationId || (idParam ? initSnap?.id || idParam : null),
  );
  const streamingRef = useRef<boolean>(Boolean(askCache?.streaming || askCache?.activeRun));
  const isRestoringRef = useRef<boolean>(false);
  const cascadeGenRef = useRef(0);
  const cascadeDoneRef = useRef<boolean>(Boolean(askCache?.cascadeDone));
  const beginRestore = useCallback(() => {
    isRestoringRef.current = true;
    cascadeDoneRef.current = false;
    return ++cascadeGenRef.current;
  }, []);
  const endRestore = useCallback((gen: number) => {
    if (gen === cascadeGenRef.current) cascadeDoneRef.current = true;
    setTimeout(() => {
      if (gen === cascadeGenRef.current) isRestoringRef.current = false;
    }, 600);
  }, []);
  const takeOverCascade = useCallback(() => {
    ++cascadeGenRef.current;
    isRestoringRef.current = false;
    cascadeDoneRef.current = true;
  }, []);
  const isNewChatModeRef = useRef<boolean>(false);
  const lastRestoredIdRef = useRef<string | null>(askCache?.activeConversationId || null);
  const openedConvIdRef = useRef<string | null>(null);
  const awayFromAskRef = useRef<boolean>(false);
  const leftAskAtRef = useRef<number>(0);
  const hiddenUrlRef = useRef<string | null>(null);
  const isUnmountedRef = useRef<boolean>(false);
  const userCancelledRef = useRef<boolean>(false);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento_active_chat_change", { detail: { id: activeConversationId } }));
    }
  }, [activeConversationId]);

  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const { offline: isOffline, recovered: offlineRecovered } = useNetworkStatus();
  const [quotaOpen, setQuotaOpen] = useState<boolean>(false);
  const displayConvTitleRef = useRef<string>("");

  const localDesktopDeviceIdRef = useRef<string | null>(null);
  const [localDesktopDeviceId, setLocalDesktopDeviceId] = useState<string | null>(null);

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
    initialQuotas: askCache?.quotasData || getLocalCachedQuotas(initSnap?.selectedDevice || selectedDevice),
  });

  const currentModelQuota = useMemo(
    () => modelQuotaOf(quotasData, executionMode, quotaModelId),
    [quotasData, executionMode, quotaModelId],
  );
  const getModeQuotaSummary = (mode: ExecutionMode) =>
    summarizeModeQuota(quotasData, mode, executionMode, currentModelQuota);

  useAskMemoryCacheSync(
    {
      activeConversationId,
      turns,
      conversations,
      selectedDevice,
      cwd,
      executionMode,
      selectedModel,
      selectedEffort,
      worktreeMode,
      codeDevice,
      selectedProjectId,
      selectedSessionId,
      compactMode,
      projects,
      sessions,
      capabilities,
      hasMoreTurns,
      totalTurns,
      streaming,
      quotasData,
    },
    { inputCacheRef, cascadeDoneRef, getAskCache, setAskCache },
  );

  // Sources drawer state
  const [sourcesOpen, setSourcesOpen] = useState<boolean>(false);
  const [selectedSources, setSelectedSources] = useState<Source[]>([]);
  const handleSourcesClick = useCallback((sources: Source[]) => {
    setSelectedSources(sources);
    setSourcesOpen(true);
    setHistoryOpen(false);
  }, []);

  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pendingScrollToBottomRef = useRef<boolean>(false);
  const lastStreamActivityRef = useRef<number>(Date.now());
  const kickStreamRef = useRef<(() => void) | null>(null);
  const activeRunCursorRef = useRef<{ convId: string; lastId: number; startedAtSec: number; question: string } | null>(null);
  const lastWakeAtRef = useRef<number>(0);
  const isUserInteractingRef = useRef<boolean>(false);
  const userScrolledAwayRef = useRef<boolean>(false);

  const {
    scrollConversationToBottom,
    handleTouchStart,
    handleTouchEnd,
    handleTouchCancel,
    handleWheel,
  } = useAskScrollGestures({
    chatScrollRef,
    userScrolledAwayRef,
    isUserInteractingRef,
    pendingScrollToBottomRef,
    streamingRef,
    turns,
    activeConversationId,
    getAskCache,
  });

  // RAF-batched streaming: accumulate updates, flush once per frame (or throttled 200ms while tab is hidden)
  const turnsRef = useRef<Turn[]>([]);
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

  const {
    shareModalOpen,
    shareTargetId,
    shareTitle,
    shareContent,
    shareInitialTab,
    closeShareModal,
    selectTurnsMode,
    selectedTurnIndices,
    openSingleShare,
    shareFromHistory,
    toggleSelectTurn,
    toggleSelectAllTurns,
    cancelSelectTurns,
    handleToggleSelectTurns: handleToggleSelectTurnsTopBar,
    handleShareSelectedTurns,
    handleShareAssistantTurn,
    handleShareActiveConversation: handleShareTopBar,
    handleExportMarkdown,
  } = useAskTurnSelection({
    turns,
    totalTurns,
    turnsRef,
    conversations,
    activeConversationIdRef,
    displayConvTitleRef,
    executionMode,
    selectedDevice,
    isZh,
  });

  const { detachStream } = useAskLifecycleBridge({
    chatScrollRef,
    turnsRef,
    streamingTurnStoreRef,
    streamingRef,
    activeRunCursorRef,
    activeConversationIdRef,
    lastSentQuestionRef,
    abortRef,
    hiddenUrlRef,
    leftAskAtRef,
    isUnmountedRef,
    getAskCache,
    cancelScheduledTurnFlush,
    setStreaming,
    setIsReconnecting,
    scrollConversationToBottom,
  });

  const [, setHistoryFilterDevice] = useState<boolean>(false);
  const handleHistoryFilterDeviceChange = useCallback((filterCurrent: boolean) => {
    setHistoryFilterDevice(filterCurrent);
  }, []);

  const replaceAskUrlWithRef = useCallback((url: string) => {
    replaceAskUrl(hiddenUrlRef, url);
  }, []);
  const clearAskCache = useCallback(() => {
    askCache = null;
  }, []);
  const routerReplace = useCallback(
    (url: string) => {
      router.replace(url);
    },
    [router],
  );

  const {
    persistCurrentConfig,
    loadConversations,
    performStartNewChat,
    renameConversation,
    performTogglePinConversation,
    performDeleteConversation,
    isCompactingAi,
    handleCompactAiNow,
    handleResetAiCheckpoint,
    handleWarmupAsk,
    activeConversation,
    runningConversationIds,
    displayConvTitle,
    activeConvAgent,
    activeConvAgentColor,
  } = useAskConversationActions({
    conversations,
    setConversations,
    activeConversationId,
    setActiveConversationId,
    activeConversationIdRef,
    turns,
    setTurns,
    turnsRef,
    streamingTurnStoreRef,
    streaming,
    streamingRef,
    isRestoringRef,
    isNewChatModeRef,
    lastRestoredIdRef,
    openedConvIdRef,
    selectedProjectIdRef,
    selectedProjectTitleRef,
    cwdRef,
    executionMode,
    executionModeRef,
    selectedDeviceRef,
    codeDeviceRef,
    selectedModel,
    selectedSessionId,
    sessions,
    deletedConversationIds,
    conversationMutations,
    getAskCache,
    clearAskCache,
    askShown,
    replaceAskUrl: replaceAskUrlWithRef,
    routerReplace,
    takeOverCascade,
    detachStream,
    setSelectedSessionId,
    setSelectedProjectId,
    setSelectedProjectTitle,
    setSessions,
    setCwd,
    setShowCwd,
    setCompactMode,
    setAiContext,
    setAiCompactSavedText,
    setEmptyConvId,
    setInput,
    setExecutionMode,
    setSelectedDevice,
    setSelectedModel,
    setIsCustomModel,
    setSelectedEffort,
    setPermissionMode,
    setWorktreeMode,
    setCodeDevice,
    setHasMoreTurns,
    setTotalTurns,
    setHistoryOpen,
    setSourcesOpen,
    defaultAskTitle: t.ask.title,
    deleteConfirmMessage: t.ask.deleteConfirm,
    isZh,
  });

  useEffect(() => {
    displayConvTitleRef.current = displayConvTitle;
  }, [displayConvTitle]);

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
  const loadConversationsRef = useRef<(filterDev?: string, opts?: { force?: boolean }) => Promise<void>>(loadConversations);
  loadConversationsRef.current = loadConversations;

  const normalizeDeviceId = useCallback(
    (devStr?: string | null) => normalizeDeviceIdFromList(devStr, devicesRef.current),
    [],
  );

  // Shows a cached conversation's whole cascade at once, with the lists cached for its device
  const applyCachedCascade = useCallback(
    (c: Cascade, mode: ExecutionMode) => {
      const dev = usableDevice(normalizeDeviceId(c.device) || "auto", devicesRef.current);
      setSelectedDevice(dev);
      selectedDeviceRef.current = dev;
      setCwd(c.cwd);
      setShowCwd(Boolean(c.cwd));
      setSelectedProjectId(c.projectId);
      selectedProjectIdRef.current = c.projectId;
      setSelectedProjectTitle(c.projectTitle);
      selectedProjectTitleRef.current = c.projectTitle;
      setSelectedSessionId(c.sessionId);
      const codeDev = isConcreteDevice(dev) && c.codeDevice ? normalizeDeviceId(c.codeDevice) : "";
      setCodeDevice(codeDev);
      codeDeviceRef.current = codeDev;
      const toolId = AGENT_TOOL_ID[mode];
      const devForQuery = isConcreteDevice(dev) ? dev : undefined;
      setProjects(toolId ? getCachedProjects(toolId, codeDev || devForQuery) : []);
      setSessions(toolId && c.projectId ? getCachedSessions(c.projectId, devForQuery) : []);
    },
    [normalizeDeviceId],
  );

  const { upsertConversationSummary, restoreCascade, loadEarlierHistoryTurns } = useAskConversationLoader({
    idParam,
    qParam,
    loadingMoreTurns,
    totalTurns,
    turns,
    chatScrollRef,
    turnsRef,
    devicesRef,
    devicesLoadedRef,
    projectsRef,
    selectedDeviceRef,
    codeDeviceRef,
    executionModeRef,
    selectedProjectIdRef,
    selectedProjectTitleRef,
    projectsReqRef,
    sessionsReqRef,
    cascadeGenRef,
    cascadeDoneRef,
    activeConversationIdRef,
    openedConvIdRef,
    lastRestoredIdRef,
    initialRestoredFromSnapshotRef,
    isNewChatModeRef,
    streamingRef,
    abortRef,
    awayFromAskRef,
    leftAskAtRef,
    isUnmountedRef,
    userCancelledRef,
    pendingScrollToBottomRef,
    loadConversationRef,
    loadConversationsRef,
    attachRunRef,
    conversationMutations,
    getAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    folderDev,
    normalizeDeviceId,
    beginRestore,
    endRestore,
    scrollConversationToBottom,
    setConversations,
    setTurns,
    setVisibleTailCount,
    setHasMoreTurns,
    setTotalTurns,
    setLoadingMoreTurns,
    setActiveConversationId,
    setStreaming,
    setExecutionMode,
    setSelectedModel,
    setIsCustomModel,
    setSelectedEffort,
    setPermissionMode,
    setWorktreeMode,
    setCodeDevice,
    setCompactMode,
    setAiContext,
    setAiCompactSavedText,
    setSelectedProjectTitle,
    setSelectedDevice,
    setCwd,
    setShowCwd,
    setProjects,
    setSelectedProjectId,
    setSessions,
    setSelectedSessionId,
    setLoadingSessions,
  });

  const startNewChatRef = useRef<() => void>(() => {});
  const loadConversation = useCallback(
    async (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => {
      if (!id) return;
      const isSwitchingDifferentConv = Boolean(activeConversationIdRef.current && activeConversationIdRef.current !== id);
      if (streamingRef.current && !options?.force && !isSwitchingDifferentConv) return;
      isNewChatModeRef.current = false;
      const limitToUse = options?.limit !== undefined ? options.limit : 40;
      const preserveScroll = options?.preserveScroll ?? false;
      const gen = beginRestore();
      lastRestoredIdRef.current = id;
      openedConvIdRef.current = id;
      replaceAskUrl(hiddenUrlRef, `/ask?id=${id}`);
      setLastAskConversationId(id);
      try {
        if (options?.force || (streamingRef.current && isSwitchingDifferentConv)) {
          invalidateApiCache(`/api/ask/conversations/${id}`);
          detachStream();
        }
        const forceRunCheck = Boolean(options?.force || isSwitchingDifferentConv);
        if (forceRunCheck) forgetRunStatus(id);

        streamingTurnStoreRef.current.set(null);
        setHistoryOpen(false);
        setSourcesOpen(false);

        hydrateCachedConversationForLoad({
          id,
          preserveScroll,
          turnsRef,
          activeConversationIdRef,
          executionModeRef,
          pendingScrollToBottomRef,
          setTurns,
          setActiveConversationId,
          setExecutionMode,
          setSelectedModel,
          setSelectedEffort,
          setPermissionMode,
          setHistoryOpen,
          setSourcesOpen,
          applyCachedCascade,
          scrollConversationToBottom,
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
        if (lastRestoredIdRef.current !== id) return;
        upsertConversationSummary(data);
        activeConversationIdRef.current = data.id;
        setActiveConversationId(data.id);
        replaceAskUrl(hiddenUrlRef, `/ask?id=${data.id}`);
        setLastAskConversationId(data.id);

        const loadedTurns = data.turns || [];
        setEmptyConvId(loadedTurns.length === 0 ? data.id : null);
        setHasMoreTurns(Boolean(data.has_more));
        setTotalTurns(data.total_turns ?? loadedTurns.length);

        if (askCache && (askCache.activeConversationId !== data.id || !preserveScroll)) {
          delete askCache.scrollTop;
        }
        turnsRef.current = loadedTurns;
        setTurns(loadedTurns);
        if (!preserveScroll) {
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true);
        }
        setHistoryOpen(false);
        setSourcesOpen(false);

        reconcileLoadedRunAndFollowUps({
          data,
          loadedTurns,
          runInfo,
          runStatusOk,
          attachRunRef,
          streamingRef,
          activeConversationIdRef,
          lastRestoredIdRef,
          followUpsRef,
          flushingFollowUpsRef,
          getAskCache,
          setStreaming,
          setInput,
        });
        saveToRecentConvTurnsCache(data.id, loadedTurns, data);

        if (gen !== cascadeGenRef.current) return;
        await restoreCascade(data, loadedTurns, gen);
      } catch (e) {
        console.error("Failed to load conversation:", e);
        if (/^API 404\b/.test(e instanceof Error ? e.message : "") && lastRestoredIdRef.current === id) {
          forgetConversation(id);
          deletedConversationIds.add(id);
          setConversations((prev) => prev.filter((c) => c.id !== id));
          const list = await api.listAskConversations("all", 20).catch(() => [] as AskConversationSummary[]);
          if (lastRestoredIdRef.current !== id) return;
          const next = (list || []).find((c) => c.id !== id && !deletedConversationIds.has(c.id));
          if (next) void loadConversationRef.current(next.id, { limit: 40 });
          else startNewChatRef.current();
        }
      } finally {
        endRestore(gen);
      }
    },
    [applyCachedCascade, beginRestore, detachStream, endRestore, restoreCascade, upsertConversationSummary, scrollConversationToBottom, setInput, setTurns],
  );
  loadConversationRef.current = loadConversation;

  const startNewChat = useCallback(() => {
    performStartNewChat();
  }, [performStartNewChat]);
  useEffect(() => {
    startNewChatRef.current = startNewChat;
  }, [startNewChat]);

  const togglePinConversation = useCallback(
    (e: React.MouseEvent, id: string, currentPinned?: boolean) =>
      performTogglePinConversation(e, id, currentPinned),
    [performTogglePinConversation],
  );

  const deleteConversation = useCallback(
    (e: React.MouseEvent, id: string) => performDeleteConversation(e, id, startNewChat),
    [performDeleteConversation, startNewChat],
  );

  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const openFromHistory = useCallback((id: string) => {
    void loadConversation(id, { force: true });
  }, [loadConversation]);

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
    [],
  );

  const initialSentRef = useRef(false);

  useAskNavigation({
    streamingRef,
    abortRef,
    activeConversationIdRef,
    lastRestoredIdRef,
    pendingScrollToBottomRef,
    getAskCache,
    loadConversation,
    scrollConversationToBottom,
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
        if (isUserInteractingRef.current || pendingPrependAnchorRef.current) return;
        if (!userScrolledAwayRef.current && (streamingRef.current || distBefore < 40)) {
          const maxTop = el.scrollHeight - el.clientHeight;
          if (maxTop > 0 && maxTop - el.scrollTop > 1) {
            el.scrollTop = el.scrollHeight;
          }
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
  }, []);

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
    activeConversationId,
    activeConversationIdRef,
    streamingRef,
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
    setStreaming,
    setHasMoreTurns,
    setTotalTurns,
    scrollConversationToBottom,
    loadConversations,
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

  useEffect(() => {
    if (deviceParam) setSelectedDevice(deviceParam);
  }, [deviceParam]);

  useEffect(() => {
    if (
      modeParam &&
      ["ai", "claude", "codex", "antigravity", "workbuddy", "cursor", "gemini", "opencode", "kiro", "copilot", "shell"].includes(
        modeParam,
      )
    ) {
      setExecutionMode(modeParam);
    }
  }, [modeParam]);

  // Throttled patchLast: mutate ref and notify decoupled streamingTurnStore without top-level AskPage re-renders
  const patchLast = useCallback(
    (fn: (turn: Turn) => Turn, immediate = false) => {
      const arr = turnsRef.current;
      const i = arr.length - 1;
      let activeTurn: Turn;
      if (i >= 0 && arr[i].role === "assistant") {
        arr[i] = fn(arr[i]);
        activeTurn = arr[i];
      } else {
        activeTurn = fn({ role: "assistant", content: "", toolCalls: [] });
        arr.push(activeTurn);
      }

      if (immediate) {
        cancelScheduledTurnFlush();
        streamingTurnStoreRef.current.set(activeTurn);
        return;
      }

      const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (isHidden) {
        if (rafIdRef.current) {
          window.cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = 0;
        }
        if (!hiddenFlushTimerRef.current) {
          turnsDirtyRef.current = true;
          hiddenFlushTimerRef.current = setTimeout(() => {
            hiddenFlushTimerRef.current = null;
            turnsDirtyRef.current = false;
            const currentLast = turnsRef.current[turnsRef.current.length - 1];
            if (currentLast?.role === "assistant") {
              streamingTurnStoreRef.current.set(currentLast);
            }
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
          const currentLast = turnsRef.current[turnsRef.current.length - 1];
          if (currentLast?.role === "assistant") {
            streamingTurnStoreRef.current.set(currentLast);
          }
        });
      }
    },
    [cancelScheduledTurnFlush],
  );

  // Flush deferred hidden-tab streaming updates immediately on visibility change
  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibilityFlush = () => {
      if (document.visibilityState === "visible" && (hiddenFlushTimerRef.current || turnsDirtyRef.current)) {
        cancelScheduledTurnFlush();
        if (streamingRef.current) {
          const currentLast = turnsRef.current[turnsRef.current.length - 1];
          if (currentLast?.role === "assistant") {
            streamingTurnStoreRef.current.set(currentLast);
          }
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityFlush);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityFlush);
      cancelScheduledTurnFlush();
    };
  }, [cancelScheduledTurnFlush]);

  const conversationsRef = useRef<AskConversationSummary[]>(conversations);
  conversationsRef.current = conversations;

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
        const convModel = targetConv?.config?.model;
        const eng = patch.engine
          ? resolveLiveActivityEngine(patch.engine, convModel)
          : patch.executionMode
            ? resolveLiveActivityEngine(patch.executionMode, convModel)
            : convMode
              ? resolveLiveActivityEngine(convMode, convModel)
              : resolveLiveActivityEngine(executionModeRef.current, convModel);
        const qTitle = (lastSentQuestionRef.current || targetConv?.title || "后台任务")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 45);
        const currentDevId = selectedDeviceRef.current;
        w.ReactNativeWebView.postMessage(
          JSON.stringify({
            type: "live_activity",
            action,
            conversationId: cid,
            title: qTitle || "后台任务",
            engine: eng,
            deviceName: currentDevId && currentDevId !== "ask_only" ? "远程设备" : "云端",
            status: patch.status,
            currentStep: sanitizeLiveActivityStep(patch.currentStep, patch.status, action),
            stepCount: patch.stepCount || 1,
            toolName: patch.toolName || null,
            startedAtEpoch: patch.startedAtEpoch || Math.floor(Date.now() / 1000),
          }),
        );
      } catch {}
    },
    [],
  );
  postNativeLiveActivityRef.current = postNativeLiveActivity;

  const handleStreamTerminalEvent = useCallback((evt: RunStreamEvent) => {
    if (evt.type === "cancelled") {
      setBackgroundTasks([]);
    }
  }, []);

  const { startAskStream, attachRun } = useAskStreamRunner({
    locale,
    errorFallbackText: t.ask.error,
    attachSyncStepLabel: "正在同步任务进度...",
    selectedDevice,
    executionMode,
    selectedModel,
    selectedEffort,
    cwd,
    selectedProjectId,
    selectedSessionId,
    worktreeMode,
    codeDevice,
    turnsRef,
    streamingTurnStoreRef,
    streamingRef,
    abortRef,
    kickStreamRef,
    lastStreamActivityRef,
    activeRunCursorRef,
    activeConversationIdRef,
    openedConvIdRef,
    hiddenUrlRef,
    lastSentQuestionRef,
    selectedProjectTitleRef,
    isUnmountedRef,
    userCancelledRef,
    pendingScrollToBottomRef,
    getAskCache,
    replaceAskUrl: replaceAskUrlWithRef,
    patchLast,
    cancelScheduledTurnFlush,
    setStaticTurns,
    setStreaming,
    setIsReconnecting,
    setActiveConversationId,
    setAiContext,
    setSelectedDevice,
    setSelectedSessionId,
    setCompactMode,
    setBackgroundTasks,
    setSessionCostTick,
    normalizeDeviceId,
    persistCurrentConfig,
    updateFollowUps,
    postNativeLiveActivity,
    scrollConversationToBottom,
    loadConversations,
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
      postNativeLiveActivity("end", {
        conversationId: convId,
        status: "cancelled",
        currentStep: "已停止",
      });
      api.cancelAskRun(convId).catch(() => {});
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("memento_ask_done", { detail: { conversation_id: convId } }));
      }
    }
  }, [postNativeLiveActivity]);

  const sendWithText = useCallback(
    async (
      textToSend: string,
      options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] },
    ) => {
      const rawQuestion = textToSend.trim();
      const sendImages = options?.images || [];
      const sendAttachments = options?.attachments || [];
      if ((!rawQuestion && sendImages.length === 0 && sendAttachments.length === 0) || streamingRef.current) return;
      const question = resolveQuestionForAttachments(rawQuestion, sendImages, sendAttachments, locale);
      lastSentQuestionRef.current = question;
      userCancelledRef.current = false;
      isNewChatModeRef.current = false;

      const effectiveSessionId = options?.overrideSessionId !== undefined ? options.overrideSessionId : selectedSessionId;
      const history = buildAskHistoryPayload(turns);

      setInput("");
      if (askCache) askCache.input = "";
      if (typeof window !== "undefined" && window.innerWidth < 768) setIsConfigCollapsed(true);

      const nowIso = new Date().toISOString();
      const userTurn: Turn = {
        role: "user",
        content: question,
        images: sendImages.length > 0 ? sendImages : undefined,
        attachments: sendAttachments.length > 0 ? sendAttachments : undefined,
        created_at: nowIso,
      };
      const activeTurn: Turn = {
        role: "assistant",
        content: "",
        toolCalls: [],
        started_at: nowIso,
        model: selectedModel || undefined,
        execution_mode: executionMode,
      };
      const staticList: Turn[] = [...turns.filter((x) => !x.error), userTurn];
      const initialTurns: Turn[] = [...staticList, activeTurn];
      turnsRef.current = initialTurns;
      streamingTurnStoreRef.current.set(activeTurn);
      setStaticTurns(staticList);
      if (activeConversationId) {
        conversationTurnsCache.set(activeConversationId, {
          turns: initialTurns,
          config: {
            executionMode,
            model: selectedModel,
            effort: selectedEffort,
            cwd,
            selectedDevice,
            selectedProjectId,
            selectedProjectTitle: selectedProjectTitleRef.current,
            selectedSessionId: effectiveSessionId,
            worktreeMode,
            codeDevice,
          },
        });
      }
      streamingRef.current = true;
      setStreaming(true);
      if (typeof window !== "undefined" && activeConversationId) {
        window.dispatchEvent(new CustomEvent("memento_ask_start", { detail: { conversation_id: activeConversationId } }));
      }
      scrollConversationToBottom(false, true);

      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const cursor: RunCursor = { lastId: 0, convId: activeConversationId || null, executionMode };
      const startedAtMs = Date.now();
      activeRunCursorRef.current = activeConversationId
        ? { convId: activeConversationId, lastId: 0, startedAtSec: startedAtMs / 1000, question }
        : null;
      if (askCache) {
        askCache.streaming = true;
        askCache.activeRun = { convId: activeConversationId || "", question, startedAt: startedAtMs };
      }
      if (activeConversationId) {
        postNativeLiveActivity("start", {
          conversationId: activeConversationId,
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
          conversation_id: activeConversationId || undefined,
          history,
          device_id: selectedDevice,
          cwd: cwd.trim(),
          agent_mode: selectedDevice !== "ask_only",
          execution_mode: executionMode,
          model: selectedModel,
          effort: selectedEffort,
          permission_mode: permissionMode,
          session_id: effectiveSessionId,
          compact_mode: options?.forceCompact || undefined,
          project_id: selectedProjectId,
          worktree: worktreeMode && isCliAgentMode(executionMode) ? true : undefined,
          source_device_id: isCliAgentMode(executionMode) && isConcreteDevice(selectedDevice) ? codeDevice : undefined,
        },
        cursor,
        ctrl,
      );
    },
    [
      activeConversationId,
      cwd,
      executionMode,
      locale,
      postNativeLiveActivity,
      selectedDevice,
      selectedEffort,
      selectedModel,
      selectedProjectId,
      selectedSessionId,
      startAskStream,
      turns,
      worktreeMode,
      codeDevice,
      permissionMode,
      scrollConversationToBottom,
      setInput,
      setIsConfigCollapsed,
    ],
  );
  const sendWithTextRef = useRef(sendWithText);
  sendWithTextRef.current = sendWithText;

  const sendFollowUp = useCallback(
    (text: string, images: string[], attachments: ChatAttachment[] = []) => {
      const at = Date.now();
      const id = `fu-${at}-${Math.random().toString(36).slice(2, 8)}`;
      const convId = activeConversationIdRef.current;
      followUpConvRef.current = convId;
      const hasMedia = images.length > 0 || attachments.length > 0;
      const taskId = !hasMedia ? steerableTaskId(turnsRef.current) : null;
      if (!taskId) {
        updateFollowUps((items) => [...items, { id, text, at, images, attachments, status: "queued" }]);
        if (convId && text.trim() && !hasMedia) {
          api
            .queueAskFollowUp(convId, text)
            .then((r) => r?.queued && updateFollowUps((items) => items.map((f) => (f.id === id ? { ...f, held: true } : f))))
            .catch(() => {});
        }
        return;
      }
      updateFollowUps((items) => [...items, { id, text, at, status: "sending" }]);
      const settle = (ok: boolean, held = false) =>
        updateFollowUps((items) =>
          items.map((f) => (f.id === id && f.status === "sending" ? { ...f, status: ok ? "sent" : "queued", held } : f)),
        );
      authFetch(`${getApiBase()}/api/tasks/${taskId}/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: text }),
      })
        .then((res) => res.json().catch(() => ({})))
        .then((data: { ok?: boolean; queued?: boolean }) => settle(Boolean(data?.ok), Boolean(data?.queued)))
        .catch(() => settle(false));
    },
    [updateFollowUps],
  );

  const {
    gitDiffOpen,
    setGitDiffOpen,
    gitDiffInit,
    setGitDiffInit,
    handoffOpen,
    setHandoffOpen,
    gitTarget,
    handoffOrigin,
    handleOpenGitDiffTopBar,
    handleOpenHandoffTopBar,
    handleSendGitReviewComments,
    handleInThreadProviderSwitch,
    handleHandoffCreated,
    handleSendFromComposer,
    handleRetryLastTurn,
    handleSmartCompactAndRetry,
  } = useAskWorkbenchControllers({
    codeDevice,
    selectedDevice,
    cwd,
    activeConversation,
    devices,
    streaming,
    streamingRef,
    activeConversationIdRef,
    turnsRef,
    selectedSessionIdRef,
    followUpsRef,
    flushingFollowUpsRef,
    followUpConvRef,
    userCancelledRef,
    attachedImagesRef,
    attachedFilesRef,
    setAttachedImages,
    setAttachedFiles,
    composerRef,
    sendWithTextRef,
    sendFollowUp,
    updateFollowUps,
    setTurns,
    setInput,
    setExecutionMode,
    setSelectedDevice,
    setSelectedModel,
    setSelectedEffort,
    setSelectedSessionId,
    setCompactMode,
    persistCurrentConfig,
    loadConversations,
    loadConversation,
    getAskCache,
    isZh,
  });

  const {
    isRefreshingCaps,
    reloadCapabilities,
    reloadCapabilitiesRef,
    handleSelectProject,
    performDeviceChange,
    performCodeDeviceChange,
    performSelectMode,
    pinDeviceForCwd,
    performSelectSession,
    currentDev,
    selectedDeviceAcpAgents,
    isCurrentDevOnline,
  } = useAskWorkspaceCascade({
    devices,
    setDevices,
    devicesRef,
    devicesLoadedRef,
    selectedDevice,
    setSelectedDevice,
    selectedDeviceRef,
    codeDeviceRef,
    setCodeDevice,
    executionMode,
    setExecutionMode,
    executionModeRef,
    selectedModel,
    setSelectedModel,
    isCustomModel,
    setIsCustomModel,
    setCapabilities,
    projects,
    setProjects,
    projectsRef,
    selectedProjectIdRef,
    setSelectedProjectId,
    selectedProjectTitleRef,
    setSelectedProjectTitle,
    sessions,
    setSessions,
    selectedSessionId,
    setSelectedSessionId,
    setLoadingSessions,
    setCompactMode,
    sessionCostTick,
    setSessionCosts,
    sessionPreview,
    setSessionPreview,
    emptyConvId,
    setEmptyConvId,
    cwdRef,
    setCwd,
    setShowCwd,
    conversations,
    activeConversationId,
    activeConversationIdRef,
    turns,
    setTurns,
    turnsRef,
    setHasMoreTurns,
    setTotalTurns,
    streaming,
    streamingRef,
    isRestoringRef,
    configLockedRef,
    cascadeGenRef,
    sessionsReqRef,
    capsReqRef,
    autoPinnedRef,
    pendingScrollToBottomRef,
    loadProjectsRef,
    attachRunRef,
    refreshQuotasNowRef,
    onConversationFileSyncedRef,
    folderDev,
    normalizeDeviceId,
    persistCurrentConfig,
    takeOverCascade,
    detachStream,
    startNewChat,
    loadConversation,
    loadConversations,
    upsertConversationSummary,
    scrollConversationToBottom,
    isZh,
  });

  // Real-time refresh when the local daemon finishes capability probe or tool/project discovery
  useEffect(() => {
    const offCaps = onLiveEvent("device_capabilities", () => {
      void reloadCapabilitiesRef.current?.(false);
    });
    const offDisc = onLiveEvent("device_discovery", () => {
      invalidateApiCache("/api/projects");
      if (isRestoringRef.current) return;
      const modeNow = executionModeRef.current;
      if (modeNow === "ai") {
        void api
          .listProjects()
          .then((list) => {
            if (Array.isArray(list) && list.length > 0) setProjects(list);
          })
          .catch(() => {});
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
  }, [folderDev, reloadCapabilitiesRef]);

  const loadProjectsForMode = useCallback(
    async (mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => {
      const toolId = AGENT_TOOL_ID[mode];
      const ticket = ++projectsReqRef.current;
      const clearProject = () => {
        ++sessionsReqRef.current;
        setSelectedProjectId("");
        selectedProjectIdRef.current = "";
        setSessions([]);
        setSelectedSessionId("");
      };
      if (!toolId) {
        if (!isRestoringRef.current) {
          setProjects([]);
          clearProject();
        }
        return;
      }
      const devToUse = targetDev !== undefined ? targetDev : selectedDeviceRef.current;
      const listDev = folderDev(devToUse);
      setProjects(getCachedProjects(toolId, listDev));
      try {
        let list = (await api.listProjects(toolId, listDev)) || [];
        if (ticket !== projectsReqRef.current) return;
        if (list.length === 0) {
          const fallbackAll = (await api.listProjects(undefined, listDev)) || [];
          if (ticket !== projectsReqRef.current) return;
          list = fallbackAll.filter((p) => p.tool_id !== "obsidian");
        }
        const curProjId = selectedProjectIdRef.current;
        if (isRestoringRef.current && curProjId && !list.some((p) => p.id === curProjId)) {
          try {
            const single = await api.getProject(curProjId);
            if (ticket !== projectsReqRef.current) return;
            if (single && single.id) {
              list = [...list, single];
              if (single.title && !isUuidOrHash(single.title)) {
                setSelectedProjectTitle(single.title);
                selectedProjectTitleRef.current = single.title;
              }
            }
          } catch {}
        }
        setProjects(list);
        saveCachedProjects(toolId, listDev, list);
        if (isRestoringRef.current || configLockedRef.current) return;

        const pref = preferredTitle || projectsRef.current.find((p) => p.id === curProjId)?.title;
        let target = pref
          ? list.find(
              (p) =>
                p.title?.toLowerCase() === pref.toLowerCase() ||
                p.slug?.toLowerCase().endsWith(`/${pref.toLowerCase()}`),
            )
          : undefined;
        if (!target && curProjId) target = list.find((p) => p.id === curProjId);
        if (
          !target &&
          shouldAutoSelectDefaultProject({
            configLocked: configLockedRef.current,
            isRestoring: isRestoringRef.current,
            currentProjectId: curProjId,
            currentCwd: cwdRef.current,
            concreteDevice: isConcreteDevice(devToUse),
          })
        ) {
          target = list[0];
        }
        if (target && target.id !== curProjId) {
          void handleSelectProject(target.id, list, devToUse);
        } else if (target) {
          const folder = projectPathOn(target, listDev);
          if (folder && !pathWithin(cwdRef.current, folder)) {
            setCwd(folder);
            setShowCwd(true);
          }
        } else if (curProjId) {
          clearProject();
          setCwd("");
          setShowCwd(false);
          persistCurrentConfig({ project_id: "", session_id: "", cwd: "" });
        }
      } catch (e) {
        if (ticket !== projectsReqRef.current) return;
        console.error("Failed to load projects:", e);
        if (!isRestoringRef.current) {
          setProjects([]);
          clearProject();
        }
      }
    },
    [folderDev, handleSelectProject, persistCurrentConfig],
  );
  loadProjectsRef.current = loadProjectsForMode;

  const handleDeviceChange = (newDev: string) => {
    if (configLockedRef.current) return;
    performDeviceChange(newDev);
  };

  const handleCodeDeviceChange = (next: string) => {
    if (configLockedRef.current) return;
    performCodeDeviceChange(next);
  };

  const handleSelectMode = (mode: ExecutionMode) => {
    if (configLockedRef.current) return;
    performSelectMode(mode);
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
        activeConversationIdRef.current = id;
        openedConvIdRef.current = id;
        lastRestoredIdRef.current = id;
        setActiveConversationId(id);
        replaceAskUrl(hiddenUrlRef, `/ask?id=${id}`);
        setLastAskConversationId(id);
      };
      await performSelectSession(sid, openSessionConversation);
    },
    [performSelectSession],
  );

  useEffect(() => {
    if (qParam && !initialSentRef.current && !streaming) {
      initialSentRef.current = true;
      void sendWithText(qParam);
    }
  }, [qParam, streaming, sendWithText]);

  // Global keyboard shortcuts & fill-input event listener
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleFillInput = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: unknown; autoSubmit?: unknown } | undefined>).detail;
      const text = detail?.text;
      const autoSubmit = Boolean(detail?.autoSubmit);
      if (typeof text === "string" && text.trim()) {
        setInput(text);
        if (autoSubmit) {
          setTimeout(() => {
            void sendWithText(text);
          }, 60);
        } else {
          composerRef.current?.focus();
        }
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
        canStop: streaming && Boolean(abortRef.current),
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
          setHistoryOpen((prev) => !prev);
          break;
        case "close-history":
          setHistoryOpen(false);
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
          setShortcutsOpen((v) => !v);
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
    historyOpen,
    quotaOpen,
    shareModalOpen,
    shortcutsOpen,
    gitDiffOpen,
    handoffOpen,
    sourcesOpen,
    streaming,
    sendWithText,
    startNewChat,
    handleExportMarkdown,
    stopRun,
    persistCurrentConfig,
    isZh,
    setInput,
    setGitDiffInit,
    setGitDiffOpen,
  ]);

  // Expose global task cancellation for Native App / Live Activity bridge
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__memento_stop_task = (convId?: string) => {
      const targetId = convId || activeConversationIdRef.current;
      if (targetId) {
        postNativeLiveActivity("end", {
          conversationId: targetId,
          status: "cancelled",
          currentStep: "已停止",
        });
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
  }, [postNativeLiveActivity]);

  // Desktop snapshots from the Electron global shortcut / tray land in the composer
  useDesktopSnapshots({ setAttachedImages, composerRef, isZh });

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
    currentDev,
    isZh,
    labels: t.ask,
  });
  const staticWaitingQuestion = useMemo(() => findWaitingQuestionInTurns(turns), [turns]);
  const sessionPicked = !activeConversationId || activeConversation?.config?.origin_session_id === selectedSessionId;

  const refreshHistoryConversations = useCallback(() => {
    void loadConversations("all", { force: true });
  }, [loadConversations]);
  const handleOpenHistoryTopBar = useCallback(() => setHistoryOpen(true), []);
  const handleOpenQuotaTopBar = useCallback(() => setQuotaOpen(true), []);
  const handleOpenFilePicker = useCallback(() => fileInputRef.current?.click(), [fileInputRef]);
  const handleFocusMobileCollapse = useCallback(() => setIsConfigCollapsed(true), [setIsConfigCollapsed]);

  const toolbeltDeviceState = useMemo(
    () => ({
      devices,
      selectedDevice,
      codeDevice,
      localDesktopDeviceId,
      isCurrentDevOnline,
      cwd,
      cwdRef,
      showCwd,
      worktreeMode,
      folderDev,
    }),
    [devices, selectedDevice, codeDevice, localDesktopDeviceId, isCurrentDevOnline, cwd, showCwd, worktreeMode, folderDev],
  );
  const toolbeltProjectState = useMemo(
    () => ({ projects, selectedProjectId, selectedProjectIdRef, selectedProjectTitle }),
    [projects, selectedProjectId, selectedProjectTitle],
  );
  const toolbeltSessionState = useMemo(
    () => ({ sessions, selectedSessionId, loadingSessions, sessionsReqRef, conversations, activeConversation }),
    [sessions, selectedSessionId, loadingSessions, conversations, activeConversation],
  );
  const toolbeltModelState = useMemo(
    () => ({
      executionMode,
      capabilities,
      quotasData,
      selectedModel,
      selectedEffort,
      isCustomModel,
      isRefreshingCaps,
      permissionMode,
    }),
    [executionMode, capabilities, quotasData, selectedModel, selectedEffort, isCustomModel, isRefreshingCaps, permissionMode],
  );
  const toolbeltActions = useMemo(
    () => ({
      handleDeviceChange: stableHandleDeviceChange,
      handleCodeDeviceChange: stableHandleCodeDeviceChange,
      handleSelectProject,
      handleSelectSession,
      reloadCapabilities,
      persistCurrentConfig,
      takeOverCascade,
      setCwd,
      setShowCwd,
      pinDeviceForCwd,
      setWorktreeMode,
      setSelectedProjectId,
      setSelectedSessionId,
      setSessions,
      setSelectedModel,
      setSelectedEffort,
      setIsCustomModel,
      setPermissionMode,
    }),
    [
      stableHandleDeviceChange,
      stableHandleCodeDeviceChange,
      handleSelectProject,
      handleSelectSession,
      reloadCapabilities,
      persistCurrentConfig,
      takeOverCascade,
      pinDeviceForCwd,
    ],
  );

  const availableModes: AskModeOption[] = [
    { id: "ai" as const, label: t.ask.modeAi || "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" },
    { id: "claude" as const, label: t.ask.modeClaude || "Claude Code", brandId: "claude_code", color: "#D97757" },
    { id: "codex" as const, label: t.ask.modeCodex || "Codex", brandId: "codex", color: "#10A37F" },
    { id: "antigravity" as const, label: t.ask.modeAntigravity || "Antigravity", brandId: "antigravity", color: "#3186FF" },
    { id: "workbuddy" as const, label: "WorkBuddy", brandId: "workbuddy", color: "#0EC7A8" },
    ...acpModesFor(selectedDeviceAcpAgents, executionMode).map((m) => ({
      id: m.id,
      label: m.label,
      icon: "sparkles" as const,
      brandId: undefined,
      color: m.color,
    })),
    { id: "shell" as const, label: t.ask.modeShell || "Shell 终端", icon: "terminal" as const, color: "#38BDF8" },
  ].filter((m) => !configLocked || m.id === executionMode);

  const {
    deviceId: effectiveGitDevice,
    deviceName: effectiveGitDeviceName,
    cwd: effectiveGitCwd,
    canReview: canReviewGit,
  } = gitTarget;

  return (
    <div className="w-full flex h-full rounded-none border-0 bg-[var(--aurora-bg)] overflow-hidden relative">
      <OfflineCapsule offline={isOffline} recovered={offlineRecovered} />

      <div className="ask-center-pane flex-1 flex flex-col h-full min-w-0 overflow-hidden relative bg-transparent">
        <AskTopBar
          conversationCount={conversations.length}
          turnCount={turns.length}
          activeConversationId={activeConversationId}
          title={displayConvTitle}
          agent={activeConvAgent}
          agentColor={activeConvAgentColor}
          executionMode={executionMode}
          selectedDevice={selectedDevice}
          quotasData={quotasData}
          modelQuota={currentModelQuota}
          selecting={selectTurnsMode}
          canReviewGit={canReviewGit}
          onOpenHistory={handleOpenHistoryTopBar}
          onOpenQuota={handleOpenQuotaTopBar}
          onOpenGitDiff={handleOpenGitDiffTopBar}
          onOpenHandoff={handleOpenHandoffTopBar}
          onNewChat={startNewChat}
          onToggleSelectTurns={handleToggleSelectTurnsTopBar}
          onExportMarkdown={handleExportMarkdown}
          onShare={handleShareTopBar}
        />

        <AskMessageList
          chatScrollRef={chatScrollRef}
          bottomRef={bottomRef}
          userScrolledAwayRef={userScrolledAwayRef}
          isUserInteractingRef={isUserInteractingRef}
          pendingPrependAnchorRef={pendingPrependAnchorRef}
          streamingTurnStore={streamingTurnStore}
          getAskCache={getAskCache}
          turns={turns}
          staticTurns={staticTurns}
          previewTurns={previewTurns}
          totalTurns={totalTurns}
          hasMoreTurns={hasMoreTurns}
          loadingMoreTurns={loadingMoreTurns}
          visibleTailCount={visibleTailCount}
          setVisibleTailCount={setVisibleTailCount}
          activeConversationId={activeConversationId}
          streaming={streaming}
          isReconnecting={isReconnecting}
          selectTurnsMode={selectTurnsMode}
          selectedTurnIndices={selectedTurnIndices}
          sentFollowUpTexts={sentFollowUpTexts}
          handoffOrigin={handoffOrigin}
          initialConvId={askCache?.activeConversationId || initSnap?.id || null}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
          onWheel={handleWheel}
          onOpenFromHistory={openFromHistory}
          onPickEmptyPrompt={executionMode === "shell" ? undefined : (q) => {
            composerRef.current?.resetHistory();
            setInput(draft => insertShortcut(draft, q));
            composerRef.current?.focus();
          }}
          onLoadAllHistoryTurns={loadEarlierHistoryTurns}
          onToggleSelectTurn={toggleSelectTurn}
          onSourcesClick={handleSourcesClick}
          onSmartCompactAndRetry={handleSmartCompactAndRetry}
          onRetryLastTurn={handleRetryLastTurn}
          onShareAssistantTurn={handleShareAssistantTurn}
          isZh={isZh}
          t={t}
        />

        {selectTurnsMode && (
          <div className="shrink-0 bg-[var(--aurora-bg)] ask-gutter-x pt-1">
            <MultiSelectShareBar
              isZh={isZh}
              selectedCount={selectedTurnIndices.length}
              totalCount={turns.length}
              onToggleSelectAll={toggleSelectAllTurns}
              onShareSelected={handleShareSelectedTurns}
              onCancel={cancelSelectTurns}
            />
          </div>
        )}

        <footer
          data-ask-footer="true"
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
              isDraggingOver={isDraggingOver}
              setIsDraggingOver={setIsDraggingOver}
              onDropFiles={(files) => void addFiles(files)}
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
                    currentDev={currentDev}
                    isCurrentDevOnline={isCurrentDevOnline}
                    selectedProjectId={selectedProjectId}
                    selectedProjectTitle={selectedProjectTitle}
                    projects={projects}
                    cwd={cwd}
                    selectedModel={selectedModel}
                    selectedEffort={selectedEffort}
                    permissionMode={permissionMode}
                    selectedSessionId={selectedSessionId}
                    sessions={sessions}
                    sessionPicked={sessionPicked}
                    displayConvTitle={displayConvTitle}
                    activeConversationId={activeConversationId}
                    getModeQuotaSummary={getModeQuotaSummary}
                    toggleConfigCollapsed={toggleConfigCollapsed}
                    setQuotaOpen={setQuotaOpen}
                  />
                ) : (
                  <div style={{ width: "100%", maxWidth: "100%", minWidth: 0, overflowX: "hidden", boxSizing: "border-box" }}>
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
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          marginBottom: 8,
                          padding: "5px 10px",
                          borderRadius: 10,
                          background: "var(--aurora-chip)",
                          border: "1px solid var(--aurora-border)",
                          fontSize: 11.5,
                          color: "var(--aurora-fg2)",
                          minWidth: 0,
                          boxSizing: "border-box",
                        }}
                      >
                        <Icon name="lock" size={12} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                        <span style={{ flex: 1, minWidth: 0, lineHeight: 1.45 }}>{t.ask.configLocked}</span>
                        <button
                          type="button"
                          onClick={startNewChat}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            padding: "3px 9px",
                            borderRadius: 8,
                            border: "1px solid var(--aurora-accent)",
                            background: "var(--aurora-accent-soft)",
                            color: "var(--aurora-accent)",
                            fontSize: 11.5,
                            fontWeight: 600,
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          <Icon name="plus" size={11} />
                          {t.ask.newChat}
                        </button>
                        {activeConversationId && turns.length > 0 && (
                          <button
                            type="button"
                            onClick={handleOpenHandoffTopBar}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              padding: "3px 9px",
                              borderRadius: 8,
                              border: "1px solid var(--aurora-border)",
                              background: "var(--aurora-surface-solid)",
                              color: "var(--aurora-fg1)",
                              fontSize: 11.5,
                              fontWeight: 600,
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                              flexShrink: 0,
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
                        sessions={sessions}
                        activeConversation={activeConversation}
                        conversations={conversations}
                        displayConvTitle={displayConvTitle}
                        turns={turns}
                        totalTurns={totalTurns}
                        knownCost={sessionCosts[selectedSessionId]}
                        compactMode={compactMode}
                        showContext={showSessionContext}
                        onToggleContext={() => setShowSessionContext(!showSessionContext)}
                        onExit={configLocked ? undefined : () => handleSelectSession("")}
                        executionMode={executionMode}
                        inOpenConversation={Boolean(activeConversationId)}
                        picked={sessionPicked}
                      />
                    )}
                  </div>
                )}
              </div>

              <AskVoiceRecordingBanner isRecordingVoice={isRecordingVoice} isZh={isZh} onStop={toggleVoiceInput} />
              <SpeechHintPill speechHint={speechHint} onDismiss={clearSpeechHint} />
              <BackgroundTasksBanner streaming={streaming} backgroundTasks={backgroundTasks} isZh={isZh} />

              {waitingFollowUps.length > 0 && (
                <QueuedFollowUpsTray
                  items={waitingFollowUps}
                  isZh={isZh}
                  onRemove={(f) => {
                    updateFollowUps((items) => items.filter((x) => x.id !== f.id));
                    const convId = followUpConvRef.current;
                    if (f.held && convId) void api.withdrawAskFollowUp(convId, f.text).catch(() => {});
                  }}
                />
              )}

              <AttachedImagesPreview
                attachedImages={attachedImages}
                attachedFiles={attachedFiles}
                isZh={isZh}
                onRemove={removeAttachedImage}
                onRemoveFile={removeAttachedFile}
                onRetryFile={retryAttachedFile}
              />

              <ActiveWaitingQuestionBanner
                store={streamingTurnStore}
                staticWaitingQuestion={staticWaitingQuestion}
                isZh={isZh}
                bottomRef={bottomRef}
              />

              {executionMode === "ai" && (
                <AiContextBar
                  stats={aiContext}
                  turnCount={turns.length}
                  canCompactNow={Boolean(activeConversationId && turns.length >= 4)}
                  isCompacting={isCompactingAi}
                  streaming={streaming}
                  lastSavedText={aiCompactSavedText}
                  isZh={isZh}
                  onCompactNow={handleCompactAiNow}
                  onResetCheckpoint={activeConversationId ? handleResetAiCheckpoint : undefined}
                />
              )}

              <input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={handleFileChange} />

              <AskComposer
                ref={composerRef}
                initialValue={inputCacheRef.current}
                onCacheSync={syncInputCache}
                onSendText={handleSendFromComposer}
                onStop={stopRun}
                onPaste={handlePaste}
                onOpenFilePicker={handleOpenFilePicker}
                onToggleVoice={toggleVoiceInput}
                onFocusMobileCollapse={handleFocusMobileCollapse}
                onWarmupAsk={handleWarmupAsk}
                onDeviceSwitch={stableHandleDeviceChange}
                turnsRef={turnsRef}
                bottomRef={bottomRef}
                devices={devices}
                selectedDevice={selectedDevice}
                configLocked={configLocked}
                executionMode={executionMode}
                streaming={streaming}
                isReconnecting={isReconnecting}
                isRecordingVoice={isRecordingVoice}
                attachedImageCount={attachedImages.length}
                attachedFileCount={attachedFiles.length}
                isUploadingAttachments={isUploadingAttachments}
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
          onClose={() => setQuotaOpen(false)}
          deviceId={selectedDevice}
          initialData={quotasData}
          onDataChange={setQuotasData}
          activeTool={conversationActiveTool}
          recentTools={conversationRecentTools}
          activeModelId={currentModelQuota?.perModel ? currentModelQuota.modelId : quotaModelId}
        />
      )}

      <AskOverlays
        shareModalOpen={shareModalOpen}
        shareTargetId={shareTargetId}
        shareTitle={shareTitle}
        shareContent={shareContent}
        shareInitialTab={shareInitialTab}
        onCloseShareModal={closeShareModal}
        shortcutsOpen={shortcutsOpen}
        onCloseShortcuts={() => setShortcutsOpen(false)}
        gitDiffOpen={gitDiffOpen}
        onCloseGitDiff={() => setGitDiffOpen(false)}
        effectiveGitDevice={effectiveGitDevice}
        effectiveGitDeviceName={effectiveGitDeviceName}
        effectiveGitCwd={effectiveGitCwd}
        gitDiffInit={gitDiffInit}
        onSendGitReviewComments={handleSendGitReviewComments}
        handoffOpen={handoffOpen}
        onCloseHandoff={() => setHandoffOpen(false)}
        displayConvTitle={displayConvTitle}
        executionMode={executionMode}
        onHandoffCreated={handleHandoffCreated}
        onInThreadSwitch={handleInThreadProviderSwitch}
        historyOpen={historyOpen}
        onCloseHistory={closeHistory}
        conversations={conversations}
        activeConversationId={activeConversationId}
        selectedDevice={selectedDevice}
        devices={devices}
        projects={projects}
        turns={turns}
        runningConversationIds={runningConversationIds}
        onOpenFromHistory={openFromHistory}
        onStartNewChat={startNewChat}
        onDeleteConversation={deleteConversation}
        onRenameConversation={renameConversation}
        onTogglePinConversation={togglePinConversation}
        onOpenSingleShare={openSingleShare}
        onOpenBatchShare={shareFromHistory}
        onPrefetchTurns={prefetchConversationTurns}
        onFilterDeviceChange={handleHistoryFilterDeviceChange}
        onRefreshConversations={refreshHistoryConversations}
        setTurns={setTurns}
        setSelectedSessionId={setSelectedSessionId}
        setWorktreeMode={setWorktreeMode}
        loadConversation={loadConversation}
        loadConversations={loadConversations}
        sourcesOpen={sourcesOpen}
        selectedSources={selectedSources}
        onCloseSources={() => setSourcesOpen(false)}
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
