"use client";

import { useI18n } from "@/lib/i18n";
import { BrandMark } from "@/components/aurora/BrandMark";

export const SUPPORTED_TOOLS = [
  {
    id: "claude_code",
    name: "Claude Code",
    zhContent: "会话采集 · 跨机原样续接 · 双向改名 · MCP · 技能自动写入",
    enContent: "Session sync · cross-device resume · two-way rename · MCP · auto skills",
    format: "JSONL / Markdown / MCP",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    zhContent: "ACP 实时流式操控 · 完整对话流 · 实施计划 · 会话快照 · MCP",
    enContent: "Live ACP streaming · full transcripts · plans · snapshots · MCP",
    format: "ACP / JSONL / Markdown",
  },
  {
    id: "codex",
    name: "Codex",
    zhContent: "会话采集 · 跨机原样续接 · 双向改名 · 执行计划 · 技能与 MCP",
    enContent: "Session sync · cross-device resume · two-way rename · plans · skills",
    format: "JSONL / TOML / SQLite",
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    zhContent: "本地 ACP 网关操控 · 跨机原样续接 · 多模态文档与音视频产物",
    enContent: "Local ACP gateway · cross-device resume · multimodal docs & media",
    format: "ACP / JSONL / Media",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    zhContent: "内置 ACP 实时操控 · 终端会话联动 · 个人画像写入 GEMINI.md",
    enContent: "Built-in ACP control · CLI session orchestration · GEMINI.md persona",
    format: "ACP / Markdown",
  },
  {
    id: "opencode",
    name: "OpenCode",
    zhContent: "内置 ACP 实时操控 · 多模型编程会话统一调度与记忆召回",
    enContent: "Built-in ACP control · multi-model coding orchestration & memory recall",
    format: "ACP / JSON-RPC",
  },
  {
    id: "kiro",
    name: "Kiro",
    zhContent: "内置 ACP 实时操控 · Spec 驱动研发流程统一接入工作台",
    enContent: "Built-in ACP control · spec-driven engineering sessions in one workbench",
    format: "ACP / JSON-RPC",
  },
  {
    id: "copilot",
    name: "Copilot CLI",
    zhContent: "内置 ACP 实时操控 · GitHub 命令行智能体跨设备远程调度",
    enContent: "Built-in ACP control · remote cross-device GitHub CLI agent dispatch",
    format: "ACP / JSON-RPC",
  },
  {
    id: "cursor",
    name: "Cursor",
    zhContent: "对话历史采集 · 技能规则同步 · MCP 长期记忆直连",
    enContent: "Conversation history · project rules · live MCP memory link",
    format: "JSONL / Markdown / MCP",
  },
  {
    id: "obsidian",
    name: "Obsidian",
    zhContent: "个人知识库全部 Vault 的 Markdown 笔记增量语义索引",
    enContent: "Incremental semantic indexing across every local Obsidian vault",
    format: "Markdown",
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    zhContent: "会话记录 · 身份配置 · 技能沉淀与长期画像写入",
    enContent: "Session logs · identity config · skills & resident persona sync",
    format: "JSONL / Markdown",
  },
  {
    id: "hermes",
    name: "Hermes",
    zhContent: "会话上下文 · 角色设定 SOUL.md 同步 · CLI 历史采集",
    enContent: "Session context · SOUL.md persona sync · CLI history capture",
    format: "JSON / Markdown / SQLite",
  },
  {
    id: "windsurf",
    name: "Windsurf",
    zhContent: "Cascade 对话历史与项目规则文件自动归档",
    enContent: "Cascade conversation history & project rule archiving",
    format: "JSON / Markdown",
  },
  {
    id: "vscode",
    name: "VS Code",
    zhContent: "Cline / Roo Code 任务历史 · 工作区设置与编码规范",
    enContent: "Cline / Roo Code task history · workspace config & coding rules",
    format: "JSON / Markdown",
  },
] as const;

export function ToolMatrix() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  return (
    <section
      id="tools"
      style={{ padding: "56px 20px", maxWidth: 1120, margin: "0 auto" }}
    >
      <div style={{ maxWidth: 680, marginBottom: 28 }}>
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
          {t.landing.tools_title}
        </h2>
        <p style={{ margin: "10px 0 0", fontSize: 15, color: "var(--aurora-fg3)", lineHeight: 1.55 }}>
          {t.landing.tools_sub}
        </p>
      </div>

      <div
        className="aurora-glass-panel"
        style={{
          borderRadius: 18,
          overflow: "hidden",
        }}
      >
        <div
          className="hidden sm:grid"
          style={{
            gridTemplateColumns: "180px 1fr 220px",
            padding: "11px 18px",
            borderBottom: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-mute)",
            fontSize: 12.5,
            fontWeight: 600,
            color: "var(--aurora-fg3)",
          }}
        >
          <span>{t.landing.tools_col_name}</span>
          <span>{t.landing.tools_col_content}</span>
          <span>{t.landing.tools_col_format}</span>
        </div>
        {SUPPORTED_TOOLS.map((tool, i) => (
          <div
            key={tool.id}
            className="grid grid-cols-1 sm:grid-cols-[180px_1fr_220px] hover:bg-[var(--aurora-chip)] transition-colors duration-150"
            style={{
              padding: "13px 18px",
              gap: 8,
              borderBottom: i === SUPPORTED_TOOLS.length - 1 ? "none" : "1px solid var(--aurora-border)",
              alignItems: "center",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  background: "var(--aurora-bg)",
                  border: "1px solid var(--aurora-border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <BrandMark id={tool.id} size={16} colored />
              </div>
              <span style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.01em" }}>
                {tool.name}
              </span>
            </div>
            <span style={{ fontSize: 13.5, color: "var(--aurora-fg2)" }}>
              {isEn ? tool.enContent : tool.zhContent}
            </span>
            <span
              style={{
                fontSize: 12.5,
                color: "var(--aurora-fg4)",
                fontFamily: "var(--font-mono)",
              }}
            >
              {tool.format}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
