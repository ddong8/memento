"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  api,
  invalidateApiCache,
  type AgentCapabilities,
  type AskConversationDetail,
  type AskConversationSummary,
  type DeviceSummary,
  type ProjectSummary,
  type SessionResumeCost,
} from "@/lib/api-client";
import { isCliAgentMode } from "@/lib/ask/agent-modes";
import {
  getCachedSessions,
  getImmediateCapabilities,
  isUuidOrHash,
  saveCachedProjects,
  saveCachedSessions,
  saveCapabilitiesCache,
} from "@/lib/ask/cache";
import { AGENT_TOOL_ID, usableDevice } from "@/lib/ask/cascade";
import {
  cleanProjectPath,
  homeDeviceOf,
  isConcreteDevice,
  isDeviceOnline,
  projectPathOn,
} from "@/lib/ask/devices";
import {
  createFileSyncRefreshScheduler,
  FILE_SYNC_COOLDOWN_MS,
  FILE_SYNC_DEBOUNCE_MS,
  type FileSyncRefreshScheduler,
} from "@/lib/ask/file-sync-throttle";
import { inferConfigFromTurns } from "@/lib/ask/infer-turn-config";
import {
  fetchLatestSessionMessages,
  sessionMessagesToTurns,
  type AgentSessionItem,
} from "@/lib/ask/sessions";
import type { ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";
import { askShown } from "@/lib/ask/page-actions";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { showInAppToast } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

function computeDeviceOnline(dev: DeviceSummary | undefined, nowMs: number): boolean {
  if (!dev) return true;
  if (dev.online !== undefined) return dev.online;
  if (!dev.last_heartbeat) return false;
  const ts = new Date(dev.last_heartbeat).getTime();
  return Number.isFinite(ts) ? nowMs - ts < 180_000 : false;
}

export const SESSION_PICKER_LIST = { messagesPerSession: 5, artifacts: false };

export interface UseAskWorkspaceCascadeParams {
  devices: DeviceSummary[];
  setDevices: Dispatch<SetStateAction<DeviceSummary[]>>;
  devicesRef: MutableRefObject<DeviceSummary[]>;
  devicesLoadedRef: MutableRefObject<Promise<DeviceSummary[]> | null>;
  selectedDevice: string;
  setSelectedDevice: Dispatch<SetStateAction<string>>;
  selectedDeviceRef: MutableRefObject<string>;
  codeDeviceRef: MutableRefObject<string>;
  setCodeDevice: Dispatch<SetStateAction<string>>;
  executionMode: ExecutionMode;
  setExecutionMode: Dispatch<SetStateAction<ExecutionMode>>;
  executionModeRef: MutableRefObject<ExecutionMode>;
  selectedModel: string;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  isCustomModel: boolean;
  setIsCustomModel: Dispatch<SetStateAction<boolean>>;
  setCapabilities: Dispatch<SetStateAction<AgentCapabilities | null>>;
  projects: ProjectSummary[];
  setProjects: Dispatch<SetStateAction<ProjectSummary[]>>;
  projectsRef: MutableRefObject<ProjectSummary[]>;
  selectedProjectIdRef: MutableRefObject<string>;
  setSelectedProjectId: Dispatch<SetStateAction<string>>;
  selectedProjectTitleRef: MutableRefObject<string>;
  setSelectedProjectTitle: Dispatch<SetStateAction<string>>;
  sessions: AgentSessionItem[];
  setSessions: Dispatch<SetStateAction<AgentSessionItem[]>>;
  selectedSessionId: string;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setLoadingSessions: Dispatch<SetStateAction<boolean>>;
  setCompactMode: Dispatch<SetStateAction<boolean>>;
  sessionCostTick: number;
  setSessionCosts: Dispatch<SetStateAction<Record<string, SessionResumeCost>>>;
  sessionPreview: { convId: string; sid: string; turns: Turn[] } | null;
  setSessionPreview: Dispatch<SetStateAction<{ convId: string; sid: string; turns: Turn[] } | null>>;
  emptyConvId: string | null;
  setEmptyConvId: Dispatch<SetStateAction<string | null>>;
  cwdRef: MutableRefObject<string>;
  setCwd: Dispatch<SetStateAction<string>>;
  setShowCwd: Dispatch<SetStateAction<boolean>>;
  conversations: AskConversationSummary[];
  activeConversationId: string | null;
  activeConversationIdRef: MutableRefObject<string | null>;
  turns: Turn[];
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  turnsRef: MutableRefObject<Turn[]>;
  setHasMoreTurns: Dispatch<SetStateAction<boolean>>;
  setTotalTurns: Dispatch<SetStateAction<number>>;
  streaming: boolean;
  streamingRef: MutableRefObject<boolean>;
  isRestoringRef: MutableRefObject<boolean>;
  configLockedRef: MutableRefObject<boolean>;
  cascadeGenRef: MutableRefObject<number>;
  sessionsReqRef: MutableRefObject<number>;
  capsReqRef: MutableRefObject<number>;
  autoPinnedRef: MutableRefObject<string>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  loadProjectsRef: MutableRefObject<
    ((mode: ExecutionMode, targetDev?: string, preferredTitle?: string) => Promise<void>) | null
  >;
  attachRunRef: MutableRefObject<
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
  >;
  refreshQuotasNowRef: MutableRefObject<(() => void) | null>;
  onConversationFileSyncedRef: MutableRefObject<((toolId: string) => void) | null>;
  folderDev: (dev: string) => string;
  normalizeDeviceId: (devStr?: string | null) => string;
  persistCurrentConfig: (patch: Record<string, unknown>) => void;
  takeOverCascade: () => void;
  detachStream: () => void;
  startNewChat: () => void;
  loadConversation: (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => Promise<void>;
  loadConversations: (filterDev?: string, opts?: { force?: boolean }) => Promise<void>;
  upsertConversationSummary: (detail: AskConversationDetail, fallbackTitle?: string) => void;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  isZh: boolean;
}

export function useAskWorkspaceCascade(params: UseAskWorkspaceCascadeParams) {
  const {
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
  } = params;

  const [isRefreshingCaps, setIsRefreshingCaps] = useState(false);
  const [heartbeatNow, setHeartbeatNow] = useState<number>(() => Date.now());

  const currentDev = devices.find(
    (d) =>
      d.device_id === selectedDevice ||
      d.id === selectedDevice ||
      d.name === selectedDevice ||
      d.name?.toLowerCase() === selectedDevice?.toLowerCase(),
  );
  const isCurrentDevOnline = computeDeviceOnline(currentDev, heartbeatNow);
  const heartbeatTargetKey =
    currentDev && currentDev.online === undefined && currentDev.last_heartbeat
      ? `${currentDev.device_id ?? currentDev.id ?? ""}|${currentDev.last_heartbeat}`
      : "";

  const currentDevRef = useRef(currentDev);
  const isCurrentDevOnlineRef = useRef(isCurrentDevOnline);
  const syncHeartbeatOnlineRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    currentDevRef.current = currentDev;
    isCurrentDevOnlineRef.current = isCurrentDevOnline;
  });

  useRouteShown(() => {
    syncHeartbeatOnlineRef.current();
  });

  useEffect(() => {
    const syncIfChanged = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!askShown()) return;
      const now = Date.now();
      const nextOnline = computeDeviceOnline(currentDevRef.current, now);
      if (nextOnline !== isCurrentDevOnlineRef.current) {
        setHeartbeatNow(now);
      }
    };
    syncHeartbeatOnlineRef.current = syncIfChanged;

    if (!heartbeatTargetKey) {
      return () => {
        syncHeartbeatOnlineRef.current = () => {};
      };
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) syncIfChanged();
    });
    const timer = setInterval(syncIfChanged, 30_000);
    const onWake = () => {
      syncIfChanged();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onWake);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("memento_wake_stream", onWake);
      window.addEventListener("memento_app_active", onWake);
      window.addEventListener("popstate", onWake);
    }
    return () => {
      cancelled = true;
      syncHeartbeatOnlineRef.current = () => {};
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onWake);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("memento_wake_stream", onWake);
        window.removeEventListener("memento_app_active", onWake);
        window.removeEventListener("popstate", onWake);
      }
    };
  }, [heartbeatTargetKey]);

  const capsSyncRef = useRef({ executionMode, selectedDevice, selectedModel, isCustomModel, isZh });
  const sessionsRef = useRef(sessions);
  const conversationsRef = useRef(conversations);
  useLayoutEffect(() => {
    capsSyncRef.current = { executionMode, selectedDevice, selectedModel, isCustomModel, isZh };
    sessionsRef.current = sessions;
    conversationsRef.current = conversations;
  });

  const reloadCapabilities = useCallback(
    async (manual = false) => {
      const {
        executionMode: curMode,
        selectedDevice: curDevice,
        selectedModel: curModel,
        isCustomModel: curCustom,
        isZh: curZh,
      } = capsSyncRef.current;
      if (curMode === "ai" || curMode === "shell") {
        setCapabilities(null);
        return;
      }
      const immediate = getImmediateCapabilities(curMode, curDevice);
      if (immediate) {
        setCapabilities(immediate);
      }
      if (manual) {
        setIsRefreshingCaps(true);
        showInAppToast(
          curZh ? "已即时同步最新模型" : "Models Synced",
          curZh
            ? `已就绪 ${immediate?.models?.length || 0} 个可用模型 (零延迟)`
            : `Ready with ${immediate?.models?.length || 0} models`,
        );
      }
      const ticket = ++capsReqRef.current;
      try {
        const data = await api.getAgentCapabilities(curMode, curDevice, manual);
        if (ticket !== capsReqRef.current) return;
        if (data) {
          saveCapabilitiesCache(curMode, curDevice, data);
          setCapabilities(data);
          if (!curCustom) {
            const hasModel = (data.models || []).some((m) => m.id === curModel);
            if (!hasModel && curModel !== "") {
              setSelectedModel("");
            }
          }
        }
      } catch (err) {
        console.warn("Failed to load agent capabilities:", err);
        if (manual && !immediate) {
          showInAppToast(
            curZh ? "模型列表已刷新" : "Refreshed",
            curZh ? "已加载默认推荐模型列表" : "Default model list loaded",
          );
        }
      } finally {
        if (manual) {
          setTimeout(() => setIsRefreshingCaps(false), 200);
        }
      }
    },
    [capsReqRef, setCapabilities, setSelectedModel],
  );

  const reloadCapabilitiesRef = useRef<((manual?: boolean) => Promise<void>) | null>(null);
  useEffect(() => {
    reloadCapabilitiesRef.current = reloadCapabilities;
  }, [reloadCapabilities]);

  useEffect(() => {
    let cancelled = false;
    if (executionMode === "ai" || executionMode === "shell") {
      queueMicrotask(() => {
        if (!cancelled) setCapabilities(null);
      });
      return () => {
        cancelled = true;
      };
    }
    const imm = getImmediateCapabilities(executionMode, selectedDevice);
    if (imm) {
      queueMicrotask(() => {
        if (!cancelled) setCapabilities(imm);
      });
    }
    const ticket = ++capsReqRef.current;
    api
      .getAgentCapabilities(executionMode, selectedDevice, false)
      .then((data) => {
        if (cancelled || ticket !== capsReqRef.current || !data) return;
        saveCapabilitiesCache(executionMode, selectedDevice, data);
        setCapabilities(data);
        const { selectedModel: curModel, isCustomModel: curCustom } = capsSyncRef.current;
        if (!curCustom) {
          const hasModel = (data.models || []).some((m) => m.id === curModel);
          if (!hasModel && curModel !== "") {
            setSelectedModel("");
          }
        }
      })
      .catch((err) => {
        console.warn("Failed to load agent capabilities:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [capsReqRef, executionMode, selectedDevice, setCapabilities, setSelectedModel]);

  const hasInitializedDevicesRef = useRef<boolean>(devices.length > 0);

  // Fetch initial registered/online devices fresh on mount
  useEffect(() => {
    devicesLoadedRef.current = api
      .getDevicesFresh()
      .then((d: DeviceSummary[]) => {
        const list = Array.isArray(d) ? d : [];
        devicesRef.current = list;
        if (list.length === 0) {
          hasInitializedDevicesRef.current = true;
        }
        if (list.some((item) => item.online === undefined && item.last_heartbeat)) {
          setHeartbeatNow(Date.now());
        }
        setDevices(list);
        return list;
      })
      .catch(() => {
        hasInitializedDevicesRef.current = true;
        setDevices([]);
        return [] as DeviceSummary[];
      });
  }, [devicesLoadedRef, devicesRef, setDevices]);

  // Normalize selectedDevice once devices load; auto-pin from turns when stuck on "auto"
  useEffect(() => {
    if (selectedDevice && !["auto", "ask_only", "all"].includes(selectedDevice)) {
      const norm = normalizeDeviceId(selectedDevice);
      if (norm && norm !== selectedDevice) {
        setSelectedDevice(norm);
        return;
      }
      if (usableDevice(norm, devices) !== norm) {
        setSelectedDevice("auto");
        return;
      }
    }

    if (selectedDevice === "auto" && turns.length > 0) {
      const inferred = inferConfigFromTurns(turns);
      if (inferred.deviceId) {
        const norm = normalizeDeviceId(inferred.deviceId);
        const pinKey = `${activeConversationIdRef.current}|${norm}`;
        if (norm && norm !== "auto" && usableDevice(norm, devices) === norm && autoPinnedRef.current !== pinKey) {
          autoPinnedRef.current = pinKey;
          setSelectedDevice(norm);
          persistCurrentConfig({ device_id: norm });
        }
      }
    }
  }, [
    activeConversationIdRef,
    autoPinnedRef,
    devices,
    normalizeDeviceId,
    persistCurrentConfig,
    selectedDevice,
    setSelectedDevice,
    turns,
  ]);

  // Refresh Claude Code session resume context size & cost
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
      api
        .getSessionStats(sid)
        .then((st) => {
          if (st.resume && "context_tokens" in st.resume) apply(st.resume as SessionResumeCost);
        })
        .catch((err) => { logWebDiagIfUnexpected("useAskWorkspaceCascade:fetchCost", err); });
    const listed = sessionCostTick
      ? undefined
      : sessions.find((s) => (s.session_id || s.conversation_id) === sid)?.resume;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (listed) apply(listed);
    else if (sessionCostTick) timer = setTimeout(fetchCost, 6000);
    else fetchCost();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [selectedSessionId, sessions, executionMode, sessionCostTick, setCompactMode, setSessionCosts]);

  // Background refresh when a conversation transcript file syncs for the active agent tool.
  // Throttled with 15s cooldown + visibility deferral + targeted per-project cache invalidation
  // to avoid hammering GET /api/projects/:id/conversations on every streaming delta.
  const folderDevRef = useRef(folderDev);
  useEffect(() => {
    folderDevRef.current = folderDev;
  }, [folderDev]);
  const fileSyncSchedulerRef = useRef<FileSyncRefreshScheduler | null>(null);
  useEffect(() => {
    let alive = true;
    const scheduler = createFileSyncRefreshScheduler({
      debounceMs: FILE_SYNC_DEBOUNCE_MS,
      cooldownMs: FILE_SYNC_COOLDOWN_MS,
      onRefresh: (toolId) => {
        if (!alive) return;
        const modeNow = executionModeRef.current;
        if (AGENT_TOOL_ID[modeNow] !== toolId) return;
        const projId = selectedProjectIdRef.current;
        const dev = selectedDeviceRef.current;
        if (projId) {
          invalidateApiCache(`/api/projects/${projId}/conversations`);
          void api
            .getProjectConversations(projId, 0, 50, "desc", dev, SESSION_PICKER_LIST)
            .then((res) => {
              if (!alive) return;
              if (selectedProjectIdRef.current !== projId || AGENT_TOOL_ID[executionModeRef.current] !== toolId) return;
              const sessList = res.sessions || [];
              setSessions(sessList);
              saveCachedSessions(projId, dev, sessList);
            })
            .catch((err) => { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade", err); });
        } else {
          invalidateApiCache(`/api/projects?tool_id=${toolId}`);
          if (configLockedRef.current || streamingRef.current || cwdRef.current.trim()) {
            const listDev = folderDevRef.current(dev);
            void api
              .listProjects(toolId, listDev)
              .then((list) => {
                if (!alive || !Array.isArray(list)) return;
                setProjects(list);
                saveCachedProjects(toolId, listDev, list);
              })
              .catch((err) => { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L433", err); });
          } else {
            void loadProjectsRef.current?.(modeNow, dev);
          }
        }
      },
    });
    fileSyncSchedulerRef.current = scheduler;
    onConversationFileSyncedRef.current = (toolId: string) => {
      const currentMode = executionModeRef.current;
      if (AGENT_TOOL_ID[currentMode] !== toolId) return;
      scheduler.notify(toolId);
    };
    const onVisChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        scheduler.onVisibilityVisible();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisChange);
    }
    return () => {
      alive = false;
      onConversationFileSyncedRef.current = null;
      fileSyncSchedulerRef.current = null;
      scheduler.dispose();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisChange);
      }
    };
  }, [
    configLockedRef,
    cwdRef,
    executionModeRef,
    loadProjectsRef,
    onConversationFileSyncedRef,
    selectedDeviceRef,
    selectedProjectIdRef,
    setProjects,
    setSessions,
    streamingRef,
  ]);

  const refreshSessionsOnOpen = useCallback(() => {
    const toolId = AGENT_TOOL_ID[executionModeRef.current];
    if (!toolId || !selectedProjectIdRef.current) return;
    fileSyncSchedulerRef.current?.flushNow(toolId);
  }, [executionModeRef, selectedProjectIdRef]);

  const handleSelectProject = useCallback(
    async (projId: string, customProjects?: ProjectSummary[], explicitDev?: string) => {
      // Never mutate project/device/cwd/session on a conversation that already has turns (R-CONFIG-LOCK)
      if (configLockedRef.current || turnsRef.current.length > 0) return;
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

      let dev = explicitDev !== undefined ? explicitDev : selectedDeviceRef.current;
      let pinned = false;
      if (!isConcreteDevice(dev) && dev !== "ask_only") {
        const home = homeDeviceOf(proj, devicesRef.current);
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
        void loadProjectsRef.current?.(executionModeRef.current, dev, proj?.title);
      }

      if (!isRestoringRef.current) {
        persistCurrentConfig(
          isSameProj ? { cwd: folder, device_id: dev } : { project_id: projId, session_id: "", cwd: folder, device_id: dev },
        );
      }
      const cachedSess = getCachedSessions(projId, dev);
      setSessions(cachedSess);
      setLoadingSessions(cachedSess.length === 0);
      try {
        const res = await api.getProjectConversations(projId, 0, 50, "desc", dev, SESSION_PICKER_LIST);
        if (ticket !== sessionsReqRef.current) return;
        const sessList = res.sessions || [];
        setSessions(sessList);
        saveCachedSessions(projId, dev, sessList);
        const serverFolder =
          isConcreteDevice(dev) && !codeDeviceRef.current ? cleanProjectPath(res.project?.source_path) : "";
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
    [
      codeDeviceRef,
      configLockedRef,
      devicesRef,
      executionModeRef,
      folderDev,
      isRestoringRef,
      loadProjectsRef,
      persistCurrentConfig,
      projectsRef,
      selectedDeviceRef,
      selectedProjectIdRef,
      selectedProjectTitleRef,
      sessionsReqRef,
      setCwd,
      setLoadingSessions,
      setSelectedDevice,
      setSelectedProjectId,
      setSelectedProjectTitle,
      setSelectedSessionId,
      setSessions,
      setShowCwd,
      turnsRef,
    ],
  );

  const performDeviceChange = useCallback(
    (newDev: string) => {
      if (configLockedRef.current || turnsRef.current.length > 0) return;
      takeOverCascade();
      setSelectedDevice(newDev);
      selectedDeviceRef.current = newDev;
      try {
        localStorage.setItem("memento_last_device", newDev);
      } catch (err) { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L558", err); }
      const isMobileViewport = typeof window !== "undefined" && window.innerWidth < 768;
      const prevTitle = projectsRef.current.find((p) => p.id === selectedProjectIdRef.current)?.title;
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
      const dropCodeDev = Boolean(codeDeviceRef.current) && (!isConcreteDevice(newDev) || newDev === codeDeviceRef.current);
      if (dropCodeDev) {
        setCodeDevice("");
        codeDeviceRef.current = "";
      }
      persistCurrentConfig({
        device_id: newDev,
        project_id: "",
        session_id: "",
        cwd: "",
        ...(dropCodeDev ? { source_device_id: "" } : {}),
      });
      if (isCliAgentMode(executionModeRef.current)) {
        void loadProjectsRef.current?.(executionModeRef.current, newDev, isConcreteDevice(newDev) ? prevTitle : undefined);
      }
      void loadConversations(isMobileViewport && isConcreteDevice(newDev) ? newDev : "all");
    },
    [
      codeDeviceRef,
      configLockedRef,
      cwdRef,
      executionModeRef,
      loadConversations,
      loadProjectsRef,
      persistCurrentConfig,
      projectsRef,
      selectedDeviceRef,
      selectedProjectIdRef,
      sessionsReqRef,
      setCodeDevice,
      setCwd,
      setProjects,
      setSelectedDevice,
      setSelectedProjectId,
      setSelectedSessionId,
      setSessions,
      setShowCwd,
      takeOverCascade,
      turnsRef,
    ],
  );

  const performCodeDeviceChange = useCallback(
    (next: string) => {
      if (configLockedRef.current || turnsRef.current.length > 0) return;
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
      void loadProjectsRef.current?.(executionModeRef.current, selectedDeviceRef.current);
    },
    [
      codeDeviceRef,
      configLockedRef,
      cwdRef,
      executionModeRef,
      loadProjectsRef,
      persistCurrentConfig,
      projectsRef,
      selectedDeviceRef,
      selectedProjectIdRef,
      sessionsReqRef,
      setCodeDevice,
      setCwd,
      setProjects,
      setSelectedProjectId,
      setSelectedSessionId,
      setSessions,
      setShowCwd,
      takeOverCascade,
      turnsRef,
    ],
  );

  const performSelectMode = useCallback(
    (mode: ExecutionMode) => {
      if (configLockedRef.current || turnsRef.current.length > 0) return;
      takeOverCascade();
      ++sessionsReqRef.current;
      setExecutionMode(mode);
      executionModeRef.current = mode;
      try {
        localStorage.setItem("memento_last_execution_mode", mode);
      } catch (err) { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L658", err); }
      let dev = selectedDeviceRef.current;
      if (mode !== "ai" && dev === "ask_only") {
        dev = "auto";
        setSelectedDevice("auto");
      }
      setSelectedModel("");
      setIsCustomModel(false);
      persistCurrentConfig({ execution_mode: mode, model: "", project_id: "", session_id: "" });
      const prevTitle = projectsRef.current.find((p) => p.id === selectedProjectIdRef.current)?.title;
      setSelectedProjectId("");
      selectedProjectIdRef.current = "";
      setSelectedSessionId("");
      setSessions([]);
      void loadProjectsRef.current?.(mode, dev, prevTitle);
    },
    [
      configLockedRef,
      executionModeRef,
      loadProjectsRef,
      persistCurrentConfig,
      projectsRef,
      selectedDeviceRef,
      selectedProjectIdRef,
      sessionsReqRef,
      setExecutionMode,
      setIsCustomModel,
      setSelectedDevice,
      setSelectedModel,
      setSelectedProjectId,
      setSelectedSessionId,
      setSessions,
      takeOverCascade,
      turnsRef,
    ],
  );

  const pinDeviceForCwd = useCallback(
    (devId: string, pickedCwd: string) => {
      if (configLockedRef.current) return;
      const clean = pickedCwd.trim();
      setSelectedDevice(devId);
      selectedDeviceRef.current = devId;
      try {
        localStorage.setItem("memento_last_device", devId);
      } catch (err) { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L701", err); }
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
    [
      codeDeviceRef,
      configLockedRef,
      cwdRef,
      executionModeRef,
      loadProjectsRef,
      persistCurrentConfig,
      selectedDeviceRef,
      selectedProjectIdRef,
      sessionsReqRef,
      setCodeDevice,
      setCwd,
      setSelectedDevice,
      setSelectedProjectId,
      setSelectedSessionId,
      setSessions,
      setShowCwd,
    ],
  );

  const performSelectSession = useCallback(
    async (sid: string, openSessionConversation: (id: string) => void) => {
      takeOverCascade();
      const gen = cascadeGenRef.current;
      const superseded = () => gen !== cascadeGenRef.current;
      setSelectedSessionId(sid);
      if (!sid) {
        persistCurrentConfig({ session_id: "" });
        if (!activeConversationIdRef.current) {
          startNewChat();
        }
        return;
      }
      const targetSession = sessionsRef.current.find((s) => (s.session_id || s.conversation_id) === sid);
      const ranOn = targetSession?.device_id ? normalizeDeviceId(targetSession.device_id) : "";
      if (isConcreteDevice(ranOn) && ranOn !== selectedDeviceRef.current) {
        setSelectedDevice(ranOn);
        selectedDeviceRef.current = ranOn;
        if (ranOn === codeDeviceRef.current) {
          setCodeDevice("");
          codeDeviceRef.current = "";
        }
        const folder = projectPathOn(
          projectsRef.current.find((p) => p.id === selectedProjectIdRef.current),
          folderDev(ranOn),
        );
        setCwd(folder);
        setShowCwd(Boolean(folder));
      }
      if (!targetSession) {
        const matchedAskConv = conversationsRef.current.find((c) => c.config?.session_id === sid || c.id === sid);
        if (matchedAskConv) {
          openSessionConversation(matchedAskConv.id);
          void loadConversation(matchedAskConv.id, { limit: 40 });
        }
        return;
      }

      setCompactMode(false);

      let loadedTurns = sessionMessagesToTurns(targetSession.messages || []);
      if (targetSession.conversation_id) {
        try {
          const latest = await fetchLatestSessionMessages(api.getMessages, targetSession.conversation_id);
          if (superseded()) return;
          if (latest.length > 0) loadedTurns = sessionMessagesToTurns(latest);
        } catch (err) {
          console.warn("Failed to load full conversation messages:", err);
        }
      }

      if (superseded()) return;
      detachStream();
      const matchedAskConv = conversationsRef.current.find((c) => c.config?.session_id === sid || c.id === sid);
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
        } catch (err) { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L841", err); }
      } else {
        try {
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
    [
      activeConversationIdRef,
      attachRunRef,
      cascadeGenRef,
      codeDeviceRef,
      cwdRef,
      detachStream,
      executionModeRef,
      folderDev,
      loadConversation,
      normalizeDeviceId,
      pendingScrollToBottomRef,
      persistCurrentConfig,
      projectsRef,
      scrollConversationToBottom,
      selectedDeviceRef,
      selectedProjectIdRef,
      setCodeDevice,
      setCompactMode,
      setCwd,
      setEmptyConvId,
      setHasMoreTurns,
      setSelectedDevice,
      setSelectedSessionId,
      setSessionPreview,
      setShowCwd,
      setTotalTurns,
      setTurns,
      startNewChat,
      takeOverCascade,
      turnsRef,
      upsertConversationSummary,
    ],
  );

  // Lazy-fetch session preview messages when an empty conversation continues a session
  const sessionPreviewRunRef = useRef(0);
  useEffect(() => {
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
      .catch((err) => { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L925", err); });
  }, [
    activeConversationId,
    selectedSessionId,
    streaming,
    turns.length,
    conversations,
    sessions,
    sessionPreview,
    emptyConvId,
    setSessionPreview,
    turnsRef,
  ]);

  // Initial project load on a blank conversation
  useEffect(() => {
    if (!activeConversationId && !isRestoringRef.current && (executionMode === "ai" || isCliAgentMode(executionMode))) {
      if (projects.length === 0) {
        if (executionMode === "ai") {
          api
            .listProjects()
            .then((list) => {
              if (Array.isArray(list) && list.length > 0) setProjects(list);
            })
            .catch((err) => { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L949", err); });
        } else {
          void loadProjectsRef.current?.(executionMode);
        }
      }
    }
  }, [executionMode, activeConversationId, projects.length, isRestoringRef, loadProjectsRef, setProjects]);

  const selectedDeviceAcpAgents = currentDev
    ? (currentDev.acp_agents ?? [])
    : Array.from(new Set(devices.filter((d) => d.online).flatMap((d) => d.acp_agents ?? [])));
  const onlineDeviceCount = devices.filter((d) => isDeviceOnline(d)).length;
  const prevCurrentDevOnlineRef = useRef<boolean>(isCurrentDevOnline);
  const prevOnlineDeviceCountRef = useRef<number>(onlineDeviceCount);

  useEffect(() => {
    const wasOnline = prevCurrentDevOnlineRef.current;
    const prevOnlineCount = prevOnlineDeviceCountRef.current;
    prevCurrentDevOnlineRef.current = isCurrentDevOnline;
    prevOnlineDeviceCountRef.current = onlineDeviceCount;
    // Absorb initial devices hydration (0 -> N) as the baseline without falsely triggering
    // flippedOnline and double-firing refreshQuotasNow + reloadCapabilities on cold mount.
    if (!hasInitializedDevicesRef.current) {
      if (devices.length > 0) {
        hasInitializedDevicesRef.current = true;
      }
      return;
    }
    const flippedOnline = (!wasOnline && isCurrentDevOnline) || (prevOnlineCount === 0 && onlineDeviceCount > 0);
    if (flippedOnline) {
      refreshQuotasNowRef.current?.();
      void reloadCapabilitiesRef.current?.(false);
      if (!isRestoringRef.current && !configLockedRef.current && turnsRef.current.length === 0 && projectsRef.current.length === 0) {
        const modeNow = executionModeRef.current;
        if (modeNow === "ai") {
          void api
            .listProjects()
            .then((list) => {
              if (Array.isArray(list) && list.length > 0) setProjects(list);
            })
            .catch((err) => { logWebDiagIfUnexpected("useAskWorkspaceCascade:useAskWorkspaceCascade:L992", err); });
        } else if (isCliAgentMode(modeNow)) {
          void loadProjectsRef.current?.(modeNow, selectedDeviceRef.current);
        }
      }
    }
  }, [
    configLockedRef,
    devices.length,
    executionModeRef,
    isCurrentDevOnline,
    isRestoringRef,
    loadProjectsRef,
    onlineDeviceCount,
    projectsRef,
    refreshQuotasNowRef,
    selectedDeviceRef,
    setProjects,
    turnsRef,
  ]);

  const actions = useMemo(
    () => ({
      reloadCapabilities,
      reloadCapabilitiesRef,
      refreshSessionsOnOpen,
      handleSelectProject,
      performDeviceChange,
      performCodeDeviceChange,
      performSelectMode,
      pinDeviceForCwd,
      performSelectSession,
    }),
    [
      reloadCapabilities,
      refreshSessionsOnOpen,
      handleSelectProject,
      performDeviceChange,
      performCodeDeviceChange,
      performSelectMode,
      pinDeviceForCwd,
      performSelectSession,
    ],
  );

  return {
    actions,
    isRefreshingCaps,
    reloadCapabilities,
    reloadCapabilitiesRef,
    refreshSessionsOnOpen,
    handleSelectProject,
    performDeviceChange,
    performCodeDeviceChange,
    performSelectMode,
    pinDeviceForCwd,
    performSelectSession,
    currentDev,
    selectedDeviceAcpAgents,
    isCurrentDevOnline,
  };
}
