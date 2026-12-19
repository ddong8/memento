"use client";

import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { IconName } from "@/components/aurora/Icon";
import { triggerHapticFeedback } from "@/lib/native-notify";
import type { GestureOverlayState, SeekFeedbackState, VideoPlayerStrings } from "./types";

interface UseVideoTouchGesturesParams {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  isScreenLocked: boolean;
  isPlaying: boolean;
  brightness: number;
  volume: number;
  isMuted: boolean;
  playbackRate: number;
  vp: VideoPlayerStrings;
  setBrightness: React.Dispatch<React.SetStateAction<number>>;
  setVolume: React.Dispatch<React.SetStateAction<number>>;
  setIsMuted: React.Dispatch<React.SetStateAction<boolean>>;
  setCurrentTime: React.Dispatch<React.SetStateAction<number>>;
  triggerFlashAction: (label: string, icon: IconName) => void;
  toggleFullscreen: () => void | Promise<void>;
  markPreloadActive: () => void;
}

export function useVideoTouchGestures({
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
}: UseVideoTouchGesturesParams) {
  const [gestureOverlay, setGestureOverlay] = useState<GestureOverlayState | null>(null);
  const [isLongPressing2x, setIsLongPressing2x] = useState<boolean>(false);
  const [longPressSpeed, setLongPressSpeed] = useState<number | null>(null);
  const [seekFeedback, setSeekFeedback] = useState<SeekFeedbackState | null>(null);

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seekFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gestureHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapRef = useRef<{ time: number; x: number }>({ time: 0, x: 0 });
  const originalRateBeforeLongPressRef = useRef<number>(playbackRate);
  const touchStartRef = useRef<{
    x: number;
    y: number;
    time: number;
    brightness: number;
    volume: number;
    mode: "none" | "vertical" | "horizontal";
  }>({ x: 0, y: 0, time: 0, brightness: 1.0, volume: 1.0, mode: "none" });

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      if (seekFeedbackTimerRef.current) clearTimeout(seekFeedbackTimerRef.current);
      if (gestureHideTimerRef.current) clearTimeout(gestureHideTimerRef.current);
    };
  }, []);

  const isRecentDoubleTap = useCallback((eventTimeStamp: number) => {
    return eventTimeStamp - lastTapRef.current.time < 280;
  }, []);

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      markPreloadActive();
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
        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
        lastTapRef.current = { time: 0, x: 0 };

        const v = videoRef.current;
        if (!v) return;

        if (touchX < rect.width * 0.38) {
          v.currentTime = Math.max(0, v.currentTime - 5);
          setCurrentTime(v.currentTime);
          setSeekFeedback({ text: vp.seekBack5, direction: "left" });
          triggerFlashAction(vp.seekBack5, "rewind");
        } else if (touchX > rect.width * 0.62) {
          v.currentTime = Math.min(v.duration || Infinity, v.currentTime + 5);
          setCurrentTime(v.currentTime);
          setSeekFeedback({ text: vp.seekForward5, direction: "right" });
          triggerFlashAction(vp.seekForward5, "fast_forward");
        } else {
          void toggleFullscreen();
        }

        if (seekFeedbackTimerRef.current) clearTimeout(seekFeedbackTimerRef.current);
        seekFeedbackTimerRef.current = setTimeout(() => setSeekFeedback(null), 850);
        return;
      }

      lastTapRef.current = { time: now, x: touchX };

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
    },
    [
      brightness,
      isPlaying,
      isScreenLocked,
      markPreloadActive,
      setCurrentTime,
      toggleFullscreen,
      triggerFlashAction,
      videoRef,
      volume,
      vp.screenLocked,
      vp.seekBack5,
      vp.seekForward5,
    ],
  );

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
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
          const nextB = Math.max(0.3, Math.min(1.5, touchStartRef.current.brightness + delta));
          setBrightness(nextB);
          const percent = Math.round(((nextB - 0.3) / 1.2) * 100);
          setGestureOverlay({ type: "brightness", value: percent });
        } else if (touchStartRef.current.x > rect.width * 0.55 && v) {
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
    },
    [isMuted, isScreenLocked, setBrightness, setIsMuted, setVolume, videoRef],
  );

  const handleTouchEnd = useCallback(() => {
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
  }, [isLongPressing2x, videoRef]);

  return {
    gestureOverlay,
    isLongPressing2x,
    longPressSpeed,
    seekFeedback,
    isRecentDoubleTap,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  };
}
