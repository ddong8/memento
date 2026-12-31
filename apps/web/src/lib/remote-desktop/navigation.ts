const REMOTE_ROUTE_RE = /^\/devices\/[^/]+\/remote(?:\/|\?|$)/;

/**
 * Validates an incoming `from` return path for Remote Desktop back navigation.
 * Only permits same-origin relative paths (never protocol-relative `//`, external URLs,
 * control characters, or recursive `/devices/.../remote` loops). Defaults to `/devices`.
 */
export function resolveSafeRemoteBackHref(rawFrom?: string | null): string {
  if (typeof rawFrom !== "string") return "/devices";
  const trimmed = rawFrom.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/devices";
  }
  if (/[\r\n\\]/.test(trimmed)) {
    return "/devices";
  }
  if (REMOTE_ROUTE_RE.test(trimmed)) {
    return "/devices";
  }
  return trimmed;
}

/**
 * Reads the current browser relative path (`pathname + search`) for passing as `?from=...`
 * when navigating into Remote Desktop. Ignores remote-desktop routes themselves.
 */
export function getCurrentRelativeHref(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const pathname = window.location.pathname || "";
  if (!pathname.startsWith("/") || pathname === "/" || REMOTE_ROUTE_RE.test(pathname)) {
    return undefined;
  }
  return `${pathname}${window.location.search || ""}`;
}

export interface BuildRemoteDesktopHrefOptions {
  name?: string | null;
  from?: string | null;
  viewOnly?: boolean;
}

/**
 * Constructs a `/devices/:id/remote` URL carrying optional display name, validated return path,
 * and view-only flag so exiting Remote Desktop always returns to the exact originating page.
 */
export function buildRemoteDesktopHref(
  deviceId: string,
  opts?: BuildRemoteDesktopHrefOptions,
): string {
  const parts: string[] = [];
  const cleanName = typeof opts?.name === "string" ? opts.name.trim() : "";
  if (cleanName) {
    parts.push(`name=${encodeURIComponent(cleanName)}`);
  }
  const safeFrom = opts?.from ? resolveSafeRemoteBackHref(opts.from) : null;
  if (safeFrom && safeFrom !== "/devices") {
    parts.push(`from=${encodeURIComponent(safeFrom)}`);
  } else if (opts?.from === "/devices") {
    parts.push(`from=${encodeURIComponent("/devices")}`);
  }
  if (opts?.viewOnly) {
    parts.push("viewOnly=1");
  }
  return `/devices/${encodeURIComponent(deviceId)}/remote${parts.length > 0 ? `?${parts.join("&")}` : ""}`;
}

export function formatRemoteBackLabel(backHref: string, isEn: boolean): string {
  if (backHref === "/ask" || backHref.startsWith("/ask?") || backHref.startsWith("/ask/")) {
    return isEn ? "Back to AI Butler" : "返回 AI 执事";
  }
  if (backHref === "/devices" || backHref.startsWith("/devices?")) {
    return isEn ? "Back to Devices" : "返回设备";
  }
  return isEn ? "Back" : "返回上页";
}
