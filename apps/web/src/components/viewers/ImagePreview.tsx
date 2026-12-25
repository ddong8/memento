"use client";

import { useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Icon } from "@/components/aurora/Icon";
import { resolveMediaUrl } from "./media-utils";
import { useDirectSrc } from "./use-direct-src";

const ImageViewerModal = dynamic(
  () => import("./ImageViewerModal").then((m) => m.ImageViewerModal),
  { ssr: false },
);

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
  const { src: playUrl, fail: directFailed } = useDirectSrc(
    viaRelay && resolved.relayUrl ? { ...resolved, playUrl: resolved.relayUrl } : resolved, !viaRelay,
  );
  const displayTitle = alt || resolvedFilename || "image-preview";
  const isStage = variant === "stage";

  if (loadError) {
    const errorCard = (
      <div className={`${isStage ? "" : "my-2"} inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 text-xs text-[var(--aurora-fg2)] ${className}`}>
        <span className="text-[var(--aurora-warn)] shrink-0"><Icon name="image" size={14} /></span>
        <span className="font-mono text-xs truncate max-w-[240px] text-[var(--aurora-fg1)]">
          {displayTitle}
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] font-medium shrink-0">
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
          : `relative group my-3 inline-block max-w-full overflow-hidden rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 shadow-xs cursor-zoom-in transition-[border-color,box-shadow] duration-150 hover:border-[var(--aurora-accent)] hover:shadow-md ${className}`
      }
      role="button"
      aria-label={`放大查看 ${displayTitle}`}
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
            ? `block mx-auto max-w-full ${fullScreen ? "max-h-[calc(100dvh-56px)]" : "max-h-[65dvh]"} w-auto h-auto object-contain transition-transform duration-300 group-hover:scale-[1.01]`
            : "block max-w-full max-h-96 w-auto h-auto object-contain rounded-xl transition-transform duration-300 group-hover:scale-[1.01]"
        }
      />
      <div className="absolute inset-0 bg-black/25 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white pointer-events-none">
        <span className="p-2.5 rounded-full bg-black/75 shadow-lg transform scale-90 group-hover:scale-100 transition-transform">
          <Icon name="zoom_in" size={16} />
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

      {isOpen && (
        <ImageViewerModal
          images={[
            {
              src: playUrl ?? resolved.playUrl,
              fallbackSrc:
                resolved.relayUrl && resolved.relayUrl !== (playUrl ?? resolved.playUrl)
                  ? resolved.relayUrl
                  : playUrl && playUrl !== resolved.playUrl
                    ? resolved.playUrl
                    : undefined,
              downloadUrl: resolved.relayUrl || resolved.downloadUrl || playUrl || resolved.playUrl,
              localPath: resolved.localPath,
              alt: displayTitle,
              title: displayTitle,
            },
          ]}
          isOpen={isOpen}
          onClose={() => setIsOpen(false)}
        />
      )}
    </>
  );
}
