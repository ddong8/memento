// Selective ZIP extraction with pre-decompression binary attachment skipping and zip-bomb / path-traversal defense.
import { unzipSync } from "fflate";

import { ImportPackageError } from "../import";
import { CHAT_IMPORT_MAX_ENTRY_BYTES, CHAT_IMPORT_MAX_RATIO, CHAT_IMPORT_MAX_TOTAL_BYTES } from "./types";

const ATTACHMENT_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".svg",
  ".ico",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".flac",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".bin",
  ".dat",
  ".woff",
  ".woff2",
  ".ttf",
]);

const ATTACHMENT_DIR_SEGMENTS = new Set(["dalle-generations", "images", "audio", "media"]);

const RELEVANT_TEXT_EXTENSIONS = new Set([".json", ".html", ".htm", ".txt", ".md"]);

export const SKIPPED_EXPORT_JSON_NAMES = new Set([
  "user.json",
  "users.json",
  "projects.json",
  "message_feedback.json",
  "shared_conversations.json",
  "model_comparisons.json",
  "archive_browser.json",
]);

export interface ZipFilterOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxRatio?: number;
}

export interface ZipExtractionResult {
  entries: Record<string, Uint8Array>;
  skippedAttachments: number;
  orderedNames: string[];
}

export function isZipNoise(name: string): boolean {
  return (
    name.endsWith("/") ||
    name.startsWith("__MACOSX/") ||
    name === ".DS_Store" ||
    name.endsWith("/.DS_Store") ||
    name === "Thumbs.db" ||
    name.endsWith("/Thumbs.db")
  );
}

export function isSafeZipMemberName(name: string): boolean {
  if (!name || name !== name.trim()) return false;
  if (name.includes("\\") || name.includes("\x00")) return false;
  if (name.startsWith("/") || name.split("/").includes("..")) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  return true;
}

export function isZipBytes(bytes: Uint8Array, filename?: string): boolean {
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  ) {
    return true;
  }
  return Boolean(filename && filename.trim().toLowerCase().endsWith(".zip"));
}

export function isAttachmentZipMember(name: string): boolean {
  const low = name.toLowerCase();
  const segments = low.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    if (ATTACHMENT_DIR_SEGMENTS.has(segments[i]!)) return true;
  }
  const base = segments[segments.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  if (dot > 0 && ATTACHMENT_EXTENSIONS.has(base.slice(dot))) {
    return true;
  }
  return false;
}

export function isRelevantTextZipMember(name: string): boolean {
  const low = name.toLowerCase();
  const base = low.split("/").pop() ?? low;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return RELEVANT_TEXT_EXTENSIONS.has(base.slice(dot));
}

export function rankZipCandidate(name: string): number {
  const low = name.toLowerCase();
  const base = low.split("/").pop() ?? low;
  if (base === "conversations.json" || /^conversations-\d+\.json$/.test(base)) return 0;
  if (low.includes("gemini") && (base === "myactivity.json" || base === "我的活动记录.json")) return 1;
  if (base === "myactivity.json" || base === "我的活动记录.json") return 2;
  if (low.includes("gemini") && (base === "myactivity.html" || base === "我的活动记录.html")) return 3;
  if (base === "myactivity.html" || base === "我的活动记录.html") return 4;
  if (low.endsWith(".json")) return 5;
  return 6;
}

export function formatSkippedAttachmentsWarning(skippedAttachments: number): string {
  return `已自动跳过 ${skippedAttachments} 个图片/音视频附件，仅提取文字对话记录`;
}

export function extractRelevantZipEntries(bytes: Uint8Array, opts?: ZipFilterOptions): ZipExtractionResult {
  const maxEntryBytes = opts?.maxEntryBytes ?? CHAT_IMPORT_MAX_ENTRY_BYTES;
  const maxTotalBytes = opts?.maxTotalBytes ?? CHAT_IMPORT_MAX_TOTAL_BYTES;
  const maxRatio = opts?.maxRatio ?? CHAT_IMPORT_MAX_RATIO;

  let totalDeclared = 0;
  let skippedAttachments = 0;
  const declaredCompressedByName = new Map<string, number>();
  let entries: Record<string, Uint8Array>;

  try {
    entries = unzipSync(bytes, {
      filter(file) {
        // Reject path traversal & unsafe names before any skipping or decompression
        if (!isSafeZipMemberName(file.name)) {
          throw new ImportPackageError(`不安全的压缩包路径 / unsafe zip member name: ${file.name}`);
        }
        // Skip OS metadata noise and directory entries
        if (isZipNoise(file.name)) return false;
        // Skip binary/media attachments BEFORE decompression so large media never allocates RAM
        if (isAttachmentZipMember(file.name)) {
          skippedAttachments++;
          return false;
        }
        // Only allow relevant text/data files to be decompressed
        if (!isRelevantTextZipMember(file.name)) return false;

        // Enforce zip-bomb caps INSIDE filter before allocating a single byte of decompressed RAM
        if (file.originalSize > maxEntryBytes) {
          throw new ImportPackageError(
            `${file.name}: 解压大小 ${file.originalSize} 超过单文件上限 ${maxEntryBytes} / uncompressed size exceeds entry cap`,
          );
        }
        if ((file.size > 0 && file.originalSize / file.size > maxRatio) || (file.size === 0 && file.originalSize > 1024)) {
          throw new ImportPackageError(`${file.name}: 压缩率异常，已拦截（防止 zip 炸弹） / compression ratio exceeds cap (zip-bomb defense)`);
        }
        totalDeclared += file.originalSize;
        if (totalDeclared > maxTotalBytes) {
          throw new ImportPackageError(`压缩包总解压体积超过上限 ${maxTotalBytes} / total uncompressed bytes exceed cap`);
        }
        declaredCompressedByName.set(file.name, file.size);
        return true;
      },
    });
  } catch (e) {
    if (e instanceof ImportPackageError) throw e;
    throw new ImportPackageError(`无效的 ZIP 压缩包 / invalid zip archive: ${(e as Error).message}`);
  }

  // Post-decompression verification guards against spoofed ZIP headers
  let totalActual = 0;
  for (const [memberName, memberBytes] of Object.entries(entries)) {
    if (memberBytes.byteLength > maxEntryBytes) {
      throw new ImportPackageError(`${memberName}: 解压后体积超限 / decompressed entry exceeds cap`);
    }
    const compSize = declaredCompressedByName.get(memberName) ?? 0;
    if (memberBytes.byteLength > 64 * 1024 && compSize > 0 && memberBytes.byteLength / compSize > maxRatio) {
      throw new ImportPackageError(`${memberName}: 压缩率异常，已拦截（防止 zip 炸弹） / compression ratio exceeds cap (zip-bomb defense)`);
    }
    totalActual += memberBytes.byteLength;
    if (totalActual > maxTotalBytes) {
      throw new ImportPackageError(`解压后总体积超过上限 / total decompressed bytes exceed cap`);
    }
  }
  if (bytes.byteLength > 0 && totalActual > 1024 * 1024 && totalActual / bytes.byteLength > maxRatio) {
    throw new ImportPackageError("压缩率异常，已拦截（防止 zip 炸弹） / compression ratio exceeds cap (zip-bomb defense)");
  }

  const orderedNames = Object.keys(entries).sort((a, b) => {
    const ra = rankZipCandidate(a);
    const rb = rankZipCandidate(b);
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });

  return { entries, skippedAttachments, orderedNames };
}
