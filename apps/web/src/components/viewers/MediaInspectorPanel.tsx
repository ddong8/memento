"use client";

import Link from "next/link";
import React, { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  FiCheck,
  FiChevronLeft,
  FiChevronRight,
  FiCopy,
  FiExternalLink,
  FiFileText,
  FiFilm,
  FiFolder,
  FiImage,
  FiLayers,
  FiMaximize2,
  FiMinimize2,
  FiMoreHorizontal,
  FiMusic,
  FiRefreshCw,
  FiRotateCw,
  FiShare2,
  FiSliders,
  FiVideo,
  FiX,
} from "react-icons/fi";
import { SiWechat } from "react-icons/si";
import { useLandscapeFullscreen } from "@/hooks/useLandscapeFullscreen";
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
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { usePlugins } from "@/lib/plugins-context";
import { useSidebar } from "@/lib/sidebar-context";
import { MarkdownDocViewer } from "./MarkdownDocViewer";
import { useMediaInspector, type MediaItem } from "./MediaInspectorContext";
import { AudioPlayer, ImagePreview, MediaAttachmentCard, VideoPlayer } from "./MediaPreview";
import { getFilenameFromUrl, resolveMediaUrl } from "./media-utils";
import { OfficeDocViewer } from "./OfficeDocViewer";
import type { WeChatPluginConfig } from "./WeChatPublishModal";

export interface InspectorMenuPosition {
  top: number;
  left: number;
  width: number;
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
  const [isExpandedFull, setIsExpandedFull] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [moreOpen, setMoreOpen] = useState<boolean>(false);
  const [moreMenuPos, setMoreMenuPos] = useState<InspectorMenuPosition | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef<boolean>(false);
  const userResizedRef = useRef<boolean>(false);
  const preferredWidthRef = useRef<number | null>(null);
  const startXRef = useRef<number>(0);
  const startWidthRef = useRef<number>(440);

  const {
    isLandscape,
    toggleLandscape,
    resetLandscape,
    landscapeStyle,
  } = useLandscapeFullscreen({
    zIndex: 99999,
    onToggle: (next) => {
      if (next) setIsExpandedFull(true);
      showInAppToast(next ? "已切换为横屏放映" : "已切换为竖屏模式", "16:9 沉浸满屏查看");
    },
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (isExpandedFull) {
      const orig = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = orig;
      };
    }
  }, [isExpandedFull]);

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
  }, [moreOpen, panelWidth, isExpandedFull]);

  // Docked as the third column on wide screens: tell fixed overlays (the running-agents pill) how much
  // of the right edge it takes, so they float beside it instead of over its list
  const docked = Boolean(inspector?.isOpen && inspector.activeMedia) && !isExpandedFull;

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
    } catch {
      // ignore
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
            fullScreen={isExpandedFull}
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
        return <FiVideo className="w-3.5 h-3.5 text-sky-400" />;
      case "audio":
        return <FiMusic className="w-3.5 h-3.5 text-emerald-400" />;
      case "image":
        return <FiImage className="w-3.5 h-3.5 text-purple-400" />;
      case "markdown":
        return <FiFileText className="w-3.5 h-3.5 text-amber-400" />;
      case "subtitle":
        return <FiFileText className="w-3.5 h-3.5 text-indigo-400" />;
      case "presentation":
        return <FiSliders className="w-3.5 h-3.5 text-orange-400" />;
      case "spreadsheet":
        return <FiLayers className="w-3.5 h-3.5 text-emerald-400" />;
      case "document":
        return <FiFileText className="w-3.5 h-3.5 text-blue-400" />;
      case "pdf":
        return <FiFileText className="w-3.5 h-3.5 text-rose-400" />;
      default:
        return <FiFileText className="w-3.5 h-3.5 text-amber-400" />;
    }
  };

  // Pictures, video and sound sit on a dark stage; text and documents on the theme's own surface
  // (a log on black was grey on near-black in the light theme)
  const darkStage = activeMedia.type === "video" || activeMedia.type === "audio" || activeMedia.type === "image";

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
        } select-none overflow-hidden
          ${
            isExpandedFull
              ? "fixed inset-0 z-[99999] w-screen h-[100dvh] max-w-none max-h-none pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] m-0 rounded-none border-0 bg-black flex flex-col"
              : "max-lg:fixed max-lg:top-0 max-lg:right-0 max-lg:bottom-0 max-lg:z-50 max-lg:flex max-lg:flex-col max-lg:w-full max-lg:sm:w-[460px] max-lg:max-w-full max-lg:shadow-2xl max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] max-lg:pb-[calc(env(safe-area-inset-bottom,0px)+var(--memento-tabbar-inset,0px))] memento-fullscreen-panel lg:relative lg:flex lg:flex-col lg:h-full lg:shrink-0 lg:z-20 lg:w-[var(--panel-dock-width)]"
          }
          ${className}`}
        style={{
          ...(isExpandedFull
            ? landscapeStyle ?? {
                position: "fixed",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                width: "100vw",
                height: "100dvh",
                zIndex: 99999,
              }
            : ({ "--panel-dock-width": `${panelWidth}px` } as CSSProperties)),
        }}
      >
        {/* Resize Handle on the left border (桌面大屏停靠模式下可见，悬停时浮现极光指示线) */}
        {!isExpandedFull && (
          <div
            onMouseDown={handleMouseDown}
            title="拖拽调节独立窗宽度"
            className="hidden lg:block absolute left-0 top-0 bottom-0 w-1.5 -ml-0.5 cursor-col-resize hover:bg-[var(--aurora-accent)]/60 active:bg-[var(--aurora-accent)] transition-colors z-30"
          />
        )}

        {/* Header Bar — locked to h-11 sm:h-12 (48px) so its bottom border aligns 1:1 with Sidebar & AskTopBar */}
        {/* Solid opaque surface + relative z-20 prevents backdrop-blur stacking traps; data-window-controls clears Windows "— □ ×" */}
        <div
          data-window-controls
          className="relative z-20 h-11 sm:h-12 px-2.5 sm:px-3 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shrink-0 app-region-drag"
        >
          <div className="inspector-topbar-inner w-full h-full min-w-0 flex items-center justify-between gap-1.5">
            <div
              draggable={Boolean(resolved.localPath)}
              onDragStart={(e) => {
                if (resolved.localPath && startDesktopFileDrag(resolved.localPath)) {
                  e.preventDefault();
                }
              }}
              className={`flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden ${resolved.localPath ? "app-region-no-drag cursor-grab" : ""}`}
              title={resolved.localPath ? `${displayTitle}（按住可直接拖进微信聊天窗口）` : displayTitle}
            >
              <span className="flex items-center justify-center w-6 h-6 rounded-md bg-[var(--aurora-accent-soft)] border border-[var(--aurora-border)] text-[var(--aurora-accent)] shrink-0">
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

            {/* Action Tools — 统一 32px (h-8) 控件高度，与主顶栏对齐；窄分栏时确保文件名始终可读 */}
            <div className="flex items-center gap-1 shrink-0 app-region-no-drag">
              {mediaList.length > 1 && (
                <div className="min-h-9 flex items-center gap-0.5 px-0.5 bg-[var(--aurora-chip)] rounded-lg border border-[var(--aurora-border)] shrink-0">
                  <button
                    type="button"
                    onClick={prevMedia}
                    aria-label="上一个媒体"
                    className="h-9 w-9 inline-flex items-center justify-center rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] transition-colors cursor-pointer"
                  >
                    <FiChevronLeft className="w-4 h-4" />
                  </button>
                  <span className="px-0.5 text-[11px] font-medium text-[var(--aurora-fg2)] tabular-nums select-none">
                    {currentIndex + 1}/{mediaList.length}
                  </span>
                  <button
                    type="button"
                    onClick={nextMedia}
                    aria-label="下一个媒体"
                    className="h-9 w-9 inline-flex items-center justify-center rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] transition-colors cursor-pointer"
                  >
                    <FiChevronRight className="w-4 h-4" />
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={() => void handleShare()}
                aria-label={wechatShareLabel}
                title={resolved.localPath ? "发给微信（复制真实文件并打开微信）" : wechatShareLabel}
                className="inspectorbar-show-340 h-8 w-8 items-center justify-center rounded-lg text-[#07C160] hover:bg-[#07C160]/12 transition-colors cursor-pointer shrink-0"
              >
                <SiWechat className="w-4 h-4" />
              </button>

              {/* 统一「更多操作与工作台插件」菜单（经 Portal 挂到 document.body，彻底杜绝被下方视图层叠穿透） */}
              <button
                ref={moreButtonRef}
                type="button"
                onClick={toggleMoreMenu}
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                className={`h-8 w-8 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer shrink-0 ${
                  moreOpen
                    ? "text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)]"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <FiMoreHorizontal className="w-4 h-4" />
              </button>

              {/* 手机/横屏满屏旋转 */}
              <button
                type="button"
                onClick={toggleLandscape}
                aria-label={isLandscape ? "还原竖屏" : "横屏全屏旋转"}
                className={`sm:hidden h-8 w-8 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer shrink-0 ${
                  isLandscape
                    ? "text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] font-semibold"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <FiRotateCw className={`w-3.5 h-3.5 transition-transform duration-300 ${isLandscape ? "rotate-90 text-[var(--aurora-accent)]" : ""}`} />
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsExpandedFull((v) => {
                    const next = !v;
                    if (!next) resetLandscape();
                    triggerHapticFeedback();
                    showInAppToast(next ? "已进入全屏视窗" : "已还原视窗", "全屏沉浸预览");
                    return next;
                  });
                }}
                aria-label={isExpandedFull ? "还原视窗" : "全屏放映"}
                className={`h-8 w-8 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer shrink-0 ${
                  isExpandedFull
                    ? "text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] font-semibold"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                {isExpandedFull ? <FiMinimize2 className="w-3.5 h-3.5" /> : <FiMaximize2 className="w-3.5 h-3.5" />}
              </button>

              <button
                type="button"
                onClick={closeInspector}
                aria-label="关闭工作台视窗"
                className="h-8 w-8 inline-flex items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0 cursor-pointer"
              >
                <FiX className="w-4 h-4" />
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
              className="memento-popover-solid app-region-no-drag fixed z-[100001] py-1.5 rounded-xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] shadow-2xl flex flex-col text-xs text-[var(--aurora-fg1)]"
              style={{
                top: moreMenuPos.top,
                left: moreMenuPos.left,
                width: moreMenuPos.width,
                background: "var(--aurora-surface-solid)",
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
                className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                <FiRefreshCw className="w-3.5 h-3.5 text-[var(--aurora-fg3)] shrink-0" />
                <span>刷新最新内容</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  handleCopy();
                }}
                className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                {copied ? (
                  <FiCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                ) : (
                  <FiCopy className="w-3.5 h-3.5 text-[var(--aurora-fg3)] shrink-0" />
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
                  className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
                >
                  <FiFolder className="w-3.5 h-3.5 text-[var(--aurora-fg3)] shrink-0" />
                  <span>{activeMedia.type === "markdown" ? "在文件夹中定位" : "在文件夹中定位原片"}</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMoreOpen(false);
                  void handleShare();
                }}
                className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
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
                  className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
                >
                  <FiShare2 className="w-3.5 h-3.5 text-[var(--aurora-fg3)] shrink-0" />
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
                className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
              >
                <FiExternalLink className="w-3.5 h-3.5 text-[var(--aurora-fg3)] shrink-0" />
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
                    className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-[var(--aurora-chip)] transition-colors text-[var(--aurora-accent)] font-medium"
                    style={{ textDecoration: "none" }}
                  >
                    <span className="flex items-center gap-2.5">
                      <FiFilm className="w-3.5 h-3.5 shrink-0" />
                      <span>打开 AI 演播台</span>
                    </span>
                  </Link>
                </>
              )}
            </div>,
            document.body,
          )}

        {/* Scrollable Main Content */}
        <div
          className={`flex-1 overflow-y-auto ${
            isExpandedFull
              ? `p-0 space-y-0 flex flex-col min-h-0 ${darkStage ? "bg-black" : "bg-[var(--aurora-surface-solid)]"}`
              : "px-3 sm:px-3.5 py-3 space-y-3"
          }`}
        >
          {/* Main Media Player Viewport */}
          <div
            className={`w-full ${
              isExpandedFull
                ? `flex-1 h-full min-h-0 rounded-none border-0 flex flex-col ${activeMedia.type === "image" ? "items-center " : ""}justify-center ${darkStage ? "bg-black" : "bg-[var(--aurora-surface-solid)]"}`
                : `rounded-xl overflow-hidden border border-[var(--aurora-border)] ${activeMedia.type === "image" ? "flex items-center justify-center " : ""}${darkStage ? "bg-black/85 shadow-md" : "bg-[var(--aurora-surface-solid)]"}`
            }`}
          >
            {renderPlayer()}
          </div>

          {/* If there are multiple media items in this conversation (e.g. 2 videos or more), show Media Playlist */}
          {!isExpandedFull && mediaList.length > 1 && (
            <div className="mt-4 pt-3 border-t border-[var(--aurora-border)]">
              <div className="flex items-center justify-between mb-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--aurora-fg1)]">
                  <span>本次对话媒体清单</span>
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] font-mono">
                    {mediaList.length}
                  </span>
                </div>
                <span className="text-[11px] text-[var(--aurora-fg3)]">点击任一切换播放</span>
              </div>

              <div className="grid grid-cols-1 gap-2">
                {mediaList.map((item, idx) => {
                  const isCurrent = item.id === activeMedia.id;
                  const itemTitle = item.title || getFilenameFromUrl(item.url);
                  const itemExt = (/\.([a-z0-9]{1,8})$/i.exec(itemTitle)?.[1] ?? /\.([a-z0-9]{1,8})$/i.exec(getFilenameFromUrl(item.url) || "")?.[1] ?? item.type).toUpperCase();

                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => selectIndex(idx)}
                      className={`w-full flex items-center justify-between p-2.5 rounded-xl text-left border transition-all ${
                        isCurrent
                          ? "border-[var(--aurora-accent)] bg-[var(--aurora-accent)]/10 shadow-sm shadow-[var(--aurora-accent)]/10"
                          : "border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 hover:bg-[var(--aurora-chip)] hover:border-[var(--aurora-border-strong)]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0 pr-2">
                        <span
                          className={`w-6 h-6 rounded-lg flex items-center justify-center text-xs shrink-0 ${
                            isCurrent
                              ? "bg-[var(--aurora-accent)] text-white"
                              : "bg-[var(--aurora-surface)] text-[var(--aurora-fg3)]"
                          }`}
                        >
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <div className={`text-xs font-medium truncate ${isCurrent ? "text-[var(--aurora-accent)]" : "text-[var(--aurora-fg1)]"}`}>
                            {itemTitle}
                          </div>
                          <div className="text-[10px] text-[var(--aurora-fg3)] font-mono flex items-center gap-1.5 mt-0.5">
                            <span>{itemExt}</span>
                            {item.localPath && <span className="truncate opacity-60">· 本地文件</span>}
                          </div>
                        </div>
                      </div>
                      <div className="shrink-0 flex items-center">
                        {isCurrent ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] animate-pulse">
                            播放中
                          </span>
                        ) : (
                          <span className="text-[11px] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]">
                            播放
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Detailed Info Card */}
          {!isExpandedFull && resolved.localPath && (
            <div className="p-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-[11px] text-[var(--aurora-fg3)] space-y-1">
              <div className="font-medium text-[var(--aurora-fg2)] flex items-center justify-between">
                <span>本地文件物理路径</span>
                <span className="text-[10px] font-mono text-emerald-500">已就绪</span>
              </div>
              <div className="font-mono text-[10px] break-all bg-[var(--aurora-thinking-bg)] p-2 rounded-lg border border-[var(--aurora-border)] text-[var(--aurora-fg2)] select-text">
                {resolved.localPath}
              </div>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
