"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { SiWechat } from "@/components/icons/BrandIcons";
import { applyMediaSessionMetadata } from "@/components/viewers/media-session";
import { useSheetViewport } from "@/hooks/useSheetViewport";
import { useI18n } from "@/lib/i18n";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { getShareToWeChatLabel, shareMediaFile } from "@/lib/media-share";
import {
  buildSharedDownloadUrl,
  formatByteSize,
  inferAttachmentCategory,
  resolveSharedMediaUrl,
  type SharedAttachment,
} from "@/lib/share-export";
import {
  INLINE_VIDEO_ATTRS,
  appendIosFirstFrameHash,
  applyInlineVideoAttributes,
} from "@/lib/video-compat";

export function ShareStateShell({
  icon,
  title,
  description,
  action,
}: {
  icon: IconName;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-[var(--aurora-bg)] flex flex-col items-center justify-center px-4 pt-[calc(3.5rem+env(safe-area-inset-top,0px))] pb-10 relative">
      <div className="app-region-drag fixed top-0 left-0 right-0 h-12 z-10" aria-hidden="true" />
      <div className="w-full max-w-[400px] rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-7 sm:p-8 text-center shadow-sm">
        <div className="w-12 h-12 rounded-2xl bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] flex items-center justify-center mx-auto mb-4">
          <Icon name={icon} size={22} />
        </div>
        <h1 className="m-0 text-[17px] font-semibold text-[var(--aurora-fg1)]">{title}</h1>
        <p className="mt-2 mb-0 text-[13px] leading-relaxed text-[var(--aurora-fg3)]">{description}</p>
        {action && <div className="mt-5 flex justify-center">{action}</div>}
      </div>
      <Link
        href="/"
        className="mt-6 inline-flex items-center gap-2 text-[12px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)] transition-colors"
        style={{ textDecoration: "none" }}
      >
        <MementoMark size={16} />
        <span>Memento</span>
      </Link>
    </div>
  );
}

export function ShareLoadingSkeleton() {
  return (
    <div className="min-h-dvh bg-[var(--aurora-bg)]">
      <div className="app-region-drag h-12 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] pt-[env(safe-area-inset-top,0px)]" />
      <div className="max-w-[860px] mx-auto px-4 sm:px-6 pt-9 space-y-6 animate-pulse">
        <div className="space-y-3 pb-6 border-b border-[var(--aurora-border)]">
          <div className="h-7 w-2/3 rounded-lg bg-[var(--aurora-chip)]" />
          <div className="h-4 w-1/3 rounded-md bg-[var(--aurora-chip)]" />
        </div>
        <div className="rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] p-5 space-y-2.5">
          <div className="h-3.5 w-20 rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-5/6 rounded bg-[var(--aurora-chip)]" />
        </div>
        <div className="space-y-3 pt-2">
          <div className="h-4 w-28 rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-full rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-11/12 rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-3/4 rounded bg-[var(--aurora-chip)]" />
        </div>
      </div>
    </div>
  );
}

export function SharedImagesGrid({
  images,
  onOpenImage,
}: {
  images?: string[];
  onOpenImage: (src: string, name: string) => void;
}) {
  const { t } = useI18n();
  if (!images || images.length === 0) return null;
  const resolvedList = images
    .map((raw, idx) => ({
      src: resolveSharedMediaUrl(raw),
      name: `memento-image-${idx + 1}.png`,
    }))
    .filter((x) => Boolean(x.src));

  if (resolvedList.length === 0) return null;

  return (
    <div
      className={`mb-3 grid gap-2.5 ${resolvedList.length === 1 ? "grid-cols-1 max-w-md" : "grid-cols-2 sm:grid-cols-3"}`}
    >
      {resolvedList.map((img, i) => (
        <button
          key={i}
          type="button"
          onClick={() => onOpenImage(img.src, img.name)}
          className="group relative rounded-xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-chip)] cursor-pointer text-left block p-0"
          aria-label={t.share.viewFullImage}
        >
          <img
            src={img.src}
            alt={img.name}
            loading="lazy"
            className="w-full h-44 sm:h-48 object-cover transition-transform duration-200 group-hover:scale-[1.02] block"
          />
        </button>
      ))}
    </div>
  );
}

export function SharedAttachmentsList({
  attachments,
}: {
  attachments?: SharedAttachment[];
}) {
  const { t } = useI18n();
  if (!attachments || attachments.length === 0) return null;
  const shareLabel = getShareToWeChatLabel();
  const s = t.share;

  return (
    <div className="mb-3.5 flex flex-col gap-2.5">
      {attachments.map((att, idx) => {
        const category = inferAttachmentCategory(att);
        const src = resolveSharedMediaUrl(att.url);
        const dlHref = buildSharedDownloadUrl(att.url);
        const sizeStr = formatByteSize(att.size);
        const ext = (att.name || "").split(".").pop()?.toUpperCase() || "";
        const iconName: IconName =
          category === "audio"
            ? "music"
            : category === "video"
              ? "film"
              : category === "image"
                ? "image"
                : category === "document" || category === "text"
                  ? "file_text"
                  : "paperclip";
        const kindTag =
          category === "audio"
            ? s.attAudio
            : category === "video"
              ? s.attVideo
              : category === "image"
                ? s.attImage
                : category === "document"
                  ? s.attDocument
                  : category === "text"
                    ? s.attText
                    : s.attFile;

        return (
          <div
            key={att.id || `${att.url}-${idx}`}
            className="rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] p-3 flex flex-col gap-2.5 min-w-0"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-accent)] flex items-center justify-center shrink-0">
                <Icon name={iconName} size={16} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[13px] font-medium text-[var(--aurora-fg1)] truncate">
                  {att.name}
                </div>
                <div className="text-[11px] text-[var(--aurora-fg3)] flex items-center gap-1.5 mt-0.5">
                  <span>
                    {kindTag}
                    {ext && ext.length <= 6 ? ` · ${ext}` : ""}
                  </span>
                  {sizeStr && <span>· {sizeStr}</span>}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {src && (
                  <button
                    type="button"
                    onClick={() =>
                      void shareMediaFile({
                        url: src,
                        filename: att.name,
                        mimeType: att.mime,
                        title: att.name,
                      })
                    }
                    className="memento-touch-target inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11.5px] font-medium bg-[#07C160]/12 text-[#07C160] border border-[#07C160]/25 hover:bg-[#07C160]/18 transition-colors cursor-pointer"
                  >
                    <SiWechat size={13} />
                    <span>{shareLabel}</span>
                  </button>
                )}
                {dlHref && (
                  <a
                    href={dlHref}
                    download={att.name}
                    className="memento-touch-target inline-flex items-center justify-center w-7 h-7 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors"
                    aria-label={s.downloadFileAria}
                  >
                    <Icon name="download" size={13} />
                  </a>
                )}
              </div>
            </div>

            {category === "audio" && src && (
              <audio
                controls
                preload="metadata"
                src={src}
                onPlay={() =>
                  applyMediaSessionMetadata({
                    title: att.name || s.voiceAttachment,
                    playbackState: "playing",
                  })
                }
                onPause={() =>
                  applyMediaSessionMetadata({
                    title: att.name || s.voiceAttachment,
                    playbackState: "paused",
                  })
                }
                className="w-full h-9 block"
              />
            )}

            {category === "video" && src && (
              <video
                ref={applyInlineVideoAttributes}
                controls
                playsInline
                {...INLINE_VIDEO_ATTRS}
                preload="metadata"
                src={appendIosFirstFrameHash(src)}
                className="w-full max-h-[420px] rounded-lg bg-black block"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SharedImageLightbox({
  image,
  onClose,
}: {
  image: { src: string; name: string };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const s = t.share;
  const sheet = useSheetViewport(true);
  useMobileOverlay(true, { bg: "#000000" });

  return (
    <div
      ref={sheet}
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      onClick={onClose}
      className="memento-sheet-viewport app-region-no-drag fixed inset-0 z-50 bg-black/82 backdrop-blur-sm flex flex-col items-center justify-center px-4"
      style={{
        paddingBottom:
          "max(1rem, env(safe-area-inset-bottom, 0px), var(--memento-tabbar-inset, 0px), var(--sheet-bottom, 0px))",
      }}
    >
      <div
        className="w-full max-w-4xl flex items-center justify-between gap-3 mb-3 text-white min-w-0"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="text-[13px] font-medium truncate opacity-90 min-w-0">{image.name}</span>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() =>
              void shareMediaFile({
                url: image.src,
                filename: image.name,
                title: image.name,
              })
            }
            className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg text-[12px] font-medium bg-[#07C160] text-white hover:opacity-95 transition-opacity cursor-pointer"
          >
            <SiWechat size={14} />
            <span>{getShareToWeChatLabel()}</span>
          </button>
          <a
            href={buildSharedDownloadUrl(image.src)}
            download={image.name}
            className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg text-[12px] font-medium bg-white/14 text-white hover:bg-white/22 transition-colors"
            style={{ textDecoration: "none" }}
          >
            <Icon name="download" size={13} />
            <span>{s.download}</span>
          </a>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-lg bg-white/14 hover:bg-white/24 text-white flex items-center justify-center cursor-pointer"
            aria-label={s.closePreview}
          >
            <Icon name="close" size={15} />
          </button>
        </div>
      </div>
      <img
        src={image.src}
        alt={image.name}
        onClick={(e) => e.stopPropagation()}
        className="max-w-full max-h-[82dvh] rounded-xl object-contain shadow-2xl"
      />
    </div>
  );
}
