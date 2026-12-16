"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, type PublicStats } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useI18n, type Locale } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";

type StageViewKey = "memory" | "skills" | "persona" | "devices";

interface StageView {
  label: string;
  caption: string;
  image: string;
  alt: string;
}

const SCENARIOS_BY_LOCALE: Record<Locale, Record<StageViewKey, StageView>> = {
  "zh-CN": {
    memory: {
      label: "3D 认知图谱",
      caption: "BGE-M3 语义向量 + 中文全文检索，自动构建项目、技术与规则知识星图。",
      image: "/landing/shot-memory.webp",
      alt: "Memento 3D 长期记忆知识图谱实景",
    },
    skills: {
      label: "技能星系进化",
      caption: "每晚自动复盘会话提炼可复用 Skills，同步写入 Claude Code、Codex、Antigravity 与 WorkBuddy。",
      image: "/landing/shot-skills.webp",
      alt: "Memento 技能自动进化 3D 星系视图",
    },
    persona: {
      label: "3D 个人分身",
      caption: "定制专属 3D 数字形象与沟通工程铁律，让所有 AI 工具越用越懂你。",
      image: "/landing/shot-persona.webp",
      alt: "Memento 3D 个人画像与数字分身",
    },
    devices: {
      label: "多设备采集调度",
      caption: "Mac、Windows、Linux 全自动增量同步、实时额度探测与跨设备远程派活。",
      image: "/landing/shot-devices.webp",
      alt: "Memento 多设备采集与在线调度控制台",
    },
  },
  "en-US": {
    memory: {
      label: "3D Memory Graph",
      caption: "BGE-M3 vectors and bilingual full-text search building a living graph of projects, tools, and rules.",
      image: "/landing/shot-memory.webp",
      alt: "Memento 3D long-term knowledge graph",
    },
    skills: {
      label: "Skills Galaxy",
      caption: "Nightly reviews distill proven workflows into reusable skills synced across Claude Code, Codex, Antigravity, and WorkBuddy.",
      image: "/landing/shot-skills.webp",
      alt: "Memento 3D evolving skills galaxy",
    },
    persona: {
      label: "3D Persona Twin",
      caption: "Shape your 3D avatar and resident engineering rules once, synced automatically to every AI tool.",
      image: "/landing/shot-persona.webp",
      alt: "Memento 3D persona digital twin",
    },
    devices: {
      label: "Multi-Device Fleet",
      caption: "Incremental sync, live quota probing, and remote agent dispatch across macOS, Windows, and Linux.",
      image: "/landing/shot-devices.webp",
      alt: "Memento multi-device collector and dispatch console",
    },
  },
};

export function Hero() {
  const { t, locale } = useI18n();
  const { token, loading } = useAuth();
  const [stats, setStats] = useState<PublicStats | null>(null);
  const [view, setView] = useState<StageViewKey>("memory");

  useEffect(() => {
    api.getPublicStats().then(setStats).catch(() => {});
  }, []);

  const views = SCENARIOS_BY_LOCALE[locale] ?? SCENARIOS_BY_LOCALE["zh-CN"];
  const current = views[view];

  return (
    <section
      style={{
        padding: "clamp(44px, 6vw, 76px) 20px clamp(48px, 6vw, 80px)",
        maxWidth: 1160,
        margin: "0 auto",
      }}
    >
      {/* Monumental centered editorial headline */}
      <div style={{ textAlign: "center", maxWidth: 820, margin: "0 auto" }}>
        <h1
          style={{
            margin: 0,
            fontSize: "clamp(30px, 5.4vw, 64px)",
            fontWeight: 700,
            letterSpacing: "-0.042em",
            lineHeight: 1.1,
            color: "var(--aurora-fg1)",
            textWrap: "balance",
          }}
        >
          {t.landing.hero_title}
        </h1>
        <p
          style={{
            margin: "20px auto 30px",
            fontSize: "clamp(16px, 1.8vw, 19px)",
            color: "var(--aurora-fg3)",
            letterSpacing: "-0.015em",
            lineHeight: 1.55,
            maxWidth: 580,
            textWrap: "balance",
          }}
        >
          {t.landing.hero_sub}
        </p>

        {/* Single primary CTA + quiet inline video link */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "14px 24px",
            flexWrap: "wrap",
          }}
        >
          {!loading && token ? (
            <Link href="/ask" style={{ textDecoration: "none" }}>
              <button type="button" className="aurora-btn aurora-btn-lg">
                {t.landing.cta_dashboard}
                <Icon name="arrow_right" size={16} />
              </button>
            </Link>
          ) : (
            <a href="#desktop" style={{ textDecoration: "none" }}>
              <button type="button" className="aurora-btn aurora-btn-lg">
                <Icon name="download" size={16} />
                {t.landing.cta_install}
              </button>
            </a>
          )}
          <a
            href="#video"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontSize: 15,
              fontWeight: 500,
              color: "var(--aurora-fg2)",
              textDecoration: "none",
              padding: "8px 4px",
              transition: "color 150ms ease",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = "var(--aurora-accent)")}
            onMouseLeave={(e) => (e.currentTarget.style.color = "var(--aurora-fg2)")}
          >
            <Icon name="play" size={14} />
            <span>{t.landing.cta_video}</span>
          </a>
        </div>
      </div>

      {/* Sculptural macOS Product Stage — authentic live Memento interface */}
      <div
        style={{
          marginTop: "clamp(36px, 4.8vw, 56px)",
          borderRadius: 20,
          overflow: "hidden",
          background: "var(--aurora-surface-solid)",
          border: "1px solid var(--aurora-border-strong)",
          boxShadow: "0 32px 84px -30px rgba(15, 12, 34, 0.24), 0 4px 16px -4px rgba(15, 12, 34, 0.08)",
        }}
      >
        {/* Window Top Chrome + Connected Segmented Switcher */}
        <div
          className="px-3.5 py-2.5 sm:px-5"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            borderBottom: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-mute)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 14, minWidth: 0, maxWidth: "100%" }}>
            {/* Window traffic lights */}
            <div className="hidden sm:flex" style={{ alignItems: "center", gap: 6, flexShrink: 0 }} aria-hidden="true">
              <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#FF5F56" }} />
              <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#FFBD2E" }} />
              <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#27C93F" }} />
            </div>

            {/* Connected segmented control — 2x2 on phones so all 4 tabs stay visible */}
            <div
              role="tablist"
              aria-label="Product showcase views"
              className="grid grid-cols-2 w-full sm:w-auto sm:inline-flex items-center"
              style={{
                padding: 3,
                borderRadius: 10,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                gap: 2,
              }}
            >
              {(Object.keys(views) as StageViewKey[]).map((key) => {
                const active = view === key;
                return (
                  <button
                    key={key}
                    role="tab"
                    aria-selected={active}
                    type="button"
                    onClick={() => setView(key)}
                    style={{
                      padding: "6px 12px",
                      borderRadius: 7,
                      border: 0,
                      background: active ? "var(--aurora-surface-solid)" : "transparent",
                      color: active ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                      fontSize: 12.5,
                      fontWeight: active ? 600 : 500,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      textAlign: "center",
                      boxShadow: active ? "0 1px 3px rgba(15, 12, 34, 0.08)" : "none",
                      transition: "background-color 160ms ease, color 160ms ease",
                    }}
                  >
                    {views[key].label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Live telemetry or brand row */}
          {stats ? (
            <div
              className="hidden md:flex"
              style={{
                alignItems: "center",
                gap: "4px 12px",
                fontSize: 13,
                color: "var(--aurora-fg3)",
                fontVariantNumeric: "tabular-nums",
                flexWrap: "wrap",
              }}
            >
              <span style={{ whiteSpace: "nowrap" }}>
                <strong style={{ color: "var(--aurora-fg1)", fontWeight: 600 }}>{stats.total_documents.toLocaleString()}</strong>{" "}
                {t.landing.stats_files}
              </span>
              <span style={{ color: "var(--aurora-fg5)" }}>·</span>
              <span style={{ whiteSpace: "nowrap" }}>
                <strong style={{ color: "var(--aurora-fg1)", fontWeight: 600 }}>{stats.total_devices.toLocaleString()}</strong>{" "}
                {t.landing.stats_devices}
              </span>
              <span style={{ color: "var(--aurora-fg5)" }}>·</span>
              <span style={{ whiteSpace: "nowrap" }}>
                <strong style={{ color: "var(--aurora-fg1)", fontWeight: 600 }}>{stats.total_messages.toLocaleString()}</strong>{" "}
                {t.landing.stats_messages}
              </span>
            </div>
          ) : (
            <div className="hidden md:flex" style={{ alignItems: "center", gap: 10 }}>
              {(["claude_code", "antigravity", "codex", "workbuddy", "gemini", "cursor"] as const).map((id) => (
                <BrandMark key={id} id={id} size={15} colored />
              ))}
            </div>
          )}
        </div>

        {/* Real Product Screenshot Viewport */}
        <div
          style={{
            position: "relative",
            width: "100%",
            aspectRatio: "16 / 10",
            background: "#0B0A12",
            overflow: "hidden",
          }}
        >
          <img
            src={current.image}
            alt={current.alt}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              objectPosition: "top center",
              display: "block",
            }}
          />
        </div>

        {/* Concise caption bar */}
        <div
          className="px-4 py-3 sm:px-5"
          style={{
            borderTop: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-solid)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <p style={{ margin: 0, fontSize: 13.5, color: "var(--aurora-fg2)", lineHeight: 1.55 }}>
            {current.caption}
          </p>
        </div>
      </div>
    </section>
  );
}
