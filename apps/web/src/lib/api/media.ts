import { logWebDiagIfUnexpected } from "../diag-log";
import { _getToken, authFetch, getApiBase, isOwnUrl, isPublicSharePathname, isServerSwitchingInProgress, redirectToLogin, revokeClientAuthSession } from "../server-endpoint";
import type { ChatAttachment } from "../ask/turns";
import { apiFetch } from "./http";

export interface MediaUploadConfig {
  max_attachment_bytes: number;
  max_attachment_mb: number;
  max_attachments_per_message: number;
  chunk_size_bytes: number;
  direct_upload_threshold_bytes: number;
}

export const DEFAULT_MEDIA_UPLOAD_CONFIG: MediaUploadConfig = {
  max_attachment_bytes: 500 * 1024 * 1024,
  max_attachment_mb: 500,
  max_attachments_per_message: 10,
  chunk_size_bytes: 5 * 1024 * 1024,
  direct_upload_threshold_bytes: 5 * 1024 * 1024,
};

/** Only ramp chunk concurrency above 1 when measured throughput reaches 1.5 MiB/s (avoids saturating 3 Mbps WAN tunnels). */
const FAST_UPLOAD_THROUGHPUT_BPS = 1.5 * 1024 * 1024;

function isRetryableUploadStatus(status: number): boolean {
  return status >= 500 || status === 499 || status === 429 || status === 408;
}

function parseUploadErrorText(status: number, text: string): string {
  try {
    const errBody = JSON.parse(text) as { detail?: unknown };
    if (typeof errBody.detail === "string" && errBody.detail.trim()) return errBody.detail;
  } catch (err) {
    logWebDiagIfUnexpected("media:parseUploadErrorText", err, undefined, { ignoreSyntaxError: true });
  }
  return `上传失败 (HTTP ${status})`;
}

async function readUploadError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  return parseUploadErrorText(res.status, text);
}

interface UploadRequestResult {
  ok: boolean;
  status: number;
  text: string;
}

/**
 * Send an upload payload with real-time byte progress via XMLHttpRequest in browsers/Electron,
 * falling back cleanly to authFetch in Node/SSR environments where XMLHttpRequest is absent.
 */
async function sendUploadRequest(
  url: string,
  opts: {
    method: "POST" | "PUT";
    body: FormData | Blob;
    headers?: Record<string, string>;
    expectedBytes: number;
    onUploadProgress?: (loadedBytes: number) => void;
    signal?: AbortSignal;
  },
): Promise<UploadRequestResult> {
  if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  if (typeof XMLHttpRequest === "undefined") {
    const res = await authFetch(url, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      signal: opts.signal,
    });
    const text = await res.text().catch(() => "");
    if (res.ok) opts.onUploadProgress?.(opts.expectedBytes);
    return { ok: res.ok, status: res.status, text };
  }

  const own = isOwnUrl(url);
  const token = own ? _getToken() : null;
  return new Promise<UploadRequestResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const cleanup = () => {
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        xhr.abort();
      } catch (err) {
        logWebDiagIfUnexpected("media-upload:xhr-abort", err);
      }
      reject(new DOMException("Aborted", "AbortError"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    xhr.open(opts.method, url, true);
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        xhr.setRequestHeader(k, v);
      }
    }
    xhr.upload.onprogress = (ev) => {
      if (settled) return;
      if (ev.loaded > 0) {
        opts.onUploadProgress?.(Math.min(opts.expectedBytes, ev.loaded));
      }
    };
    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const status = xhr.status || 0;
      if (status === 401 && own && typeof window !== "undefined" && !isServerSwitchingInProgress()) {
        const onAuthPage = window.location.pathname.startsWith("/auth/");
        const onPublicShare = isPublicSharePathname();
        if (token || !onPublicShare) {
          revokeClientAuthSession();
        }
        if (!onAuthPage && !onPublicShare) redirectToLogin();
      }
      resolve({ ok: status >= 200 && status < 300, status, text: xhr.responseText || "" });
    };
    xhr.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("网络连接中断，请重试"));
    };
    xhr.ontimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("上传超时，请重试"));
    };
    xhr.onabort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    xhr.send(opts.body);
  });
}

async function readFileHeadBase64(file: File, maxBytes = 64): Promise<string> {
  try {
    const slice = file.slice(0, Math.min(file.size, maxBytes));
    const buf = new Uint8Array(await slice.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]!);
    return btoa(bin);
  } catch {
    return "";
  }
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function uploadAttachmentDirect(
  file: File,
  options?: { onProgress?: (pct: number) => void; signal?: AbortSignal },
): Promise<ChatAttachment> {
  const signal = options?.signal;
  const maxAttempts = 3;
  let lastPct = 0;
  const reportPct = (pct: number) => {
    const clamped = Math.min(99, Math.max(1, pct));
    if (clamped > lastPct) {
      lastPct = clamped;
      options?.onProgress?.(clamped);
    }
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const form = new FormData();
    form.append("file", file, file.name || "attachment.bin");
    let res: UploadRequestResult;
    try {
      res = await sendUploadRequest(`${getApiBase()}/api/media/upload`, {
        method: "POST",
        body: form,
        expectedBytes: Math.max(1, file.size),
        signal,
        onUploadProgress: (loaded) => {
          if (file.size > 0) reportPct(Math.round((loaded / file.size) * 99));
        },
      });
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError" || signal?.aborted) throw err;
      if (attempt < maxAttempts) {
        await sleepWithAbort(500 * attempt, signal);
        continue;
      }
      throw err;
    }
    if (res.ok) {
      const data = JSON.parse(res.text) as { attachment?: ChatAttachment };
      if (!data.attachment?.url) throw new Error("服务器未返回有效的附件地址");
      options?.onProgress?.(100);
      return data.attachment;
    }
    const msg = parseUploadErrorText(res.status, res.text);
    if (attempt < maxAttempts && isRetryableUploadStatus(res.status)) {
      await sleepWithAbort(500 * attempt, signal);
      continue;
    }
    throw new Error(msg);
  }
  throw new Error("上传失败，请重试");
}

async function uploadAttachmentChunked(
  file: File,
  cfg: MediaUploadConfig,
  options?: { onProgress?: (pct: number) => void; signal?: AbortSignal },
): Promise<ChatAttachment> {
  const signal = options?.signal;
  const base = getApiBase();
  const headBase64 = await readFileHeadBase64(file, 64);

  const initRes = await authFetch(`${base}/api/media/upload/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: file.name || "attachment.bin",
      mime: file.type || null,
      size: file.size,
      head_base64: headBase64 || undefined,
      part_size: cfg.chunk_size_bytes,
    }),
    signal,
  });
  // Graceful fallback for older servers without chunked upload routes
  if (initRes.status === 404 || initRes.status === 405) {
    return uploadAttachmentDirect(file, options);
  }
  if (!initRes.ok) throw new Error(await readUploadError(initRes));
  const initData = (await initRes.json()) as {
    upload_id?: string;
    part_size?: number;
    total_parts?: number;
  };
  const uploadId = initData.upload_id;
  const partSize = initData.part_size || cfg.chunk_size_bytes;
  const totalParts = initData.total_parts || Math.ceil(file.size / partSize);
  if (!uploadId || !partSize || !totalParts) {
    throw new Error("分片上传初始化返回数据异常");
  }

  let completedBytes = 0;
  const inFlightBytes = new Map<number, number>();
  let lastReportedPct = 0;
  const emitProgress = () => {
    let inflight = 0;
    for (const v of inFlightBytes.values()) inflight += v;
    const pct = Math.min(99, Math.max(1, Math.round(((completedBytes + inflight) / file.size) * 100)));
    if (pct > lastReportedPct) {
      lastReportedPct = pct;
      options?.onProgress?.(pct);
    }
  };

  let fatalError: unknown = null;

  const uploadOnePart = async (partNumber: number): Promise<number> => {
    const start = (partNumber - 1) * partSize;
    const end = Math.min(file.size, start + partSize);
    const partLen = end - start;
    const chunk = file.slice(start, end);
    const maxAttempts = 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      inFlightBytes.set(partNumber, 0);
      const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      let res: UploadRequestResult;
      try {
        res = await sendUploadRequest(`${base}/api/media/upload/${encodeURIComponent(uploadId)}/part/${partNumber}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: chunk,
          expectedBytes: partLen,
          signal,
          onUploadProgress: (loaded) => {
            inFlightBytes.set(partNumber, Math.min(partLen, loaded));
            emitProgress();
          },
        });
      } catch (err) {
        inFlightBytes.delete(partNumber);
        if ((err as { name?: string })?.name === "AbortError" || signal?.aborted) throw err;
        if (attempt < maxAttempts) {
          await sleepWithAbort(500 * attempt, signal);
          continue;
        }
        throw err;
      }
      if (res.ok) {
        inFlightBytes.delete(partNumber);
        completedBytes += partLen;
        emitProgress();
        const elapsedMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
        return partLen / Math.max(0.05, elapsedMs / 1000);
      }
      inFlightBytes.delete(partNumber);
      const msg = parseUploadErrorText(res.status, res.text);
      if (attempt < maxAttempts && isRetryableUploadStatus(res.status)) {
        await sleepWithAbort(500 * attempt, signal);
        continue;
      }
      throw new Error(msg);
    }
    throw new Error(`分片 #${partNumber} 上传失败`);
  };

  try {
    // Probe real link throughput on Part 1 first: stay serial (1 stream) on slow WAN/frp links
    // so chunks never fight for bandwidth and hit proxy timeouts, and ramp to 3 streams on fast LANs.
    const firstThroughput = await uploadOnePart(1);
    if (totalParts > 1) {
      let nextPart = 2;
      const concurrency = firstThroughput >= FAST_UPLOAD_THROUGHPUT_BPS ? Math.min(3, totalParts - 1) : 1;
      const workers = Array.from({ length: concurrency }, async () => {
        while (!fatalError) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const part = nextPart++;
          if (part > totalParts) break;
          try {
            await uploadOnePart(part);
          } catch (err) {
            fatalError = err;
            throw err;
          }
        }
      });
      await Promise.all(workers);
    }

    const completeRes = await authFetch(`${base}/api/media/upload/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      signal,
    });
    if (!completeRes.ok) throw new Error(await readUploadError(completeRes));
    const completeData = (await completeRes.json()) as { attachment?: ChatAttachment };
    if (!completeData.attachment?.url) throw new Error("服务器未返回有效的附件地址");
    options?.onProgress?.(100);
    return completeData.attachment;
  } catch (err) {
    // Best-effort abort so incomplete parts don't linger in MinIO / local disk
    void authFetch(`${base}/api/media/upload/${encodeURIComponent(uploadId)}`, {
      method: "DELETE",
    }).catch((diagErr) => { logWebDiagIfUnexpected("media:uploadAttachmentChunked", diagErr); });
    throw err;
  }
}

export const mediaApi = {
  getMediaConfig: async (): Promise<MediaUploadConfig> => {
    try {
      const data = await apiFetch<Partial<MediaUploadConfig>>("/api/media/config");
      return {
        max_attachment_bytes:
          typeof data?.max_attachment_bytes === "number" && data.max_attachment_bytes > 0
            ? data.max_attachment_bytes
            : DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachment_bytes,
        max_attachment_mb:
          typeof data?.max_attachment_mb === "number" && data.max_attachment_mb > 0
            ? data.max_attachment_mb
            : DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachment_mb,
        max_attachments_per_message:
          typeof data?.max_attachments_per_message === "number" && data.max_attachments_per_message > 0
            ? data.max_attachments_per_message
            : DEFAULT_MEDIA_UPLOAD_CONFIG.max_attachments_per_message,
        chunk_size_bytes:
          typeof data?.chunk_size_bytes === "number" && data.chunk_size_bytes > 0
            ? data.chunk_size_bytes
            : DEFAULT_MEDIA_UPLOAD_CONFIG.chunk_size_bytes,
        direct_upload_threshold_bytes:
          typeof data?.direct_upload_threshold_bytes === "number" && data.direct_upload_threshold_bytes > 0
            ? data.direct_upload_threshold_bytes
            : DEFAULT_MEDIA_UPLOAD_CONFIG.direct_upload_threshold_bytes,
      };
    } catch {
      return DEFAULT_MEDIA_UPLOAD_CONFIG;
    }
  },

  uploadAttachment: async (
    file: File,
    options?: {
      onProgress?: (pct: number) => void;
      signal?: AbortSignal;
      config?: MediaUploadConfig;
    },
  ): Promise<ChatAttachment> => {
    const cfg = options?.config ?? DEFAULT_MEDIA_UPLOAD_CONFIG;
    if (file.size > cfg.direct_upload_threshold_bytes) {
      return uploadAttachmentChunked(file, cfg, options);
    }
    return uploadAttachmentDirect(file, options);
  },
};
