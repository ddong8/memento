// Document embeddings, query vector cache & HNSW semantic search (server/server/services/embedding_service.py).
import { createHash, randomUUID } from "node:crypto";

import { and, asc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix, cacheGet, cacheSet } from "../cache";
import type { Settings } from "../config";
import type { Db } from "../db/client";
import { conversationMessages, documentEmbeddings, documents, machines, projects, users } from "../db/pulled/schema";
import { pgToIso } from "../pytime";
import { CACHE_KEY_PREFIXES } from "./cache-keys";
import { cluster } from "./cluster";
import { isExplicitlyAllowedModelHost, modelEndpointViolation } from "./enterprise-policy";
import { metrics } from "./metrics";
import { isStandaloneMode, safeFetch, SsrfBlockedError } from "./safe-fetch";
import { revealLlmSettings } from "./secret-box";
import { logServerDiagIfUnexpected } from "../diag-log";

const userCustomEmbeddingSettings = new WeakSet<object>();
// Enumerable Symbol survives shallow object spread (`{ ...settings }`) and `Object.assign`,
// while remaining invisible to `Object.keys`, `for..in`, and `JSON.stringify`.
const USER_CUSTOM_EMBEDDING_SYM = Symbol("memento.userCustomEmbedding");

export function markUserCustomEmbedding<T extends object>(settings: T): T {
  userCustomEmbeddingSettings.add(settings);
  if (Object.isExtensible(settings) && !(USER_CUSTOM_EMBEDDING_SYM in settings)) {
    Object.defineProperty(settings, USER_CUSTOM_EMBEDDING_SYM, {
      value: true,
      enumerable: true,
      configurable: true,
      writable: false,
    });
  }
  return settings;
}

export function isUserCustomEmbedding(settings: object): boolean {
  if (userCustomEmbeddingSettings.has(settings)) return true;
  return (settings as Record<symbol, unknown>)[USER_CUSTOM_EMBEDDING_SYM] === true;
}

export const CHUNK_SIZE = 2000;
export const CHUNK_OVERLAP = 200;
export const MAX_CHUNKS = 20_000;
export const EMBED_CATEGORIES = ["conversation", "memory", "learning", "plan", "identity", "note", "notes", "skill", "document"] as const;
export const QUIET_SECONDS = 300;
export const MAX_WAIT_SECONDS = 1800;
export const SLICE = 128;
export const MAX_BACKOFF_MINUTES = 360;
export const HNSW_EF_PER_ROW = 5;
export const CHUNK_COUNT_PENALTY = 0.005;
export const POOL_MIN = 200;
export const POOL_PER_DOC = 20;
export const POOL_MAX = 1000;
export const EMBEDDING_INDEX_DIM = 1024;

export const QUERY_L1_CACHE_MAX_SIZE = 256;
export const QUERY_L1_CACHE_TTL_MS = 60_000;
export const EMBED_FAILURE_THRESHOLD = 3;
export const EMBED_SHORT_TIMEOUT_MS = 5_000;
export const EMBED_RETRY_MIN_TIMEOUT_MS = 10_000;
export const EMBED_RETRY_DELAY_MS = 250;
export const STANDARD_QUERY_EMBED_TIMEOUT_SEC = 30;
const EMBED_COOLDOWN_STEPS_MS = [10_000, 30_000, 60_000, 120_000] as const;
const QUERY_REDIS_TTL = 3 * 86400;
const SINGLE_QUERY_MAX_CHARS = 2000;
const ENDPOINT_COOLDOWN_MAX = 256;
const DIMENSIONS_CAPABLE_MODEL_RE = /(?:text-embedding-[34]|text-embedding-v[34])/i;

interface QueryEmbedCacheEntry {
  vec: number[];
  expiresAt: number;
}

interface EndpointBreakerState {
  consecutiveFailures: number;
  cooldownUntil: number;
  trippedCount: number;
}

const queryEmbedCache = new Map<string, QueryEmbedCacheEntry>();
const queryEmbedInflight = new Map<string, Promise<number[] | null>>();
const endpointBreaker = new Map<string, EndpointBreakerState>();

export function clearQueryEmbedCacheForTests(): void {
  queryEmbedCache.clear();
  queryEmbedInflight.clear();
  endpointBreaker.clear();
}

export function getQueryEmbedCacheSizeForTests(): number {
  return queryEmbedCache.size;
}

export function getEmbeddingBreakerStateForTests(
  settings: Pick<Settings, "embeddingProvider" | "embeddingApiUrl" | "embeddingServerUrl" | "embeddingModel">,
): Readonly<EndpointBreakerState> | null {
  const st = endpointBreaker.get(embeddingEndpointKey(settings));
  return st ? { ...st } : null;
}

function embeddingEndpointKey(settings: Pick<Settings, "embeddingProvider" | "embeddingApiUrl" | "embeddingServerUrl" | "embeddingModel">): string {
  return settings.embeddingProvider === "openai"
    ? `openai:${settings.embeddingApiUrl}:${settings.embeddingModel}`
    : `local:${settings.embeddingServerUrl}`;
}

export class EmbeddingHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "EmbeddingHttpError";
  }
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function isEndpointInCooldown(key: string, respectCooldown: boolean): boolean {
  if (!respectCooldown) return false;
  return (endpointBreaker.get(key)?.cooldownUntil ?? 0) > Date.now();
}

function recordEndpointSuccess(key: string): void {
  endpointBreaker.delete(key);
}

function shouldTripEmbeddingBreaker(err: unknown, timeoutMs: number): boolean {
  if (err instanceof SsrfBlockedError) return false;
  if (err instanceof EmbeddingRateLimited) return false;
  if (err instanceof EmbeddingHttpError) {
    // Never trip global cooldown on HTTP 4xx errors; only 5xx indicates upstream outage.
    return err.status >= 500;
  }
  if (isAbortOrTimeoutError(err) && timeoutMs < EMBED_SHORT_TIMEOUT_MS) {
    // Aggressive caller-supplied short timeout must never blackhole the shared endpoint.
    return false;
  }
  // Parse status from generic HTTP error messages if any wrapper re-threw
  if (err instanceof Error) {
    const m = /HTTP (\d{3})/.exec(err.message);
    if (m) {
      const code = Number(m[1]);
      if (code >= 400 && code < 500) return false;
    }
  }
  return true;
}

function recordEndpointFailure(key: string, err: unknown, timeoutMs: number): void {
  if (!shouldTripEmbeddingBreaker(err, timeoutMs)) return;
  let state = endpointBreaker.get(key);
  if (!state) {
    if (endpointBreaker.size >= ENDPOINT_COOLDOWN_MAX) {
      const first = endpointBreaker.keys().next().value;
      if (first !== undefined) endpointBreaker.delete(first);
    }
    state = { consecutiveFailures: 0, cooldownUntil: 0, trippedCount: 0 };
    endpointBreaker.set(key, state);
  }
  state.consecutiveFailures += 1;
  if (state.consecutiveFailures >= EMBED_FAILURE_THRESHOLD) {
    state.trippedCount += 1;
    const stepIdx = Math.min(state.trippedCount - 1, EMBED_COOLDOWN_STEPS_MS.length - 1);
    const durationMs = EMBED_COOLDOWN_STEPS_MS[stepIdx]!;
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + durationMs);
  }
}

function isTransientRetryableEmbedError(err: unknown): boolean {
  if (err instanceof SsrfBlockedError) return false;
  if (err instanceof EmbeddingRateLimited) return false;
  if (err instanceof EmbeddingHttpError) {
    return err.status === 502 || err.status === 503 || err.status === 504;
  }
  if (isAbortOrTimeoutError(err)) return false;
  // Network / socket / fetch errors are transient and safe to retry once on long budgets.
  return true;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function awaitWithCallerTimeout<T>(promise: Promise<T | null>, timeoutMs: number): Promise<T | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      },
    );
  });
}

/**
 * Resolve effective embedding settings for a user:
 * when `users.llm_settings.embedding.enabled` is true with a valid URL, use that personal config;
 * otherwise fall back to server-level `MEMENTO_EMBEDDING_*`.
 */
export function resolveUserEmbeddingSettings(
  settings: Settings,
  user?: { llmSettings?: unknown } | null,
): Settings {
  const raw = user?.llmSettings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return settings;
  const revealed = revealLlmSettings(raw as Record<string, unknown>, settings);
  const emb = revealed.embedding;
  if (!emb || typeof emb !== "object" || Array.isArray(emb)) return settings;
  const rec = emb as Record<string, unknown>;
  if (rec.enabled !== true) return settings;
  const apiUrl = String(rec.api_url ?? "").trim().replace(/\/+$/, "");
  if (!apiUrl) return settings;
  if (modelEndpointViolation({ embedding_api_url: apiUrl }, settings)) return settings;

  const mode = String(rec.api_mode ?? "openai").trim().toLowerCase() === "local" ? "local" : "openai";
  if (mode === "local") {
    return markUserCustomEmbedding({
      ...settings,
      embeddingProvider: "local",
      embeddingServerUrl: apiUrl,
      embeddingAuthToken: String(rec.api_key ?? "").trim() || settings.embeddingAuthToken,
      embeddingModel: String(rec.model ?? "").trim() || settings.embeddingModel,
    });
  }
  return markUserCustomEmbedding({
    ...settings,
    embeddingProvider: "openai",
    embeddingApiUrl: apiUrl,
    embeddingApiKey: String(rec.api_key ?? "").trim(),
    embeddingModel: String(rec.model ?? "").trim() || "BAAI/bge-m3",
  });
}

export class EmbeddingRateLimited extends Error {
  constructor(readonly retryAfter: string = "") {
    super(`Embedding rate limited${retryAfter ? `: retry-after=${retryAfter}` : ""}`);
  }
}

export interface DocumentHit {
  documentId: string;
  chunkId: string;
  similarity: number;
}

export interface ChunkHit {
  documentId: string;
  chunkId: string;
  chunkIndex: number;
  similarity: number;
}

export function chunkText(text: string, chunkChars = CHUNK_SIZE, overlapChars = CHUNK_OVERLAP): string[] {
  if (text.length <= chunkChars) return [text];
  const chunks: string[] = [];
  let start = 0;
  const seps = ["\n\n", "\n", ". ", "。", "；"];
  while (start < text.length) {
    let end = start + chunkChars;
    if (end < text.length) {
      const minPos = start + Math.floor(chunkChars / 2);
      for (const sep of seps) {
        const sub = text.slice(minPos, end);
        const rel = sub.lastIndexOf(sep);
        if (rel !== -1) {
          end = minPos + rel + sep.length;
          break;
        }
      }
    }
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = end - overlapChars;
  }
  return chunks.filter((c) => c.length > 50);
}

export function changedChunks(chunks: string[], stored: Map<number, string>): number[] {
  const out: number[] = [];
  for (let i = 0; i < chunks.length; i++) {
    if (stored.get(i) !== chunks[i]) out.push(i);
  }
  return out;
}

export function retryDelayMinutes(attempts: number): number {
  return Math.min(2 ** Math.min(Math.max(attempts, 1), 12), MAX_BACKOFF_MINUTES);
}

function normalizeVec(vec: number[]): number[] {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum) || 1.0;
  return vec.map((x) => x / norm);
}

export function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(",")}]`;
}

export function normalizeEmbeddingQueryText(q: string): string {
  return q.trim().replace(/\s+/g, " ");
}

function embeddingBaseUrl(
  settings: Pick<Settings, "embeddingProvider" | "embeddingApiUrl" | "embeddingServerUrl">,
): string {
  const raw = settings.embeddingProvider === "openai" ? settings.embeddingApiUrl : settings.embeddingServerUrl;
  return (raw || "").trim().replace(/\/+$/, "");
}

function memCacheKey(
  settings: Pick<Settings, "embeddingProvider" | "embeddingModel" | "embeddingApiUrl" | "embeddingServerUrl">,
  normalizedQuery: string,
): string {
  return `${settings.embeddingProvider}\0${settings.embeddingModel}\0${embeddingBaseUrl(settings)}\0${normalizedQuery}`;
}

function queryCacheKey(
  settings: Pick<Settings, "embeddingProvider" | "embeddingModel" | "embeddingApiUrl" | "embeddingServerUrl">,
  normalizedQuery: string,
): string {
  const h = createHash("sha1").update(memCacheKey(settings, normalizedQuery), "utf8").digest("hex");
  return `emb:q:v2:${settings.embeddingModel}:${h}`;
}

function l1GetQuery(key: string, now = Date.now()): number[] | null {
  const hit = queryEmbedCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    queryEmbedCache.delete(key);
    return null;
  }
  // Touch LRU recency order
  queryEmbedCache.delete(key);
  queryEmbedCache.set(key, hit);
  return [...hit.vec];
}

function rememberQuery(key: string, vec: number[], now = Date.now()): void {
  if (!vec.length) return;
  queryEmbedCache.delete(key);
  if (queryEmbedCache.size >= QUERY_L1_CACHE_MAX_SIZE) {
    for (const [k, entry] of queryEmbedCache) {
      if (entry.expiresAt <= now) queryEmbedCache.delete(k);
    }
    while (queryEmbedCache.size >= QUERY_L1_CACHE_MAX_SIZE) {
      const oldest = queryEmbedCache.keys().next().value;
      if (oldest === undefined) break;
      queryEmbedCache.delete(oldest);
    }
  }
  queryEmbedCache.set(key, { vec: [...vec], expiresAt: now + QUERY_L1_CACHE_TTL_MS });
}

async function cachedQueryVector(redis: Redis | null, settings: Settings, normalizedQuery: string): Promise<number[] | null> {
  const mk = memCacheKey(settings, normalizedQuery);
  const hit = l1GetQuery(mk);
  if (hit) return hit;
  if (!redis) return null;
  const packed = await cacheGet(redis, queryCacheKey(settings, normalizedQuery), 15);
  if (typeof packed !== "string") return null;
  try {
    const raw = Buffer.from(packed, "base64");
    const expectedDim = settings.embeddingDim || EMBEDDING_INDEX_DIM;
    if (raw.length !== expectedDim * 4) return null;
    const vec: number[] = new Array(expectedDim);
    for (let i = 0; i < expectedDim; i++) vec[i] = raw.readFloatLE(i * 4);
    rememberQuery(mk, vec);
    return [...vec];
  } catch (diagErr) {
    logServerDiagIfUnexpected("embedding.cachedQueryVector.decode", diagErr);
    return null;
  }
}

async function storeQueryVector(redis: Redis | null, settings: Settings, normalizedQuery: string, vec: number[]): Promise<void> {
  if (!vec.length) return;
  rememberQuery(memCacheKey(settings, normalizedQuery), vec);
  if (!redis) return;
  const buf = Buffer.allocUnsafe(vec.length * 4);
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i]!, i * 4);
  await cacheSet(redis, queryCacheKey(settings, normalizedQuery), buf.toString("base64"), QUERY_REDIS_TTL);
}

async function embedBatchOnce(settings: Settings, batch: string[], timeoutMs: number): Promise<number[][]> {
  const started = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  const userCustom = isUserCustomEmbedding(settings);
  try {
    if (settings.embeddingProvider === "openai") {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (settings.embeddingApiKey.trim()) headers.authorization = `Bearer ${settings.embeddingApiKey.trim()}`;
      const body: Record<string, unknown> = { model: settings.embeddingModel, input: batch, encoding_format: "float" };
      if (DIMENSIONS_CAPABLE_MODEL_RE.test(settings.embeddingModel)) body.dimensions = settings.embeddingDim;
      const endpoint = /\/embeddings$/i.test(settings.embeddingApiUrl)
        ? settings.embeddingApiUrl
        : `${settings.embeddingApiUrl}/embeddings`;
      const allowPrivate = !userCustom || isStandaloneMode(settings) || isExplicitlyAllowedModelHost(endpoint, settings);
      const resp = await safeFetch(
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: ctrl.signal,
        },
        { allowPrivate, rejectRedirects: userCustom },
      );
      if (resp.status === 429) {
        await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("embedding.embedBatch.L238", diagErr); });
        throw new EmbeddingRateLimited(resp.headers.get("retry-after") ?? "");
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("embedding.embedBatch.L242", diagErr); });
        throw new EmbeddingHttpError(resp.status, `Embedding API HTTP ${resp.status}`);
      }
      const json = (await resp.json()) as { data?: { index?: number; embedding: number[] }[] };
      const data = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      metrics.recordEmbeddingCall(performance.now() - started, true);
      return data.map((d) => d.embedding);
    }
    const endpoint = /\/embed$/i.test(settings.embeddingServerUrl)
      ? settings.embeddingServerUrl
      : `${settings.embeddingServerUrl}/embed`;
    const allowPrivate = !userCustom || isStandaloneMode(settings) || isExplicitlyAllowedModelHost(endpoint, settings);
    const localHeaders: Record<string, string> = { "content-type": "application/json" };
    const authToken = (settings.embeddingAuthToken || "").trim();
    if (authToken) localHeaders.authorization = `Bearer ${authToken}`;
    const resp = await safeFetch(
      endpoint,
      {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ texts: batch }),
        signal: ctrl.signal,
      },
      { allowPrivate, rejectRedirects: userCustom },
    );
    if (resp.status === 429) {
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("embedding.embedBatch.L265", diagErr); });
      throw new EmbeddingRateLimited(resp.headers.get("retry-after") ?? "");
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("embedding.embedBatch.L265", diagErr); });
      throw new EmbeddingHttpError(resp.status, `Embedding server HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as { embeddings?: number[][] };
    metrics.recordEmbeddingCall(performance.now() - started, true);
    return json.embeddings ?? [];
  } catch (err) {
    metrics.recordEmbeddingCall(performance.now() - started, false);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function embedBatch(settings: Settings, batch: string[], timeoutMs: number): Promise<number[][]> {
  const deadline = performance.now() + timeoutMs;
  try {
    return await embedBatchOnce(settings, batch, timeoutMs);
  } catch (err) {
    // For long-timeout requests (>= 10s), perform 1 short retry on transient 502/503/504 or network errors.
    if (timeoutMs < EMBED_RETRY_MIN_TIMEOUT_MS || !isTransientRetryableEmbedError(err)) {
      throw err;
    }
    const remainingBeforeWait = deadline - performance.now();
    if (remainingBeforeWait <= EMBED_RETRY_DELAY_MS + 1000) {
      throw err;
    }
    await sleepMs(EMBED_RETRY_DELAY_MS);
    const remaining = Math.max(1000, Math.floor(deadline - performance.now()));
    return embedBatchOnce(settings, batch, remaining);
  }
}

export async function embedTexts(settings: Settings, texts: string[], timeoutSec = 120): Promise<number[][]> {
  if (!texts.length) return [];
  const batchSize = settings.embeddingProvider === "openai" ? 16 : 10;
  const batches: string[][] = [];
  for (let i = 0; i < texts.length; i += batchSize) batches.push(texts.slice(i, i + batchSize));
  const timeoutMs = timeoutSec * 1000;
  if (batches.length === 1) {
    const vecs = await embedBatch(settings, batches[0]!, timeoutMs);
    if (vecs.length !== batches[0]!.length) throw new Error(`got ${vecs.length} vectors for ${batches[0]!.length} texts`);
    return vecs.map(normalizeVec);
  }
  const results: number[][][] = new Array(batches.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, batches.length) }, async () => {
    while (cursor < batches.length) {
      const idx = cursor++;
      const b = batches[idx]!;
      const vecs = await embedBatch(settings, b, timeoutMs);
      if (vecs.length !== b.length) throw new Error(`got ${vecs.length} vectors for ${b.length} texts`);
      results[idx] = vecs.map(normalizeVec);
    }
  });
  await Promise.all(workers);
  return results.flat();
}

export function isEmbeddingConfigured(settings: Settings): boolean {
  if (settings.embeddingProvider === "openai") {
    return Boolean(settings.embeddingApiUrl);
  }
  return Boolean(settings.embeddingServerUrl);
}

export async function embedQuery(
  settings: Settings,
  redis: Redis | null,
  text: string,
  timeoutSec = 30,
  opts?: { respectCooldown?: boolean },
): Promise<number[] | null> {
  const vecs = await callEmbeddingServer(settings, redis, [text], timeoutSec, opts);
  return vecs?.[0] ?? null;
}

export async function callEmbeddingServer(
  settings: Settings,
  redis: Redis | null,
  texts: string[],
  timeoutSec = 120,
  opts?: { respectCooldown?: boolean },
): Promise<number[][] | null> {
  if (!isEmbeddingConfigured(settings)) return null;
  const respectCooldown = opts?.respectCooldown ?? !process.env.VITEST;
  const singleRaw = texts.length === 1 ? texts[0]! : "";
  const normSingle = texts.length === 1 && singleRaw.length <= SINGLE_QUERY_MAX_CHARS ? normalizeEmbeddingQueryText(singleRaw) : "";
  const isSingleQuery = Boolean(normSingle);

  if (isSingleQuery) {
    const cached = await cachedQueryVector(redis, settings, normSingle);
    if (cached) return [cached];

    const mk = memCacheKey(settings, normSingle);
    const callerTimeoutMs = timeoutSec * 1000;
    const inflight = queryEmbedInflight.get(mk);
    if (inflight) {
      const shared = await awaitWithCallerTimeout(inflight, callerTimeoutMs);
      return shared ? [[...shared]] : null;
    }

    const epKey = embeddingEndpointKey(settings);
    if (isEndpointInCooldown(epKey, respectCooldown)) {
      return null;
    }

    // Run the shared upstream fetch with a standard upstream timeout so an aggressive
    // short-timeout caller (e.g. 3s mind_resonance) cannot abort a concurrent 30s /api/search call;
    // each caller enforces its own budget independently via Promise.race.
    const upstreamTimeoutSec = Math.max(STANDARD_QUERY_EMBED_TIMEOUT_SEC, timeoutSec);
    const upstreamTimeoutMs = upstreamTimeoutSec * 1000;

    const reqPromise: Promise<number[] | null> = (async (): Promise<number[] | null> => {
      try {
        const vecs = await embedTexts(settings, [normSingle], upstreamTimeoutSec);
        const vec = vecs[0];
        if (!vec || !vec.length || vec.length !== settings.embeddingDim) {
          return null;
        }
        recordEndpointSuccess(epKey);
        await storeQueryVector(redis, settings, normSingle, vec);
        return vec;
      } catch (err) {
        recordEndpointFailure(epKey, err, upstreamTimeoutMs);
        return null;
      }
    })().finally(() => {
      if (queryEmbedInflight.get(mk) === reqPromise) {
        queryEmbedInflight.delete(mk);
      }
    });

    queryEmbedInflight.set(mk, reqPromise);
    const vec = await awaitWithCallerTimeout(reqPromise, callerTimeoutMs);
    return vec ? [[...vec]] : null;
  }

  const epKey = embeddingEndpointKey(settings);
  if (isEndpointInCooldown(epKey, respectCooldown)) {
    return null;
  }
  const timeoutMs = timeoutSec * 1000;
  try {
    const vecs = await embedTexts(settings, texts, timeoutSec);
    if (vecs[0] && vecs[0].length !== settings.embeddingDim) {
      return null;
    }
    recordEndpointSuccess(epKey);
    return vecs;
  } catch (err) {
    recordEndpointFailure(epKey, err, timeoutMs);
    return null;
  }
}

export function poolSize(want: number): number {
  return Math.min(POOL_MAX, Math.max(POOL_MIN, want * POOL_PER_DOC));
}

export function rankChunkPool(
  pool: { documentId: string; chunkId: string; dist: number }[],
  counts: Map<string, number>,
  want: number,
): DocumentHit[] {
  const best = new Map<string, DocumentHit>();
  for (const row of pool) {
    const sim = Math.max(0.0, 1.0 - Number(row.dist));
    const prev = best.get(row.documentId);
    if (!prev || sim > prev.similarity) {
      best.set(row.documentId, { documentId: row.documentId, chunkId: row.chunkId, similarity: sim });
    }
  }
  const score = (h: DocumentHit) => h.similarity - CHUNK_COUNT_PENALTY * Math.log(Math.max(1, counts.get(h.documentId) ?? 1));
  return [...best.values()].sort((a, b) => score(b) - score(a)).slice(0, want);
}

/**
 * Rank chunk-level semantic hits without collapsing every document to a single chunk.
 * Applies the same long-document hub penalty as `rankChunkPool` and caps chunks per document
 * so one massive conversation cannot monopolize the whole candidate pool.
 */
export function rankChunkPassages(
  pool: { documentId: string; chunkId: string; chunkIndex: number; dist: number }[],
  counts: Map<string, number>,
  want: number,
  maxPerDoc = 3,
): ChunkHit[] {
  const seenChunk = new Set<string>();
  const scored: { hit: ChunkHit; score: number }[] = [];
  for (const row of pool) {
    if (seenChunk.has(row.chunkId)) continue;
    seenChunk.add(row.chunkId);
    const sim = Math.max(0.0, 1.0 - Number(row.dist));
    const penalty = CHUNK_COUNT_PENALTY * Math.log(Math.max(1, counts.get(row.documentId) ?? 1));
    scored.push({
      hit: { documentId: row.documentId, chunkId: row.chunkId, chunkIndex: row.chunkIndex, similarity: sim },
      score: sim - penalty,
    });
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.hit.chunkIndex - b.hit.chunkIndex));
  const perDoc = new Map<string, number>();
  const out: ChunkHit[] = [];
  const cap = Math.max(1, maxPerDoc);
  for (const { hit } of scored) {
    const used = perDoc.get(hit.documentId) ?? 0;
    if (used >= cap) continue;
    perDoc.set(hit.documentId, used + 1);
    out.push(hit);
    if (out.length >= want) break;
  }
  return out;
}

export async function widenHnswScan(db: Db, rows: number): Promise<void> {
  const ef = Math.max(40, Math.min(Math.trunc(rows) * HNSW_EF_PER_ROW, 1000));
  await db.execute(sql.raw(`SET LOCAL hnsw.ef_search = ${ef}`));
  await db.execute(sql.raw(`SET LOCAL hnsw.iterative_scan = strict_order`));
}

export async function chunkCounts(db: Db, documentIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!documentIds.length) return out;
  const docIdsLit = `{${documentIds.join(",")}}`;
  const rows = (await db.execute(sql`
    SELECT d.id, (
      SELECT de.chunk_index FROM document_embeddings de
      WHERE de.document_id = d.id ORDER BY de.chunk_index DESC LIMIT 1
    ) AS last_idx
    FROM documents d WHERE d.id = ANY(${docIdsLit}::uuid[])
  `)) as unknown as { id: string; last_idx: number | null }[];
  for (const r of rows) out.set(String(r.id), Number(r.last_idx ?? 0) + 1);
  return out;
}

export async function chunkTexts(db: Db, chunkIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!chunkIds.length) return out;
  const rows = await db
    .select({ id: documentEmbeddings.id, chunkText: documentEmbeddings.chunkText })
    .from(documentEmbeddings)
    .where(inArray(documentEmbeddings.id, chunkIds));
  for (const r of rows) out.set(r.id, r.chunkText);
  return out;
}

export async function semanticDocumentHits(
  db: Db,
  qvec: number[],
  want: number,
  opts: { mids?: string[] | null; tool?: string | null; category?: string | null; days?: number | null } = {},
): Promise<DocumentHit[]> {
  const size = poolSize(want);
  const vecLit = toVectorLiteral(qvec);
  const conds: SQL[] = [];
  const needJoin = Boolean(opts.tool || opts.category || opts.days || opts.mids !== null && opts.mids !== undefined);
  if (opts.tool) conds.push(sql`d.tool_id = ${opts.tool}`);
  if (opts.category) conds.push(sql`d.category = ${opts.category}`);
  if (opts.days) {
    const cutoff = new Date(Date.now() - opts.days * 86400_000).toISOString();
    conds.push(sql`coalesce(d.source_modified_at, d.synced_at) >= ${cutoff}::timestamptz`);
  }
  if (opts.mids !== null && opts.mids !== undefined) {
    if (!opts.mids.length) return [];
    const midsLit = `{${opts.mids.join(",")}}`;
    conds.push(sql`d.machine_id = ANY(${midsLit}::uuid[])`);
  }
  const joinSql = needJoin ? sql`JOIN documents d ON de.document_id = d.id` : sql``;
  const whereSql = conds.length ? sql`WHERE ${sql.join(conds, sql` AND `)}` : sql``;

  const pool = await db.transaction(async (tx) => {
    await widenHnswScan(tx as unknown as Db, size);
    const rows = (await tx.execute(sql`
      SELECT de.document_id, de.id AS chunk_id,
             (de.embedding <=> ${vecLit}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))})) AS dist
      FROM document_embeddings de
      ${joinSql}
      ${whereSql}
      ORDER BY (de.embedding <=> ${vecLit}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))})) ASC
      LIMIT ${size}
    `)) as unknown as { document_id: string; chunk_id: string; dist: number }[];
    return rows.map((r) => ({ documentId: String(r.document_id), chunkId: String(r.chunk_id), dist: Number(r.dist) }));
  });
  if (!pool.length) return [];
  const docIds = [...new Set(pool.map((r) => r.documentId))];
  const counts = await chunkCounts(db, docIds);
  return rankChunkPool(pool, counts, want);
}

export async function semanticChunkHits(
  db: Db,
  qvec: number[],
  want: number,
  opts: { mids?: string[] | null; tool?: string | null; category?: string | null; days?: number | null; maxPerDoc?: number; docWant?: number } = {},
): Promise<{ chunks: ChunkHit[]; docHits: DocumentHit[] }> {
  const docWant = Math.max(opts.docWant ?? 10, 10);
  const size = poolSize(Math.max(want, docWant));
  const vecLit = toVectorLiteral(qvec);
  const conds: SQL[] = [];
  const needJoin = Boolean(opts.tool || opts.category || opts.days || (opts.mids !== null && opts.mids !== undefined));
  if (opts.tool) conds.push(sql`d.tool_id = ${opts.tool}`);
  if (opts.category) conds.push(sql`d.category = ${opts.category}`);
  if (opts.days) {
    const cutoff = new Date(Date.now() - opts.days * 86400_000).toISOString();
    conds.push(sql`coalesce(d.source_modified_at, d.synced_at) >= ${cutoff}::timestamptz`);
  }
  if (opts.mids !== null && opts.mids !== undefined) {
    if (!opts.mids.length) return { chunks: [], docHits: [] };
    const midsLit = `{${opts.mids.join(",")}}`;
    conds.push(sql`d.machine_id = ANY(${midsLit}::uuid[])`);
  }
  const joinSql = needJoin ? sql`JOIN documents d ON de.document_id = d.id` : sql``;
  const whereSql = conds.length ? sql`WHERE ${sql.join(conds, sql` AND `)}` : sql``;

  const pool = await db.transaction(async (tx) => {
    await widenHnswScan(tx as unknown as Db, size);
    const rows = (await tx.execute(sql`
      SELECT de.document_id, de.id AS chunk_id, de.chunk_index,
             (de.embedding <=> ${vecLit}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))})) AS dist
      FROM document_embeddings de
      ${joinSql}
      ${whereSql}
      ORDER BY (de.embedding <=> ${vecLit}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))})) ASC
      LIMIT ${size}
    `)) as unknown as { document_id: string; chunk_id: string; chunk_index: number; dist: number }[];
    return rows.map((r) => ({
      documentId: String(r.document_id),
      chunkId: String(r.chunk_id),
      chunkIndex: Number(r.chunk_index ?? 0),
      dist: Number(r.dist),
    }));
  });
  if (!pool.length) return { chunks: [], docHits: [] };
  const docIds = [...new Set(pool.map((r) => r.documentId))];
  const counts = await chunkCounts(db, docIds);
  return {
    chunks: rankChunkPassages(pool, counts, want, opts.maxPerDoc ?? 3),
    docHits: rankChunkPool(pool, counts, docWant),
  };
}

export interface EmbedDocumentMeta {
  title?: string | null;
  project?: string | null;
  sourceModifiedAt?: string | null;
}

const UUID_LIKE_TITLE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMBED_CONTEXT_HEADER_RE = /^\[(?:项目|标题|日期): [^\n]+\]\n\n/;

/**
 * Build a concise Contextual Retrieval prefix from valid document metadata.
 * Returns "" when no meaningful metadata is present so unannotated docs incur zero extra chars.
 */
export function formatEmbedContextHeader(meta?: EmbedDocumentMeta | null): string {
  if (!meta) return "";
  const parts: string[] = [];
  const project = typeof meta.project === "string" ? meta.project.trim() : "";
  if (project) parts.push(`项目: ${project.slice(0, 80)}`);
  const rawTitle = typeof meta.title === "string" ? meta.title.trim() : "";
  if (rawTitle && !UUID_LIKE_TITLE_RE.test(rawTitle) && rawTitle.toLowerCase() !== "transcript" && rawTitle.toLowerCase() !== "untitled") {
    parts.push(`标题: ${rawTitle.slice(0, 120)}`);
  }
  const isoDate = meta.sourceModifiedAt ? pgToIso(meta.sourceModifiedAt) : null;
  if (isoDate && isoDate.length >= 10) {
    parts.push(`日期: ${isoDate.slice(0, 10)}`);
  }
  return parts.length ? `[${parts.join(" | ")}]` : "";
}

export function applyEmbedContextPrefix(body: string, meta?: EmbedDocumentMeta | null): string {
  if (!body || !body.trim()) return body;
  const header = formatEmbedContextHeader(meta);
  if (!header || body.startsWith(header)) return body;
  return `${header}\n\n${body}`;
}

export async function documentTextForEmbed(
  db: Db,
  docId: string,
  category: string,
  meta?: EmbedDocumentMeta,
): Promise<string> {
  if (category === "conversation") {
    const msgs = await db
      .select({ role: conversationMessages.role, content: conversationMessages.content })
      .from(conversationMessages)
      .where(and(eq(conversationMessages.documentId, docId), inArray(conversationMessages.role, ["user", "assistant"])))
      .orderBy(asc(conversationMessages.lineNumber));
    const lines = msgs
      .filter((m) => m.content && m.content.trim())
      .map((m) => `${m.role === "user" ? "用户" : "助手"}: ${m.content.trim()}`);
    if (lines.length) return applyEmbedContextPrefix(lines.join("\n\n"), meta);
  }
  const [row] = await db
    .select({
      content: documents.content,
      title: documents.title,
      sourceModifiedAt: documents.sourceModifiedAt,
      projectSlug: projects.slug,
      projectTitle: projects.title,
    })
    .from(documents)
    .leftJoin(projects, eq(documents.projectId, projects.id))
    .where(eq(documents.id, docId))
    .limit(1);
  const content = row?.content ?? "";
  if (!content) return "";
  const resolvedMeta: EmbedDocumentMeta = {
    title: meta?.title ?? row?.title ?? null,
    project: meta?.project ?? row?.projectTitle ?? row?.projectSlug ?? null,
    sourceModifiedAt: meta?.sourceModifiedAt ?? row?.sourceModifiedAt ?? null,
  };
  return applyEmbedContextPrefix(content, resolvedMeta);
}

async function finishEmbed(db: Db, docId: string, status: string, seenSyncedAt: string): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(sql`
    UPDATE documents
    SET embedded_at = ${now}::timestamptz,
        embedding_attempts = 0,
        embedding_next_at = NULL,
        embedding_status = CASE WHEN synced_at = ${seenSyncedAt}::timestamptz THEN ${status} ELSE embedding_status END
    WHERE id = ${docId}::uuid
  `);
}

const CHUNK_UPSERT_BATCH = 64;

function toPgTextArray(values: readonly string[]): string {
  return `{${values
    .map((v) => `"${v.replaceAll("\u0000", "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
    .join(",")}}`;
}

export async function embedDocument(
  db: Db,
  settings: Settings,
  doc: {
    id: string;
    category: string;
    contentType: string;
    syncedAt: string;
    title?: string | null;
    project?: string | null;
    sourceModifiedAt?: string | null;
  },
  deadlineMs?: number,
): Promise<{ status: "ok" | "skipped" | "partial"; sent: number }> {
  if (["sqlite", "sqlite_export", "binary"].includes(doc.contentType)) {
    await db.delete(documentEmbeddings).where(eq(documentEmbeddings.documentId, doc.id));
    await finishEmbed(db, doc.id, "skipped", doc.syncedAt);
    return { status: "skipped", sent: 0 };
  }
  const body = await documentTextForEmbed(db, doc.id, doc.category, {
    title: doc.title,
    project: doc.project,
    sourceModifiedAt: doc.sourceModifiedAt,
  });
  const bodyWithoutHeader = body.replace(EMBED_CONTEXT_HEADER_RE, "");
  const chunks = bodyWithoutHeader.length >= 100 ? chunkText(body).slice(0, MAX_CHUNKS) : [];
  if (!chunks.length) {
    await db.delete(documentEmbeddings).where(eq(documentEmbeddings.documentId, doc.id));
    await finishEmbed(db, doc.id, "skipped", doc.syncedAt);
    return { status: "skipped", sent: 0 };
  }

  const storedRows = await db
    .select({ chunkIndex: documentEmbeddings.chunkIndex, chunkText: documentEmbeddings.chunkText })
    .from(documentEmbeddings)
    .where(eq(documentEmbeddings.documentId, doc.id));
  const stored = new Map<number, string>(storedRows.map((r) => [r.chunkIndex, r.chunkText]));
  const todo = changedChunks(chunks, stored);

  let sent = 0;
  const dimRaw = sql.raw(String(EMBEDDING_INDEX_DIM));
  for (let start = 0; start < todo.length; start += SLICE) {
    if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
      return { status: "partial", sent };
    }
    const idx = todo.slice(start, start + SLICE);
    const vecs = await embedTexts(settings, idx.map((i) => chunks[i]!));
    if (vecs[0] && vecs[0].length !== settings.embeddingDim) {
      throw new Error(`embedding dim ${vecs[0].length}, expected ${settings.embeddingDim}`);
    }
    for (let off = 0; off < idx.length; off += CHUNK_UPSERT_BATCH) {
      const sliceEnd = Math.min(off + CHUNK_UPSERT_BATCH, idx.length);
      const ids: string[] = [];
      const docIds: string[] = [];
      const chunkIdxs: number[] = [];
      const chunkTextArr: string[] = [];
      const vecLits: string[] = [];
      for (let k = off; k < sliceEnd; k++) {
        const ci = idx[k]!;
        ids.push(randomUUID());
        docIds.push(doc.id);
        chunkIdxs.push(ci);
        chunkTextArr.push(chunks[ci]!);
        vecLits.push(toVectorLiteral(vecs[k]!));
      }
      if (ids.length) {
        const idsLit = `{${ids.join(",")}}`;
        const docIdsLit = `{${docIds.join(",")}}`;
        const chunkIdxsLit = `{${chunkIdxs.join(",")}}`;
        const chunkTextsLit = toPgTextArray(chunkTextArr);
        const vecsLit = toPgTextArray(vecLits);
        await db.execute(sql`
          INSERT INTO document_embeddings (id, document_id, chunk_index, chunk_text, embedding)
          SELECT * FROM unnest(
            ${idsLit}::uuid[],
            ${docIdsLit}::uuid[],
            ${chunkIdxsLit}::int[],
            ${chunkTextsLit}::text[],
            ${vecsLit}::halfvec(${dimRaw})[]
          ) AS t(id, document_id, chunk_index, chunk_text, embedding)
          ON CONFLICT (document_id, chunk_index)
          DO UPDATE SET chunk_text = EXCLUDED.chunk_text, embedding = EXCLUDED.embedding
          WHERE document_embeddings.chunk_text IS DISTINCT FROM EXCLUDED.chunk_text
        `);
      }
    }
    sent += idx.length;
  }

  let hasTail = false;
  for (const k of stored.keys()) if (k >= chunks.length) { hasTail = true; break; }
  if (hasTail) {
    await db
      .delete(documentEmbeddings)
      .where(and(eq(documentEmbeddings.documentId, doc.id), gte(documentEmbeddings.chunkIndex, chunks.length)));
  }
  await finishEmbed(db, doc.id, "ok", doc.syncedAt);
  return { status: "ok", sent };
}

export async function embedPendingDocuments(
  db: Db,
  settings: Settings,
  budgetSeconds = 50,
  redis: Redis | null = null,
): Promise<Record<string, unknown>> {
  const stats: Record<string, unknown> = { embedded: 0, skipped: 0, partial: 0, failed: 0, chunks: 0 };
  const deadline = performance.now() + budgetSeconds * 1000;
  const lock = await cluster.mutex("embedding:sweep-pending", Math.max(60, budgetSeconds + 15));
  if (!lock) return { ...stats, busy: true };
  try {
    // Cheap due-work probe BEFORE loading/decrypting every user's `llm_settings`
    const probeNowIso = new Date().toISOString();
    const probeQuietIso = new Date(Date.now() - QUIET_SECONDS * 1000).toISOString();
    const probeWaitIso = new Date(Date.now() - MAX_WAIT_SECONDS * 1000).toISOString();
    const probeRows = (await db.execute(sql`
      SELECT 1 AS ok
      FROM documents
      WHERE embedding_status IN ('pending', 'failed')
        AND category IN (${sql.join(EMBED_CATEGORIES.map((c) => sql`${c}`), sql`, `)})
        AND (embedding_next_at IS NULL OR embedding_next_at <= ${probeNowIso}::timestamptz)
        AND (synced_at <= ${probeQuietIso}::timestamptz OR embedded_at IS NULL OR embedded_at <= ${probeWaitIso}::timestamptz)
      LIMIT 1
    `)) as unknown as { ok: number }[];
    if (!probeRows.length) return stats;

    const globalConfigured = isEmbeddingConfigured(settings);

    // Check if any user configured personal embedding (critical for standalone desktop mode where global env is unset)
    const userSettingsCache = new Map<string, Settings>();
    let anyUserConfigured = false;
    try {
      const userRows = await db.select({ id: users.id, llmSettings: users.llmSettings }).from(users);
      for (const u of userRows) {
        const eff = resolveUserEmbeddingSettings(settings, u);
        userSettingsCache.set(u.id, eff);
        if (isEmbeddingConfigured(eff)) anyUserConfigured = true;
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("embedding.embedPendingDocuments.L628", diagErr);
    }

    if (!globalConfigured && !anyUserConfigured) return { ...stats, unconfigured: true };
    if (globalConfigured && !anyUserConfigured && isEndpointInCooldown(embeddingEndpointKey(settings), !process.env.VITEST)) {
      return { ...stats, cooldown: true };
    }

    const machineOwnerCache = new Map<string, string | null>();
    const loadOwner = async (machineId: string | null): Promise<Settings> => {
      if (!machineId) return settings;
      let uid = machineOwnerCache.get(machineId);
      if (uid === undefined) {
        const [m] = await db.select({ userId: machines.userId }).from(machines).where(eq(machines.id, machineId)).limit(1);
        uid = m?.userId ?? null;
        machineOwnerCache.set(machineId, uid);
      }
      return (uid ? userSettingsCache.get(uid) : undefined) ?? settings;
    };

    const tried = new Set<string>();
    while (performance.now() < deadline) {
      const nowIso = new Date().toISOString();
      const quietIso = new Date(Date.now() - QUIET_SECONDS * 1000).toISOString();
      const waitIso = new Date(Date.now() - MAX_WAIT_SECONDS * 1000).toISOString();
      const rows = (await db.execute(sql`
        SELECT d.id, d.tool_id, d.category, d.content_type, d.relative_path, d.synced_at,
               d.embedding_attempts, d.machine_id, d.title, d.source_modified_at,
               p.slug AS project_slug, p.title AS project_title
        FROM documents d
        LEFT JOIN projects p ON p.id = d.project_id
        WHERE d.embedding_status IN ('pending', 'failed')
          AND d.category IN (${sql.join(EMBED_CATEGORIES.map((c) => sql`${c}`), sql`, `)})
          AND (d.embedding_next_at IS NULL OR d.embedding_next_at <= ${nowIso}::timestamptz)
          AND (d.synced_at <= ${quietIso}::timestamptz OR d.embedded_at IS NULL OR d.embedded_at <= ${waitIso}::timestamptz)
        ORDER BY d.embedding_status DESC, d.synced_at DESC
        LIMIT 20
      `)) as unknown as {
        id: string;
        tool_id: string;
        category: string;
        content_type: string;
        relative_path: string;
        synced_at: string;
        embedding_attempts: number | null;
        machine_id: string | null;
        title: string | null;
        source_modified_at: string | null;
        project_slug: string | null;
        project_title: string | null;
      }[];
      const docs = rows.filter((d) => !tried.has(String(d.id)));
      if (!docs.length) break;
      for (const doc of docs) {
        if (performance.now() >= deadline) break;
        const docId = String(doc.id);
        const attempts = Number(doc.embedding_attempts ?? 0);
        tried.add(docId);
        const effSettings = await loadOwner(doc.machine_id ? String(doc.machine_id) : null);
        if (!isEmbeddingConfigured(effSettings)) continue;
        const epKey = embeddingEndpointKey(effSettings);
        if (isEndpointInCooldown(epKey, !process.env.VITEST)) continue;
        try {
          const res = await embedDocument(
            db,
            effSettings,
            {
              id: docId,
              category: doc.category,
              contentType: doc.content_type,
              syncedAt: String(doc.synced_at),
              title: doc.title ?? null,
              project: doc.project_title || doc.project_slug || null,
              sourceModifiedAt: doc.source_modified_at ?? null,
            },
            deadline,
          );
          recordEndpointSuccess(epKey);
          stats.chunks = Number(stats.chunks) + res.sent;
          const k = res.status === "ok" ? "embedded" : res.status;
          stats[k] = Number(stats[k] ?? 0) + 1;
        } catch (err) {
          if (err instanceof EmbeddingRateLimited) {
            const nextAt = new Date(Date.now() + 60_000).toISOString();
            await db.update(documents).set({ embeddingNextAt: nextAt }).where(eq(documents.id, docId));
            return { ...stats, rate_limited: true };
          }
          const nextAttempts = attempts + 1;
          const delayMin = retryDelayMinutes(nextAttempts);
          const nextAt = new Date(Date.now() + delayMin * 60_000).toISOString();
          await db
            .update(documents)
            .set({ embeddingStatus: "failed", embeddingAttempts: nextAttempts, embeddingNextAt: nextAt })
            .where(eq(documents.id, docId));
          stats.failed = Number(stats.failed) + 1;
          const msg = (err as Error).message || String(err);
          const m = /HTTP (\d{3})/.exec(msg);
          const status = m ? Number(m[1]) : 0;
          if (!(status >= 400 && status < 500)) {
            recordEndpointFailure(epKey, err, 120_000);
            return { ...stats, provider_error: msg.slice(0, 200) };
          }
        }
      }
    }
  } finally {
    if (Number(stats.chunks ?? 0) > 0) {
      await cacheDeletePrefix(redis, CACHE_KEY_PREFIXES.memoryStats).catch((diagErr) => {
        logServerDiagIfUnexpected("embedding.embedPendingDocuments.cacheBust", diagErr);
      });
    }
    await lock.release();
  }
  return stats;
}
