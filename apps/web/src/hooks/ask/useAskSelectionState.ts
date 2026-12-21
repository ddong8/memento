"use client";
import { compatibleEffort } from "@/lib/ask/reasoning-effort";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAskOverlaysState } from "@/hooks/ask/useAskOverlaysState";
import type {
  AgentCapabilities,
  AskConversationSummary,
  DeviceSummary,
  ProjectSummary,
  SessionResumeCost,
} from "@/lib/api-client";
import {
  getCachedConversations,
  getImmediateCapabilities,
  type CachedAskState,
  type LocalConvSnapshot,
} from "@/lib/ask/cache";
import { isConcreteDevice } from "@/lib/ask/devices";
import { defaultPermissionMode, type PermissionMode } from "@/lib/ask/permission-mode";
import type { AgentSessionItem } from "@/lib/ask/sessions";
import type { ExecutionMode, Turn } from "@/lib/ask/turns";

const VALID_URL_MODES = new Set<string>([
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
]);

/**
 * Consolidates AskPage's tool/device/project/session/model selection state,
 * cascade restoration guards, and UI drawer toggles into a single cohesive hook.
 */
export function useAskSelectionState(params: {
  askCache: CachedAskState | null;
  initSnap: LocalConvSnapshot | null;
  idParam: string | null;
  deviceParam: string | null;
  modeParam: ExecutionMode | null;
}) {
  const { askCache, initSnap, idParam, deviceParam, modeParam } = params;

  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string>(
    () =>
      deviceParam ||
      askCache?.selectedDevice ||
      initSnap?.selectedDevice ||
      (typeof window !== "undefined" ? localStorage.getItem("memento_last_device") : null) ||
      "auto",
  );
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    () =>
      (modeParam && VALID_URL_MODES.has(modeParam) ? modeParam : null) ||
      askCache?.executionMode ||
      initSnap?.executionMode ||
      (typeof window !== "undefined" ? (localStorage.getItem("memento_last_execution_mode") as ExecutionMode) : null) ||
      "claude",
  );
  const [cwd, setCwd] = useState<string>(() => askCache?.cwd || initSnap?.cwd || "");
  const [showCwd, setShowCwd] = useState<boolean>(false);

  const [selectedModel, setSelectedModel] = useState<string>(() => askCache?.selectedModel ?? initSnap?.selectedModel ?? "");
  const [worktreeMode, setWorktreeMode] = useState<boolean>(() => askCache?.worktreeMode ?? initSnap?.worktreeMode ?? false);
  const [codeDevice, setCodeDevice] = useState<string>(() => askCache?.codeDevice ?? initSnap?.codeDevice ?? "");
  const [selectedEffort, setSelectedEffort] = useState<string>(
    () => askCache?.selectedEffort ?? initSnap?.selectedEffort ?? "",
  );
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => defaultPermissionMode());
  const overlays = useAskOverlaysState();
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
  const [sessionPreview, setSessionPreview] = useState<{ convId: string; sid: string; turns: Turn[] } | null>(null);
  const [emptyConvId, setEmptyConvId] = useState<string | null>(null);

  const [conversations, setConversations] = useState<AskConversationSummary[]>(
    () => askCache?.conversations || getCachedConversations(),
  );
  const [activeConversationId, setActiveConversationId] = useState<string | null>(
    () => askCache?.activeConversationId || (idParam ? initSnap?.id || idParam : null),
  );
  const [localDesktopDeviceId, setLocalDesktopDeviceId] = useState<string | null>(null);

  // Refs mirrored for async handlers & SSE callbacks (updated in layout effect to stay render-pure)
  const projectsRef = useRef<ProjectSummary[]>(projects);
  const devicesRef = useRef<DeviceSummary[]>(devices);
  const devicesLoadedRef = useRef<Promise<DeviceSummary[]> | null>(null);
  const selectedDeviceRef = useRef<string>(selectedDevice);
  const codeDeviceRef = useRef<string>(codeDevice);
  const cwdRef = useRef<string>(cwd);
  const autoPinnedRef = useRef<string>("");
  const executionModeRef = useRef<ExecutionMode>(executionMode);
  const projectsReqRef = useRef(0);
  const sessionsReqRef = useRef(0);
  const capsReqRef = useRef(0);
  const selectedProjectIdRef = useRef<string>(selectedProjectId);
  const selectedProjectTitleRef = useRef<string>(selectedProjectTitle);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const conversationsRef = useRef<AskConversationSummary[]>(conversations);
  const activeConversationIdRef = useRef<string | null>(
    askCache?.activeConversationId || (idParam ? initSnap?.id || idParam : null),
  );
  const localDesktopDeviceIdRef = useRef<string | null>(null);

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

  const folderDev = useCallback(
    (dev: string) => (codeDeviceRef.current && isConcreteDevice(dev) ? codeDeviceRef.current : dev),
    [],
  );

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento_active_chat_change", { detail: { id: activeConversationId } }));
    }
  }, [activeConversationId]);

  // Sync URL query params into state during render (avoids cascading setState in effects)
  const [prevDeviceParam, setPrevDeviceParam] = useState<string | null>(deviceParam);
  if (deviceParam !== prevDeviceParam) {
    setPrevDeviceParam(deviceParam);
    if (deviceParam) setSelectedDevice(deviceParam);
  }

  const [prevModeParam, setPrevModeParam] = useState<ExecutionMode | null>(modeParam);
  if (modeParam !== prevModeParam) {
    setPrevModeParam(modeParam);
    if (modeParam && VALID_URL_MODES.has(modeParam)) {
      setExecutionMode(modeParam);
    }
  }

  const applyPolledDevices = useCallback((list: DeviceSummary[]) => {
    devicesRef.current = list;
    setDevices(list);
  }, []);

  const applyLocalDesktopDeviceId = useCallback((id: string | null) => {
    localDesktopDeviceIdRef.current = id;
    setLocalDesktopDeviceId((prev) => (prev === id ? prev : id));
  }, []);

  const nextProjectsTicket = useCallback(() => {
    return ++projectsReqRef.current;
  }, []);

  const clearSelectedProjectAndSessions = useCallback(() => {
    ++sessionsReqRef.current;
    setSelectedProjectId("");
    selectedProjectIdRef.current = "";
    setSessions([]);
    setSelectedSessionId("");
  }, []);

  const applySelectedProjectTitle = useCallback((title: string) => {
    setSelectedProjectTitle(title);
    selectedProjectTitleRef.current = title;
  }, []);

  const activateSessionConversationId = useCallback((id: string) => {
    activeConversationIdRef.current = id;
    setActiveConversationId(id);
  }, []);

  const getActiveConversationId = useCallback(() => activeConversationIdRef.current, []);

  const getLiveActivityContext = useCallback(
    () => ({
      activeConversationId: activeConversationIdRef.current,
      conversations: conversationsRef.current,
      executionMode: executionModeRef.current,
      selectedDevice: selectedDeviceRef.current,
    }),
    [],
  );

  const {
    setHistoryOpen,
    openHistory,
    closeHistory,
    toggleHistory,
    setQuotaOpen,
    openQuota,
    closeQuota,
    setShortcutsOpen,
    toggleShortcuts,
    closeShortcuts,
    setSourcesOpen,
    closeSources,
    handleSourcesClick,
    handleHistoryFilterDeviceChange,
    closeConversationOverlays,
  } = overlays;

  // Referentially stable bag of refs, React state setters, and memoized callbacks so downstream
  // effects and memoized toolbelt actions never tear down on unrelated selection state renders.
  const handles = useMemo(
    () => ({
      setDevices,
      setSelectedDevice,
      setExecutionMode,
      setCwd,
      setShowCwd,
      setSelectedModel,
      setWorktreeMode,
      setCodeDevice,
      setSelectedEffort,
      setPermissionMode,
      setHistoryOpen,
      openHistory,
      closeHistory,
      toggleHistory,
      setQuotaOpen,
      openQuota,
      closeQuota,
      setShortcutsOpen,
      toggleShortcuts,
      closeShortcuts,
      setSourcesOpen,
      closeSources,
      handleSourcesClick,
      handleHistoryFilterDeviceChange,
      closeConversationOverlays,
      setCapabilities,
      setIsCustomModel,
      setProjects,
      setSelectedProjectId,
      setSelectedProjectTitle,
      setSessions,
      setSelectedSessionId,
      setSessionCosts,
      setSessionCostTick,
      setHasMoreTurns,
      setTotalTurns,
      setLoadingMoreTurns,
      setLoadingSessions,
      setShowSessionContext,
      setSessionPreview,
      setEmptyConvId,
      setConversations,
      setActiveConversationId,
      setLocalDesktopDeviceId,
      projectsRef,
      devicesRef,
      devicesLoadedRef,
      selectedDeviceRef,
      codeDeviceRef,
      cwdRef,
      autoPinnedRef,
      executionModeRef,
      projectsReqRef,
      sessionsReqRef,
      capsReqRef,
      selectedProjectIdRef,
      selectedProjectTitleRef,
      selectedSessionIdRef,
      conversationsRef,
      activeConversationIdRef,
      localDesktopDeviceIdRef,
      isRestoringRef,
      cascadeGenRef,
      cascadeDoneRef,
      beginRestore,
      endRestore,
      takeOverCascade,
      folderDev,
      applyPolledDevices,
      applyLocalDesktopDeviceId,
      nextProjectsTicket,
      clearSelectedProjectAndSessions,
      applySelectedProjectTitle,
      activateSessionConversationId,
      getActiveConversationId,
      getLiveActivityContext,
    }),
    [
      setHistoryOpen,
      openHistory,
      closeHistory,
      toggleHistory,
      setQuotaOpen,
      openQuota,
      closeQuota,
      setShortcutsOpen,
      toggleShortcuts,
      closeShortcuts,
      setSourcesOpen,
      closeSources,
      handleSourcesClick,
      handleHistoryFilterDeviceChange,
      closeConversationOverlays,
      beginRestore,
      endRestore,
      takeOverCascade,
      folderDev,
      applyPolledDevices,
      applyLocalDesktopDeviceId,
      nextProjectsTicket,
      clearSelectedProjectAndSessions,
      applySelectedProjectTitle,
      activateSessionConversationId,
      getActiveConversationId,
      getLiveActivityContext,
    ],
  );

  return {
    handles,
    devices,
    setDevices,
    selectedDevice,
    setSelectedDevice,
    executionMode,
    setExecutionMode,
    cwd,
    setCwd,
    showCwd,
    setShowCwd,
    selectedModel,
    setSelectedModel,
    worktreeMode,
    setWorktreeMode,
    codeDevice,
    setCodeDevice,
    selectedEffort: compatibleEffort(executionMode, capabilities, selectedModel, selectedEffort),
    setSelectedEffort,
    permissionMode,
    setPermissionMode,
    ...overlays,
    capabilities,
    setCapabilities,
    isCustomModel,
    setIsCustomModel,
    projects,
    setProjects,
    selectedProjectId,
    setSelectedProjectId,
    selectedProjectTitle,
    setSelectedProjectTitle,
    sessions,
    setSessions,
    selectedSessionId,
    setSelectedSessionId,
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
    sessionPreview,
    setSessionPreview,
    emptyConvId,
    setEmptyConvId,
    conversations,
    setConversations,
    activeConversationId,
    setActiveConversationId,
    localDesktopDeviceId,
    setLocalDesktopDeviceId,
    projectsRef,
    devicesRef,
    devicesLoadedRef,
    selectedDeviceRef,
    codeDeviceRef,
    cwdRef,
    autoPinnedRef,
    executionModeRef,
    projectsReqRef,
    sessionsReqRef,
    capsReqRef,
    selectedProjectIdRef,
    selectedProjectTitleRef,
    selectedSessionIdRef,
    conversationsRef,
    activeConversationIdRef,
    localDesktopDeviceIdRef,
    isRestoringRef,
    cascadeGenRef,
    cascadeDoneRef,
    beginRestore,
    endRestore,
    takeOverCascade,
    folderDev,
    applyPolledDevices,
    applyLocalDesktopDeviceId,
    nextProjectsTicket,
    clearSelectedProjectAndSessions,
    applySelectedProjectTitle,
    activateSessionConversationId,
    getActiveConversationId,
    getLiveActivityContext,
  };
}
