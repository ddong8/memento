"use client";

/**
 * Persistent client-side video cache backed by the browser Cache API + an in-memory Blob URL pool.
 *
 * Why browser HTTP cache alone is not enough for `<video>`:
 * - HTML5 `<video>` streams via `206 Partial Content` Range requests, which Chromium/Safari/Electron
 *   frequently refuse to serve from HTTP disk cache across reloads, tab switches, or `<video>` unmounts.
 * - Authenticated or signed URLs carry rotating `token` / `sig` / `exp` query params that fragment HTTP cache keys.
 *
 * Strategy:
 * 1. First play streams immediately via HTTP 206 Range (zero startup delay).
 * 2. Once the whole video has buffered or playback ends, `cacheVideoInBackground` stores the full response
 *    (never at play start: a second full download competes with playback and stutters on slow links)
 *    in `caches.open(CACHE_NAME)` under a normalized stable key (with ephemeral auth params stripped).
 * 3. Every subsequent play (tab switch, fullscreen portal remount, episode switch, page refresh, or
 *    re-opening in chat/inspector) hits the in-memory Blob URL pool or persistent Cache API immediately
 *    with zero network download.
 */

import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { getApiBase, isOwnUrl } from "@/lib/server-endpoint";

const CACHE_NAME = "memento-video-cache-v1";
const LRU_STORAGE_KEY = "memento_video_cache_lru_v1";
const MAX_CACHED_VIDEOS = 12;
const MAX_SINGLE_VIDEO_BYTES = 150 * 1024 * 1024; // 150 MB per video
const MAX_TOTAL_CACHE_BYTES = 400 * 1024 * 1024; // 400 MB total
const MAX_MEMORY_BLOB_ENTRIES = 3;
const MAX_MEMORY_BLOB_BYTES = 250 * 1024 * 1024; // 250 MB in-memory Blob URL pool cap

const EPHEMERAL_PARAMS = new Set(["token", "ticket", "sig", "exp", "_retry", "_t"]);

interface CacheLruEntry {
  key: string;
  size: number;
  at: number;
}

interface BlobPoolEntry {
  url: string;
  size: number;
}

const blobUrlMap = new Map<string, BlobPoolEntry>();
const inflightMap = new Map<string, Promise<string | null>>();
let cacheEpoch = 0;

function revokeBlobEntry(entry: BlobPoolEntry | undefined): void {
  if (!entry) return;
  try {
    URL.revokeObjectURL(entry.url);
  } catch (err) {
    logWebDiagIfUnexpected("video-cache:revoke-blob", err);
  }
}

function touchBlobPool(key: string): BlobPoolEntry | null {
  const entry = blobUrlMap.get(key);
  if (!entry) return null;
  blobUrlMap.delete(key);
  blobUrlMap.set(key, entry);
  return entry;
}

function rememberBlobUrl(key: string, url: string, size: number): void {
  const prev = blobUrlMap.get(key);
  if (prev) {
    blobUrlMap.delete(key);
    if (prev.url !== url) revokeBlobEntry(prev);
  }
  blobUrlMap.set(key, { url, size: Math.max(0, size) });

  let totalBytes = 0;
  for (const item of blobUrlMap.values()) totalBytes += item.size;

  while (blobUrlMap.size > 1 && (blobUrlMap.size > MAX_MEMORY_BLOB_ENTRIES || totalBytes > MAX_MEMORY_BLOB_BYTES)) {
    const oldestKey = blobUrlMap.keys().next().value as string | undefined;
    if (!oldestKey || oldestKey === key) break;
    const victim = blobUrlMap.get(oldestKey);
    blobUrlMap.delete(oldestKey);
    if (victim) {
      totalBytes -= victim.size;
      revokeBlobEntry(victim);
    }
  }
}

function hasCacheApi(): boolean {
  return typeof window !== "undefined" && typeof caches !== "undefined" && typeof caches.open === "function";
}

/**
 * Derive a deterministic cache key for a remote video URL by stripping ephemeral auth/retry query params
 * (`token`, `sig`, `exp`, `_retry`, `_t`) and hash fragments while preserving stable identity/version params
 * (`v`, `path`, `task_id`, etc.). Returns null for local/non-cacheable schemes.
 */
export function videoCacheKey(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("file:") ||
    trimmed.startsWith("memento-media://")
  ) {
    return null;
  }

  try {
    let base: string;
    if (trimmed.startsWith("/api/")) {
      const apiBase = getApiBase();
      base = apiBase && /^https?:\/\//i.test(apiBase) ? apiBase : "https://memento.local";
    } else {
      base =
        typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
          ? window.location.origin
          : "https://memento.local";
    }
    const parsed = new URL(trimmed, base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

    const keptParams = new URLSearchParams();
    const sorted = Array.from(parsed.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of sorted) {
      if (EPHEMERAL_PARAMS.has(k.toLowerCase())) continue;
      keptParams.append(k, v);
    }

    const qs = keptParams.toString();
    // Preserve full parsed.origin so identical paths across different servers/domains never collide.
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ""}`;
  } catch {
    return null;
  }
}

function readLru(): CacheLruEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(LRU_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CacheLruEntry =>
        item && typeof item.key === "string" && typeof item.size === "number" && typeof item.at === "number"
    );
  } catch {
    return [];
  }
}

function writeLru(entries: CacheLruEntry[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(LRU_STORAGE_KEY, JSON.stringify(entries));
  } catch (err) {
    logWebDiagIfUnexpected("video-cache:write-lru", err);
  }
}

function touchLru(key: string, size?: number): CacheLruEntry[] {
  const now = Date.now();
  const list = readLru();
  const idx = list.findIndex((e) => e.key === key);
  if (idx >= 0) {
    const existing = list[idx];
    list[idx] = { key, size: size ?? existing.size, at: now };
  } else {
    list.push({ key, size: size ?? 0, at: now });
  }
  list.sort((a, b) => a.at - b.at);
  writeLru(list);
  return list;
}

async function pruneCache(cache: Cache, list: CacheLruEntry[]): Promise<void> {
  const sorted = [...list].sort((a, b) => a.at - b.at);
  let totalBytes = sorted.reduce((acc, item) => acc + Math.max(0, item.size), 0);
  let changed = false;

  while (sorted.length > 1 && (sorted.length > MAX_CACHED_VIDEOS || totalBytes > MAX_TOTAL_CACHE_BYTES)) {
    const victim = sorted.shift();
    if (!victim) break;
    totalBytes -= Math.max(0, victim.size);
    changed = true;
    const blobEntry = blobUrlMap.get(victim.key);
    if (blobEntry) {
      revokeBlobEntry(blobEntry);
      blobUrlMap.delete(victim.key);
    }
    try {
      await cache.delete(victim.key);
    } catch (err) {
      logWebDiagIfUnexpected("video-cache:prune-delete", err);
    }
  }

  if (changed) {
    writeLru(sorted);
  }
}

/** Synchronous hit check against the in-memory Blob URL pool (zero-flicker across tab switches & remounts). */
export function peekCachedVideoUrl(rawUrl: string | null | undefined): string | null {
  const key = videoCacheKey(rawUrl);
  if (!key) return null;
  return touchBlobPool(key)?.url ?? null;
}

/** Look up a cached video in memory or persistent Cache API and return a playable `blob:` URL. */
export async function getCachedVideoUrl(rawUrl: string | null | undefined): Promise<string | null> {
  const key = videoCacheKey(rawUrl);
  if (!key) return null;

  const mem = touchBlobPool(key);
  if (mem) {
    touchLru(key);
    return mem.url;
  }

  if (!hasCacheApi()) return null;

  try {
    const cache = await caches.open(CACHE_NAME);
    const match = await cache.match(key);
    if (!match) return null;
    const blob = await match.blob();
    if (!blob || blob.size === 0) {
      await cache.delete(key);
      return null;
    }
    const url = URL.createObjectURL(blob);
    rememberBlobUrl(key, url, blob.size);
    const updatedLru = touchLru(key, blob.size);
    await pruneCache(cache, updatedLru);
    return url;
  } catch {
    return null;
  }
}

/**
 * Quietly download and cache the full video in the background after playback starts.
 * Deduplicates concurrent requests for the same normalized key and skips files exceeding size limits.
 */
export function cacheVideoInBackground(rawUrl: string | null | undefined): Promise<string | null> {
  const key = videoCacheKey(rawUrl);
  if (!key || !rawUrl) return Promise.resolve(null);

  const mem = touchBlobPool(key);
  if (mem) return Promise.resolve(mem.url);

  const existing = inflightMap.get(key);
  if (existing) return existing;

  if (!hasCacheApi()) return Promise.resolve(null);
  // 用户开了省流量就不另外整片下载
  const conn = typeof navigator !== "undefined" ? (navigator as Navigator & { connection?: { saveData?: boolean } }).connection : undefined;
  if (conn?.saveData) return Promise.resolve(null);

  const epoch = cacheEpoch;
  let task: Promise<string | null> | null = null;
  task = (async (): Promise<string | null> => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const already = await cache.match(key);
      if (epoch !== cacheEpoch) return null;
      if (already) {
        const blob = await already.blob();
        if (epoch !== cacheEpoch) return null;
        if (blob.size > 0) {
          const url = URL.createObjectURL(blob);
          rememberBlobUrl(key, url, blob.size);
          const updatedLru = touchLru(key, blob.size);
          await pruneCache(cache, updatedLru);
          return url;
        }
      }

      const fetchUrl = rawUrl.split("#")[0];
      const own = isOwnUrl(fetchUrl);
      const headers: Record<string, string> = {};
      if (own) {
        try {
          const tok = localStorage.getItem("dr_token");
          if (tok) {
            headers.Authorization = `Bearer ${tok}`;
          }
        } catch (err) {
          logWebDiagIfUnexpected("video-cache:read-token", err);
        }
      }

      const res = await fetch(fetchUrl, {
        method: "GET",
        credentials: own ? "same-origin" : "omit",
        headers,
      });

      if (epoch !== cacheEpoch) return null;

      // Only cache complete 200 OK video responses (never 206 partial or error pages)
      if (!res.ok || res.status !== 200) return null;

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/html") || contentType.includes("application/json")) {
        return null;
      }

      const declaredLen = Number(res.headers.get("content-length") || "0");
      if (declaredLen > MAX_SINGLE_VIDEO_BYTES) return null;

      const blob = await res.blob();
      if (epoch !== cacheEpoch) return null;
      if (!blob || blob.size === 0 || blob.size > MAX_SINGLE_VIDEO_BYTES) return null;

      const storedResponse = new Response(blob, {
        status: 200,
        headers: {
          "Content-Type": blob.type || contentType || "video/mp4",
          "Content-Length": String(blob.size),
        },
      });
      await cache.put(key, storedResponse);
      if (epoch !== cacheEpoch) {
        await cache.delete(key).catch((err) => {
          logWebDiagIfUnexpected("video-cache:epoch-delete", err);
        });
        return null;
      }

      const url = URL.createObjectURL(blob);
      rememberBlobUrl(key, url, blob.size);
      const updatedLru = touchLru(key, blob.size);
      await pruneCache(cache, updatedLru);
      return url;
    } catch {
      return null;
    } finally {
      if (task && inflightMap.get(key) === task) {
        inflightMap.delete(key);
      }
    }
  })();

  inflightMap.set(key, task);
  return task;
}

/** Evict a single video entry from both memory pool and persistent Cache API (e.g. on playback error). */
export async function evictCachedVideo(rawUrl: string | null | undefined): Promise<void> {
  const key = videoCacheKey(rawUrl);
  if (!key) return;

  const blobEntry = blobUrlMap.get(key);
  if (blobEntry) {
    revokeBlobEntry(blobEntry);
    blobUrlMap.delete(key);
  }

  writeLru(readLru().filter((e) => e.key !== key));

  if (!hasCacheApi()) return;
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.delete(key);
  } catch (err) {
    logWebDiagIfUnexpected("video-cache:evict", err);
  }
}

/**
 * Clear all cached videos (memory Blob URL pool + persistent Cache Storage + LRU metadata).
 * Called on logout, account switch, or server switch to prevent cross-account media leakage.
 */
export async function clearVideoCache(): Promise<void> {
  cacheEpoch += 1;
  for (const entry of blobUrlMap.values()) {
    revokeBlobEntry(entry);
  }
  blobUrlMap.clear();
  inflightMap.clear();
  if (typeof window !== "undefined") {
    try {
      localStorage.removeItem(LRU_STORAGE_KEY);
    } catch (err) {
      logWebDiagIfUnexpected("video-cache:clear-lru", err);
    }
  }
  if (!hasCacheApi()) return;
  try {
    if (typeof caches.delete === "function") {
      await caches.delete(CACHE_NAME);
    } else {
      const cache = await caches.open(CACHE_NAME);
      if (typeof cache.keys === "function") {
        const keys = await cache.keys();
        await Promise.all(keys.map((k) => cache.delete(k)));
      }
    }
  } catch (err) {
    logWebDiagIfUnexpected("video-cache:clear-storage", err);
  }
}

/** Reset in-memory pools (for unit tests). */
export function _resetVideoCacheForTests(): void {
  cacheEpoch += 1;
  for (const entry of blobUrlMap.values()) {
    revokeBlobEntry(entry);
  }
  blobUrlMap.clear();
  inflightMap.clear();
}
