"use client";

import type { VendorDocument, VendorElement, VendorVideo, VendorWindow } from "@/lib/vendor-dom";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIsClient } from "@/hooks/useClientEnv";
import { useLandscapeFullscreen } from "@/hooks/useLandscapeFullscreen";
import type { IconName } from "@/components/aurora/Icon";
import { desktop } from "@/lib/desktop";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { deviceRelayUrl, fileDevice } from "@/lib/file-devices";
import { fmt, useI18n } from "@/lib/i18n";
import { shareMediaFile } from "@/lib/media-share";
import { readyMediaSource, useFreshMediaSource, useMediaSource } from "@/lib/media-source";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { directMediaUrl, markDirectFailed } from "@/lib/p2p";
import {
  acquireCachedVideoUrl,
  cacheVideoInBackground,
  evictCachedVideo,
  getCachedVideoUrl,
  peekCachedVideoUrl,
  releaseCachedVideoUrl,
} from "@/lib/video-cache";
import { applyInlineVideoAttributes } from "@/lib/video-compat";
import { useMediaInspector } from "../MediaInspectorContext";
import { formatTime, resolveMediaUrl, safeDecodePath, type ResolvedMedia } from "../media-utils";
import { useMediaSessionIntegration } from "../media-session";
import { useVideoCompanionMedia } from "../useVideoCompanionMedia";
import type {
  AbLoopRange,
  DirectStreamState,
  FlashActionState,
  HoverInfoState,
  VideoFilterMode,
  VideoFitMode,
  VideoPlayerProps,
  VideoQuality,
} from "./types";
import { useVideoKeyboardShortcuts } from "./useVideoKeyboardShortcuts";
import { useVideoTouchGestures } from "./useVideoTouchGestures";

export function useVideoPlayerController({
  src,
  title,
  poster,
  downloadUrl,
  autoPlay = false,
  subtitles,
}: VideoPlayerProps) {
  const { t } = useI18n();
  const vp = t.videoPlayer;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const latestVideoElRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const setVideoElementRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    applyInlineVideoAttributes(el);
    if (el) {
      latestVideoElRef.current = el;
    }
  }, []);
  const setContainerRef = useCallback((el: HTMLDivElement | null) => {
    containerRef.current = el;
  }, []);
  const setPreviewCanvasRef = useCallback((el: HTMLCanvasElement | null) => {
    previewCanvasRef.current = el;
  }, []);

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
    } catch (err) {
      logWebDiagIfUnexpected("video-player:read-playback-rate", err);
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
  const [quality, setQuality] = useState<VideoQuality>("1080p");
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

  const [brightness, setBrightness] = useState<number>(1.0);
  const [fitMode, setFitMode] = useState<VideoFitMode>("contain");
  const [hoverInfo, setHoverInfo] = useState<HoverInfoState | null>(null);
  const [resumeNotice, setResumeNotice] = useState<{ pos: number } | null>(null);
  const [flashAction, setFlashAction] = useState<FlashActionState | null>(null);
  const [isRecovering, setIsRecovering] = useState<boolean>(false);
  const [isCapturing, setIsCapturing] = useState<boolean>(false);
  const [abLoop, setAbLoop] = useState<AbLoopRange>({ a: null, b: null });
  const [audioBoost, setAudioBoost] = useState<boolean>(false);
  const [showTranscript, setShowTranscript] = useState<boolean>(false);
  const [transcriptSearch, setTranscriptSearch] = useState<string>("");
  const [isScreenLocked, setIsScreenLocked] = useState<boolean>(false);
  const [filterMode, setFilterMode] = useState<VideoFilterMode>("normal");
  const [retryCount, setRetryCount] = useState<number>(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideControlsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const captureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qualityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryController = useRef<AbortController | null>(null);
  const lastTimeUpdateRef = useRef<number>(0);
  const lastSavePosTimeRef = useRef<number>(0);
  const retryCountRef = useRef<number>(0);
  const resumeAtRef = useRef<number | null>(null);

  const triggerFlashAction = useCallback((label: string, icon: IconName) => {
    setFlashAction({ label, icon, id: Date.now() });
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashAction(null), 500);
  }, []);

  const cycleFitMode = useCallback(() => {
    const modes: VideoFitMode[] = ["contain", "cover", "fill"];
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

  const inspector = useMediaInspector();
  const isPlayingInInspector = Boolean(
    inspector?.isOpen && inspector?.activeMedia && safeDecodePath(inspector.activeMedia.url) === safeDecodePath(src),
  );

  const activeSrc = useMemo(() => {
    if (quality === "720p" && src.toLowerCase().endsWith(".mp4") && !src.toLowerCase().includes("_720p")) {
      return src.replace(/\.mp4$/i, "_720p.mp4");
    }
    return src;
  }, [src, quality]);

  const relayMedia = useMemo(() => resolveMediaUrl(activeSrc), [activeSrc]);
  const [resolved, setResolved] = useState<ResolvedMedia>(() => relayMedia);
  const [cachedBlobUrl, setCachedBlobUrl] = useState<string | null>(() => peekCachedVideoUrl(relayMedia.playUrl));
  const [isCached, setIsCached] = useState<boolean>(() => Boolean(peekCachedVideoUrl(relayMedia.playUrl)));
  const [direct, setDirect] = useState<DirectStreamState>(() =>
    !peekCachedVideoUrl(relayMedia.playUrl) && relayMedia.playUrl.includes("/files/stream/") ? "trying" : "off",
  );
  const [prevActiveSrc, setPrevActiveSrc] = useState(activeSrc);
  if (prevActiveSrc !== activeSrc) {
    const memHit = peekCachedVideoUrl(relayMedia.playUrl);
    setPrevActiveSrc(activeSrc);
    setResolved(relayMedia);
    setCachedBlobUrl(memHit);
    setIsCached(Boolean(memHit));
    setIsRecovering(false);
    setRetryCount(0);
    setHasError(false);
    setIsLoading(true);
    setDirect(!memHit && relayMedia.playUrl.includes("/files/stream/") ? "trying" : "off");
  }

  const cacheAfterPlayback = useCallback(() => {
    if (isCached || !relayMedia.playUrl) return;
    void cacheVideoInBackground(relayMedia.playUrl).then((blobUrl) => {
      if (blobUrl) setIsCached(true);
    });
  }, [isCached, relayMedia.playUrl]);

  useEffect(() => {
    if (!cachedBlobUrl) return;
    acquireCachedVideoUrl(cachedBlobUrl);
    return () => {
      releaseCachedVideoUrl(cachedBlobUrl);
    };
  }, [cachedBlobUrl]);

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

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          markPreloadActive();
          setShouldPreload(true);
        }
      },
      { threshold: 0.25 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [markPreloadActive]);

  const filteredCues = useMemo(() => {
    if (!transcriptSearch.trim()) return subtitleCues;
    const q = transcriptSearch.trim().toLowerCase();
    return subtitleCues.filter((c) => c.text.toLowerCase().includes(q));
  }, [subtitleCues, transcriptSearch]);

  useEffect(() => {
    lastTimeUpdateRef.current = 0;
  }, [src]);

  useEffect(() => {
    return () => {
      const v = videoRef.current ?? latestVideoElRef.current;
      latestVideoElRef.current = null;
      if (v) {
        try {
          v.pause();
          v.removeAttribute("src");
          v.load();
        } catch (err) {
          logWebDiagIfUnexpected("video-player:unmount-video-cleanup", err);
        }
      }
      if (audioCtxRef.current) {
        try {
          void Promise.resolve(audioCtxRef.current.close()).catch((err) => {
            logWebDiagIfUnexpected("video-player:close-audio-ctx", err);
          });
        } catch (err) {
          logWebDiagIfUnexpected("video-player:close-audio-ctx-sync", err);
        }
        audioCtxRef.current = null;
        gainNodeRef.current = null;
      }
      const timers = [
        flashTimerRef,
        resumeTimerRef,
        retryTimerRef,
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

  const videoFilterStyle = useMemo(() => {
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
  const effectivePlayUrl = useMediaSource(cachedBlobUrl || (direct === "trying" ? null : playUrl)) ?? "";
  const displayTitle = (title && title.includes(".") ? title : "") || resolvedFilename || title || "video-file";
  const rawDownloadUrl = downloadUrl || cachedBlobUrl || resolvedDownload || playUrl;
  const finalDownloadUrl = useFreshMediaSource(rawDownloadUrl) ?? "";

  let downloadFilename = displayTitle;
  const ext = resolvedFilename.split(".").pop();
  if (ext && !downloadFilename.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) {
    downloadFilename = `${downloadFilename}.${ext}`;
  }

  const effectivePoster = poster || autoPoster || undefined;

  const videoSrc = useMemo(() => {
    if (!effectivePlayUrl || (!cachedBlobUrl && direct === "trying")) return "";
    if (effectivePlayUrl.includes("#") || effectivePlayUrl.startsWith("blob:")) return effectivePlayUrl;
    const isIOS =
      typeof navigator !== "undefined" &&
      (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
    if (!effectivePoster && isIOS) {
      return `${effectivePlayUrl}#t=0.001`;
    }
    return effectivePlayUrl;
  }, [effectivePlayUrl, cachedBlobUrl, effectivePoster, direct]);

  useEffect(() => {
    const v = videoRef.current;
    const at = resumeAtRef.current;
    if (!v || at === null || !videoSrc) return;
    const onMeta = () => {
      v.currentTime = at;
      v.play().catch((err) => {
        logWebDiagIfUnexpected("video-player:resume-play", err);
      });
      resumeAtRef.current = null;
    };
    v.addEventListener("loadedmetadata", onMeta, { once: true });
    return () => v.removeEventListener("loadedmetadata", onMeta);
  }, [videoSrc]);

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

  useEffect(() => {
    retryCountRef.current = 0;
    return () => {
      retryController.current?.abort();
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [activeSrc]);

  const handleVideoError = useCallback(() => {
    retryController.current?.abort();
    const v = videoRef.current;
    const currentPos = v?.currentTime || currentTime;

    if (cachedBlobUrl) {
      void evictCachedVideo(relayMedia.playUrl);
      resumeAtRef.current = currentPos;
      setCachedBlobUrl(null);
      setIsCached(false);
      return;
    }

    if (direct === "on") {
      markDirectFailed(resolved.playUrl);
      resumeAtRef.current = currentPos;
      setDirect("off");
      setResolved(resolveMediaUrl(activeSrc));
      return;
    }

    if (resolved.playUrl.startsWith("memento-media://")) {
      const fallbackUrl =
        resolved.relayUrl ||
        deviceRelayUrl(localPath || "", resolvedFilename, fileDevice(localPath));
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
      const controller = new AbortController();
      retryController.current = controller;
      retryTimerRef.current = setTimeout(async () => {
        if (controller.signal.aborted || !v || videoRef.current !== v) return;
        const fresh = await readyMediaSource(videoSrc, { force: true });
        if (controller.signal.aborted || videoRef.current !== v) return;
        if (!fresh) {
          setIsLoading(false);
          setIsRecovering(false);
          setHasError(true);
          return;
        }
        const retryUrl = new URL(fresh, window.location.href);
        retryUrl.searchParams.set("_retry", String(retryCountRef.current));
        retryUrl.searchParams.set("_t", String(Date.now()));
        const onCanPlayOnce = () => {
          if (controller.signal.aborted || videoRef.current !== v) return;
          v.currentTime = currentPos;
          v.play().catch((err) => {
            logWebDiagIfUnexpected("video-player:retry-play", err);
          });
          setIsRecovering(false);
          setHasError(false);
          retryCountRef.current = 0;
          setRetryCount(0);
        };
        v.addEventListener("canplay", onCanPlayOnce, { once: true, signal: controller.signal });
        v.src = retryUrl.href;
        v.load();
      }, retryCountRef.current * 1000);
      return;
    }

    setIsLoading(false);
    setIsRecovering(false);
    setHasError(true);
  }, [
    activeSrc,
    cachedBlobUrl,
    currentTime,
    direct,
    localPath,
    relayMedia.playUrl,
    resolved.playUrl,
    resolved.relayUrl,
    resolvedFilename,
    videoSrc,
  ]);

  const togglePlay = useCallback(() => {
    markPreloadActive();
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch((err) => {
        logWebDiagIfUnexpected("video-player:toggle-play", err);
      });
      triggerFlashAction(vp.play, "play");
    } else {
      v.pause();
      triggerFlashAction(vp.pause, "pause");
    }
  }, [markPreloadActive, triggerFlashAction, vp.pause, vp.play]);

  const handleSeek = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const v = videoRef.current;
      if (!v) return;
      const time = Number(e.target.value);
      v.currentTime = time;
      setCurrentTime(time);
      triggerControlsActivity();
    },
    [triggerControlsActivity],
  );

  const handleVolumeChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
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
    },
    [isMuted, triggerControlsActivity, triggerFlashAction, vp.volumePercent],
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setIsMuted(v.muted);
    triggerControlsActivity();
    triggerFlashAction(
      v.muted ? vp.mute : fmt(vp.volumePercent, { pct: Math.round(volume * 100) }),
      v.muted ? "volume_off" : "volume",
    );
  }, [triggerControlsActivity, triggerFlashAction, volume, vp.mute, vp.volumePercent]);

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
          } catch (err) {
            logWebDiagIfUnexpected("video-player:capture-clipboard", err);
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
    } catch (err) {
      setIsCapturing(false);
      logWebDiagIfUnexpected("video-player:capture-frame", err);
    }
  }, [displayTitle, triggerFlashAction, vp.capturedFlash, vp.capturedToastBody, vp.capturedToastTitle]);

  const stepFrame = useCallback(
    (deltaSec: number) => {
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
    },
    [triggerControlsActivity, triggerFlashAction, vp.nextFrameShort, vp.prevFrameShort, vp.stepFrameFlash],
  );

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
        }
        triggerFlashAction(fmt(vp.abResetAFlash, { time: formatTime(cur) }), "repeat");
        return { a: cur, b: null };
      }
      triggerFlashAction(vp.abClearedFlash, "stop");
      return { a: null, b: null };
    });
    triggerControlsActivity();
  }, [
    triggerControlsActivity,
    triggerFlashAction,
    vp.abClearedFlash,
    vp.abLoopEnabledFlash,
    vp.abResetAFlash,
    vp.abSetAFlash,
  ]);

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
        void audioCtxRef.current.resume().catch((err) => {
          logWebDiagIfUnexpected("video-player:audio-ctx-resume", err);
        });
      }
      setAudioBoost((prev) => {
        const next = !prev;
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.value = next ? 2.0 : 1.0;
        }
        triggerFlashAction(next ? vp.boostOnFlash : vp.boostOffFlash, next ? "zap" : "volume");
        return next;
      });
    } catch (err) {
      logWebDiagIfUnexpected("video-player:audio-boost", err);
    }
  }, [triggerFlashAction, vp.boostOffFlash, vp.boostOnFlash]);

  const handleProgressMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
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
        } catch (err) {
          logWebDiagIfUnexpected("video-player:preview-canvas-draw", err);
        }
      }
    },
    [duration],
  );

  const handleProgressMouseLeave = useCallback(() => {
    setHoverInfo(null);
  }, []);

  const changeRate = useCallback(
    (rate: number) => {
      const v = videoRef.current;
      if (!v) return;
      v.playbackRate = rate;
      setPlaybackRate(rate);
      try {
        localStorage.setItem("memento_media_playback_rate", String(rate));
      } catch (err) {
        logWebDiagIfUnexpected("video-player:write-playback-rate", err);
      }
      setShowRateMenu(false);
      triggerControlsActivity();
    },
    [triggerControlsActivity],
  );

  const handleQualityChange = useCallback(
    (newQ: VideoQuality) => {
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
          if (playing) {
            videoRef.current.play().catch((err) => {
              logWebDiagIfUnexpected("video-player:quality-resume-play", err);
            });
          }
        }
      }, 150);
    },
    [isPlaying, quality, triggerControlsActivity],
  );

  useEffect(() => {
    const handleFullscreenChange = () => {
      const isNativeFull = Boolean(
        document.fullscreenElement ||
          (document as VendorDocument).webkitFullscreenElement ||
          (document as VendorDocument).mozFullScreenElement ||
          (document as VendorDocument).msFullscreenElement,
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
      } catch (err) {
        logWebDiagIfUnexpected("video-player:webkit-enter-fullscreen", err);
      }
    }
    return false;
  }, [triggerFlashAction, vp.nativeFullscreenFlash]);

  const toggleFullscreen = useCallback(async () => {
    triggerHapticFeedback();
    const v = videoRef.current;
    const el = containerRef.current;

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

    const hasNativeFull = Boolean(
      document.fullscreenElement ||
        (document as VendorDocument).webkitFullscreenElement ||
        (document as VendorDocument).mozFullScreenElement ||
        (document as VendorDocument).msFullscreenElement,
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
        logWebDiagIfUnexpected("video-player:exit-fullscreen", err);
      }
    }

    if (v && (v as VendorVideo).webkitDisplayingFullscreen) {
      try {
        if (typeof (v as VendorVideo).webkitExitFullscreen === "function") {
          (v as VendorVideo).webkitExitFullscreen?.();
          setIsFullscreen(false);
          resetLandscape();
          triggerFlashAction(vp.exitFullscreen, "maximize");
          return;
        }
      } catch (err) {
        logWebDiagIfUnexpected("video-player:webkit-exit-fullscreen", err);
      }
    }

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
        logWebDiagIfUnexpected("video-player:request-fullscreen", err);
      }
    }

    if (v && typeof (v as VendorVideo).webkitEnterFullscreen === "function") {
      try {
        (v as VendorVideo).webkitEnterFullscreen?.();
        setIsFullscreen(true);
        triggerFlashAction(vp.nativeFullscreenFlash, "smartphone");
        return;
      } catch (err) {
        logWebDiagIfUnexpected("video-player:webkit-fullscreen-fallback", err);
      }
    }

    if (v) {
      savedTimeBeforePortal.current = v.currentTime;
      wasPlayingBeforePortal.current = !v.paused;
    }
    setIsPseudoFullscreen(true);
    triggerFlashAction(vp.fullscreenPlay, "maximize");
  }, [isPseudoFullscreen, resetLandscape, triggerFlashAction, vp.exitFullscreen, vp.fullscreen, vp.fullscreenPlay, vp.nativeFullscreenFlash]);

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
      } catch (err) {
        logWebDiagIfUnexpected("video-player:enter-fullscreen-play", err);
      }
    }
    await toggleFullscreenRef.current();
  }, []);

  useEffect(() => {
    if (!isPseudoFullscreen) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void toggleFullscreenRef.current();
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [isPseudoFullscreen, resetLandscape]);

  const togglePiP = useCallback(async () => {
    const v = videoRef.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await v.requestPictureInPicture();
      }
    } catch (err) {
      logWebDiagIfUnexpected("video-player:pip", err);
    }
  }, []);

  const handleCopyLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(localPath || src);
      setCopied(true);
      showInAppToast(vp.copied, localPath ? vp.copiedLocalPathDesc : vp.copiedVideoLinkDesc);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      logWebDiagIfUnexpected("video-player:copy-link", err);
    }
  }, [localPath, src, vp.copied, vp.copiedLocalPathDesc, vp.copiedVideoLinkDesc]);

  const handleExternalOpen = useCallback(async () => {
    const d = desktop();
    if (localPath && d && typeof d.openPath === "function") {
      try {
        const err = await d.openPath(localPath);
        if (!err) {
          showInAppToast(vp.openedLocalPlayerToast, displayTitle);
          return;
        }
      } catch (err) {
        logWebDiagIfUnexpected("video-player:desktop-open-path", err);
      }
    }
    if (d && typeof d.openExternal === "function") {
      const targetUrl = (await readyMediaSource(rawDownloadUrl)) ?? finalDownloadUrl;
      if (targetUrl) d.openExternal(targetUrl);
    } else if (finalDownloadUrl) {
      window.open(finalDownloadUrl, "_blank", "noopener,noreferrer");
    }
  }, [displayTitle, finalDownloadUrl, localPath, rawDownloadUrl, vp.openedLocalPlayerToast]);

  const handleRevealFolder = useCallback(() => {
    const d = desktop();
    if (localPath && d && typeof d.showItemInFolder === "function") {
      d.showItemInFolder(localPath);
      showInAppToast(vp.revealedInFinderToast, displayTitle);
    }
  }, [displayTitle, localPath, vp.revealedInFinderToast]);

  const handleShare = useCallback(async () => {
    const targetUrl = (await readyMediaSource(rawDownloadUrl)) ?? finalDownloadUrl;
    const res = await shareMediaFile({
      url: targetUrl,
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
  }, [displayTitle, downloadFilename, finalDownloadUrl, localPath, rawDownloadUrl]);

  const touchGestures = useVideoTouchGestures({
    videoRef,
    isScreenLocked,
    isPlaying,
    brightness,
    volume,
    isMuted,
    playbackRate,
    vp,
    setBrightness,
    setVolume,
    setIsMuted,
    setCurrentTime,
    triggerFlashAction,
    toggleFullscreen,
    markPreloadActive,
  });

  useMediaSessionIntegration({
    mediaRef: videoRef,
    title: displayTitle,
    poster: effectivePoster,
    isPlaying,
    duration,
    currentTime,
    playbackRate: touchGestures.longPressSpeed || playbackRate,
  });

  useVideoKeyboardShortcuts({
    containerRef,
    videoRef,
    toggleFullscreenRef,
    toggleMuteRef,
    togglePlay,
    volume,
    hasSubtitles,
    effectiveFullscreen,
    vp,
    setCurrentTime,
    setVolume,
    setIsMuted,
    setSubtitlesVisible,
    setAbLoop,
    triggerControlsActivity,
    triggerFlashAction,
    captureFrame,
    stepFrame,
    toggleAudioBoost,
  });

  const handleVideoEnded = useCallback(() => {
    setIsPlaying(false);
    if (videoRef.current) {
      lastTimeUpdateRef.current = Date.now();
      setCurrentTime(videoRef.current.duration || videoRef.current.currentTime);
    }
    cacheAfterPlayback();
    const posKey = `memento_vpos_${encodeURIComponent(safeDecodePath(src))}`;
    try {
      localStorage.removeItem(posKey);
    } catch (err) {
      logWebDiagIfUnexpected("video-player:clear-pos", err);
    }
    setResumeNotice(null);
  }, [cacheAfterPlayback, src]);

  const handleVideoSeeked = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    lastTimeUpdateRef.current = Date.now();
    setCurrentTime(v.currentTime);
  }, []);

  const handleVideoTimeUpdate = useCallback(() => {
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
        } catch (err) {
          logWebDiagIfUnexpected("video-player:save-pos", err);
        }
      }
    }
  }, [abLoop.a, abLoop.b, src]);

  const handleVideoProgress = useCallback(() => {
    const v = videoRef.current;
    if (!v || !v.duration) return;
    if (
      v.buffered.length > 0 &&
      v.buffered.start(0) <= 0.5 &&
      v.buffered.end(v.buffered.length - 1) >= v.duration - 0.5 &&
      v.buffered.length === 1
    ) {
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
  }, [cacheAfterPlayback]);

  const handleLoadedMetadata = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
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
        v.play().catch((err) => {
          logWebDiagIfUnexpected("video-player:portal-resume-play", err);
        });
      }
    } else {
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
      } catch (err) {
        logWebDiagIfUnexpected("video-player:read-pos", err);
      }
    }
  }, [playbackRate, src]);

  const handleToggleSubtitles = useCallback(() => {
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
  }, [setSubtitlesVisible, triggerControlsActivity]);

  const handleToggleScreenLock = useCallback(() => {
    setIsScreenLocked((v) => {
      const next = !v;
      triggerFlashAction(next ? vp.lockTouch : vp.unlockTouch, next ? "lock" : "unlock");
      return next;
    });
    triggerControlsActivity();
  }, [triggerControlsActivity, triggerFlashAction, vp.lockTouch, vp.unlockTouch]);

  const handleRestartFromBeginning = useCallback(() => {
    if (videoRef.current) {
      videoRef.current.currentTime = 0;
      setCurrentTime(0);
    }
    setResumeNotice(null);
  }, []);

  const handleJumpToCue = useCallback(
    (startSec: number) => {
      if (videoRef.current) {
        videoRef.current.currentTime = startSec;
        setCurrentTime(startSec);
        if (videoRef.current.paused) {
          videoRef.current.play().catch((err) => {
            logWebDiagIfUnexpected("video-player:cue-jump-play", err);
          });
        }
      }
      triggerControlsActivity();
    },
    [triggerControlsActivity],
  );

  const handleCanPlayOrPlaying = useCallback(() => {
    setIsLoading(false);
    setIsRecovering(false);
  }, []);

  return {
    vp,
    setVideoElementRef,
    setContainerRef,
    setPreviewCanvasRef,
    isClientMounted,
    isPlaying,
    setIsPlaying,
    currentTime,
    duration,
    volume,
    isMuted,
    playbackRate,
    isPseudoFullscreen,
    effectiveFullscreen,
    isLandscapeRotated,
    landscapeRotatedStyle,
    showControls,
    setShowControls,
    isLoading,
    setIsLoading,
    hasError,
    bufferedProgress,
    copied,
    showRateMenu,
    setShowRateMenu,
    quality,
    showQualityMenu,
    setShowQualityMenu,
    showMobileMoreMenu,
    setShowMobileMoreMenu,
    vttBlobUrl,
    hasSubtitles,
    subtitlesVisible,
    shouldPreload,
    aspectRatio,
    fitMode,
    hoverInfo,
    resumeNotice,
    setResumeNotice,
    flashAction,
    isRecovering,
    retryCount,
    isCapturing,
    abLoop,
    audioBoost,
    showTranscript,
    setShowTranscript,
    transcriptSearch,
    setTranscriptSearch,
    isScreenLocked,
    filterMode,
    filteredCues,
    direct,
    isCached,
    videoFilterStyle,
    localPath,
    displayTitle,
    finalDownloadUrl,
    downloadFilename,
    effectivePoster,
    videoSrc,
    inspector,
    isPlayingInInspector,
    touchGestures,
    markPreloadActive,
    triggerControlsActivity,
    cycleFitMode,
    cycleFilterMode,
    handleVideoError,
    togglePlay,
    handleSeek,
    handleVolumeChange,
    toggleMute,
    captureFrame,
    stepFrame,
    toggleAbPoint,
    toggleAudioBoost,
    handleProgressMouseMove,
    handleProgressMouseLeave,
    changeRate,
    handleQualityChange,
    toggleLandscapeRotation,
    enterNativeFullscreen,
    toggleFullscreen,
    handleEnterFullscreenAndPlay,
    togglePiP,
    handleCopyLink,
    handleExternalOpen,
    handleRevealFolder,
    handleShare,
    handleVideoEnded,
    handleVideoSeeked,
    handleVideoTimeUpdate,
    handleVideoProgress,
    handleLoadedMetadata,
    handleCanPlayOrPlaying,
    handleToggleSubtitles,
    handleToggleScreenLock,
    handleRestartFromBeginning,
    handleJumpToCue,
  };
}
