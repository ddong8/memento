// /api/media: S3 or local-backed images, HTTP 206 video streaming, and general file attachments (server/server/api/media.py).
import { and, eq, ne, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { currentUser, type UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import type { AppEnv } from "../context";
import type { Db } from "../db/client";
import { askConversations, storageObjectRefs } from "../db/pulled/schema";
import { HttpError, parseJsonObject, queryOptionalInt } from "../http";
import { parseByteRangeOrNull } from "../lib/byte-range";
import * as rateLimit from "../rate-limit";
import {
  abortChunkedAttachmentUpload,
  completeChunkedAttachmentUpload,
  DIRECT_UPLOAD_THRESHOLD_BYTES,
  initChunkedAttachmentUpload,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_UPLOAD_PART_BYTES,
  resolveMaxAttachmentBytes,
  sanitizeDisplayName,
  storeUploadedAttachment,
  UPLOAD_CHUNK_BYTES,
  uploadAttachmentPart,
} from "../services/chat-attachments";
import {
  fileMediaKey,
  fileSignatureOk,
  getBytes,
  headFileObject,
  headVideoObject,
  MEDIA_FILE_PREFIX,
  MEDIA_IMAGE_PREFIX,
  mediaKey,
  mediaSignatureOk,
  openRangeStream,
  recordStorageObjectRefs,
  videoMediaKey,
  videoSignatureOk,
} from "../services/storage";
import { getRuntimeSystemSettings } from "../services/system-settings";
import { seesAll } from "../services/visibility";

export const mediaRoutes = new Hono<AppEnv>();

const SAFE_RASTER_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/avif",
]);

const SAFE_VIDEO_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-m4v",
]);

const SAFE_INLINE_FILE_TYPES = new Set([
  ...SAFE_RASTER_IMAGE_TYPES,
  ...SAFE_VIDEO_TYPES,
  "video/x-matroska",
  "video/ogg",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/opus",
  "audio/flac",
  "audio/webm",
  "audio/amr",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/vtt",
  "application/json",
]);

const ACTIVE_SCRIPT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/xml",
  "application/xml",
]);

export function parseByteRange(rangeHeader: string | undefined, totalSize: number): [number, number] | null {
  return parseByteRangeOrNull(rangeHeader, totalSize);
}

function attachmentObjectKey(url: string | null | undefined): string | null {
  if (!url || !url.startsWith(MEDIA_FILE_PREFIX)) return null;
  const path = url.split("?", 1)[0]!;
  try {
    return fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
  } catch {
    return null;
  }
}

function wildcardKey(path: string, prefix: string): string {
  const raw = path.startsWith(prefix) ? path.slice(prefix.length) : path;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Enforces ownership on unsigned Bearer-authenticated media requests:
 * - User-scoped paths (`<kind>/u/<userId>/...`): must match `user.id` unless `seesAll`.
 * - Non-user-scoped paths (e.g. 2-segment content-addressed pasted images `images/<h2>/<sha256>.<ext>`):
 *   MUST be backed by a matching ownership record in `storage_object_refs` or the caller's own `ask_conversations`.
 */
async function assertMediaObjectAccess(
  db: Db,
  settings: Settings,
  user: UserRow,
  normalizedKey: string,
  label: "Image" | "Video" | "File",
): Promise<void> {
  if (seesAll(user, settings)) return;
  const parts = normalizedKey.split("/");
  if (parts.length >= 4 && parts[1] === "u") {
    if (parts[2] === user.id) return;
    throw new HttpError(403, `${label} access denied`);
  }

  const [refRow] = await db
    .select({ objectKey: storageObjectRefs.objectKey })
    .from(storageObjectRefs)
    .where(and(eq(storageObjectRefs.objectKey, normalizedKey), eq(storageObjectRefs.ownerUserId, user.id)))
    .limit(1);
  if (refRow) return;

  if (label === "Image" && normalizedKey.startsWith("images/")) {
    const shortKey = normalizedKey.slice("images/".length);
    const fullPattern = `%${MEDIA_IMAGE_PREFIX}${normalizedKey}%`;
    const shortPattern = `%${MEDIA_IMAGE_PREFIX}${shortKey}%`;
    const [convRow] = await db
      .select({ id: askConversations.id })
      .from(askConversations)
      .where(
        and(
          eq(askConversations.userId, user.id),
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
        ),
      )
      .limit(1);
    if (convRow) return;
  }

  throw new HttpError(403, `${label} access denied`);
}

mediaRoutes.get("/image/*", async (c) => {
  const { db, settings } = c.var.deps;
  const key = wildcardKey(c.req.path, "/api/media/image/");
  const exp = queryOptionalInt(c, "exp");
  const sig = c.req.query("sig") ?? null;

  let normalizedKey: string;
  try {
    normalizedKey = mediaKey(key);
  } catch {
    throw new HttpError(400, "Invalid image key");
  }

  if (!mediaSignatureOk(settings.secretKey, key, exp, sig)) {
    const auth = c.req.header("authorization");
    if (!auth) throw new HttpError(403, "Link expired or not signed");
    const user = await currentUser(c);
    await assertMediaObjectAccess(db, settings, user, normalizedKey, "Image");
  }

  const [data, contentType] = await getBytes(settings, normalizedKey);
  if (!data || !data.length) throw new HttpError(404, "Image not found");

  let resolvedType = (contentType || "image/jpeg").split(";", 1)[0]!.trim().toLowerCase();
  const headers: Record<string, string> = {
    "cache-control": "private, max-age=604800, immutable",
    "x-content-type-options": "nosniff",
  };
  if (!SAFE_RASTER_IMAGE_TYPES.has(resolvedType)) {
    headers["content-security-policy"] = "sandbox";
    resolvedType = "application/octet-stream";
  }
  headers["content-type"] = resolvedType;

  return new Response(new Uint8Array(data), { status: 200, headers });
});

mediaRoutes.get("/video/*", async (c) => {
  const { db, settings } = c.var.deps;
  const key = wildcardKey(c.req.path, "/api/media/video/");
  const exp = queryOptionalInt(c, "exp");
  const sig = c.req.query("sig") ?? null;
  const rangeHeader = c.req.header("range");

  let normalizedKey: string;
  try {
    normalizedKey = videoMediaKey(key);
  } catch {
    throw new HttpError(400, "Invalid video key");
  }

  if (!videoSignatureOk(settings.secretKey, key, exp, sig)) {
    const auth = c.req.header("authorization");
    if (!auth) throw new HttpError(403, "Video link expired or not signed");
    const user = await currentUser(c);
    await assertMediaObjectAccess(db, settings, user, normalizedKey, "Video");
  }

  const [totalSize, contentType] = await headVideoObject(settings, normalizedKey);
  if (!totalSize || totalSize <= 0) throw new HttpError(404, "Video not found");

  let resolvedType = (contentType || "video/mp4").split(";", 1)[0]!.trim().toLowerCase();
  if (!SAFE_VIDEO_TYPES.has(resolvedType)) resolvedType = "video/mp4";

  const baseHeaders: Record<string, string> = {
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=604800, immutable",
    "x-content-type-options": "nosniff",
    "content-type": resolvedType,
  };

  const parsed = parseByteRange(rangeHeader, totalSize);
  if (rangeHeader && parsed === null) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "content-range": `bytes */${totalSize}` },
    });
  }

  const [start, end] = parsed ?? [0, totalSize - 1];
  const stream = await openRangeStream(settings, normalizedKey, start, end, { kind: "video" });
  if (!stream) throw new HttpError(404, "Video not found");

  if (parsed !== null) {
    const length = end - start + 1;
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "content-range": `bytes ${start}-${end}/${totalSize}`,
        "content-length": String(length),
      },
    });
  }

  return new Response(stream, {
    status: 200,
    headers: {
      ...baseHeaders,
      "content-length": String(totalSize),
    },
  });
});

mediaRoutes.get("/config", async (c) => {
  await currentUser(c);
  const { db, settings, redis } = c.var.deps;
  const runtime = await getRuntimeSystemSettings(db, settings, redis());
  const maxBytes = resolveMaxAttachmentBytes({ maxAttachmentMb: runtime.max_attachment_mb });
  return c.json({
    max_attachment_bytes: maxBytes,
    max_attachment_mb: Math.round(maxBytes / (1024 * 1024)),
    max_attachments_per_message: MAX_ATTACHMENTS_PER_MESSAGE,
    chunk_size_bytes: UPLOAD_CHUNK_BYTES,
    direct_upload_threshold_bytes: DIRECT_UPLOAD_THRESHOLD_BYTES,
  });
});

const MEDIA_UPLOAD_LIMIT_MAX = 60;
const MEDIA_UPLOAD_PART_LIMIT_MAX = 300;
const MEDIA_UPLOAD_LIMIT_WINDOW = 60;

mediaRoutes.post("/upload", async (c) => {
  const { db, settings, redis } = c.var.deps;
  const user = await currentUser(c);
  const r = redis();
  const rlKey = `media_upload:user:${user.id}`;
  await rateLimit.check(r, rlKey, MEDIA_UPLOAD_LIMIT_MAX);
  await rateLimit.hit(r, rlKey, MEDIA_UPLOAD_LIMIT_WINDOW);
  const runtime = await getRuntimeSystemSettings(db, settings, r);
  const effectiveSettings = { ...settings, maxAttachmentMb: runtime.max_attachment_mb };
  const maxBytes = resolveMaxAttachmentBytes(effectiveSettings);
  const contentLen = Number(c.req.header("content-length") || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes + 2 * 1024 * 1024) {
    throw new HttpError(413, `附件大小超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    throw new HttpError(400, "请使用 multipart/form-data 上传附件文件");
  }
  const entry = form.get("file");
  if (!entry || typeof entry === "string") {
    throw new HttpError(400, "缺少附件文件字段 file");
  }
  const file = entry as File;
  if (file.size <= 0) {
    throw new HttpError(400, "附件内容不能为空");
  }
  if (file.size > maxBytes) {
    throw new HttpError(413, `附件大小超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  const buf = Buffer.from(await file.arrayBuffer());
  const attachment = await storeUploadedAttachment(effectiveSettings, user.id, {
    name: file.name || "attachment.bin",
    mime: file.type || null,
    data: buf,
  });
  const objKey = attachmentObjectKey(attachment.url);
  if (objKey) {
    await recordStorageObjectRefs(db, [{ objectKey: objKey, ownerUserId: user.id, refType: "upload", refId: attachment.id }]);
  }
  return c.json({ attachment }, 201);
});

mediaRoutes.post("/upload/init", async (c) => {
  const { db, settings, redis } = c.var.deps;
  const user = await currentUser(c);
  const r = redis();
  const rlKey = `media_upload_init:user:${user.id}`;
  await rateLimit.check(r, rlKey, MEDIA_UPLOAD_LIMIT_MAX);
  await rateLimit.hit(r, rlKey, MEDIA_UPLOAD_LIMIT_WINDOW);
  const body = await parseJsonObject(c);
  const name = typeof body.name === "string" && body.name.trim() ? body.name : "attachment.bin";
  const mime = typeof body.mime === "string" ? body.mime : null;
  const size = typeof body.size === "number" ? body.size : Number(body.size);
  const headBase64 = typeof body.head_base64 === "string" ? body.head_base64 : null;
  const partSize = typeof body.part_size === "number" ? body.part_size : null;
  const runtime = await getRuntimeSystemSettings(db, settings, r);
  const effectiveSettings = { ...settings, maxAttachmentMb: runtime.max_attachment_mb };
  const result = await initChunkedAttachmentUpload(effectiveSettings, r, user.id, {
    name,
    mime,
    size,
    headBase64,
    partSize,
  });
  return c.json(result, 201);
});

mediaRoutes.put("/upload/:uploadId/part/:partNumber", async (c) => {
  const { settings, redis } = c.var.deps;
  const user = await currentUser(c);
  const r = redis();
  const rlKey = `media_upload_part:user:${user.id}`;
  await rateLimit.check(r, rlKey, MEDIA_UPLOAD_PART_LIMIT_MAX);
  await rateLimit.hit(r, rlKey, MEDIA_UPLOAD_LIMIT_WINDOW);
  const uploadId = c.req.param("uploadId");
  const partNumber = Number(c.req.param("partNumber"));
  const contentLen = Number(c.req.header("content-length") || 0);
  if (Number.isFinite(contentLen) && contentLen > MAX_UPLOAD_PART_BYTES + 1024 * 1024) {
    throw new HttpError(413, "单个分片大小超过上限");
  }
  const raw = await c.req.arrayBuffer();
  const data = Buffer.from(raw);
  if (data.length > MAX_UPLOAD_PART_BYTES) {
    throw new HttpError(413, "单个分片大小超过上限");
  }
  const receipt = await uploadAttachmentPart(settings, redis(), user.id, uploadId, partNumber, data);
  return c.json(receipt, 200);
});

mediaRoutes.post("/upload/:uploadId/complete", async (c) => {
  const { db, settings, redis } = c.var.deps;
  const user = await currentUser(c);
  const uploadId = c.req.param("uploadId");
  const attachment = await completeChunkedAttachmentUpload(settings, redis(), user.id, uploadId);
  const objKey = attachmentObjectKey(attachment.url);
  if (objKey) {
    await recordStorageObjectRefs(db, [{ objectKey: objKey, ownerUserId: user.id, refType: "upload", refId: attachment.id }]);
  }
  return c.json({ attachment }, 201);
});

mediaRoutes.delete("/upload/:uploadId", async (c) => {
  const { settings, redis } = c.var.deps;
  const user = await currentUser(c);
  const uploadId = c.req.param("uploadId");
  const result = await abortChunkedAttachmentUpload(settings, redis(), user.id, uploadId);
  return c.json(result, 200);
});

async function handleServeFile(c: Context<AppEnv>, headOnly: boolean): Promise<Response> {
  const { db, settings } = c.var.deps;
  const key = wildcardKey(c.req.path, "/api/media/file/");
  const exp = queryOptionalInt(c, "exp");
  const sig = c.req.query("sig") ?? null;
  const rangeHeader = c.req.header("range");
  const wantDownload = c.req.query("download") === "1" || c.req.query("download") === "true";
  const rawDownloadName = c.req.query("name") ?? "";

  let normalizedKey: string;
  try {
    normalizedKey = fileMediaKey(key);
  } catch {
    throw new HttpError(400, "Invalid file key");
  }

  if (!fileSignatureOk(settings.secretKey, key, exp, sig)) {
    const auth = c.req.header("authorization");
    if (!auth) throw new HttpError(403, "File link expired or not signed");
    const user = await currentUser(c);
    await assertMediaObjectAccess(db, settings, user, normalizedKey, "File");
  }

  const [totalSize, rawContentType] = await headFileObject(settings, normalizedKey);
  if (totalSize === null || totalSize <= 0) throw new HttpError(404, "File not found");

  const baseType = (rawContentType || "application/octet-stream").split(";", 1)[0]!.trim().toLowerCase();
  const safeName = sanitizeDisplayName(rawDownloadName || normalizedKey.split("/").pop() || "attachment.bin");
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "attachment.bin";
  const encodedName = encodeURIComponent(safeName);

  let resolvedType = rawContentType || "application/octet-stream";
  const baseHeaders: Record<string, string> = {
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=604800, immutable",
    "x-content-type-options": "nosniff",
  };
  if (ACTIVE_SCRIPT_TYPES.has(baseType)) {
    // Prevent stored XSS from uploaded HTML/SVG/JS files while keeping text readable for previewers.
    baseHeaders["content-security-policy"] = "sandbox";
    resolvedType = wantDownload ? "application/octet-stream" : "text/plain; charset=utf-8";
  } else if (!SAFE_INLINE_FILE_TYPES.has(baseType)) {
    baseHeaders["content-security-policy"] = "sandbox";
  }
  baseHeaders["content-type"] = resolvedType;
  if (wantDownload) {
    baseHeaders["content-disposition"] = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`;
  } else {
    baseHeaders["content-disposition"] = `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`;
  }

  const parsed = parseByteRange(rangeHeader, totalSize);
  if (rangeHeader && parsed === null) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "content-range": `bytes */${totalSize}` },
    });
  }

  if (headOnly) {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "content-length": String(totalSize) },
    });
  }

  const [start, end] = parsed ?? [0, totalSize - 1];
  const stream = await openRangeStream(settings, normalizedKey, start, end, { kind: "file" });
  if (!stream) throw new HttpError(404, "File not found");

  if (parsed !== null) {
    const length = end - start + 1;
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "content-range": `bytes ${start}-${end}/${totalSize}`,
        "content-length": String(length),
      },
    });
  }

  return new Response(stream, {
    status: 200,
    headers: {
      ...baseHeaders,
      "content-length": String(totalSize),
    },
  });
}

mediaRoutes.get("/file/*", (c) => handleServeFile(c, false));
mediaRoutes.on("HEAD", "/file/*", (c) => handleServeFile(c, true));

const PUBLIC_MEDIA_ASSETS: Record<string, { key: string; contentType: string; filename: string }> = {
  "memento-promo-1080p.mp4": {
    key: "videos/public/memento-promo-1080p.mp4",
    contentType: "video/mp4",
    filename: "Memento_Promo_1080p.mp4",
  },
};

async function handleServePublicMedia(c: Context<AppEnv>, headOnly: boolean) {
  const { settings } = c.var.deps;
  const name = c.req.param("name") ?? "";
  const asset = Object.prototype.hasOwnProperty.call(PUBLIC_MEDIA_ASSETS, name) ? PUBLIC_MEDIA_ASSETS[name] : null;
  if (!asset) throw new HttpError(404, "Public media not found");

  const [totalSize, contentType] = await headVideoObject(settings, asset.key);
  if (!totalSize || totalSize <= 0) throw new HttpError(404, "Public media not found");

  const rangeHeader = c.req.header("range");
  let resolvedType = (contentType || asset.contentType).split(";", 1)[0]!.trim().toLowerCase();
  if (!SAFE_VIDEO_TYPES.has(resolvedType)) resolvedType = asset.contentType;

  const baseHeaders: Record<string, string> = {
    "accept-ranges": "bytes",
    "access-control-allow-origin": "*",
    "cache-control": "public, max-age=86400",
    "content-disposition": `inline; filename="${asset.filename}"`,
    "content-type": resolvedType,
    "x-content-type-options": "nosniff",
  };

  const parsed = parseByteRange(rangeHeader, totalSize);
  if (rangeHeader && parsed === null) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "content-range": `bytes */${totalSize}` },
    });
  }

  if (headOnly) {
    if (parsed !== null) {
      const [start, end] = parsed;
      return new Response(null, {
        status: 206,
        headers: {
          ...baseHeaders,
          "content-range": `bytes ${start}-${end}/${totalSize}`,
          "content-length": String(end - start + 1),
        },
      });
    }
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "content-length": String(totalSize) },
    });
  }

  const [start, end] = parsed ?? [0, totalSize - 1];
  const stream = await openRangeStream(settings, asset.key, start, end, { kind: "video" });
  if (!stream) throw new HttpError(404, "Public media not found");

  if (parsed !== null) {
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "content-range": `bytes ${start}-${end}/${totalSize}`,
        "content-length": String(end - start + 1),
      },
    });
  }

  return new Response(stream, {
    status: 200,
    headers: { ...baseHeaders, "content-length": String(totalSize) },
  });
}

mediaRoutes.get("/public/:name", (c) => handleServePublicMedia(c, false));
mediaRoutes.on("HEAD", "/public/:name", (c) => handleServePublicMedia(c, true));
