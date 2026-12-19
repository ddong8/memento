"use client";

import { useEffect, useState } from "react";
import { desktop } from "@/lib/desktop";
import { readyMediaSource } from "@/lib/media-source";
import { isLocalFilePath, parseVttCues, resolveMediaUrl, safeDecodePath, srtToVtt, type SubtitleCue } from "./media-utils";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseVideoCompanionMediaOptions {
  src: string;
  poster?: string;
  subtitles?: string | string[] | Array<{ src: string; label?: string; lang?: string }>;
}

/**
 * Discovers companion subtitle tracks (.srt / .vtt) and desktop local cover posters,
 * managing the VTT Blob URL lifetime cleanly across source switches and unmounts.
 */
export function useVideoCompanionMedia({ src, poster, subtitles }: UseVideoCompanionMediaOptions) {
  const [vttBlobUrl, setVttBlobUrl] = useState<string | null>(null);
  const [hasSubtitles, setHasSubtitles] = useState<boolean>(false);
  const [subtitlesVisible, setSubtitlesVisible] = useState<boolean>(true);
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[]>([]);
  const [autoPoster, setAutoPoster] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let canceled = false;
    let createdUrl: string | null = null;

    const probeSubtitle = async () => {
      const candidates: string[] = [];
      if (typeof subtitles === "string") {
        candidates.push(subtitles);
      } else if (Array.isArray(subtitles)) {
        for (const s of subtitles) {
          if (typeof s === "string") candidates.push(s);
          else if (s?.src) candidates.push(s.src);
        }
      }

      if (candidates.length === 0 && isLocalFilePath(src)) {
        const cleanPath = safeDecodePath(src).replace(/^file:\/\//, "");
        const baseName = cleanPath.replace(/\.[a-zA-Z0-9]+$/, "");
        candidates.push(`${baseName}_字幕.srt`, `${baseName}.vtt`, `${baseName}.srt`);
      }

      for (const cand of candidates) {
        if (canceled || controller.signal.aborted) break;
        try {
          const resolvedSub = resolveMediaUrl(cand);
          const subtitleUrl = await readyMediaSource(resolvedSub.playUrl);
          if (!subtitleUrl || canceled) continue;
          const res = await fetch(subtitleUrl, { method: "GET", signal: controller.signal });
          if (canceled || controller.signal.aborted) break;
          if (res.ok) {
            const rawText = await res.text();
            if (canceled || controller.signal.aborted) break;
            if (rawText && (rawText.includes("-->") || rawText.includes("WEBVTT"))) {
              const vttContent = srtToVtt(rawText);
              const blob = new Blob([vttContent], { type: "text/vtt;charset=utf-8" });
              const url = URL.createObjectURL(blob);
              if (canceled || controller.signal.aborted) {
                URL.revokeObjectURL(url);
                return;
              }
              createdUrl = url;
              setVttBlobUrl(createdUrl);
              setSubtitleCues(parseVttCues(vttContent));
              setHasSubtitles(true);
              setSubtitlesVisible(true);
              return;
            }
          }
        } catch (err) {
          logWebDiagIfUnexpected("useVideoCompanionMedia:probeSubtitle", err);
        }
      }

      if (!canceled && !controller.signal.aborted) {
        setHasSubtitles(false);
        setSubtitleCues([]);
        setVttBlobUrl(null);
      }
    };

    void probeSubtitle();

    return () => {
      canceled = true;
      controller.abort();
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
    };
  }, [src, subtitles]);

  useEffect(() => {
    if (poster) return;
    const d = desktop();
    if (!d || !isLocalFilePath(src)) return;

    let canceled = false;

    const probePoster = async () => {
      const cleanPath = safeDecodePath(src).replace(/^file:\/\//, "");
      const baseName = cleanPath.replace(/\.[a-zA-Z0-9]+$/, "");
      const candidates = [`${baseName}.jpg`, `${baseName}_cover.jpg`, `${baseName}_封面.jpg`];

      for (const cand of candidates) {
        if (canceled) break;
        try {
          const resolvedImg = resolveMediaUrl(cand);
          const posterUrl = await readyMediaSource(resolvedImg.playUrl);
          if (!posterUrl || canceled) continue;
          const res = await fetch(posterUrl, { method: "HEAD" });
          if (res.ok) {
            if (!canceled) setAutoPoster(posterUrl);
            return;
          }
        } catch (err) {
          logWebDiagIfUnexpected("useVideoCompanionMedia:probePoster", err);
        }
      }
    };

    void probePoster();
    return () => {
      canceled = true;
    };
  }, [src, poster]);

  return {
    vttBlobUrl,
    hasSubtitles,
    subtitlesVisible,
    setSubtitlesVisible,
    subtitleCues,
    autoPoster,
  };
}
