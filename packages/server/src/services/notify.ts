// Phone push notifications: native APNs (HTTP/2 + Live Activity), Expo, Bark & ntfy (server/server/services/notify_service.py).
import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import * as http2 from "node:http2";

import { eq, sql, type SQL } from "drizzle-orm";
import type { Redis } from "ioredis";
import { SignJWT } from "jose";

import type { Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { users } from "../db/pulled/schema";
import { hostForCheck, isLocalOrPrivateHostname, isPublicIp } from "./public-address";
import { safeFetch } from "./safe-fetch";
import { publishEvent } from "./sse";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";

const RISKY_PUSHES_PER_TASK = 5;
const RISKY_KEY = "risky-pushes:";
const RISKY_TTL_MS = 86_400 * 1000;
const MAX_RISKY_ENTRIES = 5000;
const MAX_RECENT_PUSHES = 5000;
const DEDUP_WINDOW_SECONDS = 120;
const DEDUP_KEY = "push-dedup:";

const riskyPushCounts = new Map<string, { count: number; expiresAt: number }>();
const recentPushes = new Map<string, number>();
const apnsJwtCache = new Map<string, { token: string; exp: number }>();

export function parsePushUrl(raw: string | null | undefined): [string, string, string] | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (!parts.length) return null;
  const netloc = parsed.host;
  if (netloc.includes("api.day.app")) {
    if (parsed.protocol !== "https:") return null;
    return ["bark", `https://${netloc}`, parts[0]!];
  }
  if (netloc.includes("ntfy") || parts.length === 1) {
    return ["ntfy", `${parsed.protocol}//${netloc}/${parts[0]}`, parts[0]!];
  }
  return ["bark", `${parsed.protocol}//${netloc}`, parts[0]!];
}

export function maskPushUrl(raw: string | null | undefined): string | null {
  const res = parsePushUrl(raw);
  if (!res) return null;
  const [provider, target, key] = res;
  if (provider === "bark") return `${target}/${key.slice(0, 4)}…`;
  return `${target.slice(0, target.length - key.length)}${key.slice(0, 4)}…`;
}

export { isPublicIp };

export async function sendBark(
  pushUrl: string,
  title: string,
  body: string,
  opts: { url?: string | null; level?: string; resolveDns?: (host: string) => Promise<string[]> } = {},
): Promise<boolean> {
  const parsed = parsePushUrl(pushUrl);
  if (!parsed) return false;
  const [provider, target, key] = parsed;
  const host = hostForCheck(new URL(target).hostname);
  if (isLocalOrPrivateHostname(host)) return false;
  const level = opts.level ?? "active";
  const fetchOpts = { allowPrivate: false, rejectRedirects: true, ...(opts.resolveDns ? { resolveDns: opts.resolveDns } : {}) };

  if (provider === "ntfy") {
    const headers: Record<string, string> = {
      Title: Buffer.from(title, "utf8").toString("latin1"),
      Priority: level === "timeSensitive" ? "urgent" : "default",
      Tags: "robot,memento",
    };
    if (opts.url) headers.Click = opts.url;
    try {
      const resp = await safeFetch(
        target,
        {
          method: "POST",
          body: Buffer.from(body, "utf8"),
          headers,
          signal: AbortSignal.timeout(10_000),
        },
        fetchOpts,
      );
      await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("notify.sendBark.L92", diagErr); });
      return resp.status === 200 || resp.status === 201;
    } catch {
      return false;
    }
  }

  const payload: Record<string, unknown> = { device_key: key, title, body, group: "Memento", level };
  if (opts.url) payload.url = opts.url;
  try {
    const resp = await safeFetch(
      `${target}/push`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      },
      fetchOpts,
    );
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("notify.sendBark.L112", diagErr); });
    return resp.status === 200;
  } catch {
    return false;
  }
}

async function getApnsJwt(settings: Settings): Promise<string | null> {
  const authKey = settings.apnsAuthKey;
  const keyId = settings.apnsKeyId;
  const teamId = settings.apnsTeamId;
  if (!authKey || !keyId || !teamId) return null;
  const now = Math.floor(Date.now() / 1000);
  const cached = apnsJwtCache.get(keyId);
  if (cached && now < cached.exp) return cached.token;
  let pem = authKey.trim();
  if (!pem.startsWith("-----BEGIN")) {
    try {
      pem = Buffer.from(pem, "base64").toString("utf8");
    } catch (diagErr) {
      logServerDiag("notify.getApnsJwt.L131", diagErr);
    }
  }
  try {
    const keyObj = createPrivateKey(pem);
    const token = await new SignJWT({ iss: teamId, iat: now }).setProtectedHeader({ alg: "ES256", kid: keyId }).sign(keyObj);
    apnsJwtCache.set(keyId, { token, exp: now + 3000 });
    return token;
  } catch {
    return null;
  }
}

const APNS_IDLE_TIMEOUT_MS = 4 * 60_000;

interface PooledApnsSession {
  session: http2.ClientHttp2Session;
  activeStreams: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const apnsSessionPool = new Map<string, PooledApnsSession>();
type ApnsConnectFn = (authority: string) => http2.ClientHttp2Session;
let apnsConnectFn: ApnsConnectFn = (authority) => http2.connect(authority);

export function setApnsConnectForTests(fn: ApnsConnectFn | null): void {
  apnsConnectFn = fn ?? ((authority) => http2.connect(authority));
}

export function isRetryableApnsTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message : "";
  if (
    code === "ERR_HTTP2_STREAM_CANCEL" ||
    code === "ERR_HTTP2_GOAWAY_SESSION" ||
    code === "ERR_HTTP2_INVALID_SESSION" ||
    code === "ERR_HTTP2_SESSION_ERROR" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT"
  ) {
    return true;
  }
  return /pending stream has been canceled|goaway|session has been destroyed|stream closed|apns timeout/i.test(msg);
}

function isApnsSessionUsable(entry: PooledApnsSession | undefined): entry is PooledApnsSession {
  return Boolean(entry && !entry.session.closed && !entry.session.destroyed);
}

function evictApnsSession(host: string, expected?: PooledApnsSession, destroy = false): void {
  const cur = apnsSessionPool.get(host);
  if (!cur || (expected && cur !== expected)) return;
  apnsSessionPool.delete(host);
  if (cur.idleTimer) {
    clearTimeout(cur.idleTimer);
    cur.idleTimer = null;
  }
  try {
    if (destroy) {
      cur.session.destroy();
    } else if (!cur.session.closed && !cur.session.destroyed) {
      cur.session.close();
    }
  } catch (err) {
    logServerDiagIfUnexpected("notify.apns.evictClose", err, { host }, {
      extraExpectedCodes: ["ERR_HTTP2_INVALID_SESSION", "ERR_HTTP2_SESSION_ERROR"],
    });
  }
}

function armApnsIdleTimer(host: string, entry: PooledApnsSession): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.activeStreams > 0) {
    entry.idleTimer = null;
    return;
  }
  entry.session.unref?.();
  entry.idleTimer = setTimeout(() => {
    if (entry.activeStreams === 0) {
      evictApnsSession(host, entry, false);
    }
  }, APNS_IDLE_TIMEOUT_MS);
  entry.idleTimer.unref?.();
}

function getOrCreateApnsSession(host: string): PooledApnsSession {
  const existing = apnsSessionPool.get(host);
  if (isApnsSessionUsable(existing)) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    return existing;
  }
  if (existing) evictApnsSession(host, existing, true);

  const session = apnsConnectFn(`https://${host}`);
  const entry: PooledApnsSession = { session, activeStreams: 0, idleTimer: null };
  apnsSessionPool.set(host, entry);

  session.on("error", () => evictApnsSession(host, entry, true));
  session.on("goaway", () => evictApnsSession(host, entry, false));
  session.on("close", () => evictApnsSession(host, entry, false));
  session.on("frameError", () => evictApnsSession(host, entry, true));
  return entry;
}

export function closeApnsSessionsForTests(): void {
  for (const host of [...apnsSessionPool.keys()]) {
    evictApnsSession(host, undefined, true);
  }
  apnsConnectFn = (authority) => http2.connect(authority);
}

export function getApnsPoolSizeForTests(): number {
  return apnsSessionPool.size;
}

function http2PostJsonOnce(
  host: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs = 8000,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const entry = getOrCreateApnsSession(host);
    const { session } = entry;
    entry.activeStreams++;
    session.ref?.();

    let done = false;
    let req: http2.ClientHttp2Stream | null = null;

    const cleanup = (evictDestroy: boolean) => {
      entry.activeStreams = Math.max(0, entry.activeStreams - 1);
      if (evictDestroy || session.closed || session.destroyed) {
        evictApnsSession(host, entry, evictDestroy);
      } else {
        armApnsIdleTimer(host, entry);
      }
    };

    const finish = (err: Error | null, res?: { status: number; text: string }, evictDestroy = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session.off("error", onSessionError);
      session.off("close", onSessionClose);
      cleanup(evictDestroy);
      if (err) reject(err);
      else resolve(res!);
    };

    const onSessionError = (e: Error) => {
      finish(e, undefined, true);
    };
    const onSessionClose = () => {
      finish(Object.assign(new Error("APNs HTTP/2 session closed"), { code: "ERR_HTTP2_INVALID_SESSION" }), undefined, false);
    };
    session.on("error", onSessionError);
    session.on("close", onSessionClose);

    const timer = setTimeout(() => {
      try {
        req?.close(http2.constants.NGHTTP2_CANCEL);
      } catch (err) {
        logServerDiagIfUnexpected("notify.apns.timeoutCancel", err, { host }, {
          extraExpectedCodes: ["ERR_HTTP2_INVALID_STREAM", "ERR_HTTP2_INVALID_SESSION"],
        });
      }
      finish(Object.assign(new Error("APNs timeout"), { code: "ETIMEDOUT" }), undefined, true);
    }, timeoutMs);
    timer.unref?.();

    try {
      req = session.request({ ":method": "POST", ":path": path, "content-type": "application/json", ...headers });
    } catch (e) {
      finish(e instanceof Error ? e : new Error(String(e)), undefined, true);
      return;
    }

    let status = 0;
    const chunks: Buffer[] = [];
    req.on("response", (h) => {
      status = Number(h[":status"] ?? 0);
    });
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      finish(null, { status, text: Buffer.concat(chunks).toString("utf8") }, false);
    });
    req.on("aborted", () => {
      finish(Object.assign(new Error("APNs HTTP/2 stream aborted"), { code: "ERR_HTTP2_STREAM_CANCEL" }), undefined, true);
    });
    req.on("error", (e) => {
      finish(e instanceof Error ? e : new Error(String(e)), undefined, isRetryableApnsTransportError(e));
    });
    req.end(JSON.stringify(body));
  });
}

async function postApnsJsonWithRetry(
  postFn: typeof http2PostJsonOnce,
  host: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs = 8000,
): Promise<{ status: number; text: string }> {
  try {
    return await postFn(host, path, headers, body, timeoutMs);
  } catch (err) {
    if (!isRetryableApnsTransportError(err)) throw err;
    if (postFn === http2PostJsonOnce) {
      evictApnsSession(host, undefined, true);
    }
    return await postFn(host, path, headers, body, timeoutMs);
  }
}

export async function http2PostJson(
  host: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs = 8000,
): Promise<{ status: number; text: string }> {
  return postApnsJsonWithRetry(http2PostJsonOnce, host, path, headers, body, timeoutMs);
}

function filterApnsTokens(tokens: string[]): string[] {
  return [
    ...new Set(
      tokens
        .map((t) => t.trim())
        .filter(
          (t) =>
            Boolean(t) &&
            !t.startsWith("ExponentPushToken") &&
            !t.startsWith("ExpoPushToken") &&
            !t.startsWith("client_") &&
            !t.startsWith("memento_") &&
            !t.startsWith("ios_"),
        ),
    ),
  ];
}

export async function sendApnsPush(
  settings: Settings,
  tokens: string[],
  title: string,
  body: string,
  opts: { url?: string | null; level?: string } = {},
): Promise<boolean> {
  const apnsTokens = filterApnsTokens(tokens);
  if (!apnsTokens.length) return false;
  const jwt = await getApnsJwt(settings);
  if (!jwt) return false;

  const aps: Record<string, unknown> = {
    alert: { title, body },
    sound: "default",
    badge: 1,
    "mutable-content": 1,
    "content-available": 1,
  };
  if (opts.level === "timeSensitive") aps["interruption-level"] = "time-sensitive";
  const payload: Record<string, unknown> = { aps };
  if (opts.url) {
    payload.url = opts.url;
    payload.body = { url: opts.url };
    payload.data = { url: opts.url };
  }
  const headers = {
    authorization: `bearer ${jwt}`,
    "apns-topic": settings.apnsBundleId,
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-expiration": String(Math.floor(Date.now() / 1000) + 86400 * 3),
  };
  const hosts = settings.apnsProduction
    ? ["api.push.apple.com", "api.sandbox.push.apple.com"]
    : ["api.sandbox.push.apple.com", "api.push.apple.com"];
  let delivered = 0;
  for (const tok of apnsTokens) {
    for (const host of hosts) {
      try {
        const res = await http2PostJson(host, `/3/device/${tok}`, headers, payload, 10_000);
        if (res.status === 200) {
          delivered++;
          break;
        }
        if (res.status === 400 && res.text.includes("BadDeviceToken")) continue;
      } catch (diagErr) {
        logServerDiagIfUnexpected("notify.sendApnsPush.L244", diagErr);
      }
    }
  }
  return delivered > 0;
}

export function normalizeLiveActivityEngine(
  executionMode?: string | null,
  model?: string | null,
): string {
  const raw = String(executionMode || "").toLowerCase().trim();
  if (raw === "gemini" || raw.includes("gemini-cli")) return "Gemini";
  if (raw.includes("antigravity") || raw.includes("agy")) return "AGY";
  if (raw.includes("claude")) return "Claude";
  if (raw.includes("codex") || raw.includes("openai") || raw.includes("gpt")) return "Codex";
  if (raw.includes("workbuddy") || raw.includes("codebuddy") || raw === "wb") return "WB";
  if (raw === "cursor" || raw.includes("cursor-agent")) return "Cursor";
  if (raw === "opencode" || raw.includes("opencode")) return "OpenCode";
  if (raw === "kiro" || raw.includes("kiro")) return "Kiro";
  if (raw === "copilot" || raw.includes("copilot")) return "Copilot";
  if (raw === "shell" || raw === "bash" || raw === "sh") return "Shell";

  const mod = String(model || "").toLowerCase().trim();
  if (mod.includes("claude")) return "Claude";
  if (mod.includes("gemini") || mod.includes("antigravity")) return "AGY";
  if (mod.includes("codex") || mod.includes("gpt") || mod.includes("o1") || mod.includes("o3") || mod.includes("o4")) {
    return "Codex";
  }
  return "AI";
}

export async function sendApnsLiveActivity(
  settings: Settings,
  db: Db,
  tokens: string[],
  event: string,
  contentState: Record<string, unknown>,
  opts: {
    attributes?: Record<string, unknown>;
    alert?: Record<string, unknown>;
    dismissalDate?: number | null;
    priority?: string;
    userId?: string | null;
    postJson?: typeof http2PostJson;
  } = {},
): Promise<boolean> {
  const jwt = await getApnsJwt(settings);
  if (!jwt) {
    console.warn(`[apns-live-activity] skipped event=${event}: missing or invalid APNs auth key/credentials`);
    return false;
  }
  const valid = [...new Set(tokens.map((t) => t.trim()).filter((t) => t.length >= 32 && /^[0-9a-fA-F]+$/.test(t)))];
  if (!valid.length) return false;

  const nowTs = Math.floor(Date.now() / 1000);
  const aps: Record<string, unknown> = { timestamp: nowTs, event, "content-state": contentState };
  if (event === "start" && opts.attributes) {
    aps["attributes-type"] = "MementoTaskAttributes";
    aps.attributes = opts.attributes;
  }
  if (opts.alert) aps.alert = opts.alert;
  if (opts.dismissalDate != null) aps["dismissal-date"] = opts.dismissalDate;

  const headers = {
    authorization: `bearer ${jwt}`,
    "apns-topic": `${settings.apnsBundleId}.push-type.liveactivity`,
    "apns-push-type": "liveactivity",
    "apns-priority": opts.priority ?? "10",
    "apns-expiration": String(nowTs + 3600),
  };
  const hosts = settings.apnsProduction
    ? ["api.push.apple.com", "api.sandbox.push.apple.com"]
    : ["api.sandbox.push.apple.com", "api.push.apple.com"];
  const postFn = opts.postJson ?? http2PostJsonOnce;
  let delivered = 0;
  const dead = new Set<string>();
  for (const tok of valid) {
    let tokenDelivered = false;
    let tokenDead = false;
    for (const host of hosts) {
      try {
        const res = await postApnsJsonWithRetry(postFn, host, `/3/device/${tok}`, headers, { aps }, 8000);
        if (res.status === 200) {
          delivered++;
          tokenDelivered = true;
          tokenDead = false;
          break;
        }
        if (res.status === 410 || (res.status === 400 && res.text.includes("BadDeviceToken"))) {
          tokenDead = true;
          continue;
        }
        if (res.status === 403 && res.text.includes("ExpiredProviderToken") && settings.apnsKeyId) {
          apnsJwtCache.delete(settings.apnsKeyId);
        }
        console.warn(
          `[apns-live-activity] host=${host} event=${event} status=${res.status} tok=${tok.slice(0, 8)}... body=${res.text.slice(0, 160)}`,
        );
        break;
      } catch (err) {
        if (isRetryableApnsTransportError(err)) {
          logWarnThrottled(`apns-live-activity:transport:${host}`, `[apns-live-activity] transient HTTP/2 transport error on ${host}`, {
            event,
            tok: `${tok.slice(0, 8)}...`,
            err: formatErr(err),
          });
        } else {
          console.warn(
            `[apns-live-activity] host=${host} event=${event} tok=${tok.slice(0, 8)}... error=${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    if (!tokenDelivered && tokenDead) {
      dead.add(tok);
    }
  }
  if (dead.size && opts.userId) {
    void pruneDeadTokens(db, opts.userId, dead);
  }
  return delivered > 0;
}

export interface NotifySettingsDelta {
  set?: Record<string, unknown>;
  unset?: string[];
}

const notifySettingsChains = new Map<string, Promise<unknown>>();

function normalizePrefsObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

function applyDeltaInMemory(current: Record<string, unknown>, delta: NotifySettingsDelta): Record<string, unknown> {
  const next = { ...current };
  for (const k of delta.unset ?? []) delete next[k];
  if (delta.set) Object.assign(next, delta.set);
  return next;
}

/**
 * Concurrency-safe update of `users.notify_settings` JSONB:
 * - On real PostgreSQL (`db.transaction` available): locks the user row with `SELECT ... FOR UPDATE`
 *   and applies an atomic JSONB merge/delete (`COALESCE(notify_settings, '{}'::jsonb) - ... || $patch::jsonb`)
 *   so concurrent push-feed, device-token, live-activity, and settings writes NEVER clobber each other.
 * - On minimal non-transactional unit-test DB mocks: serializes per user in-process and writes cleanly.
 */
export async function updateUserNotifySettings(
  db: Db,
  userId: string,
  mutator: (current: Record<string, unknown>) => NotifySettingsDelta | null,
): Promise<Record<string, unknown> | null> {
  const run = async (): Promise<Record<string, unknown> | null> => {
    const dbWithTx = db as Db & { transaction?: Db["transaction"] };
    if (typeof dbWithTx.transaction === "function") {
      return await dbWithTx.transaction(async (tx) => {
        const sel = tx
          .select({ notifySettings: users.notifySettings })
          .from(users)
          .where(eq(users.id, userId));
        const lockable = sel as unknown as {
          for?: (mode: "update") => { limit: (n: number) => Promise<Array<{ notifySettings: unknown }>> };
          limit: (n: number) => Promise<Array<{ notifySettings: unknown }>>;
        };
        const [row] = await (typeof lockable.for === "function" ? lockable.for("update").limit(1) : lockable.limit(1));
        if (!row) return null;
        const current = normalizePrefsObject(row.notifySettings);
        const delta = mutator(current);
        if (!delta) return current;
        const unsetKeys = (delta.unset ?? []).filter((k) => typeof k === "string" && k.length > 0);
        const setObj = delta.set ? withoutNul(delta.set) : {};
        const hasSet = Object.keys(setObj).length > 0;
        if (!unsetKeys.length && !hasSet) return current;

        let expr: SQL = sql`COALESCE(${users.notifySettings}, '{}'::jsonb)`;
        for (const k of unsetKeys) {
          expr = sql`(${expr} - ${k})`;
        }
        if (hasSet) {
          expr = sql`(${expr} || ${JSON.stringify(setObj)}::jsonb)`;
        }
        await tx
          .update(users)
          .set({ notifySettings: expr as unknown as Record<string, unknown> })
          .where(eq(users.id, userId));
        return applyDeltaInMemory(current, delta);
      });
    }

    // Minimal unit-test DB mock fallback (no `transaction` / `.for("update")`)
    const [row] = await db
      .select({ id: users.id, notifySettings: users.notifySettings })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return null;
    const current = normalizePrefsObject(row.notifySettings);
    const delta = mutator(current);
    if (!delta) return current;
    const next = applyDeltaInMemory(current, delta);
    await db.update(users).set({ notifySettings: withoutNul(next) }).where(eq(users.id, userId));
    return next;
  };

  const prev = notifySettingsChains.get(userId) ?? Promise.resolve();
  const nextPromise = prev.catch((diagErr) => { logServerDiag("notify.nextPromise.L441", diagErr); }).then(run);
  notifySettingsChains.set(userId, nextPromise);
  try {
    return await nextPromise;
  } finally {
    if (notifySettingsChains.get(userId) === nextPromise) {
      notifySettingsChains.delete(userId);
    }
  }
}

async function pruneDeadTokens(db: Db, userId: string, dead: Set<string>) {
  try {
    await updateUserNotifySettings(db, userId, (prefs) => {
      let changed = false;
      const set: Record<string, unknown> = {};
      const actMap = { ...((prefs.live_activity_tokens as Record<string, string> | undefined) ?? {}) };
      for (const [cid, tok] of Object.entries(actMap)) {
        if (dead.has(tok)) {
          delete actMap[cid];
          changed = true;
        }
      }
      if (changed) set.live_activity_tokens = actMap;
      const startList = Array.isArray(prefs.live_activity_start_tokens) ? (prefs.live_activity_start_tokens as string[]) : [];
      const nextStart = startList.filter((t) => !dead.has(t));
      if (nextStart.length !== startList.length) {
        set.live_activity_start_tokens = nextStart;
        changed = true;
      }
      return changed ? { set } : null;
    });
  } catch (diagErr) {
    logServerDiag("notify.pruneDeadTokens.L473", diagErr);
  }
}

/** R-ISLAND-CLEANUP: never let non-terminal Live Activity steps contain completion trigger words. */
export function sanitizeLiveActivityStep(step: string, status = "running", event = "update"): string {
  let text = (step || "").replace(/[\r\n]/g, " ").trim();
  if (event !== "end" && !["done", "error", "cancelled"].includes(status)) {
    text = text.replaceAll("已完成", "已就绪").replaceAll("完成", "就绪").replaceAll("已结束", "收尾中").replaceAll("已停止", "暂停中");
  }
  return [...text].slice(0, 90).join("");
}

export async function sendExpoPush(
  tokens: string[],
  title: string,
  body: string,
  opts: { url?: string | null; level?: string } = {},
): Promise<boolean> {
  const messages = tokens
    .filter((t) => t.startsWith("ExponentPushToken") || t.startsWith("ExpoPushToken"))
    .map((to) => ({
      to,
      title,
      body,
      sound: "default",
      priority: opts.level === "timeSensitive" ? "high" : "default",
      data: opts.url ? { url: opts.url } : {},
      _displayInForeground: true,
    }));
  if (!messages.length) return false;
  try {
    const resp = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(messages),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    return resp.status === 200;
  } catch {
    return false;
  }
}

function extractCoreBody(body: string): string {
  let core = (body || "").trim();
  const colon = core.indexOf("：");
  if (colon >= 0) core = core.slice(colon + 1).trim();
  const paren = core.indexOf("（期间 ");
  if (paren >= 0) core = core.slice(0, paren).trim();
  return core;
}

export async function isDuplicatePush(redis: Redis | null, userId: string, title: string, body: string): Promise<boolean> {
  const cleanTitle = (title || "").trim();
  const cleanBody = (body || "").trim();
  const key = `${userId}:${cleanTitle}:${cleanBody}`;
  const coreBody = extractCoreBody(cleanBody);
  const coreKey = coreBody ? `${userId}:${cleanTitle}:${coreBody}` : key;

  if (redis) {
    try {
      const digest = createHash("sha1").update(coreKey, "utf8").digest("hex");
      const ok = await redis.set(DEDUP_KEY + digest, "1", "EX", DEDUP_WINDOW_SECONDS, "NX");
      return !ok;
    } catch (diagErr) {
      logServerDiagIfUnexpected("notify.isDuplicatePush.L540", diagErr);
    }
  }
  const now = Date.now() / 1000;
  for (const [k, ts] of recentPushes) if (now - ts > DEDUP_WINDOW_SECONDS * 2) recentPushes.delete(k);
  const last = recentPushes.get(key);
  if (last !== undefined && now - last < DEDUP_WINDOW_SECONDS) return true;
  const coreLast = recentPushes.get(coreKey);
  if (coreLast !== undefined && now - coreLast < DEDUP_WINDOW_SECONDS) return true;
  while (recentPushes.size >= MAX_RECENT_PUSHES) {
    const oldest = recentPushes.keys().next().value;
    if (oldest === undefined) break;
    recentPushes.delete(oldest);
  }
  recentPushes.set(key, now);
  recentPushes.set(coreKey, now);
  return false;
}

export async function notifyUser(
  deps: { db: Db; settings: Settings; redis: () => Redis | null },
  userId: string | null | undefined,
  kind: string,
  title: string,
  body: string,
  opts: { url?: string | null } = {},
): Promise<boolean> {
  if (!userId) return false;
  const redis = deps.redis();
  if (await isDuplicatePush(redis, userId, title, body)) return true;
  const [user] = await deps.db
    .select({ id: users.id, notifySettings: users.notifySettings })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const prefs = (user?.notifySettings && typeof user.notifySettings === "object" ? user.notifySettings : {}) as Record<string, unknown>;
  const toggleMap: Record<string, string> = {
    risky: "notify_risky",
    health: "notify_health",
    learning: "notify_learning",
    todo: "notify_todo",
  };
  const toggleKey = toggleMap[kind] ?? "notify_task_done";
  if (prefs[toggleKey] === false) return false;
  const level = kind === "risky" ? "timeSensitive" : "active";

  const item = {
    id: randomUUID(),
    kind,
    title,
    body,
    url: opts.url ?? null,
    created_at: new Date().toISOString().replace("Z", "+00:00"),
  };
  if (user) {
    await updateUserNotifySettings(deps.db, userId, (current) => {
      const feed = Array.isArray(current.recent_notifications) ? [...(current.recent_notifications as unknown[])] : [];
      feed.unshift(item);
      return { set: { recent_notifications: feed.slice(0, 30) } };
    }).catch((diagErr) => { logServerDiag("notify.notifyUser.L596", diagErr); });
  }
  publishEvent("notification", item, userId);

  const deviceTokens = Array.isArray(prefs.device_tokens) ? (prefs.device_tokens as string[]) : [];
  if (deviceTokens.length) {
    const apnsTokens = filterApnsTokens(deviceTokens);
    const expoTokens = [...new Set(deviceTokens.map((t) => t.trim()).filter((t) => t.startsWith("ExponentPushToken") || t.startsWith("ExpoPushToken")))];
    if (apnsTokens.length) await sendApnsPush(deps.settings, apnsTokens, title, body, { url: opts.url, level });
    else if (expoTokens.length) await sendExpoPush(expoTokens, title, body, { url: opts.url, level });
  }
  if (typeof prefs.bark_url === "string" && prefs.bark_url) {
    await sendBark(prefs.bark_url, title, body, { url: opts.url, level });
  }
  return true;
}

export async function allowRiskyPush(redis: Redis | null, taskId: string): Promise<boolean> {
  if (redis) {
    try {
      const pipe = redis.pipeline();
      pipe.incr(RISKY_KEY + taskId);
      pipe.expire(RISKY_KEY + taskId, 86400);
      const res = await pipe.exec();
      const count = Number(res?.[0]?.[1] ?? 0);
      return count <= RISKY_PUSHES_PER_TASK;
    } catch (diagErr) {
      logServerDiagIfUnexpected("notify.allowRiskyPush.L626", diagErr);
    }
  }
  const nowMs = Date.now();
  const hit = riskyPushCounts.get(taskId);
  const c = hit && hit.expiresAt > nowMs ? hit.count : 0;
  if (c >= RISKY_PUSHES_PER_TASK) return false;
  if (!riskyPushCounts.has(taskId) && riskyPushCounts.size >= MAX_RISKY_ENTRIES) {
    for (const [k, v] of riskyPushCounts) if (v.expiresAt <= nowMs) riskyPushCounts.delete(k);
    while (riskyPushCounts.size >= MAX_RISKY_ENTRIES) {
      const oldest = riskyPushCounts.keys().next().value;
      if (oldest === undefined) break;
      riskyPushCounts.delete(oldest);
    }
  }
  riskyPushCounts.delete(taskId);
  riskyPushCounts.set(taskId, { count: c + 1, expiresAt: nowMs + RISKY_TTL_MS });
  return true;
}

export function taskLink(settings: Settings, taskId: string): string {
  const base = (settings.publicUrl || "").replace(/\/+$/, "");
  return base ? `${base}/tasks/${taskId}` : `/tasks/${taskId}`;
}

export async function pushLiveActivityEvent(
  deps: { db: Db; settings: Settings },
  userId: string | null | undefined,
  conversationId: string,
  event: "start" | "update" | "end",
  opts: {
    status: string;
    currentStep: string;
    stepCount?: number;
    toolName?: string | null;
    elapsedSeconds?: number;
    title?: string;
    engine?: string;
    model?: string | null;
    deviceName?: string;
    startedAtEpoch?: number | null;
    postJson?: typeof http2PostJson;
  },
): Promise<boolean> {
  if (!userId || !conversationId) return false;
  try {
    const loadUser = async () => {
      const [u] = await deps.db
        .select({ id: users.id, notifySettings: users.notifySettings })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return u ?? null;
    };
    let user = await loadUser();
    if (!user) return false;
    let prefs = (user.notifySettings && typeof user.notifySettings === "object" ? user.notifySettings : {}) as Record<string, unknown>;
    let actMap = (prefs.live_activity_tokens && typeof prefs.live_activity_tokens === "object" ? prefs.live_activity_tokens : {}) as Record<string, string>;
    const startTokens = Array.isArray(prefs.live_activity_start_tokens) ? (prefs.live_activity_start_tokens as string[]) : [];

    const safeStep = sanitizeLiveActivityStep(opts.currentStep, opts.status, event);
    const contentState = {
      status: opts.status,
      currentStep: safeStep,
      stepCount: Math.max(1, Math.trunc(opts.stepCount ?? 1)),
      toolName: opts.toolName ?? null,
      elapsedSeconds: Math.max(0, Math.trunc(opts.elapsedSeconds ?? 0)),
    };

    if (event === "start") {
      const actTok = actMap[conversationId];
      if (actTok) {
        const updated = await sendApnsLiveActivity(deps.settings, deps.db, [actTok], "update", contentState, {
          priority: "10",
          userId,
          postJson: opts.postJson,
        });
        if (updated) return true;
        // Existing per-conversation token is stale/ended/dismissed on device: fall back to push-to-start!
      }
      if (!startTokens.length) return false;
      const engine = normalizeLiveActivityEngine(opts.engine, opts.model);
      const title = opts.title || "后台任务";
      const attributes = {
        conversationId,
        title: title.slice(0, 50),
        engine,
        deviceName: opts.deviceName || "云端",
        startedAtEpoch: Number(opts.startedAtEpoch ?? Date.now() / 1000),
      };
      return await sendApnsLiveActivity(deps.settings, deps.db, startTokens, "start", contentState, {
        attributes,
        alert: { title: `Memento · ${engine} 任务已启动`, body: (opts.title || safeStep).slice(0, 60) },
        priority: "10",
        userId,
        postJson: opts.postJson,
      });
    }

    let actTok = actMap[conversationId];
    if (!actTok && event === "end") {
      await new Promise((r) => setTimeout(r, 1000));
      user = await loadUser();
      if (user) {
        prefs = (user.notifySettings && typeof user.notifySettings === "object" ? user.notifySettings : {}) as Record<string, unknown>;
        actMap = (prefs.live_activity_tokens && typeof prefs.live_activity_tokens === "object" ? prefs.live_activity_tokens : {}) as Record<string, string>;
        actTok = actMap[conversationId];
        if (!actTok) {
          const vals = Object.values(actMap);
          if (vals.length) actTok = vals[vals.length - 1];
        }
      }
    }
    if (!actTok) return false;

    if (event === "end") {
      const res = await sendApnsLiveActivity(deps.settings, deps.db, [actTok], "end", contentState, {
        dismissalDate: 0,
        priority: "10",
        userId,
        postJson: opts.postJson,
      });
      if (conversationId in actMap) {
        try {
          await updateUserNotifySettings(deps.db, userId, (fp) => {
            const fm = { ...((fp.live_activity_tokens as Record<string, string> | undefined) ?? {}) };
            if (!(conversationId in fm)) return null;
            delete fm[conversationId];
            return { set: { live_activity_tokens: fm } };
          });
        } catch (diagErr) {
          logServerDiag("notify.pushLiveActivityEvent.L757", diagErr);
        }
      }
      return res;
    }

    return await sendApnsLiveActivity(deps.settings, deps.db, [actTok], "update", contentState, {
      priority: opts.status === "generating" ? "5" : "10",
      userId,
      postJson: opts.postJson,
    });
  } catch {
    return false;
  }
}

export async function forgetTask(redis: Redis | null, taskId: string): Promise<void> {
  riskyPushCounts.delete(taskId);
  if (redis) await redis.del(RISKY_KEY + taskId).catch((diagErr) => { logServerDiagIfUnexpected("notify.forgetTask.L776", diagErr); });
}
