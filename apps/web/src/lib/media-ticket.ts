import type { MediaTicketPayload } from "@memento/core";
import { logWebDiag, logWebDiagIfUnexpected } from "./diag-log";
import { _getToken, getApiBase, subscribeAuthSessionChange } from "./server-endpoint";

export type { MediaTicketPayload };

const REFRESH_LEAD_MS = 90_000;
const FAILURE_BACKOFF_MS = 15_000;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

let cachedTicket: string | null = null;
let cachedExpiresAtMs = 0;
let cachedOwnerToken: string | null = null;
let cachedApiBase: string | null = null;

let inflightPromise: Promise<string | null> | null = null;
let inflightOwnerToken: string | null = null;
let inflightApiBase: string | null = null;

let ticketEpoch = 0;
let lastFailureAt = 0;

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
  cachedTicket = null;
  cachedExpiresAtMs = 0;
  cachedOwnerToken = null;
  cachedApiBase = null;
  inflightPromise = null;
  inflightOwnerToken = null;
  inflightApiBase = null;
  lastFailureAt = 0;
}

/**
 * Returns the cached short-lived scoped media ticket bound to the active `dr_token` & API base.
 * Triggers a silent background refresh when within 90s of expiration.
 */
export function getCachedMediaTicket(): string | null {
  if (!cachedTicket) return null;
  const activeToken = _getToken();
  const activeBase = getApiBase().replace(/\/+$/, "");
  if (!activeToken || cachedOwnerToken !== activeToken || cachedApiBase !== activeBase) {
    clearMediaTicket();
    return null;
  }
  const now = Date.now();
  if (cachedExpiresAtMs <= now) {
    cachedTicket = null;
    cachedExpiresAtMs = 0;
    if (!inflightPromise && now - lastFailureAt >= FAILURE_BACKOFF_MS) {
      void ensureMediaTicket(activeToken);
    }
    return null;
  }
  if (cachedExpiresAtMs - now <= REFRESH_LEAD_MS && !inflightPromise && now - lastFailureAt >= FAILURE_BACKOFF_MS) {
    void ensureMediaTicket(activeToken);
  }
  return cachedTicket;
}

/**
 * Ensures a valid short-lived scoped media ticket is cached in memory and the same-origin HttpOnly
 * `memento_media_ticket` cookie is minted via `POST /api/auth/media-ticket`.
 * Deduplicates concurrent calls and binds cache entries to the caller's access token.
 */
export function ensureMediaTicket(token?: string | null): Promise<string | null> {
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

  if (
    cachedTicket &&
    cachedOwnerToken === activeToken &&
    cachedApiBase === base &&
    cachedExpiresAtMs - now > REFRESH_LEAD_MS
  ) {
    return Promise.resolve(cachedTicket);
  }

  if (inflightPromise && inflightOwnerToken === activeToken && inflightApiBase === base) {
    return inflightPromise;
  }

  const myEpoch = ticketEpoch;
  let run: Promise<string | null> | null = null;
  run = (async (): Promise<string | null> => {
    try {
      const res = await fetch(`${base}/api/auth/media-ticket`, {
        method: "POST",
        credentials: "include",
        headers: {
          Authorization: `Bearer ${activeToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });

      if (myEpoch !== ticketEpoch) return null;

      if (!res.ok) {
        lastFailureAt = Date.now();
        if (res.status === 401 || res.status === 403) {
          cachedTicket = null;
          cachedExpiresAtMs = 0;
        }
        logWebDiag("media-ticket:http-error", new Error(`HTTP ${res.status}`), { status: res.status });
        return null;
      }

      const data = (await res.json()) as Partial<MediaTicketPayload> | null;
      if (myEpoch !== ticketEpoch) return null;

      const latestStored = _getToken();
      if (latestStored && latestStored !== activeToken) {
        return null;
      }

      const nextTicket = typeof data?.ticket === "string" ? data.ticket.trim() : "";
      if (!nextTicket || !isLikelyScopedTicket(nextTicket)) {
        lastFailureAt = Date.now();
        logWebDiag("media-ticket:invalid-ticket", new Error("Server returned non-scoped media ticket"));
        return null;
      }

      cachedTicket = nextTicket;
      cachedExpiresAtMs = normalizeExpiresAtMs(data?.expires_at, data?.expires_in);
      cachedOwnerToken = activeToken;
      cachedApiBase = base;
      lastFailureAt = 0;
      return nextTicket;
    } catch (err) {
      lastFailureAt = Date.now();
      logWebDiagIfUnexpected("media-ticket:fetch", err);
      return null;
    } finally {
      if (inflightPromise === run) {
        inflightPromise = null;
        inflightOwnerToken = null;
        inflightApiBase = null;
      }
    }
  })();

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
  clearMediaTicket();
  void ensureMediaTicket(event.accessToken);
});
