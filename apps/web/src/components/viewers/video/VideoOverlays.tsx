"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import { desktop } from "@/lib/desktop";
import { fmt } from "@/lib/i18n";
import { showInAppToast, triggerHapticFeedback } from "@/lib/native-notify";
import { formatTime, type SubtitleCue } from "../media-utils";
import { VideoTranscriptPanel } from "../VideoTranscriptPanel";
import type {
  FlashActionState,
  GestureOverlayState,
  SeekFeedbackState,
  VideoPlayerStrings,
} from "./types";

export interface VideoOverlaysProps {
  vp: VideoPlayerStrings;
  displayTitle: string;
  localPath: string | null;
  finalDownloadUrl: string;
  downloadFilename: string;
  effectiveFullscreen: boolean;
  isPlaying: boolean;
  isLoading: boolean;
  hasError: boolean;
  isRecovering: boolean;
  retryCount: number;
  isCapturing: boolean;
  resumeNotice: { pos: number } | null;
  flashAction: FlashActionState | null;
  gestureOverlay: GestureOverlayState | null;
  isLongPressing2x: boolean;
  longPressSpeed: number | null;
  seekFeedback: SeekFeedbackState | null;
  isScreenLocked: boolean;
  showControls: boolean;
  showTranscript: boolean;
  hasSubtitles: boolean;
  filteredCues: SubtitleCue[];
  currentTime: number;
  transcriptSearch: string;
  onRestartFromBeginning: () => void;
  onDismissResume: () => void;
  onEnterFullscreenAndPlay: () => void;
  onExternalOpen: () => void;
  onRevealFolder: () => void;
  onToggleScreenLock: () => void;
  onTranscriptSearchChange: (val: string) => void;
  onJumpToCue: (startSec: number) => void;
  onCloseTranscript: () => void;
}

export function VideoOverlays({
  vp,
  displayTitle,
  localPath,
  finalDownloadUrl,
  downloadFilename,
  effectiveFullscreen,
  isPlaying,
  isLoading,
  hasError,
  isRecovering,
  retryCount,
  isCapturing,
  resumeNotice,
  flashAction,
  gestureOverlay,
  isLongPressing2x,
  longPressSpeed,
  seekFeedback,
  isScreenLocked,
  showControls,
  showTranscript,
  hasSubtitles,
  filteredCues,
  currentTime,
  transcriptSearch,
  onRestartFromBeginning,
  onDismissResume,
  onEnterFullscreenAndPlay,
  onExternalOpen,
  onRevealFolder,
  onToggleScreenLock,
  onTranscriptSearchChange,
  onJumpToCue,
  onCloseTranscript,
}: VideoOverlaysProps) {
  const desk = desktop();

  return (
    <>
      {/* Shutter Flash Animation for Frame Capture */}
      {isCapturing && (
        <div className="absolute inset-0 bg-white/75 pointer-events-none z-35 animate-out fade-out duration-300" />
      )}

      {/* Breakpoint Resume Notice Banner */}
      {resumeNotice && (
        <div className="absolute top-14 left-4 z-30 flex items-center gap-2 px-3 py-1.5 rounded-xl bg-black/85 border border-white/20 text-white text-xs backdrop-blur-md shadow-2xl animate-in fade-in slide-in-from-top-2 duration-300">
          <span className="text-white font-medium">
            {fmt(vp.resumeNoticeText, { time: formatTime(resumeNotice.pos) })}
          </span>
          <button
            type="button"
            onClick={() => {
              onRestartFromBeginning();
              showInAppToast(vp.restartedToast, displayTitle);
            }}
            className="px-2 py-0.5 rounded bg-white/15 hover:bg-white/25 text-white text-[11px] font-medium transition-colors"
          >
            {vp.restartFromBeginning}
          </button>
          <button
            type="button"
            onClick={onDismissResume}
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
            <span className="text-[11px] font-medium tracking-wide mt-1.5 text-white/90 text-center whitespace-nowrap">
              {flashAction.label}
            </span>
          </div>
        </div>
      )}

      {/* Mobile Swipe Brightness / Volume Overlay */}
      {gestureOverlay && (
        <div className="absolute top-1/2 -translate-y-1/2 pointer-events-none z-30 inset-x-0 flex items-center justify-center">
          <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-2xl bg-black/85 border border-white/20 text-white text-xs font-semibold backdrop-blur-md shadow-2xl">
            <Icon name={gestureOverlay.type === "brightness" ? "sun" : "volume"} size={16} />
            <span className="text-white/80">
              {gestureOverlay.type === "brightness" ? vp.brightness : vp.volume}
            </span>
            <div className="w-24 h-1.5 rounded-full bg-white/20 overflow-hidden">
              <div
                className="h-full bg-white rounded-full transition-[width] duration-75"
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
          <div className="w-9 h-9 border-3 border-white/25 border-t-white rounded-full animate-spin mb-2" />
          <div className="text-white text-xs font-medium">{fmt(vp.recoveringStream, { count: retryCount })}</div>
        </div>
      )}

      {/* Dynamic Long Press Speed Indicator Banner (0.5x Slow / 2.0x Fast) */}
      {isLongPressing2x && (
        <div className="absolute top-4 inset-x-0 flex items-center justify-center pointer-events-none z-30">
          <div className="flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-black/85 border border-[color-mix(in_srgb,var(--aurora-warn)_55%,transparent)] text-white text-xs font-semibold backdrop-blur-md shadow-2xl animate-pulse">
            <span className="text-[color-mix(in_srgb,var(--aurora-warn)_60%,white)] font-bold">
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
          <div className="w-10 h-10 border-3 border-white/25 border-t-white rounded-full animate-spin" />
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
                onEnterFullscreenAndPlay();
              }}
            >
              <div className="w-7 h-7 rounded-full bg-white flex items-center justify-center text-black shadow-sm shrink-0">
                <Icon name="play" size={14} className="ml-0.5 fill-current" />
              </div>
              <span className="text-xs font-semibold tracking-wide select-none whitespace-nowrap">
                {vp.clickExpandFullscreen}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Fallback Error Overlay */}
      {hasError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-black/90 z-10 backdrop-blur-xs">
          <Icon name="alert_circle" size={48} className="text-[color-mix(in_srgb,var(--aurora-warn)_60%,white)] mb-3" />
          <h4 className="text-white font-medium text-sm mb-1">
            {localPath ? vp.cannotDecodeLocal : vp.cannotDecodeEmbed}
          </h4>
          <p className="text-white/60 text-xs max-w-sm mb-4">
            {localPath ? fmt(vp.cannotDecodeLocalDesc, { path: localPath }) : vp.cannotDecodeEmbedDesc}
          </p>
          <div className="flex items-center gap-2.5 flex-wrap justify-center">
            {localPath && desk && typeof desk.openPath === "function" && (
              <button
                type="button"
                onClick={onExternalOpen}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-white text-black text-xs font-semibold hover:bg-white/90 transition-colors shadow-sm"
              >
                <Icon name="play" size={16} className="fill-current" />
                <span>{vp.openSystemPlayer}</span>
              </button>
            )}
            {localPath && desk && typeof desk.showItemInFolder === "function" && (
              <button
                type="button"
                onClick={onRevealFolder}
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
              onClick={onExternalOpen}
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
          triggerHapticFeedback(!isScreenLocked ? [20, 40, 20] : 15);
          onToggleScreenLock();
        }}
        aria-label={isScreenLocked ? vp.unlockTouch : vp.lockTouch}
        className={`memento-touch-target absolute left-3.5 top-1/2 -translate-y-1/2 z-35 p-2 rounded-full backdrop-blur-md border transition-[opacity,transform,background-color] ${
          isScreenLocked
            ? "bg-[color-mix(in_srgb,var(--aurora-warn)_65%,white)] border-[color-mix(in_srgb,var(--aurora-warn)_40%,white)] text-black shadow-2xl scale-110"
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
          onSearchChange={onTranscriptSearchChange}
          onJumpToCue={onJumpToCue}
          onClose={onCloseTranscript}
        />
      )}
    </>
  );
}
