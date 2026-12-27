"use client";

import { memo, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import type { Translations } from "@/lib/i18n/zh-CN";
import {
  answeredQuestionEntries,
  deliveredFollowUpEntries,
  isRedundantMediaFollowUpText,
  type PendingFollowUpInput,
  splitReplyWithFollowUps,
} from "@/lib/ask/followups";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import {
  type ChatAttachment,
  Source,
  Turn,
  formatTurnDuration,
  formatTurnTimestamp,
  parseTurnContent,
} from "@/lib/ask/turns";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import {
  computeTurnDurationSec,
  extractLiveAgentStdout,
  formatReplySpeedLabel,
} from "./bubbles/helpers";
import { BubbleAttachmentsList, BubbleImagesGrid } from "./bubbles/BubbleMedia";
import { ThinkingBlock } from "./bubbles/ThinkingBlock";
import { LegacyFollowUpsCard } from "./bubbles/LegacyFollowUpsCard";
import {
  AssistantCompactionNotice,
  AssistantErrorBanner,
  AssistantReplyFooter,
  AssistantSourcesBar,
  AssistantStreamingFooter,
} from "./bubbles/AssistantSections";

export { cleanUserMessage, formatThinkingElapsed } from "./bubbles/helpers";
export { OriginChip } from "./bubbles/OriginChip";
export { ThinkingBlock } from "./bubbles/ThinkingBlock";
export { UserBubble, type UserBubbleProps } from "./bubbles/UserBubble";
export { LegacyFollowUpsCard } from "./bubbles/LegacyFollowUpsCard";

const ExecutionTabs = dynamic(
  () => import("@/components/ExecutionCard").then((m) => m.ExecutionTabs),
  {
    ssr: false,
    loading: () => (
      <div className="my-2 h-10 rounded-[11px] border border-[var(--aurora-border)] bg-[var(--aurora-thinking-header)]" />
    ),
  },
);

export const FollowUpBubble = memo(function FollowUpBubble({
  text,
  at,
  role = "followup",
  awaitingReply = false,
  images,
  attachments,
  isZh,
}: {
  text: string;
  at?: string;
  role?: "followup" | "answer";
  awaitingReply?: boolean;
  images?: readonly string[];
  attachments?: readonly ChatAttachment[];
  isZh: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timeInfo = at ? formatTurnTimestamp(at) : null;
  const hasImages = Boolean(images && images.length > 0);
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const showText = !isRedundantMediaFollowUpText(text, images, attachments);
  const label =
    role === "answer"
      ? isZh
        ? "回复"
        : "Reply"
      : awaitingReply
        ? isZh
          ? "追问 · 等待回应"
          : "Follow-up · Waiting"
        : isZh
          ? "追问"
          : "Follow-up";

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!text) return;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        triggerHapticFeedback(12);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch((err) => {
        logWebDiagIfUnexpected("bubbles:handleCopy:L651", err);
      });
  };

  return (
    <div className="not-prose group/followup flex justify-end w-full min-w-0">
      <div
        className="select-text aurora-bevel"
        data-followup-bubble={role}
        style={{
          background: "var(--aurora-user-bubble)",
          border: "1px solid var(--aurora-user-bubble-border)",
          boxShadow: "var(--aurora-bubble-bevel)",
          color: "var(--aurora-fg1)",
          padding: "9px 14px",
          borderRadius: 14,
          maxWidth: "min(90%, 640px)",
          minWidth: 0,
          fontSize: 14,
          lineHeight: 1.65,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          overflowWrap: "anywhere",
          display: "flex",
          flexDirection: "column",
          gap: 5,
          userSelect: "text",
          WebkitUserSelect: "text",
        }}
      >
        {hasImages && (
          <BubbleImagesGrid
            images={images!}
            maxHeight={220}
            multiMaxWidth={210}
            marginBottom={showText || hasAttachments ? 2 : 0}
          />
        )}
        {hasAttachments && (
          <BubbleAttachmentsList
            attachments={attachments!}
            marginBottom={showText ? 2 : 0}
          />
        )}
        {showText && (
          <div
            className="max-w-none w-full min-w-0 select-text"
            style={{ color: "var(--aurora-fg1)", fontSize: 14, lineHeight: 1.65, whiteSpace: "normal" }}
          >
            <MarkdownViewer content={text} />
          </div>
        )}
        <div
          className="flex items-center justify-end gap-1 select-none"
          style={{
            fontSize: 11,
            lineHeight: 1.2,
            color: "var(--aurora-fg3)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          <span className="inline-flex items-center gap-1 opacity-90">
            {awaitingReply ? (
              <span
                className="animate-pulse"
                aria-hidden="true"
                style={{
                  width: 5,
                  height: 5,
                  borderRadius: "50%",
                  background: "var(--aurora-accent)",
                  display: "inline-block",
                  flexShrink: 0,
                }}
              />
            ) : (
              <Icon name="check" size={10.5} style={{ color: "var(--aurora-fg3)" }} />
            )}
            <span>{label}</span>
          </span>
          {timeInfo && (
            <>
              <span aria-hidden="true" style={{ opacity: 0.5 }}>
                ·
              </span>
              <span style={{ opacity: 0.85 }}>{timeInfo.short}</span>
            </>
          )}
          {showText && (
            <button
              type="button"
              onClick={handleCopy}
              className="memento-touch-target inline-flex min-h-[32px] min-w-[32px] items-center justify-center opacity-60 group-hover/followup:opacity-100 focus:opacity-100 transition-[opacity,background-color,color,transform] duration-150 text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] rounded-lg hover:bg-[var(--aurora-chip)] active:scale-95 select-none shrink-0 cursor-pointer"
              aria-label={isZh ? "复制追问" : "Copy follow-up"}
            >
              <Icon name={copied ? "check" : "copy"} size={12.5} style={{ color: copied ? "var(--aurora-success)" : undefined }} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

export interface AssistantBubbleProps {
  index: number;
  turn: Turn;
  isLast: boolean;
  streaming: boolean;
  isReconnecting?: boolean;
  prevUserCreatedAt?: string;
  /** What the user asked in this round: an agent card doesn't repeat it as its 提示词 */
  prevUserContent?: string;
  onSourcesClick: (sources: Source[]) => void;
  onSmartCompactAndRetry: (sid?: string) => void;
  onRetry?: () => void;
  onShareTurn?: (index: number) => void;
  /** Follow-ups the running agent was given whose steer event hasn't come in yet (the live turn only). */
  pendingFollowUps?: readonly PendingFollowUpInput[];
  t: Translations;
}

function areAssistantPropsEqual(prev: AssistantBubbleProps, next: AssistantBubbleProps) {
  if (prev.isLast !== next.isLast) return false;
  if (prev.streaming !== next.streaming) return false;
  if (prev.isReconnecting !== next.isReconnecting) return false;
  if (prev.index !== next.index) return false;
  if (prev.prevUserCreatedAt !== next.prevUserCreatedAt) return false;
  if (prev.prevUserContent !== next.prevUserContent) return false;
  if (prev.t !== next.t) return false;
  if (prev.pendingFollowUps !== next.pendingFollowUps) return false;
  if (prev.turn !== next.turn) {
    if (prev.turn.content !== next.turn.content) return false;
    if (prev.turn.thinking !== next.turn.thinking) return false;
    if (prev.turn.duration_ms !== next.turn.duration_ms) return false;
    if (prev.turn.toolCalls !== next.turn.toolCalls) return false;
    if (prev.turn.compaction !== next.turn.compaction) return false;
    if (prev.turn.created_at !== next.turn.created_at) return false;
    if (prev.turn.cached !== next.turn.cached) return false;
    if (prev.turn.error !== next.turn.error) return false;
    if (prev.turn.sources !== next.turn.sources) return false;
    if (prev.turn.model !== next.turn.model) return false;
  }
  return true;
}

export const AssistantBubble = memo(function AssistantBubble({
  index,
  turn,
  isLast,
  streaming,
  isReconnecting,
  prevUserCreatedAt,
  prevUserContent,
  onSourcesClick,
  onSmartCompactAndRetry,
  onRetry,
  onShareTurn,
  pendingFollowUps,
  t,
}: AssistantBubbleProps) {
  const followUpEntries = useMemo(() => deliveredFollowUpEntries(turn, pendingFollowUps), [turn, pendingFollowUps]);
  const answeredEntries = useMemo(() => answeredQuestionEntries(turn), [turn]);
  const liveAgentStdout = useMemo(() => extractLiveAgentStdout(turn), [turn]);

  const effectiveTurn = useMemo(
    () => (turn.content ? turn : liveAgentStdout ? { ...turn, content: liveAgentStdout } : turn),
    [turn, liveAgentStdout],
  );
  const { thinking, content } = parseTurnContent(effectiveTurn);
  const { segments: replySegments, trailingFollowUps } = useMemo(
    () => splitReplyWithFollowUps(content, followUpEntries, answeredEntries),
    [content, followUpEntries, answeredEntries],
  );
  const lastMarkdownIdx = useMemo(() => {
    for (let i = replySegments.length - 1; i >= 0; i--) {
      if (replySegments[i]?.kind === "markdown") return i;
    }
    return -1;
  }, [replySegments]);
  const isCurrentlyStreaming = Boolean(streaming && isLast);
  const isThinkingActive = Boolean(isCurrentlyStreaming && !content);
  const hasTools = Boolean(turn.toolCalls && turn.toolCalls.length > 0);

  const { locale } = useI18n();
  const isZh = locale ? locale.startsWith("zh") : true;
  const replyTime = formatTurnTimestamp(turn.created_at) || (turn.finished_at ? formatTurnTimestamp(turn.finished_at) : null);
  const startTime = formatTurnTimestamp(turn.started_at || prevUserCreatedAt);
  const durationText = formatTurnDuration(
    turn.duration_ms,
    turn.started_at || prevUserCreatedAt,
    turn.created_at || turn.finished_at,
    isZh,
  );

  const contentCharCount = content ? content.trim().length : 0;
  const durSec = computeTurnDurationSec(turn, prevUserCreatedAt);
  const speedLabel = formatReplySpeedLabel(contentCharCount, durSec, isCurrentlyStreaming, isZh);

  return (
    <div style={{ width: "100%" }}>
      <article
        className="group/assistant select-text ask-assistant-canvas py-1.5 sm:py-2"
        style={{
          width: "100%",
          maxWidth: "100%",
          minWidth: 0,
          userSelect: "text",
          WebkitUserSelect: "text",
        }}
      >
        {turn.sources && turn.sources.length > 0 && (
          <AssistantSourcesBar sources={turn.sources} onSourcesClick={onSourcesClick} t={t} />
        )}
        {(thinking || isThinkingActive) && (
          <ThinkingBlock thinking={thinking} isLive={isThinkingActive} startedAt={turn.started_at || prevUserCreatedAt} />
        )}
        {turn.compaction && <AssistantCompactionNotice compaction={turn.compaction} isZh={isZh} />}
        {hasTools && (
          <div style={{ marginBottom: 12 }}>
            <ExecutionTabs
              calls={turn.toolCalls!}
              parentContent={content}
              userPrompt={prevUserContent}
              onSmartCompactAndRetry={onSmartCompactAndRetry}
            />
          </div>
        )}
        {replySegments.length > 0 ? (
          <div className="w-full min-w-0">
            {replySegments.map((seg, segIdx) => {
              if (seg.kind === "markdown") {
                return (
                  <div
                    key={`md-${segIdx}`}
                    className="max-w-none w-full min-w-0 select-text prose-ask-mobile"
                    style={{ fontSize: 14, lineHeight: 1.625, userSelect: "text", WebkitUserSelect: "text" }}
                  >
                    <MarkdownViewer content={seg.text} isStreaming={isCurrentlyStreaming && segIdx === lastMarkdownIdx} />
                  </div>
                );
              }
              const prevKind = segIdx > 0 ? replySegments[segIdx - 1]?.kind : null;
              const nextKind = segIdx < replySegments.length - 1 ? replySegments[segIdx + 1]?.kind : null;
              const awaitingReply =
                isCurrentlyStreaming && segIdx === replySegments.length - 1 && trailingFollowUps.length === 0;
              return (
                <div
                  key={`fu-${segIdx}-${seg.text.slice(0, 24)}`}
                  style={{
                    marginTop: prevKind === "markdown" ? 18 : prevKind === "followup" ? 8 : 0,
                    paddingTop: prevKind === "markdown" ? 14 : 0,
                    borderTop:
                      prevKind === "markdown"
                        ? "1px solid color-mix(in srgb, var(--aurora-border) 75%, transparent)"
                        : undefined,
                    marginBottom: nextKind === "markdown" ? 14 : 0,
                  }}
                >
                  <FollowUpBubble
                    text={seg.text}
                    at={seg.at}
                    role={seg.role}
                    images={seg.images}
                    attachments={seg.attachments}
                    awaitingReply={awaitingReply}
                    isZh={isZh}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          !hasTools &&
          !thinking &&
          trailingFollowUps.length === 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--aurora-fg4)", fontSize: 14, lineHeight: 1.625 }}>
              <span
                className={isCurrentlyStreaming ? "animate-pulse" : undefined}
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: "var(--aurora-accent)",
                }}
              />
              {t.ask.thinking}
            </div>
          )
        )}
        {turn.error && <AssistantErrorBanner message={content} streaming={streaming} onRetry={onRetry} />}
        {/* Follow-ups not yet anchored inline in reply text: render calmly without duplicating inline ones */}
        {trailingFollowUps.length > 0 &&
          (!isCurrentlyStreaming && trailingFollowUps.length >= 2 ? (
            <LegacyFollowUpsCard items={trailingFollowUps} isZh={isZh} />
          ) : (
            <div
              className="not-prose flex flex-col items-end gap-2 w-full min-w-0"
              style={{
                marginTop: replySegments.length > 0 ? 16 : 0,
                paddingTop: replySegments.length > 0 ? 12 : 0,
                borderTop:
                  replySegments.length > 0
                    ? "1px solid color-mix(in srgb, var(--aurora-border) 75%, transparent)"
                    : undefined,
              }}
            >
              {trailingFollowUps.map((entry, i) => (
                <FollowUpBubble
                  key={`trail-${i}-${entry.text.slice(0, 24)}`}
                  text={entry.text}
                  at={entry.at}
                  role={entry.role}
                  images={entry.images}
                  attachments={entry.attachments}
                  awaitingReply={isCurrentlyStreaming}
                  isZh={isZh}
                />
              ))}
            </div>
          ))}
        {isCurrentlyStreaming && (
          <AssistantStreamingFooter startTimeShort={startTime?.short} isReconnecting={isReconnecting} />
        )}
        {!isCurrentlyStreaming && (content || hasTools || replyTime || durationText) && (
          <AssistantReplyFooter
            index={index}
            turn={turn}
            content={content}
            replySegments={replySegments}
            followUpEntries={followUpEntries}
            answeredEntries={answeredEntries}
            replyTimeShort={replyTime?.short}
            durationText={durationText}
            speedLabel={speedLabel}
            onShareTurn={onShareTurn}
          />
        )}
      </article>
    </div>
  );
}, areAssistantPropsEqual);
