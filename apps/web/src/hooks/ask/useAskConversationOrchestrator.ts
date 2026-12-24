"use client";

import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { AskConversationDetail, AskRunStatus } from "@/lib/api-client";
import type { useAskSelectionState } from "@/hooks/ask/useAskSelectionState";
import type { useAskRuntimeRefs } from "@/hooks/ask/useAskRuntimeRefs";

export type AskSelectionHandles = ReturnType<typeof useAskSelectionState>["handles"];
import {
  conversationTurnsCache,
  getCachedProjects,
  getCachedSessions,
  saveToRecentConvTurnsCache,
  type CachedAskState,
} from "@/lib/ask/cache";
import type { ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";
import { AGENT_TOOL_ID, type Cascade, usableDevice } from "@/lib/ask/cascade";
import { isConcreteDevice } from "@/lib/ask/devices";
import type { FollowUp } from "@/lib/ask/followups";
import { reconcileLoadedRunAndFollowUps } from "@/components/ask/useAskConversationActions";

/**
 * Applies a cached Cascade configuration onto selection state in one atomic batch.
 */
export function applyCascadeSnapshotToSelection(
  c: Cascade,
  mode: ExecutionMode,
  selection: AskSelectionHandles,
  normalizeDeviceId: (devStr?: string | null) => string,
): void {
  const dev = usableDevice(normalizeDeviceId(c.device) || "auto", selection.devicesRef.current);
  selection.setSelectedDevice(dev);
  selection.selectedDeviceRef.current = dev;
  selection.setCwd(c.cwd);
  selection.setShowCwd(Boolean(c.cwd));
  selection.setSelectedProjectId(c.projectId);
  selection.selectedProjectIdRef.current = c.projectId;
  selection.setSelectedProjectTitle(c.projectTitle);
  selection.selectedProjectTitleRef.current = c.projectTitle;
  selection.setSelectedSessionId(c.sessionId);
  const codeDev = isConcreteDevice(dev) && c.codeDevice ? normalizeDeviceId(c.codeDevice) : "";
  selection.setCodeDevice(codeDev);
  selection.codeDeviceRef.current = codeDev;
  const toolId = AGENT_TOOL_ID[mode];
  const devForQuery = isConcreteDevice(dev) ? dev : undefined;
  selection.setProjects(toolId ? getCachedProjects(toolId, codeDev || devForQuery) : []);
  selection.setSessions(toolId && c.projectId ? getCachedSessions(c.projectId, devForQuery) : []);
}

/**
 * Commits freshly fetched AskConversationDetail into AskPage state, reconciles any active run
 * or server-held follow-ups, and triggers cascade restoration.
 */
export async function commitLoadedConversation(params: {
  data: AskConversationDetail;
  runInfo: AskRunStatus["run"];
  runStatusOk: boolean;
  preserveScroll: boolean;
  gen: number;
  selection: AskSelectionHandles;
  rt: ReturnType<typeof useAskRuntimeRefs>;
  followUpsRef: MutableRefObject<FollowUp[]>;
  flushingFollowUpsRef: MutableRefObject<boolean>;
  getAskCache: () => CachedAskState | null;
  replaceAskUrl: (url: string) => void;
  setLastAskConversationId: (id: string) => void;
  upsertConversationSummary: (data: AskConversationDetail) => void;
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setInput: (next: string | ((prev: string) => string)) => void;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  restoreCascade: (data: AskConversationDetail, loadedTurns: Turn[], gen: number) => Promise<void>;
}): Promise<void> {
  const { data, runInfo, runStatusOk, preserveScroll, gen, selection, rt } = params;
  params.upsertConversationSummary(data);
  selection.activeConversationIdRef.current = data.id;
  selection.setActiveConversationId(data.id);
  params.replaceAskUrl(`/ask?id=${data.id}`);
  params.setLastAskConversationId(data.id);

  const loadedTurns = data.turns || [];
  selection.setEmptyConvId(loadedTurns.length === 0 ? data.id : null);
  selection.setHasMoreTurns(Boolean(data.has_more));
  selection.setTotalTurns(data.total_turns ?? loadedTurns.length);
  const cache = params.getAskCache();
  if (cache && (cache.activeConversationId !== data.id || !preserveScroll)) {
    delete cache.scrollTop;
  }
  rt.turnsRef.current = loadedTurns;
  params.setTurns(loadedTurns);
  if (!preserveScroll) {
    rt.pendingScrollToBottomRef.current = true;
    params.scrollConversationToBottom(true, true);
  }
  selection.setHistoryOpen(false);
  selection.setSourcesOpen(false);

  reconcileLoadedRunAndFollowUps({
    data,
    loadedTurns,
    runInfo,
    runStatusOk,
    attachRunRef: rt.attachRunRef,
    streamingRef: rt.streamingRef,
    activeConversationIdRef: selection.activeConversationIdRef,
    lastRestoredIdRef: rt.lastRestoredIdRef,
    followUpsRef: params.followUpsRef,
    flushingFollowUpsRef: params.flushingFollowUpsRef,
    getAskCache: params.getAskCache,
    setStreaming: params.setStreaming,
    setInput: params.setInput,
  });
  saveToRecentConvTurnsCache(data.id, loadedTurns, data);
  if (gen !== selection.cascadeGenRef.current) return;
  await params.restoreCascade(data, loadedTurns, gen);
}

/**
 * Sets optimistic UI turns, updates local turn cache, fires start events,
 * and initializes run cursor & native Live Activity before opening the SSE stream.
 */
export function prepareOptimisticAskSend(params: {
  question: string;
  sendImages: string[];
  sendAttachments: ChatAttachment[];
  turns: Turn[];
  effectiveSessionId: string;
  selection: ReturnType<typeof useAskSelectionState>;
  rt: ReturnType<typeof useAskRuntimeRefs>;
  streamingTurnStoreRef: MutableRefObject<import("@/components/ask/ActiveStreamingTurnBubble").ActiveStreamingTurnStore>;
  getAskCache: () => CachedAskState | null;
  setInput: (next: string | ((prev: string) => string)) => void;
  setIsConfigCollapsed: (v: boolean) => void;
  setStaticTurns: Dispatch<SetStateAction<Turn[]>>;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  postNativeLiveActivity: (
    action: import("@/lib/ask/live-activity").LiveActivityAction,
    patch: {
      conversationId?: string | null;
      status: string;
      currentStep: string;
      executionMode?: string | null;
      startedAtEpoch?: number;
    },
  ) => void;
}): { ctrl: AbortController; cursor: import("@/lib/ask/turns").RunCursor } {
  const { question, sendImages, sendAttachments, turns, effectiveSessionId, selection, rt } = params;
  const cache = params.getAskCache();

  params.setInput("");
  if (cache) cache.input = "";
  if (typeof window !== "undefined" && window.innerWidth < 768) params.setIsConfigCollapsed(true);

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
    model: selection.selectedModel || undefined,
    execution_mode: selection.executionMode,
  };
  const staticList: Turn[] = [...turns.filter((x) => !x.error), userTurn];
  const initialTurns: Turn[] = [...staticList, activeTurn];

  rt.turnsRef.current = initialTurns;
  params.streamingTurnStoreRef.current.set(activeTurn);
  params.setStaticTurns(staticList);

  if (selection.activeConversationId) {
    conversationTurnsCache.set(selection.activeConversationId, {
      turns: initialTurns,
      config: {
        executionMode: selection.executionMode,
        model: selection.selectedModel,
        effort: selection.selectedEffort,
        cwd: selection.cwd,
        selectedDevice: selection.selectedDevice,
        selectedProjectId: selection.selectedProjectId,
        selectedProjectTitle: selection.selectedProjectTitleRef.current,
        selectedSessionId: effectiveSessionId,
        worktreeMode: selection.worktreeMode,
        codeDevice: selection.codeDevice,
      },
    });
  }

  rt.streamingRef.current = true;
  params.setStreaming(true);
  if (typeof window !== "undefined" && selection.activeConversationId) {
    window.dispatchEvent(
      new CustomEvent("memento_ask_start", { detail: { conversation_id: selection.activeConversationId } }),
    );
  }
  params.scrollConversationToBottom(false, true);

  const ctrl = new AbortController();
  rt.abortRef.current = ctrl;
  const cursor: import("@/lib/ask/turns").RunCursor = {
    lastId: 0,
    convId: selection.activeConversationId || null,
    executionMode: selection.executionMode,
  };
  const startedAtMs = Date.now();
  rt.activeRunCursorRef.current = selection.activeConversationId
    ? { convId: selection.activeConversationId, lastId: 0, startedAtSec: startedAtMs / 1000, question }
    : null;
  if (cache) {
    cache.streaming = true;
    cache.activeRun = { convId: selection.activeConversationId || "", question, startedAt: startedAtMs };
  }
  if (selection.activeConversationId) {
    params.postNativeLiveActivity("start", {
      conversationId: selection.activeConversationId,
      status: "running",
      currentStep: "正在启动任务...",
      executionMode: selection.executionMode,
      startedAtEpoch: Math.floor(startedAtMs / 1000),
    });
  }

  return { ctrl, cursor };
}

