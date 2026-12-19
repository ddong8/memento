"use client";

import type React from "react";
import { useEffect } from "react";
import type { IconName } from "@/components/aurora/Icon";
import { fmt } from "@/lib/i18n";
import { formatTime } from "../media-utils";
import type { AbLoopRange, VideoPlayerStrings } from "./types";

interface UseVideoKeyboardShortcutsParams {
  containerRef: React.RefObject<HTMLDivElement | null>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  toggleFullscreenRef: React.RefObject<() => void | Promise<void>>;
  toggleMuteRef: React.RefObject<() => void>;
  togglePlay: () => void;
  volume: number;
  hasSubtitles: boolean;
  effectiveFullscreen: boolean;
  vp: VideoPlayerStrings;
  setCurrentTime: React.Dispatch<React.SetStateAction<number>>;
  setVolume: React.Dispatch<React.SetStateAction<number>>;
  setIsMuted: React.Dispatch<React.SetStateAction<boolean>>;
  setSubtitlesVisible: React.Dispatch<React.SetStateAction<boolean>>;
  setAbLoop: React.Dispatch<React.SetStateAction<AbLoopRange>>;
  triggerControlsActivity: () => void;
  triggerFlashAction: (label: string, icon: IconName) => void;
  captureFrame: () => Promise<void>;
  stepFrame: (deltaSec: number) => void;
  toggleAudioBoost: () => void;
}

export function useVideoKeyboardShortcuts({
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
}: UseVideoKeyboardShortcutsParams): void {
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
          triggerFlashAction(
            fmt(vp.volumePercent, { pct: Math.round(newVol * 100) }),
            newVol === 0 ? "volume_off" : "volume",
          );
          break;
        }
        case "m":
          e.preventDefault();
          toggleMuteRef.current();
          break;
        case "f":
          e.preventDefault();
          void toggleFullscreenRef.current();
          break;
        case "escape":
          if (effectiveFullscreen) {
            e.preventDefault();
            void toggleFullscreenRef.current();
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
          void captureFrame();
          break;
        case "[":
          e.preventDefault();
          {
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
          {
            const cur = v.currentTime;
            setAbLoop((prev) => {
              if (prev.a !== null && cur > prev.a) {
                triggerFlashAction(
                  fmt(vp.abLoopEnabledFlash, { a: formatTime(prev.a), b: formatTime(cur) }),
                  "repeat",
                );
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
    captureFrame,
    containerRef,
    effectiveFullscreen,
    hasSubtitles,
    setAbLoop,
    setCurrentTime,
    setIsMuted,
    setSubtitlesVisible,
    setVolume,
    stepFrame,
    toggleAudioBoost,
    toggleFullscreenRef,
    toggleMuteRef,
    togglePlay,
    triggerControlsActivity,
    triggerFlashAction,
    videoRef,
    volume,
    vp,
  ]);
}
