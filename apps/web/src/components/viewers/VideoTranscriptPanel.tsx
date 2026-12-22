"use client";

import { Icon } from "@/components/aurora/Icon";
import { fmt, useI18n } from "@/lib/i18n";
import { formatTime, type SubtitleCue } from "./media-utils";

export interface VideoTranscriptPanelProps {
  cues: SubtitleCue[];
  currentTime: number;
  search: string;
  onSearchChange: (value: string) => void;
  onJumpToCue: (startSeconds: number) => void;
  onClose: () => void;
}

export function VideoTranscriptPanel({
  cues,
  currentTime,
  search,
  onSearchChange,
  onJumpToCue,
  onClose,
}: VideoTranscriptPanelProps) {
  const { t } = useI18n();
  const vp = t.videoPlayer;

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="absolute inset-y-0 right-0 w-80 max-w-[85%] z-35 bg-[rgba(15,18,28,0.94)] border-l border-white/15 backdrop-blur-xl flex flex-col shadow-2xl animate-in slide-in-from-right duration-300"
    >
      <div className="flex items-center justify-between px-3.5 py-3 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-2 text-white">
          <Icon name="file_text" size={16} className="text-[var(--aurora-accent)]" />
          <span className="text-xs font-semibold">{vp.transcriptTitle}</span>
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/60">
            {fmt(vp.transcriptCount, { count: cues.length })}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="memento-touch-target flex h-8 w-8 items-center justify-center rounded-lg text-white/60 hover:text-white transition-colors"
          aria-label={vp.transcriptCloseAria}
        >
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="p-2.5 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs">
          <Icon name="search" size={14} className="text-white/40 shrink-0" />
          <input
            type="text"
            placeholder={vp.transcriptSearchPlaceholder}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            className="w-full bg-transparent text-white text-xs placeholder:text-white/30 focus:outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              aria-label={vp.transcriptCloseAria}
              className="memento-touch-target text-white/40 hover:text-white text-xs"
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {cues.map((cue) => {
          const isActive = currentTime >= cue.start && currentTime <= cue.end;
          return (
            <button
              key={cue.id}
              type="button"
              onClick={() => onJumpToCue(cue.start)}
              className={`w-full text-left p-2 rounded-lg text-xs transition-colors flex flex-col gap-0.5 ${
                isActive
                  ? "bg-[var(--aurora-accent)]/20 border border-[var(--aurora-accent)]/40 text-white shadow-xs"
                  : "hover:bg-white/5 text-white/75 hover:text-white border border-transparent"
              }`}
            >
              <div className="flex items-center justify-between text-[10px] font-mono opacity-60">
                <span>{formatTime(cue.start)}</span>
                {isActive && <span className="text-[var(--aurora-accent)] font-bold">{vp.transcriptNowPlaying}</span>}
              </div>
              <div className="line-clamp-2 leading-relaxed tracking-wide">{cue.text}</div>
            </button>
          );
        })}
        {cues.length === 0 && (
          <div className="py-8 text-center text-xs text-white/40">{vp.transcriptEmpty}</div>
        )}
      </div>
    </div>
  );
}
