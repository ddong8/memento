"use client";

import type { VendorVideo } from "@/lib/vendor-dom";
import React from "react";
import { Icon } from "@/components/aurora/Icon";
import { formatTime } from "../media-utils";
import type {
  AbLoopRange,
  HoverInfoState,
  VideoFilterMode,
  VideoFitMode,
  VideoPlayerStrings,
  VideoQuality,
} from "./types";

export interface VideoControlsBarProps {
  vp: VideoPlayerStrings;
  src: string;
  setPreviewCanvasRef: (el: HTMLCanvasElement | null) => void;
  hoverInfo: HoverInfoState | null;
  duration: number;
  currentTime: number;
  bufferedProgress: number;
  abLoop: AbLoopRange;
  isPlaying: boolean;
  isMuted: boolean;
  volume: number;
  audioBoost: boolean;
  quality: VideoQuality;
  showQualityMenu: boolean;
  playbackRate: number;
  showRateMenu: boolean;
  effectiveFullscreen: boolean;
  hasSubtitles: boolean;
  subtitlesVisible: boolean;
  filterMode: VideoFilterMode;
  fitMode: VideoFitMode;
  isLandscapeRotated: boolean;
  onProgressMouseMove: (e: React.MouseEvent<HTMLDivElement>) => void;
  onProgressMouseLeave: () => void;
  onSeek: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onTogglePlay: () => void;
  onStepFrame: (deltaSec: number) => void;
  onToggleMute: () => void;
  onVolumeChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onToggleAudioBoost: () => void;
  onToggleQualityMenu: () => void;
  onQualityChange: (q: VideoQuality) => void;
  onToggleRateMenu: () => void;
  onChangeRate: (rate: number) => void;
  onToggleSubtitles: () => void;
  onTogglePiP: () => void;
  onToggleAbPoint: () => void;
  onCycleFilterMode: () => void;
  onCycleFitMode: () => void;
  onEnterNativeFullscreen: () => void;
  onToggleLandscapeRotation: () => void;
  onToggleFullscreen: () => void;
}

export function VideoControlsBar({
  vp,
  src,
  setPreviewCanvasRef,
  hoverInfo,
  duration,
  currentTime,
  bufferedProgress,
  abLoop,
  isPlaying,
  isMuted,
  volume,
  audioBoost,
  quality,
  showQualityMenu,
  playbackRate,
  showRateMenu,
  effectiveFullscreen,
  hasSubtitles,
  subtitlesVisible,
  filterMode,
  fitMode,
  isLandscapeRotated,
  onProgressMouseMove,
  onProgressMouseLeave,
  onSeek,
  onTogglePlay,
  onStepFrame,
  onToggleMute,
  onVolumeChange,
  onToggleAudioBoost,
  onToggleQualityMenu,
  onQualityChange,
  onToggleRateMenu,
  onChangeRate,
  onToggleSubtitles,
  onTogglePiP,
  onToggleAbPoint,
  onCycleFilterMode,
  onCycleFitMode,
  onEnterNativeFullscreen,
  onToggleLandscapeRotation,
  onToggleFullscreen,
}: VideoControlsBarProps) {
  const supportsWebkitEnterFullscreen =
    typeof HTMLVideoElement !== "undefined" &&
    typeof (HTMLVideoElement.prototype as VendorVideo).webkitEnterFullscreen === "function";

  return (
    <>
      {/* Progress Bar Slider with 32px (h-8) Touch Target & Hover Time */}
      <div
        className="relative flex items-center group/progress mb-1 cursor-pointer h-8"
        onMouseMove={onProgressMouseMove}
        onMouseLeave={onProgressMouseLeave}
      >
        {hoverInfo && duration > 0 && (
          <div
            className="absolute bottom-full mb-1 z-30 pointer-events-none -translate-x-1/2 flex flex-col items-center transition-[left,opacity] duration-75"
            style={{ left: hoverInfo.x }}
          >
            <div className="p-1 rounded-lg bg-black/95 border border-white/25 shadow-2xl backdrop-blur-md flex flex-col items-center">
              <canvas
                ref={setPreviewCanvasRef}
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
              className="absolute top-0 bottom-0 bg-[color-mix(in_srgb,var(--aurora-warn)_65%,white)] opacity-55 rounded-xs transition-[width,left]"
              style={{
                left: `${(abLoop.a / duration) * 100}%`,
                width: `${(Math.max(0, (abLoop.b ?? currentTime) - abLoop.a) / duration) * 100}%`,
              }}
            />
          )}
        </div>
        {duration > 0 && abLoop.a !== null && (
          <div
            className="absolute top-1/2 -translate-y-1/2 w-1.5 h-3.5 bg-[color-mix(in_srgb,var(--aurora-warn)_65%,white)] rounded-xs pointer-events-none z-15 shadow-sm"
            style={{ left: `${(abLoop.a / duration) * 100}%` }}
          />
        )}
        {duration > 0 && abLoop.b !== null && (
          <div
            className="absolute top-1/2 -translate-y-1/2 w-1.5 h-3.5 bg-[color-mix(in_srgb,var(--aurora-warn)_65%,white)] rounded-xs pointer-events-none z-15 shadow-sm"
            style={{ left: `${(abLoop.b / duration) * 100}%` }}
          />
        )}
        <input
          type="range"
          min={0}
          max={duration || 100}
          step={0.1}
          value={currentTime}
          onChange={onSeek}
          aria-label={vp.playbackProgress}
          className="relative z-10 w-full h-8 appearance-none bg-transparent accent-white cursor-pointer"
        />
      </div>

      {/* Buttons Row */}
      <div className="flex items-center justify-between gap-2 text-white/90">
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onTogglePlay}
            className="memento-touch-target flex h-9 w-9 sm:h-8 sm:w-8 items-center justify-center rounded-lg text-white hover:text-white hover:bg-white/15 transition-colors shrink-0"
            aria-label={isPlaying ? vp.pause : vp.play}
          >
            {isPlaying ? <Icon name="pause" size={16} /> : <Icon name="play" size={16} />}
          </button>

          <div className="hidden sm:flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => onStepFrame(-0.04)}
              className="px-1.5 py-0.5 rounded text-[11px] font-mono text-white/60 hover:text-white hover:bg-white/10 transition-colors"
              aria-label={vp.prevFrame}
            >
              {vp.prevFrameShort}
            </button>
            <button
              type="button"
              onClick={() => onStepFrame(0.04)}
              className="px-1.5 py-0.5 rounded text-[11px] font-mono text-white/60 hover:text-white hover:bg-white/10 transition-colors"
              aria-label={vp.nextFrame}
            >
              {vp.nextFrameShort}
            </button>
          </div>

          <div className="hidden sm:flex items-center gap-1.5 group/vol shrink-0">
            <button
              type="button"
              onClick={onToggleMute}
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
              onChange={onVolumeChange}
              aria-label={vp.volume}
              className="w-14 h-1 rounded-lg appearance-none bg-white/30 accent-white cursor-pointer"
            />
            <button
              type="button"
              onClick={onToggleAudioBoost}
              aria-label={audioBoost ? vp.boostDisableAria : vp.boostEnableAria}
              className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold tracking-tight whitespace-nowrap shrink-0 transition-colors ${
                audioBoost
                  ? "bg-[color-mix(in_srgb,var(--aurora-warn)_65%,white)] text-black shadow-xs ring-1 ring-[color-mix(in_srgb,var(--aurora-warn)_45%,white)]"
                  : "text-white/60 hover:text-white/90 hover:bg-white/10"
              }`}
            >
              {audioBoost ? "200%" : "BOOST"}
            </button>
          </div>

          <div className="text-[11px] font-mono text-white/75 tracking-tight whitespace-nowrap shrink-0 select-none">
            <span>{formatTime(currentTime)}</span>
            <span className="mx-1 text-white/40">/</span>
            <span>{formatTime(duration)}</span>
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-2 text-xs shrink-0">
          {src.toLowerCase().endsWith(".mp4") && (
            <div className="relative hidden sm:block">
              <button
                type="button"
                onClick={onToggleQualityMenu}
                className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-white/90 text-[11px] font-medium transition-colors flex items-center gap-1"
                aria-label={vp.switchQualityAria}
              >
                <span>{quality === "1080p" ? vp.qualityOriginal : vp.qualitySmooth}</span>
                <span className="text-[10px] opacity-70 font-mono uppercase">{quality}</span>
              </button>
              {showQualityMenu && (
                <div className="memento-pop-in absolute bottom-full mb-1.5 right-0 py-1 rounded-xl bg-[rgba(15,18,28,0.94)] border border-white/15 backdrop-blur-md shadow-2xl flex flex-col min-w-32 z-30">
                  <button
                    type="button"
                    onClick={() => onQualityChange("1080p")}
                    className={`px-3 py-1.5 text-left text-xs hover:bg-white/15 hover:text-white transition-colors flex items-center justify-between gap-2 ${
                      quality === "1080p" ? "bg-white/15 text-white font-semibold" : "text-white/75"
                    }`}
                  >
                    <span>1080P {vp.qualityOriginal}</span>
                    <span className="text-[10px] opacity-60">{vp.quality1080Desc}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onQualityChange("720p")}
                    className={`px-3 py-1.5 text-left text-xs hover:bg-white/15 hover:text-white transition-colors flex items-center justify-between gap-2 ${
                      quality === "720p" ? "bg-white/15 text-white font-semibold" : "text-white/75"
                    }`}
                  >
                    <span>720P {vp.qualitySmooth}</span>
                    <span className="text-[10px] text-[color-mix(in_srgb,var(--aurora-success)_65%,white)] font-mono">
                      {vp.quality720Desc}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}

          <div className={`relative ${effectiveFullscreen ? "block" : "hidden sm:block"}`}>
            <button
              type="button"
              onClick={onToggleRateMenu}
              aria-label={vp.playbackSpeed}
              className="memento-touch-target min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white/90 text-[11px] font-mono transition-colors"
            >
              {playbackRate}x
            </button>
            {showRateMenu && (
              <div className="memento-pop-in absolute bottom-full mb-1.5 right-0 py-1 rounded-xl bg-[rgba(15,18,28,0.94)] border border-white/15 backdrop-blur-md shadow-2xl flex flex-col min-w-18 z-30">
                {[0.5, 0.75, 1.0, 1.25, 1.5, 2.0].map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => onChangeRate(r)}
                    className={`px-3 py-1.5 text-left text-xs hover:bg-white/15 hover:text-white transition-colors ${
                      playbackRate === r ? "bg-white/15 text-white font-semibold" : "text-white/75"
                    }`}
                  >
                    {r}x
                  </button>
                ))}
              </div>
            )}
          </div>

          {hasSubtitles && (
            <button
              type="button"
              onClick={onToggleSubtitles}
              aria-label={subtitlesVisible ? vp.disableSubtitles : vp.enableSubtitles}
              className={`hidden sm:inline-block px-2 py-0.5 rounded text-[11px] font-bold font-mono border transition-colors ${
                subtitlesVisible
                  ? "bg-[color-mix(in_srgb,var(--aurora-accent)_24%,black)] text-[color-mix(in_srgb,var(--aurora-accent)_55%,white)] border-[color-mix(in_srgb,var(--aurora-accent)_55%,transparent)] font-semibold hover:bg-[color-mix(in_srgb,var(--aurora-accent)_32%,black)] shadow-xs"
                  : "border-transparent bg-white/10 hover:bg-white/20 text-white/75"
              }`}
            >
              CC
            </button>
          )}

          <button
            type="button"
            onClick={onTogglePiP}
            aria-label={vp.pipMode}
            className="hidden sm:block p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors"
          >
            <span className="text-[11px] font-mono border border-white/30 px-1 py-0.5 rounded">PiP</span>
          </button>

          <button
            type="button"
            onClick={onToggleAbPoint}
            aria-label={vp.abLoopAria}
            className={`hidden md:flex p-1.5 rounded-lg border transition-colors items-center gap-1 ${
              abLoop.a !== null
                ? "text-[color-mix(in_srgb,var(--aurora-warn)_55%,white)] bg-[color-mix(in_srgb,var(--aurora-warn)_22%,black)] border-[color-mix(in_srgb,var(--aurora-warn)_48%,transparent)] font-semibold"
                : "border-transparent text-white/80 hover:text-white hover:bg-white/10"
            }`}
          >
            <Icon name="repeat" size={14} />
            {abLoop.a !== null && (
              <span className="text-[10px] font-mono">{abLoop.b !== null ? "A-B" : "A-"}</span>
            )}
          </button>

          <button
            type="button"
            onClick={onCycleFilterMode}
            aria-label={vp.switchFilterAria}
            className={`hidden md:flex p-1.5 rounded-lg border transition-colors items-center gap-1 ${
              filterMode !== "normal"
                ? "text-[color-mix(in_srgb,var(--aurora-warn)_55%,white)] bg-[color-mix(in_srgb,var(--aurora-warn)_22%,black)] border-[color-mix(in_srgb,var(--aurora-warn)_48%,transparent)] font-semibold shadow-xs"
                : "border-transparent text-white/80 hover:text-white hover:bg-white/10"
            }`}
          >
            <Icon name="sliders" size={16} />
            {filterMode !== "normal" && (
              <span className="text-[10px] font-mono uppercase">
                {filterMode === "vivid" ? "Code" : "Eye"}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onCycleFitMode}
            aria-label={vp.switchFitAria}
            className={`hidden md:block p-1.5 rounded-lg transition-colors ${
              fitMode !== "contain" ? "bg-white/20 border border-white/25 text-white" : "text-white/80 hover:text-white hover:bg-white/10"
            }`}
          >
            <Icon name="layers" size={16} />
          </button>

          {supportsWebkitEnterFullscreen && (
            <button
              type="button"
              onClick={onEnterNativeFullscreen}
              aria-label={vp.nativeFullscreen}
              className="hidden sm:flex p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors items-center gap-1"
            >
              <Icon name="smartphone" size={16} />
              <span className="text-[10px] hidden sm:inline">{vp.nativeShort}</span>
            </button>
          )}

          {effectiveFullscreen && (
            <button
              type="button"
              onClick={onToggleLandscapeRotation}
              aria-label={isLandscapeRotated ? vp.switchPortrait : vp.switchLandscape}
              className={`memento-touch-target flex min-h-[36px] min-w-[36px] sm:min-h-[32px] sm:min-w-[32px] items-center justify-center gap-1 px-2 rounded-lg border transition-colors shrink-0 ${
                isLandscapeRotated
                  ? "bg-[color-mix(in_srgb,var(--aurora-accent)_24%,black)] text-[color-mix(in_srgb,var(--aurora-accent)_55%,white)] border-[color-mix(in_srgb,var(--aurora-accent)_55%,transparent)] hover:bg-[color-mix(in_srgb,var(--aurora-accent)_32%,black)] font-semibold"
                  : "border-transparent text-white/85 hover:text-white hover:bg-white/10"
              }`}
            >
              <Icon
                name="rotate"
                size={16}
                className={`transition-transform duration-300 ${isLandscapeRotated ? "rotate-90" : ""}`}
              />
              <span className="text-[10px] hidden sm:inline">
                {isLandscapeRotated ? vp.portraitShort : vp.landscapeShort}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={effectiveFullscreen ? vp.exitFullscreen : vp.fullscreenPlay}
            className="memento-touch-target flex min-h-[36px] min-w-[36px] sm:min-h-[32px] items-center justify-center gap-1 px-2 py-1 rounded-lg bg-white/15 hover:bg-white/25 active:bg-white/35 text-white transition-colors shrink-0"
          >
            {effectiveFullscreen ? <Icon name="minimize" size={16} /> : <Icon name="maximize" size={16} />}
            <span className="text-[11px] font-medium hidden xs:inline">
              {effectiveFullscreen ? vp.exitFullscreen : vp.fullscreen}
            </span>
          </button>
        </div>
      </div>
    </>
  );
}
