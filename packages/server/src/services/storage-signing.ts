// Media key normalization & HMAC URL signing/verification for images, videos, files & shared device files.
// Wire-compatible with server/server/services/storage_service.py signatures and URL formats.
import { createHmac } from "node:crypto";

import { safeEqual } from "../utils/common";

export const MEDIA_IMAGE_PREFIX = "/api/media/image/";
export const MEDIA_VIDEO_PREFIX = "/api/media/video/";
export const MEDIA_FILE_PREFIX = "/api/media/file/";
// Dual-window epoch = 12h => signed media URLs are valid for 12h..24h (tightened from 7d..14d).
export const MEDIA_URL_PERIOD = 12 * 3600;

export const VIDEO_LINK_RE = /\/api\/media\/video\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;
export const IMAGE_LINK_RE = /\/api\/media\/image\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;
export const FILE_LINK_RE = /\/api\/media\/file\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;

export function mediaUrlEpoch(now?: number): number {
  return Math.floor((now ?? Date.now() / 1000) / MEDIA_URL_PERIOD);
}

function normalizeScopedKey(pathKey: string, prefix: string, label: string): string {
  const clean = pathKey.replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\x00") || p.includes("\\"))) {
    throw new Error(`Invalid ${label}`);
  }
  const normalized = parts.join("/");
  return normalized.startsWith(prefix) ? normalized : `${prefix}${normalized}`;
}

export function mediaKey(pathKey: string): string {
  return normalizeScopedKey(pathKey, "images/", "media key");
}

export function videoMediaKey(pathKey: string): string {
  return normalizeScopedKey(pathKey, "videos/", "video media key");
}

export function fileMediaKey(pathKey: string): string {
  return normalizeScopedKey(pathKey, "files/", "file media key");
}

function mediaSig(secretKey: string, key: string, exp: number): string {
  return createHmac("sha256", secretKey).update(`media:${key}:${exp}`).digest("hex").slice(0, 32);
}

function shareFileSig(secretKey: string, shareToken: string, deviceId: string, cleanPath: string, exp: number): string {
  return createHmac("sha256", secretKey)
    .update(`share-file:${shareToken}:${deviceId}:${cleanPath}:${exp}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function signShareFileParams(
  secretKey: string,
  shareToken: string,
  deviceId: string,
  cleanPath: string,
  opts: { ttlSeconds?: number; now?: number } = {},
): [number, string] {
  const exp = Math.floor((opts.now ?? Date.now() / 1000) + Math.max(60, opts.ttlSeconds ?? 2 * MEDIA_URL_PERIOD));
  return [exp, shareFileSig(secretKey, shareToken, deviceId, cleanPath, exp)];
}

export function shareFileSignatureOk(
  secretKey: string,
  shareToken: string | null | undefined,
  deviceId: string,
  cleanPath: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!shareToken || !exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  return safeEqual(shareFileSig(secretKey, shareToken, deviceId, cleanPath, exp), sig);
}

export function signMediaUrl<T>(url: T, secretKey: string, now?: number): T {
  if (typeof url !== "string" || !url.startsWith(MEDIA_IMAGE_PREFIX)) return url;
  const path = url.split("?", 1)[0]!;
  const exp = (mediaUrlEpoch(now) + 2) * MEDIA_URL_PERIOD;
  const key = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
  return `${path}?exp=${exp}&sig=${mediaSig(secretKey, key, exp)}` as T;
}

export function mediaSignatureOk(
  secretKey: string,
  key: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  let normalized: string;
  try {
    normalized = mediaKey(key);
  } catch {
    return false;
  }
  return safeEqual(mediaSig(secretKey, normalized, exp), sig);
}

export function signVideoUrl<T>(url: T, secretKey: string, now?: number): T {
  if (typeof url !== "string" || !url.startsWith(MEDIA_VIDEO_PREFIX)) return url;
  const path = url.split("?", 1)[0]!;
  const exp = (mediaUrlEpoch(now) + 2) * MEDIA_URL_PERIOD;
  const key = videoMediaKey(path.slice(MEDIA_VIDEO_PREFIX.length));
  return `${path}?exp=${exp}&sig=${mediaSig(secretKey, key, exp)}` as T;
}

export function videoSignatureOk(
  secretKey: string,
  key: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  let normalized: string;
  try {
    normalized = videoMediaKey(key);
  } catch {
    return false;
  }
  return safeEqual(mediaSig(secretKey, normalized, exp), sig);
}

export function signFileUrl<T>(url: T, secretKey: string, now?: number): T {
  if (typeof url !== "string" || !url.startsWith(MEDIA_FILE_PREFIX)) return url;
  const path = url.split("?", 1)[0]!;
  const exp = (mediaUrlEpoch(now) + 2) * MEDIA_URL_PERIOD;
  const key = fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
  return `${path}?exp=${exp}&sig=${mediaSig(secretKey, key, exp)}` as T;
}

export function fileSignatureOk(
  secretKey: string,
  key: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  let normalized: string;
  try {
    normalized = fileMediaKey(key);
  } catch {
    return false;
  }
  return safeEqual(mediaSig(secretKey, normalized, exp), sig);
}

export function signVideoLinksInText<T>(text: T, secretKey: string, now?: number): T {
  if (typeof text !== "string" || !text.includes(MEDIA_VIDEO_PREFIX)) return text;
  return text.replace(VIDEO_LINK_RE, (raw) => {
    try {
      return signVideoUrl(raw, secretKey, now);
    } catch {
      return raw;
    }
  }) as T;
}
