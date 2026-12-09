"use client";

import { useEffect, useMemo, useState } from "react";
import { FiDownload, FiVideo, FiImage, FiFileText, FiZoomIn, FiSidebar } from "react-icons/fi";
import { useMediaInspector } from "./MediaInspectorContext";
import { ImageViewerModal } from "./ImageViewerModal";
import { detectMediaType, resolveMediaUrl, useDirectSrc, type ResolvedMedia } from "./media-utils";
import { VideoPlayer } from "./VideoPlayer";
import { AudioPlayer } from "./AudioPlayer";

export { ImageViewerModal };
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
  useDirectSrc,
  resolveMediaUrl,
  type MediaType,
  type SubtitleCue,
  type ResolvedMedia,
} from "./media-utils";

export interface ImagePreviewProps {
  src: string;
  alt?: string;
  className?: string;
  /** "inline" for chat Markdown; "stage" for centered gallery framing inside the workbench viewport. */
  variant?: "inline" | "stage";
  /** Allows full-viewport sizing when the workbench is expanded to fullscreen. */
  fullScreen?: boolean;
}

export function ImagePreview({ src, alt, className = "", variant = "inline", fullScreen = false }: ImagePreviewProps) {
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<boolean>(false);
  // Not on this computer's disk (older desktop apps can't fall back themselves): from its device instead
  const [viaRelay, setViaRelay] = useState<boolean>(false);
  const [prevSrc, setPrevSrc] = useState(src);
  if (prevSrc !== src) {
    setPrevSrc(src);
    setLoadError(false);
    setViaRelay(false);
  }
  const resolved = useMemo(() => resolveMediaUrl(src), [src]);

  const { filename: resolvedFilename } = resolved;
  const { src: directSrc, fail: directFailed } = useDirectSrc(resolved);
  const playUrl = viaRelay && resolved.relayUrl ? resolved.relayUrl : directSrc;
  const displayTitle = alt || resolvedFilename || "image-preview";
  const isStage = variant === "stage";

  if (loadError) {
    const errorCard = (
      <div className={`${isStage ? "" : "my-2"} inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 text-xs text-[var(--aurora-fg2)] ${className}`}>
        <span className="text-amber-400 shrink-0"><FiImage className="w-3.5 h-3.5" /></span>
        <span className="font-mono text-xs truncate max-w-[240px] text-[var(--aurora-fg1)]" title={displayTitle}>
          {displayTitle}
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 font-medium shrink-0">
          文件不存在或离线
        </span>
      </div>
    );
    return isStage ? (
      <div className="w-full py-10 px-4 flex items-center justify-center">{errorCard}</div>
    ) : (
      errorCard
    );
  }

  const imageBox = (
    <div
      onClick={() => setIsOpen(true)}
      className={
        isStage
          ? `relative group inline-flex items-center justify-center max-w-full overflow-hidden rounded-lg cursor-zoom-in ${className}`
          : `relative group my-3 inline-block overflow-hidden rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 shadow-xs cursor-zoom-in transition-all hover:border-[var(--aurora-accent)] hover:shadow-md ${className}`
      }
      title="点击放大查看图片"
    >
      <img
        src={playUrl ?? undefined}
        alt={displayTitle}
        loading="lazy"
        decoding="async"
        onError={() => {
          if (playUrl?.startsWith("/p2p/")) directFailed();
          else if (!viaRelay && resolved.relayUrl && playUrl !== resolved.relayUrl) setViaRelay(true);
          else setLoadError(true);
        }}
        className={
          isStage
            ? `block mx-auto max-w-full ${fullScreen ? "max-h-[calc(100dvh-56px)]" : "max-h-[65vh]"} w-auto h-auto object-contain transition-transform duration-300 group-hover:scale-[1.01]`
            : "max-h-96 w-auto object-contain rounded-xl transition-transform duration-300 group-hover:scale-[1.01]"
        }
      />
      <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white pointer-events-none">
        <span className="p-2.5 rounded-full bg-black/70 backdrop-blur-md shadow-lg transform scale-90 group-hover:scale-100 transition-transform">
          <FiZoomIn className="w-4 h-4" />
        </span>
      </div>
    </div>
  );

  return (
    <>
      {isStage ? (
        <div
          data-workbench-image-stage="true"
          className={`w-full ${fullScreen ? "h-full p-2 sm:p-4" : "p-2"} flex items-center justify-center`}
        >
          {imageBox}
        </div>
      ) : (
        imageBox
      )}

      <ImageViewerModal
        images={[{ src: playUrl ?? resolved.playUrl, alt: displayTitle, title: displayTitle }]}
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
      />
    </>
  );
}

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

  const [resolved, setResolved] = useState<ResolvedMedia>(() => resolveMediaUrl(url));
  const inspector = useMediaInspector();
  useEffect(() => {
    setResolved(resolveMediaUrl(url));
  }, [url]);

  const displayTitle = (title && title.includes(".") ? title : "") || resolved.filename || title || "media-file";
  const finalDownloadUrl = resolved.downloadUrl || url;

  if (type === "video") {
    return (
      <div className="my-3">
        <div className="flex items-center justify-between text-xs text-[var(--aurora-fg3)] mb-1 px-1">
          <div className="flex items-center gap-1.5 font-medium text-[var(--aurora-fg2)]">
            <FiVideo className="w-3.5 h-3.5 text-[var(--aurora-accent)]" />
            <span>视频产物：{displayTitle}</span>
          </div>
          <div className="flex items-center gap-2.5">
            {inspector && (
              <button
                type="button"
                onClick={() => inspector.openMediaByUrl(url, displayTitle)}
                className="text-[var(--aurora-accent)] hover:underline text-[11px] flex items-center gap-1 font-medium"
              >
                <FiSidebar className="w-3 h-3" />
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
    <div className="my-2.5 p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 flex items-center justify-between gap-3 max-w-md hover:border-[var(--aurora-accent)]/50 transition-colors">
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="p-2 rounded-lg bg-[var(--aurora-accent)]/10 text-[var(--aurora-accent)]">
          <FiFileText className="w-4 h-4" />
        </span>
        <div className="min-w-0">
          <div className="text-xs font-medium text-[var(--aurora-fg1)] truncate" title={displayTitle}>
            {displayTitle}
          </div>
          <div className="text-[10px] text-[var(--aurora-fg3)] uppercase">
            {displayTitle.split(".").pop() || "FILE"} 产物文件
          </div>
        </div>
      </div>
      <a
        href={finalDownloadUrl}
        download={displayTitle}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[var(--aurora-accent)] hover:opacity-90 text-white text-xs font-medium transition-all shrink-0"
      >
        <FiDownload className="w-3.5 h-3.5" />
        <span>下载</span>
      </a>
    </div>
  );
}
