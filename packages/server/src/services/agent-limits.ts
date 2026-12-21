// Detection of agent subscription quota exhaustion, structured failure classification & recovery handoff
// (server/server/services/agent_limits.py).

export const USAGE_LIMIT = "usage_limit";

export type AgentFailureCategory =
  | "none"
  | "usage_limit"
  | "auth_expired"
  | "binary_missing"
  | "session_corrupted"
  | "device_offline"
  | "approval_blocked"
  | "timeout"
  | "workspace_conflict"
  | "execution_error";

export interface AgentFailureDiagnosis {
  category: AgentFailureCategory;
  retryable: boolean;
  summary: string;
  suggested_actions: string[];
  waiting_question?: { id: string; question: string; options: string[] } | null;
}

const USAGE_LIMIT_RE = /You(?:'|’)ve hit your [\w'’ -]*limit[^\n"]*|You(?:'|’)ve hit your team(?:'|’)s shared budget[^\n"]*|usage limit reached[^\n"]*/gi;
const MODEL_LIMIT_RE =
  /^(?:You(?:'|’)ve hit your (?:Opus|Sonnet|Fable|Haiku) limit|You(?:'|’)ve hit your team(?:'|’)s shared budget|You(?:'|’)ve hit your usage limit for )/i;
const AGY_QUOTA_RE = /Individual quota reached[^\n"]*/i;

const AUTH_EXPIRED_RE =
  /not authenticated|authentication failed|invalid api key|unauthorized|please log ?in|re-?authenticate|token expired|login required|401\b|CSRF 令牌|登录已过期|请先登录/i;
const BINARY_MISSING_RE =
  /executable not found|command not found|not recognized as an internal or external command|spawn [^\n]+ ENOENT|未检测到 .*命令行工具|没找到 .*(?:命令|CLI)/i;
const SESSION_CORRUPTED_RE =
  /SESSION_UNAVAILABLE|session not found|no conversation found|invalid session|会话不存在|会话号无效|无法续接/i;
const DEVICE_OFFLINE_RE =
  /设备.*离线|不在线|无法连接|disconnected|websocket|ECONNREFUSED|在任务运行中重启了|进程和它断开了/i;
const WORKSPACE_CONFLICT_RE =
  /merge conflict|CONFLICT \(content\)|worktree .*already checked out|fatal: .*worktree|和源目录有冲突/i;

/** The quota message an agent task ended on (only checks error and stderr, never stdout). */
export function usageLimitMessage(result: Record<string, unknown> | null | undefined): string | null {
  if (!result || String(result.action || "agent") !== "agent") return null;
  const failed = result.status === "failed";
  for (const key of ["error", "stderr"] as const) {
    const text = String(result[key] ?? "");
    USAGE_LIMIT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = USAGE_LIMIT_RE.exec(text)) !== null) {
      if (failed || !MODEL_LIMIT_RE.test(m[0])) return m[0].trim();
    }
    if (failed) {
      const am = AGY_QUOTA_RE.exec(text);
      if (am) return am[0].trim();
    }
  }
  return null;
}

/** Mutates and returns `result` marked failed with USAGE_LIMIT when an agent hit its account quota. */
export function markUsageLimit(result: Record<string, unknown>): Record<string, unknown> {
  const msg = usageLimitMessage(result);
  if (msg) {
    result.status = "failed";
    result.error_type = USAGE_LIMIT;
    result.error = msg;
  }
  return result;
}

/** Extracts the latest worktree metadata (`path`, `branch`, `repo`, `status`) emitted by a task's events. */
export function extractWorktreeFromEvents(events: unknown): { path?: string; branch?: string; repo?: string; status?: string } | null {
  if (!Array.isArray(events)) return null;
  let found: { path?: string; branch?: string; repo?: string; status?: string } | null = null;
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    if (ev.kind === "worktree" && (typeof ev.path === "string" || typeof ev.branch === "string")) {
      found = {
        ...(typeof ev.path === "string" && ev.path ? { path: ev.path } : {}),
        ...(typeof ev.branch === "string" && ev.branch ? { branch: ev.branch } : {}),
        ...(typeof ev.repo === "string" && ev.repo ? { repo: ev.repo } : {}),
        ...(typeof ev.status === "string" && ev.status ? { status: ev.status } : {}),
      };
    }
  }
  return found;
}

/** Finds an active waiting approval / interactive question in a task's event stream. */
export function findWaitingQuestion(events: unknown): { id: string; question: string; options: string[] } | null {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const raw = events[i];
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    if (ev.kind === "question" && (ev.status === "waiting" || ev.status === undefined || ev.status === null)) {
      const options = Array.isArray(ev.options)
        ? ev.options
            .map((o) => (o && typeof o === "object" ? String((o as Record<string, unknown>).label ?? "") : String(o ?? "")))
            .filter(Boolean)
        : [];
      return {
        id: String(ev.id ?? ""),
        question: String(ev.question ?? ""),
        options,
      };
    }
  }
  return null;
}

/** Classifies a task outcome or running state into an actionable failure diagnosis for orchestrators and sibling agents. */
export function classifyAgentFailure(result: Record<string, unknown> | null | undefined): AgentFailureDiagnosis {
  if (!result) {
    return {
      category: "execution_error",
      retryable: true,
      summary: "任务返回为空",
      suggested_actions: ["重新检查任务状态或换设备重试"],
    };
  }
  const status = String(result.status ?? "");
  const finishedAtSet = Boolean(result.finished_at ?? result.finishedAt);
  const waiting = findWaitingQuestion(result.events);
  if ((status === "running" || status === "queued" || status === "still_running") && waiting) {
    return {
      category: "approval_blocked",
      retryable: true,
      summary: `任务正卡在等待审批/提问：${waiting.question.slice(0, 200)}`,
      suggested_actions: [
        "若操作安全且符合用户预期，调用 reply_task 给出批准或回答",
        "若属于高危操作，停止推进并询问用户确认",
      ],
      waiting_question: waiting,
    };
  }
  const cleanExit = result.exit_code === null || result.exit_code === undefined || Number(result.exit_code) === 0;
  if (status === "succeeded" && cleanExit) {
    return { category: "none", retryable: false, summary: "任务执行成功", suggested_actions: [] };
  }
  if (status === "still_running" && finishedAtSet && cleanExit) {
    return { category: "none", retryable: false, summary: "任务执行完成（含后台任务）", suggested_actions: [] };
  }
  if (status === "running" || status === "queued" || (status === "still_running" && !finishedAtSet)) {
    return { category: "none", retryable: false, summary: `任务仍在运行中 (${status})`, suggested_actions: [] };
  }
  if (status === "cancelled") {
    return { category: "none", retryable: false, summary: "任务已被取消", suggested_actions: [] };
  }

  const limitMsg = result.error_type === USAGE_LIMIT ? String(result.error || "订阅额度耗尽") : usageLimitMessage(result);
  if (limitMsg) {
    return {
      category: "usage_limit",
      retryable: true,
      summary: `订阅额度耗尽：${limitMsg.slice(0, 240)}`,
      suggested_actions: [
        "优先切换同一 Agent 下仍有额度的备用模型（通过 get_agent_quotas 查看）",
        "若该 Agent 全部模型无额度，切换至同设备或其他在线设备的其他 Agent 并携带 recover_from_task_id 接力",
      ],
    };
  }

  const combined = `${String(result.error ?? "")}\n${String(result.stderr ?? "")}`.trim();
  if (status === "timeout") {
    return {
      category: "timeout",
      retryable: true,
      summary: String(result.error || "任务执行超时"),
      suggested_actions: [
        "先确认进程已停止（必要时 stop_task），再检查工作目录已有改动",
        "将任务拆小或改派响应更快的 Agent/模型，并附带 recover_from_task_id 接力",
      ],
    };
  }
  if (DEVICE_OFFLINE_RE.test(combined)) {
    return {
      category: "device_offline",
      retryable: true,
      summary: combined.slice(0, 240) || "目标设备离线或连接中断",
      suggested_actions: [
        "调用 list_devices / get_agent_quotas 检查其他在线设备",
        "若代码位于该设备且暂不可达，等待设备重连或通知用户检查设备状态",
      ],
    };
  }
  if (AUTH_EXPIRED_RE.test(combined)) {
    return {
      category: "auth_expired",
      retryable: true,
      summary: combined.slice(0, 240) || "目标 Agent 登录态已过期或未认证",
      suggested_actions: [
        "切换到其他已登录的 Agent 或其他已登录设备接力完成当前任务",
        "向用户报告需要重新登录该工具（CLI 登录态过期）",
      ],
    };
  }
  if (BINARY_MISSING_RE.test(combined)) {
    return {
      category: "binary_missing",
      retryable: true,
      summary: combined.slice(0, 240) || "目标设备未安装对应 Agent CLI",
      suggested_actions: [
        "调用 list_devices 查看各设备实际安装的 Agent 列表并切换可用 Agent/设备",
      ],
    };
  }
  if (SESSION_CORRUPTED_RE.test(combined)) {
    return {
      category: "session_corrupted",
      retryable: true,
      summary: combined.slice(0, 240) || "原有底层会话不可用或已损坏",
      suggested_actions: [
        "丢弃旧 session_id，新开会话并通过 recover_from_task_id 携带上下文快照接力执行",
      ],
    };
  }
  if (WORKSPACE_CONFLICT_RE.test(combined)) {
    return {
      category: "workspace_conflict",
      retryable: true,
      summary: combined.slice(0, 240) || "Git 工作树或分支冲突",
      suggested_actions: [
        "先用 shell 检查 git status / 分支状态，或开启 use_worktree 隔离执行",
      ],
    };
  }
  return {
    category: "execution_error",
    retryable: true,
    summary: combined.slice(0, 280) || `任务执行失败（status=${status || "failed"}）`,
    suggested_actions: [
      "查看 stderr 与最近输出定位报错原因，修正命令/参数或更换更擅长的 Agent 带 recover_from_task_id 接力",
    ],
  };
}

/** Builds a compact, structured handoff prompt block from a previous failed/interrupted task for seamless recovery. */
export function buildRecoveryHandoff(
  prevTask: {
    id?: string;
    action?: string;
    status?: string;
    error?: string | null;
    stderr?: string | null;
    stdout?: string | null;
    payload?: Record<string, unknown> | null;
    events?: unknown;
  },
  extraNote?: string | null,
): string {
  const pl = prevTask.payload && typeof prevTask.payload === "object" ? prevTask.payload : {};
  const prevBinary = String(pl.binary || prevTask.action || "agent");
  const prevModel = typeof pl.model === "string" && pl.model ? ` (${pl.model})` : "";
  const prevPrompt = String(pl.prompt || pl.command || "").trim().slice(0, 1200);
  const diag = classifyAgentFailure({
    action: prevTask.action,
    status: prevTask.status,
    error: prevTask.error,
    stderr: prevTask.stderr,
    events: prevTask.events,
  });
  const wt = extractWorktreeFromEvents(prevTask.events);
  const tailOut = String(prevTask.stdout || "").trim().slice(-2000);
  const tailErr = String(prevTask.stderr || prevTask.error || "").trim().slice(-1000);

  const lines = [
    "【前任 Agent 异常接力上下文（Auto-Recovery Handoff）】",
    `前任任务：${prevTask.id || "unknown"} · 引擎：${prevBinary}${prevModel} · 状态：${prevTask.status || "failed"} · 异常分类：${diag.category}`,
    `失败摘要：${diag.summary}`,
  ];
  if (wt?.path || wt?.branch) {
    lines.push(`前任工作树：分支 ${wt.branch || "-"} · 路径 ${wt.path || "-"}（请先检查 git status / diff，在其成果上继续，避免重复劳动）`);
  }
  if (prevPrompt) lines.push(`前任原始指令：\n${prevPrompt}`);
  if (tailErr) lines.push(`前任报错尾部：\n${tailErr}`);
  if (tailOut) lines.push(`前任已有产出尾部：\n${tailOut}`);
  if (extraNote && extraNote.trim()) lines.push(`总控补充指示：${extraNote.trim()}`);
  lines.push("请先核查当前目录实际状态，避开上述失败原因，直接接续完成目标并验证生效。");
  return lines.join("\n\n");
}
