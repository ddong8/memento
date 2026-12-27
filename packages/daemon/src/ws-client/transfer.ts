import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";

import type { CollectorConfig } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { deviceFilePath } from "../file-path.js";
import { assertNotSensitivePath, assertPathAllowed } from "../managed-policy.js";
import { hostFetch, type ServerRoute } from "../server-route.js";
import { MAX_FILE_CHUNK_CONCURRENCY, maxAttachmentBytes } from "./protocol.js";

/** Streams a server-hosted file over the public URL straight to disk with constant memory and idle timeout. */
export async function downloadPublicServerFile(
  publicUrl: string,
  headers: Record<string, string>,
  destPath: string,
  options: { maxBytes: number; idleTimeoutMs: number; signal?: AbortSignal },
): Promise<number> {
  const { maxBytes, idleTimeoutMs, signal } = options;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal?.reason instanceof Error ? signal.reason : new Error("Download aborted"));
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (signal?.aborted) onExternalAbort();
  let idleTimer = setTimeout(() => controller.abort(new Error("Download timed out")), idleTimeoutMs);
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("Download timed out")), idleTimeoutMs);
  };
  const tmpPath = `${destPath}.tmp.${randomUUID().slice(0, 8)}`;
  try {
    const res = await fetch(publicUrl, { method: "GET", headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const lenHdr = Number(res.headers.get("content-length") || 0);
    if (Number.isFinite(lenHdr) && lenHdr > maxBytes) throw new Error("Attachment exceeds size limit");
    if (!res.body) throw new Error("Empty attachment body");

    const ws = createWriteStream(tmpPath);
    const wsError = new Promise<never>((_, rej) => ws.once("error", rej));
    const reader = res.body.getReader();
    let written = 0;
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), wsError]);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        resetIdle();
        written += value.byteLength;
        if (written > maxBytes) {
          throw new Error("Attachment exceeds size limit");
        }
        if (!ws.write(value)) {
          await Promise.race([new Promise<void>((resolve) => ws.once("drain", resolve)), wsError]);
        }
      }
      await Promise.race([new Promise<void>((resolve) => ws.end(resolve)), wsError]);
    } catch (err) {
      try {
        await reader.cancel();
      } catch (cancelErr) {
        logDaemonDiagIfUnexpected("ws-client.cancelStreamReader", cancelErr);
      }
      ws.destroy();
      throw err;
    }
    await rename(tmpPath, destPath);
    return written;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener("abort", onExternalAbort);
    clearTimeout(idleTimer);
  }
}

/** Downloads a server-hosted file into memory (kept for legacy callers/tests). */
export async function fetchServerFileFromServer(
  config: CollectorConfig,
  route: ServerRoute | undefined,
  urlPath: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Download aborted");
  const clean = String(urlPath || "").trim();
  if (!clean.startsWith("/api/")) throw new Error(`Refusing non-API server file path: ${clean}`);
  const maxBytes = maxAttachmentBytes();
  const headers: Record<string, string> = {};
  if (config.token) headers["x-collector-token"] = config.token;
  const tryTarget = async (base: string, host?: string): Promise<Response> => {
    const fullUrl = `${base.replace(/\/+$/, "")}${clean}`;
    if (host) return hostFetch(fullUrl, { method: "GET", headers, timeoutMs: 120_000, signal }, host);
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);
    return fetch(fullUrl, { method: "GET", headers, signal: reqSignal });
  };
  const target = route?.target() ?? { base: config.serverUrl };
  let res: Response;
  try {
    res = await tryTarget(target.base, target.host);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (target.host) {
      route?.drop(err instanceof Error ? err.message : String(err));
      res = await tryTarget(config.serverUrl);
    } else {
      throw err;
    }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const lenHdr = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(lenHdr) && lenHdr > maxBytes) throw new Error("Attachment exceeds size limit");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Attachment exceeds size limit");
  return buf;
}

/** Handles `file_stat_req` and bounded-concurrency `file_chunk_req` reads with policy and sensitive-path guards. */
export class DeviceFileReader {
  private activeReads = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly sendJson: (message: Record<string, unknown>) => void) {}

  async handleFileStat(reqId: string, rawPath: string): Promise<void> {
    const path = deviceFilePath(rawPath);
    try {
      assertPathAllowed(path);
      assertNotSensitivePath(path);
      const st = await stat(path);
      if (!st.isFile()) throw new Error(`File not found on device: ${path}`);
      this.sendJson({ type: "file_stat_resp", req_id: reqId, exists: true, total_size: st.size });
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
      this.sendJson({
        type: "file_stat_resp",
        req_id: reqId,
        exists: false,
        error: missing ? `File not found on device: ${path}` : e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeReads >= MAX_FILE_CHUNK_CONCURRENCY) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.activeReads++;
    try {
      return await fn();
    } finally {
      this.activeReads--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  async handleFileChunk(reqId: string, rawPath: string, offset: number, length: number): Promise<void> {
    const path = deviceFilePath(rawPath);
    await this.withSlot(async () => {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        assertPathAllowed(path);
        assertNotSensitivePath(path);
        handle = await open(path, "r");
        const st = await handle.stat();
        const safeOffset = Math.max(0, Math.trunc(offset));
        const remaining = Math.max(0, st.size - safeOffset);
        const want = Math.max(0, Math.min(length, 8 * 1024 * 1024, remaining));
        const buffer = want > 0 ? Buffer.allocUnsafe(want) : Buffer.alloc(0);
        const { bytesRead } = want > 0 ? await handle.read(buffer, 0, want, safeOffset) : { bytesRead: 0 };
        this.sendJson({ type: "file_chunk_resp", req_id: reqId, data_b64: buffer.subarray(0, bytesRead).toString("base64"), bytes_read: bytesRead });
      } catch (e) {
        const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
        this.sendJson({ type: "file_chunk_resp", req_id: reqId, error: missing ? `File not found: ${path}` : e instanceof Error ? e.message : String(e) });
      } finally {
        await handle?.close().catch(() => {});
      }
    });
  }
}
