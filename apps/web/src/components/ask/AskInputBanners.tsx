"use client";

import { memo, useCallback, useMemo, useState, useSyncExternalStore, type RefObject } from "react";
import dynamic from "next/dynamic";
import { Icon, type IconName } from "@/components/aurora/Icon";
import type { ActiveStreamingTurnStore, ActiveWaitingQuestion } from "@/components/ask/ActiveStreamingTurnBubble";
import { isRedundantMediaFollowUpText, type FollowUp } from "@/lib/ask/followups";
import { formatAttachmentSize, type ChatAttachmentKind } from "@/lib/ask/turns";

const ImageViewerModal = dynamic(
  () => import("@/components/viewers/ImageViewerModal").then((m) => m.ImageViewerModal),
  { ssr: false },
);

export interface AttachedImageItem {
  id: string;
  name: string;
  dataUrl: string;
  size: number;
}

export interface AttachedFileItem {
  id: string;
  name: string;
  size: number;
  mime: string;
  kind: ChatAttachmentKind;
  status: "uploading" | "ready" | "error";
  progress?: number;
  error?: string;
}

function attachmentVisual(kind: ChatAttachmentKind): { icon: IconName; fg: string; bg: string } {
  switch (kind) {
    case "audio":
      return { icon: "music", fg: "var(--aurora-success)", bg: "var(--aurora-success-soft)" };
    case "video":
      return { icon: "film", fg: "var(--aurora-info)", bg: "var(--aurora-info-soft)" };
    case "document":
      return { icon: "file_text", fg: "var(--aurora-danger)", bg: "var(--aurora-danger-soft)" };
    case "text":
      return { icon: "code", fg: "var(--aurora-accent)", bg: "var(--aurora-accent-soft)" };
    case "archive":
      return { icon: "box", fg: "var(--aurora-warn)", bg: "var(--aurora-warn-soft)" };
    case "image":
      return { icon: "image", fg: "var(--aurora-accent)", bg: "var(--aurora-accent-soft)" };
    default:
      return { icon: "paperclip", fg: "var(--aurora-accent)", bg: "var(--aurora-accent-soft)" };
  }
}

export interface BackgroundTaskItem {
  id: string;
  description?: string;
}

export interface SuggestedDeviceItem {
  reason: string;
  device: {
    device_id: string;
    name: string;
  };
}

export const SpeechHintPill = memo(function SpeechHintPill({
  speechHint,
  onDismiss,
}: {
  speechHint: string | null;
  onDismiss: () => void;
}) {
  if (!speechHint) return null;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "5px 12px",
        marginBottom: 6,
        borderRadius: 10,
        background: "var(--aurora-accent-soft)",
        border: "1px solid var(--aurora-accent-border, var(--aurora-border-strong))",
        fontSize: 12.5,
        color: "var(--aurora-accent)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Icon name="microphone" size={13} />
        <span>{speechHint}</span>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="关闭语音提示"
        className="inline-flex items-center justify-center rounded-md p-1 opacity-75 hover:opacity-100 transition-opacity cursor-pointer"
        style={{
          background: "none",
          border: "none",
          color: "inherit",
        }}
      >
        <Icon name="close" size={12} />
      </button>
    </div>
  );
});

export interface BackgroundTaskSummary {
  title: string;
  detail?: string;
}

const MAX_BG_TASK_TITLE_LEN = 42;

export function formatBackgroundTaskSummary(task: BackgroundTaskItem, isZh: boolean): BackgroundTaskSummary {
  const raw = (task.description ?? "").trim();
  if (!raw) {
    return { title: task.id || (isZh ? "后台任务" : "Background task") };
  }

  const scheduledMatch = /^(timer|cron)\s*[:：]\s*([\s\S]+)$/i.exec(raw);
  if (scheduledMatch) {
    const kind = scheduledMatch[1]!.toLowerCase();
    const body = scheduledMatch[2]!.trim();
    const promptSplit = /^(.*?)[\s,;]+prompt\s*[:：]\s*([\s\S]+)$/i.exec(body);
    const rawSchedule = (promptSplit ? promptSplit[1]! : body).replace(/[,;\s]+$/, "").trim();
    const schedule = rawSchedule
      .replace(/,\s*(?:condition|exact|daemon|max_?iterations)\s*[:：][\s\S]*$/i, "")
      .trim();
    const detail = promptSplit ? promptSplit[2]!.trim() || undefined : undefined;
    const label =
      kind === "cron"
        ? isZh
          ? "周期任务"
          : "Cron"
        : isZh
          ? "定时任务"
          : "Timer";
    return {
      title: schedule ? `${label} (${schedule})` : label,
      ...(detail ? { detail } : {}),
    };
  }

  const cleaned =
    raw.replace(/^(?:background\s+task|command|cmd|shell|bash|zsh|subagent|agent|task)\s*[:：]\s*/i, "").trim() || raw;
  const singleLine = cleaned.replace(/\s+/g, " ").trim();
  const title =
    singleLine.length > MAX_BG_TASK_TITLE_LEN
      ? `${singleLine.slice(0, MAX_BG_TASK_TITLE_LEN - 1).trimEnd()}…`
      : singleLine;
  const detail = raw !== title ? raw : undefined;
  return {
    title,
    ...(detail ? { detail } : {}),
  };
}

export const BackgroundTasksBanner = memo(function BackgroundTasksBanner({
  streaming,
  backgroundTasks,
  isZh,
}: {
  streaming: boolean;
  backgroundTasks: readonly BackgroundTaskItem[];
  isZh: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const summaries = useMemo(
    () =>
      backgroundTasks.map((task) => ({
        id: task.id,
        ...formatBackgroundTaskSummary(task, isZh),
      })),
    [backgroundTasks, isZh],
  );

  if (!streaming || summaries.length === 0) return null;

  const count = summaries.length;
  const first = summaries[0]!;
  const canExpand = count > 1 || summaries.some((item) => Boolean(item.detail));
  const isExpanded = expanded && canExpand;

  return (
    <div
      data-background-tasks-bar="true"
      style={{
        margin: "0 2px 8px 2px",
        borderRadius: 12,
        border: "1px solid var(--aurora-border)",
        background: "var(--aurora-surface-solid)",
        boxShadow: "var(--aurora-rim-top, none), 0 1px 3px rgba(0, 0, 0, 0.04)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 11px",
          fontSize: 12,
          lineHeight: 1.4,
          color: "var(--aurora-fg2)",
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
          <span
            aria-hidden="true"
            className="animate-pulse"
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: "var(--aurora-accent)",
              flexShrink: 0,
            }}
          />
          <span
            style={{
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <span style={{ fontWeight: 600, color: "var(--aurora-fg1)" }}>
              {isZh
                ? `等待 ${count} 个后台任务`
                : `Waiting on ${count} background ${count === 1 ? "task" : "tasks"}`}
            </span>
            <span style={{ color: "var(--aurora-fg3)", margin: "0 5px" }}>·</span>
            <span style={{ color: "var(--aurora-fg2)" }}>{first.title}</span>
          </span>
          {count > 1 && (
            <span
              style={{
                flexShrink: 0,
                fontSize: 11,
                fontWeight: 600,
                fontVariantNumeric: "tabular-nums",
                color: "var(--aurora-fg3)",
                background: "var(--aurora-chip)",
                borderRadius: 999,
                padding: "1px 6px",
                lineHeight: "16px",
              }}
            >
              +{count - 1}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <span
            className="hidden sm:inline"
            style={{
              fontSize: 11,
              color: "var(--aurora-fg3)",
              whiteSpace: "nowrap",
            }}
          >
            {isZh ? "可直接追问 · 点停止一起结束" : "Follow up anytime · Stop ends all"}
          </span>
          {canExpand && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={isExpanded}
              aria-label={
                isExpanded
                  ? isZh
                    ? "收起后台任务详情"
                    : "Collapse background task details"
                  : isZh
                    ? "展开后台任务详情"
                    : "Expand background task details"
              }
              className="inline-flex items-center justify-center rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
              style={{
                width: 22,
                height: 22,
                border: "none",
                background: "transparent",
              }}
            >
              <Icon
                name="chevron_down"
                size={13}
                style={{
                  transform: isExpanded ? "rotate(180deg)" : "rotate(0deg)",
                  transition: "transform 160ms ease",
                }}
              />
            </button>
          )}
        </div>
      </div>

      {isExpanded && (
        <div
          data-background-tasks-details="true"
          style={{
            borderTop: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-mute)",
            padding: "7px 11px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            maxHeight: 180,
            overflowY: "auto",
          }}
        >
          {summaries.map((item, idx) => (
            <div
              key={item.id || idx}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 7,
                paddingTop: idx > 0 ? 6 : 0,
                borderTop: idx > 0 ? "1px solid var(--aurora-border)" : undefined,
                fontSize: 11.5,
                lineHeight: 1.45,
                minWidth: 0,
              }}
            >
              <span
                style={{
                  fontSize: 11,
                  color: "var(--aurora-fg3)",
                  fontVariantNumeric: "tabular-nums",
                  flexShrink: 0,
                  minWidth: 16,
                }}
              >
                {idx + 1})
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontWeight: 600, color: "var(--aurora-fg1)", wordBreak: "break-word" }}>
                  {item.title}
                </div>
                {item.detail && (
                  <div
                    style={{
                      marginTop: 2,
                      color: "var(--aurora-fg2)",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {item.detail}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

export const QueuedFollowUpsTray = memo(function QueuedFollowUpsTray({
  items,
  isZh,
  onRemove,
}: {
  items: readonly FollowUp[];
  isZh: boolean;
  onRemove: (item: FollowUp) => void;
}) {
  if (items.length === 0) return null;
  const hasQueued = items.some((f) => f.status === "queued");

  return (
    <div
      data-queued-followups-tray="true"
      style={{
        margin: "0 2px 10px 2px",
        borderRadius: 12,
        border: "1px solid var(--aurora-border)",
        background: "var(--aurora-surface-solid)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 11px",
          background: "var(--aurora-chip)",
          borderBottom: "1px solid var(--aurora-border)",
          fontSize: 11.5,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span
            aria-hidden="true"
            className={hasQueued ? undefined : "animate-pulse"}
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: hasQueued ? "var(--aurora-warn)" : "var(--aurora-accent)",
              flexShrink: 0,
            }}
          />
          <span style={{ fontWeight: 600, color: "var(--aurora-fg2)", whiteSpace: "nowrap" }}>
            {hasQueued
              ? (isZh ? `待发追问 · ${items.length} 条` : `Queued follow-ups · ${items.length}`)
              : (isZh ? "追问发送中" : "Sending follow-up")}
          </span>
        </div>
        {hasQueued && (
          <span className="hidden sm:inline" style={{ color: "var(--aurora-fg3)", fontSize: 11, whiteSpace: "nowrap" }}>
            {isZh ? "本轮结束后自动发送" : "Sends automatically after this reply"}
          </span>
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column" }}>
        {items.map((f, idx) => (
          <div
            key={f.id}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "7px 11px",
              borderTop: idx > 0 ? "1px solid var(--aurora-border)" : undefined,
              minWidth: 0,
            }}
          >
            {items.length > 1 ? (
              <span
                style={{
                  fontSize: 11,
                  color: "var(--aurora-fg3)",
                  fontVariantNumeric: "tabular-nums",
                  flexShrink: 0,
                  minWidth: 16,
                }}
              >
                {idx + 1})
              </span>
            ) : (
              <Icon
                name={f.status === "queued" ? "clock" : "refresh"}
                size={12}
                className={f.status === "sending" ? "animate-spin" : undefined}
                style={{ color: f.status === "queued" ? "var(--aurora-warn)" : "var(--aurora-accent)" }}
              />
            )}
            {f.images && f.images.length > 0 && (
              <div className="inline-flex items-center gap-1 shrink-0">
                {f.images.slice(0, 3).map((src, imgIdx) => (
                  <img
                    key={`${f.id}-img-${imgIdx}`}
                    src={src}
                    alt={`Attachment ${imgIdx + 1}`}
                    className="w-7 h-7 rounded-md object-cover border border-[var(--aurora-border)] bg-black/5 shrink-0"
                  />
                ))}
                {f.images.length > 3 && (
                  <span
                    className="inline-flex items-center justify-center px-1.5 h-7 rounded-md text-[11px] font-medium border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] shrink-0"
                    style={{ fontVariantNumeric: "tabular-nums" }}
                  >
                    +{f.images.length - 3}
                  </span>
                )}
              </div>
            )}
            <span
              className="line-clamp-2"
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 13,
                lineHeight: 1.45,
                color: "var(--aurora-fg1)",
                wordBreak: "break-word",
                overflowWrap: "anywhere",
              }}
            >
              {!isRedundantMediaFollowUpText(f.text, f.images, f.attachments)
                ? f.text
                : isZh
                  ? [
                      f.images?.length ? `${f.images.length} 张图片` : "",
                      f.attachments?.length ? `${f.attachments.length} 个文件` : "",
                    ]
                      .filter(Boolean)
                      .join("、") || "附件"
                  : [
                      f.images?.length ? `${f.images.length} image(s)` : "",
                      f.attachments?.length ? `${f.attachments.length} file(s)` : "",
                    ]
                      .filter(Boolean)
                      .join(", ") || "attachment"}
            </span>
            <span
              style={{
                flexShrink: 0,
                fontSize: 11,
                color: f.status === "queued" ? "var(--aurora-warn)" : "var(--aurora-fg3)",
                whiteSpace: "nowrap",
              }}
            >
              {f.status === "queued"
                ? (isZh ? "排队中" : "Queued")
                : (isZh ? "发送中" : "Sending")}
            </span>
            {f.status === "queued" && (
              <button
                type="button"
                onClick={() => onRemove(f)}
                aria-label={isZh ? "撤回追问" : "Remove queued follow-up"}
                className="inline-flex items-center justify-center rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
                style={{
                  width: 24,
                  height: 24,
                  border: "none",
                  background: "transparent",
                }}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
});

export const AttachedImagesPreview = memo(function AttachedImagesPreview({
  attachedImages,
  attachedFiles = [],
  isZh,
  onRemove,
  onRemoveFile,
  onRetryFile,
}: {
  attachedImages: readonly AttachedImageItem[];
  attachedFiles?: readonly AttachedFileItem[];
  isZh: boolean;
  onRemove: (id: string) => void;
  onRemoveFile?: (id: string) => void;
  onRetryFile?: (id: string) => void;
}) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const viewerImages = useMemo(
    () =>
      attachedImages.map((img) => ({
        src: img.dataUrl,
        alt: img.name,
        title: img.name,
      })),
    [attachedImages],
  );
  const activeLightboxIndex =
    lightboxIndex !== null && lightboxIndex >= 0 && lightboxIndex < attachedImages.length
      ? lightboxIndex
      : null;

  if (attachedImages.length === 0 && attachedFiles.length === 0) return null;
  const uploadingCount = attachedFiles.filter((f) => f.status === "uploading").length;
  const summaryParts: string[] = [];
  if (attachedImages.length > 0) {
    summaryParts.push(isZh ? `${attachedImages.length} 张图片` : `${attachedImages.length} image(s)`);
  }
  if (attachedFiles.length > 0) {
    summaryParts.push(isZh ? `${attachedFiles.length} 个文件` : `${attachedFiles.length} file(s)`);
  }
  const summaryText = uploadingCount > 0
    ? isZh
      ? `正在上传 ${uploadingCount} 个文件…`
      : `Uploading ${uploadingCount} file(s)…`
    : isZh
      ? `已附加 ${summaryParts.join("、")}`
      : `${summaryParts.join(", ")} attached`;

  return (
    <div
      style={{
        display: "flex",
        gap: 8,
        flexWrap: "wrap",
        padding: "4px 2px 10px 2px",
        alignItems: "center",
        maxWidth: "100%",
      }}
    >
      {attachedImages.map((img, idx) => (
        <div
          key={img.id}
          className="group/pending-img"
          style={{
            position: "relative",
            borderRadius: 10,
            overflow: "hidden",
            border: "1px solid var(--aurora-border)",
            background: "var(--aurora-chip)",
            boxShadow: "0 2px 8px rgba(0,0,0,0.12)",
          }}
        >
          <button
            type="button"
            onClick={() => setLightboxIndex(idx)}
            aria-label={isZh ? `放大查看图片 ${img.name}` : `Preview image ${img.name}`}
            className="block p-0 border-0 bg-transparent cursor-zoom-in relative"
            style={{ width: 52, height: 52 }}
          >
            <img
              src={img.dataUrl}
              alt={img.name}
              style={{
                width: 52,
                height: 52,
                objectFit: "cover",
                display: "block",
              }}
            />
            <span
              aria-hidden="true"
              className="absolute inset-0 bg-black/25 opacity-0 group-hover/pending-img:opacity-100 transition-opacity flex items-center justify-center text-white pointer-events-none"
            >
              <Icon name="zoom_in" size={14} />
            </span>
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (lightboxIndex !== null && lightboxIndex === idx) {
                setLightboxIndex(null);
              }
              onRemove(img.id);
            }}
            aria-label={isZh ? "移除图片" : "Remove image"}
            style={{
              position: "absolute",
              top: 2,
              right: 2,
              width: 18,
              height: 18,
              borderRadius: 999,
              background: "rgba(0,0,0,0.75)",
              color: "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              border: "none",
              cursor: "pointer",
              zIndex: 2,
            }}
          >
            <Icon name="close" size={10} strokeWidth={2.4} />
          </button>
        </div>
      ))}
      {activeLightboxIndex !== null && (
        <ImageViewerModal
          images={viewerImages}
          initialIndex={activeLightboxIndex}
          isOpen={true}
          onClose={() => setLightboxIndex(null)}
        />
      )}
      {attachedFiles.map((file) => {
        const vis = attachmentVisual(file.kind);
        const isErr = file.status === "error";
        const isUp = file.status === "uploading";
        const pct = typeof file.progress === "number" && Number.isFinite(file.progress) ? Math.max(0, Math.min(100, Math.round(file.progress))) : null;
        const sizeText = formatAttachmentSize(file.size);
        return (
          <div
            key={file.id}
            style={{
              position: "relative",
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              gap: 8,
              maxWidth: "min(260px, 100%)",
              minWidth: 0,
              padding: "6px 8px",
              borderRadius: 10,
              border: `1px solid ${isErr ? "color-mix(in srgb, var(--aurora-danger) 50%, transparent)" : "var(--aurora-border)"}`,
              background: isErr ? "var(--aurora-danger-soft)" : "var(--aurora-surface-solid)",
              boxSizing: "border-box",
            }}
          >
            {isUp && pct !== null && pct > 0 && (
              <div
                aria-hidden="true"
                style={{
                  position: "absolute",
                  left: 0,
                  bottom: 0,
                  height: 2,
                  width: `${pct}%`,
                  background: "var(--aurora-accent)",
                  transition: "width 180ms ease-out",
                  pointerEvents: "none",
                }}
              />
            )}
            <div
              style={{
                width: 30,
                height: 30,
                borderRadius: 8,
                background: isErr ? "var(--aurora-danger-soft)" : vis.bg,
                color: isErr ? "var(--aurora-danger)" : vis.fg,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Icon name={isUp ? "refresh" : vis.icon} size={15} className={isUp ? "animate-spin" : undefined} />
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--aurora-fg1)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  lineHeight: 1.3,
                }}
              >
                {file.name}
              </div>
              <div
                style={{
                  fontSize: 10.5,
                  color: isErr ? "var(--aurora-danger)" : "var(--aurora-fg3)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  lineHeight: 1.3,
                }}
              >
                {isUp
                  ? pct !== null && pct > 0
                    ? isZh
                      ? `上传中 ${pct}%`
                      : `Uploading ${pct}%`
                    : isZh
                      ? "上传中…"
                      : "Uploading…"
                  : isErr
                    ? file.error || (isZh ? "上传失败" : "Upload failed")
                    : sizeText || file.kind.toUpperCase()}
              </div>
            </div>
            {isErr && onRetryFile && (
              <button
                type="button"
                onClick={() => onRetryFile(file.id)}
                aria-label={isZh ? "重试上传" : "Retry upload"}
                style={{
                  padding: "2px 6px",
                  borderRadius: 6,
                  border: "1px solid color-mix(in srgb, var(--aurora-danger) 45%, transparent)",
                  background: "transparent",
                  color: "var(--aurora-danger)",
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: "pointer",
                  flexShrink: 0,
                }}
              >
                {isZh ? "重试" : "Retry"}
              </button>
            )}
            {onRemoveFile && (
              <button
                type="button"
                onClick={() => onRemoveFile(file.id)}
                aria-label={isZh ? "移除附件" : "Remove attachment"}
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: 6,
                  border: "none",
                  background: "transparent",
                  color: "var(--aurora-fg3)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  flexShrink: 0,
                }}
                className="hover:bg-[var(--aurora-chip)] hover:text-[var(--aurora-fg1)]"
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        );
      })}
      <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{summaryText}</span>
    </div>
  );
});

export const WaitingQuestionBanner = memo(function WaitingQuestionBanner({
  activeWaitingQuestion,
  isZh,
  bottomRef,
}: {
  activeWaitingQuestion: { taskId?: string; question?: unknown } | null;
  isZh: boolean;
  bottomRef: RefObject<HTMLDivElement | null>;
}) {
  if (!activeWaitingQuestion) return null;
  const q = activeWaitingQuestion.question as { id?: string; question?: string } | undefined;
  return (
    <div
      onClick={() => {
        const targetId = `question-prompt-${q?.id || activeWaitingQuestion.taskId || "active"}`;
        const el = document.getElementById(targetId);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        } else {
          bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
        }
      }}
      style={{
        margin: "0 0 8px 0",
        padding: "8px 12px",
        borderRadius: 10,
        background: "var(--aurora-warn-soft)",
        border: "1px solid color-mix(in srgb, var(--aurora-warn) 36%, transparent)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        cursor: "pointer",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
        <span className="w-2 h-2 rounded-full bg-[var(--aurora-warn)] animate-pulse shrink-0" aria-hidden="true" />
        <span style={{ color: "var(--aurora-warn)", display: "flex", flexShrink: 0 }}>
          <Icon name="message" size={14} />
        </span>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--aurora-warn)", whiteSpace: "nowrap", flexShrink: 0 }}>
          {isZh ? "Agent 等待确认" : "Agent waiting"}
        </span>
        <span style={{ fontSize: 12, color: "var(--aurora-fg2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {q?.question || (isZh ? "请回复..." : "Please respond...")}
        </span>
      </div>
      <span
        style={{
          fontSize: 11.5,
          fontWeight: 600,
          color: "var(--aurora-accent)",
          background: "var(--aurora-surface-solid)",
          padding: "2px 8px",
          borderRadius: 6,
          border: "1px solid var(--aurora-border-strong)",
          flexShrink: 0,
        }}
      >
        {isZh ? "立即回复 ↓" : "Respond ↓"}
      </span>
    </div>
  );
});

const getServerWaitingQuestion = (): ActiveWaitingQuestion | null => null;

/**
 * Subscribes directly to the isolated ActiveStreamingTurnStore so live `kind: "question"` events
 * show and clear the sticky waiting banner immediately without re-rendering the parent AskPage.
 */
export const ActiveWaitingQuestionBanner = memo(function ActiveWaitingQuestionBanner({
  store,
  staticWaitingQuestion,
  isZh,
  bottomRef,
}: {
  store: ActiveStreamingTurnStore;
  staticWaitingQuestion: ActiveWaitingQuestion | null;
  isZh: boolean;
  bottomRef: RefObject<HTMLDivElement | null>;
}) {
  const subscribe = useCallback(
    (onStoreChange: () => void) => store.subscribe(() => onStoreChange()),
    [store],
  );
  const getSnapshot = useCallback(() => store.getWaitingQuestion(), [store]);
  const liveWaitingQuestion = useSyncExternalStore(subscribe, getSnapshot, getServerWaitingQuestion);
  const activeWaitingQuestion = liveWaitingQuestion ?? staticWaitingQuestion;

  return (
    <WaitingQuestionBanner
      activeWaitingQuestion={activeWaitingQuestion}
      isZh={isZh}
      bottomRef={bottomRef}
    />
  );
});

export const SuggestedDevicePill = memo(function SuggestedDevicePill({
  suggestedDevice,
  configLocked,
  isZh,
  onSwitch,
}: {
  suggestedDevice: SuggestedDeviceItem | null;
  configLocked: boolean;
  isZh: boolean;
  onSwitch: (deviceId: string) => void;
}) {
  if (!suggestedDevice || configLocked) return null;
  return (
    <div
      style={{
        margin: "0 0 8px 0",
        padding: "6px 12px",
        borderRadius: 9,
        background: "var(--aurora-accent-soft)",
        border: "1px solid var(--aurora-accent-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        fontSize: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <Icon name="sparkles" size={13} style={{ color: "var(--aurora-accent)" }} />
        <span style={{ color: "var(--aurora-fg2)" }}>
          {suggestedDevice.reason}，{isZh ? "建议切换目标设备至：" : "recommended target device:"}
        </span>
        <strong style={{ color: "var(--aurora-fg1)" }}>{suggestedDevice.device.name}</strong>
      </div>
      <button
        type="button"
        onClick={() => onSwitch(suggestedDevice.device.device_id)}
        className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors"
        style={{
          padding: "2px 9px",
          borderRadius: 6,
          fontSize: 11.5,
          fontWeight: 600,
          border: "none",
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        {isZh ? "一键切换" : "Switch"}
      </button>
    </div>
  );
});
