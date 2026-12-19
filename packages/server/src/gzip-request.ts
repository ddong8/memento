// Request bodies sent gzip-compressed (Content-Encoding: gzip), inflated before a route reads them.
//
// The collectors compress what they upload from 8 KB on: a slice of a conversation log is JSON that gzip takes to
// about a sixth, and the uplink through the public entry carries about 400 KB/s (10-30: a Windows collector
// sending a 150 MB log again took hours). The Python server had this (middleware/gzip_request.py); the TS port
// lost it, so every compressed upload was turned down with 422 and the daemon fell back to sending plain bodies
// for an hour at a time (found 2026-12-04 porting the Python tests).
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

import type { MiddlewareHandler } from "hono";
import { logServerDiagIfUnexpected } from "./diag-log";

const gunzipAsync = promisify(gunzip);

/** Past what the public entry lets through uncompressed (50 MB) */
export const MAX_INFLATED_BYTES = 64 << 20;

export async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const clRaw = req.headers.get("content-length");
  if (clRaw !== null) {
    const cl = Number(clRaw.trim());
    if (Number.isFinite(cl) && cl > maxBytes) return null;
  }
  const reader = req.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await req.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch((diagErr) => { logServerDiagIfUnexpected("gzip-request.readBoundedBody.L38", diagErr); });
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out;
}

export function gzipRequest(maxBytes: number = MAX_INFLATED_BYTES): MiddlewareHandler {
  return async (c, next) => {
    const encoding = c.req.header("content-encoding");
    if (!encoding || encoding.trim().toLowerCase() !== "gzip") return next();

    // Reject oversized compressed payloads up front before buffering the entire request into RAM.
    const maxCompressedBytes = maxBytes + 1024;
    const clRaw = c.req.header("content-length");
    if (clRaw !== undefined) {
      const cl = Number(clRaw.trim());
      if (Number.isFinite(cl) && cl > maxCompressedBytes) {
        return c.text("Compressed request body too large", 413);
      }
    }

    const compressed = await readBoundedBody(c.req.raw, maxCompressedBytes);
    if (!compressed) return c.text("Compressed request body too large", 413);
    let body: Buffer;
    try {
      // One byte past the limit tells "too large" apart from "exactly at it"
      body = await gunzipAsync(compressed, { maxOutputLength: maxBytes + 1 });
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (e instanceof RangeError || code === "ERR_BUFFER_TOO_LARGE") return c.text("Request body too large once inflated", 413);
      // Not gzip ("incorrect header check") or the stream ends early ("unexpected end of file")
      return c.text(code === "Z_BUF_ERROR" ? "Request body's gzip stream is cut short" : "Request body is not valid gzip", 400);
    }
    if (body.length > maxBytes) return c.text("Request body too large once inflated", 413);

    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-encoding");
    headers.set("content-length", String(body.length));
    c.req.raw = new Request(c.req.raw.url, { method: c.req.raw.method, headers, body: new Uint8Array(body), signal: c.req.raw.signal });
    return next();
  };
}
