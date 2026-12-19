// Hardened outbound fetch for user-configurable AI/rerank/embedding/studio/notify endpoints:
// - Enforces DNS-resolved public-IP validation (SSRF guard) unless explicitly allowed (standalone, admin default, or matching host allowlist)
// - Pins TCP connections directly to the pre-validated IP(s) via custom DNS lookup, eliminating DNS Rebinding TOCTOU
// - Always forces `redirect: "manual"` and optionally rejects 3xx redirects (prevents open-redirect SSRF bypass)
// - Strips raw upstream error bodies on non-2xx responses to prevent internal service fingerprinting/secret leakage
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

import type { Settings } from "../config";
import { isExplicitlyAllowedModelHost } from "./enterprise-policy";
import { verifyPublicUrl, type PublicUrlCheck } from "./public-address";
import { logServerDiagIfUnexpected } from "../diag-log";

export class SsrfBlockedError extends Error {
  constructor(readonly reason: string) {
    super(`目标端点被安全策略拦截: ${reason}`);
    this.name = "SsrfBlockedError";
  }
}

/** True only for embedded desktop/single-node standalone deployments (no Redis + explicit local storage or web upstream). */
export function isStandaloneMode(settings?: Pick<Settings, "redisUrl" | "storageDir" | "webUpstream"> | null): boolean {
  if (!settings) return false;
  return !settings.redisUrl && Boolean(settings.storageDir || settings.webUpstream);
}

/** Safe, non-leaking Chinese summary of an upstream HTTP status code. */
export function summarizeUpstreamStatus(status: number): string {
  if (status >= 300 && status < 400) return "目标服务返回重定向，已拒绝自动跟随";
  if (status === 401 || status === 403) return "鉴权失败，请检查 API Key 或权限配置";
  if (status === 404) return "接口路径或模型不存在";
  if (status === 429) return "请求频率受限或账户额度不足";
  if (status === 400 || status === 422) return "请求参数或模型名称不被目标服务接受";
  if (status >= 500) return "上游服务暂时不可用";
  return "上游服务返回异常状态";
}

/**
 * Produce a safe error summary from a non-200 Response.
 * For untrusted/user-custom endpoints (`stripBody = true`), cancels and discards the upstream body so internal error
 * pages, stack traces, or metadata credentials can never leak to callers.
 */
export async function safeUpstreamErrorSummary(resp: Response, opts: { stripBody?: boolean; maxBodyChars?: number } = {}): Promise<string> {
  if (opts.stripBody !== false) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("safe-fetch.safeUpstreamErrorSummary.L46", diagErr); });
    return `HTTP ${resp.status}: ${summarizeUpstreamStatus(resp.status)}`;
  }
  const maxChars = Math.max(32, opts.maxBodyChars ?? 200);
  const text = (await resp.text().catch(() => "")).slice(0, maxChars);
  return text ? `HTTP ${resp.status}: ${text}` : `HTTP ${resp.status}: ${summarizeUpstreamStatus(resp.status)}`;
}

async function normalizeRequestBody(
  body: RequestInit["body"],
  headers: Headers,
): Promise<Buffer | Readable | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    return Buffer.from(body.toString(), "utf8");
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    if (body.type && !headers.has("content-type")) headers.set("content-type", body.type);
    return Buffer.from(await body.arrayBuffer());
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    return Readable.fromWeb(body as unknown as import("node:stream/web").ReadableStream);
  }
  return Buffer.from(String(body), "utf8");
}

function singlePinnedRequest(
  parsed: URL,
  pinnedIp: string,
  method: string,
  headersObj: Record<string, string>,
  bodyData: Buffer | Readable | null,
  signal?: AbortSignal | null,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      reject(reason);
      return;
    }

    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
    const family = isIP(pinnedIp);
    if (family !== 4 && family !== 6) {
      reject(new SsrfBlockedError(`无效的固定连接地址: ${pinnedIp}`));
      return;
    }

    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
    const customLookup = (
      _hostname: string,
      options: unknown,
      callback?: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        addrFamily?: number,
      ) => void,
    ) => {
      if (typeof options === "function") {
        (options as (err: null, address: string, addrFamily: number) => void)(null, pinnedIp, family);
        return;
      }
      if (options && typeof options === "object" && "all" in options && (options as { all?: boolean }).all) {
        callback?.(null, [{ address: pinnedIp, family }]);
        return;
      }
      callback?.(null, pinnedIp, family);
    };

    const reqOpts: https.RequestOptions = {
      hostname: cleanHost,
      port,
      path: parsed.pathname + parsed.search,
      method,
      headers: headersObj,
      lookup: customLookup as unknown as http.RequestOptions["lookup"],
      ...(isHttps ? { servername: cleanHost } : {}),
    };

    let settled = false;
    let onAbort: (() => void) | null = null;
    const cleanupAbort = () => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };

    const req = mod.request(reqOpts, (res) => {
      if (settled) {
        res.resume();
        return;
      }
      settled = true;
      const status = res.statusCode ?? 500;
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item);
        } else {
          respHeaders.set(k, v);
        }
      }
      res.once("close", cleanupAbort);
      const nullBodyStatus =
        status === 101 || status === 204 || status === 205 || status === 304 || method === "HEAD";
      if (nullBodyStatus) {
        res.resume();
        cleanupAbort();
        resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers: respHeaders }));
        return;
      }
      const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
      resolve(new Response(webStream, { status, statusText: res.statusMessage ?? "", headers: respHeaders }));
    });

    onAbort = () => {
      const reason =
        signal?.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      req.destroy(reason);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      cleanupAbort();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (bodyData instanceof Readable) {
      bodyData.on("error", (err) => req.destroy(err));
      bodyData.pipe(req);
    } else if (bodyData) {
      if (!Object.keys(headersObj).some((k) => k.toLowerCase() === "content-length")) {
        req.setHeader("content-length", String(bodyData.byteLength));
      }
      req.end(bodyData);
    } else {
      req.end();
    }
  });
}

const RETRYABLE_CONNECT_CODES = new Set(["ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"]);

/**
 * Execute an HTTP(S) request pinned directly to one of the pre-validated IP addresses via custom DNS lookup,
 * guaranteeing the TCP connection never performs a second OS DNS resolution (closing DNS Rebinding TOCTOU).
 */
export async function fetchPinnedResponse(
  parsed: URL,
  addresses: string[],
  init: RequestInit = {},
): Promise<Response> {
  if (!addresses.length) {
    throw new SsrfBlockedError("未获取到可用于钉死连接的公网 IP");
  }
  const method = (init.method || "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const bodyData = await normalizeRequestBody(init.body, headers);
  const headersObj: Record<string, string> = {};
  headers.forEach((v, k) => {
    headersObj[k] = v;
  });

  const candidates = bodyData instanceof Readable ? addresses.slice(0, 1) : addresses.slice(0, 4);
  let lastErr: unknown = null;
  for (const ip of candidates) {
    try {
      return await singlePinnedRequest(parsed, ip, method, headersObj, bodyData, init.signal);
    } catch (err) {
      const code = (err as { code?: string })?.code ?? "";
      if (RETRYABLE_CONNECT_CODES.has(code)) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error("Failed to connect to pinned address");
}

export interface SafeFetchOptions {
  /** Skip public-IP check (use ONLY for standalone mode, admin-configured defaults, or allowlisted hosts). */
  allowPrivate?: boolean;
  /** Settings used to derive default allowPrivate when `allowPrivate` is omitted (matches exact hostname against allowedModelHosts). */
  settings?: Pick<Settings, "redisUrl" | "storageDir" | "webUpstream" | "allowedModelHosts"> | null;
  /** Reject 3xx responses by throwing SsrfBlockedError (default: false; callers checking resp.status handle 3xx). */
  rejectRedirects?: boolean;
  /** Custom DNS resolver (primarily for unit tests). */
  resolveDns?: (host: string) => Promise<string[]>;
  /** Custom fetch implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
  /** Force IP-pinned node:http/https path even for IP literals (useful for unit tests). */
  forcePinned?: boolean;
}

/**
 * Perform an outbound HTTP request with SSRF protection:
 * 1) Validates URL scheme, hostname, and DNS-resolved IPs are all public unless `allowPrivate` is true
 *    (or the target URL's exact hostname matches `settings.allowedModelHosts`).
 * 2) Pins TCP connections for resolved hostnames directly to the validated IP(s) so DNS Rebinding cannot occur.
 * 3) Forces `redirect: "manual"` so a public endpoint cannot 302-redirect into RFC1918 / loopback / cloud metadata.
 */
export async function safeFetch(url: string, init: RequestInit = {}, opts: SafeFetchOptions = {}): Promise<Response> {
  const allowPrivate =
    opts.allowPrivate !== undefined
      ? opts.allowPrivate
      : Boolean(opts.settings && (isStandaloneMode(opts.settings) || isExplicitlyAllowedModelHost(url, opts.settings)));

  let checked: Extract<PublicUrlCheck, { ok: true }> | null = null;
  if (!allowPrivate) {
    const res = await verifyPublicUrl(url, opts.resolveDns ? { resolveDns: opts.resolveDns } : undefined);
    if (!res.ok) {
      throw new SsrfBlockedError(res.reason);
    }
    checked = res;
  }

  let resp: Response;
  if (opts.fetchImpl) {
    resp = await opts.fetchImpl(url, { ...init, redirect: "manual" });
  } else if (checked && (opts.forcePinned || !isIP(checked.host))) {
    resp = await fetchPinnedResponse(checked.url, checked.addresses, init);
  } else {
    resp = await globalThis.fetch(url, { ...init, redirect: "manual" });
  }

  if (opts.rejectRedirects && resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch((diagErr) => { logServerDiagIfUnexpected("safe-fetch.safeFetch.L289", diagErr); });
    throw new SsrfBlockedError(`目标服务返回重定向 (HTTP ${resp.status})，已拒绝自动跟随`);
  }

  return resp;
}
