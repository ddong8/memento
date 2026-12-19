// S3/MinIO object storage client, bucket lifecycle, object CRUD, Range streaming & media byte writers.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";

import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
  type LifecycleRule,
} from "@aws-sdk/client-s3";

import type { Settings } from "../config";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import {
  bodyToWebReadableStream,
  guessMimeFromExt,
  localDeleteFile,
  localFileRangeWebStream,
  localGetBytes,
  localReadRange,
  localUploadBytes,
  localVideoRoot,
  safeResolveUnder,
} from "./storage-local";
import { fileMediaKey, MEDIA_IMAGE_PREFIX, MEDIA_VIDEO_PREFIX, videoMediaKey } from "./storage-signing";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export const STREAM_PART_BYTES = 8 * 1024 * 1024; // 8 MiB rolling buffer (>= S3 5 MiB minimum part size)

const s3Clients = new Map<string, S3Client>();
const ensuredBuckets = new Set<string>();

export function isS3Configured(
  settings: Pick<Settings, "storageDir" | "s3Endpoint" | "s3Bucket"> | null | undefined,
): boolean {
  return Boolean(settings && !settings.storageDir && settings.s3Endpoint && settings.s3Bucket);
}

export function getS3Client(settings: Settings): S3Client | null {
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

export async function ensureBucket(settings: Settings, client: S3Client): Promise<boolean> {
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

export async function streamToBuffer(body: unknown): Promise<Buffer> {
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
    logWarnThrottled(
      "storage:lifecycle-init",
      "S3 bucket lifecycle init skipped",
      { bucket: settings.s3Bucket, err: formatErr(err) },
      3600_000,
    );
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
    return localUploadBytes(settings.storageDir, key, data, contentType);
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
    return localGetBytes(settings.storageDir, key);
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
    removed = await localDeleteFile(settings.storageDir, cleanKey, true);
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
      } catch (diagErr) {
        logServerDiagIfUnexpected("storage-s3.deleteObject.L282", diagErr);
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
  } catch (diagErr) {
    logServerDiag("storage-s3.storeImageB64.L313", diagErr);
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
    } catch (diagErr) {
      logServerDiag("storage-s3.headVideoObject.L482", diagErr);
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
    } catch (diagErr) {
      logServerDiagIfUnexpected("storage-s3.readVideoRange.L505", diagErr);
    }
  }
  const root = await localVideoRoot(settings);
  const localPath = safeResolveUnder(root, normalized);
  if (!localPath) return null;
  return localReadRange(localPath, start, end);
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
  } catch (diagErr) {
    logServerDiagIfUnexpected("storage-s3.headFileObject.L535", diagErr);
  }
  return [null, ""];
}

export async function readFileRange(settings: Settings, key: string, start: number, end: number): Promise<Buffer | null> {
  const normalized = fileMediaKey(key);
  if (settings.storageDir) {
    const localPath = safeResolveUnder(settings.storageDir, normalized);
    if (!localPath) return null;
    return localReadRange(localPath, start, end);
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
