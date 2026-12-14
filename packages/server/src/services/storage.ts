// Object storage for media (images & videos): S3/MinIO or local folder (single-installer mode).
// Wire-compatible with server/server/services/storage_service.py signatures and URL formats.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { and, eq, ne, or, sql, type SQL } from "drizzle-orm";

import type { Settings } from "../config";
import type { Db } from "../db/client";
import { askConversations } from "../db/pulled/schema";
import { normalizeUuid } from "../http";
import { safeEqual } from "../utils/common";

export const MEDIA_IMAGE_PREFIX = "/api/media/image/";
export const MEDIA_VIDEO_PREFIX = "/api/media/video/";
export const MEDIA_FILE_PREFIX = "/api/media/file/";
export const MEDIA_URL_PERIOD = 7 * 86400;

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
  const exp = Math.floor((opts.now ?? Date.now() / 1000) + Math.max(60, opts.ttlSeconds ?? MEDIA_URL_PERIOD));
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
    } catch {
      return null;
    }
  }
  const client = getS3Client(settings);
  if (!client) return null;
  await ensureBucket(settings, client);
  try {
    await client.send(new PutObjectCommand({ Bucket: settings.s3Bucket, Key: key, Body: data, ContentType: contentType }));
    return key;
  } catch {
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
  } catch {
    return [null, ""];
  }
}

/**
 * Best-effort object deletion for S3/MinIO or local storageDir (including sidecar `.ctype` and local video fallback).
 * Never throws so callers deleting DB rows are never blocked by storage outages.
 */
export async function deleteObject(settings: Settings, key: string): Promise<boolean> {
  const cleanKey = (key || "").replace(/^\/+/, "");
  if (!cleanKey || cleanKey.includes("..") || cleanKey.includes("\x00")) return false;
  let removed = false;
  if (settings.storageDir) {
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
    const client = getS3Client(settings);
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

async function listStaleLocalUploadedFiles(rootDir: string, cutoffMs: number, maxScan: number): Promise<string[]> {
  const out: string[] = [];
  const filesRoot = safeResolveUnder(rootDir, "files/u");
  if (!filesRoot) return out;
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
          out.push(`files/u/${rel}`);
        }
      }
    }
  };
  await walk(filesRoot, "");
  return out;
}

async function listStaleS3UploadedFiles(settings: Settings, cutoffMs: number, maxScan: number): Promise<string[]> {
  const client = getS3Client(settings);
  if (!client) return [];
  const out: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 5 && out.length < maxScan; page++) {
    let resp;
    try {
      resp = await client.send(
        new ListObjectsV2Command({
          Bucket: settings.s3Bucket,
          Prefix: "files/u/",
          MaxKeys: Math.min(200, maxScan - out.length),
          ContinuationToken: token,
        }),
      );
    } catch {
      break;
    }
    for (const obj of resp.Contents ?? []) {
      if (!obj.Key || out.length >= maxScan) continue;
      const modMs = obj.LastModified ? obj.LastModified.getTime() : 0;
      if (modMs > 0 && modMs < cutoffMs) {
        out.push(obj.Key);
      }
    }
    if (!resp.IsTruncated || !resp.NextContinuationToken) break;
    token = resp.NextContinuationToken;
  }
  return out;
}

/**
 * Bounded GC for abandoned uploaded chat attachments under `files/u/...` older than `maxAgeMs`.
 * Scans at most `maxScan` stale objects per run and deletes only those unreferenced in `ask_conversations.turns`.
 */
export async function cleanupOrphanUploadedFiles(
  db: Db,
  settings: Settings,
  maxAgeMs = 24 * 3600_000,
  maxScan = 200,
): Promise<{ scanned: number; deleted: number }> {
  const cutoffMs = Date.now() - maxAgeMs;
  const candidates = settings.storageDir
    ? await listStaleLocalUploadedFiles(settings.storageDir, cutoffMs, maxScan)
    : await listStaleS3UploadedFiles(settings, cutoffMs, maxScan);

  let deleted = 0;
  for (const key of candidates) {
    try {
      const parts = key.split("/");
      const rawUid = parts.length >= 4 && parts[0] === "files" && parts[1] === "u" ? parts[2] : null;
      const ownerUid = normalizeUuid(rawUid);
      const pattern = `%${MEDIA_FILE_PREFIX}${key}%`;
      const conds: SQL[] = [
        or(
          sql`EXISTS (
            SELECT 1 FROM ask_conversation_turns t
            WHERE t.conversation_id = ${askConversations.id}
              AND t.payload::text LIKE ${pattern}
          )`,
          and(ne(askConversations.turnsStorage, "table"), sql`${askConversations.turns}::text LIKE ${pattern}`),
        )!,
      ];
      if (ownerUid) conds.unshift(eq(askConversations.userId, ownerUid));
      const [ref] = await db
        .select({ id: askConversations.id })
        .from(askConversations)
        .where(and(...conds))
        .limit(1);
      if (!ref && (await deleteObject(settings, key))) {
        deleted += 1;
      }
    } catch {
      /* never delete when DB verification fails */
    }
  }
  return { scanned: candidates.length, deleted };
}
