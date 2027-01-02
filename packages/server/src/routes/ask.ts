// Ask API: RAG, AI Orchestrator, direct device agent SSE streaming, background run lifecycle & capabilities
// (server/server/api/ask.py).
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser, type UserRow } from "../auth/current-user";
import type { AppEnv, Deps } from "../context";
import { withoutNul } from "../db/client";
import { askConversations, deviceTasks } from "../db/pulled/schema";
import { HttpError, parseJsonObject, pathUuid, queryInt } from "../http";
import * as rateLimit from "../rate-limit";
import { addFollowup, peekFollowups, popFollowups, removeFollowup } from "../services/ask-followups";
import { buildMessages, classifyContinuation } from "../services/ask-prompt";
import { retrieveDocuments } from "../services/ask-retrieval";
import { askRuns, type RunStreamFactory } from "../services/ask-runs";
import {
  appendConversationTurns,
  getOrCreateConversation,
  inferConversationConfig,
  reconcileSessionDevice,
  resolveConcreteDeviceForConv,
  tailTurns,
  turnCount,
} from "../services/ask-store";
import { directAgentStream, runResponse, SSE_HEADERS } from "../services/ask-stream";
import { createSseRunStream } from "../services/ask-stream/persistence";
import { getAiProviders, streamChatCompletion } from "../services/ai-provider";
import { getCachedDeviceCapabilities, getCachedDeviceQuotas } from "../services/device-reports";
import { inspectUserBridgeStatus } from "../services/local-agent-bridge";
import { buildHandoffEvidenceBlock } from "../services/handoff-evidence";
import {
  cleanGuardrailOutput,
  extractLiveCorrectionRules,
  getSessionLiveRules,
  getUserDurableCorrections,
  saveSessionLiveRules,
} from "../services/mind-resonance-service";
import { runAgentLoop } from "../services/orchestrator";
import type { CompactState, HistoryTurn } from "../services/orchestrator-context";
import { getPublishedProfile } from "../services/profile-read";
import { normalizePermissionMode } from "../services/scheduled-tasks";
import { wsManager } from "../services/ws-manager";
import { modelFamily } from "../services/model-family";
import { askConversationRoutes, bustConvList, CHECKPOINT_CONFIG_KEY } from "./ask-conversations";
import { extractAttachmentContextForAi, normalizeTurnAttachments, resolveMaxAttachmentBytes } from "../services/chat-attachments";
import { logServerDiagIfUnexpected } from "../diag-log";

const BUILTIN_DIRECT_AGENT_MODES = new Set([
  "claude",
  "codex",
  "antigravity",
  "workbuddy",
  "shell",
  "opencode",
  "gemini",
  "cursor",
  "kiro",
  "copilot",
]);

function isDirectAgentMode(mode: string, deviceCaps?: Record<string, unknown> | null): boolean {
  if (BUILTIN_DIRECT_AGENT_MODES.has(mode)) return true;
  if (!mode || mode === "ai" || mode === "agent" || mode === "rag") return false;
  const entry = deviceCaps && typeof deviceCaps[mode] === "object" ? (deviceCaps[mode] as Record<string, unknown>) : null;
  return entry?.protocol === "acp";
}

/**
 * Builds a token-budgeted portable context block for seamless in-thread provider switches
 * (e.g. Claude Code -> Codex -> Antigravity) or post-Rewind continuations without shortening
 * the user's current prompt.
 */
export function buildPortableHandoffContext(
  turns: readonly HistoryTurn[],
  opts: { fromMode?: string | null; toMode: string; rewound?: boolean; maxChars?: number; evidenceBlock?: string | null },
): string {
  const evidence = (opts.evidenceBlock ?? "").trim();
  if (!turns.length && !evidence) return "";
  const budget = Math.max(2000, Math.min(opts.maxChars ?? 14_000, 32_000));
  const lines: string[] = [];
  if (opts.rewound) {
    lines.push(`[对话已回退并从此处继续 · 当前执行智能体: ${opts.toMode}]`);
    lines.push("以下是回退点之前保留的对话脉络，请严格从该检查点继续，不要假设回退点之后的改动仍然存在：");
  } else {
    lines.push(`[同线程智能体无缝切换: ${opts.fromMode || "previous"} -> ${opts.toMode}]`);
    lines.push("你正在同一条对话内接手前序智能体的工作。以下是按预算保留的原始目标与近期进展（你的新任务在用户最新消息中）：");
  }

  let total = lines.join("\n\n").length;
  if (evidence) {
    const maxEvidenceBudget = Math.max(0, Math.min(budget - total - 2, Math.max(1200, Math.floor(budget * 0.45))));
    if (maxEvidenceBudget > 32) {
      const clippedEvidence =
        evidence.length <= maxEvidenceBudget
          ? evidence
          : `${evidence.slice(0, maxEvidenceBudget - 1)}…`;
      lines.push(clippedEvidence);
      total += clippedEvidence.length + 2;
    }
  }

  const fmtTurn = (t: HistoryTurn, maxBody: number): string => {
    const role = t.role === "user" ? "用户" : `助手(${String((t as Record<string, unknown>).execution_mode || opts.fromMode || "agent")})`;
    const body = String(t.content || "").trim();
    const clipped = body.length > maxBody ? `${body.slice(0, maxBody)}…[已截断]` : body;
    return `### ${role}\n${clipped}`;
  };

  // Always preserve the original first user request when turns > 6
  const selected: string[] = [];
  if (turns.length > 6 && turns[0]?.role === "user") {
    selected.push(`### 原始需求（第 1 轮）\n${String(turns[0].content || "").trim().slice(0, 1500)}`);
  }

  const recent = turns.slice(-8);
  const remainingBudget = Math.max(1200, budget - total - 400);
  const perTurnLimit = Math.max(400, Math.floor(remainingBudget / Math.max(1, recent.length)));
  for (const t of recent) {
    if (!String(t.content || "").trim()) continue;
    selected.push(fmtTurn(t, perTurnLimit));
  }

  for (const block of selected) {
    if (total + block.length + 2 > budget) break;
    lines.push(block);
    total += block.length + 2;
  }
  return lines.join("\n\n");
}

export const FALLBACK_AGENT_CAPABILITIES: Record<string, Record<string, unknown>> = {
  codex: {
    tool: "codex",
    models: [
      { id: "", name: "⚡ 默认模型 (跟随客户端/CLI配置)", desc: "使用本地 Codex 客户端配置的默认模型", is_default: true },
    ],
    default_model: "",
    supports_effort: true,
    default_effort: "medium",
    effort_options: [
      { id: "", name: "⚡ 默认 Effort (跟随配置)", desc: "使用本地配置的 reasoning_effort" },
      { id: "low", name: "Low (快速 / 低思考量)", desc: "轻量思考，极速响应，节省 Token" },
      { id: "medium", name: "Medium (标准思考量)", desc: "平衡速度与推理质量，适合日常编程" },
      { id: "high", name: "High (深度推理 / 高思考量)", desc: "深入思维链，攻坚复杂架构与疑难排错" },
      { id: "xhigh", name: "XHigh (超高思考量)" },
    ],
  },
  claude: {
    tool: "claude",
    models: [
      { id: "", name: "⚡ 默认模型 (跟随客户端/CLI配置)", desc: "使用本地 Claude 客户端配置默认模型", is_default: true },
      { id: "opus", name: "opus (官方动态最新 Opus 别名)", desc: "官方推荐别名，极高智能与超长上下文 (当前自动映射 Claude Opus 5.5)" },
      { id: "sonnet", name: "sonnet (官方动态最新 Sonnet 别名)", desc: "官方推荐别名，自动指向最新主力 (当前自动映射 Claude Sonnet 5.5)" },
      { id: "fable", name: "fable (官方动态最新 Fable 别名)", desc: "官方推荐别名，最强智能体与高阶科学推理 (当前为 Claude Fable 5.1)" },
      { id: "opus[1m]", name: "opus[1m] (100万上下文增强版)", desc: "Claude Opus 深度思维 / 100万 Token 超大上下文" },
      { id: "haiku", name: "haiku (官方动态最新 Haiku 别名)", desc: "官方推荐别名，极速轻量 (当前为 Claude Haiku 4.5)" },
      { id: "claude-opus-5-5", name: "claude-opus-5-5 (Claude Opus 5.5)", desc: "顶尖旗舰架构设计与前沿复杂多步推理 (最新顶级旗舰)" },
      { id: "claude-sonnet-5-5", name: "claude-sonnet-5-5 (Claude Sonnet 5.5)", desc: "最新前沿主力编码与多模态推理模型 (最新主力)" },
      { id: "opus-5.5", name: "opus-5.5 (Claude Opus 5.5 简写)", desc: "Claude Opus 5.5 快速别名" },
      { id: "sonnet-5.5", name: "sonnet-5.5 (Claude Sonnet 5.5 简写)", desc: "Claude Sonnet 5.5 快速别名" },
      { id: "claude-fable-5-1", name: "claude-fable-5-1 (Claude Fable 5.1)", desc: "官方最强智能体与高阶科学推理模型 (顶尖旗舰)" },
      { id: "claude-opus-5", name: "claude-opus-5 (Claude Opus 5)", desc: "官方顶级旗舰架构设计与复杂推演 (当前旗舰)" },
      { id: "claude-sonnet-5", name: "claude-sonnet-5 (Claude Sonnet 5)", desc: "官方最新主力编码与推理模型 (当前主力)" },
      { id: "claude-opus-4-8", name: "claude-opus-4-8 (Claude Opus 4.8)", desc: "高阶复杂推理模型" },
      { id: "claude-opus-4-6", name: "claude-opus-4-6 (Claude Opus 4.6)", desc: "前沿架构分析与深度推演模型" },
      { id: "claude-sonnet-4-6", name: "claude-sonnet-4-6 (Claude Sonnet 4.6)", desc: "前沿高效编码与推理模型" },
      { id: "claude-opus-4-5-20251101", name: "claude-opus-4-5-20251101 (Claude Opus 4.5)", desc: "高阶深度思维与复杂推演模型" },
      { id: "claude-sonnet-4-5-20250929", name: "claude-sonnet-4-5-20250929 (Claude Sonnet 4.5)", desc: "前沿多步推理与编码模型" },
      { id: "claude-haiku-4-5-20251001", name: "claude-haiku-4-5-20251001 (Claude Haiku 4.5)", desc: "毫秒级响应极速轻量模型" },
      { id: "claude-opus-4-1-20250805", name: "claude-opus-4-1-20250805 (Claude Opus 4.1)", desc: "顶级复杂推理与工程攻坚" },
      { id: "claude-3-7-sonnet-20250219", name: "claude-3-7-sonnet-20250219 (Claude 3.7 Sonnet)", desc: "经典混合推理与编码模型 (早期版本)" },
      { id: "claude-3-5-sonnet-20241022", name: "claude-3-5-sonnet-20241022 (Claude 3.5 Sonnet)", desc: "经典高性价比编码模型" },
      { id: "claude-3-5-haiku-20241022", name: "claude-3-5-haiku-20241022 (Claude 3.5 Haiku)", desc: "极速轻量日常模型" },
    ],
    default_model: "opus",
    supports_effort: true,
    default_effort: "max",
    effort_options: [
      { id: "", name: "⚡ 默认 Effort (跟随配置)", desc: "使用本地配置的 effortLevel" },
      { id: "low", name: "Low (快速 / 低思考量)", desc: "轻量思考，极速响应，节省 Token" },
      { id: "medium", name: "Medium (标准思考量)", desc: "平衡速度与推理质量，适合日常编程" },
      { id: "high", name: "High (深度推理 / 高思考量)", desc: "深入思维链，攻坚复杂架构与排错" },
      { id: "max", name: "Max (最大思考量)", desc: "顶级复杂任务深度多步探索" },
    ],
  },
  antigravity: {
    tool: "antigravity",
    models: [
      { id: "", name: "⚡ 默认模型 (跟随客户端配置: Gemini 4 Argon)", desc: "使用当前 Antigravity 客户端配置的默认模型", is_default: true },
      { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium) · New", desc: "最新 Gemini 4 Argon 主力模型 (Antigravity 默认推荐)" },
      { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High) · New", desc: "Gemini 4 Argon 高思考量深度推理模型" },
      { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low) · New", desc: "Gemini 4 Argon 轻量极速响应模型" },
      { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", desc: "高智能极速响应模型 (无配额限制)" },
      { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)", desc: "极速日常编码与高吞吐分析 (无配额限制)" },
      { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)", desc: "轻量超低延迟模型 (无配额限制)" },
      { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High) · New", desc: "原生嵌入 Antigravity 的顶级旗舰推理模型" },
      { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium) · New", desc: "Claude Opus 5.5 均衡深度思维模型" },
      { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low) · New", desc: "Claude Opus 5.5 快速推理模型" },
      { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High) · New", desc: "原生嵌入 Antigravity 的最新高阶编码模型" },
      { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium) · New", desc: "Claude Sonnet 5.5 日常主力编码模型" },
      { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low) · New", desc: "Claude Sonnet 5.5 极速响应模型" },
      { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", desc: "开源高性价比大模型" },
      { id: "pro", name: "pro (官方动态 Pro 旗舰阶梯)", desc: "标准 Pro 阶梯 (自动映射最新 Gemini 4 Argon / Claude Opus 5.5)" },
      { id: "flash", name: "flash (官方动态 Flash 极速阶梯)", desc: "标准 Flash 阶梯 (自动映射最新 Gemini 3.8 Flash)" },
      { id: "flash_lite", name: "flash_lite (官方动态超轻量阶梯)", desc: "超轻量阶梯" },
    ],
    default_model: "gemini-4-argon-medium",
    supports_effort: false,
    default_effort: "",
    effort_options: [],
  },
  workbuddy: {
    tool: "workbuddy",
    models: [
      { id: "", name: "⚡ 默认模型 (跟随 WorkBuddy 配置)", desc: "使用当前 WorkBuddy 客户端配置的默认模型", is_default: true },
      { id: "fast-model", name: "快速", desc: "优先响应速度，适合简单任务与快速问答" },
      { id: "balanced-model", name: "均衡", desc: "兼顾速度与质量，适合大多数日常工作" },
      { id: "deep-model", name: "极致", desc: "优先深度与准确性，适合复杂分析和高要求任务" },
      { id: "hy4-preview", name: "Hy4 preview", desc: "混元思考模型，具有增强的推理能力" },
      { id: "hy3", name: "Hy3", desc: "混元思考模型，具有增强的推理能力" },
      { id: "hy3-x", name: "Hy3", desc: "混元思考模型，具有增强的推理能力" },
      { id: "step-5-preview", name: "Step-5-Preview", desc: "阶跃 StepFun 面向真实任务的新一代旗舰基模" },
      { id: "space-bunny", name: "Space-Bunny", desc: "推理速度极快，编码能力强劲，并支持原生多模态输入的匿名大模型" },
      { id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", desc: "DeepSeek V4.1 Flash，支持 1M 上下文" },
      { id: "glm-5.3", name: "GLM-5.3", desc: "旗舰模型，擅长复杂软件工程与长程 Agent 任务" },
      { id: "glm-5.3-flash", name: "GLM-5.3-Flash", desc: "原生多模态模型，擅长视觉理解与专业任务" },
      { id: "glm-5.2", name: "GLM-5.2", desc: "1M 上下文，擅长长程任务" },
      { id: "glm-5.1", name: "GLM-5.1", desc: "能力均衡，适合日常使用" },
      { id: "glm-5v-turbo", name: "GLM-5v-Turbo", desc: "原生多模态模型" },
      { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", desc: "原生多模态，擅长 office、agentic、编程任务" },
      { id: "minimax-m3", name: "MiniMax-M3", desc: "原生多模态，擅长代码、智能体任务" },
      { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", desc: "Kimi 全新旗舰模型，办公、代码、3D 创作与长程 Agent" },
      { id: "kimi-k3-1", name: "Kimi-K3", desc: "擅长处理复杂的长程自主任务，前端开发能力突出" },
      { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", desc: "擅长处理复杂的长程自主任务" },
      { id: "deepseek-v4-pro", name: "Deepseek-V4-Pro", desc: "DeepSeek 旗舰模型，支持 1M 上下文窗口" },
      { id: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6-Pro", desc: "旗舰推理模型，面向专业、长程、复杂工作流" },
    ],
    default_model: "",
    supports_effort: true,
    default_effort: "medium",
    effort_options: [
      { id: "", name: "⚡ 默认思考量 (跟随 WorkBuddy 配置)", desc: "使用当前模型默认思考深度" },
      { id: "minimal", name: "Minimal (极简思考)", desc: "最低思考开销，极速直出" },
      { id: "low", name: "Low (低思考量)", desc: "轻量思考，快速响应" },
      { id: "medium", name: "Medium (中等思考量)", desc: "平衡推理速度与深度" },
      { id: "high", name: "High (高思考量)", desc: "深入推理，适合复杂编码" },
      { id: "xhigh", name: "XHigh (超高思考量)", desc: "高强度多步逻辑推演" },
      { id: "max", name: "Max (最大思考量)", desc: "全量深度思维链探索" },
    ],
  },
};

/**
 * Antigravity's live quota list is the authority on which models the client offers right now. A model from the
 * capability list (device report or fallback) is only added on top when it is another thinking level of a live
 * model: one whose family is gone (an older generation) or the bare family name of leveled live models is stale.
 * Derived from the live list instead of a hand-kept list of old model names, so it follows model updates by itself.
 */
export function isStaleAgyExtra(id: string, liveIds: Iterable<string>): boolean {
  const families = new Set<string>();
  const live = new Set<string>();
  for (const raw of liveIds) {
    const lid = raw.trim().toLowerCase();
    if (!lid) continue;
    live.add(lid);
    families.add(modelFamily("antigravity", lid));
  }
  const mid = id.trim().toLowerCase();
  const fam = modelFamily("antigravity", mid);
  if (!families.has(fam)) return true;
  // "gpt-oss-120b" when the client lists "gpt-oss-120b-medium": the bare name is not a model the client runs
  return fam === mid && !live.has(mid);
}

export async function resolveAgentCapabilities(
  deps: Deps,
  user: UserRow,
  tool: string,
  deviceId: string | null,
  fresh: string | null,
): Promise<Record<string, unknown>> {
  const toolKey = (tool || "codex").toLowerCase().trim();
  if (fresh && ["1", "true", "yes"].includes(fresh.toLowerCase()) && wsManager.hasOnlineDevices()) {
    await wsManager.broadcast({ type: "get_agent_capabilities" }).catch((diagErr) => { logServerDiagIfUnexpected("ask.resolveAgentCapabilities.L273", diagErr); });
    await new Promise((r) => setTimeout(r, 350));
  }

  const live = getCachedDeviceCapabilities(deviceId, toolKey, user, deps.settings);
  const quotasReport = getCachedDeviceQuotas(deviceId, user, deps.settings);
  const quotaToolKey = toolKey === "claude" || toolKey === "claude_code" ? "claude_code" : toolKey;
  const quotaTools = (quotasReport?.tools && typeof quotasReport.tools === "object" ? quotasReport.tools : {}) as Record<string, unknown>;
  const quotaTool = (quotaTools[quotaToolKey] && typeof quotaTools[quotaToolKey] === "object" ? quotaTools[quotaToolKey] : {}) as Record<string, unknown>;
  const quotaModels = Array.isArray(quotaTool.models) ? (quotaTool.models as Record<string, unknown>[]) : null;

  let baseCaps: Record<string, unknown> | null = live && Array.isArray(live.models) && live.models.length ? live : null;
  if (!baseCaps && toolKey === "antigravity" && quotaModels?.length) {
    baseCaps = { ...FALLBACK_AGENT_CAPABILITIES.antigravity };
  }

  if (baseCaps) {
    let normModels: Record<string, unknown>[] = [];
    for (const m of (baseCaps.models as unknown[]) || []) {
      if (m && typeof m === "object") normModels.push({ ...(m as Record<string, unknown>) });
      else if (typeof m === "string") normModels.push({ id: m, name: m, desc: "" });
    }
    if (toolKey === "antigravity" && quotaModels?.length) {
      const details = (quotaTool.details && typeof quotaTool.details === "object" ? quotaTool.details : {}) as Record<string, unknown>;
      const defaultLabel = String(details.default_model_label || quotaModels[0]?.label || "");
      const defaultId = String(details.default_model_id || quotaModels[0]?.model_id || "");
      const merged: Record<string, unknown>[] = [
        {
          id: "",
          name: defaultLabel ? `⚡ 默认模型 (跟随客户端配置: ${defaultLabel})` : "⚡ 默认模型 (跟随 Antigravity 客户端配置)",
          desc: defaultId ? `当前 Antigravity 客户端默认配置: ${defaultLabel} (${defaultId})` : "使用当前 Antigravity 客户端默认模型",
          is_default: true,
        },
      ];
      const seen = new Set<string>([""]);
      const liveIds = quotaModels.map((qm) => String(qm.model_id ?? ""));
      for (const qm of quotaModels) {
        const mid = String(qm.model_id ?? "").trim();
        const label = String(qm.label || mid).trim();
        if (!mid || seen.has(mid)) continue;
        seen.add(mid);
        const statusTxt = String(qm.status_text || "实时可用").trim();
        merged.push({
          id: mid,
          name: mid === defaultId ? `${label} (当前客户端配置)` : label,
          desc: `${statusTxt} (Antigravity 实时同步)`,
        });
      }
      for (const ex of normModels) {
        const eid = String(ex.id ?? "").trim();
        if (!eid || seen.has(eid) || isStaleAgyExtra(eid, liveIds)) continue;
        seen.add(eid);
        merged.push(ex);
      }
      normModels = merged;
    }
    const copy: Record<string, unknown> = { ...baseCaps, models: normModels };
    if (toolKey === "antigravity" && quotaModels?.length) {
      const details = (quotaTool.details && typeof quotaTool.details === "object" ? quotaTool.details : {}) as Record<string, unknown>;
      copy.default_model = details.default_model_id || quotaModels[0]?.model_id || copy.default_model || "";
    }
    return copy;
  }

  return (
    FALLBACK_AGENT_CAPABILITIES[toolKey] ?? {
      tool: toolKey,
      models: [{ id: "", name: "⚡ 默认模型 (跟随客户端/CLI配置)", desc: "使用客户端配置默认模型", is_default: true }],
      default_model: "",
      supports_effort: false,
      default_effort: "",
      effort_options: [],
    }
  );
}

export const askRoutes = new Hono<AppEnv>();

// Mount conversation CRUD routes under /api/ask
askRoutes.route("/", askConversationRoutes);

askRoutes.post("/warmup", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  await Promise.allSettled([getPublishedProfile(deps.db, user), getUserDurableCorrections(deps.redis(), user.id)]);
  return c.json({ warmed: true, timestamp: new Date().toISOString() });
});

askRoutes.get("/runs", async (c) => {
  const user = await currentUser(c);
  const recent = queryInt(c, "recent", 0, { ge: 0, le: 86400 });
  const all = await askRuns.listForUser(user.id, recent <= 0);
  if (recent <= 0) return c.json(all);
  const cutoff = Date.now() / 1000 - recent;
  return c.json(all.filter((r) => !r.done || (r.finished_at !== null && r.finished_at >= cutoff)));
});

askRoutes.get("/runs/active", async (c) => {
  const user = await currentUser(c);
  return c.json({ runs: await askRuns.listForUser(user.id, true) });
});

askRoutes.get("/conversations/:conv_id/run", async (c) => {
  const user = await currentUser(c);
  const convId = c.req.param("conv_id");
  const run = await askRuns.getForConversation(convId);
  if (!run || run.userId !== user.id) throw new HttpError(404, "no run");
  return c.json(run.summary());
});

askRoutes.get("/conversations/:conv_id/stream", async (c) => {
  const user = await currentUser(c);
  const convId = c.req.param("conv_id");
  const after = queryInt(c, "after", 0, { ge: 0, le: 100_000 });
  const run = await askRuns.getForConversation(convId);
  if (!run || run.userId !== user.id) throw new HttpError(404, "no run");

  const body = createSseRunStream(run, after, c.req.raw.signal, "ask.start.L397");
  return new Response(body, { status: 200, headers: SSE_HEADERS });
});

askRoutes.post("/conversations/:conv_id/followups", async (c) => {
  const user = await currentUser(c);
  const convId = pathUuid(c, "conv_id");
  const body = await parseJsonObject(c);
  const text = String(body.text ?? "");
  if (text.length > 50_000) throw new HttpError(400, "追问内容过长（最多 50000 字符）");
  return c.json({ queued: await addFollowup(user.id, convId, text) });
});

askRoutes.get("/conversations/:conv_id/followups", async (c) => {
  const user = await currentUser(c);
  const convId = pathUuid(c, "conv_id");
  const takeRaw = (c.req.query("take") || "").toLowerCase();
  const take = takeRaw === "true" || takeRaw === "1" || takeRaw === "yes";
  const items = take ? await popFollowups(user.id, convId) : await peekFollowups(user.id, convId);
  return c.json({ items });
});

askRoutes.delete("/conversations/:conv_id/followups", async (c) => {
  const user = await currentUser(c);
  const convId = pathUuid(c, "conv_id");
  const body = await parseJsonObject(c);
  const text = String(body.text ?? "");
  return c.json({ removed: await removeFollowup(user.id, convId, text) });
});

askRoutes.post("/conversations/:conv_id/cancel", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const convId = c.req.param("conv_id");
  askRuns.bindDeps(deps);
  const res = await askRuns.cancel(convId, user.id);
  if (!res.cancelled) throw new HttpError(404, "no running task");
  return c.json({ status: "cancelling" });
});

askRoutes.get("/capabilities", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  return c.json(await resolveAgentCapabilities(deps, user, c.req.query("tool") || "codex", c.req.query("device_id") || null, c.req.query("fresh") || null));
});

askRoutes.get("/agent/capabilities", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  return c.json(await resolveAgentCapabilities(deps, user, c.req.query("tool") || "codex", c.req.query("device_id") || null, c.req.query("fresh") || null));
});

const ASK_RATE_LIMIT_MAX = 60;
const ASK_RATE_LIMIT_WINDOW = 60;
const ASK_MAX_QUESTION_CHARS = 200_000;
const ASK_MAX_IMAGES = 16;
const ASK_JSON_MAX_BYTES = 16 * 1024 * 1024;
const AI_TAIL_TURNS_LIMIT = 40;

askRoutes.post("/", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const redis = deps.redis();
  const rlKey = `ask:user:${user.id}`;
  await rateLimit.check(redis, rlKey, ASK_RATE_LIMIT_MAX);
  await rateLimit.hit(redis, rlKey, ASK_RATE_LIMIT_WINDOW);
  const body = await parseJsonObject(c, { maxBytes: ASK_JSON_MAX_BYTES });
  const rawImages = Array.isArray(body.images) ? body.images.filter((x): x is string => typeof x === "string") : [];
  if (rawImages.length > ASK_MAX_IMAGES) {
    throw new HttpError(400, `单次提问最多附带 ${ASK_MAX_IMAGES} 张图片`);
  }
  const images = rawImages;
  const attachments = normalizeTurnAttachments(body.attachments, user.id, resolveMaxAttachmentBytes(deps.settings));
  const rawQuestion = String(body.question ?? "").trim();
  if (rawQuestion.length > ASK_MAX_QUESTION_CHARS) {
    throw new HttpError(413, `提问内容超过上限（最多 ${ASK_MAX_QUESTION_CHARS} 字符）`);
  }
  const question =
    rawQuestion ||
    (attachments.length > 0
      ? attachments.length === 1
        ? `请分析附件：${attachments[0]!.name}`
        : `请分析这 ${attachments.length} 个附件`
      : images.length > 0
        ? "请分析这张图片"
        : "");
  if (!question) throw new HttpError(400, "question is required");

  const requestId = typeof body.request_id === "string" && body.request_id.trim() ? body.request_id.trim() : null;
  const executionMode = String(body.execution_mode ?? "ai").trim().toLowerCase() || "ai";
  const deviceIdRaw = typeof body.device_id === "string" ? body.device_id.trim() : "";
  const cwd = typeof body.cwd === "string" ? body.cwd.trim() || null : null;
  const model = typeof body.model === "string" ? body.model.trim() || null : null;
  const sessionId = typeof body.session_id === "string" ? body.session_id.trim() || null : null;
  const permissionMode = normalizePermissionMode(typeof body.permission_mode === "string" ? body.permission_mode : "full");
  const projectId = typeof body.project_id === "string" ? body.project_id.trim() || null : null;

  const reqConfig: Record<string, unknown> = {
    execution_mode: executionMode,
    ...(body.model !== undefined ? { model: body.model } : {}),
    ...(body.effort !== undefined ? { effort: body.effort } : {}),
    ...(body.permission_mode !== undefined ? { permission_mode: permissionMode } : {}),
    ...(body.project_id !== undefined ? { project_id: body.project_id } : {}),
    ...(body.session_id !== undefined ? { session_id: body.session_id } : {}),
    ...(body.worktree !== undefined ? { worktree: Boolean(body.worktree) } : {}),
    ...(body.source_device_id !== undefined ? { source_device_id: body.source_device_id } : {}),
    ...(body.compact_mode !== undefined ? { compact_mode: Boolean(body.compact_mode) } : {}),
  };

  const reqConvId = typeof body.conversation_id === "string" ? body.conversation_id : null;
  // Peek previous provider metadata BEFORE getOrCreateConversation merges reqConfig.execution_mode.
  // Never pull the multi-MB `turns` JSONB column on this hot path unless actually needed.
  let prevExecutionMode: string | null = null;
  let prevProviderSessions: Record<string, string> = {};
  let prevRewoundAt: string | null = null;
  let prevMessageCount = 0;
  let prevConfigMode: string | null = null;
  let prevConvFound = false;
  if (reqConvId) {
    try {
      const [prevRow] = await deps.db
        .select({ config: askConversations.config, messageCount: askConversations.messageCount })
        .from(askConversations)
        .where(and(eq(askConversations.id, reqConvId), eq(askConversations.userId, user.id)))
        .limit(1);
      if (prevRow) {
        prevConvFound = true;
        prevMessageCount = Number(prevRow.messageCount ?? 0);
        const pCfg = (prevRow.config && typeof prevRow.config === "object" ? prevRow.config : {}) as Record<string, unknown>;
        if (typeof pCfg.last_execution_mode === "string" && pCfg.last_execution_mode.trim()) {
          prevExecutionMode = pCfg.last_execution_mode.trim().toLowerCase();
        }
        if (typeof pCfg.execution_mode === "string" && pCfg.execution_mode.trim()) {
          prevConfigMode = pCfg.execution_mode.trim().toLowerCase();
        }
        if (pCfg.provider_sessions && typeof pCfg.provider_sessions === "object" && !Array.isArray(pCfg.provider_sessions)) {
          prevProviderSessions = { ...(pCfg.provider_sessions as Record<string, string>) };
        }
        if (typeof pCfg._rewound_at === "string" && pCfg._rewound_at) {
          prevRewoundAt = pCfg._rewound_at;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask.top.L538", diagErr);
    }
  }

  const allowProviderSwitch = Boolean(prevExecutionMode && prevExecutionMode !== executionMode);
  const conv = await getOrCreateConversation(deps.db, user, {
    conversationId: reqConvId,
    title: question.slice(0, 60),
    deviceId: deviceIdRaw || null,
    cwd,
    config: reqConfig,
    allowProviderSwitch,
  });
  const convId = conv.id;
  const convTitle = conv.title;
  const convCfgObj = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
  const hasKnownTurns = prevMessageCount > 0 || conv.messageCount > 0;
  const needsLegacySample =
    prevConvFound &&
    !prevExecutionMode &&
    (hasKnownTurns || Boolean(prevConfigMode && prevConfigMode !== executionMode));
  const needsConfigSample =
    prevConvFound &&
    hasKnownTurns &&
    (!convCfgObj.execution_mode || convCfgObj.execution_mode === "ai") &&
    convCfgObj.session_id === undefined;

  let sampledTail: Record<string, unknown>[] | null = null;
  if (needsLegacySample || needsConfigSample) {
    sampledTail = (await tailTurns(deps.db, convId, 6, conv.turnsStorage)) as unknown as Record<string, unknown>[];
  }
  if (!prevExecutionMode && prevConvFound) {
    let lastTurnMode: string | null = null;
    if (sampledTail) {
      for (let i = sampledTail.length - 1; i >= 0; i--) {
        const m = sampledTail[i]?.execution_mode;
        if (typeof m === "string" && m.trim()) {
          lastTurnMode = m.trim().toLowerCase();
          break;
        }
      }
    }
    const hadTurns = hasKnownTurns || (sampledTail ? sampledTail.length > 0 : false);
    prevExecutionMode = lastTurnMode || (prevConfigMode && hadTurns ? prevConfigMode : null);
  }

  const effCfg = inferConversationConfig(conv, sampledTail);
  const effMode = String(effCfg.execution_mode || executionMode || "ai").toLowerCase();

  let loadedTurns: HistoryTurn[] | null = Array.isArray(conv.turns)
    ? ((conv.turns as HistoryTurn[]).slice(-AI_TAIL_TURNS_LIMIT))
    : null;
  const getTurns = async (): Promise<HistoryTurn[]> => {
    if (loadedTurns !== null) return loadedTurns;
    loadedTurns = (await tailTurns(deps.db, convId, AI_TAIL_TURNS_LIMIT, conv.turnsStorage)) as unknown as HistoryTurn[];
    return loadedTurns;
  };
  const hasPriorTurns = async (): Promise<boolean> => {
    if (hasKnownTurns) return true;
    if (loadedTurns !== null) return loadedTurns.length > 0;
    if (sampledTail !== null) return sampledTail.length > 0;
    if (!prevConvFound) return false;
    return (await turnCount(deps.db, convId, conv.turnsStorage)) > 0;
  };

  // Extract live correction directives from user prompt
  const liveExtracted = extractLiveCorrectionRules(question);
  const liveRules = liveExtracted.length
    ? await saveSessionLiveRules(deps.redis(), user.id, convId, liveExtracted)
    : await getSessionLiveRules(deps.redis(), user.id, convId);

  // Mode 1: Direct remote agent / shell / ACP execution
  const deviceCapsForMode = deviceIdRaw ? getCachedDeviceCapabilities(deviceIdRaw, null, user, deps.settings) : null;
  if (isDirectAgentMode(effMode, deviceCapsForMode)) {
    // Sent "" is an explicit choice (no session / no project / device default folder), so it must not fall back
    // to what the conversation used before; omitted (undefined/null) falls back when continuing an existing conversation.
    const chosen = (sent: unknown, key: string, fallback?: string | null): string | null => {
      if (sent !== undefined && sent !== null) {
        const s = String(sent).trim();
        return s || null;
      }
      if (!reqConvId) return null;
      const saved = effCfg[key];
      if (typeof saved === "string" && saved.trim()) return saved.trim();
      return fallback && fallback.trim() ? fallback.trim() : null;
    };

    const resolved = await resolveConcreteDeviceForConv(deps.db, user, deviceIdRaw || null, conv);
    let targetDevice = resolved.deviceId || deviceIdRaw;
    const effCwd = chosen(body.cwd, "cwd", conv.cwd);
    const effProjectId = chosen(body.project_id, "project_id");
    const effModel = chosen(body.model, "model");
    const effEffort = chosen(body.effort, "effort");
    const effSourceDeviceId = effMode !== "shell" ? chosen(body.source_device_id, "source_device_id") : null;

    const maySwitch = effMode !== "shell" && Boolean(prevExecutionMode) && prevExecutionMode !== effMode;
    const mayRewind = effMode !== "shell" && Boolean(prevRewoundAt);
    const priorExist = maySwitch || mayRewind ? await hasPriorTurns() : false;
    const switchedProvider = maySwitch && priorExist;
    const isRewoundContinuation = mayRewind && priorExist;

    let effSid = effMode === "shell" ? null : chosen(body.session_id, "session_id");
    let portableContext: string | null = null;
    if (isRewoundContinuation || switchedProvider) {
      const priorTurns = await getTurns();
      let evidenceBlock = "";
      try {
        const recentTasks = await deps.db
          .select({
            id: deviceTasks.id,
            status: deviceTasks.status,
            payload: deviceTasks.payload,
            events: deviceTasks.events,
            error: deviceTasks.error,
            createdAt: deviceTasks.createdAt,
          })
          .from(deviceTasks)
          .where(and(eq(deviceTasks.userId, user.id), sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`))
          .orderBy(desc(deviceTasks.createdAt))
          .limit(8);
        let scopedTasks = recentTasks;
        if (isRewoundContinuation && priorTurns.length) {
          const lastKeptRaw = (priorTurns[priorTurns.length - 1] as Record<string, unknown> | undefined)?.created_at;
          const cutoffMs = typeof lastKeptRaw === "string" ? Date.parse(lastKeptRaw) : NaN;
          if (Number.isFinite(cutoffMs)) {
            scopedTasks = recentTasks.filter((t) => {
              const tMs = typeof t.createdAt === "string" ? Date.parse(t.createdAt) : NaN;
              return !Number.isFinite(tMs) || tMs <= cutoffMs + 60_000;
            });
          }
        }
        evidenceBlock = buildHandoffEvidenceBlock(scopedTasks, { conversationId: convId });
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask.handoffEvidence.query", diagErr, { convId });
      }

      if (isRewoundContinuation) {
        effSid = null;
        portableContext = buildPortableHandoffContext(priorTurns, {
          toMode: effMode,
          rewound: true,
          evidenceBlock,
        });
      } else {
        // Never pass the previous provider's incompatible session_id to a different provider;
        // reuse this provider's own stored session_id if returning, and carry budgeted portable context.
        effSid = sessionId && sessionId !== effCfg.session_id ? sessionId : prevProviderSessions[effMode] || null;
        portableContext = buildPortableHandoffContext(priorTurns, {
          fromMode: prevExecutionMode,
          toMode: effMode,
          evidenceBlock,
        });
      }
    }

    if (effMode !== "shell" && effSid) {
      const [recSid, recDev] = await reconcileSessionDevice(deps.db, user, deps.settings, effMode, targetDevice || null, effSid, { allowCrossDevice: true });
      effSid = recSid;
      if (recDev) targetDevice = recDev;
    }
    if (!targetDevice) throw new HttpError(400, "直接调度本地智能体模式必须指定目标设备 (device_id)");

    const fork = typeof body.fork === "boolean" ? body.fork : null;
    const compactMode = typeof body.compact_mode === "boolean" ? body.compact_mode : null;
    const worktree = typeof body.worktree === "boolean" ? body.worktree : Boolean(effCfg.worktree);
    const worktreePath = worktree && typeof effCfg.worktree_path === "string" && effCfg.worktree_path ? effCfg.worktree_path : null;
    const worktreeBranch = worktree && typeof effCfg.worktree_branch === "string" && effCfg.worktree_branch ? effCfg.worktree_branch : null;
    const timeoutSeconds = typeof body.timeout_seconds === "number" && Number.isFinite(body.timeout_seconds) ? body.timeout_seconds : undefined;
    const userCreatedAt = new Date().toISOString();

    const factory: RunStreamFactory = async function* (runDeps, runUser, signal) {
      yield `data: ${JSON.stringify({ type: "conversation_id", id: convId, title: convTitle, execution_mode: effMode, user_created_at: userCreatedAt })}\n\n`;
      for await (const frame of directAgentStream(
        runDeps,
        runUser,
        {
          convId,
          convTitle,
          question,
          device: targetDevice,
          executionMode: effMode === "shell" ? "shell" : effMode,
          action: effMode === "shell" ? "shell" : "agent",
          cwd: effCwd,
          sessionId: effSid,
          permissionMode,
          model: effModel,
          effort: effEffort,
          projectId: effProjectId,
          fork,
          compactMode,
          sourceDeviceId: effSourceDeviceId,
          worktree,
          worktreePath,
          worktreeBranch,
          portableContext,
          switchedFromMode: switchedProvider ? prevExecutionMode : null,
          timeoutSeconds,
          images,
          attachments,
          liveRules,
          checkpoint: { user_created_at: userCreatedAt },
        },
        signal,
      )) {
        yield frame;
      }
      await bustConvList(runDeps, runUser.id);
    };

    return runResponse(deps, convId, user, question, requestId, factory, {
      executionMode: effMode,
      model: effModel,
      deviceName: resolved.deviceName || targetDevice,
      title: convTitle,
      images,
      attachments,
      resume: {
        kind: "direct_agent",
        kwargs: {
          conv_id: convId,
          conv_title: convTitle,
          question,
          device: targetDevice,
          execution_mode: effMode,
          cwd: effCwd,
          session_id: effSid,
          permission_mode: permissionMode,
          model: effModel,
          effort: effEffort,
          project_id: effProjectId,
          ...(timeoutSeconds !== undefined ? { timeout_seconds: timeoutSeconds } : {}),
        },
      },
      signal: c.req.raw.signal,
    });
  }

  // Pre-check that either system AI or the user's own enabled model is configured before starting a run.
  // When no HTTP API key is configured, automatically route `/ask` to the user's online device local agent
  // (Antigravity / Claude Code / Codex / WorkBuddy / Gemini CLI) with quota protection.
  if (!getAiProviders(deps.settings, { user }).length) {
    const bridge = await inspectUserBridgeStatus(deps, user, {
      includeInteractiveAgents: true,
      lightweightModel: false,
    }).catch(() => null);
    const target = bridge?.enabled ? bridge.active_target : null;
    if (target) {
      const bridgeMode = target.agent;
      const bridgeDevice = target.device_id;
      const bridgeModel =
        (typeof body.model === "string" && body.model.trim() ? body.model.trim() : null) ||
        target.model ||
        null;
      const bridgeCwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : null;
      const bridgeSid = typeof body.session_id === "string" && body.session_id.trim() ? body.session_id.trim() : null;
      const bridgeEffort = typeof body.effort === "string" && body.effort.trim() ? body.effort.trim() : null;
      const userCreatedAt = new Date().toISOString();
      const timeoutSeconds =
        typeof body.timeout_seconds === "number" && Number.isFinite(body.timeout_seconds)
          ? body.timeout_seconds
          : undefined;

      const factory: RunStreamFactory = async function* (runDeps, runUser, signal) {
        yield `data: ${JSON.stringify({
          type: "conversation_id",
          id: convId,
          title: convTitle,
          execution_mode: bridgeMode,
          user_created_at: userCreatedAt,
        })}\n\n`;
        yield `data: ${JSON.stringify({
          type: "status",
          stage: "local_agent_bridge",
          message: `未配置大模型 API Key，已自动使用设备「${target.device_name}」的 ${target.agent_label} 额度回答`,
        })}\n\n`;
        for await (const frame of directAgentStream(
          runDeps,
          runUser,
          {
            convId,
            convTitle,
            question,
            device: bridgeDevice,
            executionMode: bridgeMode,
            action: "agent",
            cwd: bridgeCwd,
            sessionId: bridgeSid,
            permissionMode,
            model: bridgeModel,
            effort: bridgeEffort,
            projectId,
            fork: null,
            compactMode: null,
            sourceDeviceId: null,
            worktree: false,
            worktreePath: null,
            worktreeBranch: null,
            portableContext: "",
            switchedFromMode: null,
            timeoutSeconds,
            images,
            attachments,
            liveRules,
            checkpoint: { user_created_at: userCreatedAt },
          },
          signal,
        )) {
          yield frame;
        }
        await bustConvList(runDeps, runUser.id);
      };

      return runResponse(deps, convId, user, question, requestId, factory, {
        executionMode: bridgeMode,
        model: bridgeModel,
        deviceName: target.device_name,
        title: convTitle,
        images,
        attachments,
        resume: {
          kind: "direct_agent",
          kwargs: {
            conv_id: convId,
            conv_title: convTitle,
            question,
            device: bridgeDevice,
            execution_mode: bridgeMode,
            cwd: bridgeCwd,
            session_id: bridgeSid,
            permission_mode: permissionMode,
            model: bridgeModel,
            effort: bridgeEffort,
            project_id: projectId,
            ...(timeoutSeconds !== undefined ? { timeout_seconds: timeoutSeconds } : {}),
          },
        },
        signal: c.req.raw.signal,
      });
    }

    throw new HttpError(
      503,
      "AI provider not configured（未配置大模型 API Key，且当前无在线设备可用 Agent；请保持一台已登录 Antigravity / Claude Code / Codex / WorkBuddy 的设备在线，或在设置中填写 API Key）",
    );
  }

  // Mode 2: Multi-tool AI Orchestrator (default "ai" or "agent")
  const turns = await getTurns();
  const knownTotalTurns = Math.max(prevMessageCount, conv.messageCount || 0, turns.length);
  const windowOffset = Math.max(0, knownTotalTurns - turns.length);
  const rawCompactState = (effCfg[CHECKPOINT_CONFIG_KEY] as CompactState | undefined) ?? null;
  const scopedCompactState: CompactState | null =
    rawCompactState && windowOffset > 0
      ? {
          ...rawCompactState,
          covered_turns: Math.max(0, Number(rawCompactState.covered_turns ?? 0) - windowOffset),
        }
      : rawCompactState;
  if (effMode === "ai" || effMode === "agent" || body.use_agent !== false) {
    const factory: RunStreamFactory = async function* (runDeps, runUser, signal) {
      const started = Date.now();
      const userCreatedAt = new Date().toISOString();
      yield `data: ${JSON.stringify({ type: "conversation_id", id: convId, title: convTitle, execution_mode: "ai", user_created_at: userCreatedAt })}\n\n`;

      let answer = "";
      let thinking = "";
      let toolCalls: Record<string, unknown>[] = [];
      let steps: Record<string, unknown>[] = [];
      let sources: Record<string, unknown>[] = [];
      let assistantAt = new Date().toISOString();
      let durationMs = 0;

      try {
        const attachmentContext = attachments.length
          ? await extractAttachmentContextForAi(runDeps.settings, runUser.id, attachments).catch(() => "")
          : "";
        const gen = runAgentLoop(runDeps, runUser, {
          question,
          history: turns,
          compactState: scopedCompactState,
          images,
          attachmentContext,
          model,
          project: projectId,
          conversationId: convId,
          liveRules,
          enableDeviceTools: deviceIdRaw !== "ask_only",
          deviceId: deviceIdRaw || null,
          cwd: cwd || conv.cwd || (typeof effCfg.cwd === "string" ? effCfg.cwd : null),
          signal,
          onCompactUpdate: async (state) => {
            const absState: CompactState =
              windowOffset > 0
                ? { ...state, covered_turns: windowOffset + Number(state.covered_turns ?? 0) }
                : state;
            const patchJson = JSON.stringify(withoutNul({ [CHECKPOINT_CONFIG_KEY]: absState }));
            await runDeps.db
              .update(askConversations)
              .set({
                config: sql`coalesce(${askConversations.config}, '{}'::jsonb) || ${patchJson}::jsonb` as unknown as typeof askConversations.$inferInsert.config,
              })
              .where(
                and(
                  eq(askConversations.id, convId),
                  eq(askConversations.userId, user.id),
                  sql`coalesce(${askConversations.config}->'_ai_compact', 'null'::jsonb) = ${JSON.stringify(rawCompactState)}::jsonb`,
                ),
              );
          },
        });
        while (true) {
          const next = await gen.next();
          if (next.done) {
            answer = next.value.answer;
            thinking = next.value.thinking;
            toolCalls = next.value.toolCalls;
            steps = next.value.steps;
            sources = next.value.sources;
            break;
          }
          yield `data: ${JSON.stringify(next.value)}\n\n`;
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        yield `data: ${JSON.stringify({ type: "error", message: `生成失败: ${msg}` })}\n\n`;
        return;
      } finally {
        durationMs = Date.now() - started;
        if (answer || thinking || toolCalls.length || steps.length) {
          const saved = await appendConversationTurns(runDeps.db, convId, {
            settings: runDeps.settings,
            userId: runUser.id,
            question,
            answer: answer || "已完成处理。",
            thinking: thinking || null,
            toolCalls: toolCalls.length ? toolCalls : null,
            steps: steps.length ? steps : null,
            sources: sources.length ? sources : null,
            images,
            attachments: attachments.length ? attachments : null,
            userCreatedAt,
            startedAt: userCreatedAt,
            durationMs,
            model,
            executionMode: "ai",
          });
          assistantAt = saved.assistantCreatedAt;
          await bustConvList(runDeps, runUser.id);
        }
      }

      yield `data: ${JSON.stringify({ type: "done", assistant_created_at: assistantAt, duration_ms: durationMs })}\n\n`;
    };

    return runResponse(deps, convId, user, question, requestId, factory, {
      executionMode: "ai",
      model,
      deviceName: null,
      title: convTitle,
      images,
      attachments,
      signal: c.req.raw.signal,
    });
  }

  // Mode 3: Pure RAG streaming
  const factory: RunStreamFactory = async function* (runDeps, runUser, signal) {
    const started = Date.now();
    const userCreatedAt = new Date().toISOString();
    yield `data: ${JSON.stringify({ type: "conversation_id", id: convId, title: convTitle })}\n\n`;

    const contKind = classifyContinuation(question, turns);
    const docs = contKind === "continue" ? [] : await retrieveDocuments(runDeps.db, runDeps.settings, runDeps.redis(), runUser, question, typeof body.tool_id === "string" ? body.tool_id : null, typeof body.days === "number" ? body.days : null);
    if (docs.length) yield `data: ${JSON.stringify({ type: "sources", sources: docs })}\n\n`;

    const attachmentContext = attachments.length
      ? await extractAttachmentContextForAi(runDeps.settings, runUser.id, attachments).catch(() => "")
      : "";
    const { messages } = await buildMessages(runDeps.db, runDeps.redis(), runUser, {
      question,
      contextItems: docs.map((d) => ({ tool_id: d.tool_id, title: d.title, relative_path: d.relative_path, synced_at: d.synced_at, snippet: d.excerpt })),
      history: turns,
      images,
      attachmentContext,
      project: projectId,
      liveRules,
    });

    let answerBuf = "";
    let thinkingBuf = "";
    let assistantAt = new Date().toISOString();
    let durationMs = 0;

    try {
      for await (const chunk of streamChatCompletion(runDeps.settings, runDeps.redis(), messages, {
        temperature: 0.3,
        maxTokens: 2500,
        user: runUser,
        model,
        signal,
      })) {
        if (chunk.type === "thinking") {
          thinkingBuf += chunk.text;
          yield `data: ${JSON.stringify({ type: "thinking", text: chunk.text })}\n\n`;
        } else {
          answerBuf += chunk.text;
          yield `data: ${JSON.stringify({ type: "delta", text: chunk.text })}\n\n`;
        }
      }
    } catch (e) {
      yield `data: ${JSON.stringify({ type: "error", message: `生成失败: ${e instanceof Error ? e.message : String(e)}` })}\n\n`;
      return;
    } finally {
      durationMs = Date.now() - started;
      const cleanAnswer = cleanGuardrailOutput(answerBuf);
      if (cleanAnswer) {
        const saved = await appendConversationTurns(runDeps.db, convId, {
          settings: runDeps.settings,
          userId: runUser.id,
          question,
          answer: cleanAnswer,
          thinking: thinkingBuf || null,
          sources: docs as unknown as Record<string, unknown>[],
          images,
          attachments: attachments.length ? attachments : null,
          userCreatedAt,
          durationMs,
        });
        assistantAt = saved.assistantCreatedAt;
        await bustConvList(runDeps, runUser.id);
      }
    }

    yield `data: ${JSON.stringify({ type: "done", assistant_created_at: assistantAt, duration_ms: durationMs })}\n\n`;
  };

  return runResponse(deps, convId, user, question, requestId, factory, {
    executionMode: "rag",
    model,
    deviceName: null,
    title: convTitle,
    images,
    attachments,
    signal: c.req.raw.signal,
  });
});

export const agentCapabilitiesRoutes = new Hono<AppEnv>();
agentCapabilitiesRoutes.get("/capabilities", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  return c.json(await resolveAgentCapabilities(deps, user, c.req.query("tool") || "codex", c.req.query("device_id") || null, c.req.query("fresh") || null));
});
agentCapabilitiesRoutes.get("/models", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const tool = c.req.query("tool") || "codex";
  const caps = await resolveAgentCapabilities(deps, user, tool, c.req.query("device_id") || null, null);
  return c.json({ tool, models: caps.models ?? [] });
});
