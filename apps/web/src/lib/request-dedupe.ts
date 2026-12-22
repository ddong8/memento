/**
 * Lightweight in-flight request deduplication and short-TTL shared response cache.
 *
 * Designed for high-frequency cross-component read calls (devices, projects, quotas, tools):
 * - Concurrent callers with the same key share a single in-flight Promise.
 * - Resolved values are optionally shared across callers for `ttlMs` (default 2,000 ms).
 * - Rejected promises are never cached and clear immediately so callers can retry.
 * - `invalidateDedupeKey(prefix)` bumps an invalidation epoch so an in-flight request
 *   started before a mutation cannot write stale data back into the TTL cache.
 */

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 200;

const inflight = new Map<string, Promise<unknown>>();
const ttlCache = new Map<string, CacheEntry<unknown>>();
let invalidationEpoch = 0;

function pruneCache(now: number): void {
  for (const [key, entry] of ttlCache.entries()) {
    if (now >= entry.expiresAt) {
      ttlCache.delete(key);
    }
  }
  while (ttlCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = ttlCache.keys().next().value;
    if (oldestKey === undefined) break;
    ttlCache.delete(oldestKey);
  }
}

export function dedupeFetch<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs = 2_000,
): Promise<T> {
  const now = Date.now();
  if (ttlMs > 0) {
    const cached = ttlCache.get(key);
    if (cached) {
      if (now < cached.expiresAt) {
        return Promise.resolve(cached.value as T);
      }
      ttlCache.delete(key);
    }
  }

  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) {
    return pending;
  }

  const startEpoch = invalidationEpoch;
  let inner: Promise<T>;
  try {
    inner = Promise.resolve(fetcher());
  } catch (err) {
    return Promise.reject(err);
  }
  const run = inner.then((value) => {
    if (ttlMs > 0 && startEpoch === invalidationEpoch) {
      const settledAt = Date.now();
      pruneCache(settledAt);
      ttlCache.set(key, { value, expiresAt: settledAt + ttlMs });
    }
    return value;
  });

  inflight.set(key, run);
  const cleanup = () => {
    if (inflight.get(key) === run) {
      inflight.delete(key);
    }
  };
  run.then(cleanup, cleanup);

  return run;
}

export function invalidateDedupeKey(prefix?: string): void {
  invalidationEpoch += 1;
  if (!prefix) {
    ttlCache.clear();
    inflight.clear();
    return;
  }
  // Keep in-flight entries intact on prefix invalidations: bumping invalidationEpoch already
  // prevents the older in-flight response from writing into ttlCache, while preserving inflight
  // coalesces concurrent identical GETs without wrapping a stale promise under the new epoch.
  for (const key of ttlCache.keys()) {
    if (key.startsWith(prefix) || key.includes(prefix)) {
      ttlCache.delete(key);
    }
  }
}
