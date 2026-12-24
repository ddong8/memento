// Auth dependencies matching server/server/middleware/auth.py, hardened with
// scoped short-lived media/SSE tickets, HttpOnly cookie auth, and sliding refresh tokens.
import { createHash } from "node:crypto";
import {
  isScopedMediaTokenScope,
  isTokenScope,
  SCOPED_MEDIA_TOKEN_SCOPES,
  type AccountRole,
  type ScopedMediaTokenScope,
  type TokenScope,
} from "@memento/core";
import { and, eq, sql } from "drizzle-orm";
import type { Context } from "hono";

import type { AppEnv } from "../context";
import type { Db } from "../db/client";
import { users } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, normalizeUuid, requiredHeader } from "../http";
import { cluster, PREFIX } from "../services/cluster";
import { safeEqual } from "../utils/common";
import { decodeRefreshToken, decodeToken } from "./jwt";

export type UserRow = typeof users.$inferSelect;

export const MEDIA_TICKET_COOKIE = "memento_media_ticket";
export const MAIN_JWT_QUERY_REJECTED_MSG =
  "Main JWT is not allowed in URL query; use Authorization header or short-lived media ticket";

const DEFAULT_API_TOKEN_SCOPES: readonly TokenScope[] = ["full", "collector_exchange"];

const TOKEN_VERSION_CHANNEL = `${PREFIX}auth-token-version`;
const USER_CACHE_BUST_CHANNEL = `${PREFIX}auth-user-bust`;
const TOKEN_VERSION_CACHE_TTL_MS = 30_000;
const TOKEN_VERSION_CACHE_MAX = 5000;
export const AUTH_USER_CACHE_TTL_MS = 10_000;
export const AUTH_USER_CACHE_MAX = 2000;
export const COLLECTOR_TOKEN_CACHE_TTL_MS = 20_000;
export const COLLECTOR_TOKEN_CACHE_MAX = 256;
const USER_INVALIDATION_EPOCH_MAX = 10_000;

interface TokenVersionEntry {
  minVersion: number;
  expiresAt: number;
}

interface AuthUserCacheEntry {
  user: UserRow;
  expiresAt: number;
  epoch: number;
  globalEpoch: number;
}

// Short-TTL local cache of revoked/bumped minimum token_version per user, synchronized across replicas via Redis pub/sub.
const tokenVersionFloorCache = new Map<string, TokenVersionEntry>();
// Per-Db bounded LRU cache for hot-path userFromToken() lookups; WeakMap isolates fresh mock Dbs in tests.
const authUserCachesByDb = new WeakMap<object, Map<string, AuthUserCacheEntry>>();
// Per-Db bounded L1 cache for verifyCollectorTokenValue() (keyed by SHA-256(token), positive active hits only).
const collectorTokenCachesByDb = new WeakMap<object, Map<string, AuthUserCacheEntry>>();
const collectorOwnerCacheByDb = new WeakMap<object, AuthUserCacheEntry>();
const userInvalidationEpoch = new Map<string, number>();
let globalUserCacheEpoch = 0;

function bumpLocalUserInvalidationEpoch(userId: string): void {
  if (!userId) return;
  const prev = userInvalidationEpoch.get(userId) ?? 0;
  userInvalidationEpoch.delete(userId);
  userInvalidationEpoch.set(userId, prev + 1);
  while (userInvalidationEpoch.size > USER_INVALIDATION_EPOCH_MAX) {
    const oldest = userInvalidationEpoch.keys().next().value;
    if (oldest === undefined) break;
    userInvalidationEpoch.delete(oldest);
  }
}

function getCachedAuthUser(db: Db, userId: string): UserRow | null {
  const map = authUserCachesByDb.get(db as unknown as object);
  if (!map) return null;
  const entry = map.get(userId);
  if (!entry) return null;
  const curEpoch = userInvalidationEpoch.get(userId) ?? 0;
  if (
    entry.globalEpoch !== globalUserCacheEpoch ||
    entry.epoch !== curEpoch ||
    entry.expiresAt <= Date.now()
  ) {
    map.delete(userId);
    return null;
  }
  map.delete(userId);
  map.set(userId, entry);
  return { ...entry.user };
}

function setCachedAuthUser(db: Db, user: UserRow, expectedEpoch: number, expectedGlobalEpoch: number): void {
  if (user.status !== "active") return;
  if (globalUserCacheEpoch !== expectedGlobalEpoch || (userInvalidationEpoch.get(user.id) ?? 0) !== expectedEpoch) {
    return;
  }
  const dbKey = db as unknown as object;
  let map = authUserCachesByDb.get(dbKey);
  if (!map) {
    map = new Map();
    authUserCachesByDb.set(dbKey, map);
  }
  const now = Date.now();
  map.delete(user.id);
  if (map.size >= AUTH_USER_CACHE_MAX) {
    for (const [k, e] of map) {
      if (
        e.expiresAt <= now ||
        e.globalEpoch !== globalUserCacheEpoch ||
        e.epoch !== (userInvalidationEpoch.get(k) ?? 0)
      ) {
        map.delete(k);
      }
    }
    while (map.size >= AUTH_USER_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(user.id, {
    user: { ...user },
    expiresAt: now + AUTH_USER_CACHE_TTL_MS,
    epoch: expectedEpoch,
    globalEpoch: expectedGlobalEpoch,
  });
}

function hashCollectorTokenKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function isCollectorEntryFresh(entry: AuthUserCacheEntry, now: number): boolean {
  const curEpoch = userInvalidationEpoch.get(entry.user.id) ?? 0;
  return entry.globalEpoch === globalUserCacheEpoch && entry.epoch === curEpoch && entry.expiresAt > now;
}

function getCachedCollectorUser(db: Db, tokenHash: string): UserRow | null {
  const map = collectorTokenCachesByDb.get(db as unknown as object);
  if (!map) return null;
  const entry = map.get(tokenHash);
  if (!entry) return null;
  if (!isCollectorEntryFresh(entry, Date.now())) {
    map.delete(tokenHash);
    return null;
  }
  map.delete(tokenHash);
  map.set(tokenHash, entry);
  return { ...entry.user };
}

function setCachedCollectorUser(db: Db, tokenHash: string, user: UserRow, expectedEpoch: number, expectedGlobalEpoch: number): void {
  if (user.status !== "active") return;
  if (globalUserCacheEpoch !== expectedGlobalEpoch || (userInvalidationEpoch.get(user.id) ?? 0) !== expectedEpoch) {
    return;
  }
  const dbKey = db as unknown as object;
  let map = collectorTokenCachesByDb.get(dbKey);
  if (!map) {
    map = new Map();
    collectorTokenCachesByDb.set(dbKey, map);
  }
  const now = Date.now();
  map.delete(tokenHash);
  if (map.size >= COLLECTOR_TOKEN_CACHE_MAX) {
    for (const [k, e] of map) {
      if (!isCollectorEntryFresh(e, now)) map.delete(k);
    }
    while (map.size >= COLLECTOR_TOKEN_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(tokenHash, {
    user: { ...user },
    expiresAt: now + COLLECTOR_TOKEN_CACHE_TTL_MS,
    epoch: expectedEpoch,
    globalEpoch: expectedGlobalEpoch,
  });
}

function getCachedCollectorOwner(db: Db): UserRow | null {
  const dbKey = db as unknown as object;
  const entry = collectorOwnerCacheByDb.get(dbKey);
  if (!entry) return null;
  if (!isCollectorEntryFresh(entry, Date.now())) {
    collectorOwnerCacheByDb.delete(dbKey);
    return null;
  }
  return { ...entry.user };
}

function setCachedCollectorOwner(db: Db, owner: UserRow, expectedEpoch: number, expectedGlobalEpoch: number): void {
  if (owner.status !== "active") return;
  if (globalUserCacheEpoch !== expectedGlobalEpoch || (userInvalidationEpoch.get(owner.id) ?? 0) !== expectedEpoch) {
    return;
  }
  collectorOwnerCacheByDb.set(db as unknown as object, {
    user: { ...owner },
    expiresAt: Date.now() + COLLECTOR_TOKEN_CACHE_TTL_MS,
    epoch: expectedEpoch,
    globalEpoch: expectedGlobalEpoch,
  });
}

/** Parses a named cookie from an HTTP `Cookie` header. */
export function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const raw = part.slice(idx + 1).trim();
      if (!raw) return null;
      try {
        return decodeURIComponent(raw);
      } catch (err) {
        logServerDiagIfUnexpected("auth.readCookieValue", err, { cookie: name });
        return raw;
      }
    }
  }
  return null;
}

function extractBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  if (header.length > 7 && header.slice(0, 7).toLowerCase() === "bearer ") {
    const tok = header.slice(7).trim();
    return tok || null;
  }
  return null;
}

function resolveTokenScope(rawScope: unknown): TokenScope {
  if (rawScope === undefined || rawScope === null || rawScope === "") {
    return "full";
  }
  if (isTokenScope(rawScope)) {
    return rawScope;
  }
  throw new HttpError(401, "Invalid token scope");
}

function recordTokenVersionFloor(userId: string, version: number): void {
  if (!userId || !Number.isInteger(version) || version < 1) return;
  const now = Date.now();
  const prev = tokenVersionFloorCache.get(userId);
  const nextMin = prev && prev.expiresAt > now ? Math.max(prev.minVersion, version) : version;
  tokenVersionFloorCache.delete(userId);
  tokenVersionFloorCache.set(userId, { minVersion: nextMin, expiresAt: now + TOKEN_VERSION_CACHE_TTL_MS });
  while (tokenVersionFloorCache.size > TOKEN_VERSION_CACHE_MAX) {
    const oldest = tokenVersionFloorCache.keys().next().value;
    if (oldest === undefined) break;
    tokenVersionFloorCache.delete(oldest);
  }
}

function getCachedTokenVersionFloor(userId: string): number | null {
  const entry = tokenVersionFloorCache.get(userId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    tokenVersionFloorCache.delete(userId);
    return null;
  }
  return entry.minVersion;
}

cluster.on(TOKEN_VERSION_CHANNEL, (_ch, msg) => {
  const uid = typeof msg.user_id === "string" ? msg.user_id : "";
  const tv = typeof msg.token_version === "number" ? msg.token_version : Number(msg.token_version);
  if (uid && Number.isInteger(tv) && tv >= 1) {
    recordTokenVersionFloor(uid, tv);
    bumpLocalUserInvalidationEpoch(uid);
  }
});

cluster.on(USER_CACHE_BUST_CHANNEL, (_ch, msg) => {
  const uid = typeof msg.user_id === "string" ? msg.user_id : "";
  if (uid) bumpLocalUserInvalidationEpoch(uid);
});

export function invalidateUserCache(userId: string, opts?: { broadcast?: boolean }): void {
  if (!userId) return;
  bumpLocalUserInvalidationEpoch(userId);
  if (opts?.broadcast !== false) {
    cluster.publish(USER_CACHE_BUST_CHANNEL, { user_id: userId });
  }
}

export function invalidateCollectorTokenCache(userId?: string | null, opts?: { broadcast?: boolean }): void {
  if (userId) {
    invalidateUserCache(userId, opts);
    return;
  }
  globalUserCacheEpoch += 1;
  userInvalidationEpoch.clear();
}

export function clearAuthUserCacheForTests(): void {
  globalUserCacheEpoch += 1;
  userInvalidationEpoch.clear();
}

export function clearTokenVersionCacheForTests(): void {
  tokenVersionFloorCache.clear();
  clearAuthUserCacheForTests();
}

export function noteTokenVersionBump(userId: string, tokenVersion: number): void {
  recordTokenVersionFloor(userId, tokenVersion);
  bumpLocalUserInvalidationEpoch(userId);
  cluster.publish(TOKEN_VERSION_CHANNEL, { user_id: userId, token_version: tokenVersion });
}

export async function bumpUserTokenVersion(db: Db, userId: string): Promise<number> {
  const [updated] = await db
    .update(users)
    .set({
      tokenVersion: sql`COALESCE(${users.tokenVersion}, 1) + 1`,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(users.id, userId))
    .returning({ tokenVersion: users.tokenVersion });
  const nextVersion =
    typeof updated?.tokenVersion === "number" && Number.isInteger(updated.tokenVersion) && updated.tokenVersion >= 2
      ? updated.tokenVersion
      : Math.max((getCachedTokenVersionFloor(userId) ?? 1) + 1, 2);
  noteTokenVersionBump(userId, nextVersion);
  return nextVersion;
}

/**
 * Validates JWT `tv` claim against the user's current `token_version`:
 * - Tokens minted before `token_version` existed (no `tv` claim) remain valid ONLY while `currentVersion === 1`,
 *   providing seamless rollout while guaranteeing logout / password change / forced revocation (version >= 2)
 *   immediately invalidates all legacy 10-year tokens.
 */
export function isTokenVersionValid(claimTv: unknown, currentVersion: number): boolean {
  const expected = Number.isInteger(currentVersion) && currentVersion >= 1 ? currentVersion : 1;
  if (claimTv === undefined || claimTv === null) {
    return expected === 1;
  }
  return typeof claimTv === "number" && Number.isInteger(claimTv) && claimTv === expected;
}

/**
 * Slim column projection for hot-path authentication lookups:
 * omits up-to-2MB base64 `avatar_url`, `hashed_password`, OAuth IDs, and heavy `notify_settings`/`avatar_settings`
 * JSONB columns; routes that specifically need those fields fetch them on demand.
 */
export const AUTH_USER_COLUMNS = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
  status: users.status,
  collectorToken: users.collectorToken,
  proactiveSettings: users.proactiveSettings,
  llmSettings: users.llmSettings,
  collectSettings: users.collectSettings,
  pluginSettings: users.pluginSettings,
  tokenVersion: users.tokenVersion,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
} as const;

type AuthUserRow = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  collectorToken: string | null;
  proactiveSettings: unknown;
  llmSettings: unknown;
  collectSettings: unknown;
  pluginSettings: unknown;
  tokenVersion?: number | null;
  createdAt: string;
  updatedAt: string;
};

export function hydrateAuthUser(row: AuthUserRow): UserRow {
  const tokenVersion =
    typeof row.tokenVersion === "number" && Number.isInteger(row.tokenVersion) && row.tokenVersion >= 1
      ? row.tokenVersion
      : 1;
  return {
    ...row,
    tokenVersion,
    avatarUrl: null,
    hashedPassword: null,
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    avatarSettings: {},
  };
}

export interface UserFromTokenOptions {
  /** Permitted JWT scopes; defaults to `["full", "collector_exchange"]` (refusing media/stream/refresh tokens). */
  allowedScopes?: readonly TokenScope[];
}

export async function userFromToken(
  c: Context<AppEnv>,
  token: string,
  opts?: UserFromTokenOptions,
): Promise<UserRow> {
  const allowedScopes = opts?.allowedScopes ?? DEFAULT_API_TOKEN_SCOPES;
  const cachedAuth = c.get("authCache");
  if (cachedAuth && cachedAuth.token === token) {
    if (!allowedScopes.includes(cachedAuth.scope)) {
      throw new HttpError(401, "Token scope is not permitted for this endpoint");
    }
    c.set("tokenScope", cachedAuth.scope);
    return cachedAuth.user;
  }
  const { settings, db } = c.var.deps;
  const useRefreshVerifier = allowedScopes.length === 1 && allowedScopes[0] === "refresh";
  const payload = useRefreshVerifier
    ? await decodeRefreshToken(token, settings.secretKey, settings.algorithm)
    : await decodeToken(token, settings.secretKey, settings.algorithm);
  const scope = resolveTokenScope(payload.scope);
  if (!allowedScopes.includes(scope)) {
    throw new HttpError(401, "Token scope is not permitted for this endpoint");
  }

  const userId = normalizeUuid(payload.sub);
  if (!userId) throw new HttpError(401, "Invalid token payload");

  const cachedFloor = getCachedTokenVersionFloor(userId);
  if (cachedFloor !== null && !isTokenVersionValid(payload.tv, cachedFloor)) {
    throw new HttpError(401, "Token has been revoked");
  }

  let hydrated = getCachedAuthUser(db, userId);
  if (!hydrated) {
    const epochBefore = userInvalidationEpoch.get(userId) ?? 0;
    const globalBefore = globalUserCacheEpoch;
    const [user] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
    if (!user || user.status !== "active") throw new HttpError(401, "User not found or inactive");
    hydrated = hydrateAuthUser(user);
    setCachedAuthUser(db, hydrated, epochBefore, globalBefore);
  }
  if (hydrated.status !== "active") throw new HttpError(401, "User not found or inactive");
  const effectiveVersion = cachedFloor !== null ? Math.max(hydrated.tokenVersion, cachedFloor) : hydrated.tokenVersion;
  if (!isTokenVersionValid(payload.tv, effectiveVersion)) {
    throw new HttpError(401, "Token has been revoked");
  }

  c.set("tokenScope", scope);
  c.set("authCache", { token, user: hydrated, scope });
  return hydrated;
}

export async function userFromRefreshToken(c: Context<AppEnv>, token: string): Promise<UserRow> {
  return userFromToken(c, token, { allowedScopes: ["refresh"] });
}

export function requireFullAuth(c: Context<AppEnv>): void {
  const scope = c.get("tokenScope");
  if (scope && scope !== "full") {
    throw new HttpError(403, "Collector-exchanged tokens cannot access privileged endpoints");
  }
}

export async function currentUser(c: Context<AppEnv>): Promise<UserRow> {
  const bearer = extractBearerToken(c.req.header("authorization"));
  if (!bearer) throw new HttpError(401, "Missing authorization");
  return userFromToken(c, bearer);
}

/**
 * Authenticates media, file-stream, and SSE requests:
 * 1) `Authorization: Bearer <token>` (full, collector_exchange, media_ticket, stream_ticket)
 * 2) `Cookie: memento_media_ticket=<ticket>` (scoped media/stream ticket only)
 * 3) URL query `?ticket=<ticket>` (scoped media/stream ticket only)
 * 4) Legacy URL query `?token=` / `?access_token=`: allowed if scoped ticket; main JWT rejected with 401
 *    unless `settings.allowLegacyQueryJwt === true`.
 */
export async function currentUserMedia(
  c: Context<AppEnv>,
  allowedTicketScopes: readonly ScopedMediaTokenScope[] = SCOPED_MEDIA_TOKEN_SCOPES,
): Promise<UserRow> {
  const bearer = extractBearerToken(c.req.header("authorization"));
  const cookieTicket = readCookieValue(c.req.header("cookie"), MEDIA_TICKET_COOKIE);
  const queryTicket = (c.req.query("ticket") ?? "").trim() || null;
  const legacyQueryToken = (c.req.query("token") || c.req.query("access_token") || "").trim() || null;
  const bearerAllowed: readonly TokenScope[] = ["full", "collector_exchange", ...allowedTicketScopes];

  // a) Prefer Authorization: Bearer <token>
  if (bearer) {
    try {
      return await userFromToken(c, bearer, { allowedScopes: bearerAllowed });
    } catch (err) {
      // Backwards-compat: older desktop shells sent a non-JWT collector token in Authorization: Bearer
      // alongside a valid ticket cookie / query credential; fall back cleanly when another credential exists.
      if (!(err instanceof HttpError && err.status === 401 && (cookieTicket || queryTicket || legacyQueryToken))) {
        throw err;
      }
    }
  }

  // b) HttpOnly media ticket cookie
  if (cookieTicket) {
    try {
      return await userFromToken(c, cookieTicket, { allowedScopes: allowedTicketScopes });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 401 && (queryTicket || legacyQueryToken))) {
        throw err;
      }
    }
  }

  // c) Short-lived scoped ticket in ?ticket=
  if (queryTicket) {
    return userFromToken(c, queryTicket, { allowedScopes: allowedTicketScopes });
  }

  // d) Legacy ?token= / ?access_token=
  if (legacyQueryToken) {
    const { settings } = c.var.deps;
    const payload = await decodeToken(legacyQueryToken, settings.secretKey, settings.algorithm);
    const scope = resolveTokenScope(payload.scope);
    if (isScopedMediaTokenScope(scope) && allowedTicketScopes.includes(scope)) {
      return userFromToken(c, legacyQueryToken, { allowedScopes: allowedTicketScopes });
    }
    if (scope === "full" || scope === "collector_exchange") {
      if (settings.allowLegacyQueryJwt) {
        return userFromToken(c, legacyQueryToken, { allowedScopes: bearerAllowed });
      }
      throw new HttpError(401, MAIN_JWT_QUERY_REJECTED_MSG);
    }
    throw new HttpError(401, "Token scope is not permitted for this endpoint");
  }

  throw new HttpError(401, "Missing authorization");
}

export async function currentUserFlexible(c: Context<AppEnv>): Promise<UserRow> {
  return currentUserMedia(c, SCOPED_MEDIA_TOKEN_SCOPES);
}

export async function optionalUser(c: Context<AppEnv>): Promise<UserRow | null> {
  const bearer = extractBearerToken(c.req.header("authorization"));
  if (!bearer) return null;
  try {
    return await userFromToken(c, bearer);
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

export async function verifyCollectorTokenValue(c: Context<AppEnv>, token: string): Promise<UserRow> {
  const { settings, db } = c.var.deps;

  // Short-circuit global collectorToken directly via per-Db cached active owner (avoids missed user-token lookup).
  if (settings.collectorToken && safeEqual(token, settings.collectorToken)) {
    const cachedOwner = getCachedCollectorOwner(db);
    if (cachedOwner) return cachedOwner;
    const globalBefore = globalUserCacheEpoch;
    const [owner] = await db
      .select(AUTH_USER_COLUMNS)
      .from(users)
      .where(and(eq(users.role, "owner"), eq(users.status, "active")))
      .limit(1);
    if (owner) {
      const hydratedOwner = hydrateAuthUser(owner);
      const ownerEpoch = userInvalidationEpoch.get(hydratedOwner.id) ?? 0;
      setCachedCollectorOwner(db, hydratedOwner, ownerEpoch, globalBefore);
      return hydratedOwner;
    }
  }

  const tokenHash = hashCollectorTokenKey(token);
  const cachedUser = getCachedCollectorUser(db, tokenHash);
  if (cachedUser) return cachedUser;

  const globalBefore = globalUserCacheEpoch;
  const [user] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.collectorToken, token)).limit(1);
  if (user) {
    if (user.status !== "active") throw new HttpError(401, "Account is not active");
    const hydrated = hydrateAuthUser(user);
    const userEpoch = userInvalidationEpoch.get(hydrated.id) ?? 0;
    setCachedCollectorUser(db, tokenHash, hydrated, userEpoch, globalBefore);
    return hydrated;
  }
  throw new HttpError(401, "Invalid collector token");
}

export async function verifyCollectorToken(c: Context<AppEnv>): Promise<UserRow> {
  const token = requiredHeader(c, "x-collector-token");
  return verifyCollectorTokenValue(c, token);
}

export async function currentUserOrCollector(c: Context<AppEnv>): Promise<UserRow> {
  const bearer = extractBearerToken(c.req.header("authorization"));
  if (bearer) return userFromToken(c, bearer);
  const collector = c.req.header("x-collector-token");
  if (collector) return verifyCollectorTokenValue(c, collector);
  throw new HttpError(401, "Missing authorization");
}

export function requireRole(user: UserRow, ...roles: (AccountRole | (string & {}))[]): void {
  if (!roles.includes(user.role)) throw new HttpError(403, "Insufficient permissions");
}
