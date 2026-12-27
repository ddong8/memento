"use client";

import { memo, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { type DeliveredFollowUpEntry, isRedundantMediaFollowUpText } from "@/lib/ask/followups";
import { formatTurnTimestamp } from "@/lib/ask/turns";
import { BubbleAttachmentsList, BubbleImagesGrid } from "./BubbleMedia";

export const LegacyFollowUpsCard = memo(function LegacyFollowUpsCard({
  items,
  isZh,
}: {
  items: readonly DeliveredFollowUpEntry[];
  isZh: boolean;
}) {
  const [expanded, setExpanded] = useState(items.length <= 3);
  const canCollapse = items.length > 3;

  return (
    <div
      className="not-prose mt-3.5 w-full min-w-0"
      data-legacy-followups="true"
      style={{
        borderRadius: 12,
        border: "1px solid var(--aurora-border)",
        background: "var(--aurora-chip)",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => {
          if (canCollapse) setExpanded((v) => !v);
        }}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "7px 12px",
          background: "transparent",
          border: "none",
          cursor: canCollapse ? "pointer" : "default",
          color: "var(--aurora-fg2)",
          fontSize: 12,
          fontWeight: 500,
          textAlign: "left",
        }}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <Icon name="message" size={12} style={{ color: "var(--aurora-fg3)" }} />
          <span>{isZh ? "本轮中途追问" : "Mid-run follow-ups"}</span>
          <span
            style={{
              fontSize: 11,
              color: "var(--aurora-fg3)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            · {isZh ? `${items.length} 条` : items.length}
          </span>
        </span>
        {canCollapse && (
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--aurora-fg3)] shrink-0">
            <span>{expanded ? (isZh ? "收起" : "Hide") : (isZh ? "展开" : "Show")}</span>
            <Icon name={expanded ? "chevron_up" : "chevron_down"} size={12} />
          </span>
        )}
      </button>
      {expanded && (
        <div className="flex flex-col">
          {items.map((item, idx) => {
            const timeInfo = item.at ? formatTurnTimestamp(item.at) : null;
            const hasImages = Boolean(item.images && item.images.length > 0);
            const hasAttachments = Boolean(item.attachments && item.attachments.length > 0);
            const showText = !isRedundantMediaFollowUpText(item.text, item.images, item.attachments);
            return (
              <div
                key={`${idx}-${item.text.slice(0, 24)}`}
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 9,
                  padding: "8px 12px",
                  borderTop: "1px solid var(--aurora-border)",
                  minWidth: 0,
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    lineHeight: "20px",
                    color: "var(--aurora-fg3)",
                    fontVariantNumeric: "tabular-nums",
                    flexShrink: 0,
                    minWidth: 16,
                  }}
                >
                  {idx + 1})
                </span>
                <div
                  className="max-w-none select-text flex flex-col gap-1.5"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 14,
                    lineHeight: 1.65,
                    color: "var(--aurora-fg1)",
                    wordBreak: "break-word",
                    overflowWrap: "anywhere",
                  }}
                >
                  {hasImages && <BubbleImagesGrid images={item.images!} maxHeight={160} multiMaxWidth={180} />}
                  {hasAttachments && <BubbleAttachmentsList attachments={item.attachments!} />}
                  {showText && <MarkdownViewer content={item.text} />}
                </div>
                {timeInfo && (
                  <span
                    style={{
                      fontSize: 11,
                      lineHeight: "20px",
                      color: "var(--aurora-fg3)",
                      fontVariantNumeric: "tabular-nums",
                      flexShrink: 0,
                    }}
                  >
                    {timeInfo.short}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
