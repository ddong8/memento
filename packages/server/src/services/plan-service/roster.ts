// Quota-aware model roster, capability snapshot, device/agent scoring & recovery candidate ranking.
import { and, count, eq, gt, inArray, sql } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { deviceTasks } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { getCachedDeviceCapabilities, getCachedDeviceQuotas } from "../device-reports";
import { listUserDevices } from "../orchestrator";
import { displayDeviceName } from "../task-alerts";
import { wsManager } from "../ws-manager";
import {
  AGENT_NAMES,
  agentDisplayName,
  agentFromBinary,
  CAPS_KEY,
  CORE_AGENTS,
  EFFORTS,
  findDevice,
  MIN_QUOTA,
  modelFamily,
  parseMs,
  QUOTA_KEY,
  QUOTA_MAX_AGE_SEC,
  QUOTA_WAIT_MS,
  STEP_TIMEOUT,
  untilText,
  type CapabilitySnapshot,
  type PlanStep,
  type RecoveryCandidate,
  type SnapshotDevice,
} from "./types";

const quotaAsked = new Map<string, number>();
const MAX_QUOTA_ASKED = 500;

export function modelRoster(
  agent: string,
  rawModels: string[],
  quota: Record<string, unknown>,
  opts: { defaultModel?: string; asOfMs?: number | null } = {},
) {
  const now = Date.now();
  const def = opts.defaultModel ?? "";
  const asOfMs = opts.asOfMs ?? null;
  const models = [...new Set(rawModels)].filter((m) => m && !m.endsWith("-disabled"));
  const perModel = new Map<string, Record<string, unknown>>();
  for (const m of Array.isArray(quota.models) ? quota.models : []) {
    if (m && typeof m === "object" && (m as { model_id?: string }).model_id) {
      perModel.set(String((m as { model_id: string }).model_id), m as Record<string, unknown>);
    }
  }
  const someNumeric = [...perModel.values()].some((m) => typeof m.remaining_percent === "number");

  const readOk = (fam: string, sinceMs: number | null): boolean => {
    if (agent === "claude" || (sinceMs && (!asOfMs || asOfMs <= sinceMs))) return false;
    const pcts: unknown[] = [];
    for (const [mid, m] of perModel) {
      if (modelFamily(agent, mid) === fam) pcts.push(m.remaining_percent);
    }
    return pcts.length > 0 && pcts.every((p) => typeof p === "number" && p >= MIN_QUOTA);
  };

  const limits: Record<string, string> = {};
  for (const lim of Array.isArray(quota.limited_models) ? quota.limited_models : []) {
    if (!lim || typeof lim !== "object") continue;
    const l = lim as Record<string, unknown>;
    const until = parseMs(l.until);
    if (until && until <= now) continue;
    const fam = String(l.family || modelFamily(agent, String(l.model || "")));
    if (/model is not supported/i.test(String(l.message || ""))) {
      limits[fam] = "账号不支持";
    } else if (!readOk(fam, parseMs(l.since))) {
      limits[fam] = untilText(until);
    }
  }

  const out: Record<string, string> = {};
  const rem = typeof quota.remaining_percent === "number" ? quota.remaining_percent : null;
  const checkModels = def && !models.includes(def) ? [...models, def] : models;
  for (const m of checkModels) {
    const fam = modelFamily(agent, m);
    const pm = perModel.get(m);
    const pct = pm && typeof pm.remaining_percent === "number" ? pm.remaining_percent : null;
    if (fam in limits) {
      out[m] = limits[fam]!;
    } else if (pct !== null && pct < MIN_QUOTA) {
      out[m] = pct <= 0 ? untilText(parseMs(pm?.reset_time)) : `额度只剩 ${pct}%`;
    } else if (agent === "antigravity" && pm && pct === null && someNumeric) {
      out[m] = "额度用完";
    } else if ((agent === "claude" || agent === "codex") && rem !== null && rem < MIN_QUOTA) {
      out[m] = rem <= 0 ? "额度用完" : `账号额度只剩 ${rem}%`;
    }
  }

  const usable = models.filter((m) => !(m in out));
  let pick = "";
  if (def && !(def in out)) {
    pick = def;
  } else if (def || Object.keys(out).length) {
    const lastPart = def.includes("-") ? def.slice(def.lastIndexOf("-") + 1) : "";
    const effort = EFFORTS.has(lastPart) ? lastPart : "";
    const same = effort ? usable.filter((m) => m.endsWith(`-${effort}`)) : [];
    pick = same[0] ?? usable[0] ?? "";
  }
  const noModel = models.length > 0 && usable.length === 0;
  const accountOut = rem !== null && rem <= 0 && models.length === 0;
  return {
    models: usable.slice(0, 12),
    default_model: def,
    model: pick,
    out,
    limited: Object.keys(out),
    usable: !(noModel || accountOut || (Object.keys(out).length > 0 && def in out && !pick)),
    remaining_percent: quota.remaining_percent ?? null,
    reset_time: quota.reset_time ?? null,
  };
}

export function agentUsable(info: Record<string, unknown> | null | undefined): boolean {
  return Boolean(info) && info?.usable !== false;
}

export function stepModel(info: Record<string, unknown> | null | undefined, wanted?: string | null): string {
  const inf = info ?? {};
  const out = (inf.out && typeof inf.out === "object" ? inf.out : {}) as Record<string, unknown>;
  const models = Array.isArray(inf.models) ? (inf.models as string[]) : [];
  if (wanted && !(wanted in out) && (models.includes(wanted) || !models.length)) return wanted;
  return String(inf.model ?? "");
}

/** Picks an untried usable fallback model on the same (device, agent), or null when exhausted. */
export function pickFallbackModel(
  info: Record<string, unknown> | null | undefined,
  triedModels: readonly string[],
  failedModel?: string | null,
): string | null {
  if (!agentUsable(info)) return null;
  const inf = info ?? {};
  const out = (inf.out && typeof inf.out === "object" ? inf.out : {}) as Record<string, unknown>;
  const models = Array.isArray(inf.models) ? (inf.models as string[]).filter(Boolean) : [];
  const tried = new Set(triedModels.map((m) => m.trim().toLowerCase()).filter(Boolean));
  const failedNorm = (failedModel || "").trim().toLowerCase();
  if (failedNorm) tried.add(failedNorm);
  const failedFam = failedNorm ? modelFamily("", failedNorm) : "";
  for (const m of models) {
    const low = m.trim().toLowerCase();
    if (!low || m in out || tried.has(low)) continue;
    if (failedFam && low === failedFam) continue;
    return m;
  }
  return null;
}

/** Suggests ranked fallback targets (same-agent model downgrade -> same-device other agent -> other online device). */
export function suggestRecoveryCandidates(
  snapshot: CapabilitySnapshot,
  opts: {
    failedDeviceId?: string | null;
    failedAgent?: string | null;
    failedModel?: string | null;
    failureCategory?: string | null;
    triedModels?: readonly string[];
    limit?: number;
  } = {},
): RecoveryCandidate[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 5, 10));
  const out: RecoveryCandidate[] = [];
  const seen = new Set<string>();
  const failedDev = findDevice(snapshot, opts.failedDeviceId);
  const failedAgent = (opts.failedAgent || "").trim().toLowerCase();
  const cat = opts.failureCategory || "";
  const pairDead = cat === "device_offline" || cat === "auth_expired" || cat === "binary_missing";

  const push = (c: RecoveryCandidate) => {
    const key = `${c.device_id}|${c.agent}|${c.model}`;
    if (seen.has(key) || out.length >= limit) return;
    seen.add(key);
    out.push(c);
  };

  if (failedDev && failedAgent && !pairDead) {
    const info = failedDev.agents[failedAgent];
    const altModel = pickFallbackModel(info, opts.triedModels ?? [], opts.failedModel);
    if (altModel) {
      push({
        strategy: "switch_model",
        device_id: failedDev.device_id,
        device_name: failedDev.name,
        agent: failedAgent,
        model: altModel,
        remaining_percent: typeof info?.remaining_percent === "number" ? info.remaining_percent : null,
        reason: `同设备同工具降级切换可用模型 ${altModel}`,
      });
    }
  }

  if (failedDev && cat !== "device_offline") {
    const others = Object.entries(failedDev.agents)
      .filter(([a, info]) => a !== failedAgent && agentUsable(info))
      .sort((a, b) => {
        const ra = typeof a[1].remaining_percent === "number" ? a[1].remaining_percent : 60;
        const rb = typeof b[1].remaining_percent === "number" ? b[1].remaining_percent : 60;
        return rb - ra;
      });
    for (const [a, info] of others) {
      push({
        strategy: "switch_agent",
        device_id: failedDev.device_id,
        device_name: failedDev.name,
        agent: a,
        model: stepModel(info),
        remaining_percent: typeof info.remaining_percent === "number" ? info.remaining_percent : null,
        reason: `同设备切换至可用智能体 ${agentDisplayName(a)}（可直接复用本地目录/Worktree）`,
      });
    }
  }

  for (const dev of snapshot.devices) {
    if (failedDev && dev.device_id === failedDev.device_id) continue;
    const entries = Object.entries(dev.agents)
      .filter(([, info]) => agentUsable(info))
      .sort((a, b) => {
        const sameBonusA = a[0] === failedAgent ? 20 : 0;
        const sameBonusB = b[0] === failedAgent ? 20 : 0;
        const ra = (typeof a[1].remaining_percent === "number" ? a[1].remaining_percent : 60) + sameBonusA;
        const rb = (typeof b[1].remaining_percent === "number" ? b[1].remaining_percent : 60) + sameBonusB;
        return rb - ra;
      });
    for (const [a, info] of entries) {
      push({
        strategy: "switch_device",
        device_id: dev.device_id,
        device_name: dev.name,
        agent: a,
        model: stepModel(info),
        remaining_percent: typeof info.remaining_percent === "number" ? info.remaining_percent : null,
        reason: `切换至在线设备「${dev.name}」的 ${agentDisplayName(a)}`,
      });
    }
  }
  return out;
}

export function canRun(
  snapshot: CapabilitySnapshot,
  device: SnapshotDevice,
  agent: string,
  opts: { sourceDeviceId?: string | null; code?: boolean },
): boolean {
  if (!agentUsable(device.agents[agent])) return false;
  if (opts.code && opts.sourceDeviceId && device.device_id !== opts.sourceDeviceId) {
    const src = findDevice(snapshot, opts.sourceDeviceId);
    return Boolean(device.workspace && src?.workspace);
  }
  return true;
}

export function chooseAssignment(
  snapshot: CapabilitySnapshot,
  opts: {
    preferAgent?: string | null;
    preferDevice?: string | null;
    exclude?: [string, string][] | null;
    sourceDeviceId?: string | null;
    code?: boolean;
    load?: Record<string, number>;
    penalty?: Record<string, number>;
  } = {},
): [string, string] | null {
  const tried = new Set((opts.exclude ?? []).map((e) => `${e[0]}|${e[1]}`));
  const load = opts.load ?? {};
  const penalty = opts.penalty ?? {};
  let best: [number, string, string] | null = null;
  const preferDevObj = opts.preferDevice ? findDevice(snapshot, opts.preferDevice) : null;

  for (const dev of snapshot.devices) {
    for (const agent of Object.keys(dev.agents)) {
      if (tried.has(`${dev.device_id}|${agent}`)) continue;
      if (!canRun(snapshot, dev, agent, { sourceDeviceId: opts.sourceDeviceId, code: opts.code })) continue;
      let score = 0;
      if (opts.preferAgent && agent === opts.preferAgent && !penalty[agent]) score += 40;
      if (preferDevObj && preferDevObj === dev) score += 25;
      score += agent === "codex" ? 6 : agent === "antigravity" ? 4 : agent === "claude" ? 3 : 3;
      if (opts.code && opts.sourceDeviceId && dev.device_id === opts.sourceDeviceId) score += 3;
      const busy = dev.running + (load[dev.device_id] ?? 0);
      score -= 8 * busy;
      const rem = dev.agents[agent]?.remaining_percent;
      if (typeof rem === "number") score += Math.min(rem, 100) / 20;
      const st = snapshot.stats[`${dev.device_id}/${agent}`];
      if (st && st.runs >= 3) {
        score += 15 * (st.ok / st.runs - 0.5);
        if (st.avg_seconds > STEP_TIMEOUT) score -= 5;
      }
      score -= 12 * (penalty[agent] ?? 0);
      if (!best || score > best[0]) best = [score, dev.device_id, agent];
    }
  }
  return best ? [best[1], best[2]] : null;
}

export async function refreshQuotas(deps: Deps, deviceIds: string[], user: UserRow): Promise<void> {
  const nowSec = Date.now() / 1000;
  let asked: [string, unknown][] = [];
  for (const dev of deviceIds) {
    const rep = getCachedDeviceQuotas(dev, user, deps.settings) ?? {};
    const at = parseMs(rep.updated_at);
    if (at && nowSec - at / 1000 < QUOTA_MAX_AGE_SEC) continue;
    if (nowSec - (quotaAsked.get(dev) ?? 0) < QUOTA_MAX_AGE_SEC) continue;
    quotaAsked.delete(dev);
    quotaAsked.set(dev, nowSec);
    if (quotaAsked.size > MAX_QUOTA_ASKED) {
      for (const [k, ts] of quotaAsked) {
        if (nowSec - ts >= QUOTA_MAX_AGE_SEC * 2) quotaAsked.delete(k);
      }
      while (quotaAsked.size > MAX_QUOTA_ASKED) {
        const oldest = quotaAsked.keys().next().value;
        if (oldest === undefined) break;
        quotaAsked.delete(oldest);
      }
    }
    try {
      if (await wsManager.sendJson(dev, { type: "get_agent_quotas" })) asked.push([dev, rep.updated_at]);
    } catch (diagErr) {
      logServerDiagIfUnexpected("plan-service.refreshQuotas.L466", diagErr);
    }
  }
  const deadline = Date.now() + QUOTA_WAIT_MS;
  while (asked.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    asked = asked.filter(([d, u]) => (getCachedDeviceQuotas(d, user, deps.settings) ?? {}).updated_at === u);
  }
}

export async function capabilitySnapshot(deps: Deps, user: UserRow, fresh = false): Promise<CapabilitySnapshot> {
  const dayAgo = new Date(Date.now() - 86400_000).toISOString();
  const monthAgo = new Date(Date.now() - 30 * 86400_000).toISOString();

  const [listing, runningRows, statRows] = await Promise.all([
    listUserDevices(deps, user).then(async (list) => {
      if (fresh) {
        const onlineIds = list.filter((d) => d.device_id && d.online).map((d) => String(d.device_id));
        await refreshQuotas(deps, onlineIds, user);
      }
      return list;
    }),
    deps.db
      .select({ dev: deviceTasks.deviceId, n: count() })
      .from(deviceTasks)
      .where(and(eq(deviceTasks.userId, user.id), inArray(deviceTasks.status, ["queued", "running"]), gt(deviceTasks.createdAt, dayAgo)))
      .groupBy(deviceTasks.deviceId),
    deps.db.execute(sql`
      SELECT device_id,
             payload->>'binary' AS bin,
             count(*)::int AS runs,
             count(*) FILTER (WHERE status = 'succeeded')::int AS ok,
             coalesce(avg(extract(epoch FROM (finished_at - dispatched_at))), 0)::int AS avg_sec
      FROM device_tasks
      WHERE user_id = ${user.id}::uuid
        AND action = 'agent'
        AND created_at > ${monthAgo}::timestamptz
        AND status IN ('succeeded', 'failed', 'timeout')
      GROUP BY device_id, payload->>'binary'
    `) as unknown as Promise<{ device_id: string; bin: string | null; runs: number; ok: number; avg_sec: number }[]>,
  ]);
  const runningMap = new Map(runningRows.map((r) => [String(r.dev), Number(r.n ?? 0)]));

  const stats: Record<string, { runs: number; ok: number; avg_seconds: number }> = {};
  for (const r of statRows) {
    const agent = agentFromBinary(String(r.bin || "claude"));
    if (agent) stats[`${r.device_id}/${agent}`] = { runs: Number(r.runs ?? 0), ok: Number(r.ok ?? 0), avg_seconds: Number(r.avg_sec ?? 0) };
  }

  const devices: SnapshotDevice[] = [];
  for (const d of listing) {
    const devId = typeof d.device_id === "string" ? d.device_id : "";
    if (!devId || !d.online) continue;
    const caps = getCachedDeviceCapabilities(devId, null, user, deps.settings) ?? {};
    const report = getCachedDeviceQuotas(devId, user, deps.settings) ?? {};
    const quotas = (report.tools && typeof report.tools === "object" ? report.tools : {}) as Record<string, unknown>;
    const asOfMs = parseMs(report.timestamp ?? report.updated_at);
    const env = (caps.environment && typeof caps.environment === "object" ? caps.environment : {}) as Record<string, unknown>;
    const agents: Record<string, Record<string, unknown>> = {};
    for (const agent of CORE_AGENTS) {
      const c = caps[CAPS_KEY[agent]!];
      if (!c || typeof c !== "object" || (c as Record<string, unknown>).available === false) continue;
      const qRaw = quotas[QUOTA_KEY[agent]!];
      const q = qRaw && typeof qRaw === "object" ? (qRaw as Record<string, unknown>) : {};
      if (q.logged_in === false) continue;
      const cObj = c as Record<string, unknown>;
      const rawModels = Array.isArray(cObj.models)
        ? cObj.models.filter((m): m is { id: string } => Boolean(m && typeof m === "object" && (m as { id?: string }).id)).map((m) => String(m.id))
        : [];
      agents[agent] = modelRoster(agent, rawModels, q, {
        defaultModel: String(q.default_model || cObj.default_model || ""),
        asOfMs,
      });
    }
    for (const [key, rawCap] of Object.entries(caps)) {
      const normKey = key.trim().toLowerCase();
      if (!normKey || normKey in agents || normKey === "environment") continue;
      if (!rawCap || typeof rawCap !== "object") continue;
      const cObj = rawCap as Record<string, unknown>;
      if (cObj.protocol !== "acp" || cObj.available === false) continue;
      const rawModels = Array.isArray(cObj.models)
        ? cObj.models
            .map((m) => (typeof m === "string" ? m : m && typeof m === "object" ? String((m as { id?: string }).id ?? "") : ""))
            .filter(Boolean)
        : [];
      agents[normKey] = modelRoster(normKey, rawModels, {}, {
        defaultModel: String(cObj.default_model || ""),
        asOfMs,
      });
    }
    const feats = Array.isArray(env.features) ? env.features : [];
    const nameStr = String(d.name || "");
    devices.push({
      device_id: devId,
      name: displayDeviceName(nameStr) || nameStr || devId,
      platform: String(env.platform || ""),
      workspace: feats.includes("workspace_sync"),
      running: runningMap.get(devId) ?? 0,
      quota_at: asOfMs ? new Date(asOfMs).toISOString().replace("Z", "+00:00") : null,
      agents,
    });
  }
  return { devices, stats };
}

export function agentPenalty(steps: PlanStep[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of steps) {
    for (const h of s.history ?? []) {
      if (h.error_type === "usage_limit" || !h.agent) continue;
      const a = String(h.agent);
      out[a] = (out[a] ?? 0) + (h.status === "timeout" ? 2 : 1);
    }
  }
  return out;
}

export function excludedModels(snapshot: CapabilitySnapshot) {
  const rows = new Map<string, { agent: string; model: string; reason: string; devices: string[] }>();
  for (const d of snapshot.devices) {
    for (const [a, info] of Object.entries(d.agents)) {
      const out = (info.out && typeof info.out === "object" ? info.out : {}) as Record<string, string>;
      for (const [m, why] of Object.entries(out)) {
        const fam = modelFamily(a, m);
        const key = `${a}|${fam}`;
        let row = rows.get(key);
        if (!row) {
          row = { agent: a, model: fam, reason: why, devices: [] };
          rows.set(key, row);
        }
        if (!row.devices.includes(d.name)) row.devices.push(d.name);
      }
    }
  }
  return [...rows.values()];
}

export function snapshotText(snapshot: CapabilitySnapshot): string {
  const lines = snapshot.devices.map((d) => {
    const agents = Object.entries(d.agents).map(([a, info]) => {
      const bits = [AGENT_NAMES[a] ?? a];
      if (!agentUsable(info)) {
        bits.push("暂不可用（没有额度够用的模型）");
      } else {
        if (info.model) bits.push(`默认用 ${info.model}`);
        if (Array.isArray(info.models) && info.models.length) bits.push(`可用模型 ${(info.models as string[]).slice(0, 8).join("、")}`);
      }
      const out = (info.out && typeof info.out === "object" ? info.out : {}) as Record<string, string>;
      const outEntries = Object.entries(out).slice(0, 6);
      if (outEntries.length) bits.push(`不能用的模型 ${outEntries.map(([m, w]) => `${m}（${w}）`).join("、")}`);
      if (typeof info.remaining_percent === "number") bits.push(`额度剩 ${info.remaining_percent}%`);
      const st = snapshot.stats[`${d.device_id}/${a}`];
      if (st?.runs) bits.push(`近 30 天 ${st.runs} 次成功 ${st.ok} 次、平均 ${Math.floor(st.avg_seconds / 60)} 分钟`);
      return `${a}（${bits.join("；")}）`;
    });
    return `- 设备「${d.name}」 平台 ${d.platform || "未知"}，正在跑 ${d.running} 个任务；智能体：${agents.join("，") || "无"}`;
  });
  return lines.join("\n") || "（没有在线设备）";
}
