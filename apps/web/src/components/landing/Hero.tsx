"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, type PublicStats } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useI18n, type Locale } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";

type StageScenario = "recall" | "dispatch" | "evolve";

interface ScenarioItem {
  label: string;
  device: string;
  agent: "claude_code" | "antigravity" | "codex";
  agentName: string;
  prompt: string;
  trace: string[];
  answer: string;
  meta: string;
}

const SCENARIOS_BY_LOCALE: Record<Locale, Record<StageScenario, ScenarioItem>> = {
  "zh-CN": {
    recall: {
      label: "跨工具记忆召回",
      device: "Mac Studio",
      agent: "claude_code",
      agentName: "Claude Code",
      prompt: "汇总上周在 Cursor 和 Antigravity 里定下来的数据库连接池与索引方案",
      trace: [
        "memory_context(\"memento\") -> 命中 6 条历史对话、2 份活体蓝图与架构计划",
        "memory_check_rule + rerank -> 载入 4 条性能铁律与历史避坑记录",
      ],
      answer: "已对齐三端记录：连接池上限固定为 20，日历查询走 conversation_messages 真实消息部分索引（耗时从 806ms 降至 1.2ms），核心画像响应走 Redis 缓存。",
      meta: "BGE-M3 + 全文 + 在线重排 · 47ms",
    },
    dispatch: {
      label: "跨机 Worktree 派活",
      device: "Windows 工作站",
      agent: "codex",
      agentName: "Codex",
      prompt: "在 Windows 工作站新建独立 Worktree 分支跑完单机模式测试并回传 Diff",
      trace: [
        "device_dispatch(\"DESKTOP-WIN\", worktree=\"feat/standalone-check\") -> WebSocket 直连已建立",
        "run_tests -> 48 / 48 用例通过，单机 pgvector 初始化与扫码配对校验正常",
      ],
      answer: "Windows 端独立 Worktree 构建与单机数据库测试全部通过，分栏 Git Diff 与日志已同步至工作台，可直接在手机端或桌面端审阅合并。",
      meta: "Worktree 隔离 · 端到端实时流式回传",
    },
    evolve: {
      label: "夜间自进化沉淀",
      device: "全设备同步",
      agent: "antigravity",
      agentName: "Antigravity",
      prompt: "回顾今日排障过程，把重复踩坑固化为可复用技能和规则",
      trace: [
        "dreaming_consolidate -> 提炼 3 条新观察并压缩 18 条陈旧碎片",
        "skill_sync -> 生成发布验收 Skill 并同步写入 ~/.claude/skills 与 ~/.agents/skills",
      ],
      answer: "已完成夜间认知固化：新增 1 份可执行发布技能，更新 2 条常驻沟通与工程规则，并已通过增量同步下发至全部在线终端。",
      meta: "23:30 昼夜节律自动归档",
    },
  },
  "en-US": {
    recall: {
      label: "Cross-Tool Recall",
      device: "Mac Studio",
      agent: "claude_code",
      agentName: "Claude Code",
      prompt: "Summarize the Postgres pooling and partial index plan we finalized in Cursor and Antigravity last week",
      trace: [
        "memory_context(\"memento\") -> 6 prior threads, 2 Living Blueprints & plans matched",
        "memory_check_rule + rerank -> loaded 4 performance rules and pitfall guards",
      ],
      answer: "Aligned across all three tools: pool cap stays at 20, calendar stats hit the conversation_messages partial index (806ms -> 1.2ms), and core persona lookups read from Redis cache.",
      meta: "BGE-M3 + FTS + Online Rerank · 47ms",
    },
    dispatch: {
      label: "Cross-Device Worktree",
      device: "Windows Workstation",
      agent: "codex",
      agentName: "Codex",
      prompt: "Spin up an isolated Git Worktree on the Windows workstation, run the standalone suite, and return the diff",
      trace: [
        "device_dispatch(\"DESKTOP-WIN\", worktree=\"feat/standalone-check\") -> WebSocket linked",
        "run_tests -> 48 / 48 passed, embedded pgvector init & mobile QR pairing verified",
      ],
      answer: "Standalone database tests and packaging checks passed in the isolated Worktree. Side-by-side Git Diff and logs are ready to review on desktop or mobile.",
      meta: "Isolated Worktree · Live Stream",
    },
    evolve: {
      label: "Nightly Self-Evolution",
      device: "All Devices",
      agent: "antigravity",
      agentName: "Antigravity",
      prompt: "Review today's debugging sessions and distill recurring fixes into reusable skills and guardrails",
      trace: [
        "dreaming_consolidate -> distilled 3 observations, compacted 18 stale fragments",
        "skill_sync -> shipped release skill to ~/.claude/skills and ~/.agents/skills",
      ],
      answer: "Nightly consolidation complete: published 1 reusable release skill, updated 2 resident engineering rules, and synced incrementally to every online device.",
      meta: "23:30 Circadian Archive",
    },
  },
};

export function Hero() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const { token, loading } = useAuth();
  const [stats, setStats] = useState<PublicStats | null>(null);
  const [scenario, setScenario] = useState<StageScenario>("recall");

  useEffect(() => {
    api.getPublicStats().then(setStats).catch(() => {});
  }, []);

  const scenarios = SCENARIOS_BY_LOCALE[locale] ?? SCENARIOS_BY_LOCALE["zh-CN"];
  const current = scenarios[scenario];

  const connectedAgents = isEn
    ? [
        { id: "claude_code", name: "Claude Code", state: "MCP Ready" },
        { id: "antigravity", name: "Antigravity", state: "ACP Live" },
        { id: "codex", name: "Codex", state: "Synced" },
        { id: "workbuddy", name: "WorkBuddy", state: "ACP Gateway" },
        { id: "gemini", name: "Gemini CLI", state: "Built-in ACP" },
      ]
    : [
        { id: "claude_code", name: "Claude Code", state: "MCP 已连接" },
        { id: "antigravity", name: "Antigravity", state: "ACP 实时" },
        { id: "codex", name: "Codex", state: "跨机续接" },
        { id: "workbuddy", name: "WorkBuddy", state: "ACP 网关" },
        { id: "gemini", name: "Gemini CLI", state: "内置 ACP" },
      ];

  return (
    <section
      style={{
        padding: "clamp(40px, 6vw, 72px) 20px 36px",
        maxWidth: 1120,
        margin: "0 auto",
      }}
    >
      {/* Centered editorial opening headline — zero decorative eyebrow chips */}
      <div style={{ textAlign: "center", maxWidth: 780, margin: "0 auto" }}>
        <h1
          style={{
            margin: 0,
            fontSize: "clamp(28px, 4.7vw, 52px)",
            fontWeight: 700,
            letterSpacing: "-0.036em",
            lineHeight: 1.14,
            color: "var(--aurora-fg1)",
            textWrap: "balance",
          }}
        >
          {t.landing.hero_title === "给你的 AI 工具建个共享大脑与全能工作台" ? (
            <>
              <span style={{ display: "inline-block" }}>给你的 AI 工具建个</span>
              <span style={{ display: "inline-block" }}>共享大脑与全能工作台</span>
            </>
          ) : (
            t.landing.hero_title
          )}
        </h1>
        <p
          style={{
            margin: "18px auto 28px",
            fontSize: "clamp(14.5px, 1.75vw, 16.5px)",
            color: "var(--aurora-fg3)",
            letterSpacing: "-0.01em",
            lineHeight: 1.62,
            maxWidth: 660,
            textWrap: "balance",
          }}
        >
          {t.landing.hero_sub}
        </p>

        {/* Primary CTA + Watch 3-min Video + Free Download */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "12px 18px",
            flexWrap: "wrap",
          }}
        >
          {!loading && (
            <Link href={token ? "/ask" : "/auth/login"} style={{ textDecoration: "none" }}>
              <button type="button" className="aurora-btn aurora-btn-lg">
                {token ? t.landing.cta_dashboard : t.landing.cta_login}
                <Icon name="arrow_right" size={15} />
              </button>
            </Link>
          )}
          <a
            href="#video"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontSize: 14,
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              background: "var(--aurora-surface-solid)",
              border: "1px solid var(--aurora-border-strong)",
              borderRadius: 11,
              textDecoration: "none",
              padding: "10px 16px",
              transition: "border-color 150ms ease, color 150ms ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = "var(--aurora-accent)";
              e.currentTarget.style.borderColor = "var(--aurora-accent)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color = "var(--aurora-fg1)";
              e.currentTarget.style.borderColor = "var(--aurora-border-strong)";
            }}
          >
            <Icon name="play" size={13.5} />
            <span>{t.landing.cta_video}</span>
          </a>
          <a
            href="#desktop"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 14,
              fontWeight: 500,
              color: "var(--aurora-fg2)",
              textDecoration: "none",
              padding: "8px 4px",
              transition: "color 150ms ease",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = "var(--aurora-accent)")}
            onMouseLeave={(e) => (e.currentTarget.style.color = "var(--aurora-fg2)")}
          >
            <Icon name="download" size={14} />
            <span>{t.landing.cta_install}</span>
          </a>
        </div>
      </div>

      {/* Interactive Product Stage — frosted container anchoring the opening viewport */}
      <div
        className="aurora-glass-panel"
        style={{
          marginTop: "clamp(32px, 4.5vw, 48px)",
          borderRadius: 18,
          overflow: "hidden",
        }}
      >
        {/* Stage Header Chrome */}
        <div
          className="px-3 py-3 sm:px-[18px]"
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
          <div className="no-scrollbar flex items-center gap-1 sm:gap-1.5 overflow-x-auto max-w-full flex-nowrap">
            {(Object.keys(scenarios) as StageScenario[]).map((key) => {
              const active = scenario === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setScenario(key)}
                  className="px-2 py-1.5 sm:px-2.5 text-[11.5px] sm:text-[12.5px]"
                  style={{
                    borderRadius: 8,
                    border: active ? "1px solid var(--aurora-border-strong)" : "1px solid transparent",
                    background: active ? "var(--aurora-surface-solid)" : "transparent",
                    color: active ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                    fontWeight: active ? 600 : 500,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    transition: "background-color 150ms ease, color 150ms ease, border-color 150ms ease",
                  }}
                >
                  {scenarios[key].label}
                </button>
              );
            })}
          </div>

          {/* Real live instance telemetry integrated cleanly into the console header */}
          {stats ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px 12px",
                fontSize: 12.5,
                color: "var(--aurora-fg3)",
                fontVariantNumeric: "tabular-nums",
                flexWrap: "wrap",
              }}
            >
              <span style={{ whiteSpace: "nowrap" }}>
                <strong style={{ color: "var(--aurora-fg1)", fontWeight: 600 }}>{stats.total_documents.toLocaleString()}</strong>{" "}
                {t.landing.stats_files}
              </span>
              <span className="hidden sm:inline" style={{ color: "var(--aurora-fg5)" }}>/</span>
              <span style={{ whiteSpace: "nowrap" }}>
                <strong style={{ color: "var(--aurora-fg1)", fontWeight: 600 }}>{stats.total_devices.toLocaleString()}</strong>{" "}
                {t.landing.stats_devices}
              </span>
              <span className="hidden sm:inline" style={{ color: "var(--aurora-fg5)" }}>/</span>
              <span style={{ whiteSpace: "nowrap" }}>
                <strong style={{ color: "var(--aurora-fg1)", fontWeight: 600 }}>{stats.total_messages.toLocaleString()}</strong>{" "}
                {t.landing.stats_messages}
              </span>
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {(["claude_code", "codex", "antigravity", "workbuddy", "gemini", "cursor"] as const).map((id) => (
                <BrandMark key={id} id={id} size={15} colored />
              ))}
            </div>
          )}
        </div>

        {/* Stage Body — 2-column architectural workspace preview */}
        <div className="grid grid-cols-1 md:grid-cols-[248px_1fr]">
          {/* Left Context Rail */}
          <div
            className="border-b md:border-b-0 md:border-r"
            style={{
              borderColor: "var(--aurora-border)",
              padding: "18px 16px",
              display: "flex",
              flexDirection: "column",
              gap: 16,
              background: "var(--aurora-surface-mute)",
            }}
          >
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--aurora-fg3)", marginBottom: 10 }}>
                {isEn ? "Connected Agents" : "已接入智能体"}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {connectedAgents.map((item) => {
                  const isCurrent = item.id === current.agent;
                  return (
                    <div
                      key={item.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "7px 10px",
                        borderRadius: 8,
                        background: isCurrent ? "var(--aurora-surface-solid)" : "transparent",
                        border: isCurrent ? "1px solid var(--aurora-border-strong)" : "1px solid transparent",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: isCurrent ? 600 : 500, color: "var(--aurora-fg1)" }}>
                        <BrandMark id={item.id} size={14} colored />
                        {item.name}
                      </span>
                      <span style={{ fontSize: 11.5, color: isCurrent ? "var(--aurora-accent)" : "var(--aurora-fg4)", whiteSpace: "nowrap" }}>
                        {item.state}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div style={{ paddingTop: 12, borderTop: "1px solid var(--aurora-border)", fontSize: 12.5, color: "var(--aurora-fg3)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span>{isEn ? "Target Device" : "执行终端"}</span>
              <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{current.device}</span>
            </div>
          </div>

          {/* Right Conversation & Recall Stage */}
          <div style={{ padding: "20px 22px", display: "flex", flexDirection: "column", gap: 14, textAlign: "left", minWidth: 0 }}>
            {/* User prompt bubble */}
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <div
                style={{
                  background: "var(--aurora-accent-soft)",
                  color: "var(--aurora-fg1)",
                  padding: "10px 14px",
                  borderRadius: 12,
                  fontSize: 14,
                  lineHeight: 1.55,
                  maxWidth: "88%",
                }}
              >
                {current.prompt}
              </div>
            </div>

            {/* Thinking / MCP recall trace */}
            <div
              style={{
                borderRadius: 10,
                border: "1px solid var(--aurora-border)",
                background: "var(--aurora-thinking-bg)",
                padding: "10px 14px",
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 12.5 }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--aurora-fg2)" }}>
                  <BrandMark id={current.agent} size={13} colored />
                  {current.agentName} · {isEn ? "Cognitive Context Injected" : "认知上下文已注入"}
                </span>
                <span style={{ color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                  {current.meta}
                </span>
              </div>
              {current.trace.map((line) => (
                <div
                  key={line}
                  style={{
                    fontSize: 12.5,
                    fontFamily: "var(--font-mono)",
                    color: "var(--aurora-fg3)",
                    lineHeight: 1.5,
                    overflowWrap: "anywhere",
                  }}
                >
                  {line}
                </div>
              ))}
            </div>

            {/* Assistant reply */}
            <div style={{ fontSize: 14, lineHeight: 1.65, color: "var(--aurora-fg1)" }}>
              {current.answer}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
