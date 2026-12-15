"use client";

import type { VendorDocument, VendorWindow, VendorVideo, VendorElement } from "@/lib/vendor-dom";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useIsClient } from "@/hooks/useClientEnv";
import { useLandscapeFullscreen } from "@/hooks/useLandscapeFullscreen";
import { FiPlay, FiPause, FiVolume2, FiVolumeX, FiMaximize2, FiMinimize2, FiDownload, FiExternalLink, FiCopy, FiCheck, FiAlertCircle, FiVideo, FiFileText, FiRotateCw, FiX, FiFolder, FiSidebar, FiShare2, FiRepeat, FiLayers, FiCamera, FiLock, FiUnlock, FiSearch, FiSliders, FiSmartphone } from "react-icons/fi";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { desktop } from "@/lib/desktop";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { shareMediaFile } from "@/lib/media-share";
import { deviceRelayUrl, fileDevice } from "@/lib/file-devices";
import { directMediaUrl, markDirectFailed } from "@/lib/p2p";
import { cacheVideoInBackground, evictCachedVideo, getCachedVideoUrl, peekCachedVideoUrl } from "@/lib/video-cache";
import { useMediaInspector } from "./MediaInspectorContext";
import { formatTime, isLocalFilePath, parseVttCues, resolveMediaUrl, safeDecodePath, srtToVtt, type SubtitleCue, type ResolvedMedia } from "./media-utils";
import { useMediaSessionIntegration } from "./media-session";

export interface VideoPlayerProps {
  src: string;
  title?: string;
  poster?: string;
  downloadUrl?: string;
  autoPlay?: boolean;
  className?: string;
  subtitles?: string | string[] | Array<{ src: string; label?: string; lang?: string }>;
}

export function VideoPlayer({
  src,
  title,
  poster,
  downloadUrl,
  autoPlay = false,
  className = "",
  subtitles,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const latestVideoElRef = useRef<HTMLVideoElement | null>(null);
  const setVideoElementRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (el) {
      latestVideoElRef.current = el;
    }
  }, []);
  const containerRef = useRef<HTMLDivElement>(null);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [volume, setVolume] = useState<number>(1);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(() => {
    if (typeof window === "undefined") return 1;
    try {
      const saved = localStorage.getItem("memento_media_playback_rate");
      const parsed = saved ? parseFloat(saved) : 1;
      return parsed > 0 && parsed <= 3 ? parsed : 1;
    } catch {
      return 1;
    }
  });
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [isPseudoFullscreen, setIsPseudoFullscreen] = useState<boolean>(false);
  const {
    isLandscape: isLandscapeRotated,
    toggleLandscape,
    resetLandscape,
    landscapeStyle: landscapeRotatedStyle,
  } = useLandscapeFullscreen({ zIndex: 999999 });
  const effectiveFullscreen = isFullscreen || isPseudoFullscreen;
  const [showControls, setShowControls] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [hasError, setHasError] = useState<boolean>(false);
  const [bufferedProgress, setBufferedProgress] = useState<number>(0);
  const [copied, setCopied] = useState<boolean>(false);
  const [showRateMenu, setShowRateMenu] = useState<boolean>(false);
  const [quality, setQuality] = useState<"1080p" | "720p">("1080p");
  const [showQualityMenu, setShowQualityMenu] = useState<boolean>(false);
  const [showMobileMoreMenu, setShowMobileMoreMenu] = useState<boolean>(false);
  const isClientMounted = useIsClient();
  const savedTimeBeforePortal = useRef<number>(0);
  const wasPlayingBeforePortal = useRef<boolean>(false);
  const [vttBlobUrl, setVttBlobUrl] = useState<string | null>(null);
  const [hasSubtitles, setHasSubtitles] = useState<boolean>(false);
  const [subtitlesVisible, setSubtitlesVisible] = useState<boolean>(true);
  const [shouldPreload, setShouldPreload] = useState<boolean>(Boolean(autoPlay));
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);

  // Advanced Video Player Enhancements
  const [brightness, setBrightness] = useState<number>(1.0);
  const [fitMode, setFitMode] = useState<"contain" | "cover" | "fill">("contain");
  const [gestureOverlay, setGestureOverlay] = useState<{ type: "brightness" | "volume"; value: number } | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{ time: number; x: number; percent: number } | null>(null);
  const [resumeNotice, setResumeNotice] = useState<{ pos: number } | null>(null);
  const [flashAction, setFlashAction] = useState<{ label: string; icon: IconName; id: number } | null>(null);
  const [isRecovering, setIsRecovering] = useState<boolean>(false);
  const [isCapturing, setIsCapturing] = useState<boolean>(false);
  const [abLoop, setAbLoop] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [audioBoost, setAudioBoost] = useState<boolean>(false);
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[]>([]);
  const [showTranscript, setShowTranscript] = useState<boolean>(false);
  const [transcriptSearch, setTranscriptSearch] = useState<string>("");
  const [isScreenLocked, setIsScreenLocked] = useState<boolean>(false);
  const [longPressSpeed, setLongPressSpeed] = useState<number | null>(null);
  const [filterMode, setFilterMode] = useState<"normal" | "vivid" | "warm">("normal");

  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const flashTimerRef = useRef<NodeJS.Timeout | null>(null);
  const resumeTimerRef = useRef<NodeJS.Timeout | null>(null);
  const gestureHideTimerRef = useRef<NodeJS.Timeout | null>(null);
  const hideControlsTimer = useRef<NodeJS.Timeout | null>(null);
  const captureTimerRef = useRef<NodeJS.Timeout | null>(null);
  const qualityTimerRef = useRef<NodeJS.Timeout | null>(null);
  const copiedTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastTimeUpdateRef = useRef<number>(0);
  const lastSavePosTimeRef = useRef<number>(0);
  const retryCountRef = useRef<number>(0);
  const [retryCount, setRetryCount] = useState<number>(0);
  const retryTimerRef = useRef<NodeJS.Timeout | null>(null);
  const touchStartRef = useRef<{
    x: number;
    y: number;
    time: number;
    brightness: number;
    volume: number;
    mode: "none" | "vertical" | "horizontal";
  }>({ x: 0, y: 0, time: 0, brightness: 1.0, volume: 1.0, mode: "none" });

  const triggerFlashAction = useCallback((label: string, icon: IconName) => {
    setFlashAction({ label, icon, id: Date.now() });
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashAction(null), 500);
  }, []);

  const cycleFitMode = useCallback(() => {
    const modes: Array<"contain" | "cover" | "fill"> = ["contain", "cover", "fill"];
    setFitMode((prev) => {
      const nextIdx = (modes.indexOf(prev) + 1) % modes.length;
      const nextMode = modes[nextIdx];
      const labels = {
        contain: "适应屏幕（原比例）",
        cover: "居中裁剪铺满",
        fill: "拉伸填满全屏",
      };
      triggerFlashAction(labels[nextMode], "layers");
      return nextMode;
    });
  }, [triggerFlashAction]);

  const markPreloadActive = useCallback(() => {
    setShouldPreload(true);
  }, []);

  // Auto-discover companion subtitle file (e.g. 岁末余晖_字幕.srt or *.vtt)
  useEffect(() => {
    const controller = new AbortController();
    let canceled = false;
    let createdUrl: string | null = null;

    const probeSubtitle = async () => {
      const candidates: string[] = [];
      if (typeof subtitles === "string") {
        candidates.push(subtitles);
      } else if (Array.isArray(subtitles)) {
        for (const s of subtitles) {
          if (typeof s === "string") candidates.push(s);
          else if (s?.src) candidates.push(s.src);
        }
      }

      // Only auto-probe companion subtitle files if explicitly configured or if dealing with a clean local file path
      if (candidates.length === 0 && isLocalFilePath(src)) {
        const cleanPath = safeDecodePath(src).replace(/^file:\/\//, "");
        const baseName = cleanPath.replace(/\.[a-zA-Z0-9]+$/, "");
        candidates.push(`${baseName}_字幕.srt`, `${baseName}.vtt`, `${baseName}.srt`);
      }

      for (const cand of candidates) {
        if (canceled || controller.signal.aborted) break;
        try {
          const resolvedSub = resolveMediaUrl(cand);
          if (!resolvedSub.playUrl) continue;
          const res = await fetch(resolvedSub.playUrl, { method: "GET", signal: controller.signal });
          if (canceled || controller.signal.aborted) break;
          if (res.ok) {
            const rawText = await res.text();
            if (canceled || controller.signal.aborted) break;
            if (rawText && (rawText.includes("-->") || rawText.includes("WEBVTT"))) {
              const vttContent = srtToVtt(rawText);
              const blob = new Blob([vttContent], { type: "text/vtt;charset=utf-8" });
              const url = URL.createObjectURL(blob);
              if (canceled || controller.signal.aborted) {
                URL.revokeObjectURL(url);
                return;
              }
              createdUrl = url;
              setVttBlobUrl(createdUrl);
              setSubtitleCues(parseVttCues(vttContent));
              setHasSubtitles(true);
              setSubtitlesVisible(true);
              return;
            }
          }
        } catch {
          // try next
        }
      }

      if (!canceled && !controller.signal.aborted) {
        setHasSubtitles(false);
        setSubtitleCues([]);
        setVttBlobUrl(null);
      }
    };

    probeSubtitle();

    return () => {
      canceled = true;
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
    };
  }, [src, subtitles]);

  const [autoPoster, setAutoPoster] = useState<string | null>(null);

  // Auto-discover companion cover poster (only for local files on desktop to avoid remote probing storms)
  useEffect(() => {
    if (poster) return;
    const d = desktop();
    // Only probe local companion files in desktop client with native filesystem access
    if (!d || !isLocalFilePath(src)) return;

    let canceled = false;

    const probePoster = async () => {
      const candidates: string[] = [];
      const cleanPath = safeDecodePath(src).replace(/^file:\/\//, "");
      const baseName = cleanPath.replace(/\.[a-zA-Z0-9]+$/, "");
      candidates.push(`${baseName}.jpg`, `${baseName}_cover.jpg`, `${baseName}_封面.jpg`);

      for (const cand of candidates) {
        if (canceled) break;
        try {
          const resolvedImg = resolveMediaUrl(cand);
          if (!resolvedImg.playUrl) continue;
          const res = await fetch(resolvedImg.playUrl, { method: "HEAD" });
          if (res.ok) {
            if (!canceled) {
              setAutoPoster(resolvedImg.playUrl);
            }
            return;
          }
        } catch {
          // ignore
        }
      }
    };

    probePoster();
    return () => {
      canceled = true;
    };
  }, [src, poster]);

  // Mobile Touch Gestures: Double-tap seek, Long-press 2x speed, Vertical Swipe Brightness & Volume
  const [isLongPressing2x, setIsLongPressing2x] = useState<boolean>(false);
  const [seekFeedback, setSeekFeedback] = useState<{ text: string; direction: "left" | "right" } | null>(null);
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastTapRef = useRef<{ time: number; x: number }>({ time: 0, x: 0 });
  const seekFeedbackTimerRef = useRef<NodeJS.Timeout | null>(null);
  const originalRateBeforeLongPressRef = useRef<number>(playbackRate);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isScreenLocked) {
      triggerFlashAction("屏幕已锁定", "lock");
      return;
    }
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const rect = e.currentTarget.getBoundingClientRect();
    const touchX = touch.clientX - rect.left;
    const touchY = touch.clientY - rect.top;

    const now = e.timeStamp;
    touchStartRef.current = {
      x: touchX,
      y: touchY,
      time: now,
      brightness,
      volume,
      mode: "none",
    };

    const timeDelta = now - lastTapRef.current.time;
    const distDelta = Math.abs(touchX - lastTapRef.current.x);

    if (timeDelta < 320 && distDelta < 70) {
      // Double tap detected!
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      lastTapRef.current = { time: 0, x: 0 };

      const v = videoRef.current;
      if (!v) return;

      if (touchX < rect.width * 0.38) {
        // Rewind 5s
        v.currentTime = Math.max(0, v.currentTime - 5);
        setCurrentTime(v.currentTime);
        setSeekFeedback({ text: "-5秒", direction: "left" });
        triggerFlashAction("-5秒", "rewind");
      } else if (touchX > rect.width * 0.62) {
        // Fast forward 5s
        v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5);
        setCurrentTime(v.currentTime);
        setSeekFeedback({ text: "+5秒", direction: "right" });
        triggerFlashAction("+5秒", "fast_forward");
      } else {
        // Center double tap: toggle fullscreen
        toggleFullscreen();
      }

      if (seekFeedbackTimerRef.current) clearTimeout(seekFeedbackTimerRef.current);
      seekFeedbackTimerRef.current = setTimeout(() => setSeekFeedback(null), 850);
      return;
    }

    lastTapRef.current = { time: now, x: touchX };

    // Dynamic long-press: left half 0.5x slow motion, right half 2.0x fast forward
    if (isPlaying) {
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = setTimeout(() => {
        const v = videoRef.current;
        if (!v) return;
        originalRateBeforeLongPressRef.current = v.playbackRate;
        const targetRate = touchX < rect.width * 0.45 ? 0.5 : 2.0;
        v.playbackRate = targetRate;
        setLongPressSpeed(targetRate);
        setIsLongPressing2x(true);
        triggerHapticFeedback(18);
      }, 350);
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isScreenLocked) return;
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const rect = e.currentTarget.getBoundingClientRect();
    const touchX = touch.clientX - rect.left;
    const touchY = touch.clientY - rect.top;

    const dx = touchX - touchStartRef.current.x;
    const dy = touchY - touchStartRef.current.y;

    if (touchStartRef.current.mode === "none") {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        touchStartRef.current.mode = "vertical";
        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      } else if (Math.abs(dx) > 15 && Math.abs(dx) > Math.abs(dy)) {
        touchStartRef.current.mode = "horizontal";
        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      }
    }

    if (touchStartRef.current.mode === "vertical") {
      const v = videoRef.current;
      const sensitivity = rect.height * 0.85 || 300;
      const delta = (touchStartRef.current.y - touchY) / sensitivity;

      if (touchStartRef.current.x < rect.width * 0.45) {
        // Left side: Screen brightness
        const nextB = Math.max(0.3, Math.min(1.5, touchStartRef.current.brightness + delta));
        setBrightness(nextB);
        const percent = Math.round(((nextB - 0.3) / 1.2) * 100);
        setGestureOverlay({ type: "brightness", value: percent });
      } else if (touchStartRef.current.x > rect.width * 0.55 && v) {
        // Right side: Volume
        const nextV = Math.max(0, Math.min(1, touchStartRef.current.volume + delta));
        v.volume = nextV;
        setVolume(nextV);
        if (nextV === 0) {
          v.muted = true;
          setIsMuted(true);
        } else if (isMuted) {
          v.muted = false;
          setIsMuted(false);
        }
        setGestureOverlay({ type: "volume", value: Math.round(nextV * 100) });
      }
    }
  };

  const handleTouchEnd = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    if (isLongPressing2x) {
      const v = videoRef.current;
      if (v) {
        v.playbackRate = originalRateBeforeLongPressRef.current;
      }
      setIsLongPressing2x(false);
      setLongPressSpeed(null);
    }
    if (gestureHideTimerRef.current) clearTimeout(gestureHideTimerRef.current);
    gestureHideTimerRef.current = setTimeout(() => {
      setGestureOverlay(null);
    }, 600);
    touchStartRef.current.mode = "none";
  };

  const handleTouchCancel = handleTouchEnd;

  const inspector = useMediaInspector();
  const isPlayingInInspector = Boolean(
    inspector?.isOpen && inspector?.activeMedia && safeDecodePath(inspector.activeMedia.url) === safeDecodePath(src)
  );

  // Compute active source according to chosen quality (1080p vs 720p stream)
  const activeSrc = React.useMemo(() => {
    if (quality === "720p" && src.toLowerCase().endsWith(".mp4") && !src.toLowerCase().includes("_720p")) {
      return src.replace(/\.mp4$/i, "_720p.mp4");
    }
    return src;
  }, [src, quality]);

  const relayMedia = useMemo(() => resolveMediaUrl(activeSrc), [activeSrc]);
  const [resolved, setResolved] = useState<ResolvedMedia>(() => relayMedia);
  const [cachedBlobUrl, setCachedBlobUrl] = useState<string | null>(() => peekCachedVideoUrl(relayMedia.playUrl));
  const [isCached, setIsCached] = useState<boolean>(() => Boolean(peekCachedVideoUrl(relayMedia.playUrl)));
  // A file on one of the user's devices plays straight from it over WebRTC when a direct path exists
  // (same LAN, IPv6, punched NAT), else through the server's stream URL. Briefly held back while trying.
  const [direct, setDirect] = useState<"trying" | "on" | "off">(() =>
    !peekCachedVideoUrl(relayMedia.playUrl) && relayMedia.playUrl.includes("/files/stream/") ? "trying" : "off"
  );
  const [prevActiveSrc, setPrevActiveSrc] = useState(activeSrc);
  if (prevActiveSrc !== activeSrc) {
    const memHit = peekCachedVideoUrl(relayMedia.playUrl);
    setPrevActiveSrc(activeSrc);
    setResolved(relayMedia);
    setCachedBlobUrl(memHit);
    setIsCached(Boolean(memHit));
    setHasError(false);
    setIsLoading(true);
    setDirect(!memHit && relayMedia.playUrl.includes("/files/stream/") ? "trying" : "off");
  }
  // 播放缓存：等整片缓冲完或看完再下载存盘，不在开播时另起一路整片下载和播放抢带宽（慢线路上会卡）
  const cacheAfterPlayback = useCallback(() => {
    if (isCached || !relayMedia.playUrl) return;
    void cacheVideoInBackground(relayMedia.playUrl).then((blobUrl) => {
      if (blobUrl) setIsCached(true);
    });
  }, [isCached, relayMedia.playUrl]);
  const resumeAtRef = useRef<number | null>(null);
  // Check persistent Cache API on mount / src change so replays and page revisits open straight from local disk
  useEffect(() => {
    if (peekCachedVideoUrl(relayMedia.playUrl)) return;
    let cancelled = false;
    void getCachedVideoUrl(relayMedia.playUrl).then((blobUrl) => {
      if (cancelled || !blobUrl) return;
      setIsCached(true);
      const v = videoRef.current;
      if (!v || (v.paused && v.currentTime === 0)) {
        setCachedBlobUrl(blobUrl);
        setDirect("off");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [relayMedia.playUrl]);

  useEffect(() => {
    if (cachedBlobUrl || !relayMedia.playUrl.includes("/files/stream/")) {
      return;
    }
    let cancelled = false;
    void directMediaUrl(relayMedia.playUrl).then((url) => {
      if (cancelled) return;
      if (url) setResolved({ ...relayMedia, playUrl: url });
      setDirect(url ? "on" : "off");
    });
    return () => {
      cancelled = true;
    };
  }, [relayMedia, cachedBlobUrl]);

  // Viewport Intersection Preload Pipeline (instant first frame playback)
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry.isIntersecting) {
          markPreloadActive();
          setShouldPreload(true);
        }
      },
      { threshold: 0.25 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [markPreloadActive]);

  const filteredCues = React.useMemo(() => {
    if (!transcriptSearch.trim()) return subtitleCues;
    const q = transcriptSearch.trim().toLowerCase();
    return subtitleCues.filter((c) => c.text.toLowerCase().includes(q));
  }, [subtitleCues, transcriptSearch]);

  // Reset timeupdate throttle when video source changes
  useEffect(() => {
    lastTimeUpdateRef.current = 0;
  }, [src]);

  // Release GPU hardware video decoder, AudioContext, and all pending timers on unmount
  useEffect(() => {
    return () => {
      const v = videoRef.current ?? latestVideoElRef.current;
      latestVideoElRef.current = null;
      if (v) {
        try {
          v.pause();
          v.removeAttribute("src");
          v.load();
        } catch {
          // ignore
        }
      }
      if (audioCtxRef.current) {
        try {
          void Promise.resolve(audioCtxRef.current.close()).catch(() => {});
        } catch {
          // ignore
        }
        audioCtxRef.current = null;
        gainNodeRef.current = null;
      }
      const timers = [
        flashTimerRef,
        resumeTimerRef,
        gestureHideTimerRef,
        retryTimerRef,
        longPressTimerRef,
        seekFeedbackTimerRef,
        hideControlsTimer,
        captureTimerRef,
        qualityTimerRef,
        copiedTimerRef,
      ];
      for (const timerRef of timers) {
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      }
    };
  }, []);

  const videoFilterStyle = React.useMemo(() => {
    const parts: string[] = [];
    if (brightness !== 1) parts.push(`brightness(${brightness})`);
    if (filterMode === "vivid") {
      parts.push("contrast(1.24) saturate(1.16) brightness(1.02)");
    } else if (filterMode === "warm") {
      parts.push("sepia(0.25) hue-rotate(-12deg) brightness(0.94) contrast(1.06)");
    }
    return parts.length > 0 ? parts.join(" ") : undefined;
  }, [brightness, filterMode]);

  const { playUrl, downloadUrl: resolvedDownload, localPath, filename: resolvedFilename } = resolved;
  const effectivePlayUrl = cachedBlobUrl || playUrl;
  const displayTitle = (title && title.includes(".") ? title : "") || resolvedFilename || title || "video-file";
  const finalDownloadUrl = downloadUrl || cachedBlobUrl || resolvedDownload || playUrl;

  let downloadFilename = displayTitle;
  const ext = resolvedFilename.split(".").pop();
  if (ext && !downloadFilename.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) {
    downloadFilename = `${downloadFilename}.${ext}`;
  }

  const effectivePoster = poster || autoPoster || undefined;

  const videoSrc = React.useMemo(() => {
    if (!effectivePlayUrl || (!cachedBlobUrl && direct === "trying")) return "";
    if (effectivePlayUrl.includes("#") || effectivePlayUrl.startsWith("blob:")) return effectivePlayUrl;
    // 仅在无封面且处于 iOS WebKit 环境下追加 #t=0.001 强制首帧渲染
    // 桌面端及 Android 凭借 preload="metadata" 即可原生秒出首帧，避免引发二次 Range Seek
    const isIOS =
      typeof navigator !== "undefined" &&
      (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
    if (!effectivePoster && isIOS) {
      return `${effectivePlayUrl}#t=0.001`;
    }
    return effectivePlayUrl;
  }, [effectivePlayUrl, cachedBlobUrl, effectivePoster, direct]);

  // After switching from the direct path back to the server mid-play, carry on from the same spot
  useEffect(() => {
    const v = videoRef.current;
    const at = resumeAtRef.current;
    if (!v || at === null || !videoSrc) return;
    const onMeta = () => {
      v.currentTime = at;
      v.play().catch(() => {});
      resumeAtRef.current = null;
    };
    v.addEventListener("loadedmetadata", onMeta, { once: true });
    return () => v.removeEventListener("loadedmetadata", onMeta);
  }, [videoSrc]);

  // Native MediaSession (Now Playing / Lock Screen / Dynamic Island) Integration
  useMediaSessionIntegration({
    mediaRef: videoRef,
    title: displayTitle,
    poster: effectivePoster,
    isPlaying,
    duration,
    currentTime,
    playbackRate: longPressSpeed || playbackRate,
  });

  // Auto-hide controls during playback
  const triggerControlsActivity = useCallback(() => {
    setShowControls(true);
    if (hideControlsTimer.current) clearTimeout(hideControlsTimer.current);
    if (isPlaying) {
      hideControlsTimer.current = setTimeout(() => {
        setShowControls(false);
        setShowRateMenu(false);
        setShowQualityMenu(false);
        setShowMobileMoreMenu(false);
      }, 2500);
    }
  }, [isPlaying]);

  const cycleFilterMode = useCallback(() => {
    setFilterMode((prev) => {
      if (prev === "normal") {
        triggerFlashAction("代码对比度提亮", "sparkles");
        return "vivid";
      }
      if (prev === "vivid") {
        triggerFlashAction("夜间暖光护眼", "moon");
        return "warm";
      }
      triggerFlashAction("标准原画色彩", "sliders");
      return "normal";
    });
    triggerControlsActivity();
  }, [triggerControlsActivity, triggerFlashAction]);

  const handleVideoError = useCallback(() => {
    const v = videoRef.current;
    const currentPos = v?.currentTime || currentTime;

    if (cachedBlobUrl) {
      // Cached blob failed or was evicted: drop it and fall back seamlessly to the remote stream
      void evictCachedVideo(relayMedia.playUrl);
      resumeAtRef.current = currentPos;
      setCachedBlobUrl(null);
      setIsCached(false);
      return;
    }

    if (direct === "on") {
      // The direct path broke (device left the network, say): continue through the server
      markDirectFailed(resolved.playUrl);
      resumeAtRef.current = currentPos;
      setDirect("off");
      setResolved(resolveMediaUrl(activeSrc));
      return;
    }

    if (resolved.playUrl.startsWith("memento-media://")) {
      // If desktop local IPC protocol encounters an issue, gracefully fall back to the authenticated device tunnel stream
      const fallbackUrl = resolved.relayUrl || deviceRelayUrl(localPath || "", resolvedFilename, fileDevice(localPath), localStorage.getItem("dr_token"));
      resumeAtRef.current = currentPos;
      setResolved((prev) => ({
        ...prev,
        playUrl: fallbackUrl,
        downloadUrl: prev.downloadUrl || fallbackUrl,
      }));
      return;
    }

    if (retryCountRef.current < 3) {
      retryCountRef.current += 1;
      setRetryCount(retryCountRef.current);
      setIsRecovering(true);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        if (videoRef.current) {
          const baseSrc = videoSrc.replace(/([?&])_retry=\d+/, "").replace(/([?&])_t=\d+/, "");
          const sep = baseSrc.includes("?") ? "&" : "?";
          const retryUrl = `${baseSrc}${sep}_retry=${retryCountRef.current}&_t=${Date.now()}`;
          videoRef.current.src = retryUrl;
          videoRef.current.load();

          const onCanPlayOnce = () => {
            if (videoRef.current) {
              videoRef.current.currentTime = currentPos;
              videoRef.current.play().catch(() => {});
            }
            setIsRecovering(false);
            setHasError(false);
            retryCountRef.current = 0;
            setRetryCount(0);
            videoRef.current?.removeEventListener("canplay", onCanPlayOnce);
          };
          videoRef.current.addEventListener("canplay", onCanPlayOnce, { once: true });
        }
      }, retryCountRef.current * 1000);
      return;
    }

    setIsLoading(false);
    setIsRecovering(false);
    setHasError(true);
  }, [currentTime, videoSrc, direct, resolved.playUrl, resolved.relayUrl, activeSrc, cachedBlobUrl, relayMedia.playUrl, localPath, resolvedFilename]);

  const togglePlay = useCallback(() => {
    markPreloadActive();
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
      triggerFlashAction("播放", "play");
    } else {
      v.pause();
      triggerFlashAction("暂停", "pause");
    }
  }, [markPreloadActive, triggerFlashAction]);

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = videoRef.current;
    if (!v) return;
    const time = Number(e.target.value);
    v.currentTime = time;
    setCurrentTime(time);
    triggerControlsActivity();
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = videoRef.current;
    if (!v) return;
    const val = Number(e.target.value);
    v.volume = val;
    setVolume(val);
    if (val === 0) {
      v.muted = true;
      setIsMuted(true);
    } else if (isMuted) {
      v.muted = false;
      setIsMuted(false);
    }
    triggerControlsActivity();
    triggerFlashAction(`音量 ${Math.round(val * 100)}%`, val === 0 ? "volume_off" : "volume");
  };

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setIsMuted(v.muted);
    triggerControlsActivity();
    triggerFlashAction(v.muted ? "静音" : `音量 ${Math.round(volume * 100)}%`, v.muted ? "volume_off" : "volume");
  };

  const captureFrame = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return;
    try {
      setIsCapturing(true);
      const canvas = document.createElement("canvas");
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);

      canvas.toBlob(async (blob) => {
        if (!blob) return;
        const timeStr = formatTime(v.currentTime).replace(":", "-");
        const filename = `${displayTitle}_${timeStr}.png`;

        if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
          try {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            showInAppToast("已复制截图", `已将 ${formatTime(v.currentTime)} 原画帧复制到剪贴板`);
          } catch {
            // fallback
          }
        }

        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);

        triggerFlashAction("已截取原画帧", "camera");
        if (captureTimerRef.current) clearTimeout(captureTimerRef.current);
        captureTimerRef.current = setTimeout(() => setIsCapturing(false), 300);
      }, "image/png");
    } catch (e) {
      setIsCapturing(false);
      console.warn("captureFrame failed", e);
    }
  }, [displayTitle, triggerFlashAction]);

  const stepFrame = useCallback((deltaSec: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (!v.paused) v.pause();
    const target = Math.max(0, Math.min(v.duration || Infinity, v.currentTime + deltaSec));
    v.currentTime = target;
    setCurrentTime(target);
    triggerControlsActivity();
    triggerFlashAction(`${deltaSec > 0 ? "+1帧" : "-1帧"} (${formatTime(target)})`, deltaSec > 0 ? "skip_next" : "skip_prev");
  }, [triggerControlsActivity, triggerFlashAction]);

  const toggleAbPoint = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const cur = v.currentTime;
    setAbLoop((prev) => {
      if (prev.a === null) {
        triggerFlashAction(`已设A点: ${formatTime(cur)}`, "repeat");
        return { a: cur, b: null };
      }
      if (prev.b === null) {
        if (cur > prev.a) {
          triggerFlashAction(`已开启 A-B 循环 (${formatTime(prev.a)} - ${formatTime(cur)})`, "repeat");
          return { a: prev.a, b: cur };
        } else {
          triggerFlashAction(`已重设A点: ${formatTime(cur)}`, "repeat");
          return { a: cur, b: null };
        }
      }
      triggerFlashAction("已清除 A-B 循环", "stop");
      return { a: null, b: null };
    });
    triggerControlsActivity();
  }, [triggerControlsActivity, triggerFlashAction]);

  const toggleAudioBoost = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (!audioCtxRef.current) {
        const AudioCtx = window.AudioContext || (window as VendorWindow).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          const source = ctx.createMediaElementSource(v);
          const gain = ctx.createGain();
          source.connect(gain);
          gain.connect(ctx.destination);
          audioCtxRef.current = ctx;
          gainNodeRef.current = gain;
        }
      }
      if (audioCtxRef.current?.state === "suspended") {
        audioCtxRef.current.resume();
      }
      setAudioBoost((prev) => {
        const next = !prev;
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.value = next ? 2.0 : 1.0;
        }
        triggerFlashAction(next ? "音量增强 200% (人声提亮)" : "标准音量 100%", next ? "zap" : "volume");
        return next;
      });
    } catch (e) {
      console.warn("AudioContext boost failed", e);
    }
  }, [triggerFlashAction]);

  const handleProgressMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
    const percent = rect.width > 0 ? x / rect.width : 0;
    const time = (duration || 0) * percent;
    setHoverInfo({ time, x, percent });

    const canvas = previewCanvasRef.current;
    const v = videoRef.current;
    if (canvas && v && v.videoWidth && v.videoHeight) {
      try {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        }
      } catch {}
    }
  };

  const handleProgressMouseLeave = () => {
    setHoverInfo(null);
  };

  const changeRate = (rate: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = rate;
    setPlaybackRate(rate);
    try {
      localStorage.setItem("memento_media_playback_rate", String(rate));
    } catch {}
    setShowRateMenu(false);
    triggerControlsActivity();
  };

  const handleQualityChange = (newQ: "1080p" | "720p") => {
    if (newQ === quality) {
      setShowQualityMenu(false);
      return;
    }
    const cur = videoRef.current?.currentTime || 0;
    const playing = isPlaying;
    setQuality(newQ);
    setShowQualityMenu(false);
    triggerControlsActivity();
    if (qualityTimerRef.current) clearTimeout(qualityTimerRef.current);
    qualityTimerRef.current = setTimeout(() => {
      if (videoRef.current) {
        videoRef.current.currentTime = cur;
        if (playing) videoRef.current.play().catch(() => {});
      }
    }, 150);
  };

  // Sync native fullscreen changes & lock body scroll on pseudo fullscreen
  useEffect(() => {
    const handleFullscreenChange = () => {
      const isNativeFull = Boolean(
        document.fullscreenElement ||
          (document as VendorDocument).webkitFullscreenElement ||
          (document as VendorDocument).mozFullScreenElement ||
          (document as VendorDocument).msFullscreenElement
      );
      setIsFullscreen(isNativeFull);
      if (!isNativeFull && !isPseudoFullscreen) {
        resetLandscape();
      }
    };

    const v = videoRef.current;
    const onWebkitBegin = () => setIsFullscreen(true);
    const onWebkitEnd = () => {
      setIsFullscreen(false);
      resetLandscape();
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
    document.addEventListener("mozfullscreenchange", handleFullscreenChange);
    document.addEventListener("MSFullscreenChange", handleFullscreenChange);
    if (v) {
      v.addEventListener("webkitbeginfullscreen", onWebkitBegin);
      v.addEventListener("webkitendfullscreen", onWebkitEnd);
    }

    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", handleFullscreenChange);
      document.removeEventListener("mozfullscreenchange", handleFullscreenChange);
      document.removeEventListener("MSFullscreenChange", handleFullscreenChange);
      if (v) {
        v.removeEventListener("webkitbeginfullscreen", onWebkitBegin);
        v.removeEventListener("webkitendfullscreen", onWebkitEnd);
      }
    };
  }, [isPseudoFullscreen, resetLandscape]);

  useEffect(() => {
    if (effectiveFullscreen) {
      const originalOverflow = document.body.style.overflow;
      const originalTouchAction = document.body.style.touchAction;
      document.body.style.overflow = "hidden";
      document.body.style.touchAction = "none";
      return () => {
        document.body.style.overflow = originalOverflow;
        document.body.style.touchAction = originalTouchAction;
      };
    }
  }, [effectiveFullscreen]);

  const toggleLandscapeRotation = useCallback(() => {
    const next = !isLandscapeRotated;
    triggerFlashAction(next ? "已切换为横屏满屏" : "已切换为竖屏模式", "rotate");
    toggleLandscape();
  }, [isLandscapeRotated, toggleLandscape, triggerFlashAction]);

  const enterNativeFullscreen = useCallback(() => {
    const v = videoRef.current;
    if (v && typeof (v as VendorVideo).webkitEnterFullscreen === "function") {
      try {
        (v as VendorVideo).webkitEnterFullscreen?.();
        triggerFlashAction("原生全屏", "smartphone");
        return true;
      } catch (e) {
        console.warn("webkitEnterFullscreen failed", e);
      }
    }
    return false;
  }, [triggerFlashAction]);

  const toggleFullscreen = async () => {
    triggerHapticFeedback();
    const v = videoRef.current;
    const el = containerRef.current;

    // 1. 如果当前已经是视口全屏，则退出
    if (isPseudoFullscreen) {
      if (v) {
        savedTimeBeforePortal.current = v.currentTime;
        wasPlayingBeforePortal.current = !v.paused;
      }
      setIsPseudoFullscreen(false);
      resetLandscape();
      triggerFlashAction("退出全屏", "maximize");
      return;
    }

    // 2. 如果已经是原生全屏，则退出
    const hasNativeFull = Boolean(
      document.fullscreenElement ||
        (document as VendorDocument).webkitFullscreenElement ||
        (document as VendorDocument).mozFullScreenElement ||
        (document as VendorDocument).msFullscreenElement
    );
    if (hasNativeFull) {
      try {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if ((document as VendorDocument).webkitExitFullscreen) {
          await (document as VendorDocument).webkitExitFullscreen?.();
        } else if ((document as VendorDocument).mozCancelFullScreen) {
          await (document as VendorDocument).mozCancelFullScreen?.();
        } else if ((document as VendorDocument).msExitFullscreen) {
          await (document as VendorDocument).msExitFullscreen?.();
        }
        setIsFullscreen(false);
        resetLandscape();
        triggerFlashAction("退出全屏", "maximize");
        return;
      } catch (err) {
        console.warn("exitFullscreen failed", err);
      }
    }

    // 3. 如果当前处于 iOS 原生视频全屏中，退出
    if (v && (v as VendorVideo).webkitDisplayingFullscreen) {
      try {
        if (typeof (v as VendorVideo).webkitExitFullscreen === "function") {
          (v as VendorVideo).webkitExitFullscreen?.();
          setIsFullscreen(false);
          resetLandscape();
          triggerFlashAction("退出全屏", "maximize");
          return;
        }
      } catch {}
    }

    // 4. 优先尝试标准 Fullscreen API（桌面端 Chrome/Safari/Firefox/Edge、Electron、Android 等）
    if (el) {
      try {
        if (el.requestFullscreen) {
          await el.requestFullscreen();
          setIsFullscreen(true);
          triggerFlashAction("全屏", "maximize");
          return;
        } else if ((el as VendorElement).webkitRequestFullscreen) {
          await (el as VendorElement).webkitRequestFullscreen?.();
          setIsFullscreen(true);
          triggerFlashAction("全屏", "maximize");
          return;
        } else if ((el as VendorElement).mozRequestFullScreen) {
          await (el as VendorElement).mozRequestFullScreen?.();
          setIsFullscreen(true);
          triggerFlashAction("全屏", "maximize");
          return;
        } else if ((el as VendorElement).msRequestFullscreen) {
          await (el as VendorElement).msRequestFullscreen?.();
          setIsFullscreen(true);
          triggerFlashAction("全屏", "maximize");
          return;
        }
      } catch (err) {
        console.warn("container requestFullscreen failed, falling back to video element/pseudo fullscreen", err);
      }
    }

    // 5. iOS Safari 原生播放器全屏兜底
    if (v && typeof (v as VendorVideo).webkitEnterFullscreen === "function") {
      try {
        (v as VendorVideo).webkitEnterFullscreen?.();
        setIsFullscreen(true);
        triggerFlashAction("原生全屏", "smartphone");
        return;
      } catch (e) {
        console.warn("webkitEnterFullscreen failed", e);
      }
    }

    // 6. 视口沉浸伪全屏兜底（支持无原生全屏权限的 WebView、iframe 环境）
    if (v) {
      savedTimeBeforePortal.current = v.currentTime;
      wasPlayingBeforePortal.current = !v.paused;
    }
    setIsPseudoFullscreen(true);
    triggerFlashAction("全屏播放", "maximize");
  };

  // Stable handles for the latest toggleFullscreen/toggleMute: they read current state and are made anew each
  // render, so listing them made every effect below re-subscribe its key listeners on every render
  const toggleFullscreenRef = useRef(toggleFullscreen);
  const toggleMuteRef = useRef(toggleMute);
  useEffect(() => {
    toggleFullscreenRef.current = toggleFullscreen;
    toggleMuteRef.current = toggleMute;
  });

  const handleEnterFullscreenAndPlay = useCallback(async () => {
    triggerHapticFeedback();
    const v = videoRef.current;
    if (v && v.paused) {
      try {
        await v.play();
        setIsPlaying(true);
      } catch {}
    }
    await toggleFullscreenRef.current();
  }, []);

  useEffect(() => {
    if (!isPseudoFullscreen) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        toggleFullscreenRef.current();
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [isPseudoFullscreen, resetLandscape]);

  const togglePiP = async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await v.requestPictureInPicture();
      }
    } catch {
      // ignore
    }
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(localPath || src);
      setCopied(true);
      showInAppToast("已复制", localPath ? "本地路径已复制到剪贴板" : "视频链接已复制到剪贴板");
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleExternalOpen = async () => {
    const d = desktop();
    if (localPath && d && typeof d.openPath === "function") {
      try {
        const err = await d.openPath(localPath);
        if (!err) {
          showInAppToast("已在本地播放器打开", displayTitle);
          return;
        }
      } catch (e) {
        console.warn("openPath failed, falling back to openExternal", e);
      }
    }
    if (d && typeof d.openExternal === "function") {
      d.openExternal(finalDownloadUrl);
    } else {
      window.open(finalDownloadUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleRevealFolder = () => {
    const d = desktop();
    if (localPath && d && typeof d.showItemInFolder === "function") {
      d.showItemInFolder(localPath);
      showInAppToast("已在访达中显示", displayTitle);
    }
  };

  const handleShare = async () => {
    const res = await shareMediaFile({
      url: finalDownloadUrl,
      localPath,
      filename: downloadFilename,
      title: displayTitle,
      preferWeChat: true,
    });
    if (res.ok && (res.channel === "desktop-clipboard" || res.channel === "clipboard-url")) {
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
    }
  };

  // Keyboard shortcuts when video container is active
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || target?.isContentEditable) {
        return;
      }

      const v = videoRef.current;
      if (!v) return;

      switch (e.key.toLowerCase()) {
        case " ":
        case "k":
          e.preventDefault();
          togglePlay();
          break;
        case "arrowleft":
        case "j":
          e.preventDefault();
          v.currentTime = Math.max(0, v.currentTime - 5);
          setCurrentTime(v.currentTime);
          triggerControlsActivity();
          triggerFlashAction("-5秒", "rewind");
          break;
        case "arrowright":
        case "l":
          e.preventDefault();
          v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5);
          setCurrentTime(v.currentTime);
          triggerControlsActivity();
          triggerFlashAction("+5秒", "fast_forward");
          break;
        case "arrowup": {
          e.preventDefault();
          const newVol = Math.min(1, volume + 0.1);
          v.volume = newVol;
          setVolume(newVol);
          setIsMuted(false);
          triggerControlsActivity();
          triggerFlashAction(`音量 ${Math.round(newVol * 100)}%`, "volume");
          break;
        }
        case "arrowdown": {
          e.preventDefault();
          const newVol = Math.max(0, volume - 0.1);
          v.volume = newVol;
          setVolume(newVol);
          if (newVol === 0) setIsMuted(true);
          triggerControlsActivity();
          triggerFlashAction(`音量 ${Math.round(newVol * 100)}%`, newVol === 0 ? "volume_off" : "volume");
          break;
        }
        case "m":
          e.preventDefault();
          toggleMuteRef.current();
          break;
        case "f":
          e.preventDefault();
          toggleFullscreenRef.current();
          break;
        case "escape":
          if (effectiveFullscreen) {
            e.preventDefault();
            toggleFullscreenRef.current();
          }
          break;
        case "c":
          if (hasSubtitles) {
            e.preventDefault();
            setSubtitlesVisible((prev) => {
              const next = !prev;
              if (v.textTracks && v.textTracks.length > 0) {
                for (let i = 0; i < v.textTracks.length; i++) {
                  v.textTracks[i].mode = next ? "showing" : "hidden";
                }
              }
              triggerFlashAction(next ? "开启字幕" : "关闭字幕", "message");
              return next;
            });
            triggerControlsActivity();
          }
          break;
        case "s":
          e.preventDefault();
          captureFrame();
          break;
        case "[":
          e.preventDefault();
          if (v) {
            const cur = v.currentTime;
            setAbLoop((prev) => {
              triggerFlashAction(`已设A点: ${formatTime(cur)}`, "repeat");
              return { a: cur, b: prev.b && prev.b > cur ? prev.b : null };
            });
            triggerControlsActivity();
          }
          break;
        case "]":
          e.preventDefault();
          if (v) {
            const cur = v.currentTime;
            setAbLoop((prev) => {
              if (prev.a !== null && cur > prev.a) {
                triggerFlashAction(`已开启 A-B 循环 (${formatTime(prev.a)} - ${formatTime(cur)})`, "repeat");
                return { a: prev.a, b: cur };
              }
              triggerFlashAction(`已设A点: ${formatTime(cur)}`, "repeat");
              return { a: cur, b: null };
            });
            triggerControlsActivity();
          }
          break;
        case "\\":
          e.preventDefault();
          setAbLoop({ a: null, b: null });
          triggerFlashAction("已清除 A-B 循环", "stop");
          triggerControlsActivity();
          break;
        case ",":
          e.preventDefault();
          stepFrame(-0.04);
          break;
        case ".":
          e.preventDefault();
          stepFrame(0.04);
          break;
        case "b":
          e.preventDefault();
          toggleAudioBoost();
          break;
        default:
          if (e.key >= "0" && e.key <= "9" && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            const pct = Number(e.key) / 10;
            if (v.duration) {
              v.currentTime = v.duration * pct;
              setCurrentTime(v.currentTime);
              triggerControlsActivity();
            }
          }
          break;
      }
    };

    container.addEventListener("keydown", handleKeyDown);
    return () => container.removeEventListener("keydown", handleKeyDown);
  }, [
    togglePlay,
    volume,
    hasSubtitles,
    triggerControlsActivity,
    captureFrame,
    stepFrame,
    toggleAudioBoost,
    triggerFlashAction,
    effectiveFullscreen,
    isPseudoFullscreen,
  ]);


  const playerContent = (
    <div
      ref={containerRef}
      tabIndex={0}
      onMouseMove={triggerControlsActivity}
      onMouseEnter={markPreloadActive}
      onMouseLeave={() => isPlaying && setShowControls(false)}
      className={`relative group w-full overflow-hidden transition-all duration-300 focus:outline-none focus:ring-1 focus:ring-[var(--aurora-accent)]/50 ${
        effectiveFullscreen
          ? "!fixed !inset-0 !z-[999999] !m-0 !w-screen !h-[100dvh] !max-w-none !max-h-none !rounded-none !border-0 bg-black flex flex-col justify-center items-center"
          : `my-4 rounded-2xl border border-[var(--aurora-border-strong)] bg-black/90 shadow-2xl ${className}`
      }`}
      style={{
        boxShadow: effectiveFullscreen ? "none" : "0 12px 36px -8px rgba(0, 0, 0, 0.4), 0 0 0 1px var(--aurora-border-strong)",
        ...(effectiveFullscreen && landscapeRotatedStyle ? landscapeRotatedStyle : {}),
      }}
    >
      <style
        dangerouslySetInnerHTML={{
          __html: `
            :fullscreen, :-webkit-full-screen, :-moz-full-screen, :-ms-fullscreen {
              width: 100vw !important;
              height: 100dvh !important;
              max-width: 100vw !important;
              max-height: 100dvh !important;
              margin: 0 !important;
              padding: 0 !important;
              border: 0 !important;
              border-radius: 0 !important;
              background-color: #000000 !important;
              display: flex !important;
              flex-direction: column !important;
              justify-content: center !important;
              align-items: center !important;
            }
            video::cue {
              background-color: rgba(0, 0, 0, 0.78);
              color: #ffffff;
              font-size: 14.5px;
              font-weight: 500;
              line-height: 1.45;
              text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9);
              padding: 2px 8px;
              border-radius: 4px;
            }
          `,
        }}
      />
      {/* Top Bar Overlay */}
      <div
        className={`absolute top-0 inset-x-0 z-20 flex items-center justify-between gap-2 px-3 sm:px-4 py-2.5 sm:py-3 bg-gradient-to-b from-black/85 via-black/40 to-transparent transition-opacity duration-300 ${
          effectiveFullscreen ? "pt-[max(0.75rem,env(safe-area-inset-top))]" : ""
        } ${
          !isScreenLocked && (showControls || !isPlaying) ? "opacity-100" : "opacity-0 pointer-events-none"
        }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1 pr-1">
          {effectiveFullscreen && (
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label="退出全屏"
              className="flex items-center gap-1 min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 active:bg-white/30 text-white text-xs backdrop-blur-md transition-all shrink-0"
            >
              <FiMinimize2 className="w-3.5 h-3.5" />
              <span className="text-[11px] font-medium hidden xs:inline">返回</span>
            </button>
          )}
          <span className="flex items-center justify-center w-6 h-6 rounded-lg bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] text-xs shrink-0">
            <FiVideo className="w-3.5 h-3.5" />
          </span>
          <span className="text-xs font-medium text-white/90 truncate tracking-wide min-w-0 flex-1">
            {displayTitle}
          </span>
          <span className="hidden sm:inline text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/60 uppercase shrink-0">
            {downloadFilename.split(".").pop() || "VIDEO"}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!effectiveFullscreen && (
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label="放大全屏播放"
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/20 hover:bg-white/30 active:bg-white/40 text-white text-xs backdrop-blur-md transition-all shadow-sm font-medium shrink-0"
            >
              <FiMaximize2 className="w-3.5 h-3.5 text-white" />
              <span className="text-[11px] whitespace-nowrap">放大全屏</span>
            </button>
          )}

          {/* Desktop toolbar actions (always hidden on < sm to avoid narrow fullscreen overflow) */}
          <div className="hidden sm:flex items-center gap-1.5 shrink-0">
            {localPath && (
              <button
                type="button"
                onClick={handleRevealFolder}
                aria-label="在访达或资源管理器中定位文件"
                className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
              >
                <FiFolder className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={captureFrame}
              aria-label="截取当前原画帧"
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs flex items-center gap-1"
            >
              <FiCamera className="w-3.5 h-3.5" />
              <span className="hidden md:inline text-[11px]">截图</span>
            </button>
            <button
              type="button"
              onClick={handleCopyLink}
              aria-label={copied ? "已复制" : localPath ? "复制本地路径" : "复制视频链接"}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
            >
              {copied ? <FiCheck className="w-3.5 h-3.5 text-emerald-400" /> : <FiCopy className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={handleShare}
              aria-label="分享视频"
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs flex items-center gap-1"
            >
              <FiShare2 className="w-3.5 h-3.5" />
              <span className="hidden md:inline text-[11px]">分享</span>
            </button>
            {inspector && (
              <button
                type="button"
                onClick={() => inspector.openMediaByUrl(src, displayTitle)}
                aria-label={isPlayingInInspector ? "已在独立视窗播放" : "在右侧独立视窗播放"}
                className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-all ${
                  isPlayingInInspector
                    ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                    : "text-white/80 hover:text-white hover:bg-white/10"
                }`}
              >
                <FiSidebar className="w-3.5 h-3.5 text-sky-300" />
                <span className="text-[11px]">独立窗</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleExternalOpen}
              aria-label={localPath ? "在系统本地播放器打开" : "外部打开"}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
            >
              <FiExternalLink className="w-3.5 h-3.5" />
            </button>
            {hasSubtitles && (
              <button
                type="button"
                onClick={() => {
                  setShowTranscript((v) => !v);
                  triggerControlsActivity();
                }}
                aria-label={showTranscript ? "收起字幕文稿" : "展开字幕文稿"}
                className={`p-1.5 rounded-lg transition-colors text-xs flex items-center gap-1 ${
                  showTranscript
                    ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                    : "text-white/70 hover:text-white hover:bg-white/10"
                }`}
              >
                <FiFileText className="w-3.5 h-3.5" />
                <span className="hidden md:inline text-[11px]">文稿</span>
              </button>
            )}
            {direct === "on" && (
              <div className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 select-none">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                <span>直连</span>
              </div>
            )}
            {isCached && (
              <div className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-sky-500/15 text-sky-300 border border-sky-500/25 select-none">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />
                <span>已缓存</span>
              </div>
            )}
          </div>

          {/* Mobile fullscreen compact "More" popover (keeps top & bottom bars clean on narrow viewports) */}
          {effectiveFullscreen && (
            <div className="relative sm:hidden">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowMobileMoreMenu((v) => !v);
                  setShowRateMenu(false);
                  setShowQualityMenu(false);
                  triggerControlsActivity();
                }}
                aria-label="更多播放选项"
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors"
              >
                <Icon name="more" size={16} />
              </button>
              {showMobileMoreMenu && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className="absolute right-0 top-full mt-2 w-48 rounded-xl bg-gray-950/95 border border-white/15 backdrop-blur-md shadow-2xl py-1.5 z-40 text-xs text-white/90 flex flex-col"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileMoreMenu(false);
                      void captureFrame();
                    }}
                    className="px-3 py-2 flex items-center gap-2.5 hover:bg-white/10 text-left"
                  >
                    <Icon name="camera" size={14} />
                    <span>截取原画帧</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileMoreMenu(false);
                      void handleShare();
                    }}
                    className="px-3 py-2 flex items-center gap-2.5 hover:bg-white/10 text-left"
                  >
                    <Icon name="share" size={14} />
                    <span>分享视频</span>
                  </button>
                  {src.toLowerCase().endsWith(".mp4") && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMobileMoreMenu(false);
                        handleQualityChange(quality === "1080p" ? "720p" : "1080p");
                      }}
                      className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon name="sliders" size={14} />
                        <span>清晰度</span>
                      </span>
                      <span className="text-[10.5px] font-mono text-white/60 uppercase">{quality}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileMoreMenu(false);
                      cycleFilterMode();
                    }}
                    className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon name="sparkles" size={14} />
                      <span>画质滤镜</span>
                    </span>
                    <span className="text-[10.5px] text-white/60">
                      {filterMode === "vivid" ? "提亮" : filterMode === "warm" ? "护眼" : "标准"}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileMoreMenu(false);
                      cycleFitMode();
                    }}
                    className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon name="layers" size={14} />
                      <span>画面比例</span>
                    </span>
                    <span className="text-[10.5px] text-white/60">
                      {fitMode === "cover" ? "铺满" : fitMode === "fill" ? "拉伸" : "原比例"}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileMoreMenu(false);
                      toggleAbPoint();
                    }}
                    className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon name="repeat" size={14} />
                      <span>A-B 循环</span>
                    </span>
                    <span className="text-[10.5px] text-white/60">
                      {abLoop.a === null ? "关" : abLoop.b === null ? "已设A" : "循环中"}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowMobileMoreMenu(false);
                      toggleAudioBoost();
                    }}
                    className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon name="volume" size={14} />
                      <span>人声增强</span>
                    </span>
                    <span className="text-[10.5px] text-white/60">{audioBoost ? "200%" : "100%"}</span>
                  </button>
                  {hasSubtitles && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMobileMoreMenu(false);
                        setShowTranscript((v) => !v);
                      }}
                      className="px-3 py-2 flex items-center gap-2.5 hover:bg-white/10 text-left"
                    >
                      <Icon name="file_text" size={14} />
                      <span>{showTranscript ? "收起字幕文稿" : "查看字幕文稿"}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <a
            href={finalDownloadUrl}
            download={downloadFilename}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="下载原片"
            className="flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)] hover:bg-[var(--aurora-accent-hover,var(--aurora-accent))] text-white text-[11px] font-medium transition-all shadow-sm shrink-0"
          >
            <FiDownload className="w-3.5 h-3.5" />
            <span className="hidden xs:inline">下载原片</span>
          </a>
        </div>
      </div>

      {/* Main Video Element */}
      <div
        className={`relative w-full flex items-center justify-center bg-black cursor-pointer select-none transition-all duration-300 ${
          effectiveFullscreen
            ? "flex-1 h-full max-h-none w-full"
            : aspectRatio && aspectRatio < 0.9
            ? "max-h-[75dvh]"
            : "aspect-video"
        }`}
        style={
          effectiveFullscreen
            ? { height: "100%", width: "100%" }
            : aspectRatio && aspectRatio < 0.9
            ? { aspectRatio: `${aspectRatio}` }
            : undefined
        }
        onClick={(e) => {
          if (e.timeStamp - lastTapRef.current.time < 280) return;
          if (!effectiveFullscreen) {
            handleEnterFullscreenAndPlay();
          } else {
            togglePlay();
          }
        }}
        onTouchStart={(e) => {
          markPreloadActive();
          handleTouchStart(e);
        }}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        <video
          ref={setVideoElementRef}
          src={videoSrc}
          poster={effectivePoster}
          autoPlay={autoPlay}
          playsInline
          {...({ "webkit-playsinline": "true", "x-webkit-airplay": "allow" } as Record<string, string>)}
          preload={shouldPreload ? "auto" : "metadata"}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onEnded={() => {
            setIsPlaying(false);
            if (videoRef.current) {
              lastTimeUpdateRef.current = Date.now();
              setCurrentTime(videoRef.current.duration || videoRef.current.currentTime);
            }
            cacheAfterPlayback();
            const posKey = `memento_vpos_${encodeURIComponent(safeDecodePath(src))}`;
            try {
              localStorage.removeItem(posKey);
            } catch {}
            setResumeNotice(null);
          }}
          onSeeked={() => {
            const v = videoRef.current;
            if (!v) return;
            lastTimeUpdateRef.current = Date.now();
            setCurrentTime(v.currentTime);
          }}
          onTimeUpdate={() => {
            const v = videoRef.current;
            if (!v) return;
            if (abLoop.a !== null && abLoop.b !== null && v.currentTime >= abLoop.b) {
              v.currentTime = abLoop.a;
              lastTimeUpdateRef.current = Date.now();
              setCurrentTime(v.currentTime);
              return;
            }
            const now = Date.now();
            if (now - lastTimeUpdateRef.current >= 250 || v.ended || v.paused) {
              lastTimeUpdateRef.current = now;
              setCurrentTime(v.currentTime);
            }
            if (now - lastSavePosTimeRef.current > 2000) {
              lastSavePosTimeRef.current = now;
              const cur = v.currentTime;
              if (cur > 3 && v.duration && v.duration - cur > 5) {
                try {
                  localStorage.setItem(`memento_vpos_${encodeURIComponent(safeDecodePath(src))}`, String(Math.floor(cur)));
                } catch {}
              }
            }
          }}
          onProgress={() => {
            const v = videoRef.current;
            if (!v || !v.duration) return;
            if (v.buffered.length > 0 && v.buffered.start(0) <= 0.5 && v.buffered.end(v.buffered.length - 1) >= v.duration - 0.5 && v.buffered.length === 1) {
              // 整片已经缓冲完，这时再存进缓存不和播放抢带宽
              cacheAfterPlayback();
            }
            if (v.buffered.length > 0) {
              for (let i = 0; i < v.buffered.length; i++) {
                if (v.buffered.start(i) <= v.currentTime && v.currentTime <= v.buffered.end(i)) {
                  setBufferedProgress((v.buffered.end(i) / v.duration) * 100);
                  return;
                }
              }
              setBufferedProgress((v.buffered.end(v.buffered.length - 1) / v.duration) * 100);
            }
          }}
          onLoadedMetadata={() => {
            const v = videoRef.current;
            if (v) {
              setDuration(v.duration);
              if (v.videoWidth && v.videoHeight) {
                setAspectRatio(v.videoWidth / v.videoHeight);
              }
              if (playbackRate && playbackRate !== 1) {
                v.playbackRate = playbackRate;
              }
              setIsLoading(false);
              if (savedTimeBeforePortal.current > 0) {
                v.currentTime = savedTimeBeforePortal.current;
                setCurrentTime(savedTimeBeforePortal.current);
                if (wasPlayingBeforePortal.current) {
                  v.play().catch(() => {});
                }
              } else {
                // Resume playback check
                const posKey = `memento_vpos_${encodeURIComponent(safeDecodePath(src))}`;
                try {
                  const saved = localStorage.getItem(posKey);
                  if (saved) {
                    const pos = parseFloat(saved);
                    if (pos > 3 && (!v.duration || v.duration - pos > 5)) {
                      v.currentTime = pos;
                      setCurrentTime(pos);
                      setResumeNotice({ pos });
                      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
                      resumeTimerRef.current = setTimeout(() => setResumeNotice(null), 5000);
                    }
                  }
                } catch {}
              }
            }
          }}
          onCanPlay={() => {
            setIsLoading(false);
            setIsRecovering(false);
          }}
          onWaiting={() => setIsLoading(true)}
          onPlaying={() => {
            setIsLoading(false);
            setIsRecovering(false);
          }}
          onError={handleVideoError}
          className={`w-full h-full transition-all duration-300 ${
            fitMode === "cover" ? "object-cover" : fitMode === "fill" ? "object-fill" : "object-contain"
          }`}
          style={{ filter: videoFilterStyle }}
        >
          {vttBlobUrl && (
            <track
              key={vttBlobUrl}
              kind="subtitles"
              src={vttBlobUrl}
              srcLang="zh"
              label="中文字幕"
              default={subtitlesVisible}
            />
          )}
        </video>

        {/* Shutter Flash Animation for Frame Capture */}
        {isCapturing && (
          <div className="absolute inset-0 bg-white/75 pointer-events-none z-35 animate-out fade-out duration-300" />
        )}

        {/* Breakpoint Resume Notice Banner */}
        {resumeNotice && (
          <div className="absolute top-14 left-4 z-30 flex items-center gap-2 px-3 py-1.5 rounded-xl bg-black/85 border border-white/20 text-white text-xs backdrop-blur-md shadow-2xl animate-in fade-in slide-in-from-top-2 duration-300">
            <span className="text-[var(--aurora-accent)] font-medium">已自动恢复上次播放：{formatTime(resumeNotice.pos)}</span>
            <button
              type="button"
              onClick={() => {
                if (videoRef.current) {
                  videoRef.current.currentTime = 0;
                  setCurrentTime(0);
                }
                setResumeNotice(null);
                showInAppToast("已从头播放", displayTitle);
              }}
              className="px-2 py-0.5 rounded bg-white/15 hover:bg-white/25 text-white text-[11px] font-medium transition-colors"
            >
              从头播放
            </button>
            <button
              type="button"
              onClick={() => setResumeNotice(null)}
              className="p-1 text-white/60 hover:text-white transition-colors"
              aria-label="关闭恢复提示"
            >
              <FiX className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Center Flash Action Ripple Overlay */}
        {flashAction && (
          <div key={flashAction.id} className="absolute inset-0 flex items-center justify-center pointer-events-none z-30">
            <div className="flex flex-col items-center justify-center min-w-[84px] px-3 py-3 rounded-2xl bg-black/80 border border-white/20 text-white backdrop-blur-md shadow-2xl animate-in zoom-in-75 fade-in duration-200">
              <Icon name={flashAction.icon} size={22} />
              <span className="text-[11px] font-medium tracking-wide mt-1.5 text-white/90 text-center whitespace-nowrap">{flashAction.label}</span>
            </div>
          </div>
        )}

        {/* Mobile Swipe Brightness / Volume Overlay */}
        {gestureOverlay && (
          <div className="absolute top-1/2 -translate-y-1/2 pointer-events-none z-30 inset-x-0 flex items-center justify-center">
            <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-2xl bg-black/85 border border-white/20 text-white text-xs font-semibold backdrop-blur-md shadow-2xl">
              <Icon name={gestureOverlay.type === "brightness" ? "sun" : "volume"} size={16} />
              <span className="text-white/80">{gestureOverlay.type === "brightness" ? "亮度" : "音量"}</span>
              <div className="w-24 h-1.5 rounded-full bg-white/20 overflow-hidden">
                <div
                  className="h-full bg-[var(--aurora-accent)] rounded-full transition-all duration-75"
                  style={{ width: `${Math.max(0, Math.min(100, gestureOverlay.value))}%` }}
                />
              </div>
              <span className="font-mono text-[11px] text-white/90 min-w-8 text-right">{gestureOverlay.value}%</span>
            </div>
          </div>
        )}

        {/* Auto Recovery / Reconnect Banner */}
        {isRecovering && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/60 pointer-events-none z-25 backdrop-blur-xs">
            <div className="w-9 h-9 border-3 border-[var(--aurora-accent)]/30 border-t-[var(--aurora-accent)] rounded-full animate-spin mb-2" />
            <div className="text-white text-xs font-medium">网络抖动，正在自愈恢复播放（{retryCount}/3）...</div>
          </div>
        )}

        {/* Dynamic Long Press Speed Indicator Banner (0.5x Slow / 2.0x Fast) */}
        {isLongPressing2x && (
          <div className="absolute top-4 inset-x-0 flex items-center justify-center pointer-events-none z-30">
            <div className="flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-black/85 border border-amber-400/40 text-white text-xs font-semibold backdrop-blur-md shadow-2xl animate-pulse">
              <span className="text-amber-400 font-bold">
                {longPressSpeed === 0.5 ? "0.5x" : "2.0x"}
              </span>
              <span>{longPressSpeed === 0.5 ? "长按慢放细品中" : "长按倍速播放中"}</span>
            </div>
          </div>
        )}

        {/* Double Tap Seek Feedback Ripple */}
        {seekFeedback && (
          <div
            className={`absolute top-1/2 -translate-y-1/2 pointer-events-none z-30 ${
              seekFeedback.direction === "left" ? "left-6" : "right-6"
            }`}
          >
            <div className="flex flex-col items-center justify-center w-16 h-16 rounded-full bg-black/70 border border-white/20 text-white text-xs font-bold backdrop-blur-md shadow-2xl animate-bounce">
              <Icon name={seekFeedback.direction === "left" ? "rewind" : "fast_forward"} size={18} />
              <span className="text-[11px] font-mono mt-0.5">{seekFeedback.text}</span>
            </div>
          </div>
        )}

        {/* Loading Spinner */}
        {isLoading && !hasError && !isRecovering && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/40 pointer-events-none z-10 backdrop-blur-xs">
            <div className="w-10 h-10 border-3 border-[var(--aurora-accent)]/30 border-t-[var(--aurora-accent)] rounded-full animate-spin" />
          </div>
        )}

        {/* Big Center Play Button (When Paused) */}
        {!isPlaying && !isLoading && !hasError && !isRecovering && (
          <div className="absolute inset-0 flex items-center justify-center z-10 pointer-events-none">
            {effectiveFullscreen ? (
              <div className="w-16 h-16 rounded-full bg-white/15 backdrop-blur-md border border-white/20 flex items-center justify-center text-white shadow-2xl transition-transform group-hover:scale-110">
                <FiPlay className="w-7 h-7 ml-1 fill-white" />
              </div>
            ) : (
              <div
                className="flex items-center gap-2 px-4 py-2.5 rounded-full bg-black/75 hover:bg-black/90 active:scale-95 backdrop-blur-md border border-white/30 text-white shadow-2xl transition-all group-hover:scale-105 pointer-events-auto cursor-pointer"
                onClick={(e) => {
                  e.stopPropagation();
                  handleEnterFullscreenAndPlay();
                }}
              >
                <div className="w-7 h-7 rounded-full bg-[var(--aurora-accent)] flex items-center justify-center text-white shadow-sm shrink-0">
                  <FiPlay className="w-3.5 h-3.5 ml-0.5 fill-white" />
                </div>
                <span className="text-xs font-semibold tracking-wide select-none whitespace-nowrap">点击放大全屏播放</span>
              </div>
            )}
          </div>
        )}

        {/* Fallback Error Overlay */}
        {hasError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-black/90 z-10 backdrop-blur-xs">
            <FiAlertCircle className="w-12 h-12 text-amber-400 mb-3" />
            <h4 className="text-white font-medium text-sm mb-1">
              {localPath ? "当前环境无法直接解码播放此视频" : "无法在此环境直接内嵌解码播放"}
            </h4>
            <p className="text-white/60 text-xs max-w-sm mb-4">
              {localPath
                ? `原片位于本地磁盘：${localPath}。您可以点击下方按钮直接调用系统播放器无损秒播，或在访达中查看。`
                : "此格式可能受当前桌面沙箱/浏览器解码器策略限制，您可以直接下载原片并在本地媒体播放器中查看。"}
            </p>
            <div className="flex items-center gap-2.5 flex-wrap justify-center">
              {localPath && desktop() && typeof desktop()?.openPath === "function" && (
                <button
                  type="button"
                  onClick={handleExternalOpen}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--aurora-accent)] text-white text-xs font-medium hover:opacity-90 transition-opacity shadow-sm"
                >
                  <FiPlay className="w-4 h-4 fill-white" />
                  <span>在系统播放器中打开</span>
                </button>
              )}
              {localPath && desktop() && typeof desktop()?.showItemInFolder === "function" && (
                <button
                  type="button"
                  onClick={handleRevealFolder}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
                >
                  <FiFolder className="w-4 h-4" />
                  <span>在访达中定位</span>
                </button>
              )}
              <a
                href={finalDownloadUrl}
                download={downloadFilename}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
              >
                <FiDownload className="w-4 h-4" />
                <span>下载原片</span>
              </a>
              <button
                type="button"
                onClick={handleExternalOpen}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
              >
                <FiExternalLink className="w-4 h-4" />
                <span>系统外部打开</span>
              </button>
            </div>
          </div>
        )}

        {/* Screen Lock Toggle Button (Mobile & Touch protection) */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setIsScreenLocked((v) => {
              const next = !v;
              triggerHapticFeedback(next ? [20, 40, 20] : 15);
              triggerFlashAction(next ? "屏幕已锁定防误触" : "屏幕已解锁", next ? "lock" : "unlock");
              return next;
            });
            triggerControlsActivity();
          }}
          aria-label={isScreenLocked ? "解锁屏幕触控" : "锁定屏幕防误触"}
          className={`absolute left-3.5 top-1/2 -translate-y-1/2 z-35 p-2 rounded-full backdrop-blur-md border transition-all ${
            isScreenLocked
              ? "bg-amber-500/85 border-amber-300 text-black shadow-2xl scale-110"
              : showControls || !isPlaying
              ? "bg-black/60 border-white/20 text-white/80 hover:text-white"
              : "opacity-0 pointer-events-none"
          }`}
        >
          {isScreenLocked ? <FiLock className="w-4 h-4" /> : <FiUnlock className="w-4 h-4" />}
        </button>

        {/* Interactive Subtitles Transcript Drawer */}
        {showTranscript && hasSubtitles && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-y-0 right-0 w-80 max-w-[85%] z-35 bg-gray-950/95 border-l border-white/15 backdrop-blur-xl flex flex-col shadow-2xl animate-in slide-in-from-right duration-300"
          >
            <div className="flex items-center justify-between px-3.5 py-3 border-b border-white/10 shrink-0">
              <div className="flex items-center gap-2 text-white">
                <FiFileText className="w-4 h-4 text-[var(--aurora-accent)]" />
                <span className="text-xs font-semibold">字幕与发言速览</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/60">
                  {filteredCues.length} 句
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowTranscript(false)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-white/60 hover:text-white transition-colors"
                aria-label="关闭字幕文稿"
              >
                <FiX className="w-4 h-4" />
              </button>
            </div>

            <div className="p-2.5 border-b border-white/10 shrink-0">
              <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs">
                <FiSearch className="w-3.5 h-3.5 text-white/40 shrink-0" />
                <input
                  type="text"
                  placeholder="搜索对白关键词快速跳跃..."
                  value={transcriptSearch}
                  onChange={(e) => setTranscriptSearch(e.target.value)}
                  className="w-full bg-transparent text-white text-xs placeholder:text-white/30 focus:outline-none"
                />
                {transcriptSearch && (
                  <button
                    type="button"
                    onClick={() => setTranscriptSearch("")}
                    className="text-white/40 hover:text-white text-xs"
                  >
                    <FiX className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {filteredCues.map((cue) => {
                const isActive = currentTime >= cue.start && currentTime <= cue.end;
                return (
                  <button
                    key={cue.id}
                    type="button"
                    onClick={() => {
                      if (videoRef.current) {
                        videoRef.current.currentTime = cue.start;
                        setCurrentTime(cue.start);
                        if (videoRef.current.paused) videoRef.current.play().catch(() => {});
                      }
                      triggerControlsActivity();
                    }}
                    className={`w-full text-left p-2 rounded-lg text-xs transition-all flex flex-col gap-0.5 ${
                      isActive
                        ? "bg-[var(--aurora-accent)]/20 border border-[var(--aurora-accent)]/40 text-white shadow-xs"
                        : "hover:bg-white/5 text-white/75 hover:text-white border border-transparent"
                    }`}
                  >
                    <div className="flex items-center justify-between text-[10px] font-mono opacity-60">
                      <span>{formatTime(cue.start)}</span>
                      {isActive && <span className="text-[var(--aurora-accent)] font-bold">● 正在播放</span>}
                    </div>
                    <div className="line-clamp-2 leading-relaxed tracking-wide">{cue.text}</div>
                  </button>
                );
              })}
              {filteredCues.length === 0 && (
                <div className="py-8 text-center text-xs text-white/40">无匹配字幕内容</div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Floating Controls */}
      <div
        className={`absolute bottom-0 inset-x-0 z-20 px-3 sm:px-4 py-2 sm:py-3 bg-gradient-to-t from-black/90 via-black/50 to-transparent transition-opacity duration-300 ${
          effectiveFullscreen ? "pb-[max(0.75rem,env(safe-area-inset-bottom))]" : ""
        } ${
          !isScreenLocked && (showControls || !isPlaying) ? "opacity-100" : "opacity-0 pointer-events-none"
        }`}
      >
        {/* Progress Bar Slider with 32px (h-8) Touch Target & Hover Time */}
        <div
          className="relative flex items-center group/progress mb-1 cursor-pointer h-8"
          onMouseMove={handleProgressMouseMove}
          onMouseLeave={handleProgressMouseLeave}
        >
          {/* Hover Time Bubble with Canvas Preview */}
          {hoverInfo && duration > 0 && (
            <div
              className="absolute bottom-full mb-1 z-30 pointer-events-none -translate-x-1/2 flex flex-col items-center transition-all duration-75"
              style={{ left: hoverInfo.x }}
            >
              <div className="p-1 rounded-lg bg-black/95 border border-white/25 shadow-2xl backdrop-blur-md flex flex-col items-center">
                <canvas
                  ref={previewCanvasRef}
                  width={128}
                  height={72}
                  className="rounded bg-black/60 object-cover w-32 h-[72px] mb-1"
                />
                <span className="text-[11px] font-mono text-white/90 whitespace-nowrap px-1">
                  {formatTime(hoverInfo.time)}
                </span>
              </div>
              <div className="w-1.5 h-1.5 bg-black/95 rotate-45 border-r border-b border-white/25 -mt-1" />
            </div>
          )}

          {/* Dual Layer Track: Background + Network Buffered + Current Played + A-B Loop */}
          <div className="absolute inset-x-0 h-1.5 group-hover/progress:h-2 rounded-full bg-white/15 overflow-hidden transition-all pointer-events-none">
            <div
              className="absolute left-0 top-0 bottom-0 bg-white/30 rounded-full transition-all duration-200"
              style={{ width: `${Math.min(100, Math.max(0, bufferedProgress))}%` }}
            />
            <div
              className="absolute left-0 top-0 bottom-0 bg-[var(--aurora-accent)] rounded-full transition-all"
              style={{ width: `${(currentTime / (duration || 1)) * 100}%` }}
            />
            {duration > 0 && abLoop.a !== null && (
              <div
                className="absolute top-0 bottom-0 bg-amber-400/50 rounded-xs transition-all"
                style={{
                  left: `${(abLoop.a / duration) * 100}%`,
                  width: `${(Math.max(0, (abLoop.b ?? currentTime) - abLoop.a) / duration) * 100}%`,
                }}
              />
            )}
          </div>
          {duration > 0 && abLoop.a !== null && (
            <div
              className="absolute top-1/2 -translate-y-1/2 w-1.5 h-3.5 bg-amber-400 rounded-xs pointer-events-none z-15 shadow-sm"
              style={{ left: `${(abLoop.a / duration) * 100}%` }}
            />
          )}
          {duration > 0 && abLoop.b !== null && (
            <div
              className="absolute top-1/2 -translate-y-1/2 w-1.5 h-3.5 bg-amber-400 rounded-xs pointer-events-none z-15 shadow-sm"
              style={{ left: `${(abLoop.b / duration) * 100}%` }}
            />
          )}
          <input
            type="range"
            min={0}
            max={duration || 100}
            step={0.1}
            value={currentTime}
            onChange={handleSeek}
            aria-label="播放进度"
            className="relative z-10 w-full h-8 appearance-none bg-transparent accent-[var(--aurora-accent)] cursor-pointer"
          />
        </div>

        {/* Buttons Row */}
        <div className="flex items-center justify-between gap-2 text-white/90">
          <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
            <button
              type="button"
              onClick={togglePlay}
              className="flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-lg text-white hover:text-[var(--aurora-accent)] hover:bg-white/10 transition-colors shrink-0"
              aria-label={isPlaying ? "暂停" : "播放"}
            >
              {isPlaying ? <FiPause className="w-4 h-4" /> : <FiPlay className="w-4 h-4" />}
            </button>

            {/* Frame Stepping */}
            <div className="hidden sm:flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => stepFrame(-0.04)}
                className="px-1.5 py-0.5 rounded text-[11px] font-mono text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                aria-label="后退一帧"
              >
                -1帧
              </button>
              <button
                type="button"
                onClick={() => stepFrame(0.04)}
                className="px-1.5 py-0.5 rounded text-[11px] font-mono text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                aria-label="前进一帧"
              >
                +1帧
              </button>
            </div>

            {/* Volume Control & Audio Boost (desktop / tablet only; mobile uses swipe & More menu) */}
            <div className="hidden sm:flex items-center gap-1.5 group/vol shrink-0">
              <button
                type="button"
                onClick={toggleMute}
                className="p-1 rounded text-white/80 hover:text-white hover:bg-white/10 transition-colors"
                aria-label={isMuted ? "取消静音" : "静音"}
              >
                {isMuted || volume === 0 ? <FiVolumeX className="w-4 h-4" /> : <FiVolume2 className="w-4 h-4" />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={handleVolumeChange}
                aria-label="音量"
                className="w-14 h-1 rounded-lg appearance-none bg-white/30 accent-[var(--aurora-accent)] cursor-pointer"
              />
              <button
                type="button"
                onClick={toggleAudioBoost}
                aria-label={audioBoost ? "关闭音量增强" : "开启 200% 音量增强"}
                className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-bold tracking-tight whitespace-nowrap shrink-0 transition-all ${
                  audioBoost
                    ? "bg-amber-400 text-black shadow-xs ring-1 ring-amber-300"
                    : "text-white/50 hover:text-white/90 hover:bg-white/10"
                }`}
              >
                {audioBoost ? "200%" : "BOOST"}
              </button>
            </div>

            {/* Time Stamp */}
            <div className="text-[11px] font-mono text-white/75 tracking-tight whitespace-nowrap shrink-0 select-none">
              <span>{formatTime(currentTime)}</span>
              <span className="mx-1 text-white/40">/</span>
              <span>{formatTime(duration)}</span>
            </div>
          </div>

          <div className="flex items-center gap-1 sm:gap-2 text-xs shrink-0">
            {/* Quality Selector (desktop; mobile fullscreen uses top More menu) */}
            {src.toLowerCase().endsWith(".mp4") && (
              <div className="relative hidden sm:block">
                <button
                  type="button"
                  onClick={() => {
                    setShowQualityMenu((v) => !v);
                    setShowRateMenu(false);
                  }}
                  className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-white/90 text-[11px] font-medium transition-colors flex items-center gap-1"
                  aria-label="切换清晰度"
                >
                  <span>{quality === "1080p" ? "原画" : "流畅"}</span>
                  <span className="text-[9px] opacity-70 font-mono uppercase">{quality}</span>
                </button>
                {showQualityMenu && (
                  <div className="absolute bottom-full mb-1.5 right-0 py-1 rounded-xl bg-gray-950/95 border border-white/15 backdrop-blur-md shadow-2xl flex flex-col min-w-32 z-30">
                    <button
                      type="button"
                      onClick={() => handleQualityChange("1080p")}
                      className={`px-3 py-1.5 text-left text-xs hover:bg-[var(--aurora-accent)]/20 transition-colors flex items-center justify-between gap-2 ${
                        quality === "1080p" ? "text-[var(--aurora-accent)] font-semibold" : "text-white/80"
                      }`}
                    >
                      <span>1080P 原画</span>
                      <span className="text-[10px] opacity-60">内网/高速</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQualityChange("720p")}
                      className={`px-3 py-1.5 text-left text-xs hover:bg-[var(--aurora-accent)]/20 transition-colors flex items-center justify-between gap-2 ${
                        quality === "720p" ? "text-[var(--aurora-accent)] font-semibold" : "text-white/80"
                      }`}
                    >
                      <span>720P 流畅</span>
                      <span className="text-[10px] text-emerald-400 font-mono">3M秒开</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Speed Selector (always kept in fullscreen, compact on mobile) */}
            <div className={`relative ${effectiveFullscreen ? "block" : "hidden sm:block"}`}>
              <button
                type="button"
                onClick={() => {
                  setShowRateMenu((v) => !v);
                  setShowQualityMenu(false);
                }}
                aria-label="播放倍速"
                className="min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white/90 text-[11px] font-mono transition-colors"
              >
                {playbackRate}x
              </button>
              {showRateMenu && (
                <div className="absolute bottom-full mb-1.5 right-0 py-1 rounded-xl bg-gray-950/95 border border-white/15 backdrop-blur-md shadow-2xl flex flex-col min-w-18 z-30">
                  {[0.5, 0.75, 1.0, 1.25, 1.5, 2.0].map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => changeRate(r)}
                      className={`px-3 py-1.5 text-left text-xs hover:bg-[var(--aurora-accent)]/20 transition-colors ${
                        playbackRate === r ? "text-[var(--aurora-accent)] font-semibold" : "text-white/80"
                      }`}
                    >
                      {r}x
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Subtitle CC Button */}
            {hasSubtitles && (
              <button
                type="button"
                onClick={() => {
                  setSubtitlesVisible((v) => {
                    const next = !v;
                    const el = videoRef.current;
                    if (el && el.textTracks && el.textTracks.length > 0) {
                      for (let i = 0; i < el.textTracks.length; i++) {
                        el.textTracks[i].mode = next ? "showing" : "hidden";
                      }
                    }
                    return next;
                  });
                  triggerControlsActivity();
                }}
                aria-label={subtitlesVisible ? "关闭字幕" : "开启中文字幕"}
                className={`hidden sm:inline-block px-2 py-0.5 rounded text-[11px] font-bold font-mono transition-colors ${
                  subtitlesVisible
                    ? "bg-[var(--aurora-accent)] text-white shadow-xs"
                    : "bg-white/10 hover:bg-white/20 text-white/60"
                }`}
              >
                CC
              </button>
            )}

            {/* PiP Button */}
            <button
              type="button"
              onClick={togglePiP}
              aria-label="画中画模式"
              className="hidden sm:block p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors"
            >
              <span className="text-[11px] font-mono border border-white/30 px-1 py-0.5 rounded">PiP</span>
            </button>

            {/* A-B Loop Button */}
            <button
              type="button"
              onClick={toggleAbPoint}
              aria-label="A-B 区间循环"
              className={`hidden md:flex p-1.5 rounded-lg transition-colors items-center gap-1 ${
                abLoop.a !== null
                  ? "text-amber-400 bg-amber-400/20 font-semibold"
                  : "text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <FiRepeat className="w-3.5 h-3.5" />
              {abLoop.a !== null && (
                <span className="text-[10px] font-mono">
                  {abLoop.b !== null ? "A-B" : "A-"}
                </span>
              )}
            </button>

            {/* Picture Filter Mode Toggle (Normal / Vivid / Warm) */}
            <button
              type="button"
              onClick={cycleFilterMode}
              aria-label="切换画质滤镜模式"
              className={`hidden md:flex p-1.5 rounded-lg transition-colors items-center gap-1 ${
                filterMode !== "normal"
                  ? "text-amber-400 bg-amber-400/20 font-semibold shadow-xs"
                  : "text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <FiSliders className="w-4 h-4" />
              {filterMode !== "normal" && (
                <span className="text-[9px] font-mono uppercase">
                  {filterMode === "vivid" ? "Code" : "Eye"}
                </span>
              )}
            </button>

            {/* Aspect Ratio Fill Mode */}
            <button
              type="button"
              onClick={cycleFitMode}
              aria-label="切换画面填充比例"
              className={`hidden md:block p-1.5 rounded-lg transition-colors ${
                fitMode !== "contain" ? "text-[var(--aurora-accent)] bg-white/10" : "text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <FiLayers className="w-4 h-4" />
            </button>

            {/* iOS Native Fullscreen Button (if supported) */}
            {typeof HTMLVideoElement !== "undefined" && typeof (HTMLVideoElement.prototype as VendorVideo).webkitEnterFullscreen === "function" && (
              <button
                type="button"
                onClick={enterNativeFullscreen}
                aria-label="系统原生播放器全屏"
                className="hidden sm:flex p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors items-center gap-1"
              >
                <FiSmartphone className="w-4 h-4" />
                <span className="text-[10px] hidden sm:inline">原生</span>
              </button>
            )}

            {/* Fullscreen & Landscape Rotation Buttons (always visible & protected on narrow fullscreen) */}
            {effectiveFullscreen && (
              <button
                type="button"
                onClick={toggleLandscapeRotation}
                aria-label={isLandscapeRotated ? "切换回竖屏" : "横屏满屏旋转"}
                className={`flex min-h-[36px] min-w-[36px] sm:min-h-[32px] sm:min-w-[32px] items-center justify-center gap-1 px-2 rounded-lg transition-colors shrink-0 ${
                  isLandscapeRotated
                    ? "text-[var(--aurora-accent)] bg-white/20 font-semibold"
                    : "text-white/85 hover:text-white hover:bg-white/10"
                }`}
              >
                <FiRotateCw className={`w-4 h-4 transition-transform duration-300 ${isLandscapeRotated ? "rotate-90 text-[var(--aurora-accent)]" : ""}`} />
                <span className="text-[10px] hidden sm:inline">{isLandscapeRotated ? "竖屏" : "横屏"}</span>
              </button>
            )}

            {/* Fullscreen Button */}
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={effectiveFullscreen ? "退出全屏" : "全屏播放"}
              className="flex min-h-[36px] min-w-[36px] sm:min-h-[32px] items-center justify-center gap-1 px-2 py-1 rounded-lg bg-white/15 hover:bg-white/25 active:bg-white/35 text-white transition-colors shrink-0"
            >
              {effectiveFullscreen ? <FiMinimize2 className="w-4 h-4" /> : <FiMaximize2 className="w-4 h-4" />}
              <span className="text-[11px] font-medium hidden xs:inline">{effectiveFullscreen ? "退出全屏" : "全屏"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (isPseudoFullscreen && isClientMounted && typeof document !== "undefined") {
    return createPortal(playerContent, document.body);
  }

  return playerContent;
}

/* ========================================================================= */
/*                          2. Audio Player Component                        */
/* ========================================================================= */
