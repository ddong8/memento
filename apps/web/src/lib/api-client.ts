export {
  DEFAULT_OFFICIAL_SERVER,
  DEFAULT_LOCAL_SERVER,
  getCustomServerUrl,
  setCustomServerUrl,
  getServerHistory,
  addServerToHistory,
  removeServerFromHistory,
  clearServerHistory,
  openServerSwitchModal,
  testServerConnection,
  getApiBase,
  isOwnUrl,
  authFetch,
  type ServerHistoryItem,
} from "./server-endpoint";
import { _getToken, authFetch, getApiBase, isOwnUrl, isServerSwitchingInProgress } from "./server-endpoint";
import { LruMap } from "./lru-map";
import { dedupeFetch, invalidateDedupeKey } from "./request-dedupe";
import type {
  ToolSummary,
  ToolDetail,
  DocumentSummary,
  DocumentDetail,
  ConversationMeta,
  MessagesResponse,
  DailyDate,
  DailyDetail,
  SearchResult,
  DeviceTask,
  PlanStep,
  AgentPlan,
  CreatePlanInput,
  DeviceSummary,
  BacklinksResult,
  TimelineResponse,
  TokenResponse,
  UserInfo,
  PublicStats,
  ProfileVersion,
  ProfileDraftStatus,
  UserBlueprintData,
  ProfileState,
  AvatarSettings,
  AvatarGenerateResult,
  Json,
  GuardOverview,
  AskRunStatus,
  AgentQuotasResponse,
  AgentRunSettings,
  SessionResumeCost,
  AgentCapabilities,
  ProjectSummary,
  ConversationConfig,
  AskConversationSummary,
  PullRequestSummary,
  PullRequestDetail,
  AskConversationDetail,
  AskRunSummary,
  ProactiveSettings,
  AgentMissionItem,
  DailyLifeRhythm,
  LLMSettingsData,
  LLMProfileResponse,
  LLMUpdateRequest,
  LLMTestRequest,
  LLMTestResponse,
  RetrievalSettingsResponse,
  RetrievalUpdateRequest,
  RerankTestResponse,
  EmbeddingTestResponse,
  GitDiffResponse,
  GitRestoreResponse,
  GitDeliverResponse,
  ConversationHandoffResponse,
  RemoteDirectoryListResponse,
  RemoteDirectoryCreateResponse,
} from "./api-types";
import type { ChatAttachment } from "./ask/turns";

// The API's request / response types live in api-types.ts; callers keep importing them from here
export type * from "./api-types";

interface FetchOptions extends RequestInit {
  token?: string;
  skipCache?: boolean;
  /** Coalesce simultaneous in-flight GETs even when skipCache is true (used by fresh() / quotas mount bursts). */
  dedupInflight?: boolean;
  timeoutMs?: number;
}

// In-flight GET deduplication: if the same URL is requested while a previous
// request is still pending, return the same Promise. Cleared on completion.
const _inflight = new Map<string, Promise<unknown>>();
// Separate in-flight deduplication for skipCache/fresh GETs so simultaneous mount or wakeup
// refreshes (e.g. DeviceProvider + Sidebar + AskPage all calling getDevicesFresh) collapse into
// a single HTTP request — crucial on HTTP/1.1 standalone's 6-connection origin limit.
const _freshInflight = new Map<string, Promise<unknown>>();

// Short-lived response cache for idempotent GETs (60s), lives for the tab session.
const MAX_CACHE_ENTRIES = 300;
const _cache = new LruMap<string, { ts: number; data: unknown }>(MAX_CACHE_ENTRIES);
const CACHE_TTL_MS = 60_000;

// HTTP ETag cache for conditional GET requests (HTTP 304 Not Modified)
const MAX_ETAG_ENTRIES = 300;
const _etagCache = new LruMap<string, { etag: string; data: unknown }>(MAX_ETAG_ENTRIES);

function pruneExpiredCacheEntries(now: number) {
  for (const [k, entry] of _cache.entries()) {
    if (now - entry.ts >= CACHE_TTL_MS) {
      _cache.delete(k);
    } else {
      // LruMap preserves insertion/access order; break once non-expired entries are reached
      break;
    }
  }
}

// Monotonic invalidation epoch: any in-flight GET started before a mutation invalidates
// the cache must not write its pre-mutation response back into _cache / _etagCache.
let _cacheEpoch = 0;

export function seedApiEtagCache<T>(path: string, etag: string, data: T) {
  const base = getApiBase();
  const urlKey = `${base}${path}`;
  _etagCache.set(urlKey, { etag, data });
}

export function invalidateApiCache(prefix?: string) {
  _cacheEpoch += 1;
  invalidateDedupeKey(prefix);
  if (!prefix) {
    _cache.clear();
    _etagCache.clear();
    _inflight.clear();
    _freshInflight.clear();
    return;
  }
  for (const k of _cache.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _cache.delete(k);
  for (const k of _etagCache.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _etagCache.delete(k);
  for (const k of _inflight.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _inflight.delete(k);
  for (const k of _freshInflight.keys()) if (k.startsWith(prefix) || k.includes(prefix)) _freshInflight.delete(k);
}

async function apiFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const { token, skipCache, dedupInflight, timeoutMs, ...init } = opts;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string>),
  };
  // Public endpoints never attach Authorization and never redirect on 401.
  // Landing page + install bootstrap probes live here.
  const isPublic = path.startsWith("/api/public/");

  // Auto-attach JWT from localStorage (explicit token param takes priority,
  // except for public endpoints which never carry credentials).
  const jwt = isPublic ? undefined : (token || _getToken());
  if (jwt) {
    headers["Authorization"] = `Bearer ${jwt}`;
  }

  const base = getApiBase();
  const method = (init.method || "GET").toUpperCase();
  const fullUrl = `${base}${path}`;
  const isGet = method === "GET";
  const cacheKey = isGet && !skipCache ? fullUrl : null;
  const freshKey = isGet && skipCache && dedupInflight && !init.signal ? fullUrl : null;

  if (cacheKey) {
    const hit = _cache.get(cacheKey);
    if (hit) {
      if (Date.now() - hit.ts < CACHE_TTL_MS) return hit.data as T;
      _cache.delete(cacheKey);
    }
    const pendingFresh = _freshInflight.get(cacheKey) as Promise<T> | undefined;
    if (pendingFresh) return pendingFresh;
    const pending = _inflight.get(cacheKey) as Promise<T> | undefined;
    if (pending) return pending;
  } else if (freshKey) {
    const pendingFresh = _freshInflight.get(freshKey) as Promise<T> | undefined;
    if (pendingFresh) return pendingFresh;
  }

  const reqEpoch = _cacheEpoch;
  const etagEntry = isGet && !skipCache ? _etagCache.get(fullUrl) : undefined;
  if (etagEntry?.etag && !headers["If-None-Match"]) {
    headers["If-None-Match"] = etagEntry.etag;
  }

  const run = (async () => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let signal = init.signal;
    if (timeoutMs && timeoutMs > 0) {
      const ctrl = new AbortController();
      if (init.signal) {
        if (init.signal.aborted) ctrl.abort(init.signal.reason);
        else init.signal.addEventListener("abort", () => ctrl.abort(init.signal?.reason), { once: true });
      }
      timer = setTimeout(() => ctrl.abort(new DOMException("Request timed out", "AbortError")), timeoutMs);
      signal = ctrl.signal;
    }
    let res: Response;
    try {
      res = await fetch(fullUrl, { ...init, headers, signal });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.status === 304 && etagEntry) {
      return etagEntry.data as T;
    }
    if (!res.ok) {
      if (res.status === 401 && typeof window !== "undefined" && !isPublic) {
        if (isServerSwitchingInProgress()) throw new Error("Unauthorized");
        const onAuthPage = window.location.pathname.startsWith("/auth/");
        const onLanding = window.location.pathname === "/";
        localStorage.removeItem("dr_token");
        if (!onAuthPage && !onLanding) window.location.href = "/auth/login";
        throw new Error("Unauthorized");
      }
      const text = await res.text().catch(() => "");
      throw new Error(`API ${res.status}: ${text}`);
    }
    const data = (await res.json()) as T;
    const resEtag = res.headers.get("etag") || res.headers.get("ETag");
    if (isGet && reqEpoch === _cacheEpoch) {
      if (cacheKey || freshKey) {
        const now = Date.now();
        pruneExpiredCacheEntries(now);
        _cache.set(fullUrl, { ts: now, data });
      }
      if (resEtag) {
        if (data && typeof data === "object") {
          (data as { _etag?: string })._etag = resEtag;
        }
        _etagCache.set(fullUrl, { etag: resEtag, data });
      }
    }
    return data;
  })();

  if (cacheKey) {
    _inflight.set(cacheKey, run);
    const cleanup = () => {
      if (_inflight.get(cacheKey) === run) _inflight.delete(cacheKey);
    };
    run.then(cleanup, cleanup);
  } else if (freshKey) {
    _freshInflight.set(freshKey, run);
    const cleanup = () => {
      if (_freshInflight.get(freshKey) === run) _freshInflight.delete(freshKey);
    };
    run.then(cleanup, cleanup);
  }
  return run;
}

function _invalidateProfile() {
  invalidateApiCache(`${getApiBase()}/api/profile`);
}

function fresh<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const fullUrl = `${getApiBase()}${path}`;
  // Reuse an already in-flight fresh GET for the same URL instead of aborting/duplicating it;
  // only drop stale cached entries when starting a brand-new network refresh.
  if (!_freshInflight.has(fullUrl)) {
    _cache.delete(fullUrl);
    _etagCache.delete(fullUrl);
  }
  return apiFetch<T>(path, { skipCache: true, dedupInflight: true, ...opts });
}

// Coming back to the page asks for the same run status from several places at once (the open
// conversation's watchdog and loader, the runs monitor, the history drawer, the push connection coming
// back up), spread over a second or more on a phone: within this long they share one request. What
// changes a run (a pushed ask_run, one started or stopped here) forgets it first.
const RUN_STATUS_SHARE_MS = 2_000;
let _runsShared: { at: number; recent: number; promise: Promise<AskRunSummary[]> } | null = null;
const _runShared = new Map<string, { at: number; promise: Promise<AskRunStatus> }>();

/** The next ask for the run list and this conversation's run (every one's, without an id) goes to the server. */
export function forgetRunStatus(conversationId?: string): void {
  _runsShared = null;
  if (conversationId) _runShared.delete(conversationId);
  else _runShared.clear();
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  const aborted = () => new DOMException("Aborted", "AbortError");
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const RESUME_FETCH_TIMEOUT_MS = 8_000;

/** Runs going, and those finished in the last `recentSeconds`. A shared answer may reach further back. */
function listAskRunsShared(recentSeconds: number, opts?: { force?: boolean; timeoutMs?: number }): Promise<AskRunSummary[]> {
  const now = Date.now();
  const shared = _runsShared;
  if (!opts?.force && shared && shared.recent >= recentSeconds && now - shared.at < RUN_STATUS_SHARE_MS) return shared.promise;
  const promise = fresh<AskRunSummary[]>(`/api/ask/runs${recentSeconds > 0 ? `?recent=${recentSeconds}` : ""}`, {
    timeoutMs: opts?.timeoutMs ?? RESUME_FETCH_TIMEOUT_MS,
    dedupInflight: !opts?.force,
  });
  const entry = { at: now, recent: recentSeconds, promise };
  _runsShared = entry;
  // A failure isn't shared: the next ask tries again
  promise.catch(() => {
    if (_runsShared === entry) _runsShared = null;
  });
  return promise;
}

function getAskRunStatusShared(
  conversationId: string,
  signal?: AbortSignal,
  opts?: { force?: boolean; timeoutMs?: number },
): Promise<AskRunStatus> {
  const now = Date.now();
  const shared = _runShared.get(conversationId);
  if (!opts?.force && shared && now - shared.at < RUN_STATUS_SHARE_MS) return abortable(shared.promise, signal);
  for (const [id, e] of _runShared) if (now - e.at >= RUN_STATUS_SHARE_MS) _runShared.delete(id);
  const timeoutMs = opts?.timeoutMs ?? RESUME_FETCH_TIMEOUT_MS;
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(new DOMException("Run status timed out", "AbortError")), timeoutMs);
  const promise = authFetch(`${getApiBase()}/api/ask/conversations/${conversationId}/run`, {
    signal: timeoutCtrl.signal,
    cache: "no-store",
  })
    .then(async (res): Promise<AskRunStatus> => {
      if (res.status === 404) return { ok: true, run: null };
      if (!res.ok) return { ok: false, run: null };
      return { ok: true, run: await res.json() };
    })
    .finally(() => clearTimeout(timer));
  const entry = { at: now, promise };
  _runShared.set(conversationId, entry);
  const drop = () => {
    if (_runShared.get(conversationId) === entry) _runShared.delete(conversationId);
  };
  promise.then((s) => !s.ok && drop(), drop);
  return abortable(promise, signal);
}

const post = <T = Json>(path: string, body?: unknown) =>
  apiFetch<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T = Json>(path: string, body: unknown) => apiFetch<T>(path, { method: "PUT", body: JSON.stringify(body) });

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
  } catch {
    /* ignore non-JSON */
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
      } catch {
        /* ignore */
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
        localStorage.removeItem("dr_token");
        if (!onAuthPage) window.location.href = "/auth/login";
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
    }).catch(() => {});
    throw err;
  }
}

export interface SystemSettingItem {
  key: string;
  value: number | boolean;
  default_value: number | boolean;
  type: "number" | "boolean";
  min?: number;
  max?: number;
  source: "default" | "override";
  updated_at: string | null;
}

export interface SystemSettingsResponse {
  items: SystemSettingItem[];
  values: Record<string, number | boolean>;
  updated?: string[];
}

export type SystemSettingsPatch = Record<string, number | boolean | null>;

export type SystemSettingsResult =
  | { supported: true; data: SystemSettingsResponse }
  | { supported: false; status: number };

export interface LatencyStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface MetricsAnomaly {
  code: string;
  severity: "warn" | "critical";
  message: string;
  value: number;
  threshold: number;
}

export interface AdminMetricsSnapshot {
  pod_id: string;
  build_sha: string;
  uptime_seconds: number;
  captured_at: string;
  anomalies: MetricsAnomaly[];
  handover: {
    drains: number;
    adopts: number;
    single_hop_adopts: number;
    deferred_adopts: number;
    failures: number;
    adopt_ms: LatencyStats;
  };
  sse: {
    active_event_streams: number;
    active_run_streams: number;
    first_chunk_ms: LatencyStats;
  };
  ai_provider: {
    calls: number;
    errors: number;
    retries: number;
    latency_ms: LatencyStats;
    by_provider: Record<
      string,
      { calls: number; errors: number; retries: number; latency_ms: LatencyStats }
    >;
  };
  embedding: {
    calls: number;
    errors: number;
    latency_ms: LatencyStats;
  };
  device_ws: {
    connected: number;
    connects: number;
    disconnects: number;
  };
  http_api: {
    requests: number;
    status_5xx: number;
    latency_ms: LatencyStats;
  };
}

export interface AdminMetricsHistoryPoint {
  captured_at: string;
  build_sha: string;
  pod_id?: string;
  http_requests: number;
  http_5xx: number;
  http_p50_ms: number;
  http_p95_ms: number;
  http_p99_ms: number;
  sse_first_chunk_p95_ms: number;
  ai_calls: number;
  ai_errors: number;
  ai_p95_ms: number;
  device_ws_connected: number;
  anomalies_count: number;
}

export interface AdminMetricsVersionSummary {
  build_sha: string;
  samples: number;
  first_seen: string;
  last_seen: string;
  http_requests: number;
  http_5xx: number;
  error_rate_pct: number;
  http_p50_ms: number;
  http_p95_ms: number;
  http_p99_ms: number;
  sse_first_chunk_p95_ms: number;
  ai_calls: number;
  ai_errors: number;
  ai_error_rate_pct: number;
  ai_p95_ms: number;
}

export interface AdminMetricsHistoryResponse {
  hours: number;
  group_by: "timeline" | "version";
  series: AdminMetricsHistoryPoint[];
  by_version: AdminMetricsVersionSummary[];
}

export const api = {
  // === Health, learning, evals ===
  getHealthOverview: () => fresh<Json>("/api/health/overview"),
  getEvals: () => fresh<Json>("/api/learning/evals"),
  /** Score retrieval now; rebuild first generates a new question set. */
  runEval: (rebuild = false) => post<Json>(`/api/learning/evals/run?rebuild=${rebuild}`),
  getReviews: () => fresh<Json>("/api/learning/reviews"),
  startReview: () => post<Json>("/api/learning/review"),
  /** {pending, accepted, dismissed, ...}: things the user keeps telling the AI. */
  getCorrections: () => fresh<Json>("/api/learning/corrections"),
  acceptCorrection: (id: string, opts: { statement?: string; general?: boolean } = {}) =>
    post(`/api/learning/corrections/${id}/accept`, {
      ...(opts.statement !== undefined ? { statement: opts.statement } : {}),
      ...(opts.general ? { general: true } : {}),
    }),
  dismissCorrection: (id: string) => post(`/api/learning/corrections/${id}/dismiss`),
  batchCorrections: (body: { action: "accept" | "dismiss"; ids?: string[]; min_times?: number; older_than_days?: number }) =>
    post<Json>("/api/learning/corrections/batch", body),
  /** Weekly learning eval: {latest, trend, regression, stale}. */
  getOutcomes: () => fresh<Json>("/api/learning/outcomes"),
  runOutcomes: () => post<Json>("/api/learning/outcomes/run"),
  /** Completion check: switch, per-device hook status, claims in the last 30 days. */
  getGuard: () => fresh<GuardOverview>("/api/learning/guard"),
  setGuard: (enabled: boolean) => put<{ enabled: boolean }>("/api/learning/guard", { enabled }),

  // === Skills ===
  /** {drafts, published, archived, counts, devices} */
  getSkills: () => fresh<Json>("/api/skills"),
  /** edits: title / description / body / slug / project. Editing a published skill ships a new version. */
  editSkill: (id: string, edits: Json) => put(`/api/skills/${id}`, edits),
  publishSkill: (id: string, edits: Json = {}) => post(`/api/skills/${id}/publish`, edits),
  /** action: dismiss | retire | restore | update/apply | update/discard */
  skillAction: (id: string, action: string) => post(`/api/skills/${id}/${action}`),
  batchPublishSkills: (body: { ids?: string[]; min_seen?: number; apply_updates?: boolean } = {}) =>
    post<Json>("/api/skills/batch/publish", body),
  batchDismissSkills: (body: { ids?: string[]; older_than_days?: number; max_seen?: number } = {}) =>
    post<Json>("/api/skills/batch/dismiss", body),

  // === Todos ===
  /** {open, closed, counts} */
  getTodos: () => fresh<Json>("/api/todos"),
  addTodo: (title: string, extra: { detail?: string; due?: string; project?: string } = {}) =>
    post("/api/todos", { title, ...extra }),
  /** fields: title / detail / project / due ("" clears) / status (open | done | dropped) */
  updateTodo: (id: string, fields: Json) => put(`/api/todos/${id}`, fields),

  // === Devices ===
  getDevices: () =>
    dedupeFetch(
      `get:${getApiBase()}/api/devices`,
      () => apiFetch<DeviceSummary[]>("/api/devices"),
      3_000,
    ),
  /** The device list straight from the server (who is online changes by the second; the 60 s cache would hide it). */
  getDevicesFresh: () =>
    dedupeFetch(
      `fresh:${getApiBase()}/api/devices`,
      () => fresh<DeviceSummary[]>("/api/devices"),
      0,
    ),
  listDeviceDirectories: (deviceId: string, path = "", showHidden = false) => {
    const qs = new URLSearchParams();
    if (path.trim()) qs.set("path", path.trim());
    if (showHidden) qs.set("show_hidden", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return fresh<RemoteDirectoryListResponse>(`/api/devices/${encodeURIComponent(deviceId)}/dirs${suffix}`);
  },
  createDeviceDirectory: (deviceId: string, parent: string, name: string) =>
    post<RemoteDirectoryCreateResponse>(`/api/devices/${encodeURIComponent(deviceId)}/dirs`, { parent, name }),

  // === Push notifications ===
  getNotifySettings: () => fresh<Json>("/api/notify/settings"),
  updateNotifySettings: (fields: Json) => put("/api/notify/settings", fields),
  registerDeviceToken: (token: string, platform = "mobile") =>
    post("/api/notify/device-token", { token, platform }),
  sendTestNotification: () => post("/api/notify/test"),
  getNotificationFeed: (since?: string) =>
    fresh<Array<{ id: string; title: string; body: string; kind?: string; created_at: string; url?: string }>>(
      since ? `/api/notify/feed?since=${encodeURIComponent(since)}` : "/api/notify/feed"
    ),

  // === Memory tiers & dreaming ===
  getMemoryTiers: () => fresh<Json>("/api/memory/tiers"),
  getDreamJournals: (limit = 20, offset = 0) => fresh<Json>(`/api/memory/dreams?limit=${limit}&offset=${offset}`),
  getDreamJournal: (id: string) => apiFetch<Json>(`/api/memory/dreams/${id}`),
  triggerDream: (daysBack = 1, range: { start?: string; end?: string } = {}) =>
    post("/api/memory/dream", {
      days_back: daysBack,
      ...(range.start ? { start_date: range.start } : {}),
      ...(range.end ? { end_date: range.end } : {}),
    }),
  triggerDreamBackfill: (chunkDays = 3, maxChunks = 30) =>
    post("/api/memory/dream/backfill", { chunk_days: chunkDays, max_chunks: maxChunks, run_async: true }),
  getDreamBackfillStatus: () => fresh<Json>("/api/memory/dream/backfill/status"),
  bootstrapMemories: () => post("/api/memory/bootstrap"),
  reviveCoreMemory: (id: string) => post(`/api/memory/core/${id}/revive`),
  /** All core memories, including dormant and superseded ones. */
  getCoreMemories: () => fresh<Json[]>("/api/memory/core"),

  getProfile: () => apiFetch<ProfileState>("/api/profile"),
  getUserBlueprint: (refresh = false) =>
    refresh
      ? fresh<UserBlueprintData>("/api/profile/blueprint?refresh=true")
      : apiFetch<UserBlueprintData>("/api/profile/blueprint"),
  setBlueprintSettings: (auto: boolean) =>
    apiFetch<{ auto: boolean }>("/api/profile/blueprint/settings", {
      method: "PUT", body: JSON.stringify({ auto }),
    }).finally(_invalidateProfile),
  setProfilePitfallSettings: (enabled: boolean) =>
    apiFetch<{ enabled: boolean }>("/api/profile/pitfalls/settings", {
      method: "PUT", body: JSON.stringify({ enabled }),
    }).finally(_invalidateProfile),
  regenerateProfileDraft: () =>
    apiFetch<{ status: ProfileDraftStatus; draft: ProfileVersion | null }>(
      "/api/profile/draft/regenerate", { method: "POST" },
    ).finally(_invalidateProfile),
  saveProfileDraft: (content: string) =>
    apiFetch<{ draft: ProfileVersion }>("/api/profile/draft", {
      method: "PUT", body: JSON.stringify({ content }),
    }).finally(_invalidateProfile),
  discardProfileDraft: () =>
    apiFetch<{ status: string }>("/api/profile/draft", { method: "DELETE" }).finally(_invalidateProfile),
  publishProfile: (content?: string) =>
    apiFetch<{ published: ProfileVersion }>("/api/profile/publish", {
      method: "POST", body: JSON.stringify(content === undefined ? {} : { content }),
    }).finally(_invalidateProfile),
  rollbackProfile: (version: number) =>
    apiFetch<{ published: ProfileVersion; rolled_back_from: number }>("/api/profile/rollback", {
      method: "POST", body: JSON.stringify({ version }),
    }).finally(_invalidateProfile),
  setProfileTargets: (deviceId: string, targets: string[]) =>
    apiFetch<{ device_id: string; targets: string[] }>(
      `/api/profile/devices/${encodeURIComponent(deviceId)}/targets`,
      { method: "PUT", body: JSON.stringify({ targets }) },
    ).finally(_invalidateProfile),
  simulateProfile: (prompt: string, scenario?: string) =>
    apiFetch<{
      reply: string;
      triggered_dimension: "brain" | "communication" | "tech" | "execution" | "project" | "all";
      triggered_rule?: string;
      compliance_status: "pass" | "intercepted" | "adapted";
      latency_ms: number;
    }>("/api/profile/simulate", {
      method: "POST",
      body: JSON.stringify({ prompt, scenario }),
    }),
  // Digital Twin Cartoon Avatar API
  getAvatarSettings: () => fresh<AvatarSettings>("/api/profile/avatar"),
  saveAvatarSettings: (body: AvatarSettings) =>
    apiFetch<{ status: string; settings: AvatarSettings }>("/api/profile/avatar", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteAccount: (confirmation: string) =>
    apiFetch<{ success: boolean; message: string }>("/api/profile/account", {
      method: "DELETE",
      body: JSON.stringify({ confirmation }),
    }),
  generateAvatarFromPhoto: (body: { photo_data?: string; gender?: string; style_preference?: string }) =>
    apiFetch<AvatarGenerateResult>("/api/profile/avatar/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getPublicStats: () => apiFetch<PublicStats>("/api/public/stats"),

  // 24/7 Always-On Proactive Agent API
  getProactiveSettings: () => fresh<ProactiveSettings>("/api/proactive/settings"),
  updateProactiveSettings: (body: Partial<ProactiveSettings>) =>
    apiFetch<{ status: string; settings: ProactiveSettings }>("/api/proactive/settings", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testMorningBrief: () =>
    apiFetch<{ status: string; message: string }>("/api/proactive/test-morning-brief", { method: "POST" }),
  testEveningReflection: () =>
    apiFetch<{ status: "ok" | "empty"; message: string }>("/api/proactive/test-evening-reflection", { method: "POST" }),

  // Custom User LLM API
  getLLMSettings: () => fresh<LLMProfileResponse>("/api/profile/llm"),
  updateLLMSettings: (body: LLMUpdateRequest) =>
    apiFetch<{ status: string; settings: LLMSettingsData }>("/api/profile/llm", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  getAgentRunSettings: () => fresh<AgentRunSettings>("/api/profile/llm/agent"),
  updateAgentRunSettings: (body: { claude_memento_client?: boolean }) =>
    apiFetch<AgentRunSettings>("/api/profile/llm/agent", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testLLMConnection: (body: LLMTestRequest) =>
    apiFetch<LLMTestResponse>("/api/profile/llm/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getRetrievalSettings: () => fresh<RetrievalSettingsResponse>("/api/profile/llm/retrieval"),
  updateRetrievalSettings: (body: RetrievalUpdateRequest) =>
    apiFetch<RetrievalSettingsResponse>("/api/profile/llm/retrieval", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testRerankConnection: (body: { api_url: string; api_key?: string; model?: string; timeout_ms?: number }) =>
    apiFetch<RerankTestResponse>("/api/profile/llm/retrieval/test-rerank", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  testEmbeddingConnection: (body: { api_mode: "openai" | "local"; api_url: string; api_key?: string; model?: string }) =>
    apiFetch<EmbeddingTestResponse>("/api/profile/llm/retrieval/test-embedding", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // 24/7 Autonomous Missions API
  getMissions: (status?: string) =>
    fresh<AgentMissionItem[]>(status ? `/api/missions?status=${encodeURIComponent(status)}` : "/api/missions"),
  getMissionDetail: (id: string) => fresh<AgentMissionItem>(`/api/missions/${id}`),
  createMission: (body: { title: string; goal: string; risk_level?: string; context?: unknown }) =>
    apiFetch<{ id: string; status: string; title: string }>("/api/missions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  approveMission: (id: string) =>
    apiFetch<{ status: string; message: string }>(`/api/missions/${id}/approve`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  rejectMission: (id: string, reason?: string) =>
    apiFetch<{ status: string; message: string }>(`/api/missions/${id}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason: reason || "用户驳回" }),
    }),

  // 24/7 Life Rhythm, Screen Time & AI Decision Advisor
  getLifeRhythm: (days = 7, tzOffset?: number) => {
    const tz = tzOffset !== undefined ? tzOffset : new Date().getTimezoneOffset();
    return fresh<DailyLifeRhythm[]>(`/api/life/rhythm?days=${days}&tz_offset=${tz}`);
  },
  syncLifeRhythm: (days = 7, tzOffset?: number) => {
    const tz = tzOffset !== undefined ? tzOffset : new Date().getTimezoneOffset();
    return apiFetch<{ status: string; synced_days: number; records: DailyLifeRhythm[] }>("/api/life/rhythm/sync", {
      method: "POST",
      body: JSON.stringify({ days, tz_offset: tz }),
    });
  },
  recordLifeRhythm: (body: {
    log_date?: string;
    wakeup_time?: string;
    bedtime?: string;
    sleep_hours?: number;
    app_usages: Array<{ name: string; minutes: number; category?: string }>;
  }) => apiFetch<{ status: string; id: string }>("/api/life/rhythm", { method: "POST", body: JSON.stringify(body) }),
  getLifeAdvice: (log_date?: string) =>
    apiFetch<{ status: string; advice: string }>(log_date ? `/api/life/rhythm/advice?log_date=${log_date}` : "/api/life/rhythm/advice", {
      method: "POST",
    }),
  populateSampleLifeRhythm: () =>
    apiFetch<{ status: string; message: string; advice: string }>("/api/life/rhythm/sample", { method: "POST" }),
  clearLifeRhythms: (log_date?: string) =>
    apiFetch<{ status: string; deleted_count: number }>(log_date ? `/api/life/rhythm/clear?log_date=${log_date}` : "/api/life/rhythm/clear", {
      method: "POST",
    }),
  parseScreenTimeImage: (image: string) =>
    apiFetch<{ status: string; log_date: string; apps_count: number; total_screen_minutes: number; apps: unknown[] }>("/api/life/rhythm/parse-image", {
      method: "POST",
      body: JSON.stringify({ image }),
    }),

  getTools: () =>
    dedupeFetch(
      `get:${getApiBase()}/api/tools`,
      () => apiFetch<ToolSummary[]>("/api/tools"),
      5_000,
    ),
  getTool: (id: string) => apiFetch<ToolDetail>(`/api/tools/${id}`),
  getToolFiles: (id: string, category?: string, offset = 0, limit = 50) => {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (category) params.set("category", category);
    return apiFetch<DocumentSummary[]>(`/api/tools/${id}/files?${params}`);
  },
  getDocument: (id: string, signal?: AbortSignal) => apiFetch<DocumentDetail>(`/api/documents/${id}`, { signal, skipCache: !!signal, timeoutMs: 20000 }),
  getConversation: (id: string) => apiFetch<ConversationMeta>(`/api/conversations/${id}`),
  getMessages: (id: string, offset = 0, limit = 50) =>
    apiFetch<MessagesResponse>(`/api/conversations/${id}/messages?offset=${offset}&limit=${limit}`),
  getDailyDates: (days = 30) => {
    const tz = new Date().getTimezoneOffset();
    return apiFetch<DailyDate[]>(`/api/daily?days=${days}&tz_offset=${tz}`);
  },
  getDaily: (date: string) => {
    const tz = new Date().getTimezoneOffset();
    return apiFetch<DailyDetail>(`/api/daily/${date}?tz_offset=${tz}`);
  },
  search: (q: string, tool?: string, offset = 0, limit = 20, deviceId?: string) => {
    const params = new URLSearchParams({ q, offset: String(offset), limit: String(limit) });
    if (tool) params.set("tool", tool);
    if (deviceId) params.set("device_id", deviceId);
    return apiFetch<SearchResult>(`/api/search?${params}`);
  },
  // === Remote device tasks ===
  listDeviceTasks: (deviceId?: string, status?: string, limit = 50) => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (deviceId) p.set("device_id", deviceId);
    if (status) p.set("status", status);
    return apiFetch<DeviceTask[]>(`/api/tasks?${p}`);
  },
  getDeviceTask: (taskId: string) => apiFetch<DeviceTask>(`/api/tasks/${taskId}`),
  dispatchDeviceTask: (
    deviceId: string,
    action: "shell" | "agent",
    payload: Record<string, unknown>,
    timeoutSeconds = 7200
  ) =>
    apiFetch<DeviceTask>(`/api/tasks/dispatch/${deviceId}`, {
      method: "POST",
      body: JSON.stringify({ action, payload, timeout_seconds: timeoutSeconds }),
    }),
  cancelDeviceTask: (taskId: string) =>
    apiFetch<DeviceTask>(`/api/tasks/${taskId}/cancel`, { method: "POST" }),
  listPlans: () => apiFetch<AgentPlan[]>("/api/plans", { skipCache: true }),
  getPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}`, { skipCache: true }),
  createPlan: (input: CreatePlanInput) =>
    apiFetch<AgentPlan>("/api/plans", { method: "POST", body: JSON.stringify(input) }),
  startPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/start`, { method: "POST" }),
  cancelPlan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/cancel`, { method: "POST" }),
  replan: (planId: string) => apiFetch<AgentPlan>(`/api/plans/${planId}/replan`, { method: "POST" }),
  editPlanSteps: (planId: string, steps: Partial<PlanStep>[]) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps`, { method: "PUT", body: JSON.stringify({ steps }) }),
  retryPlanStep: (planId: string, stepId: string) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps/${encodeURIComponent(stepId)}/retry`, { method: "POST" }),
  cancelPlanStep: (planId: string, stepId: string) =>
    apiFetch<AgentPlan>(`/api/plans/${planId}/steps/${encodeURIComponent(stepId)}/cancel`, { method: "POST" }),
  getBacklinks: (docId: string) =>
    apiFetch<BacklinksResult>(`/api/documents/${docId}/backlinks`),
  register: (email: string, password: string, name?: string, inviteCode?: string) =>
    apiFetch<UserInfo>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, name, invite_code: inviteCode }),
    }),
  getRegistrationMode: () =>
    apiFetch<{ mode: "open" | "invite_only" | "closed"; has_any_user: boolean; github_enabled: boolean; sso_enabled?: boolean; sso_name?: string; password_login?: boolean }>("/api/auth/registration-mode"),
  login: (email: string, password: string) =>
    apiFetch<TokenResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  getMe: (token: string) => apiFetch<UserInfo>("/api/auth/me", { token }),
  updateProfile: (token: string, data: { name?: string | null; avatar_url?: string | null }) =>
    apiFetch<UserInfo>("/api/auth/me", {
      method: "PATCH",
      token,
      body: JSON.stringify(data),
    }),
  uploadAvatar: async (token: string, file: File): Promise<UserInfo> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${getApiBase()}/api/auth/me/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text();
      let msg = txt;
      try {
        const parsed = JSON.parse(txt);
        if (parsed.detail) msg = parsed.detail;
      } catch { /* fallback to txt */ }
      throw new Error(msg);
    }
    return await res.json();
  },
  deleteAvatar: (token: string) =>
    apiFetch<UserInfo>("/api/auth/me/avatar", { method: "DELETE", token }),
  refreshToken: (token: string) =>
    apiFetch<TokenResponse>("/api/auth/refresh", { method: "POST", token }),
  getWechatTicket: () => apiFetch<{ ticket: string; expires_in: number }>("/api/auth/wechat/ticket", { skipCache: true }),
  pollWechatTicket: (ticket: string) =>
    apiFetch<{
      status: "pending" | "success" | "expired" | "not_found" | "registration_closed" | "account_disabled";
      access_token?: string;
      user_id?: string;
      role?: string;
      detail?: string;
    }>(`/api/auth/wechat/poll?ticket=${encodeURIComponent(ticket)}`, { skipCache: true }),
  // === Account-level backup/restore ===
  //
  // exportData hits a binary endpoint so we go around apiFetch's
  // JSON-only flow: fresh fetch with the Bearer header, response.blob()
  // to get the .zip body, then trigger a download via a hidden <a>.
  //
  // importData uploads a multipart body — also off the apiFetch path
  // because that helper hardcodes Content-Type: application/json.
  exportData: async (token: string, includeLogs: boolean): Promise<{ blob: Blob; filename: string; counts: string }> => {
    const url = `${getApiBase()}/api/data/export?include_access_logs=${includeLogs ? "true" : "false"}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Export failed: HTTP ${res.status} ${await res.text()}`);
    const cd = res.headers.get("Content-Disposition") || "";
    const m = cd.match(/filename="?([^";]+)"?/i);
    const filename = m?.[1] ?? `memento-export-${new Date().toISOString().slice(0, 10)}.zip`;
    return {
      blob: await res.blob(),
      filename,
      counts: res.headers.get("X-Memento-Counts") || "",
    };
  },
  importData: async (token: string, file: File): Promise<{
    ok: boolean;
    machine_id: string;
    counts: Record<string, number>;
    warnings: string[];
  }> => {
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${getApiBase()}/api/data/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Import failed: HTTP ${res.status} ${txt}`);
    }
    return await res.json();
  },
  rotateCollectorToken: (token: string) =>
    apiFetch<UserInfo>("/api/auth/me/rotate-collector-token", { method: "POST", token }),
  getProjectTimeline: (projectId: string, offset = 0, limit = 50, category?: string, order = "desc") => {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit), order });
    if (category) params.set("category", category);
    return apiFetch<TimelineResponse>(`/api/projects/${projectId}/timeline?${params}`);
  },
  listAskConversations: (deviceId?: string, limit?: number, offset?: number, opts?: { skipCache?: boolean; timeoutMs?: number }) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    if (limit !== undefined && limit !== null && limit > 0) {
      params.set("limit", String(limit));
    }
    if (offset !== undefined && offset !== null && offset >= 0) {
      params.set("offset", String(offset));
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AskConversationSummary[]>(`/api/ask/conversations${q}`, opts);
  },
  getAskConversation: (id: string, limit?: number, opts?: FetchOptions & { before?: number }) => {
    const params = new URLSearchParams();
    if (limit && limit > 0) params.set("limit", String(limit));
    if (opts?.before !== undefined && opts.before !== null) params.set("before", String(opts.before));
    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AskConversationDetail>(
      `/api/ask/conversations/${id}${qs}`,
      { skipCache: true, ...opts }
    );
  },
  updateAskConversation: (
    id: string,
    patch: Partial<{
      title: string;
      device_id: string;
      cwd: string;
      execution_mode: string;
      model: string;
      effort: string;
      project_id: string;
      session_id: string;
      worktree: boolean;
      source_device_id: string;
      compact_mode: boolean;
      pinned: boolean;
      config: ConversationConfig;
    }>
  ) => {
    // Bust both list (/api/ask/conversations?limit=...) and detail (/api/ask/conversations/:id) caches
    // before AND after the PATCH so neither pre-PATCH cache hits nor mid-PATCH list fetches leave stale pin/title state.
    invalidateApiCache("/api/ask/conversations");
    return apiFetch<{ ok: boolean; config?: ConversationConfig }>(`/api/ask/conversations/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).finally(() => {
      invalidateApiCache("/api/ask/conversations");
    });
  },
  deleteAskConversation: (id: string) => {
    invalidateApiCache("/api/ask/conversations");
    return apiFetch<{ ok: boolean }>(`/api/ask/conversations/${id}`, { method: "DELETE" }).finally(() => {
      invalidateApiCache("/api/ask/conversations");
    });
  },
  compactAskConversation: (id: string, keepRecent = 4) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    return apiFetch<{
      ok: boolean;
      compacted: boolean;
      reason?: string;
      before_tokens: number;
      after_tokens: number;
      saved_tokens: number;
      compacted_turns?: number;
      kept_turns?: number;
      summary?: string;
      stats?: {
        estimated_tokens: number;
        raw_tokens?: number;
        budget_tokens: number;
        total_turns?: number;
        active_turns?: number;
        compacted_turns?: number;
        has_checkpoint?: boolean;
        checkpoint_summary?: string;
        updated_at?: string | null;
        compact_recommended?: boolean;
      };
    }>(`/api/ask/conversations/${encodeURIComponent(id)}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keep_recent: keepRecent }),
    });
  },
  resetAskConversationCompact: (id: string) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    return apiFetch<{ ok: boolean }>(`/api/ask/conversations/${encodeURIComponent(id)}/compact`, {
      method: "DELETE",
    });
  },
  handoffAskConversation: (
    id: string,
    body: {
      target_execution_mode: string;
      target_device_id?: string;
      target_model?: string;
      target_effort?: string;
      instruction?: string;
      max_recent_turns?: number;
      title?: string;
    },
  ) => {
    invalidateApiCache(`/api/ask/conversations`);
    return apiFetch<ConversationHandoffResponse>(
      `/api/ask/conversations/${encodeURIComponent(id)}/handoff`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  },
  rewindAskConversation: (
    id: string,
    body: { keep_turns: number; restore_checkpoint_ref?: string; device_id?: string; cwd?: string },
  ) => {
    invalidateApiCache(`/api/ask/conversations/${id}`);
    invalidateApiCache(`/api/ask/conversations`);
    return apiFetch<{
      ok: boolean;
      id: string;
      keep_turns: number;
      removed_turns: number;
      total_turns: number;
      checkpoint_restored: boolean;
      backup_ref?: string | null;
    }>(`/api/ask/conversations/${encodeURIComponent(id)}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    });
  },
  getGitDiff: (body: {
    device_id: string;
    cwd: string;
    base_ref?: string;
    target_ref?: string;
    file_path?: string;
  }) =>
    apiFetch<GitDiffResponse>("/api/git/diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  restoreGitCheckpoint: (body: {
    device_id: string;
    cwd: string;
    target_ref: string;
  }) =>
    apiFetch<GitRestoreResponse>("/api/git/checkpoint/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  deliverGitChanges: (body: {
    device_id: string;
    cwd: string;
    message: string;
    files?: string[];
    push?: boolean;
    create_pr?: boolean;
    pr_title?: string;
    pr_body?: string;
    pr_base?: string;
  }) =>
    apiFetch<GitDeliverResponse>("/api/git/deliver", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  /** Git repositories in a project folder on the device (itself first when it is one). */
  listGitRepos: (body: { device_id: string; cwd: string }) =>
    apiFetch<{ repos: string[] }>("/api/git/repos", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  /** Pull requests of the repo at `cwd` on the device (through its signed-in gh). */
  listPullRequests: (body: { device_id: string; cwd: string; state?: "open" | "closed" | "merged" | "all" }) =>
    apiFetch<{ prs: PullRequestSummary[] }>("/api/git/prs", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  getPullRequest: (body: { device_id: string; cwd: string; number: number }) =>
    apiFetch<PullRequestDetail>("/api/git/pr", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  mergePullRequest: (body: { device_id: string; cwd: string; number: number; method?: "rebase" | "squash" | "merge"; delete_branch?: boolean }) =>
    apiFetch<{ ok: boolean; method: string; output: string }>("/api/git/pr/merge", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  watchPullRequestChecks: (body: { device_id: string; cwd: string; number: number }) =>
    apiFetch<{ ok: boolean }>("/api/git/pr/watch-checks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  getPullRequestCheckLogs: (body: { device_id: string; cwd: string; check_url?: string; head_branch?: string; check_name?: string }) =>
    apiFetch<{ ok: boolean; run_id: string; job_id: string | null; check_name: string | null; log: string; truncated: boolean }>("/api/git/pr/check-logs", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  getWorktreeStatus: (body: { device_id: string; worktree_path: string }) =>
    apiFetch<{
      ok: boolean;
      exists: boolean;
      path?: string;
      repo?: string;
      branch?: string;
      target_branch?: string;
      ahead?: number;
      dirty_count?: number;
      dirty_files?: string[];
      error?: string;
    }>("/api/git/worktree/status", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  mergeWorktree: (body: {
    device_id: string;
    worktree_path: string;
    repo_root?: string;
    branch?: string;
    strategy?: "merge" | "squash" | "rebase";
    target_branch?: string;
    message?: string;
    cleanup?: boolean;
    conversation_id?: string;
  }) =>
    apiFetch<{ ok: boolean; summary?: string; commit_sha?: string; cleaned?: boolean; error?: string }>("/api/git/worktree/merge", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  cleanupWorktree: (body: {
    device_id: string;
    worktree_path: string;
    repo_root?: string;
    branch?: string;
    delete_branch?: boolean;
    conversation_id?: string;
  }) =>
    apiFetch<{ ok: boolean; removed?: boolean; branch_deleted?: boolean; error?: string }>("/api/git/worktree/cleanup", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  listWorkspaceFiles: (body: { device_id: string; cwd: string }) =>
    apiFetch<{ ok: boolean; cwd: string; files: string[]; truncated: boolean }>("/api/git/files/list", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  readWorkspaceFile: (body: { device_id: string; cwd: string; path: string }) =>
    apiFetch<{ ok: boolean; path: string; binary: boolean; size: number; content: string }>("/api/git/files/read", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  writeWorkspaceFile: (body: { device_id: string; cwd: string; path: string; content: string }) =>
    apiFetch<{ ok: boolean; path: string; size: number }>("/api/git/files/write", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), skipCache: true,
    }),
  /** The user's model writes the commit message and a PR title / description for the device's changes. */
  suggestGitMessage: (body: { device_id: string; cwd: string; files?: string[]; base_ref?: string; target_ref?: string }) =>
    apiFetch<{ message: string; pr_title: string; pr_body: string; branch?: string }>("/api/git/suggest-message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      skipCache: true,
    }),
  listAskRuns: (recentSeconds = 0, opts?: { force?: boolean; timeoutMs?: number }) => listAskRunsShared(recentSeconds, opts),
  /** The conversation's run; rejects on a network error, or with AbortError once `signal` aborts. */
  getAskRunStatus: (convId: string, signal?: AbortSignal, opts?: { force?: boolean; timeoutMs?: number }) =>
    getAskRunStatusShared(convId, signal, opts),
  warmupAsk: () =>
    apiFetch<{ warmed: boolean }>("/api/ask/warmup", { method: "POST" }),
  ensureConversationBySession: (body: {
    session_id: string;
    project_id?: string;
    execution_mode?: string;
    device_id?: string;
    cwd?: string;
    limit?: number;
  }) =>
    apiFetch<AskConversationDetail>("/api/ask/conversations/ensure-by-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  /** The task running for this user right now (any device); polled, so it carries no turns. */
  getRecentActiveConversation: () =>
    apiFetch<{
      id: string | null;
      title?: string;
      device_id?: string;
      execution_mode?: string;
      active_run?: boolean;
    }>("/api/ask/conversations/recent-active"),
  /** A follow-up nothing running can take: the server keeps it for the conversation's next message. */
  queueAskFollowUp: (convId: string, text: string) =>
    post<{ queued: boolean }>(`/api/ask/conversations/${encodeURIComponent(convId)}/followups`, { text }),
  withdrawAskFollowUp: (convId: string, text: string) =>
    apiFetch<{ removed: boolean }>(`/api/ask/conversations/${encodeURIComponent(convId)}/followups`, {
      method: "DELETE",
      body: JSON.stringify({ text }),
    }),
  /** The follow-ups waiting for the next message, oldest first; take hands them out once. */
  getAskFollowUps: (convId: string, take = false) =>
    fresh<{ items: Array<{ text: string; at?: number }> }>(
      `/api/ask/conversations/${encodeURIComponent(convId)}/followups${take ? "?take=true" : ""}`,
    ),
  cancelAskRun: (convId: string) =>
    apiFetch<{ status: string }>(`/api/ask/conversations/${convId}/cancel`, { method: "POST" }).finally(() =>
      forgetRunStatus(convId),
    ),
  listProjects: (toolId?: string, deviceId?: string) => {
    const params = new URLSearchParams();
    if (toolId) params.set("tool_id", toolId);
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    const path = `/api/projects${q}`;
    return dedupeFetch(
      `get:${getApiBase()}${path}`,
      () => apiFetch<ProjectSummary[]>(path),
      5_000,
    );
  },
  getProject: (projectId: string) =>
    apiFetch<ProjectSummary>(`/api/projects/${projectId}`),
  getProjectConversations: (
    projectId: string,
    offset = 0,
    limit = 50,
    order = "desc",
    deviceId?: string,
    /** messagesPerSession keeps only each session's latest few (0 = all);
     *  artifacts=false skips the plan/task documents the session picker never shows */
    opts: { messagesPerSession?: number; artifacts?: boolean } = {},
  ) => {
    const params = new URLSearchParams({
      session_offset: String(offset),
      session_limit: String(limit),
      offset: String(offset),
      limit: String(limit),
      order,
    });
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only" && deviceId !== "all") {
      params.set("device_id", deviceId);
    }
    if (opts.messagesPerSession) params.set("max_messages_per_session", String(opts.messagesPerSession));
    if (opts.artifacts === false) params.set("artifacts", "false");
    return apiFetch<{
      project: { id: string; slug: string; title: string; source_path: string };
      sessions: Array<{
        session_id: string;
        title: string;
        conversation_id: string;
        timestamp: string;
        message_count: number;
        file_size_bytes?: number;
        estimated_tokens?: number;
        compact_recommended?: boolean;
        resume?: SessionResumeCost | null;
        /** The device the session ran on, as the device list names it */
        device_id?: string | null;
        device_name?: string | null;
        messages?: Array<{
          role: string;
          content: string;
          timestamp?: string;
          raw_type?: string;
          subagent_name?: string;
        }>;
      }>;
      total_sessions: number;
    }>(`/api/projects/${projectId}/conversations?${params}`);
  },

  getSessionStats: (sessionId: string) =>
    apiFetch<{
      session_id: string;
      message_count: number;
      char_count: number;
      estimated_tokens: number;
      file_size_bytes: number;
      status: "normal" | "heavy" | "overflow_risk";
      compact_recommended: boolean;
      resume?: SessionResumeCost | Record<string, never>;
    }>(`/api/conversations/${encodeURIComponent(sessionId)}/stats`),

  compactConversation: (sessionId: string, newPrompt = "", recentTurns = 6) =>
    apiFetch<{
      session_id: string;
      title: string;
      checkpoint: string;
      injected_context: string;
      new_prompt_with_context: string;
    }>(`/api/conversations/${sessionId}/compact`, {
      method: "POST",
      body: JSON.stringify({ new_prompt: newPrompt, recent_turns: recentTurns }),
    }),

  getAgentCapabilities: (tool: string, deviceId?: string, forceRefresh?: boolean) => {
    const params = new URLSearchParams({ tool });
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    if (forceRefresh) {
      params.set("fresh", "1");
    }
    return apiFetch<AgentCapabilities>(`/api/ask/capabilities?${params}`, { skipCache: forceRefresh });
  },

  getAgentQuotas: (deviceId?: string, opts?: { skipCache?: boolean }) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    const path = `/api/agent/quotas${q}`;
    const keyPrefix = opts?.skipCache ? "fresh" : "get";
    return dedupeFetch(
      `${keyPrefix}:${getApiBase()}${path}`,
      () =>
        apiFetch<AgentQuotasResponse>(
          path,
          opts?.skipCache ? { skipCache: true, dedupInflight: true } : undefined,
        ),
      opts?.skipCache ? 0 : 3_000,
    );
  },

  refreshAgentQuotas: (deviceId?: string) => {
    const params = new URLSearchParams();
    if (deviceId && deviceId !== "auto" && deviceId !== "ask_only") {
      params.set("device_id", deviceId);
    }
    const q = params.toString() ? `?${params.toString()}` : "";
    return apiFetch<AgentQuotasResponse>(`/api/agent/quotas/refresh${q}`, { method: "POST" }).finally(() => {
      invalidateApiCache("/api/agent/quotas");
    });
  },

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

  getSystemSettings: async (): Promise<SystemSettingsResult> => {
    const res = await authFetch(`${getApiBase()}/api/admin/system-settings`, {
      cache: "no-store",
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { supported: false, status: res.status };
    }
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { detail?: string; error?: string } | null;
      throw new Error(body?.detail || body?.error || `HTTP ${res.status}`);
    }
    const raw = (await res.json()) as Partial<SystemSettingsResponse>;
    return {
      supported: true,
      data: {
        items: Array.isArray(raw.items) ? raw.items : [],
        values: raw.values && typeof raw.values === "object" ? raw.values : {},
        ...(Array.isArray(raw.updated) ? { updated: raw.updated } : {}),
      },
    };
  },

  updateSystemSettings: async (patch: SystemSettingsPatch): Promise<SystemSettingsResponse> => {
    const res = await authFetch(`${getApiBase()}/api/admin/system-settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values: patch }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { detail?: string; error?: string } | null;
      throw new Error(body?.detail || body?.error || `HTTP ${res.status}`);
    }
    const raw = (await res.json()) as Partial<SystemSettingsResponse>;
    return {
      items: Array.isArray(raw.items) ? raw.items : [],
      values: raw.values && typeof raw.values === "object" ? raw.values : {},
      ...(Array.isArray(raw.updated) ? { updated: raw.updated } : {}),
    };
  },

  getAdminMetrics: (): Promise<AdminMetricsSnapshot> =>
    apiFetch<AdminMetricsSnapshot>("/api/admin/metrics", { skipCache: true }),

  getAdminMetricsHistory: (
    hours = 24,
    groupBy: "timeline" | "version" = "timeline",
  ): Promise<AdminMetricsHistoryResponse> => {
    const params = new URLSearchParams({
      hours: String(hours),
      group_by: groupBy,
    });
    return apiFetch<AdminMetricsHistoryResponse>(`/api/admin/metrics/history?${params.toString()}`, {
      skipCache: true,
    });
  },
};

export function getAdminMetrics(): Promise<AdminMetricsSnapshot> {
  return api.getAdminMetrics();
}

export function getAdminMetricsHistory(
  hours = 24,
  groupBy: "timeline" | "version" = "timeline",
): Promise<AdminMetricsHistoryResponse> {
  return api.getAdminMetricsHistory(hours, groupBy);
}

