"use client";

import { memo, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { useMediaInspectorOpen } from "@/components/viewers/MediaInspectorContext";
import { api } from "@/lib/api-client";
import { type DeliveredFollowUpEntry, formatReplyForCopy, type ReplySegment } from "@/lib/ask/followups";
import type { Source, Turn } from "@/lib/ask/turns";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import type { Translations } from "@/lib/i18n/zh-CN";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { formatModelBadgeName } from "./helpers";
import { OriginChip } from "./OriginChip";

export function AssistantSourcesBar({
  sources,
  onSourcesClick,
  t,
}: {
  sources: Source[];
  onSourcesClick: (sources: Source[]) => void;
  t: Translations;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", marginBottom: 10 }}>
      <button
        type="button"
        onClick={() => onSourcesClick(sources)}
        aria-label={t.ask.sources}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "4px 10px",
          borderRadius: 999,
          background: "var(--aurora-chip)",
          border: "1px solid var(--aurora-border)",
          color: "var(--aurora-fg2)",
          fontSize: 12,
          cursor: "pointer",
          transition: "background-color 0.15s ease, border-color 0.15s ease",
        }}
      >
        <Icon name="book" size={13} style={{ color: "var(--aurora-fg2)" }} />
        <span>{t.ask.sources}</span>
        <span
          style={{
            fontSize: 10.5,
            padding: "1px 6px",
            borderRadius: 999,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            color: "var(--aurora-fg2)",
            fontWeight: 600,
          }}
        >
          {sources.length}
        </span>
      </button>
    </div>
  );
}

export function AssistantCompactionNotice({
  compaction,
  isZh,
}: {
  compaction: NonNullable<Turn["compaction"]>;
  isZh: boolean;
}) {
  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        marginBottom: 10,
        padding: "4px 10px",
        borderRadius: 8,
        background: "var(--aurora-chip)",
        border: "1px solid var(--aurora-border)",
        fontSize: 11.5,
        color: "var(--aurora-fg2)",
        maxWidth: "100%",
      }}
    >
      <Icon name="layers" size={12} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {compaction.scope === "in_loop"
          ? isZh
            ? "编排过程中已自动精简历史工具上下文"
            : "In-loop tool context compacted"
          : isZh
            ? "已自动压缩前序对话上下文"
            : "Conversation context compacted"}
        {compaction.before_tokens > 0 && compaction.after_tokens >= 0
          ? ` · ${(compaction.before_tokens / 1000).toFixed(1)}k → ${(compaction.after_tokens / 1000).toFixed(1)}k`
          : ""}
      </span>
    </div>
  );
}

export function AssistantErrorBanner({
  message,
  streaming,
  onRetry,
}: {
  message: string;
  streaming: boolean;
  onRetry?: () => void;
}) {
  return (
    <div
      className="not-prose"
      style={{
        marginTop: 10,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "8px 12px",
        borderRadius: 10,
        background: "var(--aurora-danger-soft)",
        border: "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)",
        fontSize: 13,
        gap: 8,
        flexWrap: "wrap",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--aurora-danger)", fontWeight: 500 }}>
        <Icon name="close" size={13} />
        <span>{message || "回答生成中断或遇到异常"}</span>
      </div>
      {onRetry && !streaming && (
        <button
          type="button"
          onClick={onRetry}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            padding: "3px 10px",
            borderRadius: 6,
            background: "var(--aurora-surface-solid)",
            border: "1px solid var(--aurora-border-strong)",
            color: "var(--aurora-fg1)",
            fontSize: 12,
            cursor: "pointer",
            fontWeight: 500,
            transition: "background-color 0.15s ease, border-color 0.15s ease",
          }}
        >
          <Icon name="refresh" size={12} />
          <span>重试本轮</span>
        </button>
      )}
    </div>
  );
}

export function AssistantStreamingFooter({
  startTimeShort,
  isReconnecting,
}: {
  startTimeShort?: string;
  isReconnecting?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 mt-3 pt-2 border-t border-[var(--aurora-border)]/30 not-prose select-none text-[11px] text-[var(--aurora-fg3)]">
      {startTimeShort && (
        <span className="inline-flex items-center gap-1.5 opacity-80" style={{ fontVariantNumeric: "tabular-nums" }}>
          <Icon name="clock" size={11} style={{ color: "var(--aurora-accent)" }} />
          <span>开始于 {startTimeShort}</span>
        </span>
      )}
      {isReconnecting && (
        <span
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium animate-pulse ml-auto"
          style={{
            background: "var(--aurora-warn-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, transparent)",
            color: "var(--aurora-warn)",
          }}
        >
          <Icon name="refresh" size={11} className="animate-spin" />
          <span>网络切换中，正在恢复流式同步...</span>
        </span>
      )}
    </div>
  );
}

export const AssistantReplyFooter = memo(function AssistantReplyFooter({
  index,
  turn,
  content,
  replySegments,
  followUpEntries,
  answeredEntries,
  replyTimeShort,
  durationText,
  speedLabel,
  onShareTurn,
}: {
  index: number;
  turn: Turn;
  content: string;
  replySegments: readonly ReplySegment[];
  followUpEntries: readonly DeliveredFollowUpEntry[];
  answeredEntries: readonly DeliveredFollowUpEntry[];
  replyTimeShort?: string;
  durationText: string | null;
  speedLabel: string;
  onShareTurn?: (index: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [savedTodo, setSavedTodo] = useState(false);
  const isInspectorOpen = useMediaInspectorOpen();

  const modelOrModeName =
    turn.model || (turn.execution_mode && turn.execution_mode !== "ai" ? turn.execution_mode : "");
  const formattedModelName = modelOrModeName ? formatModelBadgeName(modelOrModeName) : "";

  const handleCopyContent = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!content) return;
    const textToCopy = formatReplyForCopy(content, followUpEntries, answeredEntries);
    navigator.clipboard
      .writeText(textToCopy)
      .then(() => {
        setCopied(true);
        triggerHapticFeedback(12);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch((err) => {
        logWebDiagIfUnexpected("bubbles:handleCopyContent", err);
      });
  };

  const handleSaveToTodo = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!content || savedTodo) return;
    try {
      triggerHapticFeedback(15);
      const firstMarkdown =
        replySegments.find((s) => s.kind === "markdown")?.text ||
        formatReplyForCopy(content, followUpEntries, answeredEntries);
      const firstLine = firstMarkdown
        .trim()
        .split("\n")[0]
        .replace(/^[#*\-\s>]+/, "")
        .slice(0, 60);
      const title = firstLine || "来自 AI 执事的重要纪要";
      await api.addTodo(title, { project: turn.model || "AI 执事" });
      setSavedTodo(true);
      showInAppToast("已存入工作待办", title);
      setTimeout(() => setSavedTodo(false), 3000);
    } catch {
      showInAppToast("保存失败", "请稍后重试");
    }
  };

  return (
    <div className="ask-assistant-bubble-footer flex items-center justify-between gap-2 mt-3 pt-2 border-t border-[var(--aurora-border)]/35 not-prose select-none text-[11px] min-w-0">
      {/* Single quiet metadata row: time · duration · model · origin */}
      <div
        className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 flex-1 py-0.5 text-[11px] text-[var(--aurora-fg3)]"
        style={{ fontVariantNumeric: "tabular-nums" }}
      >
        {replyTimeShort && (
          <span className="inline-flex items-center gap-1 opacity-85 whitespace-nowrap shrink-0">
            <Icon name="clock" size={10.5} />
            <span className={isInspectorOpen ? "hidden" : "ask-bar-reply-prefix"}>回复于 </span>
            <span>{replyTimeShort}</span>
          </span>
        )}
        {durationText && (
          <>
            {replyTimeShort && (
              <span aria-hidden="true" className="opacity-40">
                ·
              </span>
            )}
            <span className="inline-flex items-center gap-1 text-[var(--aurora-fg3)] whitespace-nowrap shrink-0">
              <Icon name="zap" size={10} style={{ color: turn.cached ? "var(--aurora-success)" : "var(--aurora-fg4)" }} />
              <span>{durationText}</span>
              {speedLabel && <span className="hidden md:inline opacity-75">· {speedLabel}</span>}
            </span>
          </>
        )}
        {formattedModelName && (
          <>
            {(replyTimeShort || durationText) && (
              <span aria-hidden="true" className="opacity-40">
                ·
              </span>
            )}
            <span className="ask-bar-model-badge inline-flex items-center gap-1 text-[var(--aurora-fg3)] font-medium whitespace-nowrap shrink-0">
              <span>{formattedModelName}</span>
            </span>
          </>
        )}
        {turn.origin && (
          <>
            {(replyTimeShort || durationText || formattedModelName) && (
              <span aria-hidden="true" className="opacity-40">
                ·
              </span>
            )}
            <OriginChip origin={turn.origin} />
          </>
        )}
      </div>
      <div
        className={`flex items-center gap-0.5 ml-auto shrink-0 transition-opacity duration-150 ${
          copied || savedTodo
            ? "opacity-100"
            : "opacity-75 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/assistant:opacity-100 [@media(hover:hover)]:focus-within:opacity-100"
        }`}
      >
        {onShareTurn && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onShareTurn(index);
            }}
            className="memento-touch-target inline-flex items-center justify-center gap-1 min-h-[30px] min-w-[30px] px-1.5 rounded-lg text-[11px] font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] active:bg-[var(--aurora-chip)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            aria-label="分享这组问答"
          >
            <Icon name="share" size={13} />
          </button>
        )}
        {content && (
          <button
            type="button"
            onClick={handleCopyContent}
            className="memento-touch-target inline-flex items-center justify-center gap-1 min-h-[30px] min-w-[30px] px-1.5 sm:px-2 rounded-lg text-[11px] font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] active:bg-[var(--aurora-chip)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            aria-label={copied ? "已复制" : "复制回答全文"}
          >
            <Icon name={copied ? "check" : "copy"} size={13} style={{ color: copied ? "var(--aurora-success)" : undefined }} />
            <span className={isInspectorOpen ? "hidden" : "ask-bar-btn-text"}>{copied ? "已复制" : "复制"}</span>
          </button>
        )}
        {content && (
          <button
            type="button"
            onClick={handleSaveToTodo}
            disabled={savedTodo}
            className="memento-touch-target inline-flex items-center justify-center gap-1 min-h-[30px] min-w-[30px] px-1.5 rounded-lg text-[11px] font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] active:bg-[var(--aurora-chip)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            aria-label={savedTodo ? "已存为待办" : "存为待办"}
          >
            <Icon name={savedTodo ? "check" : "inbox"} size={13} style={{ color: savedTodo ? "var(--aurora-success)" : undefined }} />
          </button>
        )}
      </div>
    </div>
  );
});
