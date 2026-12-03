"use client";

import { ShortcutsDialog } from "@/components/ask/ShortcutsDialog";
import { ACP_MODES, acpModesFor, isCliAgentMode } from "@/lib/ask/agent-modes";
import { PERMISSION_MODE_OPTIONS, defaultPermissionMode, normalizePermissionMode, permissionModeLabel, rememberPermissionMode, supportsPermissionModes, type PermissionMode } from "@/lib/ask/permission-mode";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { getApiBase, authFetch, api, forgetRunStatus, DeviceSummary, AskConversationSummary, ProjectSummary, seedApiEtagCache, invalidateApiCache, type AgentQuotasResponse, type AskConversationDetail } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Btn } from "@/components/aurora/primitives";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { MediaInspectorProvider, useMediaInspectorActions } from "@/components/viewers/MediaInspectorContext";
import { ToolCallItem } from "@/components/ExecutionCard";
import { mergeTaskEvent, type TaskEvent } from "@memento/core";

const MediaInspectorPanel = dynamic(
  () => import("@/components/viewers/MediaInspectorPanel").then((m) => m.MediaInspectorPanel),
  { ssr: false }
);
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


import type { AgentCapabilities, ConversationHandoffOrigin, ConversationHandoffResponse, SessionResumeCost } from "@/lib/api-client";
import { GIT_DIFF_OPEN_EVENT, handoffModeLabel, type OpenGitDiffEventDetail } from "@/lib/ask/git-review";
import { AssistantBubble, UserBubble } from "@/components/ask/bubbles";
import { HistoryDrawer, resolveConversationAgent } from "@/components/ask/HistoryDrawer";
import { SourcesDrawer } from "@/components/ask/SourcesDrawer";
import { SessionResumeBanner } from "@/components/ask/SessionResumeBanner";
import AiContextBar from "@/components/ask/AiContextBar";
import { OfflineCapsule } from "@/components/ask/StatusCapsules";
import { AskTopBar } from "@/components/ask/AskTopBar";
import { AskEmptyState } from "@/components/ask/AskEmptyState";
import { ActiveStreamingTurnBubble, ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import { AskComposer, type AskComposerHandle } from "@/components/ask/AskComposer";
import {
  AttachedImagesPreview,
  BackgroundTasksBanner,
  SpeechHintPill,
  WaitingQuestionBanner,
} from "@/components/ask/AskInputBanners";
import { MultiSelectShareBar } from "@/components/ask/MultiSelectShareBar";
import { useMobileKeyboardOffset } from "@/hooks/useMobileKeyboardOffset";
import { downloadConversationMarkdown } from "@/lib/ask/export-markdown";
import {
  fetchLatestSessionMessages,
  formatContextTokens,
  isJunkSessionTitle,
  sessionMessagesToTurns,
  type AgentSessionItem,
} from "@/lib/ask/sessions";
import { CONVERSATIONS_CACHE_KEY, CachedAskState, FALLBACK_AGENT_MODELS, LocalConvSnapshot, QUOTAS_CACHE_KEY, conversationTurnsCache, getCachedConversations, getCachedProjects, getCachedSessions, getImmediateCapabilities, getLocalCachedQuotas, getLocalConvSnapshot, isUuidOrHash, prefetchConversationTurns, resolveSafeProjectName, saveCachedProjects, saveCachedSessions, saveCapabilitiesCache, saveLocalConvSnapshot, saveToRecentConvTurnsCache, clearLocalConvSnapshot, forgetConversation } from "@/lib/ask/cache";
import { modelLimitLabel, modelLimitOf, modelQuotaOf } from "@/lib/ask/model-limits";
import { startDevicePolling } from "@/lib/ask/device-polling";
import { conversationConfigLocked } from "@/lib/ask/config-lock";
import { cleanProjectPath, homeDeviceOf, isConcreteDevice, isDeviceOnline, pathWithin, projectPathOn } from "@/lib/ask/devices";
import { isLiveConnected, onLiveEvent } from "@/lib/live-events";
import { AGENT_TOOL_ID, type Cascade, cascadeOf, configHas, usableDevice } from "@/lib/ask/cascade";
import { type FollowUp, nextMessage, requeue, steerableTaskId } from "@/lib/ask/followups";
import { AiContextStats, ExecutionMode, RunCursor, Source, Turn, TurnCompactionNotice, compressImageToDataUrl, interruptibleSleep, mergeFinishedTurns, normalizeEpochMs, normalizeIsoTimestamp, turnsChanged } from "@/lib/ask/turns";
import {
  formatLiveActivityProgressStep,
  formatLiveActivityTaskEvent,
  formatLiveActivityToolStep,
  sanitizeLiveActivityStep,
  type LiveActivityAction,
} from "@/lib/ask/live-activity";









// The session picker shows the latest few messages as a preview and loads the full conversation on pick
const SESSION_PICKER_LIST = { messagesPerSession: 5, artifacts: false };
const NO_TURNS: Turn[] = [];
/** Conversations deleted in this page's lifetime: no list fetched later brings them back (see loadConversations). */
const deletedConversationIds = new Set<string>();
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

function AskPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const idParam = searchParams.get("id");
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
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      const id = (window as unknown as { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback(run, { timeout: 220 });
      return () => {
        (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(id);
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
  const [attachedImages, setAttachedImages] = useState<
    Array<{ id: string; name: string; dataUrl: string; size: number }>
  >([]);
  const attachedImagesRef = useRef(attachedImages);
  attachedImagesRef.current = attachedImages;
  const [isDraggingOver, setIsDraggingOver] = useState<boolean>(false);
  const viewportBottomOffset = useMobileKeyboardOffset();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPasteTimeRef = useRef<number>(0);
  const recentPastedFingerprintsRef = useRef<Map<string, number>>(new Map());
  const warmedAskRef = useRef<boolean>(false);
  const lastScrollTopRef = useRef<number>(0);

  const addFilesAsImages = useCallback(async (files: FileList | File[] | null, isPaste = false) => {
    if (!files || files.length === 0) return;
    const now = Date.now();
    const newImgs: Array<{ id: string; name: string; dataUrl: string; size: number }> = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith("image/")) continue;
      if (isPaste) {
        const fp = `${file.name || "image.png"}_${file.size}_${file.lastModified || 0}`;
        const lastSeen = recentPastedFingerprintsRef.current.get(fp) || 0;
        if (now - lastSeen < 1500) continue;
        recentPastedFingerprintsRef.current.set(fp, now);
      }
      try {
        const dataUrl = await compressImageToDataUrl(file);
        newImgs.push({ id: crypto.randomUUID(), name: file.name || "image.png", dataUrl, size: file.size });
      } catch (err) {
        console.error("Failed to compress image:", err);
      }
    }
    if (newImgs.length > 0) {
      setAttachedImages((prev) => {
        const existingUrls = new Set(prev.map((img) => img.dataUrl));
        const toAdd = newImgs.filter((img) => !existingUrls.has(img.dataUrl));
        return [...prev, ...toAdd];
      });
    }
  }, []);

  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    await addFilesAsImages(e.target.files, false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [addFilesAsImages]);

  const removeAttachedImage = useCallback((id: string) => {
    setAttachedImages((prev) => prev.filter((img) => img.id !== id));
  }, []);

  const handlePaste = useCallback(async (e: React.ClipboardEvent | ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    // 提取所有图片 items
    const rawImageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) rawImageFiles.push(file);
      }
    }
    if (rawImageFiles.length === 0) return;

    // 防抖：600ms 内忽略原生与合成事件的重复交叉触发
    const now = Date.now();
    if (now - lastPasteTimeRef.current < 600) {
      e.preventDefault();
      return;
    }
    lastPasteTimeRef.current = now;
    e.preventDefault();

    // 剪贴板常对单次截图同时生成多种格式（如 image/png 与 image/jpeg/bmp/tiff）或同尺寸多项
    // 若单次粘贴包含多个图片项，去重尺寸完全相同或默认同名项，优先保留首个无损 PNG 避免重复产生两张图片
    const filteredFiles: File[] = [];
    const seenSizes = new Set<number>();
    for (const f of rawImageFiles) {
      if (seenSizes.has(f.size)) continue;
      seenSizes.add(f.size);
      filteredFiles.push(f);
    }
    const imageFiles = filteredFiles.length > 1 && rawImageFiles.some(f => f.name === "image.png")
      ? [filteredFiles.find(f => f.type === "image/png") || filteredFiles[0]]
      : filteredFiles;

    const newImgs: Array<{ id: string; name: string; dataUrl: string; size: number }> = [];
    const seenDataUrls = new Set<string>();
    for (const file of imageFiles) {
      const fp = `${file.name || "image.png"}_${file.size}_${file.lastModified || 0}`;
      const lastSeen = recentPastedFingerprintsRef.current.get(fp) || 0;
      if (now - lastSeen < 1500) continue;
      recentPastedFingerprintsRef.current.set(fp, now);
      try {
        const dataUrl = await compressImageToDataUrl(file);
        if (seenDataUrls.has(dataUrl)) continue;
        seenDataUrls.add(dataUrl);
        newImgs.push({
          id: crypto.randomUUID(),
          name: file.name || "pasted_image.png",
          dataUrl,
          size: file.size,
        });
      } catch (err) {
        console.error("Failed to process pasted image:", err);
      }
    }

    if (newImgs.length > 0) {
      setAttachedImages((prev) => {
        const existingUrls = new Set(prev.map((img) => img.dataUrl));
        const toAdd = newImgs.filter((img) => !existingUrls.has(img.dataUrl));
        return [...prev, ...toAdd];
      });
    }
  }, []);

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      // 若焦点在输入框/文本域内，已有 GhostInput 自身的 onPaste 处理，避免冒泡至 window 二次触发
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.defaultPrevented || !askShown()) return;

      const items = e.clipboardData?.items;
      if (!items) return;
      let hasImage = false;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith("image/")) {
          hasImage = true;
          break;
        }
      }
      if (hasImage) {
        handlePaste(e);
      }
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handlePaste]);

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
  const folderDev = (dev: string) => (codeDeviceRef.current && isConcreteDevice(dev) ? codeDeviceRef.current : dev);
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
  const [isOffline, setIsOffline] = useState<boolean>(false);
  const [offlineRecovered, setOfflineRecovered] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOffline = () => {
      setIsOffline(true);
      setOfflineRecovered(false);
      triggerHapticFeedback(20);
    };
    const handleOnline = () => {
      setIsOffline(false);
      setOfflineRecovered(true);
      triggerHapticFeedback(12);
      setTimeout(() => setOfflineRecovered(false), 2500);
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  const [showScrollBottom, setShowScrollBottom] = useState<boolean>(false);
  const showScrollBottomRef = useRef<boolean>(false);
  const [quotaOpen, setQuotaOpen] = useState<boolean>(false);
  const [quotasData, setQuotasData] = useState<AgentQuotasResponse | null>(() => askCache?.quotasData || getLocalCachedQuotas(initSnap?.selectedDevice || selectedDevice));
  const [shareModalOpen, setShareModalOpen] = useState<boolean>(false);
  const [shareTargetId, setShareTargetId] = useState<string>("");
  const [shareTitle, setShareTitle] = useState<string>("");
  const [shareContent, setShareContent] = useState<string>("");
  const [shareInitialTab, setShareInitialTab] = useState<"link" | "publish">("link");
  const [selectTurnsMode, setSelectTurnsMode] = useState<boolean>(false);
  const [selectedTurnIndices, setSelectedTurnIndices] = useState<number[]>([]);

  const { conversationActiveTool, conversationRecentTools } = useMemo(() => {
    const active = executionMode;
    const recent: string[] = [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      const calls = turn.toolCalls || (turn as any).tool_calls || [];
      for (let j = calls.length - 1; j >= 0; j--) {
        const call = calls[j];
        if (!call) continue;
        const b = (
          (call.args as any)?.binary ||
          (call as any).binary ||
          (call as any).call?.binary ||
          (call as any).result?.binary ||
          ""
        ).toLowerCase();
        const name = (call.name || (call as any).call?.name || "").toLowerCase();
        if (b.includes("claude") || name === "claude") recent.push("claude_code");
        else if (b.includes("codex") || name === "codex") recent.push("codex");
        else if (b.includes("agy") || b.includes("antigravity") || name === "antigravity") recent.push("antigravity");
        else if (b.includes("workbuddy") || name === "workbuddy") recent.push("workbuddy");
      }
    }
    return {
      conversationActiveTool: active,
      conversationRecentTools: recent,
    };
  }, [executionMode, turns]);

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

  useEffect(() => {
    let cancelled = false;
    // Switching devices shows that device's last numbers (or none) until fresh ones arrive
    setQuotasData(getLocalCachedQuotas(selectedDevice));
    const fetchQuotas = async (force = false) => {
      if (!force && typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!force && typeof window !== "undefined" && !window.location.pathname.startsWith("/ask")) return;
      try {
        const res = await api.getAgentQuotas(selectedDevice);
        if (!cancelled && res) {
          setQuotasData(res);
          try {
            const k = isConcreteDevice(selectedDevice) ? `${QUOTAS_CACHE_KEY}_${selectedDevice}` : QUOTAS_CACHE_KEY;
            localStorage.setItem(k, JSON.stringify(res));
          } catch {}
        }
      } catch {
        // ignore
      }
    };
    void fetchQuotas(true);
    const interval = setInterval(() => void fetchQuotas(false), 60_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [selectedDevice]);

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
  const currentModelQuota = useMemo(() => modelQuotaOf(quotasData, executionMode, quotaModelId), [quotasData, executionMode, quotaModelId]);

  const getModeQuotaSummary = (mode: ExecutionMode): { label: string; percent?: number; isPro?: boolean } | null => {
    if (mode === executionMode && currentModelQuota?.perModel && currentModelQuota.percent != null) {
      return { label: `${Math.round(currentModelQuota.percent)}%`, percent: currentModelQuota.percent, isPro: true };
    }
    if (mode === "antigravity") {
      const agy = quotasData?.tools?.antigravity;
      return {
        label: agy?.remaining_percent != null ? `${Math.round(agy.remaining_percent)}%` : "可用",
        percent: agy?.remaining_percent != null ? agy.remaining_percent : undefined,
        isPro: true,
      };
    }
    if (mode === "claude") {
      const c = quotasData?.tools?.claude_code;
      return {
        label: c?.remaining_percent != null ? `${Math.round(c.remaining_percent)}%` : (c?.tier || "PRO"),
        percent: c?.remaining_percent != null ? c.remaining_percent : undefined,
        isPro: (c?.tier || "PRO").toUpperCase().includes("PRO"),
      };
    }
    if (mode === "codex") {
      const cx = quotasData?.tools?.codex;
      return {
        label: cx?.tier || (cx?.plan_name ? cx.plan_name.replace("ChatGPT ", "") : "PLUS"),
        percent: cx?.remaining_percent != null ? cx.remaining_percent : undefined,
        isPro: (cx?.tier || "PRO").toUpperCase().includes("PRO") || (cx?.tier || "").toUpperCase().includes("PLUS"),
      };
    }
    if (mode === "workbuddy") {
      const wb = quotasData?.tools?.workbuddy;
      return {
        label: wb?.tier || "CN",
        percent: wb?.remaining_percent != null ? wb.remaining_percent : undefined,
        isPro: true,
      };
    }
    return null;
  };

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

  const openSingleShare = useCallback((convId: string, title?: string) => {
    setShareTargetId(convId);
    setShareTitle(title || (isZh ? "对话分享" : "Conversation Share"));
    setShareModalOpen(true);
  }, [isZh]);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollSettleTimersRef = useRef<NodeJS.Timeout[]>([]);
  const pendingScrollToBottomRef = useRef<boolean>(false);
  const lastStreamActivityRef = useRef<number>(Date.now());
  // Drops the connection the run's stream is read from (a dead one): its follower reconnects from the last frame
  const kickStreamRef = useRef<(() => void) | null>(null);
  const lastWakeAtRef = useRef<number>(0);

  // 用户主动交互与手势防冲突状态跟踪（彻底消除移动端手势对抗与滑动阻滞）
  const isUserInteractingRef = useRef<boolean>(false);
  const touchInteractionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userScrolledAwayRef = useRef<boolean>(false);

  const scrollRafRef = useRef<number>(0);

  const scrollConversationToBottom = useCallback((instant = true, force = false) => {
    // 1. 如果用户正在手动滑动/触摸屏幕，且不是用户显式指令（如点击回到底部/发送消息），绝不抢夺滚动权
    if (!force && isUserInteractingRef.current) {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      scrollSettleTimersRef.current = [];
      if (scrollRafRef.current) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
      return;
    }

    if (force) {
      userScrolledAwayRef.current = false;
      isUserInteractingRef.current = false;
    }

    scrollSettleTimersRef.current.forEach(clearTimeout);
    scrollSettleTimersRef.current = [];
    if (scrollRafRef.current) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = 0;
    }

    const doScroll = () => {
      if (!force && isUserInteractingRef.current) {
        scrollSettleTimersRef.current.forEach(clearTimeout);
        scrollSettleTimersRef.current = [];
        return;
      }
      const el = chatScrollRef.current;
      if (!el) return;
      const maxTop = el.scrollHeight - el.clientHeight;
      if (maxTop > 0 && maxTop - el.scrollTop > 1) {
        el.scrollTop = el.scrollHeight;
        if (askCache) {
          askCache.scrollTop = el.scrollTop;
        }
      }
    };

    // Single rAF after layout commit (avoids forcing 9x synchronous full-tree reflows on long conversations);
    // subsequent height changes (images, syntax highlighting, tool cards) are tracked by the ResizeObserver.
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      doScroll();
    });

    // One lightweight fallback for environments where async content settles without resizing the observed wrapper
    const timer = setTimeout(() => {
      if (!force && isUserInteractingRef.current) return;
      doScroll();
    }, 120);
    scrollSettleTimersRef.current.push(timer);
  }, []);

  // 组件卸载时清理定时器
  useEffect(() => {
    return () => {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      if (scrollRafRef.current) {
        cancelAnimationFrame(scrollRafRef.current);
      }
      if (touchInteractionTimeoutRef.current) {
        clearTimeout(touchInteractionTimeoutRef.current);
      }
    };
  }, []);

  // When returning from another menu (e.g. /memory, /inbox, /daily, /profile) back to AI Deacon: the
  // page stayed mounted, hidden, which lost the list's scroll position. Restore it before it's drawn.
  useRouteShown(() => {
    // The conversation it opened meanwhile (a new chat's run naming its own), unless the way back
    // names one
    const hiddenUrl = hiddenUrlRef.current;
    hiddenUrlRef.current = null;
    const back = new URLSearchParams(window.location.search);
    if (hiddenUrl && !back.has("id") && !back.has("q")) window.history.replaceState(null, "", hiddenUrl);
    // What went on meanwhile (a run started elsewhere, replies saved) is the watchdog's check
    window.dispatchEvent(new Event("memento_wake_stream"));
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

  // RAF-batched streaming: accumulate updates, flush once per frame
  const turnsRef = useRef<Turn[]>([]);
  const rafIdRef = useRef<number>(0);
  const turnsDirtyRef = useRef(false);

  // Stop showing the run this page follows (the run itself goes on): its stream's frames, its
  // end-of-stream bookkeeping and a frame still waiting to be drawn all stay off the screen.
  const detachStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (rafIdRef.current) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
    turnsDirtyRef.current = false;
    streamingRef.current = false;
    streamingTurnStoreRef.current.set(null);
    setStreaming(false);
    setIsReconnecting(false);
    if (askCache) {
      askCache.streaming = false;
      askCache.activeRun = null;
    }
  }, []);

  const [historyFilterDevice, setHistoryFilterDevice] = useState<boolean>(false);

  // Load conversation list
  const loadConversations = useCallback(async (filterDev?: string, opts?: { force?: boolean }) => {
    try {
      // 桌面/网页端默认加载全量历史会话 ("all")，由抽屉内置的高性能 filter 进行设备级瞬时切换
      const devToQuery = filterDev !== undefined ? filterDev : "all";
      const list = await api.listAskConversations(
        devToQuery,
        500,
        undefined,
        opts?.force ? { skipCache: true, timeoutMs: 8_000 } : undefined,
      );
      // A list fetched around a delete can still carry the deleted one (another api replica's cache, a
      // request already on its way): it never comes back
      const safeList = (list || []).filter((c) => !deletedConversationIds.has(c.id));
      setConversations(safeList);
      try {
        localStorage.setItem(CONVERSATIONS_CACHE_KEY, JSON.stringify(safeList.slice(0, 500)));
      } catch {}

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
          (window as any).requestIdleCallback(prefetchRecent, { timeout: 3000 });
        } else {
          setTimeout(prefetchRecent, 1500);
        }
      }
    } catch (e) {
      console.error("Failed to load ask conversations:", e);
    }
  }, []);

  // Keep the local conversations list synchronized whenever a single conversation is loaded or created
  // (e.g. via ensure-by-session or direct URL open), so TopBar / Banner / HistoryDrawer never show stale or fallback titles.
  const upsertConversationSummary = useCallback((detail: AskConversationDetail, fallbackTitle?: string) => {
    if (!detail?.id) return;
    const rawTitle = (detail.title || "").trim();
    const resolvedTitle =
      (!isJunkSessionTitle(rawTitle) ? rawTitle : undefined) ||
      (!isJunkSessionTitle(fallbackTitle) ? fallbackTitle?.trim() : undefined) ||
      rawTitle;
    setConversations((prev) => {
      const idx = prev.findIndex((c) => c.id === detail.id);
      const mergedConfig = {
        ...(idx >= 0 ? prev[idx].config : undefined),
        ...(detail.config || {}),
        ...(detail.execution_mode ? { execution_mode: detail.execution_mode } : {}),
        ...(detail.project_id ? { project_id: detail.project_id } : {}),
        ...(detail.session_id ? { session_id: detail.session_id } : {}),
        ...(detail.device_id ? { device_id: detail.device_id } : {}),
        ...(detail.cwd ? { cwd: detail.cwd } : {}),
      };
      if (idx >= 0) {
        const cur = prev[idx];
        const nextTitle = resolvedTitle || cur.title;
        const nextUpdated = detail.updated_at ?? cur.updated_at;
        const nextCount = detail.total_turns ?? detail.turns?.length ?? cur.message_count;
        if (
          cur.title === nextTitle &&
          cur.updated_at === nextUpdated &&
          cur.message_count === nextCount &&
          cur.project_title === (detail.project_title ?? cur.project_title) &&
          cur.config?.session_id === mergedConfig.session_id
        ) {
          return prev;
        }
        const next = prev.slice();
        next[idx] = {
          ...cur,
          title: nextTitle,
          device_id: detail.device_id ?? cur.device_id,
          project_id: detail.project_id ?? cur.project_id,
          project_title: detail.project_title ?? cur.project_title,
          cwd: detail.cwd ?? cur.cwd,
          config: mergedConfig,
          updated_at: nextUpdated,
          message_count: nextCount,
        };
        return next;
      }
      const added: AskConversationSummary = {
        id: detail.id,
        title: resolvedTitle || "",
        created_at: detail.created_at ?? new Date().toISOString(),
        updated_at: detail.updated_at ?? new Date().toISOString(),
        device_id: detail.device_id ?? null,
        project_id: detail.project_id ?? null,
        project_title: detail.project_title ?? null,
        cwd: detail.cwd ?? null,
        config: mergedConfig,
        message_count: detail.total_turns ?? detail.turns?.length ?? 0,
      };
      return [added, ...prev];
    });
  }, []);

  const handleHistoryFilterDeviceChange = useCallback((filterCurrent: boolean) => {
    setHistoryFilterDevice(filterCurrent);
  }, []);

  // Declared further down; loadConversation reaches it through this ref.
  const attachRunRef = useRef<((convId: string, question: string, baseTurns: Turn[], runImages?: string[]) => Promise<void>) | null>(null);

  const pendingConfigPatchRef = useRef<{ convId: string; patch: Record<string, any> } | null>(null);
  // Helper to persist updated configuration for current conversation if one is active
  const persistCurrentConfig = useCallback((patch: Record<string, any>) => {
    const convId = activeConversationIdRef.current;
    if (!convId || isRestoringRef.current) return;
    const normalizedPatch: Record<string, any> = { ...patch };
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
              ...(patch.device_id ? { device_id: patch.device_id } : {}),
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
    (devStr?: string | null) => {
      if (!devStr || devStr === "auto" || devStr === "ask_only" || devStr === "all") return devStr || "auto";
      const clean = devStr
        .trim()
        .replace(/\s*\([^)]*\)\s*$/, "")
        .replace(/\.local$/i, "")
        .toLowerCase();
      // The current list, also for callbacks created before it arrived
      const found = devicesRef.current.find(
        (d) =>
          d.device_id === devStr ||
          d.id === devStr ||
          d.name === devStr ||
          d.name?.toLowerCase() === clean ||
          d.name
            ?.replace(/\s*\([^)]*\)\s*$/, "")
            .replace(/\.local$/i, "")
            .toLowerCase() === clean
      );
      return found ? found.device_id : devStr;
    },
    []
  );

  // Defensive extraction helper to infer executionMode, model, effort, project, session, cwd, device from turns
  const inferConfigFromTurns = useCallback((turnsList: Turn[]) => {
    const res: {
      executionMode?: ExecutionMode;
      deviceId?: string;
      cwd?: string;
      projectId?: string;
      sessionId?: string;
      model?: string;
      effort?: string;
    } = {};

    for (let i = turnsList.length - 1; i >= 0; i--) {
      const turn = turnsList[i];
      const calls = turn.toolCalls || (turn as any).tool_calls || [];
      for (let j = calls.length - 1; j >= 0; j--) {
        const call = calls[j];
        if (!call) continue;

        let args: Record<string, any> = {};
        if (typeof call.args === "object" && call.args !== null) {
          args = call.args as Record<string, any>;
        } else if (typeof call.args === "string") {
          try { args = JSON.parse(call.args); } catch {}
        }

        let resObj: Record<string, any> = {};
        if (typeof call.result === "object" && call.result !== null) {
          resObj = call.result as Record<string, any>;
        } else if (typeof call.result === "string") {
          try { resObj = JSON.parse(call.result); } catch {}
        }

        let callObj: Record<string, any> = {};
        if (typeof (call as any).call === "object" && (call as any).call !== null) {
          callObj = (call as any).call as Record<string, any>;
        }

        const binary = (
          (args.binary as string) ||
          ((call as any).binary as string) ||
          (callObj.binary as string) ||
          (resObj.binary as string) ||
          ""
        ).toLowerCase().trim();

        const action = (
          (resObj.action as string) ||
          (args.action as string) ||
          (call.name === "run_on_device" ? "shell" : call.name) ||
          ""
        ).toLowerCase().trim();

        const name = (call.name || callObj.name || "").toLowerCase().trim();
        const cmd = (
          (args.command as string) ||
          (args.prompt as string) ||
          (callObj.command as string) ||
          ((call as any).command as string) ||
          ""
        ).toLowerCase().trim();

        let detectedMode: ExecutionMode | undefined;
        if (binary.includes("claude") || name === "claude" || cmd.includes("[claude")) {
          detectedMode = "claude";
        } else if (binary.includes("codex") || name === "codex" || cmd.includes("[codex")) {
          detectedMode = "codex";
        } else if (binary.includes("agy") || binary.includes("antigravity") || name === "antigravity" || cmd.includes("[antigravity") || cmd.includes("[agy")) {
          detectedMode = "antigravity";
        } else if (binary.includes("workbuddy") || name === "workbuddy" || cmd.includes("[workbuddy")) {
          detectedMode = "workbuddy";
        } else if (action === "shell" || ["bash", "sh", "zsh"].includes(binary) || cmd.includes("[shell")) {
          detectedMode = "shell";
        }

        if (detectedMode && !res.executionMode) {
          res.executionMode = detectedMode;
        }

        const pid = (args.project_id as string) || (callObj.project_id as string) || (resObj.project_id as string);
        if (pid && !res.projectId) {
          res.projectId = String(pid);
        }

        const sid = (resObj.session_id as string) || (args.session_id as string) || (callObj.session_id as string);
        if (sid && !res.sessionId) {
          res.sessionId = String(sid);
        }

        const mod = (args.model as string) || (callObj.model as string);
        if (mod && !res.model) {
          res.model = String(mod);
        }

        const eff = (args.effort as string) || (callObj.effort as string);
        if (eff && !res.effort) {
          res.effort = String(eff);
        }

        const tcCwd = (args.cwd as string) || (callObj.cwd as string);
        if (tcCwd && !res.cwd) {
          res.cwd = String(tcCwd);
        }

        const devCandidates = [
          resObj.device_id as string,
          resObj.device_name as string,
          call.device_name,
          args.device_id as string,
          callObj.device_name as string,
        ];
        for (const cand of devCandidates) {
          const trimmed = typeof cand === "string" ? cand.trim() : "";
          if (trimmed && !["auto", "ask_only", "all"].includes(trimmed.toLowerCase())) {
            if (!res.deviceId) {
              res.deviceId = trimmed;
            }
            break;
          }
        }

        if (res.executionMode && res.sessionId && res.projectId && res.deviceId) {
          return res;
        }
      }
    }
    return res;
  }, []);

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

  // A conversation's device, cwd, mode, model and effort, then its project and session with the lists
  // they are picked from. `gen` is the restore that owns the cascade: once the user or another
  // conversation takes it over, nothing more is written.
  const restoreCascade = useCallback(
    async (data: AskConversationDetail, loadedTurns: Turn[], gen: number) => {
      const stale = () => gen !== cascadeGenRef.current;
      const cfg = data.config || {};
      let targetDev = data.device_id || cfg.device_id || "";
      let targetCwd = data.cwd || cfg.cwd || "";
      let targetMode = ((data.execution_mode || cfg.execution_mode || "ai") as ExecutionMode);
      // "" model / effort means the CLI's own default: never replaced by what earlier turns used
      const targetModel = data.model ?? cfg.model ?? "";
      const targetEffort = data.effort ?? cfg.effort ?? "";
      let targetProjId = data.project_id || cfg.project_id || "";
      let targetSessionId = data.session_id || cfg.session_id || "";

      // Defensive infer if returned mode was generic "ai" or deviceId/cwd/sessionId was missing/'auto'
      const needsInfer =
        targetMode === "ai" ||
        !targetMode ||
        !targetDev ||
        targetDev === "auto" ||
        !targetProjId ||
        !targetSessionId ||
        !targetCwd;
      if (needsInfer) {
        const inferred = inferConfigFromTurns(loadedTurns);
        const prevMode = targetMode;
        const prevDev = targetDev;
        if ((targetMode === "ai" || !targetMode) && inferred.executionMode) targetMode = inferred.executionMode;
        // A project / session the server has an answer for ("" too: the user cleared it) isn't guessed again
        if (!targetProjId && inferred.projectId && !configHas(cfg, "project_id")) targetProjId = inferred.projectId;
        if (!targetSessionId && inferred.sessionId && !configHas(cfg, "session_id")) targetSessionId = inferred.sessionId;
        if (!targetCwd && inferred.cwd) targetCwd = inferred.cwd;
        if ((!targetDev || targetDev === "auto") && inferred.deviceId) targetDev = inferred.deviceId;

        // Persist inferred configuration back to server DB if repaired
        if (targetMode !== prevMode || (targetDev && targetDev !== "auto" && targetDev !== prevDev)) {
          api.updateAskConversation(data.id, {
            execution_mode: targetMode,
            // Unknown isn't saved as "": that would read as "cleared by the user"
            ...(targetProjId ? { project_id: targetProjId } : {}),
            ...(targetSessionId ? { session_id: targetSessionId } : {}),
            model: targetModel,
            effort: targetEffort,
            cwd: targetCwd,
            device_id: targetDev,
          }).catch(() => {});
        }
      }

      setExecutionMode(targetMode);
      executionModeRef.current = targetMode;
      setSelectedModel(targetModel);
      const immCaps = getImmediateCapabilities(targetMode, targetDev);
      const isKnown = Boolean(
        !targetModel
        || immCaps?.models?.some((m) => m.id === targetModel)
        || FALLBACK_AGENT_MODELS[targetMode]?.some((m) => m.id === targetModel)
        || /^(gemini-|claude-|gpt-|o[134]|pro$|flash|opus|sonnet|haiku|fable)/i.test(targetModel)
      );
      setIsCustomModel(!isKnown);
      setSelectedEffort(targetEffort);
      setPermissionMode(normalizePermissionMode(data.permission_mode ?? cfg.permission_mode));

      const isWorktree = Boolean(data.worktree ?? cfg.worktree ?? false);
      setWorktreeMode(isWorktree);
      const rawCodeDev = String(data.source_device_id ?? cfg.source_device_id ?? "");
      const restoredCodeDev = rawCodeDev ? normalizeDeviceId(rawCodeDev) : "";
      setCodeDevice(restoredCodeDev);
      codeDeviceRef.current = restoredCodeDev;

      setCompactMode(false);
      setAiContext(data.ai_context ?? null);
      setAiCompactSavedText(null);

      const incomingProjTitle = data.project_title || "";
      if (incomingProjTitle && !isUuidOrHash(incomingProjTitle)) {
        setSelectedProjectTitle(incomingProjTitle);
        selectedProjectTitleRef.current = incomingProjTitle;
      }

      // A device that isn't registered any more is auto: the session's device is picked below. Before the
      // device list has arrived that can't be told, so wait for it (only then)
      if (isConcreteDevice(targetDev) && devicesRef.current.length === 0 && devicesLoadedRef.current) {
        await devicesLoadedRef.current;
        if (stale()) return;
      }
      const devToUse = usableDevice(normalizeDeviceId(targetDev) || "auto", devicesRef.current);
      setSelectedDevice(devToUse);
      selectedDeviceRef.current = devToUse;
      if (targetCwd) {
        setCwd(targetCwd);
        setShowCwd(true);
      } else {
        setCwd("");
      }

      const hasMore = Boolean(data.has_more);
      const total = data.total_turns ?? loadedTurns.length;
      const snapshot = (projectId: string) =>
        saveLocalConvSnapshot({
          id: data.id,
          turns: loadedTurns,
          executionMode: targetMode,
          selectedModel: targetModel,
          selectedEffort: targetEffort,
          cwd: targetCwd,
          selectedDevice: devToUse,
          selectedProjectId: projectId,
          selectedProjectTitle: incomingProjTitle || selectedProjectTitleRef.current,
          selectedSessionId: targetSessionId,
          worktreeMode: isWorktree,
          codeDevice: restoredCodeDev,
          hasMoreTurns: hasMore,
          totalTurns: total,
          etag: data._etag,
          convDetail: data,
        });
      snapshot(targetProjId);

      const clearProjectAndSession = (sessionId: string) => {
        setSelectedProjectId("");
        selectedProjectIdRef.current = "";
        setSessions([]);
        setSelectedSessionId(sessionId);
      };

      const toolId = AGENT_TOOL_ID[targetMode];
      if (!toolId) {
        setProjects([]);
        clearProjectAndSession("");
        return;
      }
      try {
        const devForQuery = isConcreteDevice(devToUse) ? devToUse : undefined;
        const projTicket = ++projectsReqRef.current;
        const sessTicket = ++sessionsReqRef.current;
        // 0ms instant hydration from this device's cache
        setProjects(getCachedProjects(toolId, devForQuery));
        setSelectedProjectId(targetProjId);
        selectedProjectIdRef.current = targetProjId;
        setSessions(targetProjId ? getCachedSessions(targetProjId, devForQuery) : []);
        setSelectedSessionId(targetSessionId);
        let projList = await api.listProjects(toolId, devForQuery);
        if (stale() || projTicket !== projectsReqRef.current) return;
        if (targetProjId && (!projList || !projList.some((p) => p.id === targetProjId))) {
          try {
            const single = await api.getProject(targetProjId);
            if (stale()) return;
            if (single && single.id) {
              projList = [...(projList || []), single];
              if (single.title && !isUuidOrHash(single.title)) {
                setSelectedProjectTitle(single.title);
                selectedProjectTitleRef.current = single.title;
              }
            }
          } catch {}
        }
        const projs = projList || [];
        setProjects(projs);
        saveCachedProjects(toolId, devForQuery, projs);

        let matchedProj = targetProjId ? projs.find((p) => p.id === targetProjId) : undefined;
        if (!matchedProj && targetCwd) {
          const cleanCwd = targetCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
          const folderName = cleanCwd.split("/").filter(Boolean).pop();
          matchedProj = projs.find((p) => {
            if (!p.source_path) return false;
            const sp = p.source_path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
            if (sp === cleanCwd) return true;
            if (sp.endsWith(cleanCwd) || cleanCwd.endsWith(sp)) return true;
            if (sp.includes(cleanCwd) || cleanCwd.includes(sp)) return true;
            if (folderName && (p.title?.toLowerCase() === folderName || p.slug?.toLowerCase() === folderName)) return true;
            return false;
          });
        }

        if (matchedProj && matchedProj.title && !isUuidOrHash(matchedProj.title)) {
          setSelectedProjectTitle(matchedProj.title);
          selectedProjectTitleRef.current = matchedProj.title;
        }

        const effectiveProjId = matchedProj ? matchedProj.id : targetProjId;
        if (!effectiveProjId) {
          clearProjectAndSession(targetSessionId);
          return;
        }
        setSelectedProjectId(effectiveProjId);
        selectedProjectIdRef.current = effectiveProjId;
        if (effectiveProjId !== targetProjId) snapshot(effectiveProjId);
        const cachedSess = getCachedSessions(effectiveProjId, devForQuery);
        setSessions(cachedSess);
        setLoadingSessions(cachedSess.length === 0);
        try {
          const res = await api.getProjectConversations(effectiveProjId, 0, 50, "desc", devForQuery, SESSION_PICKER_LIST);
          if (stale() || sessTicket !== sessionsReqRef.current) return;
          const sessList = res?.sessions || [];
          setSessions(sessList);
          saveCachedSessions(effectiveProjId, devForQuery, sessList);
          setSelectedSessionId(targetSessionId);
          // A conversation saved without a device runs where its session ran
          const ranOn = sessList.find((x) => (x.session_id || x.conversation_id) === targetSessionId)?.device_id;
          const pinned = ranOn ? normalizeDeviceId(ranOn) : "";
          if (!devForQuery && isConcreteDevice(pinned)) {
            setSelectedDevice(pinned);
            selectedDeviceRef.current = pinned;
            const folder = targetCwd || projectPathOn(matchedProj, folderDev(pinned));
            if (folder) {
              setCwd(folder);
              setShowCwd(true);
            }
            api.updateAskConversation(data.id, { device_id: pinned, ...(folder ? { cwd: folder } : {}) }).catch(() => {});
          }
        } catch (e) {
          if (stale() || sessTicket !== sessionsReqRef.current) return;
          console.error("Failed to restore project sessions:", e);
          setSessions([]);
          setSelectedSessionId(targetSessionId);
        } finally {
          if (sessTicket === sessionsReqRef.current) setLoadingSessions(false);
        }
      } catch (e) {
        if (stale()) return;
        console.error("Failed to load projects for mode:", e);
        setProjects([]);
        clearProjectAndSession(targetSessionId);
      }
    },
    [inferConfigFromTurns, normalizeDeviceId]
  );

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
    try {
      // 若指定了 force，或者在流式运行中切换到了不同会话：立即断开前端对当前旧会话的流式监听，释放前端主线程
      if (options?.force || (streamingRef.current && isSwitchingDifferentConv)) {
        invalidateApiCache(`/api/ask/conversations/${id}`);
        // Only this page's view of the old run ends; the run goes on and is picked up again when opened.
        // (Signalling a wake here made the watchdog and the runs monitor reopen the old conversation.)
        detachStream();
      }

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

      // Concurrently query active run status and conversation turns for instant presentation
      const [runInfo, data] = await Promise.all([
        api
          .getAskRunStatus(id)
          .then((s) => s.run)
          .catch(() => null),
        api.getAskConversation(id, limitToUse),
      ]);
      // Another conversation (or a new chat) was opened meanwhile: this reply is for nothing on screen
      if (lastRestoredIdRef.current !== id) return;
      upsertConversationSummary(data);
      activeConversationIdRef.current = data.id;
      setActiveConversationId(data.id);
      replaceAskUrl(hiddenUrlRef, `/ask?id=${data.id}`);
      try {
        localStorage.setItem("memento_last_ask_conv_id", data.id);
      } catch {}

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
        attachRunRef.current?.(data.id, runInfo.question || "", loadedTurns, runInfo.images);
      } else {
        streamingRef.current = false;
        setStreaming(false);
        if (askCache) {
          askCache.streaming = false;
          askCache.activeRun = null;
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

  // Load earlier history for long conversation (Cursor Pagination)
  const loadEarlierHistoryTurns = useCallback(async () => {
    const currentId = activeConversationIdRef.current;
    if (!currentId || loadingMoreTurns) return;
    setLoadingMoreTurns(true);
    try {
      const scrollEl = chatScrollRef.current;
      const prevScrollHeight = scrollEl?.scrollHeight || 0;
      const prevScrollTop = scrollEl?.scrollTop || 0;

      // 找到当前前端已有轮次的最早 index
      const earliestTurn = turnsRef.current[0] as any;
      const beforeIndex = typeof earliestTurn?.index === "number"
        ? earliestTurn.index
        : Math.max(0, (totalTurns || turnsRef.current.length) - turnsRef.current.length);

      if (beforeIndex <= 0) {
        setHasMoreTurns(false);
        return;
      }

      const data = await api.getAskConversation(currentId, 40, { before: beforeIndex });
      if (data.id === activeConversationIdRef.current && Array.isArray(data.turns) && data.turns.length > 0) {
        const newTurns = [...data.turns, ...turnsRef.current];
        turnsRef.current = newTurns;
        setTurns(newTurns);
        setVisibleTailCount((prev) => prev + data.turns.length);
        setHasMoreTurns(Boolean(data.has_more));
        if (data.total_turns) setTotalTurns(data.total_turns);

        requestAnimationFrame(() => {
          if (scrollEl) {
            const newScrollHeight = scrollEl.scrollHeight;
            scrollEl.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight);
          }
        });
      } else {
        setHasMoreTurns(false);
      }
    } catch (e) {
      console.error("Failed to load earlier history turns:", e);
    } finally {
      setLoadingMoreTurns(false);
    }
  }, [loadingMoreTurns, totalTurns, setTurns]);
  const loadAllHistoryTurns = loadEarlierHistoryTurns;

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
    try {
      localStorage.removeItem("memento_last_ask_conv_id");
    } catch {}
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

  const handleExportMarkdown = useCallback(() => {
    if (!turns || turns.length === 0) return;
    const activeConv = conversations.find((c) => c.id === activeConversationIdRef.current);
    const title = activeConv?.title || (turns[0]?.content ? turns[0].content.trim().slice(0, 30) : "Memento 执行研报");
    downloadConversationMarkdown(turns, { title, executionMode, selectedDevice });
  }, [turns, conversations, executionMode, selectedDevice]);

  // Rename conversation
  const renameConversation = useCallback(
    async (id: string, newTitle: string) => {
      const trimmed = newTitle.trim();
      if (!trimmed) {
        return;
      }
      try {
        await api.updateAskConversation(id, { title: trimmed });
        setConversations((prev) =>
          prev.map((c) => (c.id === id ? { ...c, title: trimmed } : c))
        );
      } catch (err) {
        console.error("Failed to rename conversation:", err);
      }
    },
    []
  );

  // Toggle pin conversation
  const togglePinConversation = useCallback(
    async (e: React.MouseEvent, id: string, currentPinned?: boolean) => {
      e.stopPropagation();
      const nextPinned = !currentPinned;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === id
            ? { ...c, config: { ...(c.config || {}), pinned: nextPinned } }
            : c
        )
      );
      try {
        await api.updateAskConversation(id, { pinned: nextPinned });
      } catch (err) {
        console.error("Failed to toggle pin state:", err);
      }
    },
    []
  );

  // Delete conversation
  const deleteConversation = useCallback(
    async (e: React.MouseEvent, id: string) => {
      e.stopPropagation();
      if (!window.confirm(t.ask.deleteConfirm)) return;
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
        window.alert(isZh ? `删除失败：${e instanceof Error ? e.message : String(e)}` : `Delete failed: ${e instanceof Error ? e.message : String(e)}`);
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
  const shareFromHistory = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    // The ids picked in the drawer, which holds the selection
    setShareTargetId(ids.join(","));
    setShareTitle(isZh ? `批量对话分享 (${ids.length}条)` : `Batch Conversations (${ids.length})`);
    setShareModalOpen(true);
  }, [isZh]);

  // Fetch online/registered devices (shared via api.getDevices() cache & in-flight deduplication)
  useEffect(() => {
    devicesLoadedRef.current = api
      .getDevices()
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

  // Keep who is online current (a freshly signed-in 单机模式 page caught the daemon still starting)
  useEffect(
    () =>
      startDevicePolling({
        fetch: () => api.getDevicesFresh(),
        current: () => devicesRef.current,
        apply: (list) => {
          devicesRef.current = list;
          setDevices(list);
        },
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
  }, [devices, turns, selectedDevice, normalizeDeviceId, inferConfigFromTurns, persistCurrentConfig]);

  // Check URL params (?id=... or ?q=...)
  const qParam = searchParams.get("q");
  const deviceParam = searchParams.get("device");
  const modeParam = searchParams.get("mode") as ExecutionMode | null;
  const initialSentRef = useRef(false);

  const loadConversationRef = useRef(loadConversation);
  loadConversationRef.current = loadConversation;
  const restoreCascadeRef = useRef(restoreCascade);
  restoreCascadeRef.current = restoreCascade;
  const loadConversationsRef = useRef(loadConversations);
  loadConversationsRef.current = loadConversations;

  useEffect(() => {
    // If not currently on the /ask route (e.g. view is kept alive in background),
    // do NOT trigger checkAndRestore or re-fetch conversations!
    if (typeof window !== "undefined" && !window.location.pathname.startsWith("/ask")) {
      awayFromAskRef.current = true;
      return;
    }
    // Back on /ask from another menu: what went on meanwhile (a run started elsewhere, replies saved)
    // is the watchdog's check, cheap for a conversation still open here
    const cameBack = awayFromAskRef.current;
    awayFromAskRef.current = false;

    // 无论本地是否有缓存，挂载时始终在后台发起全量最新会话 SWR 刷新，保证增量/多端会话实时同步
    loadConversationsRef.current("all");

    const checkAndRestore = async () => {
      // 若处于明确的新建对话模式且无显式 URL 参数，彻底阻断任何自动恢复！
      if (isNewChatModeRef.current && !idParam && !qParam) {
        return;
      }
      // The URL change opening a conversation (or a new chat's run naming its own) makes: it is
      // already open here, being loaded or its run followed. Restoring it again attached the same
      // run a second time and replayed it from the start.
      const followingRun = (id: string) =>
        activeConversationIdRef.current === id && streamingRef.current && Boolean(abortRef.current && !abortRef.current.signal.aborted);
      if (idParam && !qParam && (openedConvIdRef.current === idParam || followingRun(idParam))) {
        let toBottom = false;
        try {
          if (localStorage.getItem("memento_pending_jump_conv_id") === idParam) {
            localStorage.removeItem("memento_pending_jump_conv_id");
            toBottom = true;
          }
          if (new URLSearchParams(window.location.search).get("scroll") === "bottom") {
            toBottom = true;
            replaceAskUrl(hiddenUrlRef, `/ask?id=${idParam}`);
          }
        } catch {}
        if (toBottom) {
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true);
        }
        if (cameBack) window.dispatchEvent(new Event("memento_wake_stream"));
        return;
      }
      if (idParam || qParam) {
        isNewChatModeRef.current = false;
      }
      // While this looks, the user may start a new chat or open another conversation: theirs stays
      let openedAtStart = openedConvIdRef.current;
      const userMovedOn = () => isNewChatModeRef.current || openedConvIdRef.current !== openedAtStart;

      // Determine target conversation ID:
      // 1) Explicit URL idParam
      // 2) Stored in localStorage from last session
      // 3) Currently active in askCache
      let resolvedTargetId = idParam;
      if (!resolvedTargetId && !qParam) {
        if (typeof window !== "undefined") {
          resolvedTargetId = localStorage.getItem("memento_last_ask_conv_id") || askCache?.activeConversationId || null;
        }
        if (!resolvedTargetId) {
          try {
            const recent = await api.getRecentActiveConversation();
            // 只有当服务端存在真正未结束的活跃后台任务 (active_run: true) 时才无缝挂接，绝不可把已结束的旧历史会话强加回填给新建态！
            if (recent && recent.id && recent.active_run) {
              resolvedTargetId = recent.id;
            }
          } catch {}
        }
        // Back on /ask from another menu with the conversation still open here: put its id back in the
        // URL, nothing to restore
        if (resolvedTargetId && (openedConvIdRef.current === resolvedTargetId || followingRun(resolvedTargetId))) {
          if (userMovedOn()) return;
          replaceAskUrl(hiddenUrlRef, `/ask?id=${resolvedTargetId}`);
          if (cameBack) window.dispatchEvent(new Event("memento_wake_stream"));
          return;
        }
      }

      isUnmountedRef.current = false;
      userCancelledRef.current = false;

      // Check for any active runs: start with in-memory askCache.activeRun
      let activeRunToAttach: any = askCache?.activeRun
        ? {
            conversation_id: askCache.activeRun.convId,
            question: askCache.activeRun.question,
            started_at: askCache.activeRun.startedAt,
          }
        : null;

      try {
        const activeRuns = await api.listAskRuns(0);
        if (Array.isArray(activeRuns)) {
          const serverMatch = resolvedTargetId
            ? activeRuns.find((r: any) => r.conversation_id === resolvedTargetId && !r.done && !r.cancelled)
            : null;
          if (serverMatch) {
            activeRunToAttach = serverMatch;
          } else if (resolvedTargetId && activeRunToAttach && activeRunToAttach.conversation_id === resolvedTargetId) {
            // Server confirmed this run is NO LONGER running!
            activeRunToAttach = null;
            streamingRef.current = false;
            setStreaming(false);
            if (askCache) {
              askCache.streaming = false;
              askCache.activeRun = null;
            }
          } else if (!activeRunToAttach && !idParam && !resolvedTargetId) {
            // Only when nothing was open here: a run going on elsewhere (another device, a script calling the
            // API) mustn't take the place of the conversation the user left open (11-17: every test run
            // started over the API pulled the phone into it, and it then stayed as the last one opened).
            // The list may hold runs that already ended (a shared answer reaches further back)
            const running = activeRuns.find((r) => !r.done && !r.cancelled);
            if (running) {
              activeRunToAttach = running;
              resolvedTargetId = running.conversation_id;
            }
          }
        }
      } catch (err) {
        console.error("Failed to check active runs:", err);
      }

      if (!resolvedTargetId || userMovedOn()) return;

      // If an active run is currently ongoing on the server: MUST reattach live stream!
      if (activeRunToAttach) {
        const targetConvId = activeRunToAttach.conversation_id || resolvedTargetId;
        // Opened by this restore: the URL it sets below is its own echo
        openedConvIdRef.current = targetConvId;
        openedAtStart = targetConvId;
        activeConversationIdRef.current = targetConvId;
        setActiveConversationId(targetConvId);
        lastRestoredIdRef.current = targetConvId;
        initialRestoredFromSnapshotRef.current = false;
        streamingRef.current = true;
        setStreaming(true);
        if (askCache) {
          askCache.streaming = true;
          askCache.activeRun = {
            convId: targetConvId,
            question: activeRunToAttach.question || "",
            startedAt: normalizeEpochMs(activeRunToAttach.started_at),
          };
        }
        if (!idParam) {
          replaceAskUrl(hiddenUrlRef, `/ask?id=${targetConvId}`);
        }
        try {
          localStorage.setItem("memento_last_ask_conv_id", targetConvId);
        } catch {}

        let baseTurns = (activeConversationIdRef.current === targetConvId && turns.length > 0)
          ? turns
          : (askCache && askCache.activeConversationId === targetConvId && askCache.turns.length > 0 ? askCache.turns : []);
        // The running conversation's whole cascade, with its device's project and session lists: setting
        // only the fields it has left the previous conversation's lists (and empty fields) on screen
        const gen = beginRestore();
        let restoring: Promise<void> = Promise.resolve();
        try {
          const data = await api.getAskConversation(targetConvId, 40);
          if (data.turns && data.turns.length > 0 && (baseTurns.length === 0 || baseTurns.some((t) => !t.created_at))) {
            baseTurns = data.turns;
          }
          if (gen === cascadeGenRef.current) restoring = restoreCascadeRef.current(data, baseTurns, gen);
        } catch {}
        if (userMovedOn()) {
          void restoring.catch(() => {}).finally(() => endRestore(gen));
          return;
        }
        attachRunRef.current?.(targetConvId, activeRunToAttach.question || "", baseTurns);
        pendingScrollToBottomRef.current = true;
        scrollConversationToBottom(true);
        void restoring.catch(() => {}).finally(() => endRestore(gen));
        return;
      }

      let forceJumpToBottom = false;
      try {
        const pendingJump = localStorage.getItem("memento_pending_jump_conv_id");
        if (pendingJump && pendingJump === resolvedTargetId) {
          forceJumpToBottom = true;
          localStorage.removeItem("memento_pending_jump_conv_id");
        }
        const sp = new URLSearchParams(window.location.search);
        if (sp.get("scroll") === "bottom") {
          forceJumpToBottom = true;
          replaceAskUrl(hiddenUrlRef, `/ask?id=${resolvedTargetId}`);
        }
      } catch {}

      if (forceJumpToBottom) {
        initialRestoredFromSnapshotRef.current = false;
        loadConversationRef.current(resolvedTargetId, { limit: 40, preserveScroll: false, force: true });
        return;
      }

      if (streamingRef.current) return;

      // Kept state is only whole when its restore finished and the picked project's list came with it. The
      // page can mount twice on the phone: the second copy took the conversation id from askCache while the
      // first copy's restore filled lists nobody saw, so the project picker said "no projects" and the
      // session picker showed only the session already picked (seen 2026-11-12).
      const cascadeKept =
        cascadeDoneRef.current && (!selectedProjectIdRef.current || projectsRef.current.length > 0);

      if (
        cascadeKept &&
        lastRestoredIdRef.current === resolvedTargetId &&
        activeConversationIdRef.current === resolvedTargetId &&
        !initialRestoredFromSnapshotRef.current &&
        !turns.some((t) => !t.created_at)
      ) {
        return;
      }

      // If already cached in memory (and not just hydrated from localStorage snapshot) with complete turns and no active background run: keep in-memory state!
      if (
        cascadeKept &&
        !initialRestoredFromSnapshotRef.current &&
        askCache &&
        askCache.activeConversationId === resolvedTargetId &&
        askCache.turns.length > 0 &&
        turns.length > 0 &&
        !turns.some((t) => !t.created_at)
      ) {
        lastRestoredIdRef.current = resolvedTargetId;
        const targetScroll = askCache.scrollTop;
        if (typeof targetScroll === "number" && targetScroll > 0 && chatScrollRef.current) {
          chatScrollRef.current.scrollTop = targetScroll;
          requestAnimationFrame(() => {
            if (chatScrollRef.current) {
              chatScrollRef.current.scrollTop = targetScroll;
            }
          });
        }
        return;
      }

      const preserveScroll = initialRestoredFromSnapshotRef.current;
      initialRestoredFromSnapshotRef.current = false;
      // Load conversation fresh from DB to ensure runtime mode, project, and session are properly restored!
      loadConversationRef.current(resolvedTargetId, { limit: 40, preserveScroll });
    };

    checkAndRestore();
    // Runs when the page is opened or navigated (idParam/qParam), reading the turns as they are then; on every turn
    // change it would restore the conversation again mid-reply.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idParam, qParam, scrollConversationToBottom, beginRestore, endRestore]);

  // Support instantaneous chat navigation / switching via notifications or banners
  useEffect(() => {
    // The conversation asked for is the one open here (back from the Dynamic Island, a notification,
    // the runs dock): a stream following its run stays, and the watchdog reconnects it only if it went
    // quiet. Reloading it tore the stream down and replayed the whole run.
    const showOpenConversation = (id: string, reload: boolean, toBottom: boolean) => {
      const following = streamingRef.current && Boolean(abortRef.current && !abortRef.current.signal.aborted);
      if (following) {
        window.dispatchEvent(new Event("memento_wake_stream"));
      } else if (reload || streamingRef.current || askCache?.streaming) {
        void loadConversation(id, { force: true, preserveScroll: !toBottom });
        return;
      }
      if (toBottom) {
        pendingScrollToBottomRef.current = true;
        scrollConversationToBottom(true);
      }
    };

    const handleSwitchChat = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      const targetId = detail?.id;
      if (!targetId) return;

      // 0ms Zero-Latency Return: If we are already on this conversation (e.g. returning from Dynamic Island or Live Activity)
      if (activeConversationIdRef.current === targetId) {
        if (!window.location.pathname.startsWith("/ask")) {
          const pushFn = (window as any).__memento_client_push;
          if (typeof pushFn === "function") {
            pushFn(`/ask?id=${encodeURIComponent(targetId)}`);
          }
        }
        showOpenConversation(targetId, Boolean(detail?.forceReload), detail?.scrollToBottom !== false && !detail?.preserveScroll);
        return;
      }

      lastRestoredIdRef.current = null;
      loadConversation(targetId, {
        force: detail?.forceReload ?? false,
        preserveScroll: detail?.scrollToBottom === false,
      });
    };
    window.addEventListener("memento_switch_chat", handleSwitchChat);

    (window as any).__memento_open_chat = (id: string, options?: { force?: boolean }) => {
      if (!id) return;
      try {
        localStorage.setItem("memento_last_ask_conv_id", id);
      } catch {}
      // 0ms Zero-Latency: If already active
      if (activeConversationIdRef.current === id) {
        if (!window.location.pathname.startsWith("/ask")) {
          const pushFn = (window as any).__memento_client_push;
          if (typeof pushFn === "function") {
            pushFn(`/ask?id=${encodeURIComponent(id)}&scroll=bottom`);
          }
        }
        showOpenConversation(id, Boolean(options?.force), true);
        return;
      }
      lastRestoredIdRef.current = null;
      if (!window.location.pathname.startsWith("/ask")) {
        const pushFn = (window as any).__memento_client_push;
        if (typeof pushFn === "function") {
          pushFn(`/ask?id=${encodeURIComponent(id)}&scroll=bottom`);
        }
      } else {
        window.history.pushState(null, "", `/ask?id=${encodeURIComponent(id)}`);
      }
      loadConversation(id, { force: Boolean(options?.force), preserveScroll: false });
    };

    (window as any).__memento_navigate = (url: string) => {
      if (url.includes("/ask")) {
        try {
          const parsed = new URL(url, window.location.origin);
          const id = parsed.searchParams.get("id");
          if (id) {
            try {
              localStorage.setItem("memento_last_ask_conv_id", id);
            } catch {}
            // 0ms Zero-Latency: If already on this conversation (e.g. tapping Dynamic Island)
            if (activeConversationIdRef.current === id) {
              if (!window.location.pathname.startsWith("/ask")) {
                const pushFn = (window as any).__memento_client_push;
                if (typeof pushFn === "function") {
                  pushFn(`/ask?id=${encodeURIComponent(id)}${parsed.searchParams.get("scroll") === "bottom" ? "&scroll=bottom" : ""}`);
                }
              }
              if (parsed.searchParams.get("scroll") === "bottom") {
                pendingScrollToBottomRef.current = true;
                scrollConversationToBottom(true);
              }
              return;
            }
            lastRestoredIdRef.current = null;
            if (!window.location.pathname.startsWith("/ask")) {
              const pushFn = (window as any).__memento_client_push;
              if (typeof pushFn === "function") {
                pushFn(`/ask?id=${encodeURIComponent(id)}&scroll=bottom`);
              } else {
                window.location.href = url;
                return;
              }
            } else {
              window.history.pushState(null, "", `/ask?id=${encodeURIComponent(id)}`);
            }
            loadConversation(id, { force: false, preserveScroll: false });
            return;
          }
        } catch {}
      }
      const pushFn = (window as any).__memento_client_push;
      if (typeof pushFn === "function" && url.startsWith(window.location.origin)) {
        pushFn(url.slice(window.location.origin.length) || "/");
        return;
      }
      window.location.href = url;
    };
    return () => {
      window.removeEventListener("memento_switch_chat", handleSwitchChat);
    };
  }, [loadConversation, scrollConversationToBottom]);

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

  // Follow the stream as tokens land & handle conversation switching auto-scroll
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isInitialScrollMountRef = useRef<boolean>(true);
  useEffect(() => {
    // 1. 切换会话或新加载会话：全速多阶段锁定滚动到最新位置
    if (pendingScrollToBottomRef.current) {
      pendingScrollToBottomRef.current = false;
      userScrolledAwayRef.current = false;
      isUserInteractingRef.current = false;
      scrollConversationToBottom(true, true);
      return;
    }

    // 2. 跨菜单切回同一会话时保留阅读位置；若是全新挂载但无缓存位置则自动落到最新位置
    if (isInitialScrollMountRef.current) {
      isInitialScrollMountRef.current = false;
      const targetScroll = askCache?.scrollTop;
      if (typeof targetScroll === "number" && targetScroll > 0 && chatScrollRef.current) {
        chatScrollRef.current.scrollTop = targetScroll;
        requestAnimationFrame(() => {
          if (chatScrollRef.current) chatScrollRef.current.scrollTop = targetScroll;
        });
        return;
      }
      if (turns.length > 0) {
        scrollConversationToBottom(true);
        return;
      }
    }

    // 3. 流式生成过程中的防抖自动跟踪滚动（若用户正在触摸或已向上滑看历史，则坚决锁定视图，绝不强行滚底对抗）
    if (!streamingRef.current) return;
    if (isUserInteractingRef.current || userScrolledAwayRef.current) return;
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      requestAnimationFrame(() => {
        if (isUserInteractingRef.current || userScrolledAwayRef.current) return;
        if (streamingRef.current && chatScrollRef.current) {
          // Not "the user scrolled away" when it's far from the bottom: a tool card or a long code block
          // lands more than a screen at once. Only the user scrolling up says that (onScroll).
          const el = chatScrollRef.current;
          el.scrollTop = el.scrollHeight;
        }
      });
    }, 60);
  }, [turns, activeConversationId, scrollConversationToBottom]);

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
  }, []);

  // Active Run Watchdog: keeps the open conversation's run true to the server when its stream may have
  // died (a network drop, the app in the background, the window coming back). A stream still receiving
  // is left alone: reloading the conversation on every window focus tore it down and replayed the
  // whole run, which was the stutter. Every answer is checked against the conversation still open.
  useEffect(() => {
    let isMounted = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Keepalives come every 8 s (server services/ask_runs.py KEEPALIVE_SECONDS): quieter than this, dead
    const STREAM_SILENT_MS = 15000;
    const RESUME_STREAM_KICK_AWAY_MS = 2500;
    const RESUME_STREAM_KICK_SILENT_MS = 5000;
    const following = () => Boolean(abortRef.current && !abortRef.current.signal.aborted);
    const streamAlive = () => following() && Date.now() - lastStreamActivityRef.current < STREAM_SILENT_MS;

    // false: the server couldn't be asked (no network yet, its trouble), a later wake tries again
    const checkServerRun = async (resumed = false, wasAwayMs = 0): Promise<false | void> => {
      const convId = activeConversationIdRef.current;
      if (!convId || !isMounted) return;
      if (!resumed && typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      // When not streaming and no active run is tracked, skip empty /run polling unless the page just came back
      const runExpected = streamingRef.current || Boolean(askCache?.streaming) || Boolean(askCache?.activeRun);
      if (!resumed && !runExpected) {
        return;
      }
      const stillOpen = () => isMounted && activeConversationIdRef.current === convId;

      try {
        // When returning from another app while idle, fetch /run and conditional ETag conversation in parallel (1 RTT instead of 2).
        const prefetchIdleConv = resumed && !runExpected && !streamingRef.current;
        const convPromise = prefetchIdleConv
          ? api.getAskConversation(convId, 40, { timeoutMs: 8_000 }).catch(() => null)
          : null;
        const status = await api.getAskRunStatus(convId, undefined, resumed ? { force: true, timeoutMs: 8_000 } : undefined);
        if (!stillOpen()) return;
        if (!status.ok) return false; // the server's trouble: the next tick retries
        const run = status.run;

        if (run && !run.done && !run.cancelled) {
          // Still running on the server
          if (following()) {
            // Returning from background on mobile usually leaves WKWebView's old SSE socket silently frozen:
            // kick immediately instead of waiting 15s-25s for timeout.
            const maybeFrozen =
              resumed && (wasAwayMs >= RESUME_STREAM_KICK_AWAY_MS || Date.now() - lastStreamActivityRef.current >= RESUME_STREAM_KICK_SILENT_MS);
            if (!maybeFrozen && streamAlive()) return;
            kickStreamRef.current?.();
            return;
          }
          if (!streamingRef.current) {
            // Started elsewhere (another device, or before this page opened it): the conversation with its run
            void loadConversationRef.current?.(convId, { force: true, preserveScroll: false });
            return;
          }
          attachRunRef.current?.(convId, run.question || "", turnsRef.current);
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true);
          return;
        }

        // Ended, or no longer held by the server
        if (runExpected) {
          if (streamingRef.current && streamAlive() && !(resumed && wasAwayMs >= RESUME_STREAM_KICK_AWAY_MS)) return; // its done frame is on the way
          // Ends the follower; its own end-of-stream bookkeeping still runs
          abortRef.current?.abort();
          const wasStreaming = streamingRef.current;
          invalidateApiCache(`/api/ask/conversations/${convId}`);
          const data = await api.getAskConversation(convId, 40, { timeoutMs: 8_000 }).catch(() => null);
          if (!stillOpen()) return;
          if (data?.turns) {
            const prev = turnsRef.current;
            const merged = mergeFinishedTurns(prev, data.turns);
            const changed = wasStreaming || turnsChanged(prev, merged, 40);
            turnsRef.current = merged;
            setTurns(merged);
            if (changed) {
              pendingScrollToBottomRef.current = true;
              scrollConversationToBottom(true);
            }
          }
          streamingRef.current = false;
          setStreaming(false);
          if (askCache) {
            askCache.streaming = false;
            askCache.activeRun = null;
          }
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("memento_ask_done", {
                detail: { conversation_id: convId },
              })
            );
          }
          postNativeLiveActivityRef.current?.("end", {
            conversationId: convId,
            status: run?.cancelled ? "cancelled" : (run?.failed ? "error" : "done"),
            currentStep: run?.cancelled ? "任务已取消" : (run?.failed ? "任务失败" : "任务完成"),
          });
          return;
        }

        if (resumed) {
          // Nothing running: reuse the parallel conditional-ETag request (304 costs 0 bytes and touches nothing on screen).
          const data = convPromise ? await convPromise : await api.getAskConversation(convId, 40, { timeoutMs: 8_000 }).catch(() => null);
          if (!stillOpen() || streamingRef.current || !data?.turns) return;
          const prev = turnsRef.current;
          const next = mergeFinishedTurns(prev, data.turns);
          if (!turnsChanged(prev, next, 40)) return;
          turnsRef.current = next;
          setTurns(next);
          setHasMoreTurns(Boolean(data.has_more));
          setTotalTurns(data.total_turns ?? next.length);
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true);
        }
      } catch {
        // Network errors are ignored; next tick will retry
        return false;
      }
    };

    // The run ending is pushed (ask_run), so with the push connection up this check while streaming
    // is only a fallback for a stream that died: 15 s, not 3 s.
    const schedule = () => {
      if (!isMounted) return;
      const delay = streamingRef.current ? (isLiveConnected() ? 15000 : 3000) : 30000;
      timer = setTimeout(async () => {
        await checkServerRun(false);
        schedule();
      }, delay);
    };

    schedule();

    const offRunEvent = onLiveEvent("ask_run", (e) => {
      const convId = (e.data as { conversation_id?: string }).conversation_id;
      if (convId && convId === activeConversationIdRef.current && streamingRef.current) {
        void checkServerRun(false);
      }
      void loadConversations(undefined, { force: true });
    });
    // The open conversation got turns from its session (said in the tool's own app, issue #20): what was
    // saved, as when coming back to the page. A run of it going here is its own, nothing to merge then.
    const offSyncEvent = onLiveEvent("ask_conversation_synced", (e) => {
      const convId = (e.data as { conversation_id?: string }).conversation_id;
      void loadConversations(undefined, { force: true });
      if (convId && convId === activeConversationIdRef.current && !streamingRef.current) {
        void checkServerRun(true, 0);
      }
    });

    // Recheck immediately when window regains visibility from background or wakes. Coming back fires
    // visibilitychange, focus, pageshow and the app's own wake events, on a phone spread over a second
    // or more: one check answers them all, unless it couldn't reach the server.
    let waking = false;
    let hiddenAt = 0;
    const markHidden = () => {
      if (!hiddenAt) hiddenAt = Date.now();
    };
    const onWake = () => {
      const now = Date.now();
      const wasAwayMs = hiddenAt > 0 ? now - hiddenAt : 0;
      hiddenAt = 0;
      if (waking || now - lastWakeAtRef.current < WAKE_COALESCE_MS) return;
      lastWakeAtRef.current = now;
      waking = true;
      forgetRunStatus(activeConversationIdRef.current || undefined);
      void loadConversations(undefined, { force: true });
      void checkServerRun(true, wasAwayMs)
        .then((learned) => {
          if (learned === false) lastWakeAtRef.current = 0;
        })
        .finally(() => {
          waking = false;
        });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        markHidden();
      } else if (document.visibilityState === "visible") {
        onWake();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onWake);
    window.addEventListener("blur", markHidden);
    window.addEventListener("pageshow", onWake);
    window.addEventListener("memento_wake_stream", onWake);
    window.addEventListener("memento_app_active", onWake);

    return () => {
      isMounted = false;
      if (timer) clearTimeout(timer);
      offRunEvent();
      offSyncEvent();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("blur", markHidden);
      window.removeEventListener("pageshow", onWake);
      window.removeEventListener("memento_wake_stream", onWake);
      window.removeEventListener("memento_app_active", onWake);
    };
  }, [activeConversationId, scrollConversationToBottom, loadConversations, setTurns]);

  // Mobile touch gestures & smooth keyboard dismissal without interrupting iOS WebKit inertia
  const touchStartY = useRef<number | null>(null);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    isUserInteractingRef.current = true;
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
      touchInteractionTimeoutRef.current = null;
    }

    // 用户一触碰屏幕，立即掐断所有后台滚动定时器，绝不人机对抗
    if (scrollSettleTimersRef.current.length > 0) {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      scrollSettleTimersRef.current = [];
    }

    touchStartY.current = e.touches[0].clientY;
  }, []);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (touchStartY.current !== null && e.changedTouches && e.changedTouches[0]) {
      const deltaY = e.changedTouches[0].clientY - touchStartY.current;
      // 仅在手势完成且手指向下划动显著（> 45px）时安全失焦收起键盘，不破坏滑动连续性
      if (deltaY > 45) {
        const active = document.activeElement;
        if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
          (active as HTMLElement).blur();
        }
      }
    }

    touchStartY.current = null;

    // 保留 300ms 的惯性保护窗口，等待 iOS 惯性滑动自然衰减完毕
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
    }
    touchInteractionTimeoutRef.current = setTimeout(() => {
      isUserInteractingRef.current = false;
    }, 300);
  }, []);

  const handleTouchCancel = useCallback(() => {
    touchStartY.current = null;
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
    }
    touchInteractionTimeoutRef.current = setTimeout(() => {
      isUserInteractingRef.current = false;
    }, 300);
  }, []);

  const handleWheel = useCallback(() => {
    isUserInteractingRef.current = true;
    if (scrollSettleTimersRef.current.length > 0) {
      scrollSettleTimersRef.current.forEach(clearTimeout);
      scrollSettleTimersRef.current = [];
    }
    if (touchInteractionTimeoutRef.current) {
      clearTimeout(touchInteractionTimeoutRef.current);
    }
    touchInteractionTimeoutRef.current = setTimeout(() => {
      isUserInteractingRef.current = false;
    }, 300);
  }, []);

  // Voice Input (Speech-to-Text) with real-time recognition & smart mobile fallback
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [speechHint, setSpeechHint] = useState<string | null>(null);
  const speechHintTimer = useRef<NodeJS.Timeout | null>(null);
  const recognitionRef = useRef<any>(null);

  const toggleVoiceInput = useCallback(() => {
    // 1. Instant tactile feedback
    if (typeof window !== "undefined" && (window as any).__memento_haptic) {
      try {
        (window as any).__memento_haptic("medium");
      } catch {}
    }

    if (isRecordingVoice) {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {}
      }
      setIsRecordingVoice(false);
      return;
    }

    const isIOSDevice =
      typeof navigator !== "undefined" &&
      (/iPad|iPhone|iPod/.test(navigator.userAgent || "") ||
        (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1));

    const isMobileShell =
      typeof window !== "undefined" &&
      (!!(window as any).ReactNativeWebView ||
        (typeof navigator !== "undefined" && navigator.userAgent.includes("MementoMobile")));

    // On iOS or within Mobile App, Apple strictly restricts third-party webviews from running
    // Web Speech API (always throwing service-not-allowed).
    // Instead of failing with a permission warning, immediately focus the input synchronously
    // to bring up the iOS keyboard with the Apple Neural Engine dictation microphone.
    if (isIOSDevice || isMobileShell) {
      composerRef.current?.focus();
      setTimeout(() => {
        bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
      }, 80);
      const msg = isZh
        ? "已为您呼出键盘，点击键盘右下角「麦克风」即可开始语音吩咐！"
        : "Keyboard opened. Tap the mic on your keyboard to dictate.";
      showInAppToast(isZh ? "语音输入已就绪" : "Voice Input Ready", msg);
      setSpeechHint(msg);
      if (speechHintTimer.current) clearTimeout(speechHintTimer.current);
      speechHintTimer.current = setTimeout(() => setSpeechHint(null), 5000);
      return;
    }

    const SpeechRecognition =
      typeof window !== "undefined"
        ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
        : null;

    if (!SpeechRecognition) {
      composerRef.current?.focus();
      const msg = isZh
        ? "当前环境暂不支持浏览器内置语音转录，请直接键入文本"
        : "Speech recognition not supported in this browser.";
      showInAppToast(isZh ? "提示" : "Notice", msg);
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.lang = isZh ? "zh-CN" : "en-US";
      recognition.continuous = false;
      recognition.interimResults = true;

      recognition.onstart = () => {
        setIsRecordingVoice(true);
        setSpeechHint(null);
      };

      recognition.onresult = (event: any) => {
        let transcript = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        if (transcript) {
          setInput((prev) => {
            const trimmed = prev.trim();
            const nextVal = trimmed ? `${trimmed} ${transcript}` : transcript;
            if (askCache) {
              askCache.input = nextVal;
            }
            return nextVal;
          });
        }
      };

      recognition.onerror = (e: any) => {
        console.warn("Speech recognition error:", e);
        setIsRecordingVoice(false);
        const errType = e?.error;
        if (errType === "not-allowed" || errType === "service-not-allowed") {
          composerRef.current?.focus();
          const fallbackMsg = isZh
            ? "未开启麦克风权限：请在浏览器设置中允许麦克风访问"
            : "Microphone blocked. Please grant microphone access in browser settings.";
          showInAppToast(isZh ? "麦克风提示" : "Microphone Notice", fallbackMsg);
          setSpeechHint(fallbackMsg);
          if (speechHintTimer.current) clearTimeout(speechHintTimer.current);
          speechHintTimer.current = setTimeout(() => setSpeechHint(null), 5000);
        }
      };

      recognition.onend = () => {
        setIsRecordingVoice(false);
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      console.warn("Failed to start speech recognition:", err);
      setIsRecordingVoice(false);
      composerRef.current?.focus();
      const fallbackMsg = isZh
        ? "已为您呼出键盘，点击键盘右下角「麦克风」即可开始语音吩咐！"
        : "Keyboard opened. Tap the mic on your keyboard to dictate.";
      showInAppToast(isZh ? "语音输入已就绪" : "Voice Input Ready", fallbackMsg);
      setSpeechHint(fallbackMsg);
      if (speechHintTimer.current) clearTimeout(speechHintTimer.current);
      speechHintTimer.current = setTimeout(() => setSpeechHint(null), 5000);
    }
  }, [isRecordingVoice, isZh, setInput]);

  useEffect(() => {
    if (deviceParam) {
      setSelectedDevice(deviceParam);
    }
  }, [deviceParam]);

  useEffect(() => {
    if (modeParam && ["ai", "claude", "codex", "antigravity", "workbuddy", "shell"].includes(modeParam)) {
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

  useEffect(() => {
    // 0ms instant sync upon switching executionMode or device
    const imm = getImmediateCapabilities(executionMode, selectedDevice);
    if (imm) {
      setCapabilities(imm);
    }
    void reloadCapabilities(false);
  }, [executionMode, selectedDevice, reloadCapabilities]);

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

    const isHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (immediate || isHidden) {
      if (rafIdRef.current) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      turnsDirtyRef.current = false;
      streamingTurnStoreRef.current.set(activeTurn);
      return;
    }
    if (!turnsDirtyRef.current) {
      turnsDirtyRef.current = true;
      rafIdRef.current = window.requestAnimationFrame(() => {
        turnsDirtyRef.current = false;
        const currentLast = turnsRef.current[turnsRef.current.length - 1];
        if (currentLast?.role === "assistant") {
          streamingTurnStoreRef.current.set(currentLast);
        }
      });
    }
  }, []);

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
      const w = typeof window !== "undefined" ? (window as any) : null;
      if (!w?.ReactNativeWebView?.postMessage) return;
      const cid = patch.conversationId || activeConversationIdRef.current;
      if (!cid) return;

      const resolveEngineStr = (m?: string | null) => {
        const raw = String(m || "").toLowerCase().trim();
        if (raw.includes("antigravity") || raw.includes("agy") || raw.includes("gemini")) return "AGY";
        if (raw.includes("claude")) return "Claude";
        if (raw.includes("codex") || raw.includes("openai") || raw.includes("gpt")) return "Codex";
        if (raw.includes("workbuddy") || raw.includes("codebuddy")) return "WB";
        if (raw === "shell" || raw === "bash" || raw === "sh") return "Shell";
        return "AI";
      };

      const targetConv = conversationsRef.current.find((c) => c.id === cid);
      const convMode = targetConv?.config?.executionMode || targetConv?.config?.execution_mode;
      const eng =
        patch.engine ||
        (patch.executionMode ? resolveEngineStr(patch.executionMode) : null) ||
        (convMode ? resolveEngineStr(convMode) : null) ||
        resolveEngineStr(executionModeRef.current);

      const qTitle = (lastSentQuestionRef.current || "后台任务").replace(/\s+/g, " ").trim().slice(0, 45);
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

  // Read one SSE response of a run, applying its events. Returns true once the run is done.
  const consumeRun = useCallback(async (res: Response, cursor: RunCursor, ctrl: AbortController): Promise<boolean> => {
    const reader = res.body!.getReader();
    const kick = () => {
      reader.cancel().catch(() => {});
    };
    kickStreamRef.current = kick;
    lastStreamActivityRef.current = Date.now(); // connected: the watchdog counts silence from here
    const decoder = new TextDecoder();
    let buffer = "";
    let sawDone = false;
    let laStepCount = 1;
    let laLastStatus = "";
    let laStartedSent = false;
    let runExecutionMode: string | undefined = cursor.executionMode;
    const laStartEpoch = Math.floor(Date.now() / 1000);

    const postLiveActivity = (
      action: "start" | "update" | "end",
      patch: {
        conversationId?: string;
        status: string;
        currentStep: string;
        toolName?: string | null;
        executionMode?: string | null;
        engine?: string | null;
      },
    ) => {
      postNativeLiveActivity(action, {
        ...patch,
        executionMode: patch.executionMode || runExecutionMode || cursor.executionMode,
        conversationId: patch.conversationId || cursor.convId || activeConversationIdRef.current,
        stepCount: laStepCount,
        startedAtEpoch: laStartEpoch,
      });
    };

    const handleFrame = (frame: string) => {
      // Detached (another conversation or a new chat opened): a chunk already read is not this screen's
      if (ctrl.signal.aborted) return;
      lastStreamActivityRef.current = Date.now();
      const lines = frame.split("\n");
      const idLine = lines.find((l) => l.startsWith("id: "));
      if (idLine) cursor.lastId = Number(idLine.slice(4)) || cursor.lastId;
      const line = lines.find((l) => l.startsWith("data: "));
      if (!line) return;
      let evt: {
        type: string;
        id?: string;
        conversation_id?: string;
        execution_mode?: string;
        tool_call_id?: string;
        text?: string;
        sources?: Source[];
        message?: string;
        name?: string;
        args?: Record<string, unknown>;
        task_id?: string;
        device_id?: string;
        device_name?: string;
        action?: string;
        status?: string;
        stream?: "stdout" | "stderr";
        result?: ToolCallItem["result"];
        call?: ToolCallItem;
        event?: TaskEvent;
        user_created_at?: string;
        assistant_created_at?: string;
        duration_ms?: number;
        cached?: boolean;
        estimated_tokens?: number;
        raw_tokens?: number;
        budget_tokens?: number;
        total_turns?: number;
        active_turns?: number;
        compacted_turns?: number;
        has_checkpoint?: boolean;
        checkpoint_summary?: string;
        compact_recommended?: boolean;
        in_loop?: boolean;
        scope?: string;
        mode?: string;
        before_tokens?: number;
        after_tokens?: number;
        saved_tokens?: number;
        summary?: string;
      };
      try {
        evt = JSON.parse(line.slice(6));
      } catch {
        return;
      }

      if (evt.type === "run_started" && evt.conversation_id) {
        cursor.convId = evt.conversation_id;
        if (evt.execution_mode) {
          runExecutionMode = evt.execution_mode;
          cursor.executionMode = evt.execution_mode;
        }
        if (!laStartedSent) {
          laStartedSent = true;
          postLiveActivity("start", {
            conversationId: evt.conversation_id,
            status: "running",
            currentStep: "正在启动任务...",
            executionMode: evt.execution_mode,
          });
        }
      } else if (evt.type === "conversation_id" && evt.id) {
        cursor.convId = evt.id;
        if (evt.execution_mode) {
          runExecutionMode = evt.execution_mode;
          cursor.executionMode = evt.execution_mode;
        }
        // A new chat learning its id. Replayed when a run is reattached: the conversation is open
        // already, and switching to it again re-ran the restore and attached the run twice.
        if (activeConversationIdRef.current !== evt.id) {
          openedConvIdRef.current = evt.id;
          activeConversationIdRef.current = evt.id;
          setActiveConversationId(evt.id);
          replaceAskUrl(hiddenUrlRef, `/ask?id=${evt.id}`);
          try {
            localStorage.setItem("memento_last_ask_conv_id", evt.id);
          } catch {}
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("memento_active_chat_change", { detail: { id: evt.id } }));
            window.dispatchEvent(new CustomEvent("memento_ask_start", { detail: { conversation_id: evt.id } }));
          }
        }
        if (!laStartedSent) {
          laStartedSent = true;
          postLiveActivity("start", {
            conversationId: evt.id,
            status: "running",
            currentStep: "正在启动任务...",
          });
        }
        if (evt.user_created_at) {
          const cur = [...turnsRef.current];
          if (cur.length >= 2 && cur[cur.length - 2].role === "user") {
            cur[cur.length - 2] = {
              ...cur[cur.length - 2],
              created_at: evt.user_created_at || normalizeIsoTimestamp(cur[cur.length - 2].created_at),
            };
            turnsRef.current = cur;
          }
          patchLast((x) => ({
            ...x,
            started_at: evt.user_created_at || normalizeIsoTimestamp(x.started_at),
          }));
        }
        if (askCache) {
          askCache.streaming = true;
          askCache.activeRun = {
            convId: evt.id,
            question: lastSentQuestionRef.current || "",
            startedAt: normalizeEpochMs(askCache.activeRun?.startedAt),
          };
        }
      } else if (evt.type === "sources") {
        patchLast((x) => ({ ...x, sources: evt.sources ?? [] }));
      } else if (evt.type === "context_stats") {
        setAiContext((prev) => ({
          ...(prev || { estimated_tokens: 0, budget_tokens: 64000 }),
          estimated_tokens: typeof evt.estimated_tokens === "number" ? evt.estimated_tokens : (prev?.estimated_tokens ?? 0),
          ...(typeof evt.raw_tokens === "number" ? { raw_tokens: evt.raw_tokens } : {}),
          budget_tokens: typeof evt.budget_tokens === "number" ? evt.budget_tokens : (prev?.budget_tokens ?? 64000),
          ...(typeof evt.total_turns === "number" ? { total_turns: evt.total_turns } : {}),
          ...(typeof evt.active_turns === "number" ? { active_turns: evt.active_turns } : {}),
          ...(typeof evt.compacted_turns === "number" ? { compacted_turns: evt.compacted_turns } : {}),
          ...(typeof evt.has_checkpoint === "boolean" ? { has_checkpoint: evt.has_checkpoint } : {}),
          ...(typeof evt.checkpoint_summary === "string" ? { checkpoint_summary: evt.checkpoint_summary } : {}),
          ...(typeof evt.compact_recommended === "boolean" ? { compact_recommended: evt.compact_recommended } : {}),
          ...(typeof evt.in_loop === "boolean" ? { in_loop: evt.in_loop } : {}),
        }));
      } else if (evt.type === "context_compacted") {
        const notice: TurnCompactionNotice = {
          scope: evt.scope || "history",
          mode: evt.mode || "auto",
          before_tokens: evt.before_tokens ?? 0,
          after_tokens: evt.after_tokens ?? 0,
          saved_tokens: evt.saved_tokens ?? 0,
          compacted_turns: evt.compacted_turns,
          summary: evt.summary,
        };
        patchLast((x) => ({ ...x, compaction: notice }));
        setAiContext((prev) => ({
          ...(prev || { estimated_tokens: notice.after_tokens, budget_tokens: 64000 }),
          estimated_tokens: notice.after_tokens,
          ...(typeof evt.compacted_turns === "number" && evt.scope === "history" ? { compacted_turns: evt.compacted_turns } : {}),
          ...(evt.scope === "history" && evt.summary ? { has_checkpoint: true, checkpoint_summary: evt.summary } : {}),
        }));
      } else if (evt.type === "tool_call") {
        laStepCount += 1;
        laLastStatus = "tool";
        const callObj = evt.call || ({} as any);
        const tName = evt.name || callObj.name || "tool";
        const tArgs = (evt.args || callObj.args || {}) as Record<string, unknown>;
        const stepDesc = formatLiveActivityToolStep(tName, tArgs);
        postLiveActivity("update", {
          status: "tool",
          currentStep: stepDesc,
          toolName: tName,
        });
        patchLast((x) => {
          const calls = [...(x.toolCalls || [])];
          const callId = evt.id || evt.tool_call_id || callObj.id || `call_${Date.now()}`;
          if (!calls.some((c) => c.id === callId)) {
            calls.push({
              id: callId,
              name: evt.name || callObj.name || "",
              args: evt.args || callObj.args || {},
              device_name: evt.device_name || callObj.device_name,
            });
          }
          return { ...x, toolCalls: calls };
        });
      } else if (evt.type === "task_progress") {
        if (evt.status) {
          const isRawRunning = String(evt.status).trim().toLowerCase() === "running";
          if (!isRawRunning || laLastStatus !== "background") {
            const nextStatus = laLastStatus === "background" && !isRawRunning ? "background" : "executing";
            laLastStatus = nextStatus;
            postLiveActivity("update", {
              status: nextStatus,
              currentStep: formatLiveActivityProgressStep(evt.status),
            });
          }
        }
        const progDev = evt.device_id || evt.device_name;
        if (progDev && !["auto", "ask_only", "all"].includes(progDev.toLowerCase()) && (!selectedDevice || selectedDevice === "auto")) {
          const normProgDev = normalizeDeviceId(progDev);
          if (normProgDev && normProgDev !== "auto") {
            setSelectedDevice(normProgDev);
          }
        }
        patchLast((x) => {
          const calls = [...(x.toolCalls || [])];
          let idx = -1;
          if (evt.task_id) {
            idx = calls.findIndex((c) => c.result?.task_id === evt.task_id);
          }
          if (idx === -1 && evt.tool_call_id) {
            idx = calls.findIndex((c) => c.id === evt.tool_call_id);
          }
          if (idx === -1 && evt.device_name) {
            idx = calls.findIndex(
              (c) =>
                (c.device_name === evt.device_name || (c.args as Record<string, any>)?.device_id === evt.device_id) &&
                (!c.result || !c.result.status || c.result.status === "queued" || c.result.status === "running")
            );
          }
          if (idx === -1) {
            idx = calls
              .map((c, i) =>
                c.name === "run_on_device" &&
                (!c.result || (c.result.status !== "succeeded" && c.result.status !== "failed" && c.result.status !== "timeout"))
                  ? i
                  : -1
              )
              .filter((i) => i >= 0)
              .pop() ?? -1;
          }
          if (idx >= 0) {
            calls[idx] = {
              ...calls[idx],
              device_name: evt.device_name || calls[idx].device_name,
              result: {
                ...(calls[idx].result || {}),
                task_id: evt.task_id,
                device_id: evt.device_id,
                device_name: evt.device_name || calls[idx].device_name,
                action: evt.action || (calls[idx].args?.action as string),
                status: evt.status,
              },
            };
          }
          return { ...x, toolCalls: calls };
        });
      } else if (evt.type === "task_chunk" || evt.type === "tool_stream") {
        patchLast((x) => {
          const calls = [...(x.toolCalls || [])];
          let idx = -1;
          if (evt.task_id) {
            idx = calls.findIndex((c) => c.result?.task_id === evt.task_id);
          }
          if (idx === -1 && evt.tool_call_id) {
            idx = calls.findIndex((c) => c.id === evt.tool_call_id);
          }
          if (idx === -1 && evt.device_name) {
            idx = calls.findIndex(
              (c) =>
                (c.device_name === evt.device_name || (c.args as Record<string, any>)?.device_id === evt.device_id) &&
                (!c.result || (c.result.status !== "succeeded" && c.result.status !== "failed" && c.result.status !== "timeout"))
            );
          }
          if (idx === -1) {
            idx = calls
              .map((c, i) =>
                c.name === "run_on_device" &&
                (!c.result || (c.result.status !== "succeeded" && c.result.status !== "failed" && c.result.status !== "timeout"))
                  ? i
                  : -1
              )
              .filter((i) => i >= 0)
              .pop() ?? -1;
          }
          if (idx >= 0) {
            const target = calls[idx];
            const prevRes = target.result || {};
            const chunkText = evt.text || "";
            const MAX_STREAM_CHARS = 250_000;
            if (evt.stream === "stderr") {
              const combined = (prevRes.stderr || "") + chunkText;
              calls[idx] = {
                ...target,
                result: {
                  ...prevRes,
                  task_id: evt.task_id || prevRes.task_id,
                  status: "running",
                  stderr: combined.length > MAX_STREAM_CHARS ? combined.slice(-MAX_STREAM_CHARS) : combined,
                },
              };
            } else {
              const combined = (prevRes.stdout || "") + chunkText;
              calls[idx] = {
                ...target,
                result: {
                  ...prevRes,
                  task_id: evt.task_id || prevRes.task_id,
                  status: "running",
                  stdout: combined.length > MAX_STREAM_CHARS ? combined.slice(-MAX_STREAM_CHARS) : combined,
                },
              };
            }
          }
          return { ...x, toolCalls: calls };
        });
      } else if (evt.type === "tool_result") {
        patchLast((x) => {
          const calls = [...(x.toolCalls || [])];
          let idx = -1;
          const resTaskId = evt.result?.task_id;
          if (resTaskId) {
            idx = calls.findIndex((c) => c.result?.task_id === resTaskId);
          }
          if (idx === -1 && evt.tool_call_id) {
            idx = calls.findIndex((c) => c.id === evt.tool_call_id);
          }
          const res = evt.result;
          if (idx === -1 && res?.device_name) {
            idx = calls.findIndex(
              (c) =>
                (c.device_name === res.device_name || (c.args as Record<string, any>)?.device_id === res.device_id) &&
                (!c.result || !c.result.status || c.result.status === "queued" || c.result.status === "running")
            );
          }
          if (idx === -1) {
            idx = calls
              .map((c, i) =>
                !c.result || (c.result.status !== "succeeded" && c.result.status !== "failed" && c.result.status !== "timeout")
                  ? i
                  : -1
              )
              .filter((i) => i >= 0)
              .pop() ?? -1;
          }
          if (idx !== undefined && idx >= 0) {
            // The final result carries the whole event log; keep the live one if it doesn't.
            const events = evt.result?.events ?? calls[idx].result?.events;
            const liveStdout = calls[idx].result?.stdout;
            let finalStdout = evt.result?.stdout;
            if (liveStdout && liveStdout.trim()) {
              if (!finalStdout || !finalStdout.trim()) {
                finalStdout = liveStdout;
              } else if (liveStdout.length > finalStdout.length && !finalStdout.includes(liveStdout.trim())) {
                if (!liveStdout.includes(finalStdout.trim())) {
                  finalStdout = `${liveStdout}\n\n${finalStdout}`;
                } else {
                  finalStdout = liveStdout;
                }
              }
            }
            calls[idx] = {
              ...calls[idx],
              result: evt.result && {
                ...evt.result,
                ...(finalStdout !== undefined ? { stdout: finalStdout } : {}),
                ...(events ? { events } : {}),
              },
            };
          } else if (calls.length > 0) {
            const lastIdx = calls.length - 1;
            const liveStdout = calls[lastIdx].result?.stdout;
            let finalStdout = evt.result?.stdout;
            if (liveStdout && liveStdout.trim()) {
              if (!finalStdout || !finalStdout.trim()) {
                finalStdout = liveStdout;
              } else if (liveStdout.length > finalStdout.length && !finalStdout.includes(liveStdout.trim())) {
                if (!liveStdout.includes(finalStdout.trim())) {
                  finalStdout = `${liveStdout}\n\n${finalStdout}`;
                } else {
                  finalStdout = liveStdout;
                }
              }
            }
            calls[lastIdx] = {
              ...calls[lastIdx],
              result: evt.result && {
                ...evt.result,
                ...(finalStdout !== undefined ? { stdout: finalStdout } : {}),
              },
            };
          }
          return { ...x, toolCalls: calls };
        });

        // 智能瘦身或新会话生成时，无缝同步最新的底层 session_id 与实际执行设备，并复位瘦身模式
        const newSid = (evt.result as any)?.session_id;
        const resDevRaw = (evt.result as any)?.device_id || (evt.result as any)?.device_name;
        const patchCfg: Record<string, any> = { compact_mode: false };
        if ((evt.result as any)?.session_reset) {
          // 设备上的会话已失效：下一问开新会话，而不是再去续接它
          setSelectedSessionId("");
          patchCfg.session_id = "";
        } else if (newSid && typeof newSid === "string") {
          setSelectedSessionId(newSid);
          patchCfg.session_id = newSid;
        }
        if (resDevRaw && typeof resDevRaw === "string" && !["auto", "ask_only", "all"].includes(resDevRaw.toLowerCase())) {
          const normResDev = normalizeDeviceId(resDevRaw);
          if (normResDev && normResDev !== "auto" && (!selectedDevice || selectedDevice === "auto")) {
            setSelectedDevice(normResDev);
            patchCfg.device_id = normResDev;
          }
        }
        setCompactMode(false);
        persistCurrentConfig(patchCfg);
      } else if (evt.type === "task_event" && evt.event) {
        const event = evt.event;
        if (event.kind === "background" && Array.isArray(event.tasks)) {
          setBackgroundTasks(event.tasks as Array<{ id: string; description?: string }>);
        }
        if (event.kind === "steer" && (event.status === "late" || event.status === "unsupported") && event.text) {
          const text = String(event.text);
          updateFollowUps((items) => requeue(items, text));
        }
        const laEventUpdate = formatLiveActivityTaskEvent(event as Record<string, unknown>);
        if (laEventUpdate) {
          const isRepeatedThinking = laEventUpdate.status === "thinking" && event.kind === "thinking" && laLastStatus === "thinking";
          if (!isRepeatedThinking) {
            if (event.kind === "tool") laStepCount += 1;
            laLastStatus = laEventUpdate.status;
            postLiveActivity("update", {
              status: laEventUpdate.status,
              currentStep: laEventUpdate.currentStep,
              ...(laEventUpdate.toolName !== undefined ? { toolName: laEventUpdate.toolName } : {}),
            });
          }
        }
        patchLast((x) => {
          const calls = [...(x.toolCalls || [])];
          let idx = evt.task_id ? calls.findIndex((c) => c.result?.task_id === evt.task_id) : -1;
          if (idx === -1 && evt.tool_call_id) idx = calls.findIndex((c) => c.id === evt.tool_call_id);
          if (idx >= 0) {
            const prev = calls[idx].result || {};
            calls[idx] = {
              ...calls[idx],
              result: { ...prev, task_id: prev.task_id || evt.task_id, events: mergeTaskEvent(prev.events ?? [], event) },
            };
          }
          let nextThinking = x.thinking;
          if (event.kind === "thinking" && event.text && !(x.thinking || "").endsWith(event.text)) {
            nextThinking = (x.thinking || "") + (x.thinking && !x.thinking.endsWith("\n") && !event.text.startsWith("\n") ? "\n" : "") + event.text;
          }
          return { ...x, toolCalls: calls, thinking: nextThinking };
        });
      } else if (evt.type === "thinking" && evt.text) {
        if (laLastStatus !== "thinking") {
          laLastStatus = "thinking";
          postLiveActivity("update", {
            status: "thinking",
            currentStep: "正在深度思考与推演...",
          });
        }
        patchLast((x) => ({ ...x, thinking: (x.thinking || "") + evt.text }));
      } else if (evt.type === "delta" && evt.text) {
        if (laLastStatus !== "generating") {
          laLastStatus = "generating";
          postLiveActivity("update", {
            status: "generating",
            currentStep: "正在生成回复...",
          });
        }
        patchLast((x) => ({ ...x, content: x.content + evt.text }));
      } else if (evt.type === "done") {
        sawDone = true;
        streamingRef.current = false;
        setStreaming(false);
        setIsReconnecting(false);
        if (askCache) {
          askCache.streaming = false;
          askCache.activeRun = null;
        }
        postLiveActivity("end", {
          status: "done",
          currentStep: "任务完成",
        });
        const doneIso = evt.assistant_created_at || new Date().toISOString();
        patchLast((x) => {
          const startIso = normalizeIsoTimestamp(x.started_at);
          const computedDur =
            typeof evt.duration_ms === "number"
              ? evt.duration_ms
              : startIso
                ? Math.max(0, new Date(doneIso).getTime() - new Date(startIso).getTime())
                : undefined;
          const calls = (x.toolCalls || []).map((c) => {
            if (!c.result || c.result.status === "running" || c.result.status === "queued") {
              return {
                ...c,
                result: {
                  ...(c.result || {}),
                  status: c.result?.status === "queued" ? "succeeded" : (c.result?.status || "succeeded"),
                },
              };
            }
            return c;
          });
          return {
            ...x,
            toolCalls: calls,
            started_at: startIso || x.started_at,
            created_at: doneIso,
            ...(computedDur !== undefined ? { duration_ms: computedDur } : {}),
            ...(evt.cached ? { cached: true } : {}),
          };
        }, true);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("memento_ask_done", {
              detail: { conversation_id: cursor.convId || activeConversationIdRef.current },
            })
          );
        }
      } else if (evt.type === "error") {
        sawDone = true;
        streamingRef.current = false;
        setStreaming(false);
        setIsReconnecting(false);
        if (askCache) {
          askCache.streaming = false;
          askCache.activeRun = null;
        }
        postLiveActivity("end", {
          status: "error",
          currentStep: `发生错误: ${(evt.message || t.ask.error || "").slice(0, 36)}`,
        });
        patchLast(
          (x) => ({ ...x, content: evt.message || t.ask.error, error: true, created_at: x.created_at || new Date().toISOString() }),
          true
        );
      }
    };

    try {
      for (;;) {
        // Watchdog: server emits keepalive every 8s. If no data arrives for 16s,
        // the TCP socket is dead (common after mobile app switch / NAT timeout). Cancel and let followRun reconnect.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const readPromise = reader.read();
        const timeoutPromise = new Promise<{ done: true; value: undefined }>((_, reject) => {
          timer = setTimeout(() => {
            try { reader.cancel(); } catch {}
            reject(new Error("Stream idle timeout (zombie socket detected)"));
          }, 16000);
        });

        const { done, value } = await Promise.race([readPromise, timeoutPromise]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        frames.forEach(handleFrame);
        if (sawDone) {
          try {
            await reader.cancel();
          } catch {}
          break;
        }
      }
      if (buffer.trim()) handleFrame(buffer);
    } catch {
      // Reader read interrupted (network hiccup, socket drop, etc.)
    } finally {
      if (kickStreamRef.current === kick) kickStreamRef.current = null;
      try {
        reader.releaseLock();
      } catch {}
    }
    return sawDone;
  }, [patchLast, persistCurrentConfig, t, selectedDevice, normalizeDeviceId, postNativeLiveActivity, updateFollowUps]);

  const followRun = useCallback(async (cursor: RunCursor, ctrl: AbortController) => {
    // The run has ended: show the saved conversation, unless this page has moved on meanwhile
    // (writing it then put the old conversation over the one opened, or into a new chat)
    const showSaved = async () => {
      const data = await api.getAskConversation(cursor.convId!, 40).catch(() => null);
      if (ctrl.signal.aborted || activeConversationIdRef.current !== cursor.convId) return;
      if (data?.turns) {
        const merged = mergeFinishedTurns(turnsRef.current, data.turns);
        turnsRef.current = merged;
        setTurns(merged);
      }
      scrollConversationToBottom(true);
    };
    let attempt = 1;
    while (!ctrl.signal.aborted) {
      if (attempt > 1) {
        setIsReconnecting(true);
      }
      try {
        const res = await authFetch(
          `${getApiBase()}/api/ask/conversations/${cursor.convId}/stream?after=${cursor.lastId}`,
          { signal: ctrl.signal },
        );
        if (res.status === 404) {
          setIsReconnecting(false);
          postNativeLiveActivity("end", {
            conversationId: cursor.convId,
            status: "done",
            currentStep: "任务完成",
          });
          // Finished and no longer held by the server: the saved conversation has it all.
          await showSaved();
          return;
        }
        if (res.ok && res.body) {
          setIsReconnecting(false);
          const finished = await consumeRun(res, cursor, ctrl);
          if (finished) return;
        }
      } catch (err) {
        if ((err as Error)?.name === "AbortError" || ctrl.signal.aborted) {
          setIsReconnecting(false);
          return;
        }
        setIsReconnecting(true);
      }

      if (ctrl.signal.aborted) {
        setIsReconnecting(false);
        return;
      }

      // Check server status before sleeping or retrying: is the task still active on the server?
      try {
        const status = await api.getAskRunStatus(cursor.convId!, ctrl.signal);
        if (status.ok && !status.run) {
          setIsReconnecting(false);
          postNativeLiveActivity("end", {
            conversationId: cursor.convId,
            status: "done",
            currentStep: "任务完成",
          });
          await showSaved();
          return;
        }
        const run = status.run;
        if (run) {
          if (run.done || run.cancelled) {
            setIsReconnecting(false);
            postNativeLiveActivity("end", {
              conversationId: cursor.convId,
              status: run.cancelled ? "cancelled" : (run.failed ? "error" : "done"),
              currentStep: run.cancelled ? "任务已取消" : (run.failed ? "任务失败" : "任务完成"),
            });
            await showSaved();
            return;
          }
          // Server confirmed task is still running: keep reconnecting!
          if (attempt > 10) attempt = 3;
        }
      } catch {
        // Network error checking status; continue reconnect loop
      }

      attempt++;
      const isVisible = typeof document !== "undefined" && document.visibilityState === "visible";
      const maxDelay = isVisible ? 1500 : 10000;
      const sleepTime = Math.min(600 * attempt, maxDelay);
      await interruptibleSleep(sleepTime, ctrl.signal);
    }
    setIsReconnecting(false);
  }, [consumeRun, scrollConversationToBottom, postNativeLiveActivity, setTurns]);

  const finishStream = useCallback((ctrl: AbortController) => {
    setIsReconnecting(false);
    if (abortRef.current !== ctrl) return; // superseded by a newer stream
    if (rafIdRef.current) window.cancelAnimationFrame(rafIdRef.current);
    turnsDirtyRef.current = false;

    // If the component is unmounting while a task is still active and user did NOT explicitly cancel,
    // preserve activeRun in askCache so switching back can seamlessly reattach.
    if (isUnmountedRef.current && !userCancelledRef.current) {
      return;
    }

    const finalTurns = [...turnsRef.current];
    if (finalTurns.length > 0) {
      const last = finalTurns[finalTurns.length - 1];
      if (last.role === "assistant" && !last.created_at) {
        const finIso = new Date().toISOString();
        const normStart = normalizeIsoTimestamp(last.started_at);
        const dur = normStart ? Math.max(0, new Date(finIso).getTime() - new Date(normStart).getTime()) : undefined;
        finalTurns[finalTurns.length - 1] = {
          ...last,
          started_at: normStart || last.started_at,
          created_at: finIso,
          ...(dur !== undefined && !last.duration_ms ? { duration_ms: dur } : {}),
        };
        turnsRef.current = finalTurns;
      }
    }
    streamingTurnStoreRef.current.set(null);
    setTurns(finalTurns);
    if (!userCancelledRef.current) {
      pendingScrollToBottomRef.current = true;
      scrollConversationToBottom(true);
    }
    streamingRef.current = false;
    setStreaming(false);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("memento_ask_done", {
          detail: { conversation_id: activeConversationIdRef.current },
        })
      );
    }
    if (askCache) {
      askCache.streaming = false;
      askCache.activeRun = null;
    }
    userCancelledRef.current = false;
    setCompactMode(false);
    setSessionCostTick((n) => n + 1);
    abortRef.current = null;
    loadConversations();
    if (activeConversationIdRef.current) {
      saveLocalConvSnapshot({
        id: activeConversationIdRef.current,
        turns: finalTurns,
        executionMode,
        selectedModel,
        selectedEffort,
        cwd,
        selectedDevice,
        selectedProjectId,
        selectedProjectTitle: selectedProjectTitleRef.current,
        selectedSessionId,
        worktreeMode,
        codeDevice,
        hasMoreTurns: false,
        totalTurns: finalTurns.length,
      });
    }
  }, [
    setTurns,
    loadConversations,
    scrollConversationToBottom,
    executionMode,
    selectedModel,
    selectedEffort,
    cwd,
    selectedDevice,
    selectedProjectId,
    selectedSessionId,
    worktreeMode,
    codeDevice,
  ]);

  // Show a run that is still going (opened from history, or after a reload).
  const attachRun = useCallback(async (convId: string, question: string, baseTurns: Turn[], runImages?: string[]) => {
    abortRef.current?.abort();
    userCancelledRef.current = false;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    lastSentQuestionRef.current = question;

    let turnsToUse = [...baseTurns];
    const len = turnsToUse.length;
    const last = len > 0 ? turnsToUse[len - 1] : null;
    const secondLast = len > 1 ? turnsToUse[len - 2] : null;
    const runStartedIso = askCache?.activeRun?.startedAt
      ? new Date(normalizeEpochMs(askCache.activeRun.startedAt)).toISOString()
      : new Date().toISOString();
    const effectiveImgs = (runImages && runImages.length > 0) ? runImages : undefined;

    if (last?.role === "assistant" && secondLast?.role === "user" && secondLast.content === question) {
      // Already ends with user question and assistant placeholder, reset assistant content and toolCalls for clean replay
      const normUserCreated = normalizeIsoTimestamp(secondLast.created_at) || runStartedIso;
      const normAsstStarted = normalizeIsoTimestamp(last.started_at) || normUserCreated;
      turnsToUse = [
        ...turnsToUse.slice(0, -2),
        { ...secondLast, images: secondLast.images || effectiveImgs, created_at: normUserCreated },
        { role: "assistant", content: "", toolCalls: [], started_at: normAsstStarted },
      ];
    } else if (last?.role === "user" && last.content === question) {
      // Ends with user question, append assistant placeholder
      const normUserCreated = normalizeIsoTimestamp(last.created_at) || runStartedIso;
      turnsToUse[turnsToUse.length - 1] = { ...last, images: last.images || effectiveImgs, created_at: normUserCreated };
      turnsToUse.push({ role: "assistant", content: "", toolCalls: [], started_at: normUserCreated });
    } else {
      // Normal case: append both user and assistant
      turnsToUse.push(
        { role: "user", content: question, images: effectiveImgs, created_at: runStartedIso },
        { role: "assistant", content: "", toolCalls: [], started_at: runStartedIso }
      );
    }

    turnsRef.current = turnsToUse;
    const activeAttachTurn = turnsToUse.length > 0 && turnsToUse[turnsToUse.length - 1].role === "assistant"
      ? turnsToUse[turnsToUse.length - 1]
      : null;
    if (activeAttachTurn) {
      streamingTurnStoreRef.current.set(activeAttachTurn);
      setStaticTurns(turnsToUse.slice(0, -1));
    } else {
      streamingTurnStoreRef.current.set(null);
      setStaticTurns(turnsToUse);
    }
    streamingRef.current = true;
    setStreaming(true);
    if (askCache) {
      askCache.streaming = true;
      askCache.activeRun = {
        convId,
        question,
        startedAt: normalizeEpochMs(askCache.activeRun?.startedAt),
      };
    }
    try {
      await followRun({ lastId: 0, convId }, ctrl);
    } finally {
      finishStream(ctrl);
    }
  }, [finishStream, followRun]);
  attachRunRef.current = attachRun;

  // The stop button: ends the run on the server, including its device tasks.
  // Closing or leaving the page only detaches; the run keeps going.
  const stopRun = useCallback(() => {
    userCancelledRef.current = true;
    const convId = activeConversationIdRef.current;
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
    options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[] }
  ) => {
    const rawQuestion = textToSend.trim();
    const sendImages = options?.images || [];
    if ((!rawQuestion && sendImages.length === 0) || streamingRef.current) return;
    const question = rawQuestion || (sendImages.length > 0 ? (locale === "zh-CN" ? "请分析这张图片" : "Please analyze this image") : "");
    lastSentQuestionRef.current = question;
    userCancelledRef.current = false;
    isNewChatModeRef.current = false;

    const effectiveSessionId = options?.overrideSessionId !== undefined ? options.overrideSessionId : selectedSessionId;

    // Snapshot history BEFORE appending, preserving tool execution results for follow-up turns
    const history = turns
      .filter((x) => !x.error)
      .map((x) => ({
        role: x.role,
        content: x.content,
        images: x.images,
        created_at: x.created_at,
        started_at: x.started_at,
        duration_ms: x.duration_ms,
        tool_calls: x.toolCalls?.map((tc) => ({
          name: tc.name,
          args: tc.args,
          device_name: tc.device_name || tc.result?.device_name,
          status: tc.result?.status,
          exit_code: tc.result?.exit_code,
          stdout: tc.result?.stdout ? tc.result.stdout.slice(-2000) : undefined,
          stderr: tc.result?.stderr ? tc.result.stderr.slice(-2000) : undefined,
          error: tc.result?.error,
        })),
      }));

    setInput("");
    if (askCache) {
      askCache.input = "";
    }
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setIsConfigCollapsed(true);
    }
    const nowIso = new Date().toISOString();
    const userTurn: Turn = { role: "user", content: question, images: sendImages.length > 0 ? sendImages : undefined, created_at: nowIso };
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
      // The whole cascade: opening this conversation from the cache sets every field from it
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
    const cursor: RunCursor = { lastId: 0, convId: activeConversationId || null };
    if (askCache) {
      askCache.streaming = true;
      askCache.activeRun = {
        convId: activeConversationId || "",
        question,
        startedAt: Date.now(),
      };
    }

    try {
      const res = await authFetch(`${getApiBase()}/api/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question,
          images: sendImages.length > 0 ? sendImages : undefined,
          // Lets the server attach a retried send to the run it already started.
          request_id: crypto.randomUUID(),
          conversation_id: activeConversationId || undefined,
          history,
          device_id: selectedDevice,
          // What the selectors show, "" included (no folder / project / session): left out, the server
          // would fall back to what the conversation used before, a cleared or switched one too
          cwd: cwd.trim(),
          agent_mode: selectedDevice !== "ask_only",
          execution_mode: executionMode,
          // Sent even when "": that is the choice of the CLI's own default, not "keep the last one"
          model: selectedModel,
          effort: selectedEffort,
          permission_mode: permissionMode,
          session_id: effectiveSessionId,
          // Only retrying compacted asks for it; left out, the session goes on in place (the server starts
          // one from a snapshot only on a device the session isn't on)
          compact_mode: options?.forceCompact || undefined,
          project_id: selectedProjectId,
          worktree: worktreeMode && isCliAgentMode(executionMode) ? true : undefined,
          // "" goes too: it clears a code device the conversation had
          source_device_id: isCliAgentMode(executionMode) && isConcreteDevice(selectedDevice) ? codeDevice : undefined,
        }),
        signal: ctrl.signal,
      });

      if (!res.ok || !res.body) {
        const busy = res.status === 409;
        patchLast((x) => ({ ...x, content: busy ? "这个对话还有任务在运行，请等它结束或先停止" : t.ask.error, error: true }));
        return;
      }

      const done = await consumeRun(res, cursor, ctrl);
      // The run lives on the server: a dropped connection reattaches, never resends.
      if (!done && !ctrl.signal.aborted && cursor.convId) await followRun(cursor, ctrl);
    } catch (err) {
      if ((err as Error)?.name !== "AbortError" && !userCancelledRef.current) {
        if (cursor.convId && !ctrl.signal.aborted) {
          await followRun(cursor, ctrl);
        } else {
          patchLast((x) => ({ ...x, content: x.content || t.ask.error, error: true }));
        }
      }
    } finally {
      finishStream(ctrl);
    }
  }, [activeConversationId, consumeRun, cwd, executionMode, finishStream, followRun, locale, patchLast, selectedDevice, selectedEffort, selectedModel, selectedProjectId, selectedSessionId, turns, t, worktreeMode, codeDevice, permissionMode, scrollConversationToBottom, setInput]);

  // A follow-up while the reply runs: into the running agent when it reads input mid-run (it sees it at its
  // next step), else queued and sent as the next message when this reply ends. Any number, one after another.
  const sendFollowUp = useCallback((text: string, images: string[]) => {
    const at = Date.now();
    const id = `fu-${at}-${Math.random().toString(36).slice(2, 8)}`;
    const convId = activeConversationIdRef.current;
    followUpConvRef.current = convId;
    const taskId = images.length === 0 ? steerableTaskId(turnsRef.current) : null;
    if (!taskId) {
      // Nothing running takes it: the server keeps text for the next message (images stay on this page)
      updateFollowUps((items) => [...items, { id, text, at, images, status: "queued" }]);
      if (convId && text.trim() && images.length === 0) {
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
      if (!textToSend && currentImgs.length === 0) return;
      const imgs = currentImgs.map((img) => img.dataUrl);
      if (currentImgs.length > 0) setAttachedImages([]);
      if (streamingRef.current) sendFollowUp(textToSend, imgs);
      else sendWithText(textToSend, { images: imgs });
    },
    [sendWithText, sendFollowUp]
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
        const { text, images } = nextMessage(local, held);
        if (!text && !images.length) return;
        if (userCancelledRef.current || convId !== activeConversationIdRef.current) {
          setInput((cur) => {
            const next = [text, cur].filter(Boolean).join("\n\n");
            if (askCache) askCache.input = next;
            return next;
          });
          return;
        }
        sendWithTextRef.current(text, { images });
      } finally {
        flushingFollowUpsRef.current = false;
      }
    })();
  }, [streaming, updateFollowUps, setInput]);

  const handleRetryLastTurn = useCallback(() => {
    if (streamingRef.current) return;
    const lastUserTurn = [...turns].reverse().find((t) => t.role === "user");
    if (!lastUserTurn || !lastUserTurn.content) return;
    setTurns((prev) => {
      const idx = prev.findLastIndex((t) => t.role === "assistant" && t.error);
      if (idx !== -1) {
        return prev.slice(0, idx - 1 >= 0 && prev[idx - 1].role === "user" ? idx - 1 : idx);
      }
      return prev;
    });
    sendWithText(lastUserTurn.content, { images: lastUserTurn.images });
  }, [turns, sendWithText, setTurns]);

  const handleSmartCompactAndRetry = useCallback(
    (targetSid?: string) => {
      const sidToUse = targetSid || selectedSessionId;
      if (sidToUse) {
        setSelectedSessionId(sidToUse);
      }
      setCompactMode(true);
      const lastUserTurn = [...turnsRef.current].reverse().find((t) => t.role === "user" && t.content);
      if (lastUserTurn?.content) {
        sendWithText(lastUserTurn.content, { forceCompact: true, overrideSessionId: sidToUse });
      }
    },
    [selectedSessionId, sendWithText]
  );

  useEffect(() => {
    if (qParam && !initialSentRef.current && !streaming) {
      initialSentRef.current = true;
      sendWithText(qParam);
    }
  }, [qParam, streaming, sendWithText]);

  // 全局快捷键与事件监听: Cmd/Ctrl+K 聚焦、Cmd+Shift+O 新建、Cmd+Shift+E 导出，memento_fill_input 一键错误排查与填充
  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleFillInput = (e: any) => {
      const text = e?.detail?.text;
      const autoSubmit = Boolean(e?.detail?.autoSubmit);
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
      const hasModifier = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      // Cmd/Ctrl + Shift + O: 一键新建对话
      if (hasModifier && e.shiftKey && key === "o") {
        e.preventDefault();
        startNewChat();
        return;
      }

      // Cmd/Ctrl + Shift + E: 一键导出 Markdown 研报
      if (hasModifier && e.shiftKey && key === "e") {
        e.preventDefault();
        handleExportMarkdown();
        return;
      }

      // Cmd/Ctrl + Shift + H / S: 切换历史抽屉
      if (hasModifier && e.shiftKey && (key === "h" || key === "s")) {
        e.preventDefault();
        setHistoryOpen((prev) => !prev);
        return;
      }

      // Cmd/Ctrl + J: 打开终端；Cmd/Ctrl + Shift + G: 打开代码改动（逐行 Diff / 提交 / PR）
      if (hasModifier && !e.shiftKey && key === "j") {
        e.preventDefault();
        setGitDiffInit({ tab: "terminal" });
        setGitDiffOpen(true);
        return;
      }
      if (hasModifier && e.shiftKey && key === "g") {
        e.preventDefault();
        setGitDiffInit(null);
        setGitDiffOpen(true);
        return;
      }

      // Cmd/Ctrl + Shift + A: 切换权限模式（Claude Code）
      if (hasModifier && e.shiftKey && key === "a" && supportsPermissionModes(executionModeRef.current)) {
        e.preventDefault();
        setPermissionMode((prev) => {
          const ids = PERMISSION_MODE_OPTIONS.map((o) => o.id);
          const next = ids[(ids.indexOf(prev) + 1) % ids.length]!;
          rememberPermissionMode(next);
          persistCurrentConfig({ permission_mode: next });
          showInAppToast(isZh ? "权限模式" : "Permission mode", permissionModeLabel(next, isZh));
          return next;
        });
        return;
      }

      // Cmd/Ctrl + .: 停止运行（和 Esc 一样）
      if (hasModifier && key === "." && streaming && abortRef.current) {
        e.preventDefault();
        stopRun();
        return;
      }

      // Cmd/Ctrl + /: 快捷键一览
      if (hasModifier && key === "/") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      // Cmd/Ctrl + K: 聚焦输入框或历史搜索框
      if (hasModifier && key === "k") {
        e.preventDefault();
        if (historyOpen) {
          const searchInput =
            document.querySelector<HTMLInputElement>('input[placeholder*="搜索"]') ||
            document.querySelector<HTMLInputElement>('input[placeholder*="Search"]');
          searchInput?.focus();
        } else {
          composerRef.current?.focus();
        }
        return;
      }

      // Escape: 关闭侧边栏或中止流式生成
      if (e.key === "Escape") {
        if (historyOpen) {
          e.preventDefault();
          setHistoryOpen(false);
          return;
        }
        if (streaming && abortRef.current) {
          e.preventDefault();
          stopRun();
          return;
        }
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.removeEventListener("keydown", handleGlobalKeyDown);
      window.removeEventListener("memento_fill_input", handleFillInput);
    };
  }, [historyOpen, streaming, sendWithText, startNewChat, handleExportMarkdown, stopRun, persistCurrentConfig, isZh, setInput]);

  // Expose global task cancellation for Native App / Live Activity bridge
  useEffect(() => {
    if (typeof window === "undefined") return;
    (window as any).__memento_stop_task = (convId?: string) => {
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
      delete (window as any).__memento_stop_task;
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
    [persistCurrentConfig, devices]
  );

  const loadProjectsForMode = useCallback(
    async (mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => {
      const toolMap: Record<string, string> = {
        codex: "codex",
        claude: "claude_code",
        antigravity: "antigravity",
        workbuddy: "workbuddy",
      };
      const toolId = toolMap[mode];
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
        if (isRestoringRef.current) return;

        const pref = preferredTitle || projectsRef.current.find((p) => p.id === curProjId)?.title;
        let target = pref
          ? list.find((p) => p.title?.toLowerCase() === pref.toLowerCase() || p.slug?.toLowerCase().endsWith(`/${pref.toLowerCase()}`))
          : undefined;
        if (!target && curProjId) target = list.find((p) => p.id === curProjId);
        // Pick a project for a device that was picked; in auto mode picking one would also pick the device
        if (!target && !curProjId && isConcreteDevice(devToUse)) target = list[0];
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
    [handleSelectProject, persistCurrentConfig]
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
    setCwd("");
    setShowCwd(false);
    persistCurrentConfig({ source_device_id: next, project_id: "", session_id: "", cwd: "" });
    loadProjectsForMode(executionModeRef.current, selectedDeviceRef.current);
  };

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
        try {
          localStorage.setItem("memento_last_ask_conv_id", id);
        } catch {}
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
      if (matchedAskConv) {
        openSessionConversation(matchedAskConv.id);
        try {
          const detail = await api.getAskConversation(matchedAskConv.id, 40);
          if (superseded()) return;
          if (detail) upsertConversationSummary(detail, targetSession.title);
          if (detail?.device_id && detail.device_id !== "auto") {
            setSelectedDevice(normalizeDeviceId(detail.device_id));
          }
          if (detail?.turns && detail.turns.length > 0) {
            setEmptyConvId(null);
            setTurns(detail.turns);
            return;
          }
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
          });
          if (superseded()) return;
          if (ensured && ensured.id) {
            upsertConversationSummary(ensured, targetSession.title);
            openSessionConversation(ensured.id);
            if (ensured.device_id && ensured.device_id !== "auto") {
              setSelectedDevice(normalizeDeviceId(ensured.device_id));
            }
            if (ensured.turns && ensured.turns.length > 0) {
              setEmptyConvId(null);
              setTurns(ensured.turns);
              return;
            }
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
    [conversations, normalizeDeviceId, sessions, startNewChat, takeOverCascade, upsertConversationSummary, detachStream, loadConversation, persistCurrentConfig, setTurns]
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
        <div key={`preview-${turn.role}-${turn.created_at || ""}-${i}`} style={{ contentVisibility: "auto", containIntrinsicSize: "0 140px" }}>
          {turn.role === "user" ? (
            <UserBubble index={i} content={turn.content} images={turn.images} createdAt={turn.created_at} />
          ) : (
            <AssistantBubble
              index={i}
              turn={turn}
              isLast={false}
              streaming={false}
              isReconnecting={false}
              prevUserCreatedAt={i > 0 && previewTurns[i - 1]?.role === "user" ? previewTurns[i - 1].created_at : undefined}
              prevUserContent={i > 0 && previewTurns[i - 1]?.role === "user" ? previewTurns[i - 1].content : undefined}
              onSourcesClick={handleSourcesClick}
              onSmartCompactAndRetry={handleSmartCompactAndRetry}
              t={t}
            />
          )}
        </div>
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
  let placeholderText = t.ask.placeholderAgent;
  let compactPlaceholderText = isZh ? "向 AI 执事提问..." : "Ask Memento...";
  if (executionMode === "claude") {
    placeholderText = isZh ? "向 Claude Code 派发任务或提问..." : (t.ask.placeholderClaude || "Dispatch task to Claude Code...");
    compactPlaceholderText = isZh ? "向 Claude Code 提问..." : "Ask Claude Code...";
  } else if (executionMode === "codex") {
    placeholderText = isZh ? "向 Codex 派发任务或提问..." : (t.ask.placeholderCodex || "Dispatch task to OpenAI Codex...");
    compactPlaceholderText = isZh ? "向 Codex 提问..." : "Ask Codex...";
  } else if (executionMode === "antigravity") {
    placeholderText = isZh ? "向 Antigravity 派发任务或提问..." : (t.ask.placeholderAntigravity || "Dispatch task to Antigravity...");
    compactPlaceholderText = isZh ? "向 Antigravity 提问..." : "Ask Antigravity...";
  } else if (executionMode === "workbuddy") {
    placeholderText = isZh ? "向 WorkBuddy 派发任务或提问..." : "Dispatch task to WorkBuddy...";
    compactPlaceholderText = isZh ? "向 WorkBuddy 提问..." : "Ask WorkBuddy...";
  } else if (executionMode === "shell") {
    placeholderText = isZh ? "输入要在目标机执行的 Shell 命令..." : (t.ask.placeholderShell || "Execute Shell command on target device...");
    compactPlaceholderText = isZh ? "输入 Shell 命令..." : "Run shell command...";
  } else if (selectedDevice === "ask_only") {
    placeholderText = t.ask.placeholderAskOnly;
    compactPlaceholderText = isZh ? "向 AI 执事提问..." : "Ask Memento...";
  } else if (currentDev) {
    placeholderText = isZh ? `在 ${currentDev.name} 上执行任务或提问...` : `Run task or question on ${currentDev.name}...`;
    compactPlaceholderText = isZh ? "向 AI 执事提问..." : "Ask Memento...";
  }

  // Active question waiting for user input across recent turns
  const activeWaitingQuestion = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (turn.toolCalls) {
        for (const tc of turn.toolCalls) {
          const events = tc.result?.events;
          if (events && Array.isArray(events)) {
            const q = events.find(
              (e: any) => e.kind === "question" && (e.status === "waiting" || !e.status) && !e.answer
            ) as any;
            if (q) {
              return {
                question: q,
                taskId: tc.result?.task_id || tc.id,
                device: tc.result?.device_name || tc.device_name || "",
              };
            }
          }
        }
      }
    }
    return null;
  }, [turns]);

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

  const displayConvTitleRef = useRef(displayConvTitle);
  useEffect(() => {
    displayConvTitleRef.current = displayConvTitle;
  }, [displayConvTitle]);

  const activeConvAgent = useMemo(() => {
    let turnInferredMode = "";
    let turnInferredModel = "";
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i] as any;
      const tMode = String(t?.execution_mode || t?.executionMode || "").toLowerCase().trim();
      if (!turnInferredModel && t?.model) {
        turnInferredModel = String(t.model);
      }
      // The latest answer that recorded its mode decides, "ai" included: an AI answer's calls name the agent
      // it dispatched (binary "claude"), which is not the conversation's tool
      if (!turnInferredMode && tMode) {
        turnInferredMode = tMode;
        break;
      }
      const tcs = t?.toolCalls || t?.tool_calls;
      if (!turnInferredMode && Array.isArray(tcs)) {
        for (let j = tcs.length - 1; j >= 0; j--) {
          const tc = tcs[j];
          const bin = String(
            tc?.args?.binary || tc?.binary || tc?.call?.binary || tc?.result?.binary || tc?.name || ""
          ).toLowerCase();
          if (bin.includes("agy") || bin.includes("antigravity")) {
            turnInferredMode = "antigravity";
            break;
          }
          if (bin.includes("workbuddy") || bin.includes("codebuddy")) {
            turnInferredMode = "workbuddy";
            break;
          }
          if (bin.includes("claude")) {
            turnInferredMode = "claude";
            break;
          }
          if (bin.includes("codex")) {
            turnInferredMode = "codex";
            break;
          }
        }
      }
      if (turnInferredMode) break;
    }

    const savedMode = String(
      activeConversation?.config?.execution_mode ||
      activeConversation?.config?.executionMode ||
      ""
    ).toLowerCase().trim();

    const effectiveMode =
      executionMode && executionMode !== "ai"
        ? executionMode
        : (turnInferredMode && turnInferredMode !== "ai" ? turnInferredMode : "") ||
          (turnInferredMode === "ai" ? "ai" : "") ||
          (savedMode && savedMode !== "ai" ? savedMode : executionMode || savedMode);

    const effectiveModel =
      selectedModel || turnInferredModel || activeConversation?.config?.model || "";

    return resolveConversationAgent({
      ...(activeConversation || { id: activeConversationId || "temp", title: displayConvTitle }),
      title: displayConvTitle || activeConversation?.title || "",
      config: {
        ...(activeConversation?.config || {}),
        executionMode: effectiveMode,
        execution_mode: effectiveMode,
        model: effectiveModel,
      },
    } as any);
  }, [activeConversation, activeConversationId, displayConvTitle, executionMode, selectedModel, turns]);

  const activeConvAgentColor = useMemo(() => {
    switch (activeConvAgent.brandId) {
      case "claude_code":
        return "#D97757";
      case "antigravity":
        return "#3186FF";
      case "codex":
        return "#10A37F";
      case "workbuddy":
        return "#0EC7A8";
      default:
        return activeConvAgent.id === "shell" ? "#38BDF8" : "var(--aurora-accent)";
    }
  }, [activeConvAgent]);


  const getTurnAbsIndex = useCallback((localIdx: number) => {
    const curTurns = turnsRef.current;
    const t = curTurns[localIdx] as any;
    if (t && typeof t.index === "number") {
      return t.index;
    }
    const baseOffset = totalTurns > curTurns.length ? totalTurns - curTurns.length : 0;
    return baseOffset + localIdx;
  }, [totalTurns]);

  const toggleSelectTurn = useCallback((index: number) => {
    setSelectedTurnIndices((prev) =>
      prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index]
    );
  }, []);

  const handleShareSelectedTurns = useCallback(() => {
    const convId = activeConversationIdRef.current;
    if (!convId || selectedTurnIndices.length === 0) return;
    const sorted = [...selectedTurnIndices].sort((a, b) => a - b);
    const absIndices = sorted.map(getTurnAbsIndex);
    const targetId = `${convId}:${absIndices.join(",")}`;
    const shareTitle = `${displayConvTitleRef.current || "Memento"} · 精选 (${sorted.length} 条消息)`;
    setShareTargetId(targetId);
    setShareTitle(shareTitle);
    setShareModalOpen(true);
  }, [selectedTurnIndices, getTurnAbsIndex]);

  const handleShareAssistantTurn = useCallback((assistantIndex: number) => {
    const convId = activeConversationIdRef.current;
    if (!convId) return;
    const curTurns = turnsRef.current;
    const localIndices =
      assistantIndex > 0 && curTurns[assistantIndex - 1]?.role === "user"
        ? [assistantIndex - 1, assistantIndex]
        : [assistantIndex];
    const turnIndices = localIndices.map(getTurnAbsIndex);
    const questionTurn =
      assistantIndex > 0 && curTurns[assistantIndex - 1]?.role === "user"
        ? curTurns[assistantIndex - 1]
        : curTurns[assistantIndex];
    const assistantTurn = curTurns[assistantIndex];
    const excerpt = questionTurn?.content?.trim().slice(0, 36) || "问答";
    const shareTitle = `${displayConvTitleRef.current || "Memento"} · 提问：${excerpt}${questionTurn?.content?.trim().length > 36 ? "..." : ""}`;
    setShareTargetId(`${convId}:${turnIndices.join(",")}`);
    setShareTitle(shareTitle);
    setShareContent(assistantTurn?.content || "");
    setShareInitialTab(assistantTurn?.content && assistantTurn.content.length > 50 ? "publish" : "link");
    setShareModalOpen(true);
  }, [getTurnAbsIndex]);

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

  const renderedTurns = useMemo(() => {
    const slice = visibleTurnStart > 0 ? turns.slice(visibleTurnStart) : turns;
    return slice.map((turn, offset) => {
      const i = visibleTurnStart + offset;
      const prevUserCreatedAt =
        turn.role === "assistant" && i > 0 && turns[i - 1]?.role === "user"
          ? turns[i - 1].created_at
          : undefined;
      const prevUserContent =
        turn.role === "assistant" && i > 0 && turns[i - 1]?.role === "user" ? turns[i - 1].content : undefined;

      const isSelected = selectedTurnIndices.includes(i);
      const convKeyPrefix = activeConversationId || "new";
      const stableKey = `${convKeyPrefix}-${(turn as any).id || (turn.created_at ? `${turn.role}-${turn.created_at}-${i}` : `turn-${i}`)}`;
      const isNearEnd = i >= turns.length - 3;

      return (
        <div
          key={stableKey}
          className={selectTurnsMode ? "flex items-start gap-2.5 my-1.5 transition-all group/turn-row" : ""}
          style={!isNearEnd ? { contentVisibility: "auto", containIntrinsicSize: "0 140px" } : undefined}
        >
          {selectTurnsMode && (
            <div
              onClick={() => toggleSelectTurn(i)}
              className="pt-2 sm:pt-3 shrink-0 cursor-pointer select-none flex items-center justify-center"
              title={isSelected ? "取消选择" : "选择此条消息"}
            >
              <div
                className={`w-5 h-5 rounded-md border flex items-center justify-center transition-all ${
                  isSelected
                    ? "bg-[var(--aurora-primary-grad)] border-[var(--aurora-primary-grad)] text-white shadow-sm"
                    : "border-[var(--aurora-border-strong)] bg-[var(--aurora-chip)] hover:border-[var(--aurora-accent)] text-transparent"
                }`}
              >
                <Icon name="check" size={13} style={{ strokeWidth: 3 }} />
              </div>
            </div>
          )}
          <div className="flex-1 min-w-0">
            {turn.role === "user" ? (
              <UserBubble
                index={i}
                content={turn.content}
                images={turn.images}
                createdAt={turn.created_at}
                origin={turn.origin}
              />
            ) : (
              <AssistantBubble
                index={i}
                turn={turn}
                isLast={i === turns.length - 1}
                streaming={i === turns.length - 1 ? streaming : false}
                isReconnecting={i === turns.length - 1 ? isReconnecting : false}
                prevUserCreatedAt={prevUserCreatedAt}
                prevUserContent={prevUserContent}
                onSourcesClick={handleSourcesClick}
                onSmartCompactAndRetry={handleSmartCompactAndRetry}
                onRetry={i === turns.length - 1 ? handleRetryLastTurn : undefined}
                onShareTurn={handleShareAssistantTurn}
                t={t}
              />
            )}
          </div>
        </div>
      );
    });
  }, [
    activeConversationId,
    turns,
    visibleTurnStart,
    streaming,
    isReconnecting,
    handleSourcesClick,
    handleSmartCompactAndRetry,
    handleRetryLastTurn,
    selectTurnsMode,
    selectedTurnIndices,
    toggleSelectTurn,
    handleShareAssistantTurn,
    t,
  ]);

  const handleOpenHistoryTopBar = useCallback(() => {
    setHistoryOpen(true);
    void loadConversations("all");
  }, [loadConversations]);

  const handleOpenQuotaTopBar = useCallback(() => {
    setQuotaOpen(true);
  }, []);

  const handleToggleSelectTurnsTopBar = useCallback(() => {
    setSelectTurnsMode((prev) => !prev);
    setSelectedTurnIndices([]);
  }, []);

  const handleShareTopBar = useCallback(() => {
    const cid = activeConversationIdRef.current;
    if (cid) openSingleShare(cid, displayConvTitleRef.current);
  }, [openSingleShare]);

  const handleOpenFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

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
    } catch (e: any) {
      showInAppToast(isZh ? "压缩失败" : "Compaction failed", e?.message || String(e));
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
    } catch (e: any) {
      showInAppToast(isZh ? "操作失败" : "Failed", e?.message || String(e));
    }
  }, [isCompactingAi, isZh]);

  const handleWarmupAsk = useCallback(() => {
    if (!warmedAskRef.current) {
      warmedAskRef.current = true;
      api.warmupAsk().catch(() => {});
    }
  }, []);

  // Git Diff Reviewer, Hidden Turn Checkpoints & Cross-Agent Handoff state
  const [gitDiffOpen, setGitDiffOpen] = useState(false);
  const [gitDiffInit, setGitDiffInit] = useState<OpenGitDiffEventDetail | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);

  const effectiveGitDevice = useMemo(() => {
    if (isConcreteDevice(codeDevice)) return codeDevice;
    if (isConcreteDevice(selectedDevice)) return selectedDevice;
    const convDev = activeConversation?.device_id || (activeConversation?.config?.device_id as string | undefined) || "";
    return isConcreteDevice(convDev) ? convDev : "";
  }, [codeDevice, selectedDevice, activeConversation]);

  const effectiveGitCwd = useMemo(() => {
    return (
      cwd ||
      activeConversation?.cwd ||
      (activeConversation?.config?.cwd as string | undefined) ||
      ""
    ).trim();
  }, [cwd, activeConversation]);

  const effectiveGitDeviceName = useMemo(() => {
    if (!effectiveGitDevice) return "";
    return devices.find((d) => d.device_id === effectiveGitDevice)?.name || effectiveGitDevice;
  }, [devices, effectiveGitDevice]);

  const canReviewGit = Boolean(effectiveGitDevice && effectiveGitCwd);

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

  // Desktop SnapShots: receive captured desktop window image & title from Electron global shortcut / tray.
  useEffect(() => {
    const onSnap = (ev: Event) => {
      const detail = (ev as CustomEvent<{ title?: string; dataUrl?: string }>).detail;
      if (!detail?.dataUrl) return;
      const title = detail.title || (isZh ? "桌面窗口截图" : "Desktop Snapshot");
      setAttachedImages((prev) => {
        if (prev.length >= 6) return prev;
        return [
          ...prev,
          {
            id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: `${title.slice(0, 32)}.png`,
            dataUrl: detail.dataUrl!,
            size: Math.round((detail.dataUrl!.length * 3) / 4),
          },
        ];
      });
      const existing = composerRef.current?.getValue?.() || "";
      const tag = isZh ? `[桌面窗口截图: ${title}] ` : `[Desktop Snapshot: ${title}] `;
      if (!existing.includes(tag)) {
        composerRef.current?.setValue(existing ? `${tag}\n${existing}` : tag);
      }
      composerRef.current?.focus();
      showInAppToast(isZh ? "已抓取桌面窗口到对话" : "Desktop snapshot attached", title);
    };
    window.addEventListener("memento:attach-snapshot", onSnap);
    return () => window.removeEventListener("memento:attach-snapshot", onSnap);
  }, [isZh]);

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

      {/* 主对话区与输入控制台 */}
      <div className="flex-1 flex flex-col h-full min-w-0 overflow-hidden relative bg-transparent">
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
            className="flex-1 overflow-y-auto px-1 sm:px-5 md:px-8 pt-1.5 pb-2 sm:pt-4 sm:pb-2 select-text"
            style={{
              overscrollBehaviorY: "contain",
              touchAction: "pan-y",
              userSelect: "text",
              WebkitUserSelect: "text",
            }}
          >
          <div className="w-full max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto space-y-2 sm:space-y-4 select-text" style={{ userSelect: "text", WebkitUserSelect: "text" }}>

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
                cursor: loadingMoreTurns ? "default" : "pointer",
                transition: "all 0.15s ease",
              }}
              onMouseEnter={(e) => {
                if (!loadingMoreTurns) {
                  e.currentTarget.style.borderColor = "var(--aurora-accent)";
                  e.currentTarget.style.color = "var(--aurora-accent)";
                }
              }}
              onMouseLeave={(e) => {
                if (!loadingMoreTurns) {
                  e.currentTarget.style.borderColor = "var(--aurora-border)";
                  e.currentTarget.style.color = "var(--aurora-fg2)";
                }
              }}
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
        className="absolute bottom-4 right-5 sm:right-8 z-30 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold shadow-xl transition-all transform hover:scale-105 cursor-pointer"
        style={{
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
    <div className="shrink-0 bg-[var(--aurora-bg)] px-2 pt-1 sm:px-5 md:px-8">
      <MultiSelectShareBar
        isZh={isZh}
        selectedCount={selectedTurnIndices.length}
        totalCount={turns.length}
        onToggleSelectAll={() => {
          if (selectedTurnIndices.length === turns.length) {
            setSelectedTurnIndices([]);
          } else {
            setSelectedTurnIndices(turns.map((_, idx) => idx));
          }
        }}
        onShareSelected={handleShareSelectedTurns}
        onCancel={() => {
          setSelectTurnsMode(false);
          setSelectedTurnIndices([]);
        }}
      />
    </div>
  )}

  {/* 中栏底部交互控制台：实体底栏（不透出下方文字），与左侧边栏和主画布背景一致 */}
    <footer
      data-ask-footer="true"
      className="shrink-0 px-2 pt-1.5 sm:px-5 sm:pt-2 md:px-8 bg-[var(--aurora-bg)]"
      style={{
        paddingBottom: viewportBottomOffset > 0
          ? `${viewportBottomOffset + 4}px`
          : "max(0.625rem, calc(env(safe-area-inset-bottom, 0px) + 0.375rem))",
        transition: "padding-bottom 0.15s cubic-bezier(0.16, 1, 0.3, 1)",
      }}
    >
      <div className="max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto w-full min-w-0" style={{ boxSizing: "border-box" }}>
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
              void addFilesAsImages(e.dataTransfer.files);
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
              <Icon name="image" size={18} />
              <span>{isZh ? "释放鼠标以附加图片至提问" : "Drop image to attach to prompt"}</span>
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
                <div
                  onClick={toggleConfigCollapsed}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    marginBottom: 5,
                    padding: "0 0 5px 0",
                    borderBottom: "1px solid var(--aurora-border)",
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                    userSelect: "none",
                    minWidth: 0,
                    maxWidth: "100%",
                    boxSizing: "border-box",
                  }}
                title={isZh ? "点击展开完整配置面板" : "Click to expand configuration panel"}
              >
                <div
                  className="no-scrollbar"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                    overflowX: "auto",
                    scrollbarWidth: "none",
                    WebkitOverflowScrolling: "touch",
                    touchAction: "pan-x",
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {/* Current Mode Badge */}
                  {(() => {
                    const currentMode = [
                      { id: "ai" as const, label: t.ask.modeAi || "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" },
                      { id: "claude" as const, label: t.ask.modeClaude || "Claude Code", brandId: "claude_code" as const, color: "#D97757" },
                      { id: "codex" as const, label: t.ask.modeCodex || "Codex", brandId: "codex" as const, color: "#10A37F" },
                      { id: "antigravity" as const, label: t.ask.modeAntigravity || "Antigravity", brandId: "antigravity" as const, color: "#3186FF" },
                      { id: "workbuddy" as const, label: "WorkBuddy", brandId: "workbuddy" as const, color: "#0EC7A8" },
                      ...ACP_MODES.map((m) => ({ id: m.id, label: m.label, icon: "sparkles" as const, brandId: undefined, color: m.color })),
                      { id: "shell" as const, label: t.ask.modeShell || "Shell 终端", icon: "terminal" as const, color: "#38BDF8" },
                    ].find((m) => m.id === executionMode) || { id: "ai" as const, label: "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" };

                    const modeQuota = getModeQuotaSummary(executionMode);

                    const isAgentMode = ["antigravity", "claude", "codex", "workbuddy"].includes(executionMode);
                    return (
                      <span
                        onMouseEnter={() => {
                          if (isAgentMode) void api.getAgentQuotas(selectedDevice);
                        }}
                        // The agent chip opens its quota (as it did before 3b1f1013): only the rest of the bar
                        // expands the settings. Phones have no hover, so the quotas are fetched on the tap too.
                        onClick={(e) => { if (isAgentMode) { e.stopPropagation(); void api.getAgentQuotas(selectedDevice); setQuotaOpen(true); } }}
                        data-testid="ask-mode-chip"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          padding: "2px 6.5px",
                          borderRadius: 6,
                          background: "var(--aurora-accent-soft)",
                          border: `1px solid color-mix(in srgb, ${currentMode.color} 35%, transparent)`,
                          color: currentMode.color,
                          fontSize: 11,
                          fontWeight: 600,
                          whiteSpace: "nowrap",
                          flexShrink: 0,
                          cursor: "pointer",
                        }}
                        title={isAgentMode ? (isZh ? "点击查看 AI 订阅与额度详情" : "Click to view AI quota details") : (isZh ? "点击展开配置或切换智能体" : "Click to expand configuration")}
                      >
                        {currentMode.brandId ? (
                          <BrandMark id={currentMode.brandId} size={12} colored />
                        ) : (
                          <Icon name={currentMode.icon || "sparkles"} size={11.5} style={{ color: currentMode.color }} />
                        )}
                        <span>{currentMode.label}</span>
                        {modeQuota && (
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 600,
                              padding: "0 4px",
                              borderRadius: 4,
                              background: "var(--aurora-surface-solid)",
                              color: modeQuota.percent != null && modeQuota.percent < 30 ? "#F59E0B" : "inherit",
                              fontVariantNumeric: "tabular-nums",
                              cursor: "pointer",
                            }}
                          >
                            {modeQuota.label}
                          </span>
                        )}
                      </span>
                    );
                  })()}

                  {/* Target Device Badge: phones keep just the online dot (the name truncated to "haix…" said nothing);
                      an offline device still shows its name in red */}
                  <span
                    title={currentDev?.name || selectedDevice}
                    className={
                      !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only"
                        ? "min-w-[54px] shrink max-w-[104px] sm:max-w-[220px] sm:shrink-0"
                        : "shrink-0 sm:min-w-[54px] sm:max-w-[220px]"
                    }
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      padding: "2px 6px",
                      borderRadius: 6,
                      background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "rgba(239, 68, 68, 0.1)" : "var(--aurora-chip)",
                      color: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "#ef4444" : "var(--aurora-fg2)",
                      fontSize: 11,
                      fontWeight: 500,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                    }}
                  >
                    <span
                      style={{
                        width: 5.5,
                        height: 5.5,
                        borderRadius: 999,
                        background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "#ef4444" : "#10B981",
                        flexShrink: 0,
                      }}
                    />
                    <span
                      className={!isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "" : "hidden sm:inline"}
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {(() => {
                        if (selectedDevice === "auto") return t.ask.autoDispatch;
                        if (selectedDevice === "ask_only") return t.ask.askOnly;
                        const rawName = currentDev?.name || selectedDevice;
                        const baseName = rawName
                          .replace(/\s*\([^)]*\)$/, "")
                          .replace(/\.local$/i, "")
                          .replace(/([a-zA-Z0-9_-]+)de(Mac(?:Book(?:-Pro|-Air)?|-mini|-Studio|-Pro)|iMac)/i, "$1 $2")
                          .replace(/([a-zA-Z0-9_-]+)的(Mac(?:Book(?:-Pro|-Air)?|-mini|-Studio|-Pro)|iMac)/i, "$1 $2")
                          .replace(/MacBook-Pro/i, "MacBook Pro")
                          .replace(/MacBook-Air/i, "MacBook Air")
                          .replace(/Mac-mini/i, "Mac mini")
                          .replace(/Mac-Studio/i, "Mac Studio")
                          .replace(/Mac-Pro/i, "Mac Pro");
                        const shortName = baseName || (selectedDevice.length > 8 ? selectedDevice.slice(0, 8) : selectedDevice);
                        return `${shortName}${!isCurrentDevOnline ? (isZh ? " (离线)" : " (Offline)") : ""}`;
                      })()}
                    </span>
                  </span>

                  {/* Associated Project Badge */}
                  {selectedProjectId && (() => {
                    const displayTitle = resolveSafeProjectName({
                      projectId: selectedProjectId,
                      projectTitle: selectedProjectTitle,
                      projects,
                      cwd,
                      isZh,
                    });
                    return (
                      <span
                        className="min-w-[54px] shrink max-w-[132px] sm:max-w-[200px] sm:shrink-0"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3.5,
                          padding: "2px 6px",
                          borderRadius: 6,
                          background: "var(--aurora-chip)",
                          color: "var(--aurora-fg2)",
                          fontSize: 11,
                          fontWeight: 500,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                        }}
                      >
                        <Icon name="code" size={11} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{displayTitle}</span>
                      </span>
                    );
                  })()}

                  {/* CWD snippet if no project but cwd is set */}
                  {!selectedProjectId && cwd && (() => {
                    const safeFolder = resolveSafeProjectName({ cwd, isZh });
                    return (
                      <span
                        className="min-w-[54px] shrink max-w-[132px] sm:max-w-[190px] sm:shrink-0"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3.5,
                          padding: "2px 6px",
                          borderRadius: 6,
                          background: "var(--aurora-chip)",
                          color: "var(--aurora-fg3)",
                          fontSize: 11,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                        title={cwd}
                      >
                        <Icon name="folder" size={11} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{safeFolder}</span>
                      </span>
                    );
                  })()}

                  {/* Selected Model Badge */}
                  {selectedModel && (
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "2.5px 7px",
                        borderRadius: 6,
                        background: "var(--aurora-chip)",
                        color: "var(--aurora-fg3)",
                        fontSize: 11,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="sparkles" size={10.5} style={{ color: "var(--aurora-accent)" }} />
                      <span className="hidden sm:inline">{selectedModel}</span>
                      {/* Phones: "claude-opus-5-5" -> "opus-5-5", the agent chip already says Claude */}
                      <span className="sm:hidden">{selectedModel.replace(/^(claude|gpt|gemini)-/i, "")}</span>
                    </span>
                  )}

                  {/* Asks before acting: worth seeing at a glance, phones too */}
                  {supportsPermissionModes(executionMode) && permissionMode !== "full" && (
                    <span
                      title={permissionModeLabel(permissionMode, isZh)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 3,
                        padding: "2.5px 6px",
                        borderRadius: 6,
                        background: "var(--aurora-accent-soft)",
                        color: "var(--aurora-accent)",
                        fontSize: 11,
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="lock" size={10.5} />
                      <span className="hidden sm:inline">{permissionModeLabel(permissionMode, isZh)}</span>
                    </span>
                  )}

                  {/* Reasoning Effort Badge (phones: in the config panel, the bar stays one readable line) */}
                  {selectedEffort && (
                    <span
                      className="hidden sm:inline-flex"
                      style={{
                        alignItems: "center",
                        gap: 3,
                        padding: "2.5px 6px",
                        borderRadius: 6,
                        background: "var(--aurora-chip)",
                        color: "var(--aurora-fg3)",
                        fontSize: 11,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="brain" size={10.5} style={{ color: "var(--aurora-accent)" }} />
                      <span>{selectedEffort}</span>
                    </span>
                  )}

                  {/* Resumed Session Badge */}
                  {selectedSessionId && (
                    <span
                      className="hidden sm:inline-flex sm:max-w-[220px]"
                      style={{
                        alignItems: "center",
                        gap: 4,
                        padding: "2.5px 7.5px",
                        borderRadius: 6,
                        background: "var(--aurora-accent-soft)",
                        border: "1px solid color-mix(in srgb, var(--aurora-accent) 30%, transparent)",
                        color: "var(--aurora-accent)",
                        fontSize: 11,
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                        overflow: "hidden",
                      }}
                    >
                      <Icon name="clock" size={11} style={{ flexShrink: 0 }} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {(() => {
                          const s = sessions.find((x) => (x.session_id || x.conversation_id) === selectedSessionId);
                          // The session picked is always the open conversation's own (picking one opens its
                          // conversation), so that conversation's title names it, even before the session is
                          // collected into the list (it showed the raw id: 2026-11-14)
                          const convTitle = activeConversationId ? displayConvTitle : undefined;
                          const title = (!isJunkSessionTitle(convTitle) ? convTitle : undefined)
                            || (!isJunkSessionTitle(s?.title) ? s?.title : undefined)
                            || convTitle
                            || s?.title
                            || selectedSessionId;
                          return `${sessionPicked ? (isZh ? "续: " : "Resuming: ") : (isZh ? "会话: " : "Session: ")}${title}`;
                        })()}
                      </span>
                    </span>
                  )}
                </div>

                {/* Expand button */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleConfigCollapsed();
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    borderRadius: 6,
                    padding: "2.5px 7px",
                    color: "var(--aurora-fg2)",
                    fontSize: 11,
                    fontWeight: 500,
                    cursor: "pointer",
                    flexShrink: 0,
                  }}
                  title={isZh ? "展开完整配置面板" : "Expand configuration panel"}
                >
                  <Icon name="chevron_down" size={11} />
                  {/* Phones: the whole bar opens the settings, the arrow is enough */}
                  <span className="hidden sm:inline">{isZh ? "展开配置" : "Expand"}</span>
                </button>
              </div>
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
                    title={isZh ? "收起配置面板，释放聊天区域" : "Collapse configuration panel"}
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
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
              {/* Target device selector */}
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "rgba(239, 68, 68, 0.08)" : "var(--aurora-chip)",
                  border: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "1px solid rgba(239, 68, 68, 0.5)" : "1px solid var(--aurora-border)",
                  borderRadius: 10,
                  padding: "4px 10px",
                  fontSize: 12,
                  maxWidth: "100%",
                  minWidth: 0,
                  overflow: "hidden",
                  boxSizing: "border-box",
                }}
              >
                <Icon name="devices" size={13} style={{ color: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "#ef4444" : "var(--aurora-accent)", flexShrink: 0 }} />
                <select
                  value={selectedDevice}
                  onChange={(e) => handleDeviceChange(e.target.value)}
                  disabled={configLocked}
                  style={{
                    background: "transparent",
                    border: "none",
                    outline: "none",
                    color: "var(--aurora-fg1)",
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: configLocked ? "default" : "pointer",
                    maxWidth: "min(220px, 60vw)",
                    flex: "1 1 auto",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    minWidth: 0,
                  }}
                >
                  <option value="auto" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                    {t.ask.autoDispatch}
                  </option>
                  {selectedDevice && !["auto", "ask_only", "all"].includes(selectedDevice) && !devices.some((d) => d.device_id === selectedDevice) && (
                    <option value={selectedDevice} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                      {selectedDevice}
                    </option>
                  )}
                  {devices.map((d) => {
                    const isOnline = d.online ?? (d.last_heartbeat ? (Date.now() - new Date(d.last_heartbeat).getTime()) < 180_000 : false);
                    return (
                      <option key={d.device_id} value={d.device_id} style={{ background: "var(--aurora-surface-solid)", color: isOnline ? "var(--aurora-fg1)" : "var(--aurora-fg3)" }}>
                        {isOnline ? "●" : "○"} {d.name} ({isOnline ? (isZh ? "在线" : "Online") : (isZh ? "离线" : "Offline")})
                      </option>
                    );
                  })}
                  <option value="ask_only" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                    {t.ask.askOnly}
                  </option>
                </select>
                {!isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" && (
                  <span
                    title={isZh ? "目标设备当前离线，请在目标机器上启动 Memento 客户端" : "Target device is offline, please start Memento on target device"}
                    style={{
                      fontSize: 11,
                      color: "#ef4444",
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                    }}
                  >
                    {isZh ? "离线" : "Offline"}
                  </span>
                )}
              </div>

              {/* Where the code is: another device's folder, synced to the one running the agent and back */}
              {isCliAgentMode(executionMode) && isConcreteDevice(selectedDevice) && devices.length > 1 && (
                <div
                  title={t.ask.codeDeviceHint}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    background: codeDevice ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                    border: `1px solid ${codeDevice ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
                    borderRadius: 10,
                    padding: "4px 10px",
                    fontSize: 12,
                    maxWidth: "100%",
                    minWidth: 0,
                    overflow: "hidden",
                    boxSizing: "border-box",
                  }}
                >
                  <Icon name="code" size={13} style={{ color: codeDevice ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
                  <span style={{ color: "var(--aurora-fg2)", whiteSpace: "nowrap", flexShrink: 0 }}>{t.ask.codeOn}</span>
                  <select
                    value={codeDevice}
                    onChange={(e) => handleCodeDeviceChange(e.target.value)}
                    disabled={configLocked}
                    style={{
                      background: "transparent",
                      border: "none",
                      outline: "none",
                      color: codeDevice ? "var(--aurora-accent)" : "var(--aurora-fg1)",
                      fontSize: 12,
                      fontWeight: codeDevice ? 600 : 500,
                      cursor: configLocked ? "default" : "pointer",
                      maxWidth: "min(180px, 50vw)",
                      flex: "1 1 auto",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                    }}
                  >
                    <option value="" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                      {t.ask.codeOnExecutor}
                    </option>
                    {codeDevice && !devices.some((d) => d.device_id === codeDevice) && (
                      <option value={codeDevice} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg3)" }}>
                        {codeDevice}
                      </option>
                    )}
                    {devices
                      .filter((d) => d.device_id !== selectedDevice)
                      .map((d) => {
                        const isOnline = d.online ?? (d.last_heartbeat ? (Date.now() - new Date(d.last_heartbeat).getTime()) < 180_000 : false);
                        return (
                          <option key={d.device_id} value={d.device_id} style={{ background: "var(--aurora-surface-solid)", color: isOnline ? "var(--aurora-fg1)" : "var(--aurora-fg3)" }}>
                            {isOnline ? "●" : "○"} {d.name}
                          </option>
                        );
                      })}
                  </select>
                </div>
              )}

              {/* Optional working directory selector */}
              {selectedDevice !== "ask_only" && (
                showCwd ? (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-border)",
                      borderRadius: 10,
                      padding: "4px 10px",
                      flex: 1,
                      minWidth: "min(140px, 100%)",
                      maxWidth: "100%",
                      overflow: "hidden",
                      boxSizing: "border-box",
                    }}
                  >
                    <Icon name="folder" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
                    <input
                      type="text"
                      value={cwd}
                      readOnly={configLocked}
                      onChange={(e) => {
                        takeOverCascade();
                        setCwd(e.target.value);
                        persistCurrentConfig({ cwd: e.target.value });
                      }}
                      onBlur={() => {
                        // A folder outside the project's no longer belongs to that project or its sessions
                        const proj = projects.find((p) => p.id === selectedProjectId);
                        const root = projectPathOn(proj, folderDev(selectedDevice));
                        if (proj && root && cwd.trim() && !pathWithin(cwd, root)) {
                          ++sessionsReqRef.current;
                          setSelectedProjectId("");
                          selectedProjectIdRef.current = "";
                          setSelectedSessionId("");
                          setSessions([]);
                          persistCurrentConfig({ project_id: "", session_id: "" });
                        }
                      }}
                      placeholder={t.ask.cwdPlaceholder}
                      style={{
                        background: "transparent",
                        border: "none",
                        outline: "none",
                        color: "var(--aurora-fg1)",
                        fontSize: 12,
                        fontFamily: "var(--font-mono)",
                        width: "100%",
                        flex: "1 1 auto",
                        minWidth: 0,
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowCwd(false)}
                      style={{ background: "none", border: "none", color: "var(--aurora-fg4)", cursor: "pointer", padding: 0, flexShrink: 0 }}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowCwd(true)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      // Neutral even when set (folder, model, effort almost always are): purple marks only
                      // what is switched away from the default (独立分支, a resumed session)
                      background: "var(--aurora-chip)",
                      border: "1px solid",
                      borderColor: "var(--aurora-border)",
                      borderRadius: 10,
                      padding: "4px 10px",
                      fontSize: 12,
                      fontWeight: 500,
                      color: "var(--aurora-fg1)",
                      cursor: "pointer",
                      transition: "all 0.15s ease",
                      maxWidth: "min(200px, 45vw)",
                      minWidth: 0,
                      overflow: "hidden",
                      boxSizing: "border-box",
                    }}
                  >
                    <Icon name="folder" size={12} style={{ flexShrink: 0, color: cwd ? "var(--aurora-accent)" : "var(--aurora-fg3)" }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {cwd ? cwd : t.ask.cwdLabel}
                    </span>
                  </button>
                )
              )}

              {/* Agent Model selector */}
              {isCliAgentMode(executionMode) && (
                isCustomModel ? (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-accent)",
                      borderRadius: 10,
                      padding: "4px 10px",
                      fontSize: 12,
                      maxWidth: "100%",
                      minWidth: 0,
                      overflow: "hidden",
                      boxSizing: "border-box",
                    }}
                    title={isZh ? "输入任意模型名称或标识符" : "Input custom model identifier"}
                  >
                    <Icon name="sparkles" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
                    <input
                      type="text"
                      value={selectedModel}
                      onChange={(e) => {
                        setSelectedModel(e.target.value);
                        persistCurrentConfig({ model: e.target.value });
                      }}
                      placeholder={isZh ? "输入模型名称, 如 gpt-6-astra..." : "Model name, e.g. gpt-6-astra..."}
                      autoFocus
                      style={{
                        background: "transparent",
                        border: "none",
                        outline: "none",
                        color: "var(--aurora-fg1)",
                        fontSize: 12,
                        fontFamily: "var(--font-mono)",
                        width: "min(160px, 35vw)",
                        flex: "1 1 auto",
                        minWidth: 0,
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setIsCustomModel(false);
                        setSelectedModel("");
                        persistCurrentConfig({ model: "" });
                      }}
                      style={{ background: "none", border: "none", color: "var(--aurora-fg4)", cursor: "pointer", padding: 0, flexShrink: 0 }}
                      title={isZh ? "返回快捷预设列表" : "Return to preset list"}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </div>
                ) : (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "var(--aurora-chip)",
                      border: "1px solid",
                      borderColor: "var(--aurora-border)",
                      borderRadius: 10,
                      padding: "4px 10px",
                      fontSize: 12,
                      maxWidth: "100%",
                      minWidth: 0,
                      overflow: "hidden",
                      boxSizing: "border-box",
                    }}
                    title={isZh ? "选择调用的模型" : "Select model"}
                  >
                    <Icon name="sparkles" size={13} style={{ color: selectedModel ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
                    <select
                      value={selectedModel}
                      onChange={(e) => {
                        if (e.target.value === "__custom__") {
                          setIsCustomModel(true);
                          setSelectedModel("");
                          persistCurrentConfig({ model: "" });
                        } else {
                          setSelectedModel(e.target.value);
                          persistCurrentConfig({ model: e.target.value });
                        }
                      }}
                      style={{
                        background: "transparent",
                        border: "none",
                        outline: "none",
                        color: "var(--aurora-fg1)",
                        fontSize: 12,
                        fontWeight: selectedModel ? 600 : 500,
                        cursor: "pointer",
                        maxWidth: "min(200px, 50vw)",
                        flex: "1 1 auto",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                      }}
                    >
                      {(() => {
                        const baseList = (capabilities?.models && capabilities.models.length > 0)
                          ? capabilities.models
                          : (FALLBACK_AGENT_MODELS[executionMode] || []);
                        const liveQuotaModels = executionMode === "antigravity"
                          ? (quotasData?.tools?.antigravity?.models || [])
                          : [];
                        if (liveQuotaModels.length === 0) return baseList;
                        const merged: Array<{ id: string; name: string; desc?: string }> = [];
                        const seen = new Set<string>();
                        const defItem = baseList.find((m) => m.id === "") || {
                          id: "",
                          name: `默认模型（跟随客户端配置：${liveQuotaModels[0]?.label || "Antigravity"}）`,
                          desc: "使用当前 Antigravity 客户端默认模型",
                        };
                        merged.push(defItem);
                        seen.add("");
                        for (const qm of liveQuotaModels) {
                          if (!qm.model_id || seen.has(qm.model_id)) continue;
                          seen.add(qm.model_id);
                          merged.push({
                            id: qm.model_id,
                            name: qm.label || qm.model_id,
                            desc: qm.status_text ? `${qm.status_text} (实时同步)` : "Antigravity 实时同步",
                          });
                        }
                        for (const bm of baseList) {
                          if (!bm.id || seen.has(bm.id)) continue;
                          seen.add(bm.id);
                          merged.push(bm);
                        }
                        return merged;
                      })().map((m) => {
                        const limit = modelLimitOf(quotasData, executionMode, m.id);
                        const note = limit ? modelLimitLabel(limit, isZh) : "";
                        return (
                          <option
                            key={m.id}
                            value={m.id}
                            title={limit ? `${note}（${isZh ? "选了也能跑，设备会自动换别的模型" : "still runs: the device switches to another model"}）\n${limit.message}` : m.desc}
                            style={{ background: "var(--aurora-surface-solid)", color: limit ? "var(--aurora-fg3)" : "var(--aurora-fg1)" }}
                          >
                            {limit ? `${m.name} · ${note}` : m.name}
                          </option>
                        );
                      })}
                      <option value="__custom__" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-accent)" }}>
                        {isZh ? "自定义输入任意模型…" : "Custom model…"}
                      </option>
                    </select>
                    <button
                      type="button"
                      onClick={() => reloadCapabilities(true)}
                      disabled={isRefreshingCaps}
                      title={isZh ? "点击自动从设备与官方在线拉取最新模型" : "Sync latest models from device & upstream"}
                      style={{
                        background: "none",
                        border: "none",
                        padding: "2px 2px",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "var(--aurora-fg3)",
                        opacity: isRefreshingCaps ? 0.5 : 0.8,
                        transition: "color 0.15s ease, opacity 0.15s ease",
                        flexShrink: 0,
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.color = "var(--aurora-accent)")}
                      onMouseLeave={(e) => (e.currentTarget.style.color = "var(--aurora-fg3)")}
                    >
                      <Icon name="refresh" size={12} className={isRefreshingCaps ? "animate-spin" : ""} />
                    </button>
                  </div>
                )
              )}

              {/* Agent Reasoning Effort selector (Low / Medium / High) */}
              {isCliAgentMode(executionMode) && (capabilities?.supports_effort || executionMode === "codex" || executionMode === "workbuddy") && (
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    background: "var(--aurora-chip)",
                    border: "1px solid",
                    borderColor: "var(--aurora-border)",
                    borderRadius: 10,
                    padding: "4px 10px",
                    fontSize: 12,
                    maxWidth: "100%",
                    minWidth: 0,
                    overflow: "hidden",
                    boxSizing: "border-box",
                  }}
                  title={isZh ? "调节推理思考深度 (Reasoning Effort)" : "Adjust reasoning effort"}
                >
                  <Icon name="brain" size={13} style={{ color: selectedEffort ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
                  <select
                    value={selectedEffort}
                    onChange={(e) => {
                      setSelectedEffort(e.target.value);
                      persistCurrentConfig({ effort: e.target.value });
                    }}
                    style={{
                      background: "transparent",
                      border: "none",
                      outline: "none",
                      color: "var(--aurora-fg1)",
                      fontSize: 12,
                      fontWeight: selectedEffort ? 600 : 500,
                      cursor: "pointer",
                      maxWidth: "min(170px, 40vw)",
                      flex: "1 1 auto",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                    }}
                  >
                    {(capabilities?.effort_options && capabilities.effort_options.length > 0
                      ? capabilities.effort_options
                      : [
                          { id: "", name: isZh ? "默认思考强度（跟随配置）" : "Default effort" },
                          { id: "low", name: "Low (快速/轻量思考)" },
                          { id: "medium", name: "Medium (标准思考量)" },
                          { id: "high", name: "High (深度推理/高思考量)" },
                        ]
                    ).map((opt) => (
                      <option key={opt.id} value={opt.id} title={opt.desc} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                        {opt.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Permission mode: when Claude Code must ask before commands / file edits (approval cards come in the reply) */}
              {supportsPermissionModes(executionMode) && (
                <div
                  data-testid="ask-permission-mode"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    background: permissionMode !== "full" ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                    border: "1px solid",
                    borderColor: permissionMode !== "full" ? "var(--aurora-accent)" : "var(--aurora-border)",
                    borderRadius: 10,
                    padding: "4px 10px",
                    fontSize: 12,
                    maxWidth: "100%",
                    minWidth: 0,
                    overflow: "hidden",
                    boxSizing: "border-box",
                  }}
                  title={isZh ? "智能体运行命令、修改文件前要不要先问你" : "When the agent asks before running commands or editing files"}
                >
                  <Icon name="lock" size={13} style={{ color: permissionMode !== "full" ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
                  <select
                    value={permissionMode}
                    onChange={(e) => {
                      const next = normalizePermissionMode(e.target.value);
                      setPermissionMode(next);
                      rememberPermissionMode(next);
                      persistCurrentConfig({ permission_mode: next });
                    }}
                    style={{
                      background: "transparent",
                      border: "none",
                      outline: "none",
                      color: "var(--aurora-fg1)",
                      fontSize: 12,
                      fontWeight: permissionMode !== "full" ? 600 : 500,
                      cursor: "pointer",
                      maxWidth: "min(200px, 46vw)",
                      flex: "1 1 auto",
                      minWidth: 0,
                    }}
                  >
                    {PERMISSION_MODE_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                        {isZh ? opt.zh : opt.en}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Own worktree and branch for the agent */}
              {isCliAgentMode(executionMode) && (
                <button
                  type="button"
                  onClick={() => {
                    const next = !worktreeMode;
                    setWorktreeMode(next);
                    persistCurrentConfig({ worktree: next });
                  }}
                  aria-pressed={worktreeMode}
                  title={worktreeMode ? t.taskRun.worktreeOn : t.taskRun.worktreeOff}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    background: worktreeMode ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                    border: "1px solid",
                    borderColor: worktreeMode ? "var(--aurora-accent)" : "var(--aurora-border)",
                    borderRadius: 10,
                    padding: "4px 10px",
                    fontSize: 12,
                    color: worktreeMode ? "var(--aurora-accent)" : "var(--aurora-fg2)",
                    fontWeight: worktreeMode ? 600 : 500,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <Icon name="layers" size={13} style={{ flexShrink: 0 }} />
                  {t.taskRun.worktree}
                </button>
              )}

              {/* Agent / AI 编排 Project selector */}
              {(executionMode === "ai" || isCliAgentMode(executionMode)) && (
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    borderRadius: 10,
                    padding: "4px 10px",
                    fontSize: 12,
                    maxWidth: "100%",
                    minWidth: 0,
                    overflow: "hidden",
                    boxSizing: "border-box",
                  }}
                  title={isZh ? "关联项目代码库" : "Associate project repository"}
                >
                  <Icon name="code" size={13} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                  <select
                    value={selectedProjectId}
                    disabled={configLocked}
                    onChange={(e) => {
                      if (configLockedRef.current) return;
                      takeOverCascade();
                      handleSelectProject(e.target.value);
                    }}
                    style={{
                      background: "transparent",
                      border: "none",
                      outline: "none",
                      color: "var(--aurora-fg1)",
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: configLocked ? "default" : "pointer",
                      maxWidth: "min(200px, 50vw)",
                      flex: "1 1 auto",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                    }}
                  >
                    <option value="" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                      {projects.length === 0 ? (isZh ? "暂无项目" : "No projects") : (isZh ? "选择项目 (可选)..." : "Select project (optional)...")}
                    </option>
                    {selectedProjectId && !projects.some((p) => p.id === selectedProjectId) && !isConcreteDevice(selectedDevice) && (() => {
                      const fallbackTitle = resolveSafeProjectName({
                        projectId: selectedProjectId,
                        projectTitle: selectedProjectTitle,
                        projects,
                        cwd,
                        isZh,
                      });
                      return (
                        <option value={selectedProjectId} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                          {fallbackTitle}
                        </option>
                      );
                    })()}
                    {projects
                      .filter((p) => {
                        if (!isConcreteDevice(selectedDevice)) return true;
                        const hasPathOnDev = projectPathOn(p, folderDev(selectedDevice));
                        if (hasPathOnDev !== undefined) return Boolean(hasPathOnDev);
                        return true;
                      })
                      .map((p) => {
                      const safeOptionTitle = resolveSafeProjectName({
                        projectId: p.id,
                        projectTitle: p.title || p.slug,
                        isZh,
                      });
                      return (
                        <option key={p.id} value={p.id} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                          {safeOptionTitle}
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}

              {/* Agent Historical Session selector */}
              {isCliAgentMode(executionMode) && (
                selectedProjectId ? (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: selectedSessionId ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                      border: "1px solid",
                      borderColor: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-border)",
                      borderRadius: 10,
                      padding: "4px 10px",
                      fontSize: 12,
                      maxWidth: "100%",
                      minWidth: 0,
                      overflow: "hidden",
                      boxSizing: "border-box",
                    }}
                    title={isZh ? "续接该项目下的历史会话" : "Resume historical session"}
                  >
                    <Icon name="clock" size={13} style={{ color: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
                    <select
                      value={selectedSessionId}
                      onChange={(e) => {
                        if (!configLockedRef.current) void handleSelectSession(e.target.value);
                      }}
                      disabled={loadingSessions || configLocked}
                      style={{
                        background: "transparent",
                        border: "none",
                        outline: "none",
                        color: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-fg1)",
                        fontSize: 12,
                        fontWeight: selectedSessionId ? 600 : 500,
                        cursor: configLocked ? "default" : "pointer",
                        maxWidth: "min(220px, 55vw)",
                        flex: "1 1 auto",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        minWidth: 0,
                      }}
                    >
                      <option value="" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                        {loadingSessions ? (isZh ? "加载会话列表中..." : "Loading sessions...") : (isZh ? "+ 新建独立会话" : "+ New Session")}
                      </option>
                      {selectedSessionId && !sessions.some((s) => (s.session_id || s.conversation_id) === selectedSessionId) && (() => {
                        const isCurrentActive = Boolean(
                          activeConversation &&
                          (activeConversation.config?.session_id === selectedSessionId ||
                           activeConversation.id === selectedSessionId)
                        );
                        const matchedConv = isCurrentActive
                          ? activeConversation
                          : conversations.find((c) => c.config?.session_id === selectedSessionId || c.id === selectedSessionId);
                        const fallbackTitle = matchedConv?.title || (selectedSessionId.length > 25 ? selectedSessionId.slice(0, 25) + "..." : selectedSessionId);
                        return (
                          <option value={selectedSessionId} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                            {fallbackTitle.length > 25 ? fallbackTitle.slice(0, 25) + "..." : fallbackTitle}
                          </option>
                        );
                      })()}
                      {sessions.map((s) => {
                        const sid = s.session_id || s.conversation_id;
                        const size = s.resume ? ` · ${formatContextTokens(s.resume.context_tokens, isZh)}` : "";
                        const matched = conversations.find((c) => c.config?.session_id === sid || c.id === sid);
                        const cleanTitle = (!isJunkSessionTitle(matched?.title) ? matched?.title : undefined)
                          || (!isJunkSessionTitle(s.title) ? s.title : undefined)
                          || matched?.title
                          || s.title;
                        const display = cleanTitle || (sid ? sid.slice(0, 10) + "..." : "会话");
                        return (
                          <option key={sid} value={sid} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                            {display.length > 25 ? display.slice(0, 25) + "..." : display}{size}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                ) : (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "var(--aurora-chip)",
                      border: "1px dashed var(--aurora-border)",
                      borderRadius: 10,
                      padding: "4px 10px",
                      fontSize: 12,
                      color: "var(--aurora-fg3)",
                      opacity: 0.8,
                      maxWidth: "100%",
                      minWidth: 0,
                      overflow: "hidden",
                      boxSizing: "border-box",
                    }}
                    title={isZh ? "请先选择项目以查看该项目的历史会话列表" : "Select a project to view its historical sessions"}
                  >
                    <Icon name="clock" size={13} style={{ color: "var(--aurora-fg3)", opacity: 0.6, flexShrink: 0 }} />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{isZh ? "选项目看历史会话" : "Select project for sessions"}</span>
                  </div>
                )
              )}
            </div>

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
            <SpeechHintPill speechHint={speechHint} onDismiss={() => setSpeechHint(null)} />

            {/* What the run still waits on: background tasks keep it going after the reply is written */}
            <BackgroundTasksBanner streaming={streaming} backgroundTasks={backgroundTasks} isZh={isZh} />

            {/* Follow-ups sent while the reply runs */}
            {/* Delivered ones show in the reply instead (AssistantBubble), not here */}
            {waitingFollowUps.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "2px 2px 10px 2px" }}>
                {waitingFollowUps.map((f) => (
                  <div
                    key={f.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "6px 10px",
                      borderRadius: 10,
                      border: `1px solid ${f.status === "queued" ? "rgba(217, 119, 6, 0.35)" : "var(--aurora-border)"}`,
                      background: f.status === "queued" ? "rgba(217, 119, 6, 0.08)" : "var(--aurora-chip)",
                      fontSize: 12.5,
                    }}
                  >
                    <Icon
                      name={f.status === "queued" ? "clock" : f.status === "sent" ? "check" : "refresh"}
                      size={12}
                      className={f.status === "sending" ? "animate-spin" : undefined}
                    />
                    <span style={{ flex: 1, minWidth: 0, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {f.text || (isZh ? `${f.images?.length ?? 0} 张图片` : "image")}
                    </span>
                    <span style={{ flexShrink: 0, fontSize: 11, color: f.status === "queued" ? "#D97706" : "var(--aurora-fg3)" }}>
                      {f.status === "queued"
                        ? isZh ? "这轮结束后接着发" : "Sends when this reply ends"
                        : f.status === "sent"
                        ? isZh ? "已送达，下一步读到" : "Delivered"
                        : isZh ? "发送中" : "Sending"}
                    </span>
                    {f.status === "queued" && (
                      <button
                        type="button"
                        onClick={() => {
                          updateFollowUps((items) => items.filter((x) => x.id !== f.id));
                          const convId = followUpConvRef.current;
                          if (f.held && convId) void api.withdrawAskFollowUp(convId, f.text).catch(() => {});
                        }}
                        title={isZh ? "撤回" : "Remove"}
                        style={{ border: "none", background: "transparent", color: "var(--aurora-fg3)", cursor: "pointer", fontSize: 11, padding: 0, flexShrink: 0 }}
                      >
                        ✕
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Attached images preview list */}
            <AttachedImagesPreview attachedImages={attachedImages} isZh={isZh} onRemove={removeAttachedImage} />

            {/* Active Waiting Question Sticky Banner */}
            <WaitingQuestionBanner activeWaitingQuestion={activeWaitingQuestion} isZh={isZh} bottomRef={bottomRef} />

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
              accept="image/*"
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
              onDeviceSwitch={handleDeviceChange}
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

      {/* Conversation Share Modal (Single & Multiple with Multi-Platform Publishing Hub) */}
      <ShareModal
        open={shareModalOpen}
        onClose={() => setShareModalOpen(false)}
        kind="conversation"
        targetId={shareTargetId}
        title={shareTitle}
        content={shareContent}
        initialTab={shareInitialTab}
      />

      {/* Built-in Line-by-Line Diff Reviewer, Turn Checkpoint Revert & One-Click Commit/Push/PR */}
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} isZh={isZh} />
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

      {/* Explicit Cross-Agent Mid-Thread Handoff Modal */}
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

      {/* History Drawer Overlay & Sidebar (Isolated with React.memo to prevent streaming re-render lag) */}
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
        onRefreshConversations={loadConversations}
        isZh={isZh}
        t={t}
        runningConversationIds={runningConversationIds}
      />

      {/* Sources Drawer Overlay & Sidebar */}
      {sourcesOpen && <SourcesDrawer sources={selectedSources} onClose={() => setSourcesOpen(false)} />}

      {/* 栏 3: 右侧媒体独立视窗 (桌面端并列第三栏，移动端滑出全屏抽屉) */}
      <MediaInspectorPanel />
    </div>
  );
}

export default function AskPage() {
  return (
    <Suspense fallback={<div style={{ color: "var(--aurora-fg4)", textAlign: "center", marginTop: 80 }}>加载中...</div>}>
      <MediaInspectorProvider>
        <AskPageContent />
      </MediaInspectorProvider>
    </Suspense>
  );
}
