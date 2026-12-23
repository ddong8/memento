// Media key normalization & HMAC URL signing/verification for images, videos, files & shared device files.
// Wire-compatible with server/server/services/storage_service.py signatures and URL formats.
import { createHmac } from "node:crypto";

import { cleanDevicePath } from "./device-files";
import { safeEqual } from "../utils/common";

export const MEDIA_IMAGE_PREFIX = "/api/media/image/";
export const MEDIA_VIDEO_PREFIX = "/api/media/video/";
export const MEDIA_FILE_PREFIX = "/api/media/file/";
// Dual-window epoch = 12h => signed media URLs are valid for 12h..24h (tightened from 7d..14d).
export const MEDIA_URL_PERIOD = 12 * 3600;

export const VIDEO_LINK_RE = /\/api\/media\/video\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;
export const IMAGE_LINK_RE = /\/api\/media\/image\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;
export const FILE_LINK_RE = /\/api\/media\/file\/[A-Za-z0-9_.\-/]+(?:\?[^\s)"'>]*)?/g;

export function mediaUrlEpoch(now?: number): number {
  return Math.floor((now ?? Date.now() / 1000) / MEDIA_URL_PERIOD);
}

function normalizeScopedKey(pathKey: string, prefix: string, label: string): string {
  const clean = pathKey.replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes("\x00") || p.includes("\\"))) {
    throw new Error(`Invalid ${label}`);
  }
  const normalized = parts.join("/");
  return normalized.startsWith(prefix) ? normalized : `${prefix}${normalized}`;
}

export function mediaKey(pathKey: string): string {
  return normalizeScopedKey(pathKey, "images/", "media key");
}

export function videoMediaKey(pathKey: string): string {
  return normalizeScopedKey(pathKey, "videos/", "video media key");
}

export function fileMediaKey(pathKey: string): string {
  return normalizeScopedKey(pathKey, "files/", "file media key");
}

function mediaSig(secretKey: string, key: string, exp: number): string {
  return createHmac("sha256", secretKey).update(`media:${key}:${exp}`).digest("hex").slice(0, 32);
}

function shareFileSig(secretKey: string, shareToken: string, deviceId: string, cleanPath: string, exp: number): string {
  return createHmac("sha256", secretKey)
    .update(`share-file:${shareToken}:${deviceId}:${cleanPath}:${exp}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function signShareFileParams(
  secretKey: string,
  shareToken: string,
  deviceId: string,
  cleanPath: string,
  opts: { ttlSeconds?: number; now?: number } = {},
): [number, string] {
  const exp = Math.floor((opts.now ?? Date.now() / 1000) + Math.max(60, opts.ttlSeconds ?? 2 * MEDIA_URL_PERIOD));
  return [exp, shareFileSig(secretKey, shareToken, deviceId, cleanPath, exp)];
}

export function shareFileSignatureOk(
  secretKey: string,
  shareToken: string | null | undefined,
  deviceId: string,
  cleanPath: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!shareToken || !exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  return safeEqual(shareFileSig(secretKey, shareToken, deviceId, cleanPath, exp), sig);
}

export function signMediaUrl<T>(url: T, secretKey: string, now?: number): T {
  if (typeof url !== "string" || !url.startsWith(MEDIA_IMAGE_PREFIX)) return url;
  const path = url.split("?", 1)[0]!;
  const exp = (mediaUrlEpoch(now) + 2) * MEDIA_URL_PERIOD;
  const key = mediaKey(path.slice(MEDIA_IMAGE_PREFIX.length));
  return `${path}?exp=${exp}&sig=${mediaSig(secretKey, key, exp)}` as T;
}

export function mediaSignatureOk(
  secretKey: string,
  key: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  let normalized: string;
  try {
    normalized = mediaKey(key);
  } catch {
    return false;
  }
  return safeEqual(mediaSig(secretKey, normalized, exp), sig);
}

export function signVideoUrl<T>(url: T, secretKey: string, now?: number): T {
  if (typeof url !== "string" || !url.startsWith(MEDIA_VIDEO_PREFIX)) return url;
  const path = url.split("?", 1)[0]!;
  const exp = (mediaUrlEpoch(now) + 2) * MEDIA_URL_PERIOD;
  const key = videoMediaKey(path.slice(MEDIA_VIDEO_PREFIX.length));
  return `${path}?exp=${exp}&sig=${mediaSig(secretKey, key, exp)}` as T;
}

export function videoSignatureOk(
  secretKey: string,
  key: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  let normalized: string;
  try {
    normalized = videoMediaKey(key);
  } catch {
    return false;
  }
  return safeEqual(mediaSig(secretKey, normalized, exp), sig);
}

export function signFileUrl<T>(url: T, secretKey: string, now?: number): T {
  if (typeof url !== "string" || !url.startsWith(MEDIA_FILE_PREFIX)) return url;
  const path = url.split("?", 1)[0]!;
  const exp = (mediaUrlEpoch(now) + 2) * MEDIA_URL_PERIOD;
  const key = fileMediaKey(path.slice(MEDIA_FILE_PREFIX.length));
  return `${path}?exp=${exp}&sig=${mediaSig(secretKey, key, exp)}` as T;
}

export function fileSignatureOk(
  secretKey: string,
  key: string,
  exp: number | null | undefined,
  sig: string | null | undefined,
  now?: number,
): boolean {
  if (!exp || !sig || exp < (now ?? Date.now() / 1000)) return false;
  let normalized: string;
  try {
    normalized = fileMediaKey(key);
  } catch {
    return false;
  }
  return safeEqual(mediaSig(secretKey, normalized, exp), sig);
}

export function signVideoLinksInText<T>(text: T, secretKey: string, now?: number): T {
  if (typeof text !== "string" || !text.includes(MEDIA_VIDEO_PREFIX)) return text;
  return text.replace(VIDEO_LINK_RE, (raw) => {
    try {
      return signVideoUrl(raw, secretKey, now);
    } catch {
      return raw;
    }
  }) as T;
}

/** Sign embedded /api/media/{video,image,file}/... URLs in Markdown/text for share & playback responses. */
export function signMediaLinksInText<T>(text: T, secretKey: string, now?: number): T {
  if (typeof text !== "string" || !text.includes("/api/media/")) return text;
  let out: string = signVideoLinksInText(text, secretKey, now);
  if (out.includes(MEDIA_IMAGE_PREFIX)) {
    out = out.replace(IMAGE_LINK_RE, (raw) => {
      try {
        return signMediaUrl(raw, secretKey, now);
      } catch {
        return raw;
      }
    });
  }
  if (out.includes(MEDIA_FILE_PREFIX)) {
    out = out.replace(FILE_LINK_RE, (raw) => {
      try {
        return signFileUrl(raw, secretKey, now);
      } catch {
        return raw;
      }
    });
  }
  return out as T;
}

const SHARE_IMAGE_MEDIA_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg",
  "mp4", "webm", "mov", "mkv", "m4v",
  "mp3", "wav", "m4a", "aac", "ogg", "oga", "flac", "opus",
]);

const SHARE_LINK_ARTIFACT_EXTS = new Set([
  ...SHARE_IMAGE_MEDIA_EXTS,
  "pdf", "pptx", "ppt", "key", "potx", "ppsx",
  "xlsx", "xls", "csv", "tsv", "ods",
  "docx", "doc", "rtf", "odt",
  "md", "markdown", "txt", "html", "htm", "srt", "vtt",
]);

const SENSITIVE_SHARE_SEGMENTS = new Set([
  ".ssh", ".aws", ".gnupg", ".gpg", ".kube", ".docker", ".npmrc", ".netrc",
  ".git-credentials", "keychain", "keychains", "credentials", "secrets",
]);

const SENSITIVE_SHARE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys|known_hosts|collector\.json|kubeconfig|shadow|passwd|master\.key|private[_-]?key.*)$/i;

const SENSITIVE_SYSTEM_PREFIX_RE = /^\/(?:etc|proc|sys|dev|boot)\//i;

const NON_LOCAL_WEB_PREFIX_RE =
  /^\/(?:api|p2p|auth|s|artifacts|documents|models|icons|static|_next|favicon|article|assets|img|images|public|media-assets|uploads|wp-content|notes|ask|settings|projects|dashboard|studio|plugins|plans|memory|daily|skills|devices|profile|tasks|search|tools|collector|conversations|status|admin)(?:\/|$)/i;

const KNOWN_POSIX_LOCAL_ROOT_RE =
  /^\/(?:Users|home|private|var|tmp|Volumes|data\d*|mnt|root|opt|Library|Applications|System|usr|srv|workspace)\//i;

const DEVICE_STREAM_PATH_RE = /^\/api\/devices\/([^/]+)\/files\/stream(?:\/[^/?#]*)?$/i;

export function isShareableDevicePath(cleanPath: string, isImage: boolean): boolean {
  const normalized = cleanPath.replaceAll("\\", "/").trim();
  if (!normalized || normalized.includes("\x00") || /[*?]/.test(normalized)) return false;
  if (SENSITIVE_SYSTEM_PREFIX_RE.test(normalized)) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (!segments.length) return false;
  for (const seg of segments) {
    if (seg === ".." || SENSITIVE_SHARE_SEGMENTS.has(seg.toLowerCase())) return false;
  }
  const base = segments[segments.length - 1]!;
  if (SENSITIVE_SHARE_BASENAME_RE.test(base)) return false;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  const ext = base.slice(dot + 1).toLowerCase();
  const allowed = isImage ? SHARE_IMAGE_MEDIA_EXTS : SHARE_LINK_ARTIFACT_EXTS;
  return allowed.has(ext);
}

function isLocalDevicePathCandidate(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^[a-zA-Z]:[/\\]/.test(trimmed)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  if (NON_LOCAL_WEB_PREFIX_RE.test(trimmed)) return false;
  if (KNOWN_POSIX_LOCAL_ROOT_RE.test(trimmed)) return true;
  const lastSlash = trimmed.lastIndexOf("/");
  const base = trimmed.slice(lastSlash + 1);
  return lastSlash > 0 && /\.[a-zA-Z0-9]{2,6}$/.test(base);
}

export interface SignSharedDeviceLinksOptions {
  secretKey: string;
  shareToken: string;
  resolveDeviceId: (cleanPath: string, hintDeviceId?: string | null) => string | null;
  now?: number;
  ttlSeconds?: number;
}

function buildSignedDeviceStreamUrl(
  deviceId: string,
  cleanPath: string,
  opts: SignSharedDeviceLinksOptions,
): string {
  const filename = cleanPath.split("/").filter(Boolean).pop() || "media-file";
  const [exp, sig] = signShareFileParams(opts.secretKey, opts.shareToken, deviceId, cleanPath, {
    now: opts.now,
    ttlSeconds: opts.ttlSeconds,
  });
  return (
    `/api/devices/${encodeURIComponent(deviceId)}/files/stream/${encodeURIComponent(filename)}` +
    `?path=${encodeURIComponent(cleanPath)}` +
    `&share_token=${encodeURIComponent(opts.shareToken)}` +
    `&file_exp=${exp}&file_sig=${sig}`
  );
}

function trySignTarget(rawDestination: string, isImage: boolean, opts: SignSharedDeviceLinksOptions): string | null {
  const trimmed = rawDestination.trim();
  if (!trimmed) return null;

  // Case 1: already a /api/devices/:id/files/stream URL (unsigned)
  if (trimmed.startsWith("/api/devices/")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed, "http://memento.local");
    } catch {
      return null;
    }
    const m = DEVICE_STREAM_PATH_RE.exec(parsed.pathname);
    if (!m) return null;
    if (parsed.searchParams.has("share_token") && parsed.searchParams.has("file_sig")) {
      return null;
    }
    const pathParam = parsed.searchParams.get("path");
    if (!pathParam) return null;
    let cleanPath: string;
    try {
      cleanPath = cleanDevicePath(pathParam);
    } catch {
      return null;
    }
    if (!isShareableDevicePath(cleanPath, isImage)) return null;
    let rawHint: string | null = null;
    try {
      rawHint = decodeURIComponent(m[1]!);
    } catch {
      rawHint = m[1]!;
    }
    const hint = rawHint && rawHint !== "auto" ? rawHint : null;
    const deviceId = opts.resolveDeviceId(cleanPath, hint);
    if (!deviceId || deviceId === "auto") return null;
    return buildSignedDeviceStreamUrl(deviceId, cleanPath, opts);
  }

  // Case 2: local filesystem path (/Users/..., file://..., C:\...)
  const noFragment = trimmed.split("#", 1)[0]!;
  if (!isLocalDevicePathCandidate(noFragment)) return null;
  let cleanPath: string;
  try {
    cleanPath = cleanDevicePath(noFragment);
  } catch {
    return null;
  }
  if (!isShareableDevicePath(cleanPath, isImage)) return null;
  const deviceId = opts.resolveDeviceId(cleanPath, null);
  if (!deviceId || deviceId === "auto") return null;
  return buildSignedDeviceStreamUrl(deviceId, cleanPath, opts);
}

/** Parse a Markdown link/image destination starting right after `(` and return end index (of `)`) + parts. */
function parseMarkdownDestination(
  text: string,
  openParenIdx: number,
): { closeParenIdx: number; destination: string; titleSuffix: string } | null {
  const len = text.length;
  let i = openParenIdx + 1;
  while (i < len && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= len) return null;

  let destination = "";
  if (text[i] === "<") {
    const endAngle = text.indexOf(">", i + 1);
    if (endAngle === -1) return null;
    destination = text.slice(i + 1, endAngle);
    i = endAngle + 1;
  } else {
    const start = i;
    let depth = 0;
    while (i < len) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") return null;
      if (ch === "(") {
        depth++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) break;
        depth--;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t") {
        // Only treat whitespace as title separator when followed by a quoted title or closing paren.
        const rest = text.slice(i).trimStart();
        if (rest.startsWith('"') || rest.startsWith("'") || rest.startsWith(")")) {
          break;
        }
      }
      i++;
    }
    destination = text.slice(start, i);
  }

  const titleStart = i;
  while (i < len && (text[i] === " " || text[i] === "\t")) i++;
  if (i < len && (text[i] === '"' || text[i] === "'")) {
    const quote = text[i]!;
    i++;
    while (i < len) {
      if (text[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (text[i] === quote) {
        i++;
        break;
      }
      if (text[i] === "\n" || text[i] === "\r") return null;
      i++;
    }
    while (i < len && (text[i] === " " || text[i] === "\t")) i++;
  }
  if (i >= len || text[i] !== ")") return null;
  return {
    closeParenIdx: i,
    destination: destination.trim(),
    titleSuffix: text.slice(titleStart, i),
  };
}

function rewriteMarkdownSegment(segment: string, opts: SignSharedDeviceLinksOptions): string {
  if (!segment || (!segment.includes("](") && !segment.includes("/api/devices/"))) {
    return segment;
  }
  const len = segment.length;
  let out = "";
  let i = 0;
  let lastFlushed = 0;

  while (i < len) {
    const ch = segment[i]!;

    // Skip inline code spans (`...` or ``...``)
    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < len && segment[i + tickCount] === "`") tickCount++;
      const closing = segment.indexOf("`".repeat(tickCount), i + tickCount);
      if (closing !== -1) {
        i = closing + tickCount;
        continue;
      }
      i += tickCount;
      continue;
    }

    // Match ![alt](dest) or [label](dest)
    if (ch === "[" || (ch === "!" && segment[i + 1] === "[")) {
      const isImage = ch === "!";
      const bracketStart = isImage ? i + 1 : i;
      let j = bracketStart + 1;
      let bracketDepth = 1;
      let validLabel = false;
      while (j < len) {
        const c = segment[j]!;
        if (c === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (c === "[") bracketDepth++;
        else if (c === "]") {
          bracketDepth--;
          if (bracketDepth === 0) {
            validLabel = true;
            break;
          }
        }
        j++;
      }
      if (validLabel && segment[j + 1] === "(") {
        const parsed = parseMarkdownDestination(segment, j + 1);
        if (parsed) {
          const signed = trySignTarget(parsed.destination, isImage, opts);
          if (signed) {
            out += segment.slice(lastFlushed, j + 2);
            out += signed;
            if (parsed.titleSuffix.trim()) {
              out += parsed.titleSuffix;
            }
            out += ")";
            lastFlushed = parsed.closeParenIdx + 1;
            i = parsed.closeParenIdx + 1;
            continue;
          }
          i = parsed.closeParenIdx + 1;
          continue;
        }
      }
    }

    i++;
  }

  if (lastFlushed === 0) return segment;
  out += segment.slice(lastFlushed);
  return out;
}

/**
 * Rewrite & HMAC-sign shareable local device image/artifact links inside Markdown text so
 * public/directed share viewers can view embedded images and deliverables without login,
 * while strictly skipping code blocks, inline code, source/config files, and sensitive paths.
 */
export function signSharedDeviceLinksInText<T>(text: T, opts: SignSharedDeviceLinksOptions): T {
  if (typeof text !== "string" || !text.includes("](")) return text;
  // Split around fenced code blocks (``` or ~~~) line-by-line so code examples are never modified.
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let plainChunk: string[] = [];

  const flushPlain = () => {
    if (!plainChunk.length) return;
    out.push(rewriteMarkdownSegment(plainChunk.join("\n"), opts));
    plainChunk = [];
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const m = /^(`{3,}|~{3,})/.exec(trimmed);
      if (m) {
        flushPlain();
        inFence = true;
        fenceChar = m[1]![0]!;
        fenceLen = m[1]!.length;
        out.push(line);
        continue;
      }
      plainChunk.push(line);
    } else {
      out.push(line);
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  flushPlain();
  return out.join("\n") as T;
}

/** Sign an individual image entry (supports /api/media/image/..., local paths, and /api/devices/...). */
export function signSharedImageEntry(raw: string, opts: SignSharedDeviceLinksOptions): string {
  if (typeof raw !== "string" || !raw.trim()) return raw;
  const mediaSigned = signMediaUrl(raw, opts.secretKey, opts.now);
  if (mediaSigned !== raw) return mediaSigned;
  return trySignTarget(raw, true, opts) ?? raw;
}
