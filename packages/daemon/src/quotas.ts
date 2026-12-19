import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import https from "node:https";

import { type AgyModel, listAgyModels } from "./agy-models.js";
import { type AntigravityLanguageServer, findAntigravityLanguageServer, officialAgyCli } from "./antigravity.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { clearModelLimit, defaultModel, limitedModels, modelFamily, noteModelLimit, type LimitAgent, type LimitedModel } from "./model-limits.js";
import { executionEnvironment, findExecutable, killProcessTree, prepareCommand, withAgySilentEnv } from "./exec-env.js";
import { discoverWorkbuddyGateway, isWorkbuddyInstalled, workbuddyAuthDir, workbuddyGatewayLoginSaved } from "./workbuddy.js";
import { workbuddyProductModels } from "./workbuddy-models.js";

export interface QuotaModelItem {
  label: string;
  model_id: string;
  remaining_fraction?: number | null;
  remaining_percent?: number | null;
  status_text?: string;
  reset_time?: string;
}

export interface ToolQuotaInfo {
  tool: "antigravity" | "claude_code" | "codex" | "workbuddy";
  name: string;
  available: boolean;
  logged_in?: boolean;
  account_email?: string;
  account_name?: string;
  plan_name?: string;
  tier?: string;
  quota_type?: "percentage" | "dynamic_rate_limit" | "token_payg" | "unlimited" | "gateway";
  quota_desc?: string;
  probe_source?: string;
  remaining_percent?: number | null;
  reset_time?: string | null;
  models?: QuotaModelItem[];
  /** Models out of quota while the others still answer (model-limits.ts): the model picker marks them. */
  limited_models?: LimitedModel[];
  /** The model the agent uses when none is asked for, as its last run named it. */
  default_model?: string;
  error?: string;
  details?: Record<string, unknown>;
}

export interface DeviceQuotasReport {
  device_id?: string;
  device_name?: string;
  timestamp: string;
  tools: {
    antigravity?: ToolQuotaInfo;
    claude_code?: ToolQuotaInfo;
    codex?: ToolQuotaInfo;
    workbuddy?: ToolQuotaInfo;
  };
}

async function run(
  cmd: string,
  args: string[],
  timeout = 6000,
  env?: NodeJS.ProcessEnv,
  maxBytes = 4 * 1024 * 1024,
): Promise<{ code: number; stdout: string }> {
  const execEnv = env ?? (await executionEnvironment());
  const resolved = await prepareCommand(cmd, args);
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolved.executable, resolved.args, {
        env: execEnv,
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      resolve({ code: 1, stdout: "" });
      return;
    }
    let settled = false;
    let timedOut = false;
    let outLen = 0;
    const chunks: Buffer[] = [];
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks, outLen).toString("utf8") });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child, { graceMs: 300 }).finally(() => done(1));
    }, timeout);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outLen >= maxBytes) return;
      const take = chunk.byteLength > maxBytes - outLen ? chunk.subarray(0, maxBytes - outLen) : chunk;
      chunks.push(take);
      outLen += take.byteLength;
    });
    child.on("error", () => {
      if (!timedOut) done(1);
    });
    child.on("exit", (code) => {
      if (!timedOut) done(code === 0 ? 0 : 1);
    });
  });
}

type JsonRecord = Record<string, unknown>;

interface AgySummaryBucketRaw {
  window?: string;
  displayName?: string;
  remainingFraction?: number;
  resetTime?: string;
}

interface AgySummaryGroupRaw {
  displayName?: string;
  description?: string;
  buckets?: AgySummaryBucketRaw[];
}

export interface AgyQuotaSummaryRaw {
  groups?: AgySummaryGroupRaw[];
}

interface AgyRawModelConfig {
  disabled?: boolean;
  label?: string;
  modelId?: string;
  modelOrAlias?: { model?: string };
  quotaInfo?: { remainingFraction?: number; resetTime?: string };
}

interface AgyUserStatusRaw {
  name?: string;
  email?: string;
  userTier?: { name?: string };
  planStatus?: {
    planInfo?: { planName?: string; teamsTier?: string; monthlyPromptCredits?: number; monthlyFlowCredits?: number };
    availablePromptCredits?: number;
    availableFlowCredits?: number;
  };
  cascadeModelConfigData?: {
    clientModelConfigs?: AgyRawModelConfig[];
    defaultOverrideModelConfig?: { modelOrAlias?: { model?: string } };
  };
}

interface AgyAvailableModelMeta {
  displayName?: string;
  isInternal?: boolean;
  quotaInfo?: { remainingFraction?: number; resetTime?: string };
}

interface AgyAvailableModelsRaw {
  models?: Record<string, AgyAvailableModelMeta>;
  tieredModelIds?: Record<string, string[]>;
  agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }>;
  defaultAgentModelId?: string;
}

interface AgyRetrieveQuotaRaw {
  buckets?: Array<{ modelId?: string; remainingFraction?: number; resetTime?: string }>;
}

interface AgyLoadCodeAssistRaw {
  paidTier?: { id?: string; name?: string };
  currentTier?: { id?: string; name?: string };
}

interface ClaudeUsageWindowRaw {
  utilization?: number;
  resets_at?: string | null;
}

interface ClaudeUsageLimitRaw {
  group?: string;
  kind?: string;
  severity?: string;
  resets_at?: string | null;
}

interface ClaudeUsage extends JsonRecord {
  five_hour?: ClaudeUsageWindowRaw;
  seven_day?: ClaudeUsageWindowRaw;
  limits?: ClaudeUsageLimitRaw[];
  error?: string;
  statusCode?: number;
}

interface ClaudeJsonFile {
  oauthAccount?: {
    accountUuid?: string;
    accountEmailAddress?: string;
    emailAddress?: string;
    displayName?: string;
    fullName?: string;
    organizationName?: string;
    organizationRateLimitTier?: string;
    organizationType?: string;
    billingType?: string;
  };
  cachedUsageUtilization?: { utilization?: ClaudeUsage };
  additionalModelOptionsCache?: Array<{ label?: string; value?: string; description?: unknown }>;
  userID?: string;
}

interface ClaudeSettingsFile {
  env?: Record<string, string | undefined>;
  model?: string;
}

interface CodexJwtClaims {
  email?: string;
  name?: string;
  "https://api.openai.com/auth"?: { chatgpt_plan_type?: string };
}

/** GetUserStatus from the language server's Connect RPC API; undefined when it doesn't answer. */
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

/**
 * Google's Code Assist API as the agy CLI calls it: the daily endpoint first (where the CLI reads its
 * quotas; the other one reports a different Gemini pool), then the production one.
 */
const CLOUDCODE_HOSTS = ["https://daily-cloudcode-pa.googleapis.com/v1internal", "https://cloudcode-pa.googleapis.com/v1internal"];

interface AgyCliToken {
  access_token?: string;
  expiry?: string;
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
let agyModelsInFlight: Promise<AgyModel[] | undefined> | undefined;

/**
 * The models the CLI offers, its default first (Gemini 4 and the like are built into it; Google's model API
 * doesn't list them), shared with the task runner's list. `agy models` also signs in with the CLI's stored
 * login, saving a fresh token when the old one expired, so memento never redeems the refresh token itself.
 * Run at most every 10 minutes (or 5 seconds on explicit force refresh).
 */
async function agyCliModelList(home: string, force = false): Promise<AgyModel[] | undefined> {
  const now = Date.now();
  const minTtl = force ? 5_000 : 60 * 60_000;
  if (agyModelsCache && agyModelsCache.home === home && now - agyModelsCache.at < minTtl) {
    return agyModelsCache.models;
  }
  if (agyModelsInFlight) return agyModelsInFlight;
  agyModelsInFlight = (async () => {
    try {
      const bin = await officialAgyCli(home);
      if (!bin) return agyModelsCache?.home === home ? agyModelsCache.models : undefined;
      const models = await listAgyModels(bin, await executionEnvironment());
      if (models.length) {
        agyModelsCache = { home, at: Date.now(), models };
        return models;
      }
      return agyModelsCache?.home === home ? agyModelsCache.models : undefined;
    } finally {
      agyModelsInFlight = undefined;
    }
  })();
  return agyModelsInFlight;
}

let agyUsageCache: { home: string; at: number; ok: boolean; summary: AgyQuotaSummaryRaw | undefined } | undefined;
let agyUsageInFlight: Promise<AgyQuotaSummaryRaw | undefined> | undefined;

/**
 * The quota groups `agy -p /usage --output-format json` reports, in retrieveUserQuotaSummary's shape
 * ({groups: [{displayName, description, buckets: [{window, remainingFraction, resetTime, displayName}]}]});
 * undefined when the output has none. The CLI reads them from an API of its own that has the groups
 * retrieveUserQuotaSummary leaves out: the Gemini models' weekly and 5-hour limits and Gemini 4 Argon's
 * weekly one (2026-11-19 on vps3: retrieveUserQuotaSummary only had Claude and GPT).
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

/** The CLI's own quota report (agyUsageSummary), at most once a minute (5s on force); it answers from the API, no conversation, no model. */
async function agyCliUsage(home: string, force = false): Promise<AgyQuotaSummaryRaw | undefined> {
  const now = Date.now();
  const minTtl = force ? 5_000 : agyUsageCache?.ok ? 60_000 : 15_000;
  if (agyUsageCache && agyUsageCache.home === home && now - agyUsageCache.at < minTtl) {
    return agyUsageCache.summary;
  }
  if (agyUsageInFlight) return agyUsageInFlight;
  agyUsageInFlight = (async () => {
    try {
      const bin = await officialAgyCli(home);
      if (!bin) return agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache.summary : undefined;
      const env = await executionEnvironment();
      const { stdout } = await run(bin, ["-p", "/usage", "--output-format", "json"], 30_000, withAgySilentEnv(env), 1 << 20);
      const summary = agyUsageSummary(stdout);
      if (summary) {
        agyUsageCache = { home, at: Date.now(), ok: true, summary };
        return summary;
      }
      const prev = agyUsageCache?.home === home && agyUsageCache.ok && Date.now() - agyUsageCache.at < 5 * 60_000 ? agyUsageCache.summary : undefined;
      agyUsageCache = { home, at: Date.now(), ok: false, summary: prev };
      return prev;
    } finally {
      agyUsageInFlight = undefined;
    }
  })();
  return agyUsageInFlight;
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
      logDaemonDiagIfUnexpected("quotas.antigravityLsRpc", err, undefined, { extraExpectedCodes: ["ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "ABORT_ERR"] });
    }
  }
  return undefined;
}

interface QuotaBucket {
  fraction: number;
  reset?: string;
  /** Which limit it is, for a model whose group shares several. */
  label?: string;
}

/** The tighter of a group's limits (the weekly one and the 5-hour one). */
function tightest(buckets: QuotaBucket[]): QuotaBucket | undefined {
  return buckets.reduce<QuotaBucket | undefined>((a, b) => (!a || b.fraction < a.fraction ? b : a), undefined);
}

/**
 * The groups of a quota summary (retrieveUserQuotaSummary's shape: the CLI's /usage, the app's language
 * server), each with the models in it and its limits. A limit whose reset time has passed is full again
 * (a summary the app's server kept from before the reset still says otherwise).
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
    // ("Gemini 4 Argon", its description only saying Pro plans have it apart)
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
function shownGroups(groups: ReturnType<typeof quotaGroups>) {
  return groups.map((g) => ({
    name: g.name,
    buckets: g.buckets.map((b) => ({ label: b.label || "", remaining_percent: Math.round(b.fraction * 1000) / 10, reset_time: b.reset })),
  }));
}

/**
 * The quota each of the CLI's models draws on.
 * - A model in a group of retrieveUserQuotaSummary (Claude and GPT share a weekly and a 5-hour limit)
 *   has the tighter of them left; its per-model bucket only shows the 5-hour one.
 * - Otherwise its own bucket in retrieveUserQuota, when it has one.
 * - Otherwise a Flash level the CLI names on its own (Gemini 3.8 Flash High/Medium/Low) draws on the
 *   tier's Flash pool fetchAvailableModels points to (tieredModelIds.flash / flashLite).
 * - Groups come from the CLI's /usage when it has them: Gemini 4 Neon, Hydrogen, Orchestrator (Neon) and
 *   3.8 Flash share the Gemini models' weekly and 5-hour limits, Gemini 4 Argon has a weekly limit of its own.
 * - A model none of these covers shows none rather than borrowing another pool's; the caller marks it spent
 *   once a task hits its limit.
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

export interface AgyCliQuotaDeps {
  readAccessToken?: (home: string) => Promise<{ token: string; email?: string; models?: AgyModel[] } | undefined>;
  fetchCloudcode?: typeof cloudcode;
  readUsage?: (home: string, force?: boolean) => Promise<AgyQuotaSummaryRaw | undefined>;
  readModels?: (home: string, force?: boolean) => Promise<AgyModel[] | undefined>;
}

interface AgyCliDiskCache {
  updated_at: number;
  usage: AgyQuotaSummaryRaw;
  models?: AgyModel[];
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

function hasAntigravityHomeData(home: string): boolean {
  return existsSync(join(home, ".gemini", "antigravity-cli")) || existsSync(join(home, ".gemini", "antigravity"));
}

/**
 * Antigravity quotas through Google's official agy CLI:
 * - On Linux servers with `~/.gemini/antigravity-cli/antigravity-oauth-token`, reads Code Assist APIs plus `agy -p /usage`.
 * - On macOS / Windows (where credentials live in the OS keychain, no token file on disk) and Antigravity 2.34+ desktops
 *   (where the app no longer exposes a CSRF token), queries `agy -p /usage --output-format json` and `agy models` directly.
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
  const readUsage = options?.deps?.readUsage ?? agyCliUsage;
  const readModels = options?.deps?.readModels ?? agyCliModelList;

  const login = await readAccessToken(home);
  let assist: AgyLoadCodeAssistRaw | undefined;
  let available: AgyAvailableModelsRaw | undefined;
  let quota: AgyRetrieveQuotaRaw | undefined;
  let summary: AgyQuotaSummaryRaw | undefined;
  let usage: AgyQuotaSummaryRaw | undefined;
  let usageCapturedAt = Date.now();
  let modelList: AgyModel[] | undefined = login?.models;

  if (login) {
    const reuseMemUsage = nonBlocking && agyUsageCache?.home === home && agyUsageCache.ok;
    const [rawAssist, rawAvailable, rawQuota, rawSummary, rawUsage] = await Promise.all([
      fetchCloudcode("loadCodeAssist", login.token, { metadata: { ideType: "ANTIGRAVITY" } }),
      fetchCloudcode("fetchAvailableModels", login.token, {}),
      fetchCloudcode("retrieveUserQuota", login.token, {}),
      fetchCloudcode("retrieveUserQuotaSummary", login.token, {}),
      reuseMemUsage ? Promise.resolve(agyUsageCache!.summary) : readUsage(home, force),
    ]);
    assist = rawAssist as AgyLoadCodeAssistRaw | undefined;
    available = rawAvailable as AgyAvailableModelsRaw | undefined;
    quota = rawQuota as AgyRetrieveQuotaRaw | undefined;
    summary = rawSummary as AgyQuotaSummaryRaw | undefined;
    usage = rawUsage;
    usageCapturedAt = reuseMemUsage ? agyUsageCache!.at : agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache.at : Date.now();
    if (!modelList?.length) modelList = nonBlocking && agyModelsCache?.home === home ? agyModelsCache.models : await readModels(home, force);
    if (usage) void writeAgyCliDiskCache(home, usage, modelList);
    if (!available && !quota && !usage) {
      return { tool: "antigravity", name: "Google Antigravity", available: false, error: "无法读取 Antigravity 额度（agy 命令行）" };
    }
  } else {
    // Only invoke host `agy` CLI when this home actually holds Antigravity data (keeps isolated temp-home tests clean).
    if (!options?.deps && !hasAntigravityHomeData(home)) return undefined;

    if (nonBlocking) {
      const memUsage = agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache : undefined;
      const memModels = agyModelsCache?.home === home ? agyModelsCache.models : undefined;
      const disk = memUsage ? undefined : await readAgyCliDiskCache(home);
      usage = memUsage?.summary ?? disk?.usage;
      usageCapturedAt = memUsage?.at ?? disk?.updated_at ?? 0;
      modelList = memModels ?? disk?.models;
      const ageMs = memUsage ? Date.now() - memUsage.at : disk ? Date.now() - disk.updated_at : Infinity;
      if ((!usage || ageMs >= 60_000) && !agyBgRefreshInFlight.has(home)) {
        const bgTask = Promise.all([readUsage(home, false), readModels(home, false)])
          .then(async ([freshUsage, freshModels]) => {
            if (!freshUsage) return;
            await writeAgyCliDiskCache(home, freshUsage, freshModels);
            cachedQuotasReport = null;
            options?.onRefreshed?.();
          })
          .catch(() => {})
          .finally(() => {
            if (agyBgRefreshInFlight.get(home) === bgTask) agyBgRefreshInFlight.delete(home);
          });
        agyBgRefreshInFlight.set(home, bgTask);
      }
      if (!usage) return undefined;
    } else {
      [usage, modelList] = await Promise.all([readUsage(home, force), readModels(home, force)]);
      if (usage) {
        usageCapturedAt = agyUsageCache?.home === home && agyUsageCache.ok ? agyUsageCache.at : Date.now();
        void writeAgyCliDiskCache(home, usage, modelList);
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

  const { models, defaultId, groups } = agyCliQuotaModels({ list: modelList, available, quota, summary: usage ?? summary });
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

/**
 * The keychain item Claude Code keeps its login in. A custom CLAUDE_CONFIG_DIR gets an item of its
 * own, suffixed with the first 8 hex chars of the dir's sha256 (as Claude Code itself names it).
 */
export function claudeCredentialService(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const dir = override !== undefined ? override : env.CLAUDE_CONFIG_DIR;
  if (!dir) return "Claude Code-credentials";
  return `Claude Code-credentials-${createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8)}`;
}

/** The keychain account Claude Code files its login under. */
export function claudeCredentialAccount(env: NodeJS.ProcessEnv = process.env): string {
  let name: string;
  try {
    name = env.USER || userInfo().username;
  } catch {
    return "claude-code-user";
  }
  return /^[a-zA-Z0-9._-]+$/.test(name) ? name : "claude-code-user";
}

/**
 * The access token in Claude Code's stored login, while it is still valid. Read only: an expired
 * token is left for Claude Code to refresh. Its refresh tokens are single use, so redeeming one
 * here would leave Claude Code holding a dead one and sign it out ("OAuth session expired and
 * could not be refreshed").
 */
export function usableClaudeAccessToken(creds: unknown, now = Date.now()): string | undefined {
  const oauth = (creds as { claudeAiOauth?: Record<string, unknown> } | null)?.claudeAiOauth;
  const token = oauth?.accessToken;
  if (typeof token !== "string" || !token) return undefined;
  const expiresAt = oauth?.expiresAt ?? oauth?.accessTokenExpiresAt;
  if (typeof expiresAt === "number" && expiresAt - 60_000 <= now) return undefined;
  return token;
}

async function readClaudeCredentials(env: NodeJS.ProcessEnv): Promise<unknown> {
  if (process.platform === "darwin") {
    const res = await run(
      "security",
      ["find-generic-password", "-a", claudeCredentialAccount(env), "-s", claudeCredentialService(env), "-w"],
      2000,
    );
    if (res.code === 0 && res.stdout.trim()) {
      try {
        return JSON.parse(res.stdout.trim());
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.readKeychainJson", err);
      }
    }
  }
  // Linux and Windows, or a Mac without a usable keychain: Claude Code's plaintext store.
  const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || join(homeDir(), ".claude");
  try {
    return JSON.parse(await readFile(join(dir, ".credentials.json"), "utf8"));
  } catch {
    return undefined;
  }
}

async function getClaudeLogin(): Promise<{ token?: string; subscription?: string }> {
  const creds = await readClaudeCredentials(await executionEnvironment());
  const sub = (creds as { claudeAiOauth?: { subscriptionType?: unknown } } | undefined)?.claudeAiOauth?.subscriptionType;
  return { token: usableClaudeAccessToken(creds), subscription: typeof sub === "string" && sub ? sub : undefined };
}

/**
 * The plan as people know it. Claude Code's own rate tier names (default_claude_ai,
 * default_claude_max_5x) say little; the login's subscription type says it plainly.
 */
export function claudePlanTier(subscription?: string, rateTier?: string): string {
  if (subscription) return subscription.toUpperCase();
  const t = (rateTier || "").toLowerCase();
  const max = /max_(\d+x)/.exec(t);
  if (max) return `MAX ${max[1]!.toUpperCase()}`;
  if (t.includes("max")) return "MAX";
  if (t.includes("team")) return "TEAM";
  if (t.includes("enterprise")) return "ENTERPRISE";
  return "PRO";
}

/** The last live usage read, kept so a failed read (an expired token, a slow network) still shows it. */
let lastClaudeUsage: { usage: ClaudeUsage; at: number; account?: string } | undefined;
const CLAUDE_USAGE_TTL = 60_000;

function claudeUsageFile(): string {
  return join(homeDir(), ".memento", "claude-usage.json");
}

async function rememberClaudeUsage(usage: ClaudeUsage, account?: string): Promise<void> {
  lastClaudeUsage = { usage, at: Date.now(), account };
  try {
    await mkdir(join(homeDir(), ".memento"), { recursive: true });
    await writeFile(claudeUsageFile(), JSON.stringify(lastClaudeUsage));
  } catch (err) {
    logDaemonDiagIfUnexpected("quotas.saveClaudeUsage", err);
  }
}

async function rememberedClaudeUsage(account?: string): Promise<{ usage: ClaudeUsage; at: number } | undefined> {
  if (!lastClaudeUsage) {
    try {
      lastClaudeUsage = JSON.parse(await readFile(claudeUsageFile(), "utf8")) as { usage: ClaudeUsage; at: number; account?: string };
    } catch {
      return undefined;
    }
  }
  const saved = lastClaudeUsage;
  if (!saved?.usage || (account && saved.account && saved.account !== account)) return undefined;
  return saved;
}

/** A remembered read brought up to now: a window whose reset time has passed starts over at 0. */
export function agedClaudeUsage(usage: ClaudeUsage, now = Date.now()): ClaudeUsage {
  const out: ClaudeUsage = { ...usage };
  for (const key of ["five_hour", "seven_day"] as const) {
    const w = usage[key];
    const reset = w?.resets_at ? Date.parse(w.resets_at) : NaN;
    if (w && Number.isFinite(reset) && reset <= now) out[key] = { utilization: 0, resets_at: null };
  }
  out.limits = (usage.limits || []).filter((l) => !(l?.resets_at && Date.parse(l.resets_at) <= now));
  return out;
}

function fetchAnthropicLiveUsage(token: string): Promise<ClaudeUsage | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: ClaudeUsage | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(val);
    };
    const req = https.request(
      "https://api.anthropic.com/api/oauth/usage",
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20",
          "anthropic-client": "claude-code/2.1.283",
        },
        timeout: 4000,
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("error", () => finish(undefined));
        res.on("close", () => finish(undefined));
        res.on("end", () => {
          if (res.statusCode === 401 || res.statusCode === 403) {
            finish({ error: "unauthorized", statusCode: res.statusCode });
            return;
          }
          try {
            finish(JSON.parse(buf));
          } catch {
            finish(undefined);
          }
        });
      },
    );
    const hardTimer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, 6000);
    hardTimer.unref?.();
    req.on("error", () => finish(undefined));
    req.on("close", () => finish(undefined));
    req.on("timeout", () => {
      req.destroy();
      finish(undefined);
    });
    req.end();
  });
}

/**
 * Claude Code's own model aliases: it resolves each one to the current version for the account's
 * provider and updates them over time (code.claude.com/docs/en/model-config), so no version is written here.
 */
const CLAUDE_MODEL_ALIASES: Array<{ label: string; model_id: string }> = [
  { label: "best（可用的最强模型）", model_id: "best" },
  { label: "opus（最新 Opus）", model_id: "opus" },
  { label: "sonnet（最新 Sonnet）", model_id: "sonnet" },
  { label: "haiku（Haiku）", model_id: "haiku" },
  { label: "opusplan（规划用 Opus，执行用 Sonnet）", model_id: "opusplan" },
];

/** Probe Claude Code for active subscription & account info with real usage utilization. */
export async function probeClaudeCodeQuota(home = homeDir()): Promise<ToolQuotaInfo> {
  try {
    const own = home === homeDir();
    const claudeDir = (own && process.env.CLAUDE_CONFIG_DIR) || join(home, ".claude");
    const cJsonCandidates = own && process.env.CLAUDE_CONFIG_DIR
      ? [join(claudeDir, ".claude.json"), join(home, ".claude.json")]
      : [join(home, ".claude.json")];
    const cJsonPath = cJsonCandidates.find((p) => existsSync(p)) ?? join(home, ".claude.json");
    let d: ClaudeJsonFile = {};
    if (existsSync(cJsonPath)) {
      try {
        d = JSON.parse(await readFile(cJsonPath, "utf8")) as ClaudeJsonFile;
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.readClaudeJson", err, { path: cJsonPath });
      }
    }

    const sJsonPath = join(claudeDir, "settings.json");
    let sJson: ClaudeSettingsFile = {};
    if (existsSync(sJsonPath)) {
      try {
        sJson = JSON.parse(await readFile(sJsonPath, "utf8")) as ClaudeSettingsFile;
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.readClaudeSettings", err, { path: sJsonPath });
      }
    }

    const oauth = d.oauthAccount || {};
    const login = own ? await getClaudeLogin() : {};
    const token = login.token;
    const account: string | undefined = oauth.accountUuid || undefined;

    // 1. 优先尝试直接调用 Anthropic 官方实时 /api/oauth/usage 端点获取 100% 鲜活数据（一分钟内复用上次结果）
    let liveUsage: ClaudeUsage | undefined;
    let rememberedAt: number | undefined;
    const recent = own ? await rememberedClaudeUsage(account) : undefined;
    if (recent && Date.now() - recent.at < CLAUDE_USAGE_TTL) {
      liveUsage = recent.usage;
    } else if (token) {
      liveUsage = await fetchAnthropicLiveUsage(token);
      if (liveUsage && (liveUsage.seven_day || liveUsage.five_hour)) await rememberClaudeUsage(liveUsage, account);
      if (liveUsage && (liveUsage.error === "unauthorized" || liveUsage.statusCode === 401)) {
        return {
          tool: "claude_code",
          name: "Claude Code",
          available: false,
          logged_in: false,
          account_email: oauth.accountEmailAddress,
          error: "Claude Code 登录已失效 (401 凭据过期)，请在终端运行 claude 重新登录",
        };
      }
    }

    let ut: ClaudeUsage = {};
    let isStaleCache = false;

    if (liveUsage && (liveUsage.seven_day || liveUsage.five_hour)) {
      ut = liveUsage;
    } else if (recent) {
      // 实时接口这次没读到（令牌过期待 Claude Code 自己刷新、网络超时、限流）：用上次读到的，已过重置时间的窗口归零
      liveUsage = undefined;
      ut = agedClaudeUsage(recent.usage);
      rememberedAt = recent.at;
    } else {
      // 2. 官方接口不可用时，降级读取 ~/.claude.json 中的缓存，但做严密的过期检查
      const cachedUsage = d.cachedUsageUtilization || {};
      ut = cachedUsage.utilization || {};
      const weeklyResetsAt = ut.seven_day?.resets_at;
      // 若缓存的重置时间已过当前时间，说明滑动窗口早已自动重置刷新，不可再使用过期的残余指标
      if (weeklyResetsAt && new Date(weeklyResetsAt).getTime() <= Date.now()) {
        isStaleCache = true;
      }
    }

    const limits: ClaudeUsageLimitRaw[] = ut.limits || [];
    const rawSevenDayUtil = typeof ut.seven_day?.utilization === "number" ? ut.seven_day.utilization : null;
    const rawFiveHourUtil = typeof ut.five_hour?.utilization === "number" ? ut.five_hour.utilization : null;
    const weeklyLimit = limits.find((l) => l.group === "weekly" || l.kind === "weekly_all");
    const sessionLimit = limits.find((l) => l.group === "session" || l.kind === "session");

    let sevenDayUtil = rawSevenDayUtil;
    let fiveHourUtil = rawFiveHourUtil;
    let severity = weeklyLimit?.severity || "normal";

    if (isStaleCache) {
      // 历史缓存已过期且已过重置时间：归零已重置，避免显示历史高占用
      sevenDayUtil = 0;
      fiveHourUtil = 0;
      severity = "normal";
    }

    // 实时可用额度计算：根据 7 天与 5 小时滑动窗口取最严格瓶颈（如 7天已用 55%，则剩余 45%）
    let remainingPercent: number | null = null;
    if (sevenDayUtil != null && fiveHourUtil != null) {
      const remSeven = Math.max(0, 100 - sevenDayUtil);
      const remFive = Math.max(0, 100 - fiveHourUtil);
      remainingPercent = Math.min(remSeven, remFive);
    } else if (sevenDayUtil != null) {
      remainingPercent = Math.max(0, 100 - sevenDayUtil);
    } else if (fiveHourUtil != null) {
      remainingPercent = Math.max(0, 100 - fiveHourUtil);
    }

    if (remainingPercent != null) {
      remainingPercent = Math.round(remainingPercent * 10) / 10;
    }

    // 确定重置时间：优先取当前瓶颈窗口的重置时间
    let resetTime: string | null = null;
    if (isStaleCache) {
      resetTime = null;
    } else {
      resetTime = weeklyLimit?.resets_at || ut.seven_day?.resets_at || sessionLimit?.resets_at || ut.five_hour?.resets_at || null;
    }

    const sEnv = sJson.env || {};
    const hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY || sEnv.ANTHROPIC_API_KEY || sEnv.ANTHROPIC_AUTH_TOKEN);
    const planTier = claudePlanTier(login.subscription, oauth.organizationRateLimitTier || oauth.organizationType);
    const planWord = planTier.charAt(0) + planTier.slice(1).toLowerCase();
    const planName = hasApiKey
      ? (sEnv.ANTHROPIC_BASE_URL ? "Claude (网关/API 模式)" : "Claude (API Key 模式)")
      : oauth.billingType === "apple_subscription"
        ? `Claude ${planWord} (Apple 订阅)`
        : oauth.billingType === "stripe_subscription"
          ? `Claude ${planWord} (Stripe 订阅)`
          : oauth.organizationType === "claude_pro" || login.subscription
            ? `Claude ${planWord}`
            : oauth.organizationType
              ? `Claude ${oauth.organizationType}`
              : "Claude 订阅";
    const tier = hasApiKey ? "API_KEY" : planTier;
    const remainingFraction = remainingPercent != null ? remainingPercent / 100 : null;

    // 真实的 Claude Code 模型体系（全模型共享同一订阅配额）
    const modelStatusText = hasApiKey
      ? "Token 计费可用"
      : remainingPercent != null
        ? `${remainingPercent}% 共享剩余`
        : "随账号限额 (正常可用)";

    const models: QuotaModelItem[] = [];

    // 动态提取 Claude CLI 本地缓存的真实模型选项 (例如 ~/.claude.json 中的 additionalModelOptionsCache)
    if (Array.isArray(d.additionalModelOptionsCache)) {
      for (const opt of d.additionalModelOptionsCache) {
        if (opt?.label && opt?.value && !models.some((m) => m.model_id === opt.value)) {
          const descClean = opt.description ? ` (${String(opt.description).split("·")[0]!.trim()})` : "";
          models.push({
            label: `${opt.label}${descClean}`,
            model_id: opt.value,
            remaining_fraction: remainingFraction,
            remaining_percent: remainingPercent,
            status_text: modelStatusText,
            reset_time: resetTime || undefined,
          });
        }
      }
    }

    // Claude Code 自带的别名，由它自己解析成该账号可用的当前版本，这里不写任何版本号
    for (const alias of CLAUDE_MODEL_ALIASES) {
      if (!models.some((m) => m.model_id === alias.model_id)) {
        models.push({
          ...alias,
          remaining_fraction: remainingFraction,
          remaining_percent: remainingPercent,
          status_text: modelStatusText,
          reset_time: resetTime || undefined,
        });
      }
    }

    // 本地 settings.json 配置的当前首选模型置顶高亮
    if (sJson.model) {
      const existingIdx = models.findIndex((m) => m.model_id === sJson.model);
      if (existingIdx !== -1) {
        const item = models.splice(existingIdx, 1)[0]!;
        models.unshift({
          ...item,
          label: `${item.label} (当前默认配置)`,
        });
      } else {
        models.unshift({
          label: `${sJson.model} (本地默认配置)`,
          model_id: sJson.model,
          remaining_fraction: remainingFraction,
          remaining_percent: remainingPercent,
          status_text: modelStatusText,
          reset_time: resetTime || undefined,
        });
      }
    }

    if (oauth.accountUuid || d.userID || token || hasApiKey) {
      return {
        tool: "claude_code",
        name: "Claude Code",
        available: true,
        logged_in: true,
        account_email: oauth.emailAddress || (hasApiKey ? "API_KEY 授权" : ""),
        account_name: oauth.displayName || oauth.fullName || oauth.organizationName || "",
        plan_name: planName,
        tier,
        quota_type: hasApiKey ? "token_payg" : "dynamic_rate_limit",
        quota_desc: hasApiKey
          ? "API Key 授权 (按 Token 计费，不设会话窗口限制)"
          : (remainingPercent != null
              ? "Anthropic 5小时会话 / 7天滑动窗口"
              : "Anthropic 滑动窗口 (根据使用频次与官方队列动态重置)"),
        probe_source: liveUsage
          ? "Anthropic OAuth 实时用量 API"
          : rememberedAt
            ? `Anthropic 用量 API（${new Date(rememberedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })} 读取）`
          : (hasApiKey ? (sEnv.ANTHROPIC_BASE_URL ? `反向网关 (${sEnv.ANTHROPIC_BASE_URL})` : "环境变量 ANTHROPIC_API_KEY") : "~/.claude.json 本地授权凭据"),
        remaining_percent: remainingPercent,
        reset_time: resetTime,
        models,
        details: {
          seven_day_utilization: sevenDayUtil,
          seven_day_resets_at: ut.seven_day?.resets_at,
          five_hour_utilization: fiveHourUtil,
          five_hour_resets_at: ut.five_hour?.resets_at,
          severity,
          is_live_api: Boolean(liveUsage),
          shared_quota: true,
          has_api_key_override: hasApiKey,
          custom_gateway: sEnv.ANTHROPIC_BASE_URL || null,
        },
      };
    }

    const claudeBin = await findExecutable(["claude", "claude-code"]);
    if (claudeBin) {
      const res = await run(claudeBin, ["auth", "status"], 4000);
      if (res.code === 0 && res.stdout.includes("{")) {
        const parsed = JSON.parse(res.stdout);
        const subType = (parsed.subscriptionType || "pro").toUpperCase();
        return {
          tool: "claude_code",
          name: "Claude Code",
          available: true,
          logged_in: Boolean(parsed.loggedIn),
          account_email: parsed.email || "",
          account_name: parsed.orgName || parsed.email || "",
          plan_name: `Claude ${subType}`,
          tier: subType,
          quota_type: "dynamic_rate_limit",
          quota_desc: "Claude 会话限流动态调度",
          probe_source: "claude CLI 运行时",
          remaining_percent: null,
          models: CLAUDE_MODEL_ALIASES.map((a) => ({ ...a, remaining_fraction: null, remaining_percent: null, status_text: "可用" })),
        };
      }
    }

    return {
      tool: "claude_code",
      name: "Claude Code",
      available: false,
      error: "未检测到 Claude Code 登录凭据",
    };
  } catch (err: unknown) {
    return {
      tool: "claude_code",
      name: "Claude Code",
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Whether a JWT's exp has passed; false when it can't be read (not evidence of being signed out). */
function jwtExpired(jwt: string | undefined): boolean {
  if (!jwt || !jwt.includes(".")) return false;
  try {
    const b64 = jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" && claims.exp * 1000 < Date.now();
  } catch {
    return false;
  }
}

interface CodexWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface CodexLimit {
  limitId?: string;
  normalModelSlug?: string | null;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
  rateLimitReachedType?: string | null;
}

/** What `account/rateLimits/read` answers (codex app-server, checked on codex-cli 0.163). */
export interface CodexRateLimits {
  ordinaryUsageAllowed?: boolean;
  rateLimits?: CodexLimit | null;
  rateLimitsByLimitId?: Record<string, CodexLimit> | null;
}

/** Percent left and when it resets, by the window used the most; 0 once Codex says the limit is reached. */
function codexLeft(l: CodexLimit | null | undefined): { percent: number; reset: string | null } | undefined {
  const windows = [l?.primary, l?.secondary].filter((w): w is CodexWindow => typeof w?.usedPercent === "number");
  if (!l || !windows.length) return undefined;
  const top = windows.reduce((a, b) => ((b.usedPercent ?? 0) > (a.usedPercent ?? 0) ? b : a));
  const percent = l.rateLimitReachedType ? 0 : Math.max(0, Math.round((100 - (top.usedPercent ?? 0)) * 10) / 10);
  return { percent, reset: top.resetsAt ? new Date(top.resetsAt * 1000).toISOString() : null };
}

/** The account's quota left, and each model's that has a limit of its own (by its slug). */
export function codexQuotaFromLimits(r: CodexRateLimits): { percent: number | null; reset: string | null; models: Map<string, { percent: number; reset: string | null }> } {
  const account = codexLeft(r.rateLimits ?? r.rateLimitsByLimitId?.codex);
  const models = new Map<string, { percent: number; reset: string | null }>();
  for (const l of Object.values(r.rateLimitsByLimitId ?? {})) {
    const left = l?.normalModelSlug ? codexLeft(l) : undefined;
    if (left) models.set(l.normalModelSlug!, left);
  }
  return { percent: account?.percent ?? null, reset: account?.reset ?? null, models };
}

const CODEX_LIMITS_SUCCESS_TTL_MS = 30_000;
const CODEX_LIMITS_FAILURE_BACKOFF_MS = 3_000;
let codexLimitsCache: { at: number; ok: boolean; value: CodexRateLimits | undefined } | undefined;
let codexLimitsInFlight: Promise<CodexRateLimits | undefined> | undefined;

/** For tests: reads Codex again next time. */
export function resetCodexRateLimits(): void {
  codexLimitsCache = undefined;
  codexLimitsInFlight = undefined;
}

/**
 * Codex's rate limits right now, as its own app-server reads them from the account (JSON-RPC over stdio:
 * initialize, then account/rateLimits/read). Successful reads are cached for 30s; failed/timed-out reads
 * use a short 3s failure backoff; coalesces concurrent calls so only one app-server spawns at a time.
 */
export async function readCodexRateLimits(timeoutMs = 10_000, now?: number): Promise<CodexRateLimits | undefined> {
  const checkAt = now ?? Date.now();
  if (codexLimitsCache) {
    const ttl = codexLimitsCache.ok ? CODEX_LIMITS_SUCCESS_TTL_MS : CODEX_LIMITS_FAILURE_BACKOFF_MS;
    if (checkAt - codexLimitsCache.at < ttl) return codexLimitsCache.value;
  }
  if (codexLimitsInFlight) return codexLimitsInFlight;
  const runPromise = (async (): Promise<CodexRateLimits | undefined> => {
    // Tests don't start the real Codex
    const exe = process.env.MEMENTO_CODEX_BIN || (process.env.VITEST ? undefined : await findExecutable(["codex", "codex-cli"]).catch(() => undefined));
    if (!exe) return undefined;
    const execEnv = await executionEnvironment();
    const resolved = await prepareCommand(exe, ["app-server"]);
    const value = await new Promise<CodexRateLimits | undefined>((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(resolved.executable, resolved.args, {
          env: execEnv,
          stdio: ["pipe", "pipe", "ignore"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
      } catch {
        resolve(undefined);
        return;
      }
      let done = false;
      const finish = (v: CodexRateLimits | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          child.stdin?.end();
        } catch (err) {
          logDaemonDiagIfUnexpected("quotas.codexAppServer.endStdin", err);
        }
        const isDirectNativeCodex = process.platform === "win32" && /[\\/]codex\.exe$/i.test(resolved.executable);
        if (isDirectNativeCodex) {
          try {
            child.kill();
          } catch (err) {
            logDaemonDiagIfUnexpected("quotas.codexAppServer.kill", err);
          }
        } else {
          void killProcessTree(child, { graceMs: 300 });
        }
        resolve(v);
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      timer.unref?.();
      child.on("error", () => finish(undefined));
      child.on("exit", () => finish(undefined));
      // An app-server that quits before reading (signed out, broken install) makes the writes below fail
      // with EPIPE; unhandled, that error would take the whole daemon down
      child.stdin?.on("error", () => finish(undefined));
      child.stdout?.on("error", () => finish(undefined));
      let buf = "";
      child.stdout?.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { id?: number; result?: unknown };
            if (msg.id === 2) finish(msg.result && typeof msg.result === "object" ? (msg.result as CodexRateLimits) : undefined);
          } catch (err) {
            logDaemonDiagIfUnexpected("quotas.codexAppServer.parseLine", err, undefined, { ignoreSyntaxError: true });
          }
        }
      });
      const send = (m: unknown) => child.stdin?.write(`${JSON.stringify(m)}\n`);
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "memento", version: process.env.MEMENTO_DESKTOP_VERSION || "0.0.0" } } });
      send({ jsonrpc: "2.0", method: "initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" });
    });
    const stampedAt = now ?? Date.now();
    codexLimitsCache = { at: stampedAt, ok: value !== undefined, value };
    return value;
  })().finally(() => {
    if (codexLimitsInFlight === runPromise) codexLimitsInFlight = undefined;
  });
  codexLimitsInFlight = runPromise;
  return runPromise;
}

/** Probe OpenAI Codex for active subscription & account info. */
export async function probeCodexQuota(home = homeDir()): Promise<ToolQuotaInfo> {
  try {
    const own = home === homeDir();
    const codexDir = (own && process.env.CODEX_HOME) || join(home, ".codex");
    const authPath = join(codexDir, "auth.json");
    if (existsSync(authPath)) {
      const raw = await readFile(authPath, "utf8");
      const d = JSON.parse(raw);
      const token = d.tokens?.id_token || d.tokens?.access_token;
      // Lifetimes (checked on a real auth.json): id_token 1 h, access_token 240 h; the CLI refreshes both on
      // its next run, so an expired one only means signed out when there's no refresh_token to renew it with.
      const accessToken: string | undefined = d.tokens?.access_token;
      const canRefresh = Boolean(d.tokens?.refresh_token);
      let email = "";
      let name = "";
      let planType = "Free";

      if (token && token.includes(".")) {
        try {
          const parts = token.split(".");
          if (parts[1]) {
            let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
            b64 += "=".repeat((4 - (b64.length % 4)) % 4);
            const claims = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as CodexJwtClaims;
            email = claims.email || "";
            name = claims.name || "";
            const authInfo = claims["https://api.openai.com/auth"];
            if (authInfo && authInfo.chatgpt_plan_type) {
              planType = authInfo.chatgpt_plan_type;
            }
          }
        } catch (err) {
          logDaemonDiagIfUnexpected("quotas.codex.decodeJwt", err, undefined, { ignoreSyntaxError: true });
        }
      }

      const hasApiKey = Boolean(d.OPENAI_API_KEY || process.env.OPENAI_API_KEY);
      if (!canRefresh && jwtExpired(accessToken) && !hasApiKey) {
        return {
          tool: "codex",
          name: "OpenAI Codex",
          available: false,
          logged_in: false,
          account_email: email,
          account_name: name || email,
          error: "Codex 登录已失效 (Token 已过期)，请在终端运行 codex 重新登录",
        };
      }
      const isFree = planType.toLowerCase() === "free";
      const planDisplay = planType.charAt(0).toUpperCase() + planType.slice(1);

      // 从真实 models_cache.json 提取模型清单
      const modelsCachePath = join(codexDir, "models_cache.json");
      const models: QuotaModelItem[] = [];
      const modelStatus = hasApiKey
        ? "API Key 按量计费"
        : isFree
          ? "免费通道排队中"
          : "Plus 动态保障";

      if (existsSync(modelsCachePath)) {
        try {
          const mc = JSON.parse(await readFile(modelsCachePath, "utf8"));
          const rawModels = mc.models || [];
          for (const rm of rawModels) {
            const mId = rm.slug || rm.id || "";
            const mTitle = rm.title || rm.display_name || mId;
            if (mId) {
              models.push({
                label: mTitle,
                model_id: mId,
                remaining_fraction: null,
                remaining_percent: null,
                status_text: modelStatus,
              });
            }
          }
        } catch (err) {
          logDaemonDiagIfUnexpected("quotas.codex.parseCachedModels", err);
        }
      }

      // The real quota left, from Codex itself (a ChatGPT sign-in; an API key is billed per token instead)
      const live = hasApiKey ? undefined : await readCodexRateLimits();
      const left = live ? codexQuotaFromLimits(live) : undefined;
      if (left) {
        for (const m of models) {
          const own = left.models.get(m.model_id);
          if (!own) continue;
          m.remaining_percent = own.percent;
          m.remaining_fraction = own.percent / 100;
          m.status_text = `${own.percent}% 剩余`;
          if (own.reset) m.reset_time = own.reset;
        }
      }

      return {
        tool: "codex",
        name: "OpenAI Codex",
        available: true,
        logged_in: true,
        account_email: email,
        account_name: name || email || "OpenAI 用户",
        plan_name: hasApiKey ? "OpenAI API Key" : `ChatGPT ${planDisplay}`,
        tier: hasApiKey ? "API_KEY" : planType.toUpperCase(),
        quota_type: hasApiKey ? "token_payg" : "dynamic_rate_limit",
        quota_desc: hasApiKey
          ? "OpenAI API Key 按量计费 (按 Token 消耗实时扣费)"
          : isFree
            ? "ChatGPT Free 动态速率限制 (高峰期受限)"
            : "ChatGPT Plus 动态速率限制 (3小时滑动窗口限频保障)",
        probe_source: hasApiKey
          ? "OPENAI_API_KEY"
          : left ? "Codex app-server 实时额度 (account/rateLimits/read)" : "~/.codex/auth.json (ChatGPT Plus OAuth)",
        remaining_percent: left?.percent ?? null,
        reset_time: left?.reset ?? null,
        models,
        details: {
          is_free_tier: isFree,
          has_api_key: hasApiKey,
        },
      };
    }

    return {
      tool: "codex",
      name: "OpenAI Codex",
      available: false,
      error: "未找到 Codex 授权凭据",
    };
  } catch (err: unknown) {
    return {
      tool: "codex",
      name: "OpenAI Codex",
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Probe Tencent WorkBuddy for active account & local gateway info. */
export async function probeWorkbuddyQuota(home = homeDir()): Promise<ToolQuotaInfo> {
  try {
    if (!isWorkbuddyInstalled(home)) {
      return {
        tool: "workbuddy",
        name: "WorkBuddy",
        available: false,
        error: "未安装 WorkBuddy",
      };
    }

    let nickname = "";
    let uid = "";
    let editionType = "free";
    let isPro = false;

    const snapCandidates = [
      join(home, ".workbuddy", "storage", "skeleton", "account-snapshot.json"),
      join(home, ".codebuddy", "storage", "skeleton", "account-snapshot.json"),
    ];
    const snapPath = snapCandidates.find((p) => existsSync(p));
    if (snapPath) {
      try {
        const snap = JSON.parse(await readFile(snapPath, "utf8"));
        const primary = snap?.primary || {};
        nickname = String(primary.nickname || "").trim();
        uid = String(primary.uid || "").trim();
        editionType = String(primary.editionType || "free").trim();
        isPro = Boolean(primary.isPro);
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.workbuddy.parseUserInfo", err);
      }
    }

    const gateway = await discoverWorkbuddyGateway(home);
    const hasAuthInfo =
      (await workbuddyGatewayLoginSaved(home)) ||
      existsSync(join(workbuddyAuthDir(home), "workbuddy-desktop.info"));
    const models: QuotaModelItem[] = [];
    const modelsConfigPath = [join(home, ".workbuddy", "models.json"), join(home, ".codebuddy", "models.json")].find((p) =>
      existsSync(p),
    );
    if (modelsConfigPath) {
      try {
        const parsed = JSON.parse(await readFile(modelsConfigPath, "utf8"));
        const list = Array.isArray(parsed) ? parsed : (parsed?.models || []);
        for (const m of list) {
          if (m?.id) {
            models.push({
              label: `${m.name || m.id}${m.vendor ? ` (${m.vendor})` : ""}`,
              model_id: m.id.startsWith("custom-local:") ? m.id : `custom-local:${m.id}`,
              remaining_fraction: null,
              remaining_percent: null,
              status_text: "自定义端点直连",
            });
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.workbuddy.readModels", err);
      }
    }

    const defaultModelStatus = gateway
      ? "网关直连可用"
      : isPro
        ? "Pro 权益可用"
        : "免费额度可用";

    // The models WorkBuddy's CLI offers, from its cached product config; the three tiers if it can't be read
    const offered = (await workbuddyProductModels(home)) ?? [
      { id: "fast-model", name: "快速" },
      { id: "balanced-model", name: "均衡" },
      { id: "deep-model", name: "极致" },
    ];
    for (const m of offered) {
      models.push({ label: m.name, model_id: m.id, remaining_fraction: null, remaining_percent: null, status_text: defaultModelStatus });
    }

    if (!gateway && !uid && !nickname && !hasAuthInfo) {
      return {
        tool: "workbuddy",
        name: "WorkBuddy",
        available: false,
        error: "WorkBuddy 本地服务未运行",
      };
    }

    return {
      tool: "workbuddy",
      name: "WorkBuddy",
      available: true,
      logged_in: Boolean(uid || nickname || gateway || hasAuthInfo),
      account_name: nickname || "WorkBuddy 用户",
      account_email: uid ? `UID: ${uid.slice(0, 8)}...` : "",
      plan_name: isPro ? "WorkBuddy Pro" : "WorkBuddy 个人版",
      tier: (isPro ? "PRO" : editionType || "FREE").toUpperCase(),
      quota_type: gateway ? "gateway" : "unlimited",
      quota_desc: gateway
        ? "WorkBuddy 本地网关直连 (无远程配额限制)"
        : (isPro ? "WorkBuddy Pro 尊享配额通道" : "WorkBuddy 个人版 (免费动态调用)"),
      probe_source: gateway
        ? "本地网关 ACP 守护进程"
        : snapPath
          ? "~/.workbuddy/account-snapshot.json"
          : "WorkBuddy 本地登录凭据",
      remaining_percent: null,
      reset_time: null,
      models,
      details: {
        gateway_online: Boolean(gateway),
        gateway_endpoint: gateway?.endpoint,
        gateway_version: gateway?.version,
        is_free_tier: !isPro,
      },
    };
  } catch (err: unknown) {
    return {
      tool: "workbuddy",
      name: "WorkBuddy",
      available: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const QUOTAS_REPORT_CACHE_TTL_MS = 15_000;
let cachedQuotasReport: { report: DeviceQuotasReport; expiresAt: number; home: string } | null = null;
const probeAllInFlight = new Map<string, Promise<DeviceQuotasReport>>();

/** Clears cached aggregated quota report (for tests). */
export function resetQuotasReportCache(): void {
  cachedQuotasReport = null;
}

/** Aggregates quotas for all AI tools on this device with fast-path in-memory caching & in-flight deduplication. */
export async function probeAllQuotas(
  home = homeDir(),
  options?: { force?: boolean; nonBlocking?: boolean; onRefreshed?: () => void },
): Promise<DeviceQuotasReport> {
  const now = Date.now();
  if (!options?.force && cachedQuotasReport && cachedQuotasReport.home === home && cachedQuotasReport.expiresAt > now) {
    return cachedQuotasReport.report;
  }

  const key = `${home}\0${options?.force ? "force" : options?.nonBlocking ? "nb" : "std"}`;
  const existing = probeAllInFlight.get(key) ?? (!options?.force ? probeAllInFlight.get(`${home}\0force`) : undefined);
  if (existing) return existing;

  const task = (async (): Promise<DeviceQuotasReport> => {
    const [agy, claude, codex, wb] = await Promise.all([
      probeAntigravityQuota(undefined, () =>
        probeAntigravityCliQuota(home, {
          force: options?.force,
          nonBlocking: options?.nonBlocking,
          onRefreshed: options?.onRefreshed,
        }),
      ),
      probeClaudeCodeQuota(home),
      probeCodexQuota(home),
      probeWorkbuddyQuota(home),
    ]);

    const withLimits = (info: ToolQuotaInfo, agent: LimitAgent): ToolQuotaInfo => {
      // A model this read shows has quota again is no longer held back (reset early, or the plan changed);
      // never let a cached reading captured *before* the model ran out clear a newer limit, and never clear unsupported models.
      const capturedAt = typeof info.details?.captured_at === "number" ? info.details.captured_at : Date.now();
      for (const m of info.models ?? []) {
        if (agent === "claude" || typeof m.remaining_percent !== "number" || m.remaining_percent < 10) continue;
        const fam = modelFamily(agent, m.model_id);
        const held = limitedModels(agent).find((l) => l.family === fam);
        const heldSince = held?.since ? Date.parse(held.since) : NaN;
        if (held && !/not supported/i.test(held.message) && (!Number.isFinite(heldSince) || capturedAt > heldSince)) {
          clearModelLimit(agent, fam);
        }
      }
      const def = defaultModel(agent);
      return { ...info, limited_models: limitedModels(agent), ...(def ? { default_model: def } : {}) };
    };
    const report: DeviceQuotasReport = {
      timestamp: new Date().toISOString(),
      tools: {
        antigravity: withLimits(agy, "antigravity"),
        claude_code: withLimits(claude, "claude"),
        codex: withLimits(codex, "codex"),
        workbuddy: wb,
      },
    };

    cachedQuotasReport = { report, expiresAt: Date.now() + QUOTAS_REPORT_CACHE_TTL_MS, home };
    return report;
  })().finally(() => {
    if (probeAllInFlight.get(key) === task) probeAllInFlight.delete(key);
  });
  probeAllInFlight.set(key, task);
  return task;
}

