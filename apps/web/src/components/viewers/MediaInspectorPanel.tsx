"use client";

import type { LockableOrientation } from "@/lib/vendor-dom";
import { Icon } from "@/components/aurora/Icon";
import Link from "next/link";
import React, { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  FiX,
  FiFilm,
  FiVideo,
  FiMusic,
  FiImage,
  FiFileText,
  FiMaximize2,
  FiMinimize2,
  FiFolder,
  FiCopy,
  FiCheck,
  FiExternalLink,
  FiDownload,
  FiChevronLeft,
  FiChevronRight,
  FiPlay,
  FiShare2,
  FiEdit3,
  FiEye,
  FiRotateCw,
  FiRefreshCw,
  FiSmartphone,
  FiSliders,
  FiLayers,
  FiSearch,
  FiMoreHorizontal,
} from "react-icons/fi";
import { useMediaInspector, type MediaItem } from "./MediaInspectorContext";
import { VideoPlayer, AudioPlayer, ImagePreview, MediaAttachmentCard, resolveMediaUrl, safeDecodePath, getFilenameFromUrl, isLocalFilePath, dirOfPath, useDirectSrc } from "./MediaPreview";
import MarkdownViewer from "./MarkdownViewer";
import { WeChatPublishModal, type WeChatPluginConfig } from "./WeChatPublishModal";
import { usePlugins } from "@/lib/plugins-context";
import { useSidebar } from "@/lib/sidebar-context";
import {
  clampInspectorWidth,
  defaultInspectorWidth,
  DESKTOP_DOCK_MIN_VIEWPORT,
  shouldYieldSidebarForInspector,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_EXPANDED_WIDTH,
} from "@/lib/ask/layout-budget";
import { getApiBase, authFetch, isOwnUrl } from "@/lib/api-client";
import { desktop } from "@/lib/desktop";
import { OfficePreview, canPreviewOffice } from "./OfficePreview";
import { deviceRelayUrl, fileDevice, onThisDevice } from "@/lib/file-devices";
import { directFetch, viaRelay } from "@/lib/p2p";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";

/**
 * Another site's document as text. The desktop app reads it in its main process (no CORS); a browser
 * asks the site itself, without credentials, and when the site doesn't allow that (most don't send
 * CORS headers) the server fetches it.
 */
async function fetchExternalText(url: string): Promise<string> {
  const d = desktop() as { fetchText?: (u: string) => Promise<{ content?: string; error?: string }> } | null;
  if (d && typeof d.fetchText === "function") {
    try {
      const r = await d.fetchText(url);
      if (typeof r?.content === "string") return r.content;
    } catch {
      // older desktop build or a network error: try the other ways
    }
  }
  try {
    const res = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (res.ok) return await res.text();
  } catch {
    // no CORS headers on that site
  }
  const res = await authFetch(`${getApiBase()}/api/documents/proxy-fetch?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    let detail = "";
    try {
      detail = ((await res.json()) as { detail?: string }).detail || "";
    } catch {
      // not JSON
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  const data = (await res.json()) as { content?: string };
  if (typeof data.content !== "string") throw new Error("文档内容为空");
  return data.content;
}

interface MediaInspectorPanelProps {
  /** If provided, custom width for the docked split mode */
  className?: string;
  /** Layout mode: 'docked' for embedded 3rd column, 'overlay' for fixed floating overlay */
  mode?: "docked" | "overlay";
}

export function MediaInspectorPanel({ className = "" }: MediaInspectorPanelProps) {
  const inspector = useMediaInspector();
  const { isPluginReady } = usePlugins();
  const sidebar = useSidebar();
  const studioReady = isPluginReady("studio");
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
  const [isLandscape, setIsLandscape] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);
  const userResizedRef = useRef<boolean>(false);
  const preferredWidthRef = useRef<number | null>(null);
  const startXRef = useRef<number>(0);
  const startWidthRef = useRef<number>(440);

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
    const url = resolved.downloadUrl || activeMedia.url;
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: displayTitle,
          text: `分享媒体：${displayTitle}`,
          url,
        });
        return;
      } catch {
        // user cancelled or fallback
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      showInAppToast("已复制分享链接", displayTitle);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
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
        return <MarkdownDocViewer key={`${activeMedia.url || activeMedia.id}_${inspector.refreshKey}`} item={activeMedia} />;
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

      {/* 媒体独立视窗容器: 桌面端为固定第三栏嵌入式展示，平板为 460px 右侧抽屉，手机端为全屏滑出抽屉 */}
      <aside
        className={`bg-[var(--aurora-sidebar)] sm:backdrop-blur-xl border-l border-[var(--aurora-border)] ${
          isDragging ? "transition-none" : "transition-[width] duration-150"
        } select-none overflow-hidden
          ${
            isExpandedFull
              ? "fixed inset-0 z-[99999] w-screen h-[100dvh] max-w-none max-h-none p-0 m-0 rounded-none border-0 bg-black flex flex-col"
              : "max-lg:fixed max-lg:top-0 max-lg:right-0 max-lg:bottom-0 max-lg:z-50 max-lg:flex max-lg:flex-col max-lg:w-full max-lg:sm:w-[460px] max-lg:max-w-full max-lg:shadow-2xl max-lg:bg-[var(--aurora-surface-solid)] max-lg:pt-[env(safe-area-inset-top,0px)] max-lg:pb-[calc(env(safe-area-inset-bottom,0px)+var(--memento-tabbar-inset,0px))] memento-fullscreen-panel lg:relative lg:flex lg:flex-col lg:h-full lg:shrink-0 lg:z-20 lg:w-[var(--panel-dock-width)]"
          }
          ${className}`}
        style={{
          ...(isExpandedFull
            ? isLandscape
              ? {
                  position: "fixed",
                  top: "50%",
                  left: "50%",
                  width: "100dvh",
                  height: "100dvw",
                  maxWidth: "100dvh",
                  maxHeight: "100dvw",
                  transform: "translate3d(-50%, -50%, 0) rotate(90deg)",
                  transformOrigin: "center center",
                  willChange: "transform",
                  backfaceVisibility: "hidden",
                  zIndex: 99999,
                }
              : {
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
        {/* data-window-controls: the right end of the window, where Windows draws its minimize/maximize/close (globals.css) */}
        <div data-window-controls className="h-11 sm:h-12 px-3 sm:px-3.5 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface)]/80 sm:backdrop-blur-md flex items-center justify-between gap-2.5 shrink-0 app-region-drag">
          <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
            <span className="flex items-center justify-center w-6 h-6 rounded-md bg-[var(--aurora-accent-soft)] border border-[var(--aurora-border)] text-[var(--aurora-accent)] shrink-0">
              {getItemIcon(activeMedia.type)}
            </span>
            <span className="text-[13px] font-semibold text-[var(--aurora-fg1)] truncate tracking-tight">
              {displayTitle}
            </span>
            <span className="hidden sm:inline-flex text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] uppercase shrink-0">
              {ext}
            </span>
          </div>

          {/* Action Tools — 仅保留「翻页 / 更多菜单 / 全屏 / 关闭」4 项核心控件，杜绝顶栏拥挤挤压文件名 */}
          <div className="flex items-center gap-1 shrink-0 app-region-no-drag">
            {mediaList.length > 1 && (
              <div className="flex items-center gap-0.5 mr-0.5 bg-[var(--aurora-chip)] rounded-lg p-0.5 border border-[var(--aurora-border)] shrink-0">
                <button
                  type="button"
                  onClick={prevMedia}
                  aria-label="上一个媒体"
                  className="p-1 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] transition-colors cursor-pointer"
                >
                  <FiChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-1 text-[11px] font-medium text-[var(--aurora-fg2)] tabular-nums select-none">
                  {currentIndex + 1}/{mediaList.length}
                </span>
                <button
                  type="button"
                  onClick={nextMedia}
                  aria-label="下一个媒体"
                  className="p-1 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] transition-colors cursor-pointer"
                >
                  <FiChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* 统一「更多操作与工作台插件」菜单（带清晰中文标签，不靠悬停提示猜测） */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setMoreOpen((o) => !o)}
                aria-label="更多操作"
                className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                  moreOpen
                    ? "text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)]"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                }`}
              >
                <FiMoreHorizontal className="w-4 h-4" />
              </button>
              {moreOpen && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setMoreOpen(false)}
                  />
                  <div className="absolute right-0 top-full mt-1.5 z-50 w-48 py-1.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shadow-xl flex flex-col text-xs text-[var(--aurora-fg1)]">
                    <button
                      type="button"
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
                      onClick={() => {
                        setMoreOpen(false);
                        handleShare();
                      }}
                      className="px-3 py-2 flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left cursor-pointer"
                    >
                      <FiShare2 className="w-3.5 h-3.5 text-[var(--aurora-fg3)] shrink-0" />
                      <span>分享媒体链接</span>
                    </button>

                    <button
                      type="button"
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
                  </div>
                </>
              )}
            </div>

            {/* 手机/横屏满屏旋转 */}
            <button
              type="button"
              onClick={() => {
                setIsLandscape((prev) => {
                  const next = !prev;
                  if (next && !isExpandedFull) {
                    setIsExpandedFull(true);
                  }
                  triggerHapticFeedback();
                  showInAppToast(next ? "已切换为横屏放映" : "已切换为竖屏模式", "16:9 沉浸满屏查看");
                  try {
                    if (screen.orientation && typeof (screen.orientation as LockableOrientation).lock === "function") {
                      if (next) {
                        (screen.orientation as LockableOrientation).lock?.("landscape").catch(() => {});
                      } else if (typeof (screen.orientation as LockableOrientation).unlock === "function") {
                        (screen.orientation as LockableOrientation).unlock?.();
                      }
                    }
                  } catch {}
                  return next;
                });
              }}
              aria-label={isLandscape ? "还原竖屏" : "横屏全屏旋转"}
              className={`sm:hidden p-1.5 rounded-lg transition-colors cursor-pointer ${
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
                  if (!next) setIsLandscape(false);
                  triggerHapticFeedback();
                  showInAppToast(next ? "已进入全屏视窗" : "已还原视窗", "全屏沉浸预览");
                  return next;
                });
              }}
              aria-label={isExpandedFull ? "还原视窗" : "全屏放映"}
              className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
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
              className="p-1.5 rounded-lg text-[var(--aurora-fg3)] hover:text-red-500 hover:bg-red-500/10 transition-colors shrink-0 cursor-pointer"
            >
              <FiX className="w-4 h-4" />
            </button>
          </div>
        </div>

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
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] font-mono">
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
                          {isCurrent ? <FiPlay className="w-3 h-3 fill-current ml-0.5" /> : idx + 1}
                        </span>
                        <div className="min-w-0">
                          <div
                            className={`text-xs font-medium truncate ${
                              isCurrent ? "text-[var(--aurora-accent)] font-semibold" : "text-[var(--aurora-fg1)]"
                            }`}
                            title={itemTitle}
                          >
                            {itemTitle}
                          </div>
                          <div className="text-[10px] text-[var(--aurora-fg3)] flex items-center gap-2 mt-0.5">
                            <span className="uppercase">{itemExt}</span>
                            {item.localPath && <span className="truncate max-w-[200px]">本地磁盘文件</span>}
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

const THEME_OPTIONS = [
  { id: "tech", name: "科技蓝", color: "#2563eb", desc: "商务沉稳技术风" },
  { id: "emerald", name: "墨绿雅致", color: "#059669", desc: "自然清新雅致风" },
  { id: "minimalist", name: "黑白极简", color: "#1e293b", desc: "现代高冷极简风" },
  { id: "red", name: "中国红韵", color: "#dc2626", desc: "喜庆醒目红韵风" },
];

function MarkdownDocViewer({ item }: { item: MediaItem }) {
  const inspector = useMediaInspector();
  const { isPluginReady, getPlugin } = usePlugins();
  const wechatReady = isPluginReady("wechat_publish");
  const studioReady = isPluginReady("studio");
  const wechatConfig = (getPlugin("wechat_publish")?.config || {}) as WeChatPluginConfig;
  const wechatApiBase = (wechatConfig.api_base_url || "").trim().replace(/\/+$/, "");
  const [content, setContent] = useState<string>(item.content || "");
  const [originalContent, setOriginalContent] = useState<string>(item.content || "");
  const [loading, setLoading] = useState<boolean>(!item.content);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "mobile" | "edit">("preview");
  const [themeId, setThemeId] = useState<string>("tech");
  const [followed, setFollowed] = useState<boolean>(false);
  const [showWechatModal, setShowWechatModal] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [copyingRich, setCopyingRich] = useState<boolean>(false);
  const [reloadTick, setReloadTick] = useState<number>(0);

  const isLocal = isLocalFilePath(item.url);
  // Its relative links and pictures are next to it
  const docDir = isLocal ? dirOfPath(item.url) : null;
  const isModified = content !== originalContent;
  const isModifiedRef = useRef(false);
  /** The last load: when it finished, and whether the file wasn't there (404) — coming back to the window doesn't retry that. */
  const lastLoadRef = useRef<{ at: number; missing: boolean }>({ at: 0, missing: false });
  isModifiedRef.current = isModified;

  // 章节目录快速索引提取
  const headings = useMemo(() => {
    const list: Array<{ raw: string; clean: string }> = [];
    const lines = content.split("\n");
    for (const line of lines) {
      const match = line.match(/^#{2,3}\s+(.+)$/);
      if (match) {
        const raw = match[1].trim();
        let clean = raw.replace(/^[【\[\s#]+|[】\]\s]+$/g, "").replace(/[*_~`]/g, "");
        const colonIdx = clean.search(/[：:]/);
        if (colonIdx > 1 && colonIdx <= 18) {
          clean = clean.slice(0, colonIdx).trim();
        } else if (clean.length > 18) {
          clean = clean.slice(0, 18).trim();
        }
        if (clean.length >= 1) {
          list.push({ raw, clean });
        }
      }
    }
    return list;
  }, [content]);

  const handleScrollToHeading = (clean: string) => {
    if (typeof document === "undefined") return;
    const elements = document.querySelectorAll("h1, h2, h3");
    for (const el of Array.from(elements)) {
      if (el.textContent && (el.textContent.includes(clean) || clean.includes(el.textContent.slice(0, 6)))) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        break;
      }
    }
  };

  // 1. 初始化时尝试载入本地草稿缓存；若缓存缺少高清插图，一律判定为落后过期草稿直接彻底清除，防止无图旧草稿覆盖真件
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const key = `memento_draft_${safeDecodePath(item.url)}`;
      const saved = localStorage.getItem(key);
      if (saved) {
        const hasIllustrations = /https?:\/\/[^\s)]+\/article\/memento_|!\[.*?\]\(.*?(?:memento_|article\/)/i.test(saved);
        if (!hasIllustrations) {
          localStorage.removeItem(key);
          return;
        }
        if (saved !== content && saved.length > 20) {
          setContent(saved);
          showInAppToast("已载入本地草稿", "已为您自动恢复上次编辑的润色版本");
        }
      }
    } catch {
      // ignore
    }
    // Restores the draft when another file opens (or on reload), not on every edit of content
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.url, reloadTick]);

  // 2. 润色编辑发生变动时自动持久化到 localStorage
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (isModified && content.trim()) {
      try {
        localStorage.setItem(`memento_draft_${safeDecodePath(item.url)}`, content);
      } catch {
        // ignore
      }
    }
  }, [content, isModified, item.url]);

  useEffect(() => {
    // 纯文本虚拟稿件且非本地文件时，若外部有 content 则直接使用
    if (item.content && !isLocal && reloadTick === 0) {
      setContent(item.content);
      setOriginalContent(item.content);
      setLoading(false);
      setError(null);
      return;
    }

    let active = true;
    setLoading(true);
    setError(null);

    const loadDoc = async () => {
      try {
        const rawUrl = item.url;
        // Check if it's a document uuid route like /documents/<uuid> or /api/documents/<uuid>
        const docMatch = rawUrl.match(/(?:\/api)?\/documents\/([0-9a-fA-F-]{36})/);
        if (docMatch) {
          const docId = docMatch[1];
          const res = await authFetch(`${getApiBase()}/api/documents/${docId}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (active) {
            const docText = data.content || data.title || "";
            setContent(docText);
            setOriginalContent(docText);
            setLoading(false);
          }
          return;
        }

        const decoded = safeDecodePath(rawUrl);
        const filename = getFilenameFromUrl(decoded);
        const isExternalHttp = rawUrl.startsWith("http://") || rawUrl.startsWith("https://");
        let fetchUrl = rawUrl;

        let clean = "";
        if (isLocalFilePath(decoded)) {
          clean = decoded.replace(/^file:\/\//, "");
          if (/^\/[a-zA-Z]:[/\\]/.test(clean)) {
            clean = clean.slice(1);
          }
          const d = desktop();
          // 1. Direct desktop IPC file read: instantaneous, bypasses network, Chromium web security & CORS
          // (not for a file known to be on another of the user's devices)
          if (d && typeof d.readFile === "function" && onThisDevice(fileDevice(clean)) !== false) {
            try {
              const ipcRes = await d.readFile(clean);
              if (ipcRes && typeof ipcRes.content === "string") {
                if (active) {
                  setContent(ipcRes.content);
                  setOriginalContent(ipcRes.content);
                  setLoading(false);
                }
                return;
              }
              if (ipcRes?.error) {
                console.warn("[MarkdownDocViewer] desktop readFile returned error:", ipcRes.error);
              }
            } catch (ipcErr) {
              console.warn("[MarkdownDocViewer] desktop readFile threw:", ipcErr);
            }
          }

          // From its device: through the relay, or in the desktop app its disk falling back to the relay
          fetchUrl = resolveMediaUrl(rawUrl).playUrl;
        }
        const relayUrl = () => `${deviceRelayUrl(clean, filename, fileDevice(clean))}&_t=${Date.now()}`;

        const isIntroArticle = filename === "memento_introduction_article.md" || clean.endsWith("memento_introduction_article.md");
        // 2. Another site's document (an Apple technote, a raw GitHub file …)
        if (isExternalHttp && !isOwnUrl(rawUrl) && !isIntroArticle) {
          const text = await fetchExternalText(rawUrl);
          if (active) {
            setContent(text);
            setOriginalContent(text);
            setLoading(false);
          }
          return;
        }

        if (isIntroArticle) {
          // 在生产与开发环境下均由静态根路由提供，保证跨平台秒级直达
          fetchUrl = "/article/memento_introduction_article.md";
        }

        // Another device's file straight from it over WebRTC when a direct path exists, else the relay below
        if (clean) {
          const r = resolveMediaUrl(rawUrl);
          if (viaRelay(r)) {
            const direct = await directFetch(r.relayUrl, 64 * 1024 * 1024);
            if (direct) {
              const text = new TextDecoder("utf-8").decode(direct);
              if (active) {
                setContent(text);
                setOriginalContent(text);
                setLoading(false);
              }
              return;
            }
          }
        }

        let res: Response | null = null;
        try {
          const bustUrl = fetchUrl.includes("?") ? `${fetchUrl}&_t=${Date.now()}` : `${fetchUrl}?_t=${Date.now()}`;
          if (fetchUrl.startsWith("http://") || fetchUrl.startsWith("https://") || fetchUrl.startsWith("/")) {
            res = await authFetch(bustUrl);
          } else {
            res = await fetch(bustUrl, { cache: "no-store" });
          }
        } catch (fetchErr) {
          // Fallback: Local file relay via device stream API
          if (isLocalFilePath(decoded) && clean) {
            try {
              res = await authFetch(relayUrl());
            } catch {
              // ignore
            }
          }

          if (!res || !res.ok) {
            throw fetchErr;
          }
        }

        if (!res || !res.ok) {
          if (isLocalFilePath(decoded) && clean) {
            try {
              const relayRes = await authFetch(relayUrl());
              if (relayRes.ok) {
                res = relayRes;
              }
            } catch {
              // ignore
            }
          }
        }

        if (!res || !res.ok) {
          throw new Error(`HTTP ${res ? res.status : 404}`);
        }

        const text = await res.text();
        lastLoadRef.current = { at: Date.now(), missing: false };
        if (active) {
          setContent(text);
          setOriginalContent(text);
          setLoading(false);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        lastLoadRef.current = { at: Date.now(), missing: /\b404\b/.test(message) };
        if (active) {
          setError(message || "无法加载文档内容");
          setLoading(false);
        }
      }
    };

    loadDoc();
    return () => {
      active = false;
    };
  }, [item.url, item.content, isLocal, inspector?.refreshKey, reloadTick]);

  useEffect(() => {
    const handleFocus = () => {
      // 窗口切回时若当前未进行本地润色修改，自动同步磁盘最新状态。文件已确认不存在时不再自动重试（每次切窗口都会
      // 经服务器去设备上白跑一趟），15 秒内刚读过的也不重复读；要读点「重试」
      const last = lastLoadRef.current;
      if (last.missing || Date.now() - last.at < 15_000) return;
      if (!isModifiedRef.current && isLocal) {
        setReloadTick((t) => t + 1);
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [isLocal]);

  const wordCount = content.trim().length;
  const readingTime = Math.max(1, Math.ceil(wordCount / 400));
  const activeTheme = THEME_OPTIONS.find((t) => t.id === themeId) || THEME_OPTIONS[0];

  const handleCopyContent = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      showInAppToast("已复制 Markdown 全文", `${wordCount} 字`);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleCopyRichText = async () => {
    if (!wechatReady || !wechatApiBase) {
      showInAppToast("未启用公众号分发插件", "请先前往插件市场安装并配置「公众号一键分发」插件");
      return;
    }
    try {
      setCopyingRich(true);
      const siteOrigin = (wechatConfig.official_site_url || (typeof window !== "undefined" ? window.location.origin : "")).replace(/\/+$/, "");
      const normalizedContent = siteOrigin
        ? content
            .replace(/\((?:https?:\/\/[^/]+)?(?:\.\/|\.\.\/)?assets\/([^)]+)\)/g, `(${siteOrigin}/article/$1)`)
            .replace(/\(\/article\/([^)]+)\)/g, `(${siteOrigin}/article/$1)`)
        : content;
      const res = await fetch(`${wechatApiBase}/api/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: normalizedContent, themeId, extractLinks: true }),
      });
      const data = await res.json();
      if (data.success && data.html) {
        const blob = new Blob([data.html], { type: "text/html" });
        const textBlob = new Blob([content], { type: "text/plain" });
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": blob,
            "text/plain": textBlob,
          }),
        ]);
        showInAppToast("已复制微信富文本", "可在微信公众号后台或笔记中直接 Ctrl+V 粘贴");
      } else {
        throw new Error(data.error || "富文本转换失败");
      }
    } catch (err: unknown) {
      console.warn("copy rich text fallback", err);
      await navigator.clipboard.writeText(content);
      showInAppToast("已复制 Markdown 原文", "富文本服务稍有延迟，已复制全文内容");
    } finally {
      setCopyingRich(false);
    }
  };

  const handleReset = () => {
    setContent(originalContent);
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem(`memento_draft_${safeDecodePath(item.url)}`);
      } catch {
        // ignore
      }
    }
    showInAppToast("已重置", "已放弃本地草稿并恢复为最初文档内容");
  };

  if (loading) {
    return (
      <div className="p-8 text-center text-xs text-[var(--aurora-fg3)] flex flex-col items-center justify-center gap-2 min-h-[220px]">
        <div className="w-5 h-5 border-2 border-[var(--aurora-accent)] border-t-transparent rounded-full animate-spin" />
        <span>正在载入工作台文档预览...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6 text-center text-xs text-red-400 bg-red-500/10 rounded-xl border border-red-500/20">
        <p className="font-semibold mb-1">文档加载异常</p>
        <p className="opacity-80 font-mono text-[11px] mb-3">{error}</p>
        {item.url && (isLocal ? !!desktop()?.openPath && onThisDevice(fileDevice(safeDecodePath(item.url).replace(/^file:\/\//, ""))) !== false : /^https?:\/\//.test(item.url)) && (
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={async () => {
                const d = desktop();
                if (!isLocal) {
                  window.open(item.url, "_blank", "noopener,noreferrer");
                  return;
                }
                const clean = safeDecodePath(item.url).replace(/^file:\/\//, "");
                const err = await d?.openPath?.(clean);
                if (err) showInAppToast("打不开这个文件", err);
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-200 text-[11px] font-medium transition-colors cursor-pointer"
            >
              <span>外部打开</span>
              <span>↗</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5 text-left">
      {/* 工作台精细化导航与操作栏 */}
      <div className="flex flex-col gap-2 p-2.5 rounded-xl bg-[var(--aurora-thinking-header)] border border-[var(--aurora-border)] text-xs select-none">
        {/* Row 1: 核心视窗模式切换 与 动作按钮（支持自动换行，避免分栏较窄时右侧按钮裁切） */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* 模式选择器 (Segmented Control) */}
          <div className="inline-flex p-0.5 rounded-lg bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-xs shrink-0">
            <button
              type="button"
              onClick={() => setViewMode("preview")}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                viewMode === "preview"
                  ? "bg-[var(--aurora-surface-solid)] text-[var(--aurora-accent)] shadow-2xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              <FiEye className="w-3.5 h-3.5" />
              <span>排版</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("mobile")}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                viewMode === "mobile"
                  ? "bg-[var(--aurora-surface-solid)] text-emerald-500 shadow-2xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              <FiSmartphone className="w-3.5 h-3.5" />
              <span>真机</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("edit")}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-all cursor-pointer ${
                viewMode === "edit"
                  ? "bg-[var(--aurora-surface-solid)] text-[var(--aurora-accent)] shadow-2xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              <FiEdit3 className="w-3.5 h-3.5" />
              <span>润色</span>
              {isModified && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" title="文本已调整" />
              )}
            </button>
          </div>

          {/* 动作区 */}
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                setReloadTick((t) => t + 1);
                showInAppToast("已刷新", "已从磁盘重新加载最新文件");
              }}
              title="重新读取磁盘文件"
              className="p-1.5 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/80 text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-white/5 transition-colors cursor-pointer shrink-0"
            >
              <FiRefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-[var(--aurora-accent)]" : ""}`} />
            </button>

            <button
              type="button"
              onClick={handleCopyContent}
              title="复制 Markdown 全文源码"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/80 text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-white/5 transition-colors cursor-pointer text-[11.5px] font-medium whitespace-nowrap"
            >
              {copied ? <FiCheck className="w-3.5 h-3.5 text-emerald-500" /> : <FiFileText className="w-3.5 h-3.5" />}
              <span>{copied ? "已复制" : "源码"}</span>
            </button>

            {wechatReady && (
              <>
                <button
                  type="button"
                  onClick={handleCopyRichText}
                  disabled={copyingRich}
                  title="复制微信富文本"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-emerald-600/30 bg-emerald-600/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-600/15 transition-colors cursor-pointer text-[11.5px] font-medium disabled:opacity-50 whitespace-nowrap"
                >
                  <FiCopy className={`w-3.5 h-3.5 ${copyingRich ? "animate-spin" : ""}`} />
                  <span>{copyingRich ? "编译中" : "富文本"}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowWechatModal(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-[11.5px] shadow-xs transition-all active:scale-95 cursor-pointer whitespace-nowrap"
                >
                  <FiShare2 className="w-3.5 h-3.5" />
                  <span>分发</span>
                </button>
              </>
            )}

            {studioReady && (
              <Link
                href="/studio"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] hover:opacity-90 font-semibold text-[11.5px] transition-opacity whitespace-nowrap"
                style={{ textDecoration: "none" }}
              >
                <FiFilm className="w-3.5 h-3.5" />
                <span>演播台</span>
              </Link>
            )}
          </div>
        </div>

        {/* Row 2: 主题色圆点选择器 与 统计元信息 */}
        <div className="flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] pt-1 border-t border-[var(--aurora-border)]/40">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] text-[var(--aurora-fg4)]">主题色彩:</span>
            <div className="flex items-center gap-1">
              {THEME_OPTIONS.map((th) => (
                <button
                  key={th.id}
                  type="button"
                  onClick={() => setThemeId(th.id)}
                  title={`${th.name} (${th.desc})`}
                  className={`w-5 h-5 rounded-full flex items-center justify-center transition-all cursor-pointer ${
                    themeId === th.id
                      ? "ring-2 ring-offset-1 ring-offset-[var(--aurora-surface-solid)] ring-[var(--aurora-accent)] scale-110"
                      : "opacity-60 hover:opacity-100 hover:scale-105"
                  }`}
                >
                  <span className="w-3.5 h-3.5 rounded-full shadow-inner" style={{ backgroundColor: th.color }} />
                </button>
              ))}
            </div>
            <span className="text-[10px] text-[var(--aurora-fg4)] ml-1 font-mono">
              {THEME_OPTIONS.find((t) => t.id === themeId)?.name}
            </span>
          </div>

          <div className="flex items-center gap-2 text-[10.5px] text-[var(--aurora-fg4)] font-mono">
            {isModified && (
              <button
                type="button"
                onClick={handleReset}
                title="放弃修改"
                className="text-amber-400 hover:text-red-400 hover:underline cursor-pointer"
              >
                已修改 · 重置
              </button>
            )}
            <span>{wordCount.toLocaleString()} 字 · 约 {readingTime} 分钟</span>
          </div>
        </div>
      </div>

      {/* 快速章节跳转锚点胶囊导航 */}
      {viewMode !== "edit" && headings.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto py-1 px-1 text-[11px] no-scrollbar shrink-0 select-none">
          <span className="text-[var(--aurora-fg4)] text-[10px] shrink-0 font-medium">快速导览:</span>
          {headings.map((h: { raw: string; clean: string }, i: number) => (
            <button
              key={i}
              type="button"
              onClick={() => handleScrollToHeading(h.clean)}
              className="px-2 py-0.5 rounded-md bg-[var(--aurora-chip)]/60 hover:bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] border border-[var(--aurora-border)]/50 shrink-0 transition-colors cursor-pointer text-[10.5px]"
            >
              {h.clean}
            </button>
          ))}
        </div>
      )}

      {/* 主体展示区域 */}
      {viewMode === "edit" ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] px-1">
            <span>正文实时编辑润色中，草稿已自动本地持久化；完成后可切回「排版预览」或「微信真机」检查</span>
            <span className="font-mono text-[10.5px] text-emerald-400">● 实时编辑中</span>
          </div>
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={22}
            placeholder="在工作台中直接调整与润色正文 Markdown..."
            className="w-full p-4 rounded-xl bg-[var(--aurora-bg)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] font-mono text-[12.5px] leading-relaxed resize-y focus:outline-none focus:border-[var(--aurora-accent)] transition-colors select-text"
            style={{ minHeight: "420px" }}
          />
        </div>
      ) : viewMode === "mobile" ? (
        <div className="flex justify-center py-4 px-2 bg-black/30 rounded-3xl border border-[var(--aurora-border)]/40 select-text overflow-hidden">
          {/* iPhone 16 Pro 机身模拟容器 */}
          <div className="w-full max-w-[375px] rounded-[48px] overflow-hidden border-[8px] border-slate-800 bg-[#ffffff] text-[#222222] shadow-[0_25px_60px_-15px_rgba(0,0,0,0.7)] flex flex-col transition-all">
            {/* 顶部灵动岛与状态栏 */}
            <div className="pt-3 px-6 pb-2 bg-white flex items-center justify-between text-[11px] font-semibold text-black select-none shrink-0">
              <span className="font-mono">09:41</span>
              {/* 微灵动岛 */}
              <div className="w-24 h-5 bg-black rounded-full flex items-center justify-end pr-2 gap-1.5 shadow-sm">
                <span className="w-2 h-2 rounded-full bg-emerald-500/80 animate-pulse" />
                <span className="w-2.5 h-2.5 rounded-full bg-slate-900 border border-slate-800" />
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <span>5G</span>
                <span className="w-4 h-2 border border-black rounded-xs inline-block relative after:absolute after:inset-0.5 after:bg-black after:rounded-2xs" />
              </div>
            </div>

            {/* 微信公众号文章顶部导航栏 */}
            <div className="px-4 py-2 border-b border-black/5 flex items-center justify-between text-xs text-slate-800 select-none bg-white shrink-0">
              <div className="flex items-center gap-1 text-[#576b95] font-medium cursor-pointer">
                <span>‹</span>
                <span>公众号</span>
              </div>
              <span className="font-semibold text-xs text-slate-900 truncate max-w-[160px]">
                Memento 心智体
              </span>
              <span className="text-slate-500 tracking-widest font-bold">•••</span>
            </div>

            {/* 文章首部：大标题、作者、发布时间、原创标识 */}
            <div className="px-5 pt-4 pb-2 bg-white text-left shrink-0">
              <h1 className="text-xl font-bold leading-snug tracking-tight text-[#111111]">
                {content.split("\n")[0].replace(/^[#\s]+/, "") || "公众号推文"}
              </h1>
              <div className="text-[12px] text-slate-400 flex items-center gap-2 mt-3 flex-wrap">
                <span className="font-medium text-[#576b95]">Memento</span>
                <span>•</span>
                <span>发表于北京</span>
                <span className="text-[10.5px] px-1.5 py-0.2 rounded bg-emerald-50 text-emerald-700 font-medium border border-emerald-200/60">
                  原创
                </span>
              </div>
            </div>

            {/* 微信公众号官方名片 / 关注条 */}
            <div className="mx-5 my-2 p-2.5 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className="w-9 h-9 rounded-full flex items-center justify-center text-white text-xs font-black shadow-sm shrink-0"
                  style={{ backgroundColor: activeTheme.color }}
                >
                  M
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-xs text-slate-900 truncate">Memento 官方</span>
                    <span className="px-1 py-0.2 rounded text-[9px] bg-blue-50 text-blue-600 font-medium border border-blue-200/50">
                      认证
                    </span>
                  </div>
                  <div className="text-[10.5px] text-slate-400 truncate">
                    数字心智孪生体 · 仿生昼夜节律
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setFollowed((v) => !v);
                  showInAppToast(followed ? "已取消关注" : "已关注 Memento 官方公众号", "在真机视口中仿真关注交互");
                }}
                className="px-2.5 py-1 rounded-full text-[11px] font-semibold border text-white shadow-xs shrink-0 transition-transform active:scale-95 cursor-pointer"
                style={{
                  backgroundColor: followed ? "#94a3b8" : activeTheme.color,
                  borderColor: followed ? "#94a3b8" : activeTheme.color,
                }}
              >
                {followed ? "已关注" : "+ 关注"}
              </button>
            </div>

            {/* 2.35:1 官方首图卡片 */}
            {(() => {
              const coverMatch = content.match(/!\[.*?\]\((https?:\/\/[^\s)]+|\/article\/[^\s)]+|[^\s)]+\.(?:png|jpg|jpeg|webp))\)/i);
              const coverUrl = coverMatch ? resolveMediaUrl(coverMatch[1]).playUrl : null;
              return (
                <div
                  className="mx-5 my-2 rounded-2xl overflow-hidden shadow-md relative text-white p-4 min-h-[140px] flex flex-col justify-end shrink-0 border border-black/5"
                  style={{
                    background: coverUrl ? undefined : "#0F172A",
                    boxShadow: `0 10px 25px -5px ${activeTheme.color}22`,
                  }}
                >
                  {coverUrl && (
                    <img
                      src={coverUrl}
                      alt="2.35:1 官方封面"
                      className="absolute inset-0 w-full h-full object-cover brightness-[0.85] transition-transform duration-300 hover:scale-105"
                    />
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/40 to-transparent" />
                  <div className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/50 backdrop-blur-md text-[9px] text-white/90 font-mono z-10">
                    2.35:1 封面预演
                  </div>
                  <div
                    className="text-[10px] font-semibold mb-1 z-10"
                    style={{ color: activeTheme.color }}
                  >
                    MEMENTO · 深度心智特稿
                  </div>
                  <p className="text-sm font-bold text-white leading-snug drop-shadow-md line-clamp-2 z-10">
                    {content.split("\n")[0].replace(/^[#\s]+/, "") || "公众号推文"}
                  </p>
                </div>
              );
            })()}

            {/* 文章正文 (微信官方标准排版：白底深灰字，15px，1.75行高，CSS变量随所选主题动态注入) */}
            <div
              className="px-5 py-3 overflow-y-auto max-h-[580px] text-[14px] leading-[1.8] text-[#2c3e50] font-sans select-text text-left prose prose-slate max-w-none prose-headings:text-slate-900 prose-p:my-2 prose-blockquote:my-3"
              style={{
                "--aurora-accent": activeTheme.color,
                "--aurora-accent-soft": `${activeTheme.color}18`,
                "--aurora-border": "#e2e8f0",
                "--aurora-surface-solid": "#f8fafc",
                "--aurora-fg1": "#1e293b",
                "--aurora-fg2": "#334155",
                "--aurora-fg3": "#64748b",
                "--aurora-chip": "#f1f5f9",
              } as CSSProperties}
            >
              <MarkdownViewer content={content} baseDir={docDir} />
            </div>

            {/* 微信底部互动工具栏 */}
            <div className="px-5 py-3 border-t border-black/5 bg-[#fafafa] text-[11px] text-slate-500 flex items-center justify-between select-none shrink-0">
              <span className="text-slate-400">阅读 10万+</span>
              <div className="flex items-center gap-4 text-slate-700">
                <span className="hover:text-emerald-600 cursor-pointer">分享 1,280</span>
                <span className="hover:text-emerald-600 cursor-pointer">赞 3,540</span>
                <span className="font-semibold text-emerald-600 flex items-center gap-0.5 cursor-pointer">
                  <span>在看 920</span>
                </span>
              </div>
            </div>

            {/* iPhone 底部安全条 */}
            <div className="h-4 bg-white flex items-center justify-center shrink-0">
              <div className="w-32 h-1 bg-slate-300 rounded-full" />
            </div>
          </div>
        </div>
      ) : (
        <div className="p-4 sm:p-5 bg-[var(--aurora-surface-solid)]/95 rounded-xl border border-[var(--aurora-border)] overflow-x-hidden text-left">
          <MarkdownViewer content={content} baseDir={docDir} />
        </div>
      )}

      {/* 微信公众号官方草稿发布弹层（仅安装并配置公众号分发插件后激活） */}
      {wechatReady && (
        <WeChatPublishModal
          isOpen={showWechatModal}
          onClose={() => setShowWechatModal(false)}
          markdown={content}
          defaultTitle={item.title}
          initialThemeId={themeId}
          pluginConfig={wechatConfig}
        />
      )}
    </div>
  );
}

/**
 * The file itself in the workbench: Word / PowerPoint / Excel read in the page; the older binary formats
 * (doc, ppt, xls, key …) can't be, and say so. Never an iframe on the file: a browser downloads what it
 * can't show, which in the desktop app popped up a save dialog by itself.
 */
function OfficeInline({ url, ext, fullscreen = false, onOpenNative }: { url: string; ext: string; fullscreen?: boolean; onOpenNative?: () => void }) {
  if (canPreviewOffice(ext)) return <OfficePreview url={url} ext={ext} fullscreen={fullscreen} />;
  return (
    <div className="p-6 text-center text-xs text-[var(--aurora-fg3)] flex flex-col items-center gap-2">
      <p className="font-semibold text-[var(--aurora-fg1)]">{ext.toUpperCase()} 是旧版二进制格式，不能在应用内预览</p>
      <p>可以用系统应用打开或下载；另存为 {ext === "doc" || ext === "rtf" ? "docx" : ext === "xls" ? "xlsx" : "pptx"} 后就能直接在这里看。</p>
      {onOpenNative && (
        <button
          type="button"
          onClick={onOpenNative}
          className="mt-1 px-3 py-1.5 rounded-lg bg-[var(--aurora-accent)] text-white text-[11px] font-medium cursor-pointer"
        >
          用系统应用打开
        </button>
      )}
    </div>
  );
}

function OfficeDocViewer({ item }: { item: MediaItem }) {
  const resolved = resolveMediaUrl(item.url);
  const displayTitle = item.title || resolved.filename || "办公文档";
  const ext = (/\.([a-z0-9]{1,8})$/i.exec(displayTitle)?.[1] ?? /\.([a-z0-9]{1,8})$/i.exec(resolved.filename || "")?.[1] ?? item.type).toLowerCase();
  const isLocal = isLocalFilePath(item.url);
  // A PDF on another device straight from it (lib/p2p) when a direct path exists
  const { src: pdfSrc } = useDirectSrc(resolved, ext === "pdf" || item.type === "pdf");
  // Office's online viewer fetches the file itself: only a public web address works there
  const officeOnline = /^https?:\/\//.test(item.url) && !isOwnUrl(item.url);

  const [textData, setTextData] = useState<string | null>(null);
  const [, setLoading] = useState<boolean>(["csv", "tsv", "txt", "log"].includes(ext));
  const [, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<string>("");
  const [copied, setCopied] = useState<boolean>(false);
  const [viewEngine, setViewEngine] = useState<"embed" | "office" | "meta">("embed");
  const [isDocFullscreen, setIsDocFullscreen] = useState<boolean>(false);
  const [isDocLandscape, setIsDocLandscape] = useState<boolean>(false);
  const [mounted, setMounted] = useState<boolean>(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (isDocFullscreen) {
      const orig = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = orig;
      };
    }
  }, [isDocFullscreen]);

  useEffect(() => {
    if (!["csv", "tsv", "txt", "log"].includes(ext)) return;
    let active = true;
    setLoading(true);
    setError(null);

    const loadText = async () => {
      try {
        const decoded = safeDecodePath(item.url);
        let clean = decoded.replace(/^file:\/\//, "");
        if (/^\/[a-zA-Z]:[/\\]/.test(clean)) {
          clean = clean.slice(1);
        }
        const d = desktop();
        if (d && typeof d.readFile === "function" && isLocal && onThisDevice(fileDevice(clean)) !== false) {
          const res = await d.readFile(clean);
          if (res && typeof res.content === "string") {
            if (active) {
              setTextData(res.content);
              setLoading(false);
            }
            return;
          }
        }
        if (viaRelay(resolved)) {
          const direct = await directFetch(resolved.relayUrl, 64 * 1024 * 1024);
          if (direct) {
            if (active) {
              setTextData(new TextDecoder("utf-8").decode(direct));
              setLoading(false);
            }
            return;
          }
        }
        const fetchUrl = resolved.playUrl;
        let res = await authFetch(fetchUrl).catch(() => null);
        if ((!res || !res.ok) && resolved.relayUrl && fetchUrl !== resolved.relayUrl) {
          // not on this computer: from its device through the relay
          res = await authFetch(resolved.relayUrl);
        }
        if (!res) throw new Error("无法读取文本内容");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const txt = await res.text();
        if (active) {
          setTextData(txt);
          setLoading(false);
        }
      } catch (e) {
        if (active) {
          setError((e instanceof Error && e.message) || "无法读取文本内容");
          setLoading(false);
        }
      }
    };

    loadText();
    return () => {
      active = false;
    };
    // resolved is a new object each render; its playUrl is what decides where the text comes from
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.url, ext, isLocal, resolved.playUrl]);

  const handleOpenNative = async () => {
    const d = desktop();
    if (resolved.localPath && d && typeof d.openPath === "function") {
      try {
        const err = await d.openPath(resolved.localPath);
        if (!err) {
          showInAppToast("已在本地系统程序中打开", displayTitle);
          return;
        }
      } catch (e) {
        console.warn("openPath failed", e);
      }
    }
    if (d && typeof d.openExternal === "function") {
      d.openExternal(resolved.downloadUrl || item.url);
    } else {
      window.open(resolved.downloadUrl || item.url, "_blank", "noopener,noreferrer");
    }
  };

  const handleRevealFolder = () => {
    const d = desktop();
    if (resolved.localPath && d && typeof d.showItemInFolder === "function") {
      d.showItemInFolder(resolved.localPath);
      showInAppToast("已在访达/资源管理器中显示", displayTitle);
    }
  };

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(resolved.localPath || item.url);
      setCopied(true);
      showInAppToast("已复制路径", resolved.localPath || item.url);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  // CSV / TSV 结构化解析：第一阶段——行与单元格基础解析（缓存，仅依赖 textData 与 ext）
  const rawTable = useMemo(() => {
    if (!textData || !["csv", "tsv"].includes(ext)) return null;
    const delimiter = ext === "tsv" ? "\t" : ",";
    const lines = textData.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return null;

    const parseLine = (line: string) => {
      const row: string[] = [];
      let inQuotes = false;
      let current = "";
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"' && (i === 0 || line[i - 1] !== "\\")) {
          inQuotes = !inQuotes;
        } else if (char === delimiter && !inQuotes) {
          row.push(current.trim());
          current = "";
        } else {
          current += char;
        }
      }
      row.push(current.trim());
      return row;
    };

    const headers = parseLine(lines[0]);
    const rawRows = lines.slice(1).map(parseLine);
    return { headers, rawRows };
  }, [textData, ext]);

  // CSV / TSV 结构化解析：第二阶段——关键字轻量过滤（依赖 rawTable 与 search）
  const filteredRows = useMemo(() => {
    if (!rawTable) return [];
    const q = search.trim().toLowerCase();
    if (!q) return rawTable.rawRows;
    return rawTable.rawRows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)));
  }, [rawTable, search]);

  const [page, setPage] = useState<number>(1);
  const PAGE_SIZE = 100;

  // 搜索关键字或数据源发生变动时重置回第一页
  useEffect(() => {
    setPage(1);
  }, [search, textData]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), totalPages);

  // CSV / TSV 结构化解析：第三阶段——分页切片，使单次渲染 DOM 节点控制在 100 行内
  const pagedRows = useMemo(() => {
    const start = (currentPage - 1) * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, currentPage]);

  const parsedTable = useMemo(() => {
    if (!rawTable) return null;
    return {
      headers: rawTable.headers,
      rows: pagedRows,
      totalRows: rawTable.rawRows.length,
      filteredCount: filteredRows.length,
    };
  }, [rawTable, pagedRows, filteredRows.length]);

  const renderPaginationBar = () => {
    if (!parsedTable || filteredRows.length <= PAGE_SIZE) return null;
    return (
      <div className="flex items-center justify-between px-3 py-2 bg-[var(--aurora-chip)]/40 border-t border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg3)] select-none shrink-0">
        <div className="flex items-center gap-1.5">
          <span>
            显示第 {(currentPage - 1) * PAGE_SIZE + 1} - {Math.min(currentPage * PAGE_SIZE, filteredRows.length)} 行
          </span>
          <span className="text-[var(--aurora-fg4)]">/</span>
          <span>共 {filteredRows.length} 条</span>
          {search.trim() && <span className="text-emerald-500 font-medium">(已过滤)</span>}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => {
              setPage(1);
              triggerHapticFeedback();
            }}
            className="px-2 py-0.5 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
          >
            首页
          </button>
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => {
              setPage((p) => Math.max(1, p - 1));
              triggerHapticFeedback();
            }}
            className="p-1 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
            title="上一页"
          >
            <FiChevronLeft className="w-3.5 h-3.5" />
          </button>
          <span className="px-1.5 font-mono text-[var(--aurora-fg1)] font-medium">
            {currentPage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => {
              setPage((p) => Math.min(totalPages, p + 1));
              triggerHapticFeedback();
            }}
            className="p-1 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
            title="下一页"
          >
            <FiChevronRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => {
              setPage(totalPages);
              triggerHapticFeedback();
            }}
            className="px-2 py-0.5 rounded border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] disabled:opacity-30 disabled:pointer-events-none transition-all cursor-pointer"
          >
            末页
          </button>
        </div>
      </div>
    );
  };

  const renderFullscreenPortal = () => {
    if (!isDocFullscreen || !mounted || typeof document === "undefined") return null;

    return createPortal(
      <div
        className="fixed inset-0 z-[999999] bg-black flex flex-col select-none overflow-hidden"
        style={
          isDocLandscape
            ? {
                position: "fixed",
                top: "50%",
                left: "50%",
                width: "100dvh",
                height: "100dvw",
                maxWidth: "100dvh",
                maxHeight: "100dvw",
                transform: "translate3d(-50%, -50%, 0) rotate(90deg)",
                transformOrigin: "center center",
                willChange: "transform",
                backfaceVisibility: "hidden",
                zIndex: 999999,
              }
            : undefined
        }
      >
        {/* Top Control Bar */}
        <div className="flex items-center justify-between px-3 sm:px-4 py-2 bg-black/85 border-b border-white/10 text-white shrink-0 backdrop-blur-md pt-[max(0.6rem,env(safe-area-inset-top))] gap-2">
          <div className="flex items-center gap-2 min-w-0 pr-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                setIsDocLandscape(false);
                triggerHapticFeedback();
              }}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 active:bg-white/35 text-white text-xs font-semibold transition-all shrink-0 cursor-pointer"
            >
              <FiMinimize2 className="w-4 h-4" />
              <span>退出全屏</span>
            </button>
            <span className="text-xs font-semibold truncate max-w-[180px] sm:max-w-md" title={displayTitle}>
              {displayTitle}
            </span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/70 uppercase shrink-0">
              {ext}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* View Engine Toggle inside Fullscreen */}
            {!["csv", "tsv", "txt", "log"].includes(ext) && (
              <div className="flex items-center gap-0.5 bg-white/10 p-0.5 rounded-lg text-[11px]">
                <button
                  type="button"
                  onClick={() => setViewEngine("embed")}
                  className={`px-2 py-1 rounded-md transition-all cursor-pointer ${
                    viewEngine === "embed" ? "bg-[var(--aurora-accent)] text-white font-semibold" : "text-white/70 hover:text-white"
                  }`}
                >
                  原生
                </button>
                {officeOnline && (
                  <button
                    type="button"
                    onClick={() => setViewEngine("office")}
                    className={`px-2 py-1 rounded-md transition-all cursor-pointer ${
                      viewEngine === "office" ? "bg-[var(--aurora-accent)] text-white font-semibold" : "text-white/70 hover:text-white"
                    }`}
                  >
                    微软
                  </button>
                )}
              </div>
            )}

            {/* Landscape Rotation Toggle */}
            <button
              type="button"
              onClick={() => {
                setIsDocLandscape((prev) => {
                  const next = !prev;
                  triggerHapticFeedback();
                  showInAppToast(next ? "已切换为横屏放映" : "已切换为竖屏模式", "16:9 幻灯片满屏放映");
                  try {
                    if (screen.orientation && typeof (screen.orientation as LockableOrientation).lock === "function") {
                      if (next) {
                        (screen.orientation as LockableOrientation).lock?.("landscape").catch(() => {});
                      } else if (typeof (screen.orientation as LockableOrientation).unlock === "function") {
                        (screen.orientation as LockableOrientation).unlock?.();
                      }
                    }
                  } catch {}
                  return next;
                });
              }}
              title={isDocLandscape ? "切换回竖屏" : "横屏满屏放映"}
              className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-medium transition-all cursor-pointer ${
                isDocLandscape
                  ? "bg-[var(--aurora-accent)] text-white font-semibold shadow-xs"
                  : "bg-white/15 hover:bg-white/25 text-white"
              }`}
            >
              <FiRotateCw className={`w-3.5 h-3.5 transition-transform duration-300 ${isDocLandscape ? "rotate-90" : ""}`} />
              <span className="hidden xs:inline">{isDocLandscape ? "竖屏" : "横屏放映"}</span>
            </button>

            <a
              href={resolved.downloadUrl}
              download={displayTitle}
              className="px-2.5 py-1.5 rounded-lg bg-[var(--aurora-accent)] text-white text-xs font-semibold flex items-center gap-1 hover:opacity-90 transition-opacity cursor-pointer"
            >
              <FiDownload className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">下载</span>
            </a>
          </div>
        </div>

        {/* Main Document Content Frame */}
        <div className="flex-1 w-full h-full min-h-0 bg-white relative overflow-hidden flex flex-col">
          {ext === "pdf" ? (
            <iframe
              src={pdfSrc ?? undefined}
              className="w-full h-full border-0 bg-white"
              title={displayTitle}
              allowFullScreen
            />
          ) : ["csv", "tsv"].includes(ext) && parsedTable ? (
            <div className="w-full h-full overflow-hidden bg-[var(--aurora-surface-solid)] p-3 text-xs flex flex-col">
              <div className="relative mb-2 shrink-0">
                <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[var(--aurora-fg3)]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索表格数据内容..."
                  className="w-full pl-8 pr-3 py-1.5 bg-[var(--aurora-chip)]/40 border border-[var(--aurora-border)] rounded-lg text-xs text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)]"
                />
              </div>
              <div className="flex-1 overflow-hidden border border-[var(--aurora-border)] rounded-xl flex flex-col min-h-0 bg-[var(--aurora-surface-solid)]">
                <div className="flex-1 overflow-auto">
                  <table className="w-full border-collapse text-left">
                    <thead className="sticky top-0 bg-[var(--aurora-chip)] border-b border-[var(--aurora-border)] z-10 shadow-xs">
                      <tr>
                        <th className="p-2 font-mono text-[10px] text-[var(--aurora-fg3)] border-r border-[var(--aurora-border)] w-10 text-center">#</th>
                        {parsedTable.headers.map((h, i) => (
                          <th key={i} className="p-2 font-semibold text-[var(--aurora-fg1)] border-r border-[var(--aurora-border)] whitespace-nowrap">
                            {h || `列 ${i + 1}`}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsedTable.rows.map((row, rIdx) => {
                        const rowNumber = (currentPage - 1) * PAGE_SIZE + rIdx + 1;
                        return (
                          <tr key={rowNumber} className="border-b border-[var(--aurora-border)]/50 hover:bg-[var(--aurora-chip)]/30 transition-colors">
                            <td className="p-2 font-mono text-[10px] text-[var(--aurora-fg4)] border-r border-[var(--aurora-border)]/50 text-center select-none">{rowNumber}</td>
                            {parsedTable.headers.map((_, cIdx) => (
                              <td key={cIdx} className="p-2 text-[var(--aurora-fg2)] border-r border-[var(--aurora-border)]/50 whitespace-pre-wrap max-w-xs break-words">
                                {row[cIdx] || ""}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {renderPaginationBar()}
              </div>
            </div>
          ) : viewEngine === "office" ? (
            <iframe
              src={`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(resolved.playUrl)}`}
              className="w-full h-full border-0 bg-white"
              title={displayTitle}
              allowFullScreen
            />
          ) : (
            <div className="w-full h-full overflow-hidden bg-[var(--aurora-surface-solid)] p-2">
              <OfficeInline url={item.url} ext={ext} fullscreen onOpenNative={resolved.localPath ? handleOpenNative : undefined} />
            </div>
          )}
        </div>

        {/* Bottom Fullscreen Hint */}
        <div className="px-3 py-1.5 bg-black/90 border-t border-white/10 flex items-center justify-between text-[11px] text-white/70 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <span>支持双指触摸缩放与翻页手势；点击右上角横屏即可 16:9 沉浸放映幻灯片</span>
          {resolved.localPath && (
            <button
              type="button"
              onClick={handleOpenNative}
              className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium cursor-pointer"
            >
              <FiExternalLink className="w-3 h-3" />
              <span>系统应用打开</span>
            </button>
          )}
        </div>
      </div>,
      document.body
    );
  };

  // 1. PDF 原生视窗
  if (ext === "pdf" || item.type === "pdf") {
    return (
      <div className="w-full flex flex-col gap-3">
        {renderFullscreenPortal()}
        <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs">
          <div className="flex items-center gap-2">
            <Icon name="book" size={15} />
            <span className="font-semibold text-[var(--aurora-fg1)]">PDF 文档视窗</span>
            <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-rose-500/15 text-rose-300">PREVIEW</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              title="全屏沉浸阅读"
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)]/20 hover:bg-[var(--aurora-accent)]/30 text-[var(--aurora-accent)] text-[11px] font-semibold flex items-center gap-1 transition-all cursor-pointer"
            >
              <FiMaximize2 className="w-3 h-3" />
              <span>全屏</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                setIsDocLandscape(true);
                triggerHapticFeedback();
              }}
              title="横屏满屏阅读"
              className="px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] text-[var(--aurora-fg2)] text-[11px] font-medium flex items-center gap-1 transition-all cursor-pointer"
            >
              <FiRotateCw className="w-3 h-3" />
              <span>横屏</span>
            </button>
            {resolved.localPath && (
              <button
                type="button"
                onClick={handleOpenNative}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium"
              >
                <FiExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">系统预览打开</span>
              </button>
            )}
            <a
              href={resolved.downloadUrl}
              download={displayTitle}
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)] text-white text-[11px] font-medium flex items-center gap-1 hover:opacity-90 transition-opacity"
            >
              <FiDownload className="w-3 h-3" />
              <span>下载</span>
            </a>
          </div>
        </div>
        {!isDocFullscreen ? (
          <iframe
            src={pdfSrc ?? undefined}
            className="w-full h-[600px] rounded-xl border border-[var(--aurora-border)] bg-white shadow-inner"
            title={displayTitle}
          />
        ) : (
          <div className="w-full h-[280px] rounded-xl border border-[var(--aurora-border)] bg-black/60 flex flex-col items-center justify-center text-white gap-2 text-xs">
            <span className="p-2.5 rounded-full bg-white/10 text-rose-400 animate-pulse">
              <FiMaximize2 className="w-5 h-5" />
            </span>
            <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏放映视窗中查看</span>
            <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                setIsDocLandscape(false);
              }}
              className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
            >
              退出全屏放映
            </button>
          </div>
        )}
      </div>
    );
  }

  // 2. CSV / TSV 动态交互表格
  if (["csv", "tsv"].includes(ext) && parsedTable) {
    return (
      <div className="w-full flex flex-col gap-3">
        {renderFullscreenPortal()}
        <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs">
          <div className="flex items-center gap-2">
            <Icon name="grid" size={15} />
            <span className="font-semibold text-[var(--aurora-fg1)]">电子表格数据视窗</span>
            <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-emerald-500/15 text-emerald-300">
              {parsedTable.totalRows} 行数据
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              title="全屏数据看板"
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)]/20 hover:bg-[var(--aurora-accent)]/30 text-[var(--aurora-accent)] text-[11px] font-semibold flex items-center gap-1 transition-all cursor-pointer"
            >
              <FiMaximize2 className="w-3 h-3" />
              <span>全屏</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                setIsDocLandscape(true);
                triggerHapticFeedback();
              }}
              title="横屏满屏查看"
              className="px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] text-[var(--aurora-fg2)] text-[11px] font-medium flex items-center gap-1 transition-all cursor-pointer"
            >
              <FiRotateCw className="w-3 h-3" />
              <span>横屏</span>
            </button>
            {resolved.localPath && (
              <button
                type="button"
                onClick={handleOpenNative}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium"
              >
                <FiExternalLink className="w-3 h-3" />
                <span className="hidden sm:inline">用 Excel 打开</span>
              </button>
            )}
            <a
              href={resolved.downloadUrl}
              download={displayTitle}
              className="px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)] text-white text-[11px] font-medium flex items-center gap-1 hover:opacity-90 transition-opacity"
            >
              <FiDownload className="w-3 h-3" />
              <span>导出</span>
            </a>
          </div>
        </div>

        {!isDocFullscreen ? (
          <>
            {/* Search Filter */}
            <div className="relative">
              <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[var(--aurora-fg3)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索表格数据内容..."
                className="w-full pl-8 pr-3 py-1.5 bg-[var(--aurora-chip)]/40 border border-[var(--aurora-border)] rounded-lg text-xs text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-none focus:border-[var(--aurora-accent)]"
              />
            </div>

            {/* Data Table */}
            <div className="w-full max-h-[480px] overflow-hidden rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] text-xs flex flex-col">
              <div className="flex-1 overflow-auto">
                <table className="w-full border-collapse text-left">
                  <thead className="sticky top-0 bg-[var(--aurora-chip)] border-b border-[var(--aurora-border)] shadow-xs z-10">
                    <tr>
                      <th className="p-2 font-mono text-[10px] text-[var(--aurora-fg3)] border-r border-[var(--aurora-border)] w-10 text-center">
                        #
                      </th>
                      {parsedTable.headers.map((h, i) => (
                        <th key={i} className="p-2 font-semibold text-[var(--aurora-fg1)] border-r border-[var(--aurora-border)] whitespace-nowrap">
                          {h || `列 ${i + 1}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {parsedTable.rows.map((row, rIdx) => {
                      const rowNumber = (currentPage - 1) * PAGE_SIZE + rIdx + 1;
                      return (
                        <tr key={rowNumber} className="border-b border-[var(--aurora-border)]/50 hover:bg-[var(--aurora-chip)]/30 transition-colors">
                          <td className="p-2 font-mono text-[10px] text-[var(--aurora-fg4)] border-r border-[var(--aurora-border)]/50 text-center select-none">
                            {rowNumber}
                          </td>
                          {parsedTable.headers.map((_, cIdx) => (
                            <td key={cIdx} className="p-2 text-[var(--aurora-fg2)] border-r border-[var(--aurora-border)]/50 whitespace-pre-wrap max-w-xs break-words">
                              {row[cIdx] || ""}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {renderPaginationBar()}
            </div>
          </>
        ) : (
          <div className="w-full h-[280px] rounded-xl border border-[var(--aurora-border)] bg-black/60 flex flex-col items-center justify-center text-white gap-2 text-xs">
            <span className="p-2.5 rounded-full bg-white/10 text-emerald-400 animate-pulse">
              <FiMaximize2 className="w-5 h-5" />
            </span>
            <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏数据看板中查看</span>
            <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与算力</span>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(false);
                setIsDocLandscape(false);
              }}
              className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
            >
              退出全屏数据看板
            </button>
          </div>
        )}
      </div>
    );
  }

  // 3. TXT / LOG 文本视窗
  if (["txt", "log"].includes(ext) && textData) {
    return (
      <div className="w-full flex flex-col gap-3">
        <div className="flex items-center justify-between px-3.5 py-2.5 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs">
          <div className="flex items-center gap-2">
            <Icon name="book" size={15} />
            <span className="font-semibold text-[var(--aurora-fg1)]">日志与纯文本</span>
          </div>
          <button
            type="button"
            onClick={handleCopyPath}
            className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium"
          >
            <FiCopy className="w-3 h-3" />
            <span>复制内容</span>
          </button>
        </div>
        <pre className="w-full max-h-[500px] overflow-auto p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] font-mono text-xs leading-relaxed select-text whitespace-pre-wrap">
          {textData}
        </pre>
      </div>
    );
  }

  // 4. PPTX / XLSX / DOCX 专用工作台看板
  const isPpt = item.type === "presentation" || ["pptx", "ppt", "key", "potx"].includes(ext);
  const isXls = item.type === "spreadsheet" || ["xlsx", "xls"].includes(ext);

  const formatMeta = isPpt
    ? {
        name: "演示文稿 (Presentation)",
        appHint: "PowerPoint / Keynote / WPS 演示",
        icon: "layers" as const,
        iconBg: "bg-orange-500/15 text-orange-400",
        surfaceBg: "bg-orange-500/10",
        borderColor: "border-orange-500/30",
        badgeColor: "bg-orange-500/15 text-orange-300 border-orange-500/30",
      }
    : isXls
    ? {
        name: "电子表格 (Spreadsheet)",
        appHint: "Microsoft Excel / Numbers / WPS 表格",
        icon: "grid" as const,
        iconBg: "bg-emerald-500/15 text-emerald-400",
        surfaceBg: "bg-emerald-500/10",
        borderColor: "border-emerald-500/30",
        badgeColor: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
      }
    : {
        name: "办公文档 (Word Document)",
        appHint: "Microsoft Word / Pages / WPS 文字",
        icon: "file_text" as const,
        iconBg: "bg-blue-500/15 text-blue-400",
        surfaceBg: "bg-blue-500/10",
        borderColor: "border-blue-500/30",
        badgeColor: "bg-blue-500/15 text-blue-300 border-blue-500/30",
      };

  return (
    <div className="w-full flex flex-col gap-4 p-3 sm:p-5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/90 shadow-xl text-left">
      {renderFullscreenPortal()}
      {/* Brand Header Banner */}
      <div className={`p-3.5 sm:p-4 rounded-xl border ${formatMeta.borderColor} ${formatMeta.surfaceBg} flex items-start justify-between gap-3`}>
        <div className="flex items-start gap-3 min-w-0">
          <div className={`w-10 h-10 rounded-xl ${formatMeta.iconBg} flex items-center justify-center shrink-0`}>
            <Icon name={formatMeta.icon} size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded-full border ${formatMeta.badgeColor} font-semibold shrink-0`}>
                {ext.toUpperCase()} 产物
              </span>
              <span className="text-xs font-semibold text-[var(--aurora-fg1)] truncate">{formatMeta.name}</span>
            </div>
            <h3 className="text-sm sm:text-base font-bold text-[var(--aurora-fg1)] mt-1.5 break-all" title={displayTitle}>
              {displayTitle}
            </h3>
            <p className="text-[11px] text-[var(--aurora-fg3)] mt-1 truncate">
              推荐配套：{formatMeta.appHint}
            </p>
          </div>
        </div>
      </div>

      {/* 视窗引擎模式切换与全屏工具栏 */}
      <div className="flex items-center justify-between px-3 py-2 bg-[var(--aurora-chip)]/60 rounded-xl border border-[var(--aurora-border)] text-xs gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span className="font-semibold text-[var(--aurora-fg1)]">应用内视窗</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          <div className="flex items-center gap-1 bg-black/20 p-0.5 rounded-lg border border-white/5">
            <button
              type="button"
              onClick={() => setViewEngine("embed")}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                viewEngine === "embed"
                  ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              原生视窗
            </button>
            {officeOnline && (
              <button
                type="button"
                onClick={() => setViewEngine("office")}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                  viewEngine === "office"
                    ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                }`}
              >
                微软引擎
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewEngine("meta")}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all cursor-pointer ${
                viewEngine === "meta"
                  ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                  : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              文件详情
            </button>
          </div>

          {/* Quick Fullscreen & Landscape Triggers */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                triggerHapticFeedback();
              }}
              title="全屏沉浸放映"
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)]/20 hover:bg-[var(--aurora-accent)]/30 text-[var(--aurora-accent)] text-[11px] font-semibold transition-all cursor-pointer"
            >
              <FiMaximize2 className="w-3.5 h-3.5" />
              <span>全屏放映</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsDocFullscreen(true);
                setIsDocLandscape(true);
                triggerHapticFeedback();
              }}
              title="横屏满屏放映"
              className="flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] text-[var(--aurora-fg2)] text-[11px] font-medium transition-all cursor-pointer"
            >
              <FiRotateCw className="w-3.5 h-3.5" />
              <span>横屏</span>
            </button>
          </div>
        </div>
      </div>

      {/* 1. 原生应用内嵌视窗 (支持 iOS QuickLook、原生多点触摸缩放) */}
      {viewEngine === "embed" && (
        <div className="w-full rounded-2xl overflow-hidden border border-[var(--aurora-border)] bg-black/80 shadow-2xl relative flex flex-col">
          {!isDocFullscreen ? (
            <div className="w-full bg-[var(--aurora-surface-solid)] p-2">
              <OfficeInline url={item.url} ext={ext} onOpenNative={resolved.localPath ? handleOpenNative : undefined} />
            </div>
          ) : (
            <div className="w-full h-[280px] flex flex-col items-center justify-center bg-black/60 text-white gap-2 text-xs">
              <span className="p-2.5 rounded-full bg-white/10 text-[var(--aurora-accent)] animate-pulse">
                <FiMaximize2 className="w-5 h-5" />
              </span>
              <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏沉浸放映视窗中呈现</span>
              <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(false);
                  setIsDocLandscape(false);
                }}
                className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
              >
                退出全屏放映
              </button>
            </div>
          )}
          <div className="px-3 py-2 bg-[var(--aurora-chip)]/90 border-t border-[var(--aurora-border)] flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] flex-wrap gap-2">
            <span>支持 iOS 原生 QuickLook 翻页与触摸手势</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-semibold cursor-pointer"
              >
                <FiMaximize2 className="w-3.5 h-3.5" />
                <span>全屏沉浸放映</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  setIsDocLandscape(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium cursor-pointer"
              >
                <FiRotateCw className="w-3.5 h-3.5" />
                <span>横屏</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. 微软官方云端 Office Web Viewer 视窗 */}
      {viewEngine === "office" && (
        <div className="w-full rounded-2xl overflow-hidden border border-[var(--aurora-border)] bg-black/80 shadow-2xl relative flex flex-col">
          {!isDocFullscreen ? (
            <iframe
              src={`https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(resolved.playUrl)}`}
              className="w-full h-[520px] sm:h-[620px] border-0 bg-white"
              title={displayTitle}
              allowFullScreen
            />
          ) : (
            <div className="w-full h-[280px] flex flex-col items-center justify-center bg-black/60 text-white gap-2 text-xs">
              <span className="p-2.5 rounded-full bg-white/10 text-[var(--aurora-accent)] animate-pulse">
                <FiMaximize2 className="w-5 h-5" />
              </span>
              <span className="text-[var(--aurora-fg1)] font-semibold">正在全屏沉浸放映视窗中呈现</span>
              <span className="text-[var(--aurora-fg3)] text-[11px]">底层渲染已自动挂起以节省内存与网络带宽</span>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(false);
                  setIsDocLandscape(false);
                }}
                className="mt-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11px] font-medium transition-all cursor-pointer"
              >
                退出全屏放映
              </button>
            </div>
          )}
          <div className="px-3 py-2 bg-[var(--aurora-chip)]/90 border-t border-[var(--aurora-border)] flex items-center justify-between text-[11px] text-[var(--aurora-fg3)] flex-wrap gap-2">
            <span>通过微软官方 Office Web Viewer 在线完整渲染</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-semibold cursor-pointer"
              >
                <FiMaximize2 className="w-3.5 h-3.5" />
                <span>全屏放映</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsDocFullscreen(true);
                  setIsDocLandscape(true);
                  triggerHapticFeedback();
                }}
                className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 font-medium cursor-pointer"
              >
                <FiRotateCw className="w-3.5 h-3.5" />
                <span>横屏</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. 本地文件元数据与路径详情 */}
      {viewEngine === "meta" && (
        <>
          {resolved.localPath ? (
            <div className="p-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 flex flex-col gap-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--aurora-fg3)] font-medium flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  本地物理文件已就绪
                </span>
                <button
                  type="button"
                  onClick={handleCopyPath}
                  className="text-[var(--aurora-accent)] hover:underline flex items-center gap-1 text-[11px]"
                >
                  {copied ? <FiCheck className="w-3 h-3 text-emerald-400" /> : <FiCopy className="w-3 h-3" />}
                  <span>{copied ? "已复制" : "复制绝对路径"}</span>
                </button>
              </div>
              <div className="p-2 rounded-lg bg-black/30 border border-white/5 font-mono text-[11px] text-[var(--aurora-fg2)] break-all select-all">
                {resolved.localPath}
              </div>
            </div>
          ) : (
            <div className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/30 text-xs text-[var(--aurora-fg3)]">
              网络远端设备文件直连隧道流
            </div>
          )}
        </>
      )}

      {/* Action Buttons */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={handleOpenNative}
          className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[var(--aurora-accent)] hover:opacity-90 active:scale-[0.98] text-white text-xs font-semibold shadow-md transition-all cursor-pointer"
        >
          <FiExternalLink className="w-4 h-4" />
          <span>在系统默认应用中打开</span>
        </button>

        {resolved.localPath && (
          <button
            type="button"
            onClick={handleRevealFolder}
            className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] active:scale-[0.98] text-[var(--aurora-fg1)] text-xs font-medium transition-all cursor-pointer"
          >
            <FiFolder className="w-4 h-4 text-amber-400" />
            <span>在访达/资源管理器中显示</span>
          </button>
        )}

        <a
          href={resolved.downloadUrl}
          download={displayTitle}
          className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:bg-[var(--aurora-surface)] active:scale-[0.98] text-[var(--aurora-fg1)] text-xs font-medium transition-all cursor-pointer col-span-1 sm:col-span-2"
        >
          <FiDownload className="w-4 h-4" />
          <span>下载原件并在手机 Office/WPS 打开</span>
        </a>
      </div>

      <div className="p-3 rounded-xl bg-[var(--aurora-chip)]/20 border border-[var(--aurora-border)] text-[11px] text-[var(--aurora-fg3)] leading-relaxed">
        提示：Memento 工作台已全面支持应用内直接预览 PPT、Excel、Word 与 PDF。手机端可通过 iOS QuickLook 直接翻阅幻灯片，桌面端可联动本地系统应用无损排版编辑。
      </div>
    </div>
  );
}
