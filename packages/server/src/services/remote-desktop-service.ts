// Built-in WebRTC Remote Desktop session manager & cross-replica host event relay.
// Stores session metadata in Redis (`memento:rd:sess:<id>`, 2h TTL) with an in-memory cache fallback,
// relays host events (`rd_ice`/`rd_state`/`rd_displays`/`rd_ended`) via Redis Pub/Sub
// (`memento:rd:ev:<id>`) or in-process listeners, and buffers early ICE candidates (up to 64 / 30s)
// so candidates arriving before the viewer's SSE stream attaches are never lost.
import { randomUUID } from "node:crypto";

import type { RemoteDesktopIceServer } from "@memento/core";

import type { UserRow } from "../auth/current-user";
import { buildRemoteDesktopIceServers, type RemoteDesktopIceSettings, type Settings } from "../config";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError } from "../http";
import { Cluster, cluster } from "./cluster";
import { seesAll } from "./visibility";

export const RD_SESSION_KEY_PREFIX = "memento:rd:sess:";
export const RD_EVENT_CHANNEL_PREFIX = "memento:rd:ev:";
export const RD_ICE_BUFFER_KEY_PREFIX = "memento:rd:ice:";

export const RD_SESSION_TTL_SEC = 2 * 3600;
export const RD_SESSION_IDLE_MS = RD_SESSION_TTL_SEC * 1000;
export const RD_ICE_BUFFER_MAX = 64;
export const RD_ICE_BUFFER_TTL_MS = 30_000;
export const RD_ICE_BUFFER_TTL_SEC = 30;

const MAX_LOCAL_SESSIONS = 2000;
const MAX_SUBSCRIBERS_PER_SESSION = 16;
const ACTIVITY_REFRESH_INTERVAL_MS = 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export type RemoteDesktopHostEventType = "rd_ice" | "rd_state" | "rd_displays" | "rd_ended";

export interface RemoteDesktopHostEvent {
  type: RemoteDesktopHostEventType;
  session_id: string;
  ts?: number;
  [key: string]: unknown;
}

export interface RemoteDesktopSession {
  id: string;
  ownerUserId: string;
  deviceId: string;
  deviceAliases: string[];
  deviceName: string;
  machineId: string;
  viewOnly: boolean;
  createdAt: number;
  lastActivityAt: number;
}

export interface CreateRemoteDesktopSessionInput {
  id?: string;
  ownerUserId: string;
  deviceId: string;
  deviceAliases?: string[];
  deviceName: string;
  machineId: string;
  viewOnly?: boolean;
}

export interface HostIdentity {
  deviceId: string;
  machineId: string;
}

export type RemoteDesktopEventListener = (event: RemoteDesktopHostEvent) => void;

interface BufferedHostEvent {
  event: RemoteDesktopHostEvent;
  receivedAt: number;
  seq: string;
}

function isValidSessionObject(raw: unknown): raw is RemoteDesktopSession {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    r.id.length > 0 &&
    typeof r.ownerUserId === "string" &&
    r.ownerUserId.length > 0 &&
    typeof r.deviceId === "string" &&
    r.deviceId.length > 0 &&
    typeof r.deviceName === "string" &&
    typeof r.machineId === "string" &&
    typeof r.viewOnly === "boolean" &&
    typeof r.createdAt === "number" &&
    typeof r.lastActivityAt === "number"
  );
}

export class RemoteDesktopService {
  private readonly sessions = new Map<string, RemoteDesktopSession>();
  private readonly lastRedisTouch = new Map<string, number>();
  private readonly subscribers = new Map<string, Set<RemoteDesktopEventListener>>();
  private readonly eventBuffers = new Map<string, BufferedHostEvent[]>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(private readonly cl: Cluster = cluster) {
    cl.onPattern(`${RD_EVENT_CHANNEL_PREFIX}*`, (channel, msg) => {
      this.onClusterEvent(channel, msg);
    });
    this.startSweepTimer();
  }

  private startSweepTimer(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private storeLocalSession(session: RemoteDesktopSession): void {
    const now = Date.now();
    if (!this.sessions.has(session.id) && this.sessions.size >= MAX_LOCAL_SESSIONS) {
      this.sweepExpired(now);
      while (this.sessions.size >= MAX_LOCAL_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest === undefined) break;
        this.sessions.delete(oldest);
        this.lastRedisTouch.delete(oldest);
      }
    }
    this.sessions.delete(session.id);
    this.sessions.set(session.id, session);
  }

  async createSession(input: CreateRemoteDesktopSessionInput): Promise<RemoteDesktopSession> {
    const now = Date.now();
    const aliases = [...new Set([input.deviceId, ...(input.deviceAliases ?? [])].filter((a) => Boolean(a && a.trim())))];
    const session: RemoteDesktopSession = {
      id: input.id || randomUUID(),
      ownerUserId: input.ownerUserId,
      deviceId: input.deviceId,
      deviceAliases: aliases,
      deviceName: input.deviceName,
      machineId: input.machineId,
      viewOnly: Boolean(input.viewOnly),
      createdAt: now,
      lastActivityAt: now,
    };
    this.storeLocalSession(session);
    this.lastRedisTouch.set(session.id, now);
    const r = this.cl.redis;
    if (r) {
      try {
        await r.set(`${RD_SESSION_KEY_PREFIX}${session.id}`, JSON.stringify(session), "EX", RD_SESSION_TTL_SEC);
      } catch (diagErr) {
        logServerDiagIfUnexpected("remote-desktop.createSession.redis", diagErr, { sessionId: session.id });
      }
    }
    return session;
  }

  async getSession(sessionId: string): Promise<RemoteDesktopSession | null> {
    const sid = (sessionId || "").trim();
    if (!sid || sid.length > 128) return null;
    const now = Date.now();
    const local = this.sessions.get(sid);
    if (local) {
      if (now - local.lastActivityAt > RD_SESSION_IDLE_MS) {
        this.sessions.delete(sid);
        this.lastRedisTouch.delete(sid);
      } else {
        return local;
      }
    }
    const r = this.cl.redis;
    if (!r) return null;
    try {
      const raw = await r.get(`${RD_SESSION_KEY_PREFIX}${sid}`);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!isValidSessionObject(parsed)) return null;
      const aliases = Array.isArray(parsed.deviceAliases)
        ? parsed.deviceAliases.filter((a): a is string => typeof a === "string" && a.length > 0)
        : [parsed.deviceId];
      const hydrated: RemoteDesktopSession = { ...parsed, deviceAliases: aliases };
      if (now - hydrated.lastActivityAt > RD_SESSION_IDLE_MS) return null;
      this.storeLocalSession(hydrated);
      return hydrated;
    } catch (diagErr) {
      logServerDiagIfUnexpected("remote-desktop.getSession.redis", diagErr, { sessionId: sid });
      return null;
    }
  }

  /**
   * Enforces strict user isolation for every session operation (offer, ice, events, control, close).
   * Only the session owner (or an admin when `seesAll(user, settings)` is enabled) may access it.
   */
  async requireOwnedSession(sessionId: string, user: UserRow, settings: Settings): Promise<RemoteDesktopSession> {
    const session = await this.getSession(sessionId);
    if (!session) {
      throw new HttpError(404, "远程桌面会话不存在或已结束");
    }
    if (session.ownerUserId !== user.id && !seesAll(user, settings)) {
      throw new HttpError(403, "无权访问该远程桌面会话");
    }
    return session;
  }

  async setViewOnly(sessionId: string, viewOnly: boolean): Promise<RemoteDesktopSession | null> {
    const session = await this.getSession(sessionId);
    if (!session) return null;
    // Never downgrade a view-only session to full control once locked to view-only.
    const nextViewOnly = session.viewOnly || viewOnly;
    if (nextViewOnly === session.viewOnly) return session;
    session.viewOnly = nextViewOnly;
    session.lastActivityAt = Date.now();
    this.storeLocalSession(session);
    const r = this.cl.redis;
    if (r) {
      try {
        await r.set(`${RD_SESSION_KEY_PREFIX}${session.id}`, JSON.stringify(session), "EX", RD_SESSION_TTL_SEC);
        this.lastRedisTouch.set(session.id, session.lastActivityAt);
      } catch (diagErr) {
        logServerDiagIfUnexpected("remote-desktop.setViewOnly.redis", diagErr, { sessionId: session.id });
      }
    }
    return session;
  }

  touchSession(sessionId: string, now = Date.now()): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.lastActivityAt = now;
    const prevTouch = this.lastRedisTouch.get(sessionId) ?? 0;
    if (now - prevTouch >= ACTIVITY_REFRESH_INTERVAL_MS) {
      this.lastRedisTouch.set(sessionId, now);
      const r = this.cl.redis;
      if (r) {
        this.cl.write(async (redis) => {
          await redis.set(`${RD_SESSION_KEY_PREFIX}${session.id}`, JSON.stringify(session), "EX", RD_SESSION_TTL_SEC);
        });
      }
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    const sid = (sessionId || "").trim();
    if (!sid) return;
    this.sessions.delete(sid);
    this.lastRedisTouch.delete(sid);
    this.eventBuffers.delete(sid);
    const r = this.cl.redis;
    if (r) {
      try {
        await r.del(`${RD_SESSION_KEY_PREFIX}${sid}`, `${RD_ICE_BUFFER_KEY_PREFIX}${sid}`);
      } catch (diagErr) {
        logServerDiagIfUnexpected("remote-desktop.deleteSession.redis", diagErr, { sessionId: sid });
      }
    }
  }

  /**
   * Verifies that a host WS event (`rd_ice`, `rd_state`, `rd_displays`, `rd_ended`) truly originates
   * from the device bound to `sessionId`, preventing cross-device spoofing.
   */
  async verifyHostOwnership(sessionId: string, host: HostIdentity): Promise<boolean> {
    const session = await this.getSession(sessionId);
    if (!session) return false;
    if (session.machineId && host.machineId) {
      return session.machineId === host.machineId;
    }
    return Boolean(session.deviceId && host.deviceId && session.deviceId === host.deviceId);
  }

  publishHostEvent(sessionId: string, event: RemoteDesktopHostEvent): void {
    const sid = (sessionId || "").trim();
    if (!sid) return;
    const now = Date.now();
    const normalized: RemoteDesktopHostEvent = {
      ...event,
      session_id: sid,
      ts: typeof event.ts === "number" && Number.isFinite(event.ts) ? event.ts : now,
    };
    const seq = `${this.cl.podId}:${now}:${randomUUID().slice(0, 8)}`;

    this.deliverLocal(sid, normalized, seq, now, true);
    this.cl.publish(`${RD_EVENT_CHANNEL_PREFIX}${sid}`, { event: normalized, seq });
  }

  private onClusterEvent(channel: string, msg: Record<string, unknown>): void {
    if (msg.origin === this.cl.podId) return;
    const sid = channel.slice(RD_EVENT_CHANNEL_PREFIX.length);
    if (!sid || !msg.event || typeof msg.event !== "object") return;
    const event = msg.event as RemoteDesktopHostEvent;
    const seq = typeof msg.seq === "string" && msg.seq ? msg.seq : `remote:${Date.now()}:${randomUUID().slice(0, 8)}`;
    this.deliverLocal(sid, event, seq, Date.now(), false);
  }

  private deliverLocal(
    sessionId: string,
    event: RemoteDesktopHostEvent,
    seq: string,
    now: number,
    isOriginPod: boolean,
  ): void {
    if (event.type === "rd_ended") {
      this.sessions.delete(sessionId);
      this.lastRedisTouch.delete(sessionId);
    } else {
      this.touchSession(sessionId, now);
    }

    const subs = this.subscribers.get(sessionId);
    if (subs && subs.size > 0) {
      for (const listener of [...subs]) {
        try {
          listener(event);
        } catch (diagErr) {
          logServerDiagIfUnexpected("remote-desktop.deliverLocal.listener", diagErr, { sessionId });
        }
      }
      return;
    }

    // No SSE subscriber attached yet on this replica: buffer recent events (up to 64 / 30s)
    // so early host ICE candidates or immediate state/ended notices are replayed on attach.
    this.bufferUnconsumedEvent(sessionId, event, seq, now);
    if (isOriginPod && event.type === "rd_ice" && this.cl.redis) {
      const entry = JSON.stringify({ event, receivedAt: now, seq });
      this.cl.write(async (redis) => {
        const key = `${RD_ICE_BUFFER_KEY_PREFIX}${sessionId}`;
        await redis
          .multi()
          .rpush(key, entry)
          .ltrim(key, -RD_ICE_BUFFER_MAX, -1)
          .expire(key, RD_ICE_BUFFER_TTL_SEC)
          .exec();
      });
    }
  }

  private bufferUnconsumedEvent(sessionId: string, event: RemoteDesktopHostEvent, seq: string, now: number): void {
    if (!this.eventBuffers.has(sessionId) && this.eventBuffers.size >= MAX_LOCAL_SESSIONS) {
      this.sweepExpired(now);
      while (this.eventBuffers.size >= MAX_LOCAL_SESSIONS) {
        const oldest = this.eventBuffers.keys().next().value;
        if (oldest === undefined) break;
        this.eventBuffers.delete(oldest);
      }
    }
    const cutoff = now - RD_ICE_BUFFER_TTL_MS;
    let buf = this.eventBuffers.get(sessionId);
    if (!buf) {
      buf = [];
      this.eventBuffers.set(sessionId, buf);
    }
    // Prune stale entries older than 30s
    let keepFrom = 0;
    while (keepFrom < buf.length && buf[keepFrom]!.receivedAt < cutoff) keepFrom++;
    if (keepFrom > 0) buf.splice(0, keepFrom);

    buf.push({ event, receivedAt: now, seq });
    if (buf.length > RD_ICE_BUFFER_MAX) {
      buf.splice(0, buf.length - RD_ICE_BUFFER_MAX);
    }
  }

  async subscribeEvents(
    sessionId: string,
    listener: RemoteDesktopEventListener,
  ): Promise<{ buffered: RemoteDesktopHostEvent[]; unsubscribe: () => void }> {
    const sid = (sessionId || "").trim();
    let subs = this.subscribers.get(sid);
    if (!subs) {
      subs = new Set();
      this.subscribers.set(sid, subs);
    }
    while (subs.size >= MAX_SUBSCRIBERS_PER_SESSION) {
      const oldest = subs.values().next().value;
      if (!oldest) break;
      subs.delete(oldest);
    }
    subs.add(listener);

    const now = Date.now();
    const cutoff = now - RD_ICE_BUFFER_TTL_MS;
    const seenSeq = new Set<string>();
    const bufferedEntries: BufferedHostEvent[] = [];

    // 1) Drain local unconsumed buffer first
    const localBuf = this.eventBuffers.get(sid);
    if (localBuf) {
      this.eventBuffers.delete(sid);
      for (const item of localBuf) {
        if (item.receivedAt >= cutoff && !seenSeq.has(item.seq)) {
          seenSeq.add(item.seq);
          bufferedEntries.push(item);
        }
      }
    }

    // 2) Drain cross-replica Redis ICE buffer (if viewer connected to a different replica than host WS)
    const r = this.cl.redis;
    if (r) {
      try {
        const key = `${RD_ICE_BUFFER_KEY_PREFIX}${sid}`;
        const res = await r.multi().lrange(key, 0, -1).del(key).exec();
        const rawItems = Array.isArray(res?.[0]?.[1]) ? (res[0]![1] as string[]) : [];
        for (const raw of rawItems) {
          try {
            const parsed = JSON.parse(raw) as Partial<BufferedHostEvent>;
            if (
              parsed &&
              parsed.event &&
              typeof parsed.event === "object" &&
              typeof parsed.receivedAt === "number" &&
              parsed.receivedAt >= cutoff
            ) {
              const seq = typeof parsed.seq === "string" ? parsed.seq : `redis:${parsed.receivedAt}`;
              if (!seenSeq.has(seq)) {
                seenSeq.add(seq);
                bufferedEntries.push({
                  event: parsed.event as RemoteDesktopHostEvent,
                  receivedAt: parsed.receivedAt,
                  seq,
                });
              }
            }
          } catch (parseErr) {
            logServerDiagIfUnexpected(
              "remote-desktop.subscribeEvents.parseEntry",
              parseErr,
              { sessionId: sid },
              { ignoreSyntaxError: true },
            );
          }
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("remote-desktop.subscribeEvents.redis", diagErr, { sessionId: sid });
      }
    }

    bufferedEntries.sort((a, b) => a.receivedAt - b.receivedAt);
    const trimmed =
      bufferedEntries.length > RD_ICE_BUFFER_MAX
        ? bufferedEntries.slice(bufferedEntries.length - RD_ICE_BUFFER_MAX)
        : bufferedEntries;

    const unsubscribe = () => {
      const current = this.subscribers.get(sid);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.subscribers.delete(sid);
    };

    return {
      buffered: trimmed.map((e) => e.event),
      unsubscribe,
    };
  }

  /** Ends any active sessions tied to a device that just went offline and notifies attached viewers. */
  notifyDeviceDisconnected(machineId: string, deviceId: string): void {
    const affected: string[] = [];
    for (const [sid, session] of this.sessions.entries()) {
      const matchesMachine = Boolean(machineId && session.machineId && session.machineId === machineId);
      const matchesDevice = Boolean(deviceId && session.deviceId === deviceId);
      if (matchesMachine || matchesDevice) {
        affected.push(sid);
      }
    }
    for (const sid of affected) {
      this.publishHostEvent(sid, {
        type: "rd_ended",
        session_id: sid,
        reason: "device_disconnected",
      });
      void this.deleteSession(sid);
    }
  }

  sweepExpired(now = Date.now()): void {
    for (const [sid, session] of [...this.sessions.entries()]) {
      if (now - session.lastActivityAt > RD_SESSION_IDLE_MS) {
        this.sessions.delete(sid);
        this.lastRedisTouch.delete(sid);
      }
    }
    const iceCutoff = now - RD_ICE_BUFFER_TTL_MS;
    for (const [sid, buf] of [...this.eventBuffers.entries()]) {
      const fresh = buf.filter((item) => item.receivedAt >= iceCutoff);
      if (fresh.length === 0) this.eventBuffers.delete(sid);
      else if (fresh.length !== buf.length) this.eventBuffers.set(sid, fresh);
    }
  }

  /** Clears all in-memory sessions, buffers, and listeners for unit tests. */
  resetForTests(): void {
    this.sessions.clear();
    this.lastRedisTouch.clear();
    this.eventBuffers.clear();
    this.subscribers.clear();
    resetCloudflareTurnCacheForTests();
    if (this.disposed) {
      this.disposed = false;
      this.startSweepTimer();
    }
  }

  /** Stops background timers and releases all in-memory resources on graceful shutdown. */
  dispose(): void {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.sessions.clear();
    this.lastRedisTouch.clear();
    this.eventBuffers.clear();
    this.subscribers.clear();
  }
}

export const remoteDesktopService = new RemoteDesktopService();

// ============================================================================
// Cloudflare Realtime TURN (Calls TURN) Dynamic ICE Credential Resolver
// ============================================================================

const CF_TURN_API_BASE = "https://rtc.live.cloudflare.com/v1/turn/keys";
const CF_TURN_FETCH_TIMEOUT_MS = 4000;
const CF_TURN_CACHE_MAX = 512;
const CF_TURN_CACHE_MAX_TTL_MS = 1800 * 1000;

interface CachedCloudflareIceEntry {
  servers: RemoteDesktopIceServer[];
  expiresAtMs: number;
}

const cfTurnCache = new Map<string, CachedCloudflareIceEntry>();
const cfTurnInFlight = new Map<string, Promise<RemoteDesktopIceServer[]>>();

export function resetCloudflareTurnCacheForTests(): void {
  cfTurnCache.clear();
  cfTurnInFlight.clear();
}

function normalizeCloudflareIceEntry(raw: unknown): RemoteDesktopIceServer | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  let urls: string | string[] | null = null;
  if (typeof r.urls === "string" && r.urls.trim()) {
    urls = r.urls.trim();
  } else if (Array.isArray(r.urls)) {
    const cleaned = r.urls
      .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      .map((u) => u.trim());
    if (cleaned.length > 0) urls = cleaned;
  }
  if (!urls) return null;
  const entry: RemoteDesktopIceServer = { urls };
  if (typeof r.username === "string" && r.username.trim()) {
    entry.username = r.username.trim();
  }
  if (typeof r.credential === "string" && r.credential.trim()) {
    entry.credential = r.credential.trim();
  }
  return entry;
}

function parseCloudflareIceResponse(payload: unknown): RemoteDesktopIceServer[] {
  if (!payload || typeof payload !== "object") return [];
  const rawIce = (payload as Record<string, unknown>).iceServers;
  const list = Array.isArray(rawIce) ? rawIce : rawIce ? [rawIce] : [];
  const out: RemoteDesktopIceServer[] = [];
  for (const item of list) {
    const parsed = normalizeCloudflareIceEntry(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function entryHasTurnUrl(entry: RemoteDesktopIceServer): boolean {
  const list = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  return list.some((u) => /^turns?:/i.test(u));
}

function setCachedCloudflareIce(key: string, servers: RemoteDesktopIceServer[], expiresAtMs: number, nowMs: number): void {
  if (!cfTurnCache.has(key) && cfTurnCache.size >= CF_TURN_CACHE_MAX) {
    for (const [k, v] of cfTurnCache.entries()) {
      if (v.expiresAtMs <= nowMs) cfTurnCache.delete(k);
    }
    while (cfTurnCache.size >= CF_TURN_CACHE_MAX) {
      const oldest = cfTurnCache.keys().next().value;
      if (oldest === undefined) break;
      cfTurnCache.delete(oldest);
    }
  }
  cfTurnCache.delete(key);
  cfTurnCache.set(key, { servers, expiresAtMs });
}

function mergeIceServers(
  base: { iceServers: RemoteDesktopIceServer[]; hasTurn: boolean },
  extra: RemoteDesktopIceServer[],
): { iceServers: RemoteDesktopIceServer[]; hasTurn: boolean } {
  if (extra.length === 0) return base;
  const existingStunUrls = new Set<string>();
  for (const s of base.iceServers) {
    if (!s.username && !s.credential) {
      const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      for (const u of urls) existingStunUrls.add(u);
    }
  }
  const merged: RemoteDesktopIceServer[] = [...base.iceServers];
  let hasTurn = base.hasTurn;
  for (const entry of extra) {
    if (!entry.username && !entry.credential) {
      const urls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls]).filter((u) => !existingStunUrls.has(u));
      if (urls.length === 0) continue;
      for (const u of urls) existingStunUrls.add(u);
      merged.push({ urls: urls.length === 1 ? urls[0]! : urls });
    } else {
      merged.push(entry);
      if (entryHasTurnUrl(entry)) hasTurn = true;
    }
  }
  return { iceServers: merged, hasTurn };
}

/**
 * Resolves WebRTC ICE servers for Remote Desktop sessions.
 * Combines configured STUN / self-hosted coturn credentials with dynamic ephemeral TURN
 * credentials from Cloudflare Realtime TURN when `MEMENTO_CF_TURN_KEY_ID` and
 * `MEMENTO_CF_TURN_API_TOKEN` are set. Caches per-user credentials in memory and degrades
 * gracefully to STUN / coturn if Cloudflare is unreachable.
 */
export async function resolveRemoteDesktopIceServers(
  settings: RemoteDesktopIceSettings,
  userId: string,
  opts?: { fetchFn?: typeof fetch; nowMs?: number },
): Promise<{ iceServers: RemoteDesktopIceServer[]; hasTurn: boolean }> {
  const nowMs = opts?.nowMs ?? Date.now();
  const base = buildRemoteDesktopIceServers(settings, userId, Math.floor(nowMs / 1000));
  const keyId = (settings.cfTurnKeyId || "").trim();
  const apiToken = (settings.cfTurnApiToken || "").trim();
  if (!keyId || !apiToken) return base;

  const ttlSec = Number.isFinite(settings.turnTtlSec)
    ? Math.max(300, Math.min(86_400, Math.floor(settings.turnTtlSec)))
    : 3600;
  const customIdentifier = (userId || "anon").replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 64) || "anon";
  const cacheKey = `${keyId}:${customIdentifier}:${ttlSec}`;

  const cached = cfTurnCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return mergeIceServers(base, cached.servers);
  }
  if (cached) cfTurnCache.delete(cacheKey);

  const fetchImpl = opts?.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return base;

  let pending = cfTurnInFlight.get(cacheKey);
  if (!pending) {
    pending = (async (): Promise<RemoteDesktopIceServer[]> => {
      try {
        const url = `${CF_TURN_API_BASE}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
        const resp = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: ttlSec, customIdentifier }),
          signal: AbortSignal.timeout(CF_TURN_FETCH_TIMEOUT_MS),
        });
        if (!resp.ok) {
          logServerDiagIfUnexpected(
            "remote-desktop.cloudflare_turn.http",
            new Error(`Cloudflare TURN API HTTP ${resp.status}`),
            { status: resp.status },
          );
          return [];
        }
        const json: unknown = await resp.json();
        const servers = parseCloudflareIceResponse(json);
        if (servers.length > 0) {
          const cacheTtlMs = Math.min(Math.floor(ttlSec / 2) * 1000, CF_TURN_CACHE_MAX_TTL_MS);
          setCachedCloudflareIce(cacheKey, servers, nowMs + cacheTtlMs, nowMs);
        }
        return servers;
      } catch (err) {
        logServerDiagIfUnexpected("remote-desktop.cloudflare_turn.fetch", err, undefined, {
          extraExpectedCodes: ["ETIMEDOUT", "ECONNRESET", "ABORT_ERR", "TimeoutError", "AbortError"],
        });
        return [];
      } finally {
        cfTurnInFlight.delete(cacheKey);
      }
    })();
    cfTurnInFlight.set(cacheKey, pending);
  }

  const cfServers = await pending;
  return mergeIceServers(base, cfServers);
}
