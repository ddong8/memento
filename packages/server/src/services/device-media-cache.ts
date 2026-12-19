// Process-scoped device media disk cache, stat cache, initial-chunk cache & background prefetch helpers
// extracted from routes/devices.ts to keep route handlers concise and avoid repeated FS probes.
import { createHash } from "node:crypto";
import { mkdir, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import type { S3Client } from "@aws-sdk/client-s3";

import type { Settings } from "../config";
import { ResilientKv } from "../lib/resilient-kv";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { cluster, PREFIX } from "./cluster";
import { appendPartChunk, fileMatchesSize } from "./device-files";
import { headRawObject, isS3Configured, openRawRangeStream, uploadFileToS3 } from "./storage";
import { wsManager } from "./ws-manager";
import { logServerDiagIfUnexpected } from "../diag-log";

const FILE_STAT_CACHE_TTL = 600;
const MAX_KNOWN_CACHE_ENTRIES = 2000;
const MAX_INITIAL_CHUNKS = 50;
const INITIAL_CHUNK_TTL = 300;
const MAX_CONCURRENT_PREFETCH = 2;
const NEGATIVE_STAT_TTL = 60;
const MAX_NEGATIVE_STAT_ENTRIES = 2000;
const SHARED_HEAD_HIT_TTL_S = 300;
const MAX_SHARED_HEAD_ENTRIES = 2000;

export const DEVICE_MEDIA_SHARED_CACHE_PREFIX = "cache/device-media/";
export const DEFAULT_SHARED_CACHE_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB

export const activePrefetchTasks = new Set<string>();
export const prefetchReserved = new Map<string, number>();
const knownCacheMap = new Map<string, [number, string]>();
const initialChunkCache = new Map<string, [Buffer, number]>();
const negativeStatCache = new Map<string, number>();
const sharedHeadHitCache = new Map<string, [number, number]>();
const inFlightSharedUploads = new Set<string>();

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

export function clearSharedMediaHeadCacheForTests(): void {
  sharedHeadHitCache.clear();
  inFlightSharedUploads.clear();
}

export function sharedMediaCacheKey(cacheKey: string): string {
  const cleanHash = String(cacheKey || "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!cleanHash) throw new Error("Invalid device media cache key");
  return `${DEVICE_MEDIA_SHARED_CACHE_PREFIX}${cleanHash}`;
}

export function canUseSharedMediaCache(
  settings: Pick<Settings, "storageDir" | "s3Endpoint" | "s3Bucket"> | null | undefined,
  totalSize?: number,
  maxBytes = DEFAULT_SHARED_CACHE_MAX_BYTES,
  opts?: { client?: S3Client | null },
): boolean {
  if (!opts?.client && !isS3Configured(settings)) return false;
  if (totalSize !== undefined && (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > maxBytes)) {
    return false;
  }
  return true;
}

function sharedHeadMapKey(settings: Pick<Settings, "s3Endpoint" | "s3Bucket">, objectKey: string): string {
  return `${settings.s3Endpoint || ""}|${settings.s3Bucket || ""}|${objectKey}`;
}

function rememberSharedHeadHit(mapKey: string, size: number): void {
  sharedHeadHitCache.delete(mapKey);
  sharedHeadHitCache.set(mapKey, [size, Date.now() / 1000]);
  while (sharedHeadHitCache.size > MAX_SHARED_HEAD_ENTRIES) {
    const oldest = sharedHeadHitCache.keys().next().value;
    if (oldest === undefined) break;
    sharedHeadHitCache.delete(oldest);
  }
}

/**
 * Checks whether the shared MinIO/S3 second-tier cache (`cache/device-media/<hash>`) holds
 * a verified copy matching `expectedSize`.
 */
export async function hasSharedMediaCache(
  settings: Settings,
  cacheKey: string,
  expectedSize: number,
  opts?: { maxBytes?: number; client?: S3Client | null; bypassHeadCache?: boolean },
): Promise<boolean> {
  if (!canUseSharedMediaCache(settings, expectedSize, opts?.maxBytes ?? DEFAULT_SHARED_CACHE_MAX_BYTES, opts)) {
    return false;
  }
  let objectKey: string;
  try {
    objectKey = sharedMediaCacheKey(cacheKey);
  } catch {
    return false;
  }
  const mapKey = sharedHeadMapKey(settings, objectKey);
  if (!opts?.bypassHeadCache) {
    const hit = sharedHeadHitCache.get(mapKey);
    if (hit) {
      if (Date.now() / 1000 - hit[1] < SHARED_HEAD_HIT_TTL_S && hit[0] === expectedSize) {
        return true;
      }
      sharedHeadHitCache.delete(mapKey);
    }
  }
  const meta = await headRawObject(settings, objectKey, { client: opts?.client });
  if (meta && meta.size === expectedSize) {
    rememberSharedHeadHit(mapKey, expectedSize);
    return true;
  }
  return false;
}

/**
 * Opens a direct Range passthrough stream from the shared MinIO/S3 L2 cache (`cache/device-media/<hash>`).
 * Returns `null` on miss/error so callers seamlessly fall back to the remote device origin.
 */
export async function openSharedMediaCacheStream(
  settings: Settings,
  cacheKey: string,
  start: number,
  end: number,
  opts?: { client?: S3Client | null },
): Promise<ReadableStream<Uint8Array> | null> {
  if (!canUseSharedMediaCache(settings, undefined, DEFAULT_SHARED_CACHE_MAX_BYTES, opts)) return null;
  let objectKey: string;
  try {
    objectKey = sharedMediaCacheKey(cacheKey);
  } catch {
    return null;
  }
  const stream = await openRawRangeStream(settings, objectKey, start, end, { client: opts?.client });
  if (!stream) {
    sharedHeadHitCache.delete(sharedHeadMapKey(settings, objectKey));
    return null;
  }
  return stream;
}

/**
 * Best-effort async upload of a locally cached device media file into MinIO/S3 (`cache/device-media/<hash>`)
 * for cross-replica reuse. Enforces the size cap (default 100 MiB) and logs throttled warnings on failure.
 */
export async function uploadSharedMediaCache(
  settings: Settings,
  cacheKey: string,
  localFilePath: string,
  totalSize: number,
  contentType = "application/octet-stream",
  opts?: { maxBytes?: number; client?: S3Client | null },
): Promise<boolean> {
  const maxBytes = opts?.maxBytes ?? DEFAULT_SHARED_CACHE_MAX_BYTES;
  if (!canUseSharedMediaCache(settings, totalSize, maxBytes, opts)) return false;
  let objectKey: string;
  try {
    objectKey = sharedMediaCacheKey(cacheKey);
  } catch {
    return false;
  }
  const mapKey = sharedHeadMapKey(settings, objectKey);
  if (inFlightSharedUploads.has(mapKey)) return false;
  inFlightSharedUploads.add(mapKey);
  try {
    const ok = await uploadFileToS3(settings, objectKey, localFilePath, contentType, { client: opts?.client });
    if (ok) {
      rememberSharedHeadHit(mapKey, totalSize);
      return true;
    }
    return false;
  } catch (err) {
    logWarnThrottled("device-media-cache:s3-upload", "shared media cache upload failed", {
      key: objectKey,
      err: formatErr(err),
    });
    return false;
  } finally {
    inFlightSharedUploads.delete(mapKey);
  }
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
      } catch (diagErr) {
        logServerDiagIfUnexpected("device-media-cache.makeRoomFor.L345", diagErr);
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

export interface ServerFileAccessOptions {
  /** Authenticated caller user ID. Required unless `allowSeesAll` is true. */
  userId?: string | null;
  /** True ONLY for privileged admin/owner with `seesAll(user, settings)` and NOT share links. */
  allowSeesAll?: boolean;
  /** Optional DB ownership verifier for `<root>/<convId>/...` directories. */
  verifyConversationOwner?: (convId: string, userId: string) => Promise<boolean>;
}

export type ServerFileAccessResult =
  | { status: "ok"; path: string }
  | { status: "forbidden" }
  | { status: "not_found" };

function matchLexicalRootSegments(cleanPath: string): string[] | null {
  const normalized = cleanPath.replace(/\\/g, "/");
  for (const root of SERVER_FILE_ROOTS) {
    const base = root.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    if (normalized.startsWith(base)) {
      return normalized.slice(base.length).split("/").filter(Boolean);
    }
  }
  return null;
}

/**
 * Resolves a local file under `SERVER_FILE_ROOTS` (`/data2/memento/images`, `/tmp/memento_images`,
 * `/data2/memento/attachments`, `/tmp/memento_attachments`) WITH mandatory caller ownership verification:
 * - Resolves symlinks via `realpath` before checking roots and ownership segments.
 * - Default-deny if caller identity is missing.
 * - Allows `<root>/u/<userId>/...`, `<root>/<userId>/...`, `<root>/<ownedConvId>/...` (DB-verified),
 *   or privileged `allowSeesAll` callers.
 * - Returns `{ status: "forbidden" }` when an existing local file belongs to another user (or targets another user's `u/<otherId>/` prefix).
 */
export async function resolveServerFileAccess(
  cleanPath: string,
  opts?: ServerFileAccessOptions,
): Promise<ServerFileAccessResult> {
  if (!cleanPath.startsWith("/")) return { status: "not_found" };

  let real: string;
  try {
    real = await realpath(cleanPath);
  } catch {
    // Even if the file does not exist on local disk, block explicit cross-user `u/<otherUserId>/` probes.
    if (!opts?.allowSeesAll) {
      const lexical = matchLexicalRootSegments(cleanPath);
      if (lexical && lexical.length >= 2 && lexical[0] === "u" && (!opts?.userId || lexical[1] !== opts.userId)) {
        return { status: "forbidden" };
      }
    }
    return { status: "not_found" };
  }

  for (const root of SERVER_FILE_ROOTS) {
    let base: string;
    try {
      base = (await realpath(root)).replace(/[/\\]+$/, "") + sep;
    } catch {
      base = root.replace(/[/\\]+$/, "") + sep;
    }
    if (!real.startsWith(base)) continue;

    try {
      const st = await stat(real);
      if (!st.isFile()) return { status: "not_found" };
    } catch {
      return { status: "not_found" };
    }

    if (opts?.allowSeesAll) {
      return { status: "ok", path: real };
    }

    const userId = opts?.userId ? String(opts.userId) : "";
    if (!userId) {
      return { status: "forbidden" };
    }

    const rel = real.slice(base.length);
    const segments = rel.split(sep).filter(Boolean);

    // 1) Explicit user-scoped subdirectory: <root>/u/<userId>/...
    if (segments.length >= 3 && segments[0] === "u") {
      return segments[1] === userId ? { status: "ok", path: real } : { status: "forbidden" };
    }

    // 2) Direct user-scoped subdirectory: <root>/<userId>/...
    if (segments.length >= 2 && segments[0] === userId) {
      return { status: "ok", path: real };
    }

    // 3) Conversation-scoped subdirectory: <root>/<convId>/... verified against ask_conversations(id, user_id)
    if (segments.length >= 2 && opts?.verifyConversationOwner) {
      const owned = await opts.verifyConversationOwner(segments[0]!, userId).catch(() => false);
      if (owned) return { status: "ok", path: real };
    }

    return { status: "forbidden" };
  }

  return { status: "not_found" };
}

export async function serverFile(cleanPath: string, opts?: ServerFileAccessOptions): Promise<string | null> {
  const res = await resolveServerFileAccess(cleanPath, opts);
  return res.status === "ok" ? res.path : null;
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
  settings?: Settings;
  contentType?: string;
  sharedCacheMaxBytes?: number;
  s3Client?: S3Client | null;
  delayMs?: number;
}): Promise<void> {
  const partPath = `${params.cachedPath}.part`;
  const mirrorToSharedCache = async () => {
    if (!params.settings) return;
    const maxBytes = params.sharedCacheMaxBytes ?? DEFAULT_SHARED_CACHE_MAX_BYTES;
    if (!canUseSharedMediaCache(params.settings, params.totalSize, maxBytes, { client: params.s3Client })) return;
    try {
      const alreadyThere = await hasSharedMediaCache(params.settings, params.cacheKey, params.totalSize, {
        maxBytes,
        client: params.s3Client,
      });
      if (!alreadyThere) {
        await uploadSharedMediaCache(
          params.settings,
          params.cacheKey,
          params.cachedPath,
          params.totalSize,
          params.contentType || "application/octet-stream",
          { maxBytes, client: params.s3Client },
        );
      }
    } catch (err) {
      logWarnThrottled("device-media-cache:prefetch-mirror", "background prefetch shared cache upload failed", {
        cacheKey: params.cacheKey,
        err: formatErr(err),
      });
    }
  };
  try {
    const delayMs = params.delayMs ?? 3500;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (await fileMatchesSize(params.cachedPath, params.totalSize)) {
      rememberKnownCache(params.userScope, params.devToken, params.cleanPath, params.totalSize, params.cachedPath);
      await mirrorToSharedCache();
      return;
    }
    const chunkSize = 2 * 1024 * 1024;
    let curr = 0;
    try {
      const st = await stat(partPath);
      curr = st.size;
      if (curr > params.totalSize) {
        curr = 0;
        await unlink(partPath).catch((diagErr) => { logServerDiagIfUnexpected("device-media-cache.backgroundPrefetchMedia.L535", diagErr); });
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
      await mirrorToSharedCache();
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("device-media-cache.backgroundPrefetchMedia.L561", diagErr);
  } finally {
    activePrefetchTasks.delete(params.cacheKey);
    prefetchReserved.delete(params.cacheKey);
  }
}
