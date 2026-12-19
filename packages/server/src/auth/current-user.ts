// Auth dependencies matching server/server/middleware/auth.py.
import { and, eq, sql } from "drizzle-orm";
import type { Context } from "hono";

import type { AppEnv } from "../context";
import type { Db } from "../db/client";
import { users } from "../db/pulled/schema";
import { HttpError, normalizeUuid, requiredHeader } from "../http";
import { cluster, PREFIX } from "../services/cluster";
import { safeEqual } from "../utils/common";
import { decodeToken, type TokenScope } from "./jwt";

export type UserRow = typeof users.$inferSelect;

const TOKEN_VERSION_CHANNEL = `${PREFIX}auth-token-version`;
const TOKEN_VERSION_CACHE_TTL_MS = 30_000;
const TOKEN_VERSION_CACHE_MAX = 5000;

interface TokenVersionEntry {
  minVersion: number;
  expiresAt: number;
}

// Short-TTL local cache of revoked/bumped minimum token_version per user, synchronized across replicas via Redis pub/sub.
const tokenVersionFloorCache = new Map<string, TokenVersionEntry>();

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
  }
});

export function clearTokenVersionCacheForTests(): void {
  tokenVersionFloorCache.clear();
}

export function noteTokenVersionBump(userId: string, tokenVersion: number): void {
  recordTokenVersionFloor(userId, tokenVersion);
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

export async function userFromToken(c: Context<AppEnv>, token: string): Promise<UserRow> {
  const cachedAuth = c.get("authCache");
  if (cachedAuth && cachedAuth.token === token) {
    c.set("tokenScope", cachedAuth.scope);
    return cachedAuth.user;
  }
  const { settings, db } = c.var.deps;
  const payload = await decodeToken(token, settings.secretKey, settings.algorithm);
  const userId = normalizeUuid(payload.sub);
  if (!userId) throw new HttpError(401, "Invalid token payload");

  const cachedFloor = getCachedTokenVersionFloor(userId);
  if (cachedFloor !== null && !isTokenVersionValid(payload.tv, cachedFloor)) {
    throw new HttpError(401, "Token has been revoked");
  }

  const [user] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
  if (!user || user.status !== "active") throw new HttpError(401, "User not found or inactive");
  const hydrated = hydrateAuthUser(user);
  const effectiveVersion = cachedFloor !== null ? Math.max(hydrated.tokenVersion, cachedFloor) : hydrated.tokenVersion;
  if (!isTokenVersionValid(payload.tv, effectiveVersion)) {
    throw new HttpError(401, "Token has been revoked");
  }

  const scope: TokenScope = payload.scope === "collector_exchange" ? "collector_exchange" : "full";
  c.set("tokenScope", scope);
  c.set("authCache", { token, user: hydrated, scope });
  return hydrated;
}

export function requireFullAuth(c: Context<AppEnv>): void {
  if (c.get("tokenScope") === "collector_exchange") {
    throw new HttpError(403, "Collector-exchanged tokens cannot access privileged endpoints");
  }
}

export async function currentUser(c: Context<AppEnv>): Promise<UserRow> {
  const auth = c.req.header("authorization");
  if (!auth || !auth.startsWith("Bearer ")) throw new HttpError(401, "Missing authorization");
  return userFromToken(c, auth.slice(7));
}

export async function currentUserFlexible(c: Context<AppEnv>): Promise<UserRow> {
  const auth = c.req.header("authorization");
  const queryToken = c.req.query("token") || c.req.query("access_token") || null;
  if (auth && auth.startsWith("Bearer ")) {
    try {
      return await userFromToken(c, auth.slice(7));
    } catch (err) {
      // Backwards-compat: older desktop shells (v1.0.206-v1.0.209) sent the collector token
      // in Authorization: Bearer alongside a valid JWT in `?token=`; fall back cleanly to query JWT.
      if (queryToken && err instanceof HttpError && err.status === 401) {
        return userFromToken(c, queryToken);
      }
      throw err;
    }
  }
  if (!queryToken) throw new HttpError(401, "Missing authorization");
  return userFromToken(c, queryToken);
}

export async function optionalUser(c: Context<AppEnv>): Promise<UserRow | null> {
  const auth = c.req.header("authorization");
  if (!auth || !auth.startsWith("Bearer ")) return null;
  try {
    return await currentUser(c);
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

export async function verifyCollectorTokenValue(c: Context<AppEnv>, token: string): Promise<UserRow> {
  const { settings, db } = c.var.deps;
  const [user] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.collectorToken, token)).limit(1);
  if (user) {
    if (user.status !== "active") throw new HttpError(401, "Account is not active");
    return hydrateAuthUser(user);
  }
  if (safeEqual(token, settings.collectorToken)) {
    const [owner] = await db
      .select(AUTH_USER_COLUMNS)
      .from(users)
      .where(and(eq(users.role, "owner"), eq(users.status, "active")))
      .limit(1);
    if (owner) return hydrateAuthUser(owner);
  }
  throw new HttpError(401, "Invalid collector token");
}

export async function verifyCollectorToken(c: Context<AppEnv>): Promise<UserRow> {
  const token = requiredHeader(c, "x-collector-token");
  return verifyCollectorTokenValue(c, token);
}

export async function currentUserOrCollector(c: Context<AppEnv>): Promise<UserRow> {
  const auth = c.req.header("authorization");
  if (auth && auth.startsWith("Bearer ")) return currentUser(c);
  const collector = c.req.header("x-collector-token");
  if (collector) return verifyCollectorTokenValue(c, collector);
  throw new HttpError(401, "Missing authorization");
}

export function requireRole(user: UserRow, ...roles: string[]): void {
  if (!roles.includes(user.role)) throw new HttpError(403, "Insufficient permissions");
}
