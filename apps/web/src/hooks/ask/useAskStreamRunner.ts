import { recordTiming } from "@/lib/workspace-timing";
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { AskStream, type AskRequest, type AskStreamEvent, type BeforeReconnectDecision } from "@memento/core";
import type { ToolCallItem } from "@/components/ExecutionCard";
import type { ActiveStreamingTurnStore } from "@/components/ask/ActiveStreamingTurnBubble";
import { api, authFetch, forgetRunStatus, getApiBase } from "@/lib/api-client";
import { saveLocalConvSnapshot, type CachedAskState } from "@/lib/ask/cache";
import { requeue, type FollowUp } from "@/lib/ask/followups";
import { setLastAskConversationId } from "@/lib/ask/last-conversation";
import {
  formatLiveActivityProgressStep,
  formatLiveActivityTaskEvent,
  formatLiveActivityToolStep,
  type LiveActivityAction,
} from "@/lib/ask/live-activity";
import { applyDoneToTurn, buildAttachTurns } from "@/lib/ask/page-helpers";
import {
  withTaskChunk,
  withTaskEvent,
  withTaskProgress,
  withToolCall,
  withToolResult,
  type RunStreamEvent,
} from "@/lib/ask/run-events";
import { clearRunningTurnSnapshot, matchRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import {
  mergeFinishedTurns,
  normalizeEpochMs,
  normalizeIsoTimestamp,
  type AiContextStats,
  type ChatAttachment,
  type ExecutionMode,
  type RunCursor,
  type Turn,
  type TurnCompactionNotice,
} from "@/lib/ask/turns";
import type { ActiveRunCursor, LiveActivityPatch } from "./useAskRunWatchdog";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseAskStreamRunnerParams {
  locale: string;
  errorFallbackText: string;
  attachSyncStepLabel: string;
  selectedDevice: string;
  executionMode: ExecutionMode;
  selectedModel: string;
  selectedEffort: string;
  cwd: string;
  selectedProjectId: string;
  selectedSessionId: string;
  worktreeMode: boolean;
  codeDevice: string;
  // Refs
  turnsRef: MutableRefObject<Turn[]>;
  streamingTurnStoreRef: MutableRefObject<ActiveStreamingTurnStore>;
  streamingRef: MutableRefObject<boolean>;
  abortRef: MutableRefObject<AbortController | null>;
  kickStreamRef: MutableRefObject<(() => void) | null>;
  lastStreamActivityRef: MutableRefObject<number>;
  activeRunCursorRef: MutableRefObject<ActiveRunCursor | null>;
  activeConversationIdRef: MutableRefObject<string | null>;
  openedConvIdRef: MutableRefObject<string | null>;
  hiddenUrlRef: MutableRefObject<string | null>;
  lastSentQuestionRef: MutableRefObject<string>;
  selectedProjectTitleRef: MutableRefObject<string>;
  isUnmountedRef: MutableRefObject<boolean>;
  userCancelledRef: MutableRefObject<boolean>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  // Callbacks & setters
  getAskCache: () => CachedAskState | null;
  replaceAskUrl: (url: string) => void;
  patchLast: (fn: (turn: Turn) => Turn, immediate?: boolean) => void;
  cancelScheduledTurnFlush: () => void;
  setStaticTurns: Dispatch<SetStateAction<Turn[]>>;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setIsReconnecting: Dispatch<SetStateAction<boolean>>;
  setActiveConversationId: Dispatch<SetStateAction<string | null>>;
  setAiContext: Dispatch<SetStateAction<AiContextStats | null>>;
  setSelectedDevice: Dispatch<SetStateAction<string>>;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setCompactMode: Dispatch<SetStateAction<boolean>>;
  setBackgroundTasks: Dispatch<SetStateAction<Array<{ id: string; description?: string }>>>;
  setSessionCostTick: Dispatch<SetStateAction<number>>;
  normalizeDeviceId: (devStr?: string | null) => string;
  persistCurrentConfig: (patch: Record<string, unknown>) => void;
  updateFollowUps: (fn: (items: FollowUp[]) => FollowUp[]) => void;
  postNativeLiveActivity: (action: LiveActivityAction, patch: LiveActivityPatch) => void;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  loadConversations: (filterDev?: string, opts?: { force?: boolean }) => Promise<void> | void;
  onTerminalEvent?: (evt: RunStreamEvent) => void;
}

/**
 * Unified Web SSE stream runner backed directly by `@memento/core`'s `AskStream`.
 * Handles both new ask runs (`AskStream.ask`) and mid-run reattachments (`AskStream.attach`),
 * delegating SSE framing, idle zombie-socket detection, backoff reconnection, cursor resume,
 * and 400/401/403 non-retryable abort handling to `@memento/core`.
 */
export function useAskStreamRunner(params: UseAskStreamRunnerParams) {
  const {
    locale,
    errorFallbackText,
    attachSyncStepLabel,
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
    lastSentQuestionRef,
    selectedProjectTitleRef,
    isUnmountedRef,
    userCancelledRef,
    pendingScrollToBottomRef,
    getAskCache,
    replaceAskUrl,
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
    onTerminalEvent,
  } = params;

  const activeStreamRef = useRef<AskStream | null>(null);

  const finishStream = useCallback(
    (ctrl: AbortController) => {
      setIsReconnecting(false);
      if (abortRef.current !== ctrl) return; // superseded by a newer stream
      cancelScheduledTurnFlush();

      // If unmounting while a task is still active and user did NOT explicitly cancel,
      // preserve activeRun in askCache so switching back can seamlessly reattach.
      if (isUnmountedRef.current && !userCancelledRef.current) {
        return;
      }

      const finalTurns = [...turnsRef.current];
      if (finalTurns.length > 0) {
        const last = finalTurns[finalTurns.length - 1]!;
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
      setStaticTurns(finalTurns);
      if (!userCancelledRef.current) {
        pendingScrollToBottomRef.current = true;
        scrollConversationToBottom(true);
      }
      streamingRef.current = false;
      setStreaming(false);
      clearRunningTurnSnapshot(activeConversationIdRef.current);
      activeRunCursorRef.current = null;
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("memento_ask_done", {
            detail: { conversation_id: activeConversationIdRef.current },
          }),
        );
      }
      const cache = getAskCache();
      if (cache) {
        cache.streaming = false;
        cache.activeRun = null;
      }
      userCancelledRef.current = false;
      setCompactMode(false);
      setSessionCostTick((n) => n + 1);
      abortRef.current = null;
      activeStreamRef.current = null;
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
    },
    [
      abortRef,
      activeConversationIdRef,
      activeRunCursorRef,
      cancelScheduledTurnFlush,
      codeDevice,
      cwd,
      executionMode,
      getAskCache,
      isUnmountedRef,
      loadConversations,
      pendingScrollToBottomRef,
      scrollConversationToBottom,
      selectedDevice,
      selectedEffort,
      selectedModel,
      selectedProjectId,
      selectedProjectTitleRef,
      selectedSessionId,
      setCompactMode,
      setIsReconnecting,
      setSessionCostTick,
      setStaticTurns,
      setStreaming,
      streamingRef,
      streamingTurnStoreRef,
      turnsRef,
      userCancelledRef,
      worktreeMode,
    ],
  );

  const showSavedConversation = useCallback(
    async (convId: string, ctrl: AbortController) => {
      const data = await api.getAskConversation(convId, 40).catch(() => null);
      if (ctrl.signal.aborted || activeConversationIdRef.current !== convId) return;
      if (data?.turns) {
        const merged = mergeFinishedTurns(turnsRef.current, data.turns);
        turnsRef.current = merged;
        setStaticTurns(merged);
      }
      scrollConversationToBottom(true);
    },
    [activeConversationIdRef, scrollConversationToBottom, setStaticTurns, turnsRef],
  );

  const runWithCoreStream = useCallback(
    async (
      mode: { kind: "ask"; body: AskRequest } | { kind: "attach"; convId: string; after: number },
      cursor: RunCursor,
      ctrl: AbortController,
    ): Promise<void> => {
      const streamStart = performance.now();
      let awaitingResponse = true;
      let laStepCount = 1;
      let laLastStatus = "";
      let laStartedSent = mode.kind === "attach";
      let runExecutionMode: string | undefined = cursor.executionMode;
      let lastHttpErrorStatus: number | null = null;
      let pendingSaved: Promise<void> | null = null;
      const laStartEpoch = Math.floor(Date.now() / 1000);

      const postLiveActivity = (
        action: LiveActivityAction,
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

      const recordCursor = (eventId: number | null) => {
        if (ctrl.signal.aborted) return;
        lastStreamActivityRef.current = Date.now();
        if (eventId === null) return;
        cursor.lastId = eventId;
        const cid = cursor.convId || activeConversationIdRef.current;
        if (cid) {
          const prevCur = activeRunCursorRef.current;
          const cache = getAskCache();
          activeRunCursorRef.current = {
            convId: cid,
            lastId: eventId,
            startedAtSec:
              prevCur?.convId === cid
                ? prevCur.startedAtSec
                : cache?.activeRun?.startedAt
                  ? normalizeEpochMs(cache.activeRun.startedAt) / 1000
                  : Date.now() / 1000,
            question: prevCur?.convId === cid ? prevCur.question : lastSentQuestionRef.current || "",
          };
        }
      };

      const handleEvent = (rawEvt: AskStreamEvent, eventId: number | null) => {
        if (ctrl.signal.aborted) return;
        recordCursor(eventId);
        const evt = rawEvt as unknown as RunStreamEvent;
        if (awaitingResponse && /^(delta|thinking|task_event|tool_call|task_chunk|tool_stream|done)$/.test(evt.type)) {
          awaitingResponse = false;
          recordTiming(mode.kind === "ask" ? "ask.firstResponse" : "ask.resume", streamStart);
        }
        const cache = getAskCache();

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
          if (activeConversationIdRef.current !== evt.id) {
            openedConvIdRef.current = evt.id;
            activeConversationIdRef.current = evt.id;
            setActiveConversationId(evt.id);
            replaceAskUrl(`/ask?id=${evt.id}`);
            setLastAskConversationId(evt.id);
            if (typeof window !== "undefined") {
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
            if (cur.length >= 2 && cur[cur.length - 2]!.role === "user") {
              cur[cur.length - 2] = {
                ...cur[cur.length - 2]!,
                created_at: evt.user_created_at || normalizeIsoTimestamp(cur[cur.length - 2]!.created_at),
              };
              turnsRef.current = cur;
            }
            patchLast((x) => ({
              ...x,
              started_at: evt.user_created_at || normalizeIsoTimestamp(x.started_at),
            }));
          }
          if (cache) {
            cache.streaming = true;
            cache.activeRun = {
              convId: evt.id,
              question: lastSentQuestionRef.current || "",
              startedAt: normalizeEpochMs(cache.activeRun?.startedAt),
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
          const callObj: Partial<ToolCallItem> = evt.call || {};
          const tName = evt.name || callObj.name || "tool";
          const tArgs = (evt.args || callObj.args || {}) as Record<string, unknown>;
          const stepDesc = formatLiveActivityToolStep(tName, tArgs);
          postLiveActivity("update", {
            status: "tool",
            currentStep: stepDesc,
            toolName: tName,
          });
          patchLast((x) => withToolCall(x, evt));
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
          const modeHint = evt.execution_mode ?? runExecutionMode ?? executionMode;
          patchLast((x) => withTaskProgress(x, modeHint ? { ...evt, execution_mode: modeHint } : evt));
        } else if (evt.type === "task_chunk" || evt.type === "tool_stream") {
          const modeHint = evt.execution_mode ?? runExecutionMode ?? executionMode;
          patchLast((x) => withTaskChunk(x, modeHint ? { ...evt, execution_mode: modeHint } : evt));
        } else if (evt.type === "tool_result") {
          const modeHint = evt.execution_mode ?? runExecutionMode ?? executionMode;
          patchLast((x) => withToolResult(x, modeHint ? { ...evt, execution_mode: modeHint } : evt));
          const evtResult = evt.result as { session_id?: string; device_id?: string; device_name?: string; session_reset?: boolean } | undefined;
          const newSid = evtResult?.session_id;
          const resDevRaw = evtResult?.device_id || evtResult?.device_name;
          const patchCfg: Record<string, unknown> = { compact_mode: false };
          if (evtResult?.session_reset) {
            setSelectedSessionId("");
          } else if (newSid && typeof newSid === "string") {
            setSelectedSessionId(newSid);
            patchCfg.session_id = newSid;
            patchCfg._allowFillSession = true;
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
            const nextTasks = event.tasks as Array<{ id: string; description?: string }>;
            setBackgroundTasks((prev) => {
              if (
                prev.length === nextTasks.length &&
                prev.every((item, idx) => item.id === nextTasks[idx]?.id && item.description === nextTasks[idx]?.description)
              ) {
                return prev;
              }
              return nextTasks;
            });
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
          const modeHint = evt.execution_mode ?? runExecutionMode ?? executionMode;
          const taskEvt = { ...evt, ...(modeHint ? { execution_mode: modeHint } : {}), event };
          patchLast((x) => withTaskEvent(x, taskEvt), event.kind === "question");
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
          streamingRef.current = false;
          setStreaming(false);
          setIsReconnecting(false);
          clearRunningTurnSnapshot(cursor.convId || activeConversationIdRef.current);
          activeRunCursorRef.current = null;
          if (cache) {
            cache.streaming = false;
            cache.activeRun = null;
          }
          postLiveActivity("end", { status: "done", currentStep: "任务完成" });
          patchLast((x) => applyDoneToTurn(x, evt), true);
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("memento_ask_done", {
                detail: { conversation_id: cursor.convId || activeConversationIdRef.current },
              }),
            );
          }
          onTerminalEvent?.(evt);
        } else if (evt.type === "cancelled") {
          streamingRef.current = false;
          setStreaming(false);
          setIsReconnecting(false);
          clearRunningTurnSnapshot(cursor.convId || activeConversationIdRef.current);
          activeRunCursorRef.current = null;
          if (cache) {
            cache.streaming = false;
            cache.activeRun = null;
          }
          postLiveActivity("end", { status: "cancelled", currentStep: "已停止" });
          patchLast((x) => ({ ...x, created_at: x.created_at || new Date().toISOString() }), true);
          onTerminalEvent?.(evt);
        } else if (evt.type === "error") {
          const isBusyConflict = lastHttpErrorStatus === 409;
          lastHttpErrorStatus = null;
          streamingRef.current = false;
          setStreaming(false);
          setIsReconnecting(false);
          clearRunningTurnSnapshot(cursor.convId || activeConversationIdRef.current);
          activeRunCursorRef.current = null;
          if (cache) {
            cache.streaming = false;
            cache.activeRun = null;
          }
          if (!isBusyConflict) {
            postLiveActivity("end", {
              status: "error",
              currentStep: `发生错误: ${(evt.message || errorFallbackText || "").slice(0, 36)}`,
            });
          }
          patchLast(
            (x) => ({
              ...x,
              content: evt.message || errorFallbackText,
              error: true,
              created_at: x.created_at || new Date().toISOString(),
            }),
            true,
          );
          onTerminalEvent?.(evt);
        }
      };

      const beforeReconnect = async (
        convId: string,
        _attempt: number,
        signal?: AbortSignal,
      ): Promise<BeforeReconnectDecision> => {
        if (ctrl.signal.aborted) return "stop";
        try {
          forgetRunStatus(convId);
          const status = await api.getAskRunStatus(convId, signal ?? ctrl.signal, { force: true });
          if (ctrl.signal.aborted) return "stop";
          if (status.ok && !status.run) {
            return "gone";
          }
          const run = status.run;
          if (run && (run.done || run.cancelled)) {
            setIsReconnecting(false);
            postNativeLiveActivity("end", {
              conversationId: convId,
              status: run.cancelled ? "cancelled" : run.failed ? "error" : "done",
              currentStep: run.cancelled ? "任务已取消" : run.failed ? "任务失败" : "任务完成",
            });
            await showSavedConversation(convId, ctrl);
            return "stop";
          }
        } catch (err) {
          logWebDiagIfUnexpected("useAskStreamRunner:beforeReconnect", err);
        }
        return "continue";
      };

      let streamRef: AskStream | null = null;
      const donePromise = new Promise<void>((resolve) => {
        const coreOptions = {
          baseUrl: getApiBase(),
          token: null,
          fetch: authFetch,
          signal: ctrl.signal,
          idleTimeoutMs: 16_000,
          openTimeoutMs: 15_000,
          locale,
          onActivity: (eventId: number | null) => recordCursor(eventId),
          onReconnecting: (reconnecting: boolean) => {
            if (!ctrl.signal.aborted) setIsReconnecting(reconnecting);
          },
          onHttpError: (status: number) => {
            lastHttpErrorStatus = status;
          },
          beforeReconnect,
          retryDelayMs: (attempt: number) => {
            const isVisible = typeof document !== "undefined" && document.visibilityState === "visible";
            const maxDelay = isVisible ? 1500 : 10_000;
            return Math.min(600 * Math.min(attempt, 10), maxDelay);
          },
          onRunGone: () => {
            if (ctrl.signal.aborted) return;
            setIsReconnecting(false);
            const cid = cursor.convId || activeConversationIdRef.current;
            if (cid) {
              postNativeLiveActivity("end", {
                conversationId: cid,
                status: "done",
                currentStep: "任务完成",
              });
              pendingSaved = showSavedConversation(cid, ctrl);
            }
          },
          onEvent: handleEvent,
          onDone: () => resolve(),
        };

        streamRef =
          mode.kind === "ask"
            ? AskStream.ask(mode.body, coreOptions)
            : AskStream.attach(mode.convId, mode.after, coreOptions);
      });

      activeStreamRef.current = streamRef;
      const kick = () => {
        streamRef?.reconnect();
      };
      kickStreamRef.current = kick;
      lastStreamActivityRef.current = Date.now();

      try {
        await donePromise;
        if (pendingSaved) await pendingSaved;
      } finally {
        if (kickStreamRef.current === kick) kickStreamRef.current = null;
        if (activeStreamRef.current === streamRef) activeStreamRef.current = null;
      }
    },
    [
      activeConversationIdRef,
      activeRunCursorRef,
      errorFallbackText,
      executionMode,
      getAskCache,
      kickStreamRef,
      lastSentQuestionRef,
      lastStreamActivityRef,
      locale,
      normalizeDeviceId,
      onTerminalEvent,
      openedConvIdRef,
      patchLast,
      persistCurrentConfig,
      postNativeLiveActivity,
      replaceAskUrl,
      selectedDevice,
      setActiveConversationId,
      setAiContext,
      setBackgroundTasks,
      setCompactMode,
      setIsReconnecting,
      setSelectedDevice,
      setSelectedSessionId,
      setStreaming,
      showSavedConversation,
      streamingRef,
      turnsRef,
      updateFollowUps,
    ],
  );

  const startAskStream = useCallback(
    async (body: AskRequest, cursor: RunCursor, ctrl: AbortController) => {
      try {
        await runWithCoreStream({ kind: "ask", body }, cursor, ctrl);
      } finally {
        finishStream(ctrl);
      }
    },
    [finishStream, runWithCoreStream],
  );

  const attachRun = useCallback(
    async (
      convId: string,
      question: string,
      baseTurns: Turn[],
      runImages?: string[],
      runStartedAt?: number | null,
      runEvents?: number | null,
      runAttachments?: ChatAttachment[],
    ) => {
      abortRef.current?.abort();
      userCancelledRef.current = false;
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      lastSentQuestionRef.current = question;

      const cache = getAskCache();
      const resolvedStartedAtMs = runStartedAt
        ? normalizeEpochMs(runStartedAt)
        : cache?.activeRun?.convId === convId && cache.activeRun.startedAt
          ? normalizeEpochMs(cache.activeRun.startedAt)
          : Date.now();

      const cachedSnap = matchRunningTurnSnapshot(convId, {
        question,
        startedAtSec: resolvedStartedAtMs / 1000,
        serverEvents: runEvents,
      });
      const resumeFromId = cachedSnap ? cachedSnap.lastId : 0;

      const turnsToUse = buildAttachTurns({
        baseTurns,
        question,
        cachedSnap,
        runImages,
        runAttachments,
        resolvedStartedAtMs,
      });

      turnsRef.current = turnsToUse;
      const activeAttachTurn =
        turnsToUse.length > 0 && turnsToUse[turnsToUse.length - 1]!.role === "assistant"
          ? turnsToUse[turnsToUse.length - 1]!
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
      activeRunCursorRef.current = {
        convId,
        lastId: resumeFromId,
        startedAtSec: resolvedStartedAtMs / 1000,
        question,
      };
      if (cache) {
        cache.streaming = true;
        cache.activeRun = {
          convId,
          question,
          startedAt: resolvedStartedAtMs,
        };
      }
      postNativeLiveActivity("start", {
        conversationId: convId,
        status: "running",
        currentStep: attachSyncStepLabel,
        startedAtEpoch: Math.floor(resolvedStartedAtMs / 1000),
      });
      try {
        await runWithCoreStream(
          { kind: "attach", convId, after: resumeFromId },
          { lastId: resumeFromId, convId, executionMode },
          ctrl,
        );
      } finally {
        finishStream(ctrl);
      }
    },
    [
      abortRef,
      activeRunCursorRef,
      attachSyncStepLabel,
      executionMode,
      finishStream,
      getAskCache,
      lastSentQuestionRef,
      postNativeLiveActivity,
      runWithCoreStream,
      setStaticTurns,
      setStreaming,
      streamingRef,
      streamingTurnStoreRef,
      turnsRef,
      userCancelledRef,
    ],
  );

  const detachActiveStream = useCallback(() => {
    activeStreamRef.current?.detach();
    activeStreamRef.current = null;
  }, []);

  return {
    startAskStream,
    attachRun,
    finishStream,
    detachActiveStream,
  };
}
