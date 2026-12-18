"use client";

import { useCallback, useState, type MutableRefObject } from "react";
import { api } from "@/lib/api-client";
import { conversationTurnsCache } from "@/lib/ask/cache";
import type { AiContextStats } from "@/lib/ask/turns";
import { showInAppToast } from "@/lib/native-notify";

export interface UseAskAiCompactionParams {
  activeConversationIdRef: MutableRefObject<string | null>;
  streamingRef: MutableRefObject<boolean>;
  initialCompactMode?: boolean;
  isZh: boolean;
}

/**
 * Manages AI orchestration context compaction state, manual compaction triggers,
 * and checkpoint reset lifecycle.
 */
export function useAskAiCompaction({
  activeConversationIdRef,
  streamingRef,
  initialCompactMode = false,
  isZh,
}: UseAskAiCompactionParams) {
  const [compactMode, setCompactMode] = useState<boolean>(initialCompactMode);
  const [aiContext, setAiContext] = useState<AiContextStats | null>(null);
  const [aiCompactSavedText, setAiCompactSavedText] = useState<string | null>(null);
  const [isCompactingAi, setIsCompactingAi] = useState(false);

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
          isZh
            ? `已提炼前 ${res.compacted_turns ?? 0} 条对话（${beforeK}k → ${afterK}k）`
            : `${beforeK}k → ${afterK}k tokens`,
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
  }, [activeConversationIdRef, isCompactingAi, isZh, streamingRef]);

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
  }, [activeConversationIdRef, isCompactingAi, isZh, streamingRef]);

  return {
    compactMode,
    setCompactMode,
    aiContext,
    setAiContext,
    aiCompactSavedText,
    setAiCompactSavedText,
    isCompactingAi,
    handleCompactAiNow,
    handleResetAiCheckpoint,
  };
}
