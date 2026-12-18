// Object storage for media (images & videos): S3/MinIO or local folder (single-installer mode).
// Wire-compatible with server/server/services/storage_service.py signatures and URL formats.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import { Readable } from "node:stream";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type LifecycleRule,
} from "@aws-sdk/client-s3";
import { and, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type Redis from "ioredis";

import type { Settings } from "../config";
import type { Db } from "../db/client";
import { askConversations, storageObjectRefs } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { safeEqual } from "../utils/common";

export const MEDIA_IMAGE_PREFIX = "/api/media/image/";
export const MEDIA_VIDEO_PREFIX = "/api/media/video/";
export const MEDIA_FILE_PREFIX = "/api/media/file/";
// Dual-window epoch = 12h => signed media URLs are valid for 12h..24h (tightened from 7d..14d).
export const MEDIA_URL_PERIOD = 12 * 3600;

export function mediaUrlEpoch(now?: number): number {
  return Math.floor((now ?? Date.now() / 1000) / MEDIA_URL_PERIOD);
}

export function mediaKey(pathKey: string): string {
  const clean = pathKey.replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\x00") || p.includes("\\"))) {
    throw new Error("Invalid media key");
  }
  const normalized = parts.join("/");
  return normalized.startsWith("images/") ? normalized : `images/${normalized}`;
}

export function videoMediaKey(pathKey: string): string {
  const clean = pathKey.replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\x00") || p.includes("\\"))) {
    throw new Error("Invalid video media key");
  }
  const normalized = parts.join("/");
  return normalized.startsWith("videos/") ? normalized : `videos/${normalized}`;
}

export function fileMediaKey(pathKey: string): string {
  const clean = pathKey.replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\x00") || p.includes("\\"))) {
    throw new Error("Invalid file media key");
  }
  const normalized = parts.join("/");
  return normalized.startsWith("files/") ? normalized : `files/${normalized}`;
}

function mediaSig(secretKey: string, key: string, exp: number): string {
  return createHmac("sha256", secretKey).update(`media:${key}:${exp}`).digest("hex").slice(0, 32);
}

function shareFileSig(secretKey: string, shareToken: string, deviceId: string, cleanPath: string, exp: number): string {
  return createHmac("sha256", secretKey).update(`share-file:${shareToken}:${deviceId}:${cleanPath}:${exp}`, "utf8").digest("hex").slice(0, 32);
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

const VIDEO_LINK_RE = /\/api\/media\/video\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;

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

// ---------------------------------------------------------------------------
// S3 & local-folder storage backend
// ---------------------------------------------------------------------------

const s3Clients = new Map<string, S3Client>();
const ensuredBuckets = new Set<string>();

export function isS3Configured(
  settings: Pick<Settings, "storageDir" | "s3Endpoint" | "s3Bucket"> | null | undefined,
): boolean {
  return Boolean(settings && !settings.storageDir && settings.s3Endpoint && settings.s3Bucket);
}

function getS3Client(settings: Settings): S3Client | null {
  if (settings.storageDir) return null;
  if (!settings.s3Endpoint) return null;
  const cacheKey = `${settings.s3Endpoint}|${settings.s3AccessKey}|${settings.s3SecretKey}`;
  const cached = s3Clients.get(cacheKey);
  if (cached) return cached;
  try {
    const client = new S3Client({
      endpoint: settings.s3Endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: settings.s3AccessKey,
        secretAccessKey: settings.s3SecretKey,
      },
      maxAttempts: 2,
    });
    s3Clients.set(cacheKey, client);
    return client;
  } catch {
    return null;
  }
}

async function ensureBucket(settings: Settings, client: S3Client): Promise<boolean> {
  const k = `${settings.s3Endpoint}|${settings.s3Bucket}`;
  if (ensuredBuckets.has(k)) return true;
  try {
    await client.send(new HeadBucketCommand({ Bucket: settings.s3Bucket }));
    ensuredBuckets.add(k);
    return true;
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket: settings.s3Bucket }));
      ensuredBuckets.add(k);
      return true;
    } catch {
      return false;
    }
  }
}

function safeResolveUnder(root: string, key: string): string | null {
  const resolvedRoot = resolve(root);
  const full = resolve(resolvedRoot, key);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}/`) && !full.startsWith(`${resolvedRoot}\\`)) {
    return null;
  }
  return full;
}

async function localVideoRoot(settings: Settings): Promise<string> {
  const preferred = settings.storageDir || settings.studioLocalVideoDir;
  try {
    await mkdir(preferred, { recursive: true });
    return preferred;
  } catch {
    const fallback = resolve(tmpdir(), "memento_studio_videos");
    await mkdir(fallback, { recursive: true });
    return fallback;
  }
}

const EXT_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".wma": "audio/x-ms-wma",
  ".amr": "audio/amr",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".sql": "application/sql; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
};

export function guessMimeFromExt(key: string, fallback: string): string {
  const ext = extname(key).toLowerCase();
  return EXT_MIME_MAP[ext] ?? fallback;
}

async function streamToBuffer(body: unknown): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray === "function") {
    return Buffer.from(await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray());
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export const BUCKET_LIFECYCLE_RULES: LifecycleRule[] = [
  {
    ID: "memento-backups-expire-90d",
    Status: "Enabled",
    Filter: { Prefix: "backups/" },
    Expiration: { Days: 90 },
  },
  {
    ID: "memento-cache-expire-7d",
    Status: "Enabled",
    Filter: { Prefix: "cache/" },
    Expiration: { Days: 7 },
  },
  {
    ID: "memento-abort-incomplete-multipart-1d",
    Status: "Enabled",
    Filter: { Prefix: "" },
    AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
  },
];

const MANAGED_LIFECYCLE_IDS = new Set(BUCKET_LIFECYCLE_RULES.map((r) => r.ID!));

/**
 * Idempotently configures S3/MinIO bucket lifecycle rules:
 * - `backups/` expires after 90 days (DB stats snapshots).
 * - `cache/` expires after 7 days (shared multi-replica device media cache).
 * - Incomplete multipart uploads abort after 1 day.
 * IMPORTANT: Never attaches any automatic expiration rule to `filmkit-backups/` (user production assets).
 * Preserves any existing unrelated rules and never fails startup if S3 lacks lifecycle support/permission.
 */
export async function ensureBucketLifecycle(
  settings: Settings,
  opts?: { client?: S3Client | null },
): Promise<{ applied: boolean; skipped?: string; rulesCount?: number }> {
  if (settings.storageDir && !opts?.client) return { applied: false, skipped: "local_storage" };
  const client = opts?.client ?? getS3Client(settings);
  if (!client) return { applied: false, skipped: "no_s3" };
  try {
    await ensureBucket(settings, client);
    let existing: LifecycleRule[] = [];
    try {
      const resp = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: settings.s3Bucket }));
      existing = resp.Rules ?? [];
    } catch (err) {
      const code = String((err as { name?: string; Code?: string })?.name || (err as { Code?: string })?.Code || "");
      if (!code.includes("NoSuchLifecycleConfiguration") && !code.includes("404")) {
        throw err;
      }
    }
    const existingById = new Map(existing.filter((r) => r.ID).map((r) => [r.ID!, r]));
    const rulesMatch = (targets: LifecycleRule[]) =>
      targets.every((want) => {
        const cur = existingById.get(want.ID!);
        if (!cur || cur.Status !== want.Status) return false;
        const curPrefix = cur.Filter?.Prefix ?? "";
        const wantPrefix = want.Filter?.Prefix ?? "";
        if (curPrefix !== wantPrefix) return false;
        if ((cur.Expiration?.Days ?? null) !== (want.Expiration?.Days ?? null)) return false;
        if ((cur.AbortIncompleteMultipartUpload?.DaysAfterInitiation ?? null) !== (want.AbortIncompleteMultipartUpload?.DaysAfterInitiation ?? null)) {
          return false;
        }
        return true;
      });
    if (rulesMatch(BUCKET_LIFECYCLE_RULES)) {
      return { applied: false, skipped: "already_configured", rulesCount: existing.length };
    }
    const preserved = existing.filter((r) => !r.ID || !MANAGED_LIFECYCLE_IDS.has(r.ID));
    const merged = [...preserved, ...BUCKET_LIFECYCLE_RULES];
    try {
      await client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: settings.s3Bucket,
          LifecycleConfiguration: { Rules: merged },
        }),
      );
      return { applied: true, rulesCount: merged.length };
    } catch (fullErr) {
      // MinIO rejects S3 XML <AbortIncompleteMultipartUpload> (it purges stale multipart
      // uploads globally via MINIO_API_STALE_UPLOADS_EXPIRY). Fall back to expiration-only rules.
      const msg = formatErr(fullErr);
      if (!/MalformedXML|InvalidArgument|well-formed|schema/i.test(msg)) {
        throw fullErr;
      }
      const basicRules = BUCKET_LIFECYCLE_RULES.filter((r) => !r.AbortIncompleteMultipartUpload);
      if (rulesMatch(basicRules)) {
        return { applied: false, skipped: "already_configured", rulesCount: existing.length };
      }
      const fallbackMerged = [...preserved, ...basicRules];
      await client.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: settings.s3Bucket,
          LifecycleConfiguration: { Rules: fallbackMerged },
        }),
      );
      return { applied: true, rulesCount: fallbackMerged.length };
    }
  } catch (err) {
    logWarnThrottled("storage:lifecycle-init", "S3 bucket lifecycle init skipped", {
      bucket: settings.s3Bucket,
      err: formatErr(err),
    }, 3600_000);
    return { applied: false, skipped: "unsupported_or_denied" };
  }
}

export async function uploadBytes(
  settings: Settings,
  key: string,
  data: Buffer,
  contentType = "application/octet-stream",
): Promise<string | null> {
  if (settings.storageDir) {
    const dest = safeResolveUnder(settings.storageDir, key);
    if (!dest) return null;
    try {
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, data);
      await writeFile(`${dest}.ctype`, contentType, "utf8").catch(() => {});
      return key;
    } catch (err) {
      logWarnThrottled("storage:local-upload", "local uploadBytes failed", { key, err: formatErr(err) });
      return null;
    }
  }
  const client = getS3Client(settings);
  if (!client) return null;
  await ensureBucket(settings, client);
  try {
    await client.send(new PutObjectCommand({ Bucket: settings.s3Bucket, Key: key, Body: data, ContentType: contentType }));
    return key;
  } catch (err) {
    logWarnThrottled("storage:s3-upload", "S3 uploadBytes failed", { key, err: formatErr(err) });
    return null;
  }
}

export async function getBytes(settings: Settings, key: string): Promise<[Buffer | null, string]> {
  if (settings.storageDir) {
    const dest = safeResolveUnder(settings.storageDir, key);
    if (!dest) return [null, ""];
    try {
      const data = await readFile(dest);
      const ctype = await readFile(`${dest}.ctype`, "utf8").catch(() => guessMimeFromExt(key, "application/octet-stream"));
      return [data, ctype.trim() || "application/octet-stream"];
    } catch {
      return [null, ""];
    }
  }
  const client = getS3Client(settings);
  if (!client) return [null, ""];
  try {
    const resp = await client.send(new GetObjectCommand({ Bucket: settings.s3Bucket, Key: key }));
    const data = await streamToBuffer(resp.Body);
    return [data, resp.ContentType || "application/octet-stream"];
  } catch (err) {
    const code = String((err as { name?: string })?.name || "");
    if (code !== "NoSuchKey" && code !== "NotFound") {
      logWarnThrottled("storage:s3-get", "S3 getBytes failed", { key, err: formatErr(err) });
    }
    return [null, ""];
  }
}

/**
 * Best-effort object deletion for S3/MinIO or local storageDir (including sidecar `.ctype` and local video fallback).
 * Never throws so callers deleting DB rows are never blocked by storage outages.
 */
export async function deleteObject(
  settings: Settings,
  key: string,
  opts?: { client?: S3Client | null },
): Promise<boolean> {
  const cleanKey = (key || "").replace(/^\/+/, "");
  if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) return false;
  let removed = false;
  if (settings.storageDir && !opts?.client) {
    const dest = safeResolveUnder(settings.storageDir, cleanKey);
    if (!dest) return false;
    try {
      await unlink(dest);
      removed = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn("[storage] local unlink failed:", cleanKey, (e as Error).message);
      }
    }
    await unlink(`${dest}.ctype`).catch(() => {});
  } else {
    const client = opts?.client !== undefined ? opts.client : getS3Client(settings);
    if (client) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: settings.s3Bucket, Key: cleanKey }));
        removed = true;
      } catch (e) {
        console.warn("[storage] S3 DeleteObject failed:", cleanKey, (e as Error).message);
      }
    }
  }
  if (cleanKey.startsWith("videos/")) {
    const fallbackRoot = settings.storageDir || settings.studioLocalVideoDir;
    const localVideo = fallbackRoot ? safeResolveUnder(fallbackRoot, cleanKey) : null;
    if (localVideo) {
      try {
        await unlink(localVideo);
        removed = true;
      } catch {
        /* ignore missing local fallback */
      }
    }
  }
  return removed;
}

const IMAGE_LINK_RE = /\/api\/media\/image\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;
const FILE_LINK_RE = /\/api\/media\/file\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;
const CHAT_IMG_PATH_RE = /(?:\/tmp\/memento_images|\/data2\/memento\/images)\/([A-Za-z0-9_-]{1,80})\/(image_[A-Za-z0-9_]{1,40}\.(?:png|jpe?g|webp|gif|bmp|avif))/gi;
const CHAT_ATT_PATH_RE = /(?:\/tmp\/memento_attachments|\/data2\/memento\/attachments)\/([A-Za-z0-9_-]{1,80})\/(att_[A-Za-z0-9_.-]{1,96})/gi;
const RAW_CHAT_IMG_KEY_RE = /\bchat-images\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_.-]{1,96}/g;
const RAW_CHAT_ATT_KEY_RE = /\bchat-attachments\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_.-]{1,120}/g;

/**
 * Recursively extracts all referenced media/upload storage object keys
 * (`files/u/...`, `images/...`, `videos/u/...`, `chat-images/...`, `chat-attachments/...`)
 * from an arbitrary turn payload or nested JSON value.
 */
export function extractStorageKeysFromValue(value: unknown, userId?: string | null): string[] {
  const keys = new Set<string>();
  const visited = new WeakSet<object>();

  const scanString = (text: string) => {
    if (!text) return;
    if (text.includes(MEDIA_VIDEO_PREFIX)) {
      for (const m of text.matchAll(VIDEO_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = videoMediaKey(path.slice(MEDIA_VIDEO_PREFIX.length));
          if (k.startsWith("videos/u/")) keys.add(k);
        } catch {
          /* ignore */
        }
      }
    }
    if (text.includes(MEDIA_IMAGE_PREFIX)) {
      for (const m of text.matchAll(IMAGE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
          if (k.startsWith("images/")) keys.add(k);
        } catch {
          /* ignore */
        }
      }
    }
    if (text.includes(MEDIA_FILE_PREFIX)) {
      for (const m of text.matchAll(FILE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
          if (k.startsWith("files/u/")) keys.add(k);
        } catch {
          /* ignore */
        }
      }
    }
    if (userId && (text.includes("/tmp/memento_images/") || text.includes("/data2/memento/images/"))) {
      for (const m of text.matchAll(CHAT_IMG_PATH_RE)) {
        keys.add(`chat-images/${userId}/${m[1]}/${m[2]!.toLowerCase()}`);
      }
    }
    if (userId && (text.includes("/tmp/memento_attachments/") || text.includes("/data2/memento/attachments/"))) {
      for (const m of text.matchAll(CHAT_ATT_PATH_RE)) {
        keys.add(`chat-attachments/${userId}/${m[1]}/${m[2]!.toLowerCase()}.ref`);
      }
    }
    if (text.includes("chat-images/")) {
      for (const m of text.matchAll(RAW_CHAT_IMG_KEY_RE)) {
        const k = m[0];
        if (!k.includes("..")) keys.add(k);
      }
    }
    if (text.includes("chat-attachments/")) {
      for (const m of text.matchAll(RAW_CHAT_ATT_KEY_RE)) {
        const k = m[0];
        if (!k.includes("..")) keys.add(k);
      }
    }
  };

  const walk = (v: unknown, depth: number) => {
    if (v === null || v === undefined || depth > 12) return;
    if (typeof v === "string") {
      scanString(v);
      return;
    }
    if (typeof v !== "object") return;
    if (visited.has(v)) return;
    visited.add(v);
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    for (const child of Object.values(v as Record<string, unknown>)) {
      walk(child, depth + 1);
    }
  };

  walk(value, 0);
  return [...keys];
}

/** Extract storage keys owned by a conversation's turns (user-scoped videos, files, chat-images & attachment refs). */
export function extractConversationMediaKeys(turns: unknown, userId?: string | null): string[] {
  if (!Array.isArray(turns)) return [];
  const keys = new Set<string>();
  const safeUid = userId ? String(userId).replace(/[^A-Za-z0-9_-]/g, "") : "";
  const scanText = (text: string) => {
    if (!text) return;
    if (text.includes(MEDIA_VIDEO_PREFIX)) {
      for (const m of text.matchAll(VIDEO_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = videoMediaKey(path.slice(MEDIA_VIDEO_PREFIX.length));
          // Only auto-delete user-scoped videos belonging to this user when userId is known.
          if (!safeUid || k.startsWith(`videos/u/${safeUid}/`)) keys.add(k);
        } catch {
          /* ignore */
        }
      }
    }
    if (text.includes(MEDIA_IMAGE_PREFIX)) {
      for (const m of text.matchAll(IMAGE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
          if (safeUid && k.startsWith(`images/u/${safeUid}/`)) keys.add(k);
        } catch {
          /* ignore */
        }
      }
    }
    if (text.includes(MEDIA_FILE_PREFIX)) {
      for (const m of text.matchAll(FILE_LINK_RE)) {
        const path = m[0].split("?", 1)[0]!;
        try {
          const k = fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
          if (safeUid && k.startsWith(`files/u/${safeUid}/`)) keys.add(k);
        } catch {
          /* ignore */
        }
      }
    }
    if (userId && (text.includes("/tmp/memento_images/") || text.includes("/data2/memento/images/"))) {
      for (const m of text.matchAll(CHAT_IMG_PATH_RE)) {
        keys.add(`chat-images/${userId}/${m[1]}/${m[2]!.toLowerCase()}`);
      }
    }
    if (userId && (text.includes("/tmp/memento_attachments/") || text.includes("/data2/memento/attachments/"))) {
      for (const m of text.matchAll(CHAT_ATT_PATH_RE)) {
        keys.add(`chat-attachments/${userId}/${m[1]}/${m[2]!.toLowerCase()}.ref`);
      }
    }
  };
  for (const t of turns) {
    if (!t || typeof t !== "object") continue;
    const rec = t as Record<string, unknown>;
    if (typeof rec.content === "string") scanText(rec.content);
    if (Array.isArray(rec.images)) {
      for (const img of rec.images) {
        if (typeof img === "string") scanText(img);
      }
    }
    if (Array.isArray(rec.attachments)) {
      for (const att of rec.attachments) {
        if (att && typeof att === "object") {
          const a = att as Record<string, unknown>;
          if (typeof a.url === "string") scanText(a.url);
          if (typeof a.local_path === "string") scanText(a.local_path);
        }
      }
    }
  }
  return [...keys];
}

const CONTENT_ADDRESSED_IMG_RE = /^images\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{2,5}$/i;

/** Extract content-addressed pasted image keys (`images/<h2>/<sha256>.<ext>`) referenced by turns. */
export function extractContentAddressedImageKeys(turns: unknown): string[] {
  if (!Array.isArray(turns)) return [];
  const keys = new Set<string>();
  const scanText = (text: string) => {
    if (!text || !text.includes(MEDIA_IMAGE_PREFIX)) return;
    for (const m of text.matchAll(IMAGE_LINK_RE)) {
      const path = m[0].split("?", 1)[0]!;
      try {
        const k = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
        if (CONTENT_ADDRESSED_IMG_RE.test(k)) keys.add(k);
      } catch {
        /* ignore */
      }
    }
  };
  for (const t of turns) {
    if (!t || typeof t !== "object") continue;
    const rec = t as Record<string, unknown>;
    if (typeof rec.content === "string") scanText(rec.content);
    if (Array.isArray(rec.images)) {
      for (const img of rec.images) {
        if (typeof img === "string") scanText(img);
      }
    }
  }
  return [...keys];
}

export interface StorageObjectRefInput {
  objectKey: string;
  ownerUserId?: string | null;
  refType: string;
  refId: string;
}

/**
 * Best-effort upsert into `storage_object_refs` so orphan GC performs O(1) primary-key lookups
 * instead of full-table `ask_conversation_turns.payload::text LIKE` scans.
 */
export async function recordStorageObjectRefs(
  db: Db | null | undefined,
  entries: StorageObjectRefInput[],
): Promise<number> {
  if (!db || !entries.length) return 0;
  const dedup = new Map<string, { objectKey: string; ownerUserId: string | null; refType: string; refId: string }>();
  for (const e of entries) {
    const cleanKey = String(e.objectKey || "").replace(/^\/+/, "").trim();
    if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) continue;
    dedup.set(cleanKey, {
      objectKey: cleanKey,
      ownerUserId: normalizeUuid(e.ownerUserId ?? null),
      refType: String(e.refType || "upload").slice(0, 32),
      refId: String(e.refId || "").slice(0, 128),
    });
  }
  if (!dedup.size) return 0;
  const rows = [...dedup.values()];
  try {
    await db
      .insert(storageObjectRefs)
      .values(rows)
      .onConflictDoUpdate({
        target: storageObjectRefs.objectKey,
        set: {
          ownerUserId: sql`COALESCE(excluded.owner_user_id, ${storageObjectRefs.ownerUserId})`,
          refType: sql`excluded.ref_type`,
          refId: sql`excluded.ref_id`,
        },
      });
    return rows.length;
  } catch (err) {
    logWarnThrottled("storage:record-refs", "storage_object_refs upsert failed", { count: rows.length, err: formatErr(err) });
    return 0;
  }
}

export async function deleteStorageObjectRefs(
  db: Db | null | undefined,
  keys: string[],
): Promise<number> {
  if (!db || !keys.length) return 0;
  const clean = [...new Set(keys.map((k) => String(k || "").replace(/^\/+/, "").trim()).filter(Boolean))];
  if (!clean.length) return 0;
  try {
    await db.delete(storageObjectRefs).where(inArray(storageObjectRefs.objectKey, clean));
    return clean.length;
  } catch (err) {
    logWarnThrottled("storage:delete-refs", "storage_object_refs delete failed", { count: clean.length, err: formatErr(err) });
    return 0;
  }
}

export async function syncConversationStorageRefs(
  db: Db | null | undefined,
  convId: string,
  userId: string | null | undefined,
  turns: unknown,
): Promise<number> {
  if (!db || !convId) return 0;
  const scoped = extractConversationMediaKeys(turns, userId);
  const contentImgs = extractContentAddressedImageKeys(turns);
  const allKeys = [...new Set([...scoped, ...contentImgs])];
  if (!allKeys.length) return 0;
  return recordStorageObjectRefs(
    db,
    allKeys.map((objectKey) => ({
      objectKey,
      ownerUserId: userId ?? null,
      refType: "conversation",
      refId: convId,
    })),
  );
}

export async function cleanupConversationMedia(
  settings: Settings,
  turns: unknown,
  userId?: string | null,
  opts?: { db?: Db; excludeConvId?: string | null },
): Promise<number> {
  const keys = extractConversationMediaKeys(turns, userId);
  const contentImgKeys = opts?.db ? extractContentAddressedImageKeys(turns) : [];
  if (!keys.length && !contentImgKeys.length) return 0;

  let removed = 0;
  if (keys.length) {
    const results = await Promise.allSettled(keys.map((k) => deleteObject(settings, k)));
    removed += results.filter((r) => r.status === "fulfilled" && r.value).length;
    await deleteStorageObjectRefs(opts?.db, keys);
  }

  // Safely delete content-addressed pasted images only when no remaining conversation references them.
  if (opts?.db && contentImgKeys.length) {
    const db = opts.db;
    const excludeId = normalizeUuid(opts.excludeConvId ?? null);
    for (const imgKey of contentImgKeys) {
      try {
        const shortKey = imgKey.startsWith("images/") ? imgKey.slice("images/".length) : imgKey;
        const fullPattern = `%${MEDIA_IMAGE_PREFIX}${imgKey}%`;
        const shortPattern = `%${MEDIA_IMAGE_PREFIX}${shortKey}%`;
        const refConds: SQL[] = [
          or(
            sql`EXISTS (
              SELECT 1 FROM ask_conversation_turns t
              WHERE t.conversation_id = ${askConversations.id}
                AND (t.payload::text LIKE ${fullPattern} OR t.payload::text LIKE ${shortPattern})
            )`,
            and(
              ne(askConversations.turnsStorage, "table"),
              or(sql`${askConversations.turns}::text LIKE ${fullPattern}`, sql`${askConversations.turns}::text LIKE ${shortPattern}`),
            ),
          )!,
        ];
        if (excludeId) refConds.push(ne(askConversations.id, excludeId));
        const [stillUsed] = await db
          .select({ id: askConversations.id })
          .from(askConversations)
          .where(and(...refConds))
          .limit(1);
        if (!stillUsed && (await deleteObject(settings, imgKey))) {
          removed += 1;
          await deleteStorageObjectRefs(db, [imgKey]);
        }
      } catch {
        /* best effort: never delete if reference check failed */
      }
    }
  }

  return removed;
}

export async function storeImageB64(settings: Settings, dataUri: string): Promise<string> {
  if (typeof dataUri !== "string" || !dataUri.startsWith("data:image")) return dataUri;
  const idx = dataUri.indexOf(",");
  if (idx < 0) return dataUri;
  try {
    const header = dataUri.slice(0, idx);
    const rawBytes = Buffer.from(dataUri.slice(idx + 1), "base64");
    let ext = "jpg";
    let contentType = "image/jpeg";
    if (header.includes("png")) {
      ext = "png";
      contentType = "image/png";
    } else if (header.includes("webp")) {
      ext = "webp";
      contentType = "image/webp";
    } else if (header.includes("gif")) {
      ext = "gif";
      contentType = "image/gif";
    }
    const h = createHash("sha256").update(rawBytes).digest("hex");
    const key = `images/${h.slice(0, 2)}/${h}.${ext}`;
    const stored = await uploadBytes(settings, key, rawBytes, contentType);
    if (stored) return `${MEDIA_IMAGE_PREFIX}${key}`;
  } catch {
    /* keep original data URI */
  }
  return dataUri;
}

export async function storeVideoBytes(
  settings: Settings,
  userId: string,
  filename: string,
  data: Buffer,
  contentType = "video/mp4",
): Promise<string> {
  let ext = extname(filename || "video.mp4").toLowerCase().replace(/^\./, "");
  if (!["mp4", "webm", "mov", "m4v"].includes(ext)) ext = "mp4";
  const safeUid = String(userId || "anon").replace(/[^A-Za-z0-9_-]/g, "") || "anon";
  const digest = createHash("sha256").update(data).digest("hex").slice(0, 24);
  const key = `videos/u/${safeUid}/${digest}.${ext}`;
  const uploaded = await uploadBytes(settings, key, data, contentType);
  if (!uploaded) {
    const root = await localVideoRoot(settings);
    const dest = safeResolveUnder(root, key);
    if (dest) {
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, data);
    }
  }
  return `${MEDIA_VIDEO_PREFIX}${key}`;
}

const STREAM_PART_BYTES = 8 * 1024 * 1024; // 8 MiB rolling buffer (>= S3 5 MiB minimum part size)

/**
 * Streams a video response body directly into S3 (multipart upload for >8 MiB) or local storage
 * without buffering the entire MP4 in Node.js heap.
 */
export async function storeVideoStream(
  settings: Settings,
  userId: string,
  filename: string,
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  contentType = "video/mp4",
  opts?: { minBytes?: number },
): Promise<{ canonicalUrl: string; key: string; sizeBytes: number } | null> {
  let ext = extname(filename || "video.mp4").toLowerCase().replace(/^\./, "");
  if (!["mp4", "webm", "mov", "m4v"].includes(ext)) ext = "mp4";
  const safeUid = String(userId || "anon").replace(/[^A-Za-z0-9_-]/g, "") || "anon";
  const minBytes = opts?.minBytes ?? 0;

  async function* iterateBody(src: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
    if (typeof (src as ReadableStream<Uint8Array>).getReader === "function") {
      const reader = (src as ReadableStream<Uint8Array>).getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
      } finally {
        reader.releaseLock();
      }
      return;
    }
    for await (const chunk of src as AsyncIterable<Uint8Array>) {
      if (chunk && chunk.byteLength) yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
  }

  const key = `videos/u/${safeUid}/${randomUUID().replaceAll("-", "").slice(0, 24)}.${ext}`;
  const s3Client = getS3Client(settings);
  let totalBytes = 0;
  let pendingChunks: Buffer[] = [];
  let pendingLen = 0;

  // Lazy state initialized only if the video exceeds a single 8 MiB part
  let mpUploadId: string | null = null;
  const mpParts: Array<{ partNumber: number; etag: string }> = [];
  let nextPartNumber = 1;
  const localSink: {
    tmpPath: string | null;
    finalPath: string | null;
    ws: ReturnType<typeof createWriteStream> | null;
    finished: Promise<void> | null;
  } = { tmpPath: null, finalPath: null, ws: null, finished: null };

  const writeToLocalWs = async (buf: Buffer): Promise<void> => {
    const ws = localSink.ws;
    if (!ws) return;
    if (!ws.write(buf)) {
      await new Promise<void>((res, rej) => {
        const onDrain = () => {
          ws.off("error", onError);
          res();
        };
        const onError = (err: Error) => {
          ws.off("drain", onDrain);
          rej(err);
        };
        ws.once("drain", onDrain);
        ws.once("error", onError);
      });
    }
  };

  const initLocalStream = async (): Promise<void> => {
    const root = await localVideoRoot(settings);
    const dest = safeResolveUnder(root, key);
    if (!dest) throw new Error("Invalid video destination path");
    await mkdir(dirname(dest), { recursive: true });
    localSink.finalPath = dest;
    localSink.tmpPath = `${dest}.streaming.${randomUUID().slice(0, 8)}`;
    const ws = createWriteStream(localSink.tmpPath);
    localSink.ws = ws;
    localSink.finished = new Promise<void>((res, rej) => {
      ws.on("finish", res);
      ws.on("error", rej);
    });
  };

  const flushPart = async (): Promise<void> => {
    if (!pendingLen) return;
    const partBuf = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks, pendingLen);
    pendingChunks = [];
    pendingLen = 0;

    if (s3Client && !localSink.ws) {
      if (!mpUploadId) {
        const started = await startMultipartUpload(settings, key, contentType);
        if (started && started.backend === "s3") {
          mpUploadId = started.uploadId;
        } else {
          await initLocalStream();
        }
      }
      if (mpUploadId) {
        const partNum = nextPartNumber++;
        const uploaded = await uploadMultipartPart(settings, "s3", key, mpUploadId, partNum, partBuf);
        if (!uploaded) throw new Error(`S3 multipart part ${partNum} upload failed`);
        mpParts.push({ partNumber: partNum, etag: uploaded.etag });
        return;
      }
    }
    if (!localSink.ws) await initLocalStream();
    await writeToLocalWs(partBuf);
  };

  try {
    for await (const chunk of iterateBody(body)) {
      totalBytes += chunk.length;
      pendingChunks.push(chunk);
      pendingLen += chunk.length;
      if (pendingLen >= STREAM_PART_BYTES) {
        await flushPart();
      }
    }

    if (totalBytes < minBytes) {
      if (mpUploadId) await abortMultipartUpload(settings, "s3", key, mpUploadId);
      if (localSink.ws) {
        localSink.ws.destroy();
        if (localSink.tmpPath) await rm(localSink.tmpPath, { force: true }).catch(() => {});
      }
      return null;
    }

    // Fast path for smaller videos (<= 8 MiB) that never initiated multipart/local streaming
    if (!mpUploadId && !localSink.ws) {
      const fullBuf = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks, pendingLen);
      const digest = createHash("sha256").update(fullBuf).digest("hex").slice(0, 24);
      const hashedKey = `videos/u/${safeUid}/${digest}.${ext}`;
      const uploaded = await uploadBytes(settings, hashedKey, fullBuf, contentType);
      if (!uploaded) {
        const root = await localVideoRoot(settings);
        const dest = safeResolveUnder(root, hashedKey);
        if (dest) {
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, fullBuf);
        }
      }
      return { canonicalUrl: `${MEDIA_VIDEO_PREFIX}${hashedKey}`, key: hashedKey, sizeBytes: totalBytes };
    }

    // Flush remaining tail bytes
    if (pendingLen > 0) await flushPart();

    if (mpUploadId) {
      const ok = await completeMultipartUpload(settings, "s3", key, mpUploadId, contentType, mpParts);
      if (!ok) {
        await abortMultipartUpload(settings, "s3", key, mpUploadId);
        throw new Error("S3 CompleteMultipartUpload failed");
      }
      return { canonicalUrl: `${MEDIA_VIDEO_PREFIX}${key}`, key, sizeBytes: totalBytes };
    }

    if (localSink.ws && localSink.finished && localSink.tmpPath && localSink.finalPath) {
      localSink.ws.end();
      await localSink.finished;
      await rename(localSink.tmpPath, localSink.finalPath);
      await writeFile(`${localSink.finalPath}.ctype`, contentType, "utf8").catch(() => {});
      return { canonicalUrl: `${MEDIA_VIDEO_PREFIX}${key}`, key, sizeBytes: totalBytes };
    }
    return null;
  } catch (err) {
    if (mpUploadId) await abortMultipartUpload(settings, "s3", key, mpUploadId).catch(() => {});
    if (localSink.ws) localSink.ws.destroy();
    if (localSink.tmpPath) await rm(localSink.tmpPath, { force: true }).catch(() => {});
    logWarnThrottled("storage:video-stream-upload", "storeVideoStream failed", { key, err: formatErr(err) });
    throw err;
  }
}

function bodyToWebReadableStream(body: unknown): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    return body as ReadableStream<Uint8Array>;
  }
  if (typeof (body as { transformToWebStream?: () => ReadableStream<Uint8Array> }).transformToWebStream === "function") {
    return (body as { transformToWebStream: () => ReadableStream<Uint8Array> }).transformToWebStream();
  }
  if (body instanceof Readable || typeof (body as { pipe?: unknown }).pipe === "function") {
    return Readable.toWeb(body as Readable) as unknown as ReadableStream<Uint8Array>;
  }
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    const bytes = new Uint8Array(body);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  return null;
}

function localFileRangeWebStream(localPath: string, start: number, end: number): ReadableStream<Uint8Array> {
  let rs: ReturnType<typeof createReadStream> | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      rs = createReadStream(localPath, { start, end, highWaterMark: 1024 * 1024 });
      rs.pause();
      rs.on("data", (chunk: string | Buffer) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        rs?.pause();
      });
      rs.on("end", () => {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
      rs.on("error", (err) => {
        try {
          controller.error(err);
        } catch {
          /* already closed */
        }
      });
    },
    pull() {
      rs?.resume();
    },
    cancel() {
      rs?.destroy();
      rs = null;
    },
  });
}

/**
 * Opens a single-request byte-range passthrough stream for S3/MinIO or local storage files/videos.
 * Replaces serial 512 KiB / 1 MiB chunk-loop GETs with a single upstream Range stream.
 */
export async function openRangeStream(
  settings: Settings,
  key: string,
  start: number,
  end: number,
  opts?: { kind?: "file" | "video"; client?: S3Client | null },
): Promise<ReadableStream<Uint8Array> | null> {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
  const kind = opts?.kind ?? (key.replace(/^\/+/, "").startsWith("videos/") ? "video" : "file");
  const normalized = kind === "video" ? videoMediaKey(key) : fileMediaKey(key);

  const client = opts?.client !== undefined ? opts.client : getS3Client(settings);
  if (client && (!settings.storageDir || opts?.client)) {
    try {
      const resp = await client.send(
        new GetObjectCommand({
          Bucket: settings.s3Bucket,
          Key: normalized,
          Range: `bytes=${start}-${end}`,
        }),
      );
      const stream = bodyToWebReadableStream(resp.Body);
      if (stream) return stream;
    } catch (err) {
      if (kind === "file") {
        logWarnThrottled("storage:s3-range-stream", "S3 openRangeStream failed", { key: normalized, err: formatErr(err) });
        return null;
      }
      /* kind === "video": fall through to localVideoRoot fallback */
    }
  }

  const root = kind === "video" ? await localVideoRoot(settings) : settings.storageDir;
  if (!root) return null;
  const localPath = safeResolveUnder(root, normalized);
  if (!localPath) return null;
  try {
    const st = await stat(localPath);
    if (!st.isFile() || start >= st.size) return null;
    const clampedEnd = Math.min(end, st.size - 1);
    return localFileRangeWebStream(localPath, start, clampedEnd);
  } catch {
    return null;
  }
}

export async function headRawObject(
  settings: Settings,
  key: string,
  opts?: { client?: S3Client | null },
): Promise<{ size: number; contentType: string } | null> {
  const cleanKey = String(key || "").replace(/^\/+/, "");
  if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) return null;
  if (settings.storageDir && !opts?.client) return null;
  const client = opts?.client !== undefined ? opts.client : getS3Client(settings);
  if (!client) return null;
  try {
    const resp = await client.send(new HeadObjectCommand({ Bucket: settings.s3Bucket, Key: cleanKey }));
    const size = Number(resp.ContentLength ?? -1);
    if (!Number.isFinite(size) || size < 0) return null;
    return { size, contentType: resp.ContentType || guessMimeFromExt(cleanKey, "application/octet-stream") };
  } catch {
    return null;
  }
}

export async function openRawRangeStream(
  settings: Settings,
  key: string,
  start: number,
  end: number,
  opts?: { client?: S3Client | null },
): Promise<ReadableStream<Uint8Array> | null> {
  const cleanKey = String(key || "").replace(/^\/+/, "");
  if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) return null;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
  if (settings.storageDir && !opts?.client) return null;
  const client = opts?.client !== undefined ? opts.client : getS3Client(settings);
  if (!client) return null;
  try {
    const resp = await client.send(
      new GetObjectCommand({
        Bucket: settings.s3Bucket,
        Key: cleanKey,
        Range: `bytes=${start}-${end}`,
      }),
    );
    return bodyToWebReadableStream(resp.Body);
  } catch (err) {
    logWarnThrottled("storage:s3-raw-range", "S3 openRawRangeStream failed", { key: cleanKey, err: formatErr(err) });
    return null;
  }
}

export async function uploadFileToS3(
  settings: Settings,
  key: string,
  localFilePath: string,
  contentType = "application/octet-stream",
  opts?: { client?: S3Client | null },
): Promise<boolean> {
  const cleanKey = String(key || "").replace(/^\/+/, "");
  if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) return false;
  if (settings.storageDir && !opts?.client) return false;
  const client = opts?.client !== undefined ? opts.client : getS3Client(settings);
  if (!client) return false;
  try {
    await ensureBucket(settings, client);
    const st = await stat(localFilePath);
    if (!st.isFile() || st.size <= 0) return false;
    const body = st.size <= STREAM_PART_BYTES ? await readFile(localFilePath) : createReadStream(localFilePath);
    await client.send(
      new PutObjectCommand({
        Bucket: settings.s3Bucket,
        Key: cleanKey,
        Body: body,
        ContentLength: st.size,
        ContentType: contentType,
      }),
    );
    return true;
  } catch (err) {
    logWarnThrottled("storage:s3-upload-file", "S3 uploadFileToS3 failed", { key: cleanKey, err: formatErr(err) });
    return false;
  }
}

export async function headVideoObject(settings: Settings, key: string): Promise<[number | null, string]> {
  const normalized = videoMediaKey(key);
  const client = getS3Client(settings);
  if (client) {
    try {
      const resp = await client.send(new HeadObjectCommand({ Bucket: settings.s3Bucket, Key: normalized }));
      const size = Number(resp.ContentLength ?? 0);
      if (size > 0) return [size, resp.ContentType || "video/mp4"];
    } catch {
      /* fall back to local */
    }
  }
  const root = await localVideoRoot(settings);
  const localPath = safeResolveUnder(root, normalized);
  if (!localPath) return [null, ""];
  try {
    const st = await stat(localPath);
    if (!st.isFile()) return [null, ""];
    return [st.size, guessMimeFromExt(localPath, "video/mp4")];
  } catch {
    return [null, ""];
  }
}

export async function readVideoRange(settings: Settings, key: string, start: number, end: number): Promise<Buffer | null> {
  const normalized = videoMediaKey(key);
  const client = getS3Client(settings);
  if (client) {
    try {
      const resp = await client.send(new GetObjectCommand({ Bucket: settings.s3Bucket, Key: normalized, Range: `bytes=${start}-${end}` }));
      return await streamToBuffer(resp.Body);
    } catch {
      /* fall back to local */
    }
  }
  const root = await localVideoRoot(settings);
  const localPath = safeResolveUnder(root, normalized);
  if (!localPath) return null;
  try {
    const fh = await open(localPath, "r");
    try {
      const len = end - start + 1;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function headFileObject(settings: Settings, key: string): Promise<[number | null, string]> {
  const normalized = fileMediaKey(key);
  if (settings.storageDir) {
    const localPath = safeResolveUnder(settings.storageDir, normalized);
    if (!localPath) return [null, ""];
    try {
      const st = await stat(localPath);
      if (!st.isFile()) return [null, ""];
      const ctype = await readFile(`${localPath}.ctype`, "utf8").catch(() => guessMimeFromExt(localPath, "application/octet-stream"));
      return [st.size, ctype.trim() || guessMimeFromExt(localPath, "application/octet-stream")];
    } catch {
      return [null, ""];
    }
  }
  const client = getS3Client(settings);
  if (!client) return [null, ""];
  try {
    const resp = await client.send(new HeadObjectCommand({ Bucket: settings.s3Bucket, Key: normalized }));
    const size = Number(resp.ContentLength ?? 0);
    if (size >= 0) return [size, resp.ContentType || guessMimeFromExt(normalized, "application/octet-stream")];
  } catch {
    /* not found */
  }
  return [null, ""];
}

export async function readFileRange(settings: Settings, key: string, start: number, end: number): Promise<Buffer | null> {
  const normalized = fileMediaKey(key);
  if (settings.storageDir) {
    const localPath = safeResolveUnder(settings.storageDir, normalized);
    if (!localPath) return null;
    try {
      const fh = await open(localPath, "r");
      try {
        const len = end - start + 1;
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, start);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }
  const client = getS3Client(settings);
  if (!client) return null;
  try {
    const resp = await client.send(new GetObjectCommand({ Bucket: settings.s3Bucket, Key: normalized, Range: `bytes=${start}-${end}` }));
    return await streamToBuffer(resp.Body);
  } catch {
    return null;
  }
}

export type MultipartBackend = "s3" | "local";

const SAFE_LOCAL_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;

function localMultipartDir(settings: Settings, uploadId: string): string | null {
  if (!settings.storageDir || !SAFE_LOCAL_UPLOAD_ID_RE.test(uploadId)) return null;
  return safeResolveUnder(settings.storageDir, `.multipart/${uploadId}`);
}

/**
 * Starts a multipart upload backed by S3/MinIO (multi-replica safe) or local storageDir
 * (standalone single-installer mode).
 */
export async function startMultipartUpload(
  settings: Settings,
  key: string,
  contentType = "application/octet-stream",
): Promise<{ backend: MultipartBackend; uploadId: string } | null> {
  if (settings.storageDir) {
    const uploadId = randomUUID().replaceAll("-", "");
    const dir = localMultipartDir(settings, uploadId);
    if (!dir) return null;
    try {
      await mkdir(dir, { recursive: true });
      return { backend: "local", uploadId };
    } catch {
      return null;
    }
  }
  const client = getS3Client(settings);
  if (!client) return null;
  await ensureBucket(settings, client);
  try {
    const resp = await client.send(
      new CreateMultipartUploadCommand({ Bucket: settings.s3Bucket, Key: key, ContentType: contentType }),
    );
    if (!resp.UploadId) return null;
    return { backend: "s3", uploadId: resp.UploadId };
  } catch {
    return null;
  }
}

export async function uploadMultipartPart(
  settings: Settings,
  backend: MultipartBackend,
  key: string,
  uploadId: string,
  partNumber: number,
  data: Buffer,
): Promise<{ etag: string; size: number } | null> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000 || !data.length) return null;
  if (backend === "local") {
    const dir = localMultipartDir(settings, uploadId);
    if (!dir) return null;
    const partName = `part-${String(partNumber).padStart(5, "0")}`;
    const partPath = safeResolveUnder(dir, partName);
    if (!partPath) return null;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(partPath, data);
      const etag = createHash("md5").update(data).digest("hex");
      return { etag, size: data.length };
    } catch {
      return null;
    }
  }
  const client = getS3Client(settings);
  if (!client) return null;
  try {
    const resp = await client.send(
      new UploadPartCommand({
        Bucket: settings.s3Bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: data,
      }),
    );
    const etag = resp.ETag || createHash("md5").update(data).digest("hex");
    return { etag, size: data.length };
  } catch {
    return null;
  }
}

export async function completeMultipartUpload(
  settings: Settings,
  backend: MultipartBackend,
  key: string,
  uploadId: string,
  contentType: string,
  parts: Array<{ partNumber: number; etag: string }>,
): Promise<boolean> {
  if (!parts.length) return false;
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  if (backend === "local") {
    if (!settings.storageDir) return false;
    const dir = localMultipartDir(settings, uploadId);
    const dest = safeResolveUnder(settings.storageDir, key);
    if (!dir || !dest) return false;
    const tmpDest = `${dest}.assembling.${randomUUID().slice(0, 8)}`;
    try {
      await mkdir(dirname(dest), { recursive: true });
      const ws = createWriteStream(tmpDest);
      const wsFinished = new Promise<void>((res, rej) => {
        ws.on("finish", res);
        ws.on("error", rej);
      });
      try {
        for (const p of sorted) {
          const partPath = safeResolveUnder(dir, `part-${String(p.partNumber).padStart(5, "0")}`);
          if (!partPath) throw new Error("Invalid part path");
          const rs = createReadStream(partPath);
          for await (const chunk of rs) {
            if (!ws.write(chunk)) {
              await new Promise<void>((res, rej) => {
                const onDrain = () => {
                  ws.off("error", onError);
                  res();
                };
                const onError = (err: Error) => {
                  ws.off("drain", onDrain);
                  rej(err);
                };
                ws.once("drain", onDrain);
                ws.once("error", onError);
              });
            }
          }
        }
        ws.end();
        await wsFinished;
      } catch (err) {
        ws.destroy();
        await rm(tmpDest, { force: true }).catch(() => {});
        throw err;
      }
      await rename(tmpDest, dest);
      await writeFile(`${dest}.ctype`, contentType, "utf8").catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return true;
    } catch {
      await rm(tmpDest, { force: true }).catch(() => {});
      return false;
    }
  }
  const client = getS3Client(settings);
  if (!client) return false;
  try {
    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: settings.s3Bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sorted.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export async function abortMultipartUpload(
  settings: Settings,
  backend: MultipartBackend,
  key: string,
  uploadId: string,
): Promise<void> {
  if (backend === "local") {
    const dir = localMultipartDir(settings, uploadId);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    return;
  }
  const client = getS3Client(settings);
  if (!client) return;
  await client
    .send(new AbortMultipartUploadCommand({ Bucket: settings.s3Bucket, Key: key, UploadId: uploadId }))
    .catch(() => {});
}

/** Best-effort sweep of abandoned local multipart temp folders and individual stale `.multipart/sessions/*` files. */
export async function cleanupStaleLocalMultipartDirs(settings: Settings, maxAgeMs = 4 * 3600_000): Promise<number> {
  if (!settings.storageDir) return 0;
  const root = safeResolveUnder(settings.storageDir, ".multipart");
  if (!root) return 0;
  let removed = 0;
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const cutoff = Date.now() - maxAgeMs;
    for (const ent of entries) {
      const full = safeResolveUnder(root, ent.name);
      if (!full) continue;
      if (ent.isDirectory() && ent.name === "sessions") {
        // The `sessions/` directory mtime refreshes on every new upload; inspect each file inside individually.
        const sessionFiles = await readdir(full, { withFileTypes: true }).catch(() => []);
        for (const sf of sessionFiles) {
          const sfPath = safeResolveUnder(full, sf.name);
          if (!sfPath) continue;
          const st = await stat(sfPath).catch(() => null);
          if (st && st.mtimeMs < cutoff) {
            await rm(sfPath, { recursive: true, force: true }).catch(() => {});
            removed += 1;
          }
        }
        continue;
      }
      const st = await stat(full).catch(() => null);
      if (st && st.mtimeMs < cutoff) {
        await rm(full, { recursive: true, force: true }).catch(() => {});
        removed += 1;
      }
    }
  } catch {
    /* ignore missing .multipart */
  }
  return removed;
}

/** Abort abandoned S3/MinIO multipart uploads older than `maxAgeMs` so uncommitted parts don't leak storage. */
export async function abortStaleS3MultipartUploads(settings: Settings, maxAgeMs = 2 * 3600_000): Promise<number> {
  if (settings.storageDir) return 0;
  const client = getS3Client(settings);
  if (!client) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let aborted = 0;
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (let page = 0; page < 10; page++) {
    let resp;
    try {
      resp = await client.send(
        new ListMultipartUploadsCommand({
          Bucket: settings.s3Bucket,
          KeyMarker: keyMarker,
          UploadIdMarker: uploadIdMarker,
          MaxUploads: 200,
        }),
      );
    } catch {
      break;
    }
    const uploads = resp.Uploads ?? [];
    for (const u of uploads) {
      if (!u.Key || !u.UploadId) continue;
      const initiatedMs = u.Initiated ? u.Initiated.getTime() : 0;
      if (initiatedMs > 0 && initiatedMs < cutoff) {
        try {
          await client.send(new AbortMultipartUploadCommand({ Bucket: settings.s3Bucket, Key: u.Key, UploadId: u.UploadId }));
          aborted += 1;
        } catch {
          /* ignore per-upload error */
        }
      }
    }
    if (!resp.IsTruncated || !resp.NextKeyMarker) break;
    keyMarker = resp.NextKeyMarker;
    uploadIdMarker = resp.NextUploadIdMarker;
  }
  return aborted;
}

export const ORPHAN_GC_PREFIXES = [
  "files/u/",
  "images/",
  "videos/u/",
  "chat-images/",
  "chat-attachments/",
] as const;

const GC_CURSOR_REDIS_PREFIX = "memento:gc:s3_cursor:";
const GC_CURSOR_TTL_SECONDS = 7 * 86400;
const LEGACY_LIKE_FALLBACK_BUDGET = 25;

async function listStaleLocalUploadedFiles(rootDir: string, cutoffMs: number, maxScan: number): Promise<string[]> {
  const out: string[] = [];
  for (const prefix of ORPHAN_GC_PREFIXES) {
    if (out.length >= maxScan) break;
    const cleanPrefix = prefix.replace(/\/+$/, "");
    const prefixRoot = safeResolveUnder(rootDir, cleanPrefix);
    if (!prefixRoot) continue;
    const walk = async (dir: string, relPrefix: string): Promise<void> => {
      if (out.length >= maxScan) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (out.length >= maxScan) return;
        const full = safeResolveUnder(dir, ent.name);
        if (!full) continue;
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          await walk(full, rel);
        } else if (ent.isFile() && !ent.name.endsWith(".ctype")) {
          const st = await stat(full).catch(() => null);
          if (st && st.mtimeMs < cutoffMs) {
            out.push(`${cleanPrefix}/${rel}`);
          }
        }
      }
    };
    await walk(prefixRoot, "");
  }
  return out;
}

async function listStaleS3UploadedFiles(
  settings: Settings,
  cutoffMs: number,
  maxScan: number,
  opts?: { redis?: Redis | null; client?: S3Client | null },
): Promise<string[]> {
  const client = opts?.client ?? getS3Client(settings);
  if (!client) return [];
  const redis = opts?.redis ?? null;
  const out: string[] = [];
  const perPrefixQuota = Math.max(10, Math.ceil(maxScan / ORPHAN_GC_PREFIXES.length));

  for (const prefix of ORPHAN_GC_PREFIXES) {
    if (out.length >= maxScan) break;
    const prefixStartLen = out.length;
    const prefixCap = Math.min(maxScan, prefixStartLen + perPrefixQuota);
    const cursorKey = `${GC_CURSOR_REDIS_PREFIX}${prefix}`;
    let token: string | undefined;
    if (redis) {
      const saved = await redis.get(cursorKey).catch(() => null);
      if (saved) token = saved;
    }

    let exhaustedPrefix = false;
    let lastNextToken: string | undefined;
    for (let page = 0; page < 4 && out.length < prefixCap; page++) {
      let resp;
      try {
        resp = await client.send(
          new ListObjectsV2Command({
            Bucket: settings.s3Bucket,
            Prefix: prefix,
            MaxKeys: Math.min(200, Math.max(20, prefixCap - out.length)),
            ContinuationToken: token,
          }),
        );
      } catch (err) {
        if (token) {
          // Stale or invalid ContinuationToken: clear cursor and restart prefix once.
          token = undefined;
          if (redis) await redis.del(cursorKey).catch(() => {});
          continue;
        }
        logWarnThrottled("storage:s3-list-gc", "S3 ListObjectsV2 during orphan GC failed", { prefix, err: formatErr(err) });
        break;
      }
      for (const obj of resp.Contents ?? []) {
        if (!obj.Key || out.length >= prefixCap) continue;
        const modMs = obj.LastModified ? obj.LastModified.getTime() : 0;
        if (modMs > 0 && modMs < cutoffMs) {
          out.push(obj.Key);
        }
      }
      if (!resp.IsTruncated || !resp.NextContinuationToken) {
        exhaustedPrefix = true;
        lastNextToken = undefined;
        break;
      }
      token = resp.NextContinuationToken;
      lastNextToken = resp.NextContinuationToken;
    }

    if (redis) {
      if (exhaustedPrefix) {
        await redis.del(cursorKey).catch(() => {});
      } else if (lastNextToken) {
        await redis.set(cursorKey, lastNextToken, "EX", GC_CURSOR_TTL_SECONDS).catch(() => {});
      }
    }
  }
  return out;
}

function buildLegacyRefPatterns(key: string): { ownerUid: string | null; patterns: string[] } {
  const parts = key.split("/");
  if (key.startsWith("files/u/")) {
    return {
      ownerUid: parts.length >= 4 ? normalizeUuid(parts[2]) : null,
      patterns: [`%${MEDIA_FILE_PREFIX}${key}%`],
    };
  }
  if (key.startsWith("videos/u/")) {
    return {
      ownerUid: parts.length >= 4 ? normalizeUuid(parts[2]) : null,
      patterns: [`%${MEDIA_VIDEO_PREFIX}${key}%`],
    };
  }
  if (key.startsWith("images/")) {
    const ownerUid = parts.length >= 4 && parts[1] === "u" ? normalizeUuid(parts[2]) : null;
    const shortKey = key.slice("images/".length);
    return {
      ownerUid,
      patterns: [`%${MEDIA_IMAGE_PREFIX}${key}%`, `%${MEDIA_IMAGE_PREFIX}${shortKey}%`],
    };
  }
  if (key.startsWith("chat-images/")) {
    const ownerUid = parts.length >= 4 ? normalizeUuid(parts[1]) : null;
    const tail = parts.slice(2).join("/");
    return { ownerUid, patterns: tail ? [`%${tail}%`] : [] };
  }
  if (key.startsWith("chat-attachments/")) {
    const ownerUid = parts.length >= 4 ? normalizeUuid(parts[1]) : null;
    const tail = parts.slice(2).join("/").replace(/\.ref$/i, "");
    return { ownerUid, patterns: tail ? [`%${tail}%`] : [] };
  }
  return { ownerUid: null, patterns: [] };
}

export const STORAGE_REFS_BACKFILLED_KEY = "memento:gc:refs_backfilled_v1";

export interface StorageRefsBackfillResult {
  scannedTurns: number;
  insertedRefs: number;
  batches: number;
  skipped: boolean;
}

/**
 * Idempotently backfills historical `ask_conversation_turns` media references into `storage_object_refs`
 * using `(conversation_id, turn_index)` keyset pagination so orphan GC never needs full-table LIKE scans.
 */
export async function backfillStorageObjectRefs(
  db: Db | null | undefined,
  opts?: { redis?: Redis | null; batchSize?: number; force?: boolean },
): Promise<StorageRefsBackfillResult> {
  if (!db || typeof (db as { execute?: unknown }).execute !== "function") {
    return { scannedTurns: 0, insertedRefs: 0, batches: 0, skipped: true };
  }
  const redis = opts?.redis ?? null;
  if (redis && !opts?.force) {
    const done = await redis.get(STORAGE_REFS_BACKFILLED_KEY).catch(() => null);
    if (done) {
      return { scannedTurns: 0, insertedRefs: 0, batches: 0, skipped: true };
    }
  }
  const batchSize = Math.max(1, Math.min(2000, Math.floor(opts?.batchSize ?? 500)));
  let lastConvId: string | null = null;
  let lastTurnIndex = -1;
  let scannedTurns = 0;
  let insertedRefs = 0;
  let batches = 0;

  try {
    while (true) {
      const rows = (await db.execute(
        lastConvId === null
          ? sql`
              SELECT t.conversation_id::text AS conversation_id, t.turn_index, t.payload, c.user_id::text AS user_id
              FROM ask_conversation_turns t
              LEFT JOIN ask_conversations c ON c.id = t.conversation_id
              ORDER BY t.conversation_id ASC, t.turn_index ASC
              LIMIT ${batchSize}
            `
          : sql`
              SELECT t.conversation_id::text AS conversation_id, t.turn_index, t.payload, c.user_id::text AS user_id
              FROM ask_conversation_turns t
              LEFT JOIN ask_conversations c ON c.id = t.conversation_id
              WHERE (t.conversation_id, t.turn_index) > (${lastConvId}::uuid, ${lastTurnIndex})
              ORDER BY t.conversation_id ASC, t.turn_index ASC
              LIMIT ${batchSize}
            `,
      )) as unknown as Array<{
        conversation_id?: string | null;
        turn_index?: number | string | null;
        payload?: unknown;
        user_id?: string | null;
      }>;

      if (!Array.isArray(rows) || !rows.length) break;
      batches += 1;
      scannedTurns += rows.length;

      const batchDedup = new Map<string, { objectKey: string; ownerUserId: string | null; refType: string; refId: string }>();
      for (const r of rows) {
        const convId = typeof r?.conversation_id === "string" ? r.conversation_id : "";
        if (!convId) continue;
        const uid = normalizeUuid(r?.user_id ?? null);
        const keys = extractStorageKeysFromValue(r?.payload, uid);
        for (const objectKey of keys) {
          if (batchDedup.has(objectKey)) continue;
          const inferredOwner = uid ?? buildLegacyRefPatterns(objectKey).ownerUid;
          batchDedup.set(objectKey, {
            objectKey,
            ownerUserId: inferredOwner,
            refType: "conversation",
            refId: convId.slice(0, 128),
          });
        }
      }

      if (batchDedup.size) {
        const toInsert = [...batchDedup.values()];
        for (let i = 0; i < toInsert.length; i += 500) {
          const chunk = toInsert.slice(i, i + 500);
          await db
            .insert(storageObjectRefs)
            .values(chunk)
            .onConflictDoNothing({ target: storageObjectRefs.objectKey });
          insertedRefs += chunk.length;
        }
      }

      const tail = rows[rows.length - 1];
      const nextConvId = typeof tail?.conversation_id === "string" ? tail.conversation_id : null;
      const nextTurnIndex = Number(tail?.turn_index ?? -1);
      if (!nextConvId || !Number.isFinite(nextTurnIndex)) break;
      if (nextConvId === lastConvId && nextTurnIndex === lastTurnIndex) break;
      lastConvId = nextConvId;
      lastTurnIndex = nextTurnIndex;
      if (rows.length < batchSize) break;
    }

    if (redis) {
      await redis.set(STORAGE_REFS_BACKFILLED_KEY, "1").catch(() => {});
    }
    return { scannedTurns, insertedRefs, batches, skipped: false };
  } catch (err) {
    logWarnThrottled("storage:backfill-refs", "storage_object_refs backfill failed", {
      scannedTurns,
      insertedRefs,
      err: formatErr(err),
    });
    return { scannedTurns, insertedRefs, batches, skipped: false };
  }
}

/**
 * Bounded, cursor-resumable GC for orphan uploaded media across `files/u/`, `images/`, `videos/u/`,
 * `chat-images/`, and `chat-attachments/` older than `maxAgeMs`.
 * Checks `storage_object_refs` via O(1) primary-key lookup first, falling back to a rate-bounded
 * legacy `ask_conversation_turns` + `ask_conversations.turns` scan (and auto-backfilling `storage_object_refs`).
 */
export async function cleanupOrphanUploadedFiles(
  db: Db,
  settings: Settings,
  maxAgeMs = 24 * 3600_000,
  maxScan = 200,
  opts?: { redis?: Redis | null; client?: S3Client | null; legacyFallbackBudget?: number; skipBackfill?: boolean },
): Promise<{ scanned: number; deleted: number; skippedByRefTable: number; legacyChecked: number }> {
  if (!opts?.skipBackfill) {
    await backfillStorageObjectRefs(db, { redis: opts?.redis }).catch(() => {});
  }
  const cutoffMs = Date.now() - maxAgeMs;
  const candidates =
    settings.storageDir && !opts?.client
      ? await listStaleLocalUploadedFiles(settings.storageDir, cutoffMs, maxScan)
      : await listStaleS3UploadedFiles(settings, cutoffMs, maxScan, { redis: opts?.redis, client: opts?.client });

  if (!candidates.length) {
    return { scanned: 0, deleted: 0, skippedByRefTable: 0, legacyChecked: 0 };
  }

  // O(1) batch PK lookup against `storage_object_refs`
  const knownRefs = new Set<string>();
  try {
    const rows = await db
      .select({ objectKey: storageObjectRefs.objectKey })
      .from(storageObjectRefs)
      .where(inArray(storageObjectRefs.objectKey, candidates))
      .limit(candidates.length);
    for (const row of rows) {
      if (typeof row?.objectKey === "string") knownRefs.add(row.objectKey);
    }
  } catch (err) {
    logWarnThrottled("storage:gc-ref-lookup", "storage_object_refs lookup failed; using bounded legacy check", {
      err: formatErr(err),
    });
  }

  const fallbackBudget = opts?.legacyFallbackBudget ?? LEGACY_LIKE_FALLBACK_BUDGET;
  let deleted = 0;
  let skippedByRefTable = 0;
  let legacyChecked = 0;

  for (const key of candidates) {
    if (knownRefs.has(key)) {
      skippedByRefTable += 1;
      continue;
    }
    if (legacyChecked >= fallbackBudget) break;
    legacyChecked += 1;

    try {
      const { ownerUid, patterns } = buildLegacyRefPatterns(key);
      if (!patterns.length) continue;
      const turnLikeExpr =
        patterns.length === 1
          ? sql`t.payload::text LIKE ${patterns[0]}`
          : sql`(t.payload::text LIKE ${patterns[0]} OR t.payload::text LIKE ${patterns[1]})`;
      const legacyJsonLikeExpr =
        patterns.length === 1
          ? sql`${askConversations.turns}::text LIKE ${patterns[0]}`
          : or(sql`${askConversations.turns}::text LIKE ${patterns[0]}`, sql`${askConversations.turns}::text LIKE ${patterns[1]}`)!;
      const conds: SQL[] = [
        or(
          sql`EXISTS (
            SELECT 1 FROM ask_conversation_turns t
            WHERE t.conversation_id = ${askConversations.id}
              AND ${turnLikeExpr}
          )`,
          and(ne(askConversations.turnsStorage, "table"), legacyJsonLikeExpr),
        )!,
      ];
      if (ownerUid) conds.unshift(eq(askConversations.userId, ownerUid));
      const [ref] = await db
        .select({ id: askConversations.id })
        .from(askConversations)
        .where(and(...conds))
        .limit(1);
      if (ref) {
        // Backfill storage_object_refs so future runs skip the expensive LIKE scan.
        await recordStorageObjectRefs(db, [
          { objectKey: key, ownerUserId: ownerUid, refType: "conversation", refId: String(ref.id) },
        ]);
      } else if (await deleteObject(settings, key, { client: opts?.client })) {
        deleted += 1;
      }
    } catch (err) {
      logWarnThrottled("storage:gc-item", "orphan GC DB check failed; preserving object", { key, err: formatErr(err) });
      /* never delete when DB verification fails */
    }
  }
  return { scanned: candidates.length, deleted, skippedByRefTable, legacyChecked };
}
