import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  api,
  type AskConversationDetail,
  type AskConversationSummary,
  type AskRunSummary,
  type DeviceSummary,
  type ProjectSummary,
} from "@/lib/api-client";
import {
  FALLBACK_AGENT_MODELS,
  getCachedProjects,
  getCachedSessions,
  getImmediateCapabilities,
  isUuidOrHash,
  saveCachedConversations,
  saveCachedProjects,
  saveCachedSessions,
  saveLocalConvSnapshot,
  type CachedAskState,
} from "@/lib/ask/cache";
import { AGENT_TOOL_ID, configHas, usableDevice } from "@/lib/ask/cascade";
import type { ConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import { isConcreteDevice, projectPathOn } from "@/lib/ask/devices";
import { inferConfigFromTurns } from "@/lib/ask/infer-turn-config";
import { readLastAskConversationId, setLastAskConversationId } from "@/lib/ask/last-conversation";
import { matchProjectByCwd } from "@/lib/ask/page-helpers";
import { normalizePermissionMode, type PermissionMode } from "@/lib/ask/permission-mode";
import { isJunkSessionTitle, type AgentSessionItem } from "@/lib/ask/sessions";
import { normalizeEpochMs, type AiContextStats, type ChatAttachment, type ExecutionMode, type Turn } from "@/lib/ask/turns";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const SESSION_PICKER_LIST = { messagesPerSession: 5, artifacts: false };

export interface UseAskConversationLoaderParams {
  idParam: string | null;
  qParam: string | null;
  loadingMoreTurns: boolean;
  totalTurns: number;
  turns: Turn[];
  // Refs
  chatScrollRef: MutableRefObject<HTMLDivElement | null>;
  turnsRef: MutableRefObject<Turn[]>;
  devicesRef: MutableRefObject<DeviceSummary[]>;
  devicesLoadedRef: MutableRefObject<Promise<DeviceSummary[]> | null>;
  projectsRef: MutableRefObject<ProjectSummary[]>;
  selectedDeviceRef: MutableRefObject<string>;
  codeDeviceRef: MutableRefObject<string>;
  executionModeRef: MutableRefObject<ExecutionMode>;
  selectedProjectIdRef: MutableRefObject<string>;
  selectedProjectTitleRef: MutableRefObject<string>;
  projectsReqRef: MutableRefObject<number>;
  sessionsReqRef: MutableRefObject<number>;
  cascadeGenRef: MutableRefObject<number>;
  cascadeDoneRef: MutableRefObject<boolean>;
  activeConversationIdRef: MutableRefObject<string | null>;
  openedConvIdRef: MutableRefObject<string | null>;
  lastRestoredIdRef: MutableRefObject<string | null>;
  initialRestoredFromSnapshotRef: MutableRefObject<boolean>;
  isNewChatModeRef: MutableRefObject<boolean>;
  streamingRef: MutableRefObject<boolean>;
  abortRef: MutableRefObject<AbortController | null>;
  awayFromAskRef: MutableRefObject<boolean>;
  leftAskAtRef: MutableRefObject<number>;
  isUnmountedRef: MutableRefObject<boolean>;
  userCancelledRef: MutableRefObject<boolean>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  loadConversationRef: MutableRefObject<
    (
      id: string,
      options?: { limit?: number; preserveScroll?: boolean; force?: boolean; prefetched?: Promise<AskConversationDetail> },
    ) => Promise<void>
  >;
  loadConversationsRef: MutableRefObject<(filterDev?: string, opts?: { force?: boolean }) => Promise<void>>;
  attachRunRef: MutableRefObject<
    ((
      convId: string,
      question: string,
      baseTurns: Turn[],
      runImages?: string[],
      runStartedAt?: number | null,
      runEvents?: number | null,
      runAttachments?: ChatAttachment[],
    ) => Promise<void>) | null
  >;
  // Shared collaborators
  conversationMutations: ConversationMutationTracker;
  getAskCache: () => CachedAskState | null;
  replaceAskUrl: (url: string) => void;
  folderDev: (execDev: string) => string | undefined;
  normalizeDeviceId: (devStr?: string | null) => string;
  beginRestore: () => number;
  endRestore: (gen: number) => void;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  // State setters
  setConversations: Dispatch<SetStateAction<AskConversationSummary[]>>;
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  setVisibleTailCount: Dispatch<SetStateAction<number>>;
  setHasMoreTurns: Dispatch<SetStateAction<boolean>>;
  setTotalTurns: Dispatch<SetStateAction<number>>;
  setLoadingMoreTurns: Dispatch<SetStateAction<boolean>>;
  setActiveConversationId: Dispatch<SetStateAction<string | null>>;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setExecutionMode: Dispatch<SetStateAction<ExecutionMode>>;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  setIsCustomModel: Dispatch<SetStateAction<boolean>>;
  setSelectedEffort: Dispatch<SetStateAction<string>>;
  setPermissionMode: Dispatch<SetStateAction<PermissionMode>>;
  setWorktreeMode: Dispatch<SetStateAction<boolean>>;
  setCodeDevice: Dispatch<SetStateAction<string>>;
  setCompactMode: Dispatch<SetStateAction<boolean>>;
  setAiContext: Dispatch<SetStateAction<AiContextStats | null>>;
  setAiCompactSavedText: Dispatch<SetStateAction<string | null>>;
  setSelectedProjectTitle: Dispatch<SetStateAction<string>>;
  setSelectedDevice: Dispatch<SetStateAction<string>>;
  setCwd: Dispatch<SetStateAction<string>>;
  setShowCwd: Dispatch<SetStateAction<boolean>>;
  setProjects: Dispatch<SetStateAction<ProjectSummary[]>>;
  setSelectedProjectId: Dispatch<SetStateAction<string>>;
  setSessions: Dispatch<SetStateAction<AgentSessionItem[]>>;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setLoadingSessions: Dispatch<SetStateAction<boolean>>;
}

/**
 * Manages conversation cascade restoration (device -> project -> session -> model/cwd),
 * conversation summary upserts, cursor-paginated earlier history loading, and initial
 * route / active-run restoration on `/ask`.
 */
export function useAskConversationLoader(params: UseAskConversationLoaderParams) {
  const {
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
    replaceAskUrl,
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
  } = params;

  const upsertConversationSummary = useCallback(
    (detail: AskConversationDetail, fallbackTitle?: string) => {
      if (!detail?.id) return;
      const rawTitle = (detail.title || "").trim();
      const resolvedTitle =
        (!isJunkSessionTitle(rawTitle) ? rawTitle : undefined) ||
        (!isJunkSessionTitle(fallbackTitle) ? fallbackTitle?.trim() : undefined) ||
        rawTitle;
      setConversations((prev) => {
        const idx = prev.findIndex((c) => c.id === detail.id);
        const pendingPin = conversationMutations.pendingPinOf(detail.id);
        const pendingTitle = conversationMutations.pendingTitleOf(detail.id);
        const mergedConfig = {
          ...(idx >= 0 ? prev[idx]!.config : undefined),
          ...(detail.config || {}),
          ...(detail.execution_mode ? { execution_mode: detail.execution_mode } : {}),
          ...(detail.project_id ? { project_id: detail.project_id } : {}),
          ...(detail.session_id ? { session_id: detail.session_id } : {}),
          ...(detail.device_id ? { device_id: detail.device_id } : {}),
          ...(detail.cwd ? { cwd: detail.cwd } : {}),
          ...(pendingPin !== undefined ? { pinned: pendingPin } : {}),
        };
        if (idx >= 0) {
          const cur = prev[idx]!;
          const nextTitle = pendingTitle ?? (resolvedTitle || cur.title);
          const nextUpdated = detail.updated_at ?? cur.updated_at;
          const nextCount = detail.total_turns ?? detail.turns?.length ?? cur.message_count;
          if (
            cur.title === nextTitle &&
            cur.updated_at === nextUpdated &&
            cur.message_count === nextCount &&
            cur.project_title === (detail.project_title ?? cur.project_title) &&
            cur.config?.session_id === mergedConfig.session_id &&
            Boolean(cur.config?.pinned) === Boolean(mergedConfig.pinned)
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
          saveCachedConversations(next);
          return next;
        }
        const added: AskConversationSummary = {
          id: detail.id,
          title: pendingTitle ?? (resolvedTitle || ""),
          created_at: detail.created_at ?? new Date().toISOString(),
          updated_at: detail.updated_at ?? new Date().toISOString(),
          device_id: detail.device_id ?? null,
          project_id: detail.project_id ?? null,
          project_title: detail.project_title ?? null,
          cwd: detail.cwd ?? null,
          config: mergedConfig,
          message_count: detail.total_turns ?? detail.turns?.length ?? 0,
        };
        const next = [added, ...prev];
        saveCachedConversations(next);
        return next;
      });
    },
    [conversationMutations, setConversations],
  );

  const restoreCascade = useCallback(
    async (data: AskConversationDetail, loadedTurns: Turn[], gen: number) => {
      const stale = () => gen !== cascadeGenRef.current;
      const cfg = data.config || {};
      let targetDev = data.device_id || cfg.device_id || "";
      let targetCwd = data.cwd || cfg.cwd || "";
      let targetMode = (data.execution_mode || cfg.execution_mode || "ai") as ExecutionMode;
      const targetModel = data.model ?? cfg.model ?? "";
      const targetEffort = data.effort ?? cfg.effort ?? "";
      let targetProjId = data.project_id || cfg.project_id || "";
      let targetSessionId = data.session_id || cfg.session_id || "";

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
        if (!targetProjId && inferred.projectId && !configHas(cfg, "project_id")) targetProjId = inferred.projectId;
        if (!targetSessionId && inferred.sessionId && !configHas(cfg, "session_id")) targetSessionId = inferred.sessionId;
        if (!targetCwd && inferred.cwd) targetCwd = inferred.cwd;
        if ((!targetDev || targetDev === "auto") && inferred.deviceId) targetDev = inferred.deviceId;

        if (targetMode !== prevMode || (targetDev && targetDev !== "auto" && targetDev !== prevDev)) {
          api
            .updateAskConversation(data.id, {
              execution_mode: targetMode,
              ...(targetProjId ? { project_id: targetProjId } : {}),
              ...(targetSessionId ? { session_id: targetSessionId } : {}),
              model: targetModel,
              effort: targetEffort,
              cwd: targetCwd,
              device_id: targetDev,
            })
            .catch((err) => { logWebDiagIfUnexpected("useAskConversationLoader:useAskConversationLoader", err); });
        }
      }

      // Wait for initial devices hydration BEFORE committing mode/device/model state so
      // React commits all cascade updates in one synchronous batch (1 render, 1 capabilities fetch).
      if (isConcreteDevice(targetDev) && devicesRef.current.length === 0 && devicesLoadedRef.current) {
        await devicesLoadedRef.current;
        if (stale()) return;
      }
      const devToUse = usableDevice(normalizeDeviceId(targetDev) || "auto", devicesRef.current);

      setExecutionMode(targetMode);
      executionModeRef.current = targetMode;
      setSelectedModel(targetModel);
      const immCaps =
        getImmediateCapabilities(targetMode, devToUse) ??
        (targetDev && targetDev !== devToUse ? getImmediateCapabilities(targetMode, targetDev) : null);
      const isKnown = Boolean(
        !targetModel ||
          immCaps?.models?.some((m) => m.id === targetModel) ||
          FALLBACK_AGENT_MODELS[targetMode]?.some((m) => m.id === targetModel) ||
          /^(gemini-|claude-|gpt-|o[134]|pro$|flash|opus|sonnet|haiku|fable)/i.test(targetModel),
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
          } catch (err) { logWebDiagIfUnexpected("useAskConversationLoader:useAskConversationLoader:L419", err); }
        }
        const projs = projList || [];
        setProjects(projs);
        saveCachedProjects(toolId, devForQuery, projs);

        let matchedProj = targetProjId ? projs.find((p) => p.id === targetProjId) : undefined;
        if (!matchedProj && targetCwd) {
          matchedProj = matchProjectByCwd(projs, targetCwd);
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
            api.updateAskConversation(data.id, { device_id: pinned, ...(folder ? { cwd: folder } : {}) }).catch((err) => { logWebDiagIfUnexpected("useAskConversationLoader:useAskConversationLoader:L463", err); });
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
    [
      cascadeGenRef,
      codeDeviceRef,
      devicesLoadedRef,
      devicesRef,
      executionModeRef,
      folderDev,
      normalizeDeviceId,
      projectsReqRef,
      selectedDeviceRef,
      selectedProjectIdRef,
      selectedProjectTitleRef,
      sessionsReqRef,
      setAiCompactSavedText,
      setAiContext,
      setCodeDevice,
      setCompactMode,
      setCwd,
      setExecutionMode,
      setIsCustomModel,
      setLoadingSessions,
      setPermissionMode,
      setProjects,
      setSelectedDevice,
      setSelectedEffort,
      setSelectedModel,
      setSelectedProjectId,
      setSelectedProjectTitle,
      setSelectedSessionId,
      setSessions,
      setShowCwd,
      setWorktreeMode,
    ],
  );

  const loadEarlierHistoryTurns = useCallback(async () => {
    const currentId = activeConversationIdRef.current;
    if (!currentId || loadingMoreTurns) return;
    setLoadingMoreTurns(true);
    try {
      const scrollEl = chatScrollRef.current;
      const prevScrollHeight = scrollEl?.scrollHeight || 0;
      const prevScrollTop = scrollEl?.scrollTop || 0;

      const earliestTurn = turnsRef.current[0];
      const beforeIndex =
        typeof earliestTurn?.index === "number"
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
  }, [
    activeConversationIdRef,
    chatScrollRef,
    loadingMoreTurns,
    setHasMoreTurns,
    setLoadingMoreTurns,
    setTotalTurns,
    setTurns,
    setVisibleTailCount,
    totalTurns,
    turnsRef,
  ]);

  // Route entry / return / active-run restoration
  useEffect(() => {
    if (typeof window !== "undefined" && !window.location.pathname.startsWith("/ask")) {
      awayFromAskRef.current = true;
      if (!leftAskAtRef.current) leftAskAtRef.current = Date.now();
      return;
    }
    const cameBack = awayFromAskRef.current;
    const awayFromAskMs = cameBack && leftAskAtRef.current > 0 ? Date.now() - leftAskAtRef.current : 0;
    awayFromAskRef.current = false;
    leftAskAtRef.current = 0;

    void loadConversationsRef.current("all");

    const checkAndRestore = async () => {
      if (isNewChatModeRef.current && !idParam && !qParam) {
        return;
      }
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
            replaceAskUrl(`/ask?id=${idParam}`);
          }
        } catch (err) { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore", err); }
        if (toBottom) {
          pendingScrollToBottomRef.current = true;
          scrollConversationToBottom(true, true);
        }
        if (cameBack) {
          window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true, wasAwayMs: awayFromAskMs, scrollToBottom: toBottom } }));
        }
        return;
      }
      if (idParam || qParam) {
        isNewChatModeRef.current = false;
      }
      let openedAtStart = openedConvIdRef.current;
      const userMovedOn = () => isNewChatModeRef.current || openedConvIdRef.current !== openedAtStart;

      const cache = getAskCache();
      let resolvedTargetId = idParam;
      if (!resolvedTargetId && !qParam) {
        if (typeof window !== "undefined") {
          resolvedTargetId = readLastAskConversationId() || cache?.activeConversationId || null;
        }
        if (!resolvedTargetId) {
          try {
            const recent = await api.getRecentActiveConversation();
            if (recent && recent.id && recent.active_run) {
              resolvedTargetId = recent.id;
            }
          } catch (err) { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore:L630", err); }
        }
        if (resolvedTargetId && (openedConvIdRef.current === resolvedTargetId || followingRun(resolvedTargetId))) {
          if (userMovedOn()) return;
          replaceAskUrl(`/ask?id=${resolvedTargetId}`);
          if (cameBack) {
            window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true, wasAwayMs: awayFromAskMs } }));
          }
          return;
        }
      }

      isUnmountedRef.current = false;
      userCancelledRef.current = false;

      let activeRunToAttach: (Pick<AskRunSummary, "conversation_id" | "question"> & Partial<AskRunSummary>) | null = cache?.activeRun
        ? {
            conversation_id: cache.activeRun.convId,
            question: cache.activeRun.question,
            started_at: cache.activeRun.startedAt,
          }
        : null;

      // Parallelize listAskRuns and getAskConversation on mount whenever target conversation id
      // is already known and we are not skipping the conversation fetch via warm cache.
      const cascadeKeptBeforeFetch =
        cascadeDoneRef.current && (!selectedProjectIdRef.current || projectsRef.current.length > 0);
      const canSkipConvFetchIfIdle =
        cascadeKeptBeforeFetch &&
        !initialRestoredFromSnapshotRef.current &&
        !turns.some((t) => !t.created_at) &&
        ((lastRestoredIdRef.current === resolvedTargetId && activeConversationIdRef.current === resolvedTargetId) ||
          Boolean(cache && cache.activeConversationId === resolvedTargetId && cache.turns.length > 0 && turns.length > 0));
      let hasPendingJump = false;
      if (resolvedTargetId) {
        try {
          hasPendingJump =
            localStorage.getItem("memento_pending_jump_conv_id") === resolvedTargetId ||
            new URLSearchParams(window.location.search).get("scroll") === "bottom";
        } catch (err) { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore:peekJump", err); }
      }
      const prefetchedConvId =
        resolvedTargetId && !hasPendingJump && (!streamingRef.current || Boolean(activeRunToAttach)) && (!canSkipConvFetchIfIdle || Boolean(activeRunToAttach))
          ? resolvedTargetId
          : null;
      const prefetchedConvPromise = prefetchedConvId ? api.getAskConversation(prefetchedConvId, 40) : undefined;
      if (prefetchedConvPromise) {
        // Attach a no-op rejection handler so early returns (e.g. user moved on) never trigger unhandledrejection
        prefetchedConvPromise.catch(() => {});
      }

      try {
        const activeRuns = await api.listAskRuns(0);
        if (Array.isArray(activeRuns)) {
          const serverMatch = resolvedTargetId
            ? activeRuns.find((r) => r.conversation_id === resolvedTargetId && !r.done && !r.cancelled)
            : null;
          if (serverMatch) {
            activeRunToAttach = serverMatch;
          } else if (resolvedTargetId && activeRunToAttach && activeRunToAttach.conversation_id === resolvedTargetId) {
            activeRunToAttach = null;
            streamingRef.current = false;
            setStreaming(false);
            if (cache) {
              cache.streaming = false;
              cache.activeRun = null;
            }
          } else if (!activeRunToAttach && !idParam && !resolvedTargetId) {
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

      if (activeRunToAttach) {
        const targetConvId = activeRunToAttach.conversation_id || resolvedTargetId;
        openedConvIdRef.current = targetConvId;
        openedAtStart = targetConvId;
        activeConversationIdRef.current = targetConvId;
        setActiveConversationId(targetConvId);
        lastRestoredIdRef.current = targetConvId;
        initialRestoredFromSnapshotRef.current = false;
        streamingRef.current = true;
        setStreaming(true);
        if (cache) {
          cache.streaming = true;
          cache.activeRun = {
            convId: targetConvId,
            question: activeRunToAttach.question || "",
            startedAt: normalizeEpochMs(activeRunToAttach.started_at),
          };
        }
        if (!idParam) {
          replaceAskUrl(`/ask?id=${targetConvId}`);
        }
        setLastAskConversationId(targetConvId);

        let baseTurns =
          activeConversationIdRef.current === targetConvId && turns.length > 0
            ? turns
            : cache && cache.activeConversationId === targetConvId && cache.turns.length > 0
              ? cache.turns
              : [];
        const gen = beginRestore();
        let restoring: Promise<void> = Promise.resolve();
        try {
          const data = await (prefetchedConvId === targetConvId && prefetchedConvPromise
            ? prefetchedConvPromise
            : api.getAskConversation(targetConvId, 40));
          if (data.turns && data.turns.length > 0 && (baseTurns.length === 0 || baseTurns.some((t) => !t.created_at))) {
            baseTurns = data.turns;
          }
          if (gen === cascadeGenRef.current) restoring = restoreCascade(data, baseTurns, gen);
        } catch (err) { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore:L720", err); }
        if (userMovedOn()) {
          void restoring.catch((err) => { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore:L722", err); }).finally(() => endRestore(gen));
          return;
        }
        void attachRunRef.current?.(
          targetConvId,
          activeRunToAttach.question || "",
          baseTurns,
          undefined,
          activeRunToAttach.started_at,
          activeRunToAttach.events,
          activeRunToAttach.attachments,
        );
        pendingScrollToBottomRef.current = true;
        scrollConversationToBottom(true, true);
        void restoring.catch((err) => { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore:L736", err); }).finally(() => endRestore(gen));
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
          replaceAskUrl(`/ask?id=${resolvedTargetId}`);
        }
      } catch (err) { logWebDiagIfUnexpected("useAskConversationLoader:checkAndRestore:L752", err); }

      if (forceJumpToBottom) {
        initialRestoredFromSnapshotRef.current = false;
        void loadConversationRef.current(resolvedTargetId, { limit: 40, preserveScroll: false, force: true });
        return;
      }

      if (streamingRef.current) return;

      const cascadeKept = cascadeDoneRef.current && (!selectedProjectIdRef.current || projectsRef.current.length > 0);

      if (
        cascadeKept &&
        lastRestoredIdRef.current === resolvedTargetId &&
        activeConversationIdRef.current === resolvedTargetId &&
        !initialRestoredFromSnapshotRef.current &&
        !turns.some((t) => !t.created_at)
      ) {
        openedConvIdRef.current = resolvedTargetId;
        setLastAskConversationId(resolvedTargetId);
        return;
      }

      if (
        cascadeKept &&
        !initialRestoredFromSnapshotRef.current &&
        cache &&
        cache.activeConversationId === resolvedTargetId &&
        cache.turns.length > 0 &&
        turns.length > 0 &&
        !turns.some((t) => !t.created_at)
      ) {
        lastRestoredIdRef.current = resolvedTargetId;
        openedConvIdRef.current = resolvedTargetId;
        setLastAskConversationId(resolvedTargetId);
        const targetScroll = cache.scrollTop;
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
      void loadConversationRef.current(resolvedTargetId, {
        limit: 40,
        preserveScroll,
        prefetched: prefetchedConvId === resolvedTargetId ? prefetchedConvPromise : undefined,
      });
    };

    void checkAndRestore();
    // Runs when the page is opened or navigated (idParam/qParam), reading the turns as they are then; on every turn
    // change it would restore the conversation again mid-reply.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idParam, qParam, scrollConversationToBottom, beginRestore, endRestore]);

  return {
    upsertConversationSummary,
    restoreCascade,
    loadEarlierHistoryTurns,
  };
}
