// Multi-replica JSON cache: bounded in-process L1 (at most 15 s) in front of Redis L2.
// Prefix invalidation uses O(1) atomic prefix epoch counters (`INCR memento:cache:ep:<prefix>`)
// + Pub/Sub bust broadcast on `memento:cl:cache-l1-bust` — completely eliminating unbounded
// Redis Sets (`SMEMBERS`) and full-keyspace `SCAN`.
import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";

import { formatErr, logWarnThrottled } from "./lib/throttled-log";
import { logServerDiagIfUnexpected } from "./diag-log";

export const L1_BUST_CHANNEL = "memento:cl:cache-l1-bust";
/** This process as an origin on cluster channels ("ts-" so peer replicas can identify sender). */
export const ORIGIN = `ts-${randomUUID().slice(0, 12)}`;

const L1_MAX_ITEMS = 2048;
const MAX_LOCAL_EPOCHS = 4096;
const MAX_EPOCH_SEGMENTS = 5;
const EPOCH_KEY_PREFIX = "memento:cache:ep:";
const VERSIONED_KEY_PREFIX = "memento:cache:v:";
const EPOCH_TTL_SECONDS = 30 * 86400;

const l1 = new Map<string, { value: unknown; exp: number; epochToken: string }>();
const localPrefixEpochs = new Map<string, number>();
const syncedPrefixes = new Set<string>();
let pubsubReady = false;
let pubsubGeneration = 0;
const now = () => performance.now() / 1000;

function markPrefixSynced(normPrefix: string): void {
  const clean = normalizePrefix(normPrefix);
  if (!clean) return;
  syncedPrefixes.delete(clean);
  syncedPrefixes.add(clean);
  while (syncedPrefixes.size > MAX_LOCAL_EPOCHS) {
    const oldest = syncedPrefixes.keys().next().value;
    if (oldest === undefined) break;
    syncedPrefixes.delete(oldest);
  }
}

export function getPubsubReadyForTests(): boolean {
  return pubsubReady;
}

export function setPubsubReadyForTests(ready: boolean): void {
  if (ready) {
    pubsubGeneration++;
    syncedPrefixes.clear();
    pubsubReady = true;
  } else {
    pubsubReady = false;
    syncedPrefixes.clear();
  }
}

function normalizePrefix(prefix: string): string {
  return prefix.replace(/:+$/, "");
}

function epochRedisKey(normPrefix: string): string {
  return `${EPOCH_KEY_PREFIX}${normPrefix}`;
}

/**
 * Colon-delimited ancestor prefixes for `key` (capped at MAX_EPOCH_SEGMENTS plus the full key if deeper),
 * matching every prefix hierarchy invalidated via `cacheDeletePrefix`.
 */
function prefixChain(key: string): string[] {
  const norm = normalizePrefix(key);
  if (!norm) return ["_"];
  const parts = norm.split(":");
  const out: string[] = [];
  const limit = Math.min(parts.length, MAX_EPOCH_SEGMENTS);
  let acc = "";
  for (let i = 0; i < limit; i++) {
    acc = i === 0 ? parts[0]! : `${acc}:${parts[i]!}`;
    out.push(acc);
  }
  if (parts.length > MAX_EPOCH_SEGMENTS) {
    out.push(norm);
  }
  return out;
}

function setLocalPrefixEpoch(normPrefix: string, epoch: number): number {
  const clean = normalizePrefix(normPrefix);
  if (!clean || !Number.isFinite(epoch) || epoch < 0) return 0;
  const prev = localPrefixEpochs.get(clean) ?? 0;
  const next = Math.max(prev, Math.floor(epoch));
  localPrefixEpochs.delete(clean);
  localPrefixEpochs.set(clean, next);
  while (localPrefixEpochs.size > MAX_LOCAL_EPOCHS) {
    const oldest = localPrefixEpochs.keys().next().value;
    if (oldest === undefined) break;
    localPrefixEpochs.delete(oldest);
  }
  return next;
}

export function getLocalPrefixEpoch(prefix: string): number {
  const clean = normalizePrefix(prefix);
  return clean ? (localPrefixEpochs.get(clean) ?? 0) : 0;
}

function formatEpochToken(epochs: number[]): string {
  return epochs.every((e) => e === 0) ? "0" : epochs.join(".");
}

function localEpochTokenForKey(key: string): string {
  const chain = prefixChain(key);
  return formatEpochToken(chain.map((p) => localPrefixEpochs.get(p) ?? 0));
}

export function getLocalKeyEpochToken(key: string): string {
  return localEpochTokenForKey(key);
}

async function resolveRedisEpochToken(redis: Redis, key: string): Promise<string> {
  const chain = prefixChain(key);
  // Fast-path: when Pub/Sub is actively subscribed and every ancestor prefix in this key's chain
  // has been bootstrapped during the current uninterrupted subscription generation, rely on
  // Pub/Sub-maintained `localPrefixEpochs` and skip the redundant Redis `MGET` roundtrip.
  if (pubsubReady && chain.every((p) => syncedPrefixes.has(p))) {
    return formatEpochToken(chain.map((p) => localPrefixEpochs.get(p) ?? 0));
  }
  const genBefore = pubsubGeneration;
  const epKeys = chain.map(epochRedisKey);
  let rawValues: Array<string | null>;
  if (typeof redis.mget === "function") {
    rawValues = await redis.mget(...epKeys);
  } else {
    rawValues = await Promise.all(epKeys.map((k) => redis.get(k)));
  }
  const epochs: number[] = [];
  for (let i = 0; i < chain.length; i++) {
    const remoteVal = Number(rawValues[i] ?? 0);
    const parsed = Number.isFinite(remoteVal) && remoteVal > 0 ? Math.floor(remoteVal) : 0;
    const merged = parsed > 0 ? setLocalPrefixEpoch(chain[i]!, parsed) : (localPrefixEpochs.get(chain[i]!) ?? 0);
    epochs.push(merged);
  }
  if (pubsubReady && pubsubGeneration === genBefore) {
    for (const p of chain) markPrefixSynced(p);
  }
  return formatEpochToken(epochs);
}

function versionedRedisKey(key: string, epochToken: string): string {
  return `${VERSIONED_KEY_PREFIX}${epochToken}:${key}`;
}

export function l1Get(key: string): unknown {
  const e = l1.get(key);
  if (!e) return undefined;
  if (e.exp > 0 && now() > e.exp) {
    l1.delete(key);
    return undefined;
  }
  if (e.epochToken !== localEpochTokenForKey(key)) {
    l1.delete(key);
    return undefined;
  }
  return e.value;
}

export function l1Set(key: string, value: unknown, ttlSeconds: number, epochToken?: string): void {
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
  l1.set(key, {
    value,
    exp: ttlSeconds > 0 ? now() + ttlSeconds : 0,
    epochToken: epochToken ?? localEpochTokenForKey(key),
  });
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
  localPrefixEpochs.clear();
  syncedPrefixes.clear();
  pubsubReady = false;
}

export async function cacheGet(redis: Redis | null, key: string, l1TtlSeconds = 3): Promise<unknown> {
  if (l1TtlSeconds > 0) {
    const hit = l1Get(key);
    if (hit !== undefined && hit !== null) return hit;
  } else {
    // Still support standalone in-memory reads (when redis is null)
    if (!redis) {
      const hit = l1Get(key);
      return hit !== undefined && hit !== null ? hit : null;
    }
  }
  if (!redis) return null;
  try {
    // l1TtlSeconds <= 0 is used for shared cross-replica state (e.g. WeChat login tickets written with { l1: false })
    if (l1TtlSeconds <= 0) {
      const direct = await redis.get(key);
      if (direct != null) return JSON.parse(direct);
    }
    const epochToken = await resolveRedisEpochToken(redis, key);
    const v = await redis.get(versionedRedisKey(key, epochToken));
    if (v == null) return null;
    const parsed = JSON.parse(v);
    if (l1TtlSeconds > 0) l1Set(key, parsed, l1TtlSeconds, epochToken);
    return parsed;
  } catch (err) {
    logWarnThrottled("cache:get", "Redis cacheGet failed", { err: formatErr(err) });
    return null;
  }
}

export async function cacheSet(
  redis: Redis | null,
  key: string,
  value: unknown,
  ttlSeconds: number,
  opts: { l1?: boolean } = {},
): Promise<void> {
  if (!redis) {
    // Single-process standalone mode has no Redis L2 and no peer replicas that could hold stale copies,
    // so keep hot entries in-process up to 5 min (busts still clear L1 synchronously).
    if (ttlSeconds > 0) l1Set(key, value, Math.min(ttlSeconds, 300));
    return;
  }
  const payload = JSON.stringify(value);
  if (opts.l1 === false) {
    l1.delete(key);
    try {
      await redis.set(key, payload, "EX", ttlSeconds);
    } catch (err) {
      logWarnThrottled("cache:set", "Redis cacheSet failed", { err: formatErr(err) });
    }
    return;
  }
  try {
    const epochToken = await resolveRedisEpochToken(redis, key);
    l1Set(key, value, Math.min(ttlSeconds, 15), epochToken);
    await redis.set(versionedRedisKey(key, epochToken), payload, "EX", ttlSeconds);
  } catch (err) {
    l1Set(key, value, Math.min(ttlSeconds, 15));
    logWarnThrottled("cache:set", "Redis cacheSet failed", { err: formatErr(err) });
  }
}

async function bumpRedisPrefixEpoch(redis: Redis, normPrefix: string): Promise<number> {
  const epKey = epochRedisKey(normPrefix);
  if (typeof redis.incr === "function") {
    const next = Number(await redis.incr(epKey));
    if (typeof redis.expire === "function") {
      await redis.expire(epKey, EPOCH_TTL_SECONDS).catch((diagErr) => { logServerDiagIfUnexpected("cache.bumpRedisPrefixEpoch.L223", diagErr); });
    }
    return Number.isFinite(next) && next > 0 ? Math.floor(next) : (getLocalPrefixEpoch(normPrefix) + 1);
  }
  // Fallback for minimal mock Redis clients lacking `incr`
  const cur = Number((await redis.get(epKey)) ?? 0);
  const next = (Number.isFinite(cur) && cur > 0 ? Math.floor(cur) : getLocalPrefixEpoch(normPrefix)) + 1;
  await redis.set(epKey, String(next), "EX", EPOCH_TTL_SECONDS);
  return next;
}

/**
 * Drop `<prefix>*` in O(1) across all replicas without Redis Sets (`SMEMBERS`) or `SCAN`:
 * atomically increments the prefix epoch counter in Redis and broadcasts the new epoch + prefix
 * over `L1_BUST_CHANNEL` so every replica immediately drops L1 and advances its local epoch.
 */
export async function cacheDeletePrefix(redis: Redis | null, prefix: string): Promise<number> {
  const l1Removed = l1DeletePrefix(prefix);
  const normPrefix = normalizePrefix(prefix);
  if (!redis) {
    if (normPrefix) setLocalPrefixEpoch(normPrefix, getLocalPrefixEpoch(normPrefix) + 1);
    return l1Removed;
  }
  let nextEpoch = getLocalPrefixEpoch(normPrefix) + 1;
  try {
    if (normPrefix) {
      nextEpoch = await bumpRedisPrefixEpoch(redis, normPrefix);
      setLocalPrefixEpoch(normPrefix, nextEpoch);
    }
    // Also remove unversioned exact key if caller passed a full key (e.g. `{ l1: false }` entries)
    if (!prefix.endsWith(":") && typeof redis.del === "function") {
      await redis.del(prefix).catch((diagErr) => { logServerDiagIfUnexpected("cache.cacheDeletePrefix.L254", diagErr); });
    }
  } catch (err) {
    if (normPrefix) setLocalPrefixEpoch(normPrefix, nextEpoch);
    logWarnThrottled("cache:delete-prefix", "Redis cacheDeletePrefix epoch bump failed", { prefix, err: formatErr(err) });
  }
  try {
    // Out before the reply, so a read the client sends right after finds peer replicas busted too
    await redis.publish(
      L1_BUST_CHANNEL,
      JSON.stringify({ prefix, epochPrefix: normPrefix, epoch: nextEpoch, origin: ORIGIN }),
    );
  } catch (err) {
    logWarnThrottled("cache:bust-pub", "Redis L1 bust publish failed", { err: formatErr(err) });
  }
  return Math.max(l1Removed, 1);
}

/**
 * Pipelined batch prefix invalidation: bumps all unique prefix epochs in ONE Redis pipeline
 * and emits a SINGLE aggregated `PUBLISH` on `L1_BUST_CHANNEL` (instead of N serial round-trips).
 */
export async function cacheDeletePrefixes(redis: Redis | null, prefixes: Iterable<string>): Promise<number> {
  const rawList = [...new Set([...prefixes].filter((p): p is string => typeof p === "string" && p.length > 0))];
  if (!rawList.length) return 0;

  let l1Removed = 0;
  const normByRaw = new Map<string, string>();
  const uniqueNorms: string[] = [];
  const normSet = new Set<string>();
  const exactKeys: string[] = [];

  for (const p of rawList) {
    l1Removed += l1DeletePrefix(p);
    const norm = normalizePrefix(p);
    normByRaw.set(p, norm);
    if (norm && !normSet.has(norm)) {
      normSet.add(norm);
      uniqueNorms.push(norm);
    }
    if (!p.endsWith(":")) exactKeys.push(p);
  }

  if (!redis) {
    for (const norm of uniqueNorms) {
      setLocalPrefixEpoch(norm, getLocalPrefixEpoch(norm) + 1);
    }
    return l1Removed;
  }

  const nextEpochs = new Map<string, number>();
  for (const norm of uniqueNorms) {
    nextEpochs.set(norm, getLocalPrefixEpoch(norm) + 1);
  }

  try {
    if (typeof redis.pipeline === "function" && uniqueNorms.length > 0) {
      const pipe = redis.pipeline();
      for (const norm of uniqueNorms) {
        const epKey = epochRedisKey(norm);
        pipe.incr(epKey);
        pipe.expire(epKey, EPOCH_TTL_SECONDS);
      }
      if (exactKeys.length) {
        pipe.del(...exactKeys);
      }
      const results = (await pipe.exec()) ?? [];
      for (let i = 0; i < uniqueNorms.length; i++) {
        const norm = uniqueNorms[i]!;
        const [err, val] = results[i * 2] ?? [];
        const parsed = !err ? Number(val ?? 0) : 0;
        const next = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : (getLocalPrefixEpoch(norm) + 1);
        nextEpochs.set(norm, next);
        setLocalPrefixEpoch(norm, next);
      }
    } else {
      for (const norm of uniqueNorms) {
        const next = await bumpRedisPrefixEpoch(redis, norm);
        nextEpochs.set(norm, next);
        setLocalPrefixEpoch(norm, next);
      }
      if (exactKeys.length && typeof redis.del === "function") {
        await redis.del(...exactKeys).catch((diagErr) => { logServerDiagIfUnexpected("cache.cacheDeletePrefixes.del", diagErr); });
      }
    }
  } catch (err) {
    for (const [norm, next] of nextEpochs) {
      setLocalPrefixEpoch(norm, next);
    }
    logWarnThrottled("cache:delete-prefixes", "Redis cacheDeletePrefixes pipeline failed", { count: rawList.length, err: formatErr(err) });
  }

  try {
    if (rawList.length === 1) {
      const prefix = rawList[0]!;
      const normPrefix = normByRaw.get(prefix) ?? "";
      await redis.publish(
        L1_BUST_CHANNEL,
        JSON.stringify({ prefix, epochPrefix: normPrefix, epoch: nextEpochs.get(normPrefix) ?? 1, origin: ORIGIN }),
      );
    } else {
      const items = rawList.map((prefix) => {
        const normPrefix = normByRaw.get(prefix) ?? "";
        return { prefix, epochPrefix: normPrefix, epoch: nextEpochs.get(normPrefix) ?? 1 };
      });
      await redis.publish(
        L1_BUST_CHANNEL,
        JSON.stringify({ prefixes: items, origin: ORIGIN }),
      );
    }
  } catch (err) {
    logWarnThrottled("cache:bust-pub", "Redis L1 bust publish failed", { err: formatErr(err) });
  }
  return Math.max(l1Removed, rawList.length);
}

/** Handles one incoming `L1_BUST_CHANNEL` message from a peer replica (exported for unit tests). */
export function handleBustMessage(raw: string): boolean {
  try {
    const msg = JSON.parse(raw) as {
      prefix?: unknown;
      epochPrefix?: unknown;
      epoch?: unknown;
      prefixes?: unknown;
      origin?: unknown;
    };
    if (msg.origin === ORIGIN) return false;
    let applied = false;
    const applyOne = (prefix: unknown, epochPrefix: unknown, epoch: unknown) => {
      if (typeof prefix === "string" && prefix) {
        l1DeletePrefix(prefix);
        applied = true;
      }
      const epPrefix =
        typeof epochPrefix === "string" && epochPrefix
          ? normalizePrefix(epochPrefix)
          : typeof prefix === "string" && prefix
            ? normalizePrefix(prefix)
            : "";
      if (epPrefix) {
        const targetEpoch =
          typeof epoch === "number" && Number.isFinite(epoch) && epoch > 0
            ? Math.floor(epoch)
            : getLocalPrefixEpoch(epPrefix) + 1;
        setLocalPrefixEpoch(epPrefix, targetEpoch);
        applied = true;
      }
    };
    if (Array.isArray(msg.prefixes)) {
      for (const item of msg.prefixes) {
        if (item && typeof item === "object") {
          const rec = item as { prefix?: unknown; epochPrefix?: unknown; epoch?: unknown };
          applyOne(rec.prefix, rec.epochPrefix, rec.epoch);
        }
      }
    } else {
      applyOne(msg.prefix, msg.epochPrefix, msg.epoch);
    }
    return applied;
  } catch {
    return false;
  }
}

/** Listen for peer replicas' L1/epoch busts (a subscribed connection can't run other commands: its own). */
export function listenForBusts(url: string): Redis | null {
  if (!url) return null;
  const sub = new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 3000 });
  const markDisconnected = () => {
    pubsubReady = false;
    syncedPrefixes.clear();
  };
  sub.on("error", markDisconnected);
  sub.on("close", markDisconnected);
  sub.on("end", markDisconnected);
  sub.on("reconnecting", markDisconnected);
  sub.on("ready", () => {
    void sub
      .subscribe(L1_BUST_CHANNEL)
      .then(() => {
        pubsubGeneration++;
        syncedPrefixes.clear();
        pubsubReady = true;
      })
      .catch((diagErr) => {
        markDisconnected();
        logServerDiagIfUnexpected("cache.listenForBusts.L307", diagErr);
      });
  });
  sub.on("message", (_channel: string, raw: string) => {
    handleBustMessage(raw);
  });
  return sub;
}
