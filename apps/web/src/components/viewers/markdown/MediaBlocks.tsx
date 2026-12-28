"use client";

import { useMemo, useSyncExternalStore, type ComponentProps } from "react";
import type { ExtraProps } from "react-markdown";
import dynamic from "next/dynamic";
import { Icon } from "@/components/aurora/Icon";
import { useI18n } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";
import { ImagePreview } from "../ImagePreview";
import { useMediaSource } from "@/lib/media-source";
import {
  detectMediaType,
  getFilenameFromUrl,
  isLocalFilePath,
  resolveInternalAppLink,
  resolveMediaUrl,
  resolveRelativeLink,
  safeDecodePath,
} from "../media-utils";
import { useMediaInspector, type MediaInspectorActions } from "../MediaInspectorContext";
import { INLINE_VIDEO_ATTRS, appendIosFirstFrameHash, applyInlineVideoAttributes } from "@/lib/video-compat";
import { hasControlChars, sanitizeSafeHref, sanitizeSafeMediaSrc } from "@/lib/safe-url";
import { UNSAFE_MEDIA_PROTOCOL_RE, UNSAFE_URI_PROTOCOL_RE } from "./sanitize";

function sanitizeMarkdownAnchorHref(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed || hasControlChars(trimmed)) return "";
  if (trimmed.startsWith("#")) return trimmed;
  if (/^mailto:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "mailto:") {
        return `mailto:${parsed.href.slice("mailto:".length)}`;
      }
    } catch {
      return "";
    }
    return "";
  }
  return sanitizeSafeHref(trimmed);
}

let videoPlayerChunkLoaded = false;
const videoPlayerChunkListeners = new Set<() => void>();

function subscribeVideoPlayerChunk(listener: () => void) {
  videoPlayerChunkListeners.add(listener);
  return () => {
    videoPlayerChunkListeners.delete(listener);
  };
}
const getVideoPlayerChunkLoaded = () => videoPlayerChunkLoaded;
const getServerVideoPlayerChunkLoaded = () => false;

const DynamicVideoPlayer = dynamic(
  () =>
    import("../VideoPlayer").then((m) => {
      videoPlayerChunkLoaded = true;
      for (const listener of videoPlayerChunkListeners) listener();
      videoPlayerChunkListeners.clear();
      return m.VideoPlayer;
    }),
  { ssr: false },
);

export const AudioPlayer = dynamic(
  () => import("../AudioPlayer").then((m) => m.AudioPlayer),
  { ssr: false },
);

/**
 * Keeps the 2,300+ line VideoPlayer chunk out of MarkdownViewer's initial bundle while rendering
 * an immediate lightweight native <video> shell until the rich VideoPlayer chunk finishes loading.
 */
export function LazyVideoPlayer({ src, title }: { src: string; title?: string }) {
  const loaded = useSyncExternalStore(
    subscribeVideoPlayerChunk,
    getVideoPlayerChunkLoaded,
    getServerVideoPlayerChunkLoaded,
  );
  const resolved = useMemo(() => resolveMediaUrl(src), [src]);
  const previewSrc = useMediaSource(loaded ? null : resolved.playUrl);
  const safePreviewSrc = previewSrc
    ? sanitizeSafeMediaSrc(appendIosFirstFrameHash(previewSrc), { allowDataAudioVideo: true })
    : "";

  return (
    <>
      <DynamicVideoPlayer src={src} title={title} />
      {!loaded && (
        <div className="my-4 rounded-2xl border border-[var(--aurora-border-strong)] bg-black/90 overflow-hidden">
          <video
            ref={applyInlineVideoAttributes}
            src={safePreviewSrc || undefined}
            aria-label={title}
            controls
            playsInline
            {...INLINE_VIDEO_ATTRS}
            preload="metadata"
            className="w-full max-h-[480px] object-contain"
          />
        </div>
      )}
    </>
  );
}

/**
 * Small isolated status badge subscribed to activeMedia/isOpen so opening or switching media
 * in the workbench never forces MarkdownViewer (or all 40+ messages) to re-parse Markdown.
 */
export function InspectorStatusBadge({
  cleanHref,
  label,
  activeText,
  idleText,
  idleClassName,
}: {
  cleanHref: string;
  label: string;
  activeText: string;
  idleText: string;
  idleClassName?: string;
}) {
  const inspector = useMediaInspector();
  const isCurrentlyInspected = Boolean(
    inspector?.isOpen &&
      inspector?.activeMedia &&
      (safeDecodePath(inspector.activeMedia.url) === cleanHref ||
        inspector.activeMedia.title === label ||
        getFilenameFromUrl(inspector.activeMedia.url) === getFilenameFromUrl(cleanHref)),
  );
  if (isCurrentlyInspected) {
    return (
      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] font-medium shrink-0">
        {activeText}
      </span>
    );
  }
  return (
    <span
      className={
        idleClassName ||
        "text-[11px] text-[var(--aurora-accent)] font-semibold shrink-0 flex items-center gap-0.5 whitespace-nowrap"
      }
    >
      {idleText}
    </span>
  );
}

export function VideoInspectorCard({
  href,
  cleanHref,
  label,
  activeBadgeText,
  idleActionText,
  onOpen,
}: {
  href: string;
  cleanHref: string;
  label: string;
  activeBadgeText: string;
  idleActionText: string;
  onOpen: (url: string, label: string) => void;
}) {
  const { t } = useI18n();
  const inspector = useMediaInspector();
  const isCurrentlyInspected = Boolean(
    inspector?.isOpen &&
      inspector?.activeMedia &&
      (safeDecodePath(inspector.activeMedia.url) === cleanHref ||
        getFilenameFromUrl(inspector.activeMedia.url) === getFilenameFromUrl(cleanHref)),
  );
  return (
    <div className="not-prose my-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-xs text-[var(--aurora-fg1)] transition-colors hover:border-[var(--aurora-accent)]">
      <Icon name="film" size={14} className="text-[var(--aurora-accent)] shrink-0" />
      <span className="font-medium truncate max-w-[240px]">{label}</span>
      {isCurrentlyInspected && (
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] font-medium">
          {activeBadgeText}
        </span>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onOpen(href, label);
        }}
        className="memento-touch-target ml-1 text-[var(--aurora-accent)] hover:underline font-semibold cursor-pointer whitespace-nowrap"
      >
        {isCurrentlyInspected ? t.markdown.focusViewport : idleActionText}
      </button>
    </div>
  );
}

export interface MediaRenderContext {
  baseDir: string | null;
  compactMedia: boolean;
  compactText: boolean;
  inspectorActions: MediaInspectorActions | null;
  m: Translations["markdown"];
}

export function renderMarkdownImage(
  { src: rawSrc, alt }: ComponentProps<"img"> & ExtraProps,
  ctx: MediaRenderContext,
  markVideoRendered: (cleanHref: string) => boolean,
) {
  if (rawSrc && (hasControlChars(String(rawSrc)) || UNSAFE_MEDIA_PROTOCOL_RE.test(String(rawSrc)))) return null;
  const src = rawSrc ? resolveRelativeLink(String(rawSrc), ctx.baseDir) : null;
  if (!src || hasControlChars(src) || src.startsWith("//") || src.startsWith("/\\") || UNSAFE_MEDIA_PROTOCOL_RE.test(src)) {
    return null;
  }
  const safeSrc =
    isLocalFilePath(src) || /^(?:\.\.?\/)*assets\//.test(src)
      ? src
      : sanitizeSafeMediaSrc(src, { allowDataImage: true, allowDataAudioVideo: true });
  if (!safeSrc) return null;
  const type = detectMediaType(safeSrc);
  if (type === "video") {
    const cleanHref = safeDecodePath(safeSrc);
    const isDuplicate = markVideoRendered(cleanHref);
    if (ctx.inspectorActions || ctx.compactMedia || isDuplicate) {
      const label = alt || getFilenameFromUrl(safeSrc);
      return (
        <VideoInspectorCard
          href={safeSrc}
          cleanHref={cleanHref}
          label={label}
          activeBadgeText={ctx.m.shownInRightViewport}
          idleActionText={ctx.m.playInRightViewport}
          onOpen={(u, l) => ctx.inspectorActions?.openMediaByUrl(u, l)}
        />
      );
    }
    return <LazyVideoPlayer src={safeSrc} title={alt} />;
  }
  if (type === "audio") {
    return <AudioPlayer src={safeSrc} title={alt} />;
  }
  return <ImagePreview src={safeSrc} alt={alt} className={ctx.compactText ? "my-1.5" : "my-2.5"} />;
}

export function renderMarkdownLink(
  { node: _node, children, href: rawHref, ...props }: ComponentProps<"a"> & ExtraProps,
  ctx: MediaRenderContext,
  markVideoRendered: (cleanHref: string) => boolean,
) {
  void _node;
  const { m, inspectorActions, baseDir, compactMedia } = ctx;
  // A relative link with nothing to resolve it against opens no file: plain text, not a link
  if (rawHref && (hasControlChars(String(rawHref)) || UNSAFE_URI_PROTOCOL_RE.test(String(rawHref)))) {
    return <span {...props}>{children}</span>;
  }
  const href = rawHref ? resolveRelativeLink(String(rawHref), baseDir) : null;
  if (!href || hasControlChars(href) || href.startsWith("//") || href.startsWith("/\\") || UNSAFE_URI_PROTOCOL_RE.test(href)) {
    return <span {...props}>{children}</span>;
  }
  if (!isLocalFilePath(href) && !sanitizeMarkdownAnchorHref(href)) {
    return <span {...props}>{children}</span>;
  }
  const type = detectMediaType(href);

  if (type === "video") {
    const label = typeof children === "string" ? children : getFilenameFromUrl(href);
    const cleanHref = safeDecodePath(href);
    const isDuplicate = markVideoRendered(cleanHref);

    // 仅在桌面端大屏三栏模式下统一收敛为徽章；移动端在消息气泡中直接呈现内嵌播放器
    const isDesktopDocked = typeof window !== "undefined" && window.innerWidth >= 1024;
    if ((isDesktopDocked && inspectorActions) || compactMedia || isDuplicate) {
      return (
        <VideoInspectorCard
          href={href}
          cleanHref={cleanHref}
          label={label}
          activeBadgeText={m.shownInViewport}
          idleActionText={isDesktopDocked ? m.playInRightViewport : m.openInViewport}
          onOpen={(u, l) => inspectorActions?.openMediaByUrl(u, l)}
        />
      );
    }

    return (
      <div className="not-prose my-3">
        <LazyVideoPlayer src={href} title={label} />
      </div>
    );
  }
  if (type === "audio") {
    const label = typeof children === "string" ? children : getFilenameFromUrl(href);
    return (
      <div className="not-prose my-2">
        <AudioPlayer src={href} title={label} />
      </div>
    );
  }
  if (type === "presentation" || type === "spreadsheet" || type === "document" || type === "pdf") {
    const label = typeof children === "string" ? children : getFilenameFromUrl(href);
    const cleanHref = safeDecodePath(href);
    const docIconName =
      type === "presentation" ? "layers" : type === "spreadsheet" ? "grid" : type === "pdf" ? "book" : "file_text";
    const typeDesc =
      type === "presentation"
        ? m.docPresentation
        : type === "spreadsheet"
        ? m.docSpreadsheet
        : type === "pdf"
        ? m.docPdf
        : m.docOffice;

    if (!inspectorActions) {
      const isLocal = isLocalFilePath(href);
      const isApiMedia = href.startsWith("/api/devices/") || href.startsWith("/api/media/");
      const resolvedHref = sanitizeSafeHref(isLocal || isApiMedia ? resolveMediaUrl(href).downloadUrl : href);
      if (!resolvedHref) return <span {...props}>{children}</span>;
      return (
        <a
          href={resolvedHref}
          target={isLocal ? undefined : "_blank"}
          download={isLocal ? getFilenameFromUrl(href) || true : undefined}
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
          {...props}
        >
          <Icon name={docIconName} size={13} className="shrink-0" />
          <span>{label} ↗</span>
        </a>
      );
    }

    return (
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          inspectorActions.openMediaByUrl(href, label);
        }}
        aria-label={`${m.viewInWorkbench.replace(" ↗", "")} ${typeDesc}: ${label}`}
        className="not-prose my-2 inline-flex items-center gap-2.5 px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-xs text-[var(--aurora-fg1)] transition-[border-color,box-shadow,transform] hover:border-[var(--aurora-accent)] hover:shadow-md active:scale-[0.98] cursor-pointer select-none group/doc max-w-full text-left"
      >
        <Icon name={docIconName} size={15} className="text-[var(--aurora-accent)] shrink-0" />
        <span className="font-semibold truncate max-w-[200px] sm:max-w-[280px] text-[var(--aurora-fg1)] group-hover/doc:text-[var(--aurora-accent)] transition-colors">
          {label}
        </span>
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] uppercase shrink-0">
          {href.split(".").pop() || type}
        </span>
        <InspectorStatusBadge
          cleanHref={cleanHref}
          label={label}
          activeText={m.openedInWorkbench}
          idleText={m.viewInWorkbench}
        />
      </button>
    );
  }
  if (type === "subtitle") {
    const label = typeof children === "string" ? children : getFilenameFromUrl(href);
    return (
      <div className="not-prose my-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 text-xs text-[var(--aurora-fg2)]">
        <span className="font-bold text-[var(--aurora-info)]">CC</span>
        <span className="font-mono text-[11px] truncate max-w-[200px]">{label}</span>
        <span className="text-[10px] px-1 py-0.5 rounded bg-[var(--aurora-info-soft)] text-[var(--aurora-info)]">{m.syncSubtitle}</span>
      </div>
    );
  }
  if (type === "markdown") {
    const label = typeof children === "string" ? children : getFilenameFromUrl(href);
    const cleanHref = safeDecodePath(href);

    if (!inspectorActions) {
      const resolvedHref = sanitizeSafeHref(
        isLocalFilePath(href) || href.startsWith("/api/devices/") || href.startsWith("/api/media/")
          ? resolveMediaUrl(href).downloadUrl
          : href,
      );
      if (!resolvedHref) return <span {...props}>{children}</span>;
      return (
        <a
          href={resolvedHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
          {...props}
        >
          <Icon name="file_text" size={13} className="shrink-0" />
          <span>{label} ↗</span>
        </a>
      );
    }

    return (
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          inspectorActions.openMediaByUrl(href, label);
        }}
        aria-label={`${m.previewInWorkbench.replace(" ↗", "")}: ${label}`}
        className="not-prose my-2 inline-flex items-center gap-2.5 px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-xs text-[var(--aurora-fg1)] transition-[border-color,box-shadow,transform] hover:border-[var(--aurora-accent)] hover:shadow-md active:scale-[0.98] cursor-pointer select-none group/doc max-w-full text-left"
      >
        <Icon name="file_text" size={14} className="text-[var(--aurora-warn)] shrink-0" />
        <span className="font-semibold truncate max-w-[200px] sm:max-w-[280px] text-[var(--aurora-fg1)] group-hover/doc:text-[var(--aurora-accent)] transition-colors">
          {label}
        </span>
        <InspectorStatusBadge
          cleanHref={cleanHref}
          label={label}
          activeText={m.openedInWorkbench}
          idleText={m.previewInWorkbench}
        />
      </button>
    );
  }

  const isLocal = isLocalFilePath(href);
  const internalAppPath = !isLocal ? resolveInternalAppLink(href) : null;
  const safeInternalPath = internalAppPath ? sanitizeSafeHref(internalAppPath) : "";
  if (safeInternalPath) {
    return (
      <a
        href={safeInternalPath}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          if (typeof window.__memento_navigate === "function") {
            e.preventDefault();
            window.__memento_navigate(safeInternalPath);
          } else if (typeof window.__memento_client_push === "function") {
            e.preventDefault();
            window.__memento_client_push(safeInternalPath);
          }
        }}
        className="text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
        {...props}
      >
        {children}
      </a>
    );
  }
  const resolvedHref = sanitizeMarkdownAnchorHref(
    isLocal || href.startsWith("/api/devices/") || href.startsWith("/api/media/")
      ? resolveMediaUrl(href).downloadUrl
      : href,
  );
  if (!resolvedHref) return <span {...props}>{children}</span>;

  return (
    <a
      href={resolvedHref}
      target={isLocal || resolvedHref.startsWith("#") ? undefined : "_blank"}
      download={isLocal ? getFilenameFromUrl(href) || true : undefined}
      rel="noopener noreferrer"
      className="text-[var(--aurora-accent)] hover:underline underline-offset-2 break-all font-medium transition-colors"
      {...props}
    >
      {children}
    </a>
  );
}

export function renderMarkdownCode(
  { node: _node, className, children, ...props }: ComponentProps<"code"> & ExtraProps,
  inspectorActions: MediaInspectorActions | null,
  m: Translations["markdown"],
) {
  void _node;
  const isCodeBlock = Boolean(className && (className.includes("hljs") || className.includes("language-")));
  if (isCodeBlock) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }

  const rawText = Array.isArray(children)
    ? children.map((c) => (typeof c === "string" ? c : "")).join("").trim()
    : typeof children === "string"
    ? children.trim()
    : "";

  const mediaType = detectMediaType(rawText);
  const isPath = (rawText.includes("/") || rawText.includes("\\")) && isLocalFilePath(rawText);

  if (mediaType !== "unknown" && isPath && inspectorActions) {
    const label = getFilenameFromUrl(rawText);
    const cleanHref = safeDecodePath(rawText);
    const codeIconName =
      mediaType === "presentation"
        ? "layers"
        : mediaType === "spreadsheet"
        ? "grid"
        : mediaType === "pdf"
        ? "book"
        : mediaType === "video"
        ? "film"
        : mediaType === "audio"
        ? "music"
        : "file_text";
    const typeDesc =
      mediaType === "presentation"
        ? m.docPpt
        : mediaType === "spreadsheet"
        ? m.docExcel
        : mediaType === "pdf"
        ? m.docPdf
        : mediaType === "video"
        ? m.docVideo
        : mediaType === "audio"
        ? m.docAudio
        : m.docOffice;

    return (
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          inspectorActions.openMediaByUrl(rawText, label);
        }}
        aria-label={`${m.openInWorkbench.replace(" ↗", "")} ${typeDesc}: ${label}`}
        className="not-prose my-1.5 inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:border-[var(--aurora-accent)] hover:shadow-md active:scale-[0.98] transition-[border-color,box-shadow,transform] cursor-pointer select-none group/code max-w-full text-left"
      >
        <Icon name={codeIconName} size={14} className="text-[var(--aurora-accent)] shrink-0" />
        <span className="font-semibold text-xs truncate max-w-[200px] sm:max-w-[280px] text-[var(--aurora-fg1)] group-hover/code:text-[var(--aurora-accent)] transition-colors">
          {label}
        </span>
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] uppercase shrink-0">
          {label.split(".").pop() || mediaType}
        </span>
        <InspectorStatusBadge
          cleanHref={cleanHref}
          label={label}
          activeText={m.shownInViewport}
          idleText={m.openInWorkbench}
        />
      </button>
    );
  }

  return (
    <code
      className="px-1.5 py-0.5 rounded text-[0.85em] font-mono bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] border border-[var(--aurora-border)] break-words [overflow-wrap:anywhere] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
      {...props}
    >
      {children}
    </code>
  );
}
