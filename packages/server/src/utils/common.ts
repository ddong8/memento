// Shared pure helpers consolidated across server routes and services.
import { createHash, timingSafeEqual } from "node:crypto";

import type { Context } from "hono";

import type { AppEnv } from "../context";

/** Constant-time string comparison (returns false when lengths differ). */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Narrow an unknown value to a plain string-keyed object (optionally parsing JSON strings). */
export function asObj(v: unknown, opts?: { parseJsonString?: boolean }): Record<string, unknown> {
  if (opts?.parseJsonString && typeof v === "string") {
    try {
      const parsed = JSON.parse(v) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** RFC 9110 weak ETag comparison: handles gzip-weakened `W/"..."` and comma-separated `If-None-Match` lists. */
export function matchesEtag(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = etag.trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "").trim();
  if (!target) return false;
  for (const part of ifNoneMatch.split(",")) {
    const raw = part.trim();
    if (!raw) continue;
    if (raw === "*") return true;
    const norm = raw.replace(/^W\//i, "").replace(/^"+|"+$/g, "").trim();
    if (norm === target || raw === etag) return true;
  }
  return false;
}

const payloadEtagMemo = new WeakMap<object, { json: string; etag: string }>();

/**
 * Deterministic SHA-1 ETag response helper with RFC 9110 weak/strong `If-None-Match` `304 Not Modified` short-circuit.
 * Memoizes serialized JSON + ETag per object reference so L1 cache hits avoid redundant `JSON.stringify` + hashing.
 */
export function respondWithEtag(
  c: Context<AppEnv>,
  payload: unknown,
  opts?: { allow304?: boolean },
): Response {
  if (payload && typeof payload === "object") {
    let entry = payloadEtagMemo.get(payload);
    if (!entry) {
      const json = JSON.stringify(payload);
      const etag = `"${createHash("sha1").update(json, "utf8").digest("hex")}"`;
      entry = { json, etag };
      payloadEtagMemo.set(payload, entry);
    }
    if (opts?.allow304 !== false && matchesEtag(c.req.header("if-none-match"), entry.etag)) {
      return c.body(null, 304, { ETag: entry.etag, "Cache-Control": "private, no-cache" });
    }
    return c.body(entry.json, 200, {
      "Content-Type": "application/json; charset=UTF-8",
      ETag: entry.etag,
      "Cache-Control": "private, no-cache",
    });
  }
  return c.json(payload);
}

/** Resolve the external HTTP origin (`scheme://host`) for a request, honoring `publicUrl` and reverse-proxy headers. */
export function requestOrigin(c: Context<AppEnv>, publicUrl?: string | null, fallbackProto = ""): string {
  const pub = (publicUrl || "").trim().replace(/\/+$/, "");
  if (pub) return pub;
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(/:$/, "") || fallbackProto;
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() || c.req.header("host") || url.host;
  return host && proto ? `${proto}://${host}` : "";
}
