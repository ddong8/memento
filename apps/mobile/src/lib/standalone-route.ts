// Multi-route standalone desktop <-> mobile pairing & smart route selection:
// Priority 1: Direct LAN (same Wi-Fi, lowest latency, zero external traffic)
// Priority 2: Tailscale Serve (private WireGuard HTTPS, if installed)
// Priority 3: Stateless Blind HTTPS Relay (4G/5G anywhere, zero DB/storage on relay server)

import { extractApiErrorMessage, type RefreshTokenPayload } from "@memento/core";
import { logMobileDiagIfUnexpected } from "./diag-log";

export const DEFAULT_UI_ORIGIN = "https://mem.ihasy.com";
const DEFAULT_RELAY_ORIGIN = "https://relay.ihasy.com";

/** Official Memento Web UI origins trusted for pairing links even when API uses a dedicated relay host. */
export const TRUSTED_PAIRING_UI_ORIGINS = new Set<string>([DEFAULT_UI_ORIGIN]);

/**
 * Multi-tenant / shared public hosting suffixes where two different subdomains belong to unrelated owners
 * and MUST NOT be treated as sharing a trusted organization registrable domain.
 */
const SHARED_MULTI_TENANT_SUFFIXES = new Set<string>([
  "ts.net",
  "local",
  "internal",
  "localhost",
  "github.io",
  "gitlab.io",
  "vercel.app",
  "pages.dev",
  "workers.dev",
  "netlify.app",
  "herokuapp.com",
  "onrender.com",
  "fly.dev",
  "ngrok.io",
  "ngrok-free.app",
  "trycloudflare.com",
  "amazonaws.com",
  "azurewebsites.net",
  "aliyuncs.com",
  "myqcloud.com",
]);

/** Common two-label public TLDs (e.g. `.com.cn`, `.co.uk`) whose registrable domain requires 3 labels. */
const TWO_LABEL_PUBLIC_TLDS = new Set<string>([
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "co.uk",
  "org.uk",
  "ac.uk",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.hk",
  "com.tw",
  "com.au",
  "com.sg",
  "co.kr",
]);

export interface StandaloneProfile {
  deviceName: string;
  lanUrl?: string;
  tsUrl?: string;
  relayApiUrl?: string;
  uiOrigin: string;
}

export type RouteMode = "cloud" | "lan" | "tailscale" | "relay";

export interface ResolvedRoute {
  mode: Exclude<RouteMode, "cloud">;
  webOrigin: string;
  apiBase: string;
  customApiBase: string | null;
  latencyMs?: number;
}

export interface ParsedPairingLink {
  code: string;
  profile: StandaloneProfile;
}

export interface ClaimPairingResult {
  accessToken: string;
  refreshToken?: string;
  route: ResolvedRoute;
  profile: StandaloneProfile;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function cleanHttpUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password || !parsed.hostname) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return DEFAULT_UI_ORIGIN;
  }
}

function isIpLiteralHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(":");
}

/**
 * Extract a conservative organization registrable domain (eTLD+1) for same-site self-hosted checks.
 * Returns null for IP literals, localhost, single-label hosts, and shared multi-tenant suffixes (e.g. `.ts.net`).
 */
function registrableOrgDomain(rawHostname: string): string | null {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host || isIpLiteralHostname(host)) return null;
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return null;

  const last2 = labels.slice(-2).join(".");
  if (SHARED_MULTI_TENANT_SUFFIXES.has(last2) || SHARED_MULTI_TENANT_SUFFIXES.has(labels[labels.length - 1]!)) {
    return null;
  }

  if (TWO_LABEL_PUBLIC_TLDS.has(last2)) {
    return labels.length >= 3 ? labels.slice(-3).join(".") : null;
  }
  return last2;
}

/**
 * Validate whether a pairing link's `ui` origin is trustworthy:
 *   1) Must be a valid `http(s)://` URL without embedded credentials.
 *   2) Allowed if it matches an official trusted UI origin (`https://mem.ihasy.com`).
 *   3) Allowed if it is strictly same-origin with any valid pairing server/API endpoint (`relay`, `ts`, `lan`, `server`).
 *   4) Allowed if both `ui` and a pairing endpoint use `https:` and share the same private organization registrable domain
 *      (excluding shared multi-tenant domains like `*.ts.net`, `*.github.io`, `*.workers.dev`, etc.).
 *   5) All arbitrary third-party / phishing domains are rejected.
 */
export function isTrustedPairingUiOrigin(
  rawUiUrl: string | null | undefined,
  endpoints: { lanUrl?: string; tsUrl?: string; relayApiUrl?: string; serverUrl?: string },
): boolean {
  const cleanUi = cleanHttpUrl(rawUiUrl);
  if (!cleanUi) return false;
  let uiUrl: URL;
  try {
    uiUrl = new URL(cleanUi);
  } catch {
    return false;
  }
  const uiOriginLower = uiUrl.origin.toLowerCase();

  if (TRUSTED_PAIRING_UI_ORIGINS.has(uiOriginLower)) {
    return true;
  }

  const endpointUrls: URL[] = [];
  for (const candidate of [endpoints.relayApiUrl, endpoints.tsUrl, endpoints.lanUrl, endpoints.serverUrl]) {
    const clean = cleanHttpUrl(candidate);
    if (!clean) continue;
    try {
      endpointUrls.push(new URL(clean));
    } catch (err) {
      logMobileDiagIfUnexpected("standalone.parse_endpoint_url", err);
    }
  }

  // Exact same origin as any endpoint in the pairing link
  if (endpointUrls.some((ep) => ep.origin.toLowerCase() === uiOriginLower)) {
    return true;
  }

  // Same private organization registrable domain over HTTPS (e.g. relay.corp.example <-> memento.corp.example)
  if (uiUrl.protocol === "https:") {
    const uiOrg = registrableOrgDomain(uiUrl.hostname);
    if (uiOrg) {
      return endpointUrls.some((ep) => ep.protocol === "https:" && registrableOrgDomain(ep.hostname) === uiOrg);
    }
  }

  return false;
}

/**
 * Build an explicit human confirmation prompt displaying the target API endpoint domains and Web UI origin
 * before persisting or switching to any pairing deep link (required in BOTH signed-in and signed-out states).
 */
export function buildPairingConfirmPrompt(
  profile: StandaloneProfile,
  isSignedIn: boolean,
): { title: string; message: string } {
  const formatHost = (raw?: string): string | null => {
    if (!raw) return null;
    try {
      return new URL(raw).origin;
    } catch {
      return raw;
    }
  };
  const apiLines: string[] = [];
  const lan = formatHost(profile.lanUrl);
  const ts = formatHost(profile.tsUrl);
  const relay = formatHost(profile.relayApiUrl);
  if (lan) apiLines.push(`• 局域网 API：${lan}`);
  if (ts) apiLines.push(`• Tailscale API：${ts}`);
  if (relay) apiLines.push(`• 中继 API：${relay}`);

  const webOrigin = formatHost(profile.uiOrigin) || DEFAULT_UI_ORIGIN;
  const intro = isSignedIn
    ? "将切换到以下电脑单机服务，请核对目标域名后再确认："
    : "将连接到以下电脑单机服务并完成登录，请核对目标域名后再确认：";

  return {
    title: `连接到「${profile.deviceName}」？`,
    message: `${intro}\n\n• 界面域名（Web）：${webOrigin}\n${apiLines.join("\n")}`,
  };
}

/** Parse a `memento://pair?v=1&code=...&lan=...&ts=...&relay=...&ui=...&name=...` URI. */
export function parsePairingUrl(raw: string | null | undefined): ParsedPairingLink | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^(?:memento|com\.ihasy\.memento):\/\/pair(?:[/?#]|$)/i.test(trimmed)) {
    return null;
  }
  const qIdx = trimmed.indexOf("?");
  if (qIdx < 0) return null;
  const queryStr = trimmed.slice(qIdx + 1).split("#")[0] || "";
  const params = new URLSearchParams(queryStr);
  const code = (params.get("code") || "").trim();
  if (!code || code.length < 16 || code.length > 128) return null;

  const lanUrl = cleanHttpUrl(params.get("lan"));
  const tsUrl = cleanHttpUrl(params.get("ts"));
  const relayApiUrl = cleanHttpUrl(params.get("relay"));
  if (!lanUrl && !tsUrl && !relayApiUrl) return null;

  const rawUi = params.get("ui");
  let uiOrigin: string;
  if (rawUi !== null && rawUi.trim() !== "") {
    if (!isTrustedPairingUiOrigin(rawUi, { lanUrl, tsUrl, relayApiUrl })) {
      return null;
    }
    uiOrigin = originOf(cleanHttpUrl(rawUi)!);
  } else if (relayApiUrl) {
    const relayOrigin = originOf(relayApiUrl);
    uiOrigin = relayOrigin.toLowerCase() === DEFAULT_RELAY_ORIGIN ? DEFAULT_UI_ORIGIN : relayOrigin;
  } else {
    uiOrigin = DEFAULT_UI_ORIGIN;
  }

  const deviceName = (params.get("name") || "Memento 桌面端").trim().slice(0, 48) || "Memento 桌面端";

  return {
    code,
    profile: {
      deviceName,
      lanUrl,
      tsUrl,
      relayApiUrl,
      uiOrigin,
    },
  };
}

/** Check if a Memento endpoint answers GET /health with {"status":"ok"} within timeoutMs and measure latency. */
export async function probeHealthWithLatency(
  baseUrl: string,
  timeoutMs: number,
  fetchImpl: FetchLike = fetch,
): Promise<{ ok: boolean; latencyMs: number }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/health`, {
      method: "GET",
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, latencyMs: Date.now() - t0 };
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    return { ok: body?.status === "ok", latencyMs: Date.now() - t0 };
  } catch {
    return { ok: false, latencyMs: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

/** Check if a Memento endpoint answers GET /health with {"status":"ok"} within timeoutMs. */
export async function probeHealth(baseUrl: string, timeoutMs: number, fetchImpl: FetchLike = fetch): Promise<boolean> {
  return (await probeHealthWithLatency(baseUrl, timeoutMs, fetchImpl)).ok;
}

const ROUTE_PRIORITY: Record<Exclude<RouteMode, "cloud">, number> = {
  lan: 0,
  tailscale: 1,
  relay: 2,
};

/**
 * Probes strictly higher-priority routes (e.g. LAN when currently on Tailscale/Relay) and returns
 * the faster upgraded route if reachable, or null if no upgrade is available.
 */
export async function maybeUpgradeStandaloneRoute(
  profile: StandaloneProfile,
  currentMode: RouteMode,
  opts: { fetchImpl?: FetchLike; lanTimeoutMs?: number; tsTimeoutMs?: number } = {},
): Promise<ResolvedRoute | null> {
  if (currentMode === "cloud" || currentMode === "lan") return null;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const curRank = ROUTE_PRIORITY[currentMode];
  const candidates = buildCandidateRoutes(profile).filter((r) => ROUTE_PRIORITY[r.mode] < curRank);
  if (!candidates.length) return null;

  const probes = await Promise.all(
    candidates.map(async (route) => {
      const timeout = route.mode === "lan" ? (opts.lanTimeoutMs ?? 700) : (opts.tsTimeoutMs ?? 1400);
      const res = await probeHealthWithLatency(route.apiBase, timeout, fetchImpl);
      return { route, ...res };
    }),
  );
  const winner = probes.find((p) => p.ok);
  return winner ? { ...winner.route, latencyMs: winner.latencyMs } : null;
}

export function buildCandidateRoutes(profile: StandaloneProfile): ResolvedRoute[] {
  const routes: ResolvedRoute[] = [];
  if (profile.lanUrl) {
    routes.push({ mode: "lan", webOrigin: profile.lanUrl, apiBase: profile.lanUrl, customApiBase: null });
  }
  if (profile.tsUrl) {
    routes.push({ mode: "tailscale", webOrigin: profile.tsUrl, apiBase: profile.tsUrl, customApiBase: null });
  }
  if (profile.relayApiUrl) {
    routes.push({ mode: "relay", webOrigin: profile.uiOrigin || DEFAULT_UI_ORIGIN, apiBase: profile.relayApiUrl, customApiBase: profile.relayApiUrl });
  }
  return routes;
}

/**
 * Probe all configured channels in parallel and pick the highest-priority healthy channel:
 * LAN (same Wi-Fi) -> Tailscale Serve -> Stateless Blind HTTPS Relay.
 */
export async function resolveBestStandaloneRoute(
  profile: StandaloneProfile,
  opts: { fetchImpl?: FetchLike; lanTimeoutMs?: number; tsTimeoutMs?: number; relayTimeoutMs?: number } = {},
): Promise<ResolvedRoute> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const lanTimeout = opts.lanTimeoutMs ?? 900;
  const tsTimeout = opts.tsTimeoutMs ?? 1800;
  const relayTimeout = opts.relayTimeoutMs ?? 3500;

  const lanProbe = profile.lanUrl ? probeHealth(profile.lanUrl, lanTimeout, fetchImpl) : Promise.resolve(false);
  const tsProbe = profile.tsUrl ? probeHealth(profile.tsUrl, tsTimeout, fetchImpl) : Promise.resolve(false);
  const relayProbe = profile.relayApiUrl ? probeHealth(profile.relayApiUrl, relayTimeout, fetchImpl) : Promise.resolve(false);

  if (profile.lanUrl && (await lanProbe)) {
    return { mode: "lan", webOrigin: profile.lanUrl, apiBase: profile.lanUrl, customApiBase: null };
  }
  if (profile.tsUrl && (await tsProbe)) {
    return { mode: "tailscale", webOrigin: profile.tsUrl, apiBase: profile.tsUrl, customApiBase: null };
  }
  if (profile.relayApiUrl && (await relayProbe)) {
    return {
      mode: "relay",
      webOrigin: profile.uiOrigin || DEFAULT_UI_ORIGIN,
      apiBase: profile.relayApiUrl,
      customApiBase: profile.relayApiUrl,
    };
  }

  // Fallback when all endpoints fail (e.g. offline launch or desktop asleep): prefer relay shell so UI loads cleanly
  if (profile.relayApiUrl) {
    return {
      mode: "relay",
      webOrigin: profile.uiOrigin || DEFAULT_UI_ORIGIN,
      apiBase: profile.relayApiUrl,
      customApiBase: profile.relayApiUrl,
    };
  }
  if (profile.tsUrl) {
    return { mode: "tailscale", webOrigin: profile.tsUrl, apiBase: profile.tsUrl, customApiBase: null };
  }
  return { mode: "lan", webOrigin: profile.lanUrl!, apiBase: profile.lanUrl!, customApiBase: null };
}

/**
 * Exchange a one-time pairing code against the standalone desktop over the best reachable channel.
 * Automatically falls back across channels if LAN is blocked (e.g. during first-time iOS Local Network prompt).
 */
export async function claimPairingCode(
  profile: StandaloneProfile,
  code: string,
  fetchImpl: FetchLike = fetch,
): Promise<ClaimPairingResult> {
  const preferred = await resolveBestStandaloneRoute(profile, { fetchImpl });
  const candidates = [preferred, ...buildCandidateRoutes(profile).filter((r) => r.apiBase !== preferred.apiBase)];

  let lastError = "无法连接到桌面端单机服务，请确认电脑端 Memento 正在运行";
  for (const route of candidates) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetchImpl(`${route.apiBase.replace(/\/+$/, "")}/api/auth/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = (await res.json()) as Partial<RefreshTokenPayload>;
        if (data.access_token) {
          const refreshToken =
            typeof data.refresh_token === "string" && data.refresh_token.trim() ? data.refresh_token.trim() : undefined;
          return {
            accessToken: data.access_token,
            ...(refreshToken ? { refreshToken } : {}),
            route,
            profile,
          };
        }
        lastError = "桌面端未返回登录凭据";
        continue;
      }
      const errBody = await res.json().catch(() => null);
      // 401/403 means the desktop answered and rejected the code (expired or already used) — stop immediately.
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        throw new Error(extractApiErrorMessage(errBody, "配对码已失效或已过期，请在桌面端刷新二维码后重试"));
      }
      lastError = extractApiErrorMessage(errBody, `桌面端返回 HTTP ${res.status}`);
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof Error && /配对码|失效|过期|Too many/i.test(e.message)) {
        throw e;
      }
      lastError = e instanceof Error ? e.message : lastError;
    }
  }
  throw new Error(lastError);
}

export function routeModeLabel(mode: RouteMode): string {
  switch (mode) {
    case "lan":
      return "局域网直连";
    case "tailscale":
      return "Tailscale 直连";
    case "relay":
      return "无状态盲隧道";
    default:
      return "服务端";
  }
}
