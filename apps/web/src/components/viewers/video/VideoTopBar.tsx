"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import { VideoMobileMoreMenu } from "../VideoMobileMoreMenu";
import type {
  AbLoopRange,
  DirectStreamState,
  VideoFilterMode,
  VideoFitMode,
  VideoPlayerStrings,
  VideoQuality,
} from "./types";

export interface VideoTopBarProps {
  vp: VideoPlayerStrings;
  src: string;
  displayTitle: string;
  downloadFilename: string;
  finalDownloadUrl: string;
  localPath: string | null;
  effectiveFullscreen: boolean;
  copied: boolean;
  hasInspector: boolean;
  isPlayingInInspector: boolean;
  hasSubtitles: boolean;
  showTranscript: boolean;
  direct: DirectStreamState;
  isCached: boolean;
  showMobileMoreMenu: boolean;
  quality: VideoQuality;
  filterMode: VideoFilterMode;
  fitMode: VideoFitMode;
  abLoop: AbLoopRange;
  audioBoost: boolean;
  onToggleFullscreen: () => void;
  onRevealFolder: () => void;
  onCaptureFrame: () => void;
  onCopyLink: () => void;
  onShare: () => void;
  onOpenInspector: () => void;
  onExternalOpen: () => void;
  onToggleTranscript: () => void;
  onToggleMobileMoreMenu: () => void;
  onCloseMobileMoreMenu: () => void;
  onToggleQuality: () => void;
  onCycleFilter: () => void;
  onCycleFit: () => void;
  onToggleAbLoop: () => void;
  onToggleAudioBoost: () => void;
}

export function VideoTopBar({
  vp,
  src,
  displayTitle,
  downloadFilename,
  finalDownloadUrl,
  localPath,
  effectiveFullscreen,
  copied,
  hasInspector,
  isPlayingInInspector,
  hasSubtitles,
  showTranscript,
  direct,
  isCached,
  showMobileMoreMenu,
  quality,
  filterMode,
  fitMode,
  abLoop,
  audioBoost,
  onToggleFullscreen,
  onRevealFolder,
  onCaptureFrame,
  onCopyLink,
  onShare,
  onOpenInspector,
  onExternalOpen,
  onToggleTranscript,
  onToggleMobileMoreMenu,
  onCloseMobileMoreMenu,
  onToggleQuality,
  onCycleFilter,
  onCycleFit,
  onToggleAbLoop,
  onToggleAudioBoost,
}: VideoTopBarProps) {
  return (
    <>
      <div className="flex items-center gap-2 min-w-0 flex-1 pr-1">
        {effectiveFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={vp.exitFullscreen}
            className="memento-touch-target flex items-center gap-1 min-h-[32px] px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 active:bg-white/30 text-white text-xs backdrop-blur-md transition-colors shrink-0"
          >
            <Icon name="minimize" size={14} />
            <span className="text-[11px] font-medium hidden xs:inline">{vp.back}</span>
          </button>
        )}
        <span className="flex items-center justify-center w-6 h-6 rounded-lg bg-white/15 text-white/90 text-xs shrink-0">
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
            onClick={onToggleFullscreen}
            aria-label={vp.expandFullscreenAria}
            className="memento-touch-target flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/20 hover:bg-white/30 active:bg-white/40 text-white text-xs backdrop-blur-md transition-colors shadow-sm font-medium shrink-0"
          >
            <Icon name="maximize" size={14} className="text-white" />
            <span className="text-[11px] whitespace-nowrap">{vp.expandFullscreen}</span>
          </button>
        )}

        <div className="hidden sm:flex items-center gap-1.5 shrink-0">
          {localPath && (
            <button
              type="button"
              onClick={onRevealFolder}
              aria-label={vp.revealInFolder}
              className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
            >
              <Icon name="folder" size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={onCaptureFrame}
            aria-label={vp.captureFrame}
            className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs flex items-center gap-1"
          >
            <Icon name="camera" size={14} />
            <span className="hidden md:inline text-[11px]">{vp.captureFrameShort}</span>
          </button>
          <button
            type="button"
            onClick={onCopyLink}
            aria-label={copied ? vp.copied : localPath ? vp.copyLocalPath : vp.copyVideoLink}
            className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
          >
            {copied ? (
              <Icon name="check" size={14} className="text-[color-mix(in_srgb,var(--aurora-success)_65%,white)]" />
            ) : (
              <Icon name="copy" size={14} />
            )}
          </button>
          <button
            type="button"
            onClick={onShare}
            aria-label={vp.shareVideo}
            className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs flex items-center gap-1"
          >
            <Icon name="share" size={14} />
            <span className="hidden md:inline text-[11px]">{vp.shareShort}</span>
          </button>
          {hasInspector && (
            <button
              type="button"
              onClick={onOpenInspector}
              aria-label={isPlayingInInspector ? vp.inspectorActiveAria : vp.inspectorOpenAria}
              className={`flex items-center gap-1 px-2 py-1 rounded-lg text-xs border transition-colors ${
                isPlayingInInspector
                  ? "bg-[color-mix(in_srgb,var(--aurora-accent)_24%,black)] text-[color-mix(in_srgb,var(--aurora-accent)_55%,white)] border-[color-mix(in_srgb,var(--aurora-accent)_55%,transparent)] hover:bg-[color-mix(in_srgb,var(--aurora-accent)_32%,black)] shadow-xs font-semibold"
                  : "border-transparent text-white/80 hover:text-white hover:bg-white/10"
              }`}
            >
              <Icon
                name="sidebar"
                size={14}
                className={
                  isPlayingInInspector
                    ? "text-[color-mix(in_srgb,var(--aurora-accent)_55%,white)]"
                    : "text-[color-mix(in_srgb,var(--aurora-accent)_60%,white)]"
                }
              />
              <span className="text-[11px]">{vp.inspectorShort}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onExternalOpen}
            aria-label={localPath ? vp.openLocalPlayer : vp.openExternal}
            className="p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors text-xs"
          >
            <Icon name="external_link" size={14} />
          </button>
          {hasSubtitles && (
            <button
              type="button"
              onClick={onToggleTranscript}
              aria-label={showTranscript ? vp.collapseTranscript : vp.expandTranscript}
              className={`p-1.5 rounded-lg border transition-colors text-xs flex items-center gap-1 ${
                showTranscript
                  ? "bg-[color-mix(in_srgb,var(--aurora-accent)_24%,black)] text-[color-mix(in_srgb,var(--aurora-accent)_55%,white)] border-[color-mix(in_srgb,var(--aurora-accent)_55%,transparent)] hover:bg-[color-mix(in_srgb,var(--aurora-accent)_32%,black)] shadow-xs font-semibold"
                  : "border-transparent text-white/70 hover:text-white hover:bg-white/10"
              }`}
            >
              <Icon name="file_text" size={14} />
              <span className="hidden md:inline text-[11px]">{vp.transcriptShort}</span>
            </button>
          )}
          {direct === "on" && (
            <div className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-[color-mix(in_srgb,var(--aurora-success)_20%,black)] text-[color-mix(in_srgb,var(--aurora-success)_55%,white)] border border-[color-mix(in_srgb,var(--aurora-success)_48%,transparent)] select-none">
              <span className="w-1.5 h-1.5 rounded-full bg-[color-mix(in_srgb,var(--aurora-success)_65%,white)]" />
              <span>{vp.directConnect}</span>
            </div>
          )}
          {isCached && (
            <div className="flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono bg-[color-mix(in_srgb,var(--aurora-info)_20%,black)] text-[color-mix(in_srgb,var(--aurora-info)_55%,white)] border border-[color-mix(in_srgb,var(--aurora-info)_48%,transparent)] select-none">
              <span className="w-1.5 h-1.5 rounded-full bg-[color-mix(in_srgb,var(--aurora-info)_65%,white)]" />
              <span>{vp.cached}</span>
            </div>
          )}
        </div>

        {effectiveFullscreen && (
          <VideoMobileMoreMenu
            open={showMobileMoreMenu}
            onToggleOpen={onToggleMobileMoreMenu}
            onClose={onCloseMobileMoreMenu}
            showQualityToggle={src.toLowerCase().endsWith(".mp4")}
            quality={quality}
            filterMode={filterMode}
            fitMode={fitMode}
            abLoop={abLoop}
            audioBoost={audioBoost}
            hasSubtitles={hasSubtitles}
            showTranscript={showTranscript}
            onCaptureFrame={onCaptureFrame}
            onShare={onShare}
            onToggleQuality={onToggleQuality}
            onCycleFilter={onCycleFilter}
            onCycleFit={onCycleFit}
            onToggleAbLoop={onToggleAbLoop}
            onToggleAudioBoost={onToggleAudioBoost}
            onToggleTranscript={onToggleTranscript}
          />
        )}

        <a
          href={finalDownloadUrl}
          download={downloadFilename}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={vp.downloadOriginal}
          className="memento-touch-target flex items-center gap-1 min-h-[32px] px-2.5 py-1 rounded-lg bg-white hover:bg-white/90 text-black text-[11px] font-semibold transition-colors shadow-sm shrink-0"
        >
          <Icon name="download" size={14} />
          <span className="hidden xs:inline">{vp.downloadOriginal}</span>
        </a>
      </div>
    </>
  );
}
