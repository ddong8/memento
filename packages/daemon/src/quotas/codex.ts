import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, findExecutable, killProcessTree, prepareCommand } from "../exec-env.js";
import { jwtExpired } from "./helpers.js";
import type { CodexJwtClaims, CodexLimit, CodexRateLimits, CodexWindow, QuotaModelItem, ToolQuotaInfo } from "./types.js";

/** Percent left and when it resets, by the window used the most; 0 once Codex says the limit is reached. */
function codexLeft(l: CodexLimit | null | undefined): { percent: number; reset: string | null } | undefined {
  const windows = [l?.primary, l?.secondary].filter((w): w is CodexWindow => typeof w?.usedPercent === "number");
  if (!l || !windows.length) return undefined;
  const top = windows.reduce((a, b) => ((b.usedPercent ?? 0) > (a.usedPercent ?? 0) ? b : a));
  const percent = l.rateLimitReachedType ? 0 : Math.max(0, Math.round((100 - (top.usedPercent ?? 0)) * 10) / 10);
  return { percent, reset: top.resetsAt ? new Date(top.resetsAt * 1000).toISOString() : null };
}

/** The account's quota left, and each model's that has a limit of its own (by its slug). */
export function codexQuotaFromLimits(r: CodexRateLimits): {
  percent: number | null;
  reset: string | null;
  models: Map<string, { percent: number; reset: string | null }>;
} {
  const account = codexLeft(r.rateLimits ?? r.rateLimitsByLimitId?.codex);
  const models = new Map<string, { percent: number; reset: string | null }>();
  for (const l of Object.values(r.rateLimitsByLimitId ?? {})) {
    const left = l?.normalModelSlug ? codexLeft(l) : undefined;
    if (left) models.set(l.normalModelSlug!, left);
  }
  return { percent: account?.percent ?? null, reset: account?.reset ?? null, models };
}

const CODEX_LIMITS_SUCCESS_TTL_MS = 15 * 60_000;
const CODEX_LIMITS_FAILURE_BACKOFF_MS = 3_000;
let codexLimitsCache: { at: number; ok: boolean; value: CodexRateLimits | undefined } | undefined;
let codexLimitsInFlight: Promise<CodexRateLimits | undefined> | undefined;

/** Invalidates the cached Codex rate limits (e.g. when a Codex task finishes) without disrupting an active probe. */
export function invalidateCodexRateLimitsCache(): void {
  codexLimitsCache = undefined;
}

/** For tests: reads Codex again next time. */
export function resetCodexRateLimits(): void {
  codexLimitsCache = undefined;
  codexLimitsInFlight = undefined;
}

/**
 * Codex's rate limits right now, as its own app-server reads them from the account (JSON-RPC over stdio:
 * initialize, then account/rateLimits/read). Successful background reads are cached for 15 minutes
 * (invalidated when a Codex task finishes or bypassed with `force: true`); failed/timed-out reads
 * use a short 3s failure backoff; coalesces concurrent calls so only one app-server spawns at a time.
 */
export async function readCodexRateLimits(
  timeoutMs = 10_000,
  now?: number,
  options?: { force?: boolean },
): Promise<CodexRateLimits | undefined> {
  const checkAt = now ?? Date.now();
  if (!options?.force && codexLimitsCache) {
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
export async function probeCodexQuota(home = homeDir(), options?: { force?: boolean }): Promise<ToolQuotaInfo> {
  try {
    const own = home === homeDir();
    const codexDir = (own && process.env.CODEX_HOME) || join(home, ".codex");
    const authPath = join(codexDir, "auth.json");
    if (existsSync(authPath)) {
      const raw = await readFile(authPath, "utf8");
      const d = JSON.parse(raw);
      const token = d.tokens?.id_token || d.tokens?.access_token;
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

      const live = hasApiKey ? undefined : await readCodexRateLimits(undefined, undefined, { force: options?.force });
      const left = live ? codexQuotaFromLimits(live) : undefined;
      if (left) {
        for (const m of models) {
          const ownLeft = left.models.get(m.model_id);
          if (!ownLeft) continue;
          m.remaining_percent = ownLeft.percent;
          m.remaining_fraction = ownLeft.percent / 100;
          m.status_text = `${ownLeft.percent}% 剩余`;
          if (ownLeft.reset) m.reset_time = ownLeft.reset;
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
