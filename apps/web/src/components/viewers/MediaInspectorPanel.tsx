"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import React, { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { Skeleton } from "@/components/aurora/primitives";
import { SiWechat } from "@/components/icons/BrandIcons";
import {
  canUseDesktopSystemShareMenu,
  getShareToWeChatLabel,
  openSystemShareForFile,
  shareMediaFile,
  startDesktopFileDrag,
} from "@/lib/media-share";
import {
  clampInspectorWidth,
  defaultInspectorWidth,
  DESKTOP_DOCK_MIN_VIEWPORT,
  shouldYieldSidebarForInspector,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_EXPANDED_WIDTH,
} from "@/lib/ask/layout-budget";
import { desktop } from "@/lib/desktop";
import { showInAppToast } from "@/lib/native-notify";
import { usePlugins } from "@/lib/plugins-context";
import { useSidebar } from "@/lib/sidebar-context";
import { ImagePreview } from "./ImagePreview";
import { useMediaInspector, type MediaItem } from "./MediaInspectorContext";
import { getFilenameFromUrl, resolveMediaUrl, safeDecodePath } from "./media-utils";
import type { WeChatPluginConfig } from "./WeChatPublishModal";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const viewerLoadingFallback = () => (
  <div className="w-full p-4 space-y-3" role="status" aria-label="正在加载预览">
    <div className="flex items-center justify-between gap-2">
      <Skeleton width="42%" height={14} radius={6} />
      <Skeleton width={72} height={24} radius={8} />
    </div>
    <Skeleton width="100%" height={180} radius={12} />
    <Skeleton width="68%" height={12} radius={6} />
  </div>
);

const VideoPlayer = dynamic(
  () => import("./VideoPlayer").then((m) => m.VideoPlayer),
  { ssr: false, loading: viewerLoadingFallback },
);

const AudioPlayer = dynamic(
  () => import("./AudioPlayer").then((m) => m.AudioPlayer),
  { ssr: false, loading: viewerLoadingFallback },
);

const MarkdownDocViewer = dynamic(
  () => import("./MarkdownDocViewer").then((m) => m.MarkdownDocViewer),
  { ssr: false, loading: viewerLoadingFallback },
);

const MediaAttachmentCard = dynamic(
  () => import("./MediaPreview").then((m) => m.MediaAttachmentCard),
  { ssr: false, loading: viewerLoadingFallback },
);

const OfficeDocViewer = dynamic(
  () => import("./OfficeDocViewer").then((m) => m.OfficeDocViewer),
  {
    ssr: false,
    loading: viewerLoadingFallback,
  },
);

export interface InspectorMenuPosition {
  top: number;
  left: number;
  width: number;
}

const TRANSIENT_TMP_PATH_RE = /^\/(?:private\/)?tmp\//i;
const TRANSIENT_LOG_FILENAME_RE = /(?:^|[/\\])(?:task-[\w-]+|output|stdout|stderr)\.(?:log|txt)$/i;
const LOG_EXT_RE = /\.log$/i;

/** Whether a workbench artifact is a playable audio/video stream (as opposed to readable/viewable files). */
export function isPlayableMediaType(type: MediaItem["type"]): boolean {
  return type === "video" || type === "audio";
}

/** Semantic action copy for workbench artifact list rows: "播放/播放中" for audio/video, "查看/预览中" for all others. */
export function getArtifactActionCopy(type: MediaItem["type"], active: boolean): string {
  if (isPlayableMediaType(type)) {
    return active ? "播放中" : "播放";
  }
  return active ? "预览中" : "查看";
}

function matchesTransientLogTarget(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  const candidates: string[] = [];
  const queryStart = trimmed.indexOf("?");
  const hashStart = trimmed.indexOf("#");
  const baseEnd =
    queryStart >= 0 && hashStart >= 0
      ? Math.min(queryStart, hashStart)
      : queryStart >= 0
      ? queryStart
      : hashStart >= 0
      ? hashStart
      : trimmed.length;

  candidates.push(trimmed.slice(0, baseEnd));

  if (queryStart >= 0) {
    const queryStr =
      hashStart > queryStart ? trimmed.slice(queryStart + 1, hashStart) : trimmed.slice(queryStart + 1);
    const params = new URLSearchParams(queryStr);
    const queryPath = params.get("path");
    if (queryPath) candidates.push(queryPath);
  }

  for (const candidate of candidates) {
    const normalized = safeDecodePath(candidate).replace(/^file:\/\//i, "");
    if (
      TRANSIENT_TMP_PATH_RE.test(normalized) ||
      TRANSIENT_LOG_FILENAME_RE.test(normalized) ||
      LOG_EXT_RE.test(normalized)
    ) {
      return true;
    }
  }
  return false;
}

/** Identify transient execution logs (e.g. /tmp/*, task-*.txt/log, output/stdout/stderr, or *.log) for secondary grouping. */
export function isTransientLogArtifact(item: MediaItem): boolean {
  return (
    matchesTransientLogTarget(item.localPath) ||
    matchesTransientLogTarget(item.url) ||
    matchesTransientLogTarget(item.title)
  );
}

export const INSPECTOR_WIDTH_STORAGE_KEY = "memento_inspector_width";

export type ArtifactFilterBucket = "doc" | "image" | "media" | "log";

/** Classify a workbench artifact into a filter bucket for multi-artifact management. */
export function getArtifactFilterBucket(item: MediaItem): ArtifactFilterBucket {
  if (item.type === "image") return "image";
  if (item.type === "video" || item.type === "audio") return "media";
  if (isTransientLogArtifact(item)) return "log";
  return "doc";
}

function readSavedInspectorWidth(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.round(parsed);
  } catch {
    return null;
  }
}

function writeSavedInspectorWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
}

function removeSavedInspectorWidth(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(INSPECTOR_WIDTH_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }
  const tagName = target.tagName;
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  const editableAttr = target.getAttribute("contenteditable");
  if (editableAttr !== null && editableAttr.toLowerCase() !== "false") {
    return true;
  }
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));
}

const INSPECTOR_MENU_WIDTH = 208;
const INSPECTOR_MENU_MARGIN = 8;

/** Compute viewport-safe fixed coordinates for the portaled workbench "..." menu. */
export function computeInspectorMenuPosition(
  trigger: { left: number; right: number; top: number; bottom: number },
  viewportWidth: number,
  viewportHeight: number,
  estimatedHeight = 290,
): InspectorMenuPosition {
  const width = Math.min(INSPECTOR_MENU_WIDTH, Math.max(168, viewportWidth - INSPECTOR_MENU_MARGIN * 2));
  const rawLeft = trigger.right - width;
  const left = Math.max(
    INSPECTOR_MENU_MARGIN,
    Math.min(viewportWidth - width - INSPECTOR_MENU_MARGIN, Math.round(rawLeft)),
  );
  const spaceBelow = viewportHeight - trigger.bottom - INSPECTOR_MENU_MARGIN;
  const preferTop = trigger.bottom + 6;
  const top =
    spaceBelow >= Math.min(estimatedHeight, 220) || trigger.top < estimatedHeight
      ? Math.max(INSPECTOR_MENU_MARGIN, Math.min(viewportHeight - 120, Math.round(preferTop)))
      : Math.max(INSPECTOR_MENU_MARGIN, Math.round(trigger.top - estimatedHeight - 6));
  return { top, left, width };
}

interface MediaInspectorPanelProps {
  /** If provided, custom width for the docked split mode */
  className?: string;
  /** Layout mode: 'docked' for embedded 3rd column, 'overlay' for fixed floating overlay */
  mode?: "docked" | "overlay";
}

export function MediaInspectorPanel({ className = "" }: MediaInspectorPanelProps) {
  const inspector = useMediaInspector();
  const { isPluginReady, getPlugin } = usePlugins();
  const sidebar = useSidebar();
  const studioReady = isPluginReady("studio");
  const wechatReady = isPluginReady("wechat_publish");
  const wechatConfig = (getPlugin("wechat_publish")?.config || {}) as WeChatPluginConfig;
  const sidebarCollapsed = Boolean(sidebar?.collapsed);
  const setSidebarYielded = sidebar?.setYielded;
  const sidebarWidth = sidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_EXPANDED_WIDTH;
  const [initialWidthMeta] = useState<{ saved: number | null; initial: number }>(() => {
    if (typeof window === "undefined") return { saved: null, initial: 440 };
    const vw = window.innerWidth;
    const initialSidebar = shouldYieldSidebarForInspector(vw, true) || sidebarCollapsed
      ? SIDEBAR_COLLAPSED_WIDTH
      : SIDEBAR_EXPANDED_WIDTH;
    const saved = readSavedInspectorWidth();
    const desired = saved ?? defaultInspectorWidth(vw);
    return {
      saved,
      initial: clampInspectorWidth(desired, vw, initialSidebar),
    };
  });
  const [panelWidth, setPanelWidth] = useState<number>(initialWidthMeta.initial);
  const [isWideMode, setIsWideMode] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [moreOpen, setMoreOpen] = useState<boolean>(false);
  const [moreMenuPos, setMoreMenuPos] = useState<InspectorMenuPosition | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const activeMediaId = inspector?.activeMedia?.id ?? null;
  const activeMediaIsTransientLog = inspector?.activeMedia ? isTransientLogArtifact(inspector.activeMedia) : false;
  const [listOpen, setListOpen] = useState<boolean>(true);
  const [logsOpen, setLogsOpen] = useState<boolean>(() => activeMediaIsTransientLog);
  const [prevActiveMediaId, setPrevActiveMediaId] = useState<string | null>(activeMediaId);
  const [pathExpanded, setPathExpanded] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [filterBucket, setFilterBucket] = useState<"all" | ArtifactFilterBucket>("all");
  if (activeMediaId !== prevActiveMediaId) {
    setPrevActiveMediaId(activeMediaId);
    if (activeMediaIsTransientLog) {
      setLogsOpen(true);
    }
  }
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const activeRowRef = useRef<HTMLButtonElement | null>(null);
  const isDraggingRef = useRef<boolean>(false);
  const userResizedRef = useRef<boolean>(initialWidthMeta.saved !== null);
  const preferredWidthRef = useRef<number | null>(initialWidthMeta.saved);
  const preWideStateRef = useRef<{ width: number; userResized: boolean; preferred: number | null } | null>(null);
  const startXRef = useRef<number>(0);
  const startWidthRef = useRef<number>(initialWidthMeta.initial);

  const closeMoreMenu = () => {
    setMoreOpen(false);
    setMoreMenuPos(null);
  };

  const toggleMoreMenu = () => {
    if (moreOpen) {
      closeMoreMenu();
      return;
    }
    const btn = moreButtonRef.current;
    if (btn && typeof window !== "undefined") {
      setMoreMenuPos(computeInspectorMenuPosition(btn.getBoundingClientRect(), window.innerWidth, window.innerHeight));
    }
    setMoreOpen(true);
  };

  // Dismiss or reposition the portaled "..." menu on outside click, Escape, or viewport resize.
  useEffect(() => {
    if (!moreOpen || typeof window === "undefined") return;
    const updatePosition = () => {
      const btn = moreButtonRef.current;
      if (!btn) return;
      const height = moreMenuRef.current?.offsetHeight || 290;
      setMoreMenuPos(computeInspectorMenuPosition(btn.getBoundingClientRect(), window.innerWidth, window.innerHeight, height));
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (moreButtonRef.current?.contains(target) || moreMenuRef.current?.contains(target)) return;
      setMoreOpen(false);
      setMoreMenuPos(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMoreOpen(false);
        setMoreMenuPos(null);
      }
    };
    const rafId = window.requestAnimationFrame(updatePosition);
    window.addEventListener("resize", updatePosition);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", updatePosition);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen, panelWidth]);

  // Docked as the third column on wide screens: tell fixed overlays (the running-agents pill) how much
  // of the right edge it takes, so they float beside it instead of over its list
  const docked = Boolean(inspector?.isOpen && inspector.activeMedia);

  // On 1024–1279px narrow desktop / split-screen, temporarily fold the left sidebar to its compact 68px rail
  // while the right workbench is docked so the center reading column stays spacious (~596px+ instead of 404px).
  useEffect(() => {
    if (typeof window === "undefined" || !setSidebarYielded) return;
    const syncYield = () => {
      setSidebarYielded(shouldYieldSidebarForInspector(window.innerWidth, docked));
    };
    syncYield();
    window.addEventListener("resize", syncYield);
    return () => {
      window.removeEventListener("resize", syncYield);
      setSidebarYielded(false);
    };
  }, [docked, setSidebarYielded]);

  // Keep docked width dynamically calibrated on window resize & sidebar toggle so center pane never gets crushed.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncWidth = () => {
      const vw = window.innerWidth;
      if (vw < DESKTOP_DOCK_MIN_VIEWPORT) return;
      const target = isWideMode
        ? Math.round(vw * 0.58)
        : userResizedRef.current && preferredWidthRef.current !== null
          ? preferredWidthRef.current
          : defaultInspectorWidth(vw);
      const clamped = clampInspectorWidth(target, vw, sidebarWidth);
      setPanelWidth((prev) => (prev === clamped ? prev : clamped));
    };
    syncWidth();
    window.addEventListener("resize", syncWidth);
    return () => window.removeEventListener("resize", syncWidth);
  }, [sidebarWidth, isWideMode]);

  const inspectorMediaCount = inspector?.mediaList?.length ?? 0;
  const inspectorNextMedia = inspector?.nextMedia;
  const inspectorPrevMedia = inspector?.prevMedia;

  // Keyboard paging shortcuts when workbench is open: Alt + ArrowLeft / ArrowRight (skipped inside text inputs).
  useEffect(() => {
    if (!docked || inspectorMediaCount <= 1 || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (isEditableKeyboardTarget(event.target) || isEditableKeyboardTarget(document.activeElement)) return;
      event.preventDefault();
      if (event.key === "ArrowLeft") {
        inspectorPrevMedia?.();
      } else {
        inspectorNextMedia?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [docked, inspectorMediaCount, inspectorNextMedia, inspectorPrevMedia]);

  // Auto-scroll active artifact row into view when selection changes inside the bounded list container.
  useEffect(() => {
    if (!docked || !listOpen) return;
    const activeRowEl = activeRowRef.current;
    if (activeRowEl && typeof activeRowEl.scrollIntoView === "function") {
      activeRowEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [docked, activeMediaId, listOpen, logsOpen]);

  const handleResetWidth = useCallback(() => {
    removeSavedInspectorWidth();
    userResizedRef.current = false;
    preferredWidthRef.current = null;
    preWideStateRef.current = null;
    setIsWideMode(false);
    const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
    const nextWidth = clampInspectorWidth(defaultInspectorWidth(vw), vw, sidebarWidth);
    setPanelWidth(nextWidth);
  }, [sidebarWidth]);

  const handleToggleWideMode = useCallback(() => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
    if (!isWideMode) {
      preWideStateRef.current = {
        width: panelWidth,
        userResized: userResizedRef.current,
        preferred: preferredWidthRef.current,
      };
      setIsWideMode(true);
      setPanelWidth(clampInspectorWidth(Math.round(vw * 0.58), vw, sidebarWidth));
      return;
    }
    setIsWideMode(false);
    const previous = preWideStateRef.current;
    preWideStateRef.current = null;
    if (previous) {
      userResizedRef.current = previous.userResized;
      preferredWidthRef.current = previous.preferred;
      const restoreDesired =
        previous.userResized && previous.preferred !== null ? previous.preferred : defaultInspectorWidth(vw);
      setPanelWidth(clampInspectorWidth(restoreDesired, vw, sidebarWidth));
    } else {
      const restoreDesired =
        userResizedRef.current && preferredWidthRef.current !== null
          ? preferredWidthRef.current
          : defaultInspectorWidth(vw);
      setPanelWidth(clampInspectorWidth(restoreDesired, vw, sidebarWidth));
    }
  }, [isWideMode, panelWidth, sidebarWidth]);

  const mediaItemsForFilter = inspector?.mediaList;
  const bucketCounts = useMemo(() => {
    const counts: Record<ArtifactFilterBucket, number> = { doc: 0, image: 0, media: 0, log: 0 };
    if (!mediaItemsForFilter) return counts;
    for (const artifact of mediaItemsForFilter) {
      counts[getArtifactFilterBucket(artifact)] += 1;
    }
    return counts;
  }, [mediaItemsForFilter]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    const apply = () => {
      if (docked && window.matchMedia("(min-width: 1024px)").matches) {
        root.style.setProperty("--inspector-width", `${panelWidth}px`);
        // The center column's header no longer reaches the window's right end: Windows' buttons are over this panel's bar
        root.dataset.inspector = "docked";
      } else {
        root.style.removeProperty("--inspector-width");
        delete root.dataset.inspector;
      }
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      root.style.removeProperty("--inspector-width");
      delete root.dataset.inspector;
    };
  }, [docked, panelWidth]);

  if (!inspector || !inspector.isOpen || !inspector.activeMedia) {
    return null;
  }

  const { activeMedia, mediaList, closeInspector, selectIndex, nextMedia, prevMedia } = inspector;
  const currentIndex = mediaList.findIndex((m) => m.id === activeMedia.id);
  const resolved = resolveMediaUrl(activeMedia.url);
  const displayTitle = activeMedia.title || resolved.filename || "媒体预览";
  // A title like "回复用中文" has no extension: take the file's (the whole title came out as the "extension")
  const extOf = (name: string | null | undefined) => /\.([a-z0-9]{1,8})$/i.exec(name || "")?.[1];
  const ext = (extOf(displayTitle) ?? extOf(resolved.filename) ?? activeMedia.type).toUpperCase();
  const titleAlreadyHasExt = Boolean(ext && displayTitle.toUpperCase().endsWith(`.${ext}`));
  const showDesktopSystemShare = canUseDesktopSystemShareMenu();
  const wechatShareLabel = getShareToWeChatLabel();

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(resolved.localPath || activeMedia.url);
      setCopied(true);
      showInAppToast("已复制", resolved.localPath ? "本地文件物理路径已复制" : "媒体链接已复制");
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      logWebDiagIfUnexpected("MediaInspectorPanel:handleCopy", err);
    }
  };

  const handleRevealFolder = () => {
    const d = desktop();
    if (resolved.localPath && d && typeof d.showItemInFolder === "function") {
      d.showItemInFolder(resolved.localPath);
      showInAppToast("已在访达/资源管理器中显示", displayTitle);
    }
  };

  const handleExternalOpen = async () => {
    const d = desktop();
    if (resolved.localPath && d && typeof d.openPath === "function") {
      try {
        const err = await d.openPath(resolved.localPath);
        if (!err) {
          showInAppToast(activeMedia.type === "markdown" ? "已在系统编辑器中打开" : "已在系统程序中打开", displayTitle);
          return;
        }
      } catch (e) {
        console.warn("openPath failed", e);
      }
    }
    if (d && typeof d.openExternal === "function") {
      d.openExternal(resolved.downloadUrl || activeMedia.url);
    } else {
      window.open(resolved.downloadUrl || activeMedia.url, "_blank", "noopener,noreferrer");
    }
  };

  const handleShare = async () => {
    // Prefer HTTP(S) relay URL when localPath resides on another device (avoids memento-media:// download failure)
    const url = resolved.relayUrl || resolved.downloadUrl || activeMedia.url;
    const res = await shareMediaFile({
      url,
      localPath: resolved.localPath,
      filename: resolved.filename || displayTitle,
      title: displayTitle,
      preferWeChat: true,
    });
    if (res.ok && (res.channel === "desktop-clipboard" || res.channel === "clipboard-url")) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  // Resize drag handler (clamped dynamically so the center column always keeps >= 480px readable space)
  const handleMouseDown = (e: React.MouseEvent) => {
    isDraggingRef.current = true;
    setIsDragging(true);
    startXRef.current = e.clientX;
    startWidthRef.current = panelWidth;
    let didDrag = false;
    let latestWidth = panelWidth;

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!isDraggingRef.current) return;
      const delta = startXRef.current - moveEvent.clientX;
      if (Math.abs(delta) < 1) return;
      didDrag = true;
      const nextWidth = clampInspectorWidth(startWidthRef.current + delta, window.innerWidth, sidebarWidth);
      latestWidth = nextWidth;
      userResizedRef.current = true;
      preferredWidthRef.current = nextWidth;
      preWideStateRef.current = null;
      setIsWideMode(false);
      setPanelWidth(nextWidth);
    };

    const handleMouseUp = () => {
      isDraggingRef.current = false;
      setIsDragging(false);
      if (didDrag) {
        writeSavedInspectorWidth(latestWidth);
      }
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
    };

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
  };

  const renderPlayer = () => {
    switch (activeMedia.type) {
      case "video": {
        const subtitleCandidates = mediaList
          .filter((m) => m.url.toLowerCase().endsWith(".srt") || m.url.toLowerCase().endsWith(".vtt"))
          .map((m) => m.url);
        return (
          <VideoPlayer
            key={activeMedia.url}
            src={activeMedia.url}
            title={displayTitle}
            subtitles={subtitleCandidates.length > 0 ? subtitleCandidates : undefined}
            autoPlay
          />
        );
      }
      case "audio":
        return <AudioPlayer key={activeMedia.url} src={activeMedia.url} title={displayTitle} />;
      case "image":
        return (
          <ImagePreview
            key={activeMedia.url}
            src={activeMedia.url}
            alt={displayTitle}
            variant="stage"
          />
        );
      case "markdown":
        return (
          <MarkdownDocViewer
            key={`${activeMedia.url || activeMedia.id}_${inspector.refreshKey}`}
            item={activeMedia}
            wechatReady={wechatReady}
            studioReady={studioReady}
            wechatConfig={wechatConfig}
          />
        );
      case "presentation":
      case "spreadsheet":
      case "document":
      case "pdf":
        return <OfficeDocViewer key={`${activeMedia.url || activeMedia.id}_${inspector.refreshKey}`} item={activeMedia} />;
      default:
        return <MediaAttachmentCard key={activeMedia.url} url={activeMedia.url} title={displayTitle} />;
    }
  };

  const getItemIcon = (type: MediaItem["type"], size = 14) => {
    switch (type) {
      case "video":
        return <Icon name="video" size={size} className="text-[var(--aurora-info)]" />;
      case "audio":
        return <Icon name="music" size={size} className="text-[var(--aurora-success)]" />;
      case "image":
        return <Icon name="image" size={size} className="text-[var(--aurora-accent)]" />;
      case "markdown":
        return <Icon name="file_text" size={size} className="text-[var(--aurora-warn)]" />;
      case "subtitle":
        return <Icon name="file_text" size={size} className="text-[var(--aurora-info)]" />;
      case "presentation":
        return <Icon name="sliders" size={size} className="text-[var(--aurora-warn)]" />;
      case "spreadsheet":
        return <Icon name="layers" size={size} className="text-[var(--aurora-success)]" />;
      case "document":
        return <Icon name="file_text" size={size} className="text-[var(--aurora-info)]" />;
      case "pdf":
        return <Icon name="file_text" size={size} className="text-[var(--aurora-danger)]" />;
      default:
        return <Icon name="file_text" size={size} className="text-[var(--aurora-warn)]" />;
    }
  };

  // Pictures, video and sound sit on a dark stage; text and documents on the theme's own surface
  // (a log on black was grey on near-black in the light theme)
  const darkStage = activeMedia.type === "video" || activeMedia.type === "audio" || activeMedia.type === "image";
  const allPlayableMedia = mediaList.every((m) => isPlayableMediaType(m.type));
  const listHeading = allPlayableMedia ? "本次对话媒体清单" : "本次对话产物清单";
  const showArtifactFilters = mediaList.length >= 6;
  const effectiveFilterBucket: "all" | ArtifactFilterBucket =
    showArtifactFilters && filterBucket !== "all" && bucketCounts[filterBucket] > 0 ? filterBucket : "all";
  const normalizedQuery = showArtifactFilters ? searchQuery.trim().toLowerCase() : "";
  const isFilterActive = showArtifactFilters && (effectiveFilterBucket !== "all" || normalizedQuery.length > 0);
  const indexedList = mediaList.map((item, idx) => ({ item, idx }));
  const filteredIndexedList = isFilterActive
    ? indexedList.filter(({ item }) => {
        if (effectiveFilterBucket !== "all" && getArtifactFilterBucket(item) !== effectiveFilterBucket) {
          return false;
        }
        if (normalizedQuery.length > 0) {
          const itemName = (item.title || getFilenameFromUrl(item.url)).toLowerCase();
          const fileName = getFilenameFromUrl(item.url).toLowerCase();
          const pathText = (item.localPath || "").toLowerCase();
          return (
            itemName.includes(normalizedQuery) ||
            fileName.includes(normalizedQuery) ||
            pathText.includes(normalizedQuery)
          );
        }
        return true;
      })
    : indexedList;
  const primaryArtifacts = indexedList.filter(({ item }) => !isTransientLogArtifact(item));
  const transientLogArtifacts = indexedList.filter(({ item }) => isTransientLogArtifact(item));
  const shouldGroupLogs = !isFilterActive && primaryArtifacts.length > 0 && transientLogArtifacts.length > 0;
  const filterOptions: Array<{ key: "all" | ArtifactFilterBucket; label: string; count: number }> = [
    { key: "all", label: "全部", count: mediaList.length },
    ...(bucketCounts.doc > 0 ? [{ key: "doc" as const, label: "文档", count: bucketCounts.doc }] : []),
    ...(bucketCounts.image > 0 ? [{ key: "image" as const, label: "图片", count: bucketCounts.image }] : []),
    ...(bucketCounts.media > 0 ? [{ key: "media" as const, label: "音视频", count: bucketCounts.media }] : []),
    ...(bucketCounts.log > 0 ? [{ key: "log" as const, label: "日志", count: bucketCounts.log }] : []),
  ];

  const handleResetFilters = () => {
    setSearchQuery("");
    setFilterBucket("all");
  };

  const renderArtifactRow = (item: MediaItem, idx: number) => {
    const isCurrent = item.id === activeMedia.id;
    const itemTitle = item.title || getFilenameFromUrl(item.url);
    const itemExt = (
      /\.([a-z0-9]{1,8})$/i.exec(itemTitle)?.[1] ??
      /\.([a-z0-9]{1,8})$/i.exec(getFilenameFromUrl(item.url) || "")?.[1] ??
      item.type
    ).toUpperCase();
    const actionCopy = getArtifactActionCopy(item.type, isCurrent);

    return (
      <button
        key={item.id}
        ref={isCurrent ? activeRowRef : undefined}
        type="button"
        onClick={() => selectIndex(idx)}
        aria-current={isCurrent ? "true" : undefined}
        aria-label={`${itemTitle}（${actionCopy}）`}
        className={`group w-full h-[35px] px-2.5 rounded-lg border flex items-center gap-2 text-left transition-[background-color,border-color,color,box-shadow,transform] duration-150 active:scale-[0.985] cursor-pointer shrink-0 ${
          isCurrent
            ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border-[var(--aurora-border-strong)]"
            : "border-transparent bg-transparent text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]/75 hover:border-[var(--aurora-border)]"
        }`}
        style={isCurrent ? { boxShadow: "var(--aurora-rim-top), 0 1px 2px rgba(0, 0, 0, 0.06)" } : undefined}
      >
        <span className="shrink-0 flex items-center justify-center">
          {getItemIcon(item.type)}
        </span>
        <span className="truncate flex-1 min-w-0 text-[12px] font-medium">
          {itemTitle}
        </span>
        <span className="text-[10.5px] font-mono px-1 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] uppercase shrink-0 leading-none">
          {itemExt}
        </span>
        {isCurrent ? (
          <span className="inline-flex items-center gap-1 text-[10.5px] font-medium shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80 shrink-0" aria-hidden="true" />
            <span>{actionCopy}</span>
          </span>
        ) : (
          <span className="text-[10.5px] text-[var(--aurora-fg3)] group-hover:text-[var(--aurora-fg1)] transition-colors shrink-0">
            {actionCopy}
          </span>
        )}
      </button>
    );
  };

  return (
    <>
      {/* Mobile Backdrop: 仅在移动端抽屉模式生效，纯净暗色半透明，绝无任何模糊滤镜，桌面大屏通过 lg:hidden 彻底隐藏 */}
      <div
        className="memento-fade-in fixed inset-0 bg-black/50 z-40 transition-opacity lg:hidden"
        onClick={closeInspector}
      />

      <aside
        className={`bg-[var(--aurora-sidebar)] sm:backdrop-blur-xl border-l border-[var(--aurora-border)] ${
          isDragging ? "transition-none" : "transition-[width] duration-150"
        } select-none overflow-hidden max-lg:fixed max-lg:top-0 max-lg:right-0 max-lg:bottom-0 max-lg:z-50 max-lg:flex max-lg:flex-col max-lg:w-full max-lg:sm:w-[460px] max-lg:max-w-full max-lg:shadow-2xl max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] max-lg:pb-[calc(env(safe-area-inset-bottom,0px)+var(--memento-tabbar-inset,0px))] memento-fullscreen-panel lg:relative lg:flex lg:flex-col lg:h-full lg:shrink-0 lg:z-20 lg:w-[var(--panel-dock-width)] ${className}`}
        style={{ "--panel-dock-width": `${panelWidth}px` } as CSSProperties}
      >
        {/* Resize Handle on the left border (桌面大屏停靠模式下可见，悬停时浮现极简中性微手柄条，双击复位默认宽度) */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调节独立窗宽度，双击复位默认宽度"
          data-inspector-resizer="true"
          onMouseDown={handleMouseDown}
          onDoubleClick={handleResetWidth}
          className={`group hidden lg:flex items-center justify-center absolute left-0 top-0 bottom-0 w-2 -ml-1 cursor-col-resize z-30 transition-colors ${
            isDragging ? "bg-[var(--aurora-border-strong)]/40" : "hover:bg-[var(--aurora-chip)]/60"
          }`}
        >
          <span
            aria-hidden="true"
            className={`w-[3px] h-9 rounded-full transition-opacity duration-150 ${
              isDragging
                ? "opacity-100 bg-[var(--aurora-fg2)]"
                : "opacity-0 group-hover:opacity-100 bg-[var(--aurora-fg4)]"
            }`}
          />
        </div>

        {/* Header Bar — locked to h-11 sm:h-12 (48px) so its bottom border aligns 1:1 with Sidebar & AskTopBar */}
        {/* Solid opaque surface + relative z-20 prevents backdrop-blur stacking traps; data-window-controls clears Windows "— □ ×" */}
        <div
          data-window-controls
          className="relative z-20 h-11 sm:h-12 px-2.5 sm:px-3 border-b border-[var(--aurora-border)] bg-[var(--aurora-sidebar)] shrink-0 app-region-drag"
        >
          <div className="inspector-topbar-inner w-full h-full min-w-0 flex items-center justify-between gap-1.5">
            <div
              draggable={Boolean(resolved.localPath)}
              onDragStart={(e) => {
                if (resolved.localPath && startDesktopFileDrag(resolved.localPath)) {
                  e.preventDefault();
                }
              }}
              className={`inspectorbar-title-show items-center gap-1.5 min-w-0 flex-1 overflow-hidden ${resolved.localPath ? "app-region-no-drag cursor-grab" : ""}`}
            >
              <span className="inline-flex items-center justify-center shrink-0">
                {getItemIcon(activeMedia.type, 15)}
              </span>
              <span className="text-[13px] font-semibold text-[var(--aurora-fg1)] truncate tracking-tight">
                {displayTitle}
              </span>
              {!titleAlreadyHasExt && (
                <span className="inspectorbar-show-420 text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] uppercase shrink-0">
                  {ext}
                </span>
              )}
            </div>

            {/* Action Tools — 统一严格 32px (h-8) 高度与 aurora-btn-glass 边框风格，与中间栏 AskTopBar 1:1 对齐 */}
            <div data-inspector-actions="true" className="flex items-center gap-1 sm:gap-1.5 shrink-0 ml-auto app-region-no-drag">
              {mediaList.length > 1 && (
                <>
                  <div
                    className="inspector-pager h-8 box-border inline-flex items-center gap-0.5 px-0.5 rounded-[9px] border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] shrink-0"
                    style={{ boxShadow: "var(--aurora-rim-top), 0 1px 2px rgba(0, 0, 0, 0.06)" }}
                  >
                    <button
                      type="button"
                      onClick={prevMedia}
                      aria-label={allPlayableMedia ? "上一个媒体" : "上一个产物"}
                      className="memento-touch-target h-7 w-7 inline-flex items-center justify-center rounded-md text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
                    >
                      <Icon name="chevron_left" size={14} />
                    </button>
                    <span className="px-1 text-[11.5px] font-medium text-[var(--aurora-fg2)] tabular-nums select-none leading-none">
                      {currentIndex + 1}/{mediaList.length}
                    </span>
                    <button
                      type="button"
                      onClick={nextMedia}
                      aria-label={allPlayableMedia ? "下一个媒体" : "下一个产物"}
                      className="memento-touch-target h-7 w-7 inline-flex items-center justify-center rounded-md text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
                    >
                      <Icon name="chevron_right" size={14} />
                    </button>
                  </div>
                  <span
                    aria-hidden="true"
                    className="h-3.5 w-px bg-[var(--aurora-border)] mx-0.5 shrink-0"
                  />
                </>
              )}

              <button
                type="button"
                onClick={handleToggleWideMode}
                aria-pressed={isWideMode}
                aria-label={isWideMode ? "恢复工作台默认宽度" : "加宽阅读视窗"}
                className={`memento-touch-target inspector-action-btn hidden lg:inline-flex aurora-btn aurora-btn-sm aurora-btn-glass !p-0 h-8 w-8 items-center justify-center transition-colors cursor-pointer shrink-0 ${
                  isWideMode ? "!text-[var(--aurora-nav-active-fg)] !bg-[var(--aurora-nav-active-bg)]" : "!text-[var(--aurora-fg2)]"
                }`}
              >
                <Icon name={isWideMode ? "minimize" : "maximize"} size={14} />
              </button>

              <button
                type="button"
                onClick={() => void handleShare()}
                aria-label={wechatShareLabel}
                className="memento-touch-target inspector-action-btn inspectorbar-show-340 aurora-btn aurora-btn-sm aurora-btn-glass !p-0 h-8 w-8 items-center justify-center text-[#058240] dark:text-[#07C160] hover:bg-[#07C160]/12 transition-colors cursor-pointer shrink-0"
              >
                <SiWechat className="w-3.5 h-3.5" />
              </button>

              {/* 统一「更多操作与工作台插件」菜单（经 Portal 挂到 document.body，彻底杜绝被下方视图层叠穿透） */}
              <button
                ref={moreButtonRef}
                type="button"
                onClick={toggleMoreMenu}
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                className={`memento-touch-target inspector-action-btn aurora-btn aurora-btn-sm aurora-btn-glass !p-0 h-8 w-8 inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                  moreOpen ? "!text-[var(--aurora-nav-active-fg)] !bg-[var(--aurora-nav-active-bg)]" : "!text-[var(--aurora-fg2)]"
                }`}
              >
                <Icon name="more" size={14} />
              </button>

              <button
                type="button"
                onClick={closeInspector}
                aria-label="关闭工作台视窗"
                className="memento-touch-target inspector-action-btn aurora-btn aurora-btn-sm aurora-btn-glass !p-0 h-8 w-8 inline-flex items-center justify-center !text-[var(--aurora-fg2)] hover:!text-[var(--aurora-danger)] hover:!bg-[var(--aurora-danger-soft)] hover:!border-[var(--aurora-danger)]/30 transition-colors shrink-0 cursor-pointer"
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          </div>
        </div>

        {/* Portaled "..." action menu rendered directly on document.body at z-[100001] */}
        {moreOpen &&
          moreMenuPos &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={moreMenuRef}
              role="menu"
              aria-label="工作台更多操作"
              className="memento-popover-solid memento-pop-in app-region-no-drag fixed z-[100001] py-1.5 rounded-xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] flex flex-col gap-0.5 text-xs text-[var(--aurora-fg1)]"
              style={{
                top: moreMenuPos.top,
                left: moreMenuPos.left,
                width: moreMenuPos.width,
                background: "var(--aurora-surface-solid)",
                transformOrigin: "top right",
              }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  inspector.refreshActiveMedia();
                  showInAppToast("已刷新", "正在重新加载最新文件内容");
                }}
                className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                <Icon name="refresh" size={14} className="text-[var(--aurora-fg3)] shrink-0" />
                <span>刷新最新内容</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  handleCopy();
                }}
                className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                {copied ? (
                  <Icon name="check" size={14} className="text-[var(--aurora-success)] shrink-0" />
                ) : (
                  <Icon name="copy" size={14} className="text-[var(--aurora-fg3)] shrink-0" />
                )}
                <span>{copied ? "已复制" : resolved.localPath ? "复制本地路径" : "复制访问链接"}</span>
              </button>

              {resolved.localPath && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    handleRevealFolder();
                  }}
                  className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
                >
                  <Icon name="folder" size={14} className="text-[var(--aurora-fg3)] shrink-0" />
                  <span>{isPlayableMediaType(activeMedia.type) || activeMedia.type === "image" ? "在文件夹中定位原片" : "在文件夹中定位"}</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  void handleShare();
                }}
                className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                <SiWechat className="w-3.5 h-3.5 text-[#058240] dark:text-[#07C160] shrink-0" />
                <span>{wechatShareLabel}</span>
              </button>

              {/* macOS 专属原生 ShareMenu（隔空投送/邮件/信息等）；Windows/Linux 不显示以避免与「发给微信」重叠 */}
              {showDesktopSystemShare && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    void openSystemShareForFile({
                      localPath: resolved.localPath,
                      url: resolved.relayUrl || resolved.downloadUrl || activeMedia.url,
                      filename: resolved.filename || displayTitle,
                      title: displayTitle,
                    });
                  }}
                  className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
                >
                  <Icon name="share" size={14} className="text-[var(--aurora-fg3)] shrink-0" />
                  <span>系统分享（隔空投送等）</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  handleExternalOpen();
                }}
                className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                <Icon name="external_link" size={14} className="text-[var(--aurora-fg3)] shrink-0" />
                <span>{resolved.localPath ? "在系统应用中打开" : "新标签独立打开"}</span>
              </button>

              {studioReady && (
                <>
                  <div className="my-1 border-t border-[var(--aurora-border)]" />
                  <div className="px-3 pt-1 pb-0.5 text-[10.5px] font-medium text-[var(--aurora-fg4)]">
                    工作台插件
                  </div>
                  <Link
                    href="/studio"
                    role="menuitem"
                    onClick={() => setMoreOpen(false)}
                    className="mx-1.5 px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 hover:bg-[var(--aurora-chip)] transition-colors text-[var(--aurora-accent)] font-medium"
                    style={{ textDecoration: "none" }}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon name="film" size={14} className="shrink-0" />
                      <span>打开 AI 演播台</span>
                    </span>
                  </Link>
                </>
              )}
            </div>,
            document.body,
          )}

        {/* Scrollable Main Content */}
        <div className="flex-1 overflow-y-auto px-3 sm:px-3.5 py-3 space-y-3">
          {/* Main Media Player Viewport */}
          <div
            className={`w-full rounded-xl overflow-hidden border border-[var(--aurora-border-strong)] ${
              activeMedia.type === "image" ? "flex items-center justify-center " : ""
            }${darkStage ? "bg-black/85 shadow-md" : "bg-[var(--aurora-surface-solid)]"}`}
            style={darkStage ? undefined : { boxShadow: "var(--aurora-rim-top)" }}
          >
            {renderPlayer()}
          </div>

          {/* Collapsible conversation artifact / media list */}
          {mediaList.length > 1 && (
            <div className="pt-2 border-t border-[var(--aurora-border)]">
              <button
                type="button"
                onClick={() => setListOpen((prev) => !prev)}
                aria-expanded={listOpen}
                aria-label={listOpen ? `收起${listHeading}` : `展开${listHeading}`}
                className="w-full flex items-center justify-between gap-2 px-1.5 py-1.5 rounded-lg hover:bg-[var(--aurora-chip)]/60 transition-colors cursor-pointer text-left"
              >
                <span className="text-xs font-semibold text-[var(--aurora-fg1)] truncate">
                  {listHeading}
                </span>
                <span className="inline-flex items-center gap-1.5 shrink-0">
                  <span className="px-1.5 py-0.5 rounded-md border border-[var(--aurora-border)] text-[10.5px] font-mono tabular-nums bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] leading-none">
                    {isFilterActive ? `${filteredIndexedList.length}/${mediaList.length}` : mediaList.length}
                  </span>
                  <Icon
                    name={listOpen ? "chevron_up" : "chevron_down"}
                    size={13}
                    className="text-[var(--aurora-fg3)] shrink-0"
                  />
                </span>
              </button>

              {listOpen && (
                <div className="mt-1.5 space-y-2">
                  {showArtifactFilters && (
                    <div className="space-y-1.5">
                      <div
                        className="h-8 px-2 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex items-center gap-1.5 focus-within:border-[var(--aurora-border-strong)] transition-colors"
                        style={{ boxShadow: "var(--aurora-inset-shadow, none)" }}
                      >
                        <Icon name="search" size={13} className="text-[var(--aurora-fg3)] shrink-0" />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder="筛选产物文件名…"
                          aria-label="筛选产物文件名"
                          data-compact-filter="1"
                          className="flex-1 min-w-0 bg-transparent text-[12px] text-[var(--aurora-fg1)] placeholder:text-[var(--aurora-fg4)] outline-none border-0"
                        />
                        {searchQuery.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setSearchQuery("")}
                            aria-label="清空产物搜索"
                            className="memento-touch-target inline-flex items-center justify-center w-5 h-5 rounded text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-95 cursor-pointer shrink-0"
                          >
                            <Icon name="close" size={12} />
                          </button>
                        )}
                      </div>

                      <div
                        role="group"
                        aria-label="按产物类型筛选"
                        className="memento-segmented-track w-full flex-wrap"
                      >
                        {filterOptions.map((option) => {
                          const isSelected = effectiveFilterBucket === option.key;
                          return (
                            <button
                              key={option.key}
                              type="button"
                              aria-pressed={isSelected}
                              data-filter-bucket={option.key}
                              onClick={() => setFilterBucket(option.key)}
                              className="memento-segmented-pill !px-2 !py-1 !text-[11px] !gap-1 shrink-0"
                            >
                              <span>{option.label}</span>
                              <span className="tabular-nums text-[10.5px] opacity-75">{option.count}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {isFilterActive && filteredIndexedList.length === 0 ? (
                    <div
                      data-artifact-empty="true"
                      className="py-5 px-3 rounded-lg border border-dashed border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-center space-y-2"
                    >
                      <div className="text-[12px] text-[var(--aurora-fg3)]">未找到匹配的产物</div>
                      <button
                        type="button"
                        onClick={handleResetFilters}
                        className="aurora-btn aurora-btn-sm aurora-btn-glass !h-7 !min-h-0 !px-2.5 !text-[11.5px] cursor-pointer"
                      >
                        重置筛选
                      </button>
                    </div>
                  ) : (
                    <div
                      data-artifact-list-scroll="true"
                      className="max-h-[260px] overflow-y-auto pr-0.5 flex flex-col gap-1"
                    >
                      {shouldGroupLogs ? (
                        <>
                          {primaryArtifacts.map(({ item, idx }) => renderArtifactRow(item, idx))}
                          <div className="mt-1 pt-1 border-t border-[var(--aurora-border)]/70">
                            <button
                              type="button"
                              onClick={() => setLogsOpen((prev) => !prev)}
                              aria-expanded={logsOpen}
                              aria-label={
                                logsOpen
                                  ? `收起运行日志 (${transientLogArtifacts.length})`
                                  : `展开运行日志 (${transientLogArtifacts.length})`
                              }
                              className="w-full h-[30px] px-2 rounded-lg flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]/50 transition-colors cursor-pointer"
                            >
                              <span className="inline-flex items-center gap-1.5 min-w-0">
                                <Icon name="terminal" size={12} className="shrink-0" />
                                <span className="truncate tabular-nums">运行日志 ({transientLogArtifacts.length})</span>
                              </span>
                              <Icon
                                name={logsOpen ? "chevron_up" : "chevron_down"}
                                size={12}
                                className="shrink-0"
                              />
                            </button>
                            {logsOpen && (
                              <div className="mt-1 flex flex-col gap-1">
                                {transientLogArtifacts.map(({ item, idx }) => renderArtifactRow(item, idx))}
                              </div>
                            )}
                          </div>
                        </>
                      ) : (
                        filteredIndexedList.map(({ item, idx }) => renderArtifactRow(item, idx))
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Compact local path strip */}
          {resolved.localPath && (
            <div className="rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-2.5 py-1.5 text-[11px] text-[var(--aurora-fg3)]">
              <div className={`flex ${pathExpanded ? "items-start" : "items-center"} gap-1.5 min-w-0`}>
                <Icon
                  name="folder"
                  size={12}
                  className={`text-[var(--aurora-fg3)] shrink-0 ${pathExpanded ? "mt-0.5" : ""}`}
                />
                <span
                  className={`flex-1 min-w-0 font-mono text-[10.5px] text-[var(--aurora-fg2)] select-text ${
                    pathExpanded ? "break-all leading-relaxed" : "truncate"
                  }`}
                >
                  {resolved.localPath}
                </span>
                <button
                  type="button"
                  onClick={() => setPathExpanded((prev) => !prev)}
                  aria-expanded={pathExpanded}
                  aria-label={pathExpanded ? "收起完整路径" : "展开完整路径"}
                  className="memento-touch-target inline-flex items-center justify-center w-6 h-6 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-95 shrink-0 cursor-pointer"
                >
                  <Icon name={pathExpanded ? "chevron_up" : "chevron_down"} size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  aria-label={copied ? "已复制本地路径" : "复制本地路径"}
                  className="memento-touch-target inline-flex items-center justify-center w-6 h-6 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-95 shrink-0 cursor-pointer"
                >
                  {copied ? (
                    <Icon name="check" size={12} className="text-[var(--aurora-success)]" />
                  ) : (
                    <Icon name="copy" size={12} />
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
