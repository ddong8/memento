// The JSON cache hot reads share with the Python server (services/cache.py): an in-process L1 (at most
// 15 s) in front of Redis (L2), the same keys. Dropping a prefix also tells every replica, Python or
// TypeScript, to drop its L1 copies through the cluster channel memento:cl:cache-l1-bust.
import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";

import { formatErr, logWarnThrottled } from "./lib/throttled-log";

export const L1_BUST_CHANNEL = "memento:cl:cache-l1-bust";
/** This process as an origin on cluster channels ("ts-" so the Python replicas can tell). */
export const ORIGIN = `ts-${randomUUID().slice(0, 12)}`;
const L1_MAX_ITEMS = 2048;
const INDEX_SET_PREFIX = "memento:cache:idx:";
const LOCAL_INDEX_MAX_PER_NS = 2048;
const l1 = new Map<string, { value: unknown; exp: number }>();
// Tracked per-namespace key index so cacheDeletePrefix never runs full-keyspace Redis SCAN.
const localKeyIndex = new Map<string, Set<string>>();
const now = () => performance.now() / 1000;

function namespaceTag(keyOrPrefix: string): string {
  const colon = keyOrPrefix.indexOf(":");
  return (colon > 0 ? keyOrPrefix.slice(0, colon) : keyOrPrefix) || "_";
}

function indexSetKey(keyOrPrefix: string): string {
  return `${INDEX_SET_PREFIX}${namespaceTag(keyOrPrefix)}`;
}

function trackLocalKey(key: string): void {
  const tag = namespaceTag(key);
  let bucket = localKeyIndex.get(tag);
  if (!bucket) {
    bucket = new Set();
    localKeyIndex.set(tag, bucket);
  }
  if (bucket.size >= LOCAL_INDEX_MAX_PER_NS) {
    let drop = 0;
    for (const k of bucket) {
      bucket.delete(k);
      if (++drop >= 256) break;
    }
  }
  bucket.add(key);
}

function takeLocalKeysByPrefix(prefix: string): string[] {
  const tag = namespaceTag(prefix);
  const bucket = localKeyIndex.get(tag);
  if (!bucket || !bucket.size) return [];
  const matched: string[] = [];
  for (const k of bucket) {
    if (k.startsWith(prefix)) {
      matched.push(k);
      bucket.delete(k);
    }
  }
  if (!bucket.size) localKeyIndex.delete(tag);
  return matched;
}

export function l1Get(key: string): unknown {
  const e = l1.get(key);
  if (!e) return undefined;
  if (e.exp > 0 && now() > e.exp) {
    l1.delete(key);
    return undefined;
  }
  return e.value;
}

export function l1Set(key: string, value: unknown, ttlSeconds: number): void {
  if (l1.size >= L1_MAX_ITEMS) {
    const t = now();
    for (const [k, e] of l1) if (e.exp > 0 && t > e.exp) l1.delete(k);
    if (l1.size >= L1_MAX_ITEMS) {
      let n = 0;
      for (const k of l1.keys()) {
        l1.delete(k);
        if (++n >= 100) break;
      }
    }
  }
  l1.set(key, { value, exp: ttlSeconds > 0 ? now() + ttlSeconds : 0 });
}

export function l1DeletePrefix(prefix: string): number {
  let n = 0;
  for (const k of [...l1.keys()]) {
    if (!k.startsWith(prefix)) continue;
    l1.delete(k);
    n++;
  }
  return n;
}

export function l1ClearForTests(): void {
  l1.clear();
  localKeyIndex.clear();
}

export async function cacheGet(redis: Redis | null, key: string, l1TtlSeconds = 3): Promise<unknown> {
  const hit = l1Get(key);
  if (hit !== undefined && hit !== null) return hit;
  if (!redis) return null;
  try {
    const v = await redis.get(key);
    if (v == null) return null;
    const parsed = JSON.parse(v);
    if (l1TtlSeconds > 0) l1Set(key, parsed, l1TtlSeconds);
    return parsed;
  } catch (err) {
    logWarnThrottled("cache:get", "Redis cacheGet failed", { err: formatErr(err) });
    return null;
  }
}

export async function cacheSet(redis: Redis | null, key: string, value: unknown, ttlSeconds: number, opts: { l1?: boolean } = {}): Promise<void> {
  if (!redis) {
    // Single-process standalone mode has no Redis L2 and no peer replicas that could hold stale copies,
    // so keep hot entries in-process up to 5 min (busts still clear L1 synchronously).
    if (ttlSeconds > 0) l1Set(key, value, Math.min(ttlSeconds, 300));
    return;
  }
  if (opts.l1 !== false) l1Set(key, value, Math.min(ttlSeconds, 15));
  else l1.delete(key);
  trackLocalKey(key);
  try {
    const payload = JSON.stringify(value);
    const idxKey = indexSetKey(key);
    const idxTtl = Math.max(Math.ceil(ttlSeconds), 3600);
    if (typeof redis.pipeline === "function") {
      const pipe = redis.pipeline();
      pipe.set(key, payload, "EX", ttlSeconds);
      pipe.sadd(idxKey, key);
      pipe.expire(idxKey, idxTtl);
      await pipe.exec();
    } else {
      await redis.set(key, payload, "EX", ttlSeconds);
      if (typeof redis.sadd === "function") {
        await redis.sadd(idxKey, key);
        if (typeof redis.expire === "function") await redis.expire(idxKey, idxTtl);
      }
    }
  } catch (err) {
    logWarnThrottled("cache:set", "Redis cacheSet failed", { err: formatErr(err) });
  }
}

/** Drop <prefix>* here, in every other replica's L1 (Python and TypeScript), and in Redis without full-DB SCAN. */
export async function cacheDeletePrefix(redis: Redis | null, prefix: string): Promise<number> {
  l1DeletePrefix(prefix);
  const localMatches = takeLocalKeysByPrefix(prefix);
  if (!redis) return 0;
  let deleted = 0;
  try {
    // Out before the reply, so a read the client sends right after finds the other replicas busted
    await redis.publish(L1_BUST_CHANNEL, JSON.stringify({ prefix, origin: ORIGIN }));
  } catch (err) {
    logWarnThrottled("cache:bust-pub", "Redis L1 bust publish failed", { err: formatErr(err) });
  }
  try {
    const idxKey = indexSetKey(prefix);
    const candidates = new Set<string>(localMatches);
    if (typeof redis.smembers === "function") {
      const members = await redis.smembers(idxKey);
      for (const m of members) {
        if (m.startsWith(prefix)) candidates.add(m);
      }
    }
    // Also delete exact key in case caller passed a full key not tracked via cacheSet
    if (!prefix.endsWith(":")) candidates.add(prefix);
    const toDelete = [...candidates];
    if (toDelete.length) {
      // Chunk large DEL/SREM calls to keep individual Redis commands bounded
      for (let i = 0; i < toDelete.length; i += 200) {
        const chunk = toDelete.slice(i, i + 200);
        deleted += Number((await redis.del(...chunk)) ?? 0);
        if (typeof redis.srem === "function") {
          await redis.srem(idxKey, ...chunk).catch(() => {});
        }
      }
    }
  } catch (err) {
    logWarnThrottled("cache:delete-prefix", "Redis cacheDeletePrefix failed", { prefix, err: formatErr(err) });
  }
  return deleted;
}

/** Listen for the other replicas' L1 busts (a subscribed connection can't run other commands: its own). */
export function listenForBusts(url: string): Redis | null {
  if (!url) return null;
  const sub = new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 3000 });
  sub.on("error", () => {});
  sub.on("ready", () => void sub.subscribe(L1_BUST_CHANNEL).catch(() => {}));
  sub.on("message", (_channel: string, raw: string) => {
    try {
      const msg = JSON.parse(raw) as { prefix?: unknown; origin?: unknown };
      if (msg.origin !== ORIGIN && typeof msg.prefix === "string" && msg.prefix) l1DeletePrefix(msg.prefix);
    } catch {
      /* not ours */
    }
  });
  return sub;
}
