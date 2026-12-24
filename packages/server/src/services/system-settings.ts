// Runtime hot-configurable system settings backed by `system_settings` table,
// 30s L1 in-process cache, Redis L2 cache, and Redis Pub/Sub cross-replica instant invalidation.
import { eq } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { Settings } from "../config";
import type { Db } from "../db/client";
import { systemSettings } from "../db/pulled/schema";
import { HttpError, normalizeUuid } from "../http";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { pgToIso } from "../pytime";
import { cluster, PREFIX as CLUSTER_PREFIX } from "./cluster";
import { relayTunnels } from "./relay-tunnel";
import { logServerDiagIfUnexpected } from "../diag-log";

export const SYSTEM_SETTINGS_L1_TTL_MS = 30_000;
export const SYSTEM_SETTINGS_L2_TTL_S = 300;
export const SYSTEM_SETTINGS_REDIS_KEY = "memento:sys_settings:v1";
export const SYSTEM_SETTINGS_BUST_CHANNEL = `${CLUSTER_PREFIX}system-settings-bust`;

export type SystemSettingKey =
  | "max_attachment_mb"
  | "ai_balance_alert"
  | "plan_max_concurrent_steps"
  | "plan_step_timeout_s"
  | "media_cache_max_mb"
  | "relay_max_tunnels"
  | "allow_public_registration"
  | "task_retention_days"
  | "doc_versions_retention_days"
  | "metrics_retention_days";

export interface RuntimeSystemSettings {
  max_attachment_mb: number;
  ai_balance_alert: number;
  plan_max_concurrent_steps: number;
  plan_step_timeout_s: number;
  media_cache_max_mb: number;
  relay_max_tunnels: number;
  allow_public_registration: boolean;
  task_retention_days: number;
  doc_versions_retention_days: number;
  metrics_retention_days: number;
}

export interface SystemSettingItem {
  key: SystemSettingKey;
  label: string;
  description: string;
  value: number | boolean;
  default_value: number | boolean;
  type: "number" | "boolean";
  min?: number;
  max?: number;
  source: "default" | "override";
  updated_at: string | null;
}

export interface SystemSettingsView {
  items: SystemSettingItem[];
  values: RuntimeSystemSettings;
}

export interface SystemSettingsUpdateResult extends SystemSettingsView {
  updated: SystemSettingKey[];
  before: Partial<RuntimeSystemSettings>;
  after: Partial<RuntimeSystemSettings>;
}

interface NumberSettingSpec<K extends SystemSettingKey> {
  key: K;
  type: "number";
  integer: boolean;
  min: number;
  max: number;
  label: string;
  description: string;
  defaultValue: (settings: Settings) => number;
}

interface BooleanSettingSpec<K extends SystemSettingKey> {
  key: K;
  type: "boolean";
  label: string;
  description: string;
  defaultValue: (settings: Settings) => boolean;
}

export type SystemSettingSpec =
  | NumberSettingSpec<
      | "max_attachment_mb"
      | "ai_balance_alert"
      | "plan_max_concurrent_steps"
      | "plan_step_timeout_s"
      | "media_cache_max_mb"
      | "relay_max_tunnels"
      | "task_retention_days"
      | "doc_versions_retention_days"
      | "metrics_retention_days"
    >
  | BooleanSettingSpec<"allow_public_registration">;

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function clampNum(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export const SYSTEM_SETTINGS_SPECS: readonly SystemSettingSpec[] = [
  {
    key: "max_attachment_mb",
    type: "number",
    integer: true,
    min: 10,
    max: 2048,
    label: "单附件上传上限 (MB)",
    description: "聊天单次上传附件的最大体积（MB），保存后立即对新上传生效。",
    defaultValue: (s) =>
      typeof s?.maxAttachmentMb === "number" && Number.isFinite(s.maxAttachmentMb)
        ? clampInt(s.maxAttachmentMb, 10, 2048)
        : 500,
  },
  {
    key: "ai_balance_alert",
    type: "number",
    integer: false,
    min: 0,
    max: 10000,
    label: "AI 余额预警阈值",
    description: "DeepSeek 账户余额低于此值时向管理员告警（设为 0 可关闭余额提醒）。",
    defaultValue: (s) =>
      typeof s?.aiBalanceAlert === "number" && Number.isFinite(s.aiBalanceAlert)
        ? clampNum(s.aiBalanceAlert, 0, 10000)
        : 10,
  },
  {
    key: "plan_max_concurrent_steps",
    type: "number",
    integer: true,
    min: 1,
    max: 16,
    label: "协同计划最大并发步数",
    description: "单个多智能体协同计划允许同时执行的子任务并发上限。",
    defaultValue: (s) => {
      const raw = (s as { planMaxConcurrentSteps?: number; planParallel?: number } | null | undefined)?.planMaxConcurrentSteps ?? s?.planParallel;
      return typeof raw === "number" && Number.isFinite(raw) ? clampInt(raw, 1, 16) : 4;
    },
  },
  {
    key: "plan_step_timeout_s",
    type: "number",
    integer: true,
    min: 60,
    max: 7200,
    label: "协同计划单步超时 (秒)",
    description: "协同计划单个子任务的默认及上限超时时间（秒）。",
    defaultValue: (s) => {
      const raw = (s as { planStepTimeoutS?: number; planStepTimeout?: number } | null | undefined)?.planStepTimeoutS ?? s?.planStepTimeout;
      return typeof raw === "number" && Number.isFinite(raw) ? clampInt(raw, 60, 7200) : 1800;
    },
  },
  {
    key: "media_cache_max_mb",
    type: "number",
    integer: true,
    min: 64,
    max: 10240,
    label: "设备媒体本地缓存上限 (MB)",
    description: "单副本缓存远端设备媒体文件的本地磁盘空间上限（MB）。",
    defaultValue: (s) =>
      typeof s?.mediaCacheMaxBytes === "number" && Number.isFinite(s.mediaCacheMaxBytes)
        ? clampInt(Math.round(s.mediaCacheMaxBytes / 1048576), 64, 10240)
        : 5120,
  },
  {
    key: "relay_max_tunnels",
    type: "number",
    integer: true,
    min: 10,
    max: 2000,
    label: "中继最大并发隧道数",
    description: "单副本允许同时在线的盲转发反向隧道连接上限。",
    defaultValue: (s) =>
      typeof s?.relayMaxTunnels === "number" && Number.isFinite(s.relayMaxTunnels)
        ? clampInt(s.relayMaxTunnels, 10, 2000)
        : 200,
  },
  {
    key: "allow_public_registration",
    type: "boolean",
    label: "允许公开注册",
    description: "关闭后除首个管理员或有效邀请码外，禁止新用户公开自助注册。",
    defaultValue: (s) => {
      const explicit = (s as { allowPublicRegistration?: boolean } | null | undefined)?.allowPublicRegistration;
      if (typeof explicit === "boolean") return explicit;
      return typeof s?.registrationMode === "string" ? s.registrationMode === "open" : true;
    },
  },
  {
    key: "task_retention_days",
    type: "number",
    integer: true,
    min: 0,
    max: 3650,
    label: "任务原始输出保留天数",
    description: "远程任务完整输出与过程事件的保留天数（默认 0 为永久保留、不裁剪；设 >= 7 天后才裁剪超期旧任务）。",
    defaultValue: (s) =>
      typeof s?.taskRetentionDays === "number" && Number.isFinite(s.taskRetentionDays)
        ? clampInt(s.taskRetentionDays, 0, 3650)
        : 0,
  },
  {
    key: "doc_versions_retention_days",
    type: "number",
    integer: true,
    min: 0,
    max: 3650,
    label: "文档同步版本记录保留天数",
    description: "document_versions 同步元数据记录的保留天数（默认 0 为永久保留、不删除；正文对话始终永久保存）。",
    defaultValue: (s) =>
      typeof s?.docVersionsRetentionDays === "number" && Number.isFinite(s.docVersionsRetentionDays)
        ? clampInt(s.docVersionsRetentionDays, 0, 3650)
        : 0,
  },
  {
    key: "metrics_retention_days",
    type: "number",
    integer: true,
    min: 0,
    max: 3650,
    label: "系统监控快照保留天数",
    description: "纯系统运行指标 metrics_snapshots 的保留天数（默认 30 天，设 0 为永久保留）。",
    defaultValue: (s) =>
      typeof s?.metricsRetentionDays === "number" && Number.isFinite(s.metricsRetentionDays)
        ? clampInt(s.metricsRetentionDays, 0, 3650)
        : 30,
  },
] as const;

const SPEC_BY_KEY = new Map<string, SystemSettingSpec>(SYSTEM_SETTINGS_SPECS.map((s) => [s.key, s]));
export const SYSTEM_SETTINGS_KEYS = SYSTEM_SETTINGS_SPECS.map((s) => s.key);

interface OverrideEntry {
  value: number | boolean;
  updatedAt: string | null;
}

type OverrideMap = Partial<Record<SystemSettingKey, OverrideEntry>>;

let l1ByDb = new WeakMap<object, { overrides: OverrideMap; expiresAt: number }>();

export function invalidateSystemSettingsCache(): void {
  l1ByDb = new WeakMap();
}

export function handleSystemSettingsBustMessage(msg: Record<string, unknown>): void {
  if (typeof msg.origin === "string" && msg.origin === cluster.podId) return;
  invalidateSystemSettingsCache();
  if (typeof msg.relay_max_tunnels === "number" && Number.isFinite(msg.relay_max_tunnels)) {
    relayTunnels.configure({ maxTunnels: clampInt(msg.relay_max_tunnels, 10, 2000) });
  }
}

cluster.on(SYSTEM_SETTINGS_BUST_CHANNEL, (_channel, msg) => {
  handleSystemSettingsBustMessage(msg);
});

function validateValue(spec: SystemSettingSpec, raw: unknown): number | boolean {
  if (spec.type === "boolean") {
    if (typeof raw !== "boolean") {
      throw new HttpError(400, `${spec.key}（${spec.label}）必须为布尔值 true 或 false`);
    }
    return raw;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new HttpError(400, `${spec.key}（${spec.label}）必须为有效数字`);
  }
  if (spec.integer && !Number.isInteger(raw)) {
    throw new HttpError(400, `${spec.key}（${spec.label}）必须为整数`);
  }
  if (raw < spec.min || raw > spec.max) {
    throw new HttpError(400, `${spec.key}（${spec.label}）超出范围（允许 ${spec.min}..${spec.max}）`);
  }
  return raw;
}

function coerceStoredOverride(spec: SystemSettingSpec, raw: unknown): number | boolean | null {
  try {
    return validateValue(spec, raw);
  } catch {
    return null;
  }
}

function parseOverridesJson(raw: string): OverrideMap | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: OverrideMap = {};
    for (const [k, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const spec = SPEC_BY_KEY.get(k);
      if (!spec || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as { value?: unknown; updatedAt?: unknown };
      const valid = coerceStoredOverride(spec, rec.value);
      if (valid === null) continue;
      out[spec.key] = {
        value: valid,
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : null,
      };
    }
    return out;
  } catch {
    return null;
  }
}

async function queryOverridesFromDb(db: Db | null | undefined): Promise<{ ok: boolean; overrides: OverrideMap }> {
  if (!db || typeof (db as { select?: unknown }).select !== "function") {
    return { ok: false, overrides: {} };
  }
  try {
    const query = db.select().from(systemSettings);
    if (!query || typeof (query as unknown as PromiseLike<unknown>).then !== "function") {
      return { ok: false, overrides: {} };
    }
    const rows = await query;
    if (!Array.isArray(rows)) return { ok: false, overrides: {} };
    const out: OverrideMap = {};
    for (const row of rows as Array<{ key?: unknown; value?: unknown; updatedAt?: unknown }>) {
      if (typeof row?.key !== "string") continue;
      const spec = SPEC_BY_KEY.get(row.key);
      if (!spec) continue;
      const valid = coerceStoredOverride(spec, row.value);
      if (valid === null) continue;
      out[spec.key] = {
        value: valid,
        updatedAt: typeof row.updatedAt === "string" ? pgToIso(row.updatedAt) : null,
      };
    }
    return { ok: true, overrides: out };
  } catch (err) {
    logWarnThrottled("system-settings:load", "system_settings query failed; falling back to env defaults", {
      err: formatErr(err),
    });
    return { ok: false, overrides: {} };
  }
}

async function loadOverrides(
  db: Db | null | undefined,
  redis: Redis | null | undefined,
  opts?: { bypassCache?: boolean },
): Promise<OverrideMap> {
  const nowMs = Date.now();
  if (!opts?.bypassCache && db && typeof db === "object") {
    const l1 = l1ByDb.get(db);
    if (l1 && l1.expiresAt > nowMs) {
      return l1.overrides;
    }
  }

  if (!opts?.bypassCache && redis) {
    try {
      const cached = await redis.get(SYSTEM_SETTINGS_REDIS_KEY);
      if (cached !== null) {
        const parsed = parseOverridesJson(cached);
        if (parsed !== null) {
          if (db && typeof db === "object") {
            l1ByDb.set(db, { overrides: parsed, expiresAt: nowMs + SYSTEM_SETTINGS_L1_TTL_MS });
          }
          return parsed;
        }
      }
    } catch (err) {
      logWarnThrottled("system-settings:redis-get", "Redis system_settings get failed", { err: formatErr(err) });
    }
  }

  const { ok, overrides } = await queryOverridesFromDb(db);
  if (ok) {
    if (db && typeof db === "object") {
      l1ByDb.set(db, { overrides, expiresAt: nowMs + SYSTEM_SETTINGS_L1_TTL_MS });
    }
    if (redis) {
      await redis.set(SYSTEM_SETTINGS_REDIS_KEY, JSON.stringify(overrides), "EX", SYSTEM_SETTINGS_L2_TTL_S).catch((diagErr) => { logServerDiagIfUnexpected("system-settings.loadOverrides.L338", diagErr); });
    }
  }
  return overrides;
}

function buildView(settings: Settings, overrides: OverrideMap): SystemSettingsView {
  const items: SystemSettingItem[] = [];
  const values: Record<string, number | boolean> = {};

  for (const spec of SYSTEM_SETTINGS_SPECS) {
    const defVal = spec.defaultValue(settings);
    const ov = overrides[spec.key];
    const effective = ov ? ov.value : defVal;
    values[spec.key] = effective;

    const item: SystemSettingItem = {
      key: spec.key,
      label: spec.label,
      description: spec.description,
      value: effective,
      default_value: defVal,
      type: spec.type,
      source: ov ? "override" : "default",
      updated_at: ov?.updatedAt ?? null,
    };
    if (spec.type === "number") {
      item.min = spec.min;
      item.max = spec.max;
    }
    items.push(item);
  }

  return {
    items,
    values: values as unknown as RuntimeSystemSettings,
  };
}

export async function getRuntimeSystemSettings(
  db: Db | null | undefined,
  settings: Settings,
  redis?: Redis | null,
): Promise<RuntimeSystemSettings> {
  const overrides = await loadOverrides(db, redis);
  return buildView(settings, overrides).values;
}

export async function getSystemSettingsView(
  db: Db | null | undefined,
  settings: Settings,
  redis?: Redis | null,
  opts?: { bypassCache?: boolean },
): Promise<SystemSettingsView> {
  const overrides = await loadOverrides(db, redis, opts);
  return buildView(settings, overrides);
}

/**
 * Resolves effective registration mode respecting the `allow_public_registration` runtime override.
 * When no DB override is stored, preserves `settings.registrationMode` verbatim ("open" | "invite_only" | "closed").
 */
export async function resolveEffectiveRegistrationMode(
  db: Db | null | undefined,
  settings: Settings,
  redis?: Redis | null,
): Promise<string> {
  const overrides = await loadOverrides(db, redis);
  const ov = overrides.allow_public_registration;
  if (!ov) return settings.registrationMode;
  if (ov.value === true) return "open";
  return settings.registrationMode === "closed" ? "closed" : "invite_only";
}

export async function updateSystemSettings(
  db: Db,
  settings: Settings,
  redis: Redis | null | undefined,
  patch: Record<string, unknown>,
  userId?: string | null,
): Promise<SystemSettingsUpdateResult> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new HttpError(400, "配置更新请求体必须为 JSON 对象");
  }

  const entries = Object.entries(patch);
  const validated: Array<{ key: SystemSettingKey; value: number | boolean | null }> = [];
  for (const [k, rawVal] of entries) {
    const spec = SPEC_BY_KEY.get(k);
    if (!spec) {
      throw new HttpError(400, `不支持的配置项: ${k}`);
    }
    if (rawVal === null) {
      validated.push({ key: spec.key, value: null });
    } else {
      validated.push({ key: spec.key, value: validateValue(spec, rawVal) });
    }
  }

  const beforeOverrides = await loadOverrides(db, redis, { bypassCache: true });
  const beforeView = buildView(settings, beforeOverrides);
  const nextOverrides: OverrideMap = { ...beforeOverrides };
  const updatedBy = normalizeUuid(userId ?? null);
  const nowIso = new Date().toISOString();
  const updated: SystemSettingKey[] = [];
  const beforeDiff: Partial<RuntimeSystemSettings> = {};
  const afterDiff: Partial<RuntimeSystemSettings> = {};

  for (const item of validated) {
    if (item.value === null) {
      await db.delete(systemSettings).where(eq(systemSettings.key, item.key));
      delete nextOverrides[item.key];
    } else {
      await db
        .insert(systemSettings)
        .values({
          key: item.key,
          value: item.value,
          updatedBy,
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: {
            value: item.value,
            updatedBy,
            updatedAt: nowIso,
          },
        });
      nextOverrides[item.key] = { value: item.value, updatedAt: nowIso };
    }
    updated.push(item.key);
  }

  const nextView = buildView(settings, nextOverrides);
  for (const k of updated) {
    (beforeDiff as Record<string, unknown>)[k] = beforeView.values[k];
    (afterDiff as Record<string, unknown>)[k] = nextView.values[k];
  }

  // Refresh local L1, Redis L2, and broadcast cross-replica Pub/Sub invalidation
  invalidateSystemSettingsCache();
  if (db && typeof db === "object") {
    l1ByDb.set(db, { overrides: nextOverrides, expiresAt: Date.now() + SYSTEM_SETTINGS_L1_TTL_MS });
  }
  relayTunnels.configure({ maxTunnels: nextView.values.relay_max_tunnels });

  if (redis) {
    await redis.set(SYSTEM_SETTINGS_REDIS_KEY, JSON.stringify(nextOverrides), "EX", SYSTEM_SETTINGS_L2_TTL_S).catch((diagErr) => { logServerDiagIfUnexpected("system-settings.updateSystemSettings.L486", diagErr); });
    const bustPayload = JSON.stringify({
      origin: cluster.podId,
      updated,
      relay_max_tunnels: nextView.values.relay_max_tunnels,
    });
    await redis.publish(SYSTEM_SETTINGS_BUST_CHANNEL, bustPayload).catch((diagErr) => { logServerDiagIfUnexpected("system-settings.updateSystemSettings.L492", diagErr); });
  }
  if (cluster.available && cluster.redis && cluster.redis !== redis) {
    cluster.publish(SYSTEM_SETTINGS_BUST_CHANNEL, {
      updated,
      relay_max_tunnels: nextView.values.relay_max_tunnels,
    });
  }

  return {
    ...nextView,
    updated,
    before: beforeDiff,
    after: afterDiff,
  };
}
