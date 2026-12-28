import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { executionEnvironment, findExecutable } from "../exec-env.js";
import { readSavedGeminiApiKey } from "../gemini-env.js";
import { runQuotaCommand } from "./helpers.js";
import type { QuotaModelItem, ToolQuotaInfo } from "./types.js";

export interface GeminiCliModel {
  id: string;
  name: string;
  desc: string;
}

export interface GeminiQuotaOptions {
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  binPath?: string | null;
  listModels?: (bin: string) => Promise<GeminiCliModel[]>;
}

const MODELS_CACHE_TTL_MS = 10 * 60_000;
const MODELS_FAILURE_CACHE_TTL_MS = 60_000;
const MODELS_TIMEOUT_MS = 4_000;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const MODEL_HEADER_RE = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)\s+\((.+)\)\s*$/;
const BARE_MODEL_RE = /^(?:auto|gemini-[a-zA-Z0-9._-]+)$/;

const modelsCache = new Map<string, { models: GeminiCliModel[]; expiresAt: number }>();
const modelsInFlight = new Map<string, Promise<GeminiCliModel[]>>();
const quotaInFlight = new Map<string, Promise<ToolQuotaInfo | undefined>>();

/** Clears cached `gemini --list-models` results (for tests and forced refreshes). */
export function resetGeminiCliModelsCache(): void {
  modelsCache.clear();
  modelsInFlight.clear();
}

/** Returns cached `gemini --list-models` results when still fresh, or `undefined` on cache miss. */
export function getCachedGeminiCliModels(binPath: string): GeminiCliModel[] | undefined {
  const key = binPath.trim();
  if (!key) return undefined;
  const cached = modelsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.models;
  return undefined;
}

/**
 * Parses `gemini --list-models` output into structured model entries.
 * Cleanly skips the `Available Gemini Models:` header and ignores blank/indented metadata lines
 * except attaching `Description:` and `Context limit:` to the preceding model's `desc`.
 */
export function parseGeminiListModelsOutput(stdout: string): GeminiCliModel[] {
  const cleaned = stdout.replace(ANSI_ESCAPE_RE, "");
  const out: GeminiCliModel[] = [];
  const seen = new Set<string>();
  let current: { item: GeminiCliModel; descParts: string[] } | null = null;

  const flushCurrent = () => {
    if (!current) return;
    current.item.desc = current.descParts.join(" · ");
    current = null;
  };

  for (const rawLine of cleaned.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;

    if (/^\s+/.test(rawLine)) {
      if (!current) continue;
      const descMatch = /^\s+Description:\s*(.+)$/i.exec(rawLine);
      if (descMatch?.[1]?.trim()) {
        current.descParts.push(descMatch[1].trim());
        continue;
      }
      const ctxMatch = /^\s+Context limit:\s*(.+)$/i.exec(rawLine);
      if (ctxMatch?.[1]?.trim()) {
        current.descParts.push(`Context limit: ${ctxMatch[1].trim()}`);
      }
      continue;
    }

    const line = rawLine.trim();
    if (/^Available\b.*Models?:$/i.test(line)) {
      flushCurrent();
      continue;
    }

    const headerMatch = MODEL_HEADER_RE.exec(line);
    let id = "";
    let name = "";
    if (headerMatch?.[1]) {
      id = headerMatch[1].trim();
      name = headerMatch[2]?.trim() || id;
    } else if (BARE_MODEL_RE.test(line)) {
      id = line;
      name = line;
    } else {
      flushCurrent();
      continue;
    }

    flushCurrent();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const item: GeminiCliModel = { id, name, desc: "" };
    out.push(item);
    current = { item, descParts: [] };
  }

  flushCurrent();
  return out;
}

/**
 * Discovers real available models from `gemini --list-models` with 10-minute in-memory caching
 * and a 4-second timeout. Returns `[]` gracefully on error or timeout.
 */
export async function probeGeminiCliModels(
  binPath: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { force?: boolean },
): Promise<GeminiCliModel[]> {
  const key = binPath.trim();
  if (!key) return [];
  const now = Date.now();
  if (!options?.force) {
    const cached = modelsCache.get(key);
    if (cached && cached.expiresAt > now) return cached.models;
    const inflight = modelsInFlight.get(key);
    if (inflight) return inflight;
  }

  const task = (async (): Promise<GeminiCliModel[]> => {
    try {
      const { code, stdout } = await runQuotaCommand(
        key,
        ["--list-models"],
        MODELS_TIMEOUT_MS,
        {
          ...env,
          GEMINI_CLI_TRUST_WORKSPACE: "true",
          NO_BROWSER: "true",
        },
      );
      const parsed = code === 0 && stdout ? parseGeminiListModelsOutput(stdout) : [];
      modelsCache.set(key, {
        models: parsed,
        expiresAt: Date.now() + (parsed.length > 0 ? MODELS_CACHE_TTL_MS : MODELS_FAILURE_CACHE_TTL_MS),
      });
      return parsed;
    } catch (err) {
      logDaemonDiagIfUnexpected("quotas.gemini.listModels", err, { binPath: key });
      return [];
    }
  })().finally(() => {
    if (modelsInFlight.get(key) === task) modelsInFlight.delete(key);
  });

  modelsInFlight.set(key, task);
  return task;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function isTruthyEnvFlag(v: string | undefined): boolean {
  const norm = (v ?? "").trim().toLowerCase();
  return norm === "true" || norm === "1";
}

async function readJsonFile(path: string, diagKey: string): Promise<Record<string, unknown> | undefined> {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch (err) {
    logDaemonDiagIfUnexpected(diagKey, err, { path });
    return undefined;
  }
}

function parseExpiryMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function mapModels(models: readonly GeminiCliModel[], statusText?: string): QuotaModelItem[] {
  return models
    .filter((m) => m.id.trim().length > 0)
    .map((m) => ({
      label: m.name.trim() || m.id.trim(),
      model_id: m.id.trim(),
      remaining_fraction: null,
      remaining_percent: null,
      ...(statusText ? { status_text: statusText } : {}),
    }));
}

/**
 * Probes Gemini CLI installation, authentication channel (API Key / Vertex AI / Code Assist OAuth),
 * and available models. Returns `undefined` when neither `gemini` binary nor API key env is present.
 */
export async function probeGeminiCliQuota(
  home = homeDir(),
  options?: GeminiQuotaOptions,
): Promise<ToolQuotaInfo | undefined> {
  const canDedupe =
    !options?.force &&
    options?.env === undefined &&
    options?.binPath === undefined &&
    options?.listModels === undefined;
  if (canDedupe) {
    const existing = quotaInFlight.get(home);
    if (existing) return existing;
  }

  const task = probeGeminiCliQuotaOnce(home, options).finally(() => {
    if (canDedupe && quotaInFlight.get(home) === task) quotaInFlight.delete(home);
  });
  if (canDedupe) quotaInFlight.set(home, task);
  return task;
}

async function probeGeminiCliQuotaOnce(
  home: string,
  options?: GeminiQuotaOptions,
): Promise<ToolQuotaInfo | undefined> {
  try {
    const env = options?.env ?? (await executionEnvironment());
    const binPath = options?.binPath !== undefined ? options.binPath : await findExecutable(["gemini"], env);
    const hasApiKeyEnv = Boolean(readStr(env.GEMINI_API_KEY) || readStr(env.GOOGLE_API_KEY));
    const savedManagedKey = hasApiKeyEnv ? undefined : readSavedGeminiApiKey(home);
    const hasManagedApiKey = Boolean(savedManagedKey);

    if (!binPath && !hasApiKeyEnv && !hasManagedApiKey) {
      return undefined;
    }

    const modelProbeEnv = savedManagedKey ? { ...env, GEMINI_API_KEY: savedManagedKey } : env;
    const geminiDir = join(home, ".gemini");
    const [settings, accounts, oauthCreds, rawModels] = await Promise.all([
      readJsonFile(join(geminiDir, "settings.json"), "quotas.gemini.settings"),
      readJsonFile(join(geminiDir, "google_accounts.json"), "quotas.gemini.accounts"),
      readJsonFile(join(geminiDir, "oauth_creds.json"), "quotas.gemini.oauthCreds"),
      binPath
        ? (options?.listModels
            ? options.listModels(binPath)
            : probeGeminiCliModels(binPath, modelProbeEnv, { force: options?.force })
          ).catch(() => [] as GeminiCliModel[])
        : Promise.resolve([] as GeminiCliModel[]),
    ]);

    const securityObj = isRecord(settings?.security) ? settings.security : undefined;
    const authObj = isRecord(securityObj?.auth) ? securityObj.auth : undefined;
    const selectedAuth = (readStr(authObj?.selectedType) || readStr(settings?.selectedAuthType)).toLowerCase();
    const accountEmail = readStr(accounts?.active) || undefined;
    const expiryMs = parseExpiryMs(oauthCreds?.expiry_date);

    // 1) API Key channel (explicit env > Memento-managed key > settings.json)
    if (hasApiKeyEnv) {
      return {
        tool: "gemini",
        name: "Gemini CLI",
        available: true,
        logged_in: true,
        ...(accountEmail ? { account_email: accountEmail } : {}),
        plan_name: "Gemini API Key",
        tier: "API",
        quota_type: "token_payg",
        quota_desc: "AI Studio API Key 独立通道（按量计费，与 Antigravity 额度独立）",
        probe_source: "GEMINI_API_KEY",
        remaining_percent: null,
        reset_time: null,
        models: mapModels(rawModels, "API Key 通道可用"),
        details: {
          auth_type: "gemini-api-key",
          ...(binPath ? { bin_path: binPath } : {}),
        },
      };
    }

    if (hasManagedApiKey) {
      return {
        tool: "gemini",
        name: "Gemini CLI",
        available: true,
        logged_in: true,
        ...(accountEmail ? { account_email: accountEmail } : {}),
        plan_name: "Gemini API Key",
        tier: "API",
        quota_type: "token_payg",
        quota_desc: "Memento 托管的 AI Studio API Key 独立通道（按量计费，与 Antigravity 额度独立）",
        probe_source: "Memento 安全托管密钥",
        remaining_percent: null,
        reset_time: null,
        models: mapModels(rawModels, "API Key 通道可用"),
        details: {
          auth_type: "gemini-api-key",
          key_source: "memento_managed",
          ...(binPath ? { bin_path: binPath } : {}),
        },
      };
    }

    if (selectedAuth === "gemini-api-key") {
      return {
        tool: "gemini",
        name: "Gemini CLI",
        available: true,
        logged_in: true,
        ...(accountEmail ? { account_email: accountEmail } : {}),
        plan_name: "Gemini API Key",
        tier: "API",
        quota_type: "token_payg",
        quota_desc: "AI Studio API Key 独立通道（按量计费，与 Antigravity 额度独立）",
        probe_source: "GEMINI_API_KEY",
        remaining_percent: null,
        reset_time: null,
        models: mapModels(rawModels, "API Key 通道可用"),
        details: {
          auth_type: "gemini-api-key",
          ...(binPath ? { bin_path: binPath } : {}),
        },
      };
    }

    // 2) Vertex AI channel
    if (isTruthyEnvFlag(env.GOOGLE_GENAI_USE_VERTEXAI) || selectedAuth === "vertex-ai") {
      return {
        tool: "gemini",
        name: "Gemini CLI",
        available: true,
        logged_in: true,
        ...(accountEmail ? { account_email: accountEmail } : {}),
        plan_name: "Vertex AI",
        tier: "VERTEX",
        quota_type: "token_payg",
        quota_desc: "Google Cloud Vertex AI 独立通道（与 Antigravity 额度独立）",
        probe_source: "Vertex AI",
        remaining_percent: null,
        reset_time: null,
        models: mapModels(rawModels, "Vertex AI 通道可用"),
        details: {
          auth_type: "vertex-ai",
          ...(binPath ? { bin_path: binPath } : {}),
        },
      };
    }

    // 3) Code Assist / OAuth channel
    if (isTruthyEnvFlag(env.GOOGLE_GENAI_USE_GCA) || selectedAuth === "oauth-personal" || selectedAuth === "cloud-shell") {
      const valid = selectedAuth === "cloud-shell" || (expiryMs !== undefined && expiryMs > Date.now());
      if (valid) {
        return {
          tool: "gemini",
          name: "Gemini CLI",
          available: true,
          logged_in: true,
          ...(accountEmail ? { account_email: accountEmail } : {}),
          plan_name: "Gemini Code Assist",
          tier: "GCA",
          quota_type: "dynamic_rate_limit",
          quota_desc: "Gemini Code Assist 独立通道（与 Antigravity 额度独立）",
          probe_source: "~/.gemini/oauth_creds.json",
          remaining_percent: null,
          reset_time: null,
          models: mapModels(rawModels, "Code Assist 通道可用"),
          details: {
            auth_type: selectedAuth || "gca",
            ...(expiryMs !== undefined ? { oauth_expiry: new Date(expiryMs).toISOString() } : {}),
            ...(binPath ? { bin_path: binPath } : {}),
          },
        };
      }
      return {
        tool: "gemini",
        name: "Gemini CLI",
        available: false,
        logged_in: false,
        ...(accountEmail ? { account_email: accountEmail } : {}),
        remaining_percent: null,
        reset_time: null,
        models: mapModels(rawModels),
        error:
          "Gemini CLI 登录凭据已过期（个人订阅已迁至 Antigravity），请配置 GEMINI_API_KEY、Vertex AI 或在终端重新登录企业版 Code Assist",
        details: {
          auth_type: selectedAuth || "gca",
          oauth_expired: true,
          ...(expiryMs !== undefined ? { oauth_expiry: new Date(expiryMs).toISOString() } : {}),
          ...(binPath ? { bin_path: binPath } : {}),
        },
      };
    }

    // 4) Unconfigured (binary installed, none of the above configured)
    return {
      tool: "gemini",
      name: "Gemini CLI",
      available: false,
      logged_in: false,
      ...(accountEmail ? { account_email: accountEmail } : {}),
      remaining_percent: null,
      reset_time: null,
      models: mapModels(rawModels),
      error:
        "Gemini CLI 尚未配置有效鉴权（个人订阅已迁至 Antigravity），请配置 GEMINI_API_KEY、Vertex AI 或登录企业版 Code Assist",
      details: {
        auth_type: selectedAuth || "unconfigured",
        ...(binPath ? { bin_path: binPath } : {}),
      },
    };
  } catch (err) {
    logDaemonDiagIfUnexpected("quotas.gemini.probe", err);
    return undefined;
  }
}
