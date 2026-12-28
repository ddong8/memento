export type ToolTier = "flagship" | "desktop_cloud" | "ecosystem";

export interface SupportedToolItem {
  readonly id: string;
  readonly name: string;
  readonly zhContent: string;
  readonly enContent: string;
  readonly format: string;
  readonly tier?: ToolTier;
}

export const SUPPORTED_TOOLS: readonly SupportedToolItem[] = [
  {
    id: "claude_code",
    name: "Claude Code",
    zhContent: "会话采集 · 跨机原样续接 · 双向改名 · MCP · 技能自动写入",
    enContent: "Session sync · cross-device resume · two-way rename · MCP · auto skills",
    format: "JSONL / Markdown / MCP",
    tier: "flagship",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    zhContent: "ACP 实时流式操控 · 完整对话流 · 实施计划 · 会话快照 · MCP",
    enContent: "Live ACP streaming · full transcripts · plans · snapshots · MCP",
    format: "ACP / JSONL / Markdown",
    tier: "flagship",
  },
  {
    id: "codex",
    name: "Codex",
    zhContent: "会话采集 · 跨机原样续接 · 双向改名 · 执行计划 · 技能与 MCP",
    enContent: "Session sync · cross-device resume · two-way rename · plans · skills",
    format: "JSONL / TOML / SQLite",
    tier: "flagship",
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    zhContent: "本地 ACP 网关操控 · 跨机原样续接 · 多模态文档与音视频产物",
    enContent: "Local ACP gateway · cross-device resume · multimodal docs & media",
    format: "ACP / JSONL / Media",
    tier: "flagship",
  },
  {
    id: "claude_desktop",
    name: "Claude Desktop",
    zhContent: "本机 MCP 自动配置 · 云端远程 MCP (OAuth 2.1) · 对话一键归档与官方导出预览导入",
    enContent: "Auto local MCP · remote Streamable HTTP MCP (OAuth 2.1) · one-click archive & export preview",
    format: "Remote MCP / OAuth 2.1",
    tier: "desktop_cloud",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    zhContent: "远程 MCP 开发者连接器 · 官方百兆 ZIP 跳附件预览导入 · 与 Codex 共享记忆",
    enContent: "Remote MCP connector · selective-ZIP official export import · shared memory with Codex",
    format: "Remote MCP / ZIP Import",
    tier: "desktop_cloud",
  },
  {
    id: "gemini_app",
    name: "Google Gemini",
    zhContent: "自定义连接应用远程 MCP · Google Takeout 官方记录去重导入 · 独立额度共享记忆",
    enContent: "Custom Connected Apps MCP · Google Takeout deduplicated import · shared memory on separate quota",
    format: "Remote MCP / Takeout",
    tier: "desktop_cloud",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    zhContent: "正式 ACP 协议远程操控 · 网页端加密托管密钥 · 独立额度监测与 MCP 自动注册",
    enContent: "Official ACP dispatch · encrypted web-managed API key · independent quota card & auto MCP",
    format: "ACP / MCP / API Key",
    tier: "ecosystem",
  },
  {
    id: "opencode",
    name: "OpenCode",
    zhContent: "内置 ACP 实时操控 · 多模型编程会话统一调度与召回",
    enContent: "Built-in ACP control · multi-model coding orchestration",
    format: "ACP / JSON-RPC",
    tier: "ecosystem",
  },
  {
    id: "kiro",
    name: "Kiro",
    zhContent: "内置 ACP 实时操控 · Spec 驱动研发流程统一接入",
    enContent: "Built-in ACP control · spec-driven engineering sessions",
    format: "ACP / JSON-RPC",
    tier: "ecosystem",
  },
  {
    id: "copilot",
    name: "Copilot CLI",
    zhContent: "内置 ACP 实时操控 · GitHub 命令行智能体跨机调度",
    enContent: "Built-in ACP control · cross-device GitHub CLI dispatch",
    format: "ACP / JSON-RPC",
    tier: "ecosystem",
  },
  {
    id: "cursor",
    name: "Cursor",
    zhContent: "本机 MCP 自动接入 · 对话历史采集 · 技能规则同步与记忆召回",
    enContent: "Auto local MCP · conversation history · synced project rules & live memory",
    format: "JSONL / Markdown / MCP",
    tier: "ecosystem",
  },
  {
    id: "obsidian",
    name: "Obsidian",
    zhContent: "个人知识库全部 Vault 的 Markdown 笔记增量索引",
    enContent: "Incremental semantic indexing across every Obsidian vault",
    format: "Markdown",
    tier: "ecosystem",
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    zhContent: "会话记录 · 身份配置 · 技能沉淀与长期画像写入",
    enContent: "Session logs · identity config · skills & persona sync",
    format: "JSONL / Markdown",
    tier: "ecosystem",
  },
  {
    id: "hermes",
    name: "Hermes",
    zhContent: "会话上下文 · 角色设定 SOUL.md 同步 · CLI 历史采集",
    enContent: "Session context · SOUL.md persona sync · CLI history",
    format: "JSON / Markdown / SQLite",
    tier: "ecosystem",
  },
  {
    id: "windsurf",
    name: "Windsurf",
    zhContent: "Cascade 对话历史与项目规则文件自动归档",
    enContent: "Cascade conversation history & project rule archiving",
    format: "JSON / Markdown",
    tier: "ecosystem",
  },
  {
    id: "vscode",
    name: "VS Code",
    zhContent: "Cline / Roo Code 任务历史 · 工作区设置与编码规范",
    enContent: "Cline / Roo Code task history · workspace coding rules",
    format: "JSON / Markdown",
    tier: "ecosystem",
  },
] as const;
