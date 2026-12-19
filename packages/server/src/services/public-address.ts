// Whether an address is on the public internet: the document proxy, pushes (notify.sendBark) and the agent's
// fetch_url only go there. One copy for all three: push and fetch_url kept their own, which took IPv4-mapped IPv6
// addresses (::ffff:127.0.0.1, ::ffff:7f00:1) for public ones, and fetch_url asked DNS for a bracketed IPv6 literal
// — a resolver that answers any name said "public" and the request went to 127.0.0.1 (2026-12-04). This is the
// document proxy's version, the most complete of the three.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** A URL's hostname as an address to check: new URL() keeps IPv6 literals in brackets ("[::ffff:7f00:1]") */
export function hostForCheck(hostname: string): string {
  const h = hostname.trim();
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

const PRIVATE_HOSTNAME_RE = /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata|metadata\.google\.internal|instance-data|169\.254\.169\.254)$/i;

/** Synchronous check for obvious private/loopback/metadata hosts (no DNS lookup). */
export function isLocalOrPrivateHostname(hostname: string): boolean {
  const clean = hostForCheck(hostname).toLowerCase().replace(/\.$/, "");
  if (!clean) return true;
  if (isIP(clean)) return !isPublicIp(clean);
  if (PRIVATE_HOSTNAME_RE.test(clean)) return true;
  // Single-label cluster-internal hostnames (e.g. "redis", "postgres", "minio", "filmkit")
  if (!clean.includes(".")) return true;
  return false;
}

export type PublicUrlCheck =
  | { ok: true; url: URL; host: string; addresses: string[] }
  | { ok: false; reason: string };

/** Parse and synchronously reject non-http(s), loopback, private IP, single-label, and metadata hosts. */
export function checkPublicUrlSync(rawUrl: string): PublicUrlCheck {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return { ok: false, reason: "URL 不能为空" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "URL 格式不合法" };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { ok: false, reason: "仅支持 http:// 或 https:// 地址" };
  }
  const host = hostForCheck(parsed.hostname);
  if (isLocalOrPrivateHostname(host)) {
    return { ok: false, reason: "禁止访问内网、回环或元数据地址" };
  }
  return { ok: true, url: parsed, host, addresses: isIP(host) ? [host] : [] };
}

/** Full SSRF check: synchronous hostname/IP check + DNS resolution ensuring every resolved IP is public. */
export async function verifyPublicUrl(
  rawUrl: string,
  opts?: { resolveDns?: (host: string) => Promise<string[]> },
): Promise<PublicUrlCheck> {
  const sync = checkPublicUrlSync(rawUrl);
  if (!sync.ok) return sync;
  if (isIP(sync.host)) return sync;
  try {
    const addrs = opts?.resolveDns
      ? await opts.resolveDns(sync.host)
      : (await lookup(sync.host, { all: true, verbatim: true })).map((r) => r.address);
    if (!addrs.length || !addrs.every(isPublicIp)) {
      return { ok: false, reason: "目标域名解析到私有或回环地址，已被安全策略拦截" };
    }
    const unique = [...new Set(addrs)];
    unique.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
    return { ...sync, addresses: unique };
  } catch {
    return { ok: false, reason: `无法解析目标域名: ${sync.host}` };
  }
}

/** True when both URLs parse cleanly and share protocol + hostname + effective port. */
export function isSameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL((a || "").trim());
    const ub = new URL((b || "").trim());
    return ua.origin === ub.origin;
  } catch {
    return false;
  }
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 shared/CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 192 && b === 168) return false; // RFC1918 /16 private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast + reserved + broadcast
  return true;
}

export function isPublicIp(raw: string): boolean {
  const ip = raw.split("%", 1)[0]!.toLowerCase();
  const ver = isIP(ip);
  if (ver === 4) return isPublicIpv4(ip);
  if (ver !== 6) return false;
  // IPv4-mapped IPv6 (::ffff:a.b.c.d)
  const v4m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (v4m) return isPublicIpv4(v4m[1]!);
  if (ip === "::" || ip === "::1") return false;
  // Normalize first hextet
  const first = ip.startsWith(":") ? 0 : parseInt(ip.split(":", 1)[0]!, 16);
  if (Number.isNaN(first)) return false;
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (first === 0x0100) return false; // 100::/64 discard
  if (first === 0x2001 && ip.startsWith("2001:db8:")) return false; // documentation
  if (first === 0) return false; // unspecified / loopback / ipv4-compatible
  return true;
}
