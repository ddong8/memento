// Device file path normalization, RFC 9110 byte-range parsing, and scoped cache helpers (server/server/services/device_files.py).
import { createHash } from "node:crypto";
import { appendFile, open, stat, writeFile } from "node:fs/promises";

import { HttpError } from "../http";
import { parseByteRangeStrict } from "../lib/byte-range";

export const SANDBOXED_INLINE_EXTS = new Set([".html", ".htm", ".svg", ".xhtml", ".xml", ".mhtml"]);

export function userCacheScope(user: { id?: string | null } | null | undefined): string {
  return user?.id ? String(user.id) : "anon";
}

export function diskCacheKey(userScope: string, devToken: string, cleanPath: string, totalSize: number): string {
  return createHash("sha256").update(`${userScope}:${devToken}:${cleanPath}:${totalSize}`, "utf8").digest("hex");
}

/** Parse HTTP Range header per RFC 9110. Returns [start, end, statusCode]. */
export function parseByteRange(rangeHeader: string | null | undefined, totalSize: number): [number, number, 200 | 206] {
  return parseByteRangeStrict(rangeHeader, totalSize);
}

export async function fileMatchesSize(filePath: string, expectedSize: number): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile() && st.size === expectedSize;
  } catch {
    return false;
  }
}

export async function readLocalSlice(filePath: string, offset: number, length: number): Promise<Buffer> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export async function appendPartChunk(partPath: string, chunk: Buffer, firstWrite: boolean): Promise<void> {
  if (firstWrite) await writeFile(partPath, chunk);
  else await appendFile(partPath, chunk);
}

export function cleanDevicePath(rawPath: string): string {
  let clean = rawPath.trim();
  for (let i = 0; i < 3; i++) {
    let unquoted = clean;
    try {
      unquoted = decodeURIComponent(clean);
    } catch {
      break;
    }
    if (unquoted === clean) break;
    clean = unquoted;
  }
  clean = clean.replaceAll("\\", "/");
  if (clean.startsWith("file://")) {
    clean = clean.slice("file://".length);
    if (clean.startsWith("/") && clean.length > 3 && clean[2] === ":") clean = clean.slice(1);
  }
  if (clean.split("/").some((p) => p === "..")) {
    throw new HttpError(400, "Path traversal forbidden");
  }
  return clean;
}
