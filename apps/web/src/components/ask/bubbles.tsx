"use client";

import type { Translations } from "@/lib/i18n/zh-CN";
import {
  answeredQuestionEntries,
  type DeliveredFollowUpEntry,
  deliveredFollowUpEntries,
  formatReplyForCopy,
  isRedundantMediaFollowUpText,
  type PendingFollowUpInput,
  splitReplyWithFollowUps,
} from "@/lib/ask/followups";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useI18n } from "@/lib/i18n";
import { Icon, type IconName } from "@/components/aurora/Icon";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import {
  type ChatAttachment,
  type ChatAttachmentKind,
  Source,
  Turn,
  formatAttachmentSize,
  formatTurnDuration,
  formatTurnTimestamp,
  originLabel,
  parseTurnContent,
} from "@/lib/ask/turns";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { api, getApiBase } from "@/lib/api-client";
import { useMediaInspector, useMediaInspectorOpen } from "@/components/viewers/MediaInspectorContext";
import { detectMediaType } from "@/components/viewers/media-utils";
import { applyMediaSessionMetadata } from "@/components/viewers/media-session";
import { SiWechat } from "@/components/icons/BrandIcons";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { askShown } from "@/lib/ask/page-actions";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const ExecutionTabs = dynamic(
  () => import("@/components/ExecutionCard").then((m) => m.ExecutionTabs),
  {
    ssr: false,
    loading: () => (
      <div className="my-2 h-10 rounded-[11px] border border-[var(--aurora-border)] bg-[var(--aurora-thinking-header)]" />
    ),
  },
);

const ImageViewerModal = dynamic(
  () => import("@/components/viewers/ImageViewerModal").then((m) => m.ImageViewerModal),
  { ssr: false },
);

/** Formats thinking elapsed seconds concisely (`11.8s`, `12m 05s`, `1h 02m 05s`). */
export function formatThinkingElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSec = Math.floor(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  return `${mins}m ${secs}s`;
}

/** Isolated live elapsed timer so ticking while thinking never re-renders the Markdown body. */
function ThinkingDurationMeta({ isLive, charCount, startedAt }: { isLive?: boolean; charCount: number; startedAt?: string }) {
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [finalDuration, setFinalDuration] = useState<number | null>(null);
  const startTimeRef = useRef<number | null>(null);
  const onResumeRef = useRef<() => void>(() => {});
  const startedMs = useMemo(() => {
    if (!startedAt) return null;
    const ms = new Date(startedAt).getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }, [startedAt]);

  useRouteShown(() => {
    onResumeRef.current();
  });

  useEffect(() => {
    if (isLive) {
      const now = Date.now();
      if (!startTimeRef.current) {
        startTimeRef.current = startedMs !== null && startedMs <= now ? startedMs : now;
      } else if (startedMs !== null && startedMs <= now && startedMs < startTimeRef.current) {
        startTimeRef.current = startedMs;
      }
      const isPaused = () =>
        (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden")) ||
        !askShown();
      const syncElapsed = () => {
        if (startTimeRef.current) {
          setElapsedSec(Math.max(0, (Date.now() - startTimeRef.current) / 1000));
        }
      };
      let interval: ReturnType<typeof setInterval> | null = null;
      const stopTimer = () => {
        if (interval !== null) {
          clearInterval(interval);
          interval = null;
        }
      };
      const startTimer = () => {
        if (isPaused()) {
          stopTimer();
          return;
        }
        if (interval !== null) return;
        interval = setInterval(() => {
          if (isPaused()) {
            stopTimer();
            return;
          }
          syncElapsed();
        }, 250);
      };
      const handleVisibilityOrRoute = () => {
        if (isPaused()) {
          stopTimer();
        } else {
          syncElapsed();
          startTimer();
        }
      };
      onResumeRef.current = handleVisibilityOrRoute;
      if (!isPaused()) {
        syncElapsed();
        startTimer();
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", handleVisibilityOrRoute);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("memento_wake_stream", handleVisibilityOrRoute);
        window.addEventListener("memento_app_active", handleVisibilityOrRoute);
        window.addEventListener("popstate", handleVisibilityOrRoute);
      }
      return () => {
        onResumeRef.current = () => {};
        stopTimer();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", handleVisibilityOrRoute);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("memento_wake_stream", handleVisibilityOrRoute);
          window.removeEventListener("memento_app_active", handleVisibilityOrRoute);
          window.removeEventListener("popstate", handleVisibilityOrRoute);
        }
      };
    } else if (startTimeRef.current && finalDuration === null) {
      setFinalDuration(Math.max(0.1, (Date.now() - startTimeRef.current) / 1000));
    }
  }, [isLive, finalDuration, startedMs]);

  const countLabel = charCount > 0 ? `${charCount.toLocaleString()} 字` : "";
  const duration = isLive ? elapsedSec : (finalDuration ?? elapsedSec);
  const durLabel = formatThinkingElapsed(duration);
  const speedLabel = !isLive && duration > 0.5 && charCount > 10 ? `约 ${Math.round(charCount / duration)} 字/秒` : "";

  if (isLive) {
    return (
      <span style={{ fontSize: 11.5, color: "var(--aurora-fg4)", opacity: 0.9, fontVariantNumeric: "tabular-nums" }}>
        {/* The title already says 思考中…: just the clock (and length) here, no second "推演中" */}
        {durLabel || countLabel ? `${durLabel}${durLabel && countLabel ? " · " : ""}${countLabel}` : ""}
      </span>
    );
  }
  return (
    <span style={{ fontSize: 11.5, color: "var(--aurora-fg4)", opacity: 0.9, fontVariantNumeric: "tabular-nums", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
      ({durLabel ? `耗时 ${durLabel}` : ""}{countLabel ? ` · 共 ${countLabel}` : ""}{speedLabel ? ` · ${speedLabel}` : ""})
    </span>
  );
}

/** Fast check for simple user prompts that need no full micromark/remark AST pass. */
const PLAIN_USER_TEXT_UNSAFE_RE = /[`*_~$[\]#<>|\\]|https?:\/\/|^\s*[-+•·]\s|^\s*\d+[.)]\s|(?:^|[\s"'(])(?:\/|[a-zA-Z]:[/\\])\S+\.\w{2,5}/m;

export const ThinkingBlock = memo(function ThinkingBlock({
  thinking,
  isLive,
  startedAt,
}: {
  thinking: string;
  isLive?: boolean;
  startedAt?: string;
}) {
  const { t } = useI18n();
  const [userToggled, setUserToggled] = useState<boolean>(false);
  const [manualExpanded, setManualExpanded] = useState<boolean>(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // 用户规则「思考过程始终铺满全屏」：推演中和推演完都展开铺满，只有用户点胶囊才收起。
  // 10-31 一次无关提交（5af514f1）把它改回了"推演完自动收拢"，业务蓝图 R-THINKING-FULL 现由测试守着
  const expanded = userToggled ? manualExpanded : true;

  if (!thinking && !isLive) return null;

  const charCount = thinking.trim().length;
  const hasThought = charCount > 0;

  return (
    <>
      <div
        className="transition-[border-color,background-color] duration-200"
        style={{
          width: "100%",
          marginBottom: 10,
          borderRadius: 12,
          // No colored left rule (user 11-16: the purple bar Antigravity added doesn't look good)
          border: "1px solid var(--aurora-border)",
          background: "var(--aurora-thinking-header)",
          overflow: "hidden",
          maxWidth: "100%",
          minWidth: 0,
        }}
      >
        <button
          type="button"
          onClick={() => {
            setUserToggled(true);
            setManualExpanded(!expanded);
          }}
          className="group/pill hover:bg-[var(--aurora-chip)]/60 transition-colors duration-150"
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "7px 12px",
            background: "transparent",
            border: "none",
            cursor: "pointer",
            fontSize: 12.5,
            color: "var(--aurora-fg3)",
            textAlign: "left",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1, overflow: "hidden" }}>
            <Icon
              name="zap"
              size={13.5}
              className={isLive ? "animate-pulse" : undefined}
              style={{
                color: isLive ? "var(--aurora-accent)" : "var(--aurora-warn)",
                flexShrink: 0,
              }}
            />
            <span style={{ fontWeight: 600, color: isLive ? "var(--aurora-accent)" : "var(--aurora-fg2)", whiteSpace: "nowrap" }}>
              {isLive ? t.ask.thinking : t.ask.thinkingDone}
            </span>
            <ThinkingDurationMeta isLive={isLive} charCount={charCount} startedAt={startedAt} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11.5, color: "var(--aurora-fg4)", flexShrink: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
              <span>{expanded ? t.ask.hideThinking : t.ask.showThinking}</span>
              <Icon name={expanded ? "chevron_up" : "chevron_down"} size={13} />
            </div>
          </div>
        </button>
        {/* Still expanded and full width (R-THINKING-FULL), but nothing streamed yet: no empty box with "..." in it,
            the pulsing header says it's thinking; the body appears with the first words */}
        {expanded && hasThought && (
          <div
            ref={scrollContainerRef}
            className="thinking-scroll-content"
            style={{
              width: "100%",
              borderTop: "1px solid color-mix(in srgb, var(--aurora-border) 85%, transparent)",
              padding: "11px 14px",
              background: "var(--aurora-thinking-bg)",
              fontSize: 14,
              lineHeight: 1.65,
              color: "var(--aurora-fg2)",
              overflowWrap: "anywhere",
              wordBreak: "break-word",
              maxWidth: "100%",
            }}
          >
            <div className="max-w-none w-full" style={{ opacity: 0.95, width: "100%", maxWidth: "100%" }}>
              <MarkdownViewer content={thinking} isStreaming={Boolean(isLive)} />
            </div>
          </div>
        )}
      </div>

    </>
  );
});
export interface UserBubbleProps {
  index: number;
  content: string;
  images?: string[];
  attachments?: ChatAttachment[];
  createdAt?: string;
  /** Asked in the tool's own app, not in Memento (Turn.origin) */
  origin?: string;
}

function userAttachmentStyle(kind: ChatAttachmentKind): { icon: IconName; label: string; fg: string; bg: string } {
  switch (kind) {
    case "audio":
      return { icon: "music", label: "音频", fg: "var(--aurora-success)", bg: "var(--aurora-success-soft)" };
    case "video":
      return { icon: "film", label: "视频", fg: "var(--aurora-info)", bg: "var(--aurora-info-soft)" };
    case "document":
      return { icon: "file_text", label: "文档", fg: "var(--aurora-danger)", bg: "var(--aurora-danger-soft)" };
    case "text":
      return { icon: "code", label: "文本", fg: "var(--aurora-fg2)", bg: "var(--aurora-chip)" };
    case "archive":
      return { icon: "box", label: "压缩包", fg: "var(--aurora-warn)", bg: "var(--aurora-warn-soft)" };
    case "image":
      return { icon: "image", label: "图片", fg: "var(--aurora-fg2)", bg: "var(--aurora-chip)" };
    default:
      return { icon: "paperclip", label: "附件", fg: "var(--aurora-fg2)", bg: "var(--aurora-chip)" };
  }
}

function resolveAttachmentHref(rawUrl: string): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/api/")) {
    const base = getApiBase().replace(/\/+$/, "");
    return base ? `${base}${trimmed}` : trimmed;
  }
  return trimmed;
}

function downloadAttachmentHref(att: ChatAttachment): string {
  const base = resolveAttachmentHref(att.url);
  if (!base) return "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}download=1&name=${encodeURIComponent(att.name || "attachment")}`;
}

/** Said in the tool's own app: it reached this conversation from the session, not from Memento */
function OriginChip({ origin }: { origin: string }) {
  const label = originLabel(origin);
  if (!label) return null;
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] border border-[var(--aurora-border)]/60 text-[10px] sm:text-[10.5px] text-[var(--aurora-fg2)] whitespace-nowrap shrink-0">
      <Icon name="external_link" size={9.5} />
      <span>{label}</span>
    </span>
  );
}

export function cleanUserMessage(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/^\[只在这里改代码\] 代码在「[^\n]+」上[\s\S]*?(?:不要在这台执行机上安装依赖、跑测试或构建。(?:\s*\r?\n-{3,}\s*(?:\r?\n+|$))?|\r?\n-{3,}\s*(?:\r?\n+|$))\s*/g, "")
    .replace(/^【用户上传了图片[\s\S]*?提示:[^\n]*\n*/g, "")
    .replace(/【用户上传了图片[\s\S]*?】/g, "")
    .replace(/^【用户上传了附件[\s\S]*?提示:[^\n]*(?:\n注意:[^\n]*(?:\n```[\s\S]*?```)?)?\n*/g, "")
    .replace(/^【用户附加文件(?:\s*#\d+)?:[\s\S]*?(?:```[\s\S]*?```|说明:[^\n]*)\n*/g, "")
    .replace(/(?:^|\n)[ \t]*(?:(?:user|model)[ \t]*\n)?[ \t]*(?:(?:user|model)[ \t]+)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\n*/g, "\n")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .trim();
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

const BubbleImagesGrid = memo(function BubbleImagesGrid({
  images,
  maxHeight = 280,
  multiMaxWidth = 240,
  marginBottom = 0,
}: {
  images: readonly string[];
  maxHeight?: number;
  multiMaxWidth?: number;
  marginBottom?: number;
}) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  if (!images.length) return null;

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 8,
        marginBottom,
      }}
    >
      {images.map((imgUrl, idx) => (
        <div
          key={`${idx}-${imgUrl.slice(0, 48)}`}
          className="group/img relative overflow-hidden rounded-xl border border-[var(--aurora-border)] shadow-sm cursor-zoom-in transition-[border-color,box-shadow,transform] duration-150 hover:border-[var(--aurora-accent)] hover:shadow-md hover:scale-[1.01]"
          style={{
            maxWidth: images.length === 1 ? "100%" : multiMaxWidth,
            maxHeight,
            background: "rgba(0,0,0,0.08)",
          }}
          onClick={(e) => {
            e.stopPropagation();
            setLightboxIndex(idx);
          }}
        >
          <img
            src={imgUrl}
            alt={`Attachment ${idx + 1}`}
            loading="lazy"
            decoding="async"
            style={{
              display: "block",
              maxWidth: "100%",
              maxHeight,
              objectFit: "contain",
              borderRadius: 12,
            }}
          />
          <div className="absolute inset-0 bg-black/20 opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center text-white pointer-events-none">
            <span className="p-2 rounded-full bg-black/70 shadow-md transform scale-90 group-hover/img:scale-100 transition-transform">
              <Icon name="maximize" size={15} className="text-white" />
            </span>
          </div>
        </div>
      ))}

      {lightboxIndex !== null && (
        <ImageViewerModal
          images={[...images]}
          initialIndex={lightboxIndex}
          isOpen={lightboxIndex !== null}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  );
});

const BubbleAttachmentsList = memo(function BubbleAttachmentsList({
  attachments,
  marginBottom = 0,
}: {
  attachments: readonly ChatAttachment[];
  marginBottom?: number;
}) {
  const inspector = useMediaInspector();
  if (!attachments.length) return null;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        marginBottom,
        maxWidth: "100%",
      }}
    >
      {attachments.map((att, idx) => {
        const vis = userAttachmentStyle(att.kind);
        const sizeStr = formatAttachmentSize(att.size);
        const href = resolveAttachmentHref(att.url);
        const dlHref = downloadAttachmentHref(att);
        const ext = (att.name || "").split(".").pop()?.toUpperCase() || "";
        const mediaType = detectMediaType(att.name || att.url);
        const canInspect = Boolean(
          inspector &&
            (mediaType !== "unknown" ||
              att.kind === "audio" ||
              att.kind === "video" ||
              att.kind === "document" ||
              att.kind === "text"),
        );

        return (
          <div
            key={att.id || `${att.url}_${idx}`}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 6,
              padding: "7px 10px",
              borderRadius: 10,
              background: "var(--aurora-surface-solid)",
              border: "1px solid var(--aurora-border)",
              maxWidth: "100%",
              boxSizing: "border-box",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <div
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  background: vis.bg,
                  color: vis.fg,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <Icon name={vis.icon} size={15} />
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (canInspect && inspector) {
                    inspector.openMediaByUrl(att.url, att.name);
                  } else if (dlHref) {
                    window.open(dlHref, "_blank", "noopener,noreferrer");
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  textAlign: "left",
                  border: "none",
                  background: "transparent",
                  padding: 0,
                  cursor: "pointer",
                }}
                aria-label={canInspect ? `在工作台预览 ${att.name}` : `下载 ${att.name}`}
              >
                <div
                  style={{
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: "var(--aurora-fg1)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    lineHeight: 1.35,
                  }}
                >
                  {att.name}
                </div>
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--aurora-fg3)",
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    lineHeight: 1.3,
                  }}
                >
                  <span>
                    {vis.label}
                    {ext && ext.length <= 6 ? ` · ${ext}` : ""}
                  </span>
                  {sizeStr && <span>· {sizeStr}</span>}
                </div>
              </button>
              {canInspect && inspector && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    inspector.openMediaByUrl(att.url, att.name);
                  }}
                  aria-label="在工作台预览"
                  className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
                  style={{ border: "none", background: "transparent" }}
                >
                  <Icon name="eye" size={14} />
                </button>
              )}
              {(dlHref || href) && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void import("@/lib/media-share").then(({ shareMediaFile }) =>
                      shareMediaFile({
                        url: dlHref || href,
                        filename: att.name,
                        mimeType: att.mime,
                        title: att.name,
                        preferWeChat: true,
                      }),
                    );
                  }}
                  aria-label="发给微信或分享文件"
                  className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-[#07C160] hover:bg-[#07C160]/12 transition-colors cursor-pointer shrink-0"
                  style={{ border: "none", background: "transparent" }}
                >
                  <SiWechat size={14} />
                </button>
              )}
              {dlHref && (
                <a
                  href={dlHref}
                  download={att.name}
                  onClick={(e) => e.stopPropagation()}
                  aria-label="下载原件"
                  className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors shrink-0"
                >
                  <Icon name="download" size={14} />
                </a>
              )}
            </div>
            {att.kind === "audio" && href && (
              <audio
                controls
                preload="metadata"
                src={href}
                onClick={(e) => e.stopPropagation()}
                onPlay={() =>
                  applyMediaSessionMetadata({
                    title: att.name || "语音附件",
                    playbackState: "playing",
                  })
                }
                onPause={() =>
                  applyMediaSessionMetadata({
                    title: att.name || "语音附件",
                    playbackState: "paused",
                  })
                }
                style={{
                  width: "100%",
                  maxWidth: "100%",
                  height: 32,
                  display: "block",
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
});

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
    navigator.clipboard.writeText(displayContent).then(() => {
      setCopied(true);
      triggerHapticFeedback(12);
      setTimeout(() => setCopied(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("bubbles:handleCopy", err); });
  };

  return (
    <div className="group/user relative flex justify-end">
      <div
        className="select-text aurora-bevel"
        style={{
          // Clean neutral user message surface without loud purple tint, gradients or clipped corners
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

const FollowUpBubble = memo(function FollowUpBubble({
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
  const label = role === "answer"
    ? (isZh ? "回复" : "Reply")
    : awaitingReply
    ? (isZh ? "追问 · 等待回应" : "Follow-up · Waiting")
    : (isZh ? "追问" : "Follow-up");

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      triggerHapticFeedback(12);
      setTimeout(() => setCopied(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("bubbles:handleCopy:L651", err); });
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
              <span aria-hidden="true" style={{ opacity: 0.5 }}>·</span>
              <span style={{ opacity: 0.85 }}>
                {timeInfo.short}
              </span>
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

const LegacyFollowUpsCard = memo(function LegacyFollowUpsCard({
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
  const liveAgentStdout = useMemo(() => {
    if (turn.content && turn.content.trim().length > 0) return "";
    if (!turn.toolCalls || turn.toolCalls.length === 0) return "";
    const parts: string[] = [];
    for (const c of turn.toolCalls) {
      const act = c.result?.action || (c.args?.action as string) || (c.name === "run_on_device" ? "shell" : c.name);
      const bin = ((c.args?.binary as string) || c.binary || c.result?.binary || "").toLowerCase();
      const isAgentCall = act === "agent" || bin.length > 0;
      if (isAgentCall && c.result?.stdout?.trim()) {
        parts.push(c.result.stdout);
      }
    }
    return parts.join("\n\n");
  }, [turn.content, turn.toolCalls]);

  const effectiveTurn = useMemo(
    () => (turn.content ? turn : liveAgentStdout ? { ...turn, content: liveAgentStdout } : turn),
    [turn, liveAgentStdout]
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
  const [copied, setCopied] = useState(false);
  const isInspectorOpen = useMediaInspectorOpen();

  const { locale } = useI18n();
  const isZh = locale ? locale.startsWith("zh") : true;
  const replyTime = formatTurnTimestamp(turn.created_at) || (turn.finished_at ? formatTurnTimestamp(turn.finished_at) : null);
  const startTime = formatTurnTimestamp(turn.started_at || prevUserCreatedAt);
  const durationText = formatTurnDuration(turn.duration_ms, turn.started_at || prevUserCreatedAt, turn.created_at || turn.finished_at, isZh);

  const contentCharCount = content ? content.trim().length : 0;
  const durSec = turn.duration_ms
    ? turn.duration_ms / 1000
    : (turn.started_at || prevUserCreatedAt) && turn.created_at
    ? (new Date(turn.created_at).getTime() - new Date(turn.started_at || prevUserCreatedAt!).getTime()) / 1000
    : 0;
  const speedLabel = (!isCurrentlyStreaming && durSec > 0.5 && contentCharCount > 20)
    ? isZh
      ? `约\u00A0${Math.round(contentCharCount / durSec)}\u00A0字/秒`
      : `~${Math.round(contentCharCount / durSec)}\u00A0char/s`
    : "";

  const handleCopyContent = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!content) return;
    const textToCopy = formatReplyForCopy(content, followUpEntries, answeredEntries);
    navigator.clipboard.writeText(textToCopy).then(() => {
      setCopied(true);
      triggerHapticFeedback(12);
      setTimeout(() => setCopied(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("bubbles:handleCopyContent", err); });
  };

  const [savedTodo, setSavedTodo] = useState(false);
  const handleSaveToTodo = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!content || savedTodo) return;
    try {
      triggerHapticFeedback(15);
      const firstMarkdown = replySegments.find((s) => s.kind === "markdown")?.text || formatReplyForCopy(content, followUpEntries, answeredEntries);
      const firstLine = firstMarkdown.trim().split("\n")[0].replace(/^[#*\-\s>]+/, "").slice(0, 60);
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
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", marginBottom: 10 }}>
            <button
              type="button"
              onClick={() => onSourcesClick(turn.sources || [])}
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
              {turn.sources.length}
            </span>
          </button>
        </div>
      )}
      {(thinking || isThinkingActive) && (
        <ThinkingBlock thinking={thinking} isLive={isThinkingActive} startedAt={turn.started_at || prevUserCreatedAt} />
      )}
      {turn.compaction && (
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
            {turn.compaction.scope === "in_loop"
              ? (isZh ? "编排过程中已自动精简历史工具上下文" : "In-loop tool context compacted")
              : (isZh ? "已自动压缩前序对话上下文" : "Conversation context compacted")}
            {turn.compaction.before_tokens > 0 && turn.compaction.after_tokens >= 0
              ? ` · ${(turn.compaction.before_tokens / 1000).toFixed(1)}k → ${(turn.compaction.after_tokens / 1000).toFixed(1)}k`
              : ""}
          </span>
        </div>
      )}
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
            const awaitingReply = isCurrentlyStreaming && segIdx === replySegments.length - 1 && trailingFollowUps.length === 0;
            return (
              <div
                key={`fu-${segIdx}-${seg.text.slice(0, 24)}`}
                style={{
                  marginTop: prevKind === "markdown" ? 18 : prevKind === "followup" ? 8 : 0,
                  paddingTop: prevKind === "markdown" ? 14 : 0,
                  borderTop: prevKind === "markdown"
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
        !hasTools && !thinking && trailingFollowUps.length === 0 && (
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
      {turn.error && (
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
            <span>{content || "回答生成中断或遇到异常"}</span>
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
      )}
      {/* Follow-ups not yet anchored inline in reply text: render calmly without duplicating inline ones */}
      {trailingFollowUps.length > 0 && (
        !isCurrentlyStreaming && trailingFollowUps.length >= 2 ? (
          <LegacyFollowUpsCard items={trailingFollowUps} isZh={isZh} />
        ) : (
          <div
            className="not-prose flex flex-col items-end gap-2 w-full min-w-0"
            style={{
              marginTop: replySegments.length > 0 ? 16 : 0,
              paddingTop: replySegments.length > 0 ? 12 : 0,
              borderTop: replySegments.length > 0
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
        )
      )}
      {isCurrentlyStreaming && (
        <div className="flex items-center justify-between gap-2 mt-3 pt-2 border-t border-[var(--aurora-border)]/30 not-prose select-none text-[11px] text-[var(--aurora-fg3)]">
          {startTime && (
            <span
              className="inline-flex items-center gap-1.5 opacity-80"
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              <Icon name="clock" size={11} style={{ color: "var(--aurora-accent)" }} />
              <span>开始于 {startTime.short}</span>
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
      )}
      {!isCurrentlyStreaming && (content || hasTools || replyTime || durationText) && (
        <div className="ask-assistant-bubble-footer flex items-center justify-between gap-2 mt-3 pt-2 border-t border-[var(--aurora-border)]/35 not-prose select-none text-[11px] min-w-0">
          {/* Single quiet metadata row: time · duration · model · origin */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 flex-1 py-0.5 text-[11px] text-[var(--aurora-fg3)]" style={{ fontVariantNumeric: "tabular-nums" }}>
            {replyTime && (
              <span className="inline-flex items-center gap-1 opacity-85 whitespace-nowrap shrink-0">
                <Icon name="clock" size={10.5} />
                <span className={isInspectorOpen ? "hidden" : "ask-bar-reply-prefix"}>回复于 </span>
                <span>{replyTime.short}</span>
              </span>
            )}
            {durationText && (
              <>
                {replyTime && <span aria-hidden="true" className="opacity-40">·</span>}
                <span className="inline-flex items-center gap-1 text-[var(--aurora-fg3)] whitespace-nowrap shrink-0">
                  <Icon name="zap" size={10} style={{ color: turn.cached ? "var(--aurora-success)" : "var(--aurora-fg4)" }} />
                  <span>{durationText}</span>
                  {speedLabel && <span className="hidden md:inline opacity-75">· {speedLabel}</span>}
                </span>
              </>
            )}
            {(turn.model || (turn.execution_mode && turn.execution_mode !== "ai")) && (() => {
              const rawName = turn.model || turn.execution_mode || "";
              const formattedName =
                rawName.toLowerCase() === "antigravity" ? "Antigravity"
                : rawName.toLowerCase() === "claude" || rawName.toLowerCase() === "claude_code" ? "Claude Code"
                : rawName.toLowerCase() === "codex" ? "Codex"
                : rawName.toLowerCase() === "workbuddy" ? "WorkBuddy"
                : rawName;
              return (
                <>
                  {(replyTime || durationText) && <span aria-hidden="true" className="opacity-40">·</span>}
                  <span className="ask-bar-model-badge inline-flex items-center gap-1 text-[var(--aurora-fg3)] font-medium whitespace-nowrap shrink-0">
                    <span>{formattedName}</span>
                  </span>
                </>
              );
            })()}
            {turn.origin && (
              <>
                {(replyTime || durationText || turn.model || (turn.execution_mode && turn.execution_mode !== "ai")) && (
                  <span aria-hidden="true" className="opacity-40">·</span>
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
      )}
    </article>
  </div>
  );
}, areAssistantPropsEqual);
