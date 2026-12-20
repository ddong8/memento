import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import https from "node:https";
import { userInfo } from "node:os";
import { join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, findExecutable } from "../exec-env.js";
import { runQuotaCommand } from "./helpers.js";
import type {
  ClaudeJsonFile,
  ClaudeSettingsFile,
  ClaudeUsage,
  ClaudeUsageLimitRaw,
  QuotaModelItem,
  ToolQuotaInfo,
} from "./types.js";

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
 * here would leave Claude Code holding a dead one and sign it out.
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
    const res = await runQuotaCommand(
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

const claudeQuotaInFlight = new Map<string, Promise<ToolQuotaInfo>>();

/** Probe Claude Code for active subscription & account info with real usage utilization. */
export async function probeClaudeCodeQuota(home = homeDir()): Promise<ToolQuotaInfo> {
  const existing = claudeQuotaInFlight.get(home);
  if (existing) return existing;
  const task = probeClaudeCodeQuotaOnce(home).finally(() => {
    if (claudeQuotaInFlight.get(home) === task) claudeQuotaInFlight.delete(home);
  });
  claudeQuotaInFlight.set(home, task);
  return task;
}

async function probeClaudeCodeQuotaOnce(home: string): Promise<ToolQuotaInfo> {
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
      liveUsage = undefined;
      ut = agedClaudeUsage(recent.usage);
      rememberedAt = recent.at;
    } else {
      // 2. 官方接口不可用时，降级读取 ~/.claude.json 中的缓存，但做严密的过期检查
      const cachedUsage = d.cachedUsageUtilization || {};
      ut = cachedUsage.utilization || {};
      const weeklyResetsAt = ut.seven_day?.resets_at;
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
      sevenDayUtil = 0;
      fiveHourUtil = 0;
      severity = "normal";
    }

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

    const modelStatusText = hasApiKey
      ? "Token 计费可用"
      : remainingPercent != null
        ? `${remainingPercent}% 共享剩余`
        : "随账号限额 (正常可用)";

    const models: QuotaModelItem[] = [];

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
      const res = await runQuotaCommand(claudeBin, ["auth", "status"], 4000);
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
