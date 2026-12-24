import { isTokenScope, type MediaTicketPayload, type TokenScope } from "@memento/core";
import { logWebDiag, logWebDiagIfUnexpected } from "./diag-log";
import { _getToken, getApiBase, subscribeAuthSessionChange } from "./server-endpoint";

export type { MediaTicketPayload };

const REFRESH_LEAD_MS = 90_000;
const FAILURE_BACKOFF_MS = 15_000;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

let cachedTicket: string | null = null;
let cachedExpiresAtMs = 0;
let refreshAtMs = 0;
let renewalTimer: ReturnType<typeof setTimeout> | undefined;
let renewalUsers = 0;
const subscribers = new Set<() => void>();
let cachedOwnerToken: string | null = null;
let cachedApiBase: string | null = null;

let inflightPromise: Promise<string | null> | null = null;
let inflightController: AbortController | null = null;
let inflightOwnerToken: string | null = null;
let inflightApiBase: string | null = null;

let ticketEpoch = 0;
let retryAtMs = 0;

function notifyTicketChange(): void {
  for (const listener of subscribers) listener();
}

export function subscribeMediaTicket(listener: () => void): () => void {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

function cancelRenewal(): void {
  if (renewalTimer !== undefined) clearTimeout(renewalTimer);
  renewalTimer = undefined;
}

function scheduleRenewal(): void {
  cancelRenewal();
  if (!renewalUsers || (!refreshAtMs && !retryAtMs) || inflightPromise) return;
  const next = Math.max(refreshAtMs, retryAtMs);
  renewalTimer = setTimeout(() => {
    renewalTimer = undefined;
    const activeToken = _getToken();
    if (activeToken) void ensureMediaTicket(activeToken);
    else clearMediaTicket();
  }, Math.max(0, next - Date.now()));
}

/** Renew relative to the issued lifetime. A suspended tab also catches up on resume. */
export function startMediaTicketRenewal(): () => void {
  const resume = (event?: Event) => {
    if (document.visibilityState === "hidden") return;
    if (event?.type === "online") retryAtMs = 0;
    const token = _getToken();
    if (token) void ensureMediaTicket(token);
    else clearMediaTicket();
  };
  renewalUsers++;
  window.addEventListener("focus", resume);
  window.addEventListener("pageshow", resume);
  window.addEventListener("online", resume);
  document.addEventListener("visibilitychange", resume);
  scheduleRenewal();
  resume();
  return () => {
    window.removeEventListener("focus", resume);
    window.removeEventListener("pageshow", resume);
    window.removeEventListener("online", resume);
    document.removeEventListener("visibilitychange", resume);
    if (--renewalUsers === 0) cancelRenewal();
  };
}

function decodeBase64UrlToUtf8(segment: string): string | null {
  if (!segment || !BASE64URL_RE.test(segment)) return null;
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  if (typeof atob === "function") {
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    if (typeof TextDecoder === "function") {
      return new TextDecoder("utf-8").decode(bytes);
    }
    return bin;
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(padded, "base64").toString("utf-8");
  }
  return null;
}

function normalizeExpiresAtMs(expiresAt?: number, expiresIn?: number, nowMs = Date.now()): number {
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0) {
    return expiresAt > 1e12 ? expiresAt : expiresAt * 1000;
  }
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return nowMs + expiresIn * 1000;
  }
  return nowMs + 5 * 60 * 1000;
}

/**
 * Decodes the JWT `scope` claim on the client without verifying signature (server always enforces).
 * Missing `scope` or opaque/non-JWT tokens default to `"full"` (matching server `resolveTokenScope`),
 * while explicit scopes like `"collector_exchange"` are returned accurately so privileged UI views
 * (e.g. `/admin`) can prompt for in-place full-session elevation instead of hitting 403s.
 */
export function resolveJwtTokenScope(tok: string | null | undefined): TokenScope {
  if (typeof tok !== "string") return "full";
  const trimmed = tok.trim();
  if (!trimmed) return "full";
  const parts = trimmed.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return "full";
  try {
    const jsonText = decodeBase64UrlToUtf8(parts[1]);
    if (!jsonText) return "full";
    const payload = JSON.parse(jsonText) as { scope?: unknown } | null;
    if (!payload || typeof payload !== "object") return "full";
    if (payload.scope === undefined || payload.scope === null || payload.scope === "") return "full";
    return isTokenScope(payload.scope) ? payload.scope : "full";
  } catch (err) {
    logWebDiagIfUnexpected("media-ticket:decode-scope", err, undefined, { ignoreSyntaxError: true });
    return "full";
  }
}

/** True when a 403 error came from `requireFullAuth` rejecting a `collector_exchange` JWT. */
export function isCollectorExchangeForbiddenError(errOrMessage: unknown, status?: number): boolean {
  if (status !== undefined && status !== 403) return false;
  const msg = errOrMessage instanceof Error ? errOrMessage.message : String(errOrMessage ?? "");
  return /collector-exchanged tokens cannot access privileged endpoints/i.test(msg);
}

/**
 * Verifies that a token string is a JWT carrying a scoped media/stream ticket claim
 * (`scope === "media_ticket" || scope === "stream_ticket"`).
 * Master JWTs (`full`, `collector_exchange`, `refresh`) and arbitrary non-JWT tokens always return false
 * so long-lived credentials are never placed into URL query parameters.
 */
export function isLikelyScopedTicket(tok: string): boolean {
  if (typeof tok !== "string") return false;
  const trimmed = tok.trim();
  if (!trimmed) return false;
  const parts = trimmed.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return false;
  try {
    const jsonText = decodeBase64UrlToUtf8(parts[1]);
    if (!jsonText) return false;
    const payload = JSON.parse(jsonText) as { scope?: unknown } | null;
    if (!payload || typeof payload !== "object") return false;
    return payload.scope === "media_ticket" || payload.scope === "stream_ticket";
  } catch (err) {
    logWebDiagIfUnexpected("media-ticket:decode-jwt", err, undefined, { ignoreSyntaxError: true });
    return false;
  }
}

/** Clears the cached short-lived media ticket and cancels any pending in-flight write-back. */
export function clearMediaTicket(): void {
  ticketEpoch += 1;
  inflightController?.abort();
  inflightController = null;
  cancelRenewal();
  refreshAtMs = 0;
  cachedTicket = null;
  cachedExpiresAtMs = 0;
  cachedOwnerToken = null;
  cachedApiBase = null;
  inflightPromise = null;
  inflightOwnerToken = null;
  inflightApiBase = null;
  retryAtMs = 0;
  notifyTicketChange();
}

/** A render-safe snapshot. Never reuse a ticket after an account or server change. */
export function peekMediaTicket(): string | null {
  if (!cachedTicket || cachedExpiresAtMs <= Date.now() || cachedOwnerToken !== _getToken()) return null;
  return cachedApiBase === getApiBase().replace(/\/+$/, "") ? cachedTicket : null;
}

export function getCachedMediaTicket(): string | null {
  const ticket = peekMediaTicket();
  if (cachedTicket && Date.now() >= refreshAtMs && !inflightPromise && Date.now() >= retryAtMs) {
    // URL builders are also used during React render. Do not synchronously change the store there.
    const epoch = ticketEpoch;
    queueMicrotask(() => {
      if (ticketEpoch === epoch && !inflightPromise) void ensureMediaTicket();
    });
  }
  return ticket;
}

/**
 * Ensures a valid short-lived scoped media ticket is cached in memory and the same-origin HttpOnly
 * `memento_media_ticket` cookie is minted via `POST /api/auth/media-ticket`.
 * Deduplicates concurrent calls and binds cache entries to the caller's access token.
 */
export function ensureMediaTicket(token?: string | null, opts?: { force?: boolean }): Promise<string | null> {
  const activeToken = (token ?? _getToken())?.trim() || null;
  if (!activeToken) {
    clearMediaTicket();
    return Promise.resolve(null);
  }
  if (typeof fetch !== "function") {
    return Promise.resolve(null);
  }

  const base = getApiBase().replace(/\/+$/, "");
  const now = Date.now();
  const force = opts?.force === true;

  if (inflightPromise && inflightOwnerToken === activeToken && inflightApiBase === base) return inflightPromise;
  if (inflightPromise || (cachedOwnerToken !== null && (cachedOwnerToken !== activeToken || cachedApiBase !== base))) {
    clearMediaTicket();
  }
  if (!force && cachedTicket && now < refreshAtMs) return Promise.resolve(cachedTicket);
  if (!force && now < retryAtMs) return Promise.resolve(peekMediaTicket());
  cancelRenewal();
  cachedOwnerToken = activeToken;
  cachedApiBase = base;

  const myEpoch = ticketEpoch;
  const request = new AbortController();
  inflightController = request;
  // A hung renewal must not permanently block all subsequent media opens.
  const requestTimeout = setTimeout(() => request.abort(), 10_000);
  request.signal.addEventListener("abort", () => clearTimeout(requestTimeout), { once: true });
  const failed = () => {
    if (myEpoch !== ticketEpoch) return null;
    const remaining = cachedExpiresAtMs - Date.now();
    // A short-lived ticket may have less than the usual backoff left.
    retryAtMs = Date.now() + (remaining > 0 ? Math.min(FAILURE_BACKOFF_MS, Math.max(1000, remaining / 2)) : FAILURE_BACKOFF_MS);
    return peekMediaTicket();
  };
  const run = (async (): Promise<string | null> => {
    try {
      const res = await fetch(`${base}/api/auth/media-ticket`, {
        method: "POST",
        signal: request.signal,
        credentials: "include",
        headers: {
          Authorization: `Bearer ${activeToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });

      if (myEpoch !== ticketEpoch) return null;

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          cachedTicket = null;
          cachedExpiresAtMs = 0;
        }
        logWebDiag("media-ticket:http-error", new Error(`HTTP ${res.status}`), { status: res.status });
        return failed();
      }

      const data = (await res.json()) as Partial<MediaTicketPayload> | null;
      if (myEpoch !== ticketEpoch) return null;

      if (_getToken() !== activeToken || getApiBase().replace(/\/+$/, "") !== base) {
        clearMediaTicket();
        return null;
      }

      const nextTicket = typeof data?.ticket === "string" ? data.ticket.trim() : "";
      const receivedAt = Date.now();
      const expiresAt = normalizeExpiresAtMs(data?.expires_at, data?.expires_in, now);
      if (!nextTicket || !isLikelyScopedTicket(nextTicket) || expiresAt <= receivedAt) {
        logWebDiag("media-ticket:invalid-ticket", new Error("Server returned an invalid or expired media ticket"));
        return failed();
      }

      cachedTicket = nextTicket;
      cachedExpiresAtMs = expiresAt;
      refreshAtMs = expiresAt - Math.min(REFRESH_LEAD_MS, Math.floor((expiresAt - receivedAt) / 3));
      retryAtMs = 0;
      return nextTicket;
    } catch (err) {
      if (myEpoch !== ticketEpoch) return null;
      logWebDiagIfUnexpected("media-ticket:fetch", err);
      return failed();
    }
  })().finally(() => {
    clearTimeout(requestTimeout);
    if (inflightPromise !== run) return;
    inflightController = null;
    inflightPromise = null;
    inflightOwnerToken = null;
    inflightApiBase = null;
    scheduleRenewal();
    notifyTicketChange();
  });

  inflightPromise = run;
  inflightOwnerToken = activeToken;
  inflightApiBase = base;
  return run;
}

subscribeAuthSessionChange((event) => {
  if (event.type === "revoked") {
    clearMediaTicket();
    return;
  }
  const nextToken = event.accessToken.trim();
  if (!nextToken) {
    clearMediaTicket();
    return;
  }
  const base = getApiBase().replace(/\/+$/, "");
  const now = Date.now();
  // Same-session JWT rotation (e.g. mount sliding refresh or 12h periodic refresh)
  // does not invalidate an already-valid scoped media_ticket for the same API base:
  // rebind ownership to the rotated access token instead of discarding and double-minting.
  if (cachedTicket && cachedApiBase === base && cachedExpiresAtMs > now) {
    cachedOwnerToken = nextToken;
    if (inflightPromise && (inflightOwnerToken !== nextToken || inflightApiBase !== base)) {
      ticketEpoch += 1;
      inflightController?.abort();
      inflightController = null;
      inflightPromise = null;
      inflightOwnerToken = null;
      inflightApiBase = null;
    }
    if (now >= refreshAtMs && !inflightPromise) {
      void ensureMediaTicket(nextToken);
    } else if (!inflightPromise) {
      scheduleRenewal();
    }
    return;
  }
  // If a mint request is already in flight for the exact same token + API base, let it finish.
  if (inflightPromise && inflightOwnerToken === nextToken && inflightApiBase === base) {
    return;
  }
  clearMediaTicket();
  void ensureMediaTicket(nextToken);
});
