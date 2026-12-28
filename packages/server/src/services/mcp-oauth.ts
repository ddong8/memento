// OAuth 2.1 (PKCE S256) + RFC 7591 stateless Dynamic Client Registration + domain-separated
// revocable MCP access/refresh tokens for Remote Streamable HTTP MCP (/mcp).
import { createHash, createHmac, randomBytes } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Redis } from "ioredis";
import { jwtVerify, SignJWT } from "jose";

import {
  AUTH_USER_COLUMNS,
  hydrateAuthUser,
  invalidateUserCache,
  isTokenVersionValid,
  type UserRow,
} from "../auth/current-user";
import type { Settings } from "../config";
import type { AppEnv, Deps } from "../context";
import { users } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, normalizeUuid } from "../http";
import { safeEqual } from "../utils/common";

export type McpScope = "mcp:memory" | "mcp:full";
export const MCP_SCOPES = ["mcp:memory", "mcp:full"] as const;

export const OAUTH_CODE_TTL_SECONDS = 300;
export const CONSENT_CSRF_TTL_SECONDS = 600;
export const OAUTH_SESSION_COOKIE = "memento_oauth_session";
export const OAUTH_SESSION_TTL_SECONDS = 8 * 3600;
export const DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS = 3600;
export const DEFAULT_MCP_REFRESH_TTL_SECONDS = 30 * 86400;

const MAX_LOCAL_OAUTH_CODES = 2000;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_CLIENT_NAME_LENGTH = 100;
const MAX_REDIRECT_URIS_PER_CLIENT = 10;

const SAFE_HOST_RE = /^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?$/;
const NATIVE_REDIRECT_SCHEMES = new Set(["claude:", "chatgpt:", "cursor:", "vscode:", "gemini:"]);
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export class McpTokenRevokedError extends HttpError {
  constructor(message = "Token has been revoked") {
    super(401, message);
    this.name = "McpTokenRevokedError";
  }
}

// ---- Domain-separated key derivation ----------------------------------------

function sha256Key(domain: string, secret: string): Buffer {
  return createHash("sha256").update(`${domain}:${secret}`, "utf8").digest();
}

function clientRegistrationKey(secret: string): Buffer {
  return sha256Key("memento:mcp-oauth-client:v1", secret);
}

function mcpAccessJwtKey(secret: string): Uint8Array {
  return new Uint8Array(sha256Key("memento:mcp-oauth-access:v1", secret));
}

function mcpRefreshJwtKey(secret: string): Uint8Array {
  return new Uint8Array(sha256Key("memento:mcp-oauth-refresh:v1", secret));
}

function consentCsrfKey(secret: string): Buffer {
  return sha256Key("memento:mcp-oauth-csrf:v1", secret);
}

function oauthSessionJwtKey(secret: string): Uint8Array {
  return new Uint8Array(sha256Key("memento:mcp-oauth-session:v1", secret));
}

// ---- Public origin resolution -----------------------------------------------

function isSafeHost(host: string): boolean {
  if (!host || host.length > 255) return false;
  const match = SAFE_HOST_RE.exec(host);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

/**
 * Resolves the canonical public origin (`scheme://host[:port]`) for OAuth discovery and tokens.
 * Prefers configured `settings.publicUrl`, otherwise strictly validates `x-forwarded-proto`
 * (`http`|`https`) + `x-forwarded-host` (safe hostname:port, no path/CRLF), else falls back to
 * `new URL(c.req.url).origin`.
 */
export function derivePublicOrigin(c: Context<AppEnv>): string {
  const configured = (c.var.deps.settings.publicUrl || "").trim().replace(/\/+$/, "");
  if (configured) return configured;

  const url = new URL(c.req.url);
  const rawProto = c.req.header("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
  const rawHost = c.req.header("x-forwarded-host")?.split(",", 1)[0]?.trim();

  if (rawProto !== undefined || rawHost !== undefined) {
    const protoValid = rawProto === "http" || rawProto === "https";
    const hostValid = rawHost !== undefined && isSafeHost(rawHost);
    if (rawProto !== undefined && !protoValid) return url.origin;
    if (rawHost !== undefined && !hostValid) return url.origin;
    const proto = protoValid ? rawProto : url.protocol.replace(/:$/, "");
    const host = hostValid ? rawHost : url.host;
    if ((proto === "http" || proto === "https") && isSafeHost(host)) {
      return `${proto}://${host}`;
    }
  }
  return url.origin;
}

// ---- Stateless Dynamic Client Registration (RFC 7591) -----------------------

/**
 * Validates an OAuth 2.1 redirect URI:
 * - `https://` URLs (no hash fragment, no credentials, no wildcards, length <= 512)
 * - Loopback `http://localhost`, `http://127.0.0.1`, `http://[::1]` (any port)
 * - Native desktop AI client schemes (`claude:`, `chatgpt:`, `cursor:`, `vscode:`, `gemini:`)
 */
export function validateRedirectUri(uri: string): boolean {
  if (typeof uri !== "string") return false;
  if (uri.length === 0 || uri.length > MAX_REDIRECT_URI_LENGTH) return false;
  if (/[\x00-\x1f\x7f\s]/.test(uri)) return false;
  if (uri.includes("#") || uri.includes("*")) return false;

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;

  const proto = parsed.protocol.toLowerCase();
  if (proto === "https:") {
    return parsed.hostname.length > 0;
  }
  if (proto === "http:") {
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  }
  if (NATIVE_REDIRECT_SCHEMES.has(proto)) {
    return parsed.host.length > 0 || (parsed.pathname.length > 0 && parsed.pathname !== "/");
  }
  return false;
}

export interface RegisteredClientInfo {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_id_issued_at: number;
}

interface RegisteredClientPayload {
  n: string;
  r: string[];
  iat: number;
}

export function issueRegisteredClient(
  secret: string,
  input: { client_name?: string; redirect_uris: string[] },
): RegisteredClientInfo {
  if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
    throw new HttpError(400, "redirect_uris must be a non-empty array");
  }
  if (input.redirect_uris.length > MAX_REDIRECT_URIS_PER_CLIENT) {
    throw new HttpError(400, `redirect_uris must not exceed ${MAX_REDIRECT_URIS_PER_CLIENT} entries`);
  }
  const uniqueUris: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.redirect_uris) {
    if (typeof raw !== "string" || !validateRedirectUri(raw)) {
      throw new HttpError(400, "Invalid redirect_uri");
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      uniqueUris.push(raw);
    }
  }

  const rawName = typeof input.client_name === "string" ? input.client_name.replace(/[\x00-\x1f\x7f]/g, "").trim() : "";
  const clientName = rawName ? [...rawName].slice(0, MAX_CLIENT_NAME_LENGTH).join("") : "MCP Client";
  const iat = Math.floor(Date.now() / 1000);
  const payload: RegisteredClientPayload = { n: clientName, r: uniqueUris, iat };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", clientRegistrationKey(secret)).update(payloadB64, "utf8").digest("base64url");

  return {
    client_id: `mcpc_${payloadB64}.${sig}`,
    client_name: clientName,
    redirect_uris: uniqueUris,
    client_id_issued_at: iat,
  };
}

export interface VerifiedClientInfo {
  clientId: string;
  clientName: string;
  mode: "dcr" | "client_id_metadata";
}

/**
 * Verifies a client_id + redirect_uri pair:
 * 1) Stateless HMAC-signed `mcpc_` Dynamic Client Registration token with exact redirect_uri match
 * 2) MCP Client ID Metadata Document URL (`https://...`) matching an `https://` redirect_uri on
 *    the exact same origin (zero open redirect).
 */
export function verifyRegisteredClient(
  secret: string,
  clientId: string,
  redirectUri: string,
): VerifiedClientInfo | null {
  if (!clientId || !redirectUri || !validateRedirectUri(redirectUri)) return null;

  if (clientId.startsWith("mcpc_")) {
    const body = clientId.slice(5);
    const dot = body.indexOf(".");
    if (dot <= 0 || dot >= body.length - 1) return null;
    const payloadB64 = body.slice(0, dot);
    const sig = body.slice(dot + 1);
    const expectedSig = createHmac("sha256", clientRegistrationKey(secret))
      .update(payloadB64, "utf8")
      .digest("base64url");
    if (!safeEqual(sig, expectedSig)) return null;

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Partial<RegisteredClientPayload>;
      if (!parsed || !Array.isArray(parsed.r) || typeof parsed.n !== "string") return null;
      if (!parsed.r.includes(redirectUri)) return null;
      return {
        clientId,
        clientName: parsed.n.trim() || "MCP Client",
        mode: "dcr",
      };
    } catch {
      return null;
    }
  }

  // MCP Client ID Metadata Document (https:// URL matching exact https:// redirect_uri origin)
  if (
    clientId.startsWith("https://") &&
    clientId.length <= MAX_REDIRECT_URI_LENGTH &&
    !/[\x00-\x1f\x7f\s#*]/.test(clientId)
  ) {
    try {
      const clientUrl = new URL(clientId);
      const redirUrl = new URL(redirectUri);
      if (
        clientUrl.protocol === "https:" &&
        !clientUrl.username &&
        !clientUrl.password &&
        clientUrl.hostname.length > 0 &&
        redirUrl.protocol === "https:" &&
        clientUrl.origin === redirUrl.origin
      ) {
        return {
          clientId,
          clientName: clientUrl.hostname,
          mode: "client_id_metadata",
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function resolveRegisteredClientName(secret: string, clientId?: string | null): string | null {
  if (!clientId || typeof clientId !== "string") return null;
  if (clientId.startsWith("mcpc_")) {
    const body = clientId.slice(5);
    const dot = body.indexOf(".");
    if (dot <= 0 || dot >= body.length - 1) return null;
    const payloadB64 = body.slice(0, dot);
    const sig = body.slice(dot + 1);
    const expectedSig = createHmac("sha256", clientRegistrationKey(secret))
      .update(payloadB64, "utf8")
      .digest("base64url");
    if (!safeEqual(sig, expectedSig)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Partial<RegisteredClientPayload>;
      if (!parsed || typeof parsed.n !== "string") return null;
      return parsed.n.trim() || "MCP Client";
    } catch {
      return null;
    }
  }
  if (clientId.startsWith("https://") && clientId.length <= MAX_REDIRECT_URI_LENGTH) {
    try {
      const url = new URL(clientId);
      if (url.protocol === "https:" && url.hostname) return url.hostname;
    } catch {
      return null;
    }
  }
  return null;
}

// ---- Single-use OAuth Authorization Codes (300s TTL) ------------------------

export interface OAuthCodeRecord {
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  scope: McpScope;
  resource?: string;
  expiresAt: number;
}

const localAuthCodes = new Map<string, OAuthCodeRecord>();

function hashAuthCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

function authCodeRedisKey(codeHash: string): string {
  return `memento:mcp_oauth:code:${codeHash}`;
}

function pruneLocalAuthCodes(now: number): void {
  for (const [k, rec] of localAuthCodes) {
    if (rec.expiresAt <= now) localAuthCodes.delete(k);
  }
  while (localAuthCodes.size >= MAX_LOCAL_OAUTH_CODES) {
    const oldest = localAuthCodes.keys().next().value;
    if (oldest === undefined) break;
    localAuthCodes.delete(oldest);
  }
}

export async function storeAuthCode(
  redis: Redis | null,
  record: Omit<OAuthCodeRecord, "expiresAt">,
): Promise<string> {
  const code = randomBytes(32).toString("base64url");
  const codeHash = hashAuthCode(code);
  const fullRecord: OAuthCodeRecord = {
    ...record,
    expiresAt: Date.now() + OAUTH_CODE_TTL_SECONDS * 1000,
  };

  if (redis) {
    try {
      await redis.set(authCodeRedisKey(codeHash), JSON.stringify(fullRecord), "EX", OAUTH_CODE_TTL_SECONDS);
      return code;
    } catch (err) {
      logServerDiagIfUnexpected("mcp-oauth.storeAuthCode.redis", err);
    }
  }

  pruneLocalAuthCodes(Date.now());
  localAuthCodes.set(codeHash, fullRecord);
  return code;
}

export async function consumeAuthCode(redis: Redis | null, code: string): Promise<OAuthCodeRecord | null> {
  if (!code || code.length < 16 || code.length > 256) return null;
  const codeHash = hashAuthCode(code);

  if (redis) {
    try {
      const key = authCodeRedisKey(codeHash);
      let raw: string | null = null;
      const withGetDel = redis as unknown as { getdel?: (k: string) => Promise<string | null> };
      if (typeof withGetDel.getdel === "function") {
        raw = await withGetDel.getdel(key);
      } else {
        const res = await redis.multi().get(key).del(key).exec();
        raw = (res?.[0]?.[1] as string | null) ?? null;
      }
      localAuthCodes.delete(codeHash);
      if (raw) {
        const parsed = JSON.parse(raw) as OAuthCodeRecord;
        return parsed.expiresAt > Date.now() ? parsed : null;
      }
      return null;
    } catch (err) {
      logServerDiagIfUnexpected("mcp-oauth.consumeAuthCode.redis", err);
    }
  }

  const local = localAuthCodes.get(codeHash) ?? null;
  localAuthCodes.delete(codeHash);
  if (!local || local.expiresAt <= Date.now()) return null;
  return local;
}

export function clearOAuthCodesForTests(): void {
  localAuthCodes.clear();
}

// ---- PKCE S256 --------------------------------------------------------------

export function isValidPkceChallenge(challenge: string): boolean {
  return typeof challenge === "string" && PKCE_CHALLENGE_RE.test(challenge);
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (typeof codeVerifier !== "string" || typeof codeChallenge !== "string") return false;
  if (!PKCE_VERIFIER_RE.test(codeVerifier) || !PKCE_CHALLENGE_RE.test(codeChallenge)) return false;
  const computed = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return safeEqual(computed, codeChallenge);
}

// ---- Scopes & MCP Access / Refresh JWTs -------------------------------------

export function normalizeMcpScope(raw?: string | null): McpScope {
  if (!raw || typeof raw !== "string") return "mcp:full";
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.includes("mcp:memory") && !tokens.includes("mcp:full")) {
    return "mcp:memory";
  }
  return "mcp:full";
}

function normalizeTokenVersion(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : 1;
}

function readProactiveSettingsObj(
  user: Partial<Pick<UserRow, "proactiveSettings">> | null | undefined,
): Record<string, unknown> | null {
  const raw = user?.proactiveSettings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

export function readUserMcpTokenVersion(user: Partial<Pick<UserRow, "proactiveSettings">>): number {
  const settingsObj = readProactiveSettingsObj(user);
  const raw = settingsObj?.mcp_token_version;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
  if (typeof raw === "string" && /^[1-9]\d{0,8}$/.test(raw)) return Number(raw);
  return 1;
}

export function readUserMcpRevokedAt(user: Partial<Pick<UserRow, "proactiveSettings">>): string | null {
  const settingsObj = readProactiveSettingsObj(user);
  const raw = settingsObj?.mcp_revoked_at;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface RevokeUserMcpTokensResult {
  mcp_token_version: number;
  revoked_at: string;
}

export async function revokeUserMcpTokens(
  db: Deps["db"],
  user: Pick<UserRow, "id"> & Partial<Pick<UserRow, "proactiveSettings">>,
): Promise<RevokeUserMcpTokensResult> {
  const revokedAt = new Date().toISOString();
  const fallbackVersion = readUserMcpTokenVersion(user) + 1;
  const baseSettings = sql`CASE WHEN jsonb_typeof(${users.proactiveSettings}) = 'object' THEN ${users.proactiveSettings} ELSE '{}'::jsonb END`;
  const nextVersionSql = sql`CASE WHEN ((${baseSettings}) ->> 'mcp_token_version') ~ '^[1-9][0-9]{0,8}$' THEN (((${baseSettings}) ->> 'mcp_token_version')::int + 1) ELSE 2 END`;

  const [updated] = await db
    .update(users)
    .set({
      proactiveSettings: sql`(${baseSettings}) || jsonb_build_object('mcp_token_version', ${nextVersionSql}, 'mcp_revoked_at', ${revokedAt}::text)`,
      updatedAt: revokedAt,
    })
    .where(eq(users.id, user.id))
    .returning({ proactiveSettings: users.proactiveSettings });

  invalidateUserCache(user.id);

  const nextVersion = updated
    ? readUserMcpTokenVersion({ proactiveSettings: updated.proactiveSettings })
    : fallbackVersion;
  const effectiveRevokedAt = updated
    ? (readUserMcpRevokedAt({ proactiveSettings: updated.proactiveSettings }) ?? revokedAt)
    : revokedAt;

  return {
    mcp_token_version: nextVersion,
    revoked_at: effectiveRevokedAt,
  };
}

function isMcpTokenVersionValid(claimMtv: unknown, currentMtv: number): boolean {
  if (currentMtv > 1) {
    return typeof claimMtv === "number" && claimMtv === currentMtv;
  }
  return claimMtv === undefined || claimMtv === currentMtv;
}

export interface CreateMcpAccessTokenOptions {
  scope: McpScope;
  clientId?: string;
  resource?: string;
  expiresInSeconds?: number;
}

export interface IssuedMcpAccessToken {
  token: string;
  expiresIn: number;
  expiresAt: number;
}

export async function createMcpAccessToken(
  user: Pick<UserRow, "id" | "role" | "tokenVersion"> & Partial<Pick<UserRow, "proactiveSettings">>,
  settings: Settings,
  opts: CreateMcpAccessTokenOptions,
): Promise<IssuedMcpAccessToken> {
  const rawTtl = opts.expiresInSeconds ?? DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS;
  const expiresIn = Math.max(60, Math.min(365 * 86400, Math.floor(rawTtl)));
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + expiresIn;
  const tv = normalizeTokenVersion(user.tokenVersion);
  const mtv = readUserMcpTokenVersion(user);

  const claims: Record<string, unknown> = {
    sub: user.id,
    role: user.role,
    tv,
    mtv,
    mcp_scope: opts.scope,
    typ: "mcp_access",
    iat: nowSec,
    exp: expiresAt,
  };
  if (opts.clientId) claims.cid = opts.clientId;
  if (opts.resource) claims.aud = opts.resource;

  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: settings.algorithm || "HS256", typ: "at+jwt" })
    .sign(mcpAccessJwtKey(settings.secretKey));

  return { token, expiresIn, expiresAt };
}

export interface CreateMcpRefreshTokenOptions {
  scope: McpScope;
  clientId: string;
  resource?: string;
  expiresInSeconds?: number;
}

export async function createMcpRefreshToken(
  user: Pick<UserRow, "id" | "role" | "tokenVersion"> & Partial<Pick<UserRow, "proactiveSettings">>,
  settings: Settings,
  opts: CreateMcpRefreshTokenOptions,
): Promise<string> {
  const rawTtl = opts.expiresInSeconds ?? DEFAULT_MCP_REFRESH_TTL_SECONDS;
  const expiresIn = Math.max(300, Math.min(365 * 86400, Math.floor(rawTtl)));
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + expiresIn;
  const tv = normalizeTokenVersion(user.tokenVersion);
  const mtv = readUserMcpTokenVersion(user);

  const claims: Record<string, unknown> = {
    sub: user.id,
    role: user.role,
    tv,
    mtv,
    mcp_scope: opts.scope,
    cid: opts.clientId,
    typ: "mcp_refresh",
    iat: nowSec,
    exp: expiresAt,
  };
  if (opts.resource) claims.aud = opts.resource;

  return new SignJWT(claims)
    .setProtectedHeader({ alg: settings.algorithm || "HS256", typ: "rt+jwt" })
    .sign(mcpRefreshJwtKey(settings.secretKey));
}

export interface VerifiedMcpAccessToken {
  user: UserRow;
  mcpScope: McpScope;
  clientId?: string;
  resource?: string;
}

export async function verifyMcpAccessToken(token: string, deps: Deps): Promise<VerifiedMcpAccessToken> {
  let payload: Record<string, unknown>;
  try {
    const res = await jwtVerify(token, mcpAccessJwtKey(deps.settings.secretKey), {
      algorithms: [deps.settings.algorithm || "HS256"],
    });
    payload = res.payload as Record<string, unknown>;
  } catch {
    throw new HttpError(401, "Invalid MCP access token");
  }

  if (payload.typ !== "mcp_access") {
    throw new HttpError(401, "Invalid MCP access token type");
  }
  const userId = normalizeUuid(typeof payload.sub === "string" ? payload.sub : "");
  if (!userId || typeof payload.tv !== "number") {
    throw new McpTokenRevokedError("Invalid MCP access token claims");
  }

  const [row] = await deps.db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
  if (!row || row.status !== "active") {
    throw new McpTokenRevokedError("User not found or inactive");
  }
  const user = hydrateAuthUser(row);
  if (!isTokenVersionValid(payload.tv, user.tokenVersion)) {
    throw new McpTokenRevokedError("Token has been revoked");
  }
  if (!isMcpTokenVersionValid(payload.mtv, readUserMcpTokenVersion(user))) {
    throw new McpTokenRevokedError("MCP token has been revoked");
  }

  return {
    user,
    mcpScope: normalizeMcpScope(typeof payload.mcp_scope === "string" ? payload.mcp_scope : undefined),
    clientId: typeof payload.cid === "string" ? payload.cid : undefined,
    resource: typeof payload.aud === "string" ? payload.aud : undefined,
  };
}

export interface VerifiedMcpRefreshToken {
  user: UserRow;
  mcpScope: McpScope;
  clientId: string;
  resource?: string;
}

export async function verifyMcpRefreshToken(token: string, deps: Deps): Promise<VerifiedMcpRefreshToken> {
  let payload: Record<string, unknown>;
  try {
    const res = await jwtVerify(token, mcpRefreshJwtKey(deps.settings.secretKey), {
      algorithms: [deps.settings.algorithm || "HS256"],
    });
    payload = res.payload as Record<string, unknown>;
  } catch {
    throw new HttpError(401, "Invalid MCP refresh token");
  }

  if (payload.typ !== "mcp_refresh") {
    throw new HttpError(401, "Invalid MCP refresh token type");
  }
  const userId = normalizeUuid(typeof payload.sub === "string" ? payload.sub : "");
  const clientId = typeof payload.cid === "string" ? payload.cid : "";
  if (!userId || !clientId || typeof payload.tv !== "number") {
    throw new McpTokenRevokedError("Invalid MCP refresh token claims");
  }

  const [row] = await deps.db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
  if (!row || row.status !== "active") {
    throw new McpTokenRevokedError("User not found or inactive");
  }
  const user = hydrateAuthUser(row);
  if (!isTokenVersionValid(payload.tv, user.tokenVersion)) {
    throw new McpTokenRevokedError("Refresh token has been revoked");
  }
  if (!isMcpTokenVersionValid(payload.mtv, readUserMcpTokenVersion(user))) {
    throw new McpTokenRevokedError("MCP refresh token has been revoked");
  }

  return {
    user,
    mcpScope: normalizeMcpScope(typeof payload.mcp_scope === "string" ? payload.mcp_scope : undefined),
    clientId,
    resource: typeof payload.aud === "string" ? payload.aud : undefined,
  };
}

// ---- OAuth Consent Page Session Cookie Token --------------------------------

export async function createOAuthSessionToken(
  user: Pick<UserRow, "id" | "role" | "tokenVersion">,
  settings: Settings,
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    sub: user.id,
    role: user.role,
    tv: normalizeTokenVersion(user.tokenVersion),
    typ: "mcp_oauth_session",
    iat: nowSec,
    exp: nowSec + OAUTH_SESSION_TTL_SECONDS,
  };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: settings.algorithm || "HS256", typ: "JWT" })
    .sign(oauthSessionJwtKey(settings.secretKey));
}

export async function verifyOAuthSessionToken(token: string, deps: Deps): Promise<UserRow | null> {
  try {
    const { payload } = await jwtVerify(token, oauthSessionJwtKey(deps.settings.secretKey), {
      algorithms: [deps.settings.algorithm || "HS256"],
    });
    if (payload.typ !== "mcp_oauth_session") return null;
    const userId = normalizeUuid(typeof payload.sub === "string" ? payload.sub : "");
    if (!userId || typeof payload.tv !== "number") return null;
    const [row] = await deps.db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
    if (!row || row.status !== "active") return null;
    const user = hydrateAuthUser(row);
    if (!isTokenVersionValid(payload.tv, user.tokenVersion)) return null;
    return user;
  } catch {
    return null;
  }
}

// ---- Consent CSRF Token (10 min TTL, bound to request parameters) -----------

export interface ConsentCsrfBinding {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  /** Bound to authenticated user ID on one-click session consent, or "" for password login form. */
  userId?: string;
}

function csrfMessage(ts: number, nonce: string, binding: ConsentCsrfBinding): string {
  return JSON.stringify([
    ts,
    nonce,
    binding.clientId,
    binding.redirectUri,
    binding.codeChallenge,
    binding.state,
    binding.userId ?? "",
  ]);
}

export function createConsentCsrfToken(secret: string, binding: ConsentCsrfBinding): string {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(16).toString("base64url");
  const mac = createHmac("sha256", consentCsrfKey(secret))
    .update(csrfMessage(ts, nonce, binding), "utf8")
    .digest("base64url");
  return `${ts}.${nonce}.${mac}`;
}

export function verifyConsentCsrfToken(secret: string, token: string, binding: ConsentCsrfBinding): boolean {
  if (typeof token !== "string" || !token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [tsStr, nonce, mac] = parts;
  if (!tsStr || !nonce || !mac || !/^\d+$/.test(tsStr)) return false;
  const ts = Number(tsStr);
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - ts < -30 || nowSec - ts > CONSENT_CSRF_TTL_SECONDS) return false;

  const expectedMac = createHmac("sha256", consentCsrfKey(secret))
    .update(csrfMessage(ts, nonce, binding), "utf8")
    .digest("base64url");
  return safeEqual(mac, expectedMac);
}

// ---- Lightweight Recent Remote MCP Activity Tracker (Redis + bounded memory) -

export type McpAuthMethod = "oauth" | "personal_token" | "session_jwt" | "collector_token";

export interface McpClientActivity {
  client_name: string;
  scope: McpScope;
  auth_method: McpAuthMethod;
  last_used_at: string;
  ip_hint?: string;
}

const MCP_ACTIVITY_TTL_SECONDS = 30 * 86400;
const MCP_ACTIVITY_MAX_ENTRIES = 10;
const MCP_ACTIVITY_THROTTLE_MS = 60_000;
const MAX_LOCAL_MCP_ACTIVITY_USERS = 1000;
const MAX_MCP_ACTIVITY_THROTTLE_KEYS = 5000;

const localMcpActivity = new Map<string, { entries: McpClientActivity[]; expiresAt: number }>();
const mcpActivityThrottle = new Map<string, number>();

function mcpActivityRedisKey(userId: string): string {
  return `memento:mcp_activity:${userId}`;
}

function isValidMcpAuthMethod(raw: unknown): raw is McpAuthMethod {
  return raw === "oauth" || raw === "personal_token" || raw === "session_jwt" || raw === "collector_token";
}

export function formatIpHint(rawIp: string | null | undefined): string | undefined {
  if (!rawIp) return undefined;
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed === "unknown") return undefined;
  const ipv4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(trimmed);
  if (ipv4) return `${ipv4[1]}.*`;
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    if (parts.length > 3) return `${parts.slice(0, 3).join(":")}::*`;
    return trimmed.slice(0, 64);
  }
  return trimmed.slice(0, 64);
}

function sanitizeMcpActivityEntry(entry: McpClientActivity): McpClientActivity {
  const rawName =
    typeof entry.client_name === "string"
      ? entry.client_name.replace(/[\x00-\x1f\x7f]/g, "").trim()
      : "";
  const clientName = rawName ? [...rawName].slice(0, MAX_CLIENT_NAME_LENGTH).join("") : "MCP Client";
  const scope = normalizeMcpScope(entry.scope);
  const authMethod: McpAuthMethod = isValidMcpAuthMethod(entry.auth_method) ? entry.auth_method : "personal_token";
  const lastUsedAt =
    typeof entry.last_used_at === "string" && entry.last_used_at.trim()
      ? entry.last_used_at.trim().slice(0, 64)
      : new Date().toISOString();
  const rawIpHint =
    typeof entry.ip_hint === "string" ? entry.ip_hint.replace(/[\x00-\x1f\x7f]/g, "").trim() : "";
  const out: McpClientActivity = {
    client_name: clientName,
    scope,
    auth_method: authMethod,
    last_used_at: lastUsedAt,
  };
  if (rawIpHint) out.ip_hint = rawIpHint.slice(0, 64);
  return out;
}

function activityDedupKey(entry: Pick<McpClientActivity, "client_name" | "auth_method" | "scope">): string {
  return `${entry.client_name}\0${entry.auth_method}\0${entry.scope}`;
}

function parseStoredActivityList(raw: string | null): McpClientActivity[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: McpClientActivity[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<McpClientActivity>;
      if (typeof rec.client_name !== "string" || typeof rec.last_used_at !== "string") continue;
      if (!isValidMcpAuthMethod(rec.auth_method)) continue;
      out.push(sanitizeMcpActivityEntry(rec as McpClientActivity));
      if (out.length >= MCP_ACTIVITY_MAX_ENTRIES) break;
    }
    return out;
  } catch {
    return [];
  }
}

function mergeActivityEntries(existing: McpClientActivity[], incoming: McpClientActivity): McpClientActivity[] {
  const key = activityDedupKey(incoming);
  const filtered = existing.filter((item) => activityDedupKey(item) !== key);
  return [incoming, ...filtered].slice(0, MCP_ACTIVITY_MAX_ENTRIES);
}

function pruneLocalMcpActivity(now: number): void {
  for (const [k, rec] of localMcpActivity) {
    if (rec.expiresAt <= now) localMcpActivity.delete(k);
  }
  while (localMcpActivity.size >= MAX_LOCAL_MCP_ACTIVITY_USERS) {
    const oldest = localMcpActivity.keys().next().value;
    if (oldest === undefined) break;
    localMcpActivity.delete(oldest);
  }
}

function pruneMcpActivityThrottle(now: number): void {
  for (const [k, ts] of mcpActivityThrottle) {
    if (now - ts >= MCP_ACTIVITY_THROTTLE_MS) mcpActivityThrottle.delete(k);
  }
  while (mcpActivityThrottle.size >= MAX_MCP_ACTIVITY_THROTTLE_KEYS) {
    const oldest = mcpActivityThrottle.keys().next().value;
    if (oldest === undefined) break;
    mcpActivityThrottle.delete(oldest);
  }
}

export async function recordMcpClientActivity(
  redis: Redis | null,
  userId: string,
  entry: McpClientActivity,
): Promise<void> {
  const uid = normalizeUuid(userId);
  if (!uid) return;
  const sanitized = sanitizeMcpActivityEntry(entry);
  const now = Date.now();
  const throttleKey = `${uid}\0${activityDedupKey(sanitized)}`;
  const prevTs = mcpActivityThrottle.get(throttleKey);
  if (prevTs !== undefined && now - prevTs < MCP_ACTIVITY_THROTTLE_MS) {
    return;
  }
  if (mcpActivityThrottle.size >= MAX_MCP_ACTIVITY_THROTTLE_KEYS) {
    pruneMcpActivityThrottle(now);
  }
  mcpActivityThrottle.set(throttleKey, now);

  if (redis) {
    try {
      const key = mcpActivityRedisKey(uid);
      const existing = parseStoredActivityList(await redis.get(key));
      const merged = mergeActivityEntries(existing, sanitized);
      await redis.set(key, JSON.stringify(merged), "EX", MCP_ACTIVITY_TTL_SECONDS);
      return;
    } catch (err) {
      logServerDiagIfUnexpected("mcp-oauth.recordMcpClientActivity.redis", err);
    }
  }

  pruneLocalMcpActivity(now);
  const existingRec = localMcpActivity.get(uid);
  const existing = existingRec && existingRec.expiresAt > now ? existingRec.entries : [];
  localMcpActivity.set(uid, {
    entries: mergeActivityEntries(existing, sanitized),
    expiresAt: now + MCP_ACTIVITY_TTL_SECONDS * 1000,
  });
}

export async function listMcpClientActivity(
  redis: Redis | null,
  userId: string,
): Promise<McpClientActivity[]> {
  const uid = normalizeUuid(userId);
  if (!uid) return [];

  if (redis) {
    try {
      const raw = await redis.get(mcpActivityRedisKey(uid));
      return parseStoredActivityList(raw);
    } catch (err) {
      logServerDiagIfUnexpected("mcp-oauth.listMcpClientActivity.redis", err);
    }
  }

  const rec = localMcpActivity.get(uid);
  if (!rec || rec.expiresAt <= Date.now()) {
    localMcpActivity.delete(uid);
    return [];
  }
  return rec.entries.map((item) => ({ ...item }));
}

export function clearMcpActivityForTests(): void {
  localMcpActivity.clear();
  mcpActivityThrottle.clear();
}
