// Process-scoped device media disk cache, stat cache, initial-chunk cache & background prefetch helpers
// extracted from routes/devices.ts to keep route handlers concise and avoid repeated FS probes.
import { createHash } from "node:crypto";
import { mkdir, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import type { Settings } from "../config";
import { ResilientKv } from "../lib/resilient-kv";
import { cluster, PREFIX } from "./cluster";
import { appendPartChunk, fileMatchesSize } from "./device-files";
import { wsManager } from "./ws-manager";

const FILE_STAT_CACHE_TTL = 600;
const MAX_KNOWN_CACHE_ENTRIES = 2000;
const MAX_INITIAL_CHUNKS = 50;
const INITIAL_CHUNK_TTL = 300;
const MAX_CONCURRENT_PREFETCH = 2;
const NEGATIVE_STAT_TTL = 60;
const MAX_NEGATIVE_STAT_ENTRIES = 2000;

export const activePrefetchTasks = new Set<string>();
export const prefetchReserved = new Map<string, number>();
const knownCacheMap = new Map<string, [number, string]>();
const initialChunkCache = new Map<string, [Buffer, number]>();
const negativeStatCache = new Map<string, number>();

const fstatKv = new ResilientKv({
  name: "device_fstat",
  maxEntries: 2000,
  defaultTtlSeconds: FILE_STAT_CACHE_TTL,
  getRedis: () => cluster.redis,
});

const SERVER_FILE_ROOTS = [
  "/data2/memento/images",
  "/tmp/memento_images",
  join(tmpdir(), "memento_images"),
  "/data2/memento/attachments",
  "/tmp/memento_attachments",
  join(tmpdir(), "memento_attachments"),
];

let cachedMediaCacheDir: string | null = null;
let mediaCacheDirPromise: Promise<string> | null = null;

/** Probe writable media cache directory once per process instead of mkdir+writeFile+unlink on every request. */
export async function getMediaCacheDir(): Promise<string> {
  if (cachedMediaCacheDir) return cachedMediaCacheDir;
  if (!mediaCacheDirPromise) {
    mediaCacheDirPromise = (async () => {
      for (const candidate of ["/data2/media_cache", "data/media_cache", join(tmpdir(), "memento_media_cache")]) {
        try {
          await mkdir(candidate, { recursive: true });
          const testFile = join(candidate, `.test_${process.pid}`);
          await writeFile(testFile, "ok");
          await unlink(testFile);
          cachedMediaCacheDir = candidate;
          return candidate;
        } catch {
          continue;
        }
      }
      cachedMediaCacheDir = tmpdir();
      return cachedMediaCacheDir;
    })().finally(() => {
      mediaCacheDirPromise = null;
    });
  }
  return mediaCacheDirPromise;
}

export function resetMediaCacheDirForTests(): void {
  cachedMediaCacheDir = null;
  mediaCacheDirPromise = null;
}

export function rememberKnownCache(userScope: string, devScope: string, cleanPath: string, totalSize: number, cachedPath: string): void {
  const key = `${userScope}\0${devScope}\0${cleanPath}`;
  knownCacheMap.delete(key);
  knownCacheMap.set(key, [totalSize, cachedPath]);
  while (knownCacheMap.size > MAX_KNOWN_CACHE_ENTRIES) {
    const first = knownCacheMap.keys().next().value;
    if (first !== undefined) knownCacheMap.delete(first);
    else break;
  }
}

export function lookupKnownCache(userScope: string, devScope: string, cleanPath: string): [number, string] | null {
  const direct = knownCacheMap.get(`${userScope}\0${devScope}\0${cleanPath}`);
  if (direct) return direct;
  if (devScope === "auto") {
    const prefix = `${userScope}\0`;
    const suffix = `\0${cleanPath}`;
    for (const [k, v] of knownCacheMap.entries()) {
      if (k.startsWith(prefix) && k.endsWith(suffix)) return v;
    }
  }
  return null;
}

function fstatKey(userScope: string, path: string): string {
  const digest = createHash("sha256").update(`${userScope}:${path}`, "utf8").digest("hex");
  return `${PREFIX}fstat:v2:${digest}`;
}

export async function getCachedStat(path: string, userScope = "global"): Promise<[number, string] | null> {
  const d = await fstatKv.getJson<{ size?: number; token?: string }>(fstatKey(userScope, path));
  if (!d) return null;
  const size = Number(d.size ?? 0);
  const token = String(d.token ?? "");
  return size > 0 && token ? [size, token] : null;
}

export async function setCachedStat(path: string, size: number, token: string, userScope = "global"): Promise<void> {
  if (size <= 0 || !token) return;
  await fstatKv.setJson(fstatKey(userScope, path), { size, token }, FILE_STAT_CACHE_TTL);
}

export function isNegativeStatCached(negKey: string, nowSec = Date.now() / 1000): boolean {
  const negTs = negativeStatCache.get(negKey);
  if (negTs === undefined) return false;
  if (nowSec - negTs < NEGATIVE_STAT_TTL) return true;
  negativeStatCache.delete(negKey);
  return false;
}

export function recordNegativeStat(negKey: string, nowSec = Date.now() / 1000): void {
  negativeStatCache.delete(negKey);
  negativeStatCache.set(negKey, nowSec);
  if (negativeStatCache.size > MAX_NEGATIVE_STAT_ENTRIES) {
    for (const [k, ts] of [...negativeStatCache.entries()]) {
      if (nowSec - ts > NEGATIVE_STAT_TTL) negativeStatCache.delete(k);
    }
    while (negativeStatCache.size > MAX_NEGATIVE_STAT_ENTRIES) {
      const oldest = negativeStatCache.keys().next().value;
      if (oldest === undefined) break;
      negativeStatCache.delete(oldest);
    }
  }
}

export function setInitialChunk(key: string, data: Buffer): void {
  const now = Date.now() / 1000;
  for (const [k, [, ts]] of [...initialChunkCache.entries()]) {
    if (now - ts > INITIAL_CHUNK_TTL) initialChunkCache.delete(k);
  }
  if (initialChunkCache.size >= MAX_INITIAL_CHUNKS) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, [, ts]] of initialChunkCache.entries()) {
      if (ts < oldestTs) {
        oldestTs = ts;
        oldestKey = k;
      }
    }
    if (oldestKey) initialChunkCache.delete(oldestKey);
  }
  initialChunkCache.set(key, [data, now]);
}

export function getInitialChunk(key: string): Buffer | null {
  const entry = initialChunkCache.get(key);
  if (!entry) return null;
  if (Date.now() / 1000 - entry[1] > INITIAL_CHUNK_TTL) {
    initialChunkCache.delete(key);
    return null;
  }
  return entry[0];
}

export async function makeRoomFor(cacheDir: string, size: number, settings?: Pick<Settings, "mediaCacheMaxBytes">): Promise<boolean> {
  const maxBytes = settings?.mediaCacheMaxBytes ?? 5 * 1024 * 1024 * 1024;
  if (size > Math.floor(maxBytes / 4) || prefetchReserved.size >= MAX_CONCURRENT_PREFETCH) return false;
  let reservedTotal = 0;
  for (const v of prefetchReserved.values()) reservedTotal += v;
  const budget = maxBytes - reservedTotal - size;
  if (budget < 0) return false;

  const files: [string, number, number][] = [];
  let used = 0;
  try {
    const entries = await readdir(cacheDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".test_")) continue;
      if (entry.name.endsWith(".part") && prefetchReserved.has(entry.name.split(".", 1)[0]!)) continue;
      const full = join(cacheDir, entry.name);
      try {
        const st = await stat(full);
        files.push([full, st.size, st.mtimeMs]);
        used += st.size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    return false;
  }
  if (used <= budget) return true;
  files.sort((a, b) => a[2] - b[2]);
  for (const [p, fsize] of files) {
    try {
      await unlink(p);
    } catch {
      continue;
    }
    used -= fsize;
    for (const [k, v] of [...knownCacheMap.entries()]) {
      if (v[1] === p) knownCacheMap.delete(k);
    }
    if (used <= budget) break;
  }
  return used <= budget;
}

export async function serverFile(cleanPath: string): Promise<string | null> {
  if (!cleanPath.startsWith("/")) return null;
  let real: string;
  try {
    real = await realpath(cleanPath);
  } catch {
    return null;
  }
  for (const root of SERVER_FILE_ROOTS) {
    let base: string;
    try {
      base = (await realpath(root)).replace(/[/\\]+$/, "") + sep;
    } catch {
      base = root.replace(/[/\\]+$/, "") + sep;
    }
    if (real.startsWith(base)) {
      try {
        const st = await stat(real);
        if (st.isFile()) return real;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

export async function backgroundPrefetchMedia(params: {
  devToken: string;
  deviceId: string;
  targetMachineName: string | null;
  cleanPath: string;
  totalSize: number;
  cachedPath: string;
  cacheKey: string;
  userScope: string;
}): Promise<void> {
  const partPath = `${params.cachedPath}.part`;
  try {
    await new Promise((r) => setTimeout(r, 3500));
    if (await fileMatchesSize(params.cachedPath, params.totalSize)) {
      rememberKnownCache(params.userScope, params.devToken, params.cleanPath, params.totalSize, params.cachedPath);
      return;
    }
    const chunkSize = 2 * 1024 * 1024;
    let curr = 0;
    try {
      const st = await stat(partPath);
      curr = st.size;
      if (curr > params.totalSize) {
        curr = 0;
        await unlink(partPath).catch(() => {});
      }
    } catch {
      curr = 0;
    }
    let firstWrite = curr === 0;
    while (curr < params.totalSize) {
      const readLen = Math.min(chunkSize, params.totalSize - curr);
      let chunk = await wsManager.requestFileChunk(params.devToken, params.cleanPath, curr, readLen);
      if ((!chunk || !chunk.length) && params.deviceId !== params.devToken) {
        chunk = await wsManager.requestFileChunk(params.deviceId, params.cleanPath, curr, readLen);
      }
      if ((!chunk || !chunk.length) && params.targetMachineName) {
        chunk = await wsManager.requestFileChunk(params.targetMachineName, params.cleanPath, curr, readLen);
      }
      if (!chunk || !chunk.length) return;
      await appendPartChunk(partPath, chunk, firstWrite);
      firstWrite = false;
      curr += chunk.length;
      await new Promise((r) => setTimeout(r, 5));
    }
    if (await fileMatchesSize(partPath, params.totalSize)) {
      await rename(partPath, params.cachedPath);
      rememberKnownCache(params.userScope, params.devToken, params.cleanPath, params.totalSize, params.cachedPath);
    }
  } catch {
    /* ignore background prefetch failure */
  } finally {
    activePrefetchTasks.delete(params.cacheKey);
    prefetchReserved.delete(params.cacheKey);
  }
}
