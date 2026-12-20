"use client";

import { useIsClient } from "@/hooks/useClientEnv";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  api,
  forgetRunStatus,
  invalidateApiCache,
  type AskConversationSummary,
  type ConversationHandoffOrigin,
  type ConversationHandoffResponse,
  type DeviceSummary,
} from "@/lib/api-client";
import type { CachedAskState } from "@/lib/ask/cache";
import { nextMessage, type FollowUp } from "@/lib/ask/followups";
import {
  GIT_DIFF_OPEN_EVENT,
  gitReviewTarget,
  handoffModeLabel,
  type OpenGitDiffEventDetail,
} from "@/lib/ask/git-review";
import { clearRunningTurnSnapshot, saveRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { normalizeEpochMs, type ChatAttachment, type ExecutionMode, type Turn } from "@/lib/ask/turns";
import type { AskComposerHandle } from "@/components/ask/AskComposer";
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import type { AttachedFile, AttachedImage } from "@/hooks/ask/useAskAttachments";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { showInAppToast } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseAskWorkbenchControllersParams {
  // Git diff & Handoff state dependencies
  codeDevice: string;
  selectedDevice: string;
  cwd: string;
  activeConversation: AskConversationSummary | undefined;
  devices: DeviceSummary[];
  streaming: boolean;
  streamingRef: MutableRefObject<boolean>;
  activeConversationIdRef: MutableRefObject<string | null>;
  turnsRef: MutableRefObject<Turn[]>;
  selectedSessionIdRef: MutableRefObject<string>;
  followUpsRef: MutableRefObject<FollowUp[]>;
  flushingFollowUpsRef: MutableRefObject<boolean>;
  followUpConvRef: MutableRefObject<string | null>;
  userCancelledRef: MutableRefObject<boolean>;
  attachedImagesRef: MutableRefObject<AttachedImage[]>;
  attachedFilesRef: MutableRefObject<AttachedFile[]>;
  setAttachedImages: Dispatch<SetStateAction<AttachedImage[]>>;
  setAttachedFiles: Dispatch<SetStateAction<AttachedFile[]>>;
  composerRef: RefObject<AskComposerHandle | null>;
  sendWithTextRef: MutableRefObject<
    (
      textToSend: string,
      options?: { forceCompact?: boolean; overrideSessionId?: string; images?: string[]; attachments?: ChatAttachment[] },
    ) => Promise<void>
  >;
  sendFollowUp: (text: string, images: string[], attachments?: ChatAttachment[]) => void;
  updateFollowUps: (fn: (items: FollowUp[]) => FollowUp[]) => void;
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  setInput: (next: string | ((prev: string) => string)) => void;
  setExecutionMode: Dispatch<SetStateAction<ExecutionMode>>;
  setSelectedDevice: Dispatch<SetStateAction<string>>;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  setSelectedEffort: Dispatch<SetStateAction<string>>;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setCompactMode: Dispatch<SetStateAction<boolean>>;
  persistCurrentConfig: (patch: Record<string, unknown>) => void;
  loadConversations: (filterDev?: string, opts?: { force?: boolean }) => Promise<void>;
  loadConversation: (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => Promise<void>;
  getAskCache: () => CachedAskState | null;
  isZh: boolean;
}

export function useAskWorkbenchControllers(params: UseAskWorkbenchControllersParams) {
  const {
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
  } = params;

  const [gitDiffOpen, setGitDiffOpen] = useState(false);
  const [gitDiffInit, setGitDiffInit] = useState<OpenGitDiffEventDetail | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);

  const gitTarget = useMemo(
    () => gitReviewTarget({ codeDevice, selectedDevice, cwd, conversation: activeConversation, devices }),
    [codeDevice, selectedDevice, cwd, activeConversation, devices],
  );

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
    [sendFollowUp, sendWithTextRef, streamingRef],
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
      setSelectedSessionId("");
      persistCurrentConfig({
        provider_switch: true,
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
    [
      composerRef,
      isZh,
      persistCurrentConfig,
      sendWithTextRef,
      setExecutionMode,
      setSelectedDevice,
      setSelectedEffort,
      setSelectedModel,
      setSelectedSessionId,
    ],
  );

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
    [composerRef, isZh, loadConversation, loadConversations, sendWithTextRef],
  );

  const handleSendFromComposer = useCallback(
    (textToSend: string) => {
      const currentImgs = attachedImagesRef.current;
      const currentFiles = attachedFilesRef.current;
      if (currentFiles.some((f) => f.status === "uploading")) {
        showInAppToast(
          isZh ? "附件仍在上传" : "Attachments still uploading",
          isZh ? "请等待上传完成后再发送" : "Please wait for upload to finish",
        );
        return;
      }
      const failedFiles = currentFiles.filter((f) => f.status === "error");
      if (failedFiles.length > 0) {
        showInAppToast(
          isZh ? "存在上传失败的附件" : "Some attachments failed",
          isZh ? "请重试或移除失败的附件后再发送" : "Retry or remove failed files before sending",
        );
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
      else void sendWithTextRef.current(textToSend, { images: imgs, attachments: readyAttachments });
    },
    [
      attachedFilesRef,
      attachedImagesRef,
      isZh,
      sendFollowUp,
      sendWithTextRef,
      setAttachedFiles,
      setAttachedImages,
      streamingRef,
    ],
  );

  // Flush queued follow-ups once a reply genuinely ends on the server
  useEffect(() => {
    if (streaming) return;
    if (!followUpsRef.current.length || flushingFollowUpsRef.current) return;
    const convId = followUpConvRef.current;
    if (!convId) return;
    if (convId !== activeConversationIdRef.current) {
      const local = followUpsRef.current;
      updateFollowUps(() => []);
      for (const f of local) {
        if (f.status === "queued" && !f.held && f.text.trim()) {
          void api.queueAskFollowUp(convId, f.text).catch((err) => { logWebDiagIfUnexpected("useAskWorkbenchControllers:useAskWorkbenchControllers", err); });
        }
      }
      return;
    }
    flushingFollowUpsRef.current = true;
    void (async () => {
      try {
        forgetRunStatus(convId);
        const status = await api.getAskRunStatus(convId).catch(() => null);
        const run = status?.run;
        if (!status?.ok || (run && !run.done && !run.cancelled)) return;
        if (streamingRef.current) return;
        const local = followUpsRef.current;
        updateFollowUps(() => []);
        const held = await api.getAskFollowUps(convId, true).then((r) => r.items ?? [], () => []);
        const { text, images, attachments = [] } = nextMessage(local, held);
        if (!text && !images.length && !attachments.length) return;
        if (userCancelledRef.current || convId !== activeConversationIdRef.current) {
          setInput((cur) => {
            const next = [text, cur].filter(Boolean).join("\n\n");
            const cache = getAskCache();
            if (cache) cache.input = next;
            return next;
          });
          return;
        }
        void sendWithTextRef.current(text, { images, attachments });
      } finally {
        flushingFollowUpsRef.current = false;
      }
    })();
  }, [
    streaming,
    activeConversationIdRef,
    flushingFollowUpsRef,
    followUpConvRef,
    followUpsRef,
    getAskCache,
    sendWithTextRef,
    setInput,
    streamingRef,
    updateFollowUps,
    userCancelledRef,
  ]);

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
    void sendWithTextRef.current(lastUserTurn.content, {
      images: lastUserTurn.images,
      attachments: lastUserTurn.attachments,
    });
  }, [sendWithTextRef, setTurns, streamingRef, turnsRef]);

  const handleSmartCompactAndRetry = useCallback(
    (targetSid?: string) => {
      const sidToUse = targetSid || selectedSessionIdRef.current;
      if (sidToUse) {
        setSelectedSessionId(sidToUse);
      }
      setCompactMode(true);
      const lastUserTurn = [...turnsRef.current].reverse().find((t) => t.role === "user" && t.content);
      if (lastUserTurn?.content) {
        void sendWithTextRef.current(lastUserTurn.content, { forceCompact: true, overrideSessionId: sidToUse });
      }
    },
    [selectedSessionIdRef, sendWithTextRef, setCompactMode, setSelectedSessionId, turnsRef],
  );

  return {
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
  };
}

export interface UseAskLifecycleBridgeParams {
  chatScrollRef: RefObject<HTMLDivElement | null>;
  turnsRef: MutableRefObject<Turn[]>;
  streamingTurnStoreRef: MutableRefObject<ActiveStreamingTurnStore>;
  streamingRef: MutableRefObject<boolean>;
  activeRunCursorRef: MutableRefObject<{ convId: string; lastId: number; startedAtSec: number; question: string } | null>;
  activeConversationIdRef: MutableRefObject<string | null>;
  lastSentQuestionRef: MutableRefObject<string>;
  abortRef: MutableRefObject<AbortController | null>;
  hiddenUrlRef: MutableRefObject<string | null>;
  leftAskAtRef: MutableRefObject<number>;
  isUnmountedRef: MutableRefObject<boolean>;
  getAskCache: () => CachedAskState | null;
  cancelScheduledTurnFlush: () => void;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setIsReconnecting: Dispatch<SetStateAction<boolean>>;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
}

export function useAskLifecycleBridge(params: UseAskLifecycleBridgeParams) {
  const {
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
  } = params;

  const captureRunningTurnSnapshot = useCallback(() => {
    if (!streamingRef.current) return;
    const cur = activeRunCursorRef.current;
    const convId = cur?.convId || activeConversationIdRef.current;
    if (!convId || !cur || cur.lastId <= 0) return;
    const list = turnsRef.current;
    const liveAsst = streamingTurnStoreRef.current.get();
    const last = list.length > 0 ? list[list.length - 1] : null;
    const assistantTurn =
      liveAsst && liveAsst.role === "assistant" ? liveAsst : last?.role === "assistant" ? last : null;
    if (!assistantTurn) return;
    const userTurn: Turn =
      list.length >= 2 && list[list.length - 1]?.role === "assistant" && list[list.length - 2]?.role === "user"
        ? list[list.length - 2]!
        : last?.role === "user"
          ? last
          : {
              role: "user",
              content: cur.question || lastSentQuestionRef.current || "",
              created_at: assistantTurn.started_at,
            };
    saveRunningTurnSnapshot({
      convId,
      startedAtSec: cur.startedAtSec,
      lastId: cur.lastId,
      question: cur.question || userTurn.content || "",
      userTurn,
      assistantTurn,
    });
  }, [
    activeConversationIdRef,
    activeRunCursorRef,
    lastSentQuestionRef,
    streamingRef,
    streamingTurnStoreRef,
    turnsRef,
  ]);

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
    const cache = getAskCache();
    if (cache) {
      cache.streaming = false;
      cache.activeRun = null;
    }
  }, [
    abortRef,
    activeRunCursorRef,
    cancelScheduledTurnFlush,
    captureRunningTurnSnapshot,
    getAskCache,
    setIsReconnecting,
    setStreaming,
    streamingRef,
    streamingTurnStoreRef,
  ]);

  // Snapshot exact scroll position on unmount so switching away preserves position
  useEffect(() => {
    const scroller = chatScrollRef.current;
    return () => {
      const cache = getAskCache();
      if (scroller && cache) {
        cache.scrollTop = scroller.scrollTop;
      }
    };
  }, [chatScrollRef, getAskCache]);

  const cleanupStreamOnUnmount = useCallback(() => {
    isUnmountedRef.current = true;
    const activeConvId = activeConversationIdRef.current;
    if (streamingRef.current && activeConvId) {
      captureRunningTurnSnapshot();
      const cache = getAskCache();
      if (cache) {
        cache.streaming = true;
        cache.activeRun = {
          convId: activeConvId,
          question: lastSentQuestionRef.current || "",
          startedAt: normalizeEpochMs(cache.activeRun?.startedAt),
        };
      }
    }
    abortRef.current?.abort();
  }, [
    abortRef,
    activeConversationIdRef,
    captureRunningTurnSnapshot,
    getAskCache,
    isUnmountedRef,
    lastSentQuestionRef,
    streamingRef,
  ]);

  // Abort local reader on unmount while preserving activeRun in askCache
  useEffect(() => cleanupStreamOnUnmount, [cleanupStreamOnUnmount]);

  // Restore scroll position and wake background sync when returning to /ask from another tab
  useRouteShown(() => {
    const hiddenUrl = hiddenUrlRef.current;
    hiddenUrlRef.current = null;
    const back = new URLSearchParams(window.location.search);
    if (hiddenUrl && !back.has("id") && !back.has("q")) window.history.replaceState(null, "", hiddenUrl);
    const wasAwayMs = leftAskAtRef.current > 0 ? Date.now() - leftAskAtRef.current : 0;
    leftAskAtRef.current = 0;
    window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true, wasAwayMs } }));
    const cache = getAskCache();
    if (streamingRef.current || cache?.streaming) {
      scrollConversationToBottom(true);
    } else {
      const targetScroll = cache?.scrollTop;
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

  // Helper to clear running turn snapshot cleanly when needed
  const clearSnapshot = useCallback((convId?: string | null) => {
    clearRunningTurnSnapshot(convId);
  }, []);

  return { captureRunningTurnSnapshot, detachStream, clearSnapshot };
}

export function useAskMediaSync(
  turns: Turn[],
  streaming: boolean,
  syncTurnsMedia?: (turns: Turn[]) => void,
) {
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
}

export function useAskConfigCollapsed() {
  const isClient = useIsClient();
  const [isConfigCollapsed, setIsConfigCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      const saved = localStorage.getItem("memento_ask_config_collapsed");
      if (saved !== null) return saved === "true";
    } catch (err) { logWebDiagIfUnexpected("useAskWorkbenchControllers:useAskConfigCollapsed", err); }
    return window.innerWidth < 768;
  });

  const toggleConfigCollapsed = useCallback(() => {
    setIsConfigCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("memento_ask_config_collapsed", String(next));
      } catch (err) { logWebDiagIfUnexpected("useAskWorkbenchControllers:useAskConfigCollapsed:L610", err); }
      return next;
    });
  }, []);

  // Use the server layout during hydration, then reveal the saved or narrow-screen layout.
  return { isConfigCollapsed: isClient && isConfigCollapsed, setIsConfigCollapsed, toggleConfigCollapsed };
}

export function useAskMemoryCacheSync(
  state: Omit<CachedAskState, "input" | "scrollTop" | "activeRun" | "cascadeDone">,
  refs: {
    inputCacheRef: MutableRefObject<string>;
    cascadeDoneRef: MutableRefObject<boolean>;
    getAskCache: () => CachedAskState | null;
    setAskCache: (next: CachedAskState) => void;
  },
) {
  const {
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
  } = state;
  const { inputCacheRef, cascadeDoneRef, getAskCache, setAskCache } = refs;
  useEffect(() => {
    const prev = getAskCache();
    setAskCache({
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
      input: inputCacheRef.current,
      scrollTop: prev?.scrollTop ?? 0,
      activeRun: prev?.activeRun,
      cascadeDone: cascadeDoneRef.current,
    });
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
    inputCacheRef,
    cascadeDoneRef,
    getAskCache,
    setAskCache,
  ]);
}
