"use client";

import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";

type IconName = Parameters<typeof Icon>[0]["name"];

export function Features() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";

  const standaloneBullets = isEn
    ? [
        "Bundled PostgreSQL 16 + pgvector + auto local MCP — double-click and run",
        "Pair iOS & Android via QR code, or connect Claude, ChatGPT & Gemini over OAuth 2.1 Remote MCP",
        "Preview & selectively import 100MB+ ChatGPT, Claude & Google Takeout exports (skipping heavy media)",
        "Track independent Gemini CLI / Antigravity / Codex quotas with encrypted web-managed API keys",
      ]
    : [
        "内置 PostgreSQL 16 + pgvector 与本机 MCP 自动配置，双击即跑零门槛",
        "手机扫码直连本机单机，并支持 OAuth 2.1 远程 MCP 连接 Claude、ChatGPT 与 Google Gemini",
        "百兆级 ChatGPT / Claude / Google Takeout 官方导出包跳过附件预览导入，历史记忆零丢失",
        "独立追踪 Gemini CLI、Antigravity 与 Codex 实时额度，支持网页端加密托管密钥随时切服务版",
      ];

  const evolveBullets = isEn
    ? [
        "BGE-M3 vectors + bilingual FTS + online Rerank across coding agents & imported cloud chats",
        "Nightly dreaming distills Skills into ~/.claude/skills & ~/.agents/skills with pitfall guardrails",
        "CODE / BUSINESS / USER Living Blueprints + weekly regression scoring across 17+ AI tools",
      ]
    : [
        "BGE-M3 向量叠加中英文全文与在线重排（Rerank），贯通编程智能体与云端聊天记录",
        "每晚自动复盘提炼 Skills 写入本地工具目录，避坑规则动手前经 MCP 主动提醒",
        "自动维护代码、业务与个人三位一体蓝图，每周量化追踪跨 17+ 工具的学过不再犯走势",
      ];

  const capabilities: { icon: IconName; title: string; desc: string }[] = [
    { icon: "zap", title: t.landing.f2_title, desc: t.landing.f2_desc },
    { icon: "user", title: t.landing.f3_title, desc: t.landing.f3_desc },
    { icon: "sparkles", title: t.landing.f4_title, desc: t.landing.f4_desc },
    { icon: "inbox", title: t.landing.f5_title, desc: t.landing.f5_desc },
    { icon: "layers", title: t.landing.f7_title, desc: t.landing.f7_desc },
    { icon: "lock", title: t.landing.f9_title, desc: t.landing.f9_desc },
  ];

  return (
    <section
      id="features"
      style={{
        padding: "clamp(64px, 8vw, 96px) 20px",
        maxWidth: 1160,
        margin: "0 auto",
      }}
    >
      {/* Section Header */}
      <div style={{ maxWidth: 680, marginBottom: "clamp(40px, 5vw, 56px)" }}>
        <h2
          style={{
            margin: 0,
            fontSize: "clamp(26px, 3.6vw, 38px)",
            fontWeight: 700,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.035em",
            lineHeight: 1.15,
          }}
        >
          {t.landing.features_title}
        </h2>
        <p
          style={{
            margin: "12px 0 0",
            fontSize: 16,
            color: "var(--aurora-fg3)",
            lineHeight: 1.55,
          }}
        >
          {t.landing.features_sub}
        </p>
      </div>

      {/* Editorial Story 1: Text Left + Desktop & Floating Mobile Composite Right */}
      <div
        className="grid grid-cols-1 lg:grid-cols-12 items-center"
        style={{ gap: "clamp(28px, 4vw, 48px)", marginBottom: "clamp(56px, 7vw, 88px)" }}
      >
        <div className="lg:col-span-5" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <h3
            style={{
              margin: 0,
              fontSize: "clamp(22px, 2.5vw, 28px)",
              fontWeight: 700,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.03em",
              lineHeight: 1.22,
            }}
          >
            {t.landing.f1_title}
          </h3>
          <p style={{ margin: 0, fontSize: 15, color: "var(--aurora-fg3)", lineHeight: 1.62 }}>
            {t.landing.f1_desc}
          </p>
          <ul
            style={{
              margin: "4px 0 0",
              padding: 0,
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            {standaloneBullets.map((item) => (
              <li
                key={item}
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  fontSize: 14,
                  color: "var(--aurora-fg2)",
                  lineHeight: 1.55,
                }}
              >
                <Icon
                  name="check"
                  size={15}
                  style={{ color: "var(--aurora-accent)", marginTop: 3, flexShrink: 0 }}
                />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="lg:col-span-7" style={{ position: "relative" }}>
          <div
            style={{
              borderRadius: 18,
              overflow: "hidden",
              border: "1px solid var(--aurora-border-strong)",
              background: "var(--aurora-surface-solid)",
              boxShadow: "0 24px 64px -26px rgba(0, 0, 0, 0.22)",
            }}
          >
            <img
              src="/landing/shot-devices.webp"
              alt={isEn ? "Memento multi-device console" : "Memento 多设备采集与在线调度实景"}
              loading="lazy"
              style={{ width: "100%", height: "auto", display: "block" }}
            />
          </div>
          {/* Floating iPhone frame anchored cleanly at bottom-right on sm+ screens */}
          <div
            className="hidden sm:block"
            style={{
              position: "absolute",
              right: -12,
              bottom: -20,
              width: "30%",
              maxWidth: 196,
              borderRadius: 22,
              padding: 5,
              background: "#1C1C1E",
              border: "1px solid rgba(255, 255, 255, 0.16)",
              boxShadow: "0 24px 48px -12px rgba(0, 0, 0, 0.45)",
            }}
          >
            <img
              src="/landing/shot-mobile-persona.webp"
              alt={isEn ? "Memento iOS app with Dynamic Island" : "Memento iOS 移动端与灵动岛实景"}
              loading="lazy"
              style={{
                width: "100%",
                height: "auto",
                display: "block",
                borderRadius: 17,
              }}
            />
          </div>
        </div>
      </div>

      {/* Editorial Story 2 (Alternating): Visual Left + Text Right */}
      <div
        className="grid grid-cols-1 lg:grid-cols-12 items-center"
        style={{ gap: "clamp(28px, 4vw, 48px)", marginBottom: "clamp(56px, 7vw, 80px)" }}
      >
        <div className="lg:col-span-7 order-2 lg:order-1">
          <div
            style={{
              borderRadius: 18,
              overflow: "hidden",
              border: "1px solid var(--aurora-border-strong)",
              background: "var(--aurora-surface-solid)",
              boxShadow: "0 24px 64px -26px rgba(0, 0, 0, 0.22)",
            }}
          >
            <img
              src="/landing/shot-health.webp"
              alt={isEn ? "Memento self-evolution health metrics" : "Memento 自进化健康总览与学过不再犯评测实景"}
              loading="lazy"
              style={{ width: "100%", height: "auto", display: "block" }}
            />
          </div>
        </div>

        <div className="lg:col-span-5 order-1 lg:order-2" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <h3
            style={{
              margin: 0,
              fontSize: "clamp(22px, 2.5vw, 28px)",
              fontWeight: 700,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.03em",
              lineHeight: 1.22,
            }}
          >
            {t.landing.f8_title}
          </h3>
          <p style={{ margin: 0, fontSize: 15, color: "var(--aurora-fg3)", lineHeight: 1.62 }}>
            {t.landing.f8_desc}
          </p>
          <ul
            style={{
              margin: "4px 0 0",
              padding: 0,
              listStyle: "none",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            {evolveBullets.map((item) => (
              <li
                key={item}
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  fontSize: 14,
                  color: "var(--aurora-fg2)",
                  lineHeight: 1.55,
                }}
              >
                <Icon
                  name="check"
                  size={15}
                  style={{ color: "var(--aurora-accent)", marginTop: 3, flexShrink: 0 }}
                />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* Crisp 6-Capability Hairline Ledger — open, scannable, zero heavy boxes */}
      <div
        className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3"
        style={{
          gap: "28px 32px",
          paddingTop: 36,
          borderTop: "1px solid var(--aurora-border)",
        }}
      >
        {capabilities.map((c) => (
          <div key={c.title} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  background: "var(--aurora-accent-soft)",
                  color: "var(--aurora-accent)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <Icon name={c.icon} size={15} />
              </span>
              <h3
                style={{
                  margin: 0,
                  fontSize: 15.5,
                  fontWeight: 600,
                  color: "var(--aurora-fg1)",
                  letterSpacing: "-0.015em",
                }}
              >
                {c.title}
              </h3>
            </div>
            <p
              style={{
                margin: 0,
                fontSize: 14,
                color: "var(--aurora-fg3)",
                lineHeight: 1.6,
              }}
            >
              {c.desc}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}
