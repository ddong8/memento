// Hardened outbound fetch for user-configurable AI/rerank/embedding/studio endpoints:
// - Enforces DNS-resolved public-IP validation (SSRF guard) unless explicitly allowed (standalone, admin default, or host allowlist)
// - Always forces `redirect: "manual"` and optionally rejects 3xx redirects (prevents open-redirect SSRF bypass)
// - Strips raw upstream error bodies on non-2xx responses to prevent internal service fingerprinting/secret leakage
import type { Settings } from "../config";
import { verifyPublicUrl } from "./public-address";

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
    await resp.body?.cancel().catch(() => {});
    return `HTTP ${resp.status}: ${summarizeUpstreamStatus(resp.status)}`;
  }
  const maxChars = Math.max(32, opts.maxBodyChars ?? 200);
  const text = (await resp.text().catch(() => "")).slice(0, maxChars);
  return text ? `HTTP ${resp.status}: ${text}` : `HTTP ${resp.status}: ${summarizeUpstreamStatus(resp.status)}`;
}

export interface SafeFetchOptions {
  /** Skip public-IP check (use ONLY for standalone mode, admin-configured defaults, or allowlisted hosts). */
  allowPrivate?: boolean;
  /** Settings used to derive default allowPrivate when `allowPrivate` is omitted. */
  settings?: Pick<Settings, "redisUrl" | "storageDir" | "webUpstream" | "allowedModelHosts"> | null;
  /** Reject 3xx responses by throwing SsrfBlockedError (default: false; callers checking resp.status handle 3xx). */
  rejectRedirects?: boolean;
  /** Custom DNS resolver (primarily for unit tests). */
  resolveDns?: (host: string) => Promise<string[]>;
  /** Custom fetch implementation (primarily for unit tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Perform an outbound HTTP request with SSRF protection:
 * 1) Validates URL scheme, hostname, and DNS-resolved IPs are all public unless `allowPrivate` is true.
 * 2) Forces `redirect: "manual"` so a public endpoint cannot 302-redirect into RFC1918 / loopback / cloud metadata.
 */
export async function safeFetch(url: string, init: RequestInit = {}, opts: SafeFetchOptions = {}): Promise<Response> {
  const allowPrivate =
    opts.allowPrivate !== undefined
      ? opts.allowPrivate
      : Boolean(opts.settings && (isStandaloneMode(opts.settings) || (opts.settings.allowedModelHosts || "").trim()));

  if (!allowPrivate) {
    const checked = await verifyPublicUrl(url, opts.resolveDns ? { resolveDns: opts.resolveDns } : undefined);
    if (!checked.ok) {
      throw new SsrfBlockedError(checked.reason);
    }
  }

  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const resp = await fetchFn(url, {
    ...init,
    redirect: "manual",
  });

  if (opts.rejectRedirects && resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new SsrfBlockedError(`目标服务返回重定向 (HTTP ${resp.status})，已拒绝自动跟随`);
  }

  return resp;
}
