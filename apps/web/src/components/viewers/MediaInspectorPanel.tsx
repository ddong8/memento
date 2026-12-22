"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import React, { useEffect, useRef, useState, type CSSProperties } from "react";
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
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    if (typeof window === "undefined") return 440;
    const vw = window.innerWidth;
    const initialSidebar = shouldYieldSidebarForInspector(vw, true) || sidebarCollapsed
      ? SIDEBAR_COLLAPSED_WIDTH
      : SIDEBAR_EXPANDED_WIDTH;
    return clampInspectorWidth(defaultInspectorWidth(vw), vw, initialSidebar);
  });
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
  if (activeMediaId !== prevActiveMediaId) {
    setPrevActiveMediaId(activeMediaId);
    if (activeMediaIsTransientLog) {
      setLogsOpen(true);
    }
  }
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef<boolean>(false);
  const userResizedRef = useRef<boolean>(false);
  const preferredWidthRef = useRef<number | null>(null);
  const startXRef = useRef<number>(0);
  const startWidthRef = useRef<number>(440);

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
      const target =
        userResizedRef.current && preferredWidthRef.current !== null
          ? preferredWidthRef.current
          : defaultInspectorWidth(vw);
      const clamped = clampInspectorWidth(target, vw, sidebarWidth);
      setPanelWidth((prev) => (prev === clamped ? prev : clamped));
    };
    syncWidth();
    window.addEventListener("resize", syncWidth);
    return () => window.removeEventListener("resize", syncWidth);
  }, [sidebarWidth]);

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

    const handleMouseMove = (moveEvent: MouseEvent) => {
      if (!isDraggingRef.current) return;
      const delta = startXRef.current - moveEvent.clientX;
      const nextWidth = clampInspectorWidth(startWidthRef.current + delta, window.innerWidth, sidebarWidth);
      userResizedRef.current = true;
      preferredWidthRef.current = nextWidth;
      setPanelWidth(nextWidth);
    };

    const handleMouseUp = () => {
      isDraggingRef.current = false;
      setIsDragging(false);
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

  const getItemIcon = (type: MediaItem["type"]) => {
    switch (type) {
      case "video":
        return <Icon name="video" size={14} className="text-sky-400" />;
      case "audio":
        return <Icon name="music" size={14} className="text-emerald-400" />;
      case "image":
        return <Icon name="image" size={14} className="text-sky-500" />;
      case "markdown":
        return <Icon name="file_text" size={14} className="text-amber-400" />;
      case "subtitle":
        return <Icon name="file_text" size={14} className="text-[var(--aurora-info)]" />;
      case "presentation":
        return <Icon name="sliders" size={14} className="text-orange-400" />;
      case "spreadsheet":
        return <Icon name="layers" size={14} className="text-emerald-400" />;
      case "document":
        return <Icon name="file_text" size={14} className="text-blue-400" />;
      case "pdf":
        return <Icon name="file_text" size={14} className="text-rose-400" />;
      default:
        return <Icon name="file_text" size={14} className="text-amber-400" />;
    }
  };

  // Pictures, video and sound sit on a dark stage; text and documents on the theme's own surface
  // (a log on black was grey on near-black in the light theme)
  const darkStage = activeMedia.type === "video" || activeMedia.type === "audio" || activeMedia.type === "image";
  const allPlayableMedia = mediaList.every((m) => isPlayableMediaType(m.type));
  const listHeading = allPlayableMedia ? "本次对话媒体清单" : "本次对话产物清单";
  const indexedList = mediaList.map((item, idx) => ({ item, idx }));
  const primaryArtifacts = indexedList.filter(({ item }) => !isTransientLogArtifact(item));
  const transientLogArtifacts = indexedList.filter(({ item }) => isTransientLogArtifact(item));
  const shouldGroupLogs = primaryArtifacts.length > 0 && transientLogArtifacts.length > 0;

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
        type="button"
        onClick={() => selectIndex(idx)}
        aria-current={isCurrent ? "true" : undefined}
        aria-label={`${itemTitle}（${actionCopy}）`}
        className={`group w-full h-[35px] px-2.5 rounded-lg border flex items-center gap-2 text-left transition-[background-color,border-color,color,box-shadow] duration-150 cursor-pointer ${
          isCurrent
            ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] border-[var(--aurora-border-strong)]"
            : "border-transparent bg-transparent text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]/75 hover:border-[var(--aurora-border)]"
        }`}
        style={isCurrent ? { boxShadow: "var(--aurora-rim-top), 0 1px 2px rgba(15, 23, 42, 0.06)" } : undefined}
      >
        <span className="shrink-0 flex items-center justify-center">
          {getItemIcon(item.type)}
        </span>
        <span className="truncate flex-1 min-w-0 text-[12px] font-medium">
          {itemTitle}
        </span>
        <span className="text-[10px] font-mono px-1 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] uppercase shrink-0 leading-none">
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
        className="fixed inset-0 bg-black/50 z-40 transition-opacity lg:hidden"
        onClick={closeInspector}
      />

      <aside
        className={`bg-[var(--aurora-sidebar)] sm:backdrop-blur-xl border-l border-[var(--aurora-border)] ${
          isDragging ? "transition-none" : "transition-[width] duration-150"
        } select-none overflow-hidden max-lg:fixed max-lg:top-0 max-lg:right-0 max-lg:bottom-0 max-lg:z-50 max-lg:flex max-lg:flex-col max-lg:w-full max-lg:sm:w-[460px] max-lg:max-w-full max-lg:shadow-2xl max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] max-lg:pb-[calc(env(safe-area-inset-bottom,0px)+var(--memento-tabbar-inset,0px))] memento-fullscreen-panel lg:relative lg:flex lg:flex-col lg:h-full lg:shrink-0 lg:z-20 lg:w-[var(--panel-dock-width)] ${className}`}
        style={{ "--panel-dock-width": `${panelWidth}px` } as CSSProperties}
      >
        {/* Resize Handle on the left border (桌面大屏停靠模式下可见，悬停时浮现极光指示线) */}
        <div
          onMouseDown={handleMouseDown}
          aria-label="拖拽调节独立窗宽度"
          className="hidden lg:block absolute left-0 top-0 bottom-0 w-1.5 -ml-0.5 cursor-col-resize hover:bg-[var(--aurora-accent)]/60 active:bg-[var(--aurora-accent)] transition-colors z-30"
        />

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
              <span className="flex items-center justify-center w-6 h-6 rounded-md bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg2)] shrink-0">
                {getItemIcon(activeMedia.type)}
              </span>
              <span className="text-[13px] font-semibold text-[var(--aurora-fg1)] truncate tracking-tight">
                {displayTitle}
              </span>
              {!titleAlreadyHasExt && (
                <span className="inspectorbar-show-420 text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] uppercase shrink-0">
                  {ext}
                </span>
              )}
            </div>

            {/* Action Tools — 统一严格 32px (h-8) 高度与 aurora-btn-glass 边框风格，与中间栏 AskTopBar 1:1 对齐 */}
            <div data-inspector-actions="true" className="flex items-center gap-1 sm:gap-1.5 shrink-0 ml-auto app-region-no-drag">
              {mediaList.length > 1 && (
                <div
                  className="inspector-pager h-8 box-border inline-flex items-center gap-0.5 px-0.5 rounded-[9px] border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] shrink-0"
                  style={{ boxShadow: "var(--aurora-rim-top), 0 1px 2px rgba(15, 23, 42, 0.06)" }}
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
              )}

              <button
                type="button"
                onClick={() => void handleShare()}
                aria-label={wechatShareLabel}
                className="memento-touch-target inspector-action-btn inspectorbar-show-340 aurora-btn aurora-btn-sm aurora-btn-glass !p-0 h-8 w-8 items-center justify-center text-[#07C160] hover:bg-[#07C160]/12 transition-colors cursor-pointer shrink-0"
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
                className="memento-touch-target inspector-action-btn aurora-btn aurora-btn-sm aurora-btn-glass !p-0 h-8 w-8 inline-flex items-center justify-center !text-[var(--aurora-fg2)] hover:!text-red-500 hover:!bg-red-500/10 hover:!border-red-500/30 transition-colors shrink-0 cursor-pointer"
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
                  <Icon name="check" size={14} className="text-emerald-500 shrink-0" />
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
                <SiWechat className="w-3.5 h-3.5 text-[#07C160] shrink-0" />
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
                  <div className="px-3 pt-1 pb-0.5 text-[10px] font-medium text-[var(--aurora-fg4)]">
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
                    {mediaList.length}
                  </span>
                  <Icon
                    name={listOpen ? "chevron_up" : "chevron_down"}
                    size={13}
                    className="text-[var(--aurora-fg3)] shrink-0"
                  />
                </span>
              </button>

              {listOpen && (
                <div className="mt-1.5 flex flex-col gap-1">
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
                    indexedList.map(({ item, idx }) => renderArtifactRow(item, idx))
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
                  className="inline-flex items-center justify-center w-6 h-6 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors shrink-0 cursor-pointer"
                >
                  <Icon name={pathExpanded ? "chevron_up" : "chevron_down"} size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  aria-label={copied ? "已复制本地路径" : "复制本地路径"}
                  className="inline-flex items-center justify-center w-6 h-6 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors shrink-0 cursor-pointer"
                >
                  {copied ? (
                    <Icon name="check" size={12} className="text-emerald-500" />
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
