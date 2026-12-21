// General chat attachments (audio, video, documents, text/code, archives, images) stored under
// files/u/<userId>/... in object storage (S3/MinIO or local storageDir), materialized on devices
// under /tmp/memento_attachments/<conv>/<diskName>, and readable in AI/RAG modes.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

import { unzipSync } from "fflate";
import type { Redis } from "ioredis";

import type { UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import { HttpError } from "../http";
import { deviceHasFeature } from "./device-reports";
import {
  abortMultipartUpload,
  cleanupStaleLocalMultipartDirs,
  completeMultipartUpload,
  fileMediaKey,
  getBytes,
  guessMimeFromExt,
  headFileObject,
  MEDIA_FILE_PREFIX,
  readFileRange,
  signFileUrl,
  startMultipartUpload,
  uploadBytes,
  uploadMultipartPart,
  type MultipartBackend,
} from "./storage";
import { logServerDiagIfUnexpected } from "../diag-log";

export type ChatAttachmentKind = "image" | "audio" | "video" | "document" | "text" | "archive" | "file";

export interface ChatAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: ChatAttachmentKind;
  url: string;
  local_path?: string;
}

export interface AgentAttachmentDispatch {
  id: string;
  name: string;
  disk_name: string;
  mime: string;
  size: number;
  kind: ChatAttachmentKind;
  url: string;
}

export const DEFAULT_MAX_ATTACHMENT_MB = 500;
export const MAX_ATTACHMENT_BYTES = DEFAULT_MAX_ATTACHMENT_MB * 1024 * 1024; // 500 MiB default
export const UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MiB (exact S3/MinIO minimum part size; fast & resilient on 3 Mbps WAN tunnels)
export const MIN_UPLOAD_PART_BYTES = 5 * 1024 * 1024; // S3/MinIO minimum part size (except last part)
export const MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024; // Cap per-chunk memory & proxy payload
export const DIRECT_UPLOAD_THRESHOLD_BYTES = 5 * 1024 * 1024; // <= 5 MiB uses single-shot POST; > 5 MiB uses chunked resumable upload
export const UPLOAD_SESSION_TTL_SECONDS = 7200; // 2 hours
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

export function resolveMaxAttachmentBytes(settings?: Pick<Settings, "maxAttachmentMb"> | null): number {
  const mb = settings?.maxAttachmentMb;
  if (typeof mb === "number" && Number.isFinite(mb) && mb >= 1) {
    return Math.min(2048, Math.floor(mb)) * 1024 * 1024;
  }
  return MAX_ATTACHMENT_BYTES;
}
const MAX_AI_SINGLE_FILE_CHARS = 24_000;
const MAX_AI_TOTAL_CHARS = 48_000;
const MAX_OFFICE_RAW_BYTES = 15 * 1024 * 1024;
const MAX_OFFICE_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_OFFICE_TOTAL_UNZIP_BYTES = 20 * 1024 * 1024;

const ATT_PATH_RE =
  /^(?:\/tmp\/memento_attachments|\/data2\/memento\/attachments)\/([A-Za-z0-9_-]{1,80})\/(att_[A-Za-z0-9_.-]{1,96})$/i;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg", "ico"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "wma", "amr", "aiff", "aif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "mkv", "avi", "ogv", "flv"]);
const DOCUMENT_EXTS = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "rtf", "odt", "ods", "odp", "key", "pages", "numbers", "epub"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const TEXT_EXTS = new Set([
  "txt", "log", "md", "markdown", "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "conf", "cfg", "env",
  "xml", "html", "htm", "css", "scss", "less", "sql", "graphql", "gql", "srt", "vtt",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "swift",
  "c", "cc", "cpp", "cxx", "h", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1", "bat", "cmd", "dockerfile", "makefile", "r", "lua",
]);
const ALLOWED_KINDS = new Set<ChatAttachmentKind>(["image", "audio", "video", "document", "text", "archive", "file"]);

/** Strip path components, control chars and clamp length while preserving Chinese/Unicode display names. */
export function sanitizeDisplayName(raw: string | null | undefined, fallback = "attachment.bin"): string {
  const base = String(raw ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .replace(/^.*[/\\]/, "")
    .replace(/\s+/g, " ")
    .trim();
  const safe = base.replace(/^\.+/, "").trim();
  if (!safe) return fallback;
  if (safe.length <= 160) return safe;
  const dot = safe.lastIndexOf(".");
  if (dot > 0 && safe.length - dot <= 16) {
    const ext = safe.slice(dot);
    return `${safe.slice(0, 160 - ext.length)}${ext}`;
  }
  return safe.slice(0, 160);
}

/** Extract normalized lowercase extension without leading dot (empty string if none or unsafe). */
export function safeExtOf(filename: string): string {
  const raw = extname(filename || "").toLowerCase().replace(/^\./, "");
  return /^[a-z0-9]{1,10}$/.test(raw) ? raw : "";
}

/** Detect authoritative MIME by magic bytes when unambiguous. */
function sniffMagicMime(head: Buffer): { mime: string; ext?: string } | null {
  if (head.length < 4) return null;
  if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return { mime: "application/pdf", ext: "pdf" }; // %PDF
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (head.subarray(0, 4).toString("ascii") === "GIF8") return { mime: "image/gif", ext: "gif" };
  if (head.length >= 12 && head.subarray(0, 4).toString("ascii") === "RIFF") {
    const fourcc = head.subarray(8, 12).toString("ascii");
    if (fourcc === "WEBP") return { mime: "image/webp", ext: "webp" };
    if (fourcc === "WAVE") return { mime: "audio/wav", ext: "wav" };
    if (fourcc === "AVI ") return { mime: "video/x-msvideo", ext: "avi" };
  }
  if (head.subarray(0, 4).toString("ascii") === "fLaC") return { mime: "audio/flac", ext: "flac" };
  if (head.subarray(0, 4).toString("ascii") === "OggS") return { mime: "audio/ogg", ext: "ogg" };
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return { mime: "audio/mpeg", ext: "mp3" }; // ID3
  if (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0 && (head[1]! & 0x06) !== 0x00) return { mime: "audio/mpeg", ext: "mp3" };
  if (head.length >= 12 && head.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = head.subarray(8, 12).toString("ascii");
    if (brand === "M4A " || brand === "M4B ") return { mime: "audio/mp4", ext: "m4a" };
    if (brand === "qt  ") return { mime: "video/quicktime", ext: "mov" };
    return { mime: "video/mp4", ext: "mp4" };
  }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { mime: "video/webm", ext: "webm" };
  if (head[0] === 0x1f && head[1] === 0x8b) return { mime: "application/gzip", ext: "gz" };
  if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)) {
    return { mime: "application/zip", ext: "zip" };
  }
  return null;
}

/** Check whether a buffer looks like UTF-8 text without embedded NUL bytes. */
export function looksLikeUtf8Text(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (!sample.length) return false;
  let weird = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]!;
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) weird++;
  }
  return weird / sample.length < 0.05;
}

/** Validate and classify an uploaded file using extension, declared MIME and file header magic bytes. */
export function classifyAttachment(
  filename: string,
  declaredMime?: string | null,
  data?: Buffer,
): { mime: string; kind: ChatAttachmentKind; ext: string } {
  const cleanName = sanitizeDisplayName(filename);
  const extFromName = safeExtOf(cleanName);
  const declared = String(declaredMime ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  const magic = data ? sniffMagicMime(data.subarray(0, 32)) : null;

  let ext = extFromName;
  let mime = ext ? guessMimeFromExt(`a.${ext}`, "") : "";

  // Office OpenXML files are ZIP containers; preserve the Office extension & MIME rather than downgrading to application/zip.
  const isZipContainerDoc = ext === "docx" || ext === "xlsx" || ext === "pptx" || ext === "odt" || ext === "ods" || ext === "odp" || ext === "epub";
  // WebM container can carry audio-only recordings (audio/webm, e.g. MediaRecorder)
  const isWebmAudio = (ext === "webm" || magic?.ext === "webm") && declared.startsWith("audio/");

  if (isWebmAudio) {
    mime = "audio/webm";
    ext = ext || "webm";
  } else if (magic && !(isZipContainerDoc && magic.mime === "application/zip")) {
    // Allow m4a declared as audio/mp4 or video/mp4 when extension says m4a
    if (ext === "m4a" && magic.mime === "video/mp4") {
      mime = "audio/mp4";
    } else if (!mime || mime === "application/octet-stream") {
      mime = magic.mime;
      if (!ext && magic.ext) ext = magic.ext;
    } else if (ext === "mkv" && magic.mime === "video/webm") {
      mime = "video/x-matroska";
    }
  }

  if (!mime && declared && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(declared) && declared !== "application/octet-stream") {
    mime = declared;
  }
  if (!mime && data && looksLikeUtf8Text(data)) {
    mime = "text/plain; charset=utf-8";
    if (!ext) ext = "txt";
  }
  if (!mime) mime = "application/octet-stream";

  const baseMime = mime.split(";", 1)[0]!.trim().toLowerCase();
  let kind: ChatAttachmentKind = "file";
  if (IMAGE_EXTS.has(ext) || baseMime.startsWith("image/")) kind = "image";
  else if (AUDIO_EXTS.has(ext) || baseMime.startsWith("audio/")) kind = "audio";
  else if (VIDEO_EXTS.has(ext) || baseMime.startsWith("video/")) kind = "video";
  else if (DOCUMENT_EXTS.has(ext) || baseMime === "application/pdf" || baseMime.includes("officedocument") || baseMime.includes("msword") || baseMime.includes("ms-excel") || baseMime.includes("ms-powerpoint")) kind = "document";
  else if (ARCHIVE_EXTS.has(ext) || baseMime === "application/zip" || baseMime === "application/gzip" || baseMime === "application/x-tar" || baseMime.includes("compressed")) kind = "archive";
  else if (TEXT_EXTS.has(ext) || baseMime.startsWith("text/") || baseMime === "application/json" || baseMime === "application/xml" || baseMime === "application/yaml" || baseMime === "application/sql") kind = "text";
  else if (data && looksLikeUtf8Text(data)) kind = "text";

  return { mime, kind, ext: ext || "bin" };
}

/** Build a safe, collision-resistant ASCII disk name preserving the file's original extension. */
export function buildDiskFileName(rawName: string, tag: string, index: number): string {
  const clean = sanitizeDisplayName(rawName, `file_${index + 1}.bin`);
  const ext = safeExtOf(clean) || "bin";
  const stem = clean.slice(0, clean.length - (safeExtOf(clean) ? safeExtOf(clean).length + 1 : 0));
  const asciiSlug = stem
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  const core = asciiSlug ? `att_${tag}_${index + 1}_${asciiSlug}` : `att_${tag}_${index + 1}`;
  return `${core}.${ext}`;
}

export function agentAttachmentPath(convId: string, diskName: string): string {
  return `/tmp/memento_attachments/${convId}/${diskName}`;
}

export function chatAttachmentRefKey(userId: string, path: string): string | null {
  const m = ATT_PATH_RE.exec(path || "");
  return m ? `chat-attachments/${userId}/${m[1]}/${m[2]!.toLowerCase()}.ref` : null;
}

export async function storeUploadedAttachment(
  settings: Settings,
  userId: string,
  opts: { name: string; mime?: string | null; data: Buffer },
): Promise<ChatAttachment> {
  if (!opts.data || opts.data.length === 0) {
    throw new HttpError(400, "附件内容不能为空");
  }
  const maxBytes = resolveMaxAttachmentBytes(settings);
  if (opts.data.length > maxBytes) {
    throw new HttpError(413, `附件大小超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  const displayName = sanitizeDisplayName(opts.name);
  const { mime, kind, ext } = classifyAttachment(displayName, opts.mime, opts.data);
  const safeUid = String(userId || "anon").replace(/[^A-Za-z0-9_-]/g, "") || "anon";
  const id = randomUUID().replaceAll("-", "").slice(0, 16);
  const digest = createHash("sha256").update(opts.data).digest("hex").slice(0, 8);
  const key = `files/u/${safeUid}/${digest.slice(0, 2)}/${id}_${digest}.${ext}`;
  const stored = await uploadBytes(settings, key, opts.data, mime);
  if (!stored) {
    throw new HttpError(503, "附件存储服务暂不可用，请稍后重试");
  }
  const rawUrl = `${MEDIA_FILE_PREFIX}${key}`;
  const signedUrl = settings.secretKey ? signFileUrl(rawUrl, settings.secretKey) : rawUrl;
  return {
    id,
    name: displayName,
    mime,
    size: opts.data.length,
    kind,
    url: signedUrl,
  };
}

// ---------------------------------------------------------------------------
// Multi-replica safe chunked / multipart attachment upload
// ---------------------------------------------------------------------------

interface MultipartUploadSession {
  sessionId: string;
  userId: string;
  key: string;
  backend: MultipartBackend;
  uploadId: string;
  id: string;
  name: string;
  mime: string;
  kind: ChatAttachmentKind;
  ext: string;
  totalSize: number;
  partSize: number;
  totalParts: number;
  createdAt: number;
}

interface PartReceipt {
  etag: string;
  size: number;
}

const SAFE_SESSION_ID_RE = /^[a-f0-9]{16,64}$/i;
const MAX_MEMORY_UPLOAD_SESSIONS = 256;
const memoryUploadSessions = new Map<string, { session: MultipartUploadSession; parts: Map<number, PartReceipt> }>();
let lastMultipartSweepAt = 0;

function redisSessionKey(sessionId: string): string {
  return `memento:att_upload:${sessionId}`;
}

function redisPartsKey(sessionId: string): string {
  return `memento:att_upload:${sessionId}:parts`;
}

function localSessionDir(settings: Settings): string | null {
  if (!settings.storageDir) return null;
  return resolve(settings.storageDir, ".multipart", "sessions");
}

function assertValidSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new HttpError(400, "无效的上传会话编号");
  }
}

async function saveUploadSession(
  settings: Settings,
  redis: Redis | null,
  session: MultipartUploadSession,
): Promise<void> {
  if (redis) {
    await redis.set(redisSessionKey(session.sessionId), JSON.stringify(session), "EX", UPLOAD_SESSION_TTL_SECONDS);
    return;
  }
  const dir = localSessionDir(settings);
  if (dir) {
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, `${session.sessionId}.json`), JSON.stringify(session), "utf8");
    return;
  }
  const cutoff = Date.now() - UPLOAD_SESSION_TTL_SECONDS * 1000;
  for (const [k, v] of memoryUploadSessions.entries()) {
    if (v.session.createdAt < cutoff) memoryUploadSessions.delete(k);
  }
  memoryUploadSessions.delete(session.sessionId);
  memoryUploadSessions.set(session.sessionId, { session, parts: new Map() });
  while (memoryUploadSessions.size > MAX_MEMORY_UPLOAD_SESSIONS) {
    const oldest = memoryUploadSessions.keys().next().value;
    if (oldest === undefined) break;
    memoryUploadSessions.delete(oldest);
  }
}

async function loadUploadSession(
  settings: Settings,
  redis: Redis | null,
  sessionId: string,
): Promise<MultipartUploadSession | null> {
  assertValidSessionId(sessionId);
  if (redis) {
    const raw = await redis.get(redisSessionKey(sessionId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as MultipartUploadSession;
    } catch {
      return null;
    }
  }
  const dir = localSessionDir(settings);
  if (dir) {
    try {
      const raw = await readFile(resolve(dir, `${sessionId}.json`), "utf8");
      const parsed = JSON.parse(raw) as MultipartUploadSession;
      if (Date.now() - parsed.createdAt > UPLOAD_SESSION_TTL_SECONDS * 1000) return null;
      return parsed;
    } catch {
      return null;
    }
  }
  const entry = memoryUploadSessions.get(sessionId);
  if (!entry) return null;
  if (Date.now() - entry.session.createdAt > UPLOAD_SESSION_TTL_SECONDS * 1000) {
    memoryUploadSessions.delete(sessionId);
    return null;
  }
  return entry.session;
}

async function recordUploadPartReceipt(
  settings: Settings,
  redis: Redis | null,
  sessionId: string,
  partNumber: number,
  receipt: PartReceipt,
): Promise<void> {
  if (redis) {
    await redis.hset(redisPartsKey(sessionId), String(partNumber), JSON.stringify(receipt));
    await redis.expire(redisPartsKey(sessionId), UPLOAD_SESSION_TTL_SECONDS);
    await redis.expire(redisSessionKey(sessionId), UPLOAD_SESSION_TTL_SECONDS);
    return;
  }
  const dir = localSessionDir(settings);
  if (dir) {
    await mkdir(dir, { recursive: true });
    await writeFile(resolve(dir, `${sessionId}.part-${partNumber}.json`), JSON.stringify(receipt), "utf8");
    return;
  }
  memoryUploadSessions.get(sessionId)?.parts.set(partNumber, receipt);
}

async function loadUploadPartReceipts(
  settings: Settings,
  redis: Redis | null,
  sessionId: string,
): Promise<Map<number, PartReceipt>> {
  const out = new Map<number, PartReceipt>();
  if (redis) {
    const all = await redis.hgetall(redisPartsKey(sessionId));
    for (const [k, v] of Object.entries(all)) {
      const num = Number(k);
      if (!Number.isInteger(num) || num < 1) continue;
      try {
        const parsed = JSON.parse(v) as PartReceipt;
        if (parsed && typeof parsed.etag === "string" && typeof parsed.size === "number") {
          out.set(num, parsed);
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("chat-attachments.loadUploadPartReceipts.L419", diagErr, undefined, { ignoreSyntaxError: true });
      }
    }
    return out;
  }
  const dir = localSessionDir(settings);
  if (dir) {
    try {
      const prefix = `${sessionId}.part-`;
      const entries = await readdir(dir);
      for (const name of entries) {
        if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
        const num = Number(name.slice(prefix.length, -".json".length));
        if (!Number.isInteger(num) || num < 1) continue;
        try {
          const parsed = JSON.parse(await readFile(resolve(dir, name), "utf8")) as PartReceipt;
          if (parsed && typeof parsed.etag === "string" && typeof parsed.size === "number") {
            out.set(num, parsed);
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("chat-attachments.loadUploadPartReceipts.L439", diagErr, undefined, { ignoreSyntaxError: true });
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("chat-attachments.loadUploadPartReceipts.L443", diagErr, undefined, { ignoreSyntaxError: true });
    }
    return out;
  }
  const entry = memoryUploadSessions.get(sessionId);
  if (entry) {
    for (const [k, v] of entry.parts.entries()) out.set(k, v);
  }
  return out;
}

async function deleteUploadSessionMeta(
  settings: Settings,
  redis: Redis | null,
  sessionId: string,
): Promise<void> {
  if (redis) {
    await redis.del(redisSessionKey(sessionId), redisPartsKey(sessionId)).catch((diagErr) => { logServerDiagIfUnexpected("chat-attachments.deleteUploadSessionMeta.L461", diagErr); });
    return;
  }
  const dir = localSessionDir(settings);
  if (dir) {
    await rm(resolve(dir, `${sessionId}.json`), { force: true }).catch((diagErr) => { logServerDiagIfUnexpected("chat-attachments.deleteUploadSessionMeta.L466", diagErr); });
    try {
      const prefix = `${sessionId}.part-`;
      const entries = await readdir(dir);
      await Promise.all(
        entries
          .filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
          .map((name) => rm(resolve(dir, name), { force: true }).catch((diagErr) => { logServerDiagIfUnexpected("chat-attachments.deleteUploadSessionMeta.L473", diagErr); })),
      );
    } catch (diagErr) {
      logServerDiagIfUnexpected("chat-attachments.deleteUploadSessionMeta.L475", diagErr);
    }
    return;
  }
  memoryUploadSessions.delete(sessionId);
}

export async function initChunkedAttachmentUpload(
  settings: Settings,
  redis: Redis | null,
  userId: string,
  opts: {
    name: string;
    mime?: string | null;
    size: number;
    headBase64?: string | null;
    partSize?: number | null;
  },
): Promise<{
  upload_id: string;
  part_size: number;
  total_parts: number;
  expires_in: number;
}> {
  if (settings.storageDir && Date.now() - lastMultipartSweepAt > 30 * 60_000) {
    lastMultipartSweepAt = Date.now();
    void cleanupStaleLocalMultipartDirs(settings).catch((diagErr) => { logServerDiagIfUnexpected("chat-attachments.initChunkedAttachmentUpload.L502", diagErr); });
  }
  const size = Math.floor(Number(opts.size));
  if (!Number.isFinite(size) || size <= 0) {
    throw new HttpError(400, "附件大小必须大于 0");
  }
  const maxBytes = resolveMaxAttachmentBytes(settings);
  if (size > maxBytes) {
    throw new HttpError(413, `附件大小超过上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MB）`);
  }
  const requestedPart = typeof opts.partSize === "number" && Number.isFinite(opts.partSize) ? Math.floor(opts.partSize) : UPLOAD_CHUNK_BYTES;
  // Clamp part size into [5 MiB, 16 MiB] (unless local mode uses a smaller test override only when total fits)
  const partSize = Math.max(MIN_UPLOAD_PART_BYTES, Math.min(MAX_UPLOAD_PART_BYTES, requestedPart));
  const totalParts = Math.ceil(size / partSize);
  if (totalParts > 10_000) {
    throw new HttpError(400, "附件分片数量超过上限");
  }
  let headBytes: Buffer | undefined;
  if (typeof opts.headBase64 === "string" && opts.headBase64.trim()) {
    try {
      headBytes = Buffer.from(opts.headBase64.trim(), "base64").subarray(0, 128);
    } catch {
      headBytes = undefined;
    }
  }
  const displayName = sanitizeDisplayName(opts.name);
  const { mime, kind, ext } = classifyAttachment(displayName, opts.mime, headBytes);
  const safeUid = String(userId || "anon").replace(/[^A-Za-z0-9_-]/g, "") || "anon";
  const id = randomUUID().replaceAll("-", "").slice(0, 16);
  const tag = randomUUID().replaceAll("-", "").slice(0, 8);
  const key = `files/u/${safeUid}/${id.slice(0, 2)}/${id}_${tag}.${ext}`;

  const started = await startMultipartUpload(settings, key, mime);
  if (!started) {
    throw new HttpError(503, "附件分片存储服务暂不可用，请稍后重试");
  }
  const sessionId = randomUUID().replaceAll("-", "");
  const session: MultipartUploadSession = {
    sessionId,
    userId,
    key,
    backend: started.backend,
    uploadId: started.uploadId,
    id,
    name: displayName,
    mime,
    kind,
    ext,
    totalSize: size,
    partSize,
    totalParts,
    createdAt: Date.now(),
  };
  await saveUploadSession(settings, redis, session);
  return {
    upload_id: sessionId,
    part_size: partSize,
    total_parts: totalParts,
    expires_in: UPLOAD_SESSION_TTL_SECONDS,
  };
}

export async function uploadAttachmentPart(
  settings: Settings,
  redis: Redis | null,
  userId: string,
  sessionId: string,
  partNumber: number,
  data: Buffer,
): Promise<{ part_number: number; size: number; etag: string }> {
  const session = await loadUploadSession(settings, redis, sessionId);
  if (!session) {
    throw new HttpError(404, "上传会话不存在或已过期，请重新上传");
  }
  if (session.userId !== userId) {
    throw new HttpError(403, "无权操作该上传会话");
  }
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.totalParts) {
    throw new HttpError(400, `分片序号越界（应为 1..${session.totalParts}）`);
  }
  const expectedSize =
    partNumber < session.totalParts
      ? session.partSize
      : session.totalSize - session.partSize * (session.totalParts - 1);
  if (!data || data.length !== expectedSize) {
    throw new HttpError(400, `分片 #${partNumber} 大小不匹配（期望 ${expectedSize} 字节，实际 ${data?.length ?? 0} 字节）`);
  }
  const uploaded = await uploadMultipartPart(settings, session.backend, session.key, session.uploadId, partNumber, data);
  if (!uploaded) {
    throw new HttpError(503, `分片 #${partNumber} 写入存储失败，请重试`);
  }
  await recordUploadPartReceipt(settings, redis, sessionId, partNumber, uploaded);
  return {
    part_number: partNumber,
    size: uploaded.size,
    etag: uploaded.etag,
  };
}

export async function completeChunkedAttachmentUpload(
  settings: Settings,
  redis: Redis | null,
  userId: string,
  sessionId: string,
): Promise<ChatAttachment> {
  const session = await loadUploadSession(settings, redis, sessionId);
  if (!session) {
    throw new HttpError(404, "上传会话不存在或已过期，请重新上传");
  }
  if (session.userId !== userId) {
    throw new HttpError(403, "无权操作该上传会话");
  }
  const receipts = await loadUploadPartReceipts(settings, redis, sessionId);
  const missing: number[] = [];
  const parts: Array<{ partNumber: number; etag: string }> = [];
  let sumBytes = 0;
  for (let i = 1; i <= session.totalParts; i++) {
    const rec = receipts.get(i);
    if (!rec) {
      missing.push(i);
    } else {
      sumBytes += rec.size;
      parts.push({ partNumber: i, etag: rec.etag });
    }
  }
  if (missing.length > 0) {
    throw new HttpError(400, `仍有未完成的分片：${missing.slice(0, 10).join(", ")}`);
  }
  if (sumBytes !== session.totalSize) {
    throw new HttpError(400, `分片总大小校验失败（期望 ${session.totalSize} 字节，实际 ${sumBytes} 字节）`);
  }
  const ok = await completeMultipartUpload(
    settings,
    session.backend,
    session.key,
    session.uploadId,
    session.mime,
    parts,
  );
  if (!ok) {
    throw new HttpError(503, "合并附件分片失败，请重试");
  }
  await deleteUploadSessionMeta(settings, redis, sessionId);
  const rawUrl = `${MEDIA_FILE_PREFIX}${session.key}`;
  const signedUrl = settings.secretKey ? signFileUrl(rawUrl, settings.secretKey) : rawUrl;
  return {
    id: session.id,
    name: session.name,
    mime: session.mime,
    size: session.totalSize,
    kind: session.kind,
    url: signedUrl,
  };
}

export async function abortChunkedAttachmentUpload(
  settings: Settings,
  redis: Redis | null,
  userId: string,
  sessionId: string,
): Promise<{ aborted: boolean }> {
  const session = await loadUploadSession(settings, redis, sessionId);
  if (!session) return { aborted: false };
  if (session.userId !== userId) {
    throw new HttpError(403, "无权操作该上传会话");
  }
  await abortMultipartUpload(settings, session.backend, session.key, session.uploadId);
  await deleteUploadSessionMeta(settings, redis, sessionId);
  return { aborted: true };
}

/** Strip query signatures and validate ownership of client-supplied attachments before persisting or running. */
export function normalizeTurnAttachments(raw: unknown, userId: string, maxBytes = MAX_ATTACHMENT_BYTES): ChatAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const safeUid = String(userId || "").replace(/[^A-Za-z0-9_-]/g, "");
  const out: ChatAttachment[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!rawUrl.startsWith(MEDIA_FILE_PREFIX)) continue;
    const cleanPath = rawUrl.split("?", 1)[0]!;
    let normalizedKey: string;
    try {
      normalizedKey = fileMediaKey(cleanPath.slice(MEDIA_FILE_PREFIX.length));
    } catch {
      continue;
    }
    const parts = normalizedKey.split("/");
    // Enforce user ownership on user-scoped keys so one user cannot reference another user's uploaded file.
    if (parts.length >= 4 && parts[1] === "u" && safeUid && parts[2] !== safeUid) continue;
    if (seen.has(normalizedKey)) continue;
    seen.add(normalizedKey);
    const name = sanitizeDisplayName(typeof rec.name === "string" ? rec.name : normalizedKey.split("/").pop());
    const classified = classifyAttachment(name, typeof rec.mime === "string" ? rec.mime : undefined);
    const rawKind = typeof rec.kind === "string" ? (rec.kind as ChatAttachmentKind) : classified.kind;
    const kind: ChatAttachmentKind = ALLOWED_KINDS.has(rawKind) ? rawKind : classified.kind;
    const sizeNum = typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0 ? Math.min(Math.floor(rec.size), maxBytes) : 0;
    const id = typeof rec.id === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(rec.id) ? rec.id : randomUUID().replaceAll("-", "").slice(0, 16);
    const localPath = typeof rec.local_path === "string" && ATT_PATH_RE.test(rec.local_path) ? rec.local_path : undefined;
    out.push({
      id,
      name,
      mime: classified.mime,
      size: sizeNum,
      kind,
      url: `${MEDIA_FILE_PREFIX}${normalizedKey}`,
      ...(localPath ? { local_path: localPath } : {}),
    });
  }
  return out;
}

/** Sign every attachment's `/api/media/file/...` URL for API responses. */
export function signTurnAttachments(attachments: unknown, secretKey?: string): ChatAttachment[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out: ChatAttachment[] = [];
  for (const item of attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!rawUrl) continue;
    const url = secretKey && rawUrl.startsWith(MEDIA_FILE_PREFIX) ? signFileUrl(rawUrl, secretKey) : rawUrl;
    out.push({
      id: typeof rec.id === "string" && rec.id ? rec.id : `att_${out.length + 1}`,
      name: sanitizeDisplayName(typeof rec.name === "string" ? rec.name : "attachment"),
      mime: typeof rec.mime === "string" && rec.mime ? rec.mime : "application/octet-stream",
      size: typeof rec.size === "number" && Number.isFinite(rec.size) ? rec.size : 0,
      kind: ALLOWED_KINDS.has(rec.kind as ChatAttachmentKind) ? (rec.kind as ChatAttachmentKind) : "file",
      url,
      ...(typeof rec.local_path === "string" && rec.local_path ? { local_path: rec.local_path } : {}),
    });
  }
  return out;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "未知大小";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function kindLabelZh(kind: ChatAttachmentKind): string {
  switch (kind) {
    case "audio":
      return "音频";
    case "video":
      return "视频";
    case "document":
      return "文档";
    case "text":
      return "文本/代码";
    case "archive":
      return "压缩包";
    case "image":
      return "图片";
    default:
      return "文件";
  }
}

function agentTipForKind(kind: ChatAttachmentKind): string {
  switch (kind) {
    case "audio":
      return "这是音频文件，你可以用多模态读取工具或本机工具（如 ffprobe / ffmpeg / whisper / 语音转写脚本）分析或转写该音频。";
    case "video":
      return "这是视频文件，你可以用多模态读取工具或本机工具（如 ffprobe / ffmpeg 抽帧或提取音轨）分析该视频。";
    case "document":
      return "这是文档文件，你可以直接使用文件读取工具（如 Read / view_file）或脚本（PDF / Office 解析）读取其完整内容。";
    case "text":
      return "这是文本/代码文件，你可以直接使用 Read / view_file 读取并分析其内容。";
    case "archive":
      return "这是压缩包文件，你可以在临时目录列出或解压查看其中的内容。";
    default:
      return "你可以直接读取或用本机工具检查该文件。";
  }
}

/**
 * Prepare attachments for a remote device agent run:
 * - Assigns safe collision-free disk names under `/tmp/memento_attachments/<convId>/<diskName>`
 * - Writes lightweight `.ref` pointers in storage so the workbench can stream `/tmp/memento_attachments/...` from any replica
 * - Emits signed download specs for the daemon to materialize locally
 * - Builds the prompt preamble (with inline text fallback when the target daemon is older than `chat_attachments`)
 */
export async function prepareAgentAttachments(
  settings: Settings,
  user: UserRow,
  convId: string,
  deviceKeys: string | readonly (string | null | undefined)[] | null | undefined,
  attachments: ChatAttachment[],
): Promise<{ dispatch: AgentAttachmentDispatch[]; paths: string[]; updated: ChatAttachment[]; note: string }> {
  if (!attachments.length) return { dispatch: [], paths: [], updated: [], note: "" };
  const tag = `${Math.floor(Date.now() / 1000).toString(16)}${randomUUID().replaceAll("-", "").slice(0, 4)}`;
  const keyList = Array.isArray(deviceKeys) ? deviceKeys : [deviceKeys];
  const supportsAttachments = keyList.some((k) => Boolean(k && deviceHasFeature(k, "chat_attachments", user, settings)));

  const dispatch: AgentAttachmentDispatch[] = [];
  const paths: string[] = [];
  const updated: ChatAttachment[] = [];
  const noteParts: string[] = [];

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    const diskName = buildDiskFileName(att.name, tag, i);
    const localPath = agentAttachmentPath(convId, diskName);
    const cleanPath = att.url.split("?", 1)[0]!;
    const storageKey = fileMediaKey(cleanPath.slice(MEDIA_FILE_PREFIX.length));
    const signedUrl = settings.secretKey ? signFileUrl(cleanPath, settings.secretKey) : cleanPath;

    // Lightweight pointer so /api/devices/:id/files/stream?path=/tmp/memento_attachments/... resolves on any replica without duplicating file bytes.
    const refKey = chatAttachmentRefKey(user.id, localPath);
    if (refKey) {
      const refPayload = JSON.stringify({ key: storageKey, mime: att.mime, name: att.name });
      await uploadBytes(settings, refKey, Buffer.from(refPayload, "utf8"), "application/json").catch(() => null);
    }

    dispatch.push({
      id: att.id,
      name: att.name,
      disk_name: diskName,
      mime: att.mime,
      size: att.size,
      kind: att.kind,
      url: signedUrl,
    });
    paths.push(localPath);
    updated.push({ ...att, local_path: localPath });

    const header = `【用户上传了附件 #${i + 1}（${kindLabelZh(att.kind)}）】\n文件名: ${att.name} (${formatByteSize(att.size)}, ${att.mime})\n本地文件路径: ${localPath}\n提示: ${agentTipForKind(att.kind)}`;
    if (!supportsAttachments) {
      // Fallback for older daemons: extract readable text/Office content inline when possible, else explain upgrade.
      const inlineText = await extractSingleAttachmentText(settings, user.id, att, 12_000).catch(() => null);
      if (inlineText) {
        noteParts.push(`${header}\n注意: 目标设备客户端版本较旧，已附带提取后的文本内容：\n\`\`\`\n${inlineText}\n\`\`\``);
      } else {
        noteParts.push(`${header}\n注意: 目标设备 Memento 客户端版本较旧，若本地路径不存在，请提示用户升级桌面端到最新版以自动同步附件文件。`);
      }
    } else {
      noteParts.push(header);
    }
  }

  return {
    dispatch,
    paths,
    updated,
    note: noteParts.join("\n\n"),
  };
}

async function resolveChatAttachmentRef(
  settings: Settings,
  userId: string,
  path: string,
): Promise<{ key: string; mime?: string; name: string } | null> {
  const refKey = chatAttachmentRefKey(userId, path);
  if (!refKey) return null;
  const [refBuf] = await getBytes(settings, refKey);
  if (!refBuf || !refBuf.length) return null;
  let ref: { key?: string; mime?: string; name?: string };
  try {
    ref = JSON.parse(refBuf.toString("utf8")) as { key?: string; mime?: string; name?: string };
  } catch {
    return null;
  }
  if (!ref.key) return null;
  let normalizedKey: string;
  try {
    normalizedKey = fileMediaKey(ref.key);
  } catch {
    return null;
  }
  const safeUid = String(userId || "").replace(/[^A-Za-z0-9_-]/g, "");
  const parts = normalizedKey.split("/");
  if (parts.length >= 4 && parts[1] === "u" && safeUid && parts[2] !== safeUid) return null;
  return {
    key: normalizedKey,
    mime: ref.mime,
    name: sanitizeDisplayName(ref.name || path.split("/").pop()),
  };
}

/** Resolve `/tmp/memento_attachments/<conv>/<diskName>` metadata (0 file bytes read) for locate/HEAD/range streaming. */
export async function headChatAttachment(
  settings: Settings,
  userId: string,
  rawCleanPath: string,
): Promise<{ key: string; size: number; contentType: string; name: string } | null> {
  const ref = await resolveChatAttachmentRef(settings, userId, rawCleanPath);
  if (!ref) return null;
  const [size, ctype] = await headFileObject(settings, ref.key);
  if (size === null || size <= 0) return null;
  const contentType = ref.mime || ctype || guessMimeFromExt(ref.key, "application/octet-stream");
  return { key: ref.key, size, contentType, name: ref.name };
}

/** Resolve `/tmp/memento_attachments/<conv>/<diskName>` back to the stored file bytes & MIME for workbench preview. */
export async function loadChatAttachment(
  settings: Settings,
  userId: string,
  path: string,
): Promise<{ data: Buffer; contentType: string; name: string; storageKey: string } | null> {
  const ref = await resolveChatAttachmentRef(settings, userId, path);
  if (!ref) return null;
  const [data, ctype] = await getBytes(settings, ref.key);
  if (!data || !data.length) return null;
  const resolvedType = ref.mime || ctype || guessMimeFromExt(ref.key, "application/octet-stream");
  return { data, contentType: resolvedType, name: ref.name, storageKey: ref.key };
}

// ---------------------------------------------------------------------------
// Text extraction for AI Orchestrator / RAG modes (plain text + OOXML via fflate)
// ---------------------------------------------------------------------------

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)));
}

function xmlToPlainText(xml: string): string {
  const withBreaks = xml
    .replace(/<\/(?:w:p|a:p|p|tr|row|br|w:br|a:br)>/gi, "\n")
    .replace(/<\/(?:w:tc|td|th|c)>/gi, "\t")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(withBreaks)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safeUnzipOoxml(buf: Buffer, entryFilter: (name: string) => boolean): Record<string, Uint8Array> | null {
  if (buf.length > MAX_OFFICE_RAW_BYTES) return null;
  let total = 0;
  try {
    return unzipSync(new Uint8Array(buf), {
      filter(file) {
        if (!entryFilter(file.name)) return false;
        if (file.originalSize > MAX_OFFICE_ENTRY_BYTES) return false;
        total += file.originalSize;
        return total <= MAX_OFFICE_TOTAL_UNZIP_BYTES;
      },
    });
  } catch {
    return null;
  }
}

export function extractOfficeText(ext: string, buf: Buffer): string | null {
  if (ext === "docx") {
    const files = safeUnzipOoxml(buf, (n) => n === "word/document.xml" || /^word\/(header|footer)\d*\.xml$/i.test(n));
    if (!files) return null;
    const parts = Object.entries(files)
      .sort(([a], [b]) => (a === "word/document.xml" ? -1 : b === "word/document.xml" ? 1 : a.localeCompare(b)))
      .map(([, bytes]) => xmlToPlainText(Buffer.from(bytes).toString("utf8")))
      .filter(Boolean);
    return parts.join("\n\n").trim() || null;
  }
  if (ext === "pptx") {
    const files = safeUnzipOoxml(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
    if (!files) return null;
    const slides = Object.entries(files)
      .sort(([a], [b]) => {
        const na = Number(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? 0);
        return na - nb;
      })
      .map(([name, bytes]) => {
        const num = /slide(\d+)\.xml$/i.exec(name)?.[1] ?? "";
        const txt = xmlToPlainText(Buffer.from(bytes).toString("utf8"));
        return txt ? `[幻灯片 ${num}]\n${txt}` : "";
      })
      .filter(Boolean);
    return slides.join("\n\n").trim() || null;
  }
  if (ext === "xlsx") {
    const files = safeUnzipOoxml(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/i.test(n));
    if (!files) return null;
    const shared: string[] = [];
    if (files["xl/sharedStrings.xml"]) {
      const ssXml = Buffer.from(files["xl/sharedStrings.xml"]).toString("utf8");
      for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
        shared.push(xmlToPlainText(m[1] ?? ""));
      }
    }
    const sheets = Object.entries(files)
      .filter(([n]) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort(([a], [b]) => Number(/sheet(\d+)\.xml$/i.exec(a)?.[1] ?? 0) - Number(/sheet(\d+)\.xml$/i.exec(b)?.[1] ?? 0))
      .map(([name, bytes]) => {
        const num = /sheet(\d+)\.xml$/i.exec(name)?.[1] ?? "";
        const xml = Buffer.from(bytes).toString("utf8");
        const rows: string[] = [];
        for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
          const cells: string[] = [];
          for (const cm of (rm[1] ?? "").matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
            const attrs = cm[1] ?? "";
            const body = cm[2] ?? "";
            const isShared = /\bt="s"/.test(attrs);
            const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
            if (vMatch) {
              const rawVal = vMatch[1] ?? "";
              cells.push(isShared ? (shared[Number(rawVal)] ?? rawVal) : decodeXmlEntities(rawVal));
            } else {
              const inline = xmlToPlainText(body);
              if (inline) cells.push(inline);
            }
          }
          if (cells.length) rows.push(cells.join("\t"));
          if (rows.length >= 200) break;
        }
        return rows.length ? `[工作表 ${num}]\n${rows.join("\n")}` : "";
      })
      .filter(Boolean);
    return sheets.join("\n\n").trim() || null;
  }
  return null;
}

async function extractSingleAttachmentText(
  settings: Settings,
  userId: string,
  att: ChatAttachment,
  maxChars: number,
): Promise<string | null> {
  const cleanPath = att.url.split("?", 1)[0]!;
  if (!cleanPath.startsWith(MEDIA_FILE_PREFIX)) return null;
  const key = fileMediaKey(cleanPath.slice(MEDIA_FILE_PREFIX.length));
  const safeUid = String(userId || "").replace(/[^A-Za-z0-9_-]/g, "");
  const parts = key.split("/");
  if (parts.length >= 4 && parts[1] === "u" && safeUid && parts[2] !== safeUid) return null;

  const ext = safeExtOf(att.name);
  // Never fetch large binary media/archives into server RAM just to skip them
  if (att.kind === "audio" || att.kind === "video" || att.kind === "image" || att.kind === "archive" || ext === "pdf") {
    return null;
  }

  if (ext === "docx" || ext === "pptx" || ext === "xlsx") {
    if (att.size > MAX_OFFICE_RAW_BYTES) return null;
    const [headSize] = await headFileObject(settings, key);
    if (headSize === null || headSize <= 0 || headSize > MAX_OFFICE_RAW_BYTES) return null;
    const [data] = await getBytes(settings, key);
    if (!data || !data.length) return null;
    const txt = extractOfficeText(ext, data);
    if (!txt) return null;
    return txt.length > maxChars ? `${txt.slice(0, maxChars)}\n…[内容已截断，原文件共 ${formatByteSize(data.length)}]` : txt;
  }

  // Read only the leading byte budget via Range GET so even a 500 MB log/CSV file never OOMs the server
  const byteBudget = Math.max(4096, maxChars * 4);
  const [totalSize] = await headFileObject(settings, key);
  if (totalSize === null || totalSize <= 0) return null;
  const endByte = Math.min(totalSize - 1, byteBudget - 1);
  const sample = await readFileRange(settings, key, 0, endByte);
  if (!sample || !sample.length) return null;
  if (att.kind === "text" || TEXT_EXTS.has(ext) || looksLikeUtf8Text(sample)) {
    const txt = sample.toString("utf8").replace(/\x00/g, "");
    if (!txt.trim()) return null;
    const wasClipped = totalSize > sample.length || txt.length > maxChars;
    return wasClipped
      ? `${txt.slice(0, maxChars)}\n…[内容已截断，原文件共 ${formatByteSize(totalSize)}]`
      : txt;
  }
  return null;
}

/** Build text context block for AI Orchestrator / RAG turns containing uploaded attachments. */
export async function extractAttachmentContextForAi(
  settings: Settings,
  userId: string,
  attachments: ChatAttachment[],
): Promise<string> {
  if (!attachments.length) return "";
  let remaining = MAX_AI_TOTAL_CHARS;
  const blocks: string[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    const label = `${att.name} (${kindLabelZh(att.kind)}, ${formatByteSize(att.size)}, ${att.mime})`;
    const budget = Math.min(MAX_AI_SINGLE_FILE_CHARS, Math.max(0, remaining));
    let extracted: string | null = null;
    if (budget > 200) {
      extracted = await extractSingleAttachmentText(settings, userId, att, budget).catch(() => null);
    }
    if (extracted) {
      remaining -= extracted.length;
      blocks.push(`【用户附加文件 #${i + 1}: ${label}】\n\`\`\`\n${extracted}\n\`\`\``);
    } else {
      blocks.push(
        `【用户附加文件 #${i + 1}: ${label}】\n说明: 该附件已上传保存，但当前纯文本对话模型无法直接解码此二进制媒体/文档；如需音视频转写、PDF 深度解析或文件操作，可切换到设备上的本地智能体（Claude Code / Antigravity / Codex / WorkBuddy）直接处理。`,
      );
    }
  }
  return blocks.join("\n\n");
}
