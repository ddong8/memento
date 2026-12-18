"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  seedApiEtagCache,
  type AgentCapabilities,
  type AskConversationSummary,
  type DeviceSummary,
  type ProjectSummary,
  type SessionResumeCost,
} from "@/lib/api-client";
import {
  getCachedConversations,
  getImmediateCapabilities,
  getLocalConvSnapshot,
  type CachedAskState,
  type LocalConvSnapshot,
} from "@/lib/ask/cache";
import { isConcreteDevice } from "@/lib/ask/devices";
import { normalizeDeviceIdFromList } from "@/lib/ask/page-helpers";
import { defaultPermissionMode, type PermissionMode } from "@/lib/ask/permission-mode";
import type { AgentSessionItem } from "@/lib/ask/sessions";
import type { ExecutionMode, Turn } from "@/lib/ask/turns";

const URL_ALLOWED_MODES: readonly ExecutionMode[] = [
  "ai",
  "claude",
  "codex",
  "antigravity",
  "workbuddy",
  "cursor",
  "gemini",
  "opencode",
  "kiro",
  "copilot",
  "shell",
];

export interface UseAskWorkspaceStateParams {
  idParam: string | null;
  deviceParam: string | null;
  modeParam: ExecutionMode | null;
  initialCache: CachedAskState | null;
}

/**
 * Aggregates Ask page workspace, device, project, session, model, pagination,
 * and restore-generation state alongside their synchronous refs.
 */
export function useAskWorkspaceState({
  idParam,
  deviceParam,
  modeParam,
  initialCache,
}: UseAskWorkspaceStateParams) {
  const [initSnap] = useState<LocalConvSnapshot | null>(() => {
    if (initialCache || typeof window === "undefined") return null;
    const snap = getLocalConvSnapshot();
    if (snap && Boolean(idParam && idParam === snap.id)) {
      if (snap.etag && snap.convDetail) {
        seedApiEtagCache(`/api/ask/conversations/${snap.id}?limit=40`, snap.etag, snap.convDetail);
        seedApiEtagCache(`/api/ask/conversations/${snap.id}`, snap.etag, snap.convDetail);
      }
      return snap;
    }
    return null;
  });
  const initialRestoredFromSnapshotRef = useRef<boolean>(Boolean(initSnap));

  const [visibleTailCount, setVisibleTailCount] = useState<number>(10);
  const pendingPrependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const [sessionPreview, setSessionPreview] = useState<{ convId: string; sid: string; turns: Turn[] } | null>(null);
  const [emptyConvId, setEmptyConvId] = useState<string | null>(null);

  const [streaming, setStreaming] = useState<boolean>(() => Boolean(initialCache?.streaming || initialCache?.activeRun));
  const [prevStreaming, setPrevStreaming] = useState<boolean>(streaming);
  const [backgroundTasks, setBackgroundTasks] = useState<Array<{ id: string; description?: string }>>([]);
  if (streaming !== prevStreaming) {
    setPrevStreaming(streaming);
    if (!streaming) setBackgroundTasks([]);
  }
  const [isReconnecting, setIsReconnecting] = useState<boolean>(false);

  const lastSentQuestionRef = useRef<string>(initialCache?.activeRun?.question || "");
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>(
    () =>
      deviceParam ||
      initialCache?.selectedDevice ||
      initSnap?.selectedDevice ||
      (typeof window !== "undefined" ? localStorage.getItem("memento_last_device") : null) ||
      "auto",
  );
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    () =>
      (modeParam && URL_ALLOWED_MODES.includes(modeParam) ? modeParam : null) ||
      initialCache?.executionMode ||
      initSnap?.executionMode ||
      (typeof window !== "undefined" ? (localStorage.getItem("memento_last_execution_mode") as ExecutionMode) : null) ||
      "claude",
  );
  const [prevDeviceParam, setPrevDeviceParam] = useState<string | null>(deviceParam);
  if (deviceParam !== prevDeviceParam) {
    setPrevDeviceParam(deviceParam);
    if (deviceParam) setSelectedDevice(deviceParam);
  }
  const [prevModeParam, setPrevModeParam] = useState<ExecutionMode | null>(modeParam);
  if (modeParam !== prevModeParam) {
    setPrevModeParam(modeParam);
    if (modeParam && URL_ALLOWED_MODES.includes(modeParam)) {
      setExecutionMode(modeParam);
    }
  }
  const [cwd, setCwd] = useState<string>(() => initialCache?.cwd || initSnap?.cwd || "");
  const [showCwd, setShowCwd] = useState<boolean>(false);

  // Agent Context: Model, Project & Session selection
  const [selectedModel, setSelectedModel] = useState<string>(
    () => initialCache?.selectedModel ?? initSnap?.selectedModel ?? "",
  );
  const [worktreeMode, setWorktreeMode] = useState<boolean>(
    () => initialCache?.worktreeMode ?? initSnap?.worktreeMode ?? false,
  );
  const [codeDevice, setCodeDevice] = useState<string>(() => initialCache?.codeDevice ?? initSnap?.codeDevice ?? "");
  const [selectedEffort, setSelectedEffort] = useState<string>(
    () => initialCache?.selectedEffort ?? initSnap?.selectedEffort ?? "",
  );
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => defaultPermissionMode());
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(
    () => initialCache?.capabilities || getImmediateCapabilities(initSnap?.executionMode || "ai", initSnap?.selectedDevice),
  );
  const [isCustomModel, setIsCustomModel] = useState<boolean>(false);
  const [projects, setProjects] = useState<ProjectSummary[]>(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) return [];
    return initialCache?.projects || [];
  });
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => initialCache?.selectedProjectId || initSnap?.selectedProjectId || "",
  );
  const [selectedProjectTitle, setSelectedProjectTitle] = useState<string>(
    () => initialCache?.projectTitle || initSnap?.selectedProjectTitle || "",
  );
  const [sessions, setSessions] = useState<AgentSessionItem[]>(() => initialCache?.sessions || []);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(() =>
    idParam ? initialCache?.selectedSessionId || initSnap?.selectedSessionId || "" : "",
  );
  const [sessionCosts, setSessionCosts] = useState<Record<string, SessionResumeCost>>({});
  const [sessionCostTick, setSessionCostTick] = useState(0);
  const [hasMoreTurns, setHasMoreTurns] = useState<boolean>(
    () => initialCache?.hasMoreTurns ?? initSnap?.hasMoreTurns ?? false,
  );
  const [totalTurns, setTotalTurns] = useState<number>(
    () => initialCache?.totalTurns ?? initSnap?.totalTurns ?? (initSnap?.turns?.length || 0),
  );
  const [loadingMoreTurns, setLoadingMoreTurns] = useState<boolean>(false);
  const [loadingSessions, setLoadingSessions] = useState<boolean>(false);
  const [showSessionContext, setShowSessionContext] = useState<boolean>(
    () => !(typeof window !== "undefined" && window.innerWidth < 768),
  );

  // Sync refs kept up-to-date in layout phase (satisfies react-hooks/refs)
  const projectsRef = useRef<ProjectSummary[]>(projects);
  const devicesRef = useRef<DeviceSummary[]>(devices);
  const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(null);
  const selectedDeviceRef = useRef<string>(selectedDevice);
  const codeDeviceRef = useRef<string>(codeDevice);
  const folderDev = useCallback(
    (dev: string) => (codeDeviceRef.current && isConcreteDevice(dev) ? codeDeviceRef.current : dev),
    [],
  );
  const cwdRef = useRef<string>(cwd);
  const autoPinnedRef = useRef<string>("");
  const executionModeRef = useRef<ExecutionMode>(executionMode);
  const loadProjectsRef = useRef<
    ((mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => Promise<void>) | null
  >(null);
  const projectsReqRef = useRef(0);
  const sessionsReqRef = useRef(0);
  const capsReqRef = useRef(0);
  const selectedProjectIdRef = useRef<string>(selectedProjectId);
  const selectedProjectTitleRef = useRef<string>(selectedProjectTitle);
  const selectedSessionIdRef = useRef(selectedSessionId);

  // Conversation history & restore lifecycle
  const [conversations, setConversations] = useState<AskConversationSummary[]>(
    () => initialCache?.conversations || getCachedConversations(),
  );
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    () => initialCache?.activeConversationId || (idParam ? initSnap?.id || idParam : null),
  );
  const activeConversationIdRef = useRef<string | null>(
    initialCache?.activeConversationId || (idParam ? initSnap?.id || idParam : null),
  );
  const streamingRef = useRef<boolean>(Boolean(initialCache?.streaming || initialCache?.activeRun));
  const isRestoringRef = useRef<boolean>(false);
  const cascadeGenRef = useRef(0);
  const cascadeDoneRef = useRef<boolean>(Boolean(initialCache?.cascadeDone));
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
  const lastRestoredIdRef = useRef<string | null>(initialCache?.activeConversationId || null);
  const openedConvIdRef = useRef<string | null>(null);
  const awayFromAskRef = useRef<boolean>(false);
  const leftAskAtRef = useRef<number>(0);
  const hiddenUrlRef = useRef<string | null>(null);
  const isUnmountedRef = useRef<boolean>(false);
  const userCancelledRef = useRef<boolean>(false);
  const initialSentRef = useRef<boolean>(false);
  const displayConvTitleRef = useRef<string>("");
  const localDesktopDeviceIdRef = useRef<string | null>(null);
  const [localDesktopDeviceId, setLocalDesktopDeviceId] = useState<string | null>(null);

  const conversationsRef = useRef<AskConversationSummary[]>(conversations);

  useLayoutEffect(() => {
    projectsRef.current = projects;
    if (devices.length > 0 || devicesRef.current.length === 0) devicesRef.current = devices;
    selectedDeviceRef.current = selectedDevice;
    codeDeviceRef.current = codeDevice;
    cwdRef.current = cwd;
    executionModeRef.current = executionMode;
    selectedProjectIdRef.current = selectedProjectId;
    selectedProjectTitleRef.current = selectedProjectTitle;
    selectedSessionIdRef.current = selectedSessionId;
    conversationsRef.current = conversations;
  });

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento_active_chat_change", { detail: { id: activeConversationId } }));
    }
  }, [activeConversationId]);

  const normalizeDeviceId = useCallback(
    (devStr?: string | null) => normalizeDeviceIdFromList(devStr, devicesRef.current),
    [],
  );

  return {
    initSnap,
    initialRestoredFromSnapshotRef,
    visibleTailCount,
    setVisibleTailCount,
    pendingPrependAnchorRef,
    sessionPreview,
    setSessionPreview,
    emptyConvId,
    setEmptyConvId,
    streaming,
    setStreaming,
    backgroundTasks,
    setBackgroundTasks,
    isReconnecting,
    setIsReconnecting,
    lastSentQuestionRef,
    devices,
    setDevices,
    devicesRef,
    devicesLoadedRef,
    selectedDevice,
    setSelectedDevice,
    selectedDeviceRef,
    codeDevice,
    setCodeDevice,
    codeDeviceRef,
    folderDev,
    localDesktopDeviceId,
    setLocalDesktopDeviceId,
    localDesktopDeviceIdRef,
    executionMode,
    setExecutionMode,
    executionModeRef,
    cwd,
    setCwd,
    cwdRef,
    showCwd,
    setShowCwd,
    selectedModel,
    setSelectedModel,
    worktreeMode,
    setWorktreeMode,
    selectedEffort,
    setSelectedEffort,
    permissionMode,
    setPermissionMode,
    capabilities,
    setCapabilities,
    isCustomModel,
    setIsCustomModel,
    projects,
    setProjects,
    projectsRef,
    selectedProjectId,
    setSelectedProjectId,
    selectedProjectIdRef,
    selectedProjectTitle,
    setSelectedProjectTitle,
    selectedProjectTitleRef,
    sessions,
    setSessions,
    selectedSessionId,
    setSelectedSessionId,
    selectedSessionIdRef,
    sessionCosts,
    setSessionCosts,
    sessionCostTick,
    setSessionCostTick,
    hasMoreTurns,
    setHasMoreTurns,
    totalTurns,
    setTotalTurns,
    loadingMoreTurns,
    setLoadingMoreTurns,
    loadingSessions,
    setLoadingSessions,
    showSessionContext,
    setShowSessionContext,
    autoPinnedRef,
    loadProjectsRef,
    projectsReqRef,
    sessionsReqRef,
    capsReqRef,
    conversations,
    setConversations,
    conversationsRef,
    activeConversationId,
    setActiveConversationId,
    activeConversationIdRef,
    streamingRef,
    isRestoringRef,
    cascadeGenRef,
    cascadeDoneRef,
    beginRestore,
    endRestore,
    takeOverCascade,
    isNewChatModeRef,
    lastRestoredIdRef,
    openedConvIdRef,
    awayFromAskRef,
    leftAskAtRef,
    hiddenUrlRef,
    isUnmountedRef,
    userCancelledRef,
    initialSentRef,
    displayConvTitleRef,
    normalizeDeviceId,
  };
}
