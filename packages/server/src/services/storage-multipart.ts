// Multipart upload operations (S3/MinIO & local storageDir), streaming video uploads & stale S3 multipart cleanup.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListMultipartUploadsCommand,
  UploadPartCommand,
} from "@aws-sdk/client-s3";

import type { Settings } from "../config";
import { formatErr, logWarnThrottled } from "../lib/throttled-log";
import { localMultipartDir, localVideoRoot, safeResolveUnder, writeBufferToStream } from "./storage-local";
import { ensureBucket, getS3Client, STREAM_PART_BYTES, uploadBytes } from "./storage-s3";
import { MEDIA_VIDEO_PREFIX } from "./storage-signing";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export type MultipartBackend = "s3" | "local";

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
            await writeBufferToStream(ws, chunk as Buffer | string);
          }
        }
        ws.end();
        await wsFinished;
      } catch (err) {
        ws.destroy();
        await rm(tmpDest, { force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-multipart.completeMultipartUpload.L136", diagErr); });
        throw err;
      }
      await rename(tmpDest, dest);
      await writeFile(`${dest}.ctype`, contentType, "utf8").catch((diagErr) => { logServerDiag("storage-multipart.completeMultipartUpload.L140", diagErr); });
      await rm(dir, { recursive: true, force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-multipart.completeMultipartUpload.L141", diagErr); });
      return true;
    } catch {
      await rm(tmpDest, { force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-multipart.completeMultipartUpload.L144", diagErr); });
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
    if (dir) await rm(dir, { recursive: true, force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-multipart.abortMultipartUpload.L175", diagErr); });
    return;
  }
  const client = getS3Client(settings);
  if (!client) return;
  await client
    .send(new AbortMultipartUploadCommand({ Bucket: settings.s3Bucket, Key: key, UploadId: uploadId }))
    .catch((diagErr) => { logServerDiag("storage-multipart.abortMultipartUpload.L180", diagErr); });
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
        } catch (diagErr) {
          logServerDiag("storage-multipart.abortStaleS3MultipartUploads.L216", diagErr);
        }
      }
    }
    if (!resp.IsTruncated || !resp.NextKeyMarker) break;
    keyMarker = resp.NextKeyMarker;
    uploadIdMarker = resp.NextUploadIdMarker;
  }
  return aborted;
}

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
    if (localSink.ws) await writeBufferToStream(localSink.ws, partBuf);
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
        if (localSink.tmpPath) await rm(localSink.tmpPath, { force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-multipart.storeVideoStream.L337", diagErr); });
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
      await writeFile(`${localSink.finalPath}.ctype`, contentType, "utf8").catch((diagErr) => { logServerDiag("storage-multipart.storeVideoStream.L375", diagErr); });
      return { canonicalUrl: `${MEDIA_VIDEO_PREFIX}${key}`, key, sizeBytes: totalBytes };
    }
    return null;
  } catch (err) {
    if (mpUploadId) await abortMultipartUpload(settings, "s3", key, mpUploadId).catch((diagErr) => { logServerDiag("storage-multipart.storeVideoStream.L380", diagErr); });
    if (localSink.ws) localSink.ws.destroy();
    if (localSink.tmpPath) await rm(localSink.tmpPath, { force: true }).catch((diagErr) => { logServerDiagIfUnexpected("storage-multipart.storeVideoStream.L382", diagErr); });
    logWarnThrottled("storage:video-stream-upload", "storeVideoStream failed", { key, err: formatErr(err) });
    throw err;
  }
}
