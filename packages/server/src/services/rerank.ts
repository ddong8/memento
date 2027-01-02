// Optional cross-encoder reranker for memory search passages.
// Default OFF (MEMENTO_RERANK_ENABLED=false) because candidate passages are sent to the configured service.
// Falls back cleanly to original hybrid ordering when unconfigured, timed out, rate-limited, or errored.
import type { Settings } from "../config";
import { isExplicitlyAllowedModelHost, modelEndpointViolation } from "./enterprise-policy";
import { isStandaloneMode, safeFetch, SsrfBlockedError } from "./safe-fetch";
import { revealLlmSettings } from "./secret-box";
import { logServerDiagIfUnexpected } from "../diag-log";

const userCustomRerankSettings = new WeakSet<object>();
// Enumerable Symbol survives shallow object spread (`{ ...settings }`) and `Object.assign`,
// while remaining invisible to `Object.keys`, `for..in`, and `JSON.stringify`.
const USER_CUSTOM_RERANK_SYM = Symbol("memento.userCustomRerank");
const RERANK_USER_SYM = Symbol("memento.rerankUser");

export const LOCAL_AGENT_RERANK_URL = "agent://local";

export function isLocalAgentRerankUrl(url: string | null | undefined): boolean {
  return Boolean(url && url.trim().toLowerCase().startsWith("agent://"));
}

export type LocalAgentRerankFallbackFn = <T extends RerankItem>(
  user: { id?: string; llmSettings?: unknown },
  query: string,
  items: T[],
  opts: { maxCandidates?: number; timeoutMs?: number },
) => Promise<RerankResult<T>>;

let localAgentRerankFallback: LocalAgentRerankFallbackFn | null = null;

export function registerLocalAgentRerankFallback(fn: LocalAgentRerankFallbackFn | null): void {
  localAgentRerankFallback = fn;
}

export function attachRerankUser<T extends object>(settings: T, user?: { id?: string; llmSettings?: unknown } | null): T {
  if (!user || !Object.isExtensible(settings)) return settings;
  Object.defineProperty(settings, RERANK_USER_SYM, {
    value: user,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return settings;
}

export function getAttachedRerankUser(settings: object): { id?: string; llmSettings?: unknown } | null {
  const u = (settings as Record<symbol, unknown>)[RERANK_USER_SYM];
  return u && typeof u === "object" ? (u as { id?: string; llmSettings?: unknown }) : null;
}

export function markUserCustomRerank<T extends object>(settings: T): T {
  userCustomRerankSettings.add(settings);
  if (Object.isExtensible(settings) && !(USER_CUSTOM_RERANK_SYM in settings)) {
    Object.defineProperty(settings, USER_CUSTOM_RERANK_SYM, {
      value: true,
      enumerable: true,
      configurable: true,
      writable: false,
    });
  }
  return settings;
}

export function isUserCustomRerank(settings: object): boolean {
  if (userCustomRerankSettings.has(settings)) return true;
  return (settings as Record<symbol, unknown>)[USER_CUSTOM_RERANK_SYM] === true;
}

export function withRerankTimeout<T extends Pick<Settings, "rerankTimeoutMs">>(settings: T, timeoutMs: number): T {
  const clamped = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.trunc(timeoutMs)) : settings.rerankTimeoutMs;
  const copy = { ...settings, rerankTimeoutMs: clamped };
  const withFlag = isUserCustomRerank(settings) ? markUserCustomRerank(copy) : copy;
  const attachedUser = getAttachedRerankUser(settings);
  return attachedUser ? attachRerankUser(withFlag, attachedUser) : withFlag;
}

export const RERANK_MAX_DOC_CHARS = 2400;
export const RERANK_COOLDOWN_SEC = 60;
export const RERANK_FAILURE_THRESHOLD = 3;
export const RERANK_SHORT_TIMEOUT_MS = 5_000;
const RERANK_COOLDOWN_STEPS_MS = [10_000, 30_000, 60_000, 120_000] as const;
const MAX_COOLDOWN_ENTRIES = 256;

interface RerankBreakerState {
  consecutiveFailures: number;
  cooldownUntil: number;
  trippedCount: number;
}

const breakerByEndpoint = new Map<string, RerankBreakerState>();

export function resetRerankState(): void {
  breakerByEndpoint.clear();
}

export function getRerankBreakerStateForTests(endpoint: string): Readonly<RerankBreakerState> | null {
  const st = breakerByEndpoint.get(endpoint);
  return st ? { ...st } : null;
}

function getOrCreateBreaker(endpoint: string): RerankBreakerState {
  let state = breakerByEndpoint.get(endpoint);
  if (!state) {
    if (breakerByEndpoint.size >= MAX_COOLDOWN_ENTRIES) {
      const first = breakerByEndpoint.keys().next().value;
      if (first !== undefined) breakerByEndpoint.delete(first);
    }
    state = { consecutiveFailures: 0, cooldownUntil: 0, trippedCount: 0 };
    breakerByEndpoint.set(endpoint, state);
  }
  return state;
}

function setRateLimitCooldown(endpoint: string, untilMs: number): void {
  const state = getOrCreateBreaker(endpoint);
  state.cooldownUntil = Math.max(state.cooldownUntil, untilMs);
}

function recordRerankTransientFailure(endpoint: string): void {
  const state = getOrCreateBreaker(endpoint);
  state.consecutiveFailures += 1;
  if (state.consecutiveFailures >= RERANK_FAILURE_THRESHOLD) {
    state.trippedCount += 1;
    const stepIdx = Math.min(state.trippedCount - 1, RERANK_COOLDOWN_STEPS_MS.length - 1);
    const durationMs = RERANK_COOLDOWN_STEPS_MS[stepIdx]!;
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + durationMs);
  }
}

function recordRerankSuccess(endpoint: string): void {
  breakerByEndpoint.delete(endpoint);
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * Resolve effective rerank settings for a given user:
 * if the user explicitly enabled personal rerank settings in `users.llm_settings.rerank`,
 * those override server-level `MEMENTO_RERANK_*`; otherwise fall back to server defaults.
 */
export function resolveUserRerankSettings(
  settings: Settings,
  user?: { id?: string; llmSettings?: unknown } | null,
): Settings {
  const raw = user?.llmSettings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return settings;
  const revealed = revealLlmSettings(raw as Record<string, unknown>, settings);
  const rr = revealed.rerank;
  if (!rr || typeof rr !== "object" || Array.isArray(rr)) return settings;
  const rec = rr as Record<string, unknown>;
  if (rec.enabled !== true) return settings;
  const provider = String(rec.provider ?? "").trim().toLowerCase();
  const apiUrl = provider === "local_agent"
    ? LOCAL_AGENT_RERANK_URL
    : String(rec.api_url ?? "").trim().replace(/\/+$/, "");
  if (!apiUrl) return settings;
  if (!isLocalAgentRerankUrl(apiUrl) && modelEndpointViolation({ rerank_api_url: apiUrl }, settings)) return settings;

  const rawTimeout = Number(rec.timeout_ms);
  const rawCandidates = Number(rec.candidates);
  const resolved = markUserCustomRerank({
    ...settings,
    rerankEnabled: true,
    rerankApiUrl: apiUrl,
    rerankApiKey: isLocalAgentRerankUrl(apiUrl) ? "" : String(rec.api_key ?? "").trim(),
    rerankModel: String(rec.model ?? "").trim() || (isLocalAgentRerankUrl(apiUrl) ? "auto" : settings.rerankModel),
    rerankTimeoutMs: Number.isFinite(rawTimeout) ? Math.max(500, Math.min(30_000, Math.trunc(rawTimeout))) : settings.rerankTimeoutMs,
    rerankCandidates: Number.isFinite(rawCandidates) ? Math.max(5, Math.min(100, Math.trunc(rawCandidates))) : settings.rerankCandidates,
  });
  return attachRerankUser(resolved, user);
}

export function isRerankConfigured(settings: Pick<Settings, "rerankEnabled" | "rerankApiUrl">): boolean {
  return Boolean(settings.rerankEnabled && settings.rerankApiUrl.trim());
}

export function resolveRerankEndpoint(apiUrl: string): string {
  const clean = apiUrl.trim().replace(/\/+$/, "");
  if (!clean) return "";
  if (isLocalAgentRerankUrl(clean)) return LOCAL_AGENT_RERANK_URL;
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
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    respectCooldown?: boolean;
  } = {},
): Promise<RerankResult<T>> {
  const cleanQ = query.trim();
  if (!isRerankConfigured(settings) || !cleanQ || items.length <= 1) {
    return { items, scores: new Map(), used: false, degraded: false };
  }

  if (isLocalAgentRerankUrl(settings.rerankApiUrl)) {
    const attachedUser = getAttachedRerankUser(settings);
    if (!attachedUser || !localAgentRerankFallback) {
      return { items, scores: new Map(), used: false, degraded: true };
    }
    const effectiveTimeoutMs =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.max(4_000, Math.trunc(opts.timeoutMs))
        : Math.max(8_000, settings.rerankTimeoutMs);
    try {
      return await localAgentRerankFallback(attachedUser, cleanQ, items, {
        maxCandidates: opts.maxCandidates ?? settings.rerankCandidates,
        timeoutMs: effectiveTimeoutMs,
      });
    } catch (err) {
      logServerDiagIfUnexpected("rerank.localAgentFallback", err);
      return { items, scores: new Map(), used: false, degraded: true };
    }
  }

  const endpoint = resolveRerankEndpoint(settings.rerankApiUrl);
  if (!endpoint) return { items, scores: new Map(), used: false, degraded: false };

  const respectCooldown = opts.respectCooldown ?? !process.env.VITEST;
  if (respectCooldown && Date.now() < (breakerByEndpoint.get(endpoint)?.cooldownUntil ?? 0)) {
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

  const effectiveTimeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.max(1, Math.trunc(opts.timeoutMs))
      : settings.rerankTimeoutMs;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), effectiveTimeoutMs);
  timer.unref?.();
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
      setRateLimitCooldown(endpoint, Date.now() + parseRetryAfterSec(resp.headers.get("retry-after")) * 1000);
      return { items, scores: new Map(), used: false, degraded: true };
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("rerank.rerankPassages.L202", diagErr); });
      // Never trip global cooldown on HTTP 4xx errors; only count 5xx toward the consecutive breaker.
      if (resp.status >= 500) recordRerankTransientFailure(endpoint);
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
    recordRerankSuccess(endpoint);
    return { items: out, scores, used: true, degraded: false };
  } catch (err) {
    const isShortTimeoutAbort =
      (ctrl.signal.aborted || isAbortOrTimeoutError(err)) && effectiveTimeoutMs < RERANK_SHORT_TIMEOUT_MS;
    if (!(err instanceof SsrfBlockedError) && !isShortTimeoutAbort) {
      recordRerankTransientFailure(endpoint);
    }
    return { items, scores: new Map(), used: false, degraded: true };
  } finally {
    clearTimeout(timer);
  }
}
