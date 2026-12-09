/**
 * Shared origin and deep-link URL validation for native/WebView postMessage bridges
 * and `window.__memento_navigate`.
 */

const TRUSTED_NATIVE_BRIDGE_ORIGINS = new Set(["", "null", "file://"]);

/**
 * Validate whether an incoming `window.onmessage` event originates from a trusted source.
 *
 * - Same-origin messages (with a real non-"null" origin) are always allowed.
 * - Native shells (React Native WebView / Electron desktop) may dispatch messages whose
 *   `event.origin` is `""`, `"null"`, `"file://"`, `"app://"`, or `"capacitor://"`.
 * - In a plain web browser (no native bridge present), empty / opaque / cross-origin
 *   messages are strictly rejected.
 */
export function isTrustedMessageOrigin(
  eventOrigin: string | undefined,
  currentOrigin: string,
  hasNativeBridge: boolean,
): boolean {
  const origin = typeof eventOrigin === "string" ? eventOrigin : "";
  if (currentOrigin && currentOrigin !== "null" && origin === currentOrigin) {
    return true;
  }
  if (!hasNativeBridge) {
    return false;
  }
  if (TRUSTED_NATIVE_BRIDGE_ORIGINS.has(origin)) {
    return true;
  }
  return origin.startsWith("capacitor://") || origin.startsWith("app://");
}

/**
 * Validate a navigation target URL and normalize it to a safe same-origin relative path
 * (`pathname + search + hash`).
 *
 * Only accepts:
 * 1. In-app relative paths starting with `/` (and NOT `//` or `/\`), or
 * 2. Same-origin `http:` / `https:` URLs.
 *
 * Rejects `javascript:`, `data:`, `vbscript:`, protocol-relative URLs, control chars,
 * and cross-origin external URLs by returning `null`.
 */
export function resolveSafeInternalUrl(rawUrl: unknown, currentOrigin: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  // Block ASCII control characters (newlines/tabs/NUL used in scheme obfuscation)
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  let baseOrigin: string;
  try {
    const base = new URL(currentOrigin);
    if (base.protocol !== "http:" && base.protocol !== "https:") return null;
    baseOrigin = base.origin;
  } catch {
    return null;
  }

  if (trimmed.startsWith("/")) {
    // Reject protocol-relative (`//evil.com`) and backslash bypass (`/\evil.com`)
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
    try {
      const parsed = new URL(trimmed, baseOrigin);
      if (parsed.origin !== baseOrigin) return null;
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.origin !== baseOrigin) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}
