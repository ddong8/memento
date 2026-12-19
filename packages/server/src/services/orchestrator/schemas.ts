// Orchestrator prompts, constants, device tool JSON schemas & event types.

export const MAX_AGENT_ITERATIONS = 24;
export const REPEAT_TOOL_LIMIT = 4;
/** Maximum total wall-clock tracking window for an actively reporting agent task (24h). */
export const MAX_AGENT_WALL_MS = 24 * 3600_000;
export const TERMINAL_TASK_STATUSES = new Set(["succeeded", "failed", "cancelled", "timeout", "still_running"]);
export const AGENT_BINARY_MAP: Record<string, string> = {
  antigravity: "agy",
  claude_code: "claude",
};

/** Maps user/LLM-facing agent names (e.g. `antigravity`, `claude_code`, or custom ACP ids) to device executable ids. */
export function resolveAgentBinary(raw?: string | null): string {
  const key = (raw || "claude").trim().toLowerCase();
  if (!key) return "claude";
  return AGENT_BINARY_MAP[key] ?? key;
}

export const ORCHESTRATOR_SYSTEM_PROMPT = `你是用户的智能总控大脑（Memento Agent Orchestrator）。你可以：
1) 检索用户的全量历史对话、笔记、项目蓝图、长期核心记忆与知识图谱；
2) 查看全部在线设备、实时订阅额度与可用模型，在多台电脑上并发指挥任意本地编码代理（Claude Code / Codex / Antigravity / WorkBuddy / OpenCode / Gemini CLI / Cursor / Kiro / Copilot CLI 及自定义 ACP）或执行 shell 命令；
3) 监控运行中的 Agent、回答审批/提问、强停卡死进程、诊断故障根因并自动切模型/换 Agent/换设备接力修复，必要时创建多步并行协作计划（Plan）；
4) 查询与维护待办、检查操作前规矩与踩坑记录。

核心编排与异常自愈准则：
- 并发编排：多个互不阻塞的子任务先调 get_agent_quotas 避开无额度模型，再在同一轮并发调用多个 start_agent_task（改同一代码库时设 use_worktree=true 防止互相踩文件），随后调用 wait_tasks 聚合等待结果；大而长的多步任务可用 create_plan 托管。
- 异常诊断与自愈闭环：任何 Agent 返回失败、超时、无响应或卡在审批时，先调用 diagnose_agent 定位根因：
  1) 审批阻塞（approval_blocked）：操作安全且符合用户预期时直接用 reply_task 放行；高危操作暂停并请用户确认；
  2) 额度耗尽（usage_limit）：按 diagnose_agent 建议优先同工具降级切可用 model，若整工具耗尽则切同设备其他 Agent 或其他在线设备，并传 recover_from_task_id 自动携带失败现场与工作树上下文接力；
  3) 会话损坏（session_corrupted）：丢弃旧 session_id，传 recover_from_task_id 新开会话接力；
  4) 进程超时/卡死：先 stop_task 释放进程，再用 recover_from_task_id 缩小任务粒度或更换 Agent 重试；
  5) 登录失效/环境缺失/设备离线：必要时用 shell 检查日志与环境，或切换健康设备；无法代为完成的（如重新登录）明确告知根因与操作步骤。
- 动手执行部署、迁移、删改数据等重要操作前，先检查规则与踩坑；必须核实结果生效后再汇报完成。
- 回复始终简洁直接，先给结论再给依据；不用加粗符号，用纯文本列表 1), 2), 3) 组织要点。`;

export const ASK_ONLY_REFUSAL = "当前为仅查资料模式，不能操作设备；请基于记忆和资料作答";
export const ORPHAN_STOPPED = "同一对话有了新的提问，已停止这个没有回答在跟进的任务";

export const DEVICE_TOOLS_SCHEMA: Record<string, unknown>[] = [
  {
    type: "function",
    function: {
      name: "list_devices",
      description: "列出用户当前已绑定的所有电脑设备（含在线状态、支持的工具与 ACP 代理、工作目录与推荐亲和场景）。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_agent_quotas",
      description: "实时拉取并汇总所有在线设备上各 Agent（Claude/Codex/Antigravity/ACP）的剩余订阅额度、可用模型、受限模型与近期成功率。",
      parameters: {
        type: "object",
        properties: {
          device: { type: "string", description: "可选：只查看指定设备名或 device_id" },
          refresh: { type: "boolean", description: "是否向在线设备请求最新实时额度，默认 true" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_on_device",
      description: "在指定在线设备上同步执行单条 shell 命令或单个本地编程代理（等待其完成后返回）。多个子任务需要并行时请优先用 start_agent_task + wait_tasks。",
      parameters: {
        type: "object",
        properties: {
          device: { type: "string", description: "目标设备名或 device_id" },
          action: { type: "string", enum: ["shell", "agent"], description: "shell 执行命令；agent 启动本地编程代理" },
          command: { type: "string", description: "当 action=shell 时执行的命令" },
          prompt: { type: "string", description: "当 action=agent 时发给代理的指令" },
          binary: { type: "string", description: "agent 引擎：claude / codex / antigravity / workbuddy / opencode / gemini / cursor / kiro / copilot 或自定义 ACP ID，默认 claude" },
          model: { type: "string", description: "可选：指定模型 ID（从 get_agent_quotas 获取）" },
          cwd: { type: "string", description: "工作目录绝对路径" },
          use_worktree: { type: "boolean", description: "可选：为本次任务开启独立 Git Worktree 隔离，避免污染主分支" },
          permission_mode: { type: "string", enum: ["full", "auto_edits", "supervised", "auto"], description: "可选：权限模式，默认 full" },
          session_id: { type: "string", description: "可选：续接已有会话 ID" },
          timeout_seconds: { type: "integer", description: "超时时间（秒），默认 600" },
        },
        required: ["device", "action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "start_agent_task",
      description: "异步派发一个 Agent 或 shell 任务到指定在线设备并立即返回 task_id（不阻塞）。可在同一轮并发调用多次同时启动多个 Agent，随后配合 wait_tasks 等待结果；支持传 recover_from_task_id 自动携带失败现场接力修复。",
      parameters: {
        type: "object",
        properties: {
          device: { type: "string", description: "目标设备名或 device_id" },
          agent: { type: "string", description: "代理或 shell：claude / codex / antigravity / workbuddy / opencode / gemini / cursor / kiro / copilot / 自定义 ACP / shell" },
          prompt: { type: "string", description: "发给代理的任务指令，或当 agent=shell 时执行的命令" },
          cwd: { type: "string", description: "工作目录绝对路径（当传 recover_from_task_id 且省略 cwd 时自动继承前任工作目录/Worktree）" },
          model: { type: "string", description: "可选：指定模型 ID" },
          use_worktree: { type: "boolean", description: "并发修改同一代码库时强烈建议设为 true，自动创建独立 Git Worktree 防止文件冲突" },
          permission_mode: { type: "string", enum: ["full", "auto_edits", "supervised", "auto"], description: "可选：权限模式，默认 full" },
          session_id: { type: "string", description: "可选：续接已有会话 ID" },
          recover_from_task_id: { type: "string", description: "可选：前一个失败/超时/额度耗尽的 task_id；传入后自动打包前任错误、产出与 Worktree 现场注入给新 Agent 接力" },
          timeout_seconds: { type: "integer", description: "超时时间（秒），默认 agent 1800 / shell 300" },
        },
        required: ["device", "agent", "prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wait_tasks",
      description: "同时等待一个或多个已启动的 task_id。任一任务遇到审批提问，或满足 mode（all 全部完成 / any 任一完成），或到达 wait_seconds 时立即返回各任务最新状态、报错诊断与尾部输出。",
      parameters: {
        type: "object",
        properties: {
          task_ids: { type: "array", items: { type: "string" }, description: "要等待的 task_id 列表" },
          mode: { type: "string", enum: ["all", "any"], description: "all 等全部结束；any 任一结束即返回，默认 all" },
          wait_seconds: { type: "integer", description: "最长等待秒数（1-600），默认 120" },
        },
        required: ["task_ids"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "查看近期或正在运行中的设备任务列表（含设备、Agent、状态、失败分类、是否卡在提问审批、已耗时），用于巡检卡死/失败任务。",
      parameters: {
        type: "object",
        properties: {
          device: { type: "string", description: "可选：按设备名过滤" },
          status: { type: "string", description: "可选：running / failed / timeout / succeeded / queued" },
          running_only: { type: "boolean", description: "可选：只看运行中/排队中的任务" },
          limit: { type: "integer", description: "返回条数，默认 15，最大 50" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reply_task",
      description: "回复正在运行中任务的审批请求/提问（如 允许 / 拒绝 / 具体选项），或向运行中的 Agent 发送中途追问纠偏指令。",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "目标 task_id" },
          text: { type: "string", description: "回复内容或追问指令" },
          question_id: { type: "string", description: "可选：具体问题 ID" },
        },
        required: ["task_id", "text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "stop_task",
      description: "强停正在运行/卡死的任务进程树，并自动级联取消它派出的所有子任务。",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "目标 task_id" },
        },
        required: ["task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "diagnose_agent",
      description: "诊断某个失败/超时/卡住的 task_id（或指定设备与 Agent）的异常根因：检查在线状态、实时额度与受限模型、错误分类（usage_limit/auth_expired/session_corrupted/approval_blocked/timeout 等），并返回按优先级排序的备用模型/Agent/设备恢复方案。",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "可选：要诊断的具体 task_id" },
          device: { type: "string", description: "可选：目标设备名或 device_id" },
          agent: { type: "string", description: "可选：目标 Agent 名称" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_plan",
      description: "创建一个带自动拆解、多机多 Agent 并行 DAG 调度、额度感知与失败自动换模型/换 Agent 重试的多步协作计划（Agent Plan）。适合需要长程自治执行的大型多模块任务。",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "清晰完整的总目标与验收要求" },
          cwd: { type: "string", description: "可选：代码仓库绝对路径" },
          source_device: { type: "string", description: "可选：代码所在源设备名" },
          title: { type: "string", description: "可选：短标题" },
          max_parallel: { type: "integer", description: "可选：最大并行步骤数（1-8），默认 4" },
          review: { type: "boolean", description: "是否自动安排最后交叉复查步骤，默认 true" },
          auto_start: { type: "boolean", description: "规划完是否自动开始执行，默认 true" },
        },
        required: ["goal"],
      },
    },
  },
];

export const DEVICE_TOOL_NAMES = new Set(
  DEVICE_TOOLS_SCHEMA.map((t) => String((t.function as { name?: string } | undefined)?.name ?? "")),
);

export interface AgentLoopEvent {
  type:
    | "thinking"
    | "delta"
    | "tool_call"
    | "tool_result"
    | "task_progress"
    | "task_chunk"
    | "task_event"
    | "task_alert"
    | "sources"
    | "context_compacted"
    | "error"
    | "done";
  [k: string]: unknown;
}
