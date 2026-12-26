// AI subscription tool quotas (Antigravity, Claude Code, Codex, WorkBuddy) (server/server/api/quotas.py).
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser, type UserRow } from "../auth/current-user";
import type { AppEnv, Deps } from "../context";
import { machines } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { wsAlias } from "../services/device-dispatch";
import {
  captureMachineLookupSnapshot,
  getCachedMachine,
  isCacheableMachine,
  machineScopedLookupKey,
  setCachedMachine,
} from "../services/device-cache";
import { resolveMerged, type MachineRow } from "../services/device-merge";
import { getCachedDeviceQuotas } from "../services/device-reports";
import { normalizeDeviceName } from "../services/user-filter";
import { seesAll } from "../services/visibility";
import { wsManager } from "../services/ws-manager";
import { logServerDiagIfUnexpected } from "../diag-log";

/** Daemon probes every ~5 min (25s heartbeat × 12); >15 min without a fresh report is marked stale. */
export const QUOTA_STALE_MS = 15 * 60_000;

let getWaitMs = 1500;
let refreshWaitMs = 6000;
let pollIntervalMs = 150;

export function setQuotaTimingsForTests(opts?: { getWaitMs?: number; refreshWaitMs?: number; pollIntervalMs?: number }): void {
  getWaitMs = opts?.getWaitMs ?? 1500;
  refreshWaitMs = opts?.refreshWaitMs ?? 6000;
  pollIntervalMs = opts?.pollIntervalMs ?? 150;
}

function isSpecificDevice(deviceId: string | null | undefined): deviceId is string {
  return Boolean(deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all");
}

/** Exact machine match by collector token hash, UUID, or exact/platform-normalized hostname (never substring). */
async function findMachine(deps: Deps, user: UserRow, deviceId: string): Promise<MachineRow | null> {
  const scope = seesAll(user, deps.settings) ? "*" : user.id;
  const cacheKey = machineScopedLookupKey(scope, deviceId);
  const cached = getCachedMachine(deps.db, cacheKey);
  if (cached) return cached;

  const lookupSnap = captureMachineLookupSnapshot(deps.db, cacheKey);
  const baseName = normalizeDeviceName(deviceId);
  const nameCandidates = new Set<string>([deviceId]);
  if (baseName) {
    nameCandidates.add(baseName);
    nameCandidates.add(`${baseName} (Darwin)`);
    nameCandidates.add(`${baseName} (Windows)`);
    nameCandidates.add(`${baseName} (Linux)`);
  }
  const lowerCandidates = [...nameCandidates].map((n) => n.toLowerCase());
  const conds = [
    eq(machines.collectorTokenHash, deviceId),
    inArray(sql`lower(${machines.name})`, lowerCandidates),
  ];
  const uid = normalizeUuid(deviceId);
  if (uid) conds.push(eq(machines.id, uid));
  const whereClause = seesAll(user, deps.settings) ? or(...conds) : and(or(...conds), eq(machines.userId, user.id));
  const [row] = await deps.db
    .select()
    .from(machines)
    .where(whereClause)
    .orderBy(desc(sql`(${machines.mergedInto} IS NULL)`), desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`))
    .limit(1);
  if (!row) return null;
  if (row.mergedInto) return (await resolveMerged(deps.db, row)) ?? row;
  if (isCacheableMachine(row)) {
    setCachedMachine(deps.db, cacheKey, row, lookupSnap);
  }
  return row;
}

function isReportOnline(report: Record<string, unknown> | null | undefined, machine?: MachineRow | null, deviceId?: string | null): boolean {
  if (machine || deviceId) {
    if (wsAlias(deviceId, machine)) return true;
  }
  if (!report) return false;
  const rId = typeof report.device_id === "string" ? report.device_id : null;
  const rName = typeof report.device_name === "string" ? report.device_name : null;
  const candidates = [rId, rName, rName ? normalizeDeviceName(rName) : null];
  return candidates.some((c) => Boolean(c && wsManager.isOnline(c)));
}

async function hasAnyOnlineUserDevice(deps: Deps, user: UserRow): Promise<boolean> {
  if (seesAll(user, deps.settings)) return wsManager.hasOnlineDevices();
  const rows = await deps.db
    .select({ hash: machines.collectorTokenHash, name: machines.name, id: machines.id })
    .from(machines)
    .where(eq(machines.userId, user.id));
  return rows.some((r) =>
    [r.hash, r.name, r.name ? normalizeDeviceName(r.name) : null, String(r.id)].some((c) => Boolean(c && wsManager.isOnline(c))),
  );
}

function lookupCachedQuota(
  deviceId: string | null,
  machine: MachineRow | null,
  user: UserRow,
  settings: Deps["settings"],
): Record<string, unknown> | null {
  if (!isSpecificDevice(deviceId)) {
    return getCachedDeviceQuotas(null, user, settings, {
      preferOnline: (report) => isReportOnline(report),
    });
  }
  const keys = [
    deviceId,
    machine?.collectorTokenHash,
    machine?.name,
    machine?.name ? normalizeDeviceName(machine.name) : null,
    machine ? String(machine.id) : null,
  ];
  const seen = new Set<string>();
  for (const k of keys) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const hit = getCachedDeviceQuotas(k, user, settings);
    if (hit) return hit;
  }
  return null;
}

async function askForQuotas(
  deps: Deps,
  user: UserRow,
  deviceId: string | null,
  machine: MachineRow | null,
  specific: boolean,
): Promise<boolean> {
  const msg = { type: "get_agent_quotas" };
  const adminAll = seesAll(user, deps.settings);
  if (specific) {
    let target = wsAlias(machine ? null : adminAll ? deviceId : null, machine);
    if (!target && machine) target = wsAlias(deviceId, machine);
    if (!target && adminAll && deviceId && wsManager.isOnline(deviceId)) target = deviceId;
    return Boolean(target) && (await wsManager.sendJson(target!, msg));
  }
  if (adminAll) {
    if (!wsManager.hasOnlineDevices()) return false;
    await wsManager.broadcast(msg);
    return true;
  }
  const rows = await deps.db.select({ hash: machines.collectorTokenHash }).from(machines).where(eq(machines.userId, user.id));
  let sent = false;
  for (const r of rows) {
    if (r.hash && wsManager.isOnline(r.hash)) {
      sent = (await wsManager.sendJson(r.hash, msg)) || sent;
    }
  }
  return sent;
}

export function decorateQuotaReport(
  report: Record<string, unknown>,
  opts: { online: boolean; refreshed?: boolean; nowMs?: number },
): Record<string, unknown> {
  const nowMs = opts.nowMs ?? Date.now();
  const rawTs = typeof report.updated_at === "string" ? report.updated_at : typeof report.timestamp === "string" ? report.timestamp : "";
  const tsMs = Date.parse(rawTs);
  const ageMs = Number.isFinite(tsMs) ? Math.max(0, nowMs - tsMs) : Infinity;
  const stale = !opts.online || ageMs > QUOTA_STALE_MS;
  const staleReason = !opts.online
    ? "设备当前已离线，显示离线前最后一次上报的缓存额度"
    : stale
      ? "额度数据超过 15 分钟未更新，建议点击刷新重新探测"
      : undefined;
  return {
    ...report,
    device_online: opts.online,
    stale,
    ...(staleReason ? { stale_reason: staleReason } : {}),
    ...(opts.refreshed !== undefined ? { refreshed: opts.refreshed } : {}),
  };
}

export function makeFallbackReport(
  deviceId?: string | null,
  deviceName?: string | null,
  online = false,
  refreshed?: boolean,
): Record<string, unknown> {
  const err = online
    ? "未接收到设备实时额度上报，请确认本地服务运行并刷新"
    : "设备当前离线，未接收到设备实时额度上报";
  return {
    device_id: deviceId || "auto",
    device_name: deviceName || "当前设备",
    timestamp: new Date().toISOString().replace("Z", "+00:00"),
    is_fallback: true,
    device_online: online,
    stale: true,
    stale_reason: err,
    ...(refreshed !== undefined ? { refreshed } : {}),
    tools: {
      antigravity: { tool: "antigravity", name: "Google Antigravity", available: false, remaining_percent: null, error: err },
      claude_code: { tool: "claude_code", name: "Claude Code", available: false, remaining_percent: null, error: err },
      codex: { tool: "codex", name: "OpenAI Codex", available: false, remaining_percent: null, error: err },
      workbuddy: { tool: "workbuddy", name: "WorkBuddy", available: false, remaining_percent: null, error: err },
    },
  };
}

export const quotaRoutes = new Hono<AppEnv>();

quotaRoutes.get("", async (c) => {
  const user = await currentUser(c);
  const deps = c.var.deps;
  const deviceId = c.req.query("device_id") ?? null;
  const specific = isSpecificDevice(deviceId);
  const machine = specific ? await findMachine(deps, user, deviceId).catch(() => null) : null;
  const machineName = machine?.name ?? null;

  const cached = lookupCachedQuota(deviceId, machine, user, deps.settings);
  if (cached) {
    const online = specific
      ? isReportOnline(cached, machine, seesAll(user, deps.settings) ? deviceId : null)
      : isReportOnline(cached);
    const decorated = decorateQuotaReport(cached, { online });
    // Online device with stale cache: kick a background probe so the next poll is fresh
    if (online && decorated.stale) {
      void askForQuotas(deps, user, deviceId, machine, specific).catch((diagErr) => { logServerDiagIfUnexpected("quotas.top.L210", diagErr); });
    }
    return c.json(decorated);
  }

  const online = specific
    ? isReportOnline(null, machine, seesAll(user, deps.settings) ? deviceId : null)
    : await hasAnyOnlineUserDevice(deps, user).catch(() => false);

  try {
    if (online && (await askForQuotas(deps, user, deviceId, machine, specific))) {
      const deadline = Date.now() + getWaitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        const hit = lookupCachedQuota(deviceId, machine, user, deps.settings);
        if (hit) {
          const hitOnline = specific
            ? isReportOnline(hit, machine, seesAll(user, deps.settings) ? deviceId : null)
            : isReportOnline(hit);
          return c.json(decorateQuotaReport(hit, { online: hitOnline }));
        }
      }
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("quotas.top.L233", diagErr);
  }
  return c.json(makeFallbackReport(deviceId, machineName, online));
});

quotaRoutes.post("/refresh", async (c) => {
  const user = await currentUser(c);
  const deps = c.var.deps;
  const deviceId = c.req.query("device_id") ?? null;
  const specific = isSpecificDevice(deviceId);
  const machine = specific ? await findMachine(deps, user, deviceId).catch(() => null) : null;
  const machineName = machine?.name ?? null;

  const before = lookupCachedQuota(deviceId, machine, user, deps.settings);
  const prevUpdatedAt = typeof before?.updated_at === "string" ? before.updated_at : null;

  let dispatched = false;
  try {
    dispatched = await askForQuotas(deps, user, deviceId, machine, specific);
  } catch (diagErr) {
    logServerDiagIfUnexpected("quotas.top.L253", diagErr);
  }

  if (dispatched) {
    const deadline = Date.now() + refreshWaitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const hit = lookupCachedQuota(deviceId, machine, user, deps.settings);
      const hitUpdatedAt = typeof hit?.updated_at === "string" ? hit.updated_at : null;
      if (hit && hitUpdatedAt && hitUpdatedAt !== prevUpdatedAt) {
        const hitOnline = specific
          ? isReportOnline(hit, machine, seesAll(user, deps.settings) ? deviceId : null)
          : isReportOnline(hit);
        return c.json(decorateQuotaReport(hit, { online: hitOnline, refreshed: true }));
      }
    }
  }

  const after = lookupCachedQuota(deviceId, machine, user, deps.settings) ?? before;
  const online = specific
    ? isReportOnline(after, machine, seesAll(user, deps.settings) ? deviceId : null)
    : after
      ? isReportOnline(after)
      : await hasAnyOnlineUserDevice(deps, user).catch(() => false);
  if (after) {
    return c.json(decorateQuotaReport(after, { online, refreshed: false }));
  }
  return c.json(makeFallbackReport(deviceId, machineName, online, false));
});
