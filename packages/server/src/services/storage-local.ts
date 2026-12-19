// Local filesystem storage backend, MIME lookup, safe path resolution, Range streams & stale local multipart cleanup.
import { createReadStream, type WriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import { Readable } from "node:stream";

import type { Settings } from "../config";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { logServerDiagIfUnexpected } from "../diag-log";

export const SAFE_LOCAL_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;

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

export function safeResolveUnder(root: string, key: string): string | null {
  const resolvedRoot = resolve(root);
  const full = resolve(resolvedRoot, key);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}/`) && !full.startsWith(`${resolvedRoot}\\`)) {
    return null;
  }
  return full;
}

export async function localVideoRoot(settings: Settings): Promise<string> {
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

export function localMultipartDir(settings: Settings, uploadId: string): string | null {
  if (!settings.storageDir || !SAFE_LOCAL_UPLOAD_ID_RE.test(uploadId)) return null;
  return safeResolveUnder(settings.storageDir, `.multipart/${uploadId}`);
}

export async function writeBufferToStream(ws: WriteStream, chunk: Buffer | string): Promise<void> {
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

export function bodyToWebReadableStream(body: unknown): ReadableStream<Uint8Array> | null {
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

export function localFileRangeWebStream(localPath: string, start: number, end: number): ReadableStream<Uint8Array> {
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
        } catch (diagErr) {
          logServerDiagIfUnexpected("storage-local.start.L167", diagErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
        }
      });
      rs.on("error", (err) => {
        try {
          controller.error(err);
        } catch (diagErr) {
          logServerDiagIfUnexpected("storage-local.start.L174", diagErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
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

export async function localUploadBytes(
  storageDir: string,
  key: string,
  data: Buffer,
  contentType: string,
): Promise<string | null> {
  const dest = safeResolveUnder(storageDir, key);
  if (!dest) return null;
  try {
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data);
    await writeFile(`${dest}.ctype`, contentType, "utf8").catch((diagErr) => { logServerDiagIfUnexpected("storage-local.localUploadBytes.L200", diagErr); });
    return key;
  } catch (err) {
    logWarnThrottled("storage:local-upload", "local uploadBytes failed", { key, err: formatErr(err) });
    return null;
  }
}

export async function localGetBytes(storageDir: string, key: string): Promise<[Buffer | null, string]> {
  const dest = safeResolveUnder(storageDir, key);
  if (!dest) return [null, ""];
  try {
    const data = await readFile(dest);
    const ctype = await readFile(`${dest}.ctype`, "utf8").catch(() => guessMimeFromExt(key, "application/octet-stream"));
    return [data, ctype.trim() || "application/octet-stream"];
  } catch {
    return [null, ""];
  }
}

export async function localDeleteFile(root: string, cleanKey: string, includeSidecar = true): Promise<boolean> {
  const dest = safeResolveUnder(root, cleanKey);
  if (!dest) return false;
  let removed = false;
  try {
    await unlink(dest);
    removed = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
      console.warn("[storage] local unlink failed:", cleanKey, (e as Error).message);
    }
  }
  if (includeSidecar) {
    await unlink(`${dest}.ctype`).catch((diagErr) => { logServerDiagIfUnexpected("storage-local.localDeleteFile.L233", diagErr); });
  }
  return removed;
}

export async function localReadRange(localPath: string, start: number, end: number): Promise<Buffer | null> {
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
            await rm(sfPath, { recursive: true, force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-local.cleanupStaleLocalMultipartDirs.L274", diagErr); });
            removed += 1;
          }
        }
        continue;
      }
      const st = await stat(full).catch(() => null);
      if (st && st.mtimeMs < cutoff) {
        await rm(full, { recursive: true, force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-local.cleanupStaleLocalMultipartDirs.L282", diagErr); });
        removed += 1;
      }
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("storage-local.cleanupStaleLocalMultipartDirs.L286", diagErr);
  }
  return removed;
}
