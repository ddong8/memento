"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { triggerHaptic } from "@/lib/haptics";
import {
  INLINE_VIDEO_ATTRS,
  applyInlineVideoAttributes,
  tryWeixinBridgePlay,
} from "@/lib/video-compat";

export const PROMO_VIDEO_CDN_URL = "https://media.ihasy.com/memento-promo-1080p.mp4";
export const PROMO_VIDEO_PATH = "/api/media/public/memento-promo-1080p.mp4";
export const PROMO_VIDEO_FALLBACK = "https://mem.ihasy.com/api/media/public/memento-promo-1080p.mp4";
export const PROMO_VIDEO_SOURCES = [
  PROMO_VIDEO_PATH,
  PROMO_VIDEO_CDN_URL,
  PROMO_VIDEO_FALLBACK,
] as const;
export const PROMO_POSTER_PATH = "/promo-poster.jpg";
export const PROMO_DURATION_SEC = 208;
const STARTUP_FALLBACK_TIMEOUT_MS = 10_000;

export interface PromoChapter {
  id: string;
  index: string;
  start: number;
  zhLabel: string;
  zhTitle: string;
  enLabel: string;
  enTitle: string;
}

export const PROMO_CHAPTERS: readonly PromoChapter[] = [
  { id: "s01_intro",     index: "01", start: 0,     zhLabel: "破题",     zhTitle: "告别 AI 失忆",          enLabel: "Intro",     enTitle: "End AI Amnesia" },
  { id: "s02_collect",   index: "02", start: 18.4,  zhLabel: "统一采集", zhTitle: "跨工具采集与脱敏",       enLabel: "Collect",   enTitle: "Sync & Redaction" },
  { id: "s03_ask",       index: "03", start: 40.6,  zhLabel: "AI 执事",  zhTitle: "多智能体与跨机续接",     enLabel: "AI Butler", enTitle: "Multi-Agent Control" },
  { id: "s04_plans",     index: "04", start: 64.6,  zhLabel: "多机协作", zhTitle: "实时额度与并行派活",     enLabel: "Plans",     enTitle: "Quota-Aware Dispatch" },
  { id: "s05_memory",    index: "05", start: 81.7,  zhLabel: "认知中枢", zhTitle: "混合检索与活体蓝图",     enLabel: "Memory",    enTitle: "Search & Blueprints" },
  { id: "s06_evolve",    index: "06", start: 104.6, zhLabel: "自我进化", zhTitle: "夜间复盘与避坑拦截",     enLabel: "Evolve",    enTitle: "Skills & Pitfalls" },
  { id: "s07_persona",   index: "07", start: 127.5, zhLabel: "个人心智", zhTitle: "3D 分身、日报与待办",    enLabel: "Persona",   enTitle: "3D Twin & Digest" },
  { id: "s08_workbench", index: "08", start: 147.4, zhLabel: "多模态视窗", zhTitle: "工作台与演播台",       enLabel: "Workbench", enTitle: "Docs, Media & Studio" },
  { id: "s09_ecosystem", index: "09", start: 168.4, zhLabel: "全端生态", zhTitle: "原生 MCP 与单机生态",    enLabel: "Ecosystem", enTitle: "MCP & Standalone" },
  { id: "s10_outro",     index: "10", start: 193.8, zhLabel: "立即开启", zhTitle: "开源下载体验",          enLabel: "Start",     enTitle: "Open Source Ready" },
];

export function formatPromoTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function findActiveChapter(currentTime: number): PromoChapter {
  let active = PROMO_CHAPTERS[0]!;
  for (const ch of PROMO_CHAPTERS) {
    if (currentTime + 0.25 >= ch.start) active = ch;
    else break;
  }
  return active;
}

export function PromoVideoBlock() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startedRef = useRef(false);
  const sourceIndexRef = useRef(0);

  const [started, setStarted] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [tapToPlayHint, setTapToPlayHint] = useState(false);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(PROMO_DURATION_SEC);
  const [loadFailed, setLoadFailed] = useState(false);

  const activeSrc = PROMO_VIDEO_SOURCES[sourceIndex] ?? PROMO_VIDEO_PATH;
  const activeChapter = findActiveChapter(currentTime);

  const clearStallTimer = useCallback(() => {
    if (stallTimerRef.current) {
      clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  }, []);

  const setVideoNode = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    applyInlineVideoAttributes(el);
  }, []);

  const advanceSource = useCallback(
    (resumePlayback: boolean) => {
      clearStallTimer();
      const nextIdx = sourceIndexRef.current + 1;
      if (nextIdx >= PROMO_VIDEO_SOURCES.length) {
        setBuffering(false);
        setLoadFailed(true);
        return false;
      }
      sourceIndexRef.current = nextIdx;
      setSourceIndex(nextIdx);
      setLoadFailed(false);
      setTapToPlayHint(false);
      const el = videoRef.current;
      if (!el) return true;
      const nextSrc = PROMO_VIDEO_SOURCES[nextIdx]!;
      el.src = nextSrc;
      el.load();
      if (resumePlayback) {
        setBuffering(true);
        const p = el.play();
        if (p && typeof p.catch === "function") {
          p.catch((err: unknown) => {
            const name = err instanceof Error ? err.name : "";
            if (name === "NotAllowedError") {
              if (!tryWeixinBridgePlay(el)) {
                setBuffering(false);
                setTapToPlayHint(true);
              }
            }
          });
        }
      }
      return true;
    },
    [clearStallTimer],
  );

  const armStartupWatchdog = useCallback(() => {
    clearStallTimer();
    stallTimerRef.current = setTimeout(() => {
      const el = videoRef.current;
      if (!el || !startedRef.current) return;
      if (el.readyState < 3 && el.currentTime === 0) {
        advanceSource(true);
      }
    }, STARTUP_FALLBACK_TIMEOUT_MS);
  }, [advanceSource, clearStallTimer]);

  useEffect(() => {
    return () => clearStallTimer();
  }, [clearStallTimer]);

  const playFrom = useCallback(
    (seconds?: number) => {
      startedRef.current = true;
      setLoadFailed(false);
      setTapToPlayHint(false);
      setStarted(true);
      triggerHaptic();

      const el = videoRef.current;
      if (!el) return;
      applyInlineVideoAttributes(el);

      if (typeof seconds === "number") {
        setCurrentTime(seconds);
        if (el.readyState >= 1) {
          try {
            el.currentTime = seconds;
          } catch {
            pendingSeekRef.current = seconds;
          }
        } else {
          pendingSeekRef.current = seconds;
        }
      }

      if (el.readyState < 3) {
        setBuffering(true);
        armStartupWatchdog();
      }

      // Call play() synchronously inside the click handler to satisfy iOS Safari & WeChat gesture policies.
      const p = el.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          setTapToPlayHint(false);
        }).catch((err: unknown) => {
          const name = err instanceof Error ? err.name : "";
          if (name === "AbortError") return;
          if (name === "NotAllowedError") {
            if (!tryWeixinBridgePlay(el)) {
              clearStallTimer();
              setBuffering(false);
              setTapToPlayHint(true);
            }
            return;
          }
          if (!advanceSource(true)) {
            clearStallTimer();
            setBuffering(false);
            setLoadFailed(true);
          }
        });
      }
    },
    [advanceSource, armStartupWatchdog, clearStallTimer],
  );

  const handleRetry = useCallback(() => {
    sourceIndexRef.current = 0;
    setSourceIndex(0);
    setLoadFailed(false);
    setTapToPlayHint(false);
    startedRef.current = true;
    setStarted(true);
    setBuffering(true);
    const el = videoRef.current;
    if (!el) return;
    el.src = PROMO_VIDEO_SOURCES[0];
    el.load();
    armStartupWatchdog();
    const p = el.play();
    if (p && typeof p.catch === "function") {
      p.catch((err: unknown) => {
        const name = err instanceof Error ? err.name : "";
        if (name === "NotAllowedError") {
          setBuffering(false);
          setTapToPlayHint(true);
        }
      });
    }
  }, [armStartupWatchdog]);

  return (
    <section
      id="video"
      style={{
        width: "100%",
        background: "#0F172A",
        color: "#F1F5F9",
        borderTop: "1px solid rgba(255, 255, 255, 0.08)",
        borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
        padding: "clamp(56px, 7vw, 88px) 20px",
      }}
    >
      <div style={{ maxWidth: 1160, margin: "0 auto" }}>
        {/* Clean dark editorial header — zero boxed pill clutter */}
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 16,
            marginBottom: 28,
          }}
        >
          <div style={{ maxWidth: 660 }}>
            <h2
              style={{
                margin: 0,
                fontSize: "clamp(26px, 3.6vw, 38px)",
                fontWeight: 700,
                color: "#F1F5F9",
                letterSpacing: "-0.035em",
                lineHeight: 1.15,
              }}
            >
              {t.landing.video_title}
            </h2>
            <p
              style={{
                margin: "10px 0 0",
                fontSize: 15,
                color: "#94A3B8",
                lineHeight: 1.55,
              }}
            >
              {t.landing.video_sub}
            </p>
          </div>

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 16,
              fontSize: 13.5,
              color: "#94A3B8",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <span>
              {formatPromoTime(currentTime)} / {formatPromoTime(duration)}
            </span>
            <a
              href={activeSrc}
              target="_blank"
              rel="noreferrer"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                color: "#67E8F9",
                textDecoration: "none",
                fontWeight: 500,
              }}
            >
              <Icon name="external_link" size={13.5} />
              <span>{t.landing.video_open_raw}</span>
            </a>
          </div>
        </div>

        {/* Seamless Dark Cinema Stage */}
        <div
          style={{
            borderRadius: 18,
            overflow: "hidden",
            border: "1px solid rgba(255, 255, 255, 0.12)",
            background: "#161B28",
            boxShadow: "0 32px 90px -24px rgba(0, 0, 0, 0.72)",
          }}
        >
          {/* 16:9 Cinema Frame */}
          <div
            style={{
              position: "relative",
              width: "100%",
              aspectRatio: "16 / 9",
              background: "#0F172A",
              overflow: "hidden",
            }}
          >
            <video
              ref={setVideoNode}
              src={activeSrc}
              controls={started}
              playsInline
              {...INLINE_VIDEO_ATTRS}
              preload="metadata"
              poster={PROMO_POSTER_PATH}
              aria-label={t.landing.video_title}
              onPlay={() => {
                startedRef.current = true;
                setStarted(true);
                setTapToPlayHint(false);
                if ((videoRef.current?.readyState ?? 0) < 3) {
                  setBuffering(true);
                }
              }}
              onPlaying={() => {
                clearStallTimer();
                setBuffering(false);
                setLoadFailed(false);
                setTapToPlayHint(false);
              }}
              onCanPlay={() => {
                if (pendingSeekRef.current !== null && videoRef.current) {
                  const target = pendingSeekRef.current;
                  pendingSeekRef.current = null;
                  try {
                    videoRef.current.currentTime = target;
                  } catch (err) {
                    logWebDiag("landing.promo_canplay_seek_failed", err, { target });
                  }
                }
                if (startedRef.current && videoRef.current && !videoRef.current.paused) {
                  clearStallTimer();
                  setBuffering(false);
                }
              }}
              onWaiting={() => {
                if (startedRef.current) setBuffering(true);
              }}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (Number.isFinite(v.duration) && v.duration > 0) {
                  setDuration(v.duration);
                }
                if (pendingSeekRef.current !== null) {
                  const target = pendingSeekRef.current;
                  pendingSeekRef.current = null;
                  try {
                    v.currentTime = target;
                  } catch (err) {
                    logWebDiag("landing.promo_metadata_seek_failed", err, { target });
                  }
                }
              }}
              onTimeUpdate={(e) => {
                const v = e.currentTarget;
                setCurrentTime(v.currentTime);
                if (v.currentTime > 0 && buffering) {
                  clearStallTimer();
                  setBuffering(false);
                }
              }}
              onError={() => {
                if (startedRef.current) {
                  advanceSource(true);
                } else if (sourceIndexRef.current + 1 < PROMO_VIDEO_SOURCES.length) {
                  // Quietly switch to fallback source before the user even clicks play.
                  advanceSource(false);
                }
              }}
              style={{
                width: "100%",
                height: "100%",
                display: "block",
                objectFit: "contain",
                background: "#0F172A",
              }}
            />

            {/* Lower-third play CTA keeps centered Memento title on poster crystal-clear */}
            {!started && !loadFailed && (
              <button
                type="button"
                onClick={() => playFrom()}
                aria-label={t.landing.video_play_cta}
                style={{
                  position: "absolute",
                  inset: 0,
                  border: 0,
                  padding: 20,
                  background: "transparent",
                  display: "flex",
                  alignItems: "flex-end",
                  justifyContent: "center",
                  paddingBottom: "clamp(18px, 5.5%, 48px)",
                  cursor: "pointer",
                }}
              >
                <span
                  className="aurora-btn aurora-btn-lg"
                  style={{
                    boxShadow: "0 14px 36px rgba(0, 0, 0, 0.55)",
                    pointerEvents: "none",
                  }}
                >
                  <Icon name="play" size={16} />
                  <span>{t.landing.video_play_cta}</span>
                  <span style={{ fontSize: 13, opacity: 0.85, fontVariantNumeric: "tabular-nums" }}>
                    03:28
                  </span>
                </span>
              </button>
            )}

            {/* Non-blocking buffering indicator so mobile/WeChat users see instant response */}
            {started && buffering && !loadFailed && (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  pointerEvents: "none",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "9px 16px",
                    borderRadius: 999,
                    background: "rgba(15, 23, 42, 0.84)",
                    border: "1px solid rgba(255, 255, 255, 0.14)",
                    color: "#F1F5F9",
                    fontSize: 13,
                    fontWeight: 500,
                  }}
                >
                  <Icon name="refresh" size={14} className="animate-spin" style={{ color: "#67E8F9" }} />
                  <span>
                    {sourceIndex > 0
                      ? isEn
                        ? "Switching to backup stream..."
                        : "正在切换高速备用线路…"
                      : isEn
                        ? "Loading video..."
                        : "正在缓冲视频…"}
                  </span>
                </span>
              </div>
            )}

            {/* Friendly non-blocking hint if a strict embedded WebView blocks JS play() */}
            {started && tapToPlayHint && !loadFailed && (
              <div
                style={{
                  position: "absolute",
                  top: 14,
                  left: "50%",
                  transform: "translateX(-50%)",
                  pointerEvents: "none",
                  padding: "7px 14px",
                  borderRadius: 999,
                  background: "rgba(15, 23, 42, 0.88)",
                  border: "1px solid rgba(103, 232, 249, 0.30)",
                  color: "#F1F5F9",
                  fontSize: 12.5,
                  whiteSpace: "nowrap",
                }}
              >
                {isEn ? "Tap the player controls to start" : "请轻点下方播放器开始播放"}
              </div>
            )}

            {loadFailed && (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  background: "rgba(15, 23, 42, 0.92)",
                  color: "#F1F5F9",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 12,
                  padding: 24,
                  textAlign: "center",
                }}
              >
                <Icon name="alert_circle" size={24} style={{ color: "#22D3EE" }} />
                <p style={{ margin: 0, fontSize: 14, maxWidth: 380, lineHeight: 1.55 }}>
                  {t.landing.video_load_error}
                </p>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
                  <button
                    type="button"
                    className="aurora-btn aurora-btn-sm"
                    onClick={handleRetry}
                  >
                    <Icon name="refresh" size={13} />
                    <span>{t.landing.video_retry}</span>
                  </button>
                  <a
                    href={PROMO_VIDEO_PATH}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "7px 12px",
                      borderRadius: 8,
                      border: "1px solid rgba(255, 255, 255, 0.16)",
                      color: "#E2E8F0",
                      fontSize: 13,
                      textDecoration: "none",
                    }}
                  >
                    <Icon name="external_link" size={13} />
                    <span>{t.landing.video_open_raw}</span>
                  </a>
                </div>
              </div>
            )}
          </div>

          {/* Hairline-divided integrated 10-chapter scrubber deck */}
          <div
            className="grid grid-cols-2 md:grid-cols-5"
            style={{
              borderTop: "1px solid rgba(255, 255, 255, 0.1)",
              background: "rgba(255, 255, 255, 0.02)",
            }}
          >
            {PROMO_CHAPTERS.map((ch) => {
              const isActive = activeChapter.id === ch.id;
              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => playFrom(ch.start)}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    gap: 4,
                    padding: "13px 15px",
                    border: 0,
                    borderRight: "1px solid rgba(255, 255, 255, 0.07)",
                    borderBottom: "1px solid rgba(255, 255, 255, 0.07)",
                    borderTop: isActive ? "2px solid #0E7490" : "2px solid transparent",
                    background: isActive ? "rgba(14, 116, 144, 0.22)" : "transparent",
                    textAlign: "left",
                    cursor: "pointer",
                    minWidth: 0,
                    transition: "background-color 150ms ease",
                  }}
                >
                  <div
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      fontSize: 12,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <span style={{ fontWeight: 600, color: isActive ? "#67E8F9" : "#94A3B8" }}>
                      {ch.index} · {isEn ? ch.enLabel : ch.zhLabel}
                    </span>
                    <span style={{ color: "#94A3B8" }}>{formatPromoTime(ch.start)}</span>
                  </div>
                  <span
                    style={{
                      width: "100%",
                      fontSize: 13.5,
                      fontWeight: isActive ? 600 : 500,
                      color: isActive ? "#FFFFFF" : "#CBD5E1",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {isEn ? ch.enTitle : ch.zhTitle}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
