"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { SiWechat } from "@/components/icons/BrandIcons";
import { showInAppToast } from "@/lib/native-notify";
import { getShareToWeChatLabel, shareMediaFile, startDesktopFileDrag } from "@/lib/media-share";
import { useMediaInspector } from "./MediaInspectorContext";
import { formatTime, resolveMediaUrl } from "./media-utils";
import { useDirectSrc } from "./use-direct-src";
import { readyMediaSource, useFreshMediaSource } from "@/lib/media-source";
import { useMediaSessionIntegration } from "./media-session";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface AudioPlayerProps {
  src: string;
  title?: string;
  downloadUrl?: string;
  className?: string;
}

export function AudioPlayer({ src, title, downloadUrl, className = "" }: AudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [copied, setCopied] = useState<boolean>(false);
  const inspector = useMediaInspector();

  const resolved = useMemo(() => resolveMediaUrl(src), [src]);

  const { downloadUrl: resolvedDownload, localPath, filename: resolvedFilename } = resolved;
  // Straight from its device when it can be (lib/p2p), else through the server
  const { src: directSrc, fail: directFailed } = useDirectSrc(resolved);
  const playUrl = directSrc ?? "";
  const displayTitle = (title && title.includes(".") ? title : "") || resolvedFilename || title || "audio-file";
  const rawDownloadUrl = downloadUrl || resolvedDownload || playUrl;
  const finalDownloadUrl = useFreshMediaSource(rawDownloadUrl) ?? "";

  let downloadFilename = displayTitle;
  const ext = resolvedFilename.split(".").pop();
  if (ext && !downloadFilename.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) {
    downloadFilename = `${downloadFilename}.${ext}`;
  }

  // Native MediaSession (Now Playing / Lock Screen / Dynamic Island) Integration
  useMediaSessionIntegration({
    mediaRef: audioRef,
    title: displayTitle,
    poster: null,
    isPlaying,
    duration,
    currentTime,
    playbackRate,
  });

  // Explicitly release audio decoder and background playback stream upon unmount
  useEffect(() => {
    const a = audioRef.current;
    return () => {
      if (a) {
        try {
          a.pause();
          a.removeAttribute("src");
          a.load();
        } catch (err) {
          logWebDiagIfUnexpected("AudioPlayer:AudioPlayer", err);
        }
      }
    };
  }, []);

  const togglePlay = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      a.play().catch((err) => { logWebDiagIfUnexpected("AudioPlayer:togglePlay", err); });
    } else {
      a.pause();
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const a = audioRef.current;
    if (!a) return;
    const time = Number(e.target.value);
    a.currentTime = time;
    setCurrentTime(time);
  };

  const toggleRate = () => {
    const a = audioRef.current;
    if (!a) return;
    const nextRate = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    a.playbackRate = nextRate;
    setPlaybackRate(nextRate);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(localPath || src);
      setCopied(true);
      showInAppToast("已复制", localPath ? "本地路径已复制" : "音频直链已复制");
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      logWebDiagIfUnexpected("AudioPlayer:handleCopy", err);
    }
  };

  const handleShare = async () => {
    const targetUrl = (await readyMediaSource(rawDownloadUrl)) ?? finalDownloadUrl;
    await shareMediaFile({
      url: targetUrl,
      localPath,
      filename: downloadFilename,
      title: displayTitle,
      preferWeChat: true,
    });
  };

  return (
    <div
      draggable={Boolean(localPath)}
      onDragStart={(e) => {
        if (localPath && startDesktopFileDrag(localPath)) {
          e.preventDefault();
        }
      }}
      className={`my-3 p-3.5 rounded-2xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)]/80 backdrop-blur-md shadow-md flex flex-col gap-2.5 max-w-xl ${className}`}
    >
      <audio
        ref={audioRef}
        src={playUrl || undefined}
        onError={() => playUrl.startsWith("/p2p/") && directFailed()}
        preload="metadata"
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={() => audioRef.current && setCurrentTime(audioRef.current.currentTime)}
        onLoadedMetadata={() => audioRef.current && setDuration(audioRef.current.duration)}
      />

      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={togglePlay}
            className="w-10 h-10 rounded-full bg-[var(--aurora-send-bg)] hover:bg-[var(--aurora-send-bg-hover)] flex items-center justify-center text-[var(--aurora-send-fg)] shrink-0 shadow-md transition-[background-color,transform] duration-150 active:scale-95 cursor-pointer"
            aria-label={isPlaying ? "暂停" : "播放"}
          >
            {isPlaying ? <Icon name="pause" size={16} /> : <Icon name="play" size={16} className="ml-0.5" />}
          </button>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[var(--aurora-fg1)] truncate">
              {displayTitle}
            </div>
            <div className="text-[11px] font-mono text-[var(--aurora-fg3)] flex items-center gap-2 mt-0.5">
              <span>{formatTime(currentTime)}</span>
              <span>/</span>
              <span>{formatTime(duration)}</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={toggleRate}
            className="px-2 py-1 rounded-lg bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] text-[var(--aurora-fg2)] text-[11px] font-mono transition-colors"
            aria-label="切换播放倍速"
          >
            {playbackRate}x
          </button>
          {inspector && (
            <button
              type="button"
              onClick={() => inspector.openMediaByUrl(src, displayTitle)}
              aria-label="在右侧独立窗播放"
              className="p-1.5 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] hover:bg-[var(--aurora-chip)] transition-colors"
            >
              <Icon name="sidebar" size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={handleShare}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#07C160]/12 hover:bg-[#07C160]/20 text-[#07C160] text-[11px] font-medium transition-colors cursor-pointer"
            aria-label={localPath ? "发给微信（桌面端也可直接拖拽卡片到微信聊天框）" : "发给微信 / 分享音频文件"}
          >
            <SiWechat className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{getShareToWeChatLabel()}</span>
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="p-1.5 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors"
            aria-label="复制链接"
          >
            {copied ? <Icon name="check" size={14} className="text-[var(--aurora-success)]" /> : <Icon name="copy" size={14} />}
          </button>
          <a
            href={finalDownloadUrl || undefined}
            download={downloadFilename}
            target="_blank"
            rel="noopener noreferrer"
            className="p-1.5 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors"
            aria-label="下载音频文件"
          >
            <Icon name="download" size={14} />
          </a>
        </div>
      </div>

      {/* Progress Bar */}
      <input
        type="range"
        min={0}
        max={duration || 100}
        step={0.1}
        value={currentTime}
        onChange={handleSeek}
        className="w-full h-1.5 rounded-lg appearance-none bg-[var(--aurora-border)] accent-[var(--aurora-accent)] cursor-pointer"
        style={{
          background: `linear-gradient(to right, var(--aurora-accent) ${(currentTime / (duration || 1)) * 100}%, var(--aurora-border) ${(currentTime / (duration || 1)) * 100}%)`,
        }}
      />
    </div>
  );
}

/* ========================================================================= */
/*                          3. Image Lightbox Component                      */
/* ========================================================================= */
