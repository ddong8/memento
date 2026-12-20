import type { open } from "node:fs/promises";

import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { HEAD_BYTES, MAX_BATCH, MAX_LINE, MAX_WHOLE_LINE, PARTIAL_LINE_QUIET_MS, USER_TEXT_MAX } from "./constants.js";

export type Kept = Map<object, Set<string | number>>;

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Whether the file hasn't been written to for PARTIAL_LINE_QUIET_MS. */
export async function isQuiet(handle: Awaited<ReturnType<typeof open>>): Promise<boolean> {
  return Date.now() - (await handle.stat()).mtimeMs >= PARTIAL_LINE_QUIET_MS;
}

/** The first lines of a log, whole lines only. */
export async function readHead(handle: Awaited<ReturnType<typeof open>>): Promise<string[]> {
  const buf = Buffer.alloc(HEAD_BYTES);
  const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (bytesRead === HEAD_BYTES) {
    const nl = text.lastIndexOf("\n");
    if (nl > 0) text = text.slice(0, nl);
  }
  return text.trim() ? cleanLines(text) : [];
}

/** Lines of a slice, giant lines shrunk to MAX_LINE. */
export function cleanLines(raw: string): string[] {
  const out: string[] = [];
  for (let line of raw.split("\n")) {
    if (!line) continue;
    if (line.length > MAX_LINE) line = shrinkLine(line);
    out.push(line);
  }
  return out;
}

/**
 * A line over MAX_LINE, still one JSON object: its long strings (base64 images, file dumps) are cut
 * down until it fits, so the server still parses the message and keeps the text around them. Cutting
 * the raw line into head and tail left neither part parseable and the whole message, the user's own
 * words included, was dropped. Only a line that isn't JSON still gets that.
 *
 * What the user wrote is kept whole, up to USER_TEXT_MAX (a 630k-character prompt was cut to 16K):
 * it is what memento learns from, and it was typed or pasted once, not generated. The line runs past
 * MAX_LINE by as much (the entry proxy takes 50 MB a request).
 */
function shrinkLine(line: string): string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    value = undefined;
  }
  if (value !== undefined && typeof value === "object" && value !== null) {
    const keep = userTexts(value);
    let budget = MAX_LINE;
    for (const [holder, keys] of keep) {
      for (const k of keys) {
        const s = (holder as Record<string | number, unknown>)[k];
        if (typeof s === "string") budget += JSON.stringify(s.length > USER_TEXT_MAX ? cut(s, USER_TEXT_MAX) : s).length;
      }
    }
    for (const limit of [16 * 1024, 4 * 1024, 1024, 256]) {
      const out = JSON.stringify(shrinkStrings(value, limit, keep));
      if (out.length <= budget) return out;
    }
  }
  return `${line.slice(0, 64 * 1024)}\n...[TRUNCATED: line exceeded 128KB limit]...\n${line.slice(-32 * 1024)}`;
}

/**
 * Where a log line holds text the user wrote, as (object, key) pairs: the prompt of Claude Code and
 * WorkBuddy (a string, or the text parts of a list; tool results come back as "user" lines too and
 * aren't kept), and of Codex (event_msg user_message, response_item message of role user).
 */
export function userTexts(v: unknown): Kept {
  const keep: Kept = new Map();
  const add = (o: object, k: string | number) => {
    let keys = keep.get(o);
    if (!keys) keep.set(o, (keys = new Set()));
    keys.add(k);
  };
  const parts = (content: unknown, kind: string) => {
    if (typeof content === "string") return true;
    if (!Array.isArray(content)) return false;
    for (const part of content) if (isObj(part) && part.type === kind && typeof part.text === "string") add(part, "text");
    return false;
  };
  if (!isObj(v)) return keep;
  const payload = v.payload;
  if (v.type === "user" && isObj(v.message)) {
    if (parts(v.message.content, "text")) add(v.message, "content");
  } else if (v.type === "event_msg" && isObj(payload) && payload.type === "user_message") {
    if (typeof payload.message === "string") add(payload, "message");
  } else if (v.type === "response_item" && isObj(payload) && payload.type === "message" && payload.role === "user") {
    if (parts(payload.content, "input_text")) add(payload, "content");
  } else if (v.role === "user" && parts(v.content, "text")) {
    add(v, "content");
  }
  return keep;
}

function cut(v: string, limit: number): string {
  const head = Math.floor(limit * 0.75);
  const tail = Math.floor(limit * 0.2);
  return `${v.slice(0, head)}…[已截断 ${v.length - head - tail} 字]…${v.slice(v.length - tail)}`;
}

function shrinkStrings(v: unknown, limit: number, keep?: Kept): unknown {
  if (typeof v === "string") return v.length <= limit ? v : cut(v, limit);
  const kept = v && typeof v === "object" ? keep?.get(v) : undefined;
  const child = (k: string | number, x: unknown) =>
    kept?.has(k) && typeof x === "string" ? (x.length > USER_TEXT_MAX ? cut(x, USER_TEXT_MAX) : x) : shrinkStrings(x, limit, keep);
  if (Array.isArray(v)) return v.map((x, i) => child(i, x));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = child(k, x);
    return o;
  }
  return v;
}

/**
 * The line that starts at `offset` and runs past a batch, read to its newline (or with `toEof` to the
 * end of the file, for a last line that is final without one): `bytes` to parse, `consumed` to move
 * the offset by. null while its end isn't written yet. Past MAX_WHOLE_LINE only its head and tail are
 * kept (the line still counts whole for the offset).
 */
export async function readLongLine(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  size: number,
  toEof = false,
): Promise<{ bytes: Buffer; consumed: number } | null> {
  const chunks: Buffer[] = [];
  let kept = 0;
  let pos = offset;
  let head: Buffer | null = null;
  let tail: Buffer = Buffer.alloc(0);
  let lastByte = -1;
  const keepTail = 32 * 1024;
  while (pos < size) {
    const want = Math.min(MAX_BATCH, size - pos);
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(buf, 0, want, pos);
    if (!bytesRead) break;
    const part = buf.subarray(0, bytesRead);
    const nl = part.indexOf(10);
    const piece = nl === -1 ? part : part.subarray(0, nl + 1);
    if (piece.length > 0) lastByte = piece[piece.length - 1]!;
    if (head === null && kept + piece.length <= MAX_WHOLE_LINE) {
      chunks.push(piece.length === buf.length ? buf : Buffer.from(piece));
      kept += piece.length;
    } else {
      if (head === null) {
        // Past MAX_WHOLE_LINE: retain only the leading MAX_LINE bytes and immediately release accumulated chunks.
        const headPieces: Buffer[] = [];
        let need = MAX_LINE;
        for (const c of chunks) {
          if (need <= 0) break;
          headPieces.push(c.length > need ? c.subarray(0, need) : c);
          need -= Math.min(c.length, need);
        }
        head = Buffer.from(Buffer.concat(headPieces));
        chunks.length = 0;
      }
      // Copy trailing 32 KB into a standalone Buffer so larger read slabs are never retained.
      if (piece.length >= keepTail) {
        tail = Buffer.from(piece.subarray(piece.length - keepTail));
      } else {
        const combined = Buffer.concat([tail, piece]);
        tail = combined.length > keepTail ? Buffer.from(combined.subarray(combined.length - keepTail)) : combined;
      }
    }
    pos += piece.length;
    if (nl !== -1) break;
  }
  const ended = lastByte === 10;
  if (!ended && !(toEof && pos > offset)) return null;
  const bytes = head !== null ? Buffer.concat([head, Buffer.from("\n"), tail]) : Buffer.concat(chunks, kept);
  return { bytes, consumed: pos - offset };
}

/** Fast in-memory check for updated custom/ai/summary titles inside a JSONL slice (strict JSON parsing for summary). */
export function extractSliceTitle(lines: string[]): string | undefined {
  let fallback: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const hasCustom = line.includes('"customTitle"');
    const hasAi = !fallback && line.includes('"aiTitle"');
    const hasSummary = !fallback && line.includes('"summary"');
    if (!hasCustom && !hasAi && !hasSummary) continue;

    let obj: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isObj(parsed)) obj = parsed;
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.extractSliceTitle.parseLine", err, undefined, { ignoreSyntaxError: true });
    }

    if (hasCustom) {
      let ct = "";
      if (obj && typeof obj.customTitle === "string" && (obj.type === undefined || obj.type === "custom-title")) {
        ct = obj.customTitle.trim();
      } else if (!obj) {
        const m = /"customTitle"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(line);
        if (m?.[1]) {
          try {
            ct = String(JSON.parse(`"${m[1]}"`)).trim();
          } catch {
            ct = m[1].trim();
          }
        }
      }
      if (ct && !ct.startsWith("Memento: ")) return ct.slice(0, 60);
    }

    if (hasAi && !fallback) {
      if (obj && typeof obj.aiTitle === "string" && (obj.type === undefined || obj.type === "ai-title")) {
        const t = obj.aiTitle.trim();
        if (t) fallback = t;
      }
    }

    if (hasSummary && !fallback) {
      if (obj && obj.type === "summary" && typeof obj.summary === "string") {
        const s = obj.summary.trim();
        if (s) fallback = s;
      }
    }
  }
  return fallback;
}
