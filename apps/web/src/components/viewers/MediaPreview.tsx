"use client";

import { useMemo, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { SiWechat } from "@/components/icons/BrandIcons";
import { getShareToWeChatLabel, shareMediaFile, startDesktopFileDrag } from "@/lib/media-share";
import { useMediaInspector } from "./MediaInspectorContext";
import { ImageViewerModal } from "./ImageViewerModal";
import { ImagePreview, type ImagePreviewProps } from "./ImagePreview";
import { detectMediaType, resolveMediaUrl } from "./media-utils";
import { readyMediaSource, useFreshMediaSource } from "@/lib/media-source";
import { VideoPlayer } from "./VideoPlayer";
import { AudioPlayer } from "./AudioPlayer";

export { ImageViewerModal };
export { ImagePreview, type ImagePreviewProps };
export { VideoPlayer, type VideoPlayerProps } from "./VideoPlayer";
export { AudioPlayer, type AudioPlayerProps } from "./AudioPlayer";

export {
  srtToVtt,
  parseVttCues,
  detectMediaType,
  formatTime,
  safeDecodePath,
  getFilenameFromUrl,
  hasWildcard,
  isLocalFilePath,
  resolveInternalAppLink,
  resolveRelativeLink,
  dirOfPath,
  resolveMediaUrl,
  type MediaType,
  type SubtitleCue,
  type ResolvedMedia,
} from "./media-utils";
export { useDirectSrc } from "./use-direct-src";

/* ========================================================================= */
/*                          4. Media Attachment Card                         */
/* ========================================================================= */

export interface MediaAttachmentCardProps {
  url: string;
  title?: string;
}

export function MediaAttachmentCard({ url, title }: MediaAttachmentCardProps) {
  const type = detectMediaType(url);
  const [expanded, setExpanded] = useState<boolean>(true);

  const resolved = useMemo(() => resolveMediaUrl(url), [url]);
  const inspector = useMediaInspector();

  const displayTitle = (title && title.includes(".") ? title : "") || resolved.filename || title || "media-file";
  const rawDownloadUrl = resolved.downloadUrl || url;
  const finalDownloadUrl = useFreshMediaSource(rawDownloadUrl) ?? "";

  if (type === "video") {
    return (
      <div className="my-3">
        <div className="flex items-center justify-between text-xs text-[var(--aurora-fg3)] mb-1 px-1">
          <div className="flex items-center gap-1.5 font-medium text-[var(--aurora-fg2)]">
            <Icon name="video" size={14} className="text-[var(--aurora-accent)]" />
            <span>视频产物：{displayTitle}</span>
          </div>
          <div className="flex items-center gap-2.5">
            {inspector && (
              <button
                type="button"
                onClick={() => inspector.openMediaByUrl(url, displayTitle)}
                className="text-[var(--aurora-accent)] hover:underline text-[11px] flex items-center gap-1 font-medium"
              >
                <Icon name="sidebar" size={12} />
                <span>独立窗播放</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] text-[11px]"
            >
              {expanded ? "收起预览" : "展开播放"}
            </button>
          </div>
        </div>
        {expanded && <VideoPlayer src={url} title={displayTitle} />}
      </div>
    );
  }

  if (type === "audio") {
    return <AudioPlayer src={url} title={displayTitle} />;
  }

  if (type === "image") {
    return <ImagePreview src={url} alt={displayTitle} />;
  }

  // Fallback downloadable file card (PDF, archive, documents)
  return (
    <div
      draggable={Boolean(resolved.localPath)}
      onDragStart={(e) => {
        if (resolved.localPath && startDesktopFileDrag(resolved.localPath)) {
          e.preventDefault();
        }
      }}
      className="my-2.5 p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 flex items-center justify-between gap-3 max-w-md hover:border-[var(--aurora-accent)]/50 transition-colors"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="p-2 rounded-lg bg-[var(--aurora-accent)]/10 text-[var(--aurora-accent)] shrink-0">
          <Icon name="file_text" size={16} />
        </span>
        <div className="min-w-0">
          <div className="text-xs font-medium text-[var(--aurora-fg1)] truncate">
            {displayTitle}
          </div>
          <div className="text-[10px] text-[var(--aurora-fg3)] uppercase">
            {displayTitle.split(".").pop() || "FILE"} 产物文件
          </div>
        </div>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() =>
            void (async () => {
              const targetUrl = (await readyMediaSource(rawDownloadUrl)) ?? finalDownloadUrl;
              await shareMediaFile({
                url: targetUrl,
                localPath: resolved.localPath,
                filename: displayTitle,
                title: displayTitle,
                preferWeChat: true,
              });
            })()
          }
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#07C160]/12 hover:bg-[#07C160]/20 text-[#07C160] border border-[#07C160]/25 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 active:scale-95 cursor-pointer shrink-0"
          aria-label={resolved.localPath ? "发给微信（复制真实文件，也可直接拖进微信）" : "发给微信 / 分享文件"}
        >
          <SiWechat className="w-3.5 h-3.5" />
          <span>{getShareToWeChatLabel()}</span>
        </button>
        <a
          href={finalDownloadUrl || undefined}
          download={displayTitle}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] text-[var(--aurora-send-fg)] text-xs font-medium transition-[background-color,transform] duration-150 active:scale-95 shrink-0"
        >
          <Icon name="download" size={14} />
          <span>下载</span>
        </a>
      </div>
    </div>
  );
}
