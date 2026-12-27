"use client";

import { memo, useMemo, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { type ChatAttachment, formatTurnTimestamp } from "@/lib/ask/turns";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { BubbleAttachmentsList, BubbleImagesGrid } from "./BubbleMedia";
import { cleanUserMessage, PLAIN_USER_TEXT_UNSAFE_RE } from "./helpers";
import { OriginChip } from "./OriginChip";

export interface UserBubbleProps {
  index: number;
  content: string;
  images?: string[];
  attachments?: ChatAttachment[];
  createdAt?: string;
  /** Asked in the tool's own app, not in Memento (Turn.origin) */
  origin?: string;
}

function areUserPropsEqual(prev: UserBubbleProps, next: UserBubbleProps) {
  if (prev.content !== next.content) return false;
  if (prev.createdAt !== next.createdAt) return false;
  if (prev.index !== next.index) return false;
  if (prev.origin !== next.origin) return false;
  const prevImgs = prev.images || [];
  const nextImgs = next.images || [];
  if (prevImgs.length !== nextImgs.length) return false;
  for (let i = 0; i < prevImgs.length; i++) {
    if (prevImgs[i] !== nextImgs[i]) return false;
  }
  const prevAtts = prev.attachments || [];
  const nextAtts = next.attachments || [];
  if (prevAtts.length !== nextAtts.length) return false;
  for (let i = 0; i < prevAtts.length; i++) {
    if (prevAtts[i].id !== nextAtts[i].id || prevAtts[i].url !== nextAtts[i].url) return false;
  }
  return true;
}

export const UserBubble = memo(function UserBubble({
  content,
  images,
  attachments,
  createdAt,
  origin,
}: UserBubbleProps) {
  const displayContent = useMemo(() => cleanUserMessage(content), [content]);
  const [copied, setCopied] = useState(false);
  const timeInfo = formatTurnTimestamp(createdAt) || (displayContent ? { short: "刚刚", full: "提问时间已记录" } : null);
  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!displayContent) return;
    navigator.clipboard
      .writeText(displayContent)
      .then(() => {
        setCopied(true);
        triggerHapticFeedback(12);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch((err) => {
        logWebDiagIfUnexpected("bubbles:handleCopy", err);
      });
  };

  return (
    <div className="group/user relative flex justify-end">
      <div
        className="select-text aurora-bevel"
        style={{
          // Clean neutral user message surface without loud tint, gradients or clipped corners
          background: "var(--aurora-user-bubble)",
          border: "1px solid var(--aurora-user-bubble-border)",
          boxShadow: "var(--aurora-bubble-bevel)",
          color: "var(--aurora-fg1)",
          padding: "9px 14px",
          borderRadius: 16,
          maxWidth: "min(96%, 720px)",
          fontSize: 14,
          lineHeight: 1.65,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          display: "flex",
          flexDirection: "column",
          gap: 5,
          userSelect: "text",
          WebkitUserSelect: "text",
        }}
      >
        {images && images.length > 0 && (
          <BubbleImagesGrid images={images} marginBottom={displayContent || attachments?.length ? 4 : 0} />
        )}
        {attachments && attachments.length > 0 && (
          <BubbleAttachmentsList attachments={attachments} marginBottom={displayContent ? 4 : 0} />
        )}
        {displayContent && (
          <div
            className="max-w-none flex-1 min-w-0 select-text"
            style={{
              fontSize: 14,
              lineHeight: 1.65,
              whiteSpace: "normal",
              color: "var(--aurora-fg1)",
              userSelect: "text",
              WebkitUserSelect: "text",
            }}
          >
            {displayContent.length <= 400 && !PLAIN_USER_TEXT_UNSAFE_RE.test(displayContent) ? (
              <p className="text-[14px] leading-[1.65] my-0 whitespace-pre-wrap break-words text-[var(--aurora-fg1)]">
                {displayContent}
              </p>
            ) : (
              <MarkdownViewer content={displayContent} />
            )}
          </div>
        )}
        {(timeInfo || displayContent) && (
          <div className="flex items-center justify-end gap-1.5 pt-0.5 select-none">
            {origin && <OriginChip origin={origin} />}
            {timeInfo && (
              <span
                className="inline-flex items-center gap-1 text-[11px] text-[var(--aurora-fg3)] opacity-80"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                <Icon name="clock" size={10.5} />
                <span>{timeInfo.short}</span>
              </span>
            )}
            {content && (
              <button
                type="button"
                onClick={handleCopy}
                className="memento-touch-target inline-flex min-h-[32px] min-w-[32px] items-center justify-center opacity-70 group-hover/user:opacity-100 transition-[opacity,background-color,color,transform] duration-150 text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] rounded-lg hover:bg-[var(--aurora-chip)] active:scale-95 select-none shrink-0 cursor-pointer"
                aria-label="复制提问"
              >
                <Icon name={copied ? "check" : "copy"} size={13} style={{ color: copied ? "var(--aurora-success)" : undefined }} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}, areUserPropsEqual);
