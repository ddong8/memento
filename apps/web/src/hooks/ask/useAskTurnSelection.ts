"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { AskConversationSummary } from "@/lib/api-client";
import {
  answeredQuestionEntries,
  deliveredFollowUpEntries,
  deliveredFollowUps,
  formatReplyForCopy,
} from "@/lib/ask/followups";
import type { ExecutionMode, Turn } from "@/lib/ask/turns";

export interface UseAskTurnSelectionParams {
  turns: Turn[];
  totalTurns: number;
  turnsRef: RefObject<Turn[]>;
  conversations: AskConversationSummary[];
  activeConversationIdRef: RefObject<string | null>;
  displayConvTitleRef: RefObject<string>;
  executionMode: ExecutionMode;
  selectedDevice: string;
  isZh: boolean;
  onBeforeBatchShare?: () => void;
}

/**
 * Manages multi-turn selection, single/batch conversation sharing modal state,
 * and Markdown transcript export for the Ask workbench.
 */
export function useAskTurnSelection({
  turns,
  totalTurns,
  turnsRef,
  conversations,
  activeConversationIdRef,
  displayConvTitleRef,
  executionMode,
  selectedDevice,
  isZh,
  onBeforeBatchShare,
}: UseAskTurnSelectionParams) {
  const [shareModalOpen, setShareModalOpen] = useState<boolean>(false);
  const [shareTargetId, setShareTargetId] = useState<string>("");
  const [shareTitle, setShareTitle] = useState<string>("");
  const [shareContent, setShareContent] = useState<string>("");
  const [shareInitialTab, setShareInitialTab] = useState<"link" | "publish">("link");
  const [selectTurnsMode, setSelectTurnsMode] = useState<boolean>(false);
  const [selectedTurnIndices, setSelectedTurnIndices] = useState<number[]>([]);

  const closeShareModal = useCallback(() => setShareModalOpen(false), []);

  const openSingleShare = useCallback(
    (convId: string, title?: string) => {
      setShareTargetId(convId);
      setShareTitle(title || (isZh ? "对话分享" : "Conversation Share"));
      setShareContent("");
      setShareInitialTab("link");
      setShareModalOpen(true);
    },
    [isZh],
  );

  const shareFromHistory = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      onBeforeBatchShare?.();
      setShareTargetId(ids.join(","));
      setShareTitle(isZh ? `批量对话分享 (${ids.length}条)` : `Batch Conversations (${ids.length})`);
      setShareContent("");
      setShareInitialTab("link");
      setShareModalOpen(true);
    },
    [isZh, onBeforeBatchShare],
  );

  const totalTurnsRef = useRef(totalTurns);
  useEffect(() => {
    totalTurnsRef.current = totalTurns;
  }, [totalTurns]);

  const getTurnAbsIndex = useCallback(
    (localIdx: number) => {
      const curTurns = turnsRef.current;
      const t = curTurns[localIdx];
      if (t && typeof t.index === "number") {
        return t.index;
      }
      const latestTotal = totalTurnsRef.current;
      const baseOffset = latestTotal > curTurns.length ? latestTotal - curTurns.length : 0;
      return baseOffset + localIdx;
    },
    [turnsRef],
  );

  const toggleSelectTurn = useCallback((index: number) => {
    setSelectedTurnIndices((prev) =>
      prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index],
    );
  }, []);

  const handleToggleSelectTurns = useCallback(() => {
    setSelectTurnsMode((prev) => !prev);
    setSelectedTurnIndices([]);
  }, []);

  const toggleSelectAllTurns = useCallback(() => {
    setSelectedTurnIndices((prev) =>
      prev.length === turns.length ? [] : turns.map((_, idx) => idx),
    );
  }, [turns]);

  const cancelSelectTurns = useCallback(() => {
    setSelectTurnsMode(false);
    setSelectedTurnIndices([]);
  }, []);

  const handleShareSelectedTurns = useCallback(() => {
    const convId = activeConversationIdRef.current;
    if (!convId || selectedTurnIndices.length === 0) return;
    const sorted = [...selectedTurnIndices].sort((a, b) => a - b);
    const absIndices = sorted.map(getTurnAbsIndex);
    const targetId = `${convId}:${absIndices.join(",")}`;
    const title = `${displayConvTitleRef.current || "Memento"} · 精选 (${sorted.length} 条消息)`;
    setShareTargetId(targetId);
    setShareTitle(title);
    setShareContent("");
    setShareInitialTab("link");
    setShareModalOpen(true);
  }, [activeConversationIdRef, displayConvTitleRef, selectedTurnIndices, getTurnAbsIndex]);

  const handleShareAssistantTurn = useCallback(
    (assistantIndex: number) => {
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
      const title = `${displayConvTitleRef.current || "Memento"} · 提问：${excerpt}${questionTurn?.content?.trim().length > 36 ? "..." : ""}`;
      const formattedShareContent = assistantTurn?.content
        ? formatReplyForCopy(
            assistantTurn.content,
            deliveredFollowUpEntries(assistantTurn, deliveredFollowUps(assistantTurn)),
            answeredQuestionEntries(assistantTurn),
          )
        : "";
      setShareTargetId(`${convId}:${turnIndices.join(",")}`);
      setShareTitle(title);
      setShareContent(formattedShareContent);
      setShareInitialTab(formattedShareContent.length > 50 ? "publish" : "link");
      setShareModalOpen(true);
    },
    [activeConversationIdRef, displayConvTitleRef, getTurnAbsIndex, turnsRef],
  );

  const handleShareActiveConversation = useCallback(() => {
    const cid = activeConversationIdRef.current;
    if (cid) openSingleShare(cid, displayConvTitleRef.current);
  }, [activeConversationIdRef, displayConvTitleRef, openSingleShare]);

  const handleExportMarkdown = useCallback(() => {
    if (!turns || turns.length === 0) return;
    const activeConv = conversations.find((c) => c.id === activeConversationIdRef.current);
    const title = activeConv?.title || (turns[0]?.content ? turns[0].content.trim().slice(0, 30) : "Memento 执行研报");
    void import("@/lib/ask/export-markdown").then(({ downloadConversationMarkdown }) => {
      downloadConversationMarkdown(turns, { title, executionMode, selectedDevice });
    });
  }, [turns, conversations, activeConversationIdRef, executionMode, selectedDevice]);

  return {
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
    handleToggleSelectTurns,
    handleShareSelectedTurns,
    handleShareAssistantTurn,
    handleShareActiveConversation,
    handleExportMarkdown,
  };
}
