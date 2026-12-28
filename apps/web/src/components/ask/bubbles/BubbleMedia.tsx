"use client";

import { memo, useState } from "react";
import dynamic from "next/dynamic";
import { Icon } from "@/components/aurora/Icon";
import { SiWechat } from "@/components/icons/BrandIcons";
import { useMediaInspector } from "@/components/viewers/MediaInspectorContext";
import { applyMediaSessionMetadata } from "@/components/viewers/media-session";
import { detectMediaType } from "@/components/viewers/media-utils";
import { type ChatAttachment, formatAttachmentSize } from "@/lib/ask/turns";
import { openSafeUrlInNewTab, sanitizeSafeHref, sanitizeSafeMediaSrc } from "@/lib/safe-url";
import { downloadAttachmentHref, resolveAttachmentHref, userAttachmentStyle } from "./helpers";

const ImageViewerModal = dynamic(
  () => import("@/components/viewers/ImageViewerModal").then((m) => m.ImageViewerModal),
  { ssr: false },
);

export const BubbleImagesGrid = memo(function BubbleImagesGrid({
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
  const safeImages = images
    .map((raw) => sanitizeSafeMediaSrc(raw, { allowDataImage: true }))
    .filter(Boolean);
  if (!safeImages.length) return null;

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 8,
        marginBottom,
      }}
    >
      {safeImages.map((imgUrl, idx) => (
        <div
          key={`${idx}-${imgUrl.slice(0, 48)}`}
          className="group/img relative overflow-hidden rounded-xl border border-[var(--aurora-border)] shadow-sm cursor-zoom-in transition-[border-color,box-shadow,transform] duration-150 hover:border-[var(--aurora-accent)] hover:shadow-md hover:scale-[1.01]"
          style={{
            maxWidth: safeImages.length === 1 ? "100%" : multiMaxWidth,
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
          images={safeImages}
          initialIndex={lightboxIndex}
          isOpen={lightboxIndex !== null}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  );
});

export const BubbleAttachmentsList = memo(function BubbleAttachmentsList({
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
        const href = sanitizeSafeHref(resolveAttachmentHref(att.url));
        const audioSrc = href || sanitizeSafeMediaSrc(att.url, { allowDataAudioVideo: true });
        const dlHref = sanitizeSafeHref(downloadAttachmentHref(att));
        const ext = (att.name || "").split(".").pop()?.toUpperCase() || "";
        const mediaType = detectMediaType(att.name || att.url);
        const canInspect = Boolean(
          inspector &&
            href &&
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
                  if (canInspect && inspector && href) {
                    inspector.openMediaByUrl(href, att.name);
                  } else if (dlHref) {
                    openSafeUrlInNewTab(dlHref);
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
              {canInspect && inspector && href && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    inspector.openMediaByUrl(href, att.name);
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
            {att.kind === "audio" && audioSrc && (
              <audio
                controls
                preload="metadata"
                src={audioSrc}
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
