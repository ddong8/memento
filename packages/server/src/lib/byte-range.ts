// Unified RFC 9110 HTTP Range (`bytes=...`) parser shared by media streaming and device file streaming.
import { HttpError } from "../http";

export type ByteRangeParseResult =
  | { kind: "none" }
  | { kind: "ok"; start: number; end: number }
  | { kind: "invalid"; reason: string }
  | { kind: "unsatisfiable" };

export interface ParseByteRangeOptions {
  /** If true, `bytes=0-10, 20-30` takes only the first range (media endpoint behavior); otherwise rejected as invalid. */
  allowMultiTakeFirst?: boolean;
  /** If true, reject non-`bytes=` prefixes as invalid; if false, treat non-`bytes=` as absent ("none"). */
  strictUnit?: boolean;
}

/** Parse an HTTP `Range` header against `totalSize` according to RFC 9110 Section 14.1.2. */
export function parseRfc9110ByteRange(
  rangeHeader: string | null | undefined,
  totalSize: number,
  opts: ParseByteRangeOptions = {},
): ByteRangeParseResult {
  if (!rangeHeader) return { kind: "none" };
  if (!rangeHeader.toLowerCase().startsWith("bytes=")) {
    return opts.strictUnit ? { kind: "invalid", reason: "Unsupported Range unit" } : { kind: "none" };
  }
  const rawSpec = rangeHeader.slice(6).trim();
  if (!rawSpec) return { kind: "invalid", reason: "Empty Range header" };

  let spec = rawSpec;
  if (rawSpec.includes(",")) {
    if (!opts.allowMultiTakeFirst) return { kind: "invalid", reason: "Unsupported Range header" };
    spec = rawSpec.split(",", 1)[0]!.trim();
  }

  const dash = spec.indexOf("-");
  if (dash < 0) return { kind: "invalid", reason: "Unsupported Range header" };

  const startS = spec.slice(0, dash).trim();
  const endS = spec.slice(dash + 1).trim();
  if (!startS && !endS) return { kind: "invalid", reason: "Empty Range header" };

  if (totalSize <= 0) return { kind: "unsatisfiable" };

  let start: number;
  let end: number;
  if (!startS) {
    if (!/^[+-]?\d+$/.test(endS)) return { kind: "invalid", reason: "Invalid Range header" };
    const suffix = Number(endS);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    if (!/^[+-]?\d+$/.test(startS) || (endS && !/^[+-]?\d+$/.test(endS))) {
      return { kind: "invalid", reason: "Invalid Range header" };
    }
    start = Number(startS);
    end = endS ? Number(endS) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0 || start >= totalSize || start > end) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "ok", start, end: Math.min(end, totalSize - 1) };
}

/** Returns `[start, end]` for a valid satisfiable `bytes=` Range header, or `null` otherwise (used by /api/media/*). */
export function parseByteRangeOrNull(rangeHeader: string | null | undefined, totalSize: number): [number, number] | null {
  const res = parseRfc9110ByteRange(rangeHeader, totalSize, { allowMultiTakeFirst: true, strictUnit: true });
  return res.kind === "ok" ? [res.start, res.end] : null;
}

/** Returns `[start, end, 200 | 206]` or throws `HttpError(400 | 416)` (used by /api/devices/:id/files/stream). */
export function parseByteRangeStrict(rangeHeader: string | null | undefined, totalSize: number): [number, number, 200 | 206] {
  if (!rangeHeader || !rangeHeader.startsWith("bytes=")) {
    return [0, totalSize > 0 ? totalSize - 1 : 0, 200];
  }
  const res = parseRfc9110ByteRange(rangeHeader, totalSize, { allowMultiTakeFirst: false, strictUnit: false });
  if (res.kind === "none") return [0, totalSize > 0 ? totalSize - 1 : 0, 200];
  if (res.kind === "ok") return [res.start, res.end, 206];
  if (res.kind === "invalid") throw new HttpError(400, res.reason);
  throw new HttpError(416, "Range not satisfiable", { "Content-Range": `bytes */${totalSize}` });
}
