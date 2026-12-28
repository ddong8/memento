import { findAntigravityLanguageServer } from "./antigravity.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { withAgySilentEnv } from "./exec-env.js";
import { clearModelLimit, defaultModel, limitedModels, modelFamily, type LimitAgent } from "./model-limits.js";
import {
  agyCliQuotaModels,
  agyUsageSummary as agyUsageSummaryImpl,
  probeAntigravityCliQuota as probeAntigravityCliQuotaImpl,
  probeAntigravityQuota as probeAntigravityQuotaImpl,
  quotaGroups as quotaGroupsImpl,
  resetAntigravityCliQuotaState,
} from "./quotas/antigravity.js";
import {
  agedClaudeUsage,
  claudeCredentialAccount,
  claudeCredentialService,
  claudePlanTier,
  probeClaudeCodeQuota,
  resetClaudeQuotaCache,
  usableClaudeAccessToken,
  type ClaudeQuotaOptions,
} from "./quotas/claude.js";
import {
  codexQuotaFromLimits,
  invalidateCodexRateLimitsCache,
  probeCodexQuota,
  readCodexRateLimits,
  resetCodexRateLimits,
} from "./quotas/codex.js";
import {
  parseGeminiListModelsOutput,
  probeGeminiCliModels,
  probeGeminiCliQuota,
  resetGeminiCliModelsCache,
  type GeminiCliModel,
  type GeminiQuotaOptions,
} from "./quotas/gemini.js";
import { registerQuotasReportCacheResetter, runQuotaCommand } from "./quotas/helpers.js";
import type {
  AgyCliQuotaDeps,
  AgyQuotaSummaryRaw,
  CodexRateLimits,
  DeviceQuotasReport,
  QuotaBucket,
  QuotaModelItem,
  ToolQuotaInfo,
} from "./quotas/types.js";
import { probeWorkbuddyQuota } from "./quotas/workbuddy.js";

export {
  agedClaudeUsage,
  agyCliQuotaModels,
  claudeCredentialAccount,
  claudeCredentialService,
  claudePlanTier,
  codexQuotaFromLimits,
  invalidateCodexRateLimitsCache,
  parseGeminiListModelsOutput,
  probeClaudeCodeQuota,
  probeCodexQuota,
  probeGeminiCliModels,
  probeGeminiCliQuota,
  probeWorkbuddyQuota,
  readCodexRateLimits,
  resetAntigravityCliQuotaState,
  resetClaudeQuotaCache,
  resetCodexRateLimits,
  resetGeminiCliModelsCache,
  usableClaudeAccessToken,
  type AgyCliQuotaDeps,
  type AgyQuotaSummaryRaw,
  type ClaudeQuotaOptions,
  type CodexRateLimits,
  type DeviceQuotasReport,
  type GeminiCliModel,
  type GeminiQuotaOptions,
  type QuotaModelItem,
  type ToolQuotaInfo,
};

/** Official `agy` CLI invocation flags for reading per-group weekly and 5-hour quota buckets. */
const AGY_USAGE_ARGS: readonly string[] = ["-p", "/usage", "--output-format", "json"];

/** Runs `agy -p /usage --output-format json` silently (`withAgySilentEnv` + `windowsHide: true`). */
async function runAgyUsageCommand(bin: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await runQuotaCommand(bin, [...AGY_USAGE_ARGS], 30_000, withAgySilentEnv(env), 1 << 20);
  return stdout;
}

/**
 * The quota groups `agy -p /usage --output-format json` reports, normalized into RetrieveUserQuotaSummary's shape.
 */
export function agyUsageSummary(stdout: string): AgyQuotaSummaryRaw | undefined {
  return agyUsageSummaryImpl(stdout);
}

/**
 * The groups of a quota summary (the CLI's `/usage` or the app's language server),
 * each with its member models and reset-aware quota buckets.
 */
export function quotaGroups(
  summary: AgyQuotaSummaryRaw | undefined,
  now = Date.now(),
): Array<{ name: string; members: string[]; buckets: QuotaBucket[] }> {
  return quotaGroupsImpl(summary, now);
}

/**
 * Antigravity quotas through Google's official `agy` CLI (`agy -p /usage --output-format json` + Code Assist APIs).
 */
export function probeAntigravityCliQuota(
  home = homeDir(),
  options?: { force?: boolean; nonBlocking?: boolean; onRefreshed?: () => void; deps?: AgyCliQuotaDeps },
): Promise<ToolQuotaInfo | undefined> {
  return probeAntigravityCliQuotaImpl(home, {
    ...options,
    deps: {
      runUsageCommand: runAgyUsageCommand,
      ...options?.deps,
    },
  });
}

/**
 * Live Antigravity quotas from the running app's language server (falling back to official `agy` CLI).
 */
export function probeAntigravityQuota(
  locate: typeof findAntigravityLanguageServer = findAntigravityLanguageServer,
  viaCli: () => Promise<ToolQuotaInfo | undefined> = () => probeAntigravityCliQuota(),
): Promise<ToolQuotaInfo> {
  return probeAntigravityQuotaImpl(locate, viaCli);
}

const QUOTAS_REPORT_CACHE_TTL_MS = 15_000;
const REFRESH_WAVE_COALESCE_MS = 50;
let cachedQuotasReport: { report: DeviceQuotasReport; expiresAt: number; home: string } | null = null;
const probeAllInFlight = new Map<string, Promise<DeviceQuotasReport>>();
const refreshWaveListeners = new Map<string, Set<() => void>>();
const refreshWaveTimers = new Map<string, NodeJS.Timeout>();

/** Clears cached aggregated quota report (for tests and background refresh invalidation). */
export function resetQuotasReportCache(): void {
  cachedQuotasReport = null;
}

/**
 * Registers an `onRefreshed` callback for a home directory and returns a wave-coalesced trigger.
 * Multiple tool refreshes completing in the same wave collapse into a single callback invocation.
 */
export function registerQuotaRefreshWaveListener(
  home: string,
  listener: () => void,
  coalesceMs = REFRESH_WAVE_COALESCE_MS,
): () => void {
  let listeners = refreshWaveListeners.get(home);
  if (!listeners) {
    listeners = new Set();
    refreshWaveListeners.set(home, listeners);
  }
  listeners.add(listener);
  return () => triggerQuotaRefreshWave(home, coalesceMs);
}

/** Coalesces back-to-back background refresh completions on `home` into one wave notification. */
export function triggerQuotaRefreshWave(home: string, coalesceMs = REFRESH_WAVE_COALESCE_MS): void {
  const existing = refreshWaveTimers.get(home);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    refreshWaveTimers.delete(home);
    cachedQuotasReport = null;
    const listeners = refreshWaveListeners.get(home);
    refreshWaveListeners.delete(home);
    if (!listeners || listeners.size === 0) return;
    for (const fn of listeners) {
      try {
        fn();
      } catch (err) {
        logDaemonDiagIfUnexpected("quotas.refreshWaveListener", err);
      }
    }
  }, Math.max(0, coalesceMs));
  timer.unref?.();
  refreshWaveTimers.set(home, timer);
}

/** Cancels all pending refresh wave timers and clears registered listeners (for tests/shutdown). */
export function resetQuotaRefreshWaves(): void {
  for (const timer of refreshWaveTimers.values()) clearTimeout(timer);
  refreshWaveTimers.clear();
  refreshWaveListeners.clear();
}

registerQuotasReportCacheResetter(resetQuotasReportCache);

/** Aggregates quotas for all AI tools on this device with fast-path in-memory caching & in-flight deduplication. */
export async function probeAllQuotas(
  home = homeDir(),
  options?: { force?: boolean; nonBlocking?: boolean; onRefreshed?: () => void },
): Promise<DeviceQuotasReport> {
  const waveTrigger = options?.onRefreshed ? registerQuotaRefreshWaveListener(home, options.onRefreshed) : undefined;
  const now = Date.now();
  if (!options?.force && cachedQuotasReport && cachedQuotasReport.home === home && cachedQuotasReport.expiresAt > now) {
    return cachedQuotasReport.report;
  }

  const key = `${home}\0${options?.force ? "force" : options?.nonBlocking ? "nb" : "std"}`;
  const existing =
    probeAllInFlight.get(key) ??
    (!options?.force ? probeAllInFlight.get(`${home}\0force`) : undefined) ??
    (!options?.force && options?.nonBlocking ? probeAllInFlight.get(`${home}\0std`) : undefined);
  if (existing) return existing;

  const task = (async (): Promise<DeviceQuotasReport> => {
    const [agy, claude, codex, wb, gemini] = await Promise.all([
      probeAntigravityQuota(undefined, () =>
        probeAntigravityCliQuota(home, {
          force: options?.force,
          nonBlocking: options?.nonBlocking,
          onRefreshed: waveTrigger,
        }),
      ),
      probeClaudeCodeQuota(home, { force: options?.force }),
      probeCodexQuota(home, { force: options?.force }),
      probeWorkbuddyQuota(home),
      probeGeminiCliQuota(home, { force: options?.force }),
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
        ...(gemini ? { gemini } : {}),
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
