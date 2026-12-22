"use client";

import { Icon } from "@/components/aurora/Icon";
import { useI18n } from "@/lib/i18n";

export interface VideoMobileMoreMenuProps {
  open: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  showQualityToggle: boolean;
  quality: "1080p" | "720p";
  filterMode: "normal" | "vivid" | "warm";
  fitMode: "contain" | "cover" | "fill";
  abLoop: { a: number | null; b: number | null };
  audioBoost: boolean;
  hasSubtitles: boolean;
  showTranscript: boolean;
  onCaptureFrame: () => void;
  onShare: () => void;
  onToggleQuality: () => void;
  onCycleFilter: () => void;
  onCycleFit: () => void;
  onToggleAbLoop: () => void;
  onToggleAudioBoost: () => void;
  onToggleTranscript: () => void;
}

export function VideoMobileMoreMenu({
  open,
  onToggleOpen,
  onClose,
  showQualityToggle,
  quality,
  filterMode,
  fitMode,
  abLoop,
  audioBoost,
  hasSubtitles,
  showTranscript,
  onCaptureFrame,
  onShare,
  onToggleQuality,
  onCycleFilter,
  onCycleFit,
  onToggleAbLoop,
  onToggleAudioBoost,
  onToggleTranscript,
}: VideoMobileMoreMenuProps) {
  const { t } = useI18n();
  const vp = t.videoPlayer;

  return (
    <div className="relative sm:hidden">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggleOpen();
        }}
        aria-label={vp.moreOptions}
        className="memento-touch-target flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 text-white transition-colors"
      >
        <Icon name="more" size={16} />
      </button>
      {open && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute right-0 top-full mt-2 w-48 rounded-xl bg-[rgba(15,18,28,0.94)] border border-white/15 backdrop-blur-md shadow-2xl py-1.5 z-40 text-xs text-white/90 flex flex-col"
        >
          <button
            type="button"
            onClick={() => {
              onClose();
              onCaptureFrame();
            }}
            className="px-3 py-2 flex items-center gap-2.5 hover:bg-white/10 text-left"
          >
            <Icon name="camera" size={14} />
            <span>{vp.captureFrameMenu}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onShare();
            }}
            className="px-3 py-2 flex items-center gap-2.5 hover:bg-white/10 text-left"
          >
            <Icon name="share" size={14} />
            <span>{vp.shareVideo}</span>
          </button>
          {showQualityToggle && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onToggleQuality();
              }}
              className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
            >
              <span className="flex items-center gap-2.5">
                <Icon name="sliders" size={14} />
                <span>{vp.quality}</span>
              </span>
              <span className="text-[10.5px] font-mono text-white/60 uppercase">{quality}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onClose();
              onCycleFilter();
            }}
            className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
          >
            <span className="flex items-center gap-2.5">
              <Icon name="sparkles" size={14} />
              <span>{vp.pictureFilter}</span>
            </span>
            <span className="text-[10.5px] text-white/60">
              {filterMode === "vivid" ? vp.filterVivid : filterMode === "warm" ? vp.filterWarm : vp.filterNormal}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onCycleFit();
            }}
            className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
          >
            <span className="flex items-center gap-2.5">
              <Icon name="layers" size={14} />
              <span>{vp.aspectRatio}</span>
            </span>
            <span className="text-[10.5px] text-white/60">
              {fitMode === "cover" ? vp.fitCover : fitMode === "fill" ? vp.fitFill : vp.fitContain}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onToggleAbLoop();
            }}
            className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
          >
            <span className="flex items-center gap-2.5">
              <Icon name="repeat" size={14} />
              <span>{vp.abLoop}</span>
            </span>
            <span className="text-[10.5px] text-white/60">
              {abLoop.a === null ? vp.abOff : abLoop.b === null ? vp.abSetA : vp.abLooping}
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onToggleAudioBoost();
            }}
            className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-white/10 text-left"
          >
            <span className="flex items-center gap-2.5">
              <Icon name="volume" size={14} />
              <span>{vp.voiceBoost}</span>
            </span>
            <span className="text-[10.5px] text-white/60">{audioBoost ? "200%" : "100%"}</span>
          </button>
          {hasSubtitles && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onToggleTranscript();
              }}
              className="px-3 py-2 flex items-center gap-2.5 hover:bg-white/10 text-left"
            >
              <Icon name="file_text" size={14} />
              <span>{showTranscript ? vp.collapseTranscript : vp.viewTranscript}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
