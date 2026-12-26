// /api/studio: gateway proxy to filmkit studio engine, streaming media/videos & publish-to-chat
// (server/server/api/studio.py).
import { createHash } from "node:crypto";

import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Redis } from "ioredis";

import {
  currentUser,
  currentUserMedia,
  currentUserOrCollector,
  MEDIA_TICKET_COOKIE,
  readCookieValue,
  verifyCollectorTokenValue,
  type UserRow,
} from "../auth/current-user";
import { cacheDeletePrefix } from "../cache";
import type { Settings } from "../config";
import type { AppEnv } from "../context";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, parseJsonObject } from "../http";
import { appendConversationTurns, getOrCreateConversation } from "../services/ask-store";
import { canUseServerStudioDefault, isPluginReady, resolveStudioConnection } from "../services/plugins";
import { isSameOrigin, verifyPublicUrl } from "../services/public-address";
import { safeFetch, SsrfBlockedError, summarizeUpstreamStatus } from "../services/safe-fetch";
import {
  recordStorageObjectRefs,
  signVideoUrl,
  storeVideoBytes,
  storeVideoStream,
} from "../services/storage";
import { requestOrigin } from "../utils/common";

export const studioRoutes = new Hono<AppEnv>();

const SAFE_ID_RE = /^[A-Za-z0-9_\-.:]{1,80}$/;

export const COMPUTE_ACCOUNT_CACHE_TTL_MS = 60_000;
export const COMPUTE_ACCOUNT_STALE_TTL_MS = 45 * 60_000;
export const COMPUTE_ACCOUNT_CACHE_MAX = 128;
const COMPUTE_ACCOUNT_REDIS_TTL_S = Math.ceil(COMPUTE_ACCOUNT_STALE_TTL_MS / 1000);
const COMPUTE_ACCOUNT_EPOCH_TTL_S = 7 * 86_400;

function isTruthyQueryFlag(val: string | undefined): boolean {
  const norm = (val ?? "").trim().toLowerCase();
  return norm === "true" || norm === "1";
}

interface ComputeAccountCacheEntry {
  data: unknown;
  cachedAt: number;
  freshUntil: number;
  staleUntil: number;
  epoch: number;
}

interface ComputeAccountRedisEnvelope {
  data: unknown;
  cachedAt: number;
  epoch: number;
}

interface ComputeAccountRedisKeys {
  dataKey: string;
  epochKey: string;
  bustPrefix: string;
}

type ComputeAccountCacheHit =
  | { state: "miss" }
  | { state: "fresh"; data: unknown }
  | { state: "stale"; data: unknown };

const computeAccountCache = new Map<string, ComputeAccountCacheEntry>();
const computeAccountInflight = new Map<string, Promise<unknown>>();
const computeAccountEpoch = new Map<string, number>();

export const COMPUTE_STATUS_CACHE_TTL_MS = 10_000;
export const COMPUTE_STATUS_STALE_TTL_MS = 60_000;
const computeStatusCache = new Map<string, { data: unknown; freshUntil: number; staleUntil: number }>();
const computeStatusInflight = new Map<string, Promise<unknown>>();

function computeAccountCacheKey(userId: string, base: string): string {
  return `${userId}\0${base}`;
}

function computeAccountRedisKeys(userId: string, base: string): ComputeAccountRedisKeys {
  const baseHash = createHash("sha1").update(base, "utf8").digest("hex").slice(0, 16);
  const bustPrefix = `studio:compute_account:${userId}:${baseHash}`;
  return {
    dataKey: bustPrefix,
    epochKey: `studio:compute_account_ep:${userId}:${baseHash}`,
    bustPrefix,
  };
}

function setLocalComputeAccountEpoch(key: string, nextEpoch: number): number {
  const prev = computeAccountEpoch.get(key) ?? 0;
  const next = Math.max(prev, Math.floor(nextEpoch));
  computeAccountEpoch.delete(key);
  computeAccountEpoch.set(key, next);
  if (computeAccountEpoch.size > COMPUTE_ACCOUNT_CACHE_MAX * 4) {
    const oldest = computeAccountEpoch.keys().next().value;
    if (oldest !== undefined) computeAccountEpoch.delete(oldest);
  }
  return next;
}

function bumpLocalComputeAccountEpoch(key: string): number {
  return setLocalComputeAccountEpoch(key, (computeAccountEpoch.get(key) ?? 0) + 1);
}

function parseEpochValue(raw: string | null | undefined): number {
  const n = Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

async function readComputeAccountEpoch(
  redis: Redis | null,
  key: string,
  rKeys: ComputeAccountRedisKeys,
): Promise<number> {
  const local = computeAccountEpoch.get(key) ?? 0;
  if (!redis) return local;
  try {
    const remote = parseEpochValue(await redis.get(rKeys.epochKey));
    return remote > local ? setLocalComputeAccountEpoch(key, remote) : local;
  } catch (err) {
    logServerDiagIfUnexpected("studio.computeAccount.readEpoch", err);
    return local;
  }
}

async function syncEpochBumpToRedis(
  redis: Redis | null,
  key: string,
  rKeys: ComputeAccountRedisKeys,
  minEpoch: number,
): Promise<number> {
  let target = setLocalComputeAccountEpoch(key, minEpoch);
  if (!redis) return target;
  try {
    if (typeof redis.incr === "function") {
      const remoteNext = parseEpochValue(String(await redis.incr(rKeys.epochKey)));
      if (remoteNext > target) {
        target = setLocalComputeAccountEpoch(key, remoteNext);
      } else if (remoteNext < target) {
        await redis.set(rKeys.epochKey, String(target), "EX", COMPUTE_ACCOUNT_EPOCH_TTL_S);
      } else if (typeof redis.expire === "function") {
        await redis.expire(rKeys.epochKey, COMPUTE_ACCOUNT_EPOCH_TTL_S).catch((diagErr) => {
          logServerDiagIfUnexpected("studio.computeAccount.epochExpire", diagErr);
        });
      }
    } else {
      const cur = parseEpochValue(await redis.get(rKeys.epochKey));
      target = setLocalComputeAccountEpoch(key, Math.max(target, cur + 1));
      await redis.set(rKeys.epochKey, String(target), "EX", COMPUTE_ACCOUNT_EPOCH_TTL_S);
    }
  } catch (err) {
    logServerDiagIfUnexpected("studio.computeAccount.bumpEpoch", err);
  }
  return target;
}

function setComputeAccountCacheL1(key: string, data: unknown, cachedAt: number, epoch: number, now = Date.now()): void {
  computeAccountCache.delete(key);
  if (computeAccountCache.size >= COMPUTE_ACCOUNT_CACHE_MAX) {
    for (const [k, v] of computeAccountCache) {
      if (v.staleUntil <= now) computeAccountCache.delete(k);
    }
    while (computeAccountCache.size >= COMPUTE_ACCOUNT_CACHE_MAX) {
      const oldest = computeAccountCache.keys().next().value;
      if (oldest === undefined) break;
      computeAccountCache.delete(oldest);
    }
  }
  computeAccountCache.set(key, {
    data,
    cachedAt,
    freshUntil: cachedAt + COMPUTE_ACCOUNT_CACHE_TTL_MS,
    staleUntil: cachedAt + COMPUTE_ACCOUNT_STALE_TTL_MS,
    epoch,
  });
}

async function getComputeAccountCacheState(
  redis: Redis | null,
  key: string,
  rKeys: ComputeAccountRedisKeys,
  now = Date.now(),
): Promise<ComputeAccountCacheHit> {
  const l1Entry = computeAccountCache.get(key);
  if (!redis) {
    if (!l1Entry) return { state: "miss" };
    if (l1Entry.staleUntil <= now || l1Entry.epoch !== (computeAccountEpoch.get(key) ?? 0)) {
      computeAccountCache.delete(key);
      return { state: "miss" };
    }
    computeAccountCache.delete(key);
    computeAccountCache.set(key, l1Entry);
    return l1Entry.freshUntil > now ? { state: "fresh", data: l1Entry.data } : { state: "stale", data: l1Entry.data };
  }

  if (l1Entry) {
    if (l1Entry.staleUntil <= now) {
      computeAccountCache.delete(key);
    } else {
      const currentEpoch = await readComputeAccountEpoch(redis, key, rKeys);
      if (l1Entry.epoch === currentEpoch) {
        computeAccountCache.delete(key);
        computeAccountCache.set(key, l1Entry);
        return l1Entry.freshUntil > now ? { state: "fresh", data: l1Entry.data } : { state: "stale", data: l1Entry.data };
      }
      computeAccountCache.delete(key);
    }
  }

  try {
    const [rawData, rawEpoch] =
      typeof redis.mget === "function"
        ? await redis.mget(rKeys.dataKey, rKeys.epochKey)
        : await Promise.all([redis.get(rKeys.dataKey), redis.get(rKeys.epochKey)]);
    const remoteEpoch = parseEpochValue(rawEpoch);
    const currentEpoch =
      remoteEpoch > (computeAccountEpoch.get(key) ?? 0)
        ? setLocalComputeAccountEpoch(key, remoteEpoch)
        : (computeAccountEpoch.get(key) ?? 0);
    if (!rawData) return { state: "miss" };
    const parsed = JSON.parse(rawData) as Partial<ComputeAccountRedisEnvelope>;
    const cachedAt = typeof parsed.cachedAt === "number" && Number.isFinite(parsed.cachedAt) ? parsed.cachedAt : Number.NaN;
    const entryEpoch = typeof parsed.epoch === "number" && Number.isFinite(parsed.epoch) ? Math.floor(parsed.epoch) : -1;
    if (!Number.isFinite(cachedAt) || entryEpoch !== currentEpoch || cachedAt + COMPUTE_ACCOUNT_STALE_TTL_MS <= now) {
      return { state: "miss" };
    }
    setComputeAccountCacheL1(key, parsed.data, cachedAt, entryEpoch, now);
    return cachedAt + COMPUTE_ACCOUNT_CACHE_TTL_MS > now
      ? { state: "fresh", data: parsed.data }
      : { state: "stale", data: parsed.data };
  } catch (err) {
    logServerDiagIfUnexpected("studio.computeAccount.redisRead", err);
    return { state: "miss" };
  }
}

function startComputeAccountFetch(
  redis: Redis | null,
  key: string,
  rKeys: ComputeAccountRedisKeys,
  base: string,
  token: string,
  trustedDefault: boolean,
  refresh: boolean,
): Promise<unknown> {
  if (!refresh) {
    const existing = computeAccountInflight.get(key);
    if (existing) return existing;
  }
  const initialLocalEpoch = refresh ? bumpLocalComputeAccountEpoch(key) : (computeAccountEpoch.get(key) ?? 0);
  const reqPromise = (async () => {
    let fetchEpoch = initialLocalEpoch;
    let invalidatedBeforeStart = false;
    if (redis) {
      if (refresh) {
        fetchEpoch = await syncEpochBumpToRedis(redis, key, rKeys, initialLocalEpoch);
      } else {
        const current = await readComputeAccountEpoch(redis, key, rKeys);
        if ((computeAccountEpoch.get(key) ?? 0) !== initialLocalEpoch && current !== initialLocalEpoch) {
          // If local was bumped by a concurrent mutation on this pod while reading Redis, do not allow stale writeback
          const localNow = computeAccountEpoch.get(key) ?? 0;
          if (localNow > initialLocalEpoch && localNow > current) invalidatedBeforeStart = true;
        }
        fetchEpoch = current;
      }
    }
    let upstreamStatus = 0;
    const data = await proxyJson(base, token, "GET", "/api/studio/compute/account", {
      trustedDefault,
      params: { refresh: refresh ? "true" : "false" },
      timeoutSec: 45,
      onResponseStatus: (status) => {
        upstreamStatus = status;
      },
    });
    if (upstreamStatus !== 200 || invalidatedBeforeStart || (computeAccountEpoch.get(key) ?? 0) !== fetchEpoch) {
      return data;
    }
    if (redis) {
      const latestEpoch = await readComputeAccountEpoch(redis, key, rKeys);
      if (latestEpoch !== fetchEpoch || (computeAccountEpoch.get(key) ?? 0) !== fetchEpoch) {
        return data;
      }
    }
    const cachedAt = Date.now();
    setComputeAccountCacheL1(key, data, cachedAt, fetchEpoch, cachedAt);
    if (redis) {
      const ttlSeconds = Math.max(1, COMPUTE_ACCOUNT_REDIS_TTL_S);
      await redis
        .set(rKeys.dataKey, JSON.stringify({ data, cachedAt, epoch: fetchEpoch } satisfies ComputeAccountRedisEnvelope), "EX", ttlSeconds)
        .catch((err) => {
          logServerDiagIfUnexpected("studio.computeAccount.redisWrite", err);
        });
    }
    return data;
  })();
  computeAccountInflight.set(key, reqPromise);
  void reqPromise.then(
    () => {
      if (computeAccountInflight.get(key) === reqPromise) computeAccountInflight.delete(key);
    },
    () => {
      if (computeAccountInflight.get(key) === reqPromise) computeAccountInflight.delete(key);
    },
  );
  return reqPromise;
}

async function invalidateComputeAccountCache(redis: Redis | null, userId: string, base: string): Promise<void> {
  const key = computeAccountCacheKey(userId, base);
  const rKeys = computeAccountRedisKeys(userId, base);
  computeAccountCache.delete(key);
  computeAccountInflight.delete(key);
  computeStatusCache.delete(key);
  computeStatusInflight.delete(key);
  const localNext = bumpLocalComputeAccountEpoch(key);
  if (!redis) return;
  await Promise.allSettled([
    syncEpochBumpToRedis(redis, key, rKeys, localNext),
    typeof redis.del === "function"
      ? redis.del(rKeys.dataKey).catch((err) => {
          logServerDiagIfUnexpected("studio.computeAccount.redisDel", err);
        })
      : Promise.resolve(),
    cacheDeletePrefix(redis, rKeys.bustPrefix).catch((err) => {
      logServerDiagIfUnexpected("studio.computeAccount.bustPrefix", err);
    }),
  ]);
}

export async function invalidateStudioComputeAccountCache(
  userId?: string,
  base?: string,
  redis: Redis | null = null,
): Promise<void> {
  if (userId && base) {
    await invalidateComputeAccountCache(redis, userId, base);
    return;
  }
  if (userId) {
    const prefix = `${userId}\0`;
    const matchedKeys = new Set<string>();
    for (const k of computeAccountCache.keys()) if (k.startsWith(prefix)) matchedKeys.add(k);
    for (const k of computeAccountInflight.keys()) if (k.startsWith(prefix)) matchedKeys.add(k);
    for (const k of computeAccountEpoch.keys()) if (k.startsWith(prefix)) matchedKeys.add(k);
    for (const k of computeStatusCache.keys()) if (k.startsWith(prefix)) matchedKeys.add(k);
    for (const k of computeStatusInflight.keys()) if (k.startsWith(prefix)) matchedKeys.add(k);
    for (const k of matchedKeys) {
      computeAccountCache.delete(k);
      computeAccountInflight.delete(k);
      computeStatusCache.delete(k);
      computeStatusInflight.delete(k);
      bumpLocalComputeAccountEpoch(k);
    }
    if (redis) {
      await cacheDeletePrefix(redis, `studio:compute_account:${userId}:`).catch((err) => {
        logServerDiagIfUnexpected("studio.computeAccount.invalidateUserPrefix", err);
      });
    }
    return;
  }

  const allKeys = new Set<string>([
    ...computeAccountCache.keys(),
    ...computeAccountInflight.keys(),
    ...computeAccountEpoch.keys(),
  ]);
  computeAccountCache.clear();
  computeAccountInflight.clear();
  computeStatusCache.clear();
  computeStatusInflight.clear();
  for (const k of allKeys) bumpLocalComputeAccountEpoch(k);
  if (redis) {
    await cacheDeletePrefix(redis, "studio:compute_account:").catch((err) => {
      logServerDiagIfUnexpected("studio.computeAccount.invalidateAllPrefix", err);
    });
  }
}

export function clearComputeAccountCacheForTests(): void {
  computeAccountCache.clear();
  computeAccountInflight.clear();
  computeAccountEpoch.clear();
  computeStatusCache.clear();
  computeStatusInflight.clear();
}

export function clearStudioComputeAccountCacheForTests(): void {
  clearComputeAccountCacheForTests();
}

export function getComputeAccountCacheSizeForTests(): number {
  return computeAccountCache.size;
}

function checkId(value: string, label = "id"): string {
  if (!SAFE_ID_RE.test(value || "")) throw new HttpError(400, `非法的 ${label}`);
  return value;
}

function filmkitHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {};
  if (token) h.Authorization = `Bearer ${token}`;
  if (extra) Object.assign(h, extra);
  return h;
}

const STUDIO_ACTIVE_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/xml",
  "application/xml",
]);

const STUDIO_SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'";

function isActiveStudioAssetType(contentType: string): boolean {
  const baseType = (contentType || "application/octet-stream").split(";", 1)[0]!.trim().toLowerCase();
  return (
    STUDIO_ACTIVE_CONTENT_TYPES.has(baseType) ||
    baseType.endsWith("+xml") ||
    baseType.includes("svg") ||
    baseType.includes("html") ||
    baseType.includes("javascript")
  );
}

async function assertStudioBaseAllowed(settings: Settings, base: string, user?: Pick<UserRow, "role"> | null): Promise<boolean> {
  if (isSameOrigin(base, settings.studioFilmkitUrl) && (!user || canUseServerStudioDefault(user, settings))) {
    return true;
  }
  const checked = await verifyPublicUrl(base);
  if (!checked.ok) {
    throw new HttpError(403, `不允许的演播台引擎地址: ${checked.reason}`);
  }
  return false;
}

async function requireStudio(c: Context<AppEnv>): Promise<{ user: UserRow; base: string; token: string; trustedDefault: boolean }> {
  const user = await currentUser(c);
  const [base, token] = resolveStudioConnection(c.var.deps.settings, user);
  const trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base, user);
  return { user, base, token, trustedDefault };
}

async function requireAgentDevice(c: Context<AppEnv>): Promise<{ user: UserRow; base: string; token: string; trustedDefault: boolean }> {
  const user = await currentUserOrCollector(c);
  const [base, token] = resolveStudioConnection(c.var.deps.settings, user);
  const trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base, user);
  return { user, base, token, trustedDefault };
}

async function requireMediaUser(c: Context<AppEnv>): Promise<{ user: UserRow; base: string; token: string; trustedDefault: boolean }> {
  const auth = c.req.header("authorization");
  const hasBearer = Boolean(auth && auth.length > 7 && auth.slice(0, 7).toLowerCase() === "bearer ");
  const hasCookie = Boolean(readCookieValue(c.req.header("cookie"), MEDIA_TICKET_COOKIE));
  const hasQuery = Boolean(c.req.query("ticket") || c.req.query("token") || c.req.query("access_token"));
  const collector = c.req.header("x-collector-token");
  let user: UserRow;
  if (!hasBearer && !hasCookie && !hasQuery && collector) {
    user = await verifyCollectorTokenValue(c, collector);
  } else {
    user = await currentUserMedia(c);
  }
  const [base, token] = resolveStudioConnection(c.var.deps.settings, user);
  const trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base, user);
  return { user, base, token, trustedDefault };
}

async function proxyJson(
  base: string,
  token: string,
  method: string,
  path: string,
  opts: {
    trustedDefault: boolean;
    payload?: unknown;
    params?: Record<string, string>;
    extraHeaders?: Record<string, string>;
    timeoutSec?: number;
    onResponseStatus?: (status: number) => void;
  },
): Promise<unknown> {
  let url = `${base}${path}`;
  if (opts.params && Object.keys(opts.params).length) {
    url += `?${new URLSearchParams(opts.params).toString()}`;
  }
  const headers = filmkitHeaders(token, opts.extraHeaders);
  if (opts.payload !== undefined) headers["content-type"] = "application/json";

  let resp: Response;
  try {
    resp = await safeFetch(
      url,
      {
        method,
        headers,
        body: opts.payload !== undefined ? JSON.stringify(opts.payload) : undefined,
        signal: AbortSignal.timeout((opts.timeoutSec ?? 120) * 1000),
      },
      { allowPrivate: opts.trustedDefault, rejectRedirects: true },
    );
  } catch (e) {
    if (e instanceof SsrfBlockedError) throw new HttpError(403, e.message);
    const err = e as Error & { name?: string; cause?: { code?: string } };
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      throw new HttpError(504, "演播台引擎请求超时");
    }
    if (err.cause?.code === "ECONNREFUSED" || /ECONNREFUSED|connect/i.test(String(err.message))) {
      throw new HttpError(503, "演播台正在更新或重启，通常 1 分钟内恢复，请稍后重试");
    }
    throw new HttpError(502, opts.trustedDefault ? `演播台引擎通信失败: ${err.message}` : "演播台引擎通信失败");
  }

  opts.onResponseStatus?.(resp.status);

  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.proxyJson.L133", diagErr); });
    throw new HttpError(502, `演播台引擎返回重定向 (HTTP ${resp.status})，已禁止自动跟随`);
  }
  if (resp.status >= 400 && !opts.trustedDefault) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.proxyJson.L137", diagErr); });
    throw new HttpError(resp.status as ContentfulStatusCode, `HTTP ${resp.status}: ${summarizeUpstreamStatus(resp.status)}`);
  }
  const text = await resp.text();
  if (resp.status >= 400) {
    let detail: unknown = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && "detail" in parsed) detail = parsed.detail;
    } catch (err) {
      logServerDiagIfUnexpected("studio.proxyJson.errorDetailParse", err, { path }, { ignoreSyntaxError: true });
    }
    throw new HttpError(resp.status as ContentfulStatusCode, detail);
  }
  if (!text) return { ok: true };
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function readOptJson(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  return parseJsonObject(c).catch(() => ({}));
}

export function publicAssetHeaders(c: Context<AppEnv>, targetBase?: string): Record<string, string> {
  const pub = requestOrigin(c, c.var.deps.settings.publicUrl, "https");
  const h: Record<string, string> = {};
  if (pub) h["X-Public-Asset-Base"] = `${pub}/api/studio/assets`;
  const auth = (c.req.header("authorization") || "").trim();
  // Only forward user credentials when targeting the server's trusted default filmkit origin.
  if (auth && targetBase && isSameOrigin(targetBase, c.var.deps.settings.studioFilmkitUrl)) {
    h["X-Public-Asset-Auth"] = auth;
  }
  return h;
}

// ---- Health & Compute ----
studioRoutes.get("/health", async (c) => {
  const user = await currentUser(c);
  let base: string;
  let token: string;
  let trustedDefault = false;
  try {
    [base, token] = resolveStudioConnection(c.var.deps.settings, user);
    trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base, user);
  } catch (e) {
    const detail = e instanceof HttpError ? String(e.detail) : String(e);
    return c.json({
      online: false,
      installed: isPluginReady(c.var.deps.settings, user, "studio"),
      configured: false,
      filmkit_url: "",
      compute: null,
      error: detail,
    });
  }
  try {
    const r = await safeFetch(`${base}/health`, { headers: filmkitHeaders(token), signal: AbortSignal.timeout(5000) }, { allowPrivate: trustedDefault, rejectRedirects: true });
    if (r.status !== 200) {
      await r.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.top.L198", diagErr); });
      return c.json({ online: false, installed: true, configured: true, filmkit_url: base, error: `HTTP ${r.status}` });
    }
    let compute: unknown = null;
    try {
      const rc = await safeFetch(`${base}/api/studio/compute/status`, { headers: filmkitHeaders(token), signal: AbortSignal.timeout(5000) }, { allowPrivate: trustedDefault, rejectRedirects: true });
      if (rc.status === 200) compute = ((await rc.json()) as { compute?: unknown })?.compute ?? null;
      else await rc.body?.cancel().catch((err) => logServerDiagIfUnexpected("studio.health.computeCancel", err));
    } catch (err) {
      logServerDiagIfUnexpected("studio.health.computeStatus", err);
    }
    return c.json({ online: true, installed: true, configured: true, filmkit_url: base, compute, error: "" });
  } catch (e) {
    const safeErr = e instanceof SsrfBlockedError ? e.message : trustedDefault ? String(e) : "无法连接演播台引擎";
    return c.json({ online: false, installed: true, configured: true, filmkit_url: base, compute: null, error: safeErr });
  }
});

function fetchComputeStatus(key: string, base: string, token: string, trustedDefault: boolean): Promise<unknown> {
  const existing = computeStatusInflight.get(key);
  if (existing) return existing;
  const reqPromise = (async () => {
    const data = await proxyJson(base, token, "GET", "/api/studio/compute/status", { trustedDefault, timeoutSec: 15 });
    const now = Date.now();
    computeStatusCache.delete(key);
    while (computeStatusCache.size >= COMPUTE_ACCOUNT_CACHE_MAX) {
      const oldest = computeStatusCache.keys().next().value;
      if (oldest === undefined) break;
      computeStatusCache.delete(oldest);
    }
    computeStatusCache.set(key, {
      data,
      freshUntil: now + COMPUTE_STATUS_CACHE_TTL_MS,
      staleUntil: now + COMPUTE_STATUS_STALE_TTL_MS,
    });
    return data;
  })();
  computeStatusInflight.set(key, reqPromise);
  void reqPromise.then(
    () => {
      if (computeStatusInflight.get(key) === reqPromise) computeStatusInflight.delete(key);
    },
    () => {
      if (computeStatusInflight.get(key) === reqPromise) computeStatusInflight.delete(key);
    },
  );
  return reqPromise;
}

studioRoutes.get("/compute/status", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const refresh = isTruthyQueryFlag(c.req.query("refresh")) || isTruthyQueryFlag(c.req.query("fresh"));
  const key = computeAccountCacheKey(user.id, base);
  if (!refresh) {
    const hit = computeStatusCache.get(key);
    const now = Date.now();
    if (hit) {
      if (hit.freshUntil > now) return c.json(hit.data);
      if (hit.staleUntil > now) {
        void fetchComputeStatus(key, base, token, trustedDefault).catch((err) => {
          logServerDiagIfUnexpected("studio.computeStatus.swrRefresh", err);
        });
        return c.json(hit.data);
      }
      computeStatusCache.delete(key);
    }
  }
  return c.json(await fetchComputeStatus(key, base, token, trustedDefault));
});

studioRoutes.get("/compute/account", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const redis = c.var.deps.redis();
  const refresh = isTruthyQueryFlag(c.req.query("refresh")) || isTruthyQueryFlag(c.req.query("fresh"));
  const key = computeAccountCacheKey(user.id, base);
  const rKeys = computeAccountRedisKeys(user.id, base);

  if (!refresh) {
    const hit = await getComputeAccountCacheState(redis, key, rKeys);
    if (hit.state === "fresh") {
      return c.json(hit.data);
    }
    if (hit.state === "stale") {
      if (!computeAccountInflight.has(key)) {
        // Stale-While-Revalidate: serve stale immediately (<5 ms across any pod) and coalesce a single background refresh.
        void startComputeAccountFetch(redis, key, rKeys, base, token, trustedDefault, false).catch((err) => {
          logServerDiagIfUnexpected("studio.computeAccount.swrRefresh", err);
        });
      }
      return c.json(hit.data);
    }
    const inflight = computeAccountInflight.get(key);
    if (inflight) return c.json(await inflight);
  }

  return c.json(await startComputeAccountFetch(redis, key, rKeys, base, token, trustedDefault, refresh));
});

studioRoutes.post("/compute/sessions/stop", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const redis = c.var.deps.redis();
  await invalidateComputeAccountCache(redis, user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/sessions/stop", { trustedDefault, payload: await readOptJson(c), timeoutSec: 150 }));
  } finally {
    await invalidateComputeAccountCache(redis, user.id, base);
  }
});

studioRoutes.post("/compute/start", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const redis = c.var.deps.redis();
  await invalidateComputeAccountCache(redis, user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/start", { trustedDefault, payload: await readOptJson(c), timeoutSec: 30 }));
  } finally {
    await invalidateComputeAccountCache(redis, user.id, base);
  }
});

studioRoutes.post("/compute/stop", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const redis = c.var.deps.redis();
  await invalidateComputeAccountCache(redis, user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/stop", { trustedDefault, timeoutSec: 150 }));
  } finally {
    await invalidateComputeAccountCache(redis, user.id, base);
  }
});

studioRoutes.post("/compute/extend", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const redis = c.var.deps.redis();
  await invalidateComputeAccountCache(redis, user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/extend", { trustedDefault, payload: await readOptJson(c), timeoutSec: 15 }));
  } finally {
    await invalidateComputeAccountCache(redis, user.id, base);
  }
});

studioRoutes.post("/compute/bind", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const redis = c.var.deps.redis();
  await invalidateComputeAccountCache(redis, user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/bind", { trustedDefault, payload: await readOptJson(c), timeoutSec: 20 }));
  } finally {
    await invalidateComputeAccountCache(redis, user.id, base);
  }
});

// ---- Projects, Characters, Voices & BGM ----
studioRoutes.get("/presets", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/presets", { trustedDefault }));
});

studioRoutes.get("/projects", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/projects", { trustedDefault }));
});

studioRoutes.post("/projects", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/projects", { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.get("/projects/:pid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  const pid = checkId(c.req.param("pid"), "project_id");
  const projsRes = (await proxyJson(base, token, "GET", "/api/studio/projects", { trustedDefault })) as { projects?: { id?: string }[] };
  const proj = (projsRes.projects ?? []).find((p) => p.id === pid);
  if (!proj) throw new HttpError(404, "项目不存在");
  const charsRes = (await proxyJson(base, token, "GET", `/api/studio/projects/${pid}/characters`, { trustedDefault })) as { characters?: unknown[] };
  const epsRes = (await proxyJson(base, token, "GET", `/api/studio/projects/${pid}/episodes`, { trustedDefault })) as { episodes?: unknown[] };
  return c.json({ project: proj, characters: charsRes.characters ?? [], episodes: epsRes.episodes ?? [] });
});

studioRoutes.get("/projects/:pid/characters", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/studio/projects/${checkId(c.req.param("pid"), "project_id")}/characters`, { trustedDefault }));
});

studioRoutes.get("/projects/:pid/episodes", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/studio/projects/${checkId(c.req.param("pid"), "project_id")}/episodes`, { trustedDefault }));
});

studioRoutes.delete("/projects/:pid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "DELETE", `/api/studio/projects/${checkId(c.req.param("pid"), "project_id")}`, { trustedDefault }));
});

studioRoutes.post("/projects/:pid/characters", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/projects/${checkId(c.req.param("pid"), "project_id")}/characters`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.patch("/characters/:cid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "PATCH", `/api/studio/characters/${checkId(c.req.param("cid"), "character_id")}`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.delete("/characters/:cid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "DELETE", `/api/studio/characters/${checkId(c.req.param("cid"), "character_id")}`, { trustedDefault }));
});

studioRoutes.get("/voices", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/voices", { trustedDefault }));
});

studioRoutes.post("/voices/preview", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/voices/preview", { trustedDefault, payload: await readOptJson(c), timeoutSec: 90 }));
});

studioRoutes.get("/bgm", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/bgm", { trustedDefault }));
});

studioRoutes.post("/bgm/generate", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/bgm/generate", { trustedDefault, payload: await readOptJson(c), timeoutSec: 240 }));
});

// ---- Episodes & Shots ----
studioRoutes.post("/projects/:pid/episodes", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/projects/${checkId(c.req.param("pid"), "project_id")}/episodes`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.get("/episodes/:eid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}`, { trustedDefault }));
});

studioRoutes.patch("/episodes/:eid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "PATCH", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.post("/episodes/:eid/breakdown", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/ai-breakdown`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 180 }));
});

studioRoutes.post("/episodes/:eid/sync-audio-durations", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/sync-audio-durations`, { trustedDefault, timeoutSec: 240 }));
});

studioRoutes.post("/episodes/:eid/render", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/render`, { trustedDefault, timeoutSec: 60 }));
});

studioRoutes.post("/episodes/:eid/shots", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/shots`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.patch("/shots/:sid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "PATCH", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.delete("/shots/:sid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "DELETE", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}`, { trustedDefault }));
});

studioRoutes.post("/shots/:sid/generate", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}/generate`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 240 }));
});

studioRoutes.post("/shots/:sid/pick", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}/pick`, { trustedDefault, payload: await readOptJson(c) }));
});

studioRoutes.post("/shots/:sid/tts-preview", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}/tts-preview`, { trustedDefault, timeoutSec: 120 }));
});

studioRoutes.post("/shots/:sid/animate", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}/animate`, { trustedDefault, timeoutSec: 600 }));
});

studioRoutes.post("/shots/:sid/use-prev-last-frame", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}/use-prev-last-frame`, { trustedDefault, timeoutSec: 60 }));
});

studioRoutes.post("/shots/:sid/lipsync", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/shots/${checkId(c.req.param("sid"), "shot_id")}/lipsync`, { trustedDefault, timeoutSec: 600 }));
});

studioRoutes.post("/episodes/:eid/batch-generate", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/batch-generate`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 30 }));
});

studioRoutes.post("/episodes/:eid/batch-animate", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/batch-animate`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 30 }));
});

studioRoutes.get("/episodes/:eid/batch-status", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/batch-status`, { trustedDefault, timeoutSec: 15 }));
});

studioRoutes.get("/tasks/:task_id", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/tasks/${checkId(c.req.param("task_id"), "task_id")}`, { trustedDefault }));
});

// ---- Asset & Video Streaming Proxies ----
studioRoutes.get("/assets", async (c) => {
  const { base, token, trustedDefault } = await requireMediaUser(c);
  const path = c.req.query("path") || "";
  if (!path || path.length > 400) throw new HttpError(422, [{ type: "string_too_short", loc: ["query", "path"], msg: "1..400", input: path }]);
  const range = c.req.header("range");
  let resp: Response;
  try {
    resp = await safeFetch(
      `${base}/api/assets?${new URLSearchParams({ path }).toString()}`,
      {
        headers: filmkitHeaders(token, range ? { Range: range } : undefined),
        signal: AbortSignal.timeout(300_000),
      },
      { allowPrivate: trustedDefault, rejectRedirects: true },
    );
  } catch (e) {
    if (e instanceof SsrfBlockedError) throw new HttpError(403, e.message);
    throw new HttpError(502, `演播台素材拉取失败: ${(e as Error).message}`);
  }
  if (resp.status >= 400) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.top.L446", diagErr); });
    throw new HttpError(resp.status as ContentfulStatusCode, "素材不存在或不可访问");
  }
  const outHeaders = new Headers();
  for (const hk of ["content-type", "content-range", "accept-ranges", "content-length"]) {
    const v = resp.headers.get(hk);
    if (v) outHeaders.set(hk, v);
  }
  if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/octet-stream");
  outHeaders.set("x-content-type-options", "nosniff");
  if (isActiveStudioAssetType(outHeaders.get("content-type") || "")) {
    outHeaders.set("content-security-policy", STUDIO_SANDBOX_CSP);
  }
  outHeaders.set("cache-control", "private, max-age=300");
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
});

studioRoutes.get("/tasks/:task_id/video", async (c) => {
  const { base, token, trustedDefault } = await requireMediaUser(c);
  const tid = checkId(c.req.param("task_id"), "task_id");
  const range = c.req.header("range");
  let resp: Response;
  try {
    resp = await safeFetch(
      `${base}/api/tasks/${tid}/video`,
      {
        headers: filmkitHeaders(token, range ? { Range: range } : undefined),
        signal: AbortSignal.timeout(120_000),
      },
      { allowPrivate: trustedDefault, rejectRedirects: true },
    );
  } catch (e) {
    if (e instanceof SsrfBlockedError) throw new HttpError(403, e.message);
    throw new HttpError(502, `视频流拉取失败: ${(e as Error).message}`);
  }
  if (resp.status >= 400) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.top.L478", diagErr); });
    throw new HttpError(resp.status as ContentfulStatusCode, "成片视频尚未就绪");
  }
  const outHeaders = new Headers();
  for (const hk of ["content-range", "accept-ranges", "content-length", "etag", "last-modified", "content-type"]) {
    const v = resp.headers.get(hk);
    if (v) outHeaders.set(hk, v);
  }
  if (!outHeaders.has("content-type")) outHeaders.set("content-type", "video/mp4");
  if (!outHeaders.has("etag")) outHeaders.set("etag", `"studio-task-${tid}"`);
  outHeaders.set("cache-control", "private, max-age=604800, immutable");
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
});

studioRoutes.get("/episodes/:eid/stream-status", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  try {
    return c.json(await proxyJson(base, token, "GET", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/stream-video`, { trustedDefault, params: { check: "true" }, timeoutSec: 20 }));
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return c.json({ ready: false, variant: "" });
    throw e;
  }
});

studioRoutes.get("/episodes/:eid/latest-video", async (c) => {
  const { base, token, trustedDefault } = await requireMediaUser(c);
  const eid = checkId(c.req.param("eid"), "episode_id");
  const v = c.req.query("v");
  const quality = c.req.query("quality");
  const range = c.req.header("range");
  const detail = (await proxyJson(base, token, "GET", `/api/studio/episodes/${eid}`, { trustedDefault })) as {
    episode?: { last_task_id?: string; slug?: string };
    project?: { slug?: string };
  };
  const ep = detail.episode ?? {};
  const proj = detail.project ?? {};
  const tid = (ep.last_task_id || "").trim();
  const slugName = `${proj.slug || ""}_${ep.slug || ""}`.replace(/^_+|_+$/g, "");
  const headers = filmkitHeaders(token, range ? { Range: range } : undefined);

  const candidates: string[] = [];
  if (quality?.trim() === "stream") candidates.push(`${base}/api/studio/episodes/${eid}/stream-video`);
  if (tid) candidates.push(`${base}/api/tasks/${tid}/video`);
  if (slugName) {
    candidates.push(`${base}/api/studio/episodes/${eid}/video`);
    candidates.push(`${base}/api/assets?${new URLSearchParams({ path: `films/${slugName}/${slugName}_final.mp4` }).toString()}`);
  }

  for (const url of candidates) {
    try {
      const resp = await safeFetch(url, { headers, signal: AbortSignal.timeout(120_000) }, { allowPrivate: trustedDefault, rejectRedirects: true });
      if (resp.status === 200 || resp.status === 206) {
        const outHeaders = new Headers();
        for (const hk of ["content-range", "accept-ranges", "content-length", "etag", "last-modified", "content-type"]) {
          const val = resp.headers.get(hk);
          if (val) outHeaders.set(hk, val);
        }
        if (!outHeaders.has("content-type")) outHeaders.set("content-type", "video/mp4");
        const versionTag = tid || slugName || eid;
        const variant = url.endsWith("/stream-video") ? "-stream" : "";
        if (!outHeaders.has("etag")) outHeaders.set("etag", `"studio-ep-${eid}-${versionTag}${variant}"`);
        outHeaders.set("cache-control", v && tid && v.trim() === tid ? "private, max-age=604800, immutable" : "private, max-age=3600");
        return new Response(resp.body, { status: resp.status, headers: outHeaders });
      }
      await resp.body?.cancel();
    } catch {
      continue;
    }
  }
  throw new HttpError(404, "该剧集尚未渲染出可播放成片");
});

studioRoutes.post("/episodes/:eid/publish-to-chat", async (c) => {
  const { db, settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const eid = checkId(c.req.param("eid"), "episode_id");
  const body = await readOptJson(c);

  const detail = (await proxyJson(base, token, "GET", `/api/studio/episodes/${eid}`, { trustedDefault })) as {
    episode?: { title?: string; slug?: string; last_task_id?: string };
    project?: { id?: string; name?: string; slug?: string };
    shots?: { duration?: number }[];
  };
  const ep = detail.episode ?? {};
  const proj = detail.project ?? {};
  const shots = detail.shots ?? [];
  const projName = (proj.name || "未命名项目").trim();
  const epTitle = (ep.title || "成片").trim();
  const slugName = `${proj.slug || "studio"}_${ep.slug || "ep"}`.replace(/^_+|_+$/g, "");
  const tid = String(body.task_id || ep.last_task_id || "").trim();

  const candidates: string[] = [];
  if (tid) candidates.push(`${base}/api/tasks/${checkId(tid, "task_id")}/video`);
  candidates.push(`${base}/api/studio/episodes/${eid}/video`);
  candidates.push(`${base}/api/assets?${new URLSearchParams({ path: `films/${slugName}/${slugName}_final.mp4` }).toString()}`);

  let storedVideo: { canonicalUrl: string; key: string; sizeBytes: number } | null = null;
  for (const url of candidates) {
    try {
      const r = await safeFetch(
        url,
        { headers: filmkitHeaders(token), signal: AbortSignal.timeout(180_000) },
        { allowPrivate: trustedDefault, rejectRedirects: true },
      );
      if (r.status === 200) {
        if (r.body) {
          const streamed = await storeVideoStream(settings, user.id, `${slugName}_final.mp4`, r.body, "video/mp4", { minBytes: 4096 });
          if (streamed) {
            storedVideo = streamed;
            break;
          }
        } else {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 4096) {
            const canonicalUrl = await storeVideoBytes(settings, user.id, `${slugName}_final.mp4`, buf, "video/mp4");
            const key = canonicalUrl.replace(/^\/api\/media\/video\//, "");
            storedVideo = { canonicalUrl, key, sizeBytes: buf.length };
            break;
          }
        }
      } else {
        await r.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.top.L600", diagErr); });
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) throw new HttpError(403, err.message);
      continue;
    }
  }
  if (!storedVideo) throw new HttpError(404, "未找到该剧集的已渲染 MP4 成片，请先点击合成母带");

  const canonicalUrl = storedVideo.canonicalUrl;
  const signedUrl = signVideoUrl(canonicalUrl, settings.secretKey);
  const totalSec = shots.reduce((s, sh) => s + Number(sh.duration || 0), 0);
  const displayTitle = `《${projName}》${epTitle}`;
  const sizeMb = storedVideo.sizeBytes / (1024 * 1024);
  const userPrompt = String(body.note || "").trim() || `从演播台发布成片：${displayTitle}`;
  const assistantMd =
    `演播台成片已归档，可直接在对话内播放、全屏或缓存（${shots.length} 镜 · 约 ${totalSec.toFixed(1)}s · ${sizeMb.toFixed(1)} MB）：\n\n` +
    `![${displayTitle}](${canonicalUrl})\n\n` +
    `- 在演播台继续精修：[${displayTitle}](/studio?project=${proj.id || ""}&episode=${eid})`;

  const conv = await getOrCreateConversation(db, user, {
    conversationId: typeof body.conversation_id === "string" ? body.conversation_id : null,
    title: `演播台成片 · ${displayTitle}`,
    config: { execution_mode: "ai" },
  });
  await recordStorageObjectRefs(db, [
    { objectKey: storedVideo.key, ownerUserId: user.id, refType: "conversation", refId: conv.id },
  ]);
  await appendConversationTurns(db, conv.id, {
    settings,
    userId: user.id,
    question: userPrompt,
    answer: assistantMd,
  });
  await cacheDeletePrefix(redis, `ask_conv_list:${user.id}:`).catch((diagErr) => { logServerDiagIfUnexpected("studio.top.L634", diagErr); });

  return c.json({
    ok: true,
    conversation_id: conv.id,
    conversation_title: conv.title,
    title: displayTitle,
    video_url: signedUrl,
    canonical_video_url: canonicalUrl,
    size_bytes: storedVideo.sizeBytes,
  });
});

// ---- Settings, Story Confirm, Upscale & Multi-Platform Publish ----
studioRoutes.get("/settings", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/settings", { trustedDefault, timeoutSec: 15 }));
});

studioRoutes.put("/settings", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "PUT", "/api/studio/settings", { trustedDefault, payload: await readOptJson(c), timeoutSec: 15 }));
});

studioRoutes.post("/episodes/:eid/confirm-story", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  const body = await readOptJson(c);
  return c.json(
    await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/confirm-story`, {
      trustedDefault,
      payload: Object.keys(body).length ? body : { confirmed: true },
      timeoutSec: 15,
    }),
  );
});

studioRoutes.post("/episodes/:eid/batch-upscale", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/batch-upscale`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 30 }));
});

studioRoutes.get("/publish/platforms", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/publish/platforms", { trustedDefault, timeoutSec: 15 }));
});

function isTransientPublishGatewayError(err: unknown): err is HttpError {
  return err instanceof HttpError && (err.status === 502 || err.status === 503 || err.status === 504);
}

studioRoutes.post("/publish/agent/heartbeat", async (c) => {
  const { base, token, trustedDefault } = await requireAgentDevice(c);
  const payload = await readOptJson(c);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/publish/agent/heartbeat", { trustedDefault, payload, timeoutSec: 15 }));
  } catch (err) {
    if (isTransientPublishGatewayError(err)) {
      return c.json({ ok: true, transient_unavailable: true, retry_after_ms: 15000 });
    }
    throw err;
  }
});

studioRoutes.post("/publish/agent/claim", async (c) => {
  const { base, token, trustedDefault } = await requireAgentDevice(c);
  const payload = await readOptJson(c);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/publish/agent/claim", { trustedDefault, payload, timeoutSec: 15 }));
  } catch (err) {
    if (isTransientPublishGatewayError(err)) {
      return c.json({ ok: true, task: null, job: null, transient_unavailable: true, retry_after_ms: 15000 });
    }
    throw err;
  }
});

studioRoutes.post("/publish/agent/report", async (c) => {
  const { base, token, trustedDefault } = await requireAgentDevice(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/publish/agent/report", { trustedDefault, payload: await readOptJson(c), timeoutSec: 15 }));
});

studioRoutes.post("/publish/agent/login", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/publish/agent/login", { trustedDefault, payload: await readOptJson(c), timeoutSec: 20 }));
});

studioRoutes.get("/episodes/:eid/publish", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/publish`, { trustedDefault, timeoutSec: 30 }));
});

studioRoutes.post("/episodes/:eid/publish/prepare", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/publish/prepare`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 240 }));
});

studioRoutes.patch("/publish/jobs/:jid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "PATCH", `/api/studio/publish/jobs/${checkId(c.req.param("jid"), "job_id")}`, { trustedDefault, payload: await readOptJson(c), timeoutSec: 30 }));
});

studioRoutes.delete("/publish/jobs/:jid", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "DELETE", `/api/studio/publish/jobs/${checkId(c.req.param("jid"), "job_id")}`, { trustedDefault, timeoutSec: 30 }));
});

studioRoutes.post("/publish/jobs/:jid/dispatch", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(
    await proxyJson(base, token, "POST", `/api/studio/publish/jobs/${checkId(c.req.param("jid"), "job_id")}/dispatch`, {
      trustedDefault,
      payload: await readOptJson(c),
      extraHeaders: publicAssetHeaders(c, base),
      timeoutSec: 30,
    }),
  );
});

studioRoutes.post("/episodes/:eid/publish/dispatch-batch", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(
    await proxyJson(base, token, "POST", `/api/studio/episodes/${checkId(c.req.param("eid"), "episode_id")}/publish/dispatch-batch`, {
      trustedDefault,
      payload: await readOptJson(c),
      extraHeaders: publicAssetHeaders(c, base),
      timeoutSec: 60,
    }),
  );
});

studioRoutes.get("/publish/jobs/:jid/sync", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", `/api/studio/publish/jobs/${checkId(c.req.param("jid"), "job_id")}/sync`, { trustedDefault, timeoutSec: 15 }));
});

studioRoutes.post("/publish/jobs/:jid/confirm", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "POST", `/api/studio/publish/jobs/${checkId(c.req.param("jid"), "job_id")}/confirm`, { trustedDefault, payload: {}, timeoutSec: 15 }));
});

studioRoutes.get("/episodes/:eid/publish/bundle.zip", async (c) => {
  const { base, token, trustedDefault } = await requireMediaUser(c);
  const eid = checkId(c.req.param("eid"), "episode_id");
  let resp: Response;
  try {
    resp = await safeFetch(
      `${base}/api/studio/episodes/${eid}/publish/bundle.zip`,
      {
        headers: filmkitHeaders(token),
        signal: AbortSignal.timeout(180_000),
      },
      { allowPrivate: trustedDefault, rejectRedirects: true },
    );
  } catch (e) {
    if (e instanceof SsrfBlockedError) throw new HttpError(403, e.message);
    throw new HttpError(502, `拉取多平台分发包失败: ${(e as Error).message}`);
  }
  if (resp.status >= 400) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("studio.top.L772", diagErr); });
    throw new HttpError(resp.status as ContentfulStatusCode, "尚未生成多平台发布包");
  }
  const outHeaders = new Headers();
  outHeaders.set("content-type", "application/zip");
  const cd = resp.headers.get("content-disposition");
  outHeaders.set("content-disposition", cd || `attachment; filename="${eid}_publish_bundle.zip"`);
  const cl = resp.headers.get("content-length");
  if (cl) outHeaders.set("content-length", cl);
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
});
