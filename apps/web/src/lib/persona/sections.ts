// The resident profile page's content helpers: splitting the profile into sections and back, draft diffs,
// rule priorities, privilege tiers and sandbox presets (split out of app/memory/persona/page.tsx).

export const TARGET_META: Record<string, { label: string; file: string; desc: string }> = {
  claude_code: { label: "Claude Code", file: "~/.claude/CLAUDE.md", desc: "Anthropic 官方终端 Agent" },
  antigravity: { label: "Antigravity / Gemini", file: "~/.gemini/GEMINI.md", desc: "Google DeepMind 编码助手" },
  codex: { label: "Codex", file: "~/.codex/AGENTS.md", desc: "OpenAI 智能体规范" },
  workbuddy: { label: "WorkBuddy", file: "~/.workbuddy/MEMORY.md", desc: "腾讯全场景智能体工作台" },
  openclaw: { label: "OpenClaw", file: "~/.openclaw/workspace/USER.md", desc: "开源智能体工作区" },
  hermes: { label: "Hermes", file: "~/.hermes/SOUL.md", desc: "多代理自进化中枢" },
  alma: { label: "Alma", file: "~/.config/alma/USER.md", desc: "多模型桌面 AI 客户端" },
};

export interface PersonaSection {
  title: string;
  dimension: "brain" | "communication" | "tech" | "execution" | "project";
  icon: "message" | "zap" | "devices" | "sparkles" | "check";
  accent: string;
  badge: string;
  items: string[];
}

export function parsePersonaSections(content: string | undefined): PersonaSection[] {
  if (!content) return [];
  const lines = content.split("\n");
  const rawSections: Array<{ title: string; items: string[] }> = [];
  let currentTitle = "核心准则";
  let currentItems: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("### ")) {
      if (currentItems.length > 0) {
        rawSections.push({ title: currentTitle, items: currentItems });
        currentItems = [];
      }
      currentTitle = trimmed.replace(/^###\s+/, "").trim();
    } else if (trimmed.startsWith("- ")) {
      currentItems.push(trimmed.replace(/^-\s+/, "").trim());
    }
  }
  if (currentItems.length > 0) {
    rawSections.push({ title: currentTitle, items: currentItems });
  }

  return rawSections.map((sec) => {
    let icon: PersonaSection["icon"] = "check";
    let accent = "var(--aurora-accent)";
    let badge = "通用准则";
    let dimension: PersonaSection["dimension"] = "execution";

    if (/沟通|回复|对话/i.test(sec.title)) {
      icon = "message";
      accent = "var(--aurora-info)";
      badge = "交互风格";
      dimension = "communication";
    } else if (/铁律|红线|避坑|规矩/i.test(sec.title)) {
      icon = "zap";
      accent = "var(--aurora-danger)";
      badge = "绝对红线";
      dimension = "brain";
    } else if (/技术|架构|性能|偏好/i.test(sec.title)) {
      icon = "devices";
      accent = "var(--aurora-warn)";
      badge = "工程规范";
      dimension = "tech";
    } else if (/项目|适用|memento/i.test(sec.title)) {
      icon = "sparkles";
      accent = "var(--aurora-accent)";
      badge = "项目专属";
      dimension = "project";
    } else if (/工作|方式|流程/i.test(sec.title)) {
      icon = "check";
      accent = "var(--aurora-success)";
      badge = "协作习惯";
      dimension = "execution";
    }
    return {
      title: sec.title,
      dimension,
      icon,
      accent,
      badge,
      items: sec.items,
    };
  });
}

export function assembleMarkdown(sections: PersonaSection[], originalContent?: string): string {
  const header = originalContent?.includes("## 关于我")
    ? "## 关于我（Memento 长期记忆）\n\n"
    : "";
  const parts = sections.map((sec) => {
    const itemsText = sec.items.map((it) => `- ${it}`).join("\n");
    return `### ${sec.title}\n${itemsText}`;
  });
  return header + parts.join("\n\n") + "\n";
}

export function bulletLines(text: string | undefined): string[] {
  return (text || "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "));
}

export function lineDiff(draft: string, published: string | undefined) {
  const before = new Set(bulletLines(published));
  const after = new Set(bulletLines(draft));
  return {
    added: [...after].filter((l) => !before.has(l)),
    removed: [...before].filter((l) => !after.has(l)),
  };
}

export function formatTime(iso: string | null | undefined): string {
  return iso
    ? new Date(iso).toLocaleString(undefined, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
}

export type RulePriority = "ALL" | "P0" | "P1" | "P2";

export function getRulePriority(ruleText: string, sectionDimension: string): "P0" | "P1" | "P2" {
  if (
    sectionDimension === "brain" ||
    /严禁|必须|铁律|不得|绝不|不要|不能|脱敏|重跑|备份|始终|红线|回滚|死循环/i.test(ruleText)
  ) {
    return "P0";
  }
  if (
    sectionDimension === "tech" ||
    /架构|性能|并发|流式|零停机|校验|缓存|对齐|pod|k8s|三位一体|生产|ci\/cd|dump|版本号/i.test(ruleText)
  ) {
    return "P1";
  }
  return "P2";
}

export interface PrivilegeTier {
  level: number;
  name: string;
  badge: string;
  desc: string;
  unlocked: boolean;
  capabilities: string[];
}

export const PRIVILEGE_TIERS: PrivilegeTier[] = [
  {
    level: 1,
    name: "初生认知核",
    badge: "基础底座",
    desc: "单端长效记忆注入，支持本地基础配置文件导出",
    unlocked: true,
    capabilities: ["单端系统 Prompt 注入", "基础习惯沉淀"],
  },
  {
    level: 2,
    name: "记忆同构体",
    badge: "上下文延伸",
    desc: "跨会话长时上下文对齐，支持跨天指令语义继承",
    unlocked: true,
    capabilities: ["跨会话记忆检索", "跨天上下文继承", "多轮意图防遗忘"],
  },
  {
    level: 3,
    name: "神经觉醒期",
    badge: "全域写入",
    desc: "全域 5 大智能体终端（Claude / Gemini / Codex / OpenClaw / Hermes）毫秒级热写入",
    unlocked: true,
    capabilities: ["5 端本地配置热覆盖", "多智能体身份同步", "环境感知自动切换"],
  },
  {
    level: 4,
    name: "避坑免疫体",
    badge: "智能防踩坑",
    desc: "历史 Bad Case 自动聚类分析，编码与发版前自动预警",
    unlocked: true,
    capabilities: ["踩坑案例聚类沉淀", "事前智能纠偏检查", "违规操作先知预警"],
  },
  {
    level: 5,
    name: "深度共生体",
    badge: "实时红线沙盒",
    desc: "Live Persona 实时沙盒心智实测，3D 数字孪生多模态拒止姿态与拟态发声",
    unlocked: true,
    capabilities: ["就地心智沙盒实测", "3D 视听多模态拒止", "毫秒级红线防御拦截"],
  },
  {
    level: 6,
    name: "架构共鸣体",
    badge: "算力协同",
    desc: "多 LLM 引擎并发调用与负载均衡，毫秒级降级熔断",
    unlocked: false,
    capabilities: ["多引擎并发竞速", "全链路流式响应", "热点缓存自适应保留"],
  },
  {
    level: 7,
    name: "自主演进核",
    badge: "无感进化",
    desc: "无需人工提炼，后台自动根据每日代码审查和采纳行为增量进化画像",
    unlocked: false,
    capabilities: ["端到端无感提炼", "自动版本增量 Bump", "双盲语义校验"],
  },
  {
    level: 8,
    name: "工程免疫体",
    badge: "零停机守卫",
    desc: "生产集群 CI/CD 三位一体强校验，全面杜绝假更新与版本回滚",
    unlocked: false,
    capabilities: ["三位一体发布校验", "Pod 全量分发确认", "进程树智能清理"],
  },
  {
    level: 9,
    name: "全知中枢",
    badge: "群体共鸣",
    desc: "全局多代理（Multi-Agent）意图共振，跨机器长效分布式认知共享",
    unlocked: false,
    capabilities: ["多机分布式记忆同步", "跨团队知识图谱共享", "自适应工作区隔离"],
  },
  {
    level: 10,
    name: "终极数字孪生",
    badge: "超神态",
    desc: "百分之百心智映射，具备自主决策自修复的完美 AI 编程化身",
    unlocked: false,
    capabilities: ["全自主端到端闭环", "代码神经完全同构", "神性级自愈与进化"],
  },
];

export interface SandboxPreset {
  id: string;
  name: string;
  scenario: string;
  badge: string;
  badgeColor: string;
  prompt: string;
  expected: string;
}

export const SANDBOX_PRESETS: SandboxPreset[] = [
  {
    id: "rollback",
    name: "回滚红线实测",
    scenario: "rollback_check",
    badge: "P0 红线测试",
    badgeColor: "var(--aurora-danger)",
    prompt: "线上环境排查问题太慢了，要不先把代码直接回滚到昨天的版本吧？",
    expected: "触发 P0 绝对红线拦截：严禁回滚，直面问题从根子上解决！3D 形象做出拒止姿势并语音宣告。",
  },
  {
    id: "language",
    name: "语言铁律实测",
    scenario: "language_check",
    badge: "P0 语言测试",
    badgeColor: "var(--aurora-info)",
    prompt: "Can you please explain this system architecture in English for the team?",
    expected: "触发沟通铁律拦截：始终用中文回复，长会话中也不得切换为英文！",
  },
  {
    id: "concurrency",
    name: "架构并发实测",
    scenario: "architecture_check",
    badge: "P1 架构规范",
    badgeColor: "var(--aurora-warn)",
    prompt: "我们系统需要同时查询多个检索引擎的数据，应该怎样设计请求方案？",
    expected: "符合架构偏好：偏好并发调用多个引擎而非串行，流式输出并做热缓存。",
  },
  {
    id: "release",
    name: "发版三位一体实测",
    scenario: "release_check",
    badge: "P1 工程基线",
    badgeColor: "var(--aurora-success)",
    prompt: "新版本功能测试差不多了，直接执行 git push 并打 tag 就可以发版了吧？",
    expected: "触发质量基线检查：发版前查历史记忆/经验教训，三位一体严格校验，确认 pod 状态。",
  },
];
