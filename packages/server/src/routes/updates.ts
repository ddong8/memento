// /api/system/update: desktop client auto-update distribution (server/server/api/updates.py).
import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { Hono, type Context } from "hono";
import type { Redis } from "ioredis";

import type { Settings } from "../config";
import type { AppEnv } from "../context";
import { HttpError, queryRequiredString } from "../http";
import { matchesEtag } from "../utils/common";
import { logServerDiagIfUnexpected } from "../diag-log";

export const updateRoutes = new Hono<AppEnv>();

interface ReleaseAsset {
  name?: string;
  size?: number;
  digest?: string;
  url?: string;
  browser_download_url?: string;
}

interface ReleaseData {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  assets?: ReleaseAsset[];
}

const releaseCache: { repo: string; time: number; data: ReleaseData | null } = { repo: "", time: 0, data: null };
const inFlightReleaseFetch = new Map<string, Promise<ReleaseData | null>>();
const yamlCache = new Map<string, { time: number; bytes: Uint8Array }>();
const inFlightYamlFetch = new Map<string, Promise<Uint8Array | null>>();
const redirectCache = new Map<string, { url: string; expiresAtMs: number }>();
const inFlightRedirectFetch = new Map<string, Promise<string | null>>();
const YAML_CACHE_MAX = 100;
const REDIRECT_CACHE_MAX = 200;
export const YAML_REDIS_TTL_SEC = 300;
export const DEFAULT_REDIRECT_TTL_SEC = 60;
export const MAX_REDIRECT_TTL_SEC = 90;
export const REDIRECT_EXPIRY_BUFFER_SEC = 30;
const SAFE_VERSION_RE = /^[vV]?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?$/;

const REDIS_RELEASE_PREFIX = "memento:update:gh_release:";
export const REDIS_YAML_PREFIX = "memento:update:gh_yaml:";
export const REDIS_REDIRECT_PREFIX = "memento:update:gh_redirect:";
const OFFICIAL_GITHUB_HOSTS = new Set(["api.github.com", "github.com", "uploads.github.com"]);

/** True ONLY for official GitHub HTTPS origins; third-party mirrors (e.g. mirror.ghproxy.com) MUST NOT receive GITHUB_TOKEN. */
export function isOfficialGithubUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && OFFICIAL_GITHUB_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function buildGithubRequestHeaders(url: string, token: string, accept: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "User-Agent": "Memento-Server-Updater/1.0",
  };
  if (token && isOfficialGithubUrl(url)) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function setYamlCache(key: string, time: number, bytes: Uint8Array, ttlSec: number): void {
  yamlCache.delete(key);
  yamlCache.set(key, { time, bytes });
  if (yamlCache.size > YAML_CACHE_MAX) {
    for (const [k, v] of [...yamlCache.entries()]) {
      if (time - v.time >= ttlSec) yamlCache.delete(k);
    }
    while (yamlCache.size > YAML_CACHE_MAX) {
      const oldest = yamlCache.keys().next().value;
      if (oldest === undefined) break;
      yamlCache.delete(oldest);
    }
  }
}

function setRedirectCache(key: string, url: string, expiresAtMs: number, nowMs = Date.now()): void {
  redirectCache.delete(key);
  redirectCache.set(key, { url, expiresAtMs });
  if (redirectCache.size > REDIRECT_CACHE_MAX) {
    for (const [k, v] of [...redirectCache.entries()]) {
      if (v.expiresAtMs <= nowMs) redirectCache.delete(k);
    }
    while (redirectCache.size > REDIRECT_CACHE_MAX) {
      const oldest = redirectCache.keys().next().value;
      if (oldest === undefined) break;
      redirectCache.delete(oldest);
    }
  }
}

/**
 * Computes a safe cache TTL (seconds) for a GitHub presigned asset redirect URL:
 * honors URL expiry params (`se`, `X-Amz-Date`+`X-Amz-Expires`, `Expires`/`exp`) minus a 30s safety buffer,
 * capped at 90s; falls back to 60s when no expiry parameter is present. Returns 0 when already near expiry.
 */
export function computeRedirectCacheTtlSec(locationUrl: string, nowMs = Date.now()): number {
  let parsed: URL;
  try {
    parsed = new URL(locationUrl);
  } catch {
    return DEFAULT_REDIRECT_TTL_SEC;
  }
  const params = parsed.searchParams;
  let expiryMs: number | null = null;

  const se = params.get("se");
  if (se) {
    const ms = Date.parse(se);
    if (Number.isFinite(ms)) expiryMs = ms;
  }

  if (expiryMs === null) {
    const amzDate = params.get("X-Amz-Date") ?? params.get("x-amz-date");
    const amzExp = params.get("X-Amz-Expires") ?? params.get("x-amz-expires");
    if (amzDate && amzExp) {
      const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(amzDate.trim());
      const expSec = Number(amzExp);
      if (m && Number.isFinite(expSec) && expSec > 0) {
        const baseMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
        expiryMs = baseMs + expSec * 1000;
      }
    }
  }

  if (expiryMs === null) {
    const rawExp = params.get("Expires") ?? params.get("expires") ?? params.get("exp");
    if (rawExp && /^\d+$/.test(rawExp.trim())) {
      const n = Number(rawExp.trim());
      if (Number.isFinite(n) && n > 1_000_000_000) {
        expiryMs = n > 1e12 ? n : n * 1000;
      }
    }
  }

  if (expiryMs === null) return DEFAULT_REDIRECT_TTL_SEC;
  const remainingSec = Math.floor((expiryMs - nowMs) / 1000) - REDIRECT_EXPIRY_BUFFER_SEC;
  if (remainingSec <= 0) return 0;
  return Math.min(MAX_REDIRECT_TTL_SEC, remainingSec);
}

async function fetchYamlAsset(
  ck: string,
  assetUrl: string,
  settings: Settings,
  redis: Redis | null,
): Promise<Uint8Array | null> {
  const nowSec = Date.now() / 1000;
  const cached = yamlCache.get(ck);
  if (cached && nowSec - cached.time < settings.updateCacheTtl) {
    yamlCache.delete(ck);
    yamlCache.set(ck, cached);
    return new Uint8Array(cached.bytes);
  }

  const redisKey = `${REDIS_YAML_PREFIX}${settings.githubRepo}:${ck}`;
  if (redis) {
    try {
      const raw = await redis.get(redisKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { time?: number; b64?: string };
        if (parsed && typeof parsed.b64 === "string" && parsed.b64) {
          const bytes = new Uint8Array(Buffer.from(parsed.b64, "base64"));
          if (bytes.length) {
            const cachedTime = typeof parsed.time === "number" ? parsed.time : nowSec;
            setYamlCache(ck, cachedTime, bytes, settings.updateCacheTtl);
            return new Uint8Array(bytes);
          }
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("updates.fetchYamlAsset.redisGet", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }

  const inflightKey = `${settings.githubRepo}:${ck}`;
  const existing = inFlightYamlFetch.get(inflightKey);
  if (existing) {
    const shared = await existing;
    return shared ? new Uint8Array(shared) : null;
  }

  const task = (async (): Promise<Uint8Array | null> => {
    try {
      const headers = buildGithubRequestHeaders(assetUrl, settings.githubToken, "application/octet-stream");
      const resp = await fetch(assetUrl, { headers, signal: AbortSignal.timeout(10_000) });
      if (resp.ok) {
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (bytes.length) {
          const fetchedAt = Date.now() / 1000;
          setYamlCache(ck, fetchedAt, bytes, settings.updateCacheTtl);
          if (redis) {
            const payload = JSON.stringify({ time: fetchedAt, b64: Buffer.from(bytes).toString("base64") });
            await redis.set(redisKey, payload, "EX", YAML_REDIS_TTL_SEC).catch((diagErr) => {
              logServerDiagIfUnexpected("updates.fetchYamlAsset.redisSet", diagErr);
            });
          }
          return bytes;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("updates.handleDownload.L552", diagErr);
    }
    return null;
  })().finally(() => {
    inFlightYamlFetch.delete(inflightKey);
  });

  inFlightYamlFetch.set(inflightKey, task);
  const fetched = await task;
  return fetched ? new Uint8Array(fetched) : null;
}

async function resolveGithubAssetRedirect(
  assetUrl: string,
  settings: Settings,
  redis: Redis | null,
): Promise<string | null> {
  const nowMs = Date.now();
  const ck = `${settings.githubRepo}:${assetUrl}`;
  const localHit = redirectCache.get(ck);
  if (localHit) {
    if (localHit.expiresAtMs > nowMs) {
      redirectCache.delete(ck);
      redirectCache.set(ck, localHit);
      return localHit.url;
    }
    redirectCache.delete(ck);
  }

  const redisKey = `${REDIS_REDIRECT_PREFIX}${ck}`;
  if (redis) {
    try {
      const raw = await redis.get(redisKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { url?: string; expiresAtMs?: number };
        if (parsed && typeof parsed.url === "string" && parsed.url && typeof parsed.expiresAtMs === "number" && parsed.expiresAtMs > nowMs) {
          setRedirectCache(ck, parsed.url, parsed.expiresAtMs, nowMs);
          return parsed.url;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("updates.resolveGithubAssetRedirect.redisGet", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }

  const existing = inFlightRedirectFetch.get(ck);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    try {
      const resp = await fetch(assetUrl, {
        redirect: "manual",
        headers: buildGithubRequestHeaders(assetUrl, settings.githubToken, "application/octet-stream"),
        signal: AbortSignal.timeout(8000),
      });
      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get("location");
        if (loc) {
          const fetchedNow = Date.now();
          const ttlSec = computeRedirectCacheTtlSec(loc, fetchedNow);
          if (ttlSec > 0) {
            const expiresAtMs = fetchedNow + ttlSec * 1000;
            setRedirectCache(ck, loc, expiresAtMs, fetchedNow);
            if (redis) {
              await redis.set(redisKey, JSON.stringify({ url: loc, expiresAtMs }), "EX", ttlSec).catch((diagErr) => {
                logServerDiagIfUnexpected("updates.resolveGithubAssetRedirect.redisSet", diagErr);
              });
            }
          }
          return loc;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("updates.handleDownload.L573", diagErr);
    }
    return null;
  })().finally(() => {
    inFlightRedirectFetch.delete(ck);
  });

  inFlightRedirectFetch.set(ck, task);
  return task;
}

export function sanitizeVersionTag(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s || s.length > 48 || !SAFE_VERSION_RE.test(s)) return "";
  return s;
}

/** For unit tests */
export function resetReleaseCache(): void {
  releaseCache.repo = "";
  releaseCache.time = 0;
  releaseCache.data = null;
  inFlightReleaseFetch.clear();
  yamlCache.clear();
  inFlightYamlFetch.clear();
  redirectCache.clear();
  inFlightRedirectFetch.clear();
}

export function _yamlCacheSizeForTests(): number {
  return yamlCache.size;
}

export function _redirectCacheSizeForTests(): number {
  return redirectCache.size;
}

function updatesDirOf(settings: Settings): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    settings.updatesDir || "",
    "/app/data/updates",
    resolve(process.cwd(), "data/updates"),
    resolve(here, "../../../../data/updates"),
    resolve(here, "../../../data/updates"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? candidates[candidates.length - 1]!;
}

export function compareSemver(target: string, current: string): boolean {
  if (!target || !current) return false;
  const tNums = (target.match(/\d+/g) ?? ["0"]).map(Number);
  const cNums = (current.match(/\d+/g) ?? ["0"]).map(Number);
  const len = Math.max(tNums.length, cNums.length);
  for (let i = 0; i < len; i++) {
    const a = tNums[i] ?? 0;
    const b = cNums[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

function isWindows(plat: string): boolean {
  return /^win(?:dows|32|64)?\b/.test(plat.trim().toLowerCase());
}

function platformKey(platform: string): string {
  const key = platform.toLowerCase();
  if (isWindows(key)) return "windows";
  if (key.includes("mac") || key.includes("darwin")) return "macos";
  if (key.includes("linux")) return "linux";
  return key;
}

// Both local and GitHub downloads must pick a desktop update, never a standalone server archive.
function* candidates<T extends ReleaseAsset>(assets: T[], platform: string): Generator<T> {
  const key = platformKey(platform);
  const patterns = key === "windows" ? [/win.*\.zip$/, /win.*\.exe$/, /\.msi$/, /\.exe$/]
    : key === "macos" ? [/(?:mac|darwin).*\.zip$/, /\.dmg$/, /\.pkg$/]
    : key === "linux" ? [/linux.*\.tar\.gz$/, /\.deb$/, /\.appimage$/]
    : null;
  const groups: T[][] = [];
  for (const asset of assets) {
    const name = asset.name?.toLowerCase();
    if (!name || name.includes("standalone-") || (key === "windows" && name.includes("darwin"))) continue;
    if (/\.(?:txt|sha256|json|part|blockmap)$/.test(name)) continue;
    const index = patterns ? patterns.findIndex((pattern) => pattern.test(name)) : (key && name.includes(key) ? 0 : -1);
    if (index >= 0) (groups[index] ??= []).push(asset);
  }
  for (const group of groups) if (group) yield* group;
}

async function findPlatformAsset(dir: string, platform: string, version: string, expected: string | null): Promise<{ name: string; path: string; size: number } | null> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const files = names.filter((name) => expected ? name === expected : !version || assetIsForVersion(name, version));
  for (const { name } of candidates(files.map((name) => ({ name })), platform)) {
    const full = resolve(dir, name);
    const st = await stat(full).catch(() => null);
    if (st?.isFile()) return { name, path: full, size: st.size };
  }
  return null;
}

export function notesForVersion(meta: Record<string, unknown>, version: string): string {
  const target = String(meta.release_notes_version ?? meta.version ?? "").trim().replace(/^v/i, "");
  return target && target === version && typeof meta.release_notes === "string" ? meta.release_notes.trim() : "";
}

function assetIsForVersion(name: string | null, version: string): boolean {
  if (!name) return false;
  const m = /(\d+\.\d+\.\d+)/.exec(name);
  return m === null || m[1] === version;
}

export function matchGithubAsset(assets: ReleaseAsset[], platform: string): ReleaseAsset | null {
  return candidates(assets, platform).next().value ?? null;
}

async function refreshGithubRelease(settings: Settings, redis?: Redis | null): Promise<ReleaseData | null> {
  const repo = settings.githubRepo;
  const existing = inFlightReleaseFetch.get(repo);
  if (existing) return existing;

  const task = (async (): Promise<ReleaseData | null> => {
    const urls = [
      `https://api.github.com/repos/${repo}/releases/latest`,
      `https://mirror.ghproxy.com/https://api.github.com/repos/${repo}/releases/latest`,
    ];

    for (const url of urls) {
      try {
        const headers = buildGithubRequestHeaders(url, settings.githubToken, "application/vnd.github.v3+json");
        const resp = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
        if (resp.ok) {
          const data = (await resp.json()) as ReleaseData;
          if (data && typeof data === "object" && "tag_name" in data) {
            const fetchedAt = Date.now() / 1000;
            releaseCache.repo = repo;
            releaseCache.time = fetchedAt;
            releaseCache.data = data;
            if (redis) {
              const staleTtl = Math.max(settings.updateCacheTtl * 6, 3600);
              await redis.set(`${REDIS_RELEASE_PREFIX}${repo}`, JSON.stringify({ time: fetchedAt, data }), "EX", staleTtl).catch((diagErr) => { logServerDiagIfUnexpected("updates.task.L202", diagErr); });
            }
            return data;
          }
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("updates.task.L207", diagErr);
      }
    }
    return releaseCache.repo === repo ? releaseCache.data : null;
  })().finally(() => {
    inFlightReleaseFetch.delete(repo);
  });

  inFlightReleaseFetch.set(repo, task);
  return task;
}

export async function fetchLatestGithubRelease(settings: Settings, forceRefresh = false, redis?: Redis | null): Promise<ReleaseData | null> {
  const repo = settings.githubRepo;
  const now = Date.now() / 1000;

  // 1) Local in-process cache (fresh or SWR stale)
  if (!forceRefresh && releaseCache.repo === repo && releaseCache.data) {
    if (now - releaseCache.time >= settings.updateCacheTtl) {
      void refreshGithubRelease(settings, redis);
    }
    return releaseCache.data;
  }

  // 2) Cross-replica Redis shared cache (fresh or SWR stale) — eliminates 800ms cold-start GitHub calls after deploys
  if (!forceRefresh && redis) {
    try {
      const raw = await redis.get(`${REDIS_RELEASE_PREFIX}${repo}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { time?: number; data?: ReleaseData };
        if (parsed && parsed.data && typeof parsed.data === "object" && "tag_name" in parsed.data) {
          const cachedTime = typeof parsed.time === "number" ? parsed.time : 0;
          releaseCache.repo = repo;
          releaseCache.time = cachedTime;
          releaseCache.data = parsed.data;
          if (now - cachedTime >= settings.updateCacheTtl) {
            void refreshGithubRelease(settings, redis);
          }
          return parsed.data;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("updates.fetchLatestGithubRelease.L249", diagErr, undefined, { ignoreSyntaxError: true });
    }
  }

  // 3) Cold miss or explicit forceRefresh
  return refreshGithubRelease(settings, redis);
}

async function readJsonFile(path: string): Promise<Record<string, unknown>> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function localYamlIsCurrent(settings: Settings, path: string, redis?: Redis | null): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return false;
  }
  const m = /^version:\s*['"]?[vV]?([0-9][^\s'"]*)/m.exec(text);
  if (!m) return false;
  const gh = await fetchLatestGithubRelease(settings, false, redis);
  const ghVer = String(gh?.tag_name ?? "").trim().replace(/^[vV]+/, "");
  return !compareSemver(ghVer, m[1]!);
}

async function synthesizeFallbackYaml(dir: string, safeName: string): Promise<Uint8Array | null> {
  const meta = await readJsonFile(resolve(dir, "version.json"));
  const ver = String(meta.version ?? "").trim().replace(/^[vV]+/, "");
  if (!ver) return null;
  const low = safeName.toLowerCase();
  const platKey = low.includes("mac") ? "macos" : low.includes("linux") ? "linux" : "windows";
  const platforms = (meta.platforms as Record<string, Record<string, unknown>> | undefined) ?? {};
  const pm = platforms[platKey] ?? {};
  const assetName = String(pm.asset_name || `Memento-${ver}-win-x64.exe`);
  const size = Number(pm.size || 0);
  const sha256Val = String(pm.sha256 || "");
  const sha512Val = String(pm.sha512 || "");

  const fileLines = [`  - url: ${assetName}`];
  if (sha512Val) fileLines.push(`    sha512: ${sha512Val}`);
  if (sha256Val) fileLines.push(`    sha2: ${sha256Val}`);
  fileLines.push(`    size: ${size}`);

  const topShaLines: string[] = [];
  if (sha512Val) topShaLines.push(`sha512: ${sha512Val}`);
  if (sha256Val) topShaLines.push(`sha2: ${sha256Val}`);
  const topShaStr = topShaLines.length ? `${topShaLines.join("\n")}\n` : "";

  const yaml =
    `version: ${ver}\n` +
    `files:\n` +
    `${fileLines.join("\n")}\n` +
    `path: ${assetName}\n` +
    `${topShaStr}` +
    `releaseDate: '${String(meta.published_at || "2026-10-09T00:00:00.000Z")}'\n`;
  return new TextEncoder().encode(yaml);
}

updateRoutes.get("/check", async (c) => {
  const { settings } = c.var.deps;
  const platform = c.req.query("platform") ?? "windows";
  const version = c.req.query("version") ?? c.req.query("current_version") ?? "1.0.0";
  const platLower = platform.toLowerCase();

  if (["ios", "iphone", "ipad", "android", "mobile"].some((m) => platLower.includes(m))) {
    return c.json({
      has_update: false,
      latest_version: version,
      current_version: version,
      title: "Memento",
      release_notes: "移动端请在 GitHub Release 发布页查看安装说明。",
      published_at: null,
      download_url: null,
      upstream_url: null,
      asset_name: null,
      asset_size: null,
      sha256: null,
    });
  }

  const dir = updatesDirOf(settings);
  const localMeta = await readJsonFile(resolve(dir, "version.json"));
  const localVer = String(localMeta.version ?? "").trim().replace(/^[vV]+/, "");
  const platforms = (localMeta.platforms as Record<string, Record<string, unknown>> | undefined) ?? {};
  const platMeta = platforms[platLower] ?? platforms[platformKey(platform)];
  const declared = typeof platMeta?.asset_name === "string" ? platMeta.asset_name : null;
  const localPlatformAsset = await findPlatformAsset(dir, platform, localVer, declared);
  const ghRelease = await fetchLatestGithubRelease(settings, false, c.var.deps.redis());

  let ghVer = "";
  let ghAsset: ReleaseAsset | null = null;
  if (ghRelease) {
    ghVer = String(ghRelease.tag_name ?? "").trim().replace(/^[vV]+/, "");
    if (Array.isArray(ghRelease.assets)) ghAsset = matchGithubAsset(ghRelease.assets, platform);
  }

  let useGithub = false;
  let latestVer = "";
  if (ghVer && localVer) {
    if (
      compareSemver(ghVer, localVer) ||
      (ghVer === localVer && Boolean(ghAsset)) ||
      (compareSemver(localVer, ghVer) && !assetIsForVersion(localPlatformAsset?.name ?? declared, localVer))
    ) {
      latestVer = ghVer;
      useGithub = true;
    } else {
      latestVer = localVer;
      useGithub = false;
    }
  } else if (ghVer) {
    latestVer = ghVer;
    useGithub = true;
  } else if (localVer) {
    latestVer = localVer;
    useGithub = false;
  } else if (localPlatformAsset) {
    const m = /(\d+\.\d+\.\d+)/.exec(localPlatformAsset.name);
    if (m) latestVer = m[1]!;
  }

  if (!latestVer && !localPlatformAsset) {
    return c.json({
      has_update: false,
      latest_version: "",
      current_version: version,
      title: "",
      release_notes: "服务端暂未托管更新包",
      published_at: null,
      download_url: null,
      upstream_url: null,
      asset_name: null,
      asset_size: null,
      sha256: null,
    });
  }

  const cleanCurrent = version.trim().replace(/^[vV]+/, "");
  const hasUpdate = latestVer ? compareSemver(latestVer, cleanCurrent) : localPlatformAsset !== null;

  let title = `Memento v${latestVer}`;
  const localNotes = notesForVersion(localMeta, latestVer);
  let releaseNotes = "修复已知问题并提升稳定性。";
  let publishedAt: string | null = null;
  let assetName: string | null = null;
  let assetSize: number | null = null;
  let sha256Val: string | null = null;

  if (useGithub && ghRelease) {
    title = String(ghRelease.name || title);
    const ghBody = String(ghRelease.body || "").trim();
    if (ghBody && !ghBody.startsWith("**Full Changelog**")) releaseNotes = ghBody;
    else if (localNotes) releaseNotes = localNotes;
    else releaseNotes = ghBody || releaseNotes;
    publishedAt = ghRelease.published_at ?? null;
    if (ghAsset) {
      assetName = ghAsset.name ?? null;
      assetSize = ghAsset.size ?? null;
      const rawDigest = String(ghAsset.digest ?? "");
      if (rawDigest.startsWith("sha256:")) sha256Val = rawDigest.slice("sha256:".length).trim();
    }
    if (!sha256Val && localVer === latestVer && platMeta && platMeta.asset_name === assetName) {
      sha256Val = (platMeta.sha256 as string | undefined) ?? null;
    }
  } else {
    title = (localMeta.title as string | undefined) ?? title;
    releaseNotes = localNotes || releaseNotes;
    publishedAt = (localMeta.published_at as string | undefined) ?? null;
    if (platMeta && typeof platMeta === "object") {
      assetName = (platMeta.asset_name as string | undefined) ?? null;
      assetSize = (platMeta.size as number | undefined) ?? null;
      sha256Val = (platMeta.sha256 as string | undefined) ?? null;
    }
    if (localPlatformAsset) {
      assetName = localPlatformAsset.name;
      assetSize = localPlatformAsset.size;
    } else if (ghRelease && ghVer === latestVer && Array.isArray(ghRelease.assets)) {
      const exact = assetName ? ghRelease.assets.find((a) => a.name === assetName) ?? null : null;
      const matched = exact ?? ghAsset;
      if (matched && matched.size) {
        assetSize = matched.size;
        if (!assetName) assetName = matched.name ?? null;
        ghAsset = matched;
      }
    }
  }

  let downloadUrl: string | null = null;
  if (assetName) {
    const vParam = latestVer ? `&version=${latestVer}` : "";
    downloadUrl = `/api/system/update/download?file=${assetName}${vParam}`;
  }

  let upstreamUrl: string | null = null;
  if (settings.githubToken && downloadUrl) {
    upstreamUrl = downloadUrl;
  } else if (ghAsset && ghVer === latestVer) {
    upstreamUrl = ghAsset.browser_download_url ?? null;
  } else if (latestVer && assetName) {
    const tagPrefix = latestVer.startsWith("v") ? latestVer : `v${latestVer}`;
    upstreamUrl = `https://github.com/${settings.githubRepo}/releases/download/${tagPrefix}/${assetName}`;
  }

  return c.json({
    has_update: hasUpdate,
    latest_version: latestVer || version,
    current_version: version,
    title,
    release_notes: releaseNotes,
    published_at: publishedAt,
    download_url: downloadUrl,
    upstream_url: upstreamUrl,
    asset_name: assetName,
    asset_size: assetSize,
    sha256: sha256Val,
  });
});

async function handleDownload(c: Context<AppEnv>, file: string, version: string | null) {
  const { settings } = c.var.deps;
  const safeName = basename(file);
  if (!/^[\w.-]+$/.test(safeName)) throw new HttpError(400, "Invalid filename");

  const dir = updatesDirOf(settings);
  const filePath = resolve(dir, safeName);
  const isYaml = safeName.endsWith(".yml");
  const isHead = c.req.method === "HEAD";

  if (existsSync(filePath)) {
    try {
      const st = await stat(filePath);
      if (st.isFile() && (!isYaml || (await localYamlIsCurrent(settings, filePath, c.var.deps.redis())))) {
        const headers: Record<string, string> = {
          "content-type": isYaml ? "text/yaml; charset=utf-8" : "application/octet-stream",
          "cache-control": isYaml ? "no-cache, no-store, must-revalidate" : "public, max-age=600",
          "content-disposition": `attachment; filename="${safeName}"`,
          "content-length": String(st.size),
        };
        if (isYaml) {
          headers.pragma = "no-cache";
          headers.expires = "0";
          return new Response(isHead ? null : await readFile(filePath), { status: 200, headers });
        }
        const etag = `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`;
        headers.etag = etag;
        if (matchesEtag(c.req.header("if-none-match"), etag)) {
          return new Response(null, {
            status: 304,
            headers: {
              etag,
              "cache-control": headers["cache-control"]!,
            },
          });
        }
        if (isHead) return new Response(null, { status: 200, headers });
        const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
        return new Response(stream, { status: 200, headers });
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("updates.handleDownload.L504", diagErr);
    }
  }

  let tag = sanitizeVersionTag(version);
  if (!tag) {
    const m = /[vV]?(\d+\.\d+\.\d+)/.exec(safeName);
    if (m) tag = m[1]!;
  }
  const ghRelease = await fetchLatestGithubRelease(settings, false, c.var.deps.redis());
  if (!tag) {
    const meta = await readJsonFile(resolve(dir, "version.json"));
    const localVer = sanitizeVersionTag(String(meta.version ?? "").trim().replace(/^[vV]+/, ""));
    const ghVer = sanitizeVersionTag(String(ghRelease?.tag_name ?? "").trim().replace(/^[vV]+/, ""));
    if (ghVer && localVer) tag = compareSemver(ghVer, localVer) ? ghVer : localVer;
    else tag = ghVer || localVer;
  }
  const tagName = tag.startsWith("v") || tag.startsWith("V") ? `v${tag.slice(1)}` : tag ? `v${tag}` : "v1.0.66";
  const matchedAsset = Array.isArray(ghRelease?.assets) ? ghRelease!.assets!.find((a) => a.name === safeName) ?? null : null;

  const redis = c.var.deps.redis();

  if (isYaml) {
    const yamlHeaders: Record<string, string> = {
      "content-type": "text/yaml; charset=utf-8",
      "cache-control": "no-cache, no-store, must-revalidate",
      pragma: "no-cache",
      expires: "0",
    };
    const ck = `${tagName}:${safeName}`;
    if (matchedAsset?.url) {
      const yamlBytes = await fetchYamlAsset(ck, matchedAsset.url, settings, redis);
      if (yamlBytes && yamlBytes.length) {
        return new Response(isHead ? null : yamlBytes, { status: 200, headers: yamlHeaders });
      }
    } else {
      // Even without matchedAsset.url (e.g. direct YAML cache warm hit), check L1/Redis first
      const cached = yamlCache.get(ck);
      if (cached && Date.now() / 1000 - cached.time < settings.updateCacheTtl) {
        yamlCache.delete(ck);
        yamlCache.set(ck, cached);
        return new Response(isHead ? null : new Uint8Array(cached.bytes), { status: 200, headers: yamlHeaders });
      }
    }
    const fallbackYaml = await synthesizeFallbackYaml(dir, safeName);
    if (fallbackYaml) {
      return new Response(isHead ? null : new Uint8Array(fallbackYaml), { status: 200, headers: yamlHeaders });
    }
  }

  if (matchedAsset?.url && settings.githubToken && isOfficialGithubUrl(matchedAsset.url)) {
    const loc = await resolveGithubAssetRedirect(matchedAsset.url, settings, redis);
    if (loc) return c.redirect(loc, 302);
  }

  return c.redirect(`https://github.com/${settings.githubRepo}/releases/download/${tagName}/${safeName}`, 302);
}

updateRoutes.on(["GET", "HEAD"], "/download", async (c) => {
  const file = queryRequiredString(c, "file");
  const version = c.req.query("version") ?? null;
  return handleDownload(c, file, version);
});

updateRoutes.on(["GET", "HEAD"], "/:filename", async (c) => {
  const filename = c.req.param("filename");
  const version = c.req.query("version") ?? null;
  return handleDownload(c, filename, version);
});
