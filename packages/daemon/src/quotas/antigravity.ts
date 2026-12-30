import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type AgyModel, listAgyModels } from "../agy-models.js";
import { type AntigravityLanguageServer, findAntigravityLanguageServer, officialAgyCli } from "../antigravity.js";
import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, withAgySilentEnv } from "../exec-env.js";
import { limitedModels, modelFamily, noteModelLimit } from "../model-limits.js";
import { invalidateQuotasReportCache, runQuotaCommand } from "./helpers.js";
import type {
  AgyAvailableModelMeta,
  AgyAvailableModelsRaw,
  AgyCliQuotaDeps,
  AgyLoadCodeAssistRaw,
  AgyQuotaSummaryRaw,
  AgyRawModelConfig,
  AgyRetrieveQuotaRaw,
  AgySummaryGroupRaw,
  AgyUserStatusRaw,
  QuotaBucket,
  QuotaModelItem,
  ToolQuotaInfo,
} from "./types.js";

/**
 * Google's Code Assist API as the agy CLI calls it: the daily endpoint first (where the CLI reads its
 * quotas; the other one reports a different Gemini pool), then the production one.
 */
const CLOUDCODE_HOSTS = ["https://daily-cloudcode-pa.googleapis.com/v1internal", "https://cloudcode-pa.googleapis.com/v1internal"];

interface AgyCliToken {
  access_token?: string;
  expiry?: string;
}

interface AgyCliDiskCache {
  updated_at: number;
  usage: AgyQuotaSummaryRaw;
  models?: AgyModel[];
}

/** The app's quota groups (its language server's RetrieveUserQuotaSummary); undefined when it has none. */
async function antigravityQuotaSummary(ls: AntigravityLanguageServer): Promise<AgyQuotaSummaryRaw | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${ls.port}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(ls.csrf ? { "x-codeium-csrf-token": ls.csrf } : {}) },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    return ((await res.json()) as { response?: AgyQuotaSummaryRaw }).response || undefined;
  } catch {
    return undefined;
  }
}

/** GetUserStatus from the language server's Connect RPC API; undefined when it doesn't answer. */
async function antigravityUserStatus(ls: AntigravityLanguageServer): Promise<AgyUserStatusRaw | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${ls.port}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(ls.csrf ? { "x-codeium-csrf-token": ls.csrf } : {}) },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return undefined;
    return ((await res.json()) as { userStatus?: AgyUserStatusRaw }).userStatus || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Live Antigravity quotas from the running app's language server, found the same
 * way on every OS as for running tasks. Never starts a closed app.
 */
export async function probeAntigravityQuota(
  locate: typeof findAntigravityLanguageServer = findAntigravityLanguageServer,
  viaCli: () => Promise<ToolQuotaInfo | undefined> = () => probeAntigravityCliQuota(),
): Promise<ToolQuotaInfo> {
  try {
    let ls = await locate();
    let us = ls?.csrf ? await antigravityUserStatus(ls) : undefined;
    if (!us && ls?.csrf) {
      // The server moved or rotated its token since the last lookup
      ls = await locate({ forceRefresh: true });
      us = ls?.csrf ? await antigravityUserStatus(ls) : undefined;
    }
    if (!us) {
      // Either no app is running (headless server) or Antigravity 2.34+ no longer exposes its
      // language server CSRF token to external processes: read live quotas via Google's official agy CLI.
      const cli = await viaCli();
      if (cli) return cli;
      // Compatibility fallback if an older language server accepts requests without a CSRF header
      if (ls && !ls.csrf) {
        us = await antigravityUserStatus(ls);
      }
    }
    if (!us) {
      return {
        tool: "antigravity",
        name: "Google Antigravity",
        available: false,
        error: ls ? "无法连接 Antigravity 语言服务端口（请安装并登录官方 agy 命令行）" : "Antigravity 本地服务未运行",
      };
    }

    const rawModels: AgyRawModelConfig[] = us.cascadeModelConfigData?.clientModelConfigs || [];
    const models: QuotaModelItem[] = [];
    for (const m of rawModels) {
      if (m.disabled) continue;
      const qi = m.quotaInfo;
      // A spent model's remainingFraction is 0, which proto3 JSON leaves out: only resetTime is there
      if (qi && (typeof qi.remainingFraction === "number" || qi.resetTime)) {
        const fraction = Math.max(0, Math.min(1, typeof qi.remainingFraction === "number" ? qi.remainingFraction : 0));
        if (fraction === 0 && m.modelId) {
          const until = qi.resetTime ? Date.parse(qi.resetTime) : NaN;
          noteModelLimit("antigravity", m.modelId, "额度用完", Number.isFinite(until) ? until : undefined);
        }
        const pct = Math.round(fraction * 1000) / 10;
        models.push({
          label: m.label || m.modelId || "Model",
          model_id: m.modelId || "",
          remaining_fraction: fraction,
          remaining_percent: pct,
          status_text: pct === 100 ? "满额 (未消耗)" : `${pct}% 剩余`,
          reset_time: qi.resetTime,
        });
      } else {
        models.push({
          label: m.label || m.modelId || "Model",
          model_id: m.modelId || "",
          remaining_fraction: null,
          remaining_percent: null,
          status_text: "无配额限制",
        });
      }
    }

    // 确定当前客户端选中的默认模型与主力配额：优先匹配 defaultOverrideModelConfig
    const defaultOverride = us.cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias?.model;
    const defaultRaw = defaultOverride
      ? rawModels.find((m) => m.modelOrAlias?.model === defaultOverride || m.modelId === defaultOverride)
      : rawModels[0];
    const defaultModelId = defaultRaw?.modelId || models[0]?.model_id || "";
    const defaultModelLabel = defaultRaw?.label || models[0]?.label || "";

    let primary = defaultModelId ? models.find((m) => m.model_id === defaultModelId) : undefined;
    if (!primary || primary.remaining_percent === null || primary.remaining_percent === undefined) {
      primary = models.find((m) => typeof m.remaining_percent === "number") || models[0];
    }
    // A spent default: tasks go on with the next model that has quota (task-runner), so that's what's left
    if (primary?.remaining_percent === 0) primary = models.find((m) => (m.remaining_percent ?? 0) > 0) || primary;

    const planStatus = us.planStatus || {};
    const planInfo = planStatus.planInfo || {};
    const groups = quotaGroups(ls ? await antigravityQuotaSummary(ls) : undefined);

    return {
      tool: "antigravity",
      name: "Google Antigravity",
      available: true,
      logged_in: true,
      account_name: us.name || "Google 用户",
      account_email: us.email || "",
      plan_name: us.userTier?.name || planInfo.planName || "Google AI Pro",
      tier: planInfo.teamsTier || "PRO",
      quota_type: "percentage",
      quota_desc: "Google AI Pro 阶梯算力池 (按模型计费)",
      probe_source: "本地 Language Server RPC",
      remaining_percent: primary?.remaining_percent ?? null,
      reset_time: primary?.reset_time ?? null,
      models,
      details: {
        default_model_id: defaultModelId,
        default_model_label: defaultModelLabel,
        available_prompt_credits: planStatus.availablePromptCredits,
        monthly_prompt_credits: planInfo.monthlyPromptCredits,
        available_flow_credits: planStatus.availableFlowCredits,
        monthly_flow_credits: planInfo.monthlyFlowCredits,
        quota_groups: shownGroups(groups),
      },
    };
  } catch (err: unknown) {
    return {
      tool: "antigravity",
      name: "Google Antigravity",
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function readAgyCliToken(home: string): Promise<{ token?: AgyCliToken; email?: string } | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"));
    return { token: raw?.token, email: typeof raw?.id_token_email === "string" ? raw.id_token_email : undefined };
  } catch {
    return undefined;
  }
}

function agyTokenUsable(token: AgyCliToken | undefined, now = Date.now()): token is AgyCliToken & { access_token: string } {
  if (!token?.access_token) return false;
  const exp = token.expiry ? Date.parse(token.expiry) : NaN;
  return !Number.isFinite(exp) || exp - 60_000 > now;
}

let agyModelsCache: { home: string; at: number; models: AgyModel[] } | undefined;
const agyModelsInFlight = new Map<string, Promise<AgyModel[] | undefined>>();

/**
 * The models the CLI offers, its default first (Gemini 4 and the like are built into it; Google's model API
 * doesn't list them), shared with the task runner's list. `agy models` also signs in with the CLI's stored
 * login, saving a fresh token when the old one expired, so memento never redeems the refresh token itself.
 */
async function agyCliModelList(home: string, force = false): Promise<AgyModel[] | undefined> {
  const now = Date.now();
  const minTtl = force ? 5_000 : 60 * 60_000;
  if (agyModelsCache && agyModelsCache.home === home && now - agyModelsCache.at < minTtl) {
    return agyModelsCache.models;
  }
  const existing = agyModelsInFlight.get(home);
  if (existing) return existing;
  const task = (async () => {
    const bin = await officialAgyCli(home);
    if (!bin) return agyModelsCache?.home === home ? agyModelsCache.models : undefined;
    const models = await listAgyModels(bin, await executionEnvironment());
    if (models.length) {
      agyModelsCache = { home, at: Date.now(), models };
      return models;
    }
    return agyModelsCache?.home === home ? agyModelsCache.models : undefined;
  })().finally(() => {
    if (agyModelsInFlight.get(home) === task) agyModelsInFlight.delete(home);
  });
  agyModelsInFlight.set(home, task);
  return task;
}

let agyUsageCache: { home: string; at: number; ok: boolean; summary: AgyQuotaSummaryRaw | undefined } | undefined;
const agyUsageInFlight = new Map<string, Promise<AgyQuotaSummaryRaw | undefined>>();

/**
 * The quota groups `agy -p /usage --output-format json` reports, in retrieveUserQuotaSummary's shape
 * ({groups: [{displayName, description, buckets: [{window, remainingFraction, resetTime, displayName}]}]});
 * undefined when the output has none.
 */
export function agyUsageSummary(stdout: string): AgyQuotaSummaryRaw | undefined {
  for (const line of stdout.split("\n").reverse()) {
    let out: { command?: { data?: { groups?: Array<{ name?: unknown; description?: unknown; buckets?: Array<{ window?: string; name?: string; remaining_fraction?: unknown; reset_time?: string }> }> } } };
    try {
      out = JSON.parse(line.trim()) as typeof out;
    } catch {
      continue;
    }
    const data = out?.command?.data;
    if (!Array.isArray(data?.groups)) continue;
    const groups: AgySummaryGroupRaw[] = data.groups
      .filter((g): g is { name: string; description?: unknown; buckets: Array<{ window?: string; name?: string; remaining_fraction?: unknown; reset_time?: string }> } => typeof g?.name === "string" && Array.isArray(g.buckets))
      .map((g) => ({
        displayName: g.name,
        description: typeof g.description === "string" ? g.description : "",
        buckets: g.buckets
          .filter((b) => typeof b?.remaining_fraction === "number" || Boolean(b?.reset_time))
          .map((b) => ({
            window: b.window,
            displayName: b.name,
            remainingFraction: typeof b.remaining_fraction === "number" ? b.remaining_fraction : undefined,
            resetTime: b.reset_time,
          })),
      }))
      .filter((g) => g.buckets.length > 0);
    return groups.length ? { groups } : undefined;
  }
  return undefined;
}

async function defaultRunUsageCommand(bin: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await runQuotaCommand(bin, ["-p", "/usage", "--output-format", "json"], 30_000, withAgySilentEnv(env), 1 << 20);
  return stdout;
}

/** The CLI's own quota report (agyUsageSummary), at most once a minute (5s on force). */
async function agyCliUsage(
  home: string,
  force = false,
  runUsageCommand: (bin: string, env: NodeJS.ProcessEnv) => Promise<string> = defaultRunUsageCommand,
): Promise<AgyQuotaSummaryRaw | undefined> {
  const now = Date.now();
  const minTtl = force ? 5_000 : agyUsageCache?.ok ? 60_000 : 15_000;
  if (agyUsageCache && agyUsageCache.home === home && now - agyUsageCache.at < minTtl) {
    return agyUsageCache.summary;
  }
  const existing = agyUsageInFlight.get(home);
  if (existing) return existing;
  const task = (async () => {
    const bin = await officialAgyCli(home);
    if (!bin) return agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache.summary : undefined;
    const env = await executionEnvironment();
    const stdout = await runUsageCommand(bin, env);
    const summary = agyUsageSummary(stdout);
    if (summary) {
      agyUsageCache = { home, at: Date.now(), ok: true, summary };
      return summary;
    }
    const prev = agyUsageCache?.home === home && agyUsageCache.ok && Date.now() - agyUsageCache.at < 5 * 60_000 ? agyUsageCache.summary : undefined;
    agyUsageCache = { home, at: Date.now(), ok: false, summary: prev };
    return prev;
  })().finally(() => {
    if (agyUsageInFlight.get(home) === task) agyUsageInFlight.delete(home);
  });
  agyUsageInFlight.set(home, task);
  return task;
}

async function agyCliAccessToken(home: string): Promise<{ token: string; email?: string; models?: AgyModel[] } | undefined> {
  let saved = await readAgyCliToken(home);
  if (!saved) return undefined;
  const expired = !agyTokenUsable(saved.token);
  const models = await agyCliModelList(home);
  if (expired) saved = await readAgyCliToken(home);
  return saved && agyTokenUsable(saved.token) ? { token: saved.token.access_token, email: saved.email, models } : undefined;
}

async function cloudcode(method: string, token: string, body: unknown): Promise<unknown> {
  for (const base of CLOUDCODE_HOSTS) {
    try {
      const res = await fetch(`${base}:${method}`, {
        method: "POST",
        // The API turns away requests that don't name a client
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "antigravity" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) return (await res.json()) as unknown;
    } catch (err) {
      logDaemonDiagIfUnexpected("quotas.antigravityLsRpc", err, undefined, {
        extraExpectedCodes: ["ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "ABORT_ERR", "TimeoutError", "AbortError"],
      });
    }
  }
  return undefined;
}

/** The tighter of a group's limits (the weekly one and the 5-hour one). */
function tightest(buckets: QuotaBucket[]): QuotaBucket | undefined {
  return buckets.reduce<QuotaBucket | undefined>((a, b) => (!a || b.fraction < a.fraction ? b : a), undefined);
}

/**
 * The groups of a quota summary (retrieveUserQuotaSummary's shape: the CLI's /usage, the app's language
 * server), each with the models in it and its limits. A limit whose reset time has passed is full again.
 */
export function quotaGroups(summary: AgyQuotaSummaryRaw | undefined, now = Date.now()): Array<{ name: string; members: string[]; buckets: QuotaBucket[] }> {
  const groups: Array<{ name: string; members: string[]; buckets: QuotaBucket[] }> = [];
  for (const g of summary?.groups || []) {
    const buckets: QuotaBucket[] = (g?.buckets || [])
      .filter((b) => typeof b?.remainingFraction === "number" || Boolean(b?.resetTime))
      .map((b) => {
        const reset = b.resetTime ? Date.parse(b.resetTime) : NaN;
        const over = Number.isFinite(reset) && reset <= now;
        return {
          // A spent limit's 0 is left out of proto3 JSON: only its reset time is there
          fraction: over ? 1 : typeof b.remainingFraction === "number" ? b.remainingFraction : 0,
          reset: over ? undefined : b.resetTime,
          label: b.window === "weekly" ? "周额度" : b.window === "5h" ? "5 小时额度" : b.displayName,
        };
      });
    // "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS"; a group without that line is one model's
    const listed = /Models within this group:/i.exec(String(g?.description || ""));
    const members = (listed ? String(g.description).slice(listed.index + listed[0].length).split(",") : [String(g?.displayName || "")])
      .map((m: string) => m.trim().toLowerCase())
      .filter(Boolean);
    const display = String(g?.displayName || "");
    const name = /claude/i.test(display) && /gpt/i.test(display) ? "Claude 和 GPT 模型" : /^gemini models$/i.test(display) ? "Gemini 模型" : display || members.join(", ");
    if (buckets.length && members.length) groups.push({ name, members, buckets });
  }
  return groups;
}

/** Groups as the quota popover shows them (details.quota_groups). */
export function shownGroups(groups: ReturnType<typeof quotaGroups>) {
  return groups.map((g) => ({
    name: g.name,
    buckets: g.buckets.map((b) => ({ label: b.label || "", remaining_percent: Math.round(b.fraction * 1000) / 10, reset_time: b.reset })),
  }));
}

/**
 * The quota each of the CLI's models draws on.
 */
export function agyCliQuotaModels(input: {
  list?: AgyModel[];
  available?: AgyAvailableModelsRaw;
  quota?: AgyRetrieveQuotaRaw;
  summary?: AgyQuotaSummaryRaw;
  /** For tests: when the limits' reset times are compared to. */
  now?: number;
}): { models: QuotaModelItem[]; defaultId: string; groups: Array<{ name: string; buckets: Array<{ label: string; remaining_percent: number; reset_time?: string }> }> } {
  const all: Record<string, AgyAvailableModelMeta> = input.available?.models || {};
  const perModel = new Map<string, QuotaBucket>();
  for (const b of input.quota?.buckets || []) {
    if (b?.modelId && typeof b.remainingFraction === "number") perModel.set(b.modelId, { fraction: b.remainingFraction, reset: b.resetTime });
  }
  const groups = quotaGroups(input.summary, input.now);
  const tiered = input.available?.tieredModelIds || {};
  const tierBucket = (key: string) => {
    const id = Array.isArray(tiered[key]) ? tiered[key][0] : undefined;
    return id ? perModel.get(id) : undefined;
  };

  let list = input.list?.length ? input.list.map((m) => ({ id: m.id, name: m.label })) : undefined;
  if (!list) {
    // No CLI list: the named models of fetchAvailableModels, the agent's own first
    const sorted: string[] = [];
    for (const sort of input.available?.agentModelSorts || []) for (const g of sort?.groups || []) for (const id of g?.modelIds || []) sorted.push(id);
    const seen = new Set<string>();
    list = [];
    for (const id of [...new Set([...sorted, ...Object.keys(all)])]) {
      const m = all[id];
      if (!m?.displayName || m.isInternal || seen.has(m.displayName)) continue;
      seen.add(m.displayName);
      list.push({ id, name: m.displayName });
    }
  }

  const models: QuotaModelItem[] = list.map(({ id, name }) => {
    const lower = name.toLowerCase();
    const group = groups.find((g) => g.members.some((m) => lower.startsWith(m)));
    let bucket: QuotaBucket | undefined;
    if (group) bucket = tightest(group.buckets);
    else bucket = perModel.get(id) ?? (all[id]?.quotaInfo ? { fraction: all[id].quotaInfo.remainingFraction ?? 0, reset: all[id].quotaInfo.resetTime } : undefined);
    if (!bucket && /gemini/i.test(id) && /flash/i.test(id)) bucket = /lite/i.test(id) ? tierBucket("flashLite") : tierBucket("flash");
    if (!bucket) return { label: name, model_id: id, remaining_fraction: null, remaining_percent: null, status_text: "额度未公开（用完时任务自动换模型）" };
    const fraction = Math.max(0, Math.min(1, bucket.fraction));
    const pct = Math.round(fraction * 1000) / 10;
    const which = group && bucket.label ? `（${bucket.label}）` : "";
    return {
      label: name,
      model_id: id,
      remaining_fraction: fraction,
      remaining_percent: pct,
      status_text: pct === 100 ? "满额 (未消耗)" : `${pct}% 剩余${which}`,
      reset_time: bucket.reset,
    };
  });
  return {
    models,
    defaultId: input.list?.[0]?.id || (typeof input.available?.defaultAgentModelId === "string" ? input.available.defaultAgentModelId : ""),
    groups: shownGroups(groups),
  };
}

function agyCliCachePath(home: string): string {
  return join(home, ".memento", "antigravity-cli-quota.json");
}

async function readAgyCliDiskCache(home: string): Promise<AgyCliDiskCache | undefined> {
  try {
    const raw = JSON.parse(await readFile(agyCliCachePath(home), "utf8")) as Partial<AgyCliDiskCache>;
    if (!raw || typeof raw.updated_at !== "number" || !raw.usage) return undefined;
    if (Date.now() - raw.updated_at > 6 * 3600_000) return undefined;
    return {
      updated_at: raw.updated_at,
      usage: raw.usage,
      models: Array.isArray(raw.models) ? raw.models : undefined,
    };
  } catch {
    return undefined;
  }
}

async function writeAgyCliDiskCache(home: string, usage: AgyQuotaSummaryRaw | undefined, models?: AgyModel[]): Promise<void> {
  if (!usage) return;
  try {
    const dir = join(home, ".memento");
    await mkdir(dir, { recursive: true });
    await writeFile(
      agyCliCachePath(home),
      JSON.stringify({ updated_at: Date.now(), usage, ...(models?.length ? { models } : {}) }, null, 2),
      "utf8",
    );
  } catch (err) {
    logDaemonDiagIfUnexpected("quotas.saveAntigravityCache", err);
  }
}

const agyBgRefreshInFlight = new Map<string, Promise<void>>();
const agyBgRefreshListeners = new Map<string, Set<() => void>>();
const AGY_USAGE_CACHE_TTL_MS = 60_000;
const AGY_CLOUDCODE_META_TTL_MS = 15 * 60_000;
const agyCloudcodeMetaCache = new Map<
  string,
  { at: number; token: string; assist?: AgyLoadCodeAssistRaw; available?: AgyAvailableModelsRaw }
>();

function summaryGroupKey(g: AgySummaryGroupRaw): string {
  const display = String(g?.displayName || "").trim();
  if (/claude/i.test(display) && /gpt/i.test(display)) return "claude_gpt";
  if (/^gemini models$/i.test(display)) return "gemini_models";
  return display.toLowerCase();
}

function summaryGroupMembers(g: AgySummaryGroupRaw): string[] {
  const desc = String(g?.description || "");
  const listed = /Models within this group:/i.exec(desc);
  if (!listed) return [];
  return desc
    .slice(listed.index + listed[0].length)
    .split(",")
    .map((m) => m.trim().toLowerCase())
    .filter(Boolean);
}

function hasValidSummaryBuckets(g: AgySummaryGroupRaw | undefined): boolean {
  return Boolean(g?.buckets?.some((b) => typeof b?.remainingFraction === "number" || Boolean(b?.resetTime)));
}

/**
 * Merges two quota summaries, preferring `preferred`'s groups whenever both provide the same group
 * (matched by canonical group key or overlapping member names) so stale cached data never overwrites
 * freshly fetched data while preserving extra groups only present in `fallback`.
 */
export function mergeQuotaSummaries(
  preferred: AgyQuotaSummaryRaw | undefined,
  fallback: AgyQuotaSummaryRaw | undefined,
): AgyQuotaSummaryRaw | undefined {
  const prefGroups = preferred?.groups?.filter(hasValidSummaryBuckets) ?? [];
  const fbGroups = fallback?.groups?.filter(hasValidSummaryBuckets) ?? [];
  if (!prefGroups.length) return fbGroups.length ? { groups: fbGroups } : undefined;
  if (!fbGroups.length) return { groups: prefGroups };

  const seenKeys = new Set<string>();
  const seenMembers = new Set<string>();
  for (const g of prefGroups) {
    const key = summaryGroupKey(g);
    if (key) seenKeys.add(key);
    for (const m of summaryGroupMembers(g)) seenMembers.add(m);
  }

  const merged: AgySummaryGroupRaw[] = [...prefGroups];
  for (const g of fbGroups) {
    const key = summaryGroupKey(g);
    if (key && seenKeys.has(key)) continue;
    const members = summaryGroupMembers(g);
    if (members.length > 0 && members.some((m) => seenMembers.has(m))) continue;
    merged.push(g);
  }
  return { groups: merged };
}

/** Clears cached Antigravity CLI usage/models state and pending refresh listeners (for tests). */
export function resetAntigravityCliQuotaState(): void {
  agyModelsCache = undefined;
  agyUsageCache = undefined;
  agyModelsInFlight.clear();
  agyUsageInFlight.clear();
  agyBgRefreshInFlight.clear();
  agyBgRefreshListeners.clear();
  agyCloudcodeMetaCache.clear();
}

function hasAntigravityHomeData(home: string): boolean {
  return existsSync(join(home, ".gemini", "antigravity-cli")) || existsSync(join(home, ".gemini", "antigravity"));
}

/**
 * Antigravity quotas through Google's official agy CLI.
 * Returns undefined when the CLI isn't installed or isn't signed in.
 */
export async function probeAntigravityCliQuota(
  home = homeDir(),
  options?: { force?: boolean; nonBlocking?: boolean; onRefreshed?: () => void; deps?: AgyCliQuotaDeps },
): Promise<ToolQuotaInfo | undefined> {
  const force = options?.force ?? false;
  const nonBlocking = options?.nonBlocking ?? false;
  const readAccessToken = options?.deps?.readAccessToken ?? agyCliAccessToken;
  const fetchCloudcode = options?.deps?.fetchCloudcode ?? cloudcode;
  const runUsageCommand = options?.deps?.runUsageCommand ?? defaultRunUsageCommand;
  const customReadUsage = options?.deps?.readUsage;
  const readModels = options?.deps?.readModels ?? agyCliModelList;

  const invokeReadUsage = async (
    h: string,
    f: boolean,
  ): Promise<{ summary: AgyQuotaSummaryRaw | undefined; refreshed: boolean }> => {
    if (customReadUsage) {
      const res = await customReadUsage(h, f);
      if (res) {
        agyUsageCache = { home: h, at: Date.now(), ok: true, summary: res };
        return { summary: res, refreshed: true };
      }
      return { summary: undefined, refreshed: false };
    }
    const prevEntry = agyUsageCache;
    const res = await agyCliUsage(h, f, runUsageCommand);
    const refreshed = Boolean(res && agyUsageCache !== prevEntry && agyUsageCache?.home === h && agyUsageCache.ok);
    return { summary: res, refreshed };
  };

  const login = await readAccessToken(home);
  let assist: AgyLoadCodeAssistRaw | undefined;
  let available: AgyAvailableModelsRaw | undefined;
  let quota: AgyRetrieveQuotaRaw | undefined;
  let summary: AgyQuotaSummaryRaw | undefined;
  let usage: AgyQuotaSummaryRaw | undefined;
  let usageRefreshed = false;
  let usageSourceAt: number | undefined;
  let usageCapturedAt = Date.now();
  let modelList: AgyModel[] | undefined = login?.models;

  const scheduleBgRefresh = (forceRefresh: boolean, refreshModels: boolean): void => {
    if (options?.onRefreshed) {
      let listeners = agyBgRefreshListeners.get(home);
      if (!listeners) {
        listeners = new Set();
        agyBgRefreshListeners.set(home, listeners);
      }
      listeners.add(options.onRefreshed);
    }
    if (agyBgRefreshInFlight.has(home)) return;
    const bgTask = (async () => {
      const [usageRes, freshModels] = await Promise.all([
        invokeReadUsage(home, forceRefresh),
        refreshModels ? readModels(home, forceRefresh) : Promise.resolve(modelList),
      ]);
      if (!usageRes.summary || !usageRes.refreshed) return;
      await writeAgyCliDiskCache(home, usageRes.summary, freshModels);
      invalidateQuotasReportCache();
      const listeners = agyBgRefreshListeners.get(home);
      agyBgRefreshListeners.delete(home);
      if (listeners) {
        for (const fn of listeners) fn();
      }
    })()
      .catch(() => {})
      .finally(() => {
        if (agyBgRefreshInFlight.get(home) === bgTask) {
          agyBgRefreshInFlight.delete(home);
          agyBgRefreshListeners.delete(home);
        }
      });
    agyBgRefreshInFlight.set(home, bgTask);
  };

  if (login) {
    const now = Date.now();
    const memUsage = agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache : undefined;
    const reuseMemUsage = !force && Boolean(memUsage && now - memUsage.at < AGY_USAGE_CACHE_TTL_MS);
    const deferUsageRefresh = nonBlocking && !reuseMemUsage;
    const cachedMeta = !force ? agyCloudcodeMetaCache.get(home) : undefined;
    const metaFresh = Boolean(cachedMeta && cachedMeta.token === login.token && now - cachedMeta.at < AGY_CLOUDCODE_META_TTL_MS);
    const hasAssistCache = metaFresh && cachedMeta!.assist !== undefined;
    const hasAvailableCache = metaFresh && cachedMeta!.available !== undefined;
    const [rawAssist, rawAvailable, rawQuota, rawSummary, usageRes] = await Promise.all([
      hasAssistCache
        ? Promise.resolve(cachedMeta!.assist)
        : fetchCloudcode("loadCodeAssist", login.token, { metadata: { ideType: "ANTIGRAVITY" } }),
      hasAvailableCache
        ? Promise.resolve(cachedMeta!.available)
        : fetchCloudcode("fetchAvailableModels", login.token, {}),
      fetchCloudcode("retrieveUserQuota", login.token, {}),
      fetchCloudcode("retrieveUserQuotaSummary", login.token, {}),
      reuseMemUsage
        ? Promise.resolve({ summary: memUsage!.summary, refreshed: false })
        : deferUsageRefresh
          ? Promise.resolve({ summary: memUsage?.summary, refreshed: false })
          : invokeReadUsage(home, force),
    ]);
    assist = rawAssist as AgyLoadCodeAssistRaw | undefined;
    available = rawAvailable as AgyAvailableModelsRaw | undefined;
    if (assist !== undefined || available !== undefined) {
      agyCloudcodeMetaCache.set(home, {
        at: metaFresh && hasAssistCache && hasAvailableCache ? cachedMeta!.at : Date.now(),
        token: login.token,
        ...(assist !== undefined ? { assist } : {}),
        ...(available !== undefined ? { available } : {}),
      });
    }
    quota = rawQuota as AgyRetrieveQuotaRaw | undefined;
    summary = rawSummary as AgyQuotaSummaryRaw | undefined;
    usage = usageRes.summary;
    usageRefreshed = usageRes.refreshed;
    usageSourceAt = usageRefreshed
      ? agyUsageCache?.home === home && agyUsageCache.ok
        ? agyUsageCache.at
        : Date.now()
      : memUsage?.at;
    if (!modelList?.length) modelList = nonBlocking && agyModelsCache?.home === home ? agyModelsCache.models : await readModels(home, force);
    if (deferUsageRefresh) {
      scheduleBgRefresh(true, force || !modelList?.length);
    } else if (agyBgRefreshInFlight.has(home) && options?.onRefreshed) {
      scheduleBgRefresh(true, false);
    }
    if (usage && usageRefreshed) await writeAgyCliDiskCache(home, usage, modelList);
    if (!available && !quota && !summary && !usage) {
      return { tool: "antigravity", name: "Google Antigravity", available: false, error: "无法读取 Antigravity 额度（agy 命令行）" };
    }
  } else {
    // Only invoke host `agy` CLI when this home actually holds Antigravity data (keeps isolated temp-home tests clean).
    const hasCustomUsageDeps = Boolean(options?.deps?.readUsage || options?.deps?.readModels || options?.deps?.readAccessToken || options?.deps?.fetchCloudcode);
    if (!hasCustomUsageDeps && !hasAntigravityHomeData(home)) return undefined;

    if (nonBlocking) {
      const memUsage = agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache : undefined;
      const memModels = agyModelsCache?.home === home ? agyModelsCache.models : undefined;
      const disk = memUsage ? undefined : await readAgyCliDiskCache(home);
      usage = memUsage?.summary ?? disk?.usage;
      usageCapturedAt = memUsage?.at ?? disk?.updated_at ?? 0;
      modelList = memModels ?? disk?.models;
      const ageMs = memUsage ? Date.now() - memUsage.at : disk ? Date.now() - disk.updated_at : Infinity;
      const needsRefresh = force || !usage || ageMs >= AGY_USAGE_CACHE_TTL_MS;
      if (needsRefresh || agyBgRefreshInFlight.has(home)) {
        scheduleBgRefresh(force || ageMs >= AGY_USAGE_CACHE_TTL_MS, true);
      }
      if (!usage) return undefined;
    } else {
      const [usageRes, freshModels] = await Promise.all([invokeReadUsage(home, force), readModels(home, force)]);
      usage = usageRes.summary;
      usageRefreshed = usageRes.refreshed;
      modelList = freshModels;
      if (usage) {
        usageCapturedAt = agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache.at : Date.now();
        if (usageRefreshed) await writeAgyCliDiskCache(home, usage, modelList);
      } else {
        const disk = await readAgyCliDiskCache(home);
        if (disk?.usage) {
          usage = disk.usage;
          usageCapturedAt = disk.updated_at;
          modelList = modelList?.length ? modelList : disk.models;
        }
      }
      if (!usage) return undefined;
    }
  }

  const effectiveSummary = usageRefreshed
    ? mergeQuotaSummaries(usage, summary)
    : mergeQuotaSummaries(summary, usage);
  if (login) {
    const freshSummaryCount = summary?.groups?.filter(hasValidSummaryBuckets).length ?? 0;
    const effectiveCount = effectiveSummary?.groups?.length ?? 0;
    const usedCachedUsage = !usageRefreshed && Boolean(usage) && effectiveCount > freshSummaryCount;
    usageCapturedAt = usageRefreshed
      ? usageSourceAt ?? Date.now()
      : usedCachedUsage && usageSourceAt !== undefined
        ? usageSourceAt
        : Date.now();
  }
  const { models, defaultId, groups } = agyCliQuotaModels({ list: modelList, available, quota, summary: effectiveSummary });
  const held = limitedModels("antigravity");
  for (const m of models) {
    // A model whose quota no API reports, known to be spent because a task ran into its limit
    const limit = m.remaining_percent == null ? held.find((l) => l.family === modelFamily("antigravity", m.model_id)) : undefined;
    if (limit) {
      Object.assign(m, { remaining_fraction: 0, remaining_percent: 0, status_text: "额度用完", reset_time: limit.until ? new Date(limit.until).toISOString() : undefined });
      continue;
    }
    if (m.remaining_percent === 0 && m.model_id) {
      const until = m.reset_time ? Date.parse(m.reset_time) : NaN;
      noteModelLimit("antigravity", m.model_id, "额度用完", Number.isFinite(until) ? until : undefined);
    }
  }
  const def = models.find((m) => m.model_id === defaultId);
  let primary = def && typeof def.remaining_percent === "number" ? def : models.find((m) => typeof m.remaining_percent === "number") || models[0];
  if (primary?.remaining_percent === 0) primary = models.find((m) => (m.remaining_percent ?? 0) > 0) || primary;
  const fallbackBucket = primary?.remaining_percent == null ? groups[0]?.buckets.reduce((a, b) => (b.remaining_percent < a.remaining_percent ? b : a), groups[0]!.buckets[0]!) : undefined;
  const tier = assist?.paidTier || assist?.currentTier || {};
  const tierId = typeof tier.id === "string" && tier.id ? (/pro/i.test(tier.id) ? "PRO" : /ultra/i.test(tier.id) ? "ULTRA" : tier.id.toUpperCase()) : undefined;
  return {
    tool: "antigravity",
    name: "Google Antigravity",
    available: true,
    logged_in: true,
    account_name: login?.email || "Google 账号已登录",
    account_email: login?.email || "",
    plan_name: tier.name || "Antigravity",
    ...(tierId ? { tier: tierId } : {}),
    quota_type: "percentage",
    quota_desc: groups.length
      ? `${tier.name || "Antigravity"}：${groups.map((g) => `${g.name}${g.buckets.length > 1 ? "共用周额度和 5 小时额度" : `单独计算${g.buckets[0]?.label || "额度"}`}`).join("；")}`
      : `${tier.name || "Antigravity"} 按模型计费`,
    probe_source: login ? "agy 命令行登录" : "官方 agy CLI",
    remaining_percent: primary?.remaining_percent ?? fallbackBucket?.remaining_percent ?? null,
    reset_time: primary?.reset_time ?? fallbackBucket?.reset_time ?? null,
    models,
    details: { default_model_id: defaultId, default_model_label: def?.label || "", via_cli: true, quota_groups: groups, captured_at: usageCapturedAt },
  };
}
