// FastAPI's error shape, so clients can't tell which server answered: {"detail": "..."} with the status.
import { randomUUID } from "node:crypto";

import {
  clampPagination,
  DEFAULT_PAGINATION_MAX_OFFSET,
  type ApiValidationErrorItem,
  type PaginationClampOptions,
  type PaginationParams,
  type ResolvedPagination,
} from "@memento/core";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { readBoundedBody } from "./gzip-request";

export { clampPagination, readBoundedBody };
export type { PaginationClampOptions, PaginationParams, ResolvedPagination };

export const DEFAULT_JSON_BODY_MAX_BYTES = 4 * 1024 * 1024;
export const INGEST_JSON_BODY_MAX_BYTES = 64 * 1024 * 1024;

export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly detail: unknown,
    readonly headers: Record<string, string> = {},
  ) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
}

export const REMOTE_EXEC_DISABLED = "remote execution disabled (set MEMENTO_REMOTE_EXEC=1 to enable)";

/**
 * Everything that runs something on a device (tasks, the web terminal, the preview proxy to a device's local port,
 * scheduled agent runs) is behind MEMENTO_REMOTE_EXEC: a deployment that turns it off has none of them (issue #26).
 */
export function assertRemoteExec(settings: { remoteExec: boolean }): void {
  if (!settings.remoteExec) throw new HttpError(403, REMOTE_EXEC_DISABLED);
}

export function errorResponse(c: Context, err: unknown) {
  const existingReqId = (c.get("requestId" as never) as string | undefined) || c.req.header("x-request-id") || "";
  const requestId = /^[A-Za-z0-9_.:-]{1,128}$/.test(existingReqId.trim()) ? existingReqId.trim() : randomUUID();
  c.header("x-request-id", requestId);
  if (err instanceof HttpError) {
    for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
    return c.json({ detail: err.detail }, err.status);
  }
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(
    JSON.stringify({
      t: new Date().toISOString(),
      kind: "error",
      req_id: requestId,
      m: c.req.method,
      p: c.req.path,
      dev: c.req.header("x-device-id"),
      err: e.message,
      stack: e.stack?.split("\n").slice(0, 6).join(" | "),
    }),
  );
  return c.json({ detail: "Internal Server Error", request_id: requestId }, 500);
}

/** A missing or wrongly typed body field, as pydantic reports it (422). */
export type FieldError = ApiValidationErrorItem;

const UUID_RE = /^([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})$/i;

/** Normalize a UUID string (with or without dashes) to canonical lowercase hyphenated form, or null. */
export function normalizeUuid(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = UUID_RE.exec(raw.trim());
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}-${m[4]}-${m[5]}`.toLowerCase();
}

/** Parse a FastAPI UUID path parameter, raising 422 uuid_parsing if invalid. */
export function pathUuid(c: Context, name: string): string {
  const raw = c.req.param(name) ?? "";
  const norm = normalizeUuid(raw);
  if (!norm) {
    throw new HttpError(422, [
      {
        type: "uuid_parsing",
        loc: ["path", name],
        msg: "Input should be a valid UUID, invalid length: expected length 32 for simple format, found " + raw.length,
        input: raw,
      },
    ]);
  }
  return norm;
}

function defaultJsonBodyMaxBytes(c: Context): number {
  const path = c.req.path ?? "";
  return path === "/api/ingest" || path.startsWith("/api/ingest/")
    ? INGEST_JSON_BODY_MAX_BYTES
    : DEFAULT_JSON_BODY_MAX_BYTES;
}

async function readJsonTextBounded(c: Context, maxBytes?: number): Promise<string> {
  const limit = maxBytes ?? defaultJsonBodyMaxBytes(c);
  if (c.req.raw) {
    const buf = await readBoundedBody(c.req.raw, limit);
    if (buf === null) {
      throw new HttpError(413, `Request body too large (max ${Math.round(limit / (1024 * 1024))} MB)`);
    }
    return new TextDecoder("utf-8").decode(buf);
  }
  const text = await c.req.text();
  if (Buffer.byteLength(text, "utf8") > limit) {
    throw new HttpError(413, `Request body too large (max ${Math.round(limit / (1024 * 1024))} MB)`);
  }
  return text;
}

/** Parse a JSON object body (required), raising FastAPI-compatible 422 on invalid JSON or non-object. */
export async function parseJsonObject(c: Context, opts?: { maxBytes?: number }): Promise<Record<string, unknown>> {
  const text = await readJsonTextBounded(c, opts?.maxBytes);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (e) {
    const pos = Number(/position (\d+)/.exec(String((e as Error).message))?.[1] ?? 0);
    throw new HttpError(422, [{ type: "json_invalid", loc: ["body", pos], msg: "JSON decode error", input: {}, ctx: { error: String((e as Error).message) } }]);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(422, [{ type: "model_attributes_type", loc: ["body"], msg: "Input should be a valid dictionary or object to extract fields from", input: body }]);
  }
  return body as Record<string, unknown>;
}

/** Parse an optional JSON object body (empty body -> null). */
export async function parseOptionalJsonObject(c: Context, opts?: { maxBytes?: number }): Promise<Record<string, unknown> | null> {
  const text = await readJsonTextBounded(c, opts?.maxBytes);
  if (!text.trim()) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (e) {
    const pos = Number(/position (\d+)/.exec(String((e as Error).message))?.[1] ?? 0);
    throw new HttpError(422, [{ type: "json_invalid", loc: ["body", pos], msg: "JSON decode error", input: {}, ctx: { error: String((e as Error).message) } }]);
  }
  if (body === null) return null;
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(422, [{ type: "model_attributes_type", loc: ["body"], msg: "Input should be a valid dictionary or object to extract fields from", input: body }]);
  }
  return body as Record<string, unknown>;
}

/** Read a JSON object body with the given string fields (required or optional), 422 like FastAPI otherwise. */
export async function jsonBody<R extends string, O extends string>(
  c: Context,
  required: readonly R[],
  optional: readonly O[] = [],
): Promise<Record<R, string> & Partial<Record<O, string | null>>> {
  const b = await parseJsonObject(c);
  const errors: FieldError[] = [];
  const out: Record<string, string | null> = {};
  for (const k of required) {
    if (!(k in b)) errors.push({ type: "missing", loc: ["body", k], msg: "Field required", input: b });
    else if (typeof b[k] !== "string") errors.push({ type: "string_type", loc: ["body", k], msg: "Input should be a valid string", input: b[k] });
    else out[k] = b[k] as string;
  }
  for (const k of optional) {
    if (!(k in b) || b[k] === null) continue;
    if (typeof b[k] !== "string") errors.push({ type: "string_type", loc: ["body", k], msg: "Input should be a valid string", input: b[k] });
    else out[k] = b[k] as string;
  }
  if (errors.length) throw new HttpError(422, errors);
  return out as Record<R, string> & Partial<Record<O, string | null>>;
}

/** An integer query parameter with FastAPI's Query(default, ge=, le=) checks and 422s. */
export const MAX_PAGINATION_OFFSET = DEFAULT_PAGINATION_MAX_OFFSET;

/** Fault-tolerant pagination query reader backed by `@memento/core`'s `clampPagination`. */
export function queryClampedPagination(c: Context, opts?: PaginationClampOptions): ResolvedPagination {
  return clampPagination({ limit: c.req.query("limit"), offset: c.req.query("offset") }, opts);
}

export function queryInt(c: Context, name: string, fallback: number, bounds: { ge?: number; le?: number } = {}): number {
  const raw = c.req.query(name);
  if (raw === undefined) return fallback;
  if (!/^\s*[+-]?\d+\s*$/.test(raw)) {
    throw new HttpError(422, [{ type: "int_parsing", loc: ["query", name], msg: "Input should be a valid integer, unable to parse string as an integer", input: raw }]);
  }
  const n = Number(raw.trim());
  if (bounds.ge !== undefined && n < bounds.ge) {
    throw new HttpError(422, [{ type: "greater_than_equal", loc: ["query", name], msg: `Input should be greater than or equal to ${bounds.ge}`, input: raw, ctx: { ge: bounds.ge } }]);
  }
  if (bounds.le !== undefined && n > bounds.le) {
    throw new HttpError(422, [{ type: "less_than_equal", loc: ["query", name], msg: `Input should be less than or equal to ${bounds.le}`, input: raw, ctx: { le: bounds.le } }]);
  }
  return n;
}

/** Optional integer query parameter: null when absent, 422 when non-integer or out of bounds. */
export function queryOptionalInt(c: Context, name: string, bounds: { ge?: number; le?: number } = {}): number | null {
  const raw = c.req.query(name);
  if (raw === undefined) return null;
  if (!/^\s*[+-]?\d+\s*$/.test(raw)) {
    throw new HttpError(422, [{ type: "int_parsing", loc: ["query", name], msg: "Input should be a valid integer, unable to parse string as an integer", input: raw }]);
  }
  const n = Number(raw.trim());
  if (bounds.ge !== undefined && n < bounds.ge) {
    throw new HttpError(422, [{ type: "greater_than_equal", loc: ["query", name], msg: `Input should be greater than or equal to ${bounds.ge}`, input: raw, ctx: { ge: bounds.ge } }]);
  }
  if (bounds.le !== undefined && n > bounds.le) {
    throw new HttpError(422, [{ type: "less_than_equal", loc: ["query", name], msg: `Input should be less than or equal to ${bounds.le}`, input: raw, ctx: { le: bounds.le } }]);
  }
  return n;
}

/** Required string query parameter with FastAPI Query(..., min_length=, max_length=) 422s. */
export function queryRequiredString(c: Context, name: string, bounds: { minLength?: number; maxLength?: number } = {}): string {
  const raw = c.req.query(name);
  if (raw === undefined) {
    throw new HttpError(422, [{ type: "missing", loc: ["query", name], msg: "Field required", input: null }]);
  }
  if (bounds.minLength !== undefined && raw.length < bounds.minLength) {
    throw new HttpError(422, [{ type: "string_too_short", loc: ["query", name], msg: `String should have at least ${bounds.minLength} character`, input: raw, ctx: { min_length: bounds.minLength } }]);
  }
  if (bounds.maxLength !== undefined && raw.length > bounds.maxLength) {
    throw new HttpError(422, [{ type: "string_too_long", loc: ["query", name], msg: `String should have at most ${bounds.maxLength} characters`, input: raw, ctx: { max_length: bounds.maxLength } }]);
  }
  return raw;
}

/** Required header parameter with FastAPI Header(...) 422 when missing. */
export function requiredHeader(c: Context, name: string): string {
  const val = c.req.header(name);
  if (val === undefined) {
    throw new HttpError(422, [{ type: "missing", loc: ["header", name.toLowerCase()], msg: "Field required", input: null }]);
  }
  return val;
}
