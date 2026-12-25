// Cross-replica coordination over Redis, wire-compatible with server/server/services/cluster.py.
// Same key/channel prefix ("memento:cl:") so Python and TypeScript replicas interoperate during migration.
// Without Redis (single-installer desktop mode) degrades cleanly to single-process behavior.
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { Redis } from "ioredis";

import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { logServerDiagIfUnexpected } from "../diag-log";

export const PREFIX = "memento:cl:";
export const HEARTBEAT_SECONDS = 20;
export const OWN_TTL = 60;

export type OpHandler = (payload: Record<string, unknown>) => Promise<unknown> | unknown;
export type ChannelHandler = (channel: string, msg: Record<string, unknown>) => Promise<void> | void;

const MAX_LOCAL_LOCKS = 5000;
const MAX_SHARED_DICT_ENTRIES = 10_000;
const SHARED_DICT_PRUNE_BATCH = 500;
const SHARED_DICT_PRUNE_INTERVAL_MS = 60_000;
export const MAX_WRITE_CHAIN_PENDING = 4096;
export type ClusterWritePriority = "high" | "normal";
const OWNER_INDEX_PREFIX = `${PREFIX}own-idx:`;
export const CLUSTER_RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 15_000, 30_000] as const;

export interface ClusterOptions {
  podId?: string;
  redisFactory?: (url: string, opts: Record<string, unknown>) => Redis;
  reconnectBackoffMs?: readonly number[];
}

const LUA_TRANSFER = `if redis.call("get", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("set", KEYS[1], ARGV[2], "EX", ARGV[3])
return 1`;
const LUA_DEL_IF_MINE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const LUA_RENEW_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;
const LUA_HOLD_LEASE = `local cur = redis.call("get", KEYS[1]); if (not cur) or (cur == ARGV[1]) then redis.call("set", KEYS[1], ARGV[1], "PX", ARGV[2]); return 1 else return 0 end`;
const LUA_SHORTEN_LEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then local pt = redis.call("pttl", KEYS[1]); if pt > tonumber(ARGV[2]) then return redis.call("pexpire", KEYS[1], ARGV[2]) end; return 1 else return 0 end`;

export class ClusterUnavailable extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ClusterUnavailable";
  }
}

export class Mutex {
  private timer: NodeJS.Timeout | null = null;
  constructor(
    private readonly cl: Cluster,
    readonly name: string,
    readonly token: string,
    private readonly ttl: number,
  ) {
    this.timer = setInterval(() => {
      void this.cl.renewLock(this.name, this.token, this.ttl);
    }, Math.max(1000, (ttl / 3) * 1000));
    this.timer.unref?.();
  }

  async release(minWindowSeconds = 0): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (minWindowSeconds > 0) {
      await this.cl.shortenLock(this.name, this.token, minWindowSeconds);
      return;
    }
    await this.cl.unlock(this.name, this.token);
  }
}

export class Cluster {
  readonly podId: string;
  private cmd: Redis | null = null;
  private sub: Redis | null = null;
  private redisUrl = "";
  private redisConfigured = false;
  available = false;
  private ops = new Map<string, OpHandler>();
  private channels = new Map<string, ChannelHandler>();
  private patterns = new Map<string, ChannelHandler>();
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private owned = new Map<string, [number, string]>();
  private localLocks = new Map<string, [string, number]>();
  private onStartHooks: (() => Promise<void>)[] = [];
  private onStopHooks: (() => Promise<void>)[] = [];
  private hbTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private connecting = false;
  private startEpoch = 0;
  private onStartExecuted = false;
  private readonly redisFactory: (url: string, opts: Record<string, unknown>) => Redis;
  private readonly reconnectBackoffMs: readonly number[];
  private inFlightWrites = new Set<Promise<void>>();
  private backgroundTasks = new Set<Promise<void>>();

  constructor(podIdOrOpts?: string | ClusterOptions) {
    const opts: ClusterOptions = typeof podIdOrOpts === "string" ? { podId: podIdOrOpts } : (podIdOrOpts ?? {});
    this.podId = opts.podId || `ts-${process.env.HOSTNAME || hostname()}-${randomUUID().replaceAll("-", "").slice(0, 6)}`;
    this.redisFactory = opts.redisFactory ?? ((url, redisOpts) => new Redis(url, redisOpts));
    this.reconnectBackoffMs =
      opts.reconnectBackoffMs && opts.reconnectBackoffMs.length > 0
        ? opts.reconnectBackoffMs
        : CLUSTER_RECONNECT_BACKOFF_MS;
    this.ops.set("ping", () => this.podId);
  }

  get reconnecting(): boolean {
    return this.reconnectTimer !== null;
  }

  get podChannel(): string {
    return `${PREFIX}pod:${this.podId}`;
  }

  get redis(): Redis | null {
    return this.available ? this.cmd : null;
  }

  /** True when external Redis has been configured or attached (multi-replica mode: locks MUST fail closed). */
  get configured(): boolean {
    return this.redisConfigured || this.cmd !== null;
  }

  private isRedisMode(): boolean {
    return this.redisConfigured || this.cmd !== null;
  }

  /**
   * A connection of its own for one blocking read (XREAD … BLOCK). Redis answers a connection's commands in order:
   * a block on the shared connection held every other command of this replica behind it for up to its timeout — run
   * status, caches, locks, the cross-replica pings that tell a live run from a lost one (2026-12-04: 2–7 s answers on
   * the replica not running the run while a page watched it, and live runs read as ended). The caller disconnects it.
   */
  blockingClient(): Redis | null {
    return this.available && this.cmd ? this.cmd.duplicate({ maxRetriesPerRequest: 1 }) : null;
  }

  op(name: string, handler: OpHandler): void {
    this.ops.set(name, handler);
  }

  /** Run a detached background coroutine safely (matches Python cluster.spawn). */
  spawn(fn: () => Promise<void>): void {
    void Promise.resolve()
      .then(fn)
      .catch((err) => {
        console.error("[cluster.spawn]", err);
      });
  }

  on(channel: string, handler: ChannelHandler): void {
    this.channels.set(channel, handler);
    if (this.sub && this.available) void this.sub.subscribe(channel).catch((diagErr) => { logServerDiagIfUnexpected("cluster.on.L129", diagErr); });
  }

  onPattern(pattern: string, handler: ChannelHandler): void {
    this.patterns.set(pattern, handler);
    if (this.sub && this.available) void this.sub.psubscribe(pattern).catch((diagErr) => { logServerDiagIfUnexpected("cluster.onPattern.L134", diagErr); });
  }

  onStart(fn: () => Promise<void>): void {
    this.onStartHooks.push(fn);
  }

  onStop(fn: () => Promise<void>): void {
    this.onStopHooks.push(fn);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private safeDisconnect(client: Redis | null, tag: string): void {
    if (!client) return;
    try {
      client.disconnect();
    } catch (diagErr) {
      logServerDiagIfUnexpected(tag, diagErr);
    }
  }

  private nextReconnectDelayMs(): number {
    const idx = Math.min(this.reconnectAttempt, this.reconnectBackoffMs.length - 1);
    return this.reconnectBackoffMs[idx] ?? 30_000;
  }

  private scheduleReconnect(epoch: number): void {
    if (epoch !== this.startEpoch || !this.redisConfigured || !this.redisUrl || this.reconnectTimer) return;
    const delayMs = this.nextReconnectDelayMs();
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (epoch !== this.startEpoch || !this.redisConfigured) return;
      void this.connectOnce(epoch).then((ok) => {
        if (!ok && epoch === this.startEpoch && this.redisConfigured) {
          this.scheduleReconnect(epoch);
        }
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async connectOnce(epoch: number): Promise<boolean> {
    if (this.connecting || epoch !== this.startEpoch || !this.redisConfigured || !this.redisUrl) {
      return false;
    }
    this.connecting = true;
    let cmd: Redis | null = null;
    let sub: Redis | null = null;
    try {
      cmd = this.redisFactory(this.redisUrl, {
        maxRetriesPerRequest: 2,
        connectTimeout: 3000,
        enableOfflineQueue: true,
      });
      cmd.on("error", (err) => {
        logWarnThrottled("cluster:cmd-error", "Cluster Redis cmd connection error", { err: formatErr(err) });
      });
      await cmd.ping();
      if (epoch !== this.startEpoch || !this.redisConfigured) {
        this.safeDisconnect(cmd, "cluster.connectOnce.abortedCmd");
        return false;
      }

      sub = this.redisFactory(this.redisUrl, { maxRetriesPerRequest: null, connectTimeout: 3000 });
      sub.on("error", (err) => {
        logWarnThrottled("cluster:sub-error", "Cluster Redis sub connection error", { err: formatErr(err) });
      });
      sub.on("message", (channel, raw) => this.dispatch("message", channel, "", raw));
      sub.on("pmessage", (pattern, channel, raw) => this.dispatch("pmessage", channel, pattern, raw));

      const chs = [this.podChannel, ...this.channels.keys()];
      if (chs.length) await sub.subscribe(...chs);
      const pats = [...this.patterns.keys()];
      if (pats.length) await sub.psubscribe(...pats);

      if (epoch !== this.startEpoch || !this.redisConfigured) {
        this.safeDisconnect(sub, "cluster.connectOnce.abortedSub");
        this.safeDisconnect(cmd, "cluster.connectOnce.abortedCmd2");
        return false;
      }

      const prevCmd = this.cmd;
      const prevSub = this.sub;
      this.cmd = cmd;
      this.sub = sub;
      this.available = true;
      this.reconnectAttempt = 0;
      if (prevCmd && prevCmd !== cmd) this.safeDisconnect(prevCmd, "cluster.connectOnce.prevCmd");
      if (prevSub && prevSub !== sub) this.safeDisconnect(prevSub, "cluster.connectOnce.prevSub");

      const activeCmd = cmd;
      const activeSub = sub;
      activeCmd.on("ready", () => {
        if (this.cmd === activeCmd) {
          this.available = true;
          this.reconnectAttempt = 0;
        }
      });
      activeCmd.on("close", () => {
        if (this.cmd === activeCmd) this.available = false;
      });
      activeCmd.on("end", () => {
        if (this.cmd !== activeCmd) return;
        this.available = false;
        this.cmd = null;
        if (this.sub === activeSub) {
          this.sub = null;
          this.safeDisconnect(activeSub, "cluster.cmdEnd.subDisconnect");
        }
        if (epoch === this.startEpoch && this.redisConfigured) {
          this.scheduleReconnect(epoch);
        }
      });

      activeSub.on("ready", () => {
        if (this.sub !== activeSub) return;
        const resubChs = [this.podChannel, ...this.channels.keys()];
        if (resubChs.length) void activeSub.subscribe(...resubChs).catch((diagErr) => { logServerDiagIfUnexpected("cluster.start.L180", diagErr); });
        const resubPats = [...this.patterns.keys()];
        if (resubPats.length) void activeSub.psubscribe(...resubPats).catch((diagErr) => { logServerDiagIfUnexpected("cluster.start.L182", diagErr); });
      });
      activeSub.on("end", () => {
        if (this.sub !== activeSub) return;
        this.sub = null;
        if (this.cmd === activeCmd) {
          this.available = false;
          this.cmd = null;
          this.safeDisconnect(activeCmd, "cluster.subEnd.cmdDisconnect");
        }
        if (epoch === this.startEpoch && this.redisConfigured) {
          this.scheduleReconnect(epoch);
        }
      });

      if (!this.hbTimer) {
        this.hbTimer = setInterval(() => void this.heartbeat(), HEARTBEAT_SECONDS * 1000);
        this.hbTimer.unref?.();
      }
      if (this.owned.size > 0) {
        void this.heartbeat();
      }

      if (!this.onStartExecuted) {
        this.onStartExecuted = true;
        for (const fn of this.onStartHooks) {
          await fn().catch((err) => {
            logWarnThrottled("cluster:onstart", "Cluster onStart hook failed", { err: formatErr(err) });
          });
        }
      }
      return true;
    } catch (err) {
      this.available = false;
      this.safeDisconnect(sub, "cluster.connectOnce.failSub");
      this.safeDisconnect(cmd, "cluster.connectOnce.failCmd");
      logWarnThrottled("cluster:degraded", "Cluster Redis unavailable; scheduling background reconnect", {
        err: formatErr(err),
        nextRetryMs: this.nextReconnectDelayMs(),
      });
      return false;
    } finally {
      this.connecting = false;
    }
  }

  async start(redisUrl: string): Promise<void> {
    this.clearReconnectTimer();
    this.startEpoch += 1;
    const epoch = this.startEpoch;
    const trimmed = (redisUrl || "").trim();
    if (!trimmed) {
      this.redisUrl = "";
      this.redisConfigured = false;
      this.available = false;
      return;
    }
    this.redisUrl = trimmed;
    this.redisConfigured = true;
    this.reconnectAttempt = 0;
    const ok = await this.connectOnce(epoch);
    if (!ok && epoch === this.startEpoch && this.redisConfigured) {
      this.scheduleReconnect(epoch);
    }
  }

  async stop(): Promise<void> {
    this.startEpoch += 1;
    this.clearReconnectTimer();
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
    if (this.available) {
      for (const fn of this.onStopHooks) await fn().catch((diagErr) => { logServerDiagIfUnexpected("cluster.stop.L214", diagErr); });
      await this.flush();
      for (const [key, [, value]] of [...this.owned.entries()]) {
        await this.delIfMine(key, value).catch((diagErr) => { logServerDiagIfUnexpected("cluster.stop.L217", diagErr); });
      }
    }
    this.owned.clear();
    this.available = false;
    this.redisConfigured = false;
    this.redisUrl = "";
    this.onStartExecuted = false;
    this.reconnectAttempt = 0;
    const sub = this.sub;
    const cmd = this.cmd;
    this.sub = null;
    this.cmd = null;
    await Promise.allSettled([sub?.quit(), cmd?.quit()]);
  }

  get pendingWriteCount(): number {
    return this.inFlightWrites.size;
  }

  publish(channel: string, message: Record<string, unknown>, opts?: { priority?: ClusterWritePriority }): void {
    if (!this.available || !this.cmd) return;
    const payload = JSON.stringify({ ...message, origin: this.podId });
    this.write(
      async (r) => {
        await r.publish(channel, payload);
      },
      { priority: opts?.priority ?? "high" },
    );
  }

  write(fn: (r: Redis) => Promise<unknown>, opts?: { priority?: ClusterWritePriority }): void {
    if (!this.available || !this.cmd) return;
    const priority = opts?.priority ?? "normal";
    if (priority !== "high" && this.inFlightWrites.size >= MAX_WRITE_CHAIN_PENDING) {
      logWarnThrottled("cluster:write-chain-overflow", "Cluster in-flight write cap reached; dropping incoming normal-priority write", {
        inFlight: this.inFlightWrites.size,
        cap: MAX_WRITE_CHAIN_PENDING,
      });
      return;
    }
    const r = this.cmd;
    // Dispatch immediately without awaiting prior writes so ioredis pipelines commands
    // over its single TCP socket while natively preserving FIFO command ordering.
    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(fn(r));
    } catch (err) {
      rawPromise = Promise.reject(err);
    }
    const tracked: Promise<void> = rawPromise
      .then(() => undefined)
      .catch((diagErr) => { logServerDiagIfUnexpected("cluster.write.L239", diagErr); })
      .finally(() => {
        this.inFlightWrites.delete(tracked);
      });
    this.inFlightWrites.add(tracked);
  }

  trackBackground(promise: Promise<unknown>): void {
    const tracked = Promise.resolve(promise)
      .then(() => undefined)
      .catch((diagErr) => { logServerDiagIfUnexpected("cluster.background", diagErr); })
      .finally(() => {
        this.backgroundTasks.delete(tracked);
      });
    this.backgroundTasks.add(tracked);
  }

  async flush(): Promise<void> {
    while (this.inFlightWrites.size > 0 || this.backgroundTasks.size > 0) {
      if (this.inFlightWrites.size > 0) {
        await Promise.allSettled([...this.inFlightWrites]);
      }
      if (this.backgroundTasks.size > 0) {
        await Promise.allSettled([...this.backgroundTasks]);
      }
    }
  }

  private dispatch(type: "message" | "pmessage", channel: string, pattern: string, raw: string) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw || "{}") as Record<string, unknown>;
    } catch {
      return;
    }
    if (channel === this.podChannel) {
      if (data.kind === "req") {
        void this.serve(data);
      } else if (data.kind === "res") {
        const reqId = String(data.req_id ?? "");
        const p = this.pending.get(reqId);
        if (p) {
          this.pending.delete(reqId);
          clearTimeout(p.timer);
          if (data.ok) p.resolve(data.result);
          else p.reject(new Error(String(data.error || "remote call failed")));
        }
      }
      return;
    }
    const handler = type === "message" ? this.channels.get(channel) : this.patterns.get(pattern);
    if (!handler) return;
    try {
      const res = handler(channel, data);
      if (res && typeof (res as Promise<void>).catch === "function") (res as Promise<void>).catch((diagErr) => { logServerDiagIfUnexpected("cluster.dispatch.L277", diagErr); });
    } catch (diagErr) {
      logServerDiagIfUnexpected("cluster.dispatch.L278", diagErr);
    }
  }

  private async serve(data: Record<string, unknown>): Promise<void> {
    const reply: Record<string, unknown> = { kind: "res", req_id: data.req_id };
    const handler = this.ops.get(String(data.op ?? ""));
    try {
      if (!handler) throw new Error(`unknown op ${String(data.op)}`);
      reply.ok = true;
      reply.result = await handler((data.payload as Record<string, unknown>) ?? {});
    } catch (e) {
      reply.ok = false;
      reply.error = (e as Error).message || String(e);
    }
    if (this.cmd && data.reply_to) {
      await this.cmd.publish(`${PREFIX}pod:${String(data.reply_to)}`, JSON.stringify(reply)).catch((diagErr) => { logServerDiagIfUnexpected("cluster.serve.L295", diagErr); });
    }
  }

  async call(pod: string, op: string, payload: Record<string, unknown>, timeoutMs = 10_000): Promise<unknown> {
    if (pod === this.podId) {
      const h = this.ops.get(op);
      if (!h) throw new Error(`unknown op ${op}`);
      return h(payload);
    }
    if (!this.available || !this.cmd) throw new ClusterUnavailable(op);
    const reqId = randomUUID().replaceAll("-", "");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new ClusterUnavailable(`call ${op} to ${pod} timed out`));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      void this.cmd!
        .publish(`${PREFIX}pod:${pod}`, JSON.stringify({ kind: "req", op, payload, req_id: reqId, reply_to: this.podId }))
        .then((receivers) => {
          if (!receivers) {
            this.pending.delete(reqId);
            clearTimeout(timer);
            reject(new ClusterUnavailable(`replica ${pod} is not listening`));
          }
        })
        .catch((err) => {
          this.pending.delete(reqId);
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  async alive(pod: string, timeoutMs = 1000): Promise<boolean> {
    try {
      await this.call(pod, "ping", {}, timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  private ownerIndexKey(key: string): string | null {
    const colon = key.indexOf(":");
    if (colon <= 0) return null;
    return `${OWNER_INDEX_PREFIX}${key.slice(0, colon + 1)}`;
  }

  private async indexOwner(key: string, val: string, ttl: number): Promise<void> {
    if (!this.available || !this.cmd) return;
    const idxKey = this.ownerIndexKey(key);
    if (!idxKey) return;
    const exp = Date.now() + ttl * 1000;
    const pipe = this.cmd.pipeline();
    pipe.hset(idxKey, key, JSON.stringify({ v: val, exp }));
    pipe.expire(idxKey, Math.max(ttl * 2, 300));
    await pipe.exec().catch((diagErr) => { logServerDiagIfUnexpected("cluster.indexOwner", diagErr); });
  }

  async own(key: string, ttl = OWN_TTL, value?: string): Promise<void> {
    const val = value || this.podId;
    this.owned.set(key, [ttl, val]);
    if (this.available && this.cmd) {
      await this.cmd.set(PREFIX + key, val, "EX", ttl).catch((diagErr) => { logServerDiagIfUnexpected("cluster.own.L343", diagErr); });
      await this.indexOwner(key, val, ttl);
    }
  }

  async claim(key: string, ttl = OWN_TTL, value?: string): Promise<boolean> {
    const val = value || this.podId;
    const held = this.owned.get(key);
    if (held && held[1] !== val) return false;
    if (this.isRedisMode()) {
      if (!this.available || !this.cmd) return false;
      try {
        const ok = await this.cmd.set(PREFIX + key, val, "EX", ttl, "NX");
        if (!ok && (await this.cmd.get(PREFIX + key)) !== val) return false;
      } catch {
        return false;
      }
      await this.indexOwner(key, val, ttl);
    }
    this.owned.set(key, [ttl, val]);
    return true;
  }

  /** Take over only the exact owner we probed. Another replica may have won during the ping. */
  async transfer(key: string, expected: string, next: string, ttl = OWN_TTL): Promise<boolean> {
    if (this.available && this.cmd) {
      const changed = await this.cmd.eval(LUA_TRANSFER, 1, PREFIX + key, expected, next, String(ttl)).catch(() => 0);
      if (changed !== 1) return false;
      await this.indexOwner(key, next, ttl);
    } else if (this.owned.get(key)?.[1] !== expected) return false;
    this.owned.set(key, [ttl, next]);
    return true;
  }

  async disown(key: string, value?: string): Promise<void> {
    const val = value || this.podId;
    const held = this.owned.get(key);
    if (held && held[1] === val) this.owned.delete(key);
    if (this.available && this.cmd) {
      await this.delIfMine(key, val).catch((diagErr) => { logServerDiagIfUnexpected("cluster.disown.L379", diagErr); });
    }
  }

  async owner(key: string): Promise<string | null> {
    const local = this.owned.get(key);
    if (local) return local[1];
    if (!this.available || !this.cmd) return null;
    try {
      return await this.cmd.get(PREFIX + key);
    } catch {
      return null;
    }
  }

  async owners(keyPrefix: string): Promise<Record<string, string>> {
    if (!this.available || !this.cmd) return {};
    const out: Record<string, string> = {};
    // Fast O(N_owners) path via dedicated Redis Hash registry (eliminates 15s full-keyspace SCAN)
    const colon = keyPrefix.indexOf(":");
    if (colon > 0 && colon === keyPrefix.length - 1 && typeof this.cmd.hgetall === "function") {
      const idxKey = `${OWNER_INDEX_PREFIX}${keyPrefix}`;
      const raw = await this.cmd.hgetall(idxKey);
      const entries = Object.entries(raw);
      if (!entries.length) return out;
      const nowMs = Date.now();
      const liveKeys: string[] = [];
      const staleKeys: string[] = [];
      for (const [k, blob] of entries) {
        if (!k.startsWith(keyPrefix)) {
          staleKeys.push(k);
          continue;
        }
        try {
          const parsed = JSON.parse(blob) as { v?: unknown; exp?: unknown };
          const exp = typeof parsed.exp === "number" ? parsed.exp : 0;
          if (exp > 0 && exp <= nowMs) {
            staleKeys.push(k);
            continue;
          }
          liveKeys.push(k);
        } catch {
          staleKeys.push(k);
        }
      }
      if (liveKeys.length) {
        const vals = await this.cmd.mget(...liveKeys.map((k) => PREFIX + k));
        for (let i = 0; i < liveKeys.length; i++) {
          if (vals[i]) out[liveKeys[i]!] = vals[i]!;
          else staleKeys.push(liveKeys[i]!);
        }
      }
      if (staleKeys.length && typeof this.cmd.hdel === "function") {
        void this.cmd.hdel(idxKey, ...staleKeys).catch((diagErr) => { logServerDiagIfUnexpected("cluster.owners.prune", diagErr); });
      }
      return out;
    }
    let cursor = "0";
    const keys: string[] = [];
    do {
      const [next, batch] = await this.cmd.scan(cursor, "MATCH", `${PREFIX}${keyPrefix}*`, "COUNT", 500);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    if (keys.length) {
      const vals = await this.cmd.mget(...keys);
      for (let i = 0; i < keys.length; i++) {
        if (vals[i]) out[keys[i]!.slice(PREFIX.length)] = vals[i]!;
      }
    }
    return out;
  }

  forget(key: string): void {
    this.owned.delete(key);
  }

  private async delIfMine(key: string, value: string): Promise<void> {
    if (!this.cmd) return;
    const deleted = await this.cmd.eval(LUA_DEL_IF_MINE, 1, PREFIX + key, value);
    if (Number(deleted) === 1) {
      const idxKey = this.ownerIndexKey(key);
      if (idxKey && typeof this.cmd.hdel === "function") {
        await this.cmd.hdel(idxKey, key).catch((diagErr) => { logServerDiagIfUnexpected("cluster.delIfMine.hdel", diagErr); });
      }
    }
  }

  private async heartbeat(): Promise<void> {
    if (!this.available || !this.cmd || !this.owned.size) return;
    try {
      const entries = [...this.owned.entries()];
      const pipe = this.cmd.pipeline();
      const nowMs = Date.now();
      for (const [key, [ttl, value]] of entries) {
        // Compare and renew atomically. A stale heartbeat must not recreate a released claim.
        pipe.eval(key.startsWith("askrun:") ? LUA_RENEW_LOCK : LUA_HOLD_LEASE, 1, PREFIX + key, value, String(ttl * 1000));
      }
      const results = await pipe.exec();
      const renewedIndexes = new Map<string, { fields: Record<string, string>; maxTtl: number }>();
      results?.forEach(([error, renewed], i) => {
        const [key, snapshot] = entries[i]!;
        if (!error && renewed === 0 && this.owned.get(key) === snapshot) {
          this.owned.delete(key);
          return;
        }
        if (!error && Number(renewed) === 1) {
          const idxKey = this.ownerIndexKey(key);
          if (idxKey) {
            const [ttl, value] = snapshot;
            let bucket = renewedIndexes.get(idxKey);
            if (!bucket) {
              bucket = { fields: {}, maxTtl: 300 };
              renewedIndexes.set(idxKey, bucket);
            }
            bucket.fields[key] = JSON.stringify({ v: value, exp: nowMs + ttl * 1000 });
            bucket.maxTtl = Math.max(bucket.maxTtl, ttl * 2);
          }
        }
      });
      if (renewedIndexes.size) {
        const idxPipe = this.cmd.pipeline();
        for (const [idxKey, { fields, maxTtl }] of renewedIndexes) {
          idxPipe.hset(idxKey, fields);
          idxPipe.expire(idxKey, maxTtl);
        }
        await idxPipe.exec().catch((diagErr) => { logServerDiagIfUnexpected("cluster.heartbeat.idx", diagErr); });
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("cluster.heartbeat.L436", diagErr);
    }
  }

  async tryLock(name: string, ttlSeconds: number): Promise<string | null> {
    const token = randomUUID().replaceAll("-", "");
    if (!this.isRedisMode()) return this.tryLocalLock(name, token, ttlSeconds);
    if (!this.available || !this.cmd) {
      logWarnThrottled("cluster:lock-unavailable", "Cluster Redis unavailable; failing closed on tryLock to prevent split-brain", { name });
      return null;
    }
    try {
      const ok = await this.cmd.set(`${PREFIX}lock:${name}`, token, "PX", Math.round(ttlSeconds * 1000), "NX");
      return ok ? token : null;
    } catch (err) {
      logWarnThrottled("cluster:lock-failed", "Redis tryLock failed; failing closed to prevent split-brain", { name, err: formatErr(err) });
      return null;
    }
  }

  private tryLocalLock(name: string, token: string, ttlSeconds: number): string | null {
    const now = performance.now() / 1000;
    if (this.localLocks.size >= MAX_LOCAL_LOCKS) {
      for (const [k, [, exp]] of this.localLocks) {
        if (exp <= now) this.localLocks.delete(k);
      }
      while (this.localLocks.size >= MAX_LOCAL_LOCKS) {
        const oldest = this.localLocks.keys().next().value;
        if (oldest === undefined) break;
        this.localLocks.delete(oldest);
      }
    }
    const held = this.localLocks.get(name);
    if (held && held[1] > now) return null;
    this.localLocks.delete(name);
    this.localLocks.set(name, [token, now + ttlSeconds]);
    return token;
  }

  async unlock(name: string, token: string): Promise<void> {
    const held = this.localLocks.get(name);
    if (held && held[0] === token) this.localLocks.delete(name);
    if (this.available && this.cmd) await this.delIfMine(`lock:${name}`, token).catch((diagErr) => { logServerDiagIfUnexpected("cluster.unlock.L479", diagErr); });
  }

  async shortenLock(name: string, token: string, windowSeconds: number): Promise<void> {
    const held = this.localLocks.get(name);
    if (held && held[0] === token) {
      this.localLocks.set(name, [token, Math.min(held[1], performance.now() / 1000 + windowSeconds)]);
    }
    if (!this.available || !this.cmd) return;
    try {
      await this.cmd.eval(
        LUA_SHORTEN_LEASE,
        1,
        `${PREFIX}lock:${name}`,
        token,
        String(Math.max(100, Math.round(windowSeconds * 1000))),
      );
    } catch (err) {
      logWarnThrottled("cluster:shorten-lock", "Redis shortenLock failed", { name, err: formatErr(err) });
    }
  }

  async renewLock(name: string, token: string, ttlSeconds: number): Promise<void> {
    const held = this.localLocks.get(name);
    if (held && held[0] === token) this.localLocks.set(name, [token, performance.now() / 1000 + ttlSeconds]);
    if (!this.available || !this.cmd) return;
    try {
      await this.cmd.eval(LUA_RENEW_LOCK, 1, `${PREFIX}lock:${name}`, token, String(Math.max(100, Math.round(ttlSeconds * 1000))));
    } catch (err) {
      logWarnThrottled("cluster:renew-lock", "Redis renewLock failed", { name, err: formatErr(err) });
    }
  }

  async mutex(name: string, ttlSeconds = 120): Promise<Mutex | null> {
    const token = await this.tryLock(name, ttlSeconds);
    return token ? new Mutex(this, name, token, ttlSeconds) : null;
  }

  async locked(name: string): Promise<boolean> {
    const held = this.localLocks.get(name);
    if (held) {
      if (held[1] > performance.now() / 1000) return true;
      this.localLocks.delete(name);
    }
    if (!this.available || !this.cmd) return false;
    try {
      return Boolean(await this.cmd.exists(`${PREFIX}lock:${name}`));
    } catch {
      return false;
    }
  }

  async holdLease(name: string, ttlSeconds = 120): Promise<boolean> {
    if (!this.isRedisMode()) return true;
    if (!this.available || !this.cmd) {
      logWarnThrottled("cluster:lease-unavailable", "Cluster Redis unavailable; failing closed on holdLease to prevent split-brain", { name });
      return false;
    }
    const key = `${PREFIX}lease:${name}`;
    try {
      const ok = await this.cmd.eval(LUA_HOLD_LEASE, 1, key, this.podId, String(Math.max(100, Math.round(ttlSeconds * 1000))));
      return Number(ok) === 1;
    } catch (err) {
      logWarnThrottled("cluster:lease-failed", "Redis holdLease failed; failing closed to prevent split-brain", { name, err: formatErr(err) });
      return false;
    }
  }

  async releaseLease(name: string, minWindowSeconds = 0): Promise<void> {
    if (!this.available || !this.cmd) return;
    if (minWindowSeconds > 0) {
      await this.cmd
        .eval(LUA_SHORTEN_LEASE, 1, `${PREFIX}lease:${name}`, this.podId, String(Math.round(minWindowSeconds * 1000)))
        .catch((diagErr) => { logServerDiagIfUnexpected("cluster.releaseLease.L550", diagErr); });
      return;
    }
    await this.delIfMine(`lease:${name}`, this.podId).catch((diagErr) => { logServerDiagIfUnexpected("cluster.releaseLease.L555", diagErr); });
  }
}

export class SharedDict<T = unknown> {
  readonly data = new Map<string, T>();
  private readonly timestamps = new Map<string, number>();
  private readonly key: string;
  private readonly indexKey: string;
  private readonly channel: string;
  private writesSincePrune = 0;
  private lastPruneAt = 0;
  private pruningRedis = false;
  private prunePending = false;

  constructor(
    private readonly cl: Cluster,
    name: string,
    private readonly ttl = 7 * 86400,
    private readonly maxEntries = MAX_SHARED_DICT_ENTRIES,
  ) {
    this.key = `${PREFIX}dict:${name}`;
    this.indexKey = `${PREFIX}dict:${name}:ts`;
    this.channel = `${PREFIX}dict-set:${name}`;
    cl.on(this.channel, (_ch, msg) => {
      if (msg.origin === cl.podId) return;
      const keys = Array.isArray(msg.keys) ? msg.keys : [];
      const ts = typeof msg.ts === "number" && Number.isFinite(msg.ts) ? msg.ts : Date.now();
      for (const k of keys) if (typeof k === "string" && k) this.putLocal(k, msg.value as T, ts);
    });
    cl.onStart(async () => {
      const r = cl.redis;
      if (!r) return;
      const nowMs = Date.now();
      await this.pruneRedis(r, nowMs).catch((diagErr) => { logServerDiagIfUnexpected("cluster.top.L587", diagErr); });
      const all = await r.hgetall(this.key);
      const entries = Object.entries(all);
      const keepStart = entries.length > this.maxEntries ? entries.length - this.maxEntries : 0;
      const droppedKeys: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        const [k, blob] = entries[i]!;
        if (i < keepStart) {
          droppedKeys.push(k);
          continue;
        }
        if (this.data.has(k)) continue;
        try {
          this.putLocal(k, JSON.parse(blob) as T, nowMs);
        } catch (diagErr) {
          logServerDiagIfUnexpected("cluster.top.L601", diagErr, undefined, { ignoreSyntaxError: true });
        }
      }
      if (droppedKeys.length && typeof r.hdel === "function") {
        for (let i = 0; i < droppedKeys.length; i += SHARED_DICT_PRUNE_BATCH) {
          await r.hdel(this.key, ...droppedKeys.slice(i, i + SHARED_DICT_PRUNE_BATCH)).catch((diagErr) => { logServerDiagIfUnexpected("cluster.top.L607", diagErr); });
        }
      }
    });
  }

  private pruneLocalExpired(nowMs: number): void {
    if (this.ttl <= 0) return;
    const cutoff = nowMs - this.ttl * 1000;
    for (const [k, ts] of this.timestamps) {
      if (ts < cutoff) {
        this.timestamps.delete(k);
        this.data.delete(k);
      }
    }
  }

  private putLocal(k: string, value: T, nowMs = Date.now()): void {
    this.pruneLocalExpired(nowMs);
    this.data.delete(k);
    this.timestamps.delete(k);
    this.data.set(k, value);
    this.timestamps.set(k, nowMs);
    while (this.data.size > this.maxEntries) {
      const oldest = this.data.keys().next().value;
      if (oldest === undefined) break;
      this.data.delete(oldest);
      this.timestamps.delete(oldest);
    }
  }

  /** Removes expired and over-capacity fields from the backing Redis Hash using the companion `:ts` sorted set. */
  async pruneRedis(r: Redis | null = this.cl.redis, nowMs = Date.now()): Promise<number> {
    if (!r) return 0;
    if (
      typeof r.zrangebyscore !== "function" ||
      typeof r.zcard !== "function" ||
      typeof r.zrange !== "function" ||
      typeof r.hdel !== "function" ||
      typeof r.zrem !== "function"
    ) {
      return 0;
    }
    let removed = 0;
    const cutoff = nowMs - this.ttl * 1000;
    if (this.ttl > 0) {
      const expired = await r.zrangebyscore(this.indexKey, "-inf", cutoff, "LIMIT", 0, SHARED_DICT_PRUNE_BATCH);
      if (expired.length) {
        const pipe = r.pipeline();
        pipe.hdel(this.key, ...expired);
        pipe.zrem(this.indexKey, ...expired);
        await pipe.exec();
        for (const k of expired) {
          const localTs = this.timestamps.get(k);
          if (localTs === undefined || localTs <= cutoff) {
            this.data.delete(k);
            this.timestamps.delete(k);
          }
        }
        removed += expired.length;
      }
    }
    const total = Number(await r.zcard(this.indexKey));
    if (total > this.maxEntries) {
      const overflow = Math.min(total - this.maxEntries, SHARED_DICT_PRUNE_BATCH);
      const oldest = await r.zrange(this.indexKey, 0, overflow - 1);
      if (oldest.length) {
        const pipe = r.pipeline();
        pipe.hdel(this.key, ...oldest);
        pipe.zrem(this.indexKey, ...oldest);
        await pipe.exec();
        removed += oldest.length;
      }
    }
    this.lastPruneAt = nowMs;
    this.writesSincePrune = 0;
    return removed;
  }

  private schedulePrune(r: Redis, nowMs: number): void {
    this.lastPruneAt = nowMs;
    this.writesSincePrune = 0;
    if (this.pruningRedis) {
      this.prunePending = true;
      return;
    }
    this.pruningRedis = true;
    const task = (async () => {
      let ts = nowMs;
      try {
        do {
          this.prunePending = false;
          await this.pruneRedis(r, ts);
          ts = Math.max(ts, this.lastPruneAt);
        } while (this.prunePending && this.cl.available);
      } catch (diagErr) {
        logServerDiagIfUnexpected("cluster.set.L714", diagErr);
      } finally {
        this.pruningRedis = false;
      }
    })();
    this.cl.trackBackground(task);
  }

  set(keys: Iterable<string | null | undefined>, value: T, nowMs = Date.now()): void {
    const clean = [...new Set([...keys].filter((k): k is string => Boolean(k)))];
    if (!clean.length) return;
    for (const k of clean) this.putLocal(k, value, nowMs);
    if (this.cl.available) {
      this.cl.publish(this.channel, { keys: clean, value, ts: nowMs });
      const blob = JSON.stringify(value);
      const mapping: Record<string, string> = {};
      const zargs: (string | number)[] = [];
      for (const k of clean) {
        mapping[k] = blob;
        zargs.push(nowMs, k);
      }
      this.writesSincePrune += clean.length;
      const pruneEvery = Math.min(50, Math.max(1, Math.floor(this.maxEntries / 2)));
      const shouldPrune =
        this.writesSincePrune >= pruneEvery ||
        nowMs - this.lastPruneAt >= SHARED_DICT_PRUNE_INTERVAL_MS;
      if (shouldPrune) {
        this.writesSincePrune = 0;
        this.lastPruneAt = nowMs;
      }
      this.cl.write(async (r) => {
        const pipe = r.pipeline();
        pipe.hset(this.key, mapping);
        pipe.expire(this.key, this.ttl);
        if (typeof (pipe as unknown as { zadd?: unknown }).zadd === "function") {
          pipe.zadd(this.indexKey, ...zargs);
          pipe.expire(this.indexKey, this.ttl);
        }
        await pipe.exec();
        if (shouldPrune) this.schedulePrune(r, nowMs);
      });
    }
  }
}

export const cluster = new Cluster();
