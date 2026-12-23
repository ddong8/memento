"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { SiWechat } from "@/components/icons/BrandIcons";
import { resolveMediaUrl, getFilenameFromUrl } from "./media-utils";
import { markDirectFailed } from "@/lib/p2p";
import { mediaSource, readyMediaSource, useMediaTicketReady } from "@/lib/media-source";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { shareMediaFile } from "@/lib/media-share";

export interface ImageViewerItem {
  src: string;
  /** Optional fallback URL (e.g. server relay) used automatically when a direct `/p2p/` or local URL fails to load. */
  fallbackSrc?: string;
  /** Preferred durable URL for downloading/sharing (avoids ephemeral `/p2p/media/` SW paths). */
  downloadUrl?: string;
  /** Original local disk path on the device, preserved for desktop native share. */
  localPath?: string | null;
  alt?: string;
  title?: string;
}

export interface ImageViewerModalProps {
  images: Array<ImageViewerItem | string>;
  initialIndex?: number;
  isOpen: boolean;
  onClose: () => void;
}

const subscribeNoop = () => () => {};
const getClientMounted = () => true;
const getServerMounted = () => false;

export function ImageViewerModal({
  images,
  initialIndex = 0,
  isOpen,
  onClose,
}: ImageViewerModalProps) {
  const mounted = useSyncExternalStore(subscribeNoop, getClientMounted, getServerMounted);
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [zoomBadgeVisible, setZoomBadgeVisible] = useState(false);
  const [loadError, setLoadError] = useState<boolean>(false);
  const [useFallback, setUseFallback] = useState<boolean>(false);
  const zoomTimerRef = useRef<NodeJS.Timeout | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Sync index when initialIndex changes or modal opens
  const openSyncKey = isOpen ? `${initialIndex}:${images.length}` : "";
  const [prevOpenSyncKey, setPrevOpenSyncKey] = useState(openSyncKey);
  if (openSyncKey !== prevOpenSyncKey) {
    setPrevOpenSyncKey(openSyncKey);
    if (isOpen) {
      setCurrentIndex(Math.max(0, Math.min(initialIndex, Math.max(0, images.length - 1))));
      setZoom(1);
      setRotation(0);
      setPan({ x: 0, y: 0 });
      setLoadError(false);
      setUseFallback(false);
    }
  }

  // Sync zoom badge indicator when zoom or open state changes
  const [prevZoomState, setPrevZoomState] = useState<{ isOpen: boolean; zoom: number }>({ isOpen, zoom });
  if (prevZoomState.isOpen !== isOpen || prevZoomState.zoom !== zoom) {
    setPrevZoomState({ isOpen, zoom });
    setZoomBadgeVisible(isOpen);
  }

  useEffect(() => {
    if (!isOpen) return;
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => {
      setZoomBadgeVisible(false);
    }, 1100);
    return () => {
      if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    };
  }, [zoom, isOpen]);

  const zoomBadge = isOpen && zoomBadgeVisible ? Math.round(zoom * 100) : null;

  // Dragging and touch tracking
  const dragStartRef = useRef<{ x: number; y: number; startPanX: number; startPanY: number }>({
    x: 0,
    y: 0,
    startPanX: 0,
    startPanY: 0,
  });
  const touchStartRef = useRef<{
    x: number;
    y: number;
    time: number;
    dist: number;
    initialZoom: number;
  }>({ x: 0, y: 0, time: 0, dist: 0, initialZoom: 1 });
  const lastTapRef = useRef<number>(0);

  // Lock body scroll and notify mobile native shell when modal is active
  useMobileOverlay(isOpen, { bg: "#000000" });
  useDialogFocusTrap(dialogRef, isOpen && mounted);

  useEffect(() => {
    if (!isOpen) return;
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, [isOpen]);

  // Normalize image objects
  const normalizedList = useMemo(() => {
    return images.map((item) => {
      if (typeof item === "string") {
        const resolved = resolveMediaUrl(item);
        const name = getFilenameFromUrl(item);
        const primarySrc = resolved.playUrl || item;
        const fallbackSrc = resolved.relayUrl && resolved.relayUrl !== primarySrc ? resolved.relayUrl : undefined;
        return {
          src: primarySrc,
          fallbackSrc,
          downloadUrl: resolved.relayUrl || resolved.downloadUrl || primarySrc,
          localPath: resolved.localPath,
          title: name,
          alt: name,
        };
      }
      const resolved = resolveMediaUrl(item.src);
      const name = item.title || item.alt || getFilenameFromUrl(item.src);
      const primarySrc = resolved.playUrl || item.src;
      const fallbackCandidate = item.fallbackSrc || resolved.relayUrl;
      const fallbackSrc = fallbackCandidate && fallbackCandidate !== primarySrc ? fallbackCandidate : undefined;
      return {
        src: primarySrc,
        fallbackSrc,
        downloadUrl: item.downloadUrl || resolved.relayUrl || resolved.downloadUrl || primarySrc,
        localPath: item.localPath !== undefined ? item.localPath : resolved.localPath,
        title: name,
        alt: item.alt || name,
      };
    });
  }, [images]);

  const currentItem = normalizedList[currentIndex] || normalizedList[0];
  const mediaReady = useMediaTicketReady(isOpen && normalizedList.some(item => !!item.fallbackSrc || item.src.includes("/api/")));
  const activeSrc = mediaSource(useFallback && currentItem?.fallbackSrc ? currentItem.fallbackSrc : currentItem?.src || "", mediaReady) ?? "";

  const resetTransform = useCallback(() => {
    setZoom(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
    setLoadError(false);
    setUseFallback(false);
  }, []);

  const handlePrev = useCallback(() => {
    if (normalizedList.length <= 1) return;
    triggerHapticFeedback(12);
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : normalizedList.length - 1));
    resetTransform();
  }, [normalizedList.length, resetTransform]);

  const handleNext = useCallback(() => {
    if (normalizedList.length <= 1) return;
    triggerHapticFeedback(12);
    setCurrentIndex((prev) => (prev < normalizedList.length - 1 ? prev + 1 : 0));
    resetTransform();
  }, [normalizedList.length, resetTransform]);

  // Keyboard controls
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowLeft") {
        handlePrev();
      } else if (e.key === "ArrowRight") {
        handleNext();
      } else if (e.key === "+" || e.key === "=") {
        setZoom((z) => Math.min(5, Number((z + 0.25).toFixed(2))));
      } else if (e.key === "-" || e.key === "_") {
        setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))));
      } else if (e.key === "0" || e.key.toLowerCase() === "r") {
        resetTransform();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, handlePrev, handleNext, resetTransform]);

  // Mouse wheel zoom
  const handleWheel = (e: React.WheelEvent) => {
    e.stopPropagation();
    const delta = -e.deltaY;
    setZoom((prev) => {
      const step = delta > 0 ? 0.2 : -0.2;
      const next = Math.max(0.5, Math.min(5, Number((prev + step).toFixed(2))));
      return next;
    });
  };

  // Mouse drag to pan
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return; // Only primary button
    e.preventDefault();
    setIsDragging(true);
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      startPanX: pan.x,
      startPanY: pan.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging) return;
    const dx = e.clientX - dragStartRef.current.x;
    const dy = e.clientY - dragStartRef.current.y;
    setPan({
      x: dragStartRef.current.startPanX + dx,
      y: dragStartRef.current.startPanY + dy,
    });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  // Double click / tap toggle zoom
  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    triggerHapticFeedback(15);
    if (zoom > 1) {
      resetTransform();
    } else {
      setZoom(2.2);
    }
  };

  // Touch handlers for mobile pinch-to-zoom & swipe
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      // Pinch start
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      touchStartRef.current = {
        x: (e.touches[0].clientX + e.touches[1].clientX) / 2,
        y: (e.touches[0].clientY + e.touches[1].clientY) / 2,
        time: Date.now(),
        dist,
        initialZoom: zoom,
      };
    } else if (e.touches.length === 1) {
      const touch = e.touches[0];
      const now = Date.now();
      const timeDelta = now - lastTapRef.current;
      if (timeDelta < 300) {
        // Double tap!
        triggerHapticFeedback(15);
        if (zoom > 1) {
          resetTransform();
        } else {
          setZoom(2.2);
        }
        lastTapRef.current = 0;
        return;
      }
      lastTapRef.current = now;

      dragStartRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        startPanX: pan.x,
        startPanY: pan.y,
      };
      touchStartRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        time: now,
        dist: 0,
        initialZoom: zoom,
      };
      setIsDragging(true);
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      // Pinching
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      if (touchStartRef.current.dist > 0) {
        const scale = dist / touchStartRef.current.dist;
        const nextZoom = Math.max(0.6, Math.min(5, touchStartRef.current.initialZoom * scale));
        setZoom(Number(nextZoom.toFixed(2)));
      }
    } else if (e.touches.length === 1 && isDragging) {
      const touch = e.touches[0];
      const dx = touch.clientX - dragStartRef.current.x;
      const dy = touch.clientY - dragStartRef.current.y;
      if (zoom > 1) {
        setPan({
          x: dragStartRef.current.startPanX + dx,
          y: dragStartRef.current.startPanY + dy,
        });
      }
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (zoom < 1) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } else if (zoom > 5) {
      setZoom(5);
    }

    if (isDragging && e.changedTouches.length === 1 && zoom === 1) {
      const touch = e.changedTouches[0];
      const dx = touch.clientX - touchStartRef.current.x;
      const dt = Date.now() - touchStartRef.current.time;
      // Quick swipe gesture to switch images
      if (dt < 400 && Math.abs(dx) > 50 && normalizedList.length > 1) {
        if (dx > 0) {
          handlePrev();
        } else {
          handleNext();
        }
      }
    }
    setIsDragging(false);
  };

  // Safe file download handler
  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!currentItem) return;
    const rawTarget = currentItem.downloadUrl || currentItem.src;
    let resolvedTarget = (await readyMediaSource(rawTarget)) || rawTarget;
    try {
      const filename = currentItem.title || "image.png";
      let res = await fetch(resolvedTarget);
      if (res.status === 401 || res.status === 403) {
        const refreshed = await readyMediaSource(rawTarget, { force: true });
        if (refreshed) {
          resolvedTarget = refreshed;
          res = await fetch(resolvedTarget);
        }
      }
      if (!res.ok) throw new Error("Network response error");
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
      showInAppToast("已下载原图", filename);
    } catch {
      // Fallback: direct download link opening
      window.open(resolvedTarget, "_blank");
    }
  };

  if (!mounted || !isOpen || normalizedList.length === 0 || !currentItem) {
    return null;
  }

  const modalContent = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={currentItem.title || "图片预览"}
      className="memento-backdrop-scrim memento-fade-in fixed inset-0 z-[99999] flex items-center justify-center bg-black/92 select-none"
      onClick={onClose}
      onWheel={handleWheel}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      {/* Top Floating Control Bar */}
      <div
        data-image-viewer-topbar=""
        onClick={(e) => e.stopPropagation()}
        className="absolute inset-x-3 sm:inset-x-6 flex items-center justify-between gap-2 z-20 pointer-events-auto"
        style={{ top: "max(0.75rem, env(safe-area-inset-top, 0px))" }}
      >
        {/* Left: Title & Index Badge */}
        <div className="flex items-center gap-2 min-w-0 flex-1 max-w-[calc(100%-136px)] sm:max-w-md bg-white/10 hover:bg-white/15 backdrop-blur-xl border border-white/15 px-3 py-1.5 rounded-2xl shadow-lg transition-colors">
          {normalizedList.length > 1 && (
            <span className="text-xs font-mono font-semibold px-2 py-0.5 rounded-full bg-white text-[#1D1D1F] shrink-0 shadow-xs">
              {currentIndex + 1} / {normalizedList.length}
            </span>
          )}
          <span className="text-xs sm:text-sm font-medium text-white/95 truncate tracking-wide min-w-0">
            {currentItem.title}
          </span>
        </div>

        {/* Right: Actions (Zoom/Reset/Rotate on sm+, WeChat Share / Download / Close always reachable >= 36x36px) */}
        <div className="flex items-center gap-1 bg-black/55 backdrop-blur-xl border border-white/15 p-1 rounded-2xl shadow-2xl shrink-0">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(5, Number((z + 0.25).toFixed(2))))}
            className="memento-touch-target hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-xl text-white/80 hover:text-white hover:bg-white/15 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="放大"
          >
            <Icon name="zoom_in" size={16} />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
            className="memento-touch-target hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-xl text-white/80 hover:text-white hover:bg-white/15 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="缩小"
          >
            <Icon name="zoom_out" size={16} />
          </button>
          <button
            type="button"
            onClick={resetTransform}
            className="memento-touch-target hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-xl text-white/80 hover:text-white hover:bg-white/15 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="原图比例复位"
          >
            <Icon name="maximize" size={16} />
          </button>
          <button
            type="button"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            className="memento-touch-target hidden sm:inline-flex h-9 w-9 items-center justify-center rounded-xl text-white/80 hover:text-white hover:bg-white/15 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="顺时针旋转 90 度"
          >
            <Icon name="rotate" size={16} />
          </button>
          <button
            type="button"
            onClick={() =>
              void (async () => {
                const rawTarget = currentItem.downloadUrl || currentItem.src;
                const targetUrl = (await readyMediaSource(rawTarget)) || rawTarget;
                await shareMediaFile({
                  url: targetUrl,
                  localPath: currentItem.localPath,
                  filename: currentItem.title,
                  title: currentItem.title,
                  preferWeChat: true,
                });
              })()
            }
            className="memento-touch-target inline-flex h-9 w-9 items-center justify-center rounded-xl text-[#07C160] hover:bg-[#07C160]/20 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="分享图片"
          >
            <SiWechat className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="memento-touch-target inline-flex h-9 w-9 items-center justify-center rounded-xl text-white/80 hover:text-white hover:bg-white/15 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="下载原图"
          >
            <Icon name="download" size={16} />
          </button>
          <div className="w-px h-4 bg-white/20 mx-0.5" />
          <button
            type="button"
            onClick={onClose}
            className="memento-touch-target inline-flex h-9 w-9 items-center justify-center rounded-xl text-white/90 hover:text-white hover:bg-[var(--aurora-danger)]/80 transition-[background-color,color,transform] duration-150 active:scale-95"
            aria-label="关闭预览"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </div>

      {/* Zoom Ratio Floating Badge */}
      {zoomBadge !== null && (
        <div
          className="memento-pop-in absolute z-30 pointer-events-none px-3 py-1 rounded-full bg-black/80 border border-white/20 backdrop-blur-xl text-white text-xs font-mono font-semibold shadow-2xl"
          style={{ top: "calc(4rem + env(safe-area-inset-top, 0px))" }}
        >
          {zoomBadge}%
        </div>
      )}

      {/* Left Navigation Arrow */}
      {normalizedList.length > 1 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            handlePrev();
          }}
          className="memento-touch-target absolute left-2 sm:left-6 top-1/2 -translate-y-1/2 z-20 flex h-10 w-10 sm:h-12 sm:w-12 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-white/90 hover:text-white backdrop-blur-xl transition-[background-color,color,transform] duration-150 active:scale-90 shadow-xl"
          aria-label="上一张"
        >
          <Icon name="chevron_left" size={20} className="w-5 h-5 sm:w-6 sm:h-6" />
        </button>
      )}

      {/* Right Navigation Arrow */}
      {normalizedList.length > 1 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            handleNext();
          }}
          className="memento-touch-target absolute right-2 sm:right-6 top-1/2 -translate-y-1/2 z-20 flex h-10 w-10 sm:h-12 sm:w-12 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-white/90 hover:text-white backdrop-blur-xl transition-[background-color,color,transform] duration-150 active:scale-90 shadow-xl"
          aria-label="下一张"
        >
          <Icon name="chevron_right" size={20} className="w-5 h-5 sm:w-6 sm:h-6" />
        </button>
      )}

      {/* Center Image Container */}
      <div
        data-image-viewer-stage=""
        className="relative w-full h-full min-w-0 min-h-0 flex items-center justify-center overflow-hidden px-3 sm:px-12"
        onMouseDown={handleMouseDown}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        style={{
          paddingTop: "calc(3.75rem + env(safe-area-inset-top, 0px))",
          paddingBottom:
            normalizedList.length > 1
              ? "calc(5rem + max(env(safe-area-inset-bottom, 0px), var(--memento-tabbar-inset, 0px)))"
              : "calc(1.25rem + max(env(safe-area-inset-bottom, 0px), var(--memento-tabbar-inset, 0px)))",
          cursor: zoom > 1 ? (isDragging ? "grabbing" : "grab") : "zoom-out",
          touchAction: "none",
        }}
      >
        {loadError ? (
          <div
            onClick={(e) => e.stopPropagation()}
            className="memento-pop-in flex flex-col items-center justify-center p-6 sm:p-8 rounded-2xl bg-white/10 backdrop-blur-xl border border-white/15 text-center max-w-sm mx-4 shadow-2xl"
          >
            <span className="p-3.5 rounded-full bg-[var(--aurora-warn)]/20 text-[var(--aurora-warn)] mb-3 shadow-inner"><Icon name="image" size={22} /></span>
            <p className="text-white font-semibold text-sm mb-1">{currentItem.title || "图片资源无法访问"}</p>
            <p className="text-white/60 text-xs font-mono break-all mb-3 px-2 line-clamp-2">{activeSrc}</p>
            <p className="text-white/40 text-[11.5px] leading-relaxed mb-4">
              文件不存在、已被系统清理或对应设备当前处于离线状态
            </p>
            <button
              type="button"
              onClick={() => {
                setLoadError(false);
                if (currentItem.fallbackSrc) setUseFallback(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white text-xs font-medium transition-colors"
            >
              <Icon name="refresh" size={13} />
              <span>重试加载</span>
            </button>
          </div>
        ) : (
          <img
            key={activeSrc}
            src={activeSrc || undefined}
            alt={currentItem.alt || currentItem.title}
            onError={() => {
              if (activeSrc.startsWith("/p2p/")) {
                markDirectFailed(activeSrc);
              }
              if (!useFallback && currentItem.fallbackSrc && activeSrc !== currentItem.fallbackSrc) {
                setUseFallback(true);
              } else {
                setLoadError(true);
              }
            }}
            draggable={false}
            onDoubleClick={handleDoubleClick}
            onClick={(e) => {
              // If zoomed in, don't trigger background close when clicking on the image
              e.stopPropagation();
            }}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg)`,
              transition: isDragging ? "none" : "transform 0.22s cubic-bezier(0.16, 1, 0.3, 1)",
            }}
            className="w-auto h-auto max-w-full max-h-full object-contain rounded-xl shadow-2xl select-none will-change-transform"
          />
        )}
      </div>

      {/* Bottom Thumbnail Strip (Only when multiple images exist) */}
      {normalizedList.length > 1 && (
        <div
          data-image-viewer-thumbs=""
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-x-0 flex justify-center z-20 pointer-events-none"
          style={{
            bottom: "calc(0.75rem + max(env(safe-area-inset-bottom, 0px), var(--memento-tabbar-inset, 0px)))",
          }}
        >
          <div className="flex items-center gap-2 max-w-[92vw] overflow-x-auto py-1.5 px-3 rounded-2xl bg-black/60 backdrop-blur-xl border border-white/15 shadow-2xl pointer-events-auto scrollbar-none">
            {normalizedList.map((item, idx) => {
              const isActive = idx === currentIndex;
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    setCurrentIndex(idx);
                    resetTransform();
                  }}
                  className={`relative w-11 h-11 sm:w-13 sm:h-13 rounded-xl overflow-hidden border-2 transition-[border-color,opacity,transform] duration-150 shrink-0 ${
                    isActive
                      ? "border-white ring-2 ring-white/40 scale-105 opacity-100"
                      : "border-transparent opacity-50 hover:opacity-85 hover:border-white/30"
                  }`}
                >
                  <img
                    src={mediaSource(item.src, mediaReady) ?? undefined}
                    alt={`Thumbnail ${idx + 1}`}
                    onError={(e) => {
                      if (item.fallbackSrc && !e.currentTarget.dataset.fallbackApplied) {
                        e.currentTarget.dataset.fallbackApplied = "1";
                        e.currentTarget.src = item.fallbackSrc;
                      }
                    }}
                    className="w-full h-full object-cover"
                  />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  return createPortal(modalContent, document.body);
}
