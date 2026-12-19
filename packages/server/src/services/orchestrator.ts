// Multi-tool Agent Orchestrator: device dispatch, parallel read-only tools, loop guard & overflow recovery
// (server/server/services/orchestrator.py).
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql, isNull } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import type { Deps } from "../context";
import { withoutNul } from "../db/client";
import { deviceTasks, machines } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { pgToIso, pgMs } from "../pytime";
import { analyzeContinuation, deviceContextSection, followUpPrompt } from "./ask-prompt";
import { cleanSessionId, deviceOs } from "./agent-ids";
import { buildRecoveryHandoff, classifyAgentFailure, extractWorktreeFromEvents, findWaitingQuestion, markUsageLimit } from "./agent-limits";
import { callChatCompletion, splitThinking, streamChatCompletion } from "./ai-provider";
import { isDetached } from "./detach";
import { deliverTask } from "./device-dispatch";
import type { MachineRow } from "./device-merge";
import { getCachedDeviceCapabilities, getCachedDeviceQuotas, getDeviceEnvironmentSummary } from "./device-reports";
import { HEARTBEAT_WRITE_EVERY_MS } from "./device-service";
import {
  cleanGuardrailOutput,
  detectScenario,
  enrichDeviceListing,
  renderMindResonanceMarkdown,
  senseResonance,
  validateShellCommandAgainstIronRules,
} from "./mind-resonance-service";
import { evaluateAskCompletionGuard, guardEnabled, recordServerGuardEvent } from "./guard-service";
import { termsFor } from "./guidance-service";
import { compactLoopMessages, isContextOverflowError, prepareAiHistory, type CompactState, type HistoryTurn } from "./orchestrator-context";
import { executeKnowledgeTool, KNOWLEDGE_TOOLS_SCHEMA, READ_ONLY_TOOL_NAMES } from "./orchestrator-tools";
import { getPublishedProfileContent } from "./profile-read";
import { normalizeDeviceName } from "./user-filter";
import { seesAll } from "./visibility";
import { wsManager } from "./ws-manager";
import { logServerDiagIfUnexpected } from "../diag-log";

const MAX_AGENT_ITERATIONS = 24;
const REPEAT_TOOL_LIMIT = 4;
/** Maximum total wall-clock tracking window for an actively reporting agent task (24h). */
export const MAX_AGENT_WALL_MS = 24 * 3600_000;
const TERMINAL_TASK_STATUSES = new Set(["succeeded", "failed", "cancelled", "timeout", "still_running"]);
const AGENT_BINARY_MAP: Record<string, string> = {
  antigravity: "agy",
  claude_code: "claude",
};

/**
 * Activity-based deadline for server-side task tracking:
 * - For `agent` tasks: `timeoutMs` is the inactivity (silence) budget; every device activity frame
 *   (`task_chunk`, `task_event`, `task_progress`, `task_alert`, `thinking`) refreshes `idleDeadline`,
 *   capped at `startedAtMs + Math.max(maxWallMs, timeoutMs)` (24h by default).
 * - For `shell` tasks: fixed wall-clock `nowMs + timeoutMs` so runaway commands still respect timeout.
 */
export function createTaskDeadline(opts: {
  action: string;
  timeoutMs: number;
  startedAtMs?: number;
  nowMs?: number;
  maxWallMs?: number;
}) {
  const now = opts.nowMs ?? Date.now();
  const startedAt = opts.startedAtMs ?? now;
  const isAgent = opts.action === "agent";
  const wallCapMs = isAgent ? Math.max(opts.maxWallMs ?? MAX_AGENT_WALL_MS, opts.timeoutMs) : opts.timeoutMs;
  const maxWallDeadline = isAgent ? startedAt + wallCapMs : now + opts.timeoutMs;
  let idleDeadline = isAgent ? Math.min(maxWallDeadline, now + opts.timeoutMs) : maxWallDeadline;

  return {
    wallCapMs,
    maxWallDeadline,
    touch(t = Date.now()): void {
      if (isAgent) {
        idleDeadline = Math.min(maxWallDeadline, t + opts.timeoutMs);
      }
    },
    remainingMs(t = Date.now()): number {
      return idleDeadline - t;
    },
    expired(t = Date.now()): boolean {
      return t >= idleDeadline;
    },
    hitWallCap(t = Date.now()): boolean {
      return isAgent && t >= maxWallDeadline;
    },
    get idleDeadline(): number {
      return idleDeadline;
    },
  };
}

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
const DEVICE_TOOLS_SCHEMA: Record<string, unknown>[] = [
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
const DEVICE_TOOL_NAMES = new Set(DEVICE_TOOLS_SCHEMA.map((t) => String((t.function as { name?: string } | undefined)?.name ?? "")));

export async function listUserDevices(deps: Deps, user: UserRow, queryHint = ""): Promise<Record<string, unknown>[]> {
  const { db, settings } = deps;
  const rows = seesAll(user, settings)
    ? await db.select().from(machines).where(eq(machines.isArchived, false)).orderBy(desc(machines.lastHeartbeat))
    : await db
        .select()
        .from(machines)
        .where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)))
        .orderBy(desc(machines.lastHeartbeat));

  const onlineIds = new Set(wsManager.connectedIds());
  const nowMs = Date.now();
  const rawList = rows.map((m) => {
    const devKey = m.collectorTokenHash || m.name;
    const wsConnected = onlineIds.has(m.collectorTokenHash) || onlineIds.has(m.name) || onlineIds.has(m.id);
    const hbMs = pgMs(m.lastHeartbeat) ?? Number.NaN;
    const online = wsConnected || (Number.isFinite(hbMs) && nowMs - hbMs <= HEARTBEAT_WRITE_EVERY_MS * 3);
    const caps = getCachedDeviceCapabilities(m.collectorTokenHash, null, user, settings) ?? getCachedDeviceCapabilities(m.name, null, user, settings) ?? null;
    return {
      id: m.id,
      device_id: devKey,
      name: m.name,
      online,
      ws_connected: wsConnected,
      capabilities: caps,
    };
  });
  const scen = detectScenario(termsFor(queryHint), queryHint);
  return enrichDeviceListing(rawList, scen);
}

/** Device ids the page sends for "no particular device": the server picks one (pickAutoDevice). */
export const AUTO_DEVICE_IDS = new Set(["", "auto", "ask_only", "all"]);

/**
 * "Auto" means: run it on the user's device that can take it now. A device with a live task socket first,
 * then the most recent heartbeat. The Python server did this (_select_affinity_machine); the TS port looked
 * "auto" up as a device name, so every auto run failed at once as 设备离线, and a fresh 单机模式 page always
 * starts on auto (its localStorage is empty) — "单机版发送对话，对应的agent没有响应" (2026-12-03).
 */
export function pickAutoDevice<M extends { id: string; name: string; collectorTokenHash: string; lastHeartbeat: string | null; mergedInto?: string | null }>(
  rows: M[],
  connected: (alias: string) => boolean = (a) => wsManager.hasDevice(a),
): M | null {
  const live = (m: M) => [m.collectorTokenHash, m.name, normalizeDeviceName(m.name), String(m.id)].some((a) => Boolean(a) && connected(a));
  const beat = (m: M) => Date.parse(pgToIso(m.lastHeartbeat) ?? "") || 0;
  const ranked = rows.filter((m) => !m.mergedInto).sort((a, b) => Number(live(b)) - Number(live(a)) || beat(b) - beat(a));
  return ranked[0] ?? null;
}

export async function resolveDeviceForUser(deps: Deps, user: UserRow, target: string, opts: { pickAuto?: boolean } = {}) {
  const { db, settings } = deps;
  const rows = seesAll(user, settings)
    ? await db.select().from(machines).where(eq(machines.isArchived, false))
    : await db.select().from(machines).where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)));
  const raw = (target ?? "").trim();
  if (AUTO_DEVICE_IDS.has(raw)) {
    if (opts.pickAuto === false) return null;
    // An admin sees everyone's devices; auto still means one of their own when they have any
    const own = rows.filter((m) => m.userId === user.id);
    return pickAutoDevice(own.length ? own : rows);
  }
  const norm = normalizeDeviceName(raw);
  return (
    rows.find((m) => m.id === raw || m.collectorTokenHash === raw || m.name === raw || normalizeDeviceName(m.name) === norm) ??
    rows.find((m) => m.name.toLowerCase().includes(raw.toLowerCase())) ??
    null
  );
}

export function deviceCwd(machineName: string, requestedCwd?: string | null): string | null {
  const cwd = (requestedCwd ?? "").trim();
  if (!cwd) return null;
  const os = deviceOs(machineName);
  const looksWinPath = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.includes("\\");
  const looksPosixPath = cwd.startsWith("/");
  if (os === "windows" && looksPosixPath) return null;
  if ((os === "macos" || os === "linux") && looksWinPath) return null;
  return cwd;
}



export function deviceEnvBlock(machine: MachineRow | null | undefined, user: UserRow, settings: Settings): string {
  if (!machine) return "";
  const deviceId = machine.collectorTokenHash || machine.name;
  const envSummary =
    getDeviceEnvironmentSummary(deviceId, user, settings) ??
    getDeviceEnvironmentSummary(machine.name, user, settings);
  return envSummary ? `【目标设备就绪环境指纹画像】\n${envSummary}` : "";
}

export async function runOnDevice(
  deps: Deps,
  user: UserRow,
  opts: {
    device: string;
    action: "shell" | "agent";
    command?: string;
    prompt?: string;
    binary?: string;
    cwd?: string | null;
    sessionId?: string | null;
    permissionMode?: string | null;
    conversationId?: string | null;
    timeoutSeconds?: number;
    systemPromptAppend?: string | null;
    model?: string | null;
    worktree?: boolean;
    isolatedWorktree?: boolean;
    parentTaskId?: string | null;
    delegationDepth?: number;
    signal?: AbortSignal;
    onEvent?: (ev: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  if (!settings.remoteExec) {
    return { status: "failed", error: "远程执行未开启（MEMENTO_REMOTE_EXEC=0）" };
  }
  const machine = await resolveDeviceForUser(deps, user, opts.device);
  if (!machine) return { status: "failed", error: `未找到设备「${opts.device}」` };

  if (opts.action === "shell" && opts.command) {
    const [allowed, warning] = validateShellCommandAgainstIronRules(opts.command, machine.name);
    if (!allowed) return { status: "failed", error: warning || "命令被安全策略拦截" };
  }

  const deviceId = machine.collectorTokenHash || machine.name;
  const resolvedBinary = opts.action === "agent" ? resolveAgentBinary(opts.binary) : undefined;
  const effectiveCwd = deviceCwd(machine.name, opts.cwd);
  const cleanSid = cleanSessionId(opts.sessionId, resolvedBinary);
  let sysAppend = (opts.systemPromptAppend ?? "").trim();
  if (opts.action === "agent" && !cleanSid) {
    const envBlock = deviceEnvBlock(machine, user, settings);
    if (envBlock) {
      sysAppend = sysAppend ? `${sysAppend}\n\n${envBlock}` : envBlock;
    }
  }
  const maxTimeoutSec = opts.action === "agent" ? 86400 : 3600;
  const timeoutSec = Math.min(maxTimeoutSec, Math.max(30, opts.timeoutSeconds ?? 600));
  const taskId = randomUUID();
  const payload: Record<string, unknown> = {
    ...(opts.action === "shell" ? { command: opts.command || "" } : { prompt: opts.prompt || "", binary: resolvedBinary || "claude" }),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(cleanSid ? { session_id: cleanSid } : {}),
    ...(opts.permissionMode ? { permission_mode: opts.permissionMode } : {}),
    ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    ...(sysAppend ? { system_prompt_append: sysAppend } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.worktree ? { worktree: true } : {}),
    ...(opts.isolatedWorktree ? { isolated_worktree: true } : {}),
    ...(opts.parentTaskId ? { parent_task_id: opts.parentTaskId } : {}),
    ...(typeof opts.delegationDepth === "number" ? { delegation_depth: opts.delegationDepth } : {}),
  };

  const nowIso = new Date().toISOString();
  const [task] = await db
    .insert(deviceTasks)
    .values(
      withoutNul({
        id: taskId,
        deviceId,
        machineId: machine.id,
        userId: user.id,
        action: opts.action,
        payload,
        status: "queued",
        alerts: [],
        events: [],
        sessionId: cleanSessionId(opts.sessionId, opts.binary),
        timeoutSeconds: timeoutSec,
        createdAt: nowIso,
      }),
    )
    .returning();

  const streamQ = await wsManager.subscribeTask(taskId);
  try {
    const { sent: delivered } = await deliverTask(db, task!, machine, { waitForReconnect: true });
    if (!delivered) {
      return { status: "failed", task_id: taskId, error: `设备「${machine.name}」当前离线或无法连接。` };
    }
    opts.onEvent?.({
      type: "task_progress",
      task_id: taskId,
      device_id: deviceId,
      device_name: machine.name,
      action: opts.action,
      status: "running",
    });

    const liveEvents: Record<string, unknown>[] = [];
    const deadline = createTaskDeadline({ action: opts.action, timeoutMs: timeoutSec * 1000 });
    while (!deadline.expired()) {
      if (isDetached(opts.signal)) {
        // The follower steps away (a release stops this replica): the task keeps going on the device and whoever
        // picks the work up next follows it by its id
        return { status: "detached", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action, events: liveEvents.slice(-800) };
      }
      if (opts.signal?.aborted) {
        await wsManager.sendCancel(deviceId, taskId);
        await db.update(deviceTasks).set({ status: "cancelled", error: "Cancelled by user", finishedAt: new Date().toISOString() }).where(eq(deviceTasks.id, taskId));
        return {
          status: "cancelled",
          task_id: taskId,
          device_id: deviceId,
          device_name: machine.name,
          action: opts.action,
          error: "Cancelled by user",
          events: liveEvents.slice(-800),
        };
      }
      const remainingMs = deadline.remainingMs();
      if (remainingMs <= 0) break;
      const ev = await streamQ.get(Math.max(20, Math.min(3000, remainingMs)));
      if (ev) {
        const t = String(ev.type ?? "");
        if (t === "task_event" && ev.event && typeof ev.event === "object") {
          deadline.touch();
          liveEvents.push(ev.event as Record<string, unknown>);
          if (liveEvents.length > 800) liveEvents.shift();
          opts.onEvent?.({ type: "task_event", task_id: taskId, event: ev.event });
        } else if (t === "task_chunk") {
          if (ev.text) deadline.touch();
          opts.onEvent?.({ type: "task_chunk", task_id: taskId, device_name: machine.name, stream: ev.stream ?? "stdout", text: ev.text ?? "" });
        } else if (t === "task_progress") {
          deadline.touch();
          opts.onEvent?.({ type: "task_progress", task_id: taskId, device_id: deviceId, device_name: machine.name, action: opts.action, status: ev.status ?? "running" });
        } else if (t === "task_alert") {
          deadline.touch();
          opts.onEvent?.({ type: "task_alert", task_id: taskId, device_name: machine.name, alert: ev.alert });
        } else if (t === "task_finished" || t === "task_result") {
          const raw = t === "task_finished" && ev.result && typeof ev.result === "object" ? (ev.result as Record<string, unknown>) : ev;
          const events = Array.isArray(raw.events) && raw.events.length ? raw.events.slice(-800) : liveEvents.slice(-800);
          return markUsageLimit({
            ...raw,
            task_id: taskId,
            device_id: deviceId,
            device_name: machine.name,
            action: opts.action,
            ...(opts.binary ? { binary: opts.binary } : {}),
            alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
            events,
          });
        }
      } else {
        // Fallback DB check in case task finished on another replica
        const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
        if (fresh && fresh.finishedAt) {
          const events = Array.isArray(fresh.events) && fresh.events.length ? fresh.events.slice(-800) : liveEvents.slice(-800);
          return markUsageLimit({
            task_id: taskId,
            device_id: deviceId,
            device_name: machine.name,
            action: opts.action,
            ...(opts.binary ? { binary: opts.binary } : {}),
            status: fresh.status,
            exit_code: fresh.exitCode,
            stdout: fresh.stdout || "",
            stderr: fresh.stderr || "",
            error: fresh.error,
            session_id: fresh.sessionId,
            alerts: Array.isArray(fresh.alerts) ? fresh.alerts : [],
            events,
          });
        }
      }
    }
    const hitWallCap = deadline.hitWallCap();
    return {
      status: "timeout",
      task_id: taskId,
      device_id: deviceId,
      device_name: machine.name,
      action: opts.action,
      error: hitWallCap
        ? `智能体持续运行超过 ${Math.round(deadline.wallCapMs / 3600_000)} 小时跟踪上限`
        : opts.action === "agent"
          ? `超过 ${timeoutSec} 秒未收到设备任何新进展，等待超时`
          : `任务执行超过 ${timeoutSec} 秒超时`,
      events: liveEvents.slice(-800),
    };
  } finally {
    await wsManager.unsubscribeTask(taskId);
  }
}

export async function startTaskOnDevice(
  deps: Deps,
  user: UserRow,
  opts: {
    device: string;
    agent: string;
    prompt: string;
    cwd?: string | null;
    model?: string | null;
    useWorktree?: boolean;
    permissionMode?: string | null;
    sessionId?: string | null;
    conversationId?: string | null;
    recoverFromTaskId?: string | null;
    timeoutSeconds?: number;
    onEvent?: (ev: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  if (!settings.remoteExec) {
    return { status: "failed", error: "远程执行未开启（MEMENTO_REMOTE_EXEC=0）" };
  }
  const machine = await resolveDeviceForUser(deps, user, opts.device);
  if (!machine) return { status: "failed", error: `未找到设备「${opts.device}」` };

  const agentNorm = (opts.agent || "claude").trim().toLowerCase();
  const action: "shell" | "agent" = agentNorm === "shell" ? "shell" : "agent";
  const resolvedBinary = action === "agent" ? resolveAgentBinary(agentNorm) : undefined;
  let effectivePrompt = (opts.prompt || "").trim();
  let inheritedCwd = opts.cwd ?? null;
  let recoveredFrom: string | null = null;

  if (opts.recoverFromTaskId) {
    const prevUuid = normalizeUuid(opts.recoverFromTaskId);
    if (prevUuid) {
      const [prev] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, prevUuid)).limit(1);
      if (prev && (seesAll(user, settings) || prev.userId === user.id)) {
        recoveredFrom = String(prev.id);
        const prevPl = prev.payload && typeof prev.payload === "object" && !Array.isArray(prev.payload) ? (prev.payload as Record<string, unknown>) : {};
        if (!inheritedCwd) {
          const prevWt = extractWorktreeFromEvents(prev.events);
          inheritedCwd = prevWt?.path || (typeof prevPl.cwd === "string" ? prevPl.cwd : null);
        }
        if (action === "agent") {
          const handoff = buildRecoveryHandoff(
            {
              id: String(prev.id),
              action: prev.action,
              status: prev.status,
              error: prev.error,
              stderr: prev.stderr,
              stdout: prev.stdout,
              payload: prevPl,
              events: prev.events,
            },
            effectivePrompt,
          );
          effectivePrompt = handoff;
        }
      }
    }
  }

  if (action === "shell") {
    const [allowed, warning] = validateShellCommandAgainstIronRules(effectivePrompt, machine.name);
    if (!allowed) return { status: "failed", error: warning || "命令被安全策略拦截" };
  }

  const deviceId = machine.collectorTokenHash || machine.name;
  const effectiveCwd = deviceCwd(machine.name, inheritedCwd);
  const cleanSid = cleanSessionId(opts.sessionId, resolvedBinary);
  let sysAppend = "";
  if (action === "agent" && !cleanSid) {
    const envSummary =
      getDeviceEnvironmentSummary(deviceId, user, settings) ??
      getDeviceEnvironmentSummary(machine.name, user, settings);
    if (envSummary) {
      sysAppend = `【目标设备就绪环境指纹画像】\n${envSummary}`;
    }
  }
  const timeoutSec = Math.min(7200, Math.max(30, opts.timeoutSeconds ?? (action === "shell" ? 300 : 1800)));
  const taskId = randomUUID();
  const payload: Record<string, unknown> = {
    ...(action === "shell"
      ? { command: effectivePrompt }
      : {
          prompt: effectivePrompt,
          user_question: (opts.prompt || "").slice(0, 600),
          title: (opts.prompt || "").split("\n")[0]!.slice(0, 60),
          binary: resolvedBinary || "claude",
        }),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(cleanSid ? { session_id: cleanSid } : {}),
    ...(opts.permissionMode ? { permission_mode: opts.permissionMode } : {}),
    ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
    ...(sysAppend ? { system_prompt_append: sysAppend } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.useWorktree ? { worktree: true, isolated_worktree: true } : {}),
    ...(recoveredFrom ? { recovered_from_task_id: recoveredFrom } : {}),
  };

  const nowIso = new Date().toISOString();
  const [task] = await db
    .insert(deviceTasks)
    .values(
      withoutNul({
        id: taskId,
        deviceId,
        machineId: machine.id,
        userId: user.id,
        action,
        payload,
        status: "queued",
        alerts: [],
        events: [],
        sessionId: cleanSid,
        timeoutSeconds: timeoutSec,
        createdAt: nowIso,
      }),
    )
    .returning();

  const { sent: delivered } = await deliverTask(db, task!, machine, { waitForReconnect: true });
  if (!delivered) {
    return {
      status: "failed",
      task_id: taskId,
      device_id: deviceId,
      device_name: machine.name,
      action,
      ...(resolvedBinary ? { binary: resolvedBinary } : {}),
      error: `设备「${machine.name}」当前离线或无法连接。`,
    };
  }
  opts.onEvent?.({
    type: "task_progress",
    task_id: taskId,
    device_id: deviceId,
    device_name: machine.name,
    action,
    status: "running",
  });
  return {
    status: "running",
    task_id: taskId,
    device_id: deviceId,
    device_name: machine.name,
    action,
    ...(resolvedBinary ? { binary: resolvedBinary } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    ...(opts.useWorktree ? { worktree_requested: true } : {}),
    ...(recoveredFrom ? { recovered_from_task_id: recoveredFrom } : {}),
  };
}

function summarizeTaskRow(t: typeof deviceTasks.$inferSelect) {
  const pl = t.payload && typeof t.payload === "object" && !Array.isArray(t.payload) ? (t.payload as Record<string, unknown>) : {};
  const events = Array.isArray(t.events) ? t.events : [];
  const waiting = findWaitingQuestion(events);
  const worktree = extractWorktreeFromEvents(events);
  const marked = markUsageLimit({
    action: t.action,
    status: t.status,
    exit_code: t.exitCode,
    error: t.error,
    stderr: t.stderr,
    events,
  });
  const diag = classifyAgentFailure(marked);
  const createdMs = t.createdAt ? Date.parse(pgToIso(t.createdAt) || "") : Number.NaN;
  const finishedMs = t.finishedAt ? Date.parse(pgToIso(t.finishedAt) || "") : Number.NaN;
  const elapsedSec = Number.isFinite(createdMs) ? Math.max(0, Math.round(((Number.isFinite(finishedMs) ? finishedMs : Date.now()) - createdMs) / 1000)) : null;
  const stdout = String(t.stdout || "").trim();
  const stderr = String(t.stderr || "").trim();
  return {
    task_id: String(t.id),
    device_id: t.deviceId,
    action: t.action,
    binary: typeof pl.binary === "string" ? pl.binary : t.action,
    model: typeof pl.model === "string" ? pl.model : null,
    cwd: typeof pl.cwd === "string" ? pl.cwd : null,
    status: String(marked.status || t.status),
    exit_code: t.exitCode,
    session_id: t.sessionId,
    elapsed_seconds: elapsedSec,
    ...(typeof pl.parent_task_id === "string" && pl.parent_task_id ? { parent_task_id: pl.parent_task_id } : {}),
    ...(worktree ? { worktree } : {}),
    ...(waiting ? { waiting_question: waiting } : {}),
    ...(marked.error ? { error: String(marked.error) } : {}),
    ...(marked.error_type ? { error_type: String(marked.error_type) } : {}),
    diagnosis: diag,
    ...(stderr && diag.category !== "none" ? { stderr_tail: stderr.slice(-2000) } : {}),
    ...(stdout ? { stdout_tail: stdout.slice(-3000) } : {}),
  };
}

export async function waitForTasks(
  deps: Deps,
  user: UserRow,
  opts: {
    taskIds: string[];
    mode?: "all" | "any";
    waitSeconds?: number;
    signal?: AbortSignal;
    onEvent?: (ev: Record<string, unknown>) => void;
  },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  const validIds = [...new Set(opts.taskIds.map((id) => normalizeUuid(id)).filter((x): x is string => Boolean(x)))];
  if (!validIds.length) return { error: "没有提供有效的 task_id", tasks: [] };

  const mode = opts.mode === "any" ? "any" : "all";
  const waitSec = Math.min(600, Math.max(1, opts.waitSeconds ?? 120));
  const deadline = Date.now() + waitSec * 1000;

  const loadRows = async () => {
    const rows = await db.select().from(deviceTasks).where(inArray(deviceTasks.id, validIds));
    return rows.filter((r) => seesAll(user, settings) || r.userId === user.id);
  };

  // Subscribe to live WS events while waiting so UI sees real-time progress across parallel agents
  const subs = new Map<string, Awaited<ReturnType<typeof wsManager.subscribeTask>>>();
  const liveQuestions = new Map<string, { id: string; question: string; options: string[] }>();
  const finishedLive = new Set<string>();
  const stopPumps: boolean[] = [false];

  for (const tid of validIds) {
    const q = await wsManager.subscribeTask(tid);
    subs.set(tid, q);
    void (async () => {
      while (!stopPumps[0] && !opts.signal?.aborted) {
        const ev = await q.get(1500);
        if (!ev) continue;
        const t = String(ev.type ?? "");
        if (t === "task_event" && ev.event && typeof ev.event === "object") {
          const inner = ev.event as Record<string, unknown>;
          if (inner.kind === "question" && (inner.status === "waiting" || inner.status === undefined || inner.status === null)) {
            const qObj = findWaitingQuestion([inner]);
            if (qObj) liveQuestions.set(tid, qObj);
          }
          opts.onEvent?.({ type: "task_event", task_id: tid, event: inner });
        } else if (t === "task_chunk") {
          opts.onEvent?.({ type: "task_chunk", task_id: tid, stream: ev.stream ?? "stdout", text: ev.text ?? "" });
        } else if (t === "task_progress") {
          opts.onEvent?.({ type: "task_progress", task_id: tid, status: ev.status ?? "running" });
        } else if (t === "task_alert") {
          opts.onEvent?.({ type: "task_alert", task_id: tid, alert: ev.alert });
        } else if (t === "task_finished" || t === "task_result") {
          finishedLive.add(tid);
          break;
        }
      }
    })();
  }

  try {
    for (;;) {
      const rows = await loadRows();
      const summaries = rows.map((r) => {
        const s = summarizeTaskRow(r);
        if (!s.waiting_question && liveQuestions.has(s.task_id) && !TERMINAL_TASK_STATUSES.has(s.status)) {
          s.waiting_question = liveQuestions.get(s.task_id)!;
          s.diagnosis = classifyAgentFailure({
            action: r.action,
            status: s.status,
            events: [{ kind: "question", status: "waiting", ...s.waiting_question }],
          });
        }
        return s;
      });
      const doneCount = summaries.filter((s) => TERMINAL_TASK_STATUSES.has(s.status) || finishedLive.has(s.task_id)).length;
      const waitingCount = summaries.filter((s) => Boolean(s.waiting_question) && !TERMINAL_TASK_STATUSES.has(s.status)).length;
      const ready =
        opts.signal?.aborted ||
        waitingCount > 0 ||
        (mode === "any" && doneCount > 0) ||
        (mode === "all" && summaries.length > 0 && doneCount >= summaries.length) ||
        Date.now() >= deadline;
      if (ready) {
        return {
          mode,
          done_count: doneCount,
          pending_count: Math.max(0, summaries.length - doneCount),
          waiting_question_count: waitingCount,
          timed_out_waiting: Date.now() >= deadline && doneCount < summaries.length && waitingCount === 0,
          tasks: summaries,
        };
      }
      await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(250, deadline - Date.now()))));
    }
  } finally {
    stopPumps[0] = true;
    for (const tid of subs.keys()) wsManager.unsubscribeTask(tid);
  }
}

export async function diagnoseAgent(
  deps: Deps,
  user: UserRow,
  opts: { taskId?: string | null; device?: string | null; agent?: string | null },
): Promise<Record<string, unknown>> {
  const { db, settings } = deps;
  const planMod = await import("./plan-service");
  const snapshot = await planMod.capabilitySnapshot(deps, user, true);

  let taskSummary: ReturnType<typeof summarizeTaskRow> | null = null;
  let targetDeviceId = opts.device ?? null;
  let targetAgent = opts.agent ? opts.agent.trim().toLowerCase() : null;
  let targetModel: string | null = null;
  let failureCategory: string | null = null;

  if (opts.taskId) {
    const tid = normalizeUuid(opts.taskId);
    if (!tid) return { error: `无效的 task_id：${opts.taskId}` };
    const [row] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
    if (!row || (!seesAll(user, settings) && row.userId !== user.id)) {
      return { error: `未找到任务 ${opts.taskId}` };
    }
    taskSummary = summarizeTaskRow(row);
    targetDeviceId = targetDeviceId || row.deviceId;
    const bin = String(taskSummary.binary || "");
    targetAgent = targetAgent || (bin === "agy" ? "antigravity" : bin.toLowerCase());
    targetModel = taskSummary.model;
    failureCategory = taskSummary.diagnosis.category;
  }

  const resolvedMachine = targetDeviceId ? await resolveDeviceForUser(deps, user, targetDeviceId) : null;
  const resolvedDevId = resolvedMachine ? resolvedMachine.collectorTokenHash || resolvedMachine.name : targetDeviceId;
  const wsOnline = resolvedDevId
    ? wsManager.isOnline(resolvedDevId) || (resolvedMachine ? wsManager.isOnline(resolvedMachine.name) || wsManager.isOnline(resolvedMachine.id) : false)
    : false;
  const snapDev = snapshot.devices.find((d) => d.device_id === resolvedDevId || (resolvedMachine && d.name === resolvedMachine.name)) ?? null;
  const agentInfo = targetAgent && snapDev ? snapDev.agents[targetAgent] ?? null : null;
  const rawQuotas = resolvedDevId ? getCachedDeviceQuotas(resolvedDevId, user, settings) : null;

  const recoveryCandidates = planMod.suggestRecoveryCandidates(snapshot, {
    failedDeviceId: resolvedDevId,
    failedAgent: targetAgent,
    failedModel: targetModel,
    failureCategory,
    limit: 5,
  });

  // Also check recent active/failed tasks on that device if no specific taskId was provided
  let recentTasks: ReturnType<typeof summarizeTaskRow>[] = [];
  if (!taskSummary && resolvedDevId) {
    const conds = [eq(deviceTasks.deviceId, resolvedDevId)];
    if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
    const rows = await db.select().from(deviceTasks).where(and(...conds)).orderBy(desc(deviceTasks.createdAt)).limit(6);
    recentTasks = rows.map(summarizeTaskRow);
  }

  return {
    ...(taskSummary ? { task: taskSummary } : {}),
    device_health: resolvedDevId
      ? {
          device_id: resolvedDevId,
          device_name: resolvedMachine?.name || snapDev?.name || resolvedDevId,
          ws_online: wsOnline,
          in_capability_snapshot: Boolean(snapDev),
          running_tasks: snapDev?.running ?? 0,
          target_agent: targetAgent,
          target_agent_status: agentInfo,
          quota_updated_at: snapDev?.quota_at ?? rawQuotas?.updated_at ?? null,
        }
      : null,
    online_devices_summary: snapshot.devices.map((d) => ({
      device_id: d.device_id,
      name: d.name,
      running: d.running,
      usable_agents: Object.entries(d.agents)
        .filter(([, info]) => info.usable !== false)
        .map(([a, info]) => ({ agent: a, model: info.model || "", remaining_percent: info.remaining_percent ?? null })),
    })),
    recovery_candidates: recoveryCandidates,
    ...(recentTasks.length ? { recent_device_tasks: recentTasks } : {}),
  };
}

export const ORPHAN_STOPPED = "同一对话有了新的提问，已停止这个没有回答在跟进的任务";

/**
 * Agent tasks of this conversation still going on a device with no run following them (a server restart lost the
 * run, a deploy found no replica to hand it to). The run asking now holds the conversation, so any such task is one
 * of those. Left going, a new question starts a second agent process in the same session beside it, both writing
 * it: stopped first (orchestrator.stop_orphaned_agent_tasks in the Python server; the TS port had the function but
 * nothing called it, 2026-12-04). still_running is an agent that has exited already: left alone.
 */
export async function stopOrphanedAgentTasks(deps: Deps, userId: string, convId: string): Promise<(typeof deviceTasks.$inferSelect)[]> {
  const { db } = deps;
  const rows = await db
    .select()
    .from(deviceTasks)
    .where(
      and(
        eq(deviceTasks.userId, userId),
        eq(deviceTasks.action, "agent"),
        sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`,
        inArray(deviceTasks.status, ["queued", "pending", "dispatched", "running"]),
        isNull(deviceTasks.finishedAt),
      ),
    );
  const nowIso = new Date().toISOString();
  for (const r of rows) {
    await wsManager.cancelWhenBack(r.deviceId, r.id).catch(() => false);
    await db.update(deviceTasks).set({ status: "cancelled", error: ORPHAN_STOPPED, finishedAt: nowIso }).where(eq(deviceTasks.id, r.id));
  }
  return rows;
}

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

export async function* runAgentLoop(
  deps: Deps,
  user: UserRow,
  opts: {
    question: string;
    history?: HistoryTurn[];
    compactState?: CompactState | null;
    images?: string[];
    attachmentContext?: string | null;
    model?: string | null;
    project?: string | null;
    conversationId?: string | null;
    liveRules?: string[] | null;
    enableDeviceTools?: boolean;
    /** The device the page chose ("auto"/"ask_only"/empty: none) and the folder, said to the model as the target */
    deviceId?: string | null;
    cwd?: string | null;
    signal?: AbortSignal;
    onCompactUpdate?: (state: CompactState) => Promise<void>;
  },
): AsyncGenerator<
  AgentLoopEvent,
  { answer: string; thinking: string; toolCalls: Record<string, unknown>[]; steps: Record<string, unknown>[]; sources: Record<string, unknown>[] },
  void
> {
  const { db, settings } = deps;
  const redis = deps.redis();

  const sysParts = [ORCHESTRATOR_SYSTEM_PROMPT];
  const prof = await getPublishedProfileContent(db, redis, user).catch(() => null);
  if (prof) sysParts.push(`\n## 关于当前用户（常驻画像，请始终遵守）\n${prof}`);

  try {
    const res = await senseResonance(db, redis, user, { query: opts.question, project: opts.project ?? null, action: "agent", settings });
    const md = renderMindResonanceMarkdown(res, opts.liveRules);
    if (md) sysParts.push(`\n${md}`);
  } catch (diagErr) {
    logServerDiagIfUnexpected("orchestrator.runAgentLoop.L1041", diagErr);
  }
  sysParts.push(`\n当前 UTC 时间：${new Date().toISOString()}`);

  // Which device to act on, and whether this is a follow-up of the last answer (api/ask.py in the Python server)
  const [isCont, isAction, contCtx] = analyzeContinuation(opts.question, opts.history ?? []);
  let chosen: { name: string; deviceId: string } | null = null;
  const pageDevice = (opts.deviceId ?? "").trim();
  if (opts.enableDeviceTools !== false && pageDevice && !AUTO_DEVICE_IDS.has(pageDevice)) {
    const mach = await resolveDeviceForUser(deps, user, pageDevice).catch(() => null);
    chosen = { name: mach?.name || pageDevice, deviceId: mach?.collectorTokenHash || pageDevice };
  }
  const deviceSection = opts.enableDeviceTools === false ? "" : deviceContextSection({ chosen, previous: contCtx, cwd: opts.cwd ?? null });
  if (deviceSection) sysParts.push(deviceSection);
  const rawQuestionText = opts.enableDeviceTools === false ? opts.question : followUpPrompt(opts.question, isCont, isAction, contCtx);
  const attCtx = opts.attachmentContext?.trim() || "";
  const questionText = attCtx ? `${attCtx}\n\n${rawQuestionText}` : rawQuestionText;

  const prep = await prepareAiHistory(settings, redis, opts.history ?? [], {
    user,
    compactState: opts.compactState,
    autoCompact: true,
  });
  if (prep.autoCompacted && prep.newCompactState) {
    await opts.onCompactUpdate?.(prep.newCompactState);
    yield {
      type: "context_compacted",
      scope: "history",
      mode: "auto",
      compacted_turns: prep.newCompactState.covered_turns,
      summary: prep.newCompactState.summary,
    };
  }

  let messages: Record<string, unknown>[] = [{ role: "system", content: sysParts.join("\n") }, ...prep.messages];
  if (opts.images?.length) {
    const parts: Record<string, unknown>[] = [{ type: "text", text: questionText }];
    for (const img of opts.images.slice(0, 6)) {
      if (img.startsWith("data:image/") || img.startsWith("http://") || img.startsWith("https://")) {
        parts.push({ type: "image_url", image_url: { url: img } });
      }
    }
    messages.push({ role: "user", content: parts });
  } else {
    messages.push({ role: "user", content: questionText });
  }

  const tools = opts.enableDeviceTools !== false && settings.remoteExec ? [...KNOWLEDGE_TOOLS_SCHEMA, ...DEVICE_TOOLS_SCHEMA] : KNOWLEDGE_TOOLS_SCHEMA;
  const offeredTools = new Set(tools.map((t) => String((t.function as { name?: string } | undefined)?.name ?? "")));
  const steps: Record<string, unknown>[] = [];
  const toolCallsSaved: Record<string, unknown>[] = [];
  const allSources: Record<string, unknown>[] = [];
  const thinkingParts: string[] = [];
  const callCounts = new Map<string, number>();
  const completionGuardOn = guardEnabled(user);
  let guardRetried = false;
  let finalAnswer = "";

  for (let iter = 0; iter < MAX_AGENT_ITERATIONS; iter++) {
    if (opts.signal?.aborted) break;
    messages = compactLoopMessages(messages);

    let data: Record<string, unknown>;
    try {
      [data] = await callChatCompletion(settings, redis, messages, {
        tools,
        temperature: 0.3,
        maxTokens: 3500,
        timeoutSec: 150,
        background: false,
        user,
        model: opts.model,
      });
    } catch (e) {
      if (isContextOverflowError(e)) {
        messages = compactLoopMessages(messages, 32_000);
        [data] = await callChatCompletion(settings, redis, messages, {
          tools,
          temperature: 0.3,
          maxTokens: 2500,
          timeoutSec: 150,
          background: false,
          user,
          model: opts.model,
        });
      } else {
        throw e;
      }
    }

    const choice = ((data.choices as Record<string, unknown>[] | undefined) ?? [])[0] ?? {};
    const msg = (choice.message as Record<string, unknown> | undefined) ?? {};
    const [thinking, clean] = splitThinking(msg.content as string | undefined, msg.reasoning_content as string | undefined);
    if (thinking) {
      thinkingParts.push(thinking);
      yield { type: "thinking", text: thinking };
    }

    const toolCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Record<string, unknown>[]) : [];
    if (!toolCalls.length) {
      const candidate = cleanGuardrailOutput(clean || String(msg.content || ""));
      if (completionGuardOn && toolCallsSaved.length > 0) {
        const evalRes = evaluateAskCompletionGuard(candidate, toolCallsSaved);
        if (evalRes) {
          if (evalRes.blocked && !guardRetried && iter < MAX_AGENT_ITERATIONS - 1) {
            guardRetried = true;
            void recordServerGuardEvent(db, user.id, {
              tool: "memento_ask",
              sessionId: opts.conversationId,
              outcome: evalRes.outcome,
              blocked: true,
              followup: false,
              deploy: evalRes.deploy,
              claim: evalRes.claim,
              check: evalRes.check,
              cwd: opts.project,
            });
            messages.push({ role: "assistant", content: candidate });
            messages.push({
              role: "user",
              content:
                "【完成核查拦截】你刚才声称任务已完成/已生效，但本轮设备执行记录中尚无成功的验证步骤（或存在失败的命令）。请先补充一条实际的验证命令确认生效，或在最终回复中如实说明哪些部分尚未验证或失败原因。",
            });
            continue;
          }
          void recordServerGuardEvent(db, user.id, {
            tool: "memento_ask",
            sessionId: opts.conversationId,
            outcome: evalRes.outcome,
            blocked: evalRes.blocked,
            followup: guardRetried,
            deploy: evalRes.deploy,
            claim: evalRes.claim,
            check: evalRes.check,
            cwd: opts.project,
          });
        }
      }
      finalAnswer = candidate;
      if (finalAnswer) yield { type: "delta", text: finalAnswer };
      break;
    }

    messages.push({
      role: "assistant",
      content: msg.content ?? "",
      tool_calls: toolCalls,
    });

    const parsedCalls = toolCalls.map((tc) => {
      const fn = (tc.function as Record<string, unknown> | undefined) ?? {};
      const name = String(fn.name ?? "");
      let args: Record<string, unknown> = {};
      try {
        const parsed = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : fn.arguments;
        if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
      } catch (diagErr) {
        logServerDiagIfUnexpected("orchestrator.parsedCalls.L1198", diagErr, undefined, { ignoreSyntaxError: true });
      }
      return { id: String(tc.id ?? randomUUID()), name, args };
    });

    for (const c of parsedCalls) {
      const devHint = typeof c.args.device === "string" ? c.args.device : typeof c.args.device_id === "string" ? c.args.device_id : undefined;
      yield {
        type: "tool_call",
        id: c.id,
        tool_call_id: c.id,
        name: c.name,
        args: c.args,
        ...(devHint ? { device_name: devHint } : {}),
      };
    }

    const runOne = async (
      c: { id: string; name: string; args: Record<string, unknown> },
      onLive?: (ev: AgentLoopEvent) => void,
    ): Promise<{
      id: string;
      name: string;
      args: Record<string, unknown>;
      output: string;
      resultObj: Record<string, unknown>;
      deviceName?: string;
      sources?: Record<string, unknown>[];
    }> => {
      // Only what this run offered: in 仅查资料 (ask_only) the device tools aren't offered, but a model that saw them in
      // the history, or a fetched page telling it to, still called run_on_device and it ran (Python refused, 2026-12-04)
      if (!offeredTools.has(c.name)) {
        const msgTxt = DEVICE_TOOL_NAMES.has(c.name) ? ASK_ONLY_REFUSAL : `没有提供工具 ${c.name}，请只用可用的工具`;
        return { id: c.id, name: c.name, args: c.args, output: msgTxt, resultObj: { error: msgTxt } };
      }
      const sig = `${c.name}:${JSON.stringify(c.args)}`;
      const cnt = (callCounts.get(sig) ?? 0) + 1;
      callCounts.set(sig, cnt);
      if (cnt > REPEAT_TOOL_LIMIT) {
        const msgTxt = "检测到重复调用同一工具与参数，已熔断。请基于已有信息直接给出结论。";
        return { id: c.id, name: c.name, args: c.args, output: msgTxt, resultObj: { error: msgTxt } };
      }
      if (c.name === "list_devices") {
        const list = await listUserDevices(deps, user, opts.question);
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(list, null, 2),
          resultObj: { devices: list },
        };
      }
      if (c.name === "get_agent_quotas") {
        const planMod = await import("./plan-service");
        const refresh = c.args.refresh !== false;
        const snap = await planMod.capabilitySnapshot(deps, user, refresh);
        const filterDev = typeof c.args.device === "string" ? c.args.device.trim().toLowerCase() : "";
        const filteredDevices = filterDev
          ? snap.devices.filter((d) => d.device_id.toLowerCase().includes(filterDev) || d.name.toLowerCase().includes(filterDev))
          : snap.devices;
        const resultObj = { devices: filteredDevices, stats: snap.stats };
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(resultObj, null, 2).slice(0, 12_000),
          resultObj,
        };
      }
      if (c.name === "start_agent_task") {
        const res = await startTaskOnDevice(deps, user, {
          device: String(c.args.device ?? c.args.device_id ?? ""),
          agent: String(c.args.agent ?? c.args.binary ?? "claude"),
          prompt: String(c.args.prompt ?? c.args.command ?? ""),
          cwd: typeof c.args.cwd === "string" ? c.args.cwd : null,
          model: typeof c.args.model === "string" ? c.args.model : null,
          useWorktree: c.args.use_worktree === true,
          permissionMode: typeof c.args.permission_mode === "string" ? c.args.permission_mode : null,
          sessionId: typeof c.args.session_id === "string" ? c.args.session_id : null,
          conversationId: opts.conversationId ?? null,
          recoverFromTaskId: typeof c.args.recover_from_task_id === "string" ? c.args.recover_from_task_id : null,
          timeoutSeconds: typeof c.args.timeout_seconds === "number" ? c.args.timeout_seconds : undefined,
          onEvent: (rawEv) => {
            onLive?.({ ...(rawEv as AgentLoopEvent), tool_call_id: c.id });
          },
        });
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(res, null, 2).slice(0, 8_000),
          resultObj: res,
          deviceName: typeof res.device_name === "string" ? res.device_name : undefined,
        };
      }
      if (c.name === "wait_tasks") {
        const rawIds = Array.isArray(c.args.task_ids) ? c.args.task_ids.map(String) : [];
        const res = await waitForTasks(deps, user, {
          taskIds: rawIds,
          mode: c.args.mode === "any" ? "any" : "all",
          waitSeconds: typeof c.args.wait_seconds === "number" ? c.args.wait_seconds : 120,
          signal: opts.signal,
          onEvent: (rawEv) => {
            if (!onLive) return;
            const rt = String(rawEv.type ?? "");
            if (rt === "task_event" && rawEv.event && typeof rawEv.event === "object") {
              const inner = rawEv.event as Record<string, unknown>;
              if (inner.kind === "thinking" && typeof inner.text === "string" && inner.text) {
                thinkingParts.push(inner.text);
                onLive({ type: "thinking", text: inner.text });
              }
              onLive({ type: "task_event", task_id: rawEv.task_id, tool_call_id: c.id, event: inner });
            } else if (rt === "task_chunk" || rt === "task_progress" || rt === "task_alert") {
              onLive({ ...(rawEv as AgentLoopEvent), tool_call_id: c.id });
            }
          },
        });
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(res, null, 2).slice(0, 12_000),
          resultObj: res,
        };
      }
      if (c.name === "list_tasks") {
        const limit = Math.min(50, Math.max(1, typeof c.args.limit === "number" ? c.args.limit : 15));
        const conds = [];
        if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
        if (typeof c.args.device === "string" && c.args.device.trim()) {
          const m = await resolveDeviceForUser(deps, user, c.args.device.trim(), { pickAuto: false });
          if (m) conds.push(eq(deviceTasks.deviceId, m.collectorTokenHash || m.name));
        }
        if (c.args.running_only === true) {
          conds.push(inArray(deviceTasks.status, ["queued", "running", "still_running", "pending", "dispatched"]));
        } else if (typeof c.args.status === "string" && c.args.status.trim()) {
          conds.push(eq(deviceTasks.status, c.args.status.trim()));
        }
        const rows = await db
          .select()
          .from(deviceTasks)
          .where(conds.length ? and(...conds) : undefined)
          .orderBy(desc(deviceTasks.createdAt))
          .limit(limit);
        const tasks = rows.map(summarizeTaskRow);
        const resultObj = { count: tasks.length, tasks };
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(resultObj, null, 2).slice(0, 12_000),
          resultObj,
        };
      }
      if (c.name === "reply_task") {
        const tid = normalizeUuid(String(c.args.task_id ?? ""));
        if (!tid) {
          const errObj = { ok: false, error: "无效的 task_id" };
          return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
        }
        const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
        if (!task || (!seesAll(user, settings) && task.userId !== user.id)) {
          const errObj = { ok: false, error: `未找到任务 ${tid}` };
          return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
        }
        const textReply = String(c.args.text ?? "");
        const qid = typeof c.args.question_id === "string" && c.args.question_id ? c.args.question_id : null;
        const sent = await wsManager.sendInput(task.deviceId, String(task.id), textReply, qid);
        const resultObj = { ok: sent, task_id: String(task.id), status: task.status };
        return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(resultObj), resultObj };
      }
      if (c.name === "stop_task") {
        const tid = normalizeUuid(String(c.args.task_id ?? ""));
        if (!tid) {
          const errObj = { ok: false, error: "无效的 task_id" };
          return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
        }
        const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
        if (!task || (!seesAll(user, settings) && task.userId !== user.id)) {
          const errObj = { ok: false, error: `未找到任务 ${tid}` };
          return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
        }
        await wsManager.sendCancel(task.deviceId, String(task.id));
        if (!TERMINAL_TASK_STATUSES.has(task.status)) {
          await db.update(deviceTasks).set({ status: "cancelled", error: "Cancelled by orchestrator", finishedAt: new Date().toISOString() }).where(eq(deviceTasks.id, tid));
        }
        const { cancelDescendantTasks } = await import("../routes/tasks");
        const cancelledChildren = await cancelDescendantTasks(db, user, settings, String(task.id));
        const resultObj = { ok: true, task_id: String(task.id), cancelled_children: cancelledChildren };
        return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(resultObj), resultObj };
      }
      if (c.name === "diagnose_agent") {
        const res = await diagnoseAgent(deps, user, {
          taskId: typeof c.args.task_id === "string" ? c.args.task_id : null,
          device: typeof c.args.device === "string" ? c.args.device : null,
          agent: typeof c.args.agent === "string" ? c.args.agent : null,
        });
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(res, null, 2).slice(0, 12_000),
          resultObj: res,
        };
      }
      if (c.name === "create_plan") {
        const goal = String(c.args.goal ?? "").trim();
        if (!goal) {
          const errObj = { error: "goal 不能为空" };
          return { id: c.id, name: c.name, args: c.args, output: JSON.stringify(errObj), resultObj: errObj };
        }
        const planMod = await import("./plan-service");
        const plan = await planMod.createPlan(deps, user, goal, {
          cwd: typeof c.args.cwd === "string" ? c.args.cwd : null,
          sourceDeviceId: typeof c.args.source_device === "string" ? c.args.source_device : null,
          title: typeof c.args.title === "string" ? c.args.title : "",
          autoStart: c.args.auto_start !== false,
          options: {
            review: c.args.review !== false,
            ...(typeof c.args.max_parallel === "number" ? { max_parallel: Math.max(1, Math.min(8, Math.floor(c.args.max_parallel))) } : {}),
          },
        });
        const out = planMod.planOut(plan);
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(out, null, 2).slice(0, 8_000),
          resultObj: out,
        };
      }
      if (c.name === "run_on_device") {
        const res = await runOnDevice(deps, user, {
          device: String(c.args.device ?? c.args.device_id ?? ""),
          action: c.args.action === "agent" ? "agent" : "shell",
          command: typeof c.args.command === "string" ? c.args.command : undefined,
          prompt: typeof c.args.prompt === "string" ? c.args.prompt : undefined,
          binary: typeof c.args.binary === "string" ? c.args.binary : undefined,
          model: typeof c.args.model === "string" ? c.args.model : null,
          worktree: c.args.use_worktree === true,
          isolatedWorktree: c.args.use_worktree === true,
          permissionMode: typeof c.args.permission_mode === "string" ? c.args.permission_mode : null,
          cwd: typeof c.args.cwd === "string" ? c.args.cwd : null,
          sessionId: typeof c.args.session_id === "string" ? c.args.session_id : null,
          conversationId: opts.conversationId ?? null,
          timeoutSeconds: typeof c.args.timeout_seconds === "number" ? c.args.timeout_seconds : 600,
          signal: opts.signal,
          onEvent: (rawEv) => {
            if (!onLive) return;
            const rt = String(rawEv.type ?? "");
            if (rt === "task_event" && rawEv.event && typeof rawEv.event === "object") {
              const inner = rawEv.event as Record<string, unknown>;
              if (inner.kind === "thinking" && typeof inner.text === "string" && inner.text) {
                thinkingParts.push(inner.text);
                onLive({ type: "thinking", text: inner.text });
              }
              onLive({ type: "task_event", task_id: rawEv.task_id, tool_call_id: c.id, event: inner });
            } else if (rt === "task_chunk" || rt === "task_progress" || rt === "task_alert") {
              onLive({ ...(rawEv as AgentLoopEvent), tool_call_id: c.id });
            }
          },
        });
        const forLlm: Record<string, unknown> = { diagnosis: classifyAgentFailure(res) };
        const wt = extractWorktreeFromEvents(res.events);
        if (wt) forLlm.worktree = wt;
        for (const [k, v] of Object.entries(res)) {
          if (k !== "events") forLlm[k] = v;
        }
        return {
          id: c.id,
          name: c.name,
          args: c.args,
          output: JSON.stringify(forLlm, null, 2).slice(0, 12_000),
          resultObj: res,
          deviceName: typeof res.device_name === "string" ? res.device_name : undefined,
        };
      }
      const res = await executeKnowledgeTool(deps, user, c.name, c.args, { userQuestion: opts.question, projectHint: opts.project });
      return {
        id: c.id,
        name: c.name,
        args: c.args,
        output: res.output,
        resultObj: {
          content: res.output,
          ...(res.sources?.length ? { results: res.sources } : {}),
        },
        sources: res.sources,
      };
    };

    const allConcurrentSafe = parsedCalls.every((c) => READ_ONLY_TOOL_NAMES.has(c.name) || c.name === "start_agent_task");
    const results: Awaited<ReturnType<typeof runOne>>[] = [];
    if (allConcurrentSafe) {
      const bufferedEvents: AgentLoopEvent[] = [];
      results.push(...(await Promise.all(parsedCalls.map((c) => runOne(c, (ev) => bufferedEvents.push(ev))))));
      for (const ev of bufferedEvents) yield ev;
    } else {
      for (const c of parsedCalls) {
        if (c.name === "run_on_device" || c.name === "wait_tasks") {
          const liveQ: AgentLoopEvent[] = [];
          let wake: (() => void) | null = null;
          let done = false;
          let callRes!: Awaited<ReturnType<typeof runOne>>;
          let callErr: unknown = null;
          const p = runOne(c, (ev) => {
            liveQ.push(ev);
            wake?.();
            wake = null;
          })
            .then((r) => {
              callRes = r;
            })
            .catch((e) => {
              callErr = e;
            })
            .finally(() => {
              done = true;
              wake?.();
              wake = null;
            });
          while (!done || liveQ.length > 0) {
            if (liveQ.length > 0) {
              yield liveQ.shift()!;
            } else {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          }
          await p;
          if (callErr) throw callErr;
          results.push(callRes);
        } else {
          results.push(await runOne(c));
        }
      }
    }

    for (const r of results) {
      if (r.sources?.length) {
        allSources.push(...r.sources);
        yield { type: "sources", sources: r.sources };
      }
      const preview = r.output.slice(0, 500);
      steps.push({ type: "tool_call", tool: r.name, name: r.name, args: r.args, output: preview });
      const devName = r.deviceName || (typeof r.args.device === "string" ? r.args.device : undefined);
      toolCallsSaved.push({
        id: r.id,
        tool_call_id: r.id,
        name: r.name,
        args: r.args,
        ...(devName ? { device_name: devName } : {}),
        status: r.resultObj.error || r.resultObj.status === "failed" ? "failed" : "executed",
        result: r.resultObj,
      });
      yield {
        type: "tool_result",
        id: r.id,
        tool_call_id: r.id,
        name: r.name,
        result: r.resultObj,
      };
      messages.push({ role: "tool", tool_call_id: r.id, content: r.output.slice(0, 12_000) });
    }
  }

  // Fallback synthesis if loop exhausted without a final answer
  if (!finalAnswer && !opts.signal?.aborted) {
    messages.push({ role: "user", content: "请基于以上已收集的所有信息，直接给出最终总结与结论。" });
    let buf = "";
    for await (const chunk of streamChatCompletion(settings, redis, compactLoopMessages(messages), {
      temperature: 0.3,
      maxTokens: 2500,
      user,
      model: opts.model,
      signal: opts.signal,
    })) {
      if (chunk.type === "thinking") {
        thinkingParts.push(chunk.text);
        yield { type: "thinking", text: chunk.text };
      } else {
        buf += chunk.text;
        yield { type: "delta", text: chunk.text };
      }
    }
    finalAnswer = cleanGuardrailOutput(buf);
  }

  return { answer: finalAnswer, thinking: thinkingParts.join("\n\n").trim(), toolCalls: toolCallsSaved, steps, sources: allSources };
}
