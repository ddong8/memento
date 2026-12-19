// Client IP resolution with proxy-trust enforcement:
// Proxy headers (CF-Connecting-IP, X-Real-IP, X-Forwarded-For) are ONLY trusted when the direct socket peer
// belongs to a private/loopback/link-local/CGNAT proxy address OR `MEMENTO_TRUST_PROXY=true` is explicitly enabled.
// Direct public-IP peers cannot spoof proxy headers to bypass rate limits or forge audit records.
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";

import { parseBool } from "./config";

/** Python's str(ipaddress.ip_address(x)): IPv4 as is, IPv6 lower-cased and compressed. */
export function normalizeIp(candidate: string | null | undefined): string | null {
  const v = (candidate ?? "").trim();
  const kind = isIP(v);
  if (kind === 4) return v;
  if (kind === 6) {
    try {
      return new URL(`http://[${v}]/`).hostname.slice(1, -1);
    } catch {
      return v.toLowerCase();
    }
  }
  return null;
}

function unwrapIpv4Mapped(ip: string): string {
  const low = ip.toLowerCase();
  if (low.startsWith("::ffff:")) {
    const tail = low.slice(7);
    if (isIP(tail) === 4) return tail;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return low;
}

/** True when `candidate` is a loopback, RFC1918 private, link-local, ULA, or CGNAT (K8s/Docker/LAN proxy) address. */
export function isTrustedProxyIp(candidate: string | null | undefined): boolean {
  const norm = normalizeIp(candidate);
  if (!norm) return false;
  const unwrapped = unwrapIpv4Mapped(norm);
  if (isIP(unwrapped) === 4) {
    const parts = unwrapped.split(".").map(Number);
    const [a, b] = parts;
    if (a === 127) return true; // loopback /8
    if (a === 10) return true; // RFC 1918 /8 (K8s / LAN)
    if (a === 172 && b! >= 16 && b! <= 31) return true; // RFC 1918 /12 (Docker)
    if (a === 192 && b === 168) return true; // RFC 1918 /16 (LAN)
    if (a === 169 && b === 254) return true; // link-local /16
    if (a === 100 && b! >= 64 && b! <= 127) return true; // RFC 6598 CGNAT / Tailscale / Flannel
    if (a === 0 && b === 0 && parts[2] === 0 && parts[3] === 0) return true;
    return false;
  }
  // IPv6 loopback, ULA (fc00::/7), link-local (fe80::/10)
  if (unwrapped === "::1" || unwrapped === "::") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(unwrapped)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(unwrapped)) return true;
  return false;
}

function isTrustProxyEnabled(opts?: { trustProxy?: boolean }): boolean {
  if (typeof opts?.trustProxy === "boolean") return opts.trustProxy;
  try {
    return parseBool(process.env.MEMENTO_TRUST_PROXY, false);
  } catch {
    return false;
  }
}

export function clientIp(
  headers: Headers,
  socketAddress?: string | null,
  opts?: { trustProxy?: boolean },
): string | null {
  const peerIp = normalizeIp(socketAddress);
  const trusted = isTrustProxyEnabled(opts) || (peerIp !== null && isTrustedProxyIp(peerIp));
  if (trusted) {
    const xff = headers.get("x-forwarded-for");
    for (const cand of [
      headers.get("cf-connecting-ip"),
      headers.get("x-real-ip"),
      xff ? xff.split(",")[0] : null,
      peerIp,
    ]) {
      const ip = normalizeIp(cand);
      if (ip) return ip;
    }
  }
  return peerIp;
}

export function extractClientIpFromNodeHeaders(
  rawHeaders: IncomingHttpHeaders,
  socketAddress?: string | null,
  opts?: { trustProxy?: boolean },
): string | null {
  const peerIp = normalizeIp(socketAddress);
  const trusted = isTrustProxyEnabled(opts) || (peerIp !== null && isTrustedProxyIp(peerIp));
  if (trusted) {
    const pick = (name: string): string | null => {
      const v = rawHeaders[name];
      if (typeof v === "string") return v;
      if (Array.isArray(v) && v.length) return v[0] ?? null;
      return null;
    };
    const xff = pick("x-forwarded-for");
    for (const cand of [
      pick("cf-connecting-ip"),
      pick("x-real-ip"),
      xff ? xff.split(",")[0] : null,
      peerIp,
    ]) {
      const ip = normalizeIp(cand);
      if (ip) return ip;
    }
  }
  return peerIp;
}
