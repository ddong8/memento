"use client";

import { ShortcutsDialog } from "@/components/ask/ShortcutsDialog";
import { acpModesFor, isCliAgentMode } from "@/lib/ask/agent-modes";
import { clearRunningTurnSnapshot, saveRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import { PERMISSION_MODE_OPTIONS, defaultPermissionMode, normalizePermissionMode, permissionModeLabel, rememberPermissionMode, supportsPermissionModes, type PermissionMode } from "@/lib/ask/permission-mode";
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { getApiBase, authFetch, api, forgetRunStatus, DeviceSummary, AskConversationSummary, ProjectSummary, seedApiEtagCache, invalidateApiCache, type AskConversationDetail } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Skeleton } from "@/components/aurora/primitives";
import { alertDialog, confirmDialog } from "@/components/ui/ConfirmDialog";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { showInAppToast } from "@/lib/native-notify";
import { MediaInspectorProvider, useMediaInspector, useMediaInspectorActions } from "@/components/viewers/MediaInspectorContext";

const MediaInspectorPanel = dynamic(
  () => import("@/components/viewers/MediaInspectorPanel").then((m) => m.MediaInspectorPanel),
  { ssr: false }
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
  { ssr: false }
);
const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false }
);
const GitDiffDrawer = dynamic(
  () => import("@/components/ask/GitDiffDrawer").then((m) => m.GitDiffDrawer),
  { ssr: false }
);
const HandoffModal = dynamic(
  () => import("@/components/ask/HandoffModal").then((m) => m.HandoffModal),
  { ssr: false }
);
const HistoryDrawer = dynamic(
  () => import("@/components/ask/HistoryDrawer").then((m) => m.HistoryDrawer),
  { ssr: false }
);


import type { AgentCapabilities, ConversationHandoffOrigin, ConversationHandoffResponse, SessionResumeCost } from "@/lib/api-client";
import { GIT_DIFF_OPEN_EVENT, gitReviewTarget, handoffModeLabel, type OpenGitDiffEventDetail } from "@/lib/ask/git-review";
import { AskTurnRow, ConnectedAskTurnRow, TurnSelectionStore } from "@/components/ask/AskTurnRow";
import { agentBrandColor, effectiveConversationMode, inferAgentFromTurns, resolveConversationAgent } from "@/lib/ask/conversation-agent";
import { SourcesDrawer } from "@/components/ask/SourcesDrawer";
import { SessionResumeBanner } from "@/components/ask/SessionResumeBanner";
import AiContextBar from "@/components/ask/AiContextBar";
import { OfflineCapsule } from "@/components/ask/StatusCapsules";
import { AskTopBar } from "@/components/ask/AskTopBar";
import { AskEmptyState } from "@/components/ask/AskEmptyState";
import { ActiveStreamingTurnBubble, ActiveStreamingTurnStore, findWaitingQuestionInTurns } from "@/components/ask/ActiveStreamingTurnBubble";
import { AskComposer, type AskComposerHandle } from "@/components/ask/AskComposer";
import {
  ActiveWaitingQuestionBanner,
  AttachedImagesPreview,
  BackgroundTasksBanner,
  QueuedFollowUpsTray,
  SpeechHintPill,
} from "@/components/ask/AskInputBanners";
import { MultiSelectShareBar } from "@/components/ask/MultiSelectShareBar";
import { useMobileKeyboardOffset } from "@/hooks/useMobileKeyboardOffset";
import { useNetworkStatus } from "@/hooks/useNetworkStatus";
import { useAskQuotas } from "@/hooks/ask/useAskQuotas";
import { modelQuotaOf } from "@/lib/ask/model-limits";
import { summarizeModeQuota } from "@/lib/ask/quota-status";
import { useAskNavigation } from "@/hooks/ask/useAskNavigation";
import { useAskRunWatchdog } from "@/hooks/ask/useAskRunWatchdog";
import { useAskConversationLoader } from "@/hooks/ask/useAskConversationLoader";
import { useAskScrollGestures } from "@/hooks/ask/useAskScrollGestures";
import { useAskStreamRunner } from "@/hooks/ask/useAskStreamRunner";
import { useAskTurnSelection } from "@/hooks/ask/useAskTurnSelection";
import { useAskVoiceInput } from "@/hooks/ask/useAskVoiceInput";
import { useAskAttachments, useDesktopSnapshots } from "@/hooks/ask/useAskAttachments";
import {
  fetchLatestSessionMessages,
  isJunkSessionTitle,
  sessionMessagesToTurns,
  type AgentSessionItem,
} from "@/lib/ask/sessions";
import { CachedAskState, LocalConvSnapshot, conversationTurnsCache, getCachedConversations, getCachedProjects, getCachedSessions, getImmediateCapabilities, getLocalCachedQuotas, getLocalConvSnapshot, isUuidOrHash, prefetchConversationTurns, registerAskMemoryCacheResetter, saveCachedConversations, saveCachedProjects, saveCachedSessions, saveCapabilitiesCache, saveToRecentConvTurnsCache, clearLocalConvSnapshot, forgetConversation } from "@/lib/ask/cache";
import { createConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import { createDeviceWarmupGuard, startDevicePolling, subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { AskEnvironmentToolbelt } from "@/components/ask/AskEnvironmentToolbelt";
import { AskConfigSummaryBar } from "@/components/ask/AskConfigSummaryBar";
import { conversationConfigLocked } from "@/lib/ask/config-lock";
import { inferConfigFromTurns } from "@/lib/ask/infer-turn-config";
import { hasBlockingAskOverlay, resolveAskShortcut } from "@/lib/ask/shortcuts";
import type { RunStreamEvent } from "@/lib/ask/run-events";
import { cleanProjectPath, homeDeviceOf, isConcreteDevice, isDeviceOnline, pathWithin, projectPathOn } from "@/lib/ask/devices";
import { shouldAutoSelectDefaultProject } from "@/lib/ask/directory-picker";
import { AGENT_TOOL_ID, type Cascade, cascadeOf, usableDevice } from "@/lib/ask/cascade";
import {
  buildAskHistoryPayload,
  computeAskPlaceholders,
  normalizeDeviceIdFromList,
  resolveQuestionForAttachments,
} from "@/lib/ask/page-helpers";
import {
  type FollowUp,
  nextMessage,
  steerableTaskId,
} from "@/lib/ask/followups";
import { AiContextStats, type ChatAttachment, ExecutionMode, RunCursor, Source, Turn, normalizeEpochMs } from "@/lib/ask/turns";
import {
  resolveLiveActivityEngine,
  sanitizeLiveActivityStep,
  type LiveActivityAction,
} from "@/lib/ask/live-activity";









// The session picker shows the latest few messages as a preview and loads the full conversation on pick
const SESSION_PICKER_LIST = { messagesPerSession: 5, artifacts: false };
const NO_TURNS: Turn[] = [];
const NO_OP = () => {};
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

function AskPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const idParam = searchParams.get("id");
  const qParam = searchParams.get("q");
  const deviceParam = searchParams.get("device");
  const modeParam = searchParams.get("mode") as ExecutionMode | null;
  const initialSnapshotRef = useRef<LocalConvSnapshot | null>(null);
  if (initialSnapshotRef.current === null && !askCache) {
    if (typeof window !== "undefined") {
      const snap = getLocalConvSnapshot();
      if (snap && Boolean(idParam && idParam === snap.id)) {
        initialSnapshotRef.current = snap;
        if (snap.etag && snap.convDetail) {
          seedApiEtagCache(`/api/ask/conversations/${snap.id}?limit=40`, snap.etag, snap.convDetail);
          seedApiEtagCache(`/api/ask/conversations/${snap.id}`, snap.etag, snap.convDetail);
        }
      }
    }
  }
  const initSnap = initialSnapshotRef.current;
  const initialRestoredFromSnapshotRef = useRef<boolean>(Boolean(initSnap));

  const inspectorActions = useMediaInspectorActions();
  const syncTurnsMedia = inspectorActions?.syncTurnsMedia;
  const streamingTurnStoreRef = useRef<ActiveStreamingTurnStore>(new ActiveStreamingTurnStore());
  const [staticTurns, setStaticTurns] = useState<Turn[]>(() => askCache?.turns || initSnap?.turns || []);
  const turns = staticTurns;
  const setTurns = setStaticTurns;
  // Reverse progressive window: render the newest turns first so opening a 40+ turn conversation
  // never blocks the main thread with 25,000 DOM nodes; earlier turns mount smoothly as the user scrolls up.
  const initialTailWindow = () => (typeof window !== "undefined" && window.innerWidth < 768 ? 8 : 10);
  const [visibleTailCount, setVisibleTailCount] = useState<number>(10);
  const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const prevTurnsConvIdRef = useRef<string | null>(askCache?.activeConversationId || initSnap?.id || null);
  // A started conversation keeps its agent, device, project, session and folder (config-lock.ts)
  const configLocked = conversationConfigLocked(turns);
  const configLockedRef = useRef(configLocked);
  configLockedRef.current = configLocked;
  // A session's latest messages, shown while the conversation continuing it has none of its own yet. Kept
  // apart from turns: those go out as the next question's history and read as this conversation's own.
  const [sessionPreview, setSessionPreview] = useState<{ convId: string; sid: string; turns: Turn[] } | null>(null);
  // The conversation the server said has no turns of its own, on its latest load. The session preview
  // only goes on such a conversation: picking a session opens its conversation before its turns arrive,
  // and the preview (its messages already fetched by the pick, so served from cache) landed first and
  // stayed above the conversation's own turns (seen 2026-11-14: 12 preview turns over 20 real ones).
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
  // Messages sent while a reply runs: steered into the running agent, or queued for when the reply ends
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const followUpsRef = useRef<FollowUp[]>([]);
  /** Taking the queued follow-ups out once the reply ended (the server's included) is under way. */
  const flushingFollowUpsRef = useRef(false);
  const followUpConvRef = useRef<string | null>(null);
  const waitingFollowUps = useMemo(() => followUps.filter((f) => f.status !== "sent"), [followUps]);
  const sentFollowUpTexts = useMemo(() => followUps.filter((f) => f.status === "sent").map((f) => f.text), [followUps]);
  const updateFollowUps = useCallback((fn: (items: FollowUp[]) => FollowUp[]) => {
    followUpsRef.current = fn(followUpsRef.current);
    setFollowUps(followUpsRef.current);
  }, []);
  // Background tasks the running agent still waits on (its reply can be written already): the run ends when they do
  const [backgroundTasks, setBackgroundTasks] = useState<Array<{ id: string; description?: string }>>([]);
  useEffect(() => {
    if (!streaming) setBackgroundTasks([]);
  }, [streaming]);
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);

  // Defer full-history media regex scanning until after first paint so opening a long conversation stays instant
  useEffect(() => {
    if (streaming || !syncTurnsMedia) return;
    const run = () => syncTurnsMedia(turns);
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(run, { timeout: 220 });
      return () => {
        if (typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(id);
        }
      };
    }
    const timer = setTimeout(run, 80);
    return () => clearTimeout(timer);
  }, [turns, streaming, syncTurnsMedia]);
  const lastSentQuestionRef = useRef<string>(askCache?.activeRun?.question || "");
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>(
    () => askCache?.selectedDevice || initSnap?.selectedDevice || (typeof window !== "undefined" ? localStorage.getItem("memento_last_device") : null) || "auto"
  );
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    () => askCache?.executionMode || initSnap?.executionMode || (typeof window !== "undefined" ? (localStorage.getItem("memento_last_execution_mode") as ExecutionMode) : null) || "claude"
  );
  const [cwd, setCwd] = useState<string>(() => askCache?.cwd || initSnap?.cwd || "");
  const [showCwd, setShowCwd] = useState<boolean>(false);
  const chatScrollRef = useRef<HTMLDivElement>(null);



  // Agent Context: Model, Project & Session selection
  const [selectedModel, setSelectedModel] = useState<string>(() => askCache?.selectedModel ?? initSnap?.selectedModel ?? "");
  /** Run agent tasks in their own git worktree and branch. */
  const [worktreeMode, setWorktreeMode] = useState<boolean>(() => askCache?.worktreeMode ?? initSnap?.worktreeMode ?? false);
  /** Device the code is on when it isn't the one running the agent ("": the executor's own folder). */
  const [codeDevice, setCodeDevice] = useState<string>(() => askCache?.codeDevice ?? initSnap?.codeDevice ?? "");
  const [selectedEffort, setSelectedEffort] = useState<string>(() => askCache?.selectedEffort ?? initSnap?.selectedEffort ?? "");
  // When the agent must ask before commands / edits (Claude Code for now); new conversations start from the last choice
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => defaultPermissionMode());
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Git Diff Reviewer, Hidden Turn Checkpoints & Cross-Agent Handoff state
  const [gitDiffOpen, setGitDiffOpen] = useState(false);
  const [gitDiffInit, setGitDiffInit] = useState<OpenGitDiffEventDetail | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(
    () => askCache?.capabilities || getImmediateCapabilities(initSnap?.executionMode || "ai", initSnap?.selectedDevice)
  );
  const [isCustomModel, setIsCustomModel] = useState<boolean>(false);
  const [projects, setProjects] = useState<ProjectSummary[]>(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) return [];
    return askCache?.projects || [];
  });
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => askCache?.selectedProjectId || initSnap?.selectedProjectId || "");
  const [selectedProjectTitle, setSelectedProjectTitle] = useState<string>(
    () => askCache?.projectTitle || initSnap?.selectedProjectTitle || ""
  );
  const [sessions, setSessions] = useState<AgentSessionItem[]>(() => askCache?.sessions || []);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(
    () => (idParam ? (askCache?.selectedSessionId || initSnap?.selectedSessionId || "") : "")
  );
  const [compactMode, setCompactMode] = useState<boolean>(() => askCache?.compactMode || false);
  const [aiContext, setAiContext] = useState<AiContextStats | null>(null);
  const [isCompactingAi, setIsCompactingAi] = useState<boolean>(false);
  const [aiCompactSavedText, setAiCompactSavedText] = useState<string | null>(null);
  /** Real context size and resume-cost hints of Claude Code sessions, by session id */
  const [sessionCosts, setSessionCosts] = useState<Record<string, SessionResumeCost>>({});
  /** Bumped when a run ends: the session has grown, so its size is read again for the banner */
  const [sessionCostTick, setSessionCostTick] = useState(0);
  const [hasMoreTurns, setHasMoreTurns] = useState<boolean>(() => askCache?.hasMoreTurns ?? initSnap?.hasMoreTurns ?? false);
  const [totalTurns, setTotalTurns] = useState<number>(() => askCache?.totalTurns ?? initSnap?.totalTurns ?? (initSnap?.turns?.length || 0));
  const [loadingMoreTurns, setLoadingMoreTurns] = useState<boolean>(false);
  const [loadingSessions, setLoadingSessions] = useState<boolean>(false);
  // Phones start with the session's context preview folded: with it open, the expanded settings didn't fit
  // and had to be scrolled (11-16). One tap on 预览上下文 opens it.
  const [showSessionContext, setShowSessionContext] = useState<boolean>(() => !(typeof window !== "undefined" && window.innerWidth < 768));
  const [isConfigCollapsed, setIsConfigCollapsed] = useState<boolean>(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) return true;
    return false;
  });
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
  const warmedAskRef = useRef<boolean>(false);
  const lastScrollTopRef = useRef<number>(0);


  const projectsRef = useRef<ProjectSummary[]>([]);
  projectsRef.current = projects;
  const devicesRef = useRef<DeviceSummary[]>(devices);
  if (devices.length > 0 || devicesRef.current.length === 0) devicesRef.current = devices;
  // Settles when the device list has arrived (or failed): a restore waits for it to tell a registered
  // device from one that is gone
  const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(null);
  const selectedDeviceRef = useRef<string>(selectedDevice);
  selectedDeviceRef.current = selectedDevice;
  const codeDeviceRef = useRef<string>(codeDevice);
  codeDeviceRef.current = codeDevice;
  /** Whose folders a project resolves to when the agent runs on dev: the code device, if one is picked. */
  const folderDev = useCallback(
    (dev: string) => (codeDeviceRef.current && isConcreteDevice(dev) ? codeDeviceRef.current : dev),
    [],
  );
  const cwdRef = useRef<string>(cwd);
  cwdRef.current = cwd;
  const autoPinnedRef = useRef<string>("");
  const executionModeRef = useRef<ExecutionMode>(executionMode);
  executionModeRef.current = executionMode;
  // loadProjectsForMode, for handleSelectProject (declared before it) to reload the list for a pinned device
  const loadProjectsRef = useRef<((mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => Promise<void>) | null>(null);
  // Every list load takes a ticket; a reply to an older ticket (an earlier device, tool or project) is dropped
  const projectsReqRef = useRef(0);
  const sessionsReqRef = useRef(0);
  const capsReqRef = useRef(0);
  const selectedProjectIdRef = useRef<string>("");
  selectedProjectIdRef.current = selectedProjectId;
  const selectedProjectTitleRef = useRef<string>("");
  selectedProjectTitleRef.current = selectedProjectTitle;

  useEffect(() => {
    try {
      const saved = localStorage.getItem("memento_ask_config_collapsed");
      if (saved !== null) {
        setIsConfigCollapsed(saved === "true");
      } else if (typeof window !== "undefined" && window.innerWidth < 768) {
        setIsConfigCollapsed(true);
      }
    } catch {}
  }, []);

  const toggleConfigCollapsed = useCallback(() => {
    setIsConfigCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("memento_ask_config_collapsed", String(next));
      } catch {}
      return next;
    });
  }, []);

  // Conversation history state
  const [conversations, setConversations] = useState<AskConversationSummary[]>(() => askCache?.conversations || getCachedConversations());
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    () => askCache?.activeConversationId || (idParam ? (initSnap?.id || idParam) : null)
  );
  const activeConversationIdRef = useRef<string | null>(
    askCache?.activeConversationId || (idParam ? (initSnap?.id || idParam) : null)
  );
  const streamingRef = useRef<boolean>(Boolean(askCache?.streaming || askCache?.activeRun));
  const isRestoringRef = useRef<boolean>(false);
  // Who owns the device / project / session cascade. Opening a conversation and every change the user
  // makes take it over: a restore still waiting on the network then writes nothing, so an older
  // conversation's device, project or session can't land on top of what is showing now.
  const cascadeGenRef = useRef(0);
  // Whether this page's cascade is whole for the open conversation: restored here, or set by the user.
  // Kept in askCache, so a page mounted again only keeps what it finds when that restore had finished:
  // on the phone the page can mount twice, and the first copy's restore then filled lists nobody saw.
  const cascadeDoneRef = useRef<boolean>(Boolean(askCache?.cascadeDone));
  const beginRestore = useCallback(() => {
    isRestoringRef.current = true;
    cascadeDoneRef.current = false;
    return ++cascadeGenRef.current;
  }, []);
  // Effects that follow the restored state still see it as a restore for a moment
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
  // The conversation this page itself opened (loadConversation, or a new chat's run naming its own):
  // the URL change that follows is its echo, not a request to restore it again. Not carried over a
  // remount, so a remount still reattaches what was running.
  const openedConvIdRef = useRef<string | null>(null);
  const awayFromAskRef = useRef<boolean>(false);
  const leftAskAtRef = useRef<number>(0);
  const hiddenUrlRef = useRef<string | null>(null);
  const isUnmountedRef = useRef<boolean>(false);
  const userCancelledRef = useRef<boolean>(false);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("memento_active_chat_change", { detail: { id: activeConversationId } })
      );
    }
  }, [activeConversationId]);

  const [historyOpen, setHistoryOpen] = useState<boolean>(false);

  // Global offline / online network state monitoring
  const { offline: isOffline, recovered: offlineRecovered } = useNetworkStatus();

  const [showScrollBottom, setShowScrollBottom] = useState<boolean>(false);
  const showScrollBottomRef = useRef<boolean>(false);
  const [quotaOpen, setQuotaOpen] = useState<boolean>(false);
  const displayConvTitleRef = useRef<string>("");

  const runningConversationIds = useMemo(() => {
    const ids = new Set<string>();
    if (streaming && activeConversationId) {
      ids.add(activeConversationId);
    }
    if (askCache?.streaming && askCache?.activeRun?.convId) {
      ids.add(askCache.activeRun.convId);
    }
    return ids;
  }, [streaming, activeConversationId]);

  const localDesktopDeviceIdRef = useRef<string | null>(null);
  const [localDesktopDeviceId, setLocalDesktopDeviceId] = useState<string | null>(null);

  // The model this conversation runs on, for its quota: the one picked, else the one its last turn ran
  // (Antigravity reports what it used), else the agent's default (modelQuotaOf falls back to that).
  const quotaModelId = useMemo(() => {
    if (selectedModel) return selectedModel;
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      if (t.model && (!t.execution_mode || t.execution_mode === executionMode)) return t.model;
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

  // Sync state continuously into in-memory cache so switching tabs/menus retains all data
  useEffect(() => {
    askCache = {
      activeConversationId,
      turns,
      input: inputCacheRef.current,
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
      scrollTop: askCache?.scrollTop ?? 0,
      hasMoreTurns,
      totalTurns,
      activeRun: askCache?.activeRun,
      streaming,
      quotasData,
      cascadeDone: cascadeDoneRef.current,
    };
  }, [
    quotasData,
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
  ]);

  // Snapshot exact scroll position on unmount so switching away preserves position
  useEffect(() => {
    // The scroller as mounted: by cleanup time the ref may already be cleared
    const scroller = chatScrollRef.current;
    return () => {
      if (scroller && askCache) {
        askCache.scrollTop = scroller.scrollTop;
      }
    };
  }, []);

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

  // A resumed Claude Code session goes on in the session itself, as in Claude Code, which compacts it by
  // its model's own context: memento never starts a new session on its own (the server does only for a
  // session's first continuation on a device it isn't on). Retrying one that overflowed asks for compacted.
  useEffect(() => {
    const sid = selectedSessionId;
    if (!sid || executionMode !== "claude") return;
    setCompactMode(false);
    let cancelled = false;
    const apply = (cost: SessionResumeCost) => {
      if (cancelled) return;
      setSessionCosts((prev) => ({ ...prev, [sid]: cost }));
    };
    const fetchCost = () =>
      api.getSessionStats(sid)
        .then((st) => {
          if (st.resume && "context_tokens" in st.resume) apply(st.resume as SessionResumeCost);
        })
        .catch(() => {});
    // After a run the listed size is from before it; the device uploads the transcript within seconds
    const listed = sessionCostTick ? undefined : sessions.find((s) => (s.session_id || s.conversation_id) === sid)?.resume;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (listed) apply(listed);
    else if (sessionCostTick) timer = setTimeout(fetchCost, 6000);
    else fetchCost();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [selectedSessionId, sessions, executionMode, sessionCostTick]);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const pendingScrollToBottomRef = useRef<boolean>(false);
  const lastStreamActivityRef = useRef<number>(Date.now());
  // Drops the connection the run's stream is read from (a dead one): its follower reconnects from the last frame
  const kickStreamRef = useRef<(() => void) | null>(null);
  const activeRunCursorRef = useRef<{ convId: string; lastId: number; startedAtSec: number; question: string } | null>(null);
  const lastWakeAtRef = useRef<number>(0);

  // 用户主动交互与手势防冲突状态跟踪（彻底消除移动端手势对抗与滑动阻滞）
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

  // When returning from another menu (e.g. /memory, /inbox, /daily, /profile) back to AI Deacon: the
  // page stayed mounted, hidden, which lost the list's scroll position. Restore it before it's drawn.
  useRouteShown(() => {
    // The conversation it opened meanwhile (a new chat's run naming its own), unless the way back
    // names one
    const hiddenUrl = hiddenUrlRef.current;
    hiddenUrlRef.current = null;
    const back = new URLSearchParams(window.location.search);
    if (hiddenUrl && !back.has("id") && !back.has("q")) window.history.replaceState(null, "", hiddenUrl);
    // What went on meanwhile (a run started elsewhere, replies saved) is the watchdog's check; force so a
    // recent window focus on another menu cannot swallow this route-return sync via WAKE_COALESCE_MS.
    const wasAwayMs = leftAskAtRef.current > 0 ? Date.now() - leftAskAtRef.current : 0;
    leftAskAtRef.current = 0;
    window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true, wasAwayMs } }));
    if (streamingRef.current || askCache?.streaming) {
      scrollConversationToBottom(true);
    } else {
      const targetScroll = askCache?.scrollTop;
      if (typeof targetScroll === "number" && targetScroll > 0 && chatScrollRef.current) {
        chatScrollRef.current.scrollTop = targetScroll;
        requestAnimationFrame(() => {
          if (chatScrollRef.current) {
            chatScrollRef.current.scrollTop = targetScroll;
          }
        });
      }
    }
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

  // Snapshot the live in-flight assistant turn + frame cursor when detaching so returning to the same run
  // renders immediately and resumes `/stream?after=lastId` without replaying hundreds of frames from 0.
  const captureRunningTurnSnapshot = useCallback(() => {
    if (!streamingRef.current) return;
    const cur = activeRunCursorRef.current;
    const convId = cur?.convId || activeConversationIdRef.current;
    if (!convId || !cur || cur.lastId <= 0) return;
    const list = turnsRef.current;
    const liveAsst = streamingTurnStoreRef.current.get();
    const last = list.length > 0 ? list[list.length - 1] : null;
    const assistantTurn = liveAsst && liveAsst.role === "assistant" ? liveAsst : last?.role === "assistant" ? last : null;
    if (!assistantTurn) return;
    const userTurn: Turn =
      list.length >= 2 && list[list.length - 1]?.role === "assistant" && list[list.length - 2]?.role === "user"
        ? list[list.length - 2]!
        : last?.role === "user"
          ? last
          : { role: "user", content: cur.question || lastSentQuestionRef.current || "", created_at: assistantTurn.started_at };
    saveRunningTurnSnapshot({
      convId,
      startedAtSec: cur.startedAtSec,
      lastId: cur.lastId,
      question: cur.question || userTurn.content || "",
      userTurn,
      assistantTurn,
    });
  }, []);

  // Stop showing the run this page follows (the run itself goes on): its stream's frames, its
  // end-of-stream bookkeeping and a frame still waiting to be drawn all stay off the screen.
  const detachStream = useCallback(() => {
    captureRunningTurnSnapshot();
    activeRunCursorRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    cancelScheduledTurnFlush();
    streamingRef.current = false;
    streamingTurnStoreRef.current.set(null);
    setStreaming(false);
    setIsReconnecting(false);
    if (askCache) {
      askCache.streaming = false;
      askCache.activeRun = null;
    }
  }, [captureRunningTurnSnapshot, cancelScheduledTurnFlush]);

  const [, setHistoryFilterDevice] = useState<boolean>(false);

  // Load conversation list
  const loadConversations = useCallback(async (filterDev?: string, opts?: { force?: boolean }) => {
    try {
      // 桌面/网页端默认加载全量历史会话 ("all")，由抽屉内置的高性能 filter 进行设备级瞬时切换
      const devToQuery = filterDev !== undefined ? filterDev : "all";
      const fetchStartSeq = conversationMutations.currentSeq();
      const list = await api.listAskConversations(
        devToQuery,
        500,
        undefined,
        opts?.force ? { skipCache: true, timeoutMs: 8_000 } : undefined,
      );
      // A list fetched around a delete, pin or rename can still carry the pre-mutation state (another
      // api replica's cache, or a request already on its way): reconcile against pending mutations
      const safeList = conversationMutations.reconcileList(
        (list || []).filter((c) => !deletedConversationIds.has(c.id)),
        fetchStartSeq,
      );
      setConversations(safeList);
      saveCachedConversations(safeList);

      // Idle prefetch: on desktop only, gently warm up to 2 recent uncached conversations after startup settles
      // (mobile skips eager background prefetch to avoid main-thread JSON/localStorage stalls).
      if (typeof window !== "undefined" && window.innerWidth >= 1024) {
        const prefetchRecent = () => {
          const candidates = safeList
            .filter((item) => item.id !== activeConversationIdRef.current && !conversationTurnsCache.has(item.id))
            .slice(0, 2);
          candidates.forEach((item, idx) => {
            void prefetchConversationTurns(item.id, 1800 + idx * 1500);
          });
        };
        if ("requestIdleCallback" in window) {
          window.requestIdleCallback(prefetchRecent, { timeout: 3000 });
        } else {
          setTimeout(prefetchRecent, 1500);
        }
      }
    } catch (e) {
      console.error("Failed to load ask conversations:", e);
    }
  }, []);

  const handleHistoryFilterDeviceChange = useCallback((filterCurrent: boolean) => {
    setHistoryFilterDevice(filterCurrent);
  }, []);

  // Declared further down; loadConversation and loader reach them through refs.
  const attachRunRef = useRef<
    ((
      convId: string,
      question: string,
      baseTurns: Turn[],
      runImages?: string[],
      runStartedAt?: number | null,
      runEvents?: number | null,
      runAttachments?: ChatAttachment[],
    ) => Promise<void>) | null
  >(null);
  const loadConversationRef = useRef<
    (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => Promise<void>
  >(async () => {});
  const loadConversationsRef = useRef<(filterDev?: string, opts?: { force?: boolean }) => Promise<void>>(loadConversations);
  loadConversationsRef.current = loadConversations;

  const replaceAskUrlWithRef = useCallback((url: string) => {
    replaceAskUrl(hiddenUrlRef, url);
  }, []);

  const pendingConfigPatchRef = useRef<{ convId: string; patch: Record<string, unknown> } | null>(null);
  // Helper to persist updated configuration for current conversation if one is active
  const persistCurrentConfig = useCallback((patch: Record<string, unknown>) => {
    const convId = activeConversationIdRef.current;
    if (!convId || isRestoringRef.current) return;
    const normalizedPatch: Record<string, unknown> = { ...patch };
    if ("execution_mode" in patch && !("executionMode" in patch)) {
      normalizedPatch.executionMode = patch.execution_mode;
    } else if ("executionMode" in patch && !("execution_mode" in patch)) {
      normalizedPatch.execution_mode = patch.executionMode;
    }
    setConversations((prev) =>
      prev.map((c) =>
        c.id === convId
          ? {
              ...c,
              ...(typeof patch.device_id === "string" && patch.device_id ? { device_id: patch.device_id } : {}),
              config: { ...(c.config || {}), ...normalizedPatch },
            }
          : c
      )
    );
    if (streamingRef.current) {
      // Not saved mid-run (the run's own save at its end would write over it): kept and sent once it ends,
      // so a setting changed while an answer streams isn't lost on the next open
      const pending = pendingConfigPatchRef.current;
      pendingConfigPatchRef.current = { convId, patch: { ...(pending?.convId === convId ? pending.patch : {}), ...patch } };
      return;
    }
    api.updateAskConversation(convId, patch).catch(() => {});
  }, []);
  useEffect(() => {
    if (streaming) return;
    const pending = pendingConfigPatchRef.current;
    if (!pending) return;
    pendingConfigPatchRef.current = null;
    api.updateAskConversation(pending.convId, pending.patch).catch(() => {});
  }, [streaming]);

  const normalizeDeviceId = useCallback(
    (devStr?: string | null) => normalizeDeviceIdFromList(devStr, devicesRef.current),
    []
  );


  // Shows a cached conversation's whole cascade at once, with the lists cached for its device, so no
  // device, project or session of the conversation shown before stays on screen while fresh ones load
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
    [normalizeDeviceId]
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
  const loadAllHistoryTurns = loadEarlierHistoryTurns;

  // Load single conversation
  // Defined further down; a conversation that turns out to be gone opens a new chat through it
  const startNewChatRef = useRef<() => void>(() => {});
  const loadConversation = useCallback(async (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => {
    if (!id) return;
    const isSwitchingDifferentConv = Boolean(activeConversationIdRef.current && activeConversationIdRef.current !== id);
    // 当任务在运行时，若切换到不同历史会话，绝对不拦截，放行切换；仅当点击同一个正在流式的会话且未指定 force 时才忽略
    if (streamingRef.current && !options?.force && !isSwitchingDifferentConv) return;
    isNewChatModeRef.current = false;
    const limitToUse = options?.limit !== undefined ? options.limit : 40;
    const preserveScroll = options?.preserveScroll ?? false;
    const gen = beginRestore();
    lastRestoredIdRef.current = id;
    openedConvIdRef.current = id;
    // Update URL and last-opened conversation immediately (before cache hit or network await)
    // so leaving /ask mid-load or hitting turns cache never leaves Sidebar / localStorage stale.
    replaceAskUrl(hiddenUrlRef, `/ask?id=${id}`);
    setLastAskConversationId(id);
    try {
      // 若指定了 force，或者在流式运行中切换到了不同会话：立即断开前端对当前旧会话的流式监听，释放前端主线程
      if (options?.force || (streamingRef.current && isSwitchingDifferentConv)) {
        invalidateApiCache(`/api/ask/conversations/${id}`);
        // Only this page's view of the old run ends; the run goes on and is picked up again when opened.
        // (Signalling a wake here made the watchdog and the runs monitor reopen the old conversation.)
        detachStream();
      }
      const forceRunCheck = Boolean(options?.force || isSwitchingDifferentConv);
      if (forceRunCheck) forgetRunStatus(id);

      streamingTurnStoreRef.current.set(null);
      setHistoryOpen(false);
      setSourcesOpen(false);

      // 0ms Zero-Latency Navigation: If we have cached turns for this conversation, render immediately!
      const cachedConv = conversationTurnsCache.get(id);
      if (cachedConv && cachedConv.turns && cachedConv.turns.length > 0) {
        turnsRef.current = cachedConv.turns;
        setTurns(cachedConv.turns);
        activeConversationIdRef.current = id;
        setActiveConversationId(id);
        const cachedMode = cachedConv.config?.executionMode;
        if (cachedMode) {
          setExecutionMode(cachedMode);
          executionModeRef.current = cachedMode;
        }
        // "" is a choice here (the CLI's own default), so restore it too
        if (cachedConv.config?.model != null) {
          setSelectedModel(cachedConv.config.model);
        }
        if (cachedConv.config?.effort != null) {
          setSelectedEffort(cachedConv.config.effort);
        }
        if (cachedConv.config?.permission_mode != null) {
          setPermissionMode(normalizePermissionMode(cachedConv.config.permission_mode));
        }
        applyCachedCascade(cascadeOf(cachedConv.config), cachedMode || executionModeRef.current);
        setHistoryOpen(false);
        setSourcesOpen(false);
        if (!preserveScroll) {
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true);
        }
      }

      // Fetch conversation turns (which atomically includes `active_run` from the server so there is zero
      // cross-request race and zero idle-conversation 404 noise). Fall back to `/run` only for older servers.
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
      // Another conversation (or a new chat) was opened meanwhile: this reply is for nothing on screen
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

      // Instantly attach live stream if task is still running on server
      if (runInfo && !runInfo.done && !runInfo.cancelled) {
        attachRunRef.current?.(
          data.id,
          runInfo.question || "",
          loadedTurns,
          runInfo.images,
          runInfo.started_at,
          runInfo.events,
          runInfo.attachments,
        );
      } else {
        clearRunningTurnSnapshot(data.id);
        streamingRef.current = false;
        setStreaming(false);
        if (askCache) {
          askCache.streaming = false;
          if (runStatusOk) askCache.activeRun = null;
        }
        // Transient error fetching /run: retry shortly so an active run on the server isn't left looking idle.
        if (!runStatusOk) {
          const retryId = data.id;
          setTimeout(() => {
            if (activeConversationIdRef.current === retryId && !streamingRef.current) {
              window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true } }));
            }
          }, 1500);
        }
        // Follow-ups typed during the last reply that no page sent (it was closed first): back into the input
        if (!followUpsRef.current.length && !flushingFollowUpsRef.current) {
          void api
            .getAskFollowUps(data.id, true)
            .then((r) => {
              const { text } = nextMessage([], r.items ?? []);
              if (!text) return;
              if (lastRestoredIdRef.current !== data.id) return void api.queueAskFollowUp(data.id, text).catch(() => {});
              setInput((cur) => {
                const next = [text, cur].filter(Boolean).join("\n\n");
                if (askCache) askCache.input = next;
                return next;
              });
            })
            .catch(() => {});
        }
      }
      saveToRecentConvTurnsCache(data.id, loadedTurns, data);

      // The user changed the device, project or session while this loaded: theirs stays
      if (gen !== cascadeGenRef.current) return;
      await restoreCascade(data, loadedTurns, gen);
    } catch (e) {
      console.error("Failed to load conversation:", e);
      // Gone from the server (deleted elsewhere): never shown again from the cache; the latest conversation
      // still there opens instead (a new chat only when there is none)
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
  }, [applyCachedCascade, beginRestore, detachStream, endRestore, restoreCascade, upsertConversationSummary, scrollConversationToBottom, setInput, setTurns]);
  loadConversationRef.current = loadConversation;

  // Start fresh chat
  const startNewChat = useCallback(() => {
    // A conversation still loading must not fill the new chat with its device, project or session
    takeOverCascade();
    isNewChatModeRef.current = true;
    // A run still going keeps going on the server (the runs dock shows it); nothing of its stream may
    // land in the new chat
    detachStream();
    activeConversationIdRef.current = null;
    setActiveConversationId(null);
    lastRestoredIdRef.current = null;
    openedConvIdRef.current = null;
    setSelectedSessionId("");
    setSelectedProjectId("");
    selectedProjectIdRef.current = "";
    setSelectedProjectTitle("");
    selectedProjectTitleRef.current = "";
    setSessions([]);
    cwdRef.current = "";
    setCwd("");
    setShowCwd(false);
    setCompactMode(false);
    setAiContext(null);
    setAiCompactSavedText(null);
    turnsRef.current = [];
    streamingTurnStoreRef.current.set(null);
    setTurns([]);
    setEmptyConvId(null);
    setInput("");

    // 采用当前系统与用户最新偏好配置，清除历史会话的私有绑定
    const latestMode = (typeof window !== "undefined" ? (localStorage.getItem("memento_last_execution_mode") as ExecutionMode) : null) || "claude";
    setExecutionMode(latestMode);
    executionModeRef.current = latestMode;
    const latestDev = (typeof window !== "undefined" ? localStorage.getItem("memento_last_device") : null) || "auto";
    setSelectedDevice(latestDev);
    selectedDeviceRef.current = latestDev;
    setSelectedModel("");
    setIsCustomModel(false);
    setSelectedEffort("");
    setPermissionMode(defaultPermissionMode());
    setWorktreeMode(false);
    setCodeDevice("");
    codeDeviceRef.current = "";

    if (askShown()) {
      try {
        router.replace("/ask");
      } catch {}
    }
    replaceAskUrl(hiddenUrlRef, "/ask");
    setLastAskConversationId(null);
    clearLocalConvSnapshot();
    setHasMoreTurns(false);
    setTotalTurns(0);
    askCache = null;
    setHistoryOpen(false);
    setSourcesOpen(false);
  }, [detachStream, router, takeOverCascade, setInput, setTurns]);
  useEffect(() => {
    startNewChatRef.current = startNewChat;
  }, [startNewChat]);

  // Rename conversation
  const renameConversation = useCallback(
    async (id: string, newTitle: string) => {
      const trimmed = newTitle.trim();
      if (!trimmed) {
        return;
      }
      let prevTitle: string | undefined;
      const opSeq = conversationMutations.beginTitle(id, trimmed);
      setConversations((prev) => {
        const next = prev.map((c) => {
          if (c.id !== id) return c;
          prevTitle = c.title;
          return { ...c, title: trimmed };
        });
        saveCachedConversations(next);
        return next;
      });
      try {
        await api.updateAskConversation(id, { title: trimmed });
        conversationMutations.finishTitle(id, opSeq);
      } catch (err) {
        console.error("Failed to rename conversation:", err);
        if (conversationMutations.rollbackTitle(id, opSeq) && prevTitle !== undefined) {
          const revertTitle = prevTitle;
          setConversations((prev) => {
            const next = prev.map((c) => (c.id === id ? { ...c, title: revertTitle } : c));
            saveCachedConversations(next);
            return next;
          });
        }
      }
    },
    []
  );

  // Toggle pin conversation
  const togglePinConversation = useCallback(
    async (e: React.MouseEvent, id: string, currentPinned?: boolean) => {
      e.stopPropagation();
      const prevPinned = Boolean(currentPinned);
      const nextPinned = !prevPinned;
      const opSeq = conversationMutations.beginPin(id, nextPinned);
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === id
            ? { ...c, config: { ...(c.config || {}), pinned: nextPinned } }
            : c
        );
        saveCachedConversations(next);
        return next;
      });
      try {
        await api.updateAskConversation(id, { pinned: nextPinned });
        conversationMutations.finishPin(id, opSeq);
      } catch (err) {
        console.error("Failed to toggle pin state:", err);
        if (conversationMutations.rollbackPin(id, opSeq)) {
          setConversations((prev) => {
            const next = prev.map((c) =>
              c.id === id
                ? { ...c, config: { ...(c.config || {}), pinned: prevPinned } }
                : c
            );
            saveCachedConversations(next);
            return next;
          });
          showInAppToast(
            isZh ? "置顶状态保存失败" : "Failed to update pin state",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    },
    [isZh]
  );

  // Delete conversation
  const deleteConversation = useCallback(
    async (e: React.MouseEvent, id: string) => {
      e.stopPropagation();
      const confirmed = await confirmDialog({
        title: isZh ? "删除对话" : "Delete Conversation",
        message: t.ask.deleteConfirm,
        confirmLabel: isZh ? "删除" : "Delete",
        tone: "danger",
      });
      if (!confirmed) return;
      deletedConversationIds.add(id);
      try {
        await api.deleteAskConversation(id);
        setConversations((prev) => prev.filter((c) => c.id !== id));
        forgetConversation(id);
        if (activeConversationIdRef.current === id) {
          startNewChat();
        }
      } catch (e) {
        deletedConversationIds.delete(id);
        console.error("Failed to delete conversation:", e);
        await alertDialog({
          title: isZh ? "删除失败" : "Delete Failed",
          message: e instanceof Error ? e.message : String(e),
          tone: "danger",
        });
      }
    },
    [startNewChat, t.ask.deleteConfirm, isZh]
  );

  // The history drawer's callbacks, kept the same between renders: it is memoized so a streaming
  // reply (a render per frame) does not redraw the whole list, which new functions every render undid
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const openFromHistory = useCallback((id: string) => {
    void loadConversation(id, { force: true });
  }, [loadConversation]);

  // Fetch online/registered devices fresh on mount so switching servers + first login never hits a stale cache
  useEffect(() => {
    devicesLoadedRef.current = api
      .getDevicesFresh()
      .then((d: DeviceSummary[]) => {
        const list = Array.isArray(d) ? d : [];
        devicesRef.current = list;
        setDevices(list);
        return list;
      })
      .catch(() => {
        setDevices([]);
        return [] as DeviceSummary[];
      });
  }, []);

  // Keep who is online current (real-time SSE device_status, desktop daemon IPC, and post-login warmup polling);
  // pauses automatically when navigated away from /ask while kept alive in RouteKeepAlive.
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
    []
  );

  // Normalize selectedDevice once devices load; a conversation stuck on 'auto' takes the device its turns ran on.
  // The device picked is never changed to match the folder: the folder follows the device.
  useEffect(() => {
    if (selectedDevice && !["auto", "ask_only", "all"].includes(selectedDevice)) {
      const norm = normalizeDeviceId(selectedDevice);
      if (norm && norm !== selectedDevice) {
        setSelectedDevice(norm);
        return;
      }
      // One that isn't registered any more (old conversations name merged / removed ids) has no
      // projects and can't run anything: the selector showed its raw id with empty lists
      if (usableDevice(norm, devices) !== norm) {
        setSelectedDevice("auto");
        return;
      }
    }

    if (selectedDevice === "auto") {
      if (turns.length > 0) {
        const inferred = inferConfigFromTurns(turns);
        if (inferred.deviceId) {
          const norm = normalizeDeviceId(inferred.deviceId);
          // Once per conversation and device: choosing auto again afterwards stays auto
          const pinKey = `${activeConversationIdRef.current}|${norm}`;
          if (norm && norm !== "auto" && usableDevice(norm, devices) === norm && autoPinnedRef.current !== pinKey) {
            autoPinnedRef.current = pinKey;
            setSelectedDevice(norm);
            persistCurrentConfig({ device_id: norm });
            return;
          }
        }
      }
    }
  }, [devices, turns, selectedDevice, normalizeDeviceId, persistCurrentConfig]);

  const initialSentRef = useRef(false);

  // Support instantaneous chat navigation / switching via notifications or banners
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

  // Keep the bottom in view as sizes change. The content grows after its turns land (followed while at
  // the bottom); the footer grows (background-task strip, follow-ups, the phone keyboard) and the list
  // gets shorter: keep the bottom where it was, or the reply's last lines sit under the input.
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
        // Where the bottom was before this change (content grew, or the list got shorter)
        const distBefore = prevScrollHeight - el.scrollTop - prevHeight;
        prevHeight = h;
        prevScrollHeight = el.scrollHeight;
        if (isUserInteractingRef.current || pendingPrependAnchorRef.current) return;
        // Following the reply: it grows after the turn's text lands too (code highlighting, images, tool
        // cards, the final render), and the turns effect never sees that.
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

  const postNativeLiveActivityRef = useRef<((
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
  ) => void) | null>(null);

  // Abort local reader if the user navigates away mid-answer, but preserve activeRun in askCache
  useEffect(() => {
    return () => {
      isUnmountedRef.current = true;
      if (streamingRef.current && activeConversationIdRef.current) {
        captureRunningTurnSnapshot();
        if (askCache) {
          askCache.streaming = true;
          askCache.activeRun = {
            convId: activeConversationIdRef.current,
            question: lastSentQuestionRef.current || "",
            startedAt: normalizeEpochMs(askCache.activeRun?.startedAt),
          };
        }
      }
      abortRef.current?.abort();
    };
  }, [captureRunningTurnSnapshot]);

  const onConversationFileSyncedRef = useRef<((toolId: string) => void) | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let alive = true;
    onConversationFileSyncedRef.current = (toolId: string) => {
      const currentMode = executionModeRef.current;
      if (AGENT_TOOL_ID[currentMode] !== toolId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!alive) return;
        const modeNow = executionModeRef.current;
        if (AGENT_TOOL_ID[modeNow] !== toolId) return;
        const projId = selectedProjectIdRef.current;
        const dev = selectedDeviceRef.current;
        invalidateApiCache("/api/projects");
        if (projId) {
          void api
            .getProjectConversations(projId, 0, 50, "desc", dev, SESSION_PICKER_LIST)
            .then((res) => {
              if (!alive) return;
              if (selectedProjectIdRef.current !== projId || AGENT_TOOL_ID[executionModeRef.current] !== toolId) return;
              const sessList = res.sessions || [];
              setSessions(sessList);
              saveCachedSessions(projId, dev, sessList);
            })
            .catch(() => {
              // silent background refresh
            });
        } else if (configLockedRef.current || streamingRef.current || cwdRef.current.trim()) {
          // Never auto-select a default project (or overwrite a custom/new cwd or locked conversation) on background sync.
          const listDev = folderDev(dev);
          void api
            .listProjects(toolId, listDev)
            .then((list) => {
              if (!alive || !Array.isArray(list)) return;
              setProjects(list);
              saveCachedProjects(toolId, listDev, list);
            })
            .catch(() => {});
        } else {
          void loadProjectsRef.current?.(modeNow, dev);
        }
      }, 1000);
    };
    return () => {
      alive = false;
      onConversationFileSyncedRef.current = null;
      if (timer) clearTimeout(timer);
    };
  }, [folderDev]);

  // Active Run Watchdog: keeps the open conversation's run true to the server when its stream may have
  // died or after background/foreground resume, reusing atomic active_run on idle wakes (zero /run 404).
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

  // Voice Input (Speech-to-Text) with real-time recognition & smart mobile fallback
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
    if (deviceParam) {
      setSelectedDevice(deviceParam);
    }
  }, [deviceParam]);

  useEffect(() => {
    if (modeParam && ["ai", "claude", "codex", "antigravity", "workbuddy", "cursor", "gemini", "opencode", "kiro", "copilot", "shell"].includes(modeParam)) {
      setExecutionMode(modeParam);
    }
  }, [modeParam]);

  // Load dynamic agent capabilities (models, default configs, reasoning effort)
  const [isRefreshingCaps, setIsRefreshingCaps] = useState<boolean>(false);
  const reloadCapabilities = useCallback(async (manual = false) => {
    if (executionMode === "ai" || executionMode === "shell") {
      setCapabilities(null);
      return;
    }
    // 1. Zero-latency synchronous cache check & immediate application (0ms)
    const immediate = getImmediateCapabilities(executionMode, selectedDevice);
    if (immediate) {
      setCapabilities(immediate);
    }
    if (manual) {
      setIsRefreshingCaps(true);
      showInAppToast(
        isZh ? "已即时同步最新模型" : "Models Synced",
        isZh ? `已就绪 ${immediate?.models?.length || 0} 个可用模型 (零延迟)` : `Ready with ${immediate?.models?.length || 0} models`
      );
    }
    const ticket = ++capsReqRef.current;
    try {
      // 2. Background fresh revalidation
      const data = await api.getAgentCapabilities(executionMode, selectedDevice, manual);
      if (ticket !== capsReqRef.current) return;
      if (data) {
        saveCapabilitiesCache(executionMode, selectedDevice, data);
        setCapabilities(data);
        if (!isCustomModel) {
          const hasModel = (data.models || []).some((m) => m.id === selectedModel);
          if (!hasModel && selectedModel !== "") {
            setSelectedModel("");
          }
        }
      }
    } catch (err) {
      console.warn("Failed to load agent capabilities:", err);
      if (manual && !immediate) {
        showInAppToast(isZh ? "模型列表已刷新" : "Refreshed", isZh ? "已加载默认推荐模型列表" : "Default model list loaded");
      }
    } finally {
      if (manual) {
        setTimeout(() => setIsRefreshingCaps(false), 200);
      }
    }
  }, [executionMode, selectedDevice, isCustomModel, selectedModel, isZh]);

  const reloadCapabilitiesRef = useRef<((manual?: boolean) => Promise<void>) | null>(null);
  useEffect(() => {
    reloadCapabilitiesRef.current = reloadCapabilities;
  }, [reloadCapabilities]);

  useEffect(() => {
    // 0ms instant sync upon switching executionMode or device
    const imm = getImmediateCapabilities(executionMode, selectedDevice);
    if (imm) {
      setCapabilities(imm);
    }
    void reloadCapabilities(false);
  }, [executionMode, selectedDevice, reloadCapabilities]);

  // Real-time refresh when the local daemon finishes initial capability probe or tool/project discovery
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
  }, [folderDev]);

  // Throttled patchLast: mutate ref and notify decoupled streamingTurnStore without triggering top-level AskPage re-render
  const patchLast = useCallback((fn: (turn: Turn) => Turn, immediate = false) => {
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
  }, [cancelScheduledTurnFlush]);

  // Flush any deferred hidden-tab streaming updates immediately when the tab becomes visible again, and clean up timers on unmount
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

  const postNativeLiveActivity = useCallback((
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

      const qTitle = (lastSentQuestionRef.current || targetConv?.title || "后台任务").replace(/\s+/g, " ").trim().slice(0, 45);
      const currentDev = selectedDeviceRef.current;
      w.ReactNativeWebView.postMessage(
        JSON.stringify({
          type: "live_activity",
          action,
          conversationId: cid,
          title: qTitle || "后台任务",
          engine: eng,
          deviceName: currentDev && currentDev !== "ask_only" ? "远程设备" : "云端",
          status: patch.status,
          currentStep: sanitizeLiveActivityStep(patch.currentStep, patch.status, action),
          stepCount: patch.stepCount || 1,
          toolName: patch.toolName || null,
          startedAtEpoch: patch.startedAtEpoch || Math.floor(Date.now() / 1000),
        }),
      );
    } catch {}
  }, []);
  postNativeLiveActivityRef.current = postNativeLiveActivity;

  const handleStreamTerminalEvent = useCallback((evt: RunStreamEvent) => {
    // Stopped elsewhere (another device, a new question in this conversation): button and island already settled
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

  // The stop button: ends the run on the server, including its device tasks.
  // Closing or leaving the page only detaches; the run keeps going.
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
        window.dispatchEvent(
          new CustomEvent("memento_ask_done", {
            detail: { conversation_id: convId },
          })
        );
      }
    }
  }, [postNativeLiveActivity]);

  const sendWithText = useCallback(async (
    textToSend: string,
    options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] }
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
    if (askCache) {
      askCache.input = "";
    }
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setIsConfigCollapsed(true);
    }
    const nowIso = new Date().toISOString();
    const userTurn: Turn = {
      role: "user",
      content: question,
      images: sendImages.length > 0 ? sendImages : undefined,
      attachments: sendAttachments.length > 0 ? sendAttachments : undefined,
      created_at: nowIso,
    };
    const activeTurn: Turn = { role: "assistant", content: "", toolCalls: [], started_at: nowIso, model: selectedModel || undefined, execution_mode: executionMode };
    const staticList: Turn[] = [
      ...turns.filter((x) => !x.error),
      userTurn,
    ];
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
      window.dispatchEvent(
        new CustomEvent("memento_ask_start", {
          detail: { conversation_id: activeConversationId },
        })
      );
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
      askCache.activeRun = {
        convId: activeConversationId || "",
        question,
        startedAt: startedAtMs,
      };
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
  }, [activeConversationId, cwd, executionMode, locale, postNativeLiveActivity, selectedDevice, selectedEffort, selectedModel, selectedProjectId, selectedSessionId, startAskStream, turns, worktreeMode, codeDevice, permissionMode, scrollConversationToBottom, setInput]);

  // A follow-up while the reply runs: into the running agent when it reads input mid-run (it sees it at its
  // next step), else queued and sent as the next message when this reply ends. Any number, one after another.
  const sendFollowUp = useCallback((text: string, images: string[], attachments: ChatAttachment[] = []) => {
    const at = Date.now();
    const id = `fu-${at}-${Math.random().toString(36).slice(2, 8)}`;
    const convId = activeConversationIdRef.current;
    followUpConvRef.current = convId;
    const hasMedia = images.length > 0 || attachments.length > 0;
    const taskId = !hasMedia ? steerableTaskId(turnsRef.current) : null;
    if (!taskId) {
      // Nothing running takes it: the server keeps text for the next message (images & files stay on this page)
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
  }, [updateFollowUps]);

  const handleSendFromComposer = useCallback(
    (textToSend: string) => {
      const currentImgs = attachedImagesRef.current;
      const currentFiles = attachedFilesRef.current;
      if (currentFiles.some((f) => f.status === "uploading")) {
        showInAppToast(isZh ? "附件仍在上传" : "Attachments still uploading", isZh ? "请等待上传完成后再发送" : "Please wait for upload to finish");
        return;
      }
      const failedFiles = currentFiles.filter((f) => f.status === "error");
      if (failedFiles.length > 0) {
        showInAppToast(isZh ? "存在上传失败的附件" : "Some attachments failed", isZh ? "请重试或移除失败的附件后再发送" : "Retry or remove failed files before sending");
        return;
      }
      const readyAttachments = currentFiles
        .filter((f): f is typeof f & { attachment: ChatAttachment } => f.status === "ready" && Boolean(f.attachment))
        .map((f) => f.attachment);
      if (!textToSend && currentImgs.length === 0 && readyAttachments.length === 0) return;
      const imgs = currentImgs.map((img) => img.dataUrl);
      if (currentImgs.length > 0) setAttachedImages([]);
      if (currentFiles.length > 0) setAttachedFiles([]);
      if (streamingRef.current) sendFollowUp(textToSend, imgs, readyAttachments);
      else sendWithText(textToSend, { images: imgs, attachments: readyAttachments });
    },
    [sendWithText, sendFollowUp, attachedImagesRef, attachedFilesRef, setAttachedImages, setAttachedFiles, isZh]
  );

  // The reply ended: what's still queued goes out as one next message, the way Claude Code sends what was
  // typed while it worked. Stopped by the user, or another conversation opened: back into the input instead.
  const sendWithTextRef = useRef(sendWithText);
  sendWithTextRef.current = sendWithText;
  // The page stops showing a run for more than its end (a phone in the background, a reconnect, another
  // conversation opened), so the server says whether it really ended; until then nothing is dropped.
  useEffect(() => {
    if (streaming) return;
    if (!followUpsRef.current.length || flushingFollowUpsRef.current) return;
    const convId = followUpConvRef.current;
    if (!convId) return;
    if (convId !== activeConversationIdRef.current) {
      // Another conversation is open now: its text waits on the server for that one's next message
      const local = followUpsRef.current;
      updateFollowUps(() => []);
      for (const f of local) if (f.status === "queued" && !f.held && f.text.trim()) void api.queueAskFollowUp(convId, f.text).catch(() => {});
      return;
    }
    flushingFollowUpsRef.current = true;
    void (async () => {
      try {
        forgetRunStatus(convId);
        const status = await api.getAskRunStatus(convId).catch(() => null);
        const run = status?.run;
        if (!status?.ok || (run && !run.done && !run.cancelled)) return; // still running: wait for its end
        if (streamingRef.current) return; // a new reply started meanwhile
        const local = followUpsRef.current;
        updateFollowUps(() => []);
        const held = await api.getAskFollowUps(convId, true).then((r) => r.items ?? [], () => []);
        const { text, images, attachments = [] } = nextMessage(local, held);
        if (!text && !images.length && !attachments.length) return;
        if (userCancelledRef.current || convId !== activeConversationIdRef.current) {
          setInput((cur) => {
            const next = [text, cur].filter(Boolean).join("\n\n");
            if (askCache) askCache.input = next;
            return next;
          });
          return;
        }
        sendWithTextRef.current(text, { images, attachments });
      } finally {
        flushingFollowUpsRef.current = false;
      }
    })();
  }, [streaming, updateFollowUps, setInput]);

  const selectedSessionIdRef = useRef(selectedSessionId);
  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  const handleRetryLastTurn = useCallback(() => {
    if (streamingRef.current) return;
    const lastUserTurn = [...turnsRef.current].reverse().find((t) => t.role === "user");
    if (!lastUserTurn || !lastUserTurn.content) return;
    setTurns((prev) => {
      const idx = prev.findLastIndex((t) => t.role === "assistant" && t.error);
      if (idx !== -1) {
        return prev.slice(0, idx - 1 >= 0 && prev[idx - 1].role === "user" ? idx - 1 : idx);
      }
      return prev;
    });
    sendWithTextRef.current(lastUserTurn.content, { images: lastUserTurn.images, attachments: lastUserTurn.attachments });
  }, [setTurns]);

  const handleSmartCompactAndRetry = useCallback((targetSid?: string) => {
    const sidToUse = targetSid || selectedSessionIdRef.current;
    if (sidToUse) {
      setSelectedSessionId(sidToUse);
    }
    setCompactMode(true);
    const lastUserTurn = [...turnsRef.current].reverse().find((t) => t.role === "user" && t.content);
    if (lastUserTurn?.content) {
      sendWithTextRef.current(lastUserTurn.content, { forceCompact: true, overrideSessionId: sidToUse });
    }
  }, []);

  useEffect(() => {
    if (qParam && !initialSentRef.current && !streaming) {
      initialSentRef.current = true;
      sendWithText(qParam);
    }
  }, [qParam, streaming, sendWithText]);

  // 全局快捷键与事件监听: Cmd/Ctrl+K 聚焦、Cmd+Shift+O 新建、Cmd+Shift+E 导出，memento_fill_input 一键错误排查与填充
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
            sendWithText(text);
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
  }, [historyOpen, quotaOpen, shareModalOpen, shortcutsOpen, gitDiffOpen, handoffOpen, sourcesOpen, streaming, sendWithText, startNewChat, handleExportMarkdown, stopRun, persistCurrentConfig, isZh, setInput]);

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
      // and state changes / route switches must not mark a running background task as done.
    };
  }, [postNativeLiveActivity]);

  const handleSelectProject = useCallback(
    async (projId: string, customProjects?: ProjectSummary[], explicitDev?: string) => {
      const isSameProj = projId === selectedProjectIdRef.current;
      setSelectedProjectId(projId);
      selectedProjectIdRef.current = projId;
      if (!isSameProj && !isRestoringRef.current) {
        setSelectedSessionId("");
      }
      const ticket = ++sessionsReqRef.current;
      if (!projId) {
        setSessions([]);
        if (!isRestoringRef.current) {
          persistCurrentConfig({ project_id: "", session_id: "" });
        }
        return;
      }
      const projs = customProjects || projectsRef.current;
      const proj = projs.find((p) => p.id === projId);
      if (proj && proj.title && !isUuidOrHash(proj.title)) {
        setSelectedProjectTitle(proj.title);
        selectedProjectTitleRef.current = proj.title;
      }

      // The device is the one picked. Only in auto mode does the project choose it, the device it
      // lives on, so that the folder, the sessions and the run all belong to the same machine.
      let dev = explicitDev !== undefined ? explicitDev : selectedDeviceRef.current;
      let pinned = false;
      if (!isConcreteDevice(dev) && dev !== "ask_only") {
        const home = homeDeviceOf(proj, devices);
        if (home) {
          dev = home.device_id;
          setSelectedDevice(dev);
          selectedDeviceRef.current = dev;
          pinned = true;
        }
      }
      const folder = projectPathOn(proj, folderDev(dev));
      setCwd(folder);
      setShowCwd(Boolean(folder));
      if (pinned) {
        // The project list follows the device now picked
        void loadProjectsRef.current?.(executionModeRef.current, dev, proj?.title);
      }

      if (!isRestoringRef.current) {
        persistCurrentConfig(
          isSameProj ? { cwd: folder, device_id: dev } : { project_id: projId, session_id: "", cwd: folder, device_id: dev }
        );
      }
      // 0ms instant hydration from this device's cache
      const cachedSess = getCachedSessions(projId, dev);
      setSessions(cachedSess);
      setLoadingSessions(cachedSess.length === 0);
      try {
        const res = await api.getProjectConversations(projId, 0, 50, "desc", dev, SESSION_PICKER_LIST);
        if (ticket !== sessionsReqRef.current) return;
        const sessList = res.sessions || [];
        setSessions(sessList);
        saveCachedSessions(projId, dev, sessList);
        // The server knows this device's folder even when the list didn't
        const serverFolder = isConcreteDevice(dev) && !codeDeviceRef.current ? cleanProjectPath(res.project?.source_path) : "";
        if (!folder && serverFolder) {
          setCwd(serverFolder);
          setShowCwd(true);
        }
      } catch (e) {
        if (ticket !== sessionsReqRef.current) return;
        console.error("Failed to load project sessions:", e);
        setSessions([]);
      } finally {
        if (ticket === sessionsReqRef.current) setLoadingSessions(false);
      }
    },
    [folderDev, persistCurrentConfig, devices]
  );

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
      // Code on another device: its projects (and folders) are the ones to pick from
      const listDev = folderDev(devToUse);
      // 0ms instant hydration from this device's cache, never another device's list
      setProjects(getCachedProjects(toolId, listDev));
      try {
        let list = (await api.listProjects(toolId, listDev)) || [];
        if (ticket !== projectsReqRef.current) return;
        // Fresh standalone or newly enabled agent with 0 prior sessions: fall back to discovered
        // local Git / VS Code / other code projects on this device so the user can pick a directory immediately.
        if (list.length === 0) {
          const fallbackAll = (await api.listProjects(undefined, listDev)) || [];
          if (ticket !== projectsReqRef.current) return;
          list = fallbackAll.filter((p) => p.tool_id !== "obsidian");
        }
        const curProjId = selectedProjectIdRef.current;
        // An old conversation's project that is no longer listed still shows by name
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
          ? list.find((p) => p.title?.toLowerCase() === pref.toLowerCase() || p.slug?.toLowerCase().endsWith(`/${pref.toLowerCase()}`))
          : undefined;
        if (!target && curProjId) target = list.find((p) => p.id === curProjId);
        // Never overwrite an explicitly picked / newly created working directory with list[0].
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
          handleSelectProject(target.id, list, devToUse);
        } else if (target) {
          const folder = projectPathOn(target, listDev);
          if (folder && !pathWithin(cwdRef.current, folder)) {
            setCwd(folder);
            setShowCwd(true);
          }
        } else if (curProjId) {
          // The project picked before isn't on this device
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
    [folderDev, handleSelectProject, persistCurrentConfig]
  );
  loadProjectsRef.current = loadProjectsForMode;

  const handleDeviceChange = (newDev: string) => {
    if (configLockedRef.current) return;
    takeOverCascade();
    setSelectedDevice(newDev);
    selectedDeviceRef.current = newDev;
    try {
      localStorage.setItem("memento_last_device", newDev);
    } catch {}
    const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;
    const prevTitle = projectsRef.current.find((p) => p.id === selectedProjectIdRef.current)?.title;
    setProjects([]);
    projectsRef.current = [];
    ++sessionsReqRef.current;
    setSelectedProjectId("");
    selectedProjectIdRef.current = "";
    setSelectedSessionId("");
    setSessions([]);
    // The folder was the previous device's; the project brings its own folder on this one
    cwdRef.current = "";
    setCwd("");
    setShowCwd(false);
    // Code "on another device" that is now the one running it is just local code again
    const dropCodeDev = Boolean(codeDeviceRef.current) && (!isConcreteDevice(newDev) || newDev === codeDeviceRef.current);
    if (dropCodeDev) {
      setCodeDevice("");
      codeDeviceRef.current = "";
    }
    persistCurrentConfig({ device_id: newDev, project_id: "", session_id: "", cwd: "", ...(dropCodeDev ? { source_device_id: "" } : {}) });
    if (isCliAgentMode(executionMode)) {
      // Choosing auto leaves the project to the user: picking one then picks its device
      loadProjectsForMode(executionMode, newDev, isConcreteDevice(newDev) ? prevTitle : undefined);
    }
    // 手机端切换设备只拉该设备的项目和对话，桌面端加载全量历史会话
    void loadConversations(isMobileViewport && isConcreteDevice(newDev) ? newDev : "all");
  };

  // The code device decides whose projects and folders are offered: the picked ones belong to the old one
  const handleCodeDeviceChange = (next: string) => {
    if (configLockedRef.current) return;
    takeOverCascade();
    setCodeDevice(next);
    codeDeviceRef.current = next;
    setProjects([]);
    projectsRef.current = [];
    ++sessionsReqRef.current;
    setSelectedProjectId("");
    selectedProjectIdRef.current = "";
    setSelectedSessionId("");
    setSessions([]);
    cwdRef.current = "";
    setCwd("");
    setShowCwd(false);
    persistCurrentConfig({ source_device_id: next, project_id: "", session_id: "", cwd: "" });
    loadProjectsForMode(executionModeRef.current, selectedDeviceRef.current);
  };

  const handleDeviceChangeRef = useRef(handleDeviceChange);
  const handleCodeDeviceChangeRef = useRef(handleCodeDeviceChange);
  useLayoutEffect(() => {
    handleDeviceChangeRef.current = handleDeviceChange;
    handleCodeDeviceChangeRef.current = handleCodeDeviceChange;
  });
  const stableHandleDeviceChange = useCallback((newDev: string) => handleDeviceChangeRef.current(newDev), []);
  const stableHandleCodeDeviceChange = useCallback((next: string) => handleCodeDeviceChangeRef.current(next), []);

  const handleSelectMode = (mode: ExecutionMode) => {
    if (configLockedRef.current) return;
    takeOverCascade();
    // A session list still loading belongs to the previous mode
    ++sessionsReqRef.current;
    setExecutionMode(mode);
    executionModeRef.current = mode;
    try {
      localStorage.setItem("memento_last_execution_mode", mode);
    } catch {}
    let dev = selectedDevice;
    if (mode !== "ai" && selectedDevice === "ask_only") {
      dev = "auto";
      setSelectedDevice("auto");
    }
    // Default to empty (follow client/CLI config), never force hardcoded model!
    setSelectedModel("");
    setIsCustomModel(false);
    persistCurrentConfig({ execution_mode: mode, model: "", project_id: "", session_id: "" });
    const prevTitle = projectsRef.current.find((p) => p.id === selectedProjectIdRef.current)?.title;
    setSelectedProjectId("");
    selectedProjectIdRef.current = "";
    setSelectedSessionId("");
    setSessions([]);
    loadProjectsForMode(mode, dev, prevTitle);
  };

  const handleSelectSession = useCallback(
    async (sid: string) => {
      takeOverCascade();
      const gen = cascadeGenRef.current;
      const superseded = () => gen !== cascadeGenRef.current;
      // The conversation the session continues in, opened by this page: the URL change that follows is
      // its echo. Without this the page took the new ?id= for a request to open it, reloaded it (an empty
      // conversation's turns) over the session's messages and cut this pick short.
      const openSessionConversation = (id: string) => {
        activeConversationIdRef.current = id;
        openedConvIdRef.current = id;
        lastRestoredIdRef.current = id;
        setActiveConversationId(id);
        replaceAskUrl(hiddenUrlRef, `/ask?id=${id}`);
        setLastAskConversationId(id);
      };
      setSelectedSessionId(sid);
      if (!sid) {
        // A new session in the conversation open here: it lets go of the one it had
        persistCurrentConfig({ session_id: "" });
        if (!activeConversationIdRef.current) {
          startNewChat();
        }
        return;
      }
      // An existing session is continued in its own conversation, which is opened below (found, or made
      // for it). The conversation open here keeps its session, device and folder: writing the picked
      // session into it first tied two conversations to that session, and the picker then showed the
      // other one's title and could open it (seen 2026-11-12: a home-lab chat bound to a website session).
      const targetSession = sessions.find(
        (s) => (s.session_id || s.conversation_id) === sid
      );
      // A session resumes on the device it ran on, in the project's folder there
      const ranOn = targetSession?.device_id ? normalizeDeviceId(targetSession.device_id) : "";
      if (isConcreteDevice(ranOn) && ranOn !== selectedDeviceRef.current) {
        setSelectedDevice(ranOn);
        selectedDeviceRef.current = ranOn;
        const dropCodeDev = ranOn === codeDeviceRef.current;
        if (dropCodeDev) {
          setCodeDevice("");
          codeDeviceRef.current = "";
        }
        const folder = projectPathOn(projectsRef.current.find((p) => p.id === selectedProjectIdRef.current), folderDev(ranOn));
        setCwd(folder);
        setShowCwd(Boolean(folder));
      }
      if (!targetSession) {
        const matchedAskConv = conversations.find(
          (c) => c.config?.session_id === sid || c.id === sid
        );
        if (matchedAskConv) {
          openSessionConversation(matchedAskConv.id);
          loadConversation(matchedAskConv.id);
        }
        return;
      }

      // 先按原生接续；拿到会话真实上下文后，超过阈值的大会话会默认改为智能瘦身，并在横幅里写明原因（见上方的 effect）
      setCompactMode(false);

      let loadedTurns = sessionMessagesToTurns(targetSession.messages || []);
      if (targetSession.conversation_id) {
        try {
          const latest = await fetchLatestSessionMessages(api.getMessages, targetSession.conversation_id);
          // Another session or conversation was picked meanwhile
          if (superseded()) return;
          if (latest.length > 0) loadedTurns = sessionMessagesToTurns(latest);
        } catch (err) {
          console.warn("Failed to load full conversation messages:", err);
        }
      }

      if (superseded()) return;
      detachStream();
      // 优先从已有的 AskConversations 中寻找关联该底层 session 的真正 Ask 会话，避免将 Document ID 误作为 AskConversation ID
      const matchedAskConv = conversations.find(
        (c) => c.config?.session_id === sid || c.id === sid
      );
      const applySessionConversationDetail = (detail: AskConversationDetail): boolean => {
        const detailTurns = (detail.turns || []) as Turn[];
        setHasMoreTurns(Boolean(detail.has_more));
        setTotalTurns(detail.total_turns ?? detailTurns.length);
        const activeRun = detail.active_run;
        if (activeRun && !activeRun.done && !activeRun.cancelled) {
          setEmptyConvId(null);
          turnsRef.current = detailTurns;
          setTurns(detailTurns);
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true);
          void attachRunRef.current?.(
            detail.id,
            activeRun.question || "",
            detailTurns,
            activeRun.images,
            activeRun.started_at,
            activeRun.events,
            activeRun.attachments,
          );
          return true;
        }
        if (detailTurns.length > 0) {
          setEmptyConvId(null);
          turnsRef.current = detailTurns;
          setTurns(detailTurns);
          return true;
        }
        return false;
      };
      if (matchedAskConv) {
        openSessionConversation(matchedAskConv.id);
        try {
          const detail = await api.getAskConversation(matchedAskConv.id, 40);
          if (superseded()) return;
          if (detail) upsertConversationSummary(detail, targetSession.title);
          if (detail?.device_id && detail.device_id !== "auto") {
            setSelectedDevice(normalizeDeviceId(detail.device_id));
          }
          if (detail && applySessionConversationDetail(detail)) return;
        } catch {}
      } else {
        try {
          // The device and folder just switched to the session's (state above is a render behind)
          const ensured = await api.ensureConversationBySession({
            session_id: sid,
            project_id: selectedProjectIdRef.current || undefined,
            execution_mode: executionModeRef.current,
            device_id: selectedDeviceRef.current,
            cwd: cwdRef.current.trim() || undefined,
            limit: 40,
          });
          if (superseded()) return;
          if (ensured && ensured.id) {
            upsertConversationSummary(ensured, targetSession.title);
            openSessionConversation(ensured.id);
            if (ensured.device_id && ensured.device_id !== "auto") {
              setSelectedDevice(normalizeDeviceId(ensured.device_id));
            }
            if (applySessionConversationDetail(ensured)) return;
          }
        } catch (e) {
          console.warn("Failed to ensure conversation by session:", e);
        }
      }
      if (superseded()) return;
      turnsRef.current = [];
      setTurns([]);
      setEmptyConvId(activeConversationIdRef.current || null);
      setSessionPreview({ convId: activeConversationIdRef.current || "", sid, turns: loadedTurns });
    },
    [conversations, folderDev, normalizeDeviceId, sessions, startNewChat, takeOverCascade, upsertConversationSummary, detachStream, loadConversation, persistCurrentConfig, scrollConversationToBottom, setTurns]
  );

  // A conversation that continues a session but has no turns of its own yet (opened from the URL or the
  // history, or the page reloaded) shows the session's latest messages, not the empty welcome. Only the
  // session the conversation itself is bound to: the picker can still show the last one's for a moment.
  const sessionPreviewRunRef = useRef(0);
  useEffect(() => {
    // Anything this depends on changing (turns arriving included) makes a reply still on its way stale
    const run = ++sessionPreviewRunRef.current;
    const convId = activeConversationId;
    const sid = selectedSessionId;
    if (!convId || !sid || streaming || turns.length > 0 || emptyConvId !== convId) return;
    if (sessionPreview?.convId === convId && sessionPreview.sid === sid) return;
    if (conversations.find((c) => c.id === convId)?.config?.session_id !== sid) return;
    const documentId = sessions.find((s) => s.session_id === sid)?.conversation_id;
    if (!documentId) return;
    fetchLatestSessionMessages(api.getMessages, documentId)
      .then((messages) => {
        const preview = sessionMessagesToTurns(messages);
        if (run !== sessionPreviewRunRef.current || turnsRef.current.length > 0 || preview.length === 0) return;
        setSessionPreview({ convId, sid, turns: preview });
      })
      .catch(() => {});
  }, [activeConversationId, selectedSessionId, streaming, turns.length, conversations, sessions, sessionPreview, emptyConvId]);

  // Only the open conversation's, for the session it continues
  const previewTurns =
    sessionPreview &&
    sessionPreview.convId === (activeConversationId || "") &&
    sessionPreview.convId === emptyConvId &&
    sessionPreview.sid === selectedSessionId
      ? sessionPreview.turns
      : NO_TURNS;
  const renderedPreview = useMemo(
    () =>
      previewTurns.map((turn, i) => (
        <AskTurnRow
          key={`preview-${turn.role}-${turn.created_at || ""}-${i}`}
          turn={turn}
          index={i}
          prevUser={turn.role === "assistant" && i > 0 && previewTurns[i - 1]?.role === "user" ? previewTurns[i - 1] : undefined}
          isLast={false}
          isNearEnd={false}
          streaming={false}
          isReconnecting={false}
          selectMode={false}
          selected={false}
          onToggleSelect={NO_OP}
          onSourcesClick={handleSourcesClick}
          onSmartCompactAndRetry={handleSmartCompactAndRetry}
          t={t}
        />
      )),
    [previewTurns, handleSourcesClick, handleSmartCompactAndRetry, t]
  );

  // Sync projects on initial load in agent mode or AI 编排 mode (so AI 编排 can scope memory/blueprints by project)
  useEffect(() => {
    if (!activeConversationId && !isRestoringRef.current && (executionMode === "ai" || isCliAgentMode(executionMode))) {
      if (projects.length === 0) {
        if (executionMode === "ai") {
          api.listProjects().then((list) => {
            if (Array.isArray(list) && list.length > 0) setProjects(list);
          }).catch(() => {});
        } else {
          loadProjectsForMode(executionMode);
        }
      }
    }
  }, [executionMode, activeConversationId, projects.length, loadProjectsForMode]);

  const currentDev = devices.find(
    (d) =>
      d.device_id === selectedDevice ||
      d.id === selectedDevice ||
      d.name === selectedDevice ||
      d.name?.toLowerCase() === selectedDevice?.toLowerCase()
  );
  // ACP agents to offer: the selected device's, or any online device's when the target is picked automatically
  const selectedDeviceAcpAgents = currentDev
    ? currentDev.acp_agents ?? []
    : Array.from(new Set(devices.filter((d) => d.online).flatMap((d) => d.acp_agents ?? [])));
  const isCurrentDevOnline = currentDev
    ? (currentDev.online ?? (currentDev.last_heartbeat ? (Date.now() - new Date(currentDev.last_heartbeat).getTime()) < 180_000 : false))
    : true;
  const onlineDeviceCount = devices.filter((d) => isDeviceOnline(d)).length;
  const prevCurrentDevOnlineRef = useRef<boolean>(isCurrentDevOnline);
  const prevOnlineDeviceCountRef = useRef<number>(onlineDeviceCount);
  useEffect(() => {
    const wasOnline = prevCurrentDevOnlineRef.current;
    const prevOnlineCount = prevOnlineDeviceCountRef.current;
    prevCurrentDevOnlineRef.current = isCurrentDevOnline;
    prevOnlineDeviceCountRef.current = onlineDeviceCount;
    const flippedOnline = (!wasOnline && isCurrentDevOnline) || (prevOnlineCount === 0 && onlineDeviceCount > 0);
    if (flippedOnline) {
      refreshQuotasNowRef.current?.();
      void reloadCapabilitiesRef.current?.(false);
      if (!isRestoringRef.current && projectsRef.current.length === 0) {
        const modeNow = executionModeRef.current;
        if (modeNow === "ai") {
          void api.listProjects().then((list) => {
            if (Array.isArray(list) && list.length > 0) setProjects(list);
          }).catch(() => {});
        } else if (isCliAgentMode(modeNow)) {
          void loadProjectsRef.current?.(modeNow, selectedDeviceRef.current);
        }
      }
    }
  }, [isCurrentDevOnline, onlineDeviceCount, refreshQuotasNowRef]);
  const { placeholderText, compactPlaceholderText } = computeAskPlaceholders({
    executionMode,
    selectedDevice,
    currentDev,
    isZh,
    labels: t.ask,
  });

  // Active question waiting for user input across static turns (merged with live streaming store inside ActiveWaitingQuestionBanner)
  const staticWaitingQuestion = useMemo(() => findWaitingQuestionInTurns(turns), [turns]);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId),
    [conversations, activeConversationId]
  );
  // "Resuming" only for a session picked from the history (ensure-by-session records it as the
  // conversation's origin); one this conversation's own first message started is simply its session
  const sessionPicked = !activeConversationId || activeConversation?.config?.origin_session_id === selectedSessionId;
  const displayConvTitle = useMemo(() => {
    const raw = activeConversation?.title?.trim();
    if (raw && !isJunkSessionTitle(raw) && raw !== t.ask.title) return raw;
    if (selectedSessionId) {
      const boundMatches = !activeConversation || activeConversation.config?.session_id === selectedSessionId;
      if (boundMatches) {
        const matchedSession = sessions.find((s) => (s.session_id || s.conversation_id) === selectedSessionId);
        const sessTitle = matchedSession?.title?.trim();
        if (sessTitle && !isJunkSessionTitle(sessTitle) && sessTitle !== t.ask.title) return sessTitle;
      }
    }
    for (let i = 0; i < turns.length; i++) {
      if (turns[i].role === "user" && turns[i].content?.trim()) {
        const cleaned = turns[i].content
          .replace(/^【用户上传了图片[\s\S]*?提示:[^\n]*\n*/g, "")
          .trim();
        if (cleaned) return cleaned;
      }
    }
    return raw || t.ask.title;
  }, [activeConversation, selectedSessionId, sessions, turns, t.ask.title]);

  useEffect(() => {
    displayConvTitleRef.current = displayConvTitle;
  }, [displayConvTitle]);

  const activeConvAgent = useMemo(() => {
    const fromTurns = inferAgentFromTurns(turns);
    const effectiveMode = effectiveConversationMode(executionMode, fromTurns.mode, activeConversation?.config);
    const effectiveModel = selectedModel || fromTurns.model || activeConversation?.config?.model || "";

    return resolveConversationAgent({
      ...(activeConversation || { id: activeConversationId || "temp", title: displayConvTitle }),
      title: displayConvTitle || activeConversation?.title || "",
      config: {
        ...(activeConversation?.config || {}),
        executionMode: effectiveMode,
        execution_mode: effectiveMode,
        model: effectiveModel,
      },
    } as AskConversationSummary);
  }, [activeConversation, activeConversationId, displayConvTitle, executionMode, selectedModel, turns]);

  const activeConvAgentColor = useMemo(() => agentBrandColor(activeConvAgent), [activeConvAgent]);


  // Reset reverse-progressive window whenever switching to a different conversation
  useEffect(() => {
    if (prevTurnsConvIdRef.current !== activeConversationId) {
      prevTurnsConvIdRef.current = activeConversationId;
      pendingPrependAnchorRef.current = null;
      setVisibleTailCount(initialTailWindow());
    }
  }, [activeConversationId]);

  const visibleTurnStart = selectTurnsMode ? 0 : Math.max(0, turns.length - visibleTailCount);
  const hiddenEarlierCount = visibleTurnStart;

  const expandEarlierLocalTurns = useCallback((step = 12) => {
    const el = chatScrollRef.current;
    if (el) {
      pendingPrependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
    setVisibleTailCount((prev) => prev + step);
  }, []);

  // Keep reading position pinned when earlier turns prepend above the viewport
  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current;
    if (!anchor) return;
    pendingPrependAnchorRef.current = null;
    const el = chatScrollRef.current;
    if (!el) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta;
    }
  }, [visibleTurnStart]);

  // If the initial tail turns are very short and don't fill the viewport yet, automatically reveal more
  useEffect(() => {
    if (hiddenEarlierCount <= 0) return;
    const el = chatScrollRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      if (el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 240) {
        setVisibleTailCount((prev) => prev + 8);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [hiddenEarlierCount, turns.length, activeConversationId]);

  const turnSelectionStoreRef = useRef<TurnSelectionStore | null>(null);
  if (!turnSelectionStoreRef.current) {
    turnSelectionStoreRef.current = new TurnSelectionStore();
  }
  const turnSelectionStore = turnSelectionStoreRef.current;
  useEffect(() => {
    turnSelectionStore.update(selectTurnsMode, selectedTurnIndices);
  }, [turnSelectionStore, selectTurnsMode, selectedTurnIndices]);

  const renderedTurns = useMemo(() => {
    const slice = visibleTurnStart > 0 ? turns.slice(visibleTurnStart) : turns;
    const convKeyPrefix = activeConversationId || "new";
    return slice.map((turn, offset) => {
      const i = visibleTurnStart + offset;
      const prevUser = turn.role === "assistant" && i > 0 && turns[i - 1]?.role === "user" ? turns[i - 1] : undefined;
      const stableKey = `${convKeyPrefix}-${turn.id || (turn.created_at ? `${turn.role}-${turn.created_at}-${i}` : `turn-${i}`)}`;
      const isLast = i === turns.length - 1;
      return (
        <ConnectedAskTurnRow
          key={stableKey}
          selectionStore={turnSelectionStore}
          turn={turn}
          index={i}
          prevUser={prevUser}
          isLast={isLast}
          isNearEnd={i >= turns.length - 3}
          streaming={isLast && streaming}
          isReconnecting={isLast && isReconnecting}
          onToggleSelect={toggleSelectTurn}
          onSourcesClick={handleSourcesClick}
          onSmartCompactAndRetry={handleSmartCompactAndRetry}
          onRetry={handleRetryLastTurn}
          onShareTurn={handleShareAssistantTurn}
          t={t}
        />
      );
    });
  }, [
    activeConversationId,
    turns,
    visibleTurnStart,
    streaming,
    isReconnecting,
    turnSelectionStore,
    handleSourcesClick,
    handleSmartCompactAndRetry,
    handleRetryLastTurn,
    toggleSelectTurn,
    handleShareAssistantTurn,
    t,
  ]);

  const refreshHistoryConversations = useCallback(() => {
    void loadConversations("all", { force: true });
  }, [loadConversations]);

  const handleOpenHistoryTopBar = useCallback(() => {
    setHistoryOpen(true);
  }, []);

  const handleOpenQuotaTopBar = useCallback(() => {
    setQuotaOpen(true);
  }, []);

  const pinDeviceForCwd = useCallback(
    (devId: string, pickedCwd: string) => {
      if (configLockedRef.current) return;
      const clean = pickedCwd.trim();
      setSelectedDevice(devId);
      selectedDeviceRef.current = devId;
      try {
        localStorage.setItem("memento_last_device", devId);
      } catch {}
      ++sessionsReqRef.current;
      setSelectedProjectId("");
      selectedProjectIdRef.current = "";
      setSelectedSessionId("");
      setSessions([]);
      cwdRef.current = clean;
      setCwd(clean);
      setShowCwd(true);
      const dropCodeDev = Boolean(codeDeviceRef.current) && codeDeviceRef.current === devId;
      if (dropCodeDev) {
        setCodeDevice("");
        codeDeviceRef.current = "";
      }
      persistCurrentConfig({
        device_id: devId,
        project_id: "",
        session_id: "",
        cwd: clean,
        ...(dropCodeDev ? { source_device_id: "" } : {}),
      });
      if (isCliAgentMode(executionModeRef.current)) {
        void loadProjectsRef.current?.(executionModeRef.current, devId);
      }
    },
    [persistCurrentConfig],
  );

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
    () => ({
      projects,
      selectedProjectId,
      selectedProjectIdRef,
      selectedProjectTitle,
    }),
    [projects, selectedProjectId, selectedProjectTitle],
  );

  const toolbeltSessionState = useMemo(
    () => ({
      sessions,
      selectedSessionId,
      loadingSessions,
      sessionsReqRef,
      conversations,
      activeConversation,
    }),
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

  const handleOpenFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, [fileInputRef]);

  const handleFocusMobileCollapse = useCallback(() => {
    setIsConfigCollapsed(true);
  }, []);

  const handleCompactAiNow = useCallback(async () => {
    const cid = activeConversationIdRef.current;
    if (!cid || isCompactingAi || streamingRef.current) return;
    setIsCompactingAi(true);
    setAiCompactSavedText(null);
    try {
      const res = await api.compactAskConversation(cid, 4);
      if (res.stats) {
        setAiContext(res.stats);
      }
      if (res.compacted) {
        const beforeK = (res.before_tokens / 1000).toFixed(1);
        const afterK = (res.after_tokens / 1000).toFixed(1);
        setAiCompactSavedText(isZh ? `已压缩 ${beforeK}k → ${afterK}k` : `Compacted ${beforeK}k → ${afterK}k`);
        showInAppToast(
          isZh ? "上下文已压缩" : "Context compacted",
          isZh ? `已提炼前 ${res.compacted_turns ?? 0} 条对话（${beforeK}k → ${afterK}k）` : `${beforeK}k → ${afterK}k tokens`,
        );
      } else {
        showInAppToast(
          isZh ? "暂无需压缩" : "No compaction needed",
          res.reason || (isZh ? "当前上下文仍在轻量化范围内" : "Context is already compact"),
        );
      }
    } catch (e) {
      showInAppToast(isZh ? "压缩失败" : "Compaction failed", e instanceof Error ? e.message : String(e));
    } finally {
      setIsCompactingAi(false);
    }
  }, [isCompactingAi, isZh]);

  const handleResetAiCheckpoint = useCallback(async () => {
    const cid = activeConversationIdRef.current;
    if (!cid || isCompactingAi || streamingRef.current) return;
    try {
      await api.resetAskConversationCompact(cid);
      setAiContext((prev) =>
        prev
          ? {
              ...prev,
              has_checkpoint: false,
              checkpoint_summary: "",
              compacted_turns: 0,
              estimated_tokens: prev.raw_tokens ?? prev.estimated_tokens,
            }
          : null,
      );
      setAiCompactSavedText(null);
      showInAppToast(isZh ? "已清除压缩快照" : "Checkpoint cleared", isZh ? "后续对话将重新基于原始上下文计算" : "History context reset");
    } catch (e) {
      showInAppToast(isZh ? "操作失败" : "Failed", e instanceof Error ? e.message : String(e));
    }
  }, [isCompactingAi, isZh]);

  const handleWarmupAsk = useCallback(() => {
    if (!warmedAskRef.current) {
      warmedAskRef.current = true;
      api.warmupAsk().catch(() => {});
    }
  }, []);

  // Git Diff Reviewer, Hidden Turn Checkpoints & Cross-Agent Handoff derived state

  const gitTarget = useMemo(
    () => gitReviewTarget({ codeDevice, selectedDevice, cwd, conversation: activeConversation, devices }),
    [codeDevice, selectedDevice, cwd, activeConversation, devices],
  );
  const { deviceId: effectiveGitDevice, deviceName: effectiveGitDeviceName, cwd: effectiveGitCwd, canReview: canReviewGit } = gitTarget;

  const handoffOrigin = useMemo<ConversationHandoffOrigin | null>(() => {
    const raw = activeConversation?.config?.handoff_from as ConversationHandoffOrigin | undefined;
    return raw && raw.conversation_id ? raw : null;
  }, [activeConversation]);

  useEffect(() => {
    const onOpenDiff = (e: Event) => {
      const detail = (e as CustomEvent<OpenGitDiffEventDetail>).detail || null;
      setGitDiffInit(detail);
      setGitDiffOpen(true);
    };
    window.addEventListener(GIT_DIFF_OPEN_EVENT, onOpenDiff);
    return () => window.removeEventListener(GIT_DIFF_OPEN_EVENT, onOpenDiff);
  }, []);

  const handleOpenGitDiffTopBar = useCallback(() => {
    setGitDiffInit(null);
    setGitDiffOpen(true);
  }, []);

  const handleOpenHandoffTopBar = useCallback(() => {
    setHandoffOpen(true);
  }, []);

  const handleSendGitReviewComments = useCallback(
    (prompt: string) => {
      if (!prompt.trim()) return;
      if (streamingRef.current) {
        sendFollowUp(prompt, []);
      } else {
        void sendWithTextRef.current(prompt);
      }
    },
    [sendFollowUp],
  );

  const handleInThreadProviderSwitch = useCallback(
    async (opts: {
      targetMode: string;
      targetDeviceId?: string;
      targetModel?: string;
      targetEffort?: string;
      instruction?: string;
      autoSend: boolean;
    }) => {
      const nextMode = opts.targetMode as ExecutionMode;
      setExecutionMode(nextMode);
      if (opts.targetDeviceId) setSelectedDevice(opts.targetDeviceId);
      setSelectedModel(opts.targetModel || "");
      setSelectedEffort(opts.targetEffort || "");
      // Clear incompatible previous provider session_id on the client; server preserves per-provider sessions and injects portable context.
      setSelectedSessionId("");
      persistCurrentConfig({
        execution_mode: nextMode,
        ...(opts.targetDeviceId ? { device_id: opts.targetDeviceId } : {}),
        model: opts.targetModel || "",
        effort: opts.targetEffort || "",
        session_id: "",
      });
      showInAppToast(
        isZh ? "已在当前对话切换智能体" : "Switched agent in this thread",
        isZh
          ? `已切换至 ${handoffModeLabel(nextMode, true)}，下一条消息自动携带前序上下文`
          : `Switched to ${handoffModeLabel(nextMode, false)} with portable context`,
      );
      if (opts.instruction) {
        if (opts.autoSend) {
          setTimeout(() => {
            void sendWithTextRef.current(opts.instruction!);
          }, 80);
        } else {
          composerRef.current?.setValue(opts.instruction);
          composerRef.current?.focus();
        }
      } else {
        composerRef.current?.focus();
      }
    },
    [persistCurrentConfig, isZh],
  );

  // Desktop snapshots from the Electron global shortcut / tray land in the composer
  useDesktopSnapshots({ setAttachedImages, composerRef, isZh });

  const handleHandoffCreated = useCallback(
    async (res: ConversationHandoffResponse, autoSend: boolean) => {
      const newConv = res.conversation;
      if (!newConv?.id) return;
      invalidateApiCache("/api/ask/conversations");
      void loadConversations("all");
      await loadConversation(newConv.id, { force: true });
      if (autoSend && res.handoff_prompt) {
        setTimeout(() => {
          void sendWithTextRef.current(res.handoff_prompt);
        }, 100);
      } else if (res.handoff_prompt) {
        composerRef.current?.setValue(res.handoff_prompt);
        composerRef.current?.focus();
      }
      showInAppToast(
        isZh ? "已创建跨智能体移交会话" : "Handoff conversation created",
        isZh
          ? `已交接至 ${handoffModeLabel(newConv.execution_mode, true)}，原对话保持完整`
          : `Handed off to ${handoffModeLabel(newConv.execution_mode, false)}`,
      );
    },
    [loadConversations, loadConversation, isZh],
  );

  return (
    <div className="w-full flex h-full rounded-none border-0 bg-[var(--aurora-bg)] overflow-hidden relative">
      {/* 离线状态全局浮动感知胶囊 */}
      <OfflineCapsule offline={isOffline} recovered={offlineRecovered} />

      {/* 主对话区与输入控制台（容器查询锚点：按中栏自身宽度动态调节留白，三栏不挤压） */}
      <div className="ask-center-pane flex-1 flex flex-col h-full min-w-0 overflow-hidden relative bg-transparent">
        {/* 对话区顶部 Bar */}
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

        {/* 中栏消息滚动列表 */}
        <div className="relative flex-1 min-h-0 flex flex-col">
          <div
            ref={chatScrollRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (askCache) {
                askCache.scrollTop = el.scrollTop;
              }
              const st = el.scrollTop;
              const prevTop = lastScrollTopRef.current;
              lastScrollTopRef.current = st;
              const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
              const shouldShow = dist > 180;
              if (shouldShow !== showScrollBottomRef.current) {
                showScrollBottomRef.current = shouldShow;
                setShowScrollBottom(shouldShow);
              }
              // Away from the bottom only when the user moved it (wheel/touch, or the view went up: scrollbar,
              // keys); our own scrolls only go down, and content growing doesn't scroll at all.
              if (dist < 20) {
                userScrolledAwayRef.current = false;
              } else if (dist > 80 && (isUserInteractingRef.current || st < prevTop - 2)) {
                userScrolledAwayRef.current = true;
              }
              // Reveal earlier already-fetched turns seamlessly as the user scrolls toward the top
              if (
                hiddenEarlierCount > 0 &&
                st < 1000 &&
                !pendingPrependAnchorRef.current &&
                (userScrolledAwayRef.current || isUserInteractingRef.current || st < prevTop - 2)
              ) {
                expandEarlierLocalTurns(12);
              }
            }}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchCancel}
            onWheel={handleWheel}
            className="flex-1 overflow-y-auto ask-gutter-x pt-1.5 pb-2 sm:pt-4 sm:pb-2 select-text"
            style={{
              overscrollBehaviorY: "contain",
              touchAction: "pan-y",
              userSelect: "text",
              WebkitUserSelect: "text",
            }}
          >
          <div className="ask-content-column space-y-2 sm:space-y-4 select-text" style={{ userSelect: "text", WebkitUserSelect: "text" }}>

      {handoffOrigin && (
        <div
          className="px-3 py-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex flex-wrap items-center justify-between gap-2 text-[12px]"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Icon name="arrow_right" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
            <span className="text-[var(--aurora-fg2)] truncate">
              {isZh
                ? `移交自《${handoffOrigin.title || "前序会话"}》（${handoffModeLabel(handoffOrigin.execution_mode, true)}）`
                : `Handed off from "${handoffOrigin.title || "Previous thread"}" (${handoffModeLabel(handoffOrigin.execution_mode, false)})`}
            </span>
          </div>
          <button
            type="button"
            onClick={() => openFromHistory(handoffOrigin.conversation_id)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-semibold text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] cursor-pointer shrink-0"
            style={{ border: "1px solid color-mix(in srgb, var(--aurora-accent) 28%, transparent)" }}
          >
            <Icon name="arrow_left" size={11.5} />
            <span>{isZh ? "返回原会话" : "Open source"}</span>
          </button>
        </div>
      )}

      {turns.length === 0 && previewTurns.length === 0 && <AskEmptyState onPick={(q) => sendWithText(q)} />}

      {previewTurns.length > 0 && (
        <div className="flex flex-col gap-2 sm:gap-4 max-w-full min-w-0">
          <div className="text-center text-xs text-[var(--aurora-fg4)] py-1">
            {isZh ? `会话最近 ${previewTurns.length} 条消息（仅供查看，不算在本对话里）` : `The session's latest ${previewTurns.length} messages (preview only, not part of this conversation)`}
          </div>
          {renderedPreview}
          {turns.length > 0 && <div className="border-t border-[var(--aurora-border)] my-1" />}
        </div>
      )}

      {/* Conversation turns list */}
      <div className="flex flex-col gap-2 sm:gap-4 max-w-full min-w-0">
        {hiddenEarlierCount > 0 && (
          <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
            <button
              type="button"
              onClick={() => expandEarlierLocalTurns(16)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "6px 14px",
                borderRadius: 16,
                fontSize: 12,
                color: "var(--aurora-fg2)",
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                cursor: "pointer",
                transition: "all 0.15s ease",
              }}
            >
              <Icon name="clock" size={13} />
              <span>
                {isZh
                  ? `展开更早消息 (上方还有 ${hiddenEarlierCount + Math.max(0, totalTurns - turns.length)} 条)`
                  : `Show earlier messages (${hiddenEarlierCount + Math.max(0, totalTurns - turns.length)} more)`}
              </span>
            </button>
          </div>
        )}
        {hiddenEarlierCount === 0 && hasMoreTurns && (
          <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
            <button
              type="button"
              onClick={loadAllHistoryTurns}
              disabled={loadingMoreTurns}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12px] text-[var(--aurora-fg2)] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors enabled:cursor-pointer enabled:hover:border-[var(--aurora-accent)] enabled:hover:text-[var(--aurora-accent)] disabled:cursor-default disabled:opacity-70"
            >
              {loadingMoreTurns ? (
                <>
                  <Icon name="refresh" size={13} className="animate-spin" />
                  <span>{isZh ? "正在加载更早历史..." : "Loading earlier history..."}</span>
                </>
              ) : (
                <>
                  <Icon name="clock" size={13} />
                  <span>
                    {isZh
                      ? `加载更早的历史记录 (${totalTurns > turns.length ? `${totalTurns - turns.length} 条` : "全部"})`
                      : `Load earlier history (${totalTurns > turns.length ? `${totalTurns - turns.length} more` : "all"})`}
                  </span>
                </>
              )}
            </button>
          </div>
        )}
        {renderedTurns}
        <ActiveStreamingTurnBubble
          store={streamingTurnStoreRef.current}
          index={staticTurns.length}
          isReconnecting={isReconnecting}
          prevUserCreatedAt={
            staticTurns.length > 0 && staticTurns[staticTurns.length - 1]?.role === "user"
              ? staticTurns[staticTurns.length - 1].created_at
              : undefined
          }
          prevUserContent={
            staticTurns.length > 0 && staticTurns[staticTurns.length - 1]?.role === "user"
              ? staticTurns[staticTurns.length - 1].content
              : undefined
          }
          onSourcesClick={handleSourcesClick}
          onSmartCompactAndRetry={handleSmartCompactAndRetry}
          onShareTurn={handleShareAssistantTurn}
          pendingFollowUps={sentFollowUpTexts}
          t={t}
        />
      </div>
    </div>
    <div ref={bottomRef} style={{ height: 1, minHeight: 1, overflow: "hidden", pointerEvents: "none" }} />
  </div>
    {/* 回到底部悬浮快捷键 */}
    {showScrollBottom && turns.length > 0 && (
      <button
        type="button"
        onClick={() => {
          userScrolledAwayRef.current = false;
          isUserInteractingRef.current = false;
          chatScrollRef.current?.scrollTo({ top: chatScrollRef.current.scrollHeight, behavior: "smooth" });
        }}
        className="absolute bottom-4 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold shadow-xl transition-all transform hover:scale-105 cursor-pointer"
        style={{
          right: "var(--ask-gutter, 16px)",
          background: "var(--aurora-surface-solid)",
          border: "1px solid var(--aurora-border-strong)",
          color: "var(--aurora-accent)",
          boxShadow: "0 4px 16px rgba(0,0,0,0.16)",
        }}
      >
        <Icon name="arrow_down" size={13} />
        <span>{streaming ? (isZh ? "最新输出" : "Latest") : (isZh ? "回到底部" : "Bottom")}</span>
      </button>
    )}
  </div>

  {/* 多选消息分享操作栏 */}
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

  {/* 中栏底部交互控制台：实体底栏（不透出下方文字），与左侧边栏和主画布背景一致 */}
    <footer
      data-ask-footer="true"
      className="shrink-0 ask-gutter-x pt-1.5 sm:pt-2 bg-[var(--aurora-bg)]"
      style={{
        ["--ask-kb-offset" as string]: `${viewportBottomOffset}px`,
        paddingBottom: viewportBottomOffset > 0
          ? `${viewportBottomOffset + 4}px`
          : "max(0.625rem, calc(env(safe-area-inset-bottom, 0px) + 0.375rem))",
        transition: "padding-bottom 0.15s cubic-bezier(0.16, 1, 0.3, 1)",
      }}
    >
      <div className="ask-content-column min-w-0" style={{ boxSizing: "border-box" }}>
        <div
          className="ask-footer-card px-2 py-2 sm:px-3.5 sm:py-2.5"
          style={{
            background: isDraggingOver ? "var(--aurora-accent-soft)" : "var(--aurora-surface-solid)",
            ...(isDraggingOver
              ? {
                  border: "2px dashed var(--aurora-accent)",
                  boxShadow: "0 0 24px color-mix(in srgb, var(--aurora-accent) 25%, transparent)",
                }
              : undefined),
            borderRadius: 16,
            maxWidth: "100%",
            width: "100%",
            minWidth: 0,
            boxSizing: "border-box",
            transition: "border 0.2s ease, background 0.2s ease, box-shadow 0.2s ease",
            position: "relative",
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = "copy";
            if (!isDraggingOver) setIsDraggingOver(true);
          }}
          onDragEnter={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDraggingOver(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
              setIsDraggingOver(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDraggingOver(false);
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              void addFiles(e.dataTransfer.files);
            }
          }}
        >
          {/* Drag and Drop Active Overlay */}
          {isDraggingOver && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                borderRadius: 15,
                background: "var(--aurora-accent-soft)",
                backdropFilter: "blur(3px)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                zIndex: 40,
                pointerEvents: "none",
                color: "var(--aurora-accent)",
                fontWeight: 600,
                fontSize: 13.5,
              }}
            >
              <Icon name="paperclip" size={18} />
              <span>{isZh ? "释放鼠标以附加文件（图片、音频、视频、文档等）" : "Drop files to attach (images, audio, video, documents…)"}</span>
            </div>
          )}
            {/* Settings and the session context above the input: capped and scrolled inside, so they don't
                squeeze the reply above down to a strip (expanded, they took 500px of a 900px window). Background
                tasks, follow-ups and the input box come after, always in view. Tighter with the phone keyboard up. */}
            <div
              className="ask-footer-extras"
              style={{
                // Expanded on purpose, the settings show whole (min(36dvh, 400px) cut them in half under the session
                // context, 11-16). The context's message list scrolls in its own 170px; this is only a backstop so
                // the reply keeps most of the screen, tighter with the phone keyboard up.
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
                /* Collapsed Summary Pill Bar */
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
                {/* Agent Mode Selector Toolbelt with Collapse button */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    marginBottom: 8,
                    minWidth: 0,
                    maxWidth: "100%",
                    boxSizing: "border-box",
                  }}
                >
                  <div
                    className="no-scrollbar"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      overflowX: "auto",
                      maxWidth: "calc(100% - 75px)",
                      flex: 1,
                      paddingBottom: 2,
                      scrollbarWidth: "none",
                      WebkitOverflowScrolling: "touch",
                      touchAction: "pan-x",
                      overscrollBehaviorX: "contain",
                      minWidth: 0,
                    }}
                  >
                    {[
                      { id: "ai" as const, label: t.ask.modeAi || "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" },
                      { id: "claude" as const, label: t.ask.modeClaude || "Claude Code", brandId: "claude_code", color: "#D97757" },
                      { id: "codex" as const, label: t.ask.modeCodex || "Codex", brandId: "codex", color: "#10A37F" },
                      { id: "antigravity" as const, label: t.ask.modeAntigravity || "Antigravity", brandId: "antigravity", color: "#3186FF" },
                      { id: "workbuddy" as const, label: "WorkBuddy", brandId: "workbuddy", color: "#0EC7A8" },
                      // ACP agents this device has (OpenCode, Gemini CLI, Cursor, Kiro, Copilot CLI)
                      ...acpModesFor(selectedDeviceAcpAgents, executionMode).map((m) => ({ id: m.id, label: m.label, icon: "sparkles" as const, brandId: undefined, color: m.color })),
                      { id: "shell" as const, label: t.ask.modeShell || "Shell 终端", icon: "terminal" as const, color: "#38BDF8" },
                    ].filter((m) => !configLocked || m.id === executionMode).map((m) => {
                      const isSelected = executionMode === m.id;
                      const qSummary = getModeQuotaSummary(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => handleSelectMode(m.id)}
                          disabled={configLocked}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5.5,
                            background: isSelected ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                            border: "1px solid",
                            borderColor: isSelected ? `color-mix(in srgb, ${m.color} 45%, transparent)` : "transparent",
                            borderRadius: 8,
                            padding: "3.5px 9px",
                            fontSize: 11.5,
                            fontWeight: isSelected ? 600 : 500,
                            color: isSelected ? m.color : "var(--aurora-fg2)",
                            cursor: configLocked ? "default" : "pointer",
                            transition: "all 0.15s ease",
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          {m.brandId ? (
                            <BrandMark id={m.brandId} size={13.5} colored={isSelected} tint={isSelected ? undefined : "var(--aurora-fg3)"} />
                          ) : (
                            <Icon name={m.icon || "sparkles"} size={12.5} style={{ color: isSelected ? m.color : "var(--aurora-fg3)" }} />
                          )}
                          <span>{m.label}</span>
                          {qSummary && (
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 600,
                                padding: "0.5px 4.5px",
                                borderRadius: 4,
                                background: isSelected ? "var(--aurora-surface-solid)" : "var(--aurora-surface)",
                                color: isSelected ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {qSummary.label}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Collapse button */}
                  <button
                    type="button"
                    onClick={toggleConfigCollapsed}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-border)",
                      borderRadius: 8,
                      padding: "3px 8px",
                      color: "var(--aurora-fg3)",
                      fontSize: 11.5,
                      fontWeight: 500,
                      cursor: "pointer",
                      flexShrink: 0,
                      transition: "all 0.15s ease",
                    }}
                    aria-label={isZh ? "收起配置面板，释放聊天区域" : "Collapse configuration panel"}
                  >
                    <Icon name="chevron_up" size={12} />
                    <span>{isZh ? "收起" : "Collapse"}</span>
                  </button>
                </div>

            {/* A started conversation keeps its agent, device, project and session: say so, and where to go for others */}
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

            {/* Device & environment toolbelt */}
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

            {/* Active Resume Session Banner & Historical Context Preview */}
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

            {/* Voice Recording Active Banner */}
            {isRecordingVoice && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "4px 12px",
                  marginBottom: 6,
                  borderRadius: 10,
                  background: "rgba(239, 68, 68, 0.1)",
                  border: "1px solid rgba(239, 68, 68, 0.3)",
                  fontSize: 11.5,
                  color: "#ef4444",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span className="w-2 h-2 rounded-full bg-[#ef4444] animate-ping" />
                  <span style={{ fontWeight: 600 }}>{isZh ? "正在听…实时转写中" : "Listening & transcribing..."}</span>
                </div>
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#ef4444",
                    cursor: "pointer",
                    fontSize: 11,
                    fontWeight: 600,
                  }}
                >
                  {isZh ? "完成倾听" : "Done"}
                </button>
              </div>
            )}

            {/* Speech Hint Floating Pill */}
            <SpeechHintPill speechHint={speechHint} onDismiss={clearSpeechHint} />

            {/* What the run still waits on: background tasks keep it going after the reply is written */}
            <BackgroundTasksBanner streaming={streaming} backgroundTasks={backgroundTasks} isZh={isZh} />

            {/* Follow-ups sent while the reply runs */}
            {/* Delivered ones show in the reply instead (AssistantBubble), not here */}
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

            {/* Attached images & general files preview list */}
            <AttachedImagesPreview
              attachedImages={attachedImages}
              attachedFiles={attachedFiles}
              isZh={isZh}
              onRemove={removeAttachedImage}
              onRemoveFile={removeAttachedFile}
              onRetryFile={retryAttachedFile}
            />

            {/* Active Waiting Question Sticky Banner (subscribes to live streaming store + static turns) */}
            <ActiveWaitingQuestionBanner
              store={streamingTurnStoreRef.current}
              staticWaitingQuestion={staticWaitingQuestion}
              isZh={isZh}
              bottomRef={bottomRef}
            />

            {/* AI 编排 live context budget & manual compaction bar */}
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

            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              onChange={handleFileChange}
            />

            {/* Isolated Composer: typing & auto-height stay local so AskPage never re-renders per keystroke */}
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
          </div>
        </div>
      </footer>
    </div>

      {/* AI Subscription Quotas Popover */}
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

      {/* Conversation Share Modal (Single & Multiple with Multi-Platform Publishing Hub) */}
      {shareModalOpen && (
        <ShareModal
          open={shareModalOpen}
          onClose={closeShareModal}
          kind="conversation"
          targetId={shareTargetId}
          title={shareTitle}
          content={shareContent}
          initialTab={shareInitialTab}
        />
      )}

      {/* Built-in Line-by-Line Diff Reviewer, Turn Checkpoint Revert & One-Click Commit/Push/PR */}
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} isZh={isZh} />
      {gitDiffOpen && (
        <GitDiffDrawer
          open={gitDiffOpen}
          onClose={() => setGitDiffOpen(false)}
          deviceId={effectiveGitDevice}
          deviceName={effectiveGitDeviceName}
          cwd={
            (typeof conversations.find((c) => c.id === activeConversationId)?.config?.worktree_path === "string"
              ? String(conversations.find((c) => c.id === activeConversationId)?.config?.worktree_path)
              : "") || effectiveGitCwd
          }
          conversationId={activeConversationId}
          turns={turns as Array<{ role: string; task_id?: string; toolCalls?: Array<{ result?: { task_id?: string } }> }>}
          worktreePath={
            typeof conversations.find((c) => c.id === activeConversationId)?.config?.worktree_path === "string"
              ? String(conversations.find((c) => c.id === activeConversationId)?.config?.worktree_path)
              : null
          }
          worktreeBranch={
            typeof conversations.find((c) => c.id === activeConversationId)?.config?.worktree_branch === "string"
              ? String(conversations.find((c) => c.id === activeConversationId)?.config?.worktree_branch)
              : null
          }
          worktreeRepo={
            typeof conversations.find((c) => c.id === activeConversationId)?.config?.worktree_repo === "string"
              ? String(conversations.find((c) => c.id === activeConversationId)?.config?.worktree_repo)
              : null
          }
          initialScope={gitDiffInit}
          onSendReviewComments={handleSendGitReviewComments}
          onRewound={(keepTurns) => {
            setTurns((prev) => prev.slice(0, keepTurns));
            setSelectedSessionId("");
            if (activeConversationId) {
              invalidateApiCache(`/api/ask/conversations/${activeConversationId}`);
              void loadConversation(activeConversationId, { force: true });
            }
            void loadConversations(undefined, { force: true });
          }}
          onWorktreeChanged={() => {
            setWorktreeMode(false);
            if (activeConversationId) {
              invalidateApiCache(`/api/ask/conversations/${activeConversationId}`);
              void loadConversation(activeConversationId, { force: true });
            }
            void loadConversations(undefined, { force: true });
          }}
          isZh={isZh}
        />
      )}

      {/* Explicit Cross-Agent Mid-Thread Handoff Modal */}
      {handoffOpen && (
        <HandoffModal
          open={handoffOpen}
          onClose={() => setHandoffOpen(false)}
          conversationId={activeConversationId}
          conversationTitle={displayConvTitle}
          currentMode={executionMode}
          currentDeviceId={selectedDevice}
          cwd={effectiveGitCwd}
          devices={devices}
          onHandoffCreated={(res, autoSend) => void handleHandoffCreated(res, autoSend)}
          onInThreadSwitch={(opts) => void handleInThreadProviderSwitch(opts)}
          isZh={isZh}
        />
      )}

      {/* History Drawer Overlay & Sidebar (Isolated with React.memo to prevent streaming re-render lag) */}
      {historyOpen && (
        <HistoryDrawer
          open={historyOpen}
          onClose={closeHistory}
          conversations={conversations}
          activeConversationId={activeConversationId}
          selectedDevice={selectedDevice}
          devices={devices}
          projects={projects}
          onSelectConversation={openFromHistory}
          onStartNewChat={startNewChat}
          onDeleteConversation={deleteConversation}
          onRenameConversation={renameConversation}
          onTogglePinConversation={togglePinConversation}
          onOpenSingleShare={openSingleShare}
          onOpenBatchShare={shareFromHistory}
          onPrefetchTurns={prefetchConversationTurns}
          onFilterDeviceChange={handleHistoryFilterDeviceChange}
          onRefreshConversations={refreshHistoryConversations}
          isZh={isZh}
          t={t}
          runningConversationIds={runningConversationIds}
        />
      )}

      {/* Sources Drawer Overlay & Sidebar */}
      {sourcesOpen && <SourcesDrawer sources={selectedSources} onClose={() => setSourcesOpen(false)} />}

      {/* 栏 3: 右侧媒体独立视窗 (桌面端并列第三栏，移动端滑出全屏抽屉) */}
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
