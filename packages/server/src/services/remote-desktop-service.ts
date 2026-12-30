// Built-in WebRTC Remote Desktop session manager & cross-replica host event relay.
// Stores session metadata in Redis (`memento:rd:sess:<id>`, 2h TTL) with an in-memory cache fallback,
// relays host events (`rd_ice`/`rd_state`/`rd_displays`/`rd_ended`) via Redis Pub/Sub
// (`memento:rd:ev:<id>`) or in-process listeners, and buffers early ICE candidates (up to 64 / 30s)
// so candidates arriving before the viewer's SSE stream attaches are never lost.
import { randomUUID } from "node:crypto";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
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
