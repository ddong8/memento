"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  api,
  type AskConversationDetail,
  type AskConversationSummary,
} from "@/lib/api-client";
import {
  clearLocalConvSnapshot,
  conversationTurnsCache,
  forgetConversation,
  prefetchConversationTurns,
  saveCachedConversations,
  type CachedAskState,
} from "@/lib/ask/cache";
import { cascadeOf, type Cascade } from "@/lib/ask/cascade";
import {
  agentBrandColor,
  effectiveConversationMode,
  inferAgentFromTurns,
  resolveConversationAgent,
} from "@/lib/ask/conversation-agent";
import type { ConversationMutationTracker } from "@/lib/ask/conversation-mutations";
import { nextMessage, type FollowUp } from "@/lib/ask/followups";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import { defaultPermissionMode, normalizePermissionMode, type PermissionMode } from "@/lib/ask/permission-mode";
import { clearRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { isJunkSessionTitle, type AgentSessionItem } from "@/lib/ask/sessions";
import type { AiContextStats, ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import { alertDialog, confirmDialog } from "@/components/ui/ConfirmDialog";
import { showInAppToast } from "@/lib/native-notify";

export interface UseAskConversationActionsParams {
  conversations: AskConversationSummary[];
  setConversations: Dispatch<SetStateAction<AskConversationSummary[]>>;
  activeConversationId: string | null;
  setActiveConversationId: Dispatch<SetStateAction<string | null>>;
  activeConversationIdRef: MutableRefObject<string | null>;
  turns: Turn[];
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  turnsRef: MutableRefObject<Turn[]>;
  streamingTurnStoreRef: MutableRefObject<ActiveStreamingTurnStore>;
  streaming: boolean;
  streamingRef: MutableRefObject<boolean>;
  isRestoringRef: MutableRefObject<boolean>;
  isNewChatModeRef: MutableRefObject<boolean>;
  lastRestoredIdRef: MutableRefObject<string | null>;
  openedConvIdRef: MutableRefObject<string | null>;
  selectedProjectIdRef: MutableRefObject<string>;
  selectedProjectTitleRef: MutableRefObject<string>;
  cwdRef: MutableRefObject<string>;
  executionMode: ExecutionMode;
  executionModeRef: MutableRefObject<ExecutionMode>;
  selectedDeviceRef: MutableRefObject<string>;
  codeDeviceRef: MutableRefObject<string>;
  selectedModel: string;
  selectedSessionId: string;
  sessions: AgentSessionItem[];
  deletedConversationIds: Set<string>;
  conversationMutations: ConversationMutationTracker;
  getAskCache: () => CachedAskState | null;
  clearAskCache: () => void;
  askShown: () => boolean;
  replaceAskUrl: (url: string) => void;
  routerReplace: (url: string) => void;
  takeOverCascade: () => void;
  detachStream: () => void;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setSelectedProjectId: Dispatch<SetStateAction<string>>;
  setSelectedProjectTitle: Dispatch<SetStateAction<string>>;
  setSessions: Dispatch<SetStateAction<AgentSessionItem[]>>;
  setCwd: Dispatch<SetStateAction<string>>;
  setShowCwd: Dispatch<SetStateAction<boolean>>;
  setCompactMode: Dispatch<SetStateAction<boolean>>;
  setAiContext: Dispatch<SetStateAction<AiContextStats | null>>;
  setAiCompactSavedText: Dispatch<SetStateAction<string | null>>;
  setEmptyConvId: Dispatch<SetStateAction<string | null>>;
  setInput: (next: string | ((prev: string) => string)) => void;
  setExecutionMode: Dispatch<SetStateAction<ExecutionMode>>;
  setSelectedDevice: Dispatch<SetStateAction<string>>;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  setIsCustomModel: Dispatch<SetStateAction<boolean>>;
  setSelectedEffort: Dispatch<SetStateAction<string>>;
  setPermissionMode: Dispatch<SetStateAction<PermissionMode>>;
  setWorktreeMode: Dispatch<SetStateAction<boolean>>;
  setCodeDevice: Dispatch<SetStateAction<string>>;
  setHasMoreTurns: Dispatch<SetStateAction<boolean>>;
  setTotalTurns: Dispatch<SetStateAction<number>>;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setSourcesOpen: Dispatch<SetStateAction<boolean>>;
  defaultAskTitle: string;
  deleteConfirmMessage: string;
  isZh: boolean;
}

export function useAskConversationActions(params: UseAskConversationActionsParams) {
  const {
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
    replaceAskUrl,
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
    defaultAskTitle,
    deleteConfirmMessage,
    isZh,
  } = params;

  const [isCompactingAi, setIsCompactingAi] = useState(false);
  const warmedAskRef = useRef(false);
  const pendingConfigPatchRef = useRef<{ convId: string; patch: Record<string, unknown> } | null>(null);

  const persistCurrentConfig = useCallback(
    (patch: Record<string, unknown>) => {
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
            : c,
        ),
      );
      if (streamingRef.current) {
        const pending = pendingConfigPatchRef.current;
        pendingConfigPatchRef.current = {
          convId,
          patch: { ...(pending?.convId === convId ? pending.patch : {}), ...patch },
        };
        return;
      }
      api.updateAskConversation(convId, patch).catch(() => {});
    },
    [activeConversationIdRef, isRestoringRef, setConversations, streamingRef],
  );

  useEffect(() => {
    if (streaming) return;
    const pending = pendingConfigPatchRef.current;
    if (!pending) return;
    pendingConfigPatchRef.current = null;
    api.updateAskConversation(pending.convId, pending.patch).catch(() => {});
  }, [streaming]);

  const loadConversations = useCallback(
    async (filterDev?: string, opts?: { force?: boolean }) => {
      try {
        const devToQuery = filterDev !== undefined ? filterDev : "all";
        const fetchStartSeq = conversationMutations.currentSeq();
        const list = await api.listAskConversations(
          devToQuery,
          500,
          undefined,
          opts?.force ? { skipCache: true, timeoutMs: 8_000 } : undefined,
        );
        const safeList = conversationMutations.reconcileList(
          (list || []).filter((c) => !deletedConversationIds.has(c.id)),
          fetchStartSeq,
        );
        setConversations(safeList);
        saveCachedConversations(safeList);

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
    },
    [activeConversationIdRef, conversationMutations, deletedConversationIds, setConversations],
  );

  const performStartNewChat = useCallback(() => {
    takeOverCascade();
    isNewChatModeRef.current = true;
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

    const latestMode =
      (typeof window !== "undefined" ? (localStorage.getItem("memento_last_execution_mode") as ExecutionMode) : null) ||
      "claude";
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
        routerReplace("/ask");
      } catch {}
    }
    replaceAskUrl("/ask");
    setLastAskConversationId(null);
    clearLocalConvSnapshot();
    setHasMoreTurns(false);
    setTotalTurns(0);
    clearAskCache();
    setHistoryOpen(false);
    setSourcesOpen(false);
  }, [
    takeOverCascade,
    isNewChatModeRef,
    detachStream,
    activeConversationIdRef,
    setActiveConversationId,
    lastRestoredIdRef,
    openedConvIdRef,
    setSelectedSessionId,
    setSelectedProjectId,
    selectedProjectIdRef,
    setSelectedProjectTitle,
    selectedProjectTitleRef,
    setSessions,
    cwdRef,
    setCwd,
    setShowCwd,
    setCompactMode,
    setAiContext,
    setAiCompactSavedText,
    turnsRef,
    streamingTurnStoreRef,
    setTurns,
    setEmptyConvId,
    setInput,
    setExecutionMode,
    executionModeRef,
    setSelectedDevice,
    selectedDeviceRef,
    setSelectedModel,
    setIsCustomModel,
    setSelectedEffort,
    setPermissionMode,
    setWorktreeMode,
    setCodeDevice,
    codeDeviceRef,
    askShown,
    routerReplace,
    replaceAskUrl,
    setHasMoreTurns,
    setTotalTurns,
    clearAskCache,
    setHistoryOpen,
    setSourcesOpen,
  ]);

  const renameConversation = useCallback(
    async (id: string, newTitle: string) => {
      const trimmed = newTitle.trim();
      if (!trimmed) return;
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
    [conversationMutations, setConversations],
  );

  const performTogglePinConversation = useCallback(
    async (e: React.MouseEvent, id: string, currentPinned?: boolean) => {
      e.stopPropagation();
      const prevPinned = Boolean(currentPinned);
      const nextPinned = !prevPinned;
      const opSeq = conversationMutations.beginPin(id, nextPinned);
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === id ? { ...c, config: { ...(c.config || {}), pinned: nextPinned } } : c,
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
              c.id === id ? { ...c, config: { ...(c.config || {}), pinned: prevPinned } } : c,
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
    [conversationMutations, isZh, setConversations],
  );

  const performDeleteConversation = useCallback(
    async (e: React.MouseEvent, id: string, onResetActive: () => void) => {
      e.stopPropagation();
      const confirmed = await confirmDialog({
        title: isZh ? "删除对话" : "Delete Conversation",
        message: deleteConfirmMessage,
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
          onResetActive();
        }
      } catch (err) {
        deletedConversationIds.delete(id);
        console.error("Failed to delete conversation:", err);
        await alertDialog({
          title: isZh ? "删除失败" : "Delete Failed",
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [activeConversationIdRef, deleteConfirmMessage, deletedConversationIds, isZh, setConversations],
  );

  const handleCompactAiNow = useCallback(async () => {
    const cid = activeConversationIdRef.current;
    if (!cid || isCompactingAi || streamingRef.current) return;
    setIsCompactingAi(true);
    setAiCompactSavedText(null);
    try {
      const res = await api.compactAskConversation(cid, 4);
      conversationTurnsCache.delete(cid);
      if (activeConversationIdRef.current !== cid) return;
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
  }, [activeConversationIdRef, isCompactingAi, isZh, setAiCompactSavedText, setAiContext, streamingRef]);

  const handleResetAiCheckpoint = useCallback(async () => {
    const cid = activeConversationIdRef.current;
    if (!cid || isCompactingAi || streamingRef.current) return;
    try {
      await api.resetAskConversationCompact(cid);
      conversationTurnsCache.delete(cid);
      if (activeConversationIdRef.current !== cid) return;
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
      showInAppToast(
        isZh ? "已清除压缩快照" : "Checkpoint cleared",
        isZh ? "后续对话将重新基于原始上下文计算" : "History context reset",
      );
    } catch (e) {
      showInAppToast(isZh ? "操作失败" : "Failed", e instanceof Error ? e.message : String(e));
    }
  }, [activeConversationIdRef, isCompactingAi, isZh, setAiCompactSavedText, setAiContext, streamingRef]);

  const handleWarmupAsk = useCallback(() => {
    if (!warmedAskRef.current) {
      warmedAskRef.current = true;
      api.warmupAsk().catch(() => {});
    }
  }, []);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId),
    [conversations, activeConversationId],
  );

  const runningConversationIds = useMemo(() => {
    const ids = new Set<string>();
    if (streaming && activeConversationId) {
      ids.add(activeConversationId);
    }
    const cache = getAskCache();
    if (cache?.streaming && cache?.activeRun?.convId) {
      ids.add(cache.activeRun.convId);
    }
    return ids;
  }, [streaming, activeConversationId, getAskCache]);

  const displayConvTitle = useMemo(() => {
    const raw = activeConversation?.title?.trim();
    if (raw && !isJunkSessionTitle(raw) && raw !== defaultAskTitle) return raw;
    if (selectedSessionId) {
      const boundMatches = !activeConversation || activeConversation.config?.session_id === selectedSessionId;
      if (boundMatches) {
        const matchedSession = sessions.find((s) => (s.session_id || s.conversation_id) === selectedSessionId);
        const sessTitle = matchedSession?.title?.trim();
        if (sessTitle && !isJunkSessionTitle(sessTitle) && sessTitle !== defaultAskTitle) return sessTitle;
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
    return raw || defaultAskTitle;
  }, [activeConversation, selectedSessionId, sessions, turns, defaultAskTitle]);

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

  return {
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
  };
}

export function hydrateCachedConversationForLoad(params: {
  id: string;
  preserveScroll: boolean;
  turnsRef: MutableRefObject<Turn[]>;
  activeConversationIdRef: MutableRefObject<string | null>;
  executionModeRef: MutableRefObject<ExecutionMode>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  setActiveConversationId: Dispatch<SetStateAction<string | null>>;
  setExecutionMode: Dispatch<SetStateAction<ExecutionMode>>;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  setSelectedEffort: Dispatch<SetStateAction<string>>;
  setPermissionMode: Dispatch<SetStateAction<PermissionMode>>;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setSourcesOpen: Dispatch<SetStateAction<boolean>>;
  applyCachedCascade: (c: Cascade, mode: ExecutionMode) => void;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
}): void {
  const {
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
  } = params;
  const cachedConv = conversationTurnsCache.get(id);
  if (!cachedConv || !cachedConv.turns || cachedConv.turns.length === 0) return;
  turnsRef.current = cachedConv.turns;
  setTurns(cachedConv.turns);
  activeConversationIdRef.current = id;
  setActiveConversationId(id);
  const cachedMode = cachedConv.config?.executionMode;
  if (cachedMode) {
    setExecutionMode(cachedMode);
    executionModeRef.current = cachedMode;
  }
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

export function reconcileLoadedRunAndFollowUps(params: {
  data: AskConversationDetail;
  loadedTurns: Turn[];
  runInfo: AskConversationDetail["active_run"] | null;
  runStatusOk: boolean;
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
  streamingRef: MutableRefObject<boolean>;
  activeConversationIdRef: MutableRefObject<string | null>;
  lastRestoredIdRef: MutableRefObject<string | null>;
  followUpsRef: MutableRefObject<FollowUp[]>;
  flushingFollowUpsRef: MutableRefObject<boolean>;
  getAskCache: () => CachedAskState | null;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setInput: (next: string | ((prev: string) => string)) => void;
}): void {
  const {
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
  } = params;
  if (runInfo && !runInfo.done && !runInfo.cancelled) {
    void attachRunRef.current?.(
      data.id,
      runInfo.question || "",
      loadedTurns,
      runInfo.images,
      runInfo.started_at,
      runInfo.events,
      runInfo.attachments,
    );
    return;
  }
  clearRunningTurnSnapshot(data.id);
  streamingRef.current = false;
  setStreaming(false);
  const cache = getAskCache();
  if (cache) {
    cache.streaming = false;
    if (runStatusOk) cache.activeRun = null;
  }
  if (!runStatusOk) {
    const retryId = data.id;
    setTimeout(() => {
      if (activeConversationIdRef.current === retryId && !streamingRef.current) {
        window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true } }));
      }
    }, 1500);
  }
  if (!followUpsRef.current.length && !flushingFollowUpsRef.current) {
    void api
      .getAskFollowUps(data.id, true)
      .then((r) => {
        const { text } = nextMessage([], r.items ?? []);
        if (!text) return;
        if (lastRestoredIdRef.current !== data.id) return void api.queueAskFollowUp(data.id, text).catch(() => {});
        setInput((cur) => {
          const next = [text, cur].filter(Boolean).join("\n\n");
          const c = getAskCache();
          if (c) c.input = next;
          return next;
        });
      })
      .catch(() => {});
  }
}
