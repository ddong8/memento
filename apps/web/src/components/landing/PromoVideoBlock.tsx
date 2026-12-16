"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { triggerHaptic } from "@/lib/haptics";

export const PROMO_VIDEO_CDN_URL = "https://media.ihasy.com/memento-promo-1080p.mp4";
export const PROMO_VIDEO_PATH = "/api/media/public/memento-promo-1080p.mp4";
export const PROMO_VIDEO_FALLBACK = "https://mem.ihasy.com/api/media/public/memento-promo-1080p.mp4";
export const PROMO_POSTER_PATH = "/promo-poster.webp";
export const PROMO_DURATION_SEC = 208;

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

  const [started, setStarted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(PROMO_DURATION_SEC);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const activeChapter = findActiveChapter(currentTime);

  const playFrom = useCallback((seconds?: number) => {
    setLoadFailed(false);
    setStarted(true);
    triggerHaptic();
    const el = videoRef.current;
    if (!el) return;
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
    const p = el.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (reloadNonce === 0) return;
    const el = videoRef.current;
    if (!el) return;
    el.load();
  }, [reloadNonce]);

  return (
    <section
      id="video"
      style={{ padding: "24px 20px 56px", maxWidth: 1120, margin: "0 auto" }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "flex-end",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 14,
          marginBottom: 22,
        }}
      >
        <div style={{ maxWidth: 680 }}>
          <h2
            style={{
              margin: 0,
              fontSize: "clamp(24px, 3.2vw, 32px)",
              fontWeight: 700,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.03em",
              lineHeight: 1.18,
            }}
          >
            {t.landing.video_title}
          </h2>
          <p
            style={{
              margin: "10px 0 0",
              fontSize: 15,
              color: "var(--aurora-fg3)",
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
            gap: 8,
            padding: "6px 12px",
            borderRadius: 9,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            fontSize: 12.5,
            color: "var(--aurora-fg3)",
            fontFamily: "var(--font-mono)",
            fontVariantNumeric: "tabular-nums",
            whiteSpace: "nowrap",
          }}
        >
          <Icon name="video" size={14} style={{ color: "var(--aurora-accent)" }} />
          <span>{t.landing.video_spec}</span>
        </div>
      </div>

      <div
        className="aurora-glass-panel"
        style={{
          borderRadius: 18,
          overflow: "hidden",
        }}
      >
        {/* Top bar matching Hero & WorkbenchBlock chrome */}
        <div
          className="px-3.5 py-2.5 sm:px-[18px]"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            borderBottom: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-mute)",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span
              style={{
                padding: "2px 8px",
                borderRadius: 6,
                background: "var(--aurora-accent-soft)",
                color: "var(--aurora-accent)",
                fontSize: 12,
                fontWeight: 600,
                fontFamily: "var(--font-mono)",
                flexShrink: 0,
              }}
            >
              {activeChapter.index} / {isEn ? activeChapter.enLabel : activeChapter.zhLabel}
            </span>
            <span
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "var(--aurora-fg1)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {isEn ? activeChapter.enTitle : activeChapter.zhTitle}
            </span>
          </div>

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 12,
              fontSize: 12.5,
              color: "var(--aurora-fg3)",
              fontFamily: "var(--font-mono)",
              fontVariantNumeric: "tabular-nums",
              flexShrink: 0,
            }}
          >
            <span>
              {formatPromoTime(currentTime)} / {formatPromoTime(duration)}
            </span>
            <a
              href={PROMO_VIDEO_CDN_URL}
              target="_blank"
              rel="noreferrer"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontFamily: "var(--font-sans)",
                fontSize: 12,
                fontWeight: 500,
                color: "var(--aurora-fg3)",
                textDecoration: "none",
              }}
            >
              <Icon name="external_link" size={12.5} />
              <span className="hidden sm:inline">{t.landing.video_open_raw}</span>
            </a>
          </div>
        </div>

        {/* 16:9 Cinema Frame */}
        <div
          style={{
            position: "relative",
            width: "100%",
            aspectRatio: "16 / 9",
            background: "#0B0B14",
            overflow: "hidden",
          }}
        >
          <video
            key={reloadNonce}
            ref={videoRef}
            controls={started}
            playsInline
            preload="metadata"
            poster={PROMO_POSTER_PATH}
            aria-label={t.landing.video_title}
            onPlay={() => setStarted(true)}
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
                } catch {}
              }
            }}
            onTimeUpdate={(e) => {
              setCurrentTime(e.currentTarget.currentTime);
            }}
            onError={() => setLoadFailed(true)}
            style={{
              width: "100%",
              height: "100%",
              display: "block",
              objectFit: "contain",
              background: "#0B0B14",
            }}
          >
            <source src={PROMO_VIDEO_CDN_URL} type="video/mp4" />
            <source src={PROMO_VIDEO_PATH} type="video/mp4" />
            <source src={PROMO_VIDEO_FALLBACK} type="video/mp4" />
          </video>

          {/* Unobtrusive lower-third play CTA before first playback — keeps centered poster title crisp */}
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
                paddingBottom: "clamp(16px, 5%, 44px)",
                cursor: "pointer",
              }}
            >
              <span
                className="aurora-btn aurora-btn-lg"
                style={{
                  boxShadow: "0 10px 28px rgba(0, 0, 0, 0.42)",
                  pointerEvents: "none",
                }}
              >
                <Icon name="play" size={16} />
                <span>{t.landing.video_play_cta}</span>
                <span
                  style={{
                    fontSize: 12,
                    fontFamily: "var(--font-mono)",
                    opacity: 0.88,
                    paddingLeft: 4,
                  }}
                >
                  03:28
                </span>
              </span>
            </button>
          )}

          {loadFailed && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                background: "rgba(11, 11, 20, 0.9)",
                color: "#F3F4F8",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 12,
                padding: 24,
                textAlign: "center",
              }}
            >
              <Icon name="alert_circle" size={24} style={{ color: "#A78BFA" }} />
              <p style={{ margin: 0, fontSize: 14, maxWidth: 380, lineHeight: 1.55 }}>
                {t.landing.video_load_error}
              </p>
              <button
                type="button"
                className="aurora-btn aurora-btn-sm"
                onClick={() => {
                  setLoadFailed(false);
                  setReloadNonce((n) => n + 1);
                }}
              >
                <Icon name="refresh" size={13} />
                <span>{t.landing.video_retry}</span>
              </button>
            </div>
          )}
        </div>

        {/* 10-Chapter Quick Jump Grid — 2x5 on desktop, 5x2 on mobile */}
        <div
          className="grid grid-cols-2 sm:grid-cols-2 md:grid-cols-5"
          style={{
            borderTop: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-mute)",
            padding: 10,
            gap: 8,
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
                  gap: 3,
                  padding: "9px 11px",
                  borderRadius: 10,
                  textAlign: "left",
                  cursor: "pointer",
                  minWidth: 0,
                  border: isActive
                    ? "1px solid var(--aurora-accent-border, var(--aurora-accent))"
                    : "1px solid var(--aurora-border)",
                  background: isActive
                    ? "var(--aurora-accent-soft)"
                    : "var(--aurora-surface-solid)",
                  transition: "background-color 150ms ease, border-color 150ms ease",
                }}
              >
                <div
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11.5,
                    fontFamily: "var(--font-mono)",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span
                    style={{
                      fontWeight: 600,
                      color: isActive ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                    }}
                  >
                    {ch.index} · {isEn ? ch.enLabel : ch.zhLabel}
                  </span>
                  <span style={{ color: "var(--aurora-fg4)" }}>
                    {formatPromoTime(ch.start)}
                  </span>
                </div>
                <span
                  style={{
                    width: "100%",
                    fontSize: 12.5,
                    fontWeight: isActive ? 600 : 500,
                    color: isActive ? "var(--aurora-fg1)" : "var(--aurora-fg2)",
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
    </section>
  );
}
