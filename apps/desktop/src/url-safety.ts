import { lookup as dnsLookupNative } from "node:dns/promises";
import { isIP } from "node:net";
import { logDesktopDiagIfUnexpected } from "./diag-log";

export interface DnsAddressRecord {
  address: string;
  family?: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddressRecord[]>;

export const MAX_SAFE_REDIRECTS = 5;

/** Known cloud instance metadata hostnames that must NEVER be reachable from any desktop IPC. */
const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "metadata.aliyuncs.com",
]);

/** Local/internal hostnames blocked for general public text fetches unless explicitly in trustedOrigins. */
const BLOCKED_LOCAL_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain"];

/** Non-HTTP infrastructure ports blocked to prevent cross-protocol SSRF (SSH, DBs, Redis, Docker, DevTools, etc.). */
export const DANGEROUS_NON_HTTP_PORTS = new Set<number>([
  21, // FTP
  22, // SSH
  23, // Telnet
  25, // SMTP
  53, // DNS
  110, // POP3
  111, // RPCBind
  135, // MSRPC
  137,
  138,
  139, // NetBIOS
  143, // IMAP
  389, // LDAP
  445, // SMB
  465, // SMTPS
  512,
  513,
  514, // r-services
  587, // Submission
  636, // LDAPS
  993, // IMAPS
  995, // POP3S
  1433, // MSSQL
  1521, // Oracle
  2049, // NFS
  2375,
  2376, // Docker daemon
  2379,
  2380, // etcd
  3306, // MySQL
  3389, // RDP
  5432, // PostgreSQL
  5900, // VNC
  5984, // CouchDB
  6379, // Redis
  6443, // Kubernetes API
  9200,
  9300, // Elasticsearch
  9222, // Chrome DevTools
  10250, // Kubelet
  11211, // Memcached
  27017, // MongoDB
  54329, // Embedded PostgreSQL
]);

function defaultDnsLookup(hostname: string): Promise<DnsAddressRecord[]> {
  return dnsLookupNative(hostname, { all: true, verbatim: true });
}

function stripBracketsAndZone(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx);
  }
  return host;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/** Expand an IPv6 literal to 8 16-bit groups (also handles IPv4-mapped suffixes like `::ffff:169.254.169.254`). */
function expandIpv6Groups(raw: string): number[] | null {
  let ip = stripBracketsAndZone(raw);
  if (!ip.includes(":")) return null;

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(":").filter(Boolean) : [];
  const right = doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(":").filter(Boolean) : [];

  if (doubleColonParts.length === 1 && left.length !== 8) return null;
  if (doubleColonParts.length === 2 && left.length + right.length >= 8) return null;

  const missing = doubleColonParts.length === 2 ? 8 - (left.length + right.length) : 0;
  const hexGroups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (hexGroups.length !== 8) return null;

  const groups: number[] = [];
  for (const g of hexGroups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

/** Extract embedded IPv4 address from IPv4-mapped (`::ffff:x.x.x.x`), NAT64 (`64:ff9b::`), or compatible IPv6 forms. */
function extractEmbeddedIpv4(groups: number[]): [number, number, number, number] | null {
  const isMapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  const isWellKnownNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (!isMapped && !isWellKnownNat64) return null;
  return [(groups[6]! >> 8) & 0xff, groups[6]! & 0xff, (groups[7]! >> 8) & 0xff, groups[7]! & 0xff];
}

function isCloudMetadataOrReservedIpv4(o: [number, number, number, number]): boolean {
  const [a, b, c, d] = o;
  // 0.0.0.0/8 (unspecified / "this" network)
  if (a === 0) return true;
  // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS 169.254.169.254 / ECS 169.254.170.2)
  if (a === 169 && b === 254) return true;
  // 100.100.100.200 (Alibaba Cloud instance metadata)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved & 255.255.255.255 broadcast
  if (a >= 224) return true;
  return false;
}

function isPrivateOrNonPublicIpv4(o: [number, number, number, number]): boolean {
  if (isCloudMetadataOrReservedIpv4(o)) return true;
  const [a, b, c] = o;
  // 127.0.0.0/8 loopback
  if (a === 127) return true;
  // 10.0.0.0/8 RFC1918
  if (a === 10) return true;
  // 172.16.0.0/12 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 168) return true;
  // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 100 && b >= 64 && b <= 127) return true;
  // IETF protocol assignments / documentation / benchmarking ranges
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

/**
 * Returns true if `rawIp` is a cloud metadata endpoint, link-local, unspecified, or multicast IP.
 * Always blocked across every desktop network IPC (even when private LAN Memento servers are allowed).
 */
export function isAlwaysBlockedIp(rawIp: string): boolean {
  const clean = stripBracketsAndZone(rawIp);
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    const octets = parseIpv4Octets(clean);
    return octets ? isCloudMetadataOrReservedIpv4(octets) : true;
  }
  if (ipVer === 6) {
    const groups = expandIpv6Groups(clean);
    if (!groups) return true;
    const embedded = extractEmbeddedIpv4(groups);
    if (embedded) return isCloudMetadataOrReservedIpv4(embedded);
    // :: (unspecified)
    if (groups.every((g) => g === 0)) return true;
    // fe80::/10 link-local
    if ((groups[0]! & 0xffc0) === 0xfe80) return true;
    // ff00::/8 multicast
    if ((groups[0]! & 0xff00) === 0xff00) return true;
    // fd00:ec2::254 (AWS IPv6 IMDS)
    if (
      groups[0] === 0xfd00 &&
      groups[1] === 0x0ec2 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0x0254
    ) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Returns true if `rawIp` is non-public (loopback, RFC1918 private, CGNAT, ULA, link-local, metadata, reserved).
 */
export function isNonPublicIp(rawIp: string): boolean {
  const clean = stripBracketsAndZone(rawIp);
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    const octets = parseIpv4Octets(clean);
    return octets ? isPrivateOrNonPublicIpv4(octets) : true;
  }
  if (ipVer === 6) {
    if (isAlwaysBlockedIp(clean)) return true;
    const groups = expandIpv6Groups(clean);
    if (!groups) return true;
    const embedded = extractEmbeddedIpv4(groups);
    if (embedded) return isPrivateOrNonPublicIpv4(embedded);
    // ::1 loopback
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
    // fc00::/7 Unique Local Address (ULA)
    if ((groups[0]! & 0xfe00) === 0xfc00) return true;
    // 2001:db8::/32 documentation
    if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
    return false;
  }
  return false;
}

function effectivePort(url: URL): number {
  if (url.port) {
    const parsed = Number.parseInt(url.port, 10);
    return Number.isInteger(parsed) ? parsed : -1;
  }
  return url.protocol === "https:" ? 443 : 80;
}

function isOriginInTrustedList(url: URL, trustedOrigins: readonly string[]): boolean {
  if (!trustedOrigins.length) return false;
  const targetOrigin = url.origin.toLowerCase();
  const isLoopback = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
  return trustedOrigins.some((candidate) => {
    try {
      const parsed = new URL(candidate);
      if (parsed.origin.toLowerCase() === targetOrigin) return true;
      return (
        parsed.protocol === url.protocol &&
        isLoopback(parsed.hostname.toLowerCase()) &&
        isLoopback(url.hostname.toLowerCase()) &&
        effectivePort(parsed) === effectivePort(url)
      );
    } catch {
      return false;
    }
  });
}

export type RemoteUrlValidationMode = "public-only" | "allow-private-server";

export interface ValidateRemoteUrlOptions {
  mode: RemoteUrlValidationMode;
  trustedOrigins?: readonly string[];
  dnsLookup?: DnsLookupFn;
  /** Skip DNS lookup only for synchronous syntax-only validation (never skip before making a network request). */
  skipDns?: boolean;
}

export type RemoteUrlValidationResult =
  | { ok: true; url: URL; normalizedUrl: string }
  | { ok: false; error: string };

/**
 * Synchronous structural & literal-IP validation for remote URLs.
 * Enforces http/https-only protocol, blocks embedded credentials, dangerous non-HTTP ports,
 * cloud metadata hosts/IPs, and (in `public-only` mode) loopback/private/local hosts.
 */
export function validateRemoteUrlSyntax(
  rawUrl: unknown,
  opts: { mode: RemoteUrlValidationMode; trustedOrigins?: readonly string[] },
): RemoteUrlValidationResult {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "无效的 URL" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    return { ok: false, error: "无效的 URL" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "无效的 URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "仅支持 http:// 或 https:// 协议" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "不允许在 URL 中携带账号或密码" };
  }

  const host = stripBracketsAndZone(parsed.hostname);
  if (!host) {
    return { ok: false, error: "无效的主机名" };
  }

  const port = effectivePort(parsed);
  if (port < 1 || port > 65535) {
    return { ok: false, error: "无效的端口号" };
  }
  if (DANGEROUS_NON_HTTP_PORTS.has(port)) {
    return { ok: false, error: `禁止访问受限端口（${port}）` };
  }

  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, error: "禁止访问云元数据地址" };
  }

  const trusted = opts.mode === "public-only" && isOriginInTrustedList(parsed, opts.trustedOrigins ?? []);
  const allowPrivate = opts.mode === "allow-private-server" || trusted;

  const ipVer = isIP(host);
  if (ipVer !== 0) {
    if (isAlwaysBlockedIp(host)) {
      return { ok: false, error: "禁止访问云元数据或链路本地地址" };
    }
    if (!allowPrivate && isNonPublicIp(host)) {
      return { ok: false, error: "禁止访问本机或内网地址" };
    }
    return { ok: true, url: parsed, normalizedUrl: parsed.toString() };
  }

  if (!allowPrivate) {
    if (host === "localhost" || BLOCKED_LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      return { ok: false, error: "禁止访问本机或内网域名" };
    }
  }

  return { ok: true, url: parsed, normalizedUrl: parsed.toString() };
}

/**
 * Full async SSRF guard: runs `validateRemoteUrlSyntax` and then resolves DNS records to ensure
 * hostnames do not resolve to cloud metadata endpoints (always) or private/loopback IPs (`public-only` mode).
 */
export async function validateRemoteUrl(
  rawUrl: unknown,
  opts: ValidateRemoteUrlOptions,
): Promise<RemoteUrlValidationResult> {
  const syntax = validateRemoteUrlSyntax(rawUrl, opts);
  if (!syntax.ok) return syntax;

  if (opts.skipDns) return syntax;

  const host = stripBracketsAndZone(syntax.url.hostname);
  if (isIP(host) !== 0) {
    return syntax;
  }

  const trusted = opts.mode === "public-only" && isOriginInTrustedList(syntax.url, opts.trustedOrigins ?? []);
  const allowPrivate = opts.mode === "allow-private-server" || trusted;
  const dnsLookup = opts.dnsLookup ?? defaultDnsLookup;

  let records: DnsAddressRecord[];
  try {
    records = await dnsLookup(host);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "域名解析失败";
    return { ok: false, error: `域名解析失败：${msg}` };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, error: "域名解析未返回有效地址" };
  }

  for (const rec of records) {
    const addr = rec?.address;
    if (!addr || isAlwaysBlockedIp(addr)) {
      return { ok: false, error: "禁止访问解析到云元数据或链路本地地址的目标" };
    }
    if (!allowPrivate && isNonPublicIp(addr)) {
      return { ok: false, error: "禁止访问解析到本机或内网地址的目标" };
    }
  }

  return syntax;
}

/**
 * Build the exact `/health` check URL for `server:test`, preserving any non-empty base path
 * while stripping query strings and fragments.
 */
export function buildServerHealthUrl(validatedUrl: URL): string {
  const cleanPath = validatedUrl.pathname.replace(/\/+$/, "");
  return `${validatedUrl.origin}${cleanPath}/health`;
}

export type SafeFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Execute an HTTP(S) fetch with manual redirect handling where every hop is re-validated
 * against `validateRemoteUrl` to prevent redirect-based SSRF bypasses.
 */
export async function fetchWithSafeRedirects(
  rawUrl: string,
  fetchImpl: SafeFetchLike,
  init: RequestInit,
  opts: ValidateRemoteUrlOptions & { maxRedirects?: number },
): Promise<{ ok: true; response: Response; finalUrl: string } | { ok: false; error: string }> {
  const maxRedirects = opts.maxRedirects ?? MAX_SAFE_REDIRECTS;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const checked = await validateRemoteUrl(currentUrl, opts);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }

    const res = await fetchImpl(checked.normalizedUrl, {
      ...init,
      redirect: "manual",
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      try {
        await res.body?.cancel();
      } catch (cancelErr) {
        logDesktopDiagIfUnexpected("url_safety.redirect_body_cancel", cancelErr);
      }
      if (!location) {
        return { ok: false, error: `无效的重定向响应（HTTP ${res.status}）` };
      }
      if (hop >= maxRedirects) {
        return { ok: false, error: "重定向次数过多" };
      }
      try {
        currentUrl = new URL(location, checked.normalizedUrl).toString();
      } catch {
        return { ok: false, error: "无效的重定向地址" };
      }
      continue;
    }

    return { ok: true, response: res, finalUrl: checked.normalizedUrl };
  }

  return { ok: false, error: "重定向次数过多" };
}
