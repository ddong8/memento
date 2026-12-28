/**
 * Centralized URL sanitization helpers to prevent DOM XSS (`javascript:`,
 * `vbscript:`, `data:text/html`, `data:image/svg+xml`), protocol-relative
 * open redirects (`//evil.example`), and control-character scheme obfuscation.
 */

const ALLOWED_HREF_PROTOCOLS = new Set(["http:", "https:", "blob:", "memento-media:"]);

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|ico);base64,([A-Za-z0-9+/=]+)$/i;

const SAFE_DATA_AUDIO_VIDEO_RE =
  /^data:(audio|video)\/([a-z0-9.+-]+)((?:;[a-z0-9-]+=[a-z0-9.,+-]+)*)(;base64)?,([A-Za-z0-9+/=%._~+-]+)$/i;

export interface SafeMediaSrcOptions {
  allowDataImage?: boolean;
  allowDataAudioVideo?: boolean;
}

/** Returns true if `value` contains any ASCII control character (0x00–0x1F or 0x7F). */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Sanitizes a URL intended for navigation, download, iframe, or `<a href>` sinks.
 *
 * - Trims whitespace and rejects ASCII control characters / obfuscated schemes.
 * - Allows single-leading-slash relative paths (`/api/...`, `/s/...`) while rejecting
 *   protocol-relative URLs (`//...`, `/\...`).
 * - Parses absolute URLs with `new URL(...)` and allows ONLY `http:`, `https:`,
 *   `blob:` (with `http:`/`https:`/`null` inner origin), and `memento-media://`.
 * - Reconstructs the validated URL with explicit safe prefixes so static analyzers
 *   (including CodeQL taint tracking) and runtime sinks only receive safe URLs.
 * - Returns `""` for any invalid or disallowed URL.
 */
export function sanitizeSafeHref(raw: string): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return "";

  // Single-leading-slash relative path (explicitly reject `//...` and `/\...`)
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "";
    try {
      const parsed = new URL(trimmed, "https://memento.invalid");
      if (parsed.origin !== "https://memento.invalid") return "";
      if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) return "";
      return `/${parsed.pathname.slice(1)}${parsed.search}${parsed.hash}`;
    } catch {
      return "";
    }
  }

  // Absolute URL: strict protocol allowlist via WHATWG URL parser
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }

  if (!ALLOWED_HREF_PROTOCOLS.has(parsed.protocol)) return "";

  if (parsed.protocol === "https:") {
    if (!/^https:\/\//i.test(trimmed)) return "";
    return `https://${parsed.href.slice("https://".length)}`;
  }

  if (parsed.protocol === "http:") {
    if (!/^http:\/\//i.test(trimmed)) return "";
    return `http://${parsed.href.slice("http://".length)}`;
  }

  if (parsed.protocol === "blob:") {
    const inner = parsed.href.slice("blob:".length);
    if (!inner || hasControlChars(inner)) return "";
    if (inner.startsWith("null/")) {
      return `blob:null/${inner.slice("null/".length)}`;
    }
    try {
      const innerParsed = new URL(inner);
      if (innerParsed.protocol === "https:" && /^https:\/\//i.test(inner)) {
        return `blob:https://${innerParsed.href.slice("https://".length)}`;
      }
      if (innerParsed.protocol === "http:" && /^http:\/\//i.test(inner)) {
        return `blob:http://${innerParsed.href.slice("http://".length)}`;
      }
    } catch {
      return "";
    }
    return "";
  }

  if (parsed.protocol === "memento-media:") {
    if (!/^memento-media:\/\//i.test(trimmed)) return "";
    return `memento-media://${parsed.href.slice("memento-media://".length)}`;
  }

  return "";
}

/**
 * Sanitizes a URL intended for media elements (`<img>`, `<audio>`, `<video>`).
 *
 * Allows everything `sanitizeSafeHref` allows, plus:
 * - `data:image/(png|jpeg|jpg|gif|webp|avif|bmp|ico|x-icon|vnd.microsoft.icon);base64,...`
 *   when `opts.allowDataImage` is true (never `data:image/svg+xml` or `data:text/html`).
 * - `data:(audio|video)/...` when `opts.allowDataAudioVideo` is true.
 */
export function sanitizeSafeMediaSrc(raw: string, opts?: SafeMediaSrcOptions): string {
  const safeHref = sanitizeSafeHref(raw);
  if (safeHref) return safeHref;

  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return "";

  if (opts?.allowDataImage) {
    const imgMatch = SAFE_DATA_IMAGE_RE.exec(trimmed);
    if (imgMatch) {
      const subtype = imgMatch[1]!.toLowerCase();
      const payload = imgMatch[2]!;
      return `data:image/${subtype};base64,${payload}`;
    }
  }

  if (opts?.allowDataAudioVideo) {
    const mediaMatch = SAFE_DATA_AUDIO_VIDEO_RE.exec(trimmed);
    if (mediaMatch) {
      const kind = mediaMatch[1]!.toLowerCase();
      const subtype = mediaMatch[2]!.toLowerCase();
      const params = mediaMatch[3] || "";
      const encoding = mediaMatch[4] ? ";base64" : "";
      const payload = mediaMatch[5]!;
      return `data:${kind}/${subtype}${params}${encoding},${payload}`;
    }
  }

  return "";
}

/**
 * Opens a sanitized URL in a new browsing context with `noopener,noreferrer`.
 * Enforces an explicit relative-path or `http:`/`https:`/`blob:` protocol guard right at the sink.
 */
export function openSafeUrlInNewTab(raw: string): boolean {
  if (typeof window === "undefined") return false;
  const safe = sanitizeSafeHref(raw);
  if (!safe) return false;
  if (safe.startsWith("/") && !safe.startsWith("//")) {
    window.open(safe, "_blank", "noopener,noreferrer");
    return true;
  }
  try {
    const parsed = new URL(safe);
    if (parsed.protocol === "https:") {
      window.open(`https://${parsed.href.slice("https://".length)}`, "_blank", "noopener,noreferrer");
      return true;
    }
    if (parsed.protocol === "http:") {
      window.open(`http://${parsed.href.slice("http://".length)}`, "_blank", "noopener,noreferrer");
      return true;
    }
    if (parsed.protocol === "blob:") {
      window.open(safe, "_blank", "noopener,noreferrer");
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
