export interface SupportedToolItem {
  readonly id: string;
  readonly name: string;
  readonly zhContent: string;
  readonly enContent: string;
  readonly format: string;
}

export const SUPPORTED_TOOLS: readonly SupportedToolItem[] = [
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
    zhContent: "内置 ACP 实时操控 · 终端会话联动 · 画像写入 GEMINI.md",
    enContent: "Built-in ACP control · CLI orchestration · GEMINI.md persona",
    format: "ACP / Markdown",
  },
  {
    id: "opencode",
    name: "OpenCode",
    zhContent: "内置 ACP 实时操控 · 多模型编程会话统一调度与召回",
    enContent: "Built-in ACP control · multi-model coding orchestration",
    format: "ACP / JSON-RPC",
  },
  {
    id: "kiro",
    name: "Kiro",
    zhContent: "内置 ACP 实时操控 · Spec 驱动研发流程统一接入",
    enContent: "Built-in ACP control · spec-driven engineering sessions",
    format: "ACP / JSON-RPC",
  },
  {
    id: "copilot",
    name: "Copilot CLI",
    zhContent: "内置 ACP 实时操控 · GitHub 命令行智能体跨机调度",
    enContent: "Built-in ACP control · cross-device GitHub CLI dispatch",
    format: "ACP / JSON-RPC",
  },
  {
    id: "cursor",
    name: "Cursor",
    zhContent: "对话历史采集 · 技能规则同步 · MCP 长期记忆直连",
    enContent: "Conversation history · project rules · live MCP memory",
    format: "JSONL / Markdown / MCP",
  },
  {
    id: "obsidian",
    name: "Obsidian",
    zhContent: "个人知识库全部 Vault 的 Markdown 笔记增量索引",
    enContent: "Incremental semantic indexing across every Obsidian vault",
    format: "Markdown",
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    zhContent: "会话记录 · 身份配置 · 技能沉淀与长期画像写入",
    enContent: "Session logs · identity config · skills & persona sync",
    format: "JSONL / Markdown",
  },
  {
    id: "hermes",
    name: "Hermes",
    zhContent: "会话上下文 · 角色设定 SOUL.md 同步 · CLI 历史采集",
    enContent: "Session context · SOUL.md persona sync · CLI history",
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
    enContent: "Cline / Roo Code task history · workspace coding rules",
    format: "JSON / Markdown",
  },
] as const;
