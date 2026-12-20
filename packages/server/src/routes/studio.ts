// /api/studio: gateway proxy to filmkit studio engine, streaming media/videos & publish-to-chat
// (server/server/api/studio.py).
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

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
import { isPluginReady, resolveStudioConnection } from "../services/plugins";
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

export const COMPUTE_ACCOUNT_CACHE_TTL_MS = 30_000;
export const COMPUTE_ACCOUNT_STALE_TTL_MS = 300_000;
export const COMPUTE_ACCOUNT_CACHE_MAX = 64;

interface ComputeAccountCacheEntry {
  data: unknown;
  freshUntil: number;
  staleUntil: number;
}

type ComputeAccountCacheHit =
  | { state: "miss" }
  | { state: "fresh"; data: unknown }
  | { state: "stale"; data: unknown };

const computeAccountCache = new Map<string, ComputeAccountCacheEntry>();
const computeAccountInflight = new Map<string, Promise<unknown>>();
const computeAccountEpoch = new Map<string, number>();

function computeAccountCacheKey(userId: string, base: string): string {
  return `${userId}\0${base}`;
}

function getComputeAccountCacheState(key: string, now = Date.now()): ComputeAccountCacheHit {
  const entry = computeAccountCache.get(key);
  if (!entry) return { state: "miss" };
  if (entry.staleUntil <= now) {
    computeAccountCache.delete(key);
    return { state: "miss" };
  }
  // Touch key for LRU eviction order
  computeAccountCache.delete(key);
  computeAccountCache.set(key, entry);
  if (entry.freshUntil > now) return { state: "fresh", data: entry.data };
  return { state: "stale", data: entry.data };
}

function setComputeAccountCache(key: string, data: unknown, now = Date.now()): void {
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
    freshUntil: now + COMPUTE_ACCOUNT_CACHE_TTL_MS,
    staleUntil: now + COMPUTE_ACCOUNT_STALE_TTL_MS,
  });
}

function startComputeAccountFetch(
  key: string,
  base: string,
  token: string,
  trustedDefault: boolean,
  refresh: boolean,
): Promise<unknown> {
  const epoch = refresh ? bumpComputeAccountEpoch(key) : (computeAccountEpoch.get(key) ?? 0);
  const reqPromise = proxyJson(base, token, "GET", "/api/studio/compute/account", {
    trustedDefault,
    params: { refresh: refresh ? "true" : "false" },
    timeoutSec: 45,
  }).then((data) => {
    if ((computeAccountEpoch.get(key) ?? 0) === epoch) {
      setComputeAccountCache(key, data);
    }
    return data;
  });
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

function bumpComputeAccountEpoch(key: string): number {
  const next = (computeAccountEpoch.get(key) ?? 0) + 1;
  computeAccountEpoch.set(key, next);
  if (computeAccountEpoch.size > COMPUTE_ACCOUNT_CACHE_MAX * 4) {
    const oldest = computeAccountEpoch.keys().next().value;
    if (oldest !== undefined) computeAccountEpoch.delete(oldest);
  }
  return next;
}

function invalidateComputeAccountCache(userId: string, base: string): void {
  const key = computeAccountCacheKey(userId, base);
  computeAccountCache.delete(key);
  computeAccountInflight.delete(key);
  bumpComputeAccountEpoch(key);
}

export function clearComputeAccountCacheForTests(): void {
  computeAccountCache.clear();
  computeAccountInflight.clear();
  computeAccountEpoch.clear();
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

async function assertStudioBaseAllowed(settings: Settings, base: string): Promise<boolean> {
  if (isSameOrigin(base, settings.studioFilmkitUrl)) return true;
  const checked = await verifyPublicUrl(base);
  if (!checked.ok) {
    throw new HttpError(403, `不允许的演播台引擎地址: ${checked.reason}`);
  }
  return false;
}

async function requireStudio(c: Context<AppEnv>): Promise<{ user: UserRow; base: string; token: string; trustedDefault: boolean }> {
  const user = await currentUser(c);
  const [base, token] = resolveStudioConnection(c.var.deps.settings, user);
  const trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base);
  return { user, base, token, trustedDefault };
}

async function requireAgentDevice(c: Context<AppEnv>): Promise<{ user: UserRow; base: string; token: string; trustedDefault: boolean }> {
  const user = await currentUserOrCollector(c);
  const [base, token] = resolveStudioConnection(c.var.deps.settings, user);
  const trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base);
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
  const trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base);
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
    trustedDefault = await assertStudioBaseAllowed(c.var.deps.settings, base);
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

studioRoutes.get("/compute/status", async (c) => {
  const { base, token, trustedDefault } = await requireStudio(c);
  return c.json(await proxyJson(base, token, "GET", "/api/studio/compute/status", { trustedDefault, timeoutSec: 15 }));
});

studioRoutes.get("/compute/account", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  const refresh = (c.req.query("refresh") ?? "").toLowerCase() === "true" || c.req.query("refresh") === "1";
  const key = computeAccountCacheKey(user.id, base);

  if (!refresh) {
    const hit = getComputeAccountCacheState(key);
    if (hit.state === "fresh") {
      return c.json(hit.data);
    }
    if (hit.state === "stale") {
      if (!computeAccountInflight.has(key)) {
        // Stale-While-Revalidate: serve stale immediately and coalesce a single background refresh.
        void startComputeAccountFetch(key, base, token, trustedDefault, false).catch((err) => {
          logServerDiagIfUnexpected("studio.computeAccount.swrRefresh", err);
        });
      }
      return c.json(hit.data);
    }
    const inflight = computeAccountInflight.get(key);
    if (inflight) return c.json(await inflight);
  }

  return c.json(await startComputeAccountFetch(key, base, token, trustedDefault, refresh));
});

studioRoutes.post("/compute/sessions/stop", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  invalidateComputeAccountCache(user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/sessions/stop", { trustedDefault, payload: await readOptJson(c), timeoutSec: 150 }));
  } finally {
    invalidateComputeAccountCache(user.id, base);
  }
});

studioRoutes.post("/compute/start", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  invalidateComputeAccountCache(user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/start", { trustedDefault, payload: await readOptJson(c), timeoutSec: 30 }));
  } finally {
    invalidateComputeAccountCache(user.id, base);
  }
});

studioRoutes.post("/compute/stop", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  invalidateComputeAccountCache(user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/stop", { trustedDefault, timeoutSec: 150 }));
  } finally {
    invalidateComputeAccountCache(user.id, base);
  }
});

studioRoutes.post("/compute/extend", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  invalidateComputeAccountCache(user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/extend", { trustedDefault, payload: await readOptJson(c), timeoutSec: 15 }));
  } finally {
    invalidateComputeAccountCache(user.id, base);
  }
});

studioRoutes.post("/compute/bind", async (c) => {
  const { user, base, token, trustedDefault } = await requireStudio(c);
  invalidateComputeAccountCache(user.id, base);
  try {
    return c.json(await proxyJson(base, token, "POST", "/api/studio/compute/bind", { trustedDefault, payload: await readOptJson(c), timeoutSec: 20 }));
  } finally {
    invalidateComputeAccountCache(user.id, base);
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

studioRoutes.post("/publish/agent/heartbeat", async (c) => {
  const { base, token, trustedDefault } = await requireAgentDevice(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/publish/agent/heartbeat", { trustedDefault, payload: await readOptJson(c), timeoutSec: 15 }));
});

studioRoutes.post("/publish/agent/claim", async (c) => {
  const { base, token, trustedDefault } = await requireAgentDevice(c);
  return c.json(await proxyJson(base, token, "POST", "/api/studio/publish/agent/claim", { trustedDefault, payload: await readOptJson(c), timeoutSec: 15 }));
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
