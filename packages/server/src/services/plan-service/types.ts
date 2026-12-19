// Collaborative plan types, constants & foundational helpers.
import { loadSettings } from "../../config";
import type { agentPlans } from "../../db/pulled/schema";
import { PREFIX as CLUSTER_PREFIX } from "../cluster";
import { modelFamily } from "../model-family";

export type AgentPlanRow = typeof agentPlans.$inferSelect;

const _bootPlanCfg = loadSettings();
export const TICK_MS = 5000;
export const IDLE_TICK_MAX_MS = 60_000;
export const MAX_STEPS = _bootPlanCfg.planMaxSteps;
export const MAX_ATTEMPTS = _bootPlanCfg.planMaxAttempts;
export const DEFAULT_PARALLEL = _bootPlanCfg.planParallel;
export const STEP_TIMEOUT = _bootPlanCfg.planStepTimeout;
export const MIN_QUOTA = _bootPlanCfg.planMinQuota;
export const WAIT_FOR_DEVICE_MS = 30 * 60_000;
export const LOST_DISPATCH_MS = 3 * 60_000;
export const PLAN_WAKE_CHANNEL = `${CLUSTER_PREFIX}plan-wake`;

export const OPEN = ["planning", "running", "integrating"] as const;
export const DONE = new Set(["succeeded", "failed", "cancelled"]);
export const STEP_DONE = new Set(["succeeded", "failed", "cancelled", "skipped"]);

export const CORE_AGENTS = ["claude", "codex", "antigravity"] as const;
export const BUILTIN_ACP_AGENTS = ["opencode", "gemini", "cursor", "kiro", "copilot"] as const;
export const KNOWN_AGENTS = new Set<string>([...CORE_AGENTS, ...BUILTIN_ACP_AGENTS]);
export const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  kiro: "Kiro",
  copilot: "Copilot CLI",
};
export const BINARY_MAP: Record<string, string> = { claude: "claude", codex: "codex", antigravity: "agy" };
export const BY_BINARY: Record<string, string> = { claude: "claude", codex: "codex", agy: "antigravity", antigravity: "antigravity" };
export const CAPS_KEY: Record<string, string> = { claude: "claude", codex: "codex", antigravity: "antigravity" };
export const QUOTA_KEY: Record<string, string> = { claude: "claude_code", codex: "codex", antigravity: "antigravity" };
export const AGENT_STRENGTHS: Record<string, string> = {
  claude: "跨文件重构、排查疑难问题、架构设计、复杂逻辑、代码审查，最聪明；但 Claude 订阅的 5 小时和每周额度整个账号共用，留给最难的活",
  codex: "按明确规格实现、大量机械性改动、批量修改、补测试、跑命令，速度快、额度宽裕，优先多用",
  antigravity: "前端界面与样式、看图和截图、网页相关、文档整理，额度单独计算，优先多用",
  opencode: "通用多模型编程代理（ACP），适合并行分摊常规功能开发、排查与重构",
  gemini: "长上下文代码分析、文档与多文件理解（ACP），额度独立，适合大仓库梳理与并行任务",
  cursor: "通用代码修改与重构（ACP），适合并行补齐独立模块",
  kiro: "按规格拆分实现与测试编写（ACP）",
  copilot: "日常脚本、单测与接口补齐（ACP）",
};

export const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const QUOTA_MAX_AGE_SEC = _bootPlanCfg.planQuotaMaxAge;
export const QUOTA_WAIT_MS = 8000;

export interface PlanStep {
  id: string;
  kind: string;
  title: string;
  prompt: string;
  acceptance: string;
  depends_on: string[];
  agent: string;
  device_id: string;
  device_name: string;
  model: string;
  status: string;
  attempts: number;
  tried: [string, string][];
  tried_models?: [string, string, string][];
  history: Record<string, unknown>[];
  task_id: string | null;
  result: string | null;
  error: string | null;
  workspace: Record<string, unknown> | null;
  session_id?: string | null;
  started_at: string | null;
  finished_at: string | null;
  waiting_since?: string;
}

export interface SnapshotDevice {
  device_id: string;
  name: string;
  platform: string;
  workspace: boolean;
  running: number;
  quota_at: string | null;
  agents: Record<string, Record<string, unknown>>;
}

export interface CapabilitySnapshot {
  devices: SnapshotDevice[];
  stats: Record<string, { runs: number; ok: number; avg_seconds: number }>;
}

export interface RecoveryCandidate {
  strategy: "switch_model" | "switch_agent" | "switch_device";
  device_id: string;
  device_name: string;
  agent: string;
  model: string;
  remaining_percent: number | null;
  reason: string;
}

export { modelFamily };

export function agentDisplayName(agent: string): string {
  const key = (agent || "").trim().toLowerCase();
  if (!key) return "";
  if (AGENT_NAMES[key]) return AGENT_NAMES[key]!;
  return key
    .split(/[-_]+/)
    .map((p) => (p ? p[0]!.toUpperCase() + p.slice(1) : ""))
    .join(" ");
}

export function agentBinary(agent: string): string {
  const key = (agent || "").trim().toLowerCase();
  if (!key) return "claude";
  return BINARY_MAP[key] ?? key;
}

export function agentFromBinary(bin: string): string {
  const key = (bin || "claude").trim().toLowerCase();
  return BY_BINARY[key] ?? key;
}

export function nowIso(): string {
  return new Date().toISOString().replace("Z", "+00:00");
}

export function parseMs(v: unknown): number | null {
  if (!v) return null;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? null : t;
}

export function tail(text: string | null | undefined, limit: number): string {
  const s = (text || "").trim();
  return s.length <= limit ? s : `…${s.slice(-limit)}`;
}

export function untilText(untilMs: number | null): string {
  if (!untilMs) return "额度用完";
  const mins = Math.max(1, Math.floor((untilMs - Date.now()) / 60_000));
  const span = mins < 60 ? `${mins} 分钟` : mins < 48 * 60 ? `${Math.round(mins / 60)} 小时` : `${Math.round(mins / 1440)} 天`;
  return `额度用完，约 ${span}后恢复`;
}

export function findDevice(snapshot: CapabilitySnapshot, deviceId: string | null | undefined): SnapshotDevice | null {
  if (!deviceId) return null;
  for (const d of snapshot.devices) if (d.device_id === deviceId || d.name === deviceId) return d;
  const low = deviceId.toLowerCase();
  for (const d of snapshot.devices) if (d.name.toLowerCase().startsWith(low) || low.startsWith(d.name.toLowerCase())) return d;
  return null;
}
