// Quota-aware server-side bridge that borrows an online device's installed local AI agent
// (Antigravity / Codex / Claude Code / Gemini CLI / WorkBuddy) when no HTTP LLM/Rerank API key is configured.
import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { logServerDiagIfUnexpected } from "../diag-log";
import { recordCall } from "./ai-health";
import { getCachedDeviceCapabilities, getCachedDeviceQuotas } from "./device-reports";
import { listUserDevices } from "./orchestrator";
import { agentUsable, modelRoster } from "./plan-service/roster";
import { revealLlmSettings } from "./secret-box";
import { displayDeviceName } from "./task-alerts";
import { wsManager } from "./ws-manager";

export type BridgeAgentId = "antigravity" | "codex" | "claude" | "gemini";
export type InteractiveBridgeAgentId = BridgeAgentId | "workbuddy";

export const DEFAULT_BRIDGE_AGENTS: readonly BridgeAgentId[] = [
  "antigravity",
  "codex",
  "claude",
  "gemini",
];

export const DEFAULT_INTERACTIVE_BRIDGE_AGENTS: readonly InteractiveBridgeAgentId[] = [
  "antigravity",
  "claude",
  "codex",
  "workbuddy",
  "gemini",
];

const AGENT_CAPABILITY_KEYS: Record<InteractiveBridgeAgentId, string[]> = {
  antigravity: ["antigravity", "agy"],
  codex: ["codex"],
  claude: ["claude", "claude_code"],
  gemini: ["gemini", "gemini_cli"],
  workbuddy: ["workbuddy", "codebuddy"],
};

export const AGENT_DISPLAY_LABELS: Record<InteractiveBridgeAgentId, string> = {
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude Code",
  gemini: "Gemini CLI",
  workbuddy: "WorkBuddy",
};

export interface AgentBridgeConfig {
  enabled: boolean;
  min_quota_percent: number;
  preferred_agents: BridgeAgentId[];
  device_id: string | null;
}

export interface BridgeCandidate {
  device_id: string;
  device_name: string;
  agent: InteractiveBridgeAgentId;
  agent_label: string;
  model: string;
  remaining_percent: number | null;
  usable: boolean;
  quota_guarded: boolean;
  reason?: string;
}

export interface BridgeStatusReport {
  enabled: boolean;
  min_quota_percent: number;
  preferred_agents: BridgeAgentId[];
  device_id: string | null;
  online_devices: number;
  active_target: BridgeCandidate | null;
  candidates: BridgeCandidate[];
}

export function normalizeBridgeAgentList(raw: unknown): BridgeAgentId[] {
  if (!Array.isArray(raw)) return [...DEFAULT_BRIDGE_AGENTS];
  const seen = new Set<BridgeAgentId>();
  const out: BridgeAgentId[] = [];
  for (const item of raw) {
    const s = String(item ?? "").trim().toLowerCase();
    const mapped: BridgeAgentId | null =
      s === "antigravity" || s === "agy"
        ? "antigravity"
        : s === "codex"
          ? "codex"
          : s === "claude" || s === "claude_code" || s === "claude-code"
            ? "claude"
            : s === "gemini" || s === "gemini_cli" || s === "gemini-cli"
              ? "gemini"
              : null;
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length ? out : [...DEFAULT_BRIDGE_AGENTS];
}

export function resolveAgentBridgeConfig(
  user?: { llmSettings?: unknown } | null,
  settings?: Deps["settings"] | null,
): AgentBridgeConfig {
  const raw = user?.llmSettings;
  let obj: Record<string, unknown> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = settings ? revealLlmSettings(raw as Record<string, unknown>, settings) : (raw as Record<string, unknown>);
  }
  const ab = obj.agent_bridge && typeof obj.agent_bridge === "object" && !Array.isArray(obj.agent_bridge)
    ? (obj.agent_bridge as Record<string, unknown>)
    : {};

  const minRaw = Number(ab.min_quota_percent);
  const minQuota = Number.isFinite(minRaw) ? Math.max(5, Math.min(80, Math.round(minRaw))) : 20;
  const deviceId = typeof ab.device_id === "string" && ab.device_id.trim() ? ab.device_id.trim() : null;

  return {
    enabled: ab.enabled !== false,
    min_quota_percent: minQuota,
    preferred_agents: normalizeBridgeAgentList(ab.preferred_agents),
    device_id: deviceId,
  };
}

/**
 * Fast synchronous in-memory check used by background schedulers and readiness checks to determine
 * whether the user currently has at least one online device with a quota-eligible local Agent CLI.
 */
export function hasEligibleLocalAgentBridgeSync(
  user?: { id?: string; llmSettings?: unknown } | null,
  settings?: Deps["settings"] | null,
): boolean {
  if (!user?.id) return false;
  const cfg = resolveAgentBridgeConfig(user, settings);
  if (!cfg.enabled) return false;

  const onlineIds = wsManager.connectedIds();
  if (!onlineIds.length) return false;

  for (const devId of onlineIds) {
    const caps = getCachedDeviceCapabilities(devId, null, user as UserRow, settings ?? undefined);
    if (!caps) continue;
    const quotas = getCachedDeviceQuotas(devId, user as UserRow, settings ?? undefined);
    for (const agent of cfg.preferred_agents) {
      const capEntry = findCapabilityAgentEntry(caps, agent);
      if (!capEntry) continue;
      const rawModels = Array.isArray(capEntry.models) ? capEntry.models.map(String).filter(Boolean) : [];
      const defaultModel = typeof capEntry.default_model === "string" ? capEntry.default_model : "";
      const quotaEntry = findQuotaAgentEntry(quotas, agent);
      const roster = modelRoster(agent, rawModels, quotaEntry, { defaultModel });
      const rem = typeof roster.remaining_percent === "number" ? roster.remaining_percent : null;
      if (rem !== null && rem < cfg.min_quota_percent) continue;
      if (agentUsable(roster)) return true;
    }
  }
  return false;
}

/** Picks a fast, quota-friendly model for background/rerank inference so flagship coding quota stays protected. */
export function pickLightweightModel(agent: InteractiveBridgeAgentId, usableModels: string[], fallbackModel: string): string {
  const models = usableModels.filter(Boolean);
  if (!models.length) return fallbackModel;
  const patterns: RegExp[] =
    agent === "claude"
      ? [/haiku/i, /sonnet/i]
      : agent === "codex"
        ? [/mini/i, /spark/i, /fast/i]
        : agent === "antigravity"
          ? [/flash[-_ ]?lite/i, /flash/i, /low/i]
          : agent === "gemini"
            ? [/flash[-_ ]?lite/i, /flash/i]
            : [/mini/i, /flash/i];
  for (const re of patterns) {
    const hit = models.find((m) => re.test(m));
    if (hit) return hit;
  }
  return fallbackModel || models[0] || "";
}

function findCapabilityAgentEntry(
  caps: Record<string, unknown> | null,
  agent: InteractiveBridgeAgentId,
): Record<string, unknown> | null {
  if (!caps) return null;
  const keys = AGENT_CAPABILITY_KEYS[agent];
  const containers: Record<string, unknown>[] = [caps];
  if (caps.agents && typeof caps.agents === "object" && !Array.isArray(caps.agents)) {
    containers.unshift(caps.agents as Record<string, unknown>);
  }
  if (caps.tools && typeof caps.tools === "object" && !Array.isArray(caps.tools)) {
    containers.push(caps.tools as Record<string, unknown>);
  }
  for (const map of containers) {
    for (const k of keys) {
      const entry = map[k];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        if (rec.available !== false && rec.installed !== false) return rec;
      }
    }
  }
  const bins = Array.isArray(caps.installed_agents)
    ? caps.installed_agents.map((x) => String(x).toLowerCase())
    : Array.isArray(caps.tools)
      ? caps.tools.map((x) => String(x).toLowerCase())
      : [];
  if (bins.some((b) => keys.some((k) => b === k || b.includes(k)))) {
    return { available: true };
  }
  return null;
}

function findQuotaAgentEntry(
  quotas: Record<string, unknown> | null,
  agent: InteractiveBridgeAgentId,
): Record<string, unknown> {
  if (!quotas) return {};
  const containers: Record<string, unknown>[] = [];
  if (quotas.tools && typeof quotas.tools === "object" && !Array.isArray(quotas.tools)) {
    containers.push(quotas.tools as Record<string, unknown>);
  }
  if (quotas.agents && typeof quotas.agents === "object" && !Array.isArray(quotas.agents)) {
    containers.push(quotas.agents as Record<string, unknown>);
  }
  containers.push(quotas);
  for (const map of containers) {
    for (const k of AGENT_CAPABILITY_KEYS[agent]) {
      const entry = map[k];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        return entry as Record<string, unknown>;
      }
    }
  }
  return {};
}

export async function inspectUserBridgeStatus(
  deps: Deps,
  user: UserRow,
  opts: {
    includeInteractiveAgents?: boolean;
    lightweightModel?: boolean;
    overrideConfig?: Partial<AgentBridgeConfig>;
  } = {},
): Promise<BridgeStatusReport> {
  const baseCfg = resolveAgentBridgeConfig(user, deps.settings);
  const cfg: AgentBridgeConfig = {
    enabled: opts.overrideConfig?.enabled ?? baseCfg.enabled,
    min_quota_percent: opts.overrideConfig?.min_quota_percent ?? baseCfg.min_quota_percent,
    preferred_agents: opts.overrideConfig?.preferred_agents ?? baseCfg.preferred_agents,
    device_id: opts.overrideConfig?.device_id !== undefined ? opts.overrideConfig.device_id : baseCfg.device_id,
  };

  const agentOrder: InteractiveBridgeAgentId[] = opts.includeInteractiveAgents
    ? [...cfg.preferred_agents, ...DEFAULT_INTERACTIVE_BRIDGE_AGENTS.filter((a) => !cfg.preferred_agents.includes(a as BridgeAgentId))]
    : [...cfg.preferred_agents];

  let devices: Record<string, unknown>[] = [];
  try {
    devices = await listUserDevices(deps, user);
  } catch (err) {
    logServerDiagIfUnexpected("local-agent-bridge.listUserDevices", err);
    return {
      ...cfg,
      online_devices: 0,
      active_target: null,
      candidates: [],
    };
  }

  const onlineDevices = devices.filter((d) => Boolean(d.online) && Boolean(d.ws_connected ?? d.online));
  // Prioritize explicitly preferred device if online
  onlineDevices.sort((a, b) => {
    const aId = String(a.device_id ?? a.id ?? "");
    const bId = String(b.device_id ?? b.id ?? "");
    if (cfg.device_id) {
      if (aId === cfg.device_id && bId !== cfg.device_id) return -1;
      if (bId === cfg.device_id && aId !== cfg.device_id) return 1;
    }
    return 0;
  });

  const candidates: BridgeCandidate[] = [];

  for (const dev of onlineDevices) {
    const deviceId = String(dev.device_id ?? dev.id ?? "").trim();
    if (!deviceId) continue;
    const deviceName = displayDeviceName(String(dev.name ?? dev.device_name ?? deviceId));

    const caps = getCachedDeviceCapabilities(deviceId, null, user, deps.settings);
    const quotas = getCachedDeviceQuotas(deviceId, user, deps.settings);

    for (const agent of agentOrder) {
      const capEntry = findCapabilityAgentEntry(caps, agent);
      if (!capEntry) continue;

      const rawModels = Array.isArray(capEntry.models) ? capEntry.models.map(String).filter(Boolean) : [];
      const defaultModel = typeof capEntry.default_model === "string" ? capEntry.default_model : "";
      const quotaEntry = findQuotaAgentEntry(quotas, agent);
      const roster = modelRoster(agent, rawModels, quotaEntry, { defaultModel });
      const rem = typeof roster.remaining_percent === "number" ? roster.remaining_percent : null;
      const quotaGuarded = rem !== null && rem < cfg.min_quota_percent;
      const isUsable = agentUsable(roster) && !quotaGuarded;
      const selectedModel = opts.lightweightModel !== false
        ? pickLightweightModel(agent, roster.models, roster.model || defaultModel)
        : (roster.model || defaultModel);

      candidates.push({
        device_id: deviceId,
        device_name: deviceName,
        agent,
        agent_label: AGENT_DISPLAY_LABELS[agent],
        model: selectedModel,
        remaining_percent: rem,
        usable: isUsable,
        quota_guarded: quotaGuarded,
        ...(quotaGuarded
          ? { reason: `剩余额度 ${rem}% 低于保护阈值 ${cfg.min_quota_percent}%` }
          : !agentUsable(roster)
            ? { reason: "当前额度已耗尽或暂不可用" }
            : {}),
      });
    }
  }

  // Rank usable candidates: preferred device -> agent priority order -> highest remaining quota
  const eligible = candidates.filter((c) => c.usable);
  eligible.sort((a, b) => {
    if (cfg.device_id) {
      const aPref = a.device_id === cfg.device_id ? 0 : 1;
      const bPref = b.device_id === cfg.device_id ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }
    const aIdx = agentOrder.indexOf(a.agent);
    const bIdx = agentOrder.indexOf(b.agent);
    if (aIdx !== bIdx) return aIdx - bIdx;
    const aRem = a.remaining_percent ?? 100;
    const bRem = b.remaining_percent ?? 100;
    return bRem - aRem;
  });

  return {
    ...cfg,
    online_devices: onlineDevices.length,
    active_target: cfg.enabled ? (eligible[0] ?? null) : null,
    candidates,
  };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === "string" && rec.text.trim()) parts.push(rec.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

export function flattenMessagesForBridge(messages: Record<string, unknown>[]): { system: string; prompt: string } {
  const sysParts: string[] = [];
  const turns: string[] = [];

  for (const m of messages) {
    const role = String(m.role ?? "user").toLowerCase();
    const text = extractMessageText(m.content).trim();
    if (!text) continue;
    if (role === "system") {
      sysParts.push(text);
    } else if (role === "assistant") {
      turns.push(`Assistant:\n${text}`);
    } else {
      turns.push(turns.length > 0 ? `User:\n${text}` : text);
    }
  }

  return {
    system: sysParts.join("\n\n"),
    prompt: turns.join("\n\n"),
  };
}

export interface LocalAgentChatResult {
  text: string;
  agent: BridgeAgentId;
  model: string;
  deviceId: string;
  deviceName: string;
  latencyMs: number;
}

export async function callLocalAgentBridgeChat(
  deps: Deps,
  user: UserRow,
  messages: Record<string, unknown>[],
  opts: {
    background?: boolean;
    timeoutSec?: number;
    model?: string | null;
    overrideConfig?: Partial<AgentBridgeConfig>;
  } = {},
): Promise<LocalAgentChatResult | null> {
  const status = await inspectUserBridgeStatus(deps, user, {
    includeInteractiveAgents: false,
    lightweightModel: opts.background !== false,
    overrideConfig: opts.overrideConfig,
  });
  if (!status.enabled) return null;

  const eligible = status.candidates.filter((c): c is BridgeCandidate & { agent: BridgeAgentId } =>
    c.usable && c.agent !== "workbuddy",
  );
  if (!eligible.length) return null;

  // Put active_target first, try up to 2 distinct candidates on transient failure/quota exhaustion
  const ordered = status.active_target && status.active_target.agent !== "workbuddy"
    ? [
        status.active_target as BridgeCandidate & { agent: BridgeAgentId },
        ...eligible.filter(
          (c) => !(c.device_id === status.active_target?.device_id && c.agent === status.active_target?.agent),
        ),
      ]
    : eligible;

  const { system, prompt } = flattenMessagesForBridge(messages);
  if (!prompt.trim()) return null;

  const timeoutSec = Math.max(8, Math.min(120, Math.round(opts.timeoutSec ?? 45)));
  const redis = deps.redis();
  const kind = opts.background === false ? "interactive" : "background";

  for (const target of ordered.slice(0, 2)) {
    const started = performance.now();
    const resp = await wsManager.requestDevice(
      target.device_id,
      {
        type: "agent_llm_req",
        agent: target.agent,
        preferred_agents: status.preferred_agents,
        model: opts.model?.trim() || target.model || undefined,
        system: system || undefined,
        prompt,
        timeout_sec: timeoutSec,
      },
      timeoutSec + 4,
    );
    const latencyMs = Math.round(performance.now() - started);
    if (resp && resp.ok === true && typeof resp.text === "string" && resp.text.trim()) {
      await recordCall(redis, kind, "fallback", {
        provider: `local_agent:${target.agent}`,
        model: String(resp.model || target.model || target.agent),
        latencyMs,
      }).catch((diagErr) => {
        logServerDiagIfUnexpected("local-agent-bridge.recordCall", diagErr);
      });
      return {
        text: resp.text.trim(),
        agent: (resp.agent as BridgeAgentId) || target.agent,
        model: String(resp.model || target.model || target.agent),
        deviceId: target.device_id,
        deviceName: target.device_name,
        latencyMs,
      };
    }
  }

  return null;
}

/**
 * Robustly extracts a ranked list of candidate indices from a local agent's listwise rerank response.
 * Accepts raw JSON arrays `[2, 0, 1]`, fenced code blocks, `{ "ranking": [...] }`, or inline number lists.
 */
export function parseRerankIndices(rawText: string, candidateCount: number): number[] {
  const cleaned = rawText.trim();
  if (!cleaned || candidateCount <= 0) return [];

  const tryExtractFromValue = (val: unknown): number[] => {
    let arr: unknown[] | null = null;
    if (Array.isArray(val)) {
      arr = val;
    } else if (val && typeof val === "object") {
      const rec = val as Record<string, unknown>;
      for (const k of ["ranking", "order", "indices", "results", "ids"]) {
        if (Array.isArray(rec[k])) {
          arr = rec[k] as unknown[];
          break;
        }
      }
    }
    if (!arr) return [];
    const seen = new Set<number>();
    const out: number[] = [];
    for (const item of arr) {
      const rawIdx =
        typeof item === "number"
          ? item
          : typeof item === "object" && item !== null && "index" in item
            ? Number((item as { index?: unknown }).index)
            : Number(item);
      if (Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < candidateCount && !seen.has(rawIdx)) {
        seen.add(rawIdx);
        out.push(rawIdx);
      }
    }
    return out;
  };

  // 1) Try fenced JSON block or full string JSON
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidatesToParse = [fenceMatch?.[1]?.trim(), cleaned].filter((s): s is string => Boolean(s));
  for (const s of candidatesToParse) {
    try {
      const parsed = JSON.parse(s) as unknown;
      const ids = tryExtractFromValue(parsed);
      if (ids.length) return ids;
    } catch (diagErr) {
      logServerDiagIfUnexpected("local-agent-bridge.parseRerankJson", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }

  // 2) Extract first JSON array bracket substring `[...]`
  const arrMatch = /\[[\s\d,]+\]/.exec(cleaned);
  if (arrMatch) {
    try {
      const parsed = JSON.parse(arrMatch[0]) as unknown;
      const ids = tryExtractFromValue(parsed);
      if (ids.length) return ids;
    } catch (diagErr) {
      logServerDiagIfUnexpected("local-agent-bridge.parseRerankBracket", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }

  return [];
}

export const LOCAL_AGENT_RERANK_MAX_CANDIDATES = 20;
const LOCAL_AGENT_RERANK_SNIPPET_CHARS = 320;

export async function rerankWithLocalAgent<T extends { text: string }>(
  deps: Deps,
  user: UserRow,
  query: string,
  items: T[],
  opts: {
    maxCandidates?: number;
    timeoutMs?: number;
  } = {},
): Promise<{ items: T[]; scores: Map<T, number>; used: boolean; degraded: boolean }> {
  const cleanQ = query.trim();
  if (!cleanQ || items.length <= 1) {
    return { items, scores: new Map(), used: false, degraded: false };
  }

  const cap = Math.max(2, Math.min(items.length, opts.maxCandidates ?? LOCAL_AGENT_RERANK_MAX_CANDIDATES, LOCAL_AGENT_RERANK_MAX_CANDIDATES));
  const head = items.slice(0, cap);
  const tail = items.slice(cap);

  const numbered = head
    .map((item, idx) => `[${idx}] ${item.text.replace(/\s+/g, " ").trim().slice(0, LOCAL_AGENT_RERANK_SNIPPET_CHARS)}`)
    .join("\n");

  const timeoutSec = Math.max(
    8,
    Math.min(30, Math.ceil(((opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 12_000) || 12_000) / 1000)),
  );

  const res = await callLocalAgentBridgeChat(
    deps,
    user,
    [
      {
        role: "system",
        content:
          "You are a precision search reranker. Rank the candidate passages strictly by semantic relevance to the user query. Output ONLY a JSON array of 0-based integer indices from most relevant to least relevant, e.g. [2, 0, 1]. No markdown, no explanation.",
      },
      {
        role: "user",
        content: `Query: ${cleanQ}\n\nCandidates:\n${numbered}\n\nReturn ONLY the JSON array of indices:`,
      },
    ],
    {
      background: true,
      timeoutSec,
    },
  );

  if (!res?.text) {
    return { items, scores: new Map(), used: false, degraded: true };
  }

  const rankedIndices = parseRerankIndices(res.text, head.length);
  if (!rankedIndices.length) {
    return { items, scores: new Map(), used: false, degraded: true };
  }

  const seen = new Set<number>(rankedIndices);
  const scores = new Map<T, number>();
  const out: T[] = [];
  const total = head.length;

  rankedIndices.forEach((idx, rankPos) => {
    const item = head[idx]!;
    const score = total <= 1 ? 1 : Math.max(0.15, 1 - (rankPos / total) * 0.85);
    scores.set(item, Math.round(score * 10000) / 10000);
    out.push(item);
  });

  for (let i = 0; i < head.length; i++) {
    if (!seen.has(i)) {
      const item = head[i]!;
      scores.set(item, 0.1);
      out.push(item);
    }
  }
  for (const rest of tail) out.push(rest);

  return { items: out, scores, used: true, degraded: false };
}
