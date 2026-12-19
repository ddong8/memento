// Optional cross-encoder reranker for memory search passages.
// Default OFF (MEMENTO_RERANK_ENABLED=false) because candidate passages are sent to the configured service.
// Falls back cleanly to original hybrid ordering when unconfigured, timed out, rate-limited, or errored.
import type { Settings } from "../config";
import { isExplicitlyAllowedModelHost, modelEndpointViolation } from "./enterprise-policy";
import { isStandaloneMode, safeFetch } from "./safe-fetch";
import { revealLlmSettings } from "./secret-box";
import { logServerDiagIfUnexpected } from "../diag-log";

const userCustomRerankSettings = new WeakSet<object>();

export function markUserCustomRerank<T extends object>(settings: T): T {
  userCustomRerankSettings.add(settings);
  return settings;
}

export function isUserCustomRerank(settings: object): boolean {
  return userCustomRerankSettings.has(settings);
}

export const RERANK_MAX_DOC_CHARS = 2400;
export const RERANK_COOLDOWN_SEC = 60;
const MAX_COOLDOWN_ENTRIES = 256;

const cooldownByEndpoint = new Map<string, number>();

export function resetRerankState(): void {
  cooldownByEndpoint.clear();
}

function setEndpointCooldown(endpoint: string, untilMs: number): void {
  if (cooldownByEndpoint.size >= MAX_COOLDOWN_ENTRIES) {
    const first = cooldownByEndpoint.keys().next().value;
    if (first !== undefined) cooldownByEndpoint.delete(first);
  }
  cooldownByEndpoint.set(endpoint, untilMs);
}

/**
 * Resolve effective rerank settings for a given user:
 * if the user explicitly enabled personal rerank settings in `users.llm_settings.rerank`,
 * those override server-level `MEMENTO_RERANK_*`; otherwise fall back to server defaults.
 */
export function resolveUserRerankSettings(
  settings: Settings,
  user?: { llmSettings?: unknown } | null,
): Settings {
  const raw = user?.llmSettings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return settings;
  const revealed = revealLlmSettings(raw as Record<string, unknown>, settings);
  const rr = revealed.rerank;
  if (!rr || typeof rr !== "object" || Array.isArray(rr)) return settings;
  const rec = rr as Record<string, unknown>;
  if (rec.enabled !== true) return settings;
  const apiUrl = String(rec.api_url ?? "").trim().replace(/\/+$/, "");
  if (!apiUrl) return settings;
  if (modelEndpointViolation({ rerank_api_url: apiUrl }, settings)) return settings;

  const rawTimeout = Number(rec.timeout_ms);
  const rawCandidates = Number(rec.candidates);
  return markUserCustomRerank({
    ...settings,
    rerankEnabled: true,
    rerankApiUrl: apiUrl,
    rerankApiKey: String(rec.api_key ?? "").trim(),
    rerankModel: String(rec.model ?? "").trim() || settings.rerankModel,
    rerankTimeoutMs: Number.isFinite(rawTimeout) ? Math.max(500, Math.min(30_000, Math.trunc(rawTimeout))) : settings.rerankTimeoutMs,
    rerankCandidates: Number.isFinite(rawCandidates) ? Math.max(5, Math.min(100, Math.trunc(rawCandidates))) : settings.rerankCandidates,
  });
}

export function isRerankConfigured(settings: Pick<Settings, "rerankEnabled" | "rerankApiUrl">): boolean {
  return Boolean(settings.rerankEnabled && settings.rerankApiUrl.trim());
}

export function resolveRerankEndpoint(apiUrl: string): string {
  const clean = apiUrl.trim().replace(/\/+$/, "");
  if (!clean) return "";
  return /\/rerank$/i.test(clean) ? clean : `${clean}/rerank`;
}

export function resolveRerankApiKey(
  settings: Pick<Settings, "rerankApiKey" | "rerankApiUrl" | "embeddingApiKey" | "embeddingApiUrl">,
): string {
  if (settings.rerankApiKey.trim()) return settings.rerankApiKey.trim();
  if (!settings.embeddingApiKey.trim() || !settings.rerankApiUrl.trim() || !settings.embeddingApiUrl.trim()) return "";
  try {
    const rOrigin = new URL(settings.rerankApiUrl).origin;
    const eOrigin = new URL(settings.embeddingApiUrl).origin;
    return rOrigin === eOrigin ? settings.embeddingApiKey.trim() : "";
  } catch {
    return "";
  }
}

function parseRetryAfterSec(header: string | null): number {
  if (!header) return RERANK_COOLDOWN_SEC;
  const n = Number(header.trim());
  if (Number.isFinite(n) && n > 0) return Math.max(10, Math.min(300, Math.ceil(n)));
  const ts = Date.parse(header);
  if (!Number.isNaN(ts)) {
    const delta = Math.ceil((ts - Date.now()) / 1000);
    if (delta > 0) return Math.max(10, Math.min(300, delta));
  }
  return RERANK_COOLDOWN_SEC;
}

export interface RerankItem {
  text: string;
}

export interface RerankResult<T extends RerankItem> {
  items: T[];
  scores: Map<T, number>;
  used: boolean;
  degraded: boolean;
}

interface RawRankRow {
  index?: unknown;
  relevance_score?: unknown;
  score?: unknown;
}

function extractRankRows(payload: unknown): RawRankRow[] | null {
  if (Array.isArray(payload)) return payload as RawRankRow[];
  if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.results)) return rec.results as RawRankRow[];
    if (Array.isArray(rec.data)) return rec.data as RawRankRow[];
  }
  return null;
}

export async function rerankPassages<T extends RerankItem>(
  settings: Pick<
    Settings,
    "rerankEnabled" | "rerankApiUrl" | "rerankApiKey" | "rerankModel" | "rerankTimeoutMs" | "rerankCandidates" | "embeddingApiKey" | "embeddingApiUrl"
  >,
  query: string,
  items: T[],
  opts: {
    maxCandidates?: number;
    fetchImpl?: typeof fetch;
    respectCooldown?: boolean;
  } = {},
): Promise<RerankResult<T>> {
  const cleanQ = query.trim();
  if (!isRerankConfigured(settings) || !cleanQ || items.length <= 1) {
    return { items, scores: new Map(), used: false, degraded: false };
  }

  const endpoint = resolveRerankEndpoint(settings.rerankApiUrl);
  if (!endpoint) return { items, scores: new Map(), used: false, degraded: false };

  const respectCooldown = opts.respectCooldown ?? !process.env.VITEST;
  if (respectCooldown && Date.now() < (cooldownByEndpoint.get(endpoint) ?? 0)) {
    return { items, scores: new Map(), used: false, degraded: true };
  }

  const cap = Math.max(2, Math.min(items.length, opts.maxCandidates ?? settings.rerankCandidates));
  const head = items.slice(0, cap);
  const tail = items.slice(cap);
  const apiKey = resolveRerankApiKey(settings);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const body: Record<string, unknown> = {
    query: cleanQ,
    documents: head.map((p) => p.text.slice(0, RERANK_MAX_DOC_CHARS)),
    top_n: head.length,
    return_documents: false,
  };
  if (settings.rerankModel) body.model = settings.rerankModel;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), settings.rerankTimeoutMs);
  const userCustom = isUserCustomRerank(settings);
  const maybeFull = settings as Partial<Settings>;
  const allowPrivate =
    !userCustom ||
    isStandaloneMode(maybeFull as Settings) ||
    isExplicitlyAllowedModelHost(endpoint, maybeFull as Pick<Settings, "allowedModelHosts">);
  try {
    const resp = await safeFetch(
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      },
      { allowPrivate, rejectRedirects: userCustom, fetchImpl: fetchFn },
    );
    if (resp.status === 429) {
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("rerank.rerankPassages.L197", diagErr); });
      setEndpointCooldown(endpoint, Date.now() + parseRetryAfterSec(resp.headers.get("retry-after")) * 1000);
      return { items, scores: new Map(), used: false, degraded: true };
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("rerank.rerankPassages.L202", diagErr); });
      if (resp.status >= 500) setEndpointCooldown(endpoint, Date.now() + RERANK_COOLDOWN_SEC * 1000);
      return { items, scores: new Map(), used: false, degraded: true };
    }
    const raw = (await resp.json()) as unknown;
    const rows = extractRankRows(raw);
    if (!rows || !rows.length) {
      return { items, scores: new Map(), used: false, degraded: true };
    }

    const ranked: { item: T; score: number; origIdx: number }[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const idx = typeof row.index === "number" ? row.index : Number(row.index);
      const rawScore = row.relevance_score !== undefined ? row.relevance_score : row.score;
      const score = typeof rawScore === "number" ? rawScore : Number(rawScore);
      if (!Number.isInteger(idx) || idx < 0 || idx >= head.length || seen.has(idx) || !Number.isFinite(score)) continue;
      seen.add(idx);
      ranked.push({ item: head[idx]!, score, origIdx: idx });
    }
    if (!ranked.length) {
      return { items, scores: new Map(), used: false, degraded: true };
    }

    ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.origIdx - b.origIdx));
    const scores = new Map<T, number>();
    const out: T[] = [];
    for (const r of ranked) {
      scores.set(r.item, r.score);
      out.push(r.item);
    }
    for (let i = 0; i < head.length; i++) {
      if (!seen.has(i)) out.push(head[i]!);
    }
    for (const rest of tail) out.push(rest);
    cooldownByEndpoint.delete(endpoint);
    return { items: out, scores, used: true, degraded: false };
  } catch {
    setEndpointCooldown(endpoint, Date.now() + RERANK_COOLDOWN_SEC * 1000);
    return { items, scores: new Map(), used: false, degraded: true };
  } finally {
    clearTimeout(timer);
  }
}
