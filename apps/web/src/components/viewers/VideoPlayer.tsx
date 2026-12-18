"use client";

import type { VendorDocument, VendorWindow, VendorVideo, VendorElement } from "@/lib/vendor-dom";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useIsClient } from "@/hooks/useClientEnv";
import { useLandscapeFullscreen } from "@/hooks/useLandscapeFullscreen";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { fmt, useI18n } from "@/lib/i18n";
import { desktop } from "@/lib/desktop";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { shareMediaFile } from "@/lib/media-share";
import { deviceRelayUrl, fileDevice } from "@/lib/file-devices";
import { directMediaUrl, markDirectFailed } from "@/lib/p2p";
import { cacheVideoInBackground, evictCachedVideo, getCachedVideoUrl, peekCachedVideoUrl } from "@/lib/video-cache";
import { INLINE_VIDEO_ATTRS, applyInlineVideoAttributes } from "@/lib/video-compat";
import { useMediaInspector } from "./MediaInspectorContext";
import { formatTime, resolveMediaUrl, safeDecodePath, type ResolvedMedia } from "./media-utils";
import { useMediaSessionIntegration } from "./media-session";
import { useVideoCompanionMedia } from "./useVideoCompanionMedia";
import { VideoTranscriptPanel } from "./VideoTranscriptPanel";
import { VideoMobileMoreMenu } from "./VideoMobileMoreMenu";

export interface VideoPlayerProps {
  src: string;
  title?: string;
  poster?: string;
  downloadUrl?: string;
  autoPlay?: boolean;
  className?: string;
  subtitles?: string | string[] | Array<{ src: string; label?: string; lang?: string }>;
}

function VideoPlayerInner({
  src,
  title,
  poster,
  downloadUrl,
  autoPlay = false,
  className = "",
  subtitles,
}: VideoPlayerProps) {
  const { t } = useI18n();
  const vp = t.videoPlayer;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const latestVideoElRef = useRef<HTMLVideoElement | null>(null);
  const setVideoElementRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    applyInlineVideoAttributes(el);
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
  const {
    vttBlobUrl,
    hasSubtitles,
    subtitlesVisible,
    setSubtitlesVisible,
    subtitleCues,
    autoPoster,
  } = useVideoCompanionMedia({ src, poster, subtitles });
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
        contain: vp.fitContainLabel,
        cover: vp.fitCoverLabel,
        fill: vp.fitFillLabel,
      };
      triggerFlashAction(labels[nextMode], "layers");
      return nextMode;
    });
  }, [triggerFlashAction, vp.fitContainLabel, vp.fitCoverLabel, vp.fitFillLabel]);

  const markPreloadActive = useCallback(() => {
    setShouldPreload(true);
  }, []);

  // Mobile Touch Gestures: Double-tap seek, Long-press 2x speed, Vertical Swipe Brightness & Volume
  const [isLongPressing2x, setIsLongPressing2x] = useState<boolean>(false);
  const [seekFeedback, setSeekFeedback] = useState<{ text: string; direction: "left" | "right" } | null>(null);
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastTapRef = useRef<{ time: number; x: number }>({ time: 0, x: 0 });
  const seekFeedbackTimerRef = useRef<NodeJS.Timeout | null>(null);
  const originalRateBeforeLongPressRef = useRef<number>(playbackRate);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isScreenLocked) {
      triggerFlashAction(vp.screenLocked, "lock");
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
        setSeekFeedback({ text: vp.seekBack5, direction: "left" });
        triggerFlashAction(vp.seekBack5, "rewind");
      } else if (touchX > rect.width * 0.62) {
        // Fast forward 5s
        v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5);
        setCurrentTime(v.currentTime);
        setSeekFeedback({ text: vp.seekForward5, direction: "right" });
        triggerFlashAction(vp.seekForward5, "fast_forward");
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
        triggerFlashAction(vp.filterVividFlash, "sparkles");
        return "vivid";
      }
      if (prev === "vivid") {
        triggerFlashAction(vp.filterWarmFlash, "moon");
        return "warm";
      }
      triggerFlashAction(vp.filterNormalFlash, "sliders");
      return "normal";
    });
    triggerControlsActivity();
  }, [triggerControlsActivity, triggerFlashAction, vp.filterNormalFlash, vp.filterVividFlash, vp.filterWarmFlash]);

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
      triggerFlashAction(vp.play, "play");
    } else {
      v.pause();
      triggerFlashAction(vp.pause, "pause");
    }
  }, [markPreloadActive, triggerFlashAction, vp.pause, vp.play]);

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
    triggerFlashAction(fmt(vp.volumePercent, { pct: Math.round(val * 100) }), val === 0 ? "volume_off" : "volume");
  };

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setIsMuted(v.muted);
    triggerControlsActivity();
    triggerFlashAction(v.muted ? vp.mute : fmt(vp.volumePercent, { pct: Math.round(volume * 100) }), v.muted ? "volume_off" : "volume");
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
            showInAppToast(vp.capturedToastTitle, fmt(vp.capturedToastBody, { time: formatTime(v.currentTime) }));
          } catch {
            // fallback
          }
        }

        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        a.click();
        URL.revokeObjectURL(a.href);

        triggerFlashAction(vp.capturedFlash, "camera");
        if (captureTimerRef.current) clearTimeout(captureTimerRef.current);
        captureTimerRef.current = setTimeout(() => setIsCapturing(false), 300);
      }, "image/png");
    } catch (e) {
      setIsCapturing(false);
      console.warn("captureFrame failed", e);
    }
  }, [displayTitle, triggerFlashAction, vp.capturedFlash, vp.capturedToastBody, vp.capturedToastTitle]);

  const stepFrame = useCallback((deltaSec: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (!v.paused) v.pause();
    const target = Math.max(0, Math.min(v.duration || Infinity, v.currentTime + deltaSec));
    v.currentTime = target;
    setCurrentTime(target);
    triggerControlsActivity();
    triggerFlashAction(
      fmt(vp.stepFrameFlash, { step: deltaSec > 0 ? vp.nextFrameShort : vp.prevFrameShort, time: formatTime(target) }),
      deltaSec > 0 ? "skip_next" : "skip_prev",
    );
  }, [triggerControlsActivity, triggerFlashAction, vp.nextFrameShort, vp.prevFrameShort, vp.stepFrameFlash]);

  const toggleAbPoint = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const cur = v.currentTime;
    setAbLoop((prev) => {
      if (prev.a === null) {
        triggerFlashAction(fmt(vp.abSetAFlash, { time: formatTime(cur) }), "repeat");
        return { a: cur, b: null };
      }
      if (prev.b === null) {
        if (cur > prev.a) {
          triggerFlashAction(fmt(vp.abLoopEnabledFlash, { a: formatTime(prev.a), b: formatTime(cur) }), "repeat");
          return { a: prev.a, b: cur };
        } else {
          triggerFlashAction(fmt(vp.abResetAFlash, { time: formatTime(cur) }), "repeat");
          return { a: cur, b: null };
        }
      }
      triggerFlashAction(vp.abClearedFlash, "stop");
      return { a: null, b: null };
    });
    triggerControlsActivity();
  }, [triggerControlsActivity, triggerFlashAction, vp.abClearedFlash, vp.abLoopEnabledFlash, vp.abResetAFlash, vp.abSetAFlash]);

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
        triggerFlashAction(next ? vp.boostOnFlash : vp.boostOffFlash, next ? "zap" : "volume");
        return next;
      });
    } catch (e) {
      console.warn("AudioContext boost failed", e);
    }
  }, [triggerFlashAction, vp.boostOffFlash, vp.boostOnFlash]);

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
    triggerFlashAction(next ? vp.switchedLandscapeFlash : vp.switchedPortraitFlash, "rotate");
    toggleLandscape();
  }, [isLandscapeRotated, toggleLandscape, triggerFlashAction, vp.switchedLandscapeFlash, vp.switchedPortraitFlash]);

  const enterNativeFullscreen = useCallback(() => {
    const v = videoRef.current;
    if (v && typeof (v as VendorVideo).webkitEnterFullscreen === "function") {
      try {
        (v as VendorVideo).webkitEnterFullscreen?.();
        triggerFlashAction(vp.nativeFullscreenFlash, "smartphone");
        return true;
      } catch (e) {
        console.warn("webkitEnterFullscreen failed", e);
      }
    }
    return false;
  }, [triggerFlashAction, vp.nativeFullscreenFlash]);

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
      triggerFlashAction(vp.exitFullscreen, "maximize");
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
        triggerFlashAction(vp.exitFullscreen, "maximize");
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
          triggerFlashAction(vp.exitFullscreen, "maximize");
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
          triggerFlashAction(vp.fullscreen, "maximize");
          return;
        } else if ((el as VendorElement).webkitRequestFullscreen) {
          await (el as VendorElement).webkitRequestFullscreen?.();
          setIsFullscreen(true);
          triggerFlashAction(vp.fullscreen, "maximize");
          return;
        } else if ((el as VendorElement).mozRequestFullScreen) {
          await (el as VendorElement).mozRequestFullScreen?.();
          setIsFullscreen(true);
          triggerFlashAction(vp.fullscreen, "maximize");
          return;
        } else if ((el as VendorElement).msRequestFullscreen) {
          await (el as VendorElement).msRequestFullscreen?.();
          setIsFullscreen(true);
          triggerFlashAction(vp.fullscreen, "maximize");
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
        triggerFlashAction(vp.nativeFullscreenFlash, "smartphone");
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
    triggerFlashAction(vp.fullscreenPlay, "maximize");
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
      showInAppToast(vp.copied, localPath ? vp.copiedLocalPathDesc : vp.copiedVideoLinkDesc);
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
          showInAppToast(vp.openedLocalPlayerToast, displayTitle);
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
      showInAppToast(vp.revealedInFinderToast, displayTitle);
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
          triggerFlashAction(vp.seekBack5, "rewind");
          break;
        case "arrowright":
        case "l":
          e.preventDefault();
          v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5);
          setCurrentTime(v.currentTime);
          triggerControlsActivity();
          triggerFlashAction(vp.seekForward5, "fast_forward");
          break;
        case "arrowup": {
          e.preventDefault();
          const newVol = Math.min(1, volume + 0.1);
          v.volume = newVol;
          setVolume(newVol);
          setIsMuted(false);
          triggerControlsActivity();
          triggerFlashAction(fmt(vp.volumePercent, { pct: Math.round(newVol * 100) }), "volume");
          break;
        }
        case "arrowdown": {
          e.preventDefault();
          const newVol = Math.max(0, volume - 0.1);
          v.volume = newVol;
          setVolume(newVol);
          if (newVol === 0) setIsMuted(true);
          triggerControlsActivity();
          triggerFlashAction(fmt(vp.volumePercent, { pct: Math.round(newVol * 100) }), newVol === 0 ? "volume_off" : "volume");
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
              triggerFlashAction(next ? vp.subtitlesEnabledFlash : vp.disableSubtitles, "message");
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
              triggerFlashAction(fmt(vp.abSetAFlash, { time: formatTime(cur) }), "repeat");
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
                triggerFlashAction(fmt(vp.abLoopEnabledFlash, { a: formatTime(prev.a), b: formatTime(cur) }), "repeat");
                return { a: prev.a, b: cur };
              }
              triggerFlashAction(fmt(vp.abSetAFlash, { time: formatTime(cur) }), "repeat");
              return { a: cur, b: null };
            });
            triggerControlsActivity();
          }
          break;
        case "\\":
          e.preventDefault();
          setAbLoop({ a: null, b: null });
          triggerFlashAction(vp.abClearedFlash, "stop");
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
    setSubtitlesVisible,
    vp,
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
              aria-label={vp.exitFullscreen}
              className="memento-touch-target flex items-center gap-1 min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 active:bg-white/30 text-white text-xs backdrop-blur-md transition-colors shrink-0"
            >
              <Icon name="minimize" size={14} />
              <span className="text-[11px] font-medium hidden xs:inline">{vp.back}</span>
            </button>
          )}
          <span className="flex items-center justify-center w-6 h-6 rounded-lg bg-[var(--aurora-accent)]/20 text-[var(--aurora-accent)] text-xs shrink-0">
            <Icon name="video" size={14} />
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
              aria-label={vp.expandFullscreenAria}
              className="memento-touch-target flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/20 hover:bg-white/30 active:bg-white/40 text-white text-xs backdrop-blur-md transition-colors shadow-sm font-medium shrink-0"
            >
              <Icon name="maximize" size={14} className="text-white" />
              <span className="text-[11px] whitespace-nowrap">{vp.expandFullscreen}</span>
            </button>
          )}

          {/* Desktop toolbar actions (always hidden on < sm to avoid narrow fullscreen overflow) */}
          <div className="hidden sm:flex items-center gap-1.5 shrink-0">
            {localPath && (
              <button
                type="button"
                onClick={handleRevealFolder}
                aria-label={vp.revealInFolder}
                className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
              >
                <Icon name="folder" size={14} />
              </button>
            )}
            <button
              type="button"
              onClick={captureFrame}
              aria-label={vp.captureFrame}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs flex items-center gap-1"
            >
              <Icon name="camera" size={14} />
              <span className="hidden md:inline text-[11px]">{vp.captureFrameShort}</span>
            </button>
            <button
              type="button"
              onClick={handleCopyLink}
              aria-label={copied ? vp.copied : localPath ? vp.copyLocalPath : vp.copyVideoLink}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
            >
              {copied ? <Icon name="check" size={14} className="text-emerald-400" /> : <Icon name="copy" size={14} />}
            </button>
            <button
              type="button"
              onClick={handleShare}
              aria-label={vp.shareVideo}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs flex items-center gap-1"
            >
              <Icon name="share" size={14} />
              <span className="hidden md:inline text-[11px]">{vp.shareShort}</span>
            </button>
            {inspector && (
              <button
                type="button"
                onClick={() => inspector.openMediaByUrl(src, displayTitle)}
                aria-label={isPlayingInInspector ? vp.inspectorActiveAria : vp.inspectorOpenAria}
                className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors ${
                  isPlayingInInspector
                    ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                    : "text-white/80 hover:text-white hover:bg-white/10"
                }`}
              >
                <Icon name="sidebar" size={14} className="text-sky-300" />
                <span className="text-[11px]">{vp.inspectorShort}</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleExternalOpen}
              aria-label={localPath ? vp.openLocalPlayer : vp.openExternal}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
            >
              <Icon name="external_link" size={14} />
            </button>
            {hasSubtitles && (
              <button
                type="button"
                onClick={() => {
                  setShowTranscript((v) => !v);
                  triggerControlsActivity();
                }}
                aria-label={showTranscript ? vp.collapseTranscript : vp.expandTranscript}
                className={`p-1.5 rounded-lg transition-colors text-xs flex items-center gap-1 ${
                  showTranscript
                    ? "bg-[var(--aurora-accent)] text-white shadow-xs font-semibold"
                    : "text-white/70 hover:text-white hover:bg-white/10"
                }`}
              >
                <Icon name="file_text" size={14} />
                <span className="hidden md:inline text-[11px]">{vp.transcriptShort}</span>
              </button>
            )}
            {direct === "on" && (
              <div className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 select-none">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                <span>{vp.directConnect}</span>
              </div>
            )}
            {isCached && (
              <div className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-sky-500/15 text-sky-300 border border-sky-500/25 select-none">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />
                <span>{vp.cached}</span>
              </div>
            )}
          </div>

          {/* Mobile fullscreen compact "More" popover (keeps top & bottom bars clean on narrow viewports) */}
          {effectiveFullscreen && (
            <VideoMobileMoreMenu
              open={showMobileMoreMenu}
              onToggleOpen={() => {
                setShowMobileMoreMenu((v) => !v);
                setShowRateMenu(false);
                setShowQualityMenu(false);
                triggerControlsActivity();
              }}
              onClose={() => setShowMobileMoreMenu(false)}
              showQualityToggle={src.toLowerCase().endsWith(".mp4")}
              quality={quality}
              filterMode={filterMode}
              fitMode={fitMode}
              abLoop={abLoop}
              audioBoost={audioBoost}
              hasSubtitles={hasSubtitles}
              showTranscript={showTranscript}
              onCaptureFrame={() => void captureFrame()}
              onShare={() => void handleShare()}
              onToggleQuality={() => handleQualityChange(quality === "1080p" ? "720p" : "1080p")}
              onCycleFilter={cycleFilterMode}
              onCycleFit={cycleFitMode}
              onToggleAbLoop={toggleAbPoint}
              onToggleAudioBoost={toggleAudioBoost}
              onToggleTranscript={() => setShowTranscript((v) => !v)}
            />
          )}

          <a
            href={finalDownloadUrl}
            download={downloadFilename}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={vp.downloadOriginal}
            className="memento-touch-target flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded-lg bg-[var(--aurora-accent)] hover:bg-[var(--aurora-accent-hover,var(--aurora-accent))] text-white text-[11px] font-medium transition-colors shadow-sm shrink-0"
          >
            <Icon name="download" size={14} />
            <span className="hidden xs:inline">{vp.downloadOriginal}</span>
          </a>
        </div>
      </div>

      {/* Main Video Element */}
      <div
        className={`relative w-full flex items-center justify-center bg-black cursor-pointer select-none transition-[height,max-height] duration-300 ${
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
          {...INLINE_VIDEO_ATTRS}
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
              label={vp.subtitlesTrackLabel}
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
            <span className="text-[var(--aurora-accent)] font-medium">{fmt(vp.resumeNoticeText, { time: formatTime(resumeNotice.pos) })}</span>
            <button
              type="button"
              onClick={() => {
                if (videoRef.current) {
                  videoRef.current.currentTime = 0;
                  setCurrentTime(0);
                }
                setResumeNotice(null);
                showInAppToast(vp.restartedToast, displayTitle);
              }}
              className="px-2 py-0.5 rounded bg-white/15 hover:bg-white/25 text-white text-[11px] font-medium transition-colors"
            >
              {vp.restartFromBeginning}
            </button>
            <button
              type="button"
              onClick={() => setResumeNotice(null)}
              className="p-1 text-white/60 hover:text-white transition-colors"
              aria-label={vp.dismissResumeAria}
            >
              <Icon name="close" size={14} />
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
              <span className="text-white/80">{gestureOverlay.type === "brightness" ? vp.brightness : vp.volume}</span>
              <div className="w-24 h-1.5 rounded-full bg-white/20 overflow-hidden">
                <div
                  className="h-full bg-[var(--aurora-accent)] rounded-full transition-[width] duration-75"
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
            <div className="text-white text-xs font-medium">{fmt(vp.recoveringStream, { count: retryCount })}</div>
          </div>
        )}

        {/* Dynamic Long Press Speed Indicator Banner (0.5x Slow / 2.0x Fast) */}
        {isLongPressing2x && (
          <div className="absolute top-4 inset-x-0 flex items-center justify-center pointer-events-none z-30">
            <div className="flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-black/85 border border-amber-400/40 text-white text-xs font-semibold backdrop-blur-md shadow-2xl animate-pulse">
              <span className="text-amber-400 font-bold">
                {longPressSpeed === 0.5 ? "0.5x" : "2.0x"}
              </span>
              <span>{longPressSpeed === 0.5 ? vp.longPressSlow : vp.longPressFast}</span>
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
                <Icon name="play" size={28} className="ml-1 fill-white" />
              </div>
            ) : (
              <div
                className="flex items-center gap-2 px-4 py-2.5 rounded-full bg-black/75 hover:bg-black/90 active:scale-95 backdrop-blur-md border border-white/30 text-white shadow-2xl transition-[transform,background-color] group-hover:scale-105 pointer-events-auto cursor-pointer"
                onClick={(e) => {
                  e.stopPropagation();
                  handleEnterFullscreenAndPlay();
                }}
              >
                <div className="w-7 h-7 rounded-full bg-[var(--aurora-accent)] flex items-center justify-center text-white shadow-sm shrink-0">
                  <Icon name="play" size={14} className="ml-0.5 fill-white" />
                </div>
                <span className="text-xs font-semibold tracking-wide select-none whitespace-nowrap">{vp.clickExpandFullscreen}</span>
              </div>
            )}
          </div>
        )}

        {/* Fallback Error Overlay */}
        {hasError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-black/90 z-10 backdrop-blur-xs">
            <Icon name="alert_circle" size={48} className="text-amber-400 mb-3" />
            <h4 className="text-white font-medium text-sm mb-1">
              {localPath ? vp.cannotDecodeLocal : vp.cannotDecodeEmbed}
            </h4>
            <p className="text-white/60 text-xs max-w-sm mb-4">
              {localPath ? fmt(vp.cannotDecodeLocalDesc, { path: localPath }) : vp.cannotDecodeEmbedDesc}
            </p>
            <div className="flex items-center gap-2.5 flex-wrap justify-center">
              {localPath && desktop() && typeof desktop()?.openPath === "function" && (
                <button
                  type="button"
                  onClick={handleExternalOpen}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--aurora-accent)] text-white text-xs font-medium hover:opacity-90 transition-opacity shadow-sm"
                >
                  <Icon name="play" size={16} className="fill-white" />
                  <span>{vp.openSystemPlayer}</span>
                </button>
              )}
              {localPath && desktop() && typeof desktop()?.showItemInFolder === "function" && (
                <button
                  type="button"
                  onClick={handleRevealFolder}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
                >
                  <Icon name="folder" size={16} />
                  <span>{vp.revealInFinder}</span>
                </button>
              )}
              <a
                href={finalDownloadUrl}
                download={downloadFilename}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
              >
                <Icon name="download" size={16} />
                <span>{vp.downloadOriginal}</span>
              </a>
              <button
                type="button"
                onClick={handleExternalOpen}
                className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
              >
                <Icon name="external_link" size={16} />
                <span>{vp.openSystemExternal}</span>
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
              triggerFlashAction(next ? vp.lockTouch : vp.unlockTouch, next ? "lock" : "unlock");
              return next;
            });
            triggerControlsActivity();
          }}
          aria-label={isScreenLocked ? vp.unlockTouch : vp.lockTouch}
          className={`memento-touch-target absolute left-3.5 top-1/2 -translate-y-1/2 z-35 p-2 rounded-full backdrop-blur-md border transition-[opacity,transform,background-color] ${
            isScreenLocked
              ? "bg-amber-500/85 border-amber-300 text-black shadow-2xl scale-110"
              : showControls || !isPlaying
              ? "bg-black/60 border-white/20 text-white/80 hover:text-white"
              : "opacity-0 pointer-events-none"
          }`}
        >
          {isScreenLocked ? <Icon name="lock" size={16} /> : <Icon name="unlock" size={16} />}
        </button>

        {/* Interactive Subtitles Transcript Drawer */}
        {showTranscript && hasSubtitles && (
          <VideoTranscriptPanel
            cues={filteredCues}
            currentTime={currentTime}
            search={transcriptSearch}
            onSearchChange={setTranscriptSearch}
            onJumpToCue={(startSec) => {
              if (videoRef.current) {
                videoRef.current.currentTime = startSec;
                setCurrentTime(startSec);
                if (videoRef.current.paused) videoRef.current.play().catch(() => {});
              }
              triggerControlsActivity();
            }}
            onClose={() => setShowTranscript(false)}
          />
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
              className="absolute bottom-full mb-1 z-30 pointer-events-none -translate-x-1/2 flex flex-col items-center transition-[left,opacity] duration-75"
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
          <div className="absolute inset-x-0 h-1.5 group-hover/progress:h-2 rounded-full bg-white/15 overflow-hidden transition-[height] pointer-events-none">
            <div
              className="absolute left-0 top-0 bottom-0 bg-white/30 rounded-full transition-[width] duration-200"
              style={{ width: `${Math.min(100, Math.max(0, bufferedProgress))}%` }}
            />
            <div
              className="absolute left-0 top-0 bottom-0 bg-[var(--aurora-accent)] rounded-full transition-[width]"
              style={{ width: `${(currentTime / (duration || 1)) * 100}%` }}
            />
            {duration > 0 && abLoop.a !== null && (
              <div
                className="absolute top-0 bottom-0 bg-amber-400/50 rounded-xs transition-[width,left]"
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
            aria-label={vp.playbackProgress}
            className="relative z-10 w-full h-8 appearance-none bg-transparent accent-[var(--aurora-accent)] cursor-pointer"
          />
        </div>

        {/* Buttons Row */}
        <div className="flex items-center justify-between gap-2 text-white/90">
          <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
            <button
              type="button"
              onClick={togglePlay}
              className="memento-touch-target flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-lg text-white hover:text-[var(--aurora-accent)] hover:bg-white/10 transition-colors shrink-0"
              aria-label={isPlaying ? vp.pause : vp.play}
            >
              {isPlaying ? <Icon name="pause" size={16} /> : <Icon name="play" size={16} />}
            </button>

            {/* Frame Stepping */}
            <div className="hidden sm:flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => stepFrame(-0.04)}
                className="px-1.5 py-0.5 rounded text-[11px] font-mono text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                aria-label={vp.prevFrame}
              >
                {vp.prevFrameShort}
              </button>
              <button
                type="button"
                onClick={() => stepFrame(0.04)}
                className="px-1.5 py-0.5 rounded text-[11px] font-mono text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                aria-label={vp.nextFrame}
              >
                {vp.nextFrameShort}
              </button>
            </div>

            {/* Volume Control & Audio Boost (desktop / tablet only; mobile uses swipe & More menu) */}
            <div className="hidden sm:flex items-center gap-1.5 group/vol shrink-0">
              <button
                type="button"
                onClick={toggleMute}
                className="memento-touch-target p-1 rounded text-white/80 hover:text-white hover:bg-white/10 transition-colors"
                aria-label={isMuted ? vp.unmute : vp.mute}
              >
                {isMuted || volume === 0 ? <Icon name="volume_off" size={16} /> : <Icon name="volume" size={16} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={handleVolumeChange}
                aria-label={vp.volume}
                className="w-14 h-1 rounded-lg appearance-none bg-white/30 accent-[var(--aurora-accent)] cursor-pointer"
              />
              <button
                type="button"
                onClick={toggleAudioBoost}
                aria-label={audioBoost ? vp.boostDisableAria : vp.boostEnableAria}
                className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-bold tracking-tight whitespace-nowrap shrink-0 transition-colors ${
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
                  aria-label={vp.switchQualityAria}
                >
                  <span>{quality === "1080p" ? vp.qualityOriginal : vp.qualitySmooth}</span>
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
                      <span>1080P {vp.qualityOriginal}</span>
                      <span className="text-[10px] opacity-60">{vp.quality1080Desc}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQualityChange("720p")}
                      className={`px-3 py-1.5 text-left text-xs hover:bg-[var(--aurora-accent)]/20 transition-colors flex items-center justify-between gap-2 ${
                        quality === "720p" ? "text-[var(--aurora-accent)] font-semibold" : "text-white/80"
                      }`}
                    >
                      <span>720P {vp.qualitySmooth}</span>
                      <span className="text-[10px] text-emerald-400 font-mono">{vp.quality720Desc}</span>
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
                aria-label={vp.playbackSpeed}
                className="memento-touch-target min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white/90 text-[11px] font-mono transition-colors"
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
                aria-label={subtitlesVisible ? vp.disableSubtitles : vp.enableSubtitles}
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
              aria-label={vp.pipMode}
              className="hidden sm:block p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors"
            >
              <span className="text-[11px] font-mono border border-white/30 px-1 py-0.5 rounded">PiP</span>
            </button>

            {/* A-B Loop Button */}
            <button
              type="button"
              onClick={toggleAbPoint}
              aria-label={vp.abLoopAria}
              className={`hidden md:flex p-1.5 rounded-lg transition-colors items-center gap-1 ${
                abLoop.a !== null
                  ? "text-amber-400 bg-amber-400/20 font-semibold"
                  : "text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <Icon name="repeat" size={14} />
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
              aria-label={vp.switchFilterAria}
              className={`hidden md:flex p-1.5 rounded-lg transition-colors items-center gap-1 ${
                filterMode !== "normal"
                  ? "text-amber-400 bg-amber-400/20 font-semibold shadow-xs"
                  : "text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <Icon name="sliders" size={16} />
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
              aria-label={vp.switchFitAria}
              className={`hidden md:block p-1.5 rounded-lg transition-colors ${
                fitMode !== "contain" ? "text-[var(--aurora-accent)] bg-white/10" : "text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <Icon name="layers" size={16} />
            </button>

            {/* iOS Native Fullscreen Button (if supported) */}
            {typeof HTMLVideoElement !== "undefined" && typeof (HTMLVideoElement.prototype as VendorVideo).webkitEnterFullscreen === "function" && (
              <button
                type="button"
                onClick={enterNativeFullscreen}
                aria-label={vp.nativeFullscreen}
                className="hidden sm:flex p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors items-center gap-1"
              >
                <Icon name="smartphone" size={16} />
                <span className="text-[10px] hidden sm:inline">{vp.nativeShort}</span>
              </button>
            )}

            {/* Fullscreen & Landscape Rotation Buttons (always visible & protected on narrow fullscreen) */}
            {effectiveFullscreen && (
              <button
                type="button"
                onClick={toggleLandscapeRotation}
                aria-label={isLandscapeRotated ? vp.switchPortrait : vp.switchLandscape}
                className={`memento-touch-target flex min-h-[36px] min-w-[36px] sm:min-h-[32px] sm:min-w-[32px] items-center justify-center gap-1 px-2 rounded-lg transition-colors shrink-0 ${
                  isLandscapeRotated
                    ? "text-[var(--aurora-accent)] bg-white/20 font-semibold"
                    : "text-white/85 hover:text-white hover:bg-white/10"
                }`}
              >
                <Icon name="rotate" size={16} className={`transition-transform duration-300 ${isLandscapeRotated ? "rotate-90 text-[var(--aurora-accent)]" : ""}`} />
                <span className="text-[10px] hidden sm:inline">{isLandscapeRotated ? vp.portraitShort : vp.landscapeShort}</span>
              </button>
            )}

            {/* Fullscreen Button */}
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={effectiveFullscreen ? vp.exitFullscreen : vp.fullscreenPlay}
              className="memento-touch-target flex min-h-[36px] min-w-[36px] sm:min-h-[32px] items-center justify-center gap-1 px-2 py-1 rounded-lg bg-white/15 hover:bg-white/25 active:bg-white/35 text-white transition-colors shrink-0"
            >
              {effectiveFullscreen ? <Icon name="minimize" size={16} /> : <Icon name="maximize" size={16} />}
              <span className="text-[11px] font-medium hidden xs:inline">{effectiveFullscreen ? vp.exitFullscreen : vp.fullscreen}</span>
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

export function VideoPlayer(props: VideoPlayerProps) {
  return (
    <ErrorBoundary variant="card" label="Video Player" resetKey={props.src}>
      <VideoPlayerInner {...props} />
    </ErrorBoundary>
  );
}

/* ========================================================================= */
/*                          2. Audio Player Component                        */
/* ========================================================================= */
