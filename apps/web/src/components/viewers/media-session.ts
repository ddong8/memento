"use client";

import React, { useEffect } from "react";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const ARTWORK_512_PATH = "/memento-artwork-512.png?v=3";
const ARTWORK_192_PATH = "/memento-artwork-192.png?v=3";

function resolveAbsoluteMediaUrl(path: string): string {
  if (!path) return "";
  if (
    path.startsWith("http://") ||
    path.startsWith("https://") ||
    path.startsWith("blob:") ||
    path.startsWith("data:")
  ) {
    return path;
  }
  return new URL(path.startsWith("/") ? path : `/${path}`, window.location.origin).href;
}

/**
 * Set MediaSession metadata (Lock Screen / Now Playing artwork & title) for any HTML audio/video element,
 * including inline `<audio>` previews outside `AudioPlayer`.
 */
export function applyMediaSessionMetadata(
  opts: {
    title?: string;
    poster?: string | null;
    playbackState?: MediaSessionPlaybackState;
  } = {},
): void {
  if (typeof window === "undefined" || !("mediaSession" in navigator)) return;
  try {
    const art512 = opts.poster ? resolveAbsoluteMediaUrl(opts.poster) : resolveAbsoluteMediaUrl(ARTWORK_512_PATH);
    const art192 = opts.poster ? resolveAbsoluteMediaUrl(opts.poster) : resolveAbsoluteMediaUrl(ARTWORK_192_PATH);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: opts.title || "Memento 媒体",
      artist: "Memento",
      album: "AI 编程记忆",
      artwork: [
        { src: art512, sizes: "512x512", type: "image/png" },
        { src: art192, sizes: "192x192", type: "image/png" },
      ],
    });
    if (opts.playbackState) {
      navigator.mediaSession.playbackState = opts.playbackState;
    }
  } catch (err) {
    logWebDiagIfUnexpected("media-session:applyMediaSessionMetadata", err);
  }
}

export function useMediaSessionIntegration({
  mediaRef,
  title,
  poster,
  isPlaying,
  duration,
  currentTime,
  playbackRate = 1,
}: {
  mediaRef: React.RefObject<HTMLMediaElement | null>;
  title?: string;
  poster?: string | null;
  isPlaying: boolean;
  duration: number;
  currentTime: number;
  playbackRate?: number;
}) {
  // 1. Sync title, artist and refined lock-screen cover artwork
  useEffect(() => {
    applyMediaSessionMetadata({ title, poster });
  }, [title, poster]);

  // 2. Sync playback state (playing vs paused)
  useEffect(() => {
    if (typeof window === "undefined" || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
    } catch (err) {
      logWebDiagIfUnexpected("media-session:useMediaSessionIntegration", err);
    }
  }, [isPlaying]);

  // 3. Sync position state for native timeline slider on lock screen
  useEffect(() => {
    if (typeof window === "undefined" || !("mediaSession" in navigator)) return;
    if (!duration || isNaN(duration) || duration <= 0) return;

    try {
      if (typeof navigator.mediaSession.setPositionState === "function") {
        navigator.mediaSession.setPositionState({
          duration: Math.max(duration, 0),
          playbackRate: playbackRate > 0 ? playbackRate : 1,
          position: Math.min(Math.max(currentTime, 0), duration),
        });
      }
    } catch (err) {
      logWebDiagIfUnexpected("media-session:useMediaSessionIntegration:L98", err);
    }
  }, [currentTime, duration, playbackRate]);

  // 4. Hook native hardware and lock screen controls
  useEffect(() => {
    if (typeof window === "undefined" || !("mediaSession" in navigator)) return;

    const m = mediaRef.current;
    if (!m) return;

    const safeSetHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (err) {
        logWebDiagIfUnexpected("media-session:safeSetHandler", err);
      }
    };

    safeSetHandler("play", () => {
      m.play().catch((err) => { logWebDiagIfUnexpected("media-session:useMediaSessionIntegration:L119", err); });
    });
    safeSetHandler("pause", () => {
      m.pause();
    });
    safeSetHandler("seekto", (details) => {
      if (details.seekTime !== undefined && !isNaN(details.seekTime)) {
        m.currentTime = details.seekTime;
      }
    });
    safeSetHandler("seekbackward", (details) => {
      const offset = details.seekOffset || 10;
      m.currentTime = Math.max(0, m.currentTime - offset);
    });
    safeSetHandler("seekforward", (details) => {
      const offset = details.seekOffset || 10;
      m.currentTime = Math.min(m.duration || Infinity, m.currentTime + offset);
    });

    return () => {
      safeSetHandler("play", null);
      safeSetHandler("pause", null);
      safeSetHandler("seekto", null);
      safeSetHandler("seekbackward", null);
      safeSetHandler("seekforward", null);
    };
  }, [mediaRef]);
}
