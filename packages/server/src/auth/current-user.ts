// Auth dependencies matching server/server/middleware/auth.py.
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";

import type { AppEnv } from "../context";
import { users } from "../db/pulled/schema";
import { HttpError, normalizeUuid, requiredHeader } from "../http";
import { safeEqual } from "../utils/common";
import { decodeToken } from "./jwt";

export type UserRow = typeof users.$inferSelect;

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
  createdAt: string;
  updatedAt: string;
};

export function hydrateAuthUser(row: AuthUserRow): UserRow {
  return {
    ...row,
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
  const { settings, db } = c.var.deps;
  const payload = await decodeToken(token, settings.secretKey, settings.algorithm);
  const userId = normalizeUuid(payload.sub);
  if (!userId) throw new HttpError(401, "Invalid token payload");
  const [user] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, userId)).limit(1);
  if (!user || user.status !== "active") throw new HttpError(401, "User not found or inactive");
  return hydrateAuthUser(user);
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
