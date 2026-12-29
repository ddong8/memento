// /api/auth: register, login, refresh, token-exchange, GitHub OAuth, WeChat login, profile & avatar
// (server/server/api/auth.py).
import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";

import {
  isScopedMediaTokenScope,
  type McpTokenResponse,
  type MediaTicketPayload,
  type RefreshTokenPayload,
  type ScopedMediaTokenScope,
} from "@memento/core";
import { and, eq, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { record } from "../audit";
import {
  bumpUserTokenVersion,
  currentUser,
  invalidateUserCache,
  MEDIA_TICKET_COOKIE,
  noteTokenVersionBump,
  readCookieValue,
  requireFullAuth,
  userFromRefreshToken,
  type UserRow,
} from "../auth/current-user";
import { createAccessToken, createRefreshToken, createScopedTicket, type TokenScope } from "../auth/jwt";
import { hashPassword, verifyPassword } from "../auth/password";
import { cacheGet, cacheSet } from "../cache";
import type { Settings } from "../config";
import { auditRequest, requestIp, type AppEnv } from "../context";
import { withoutNul } from "../db/client";
import { inviteCodes, users } from "../db/pulled/schema";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, jsonBody, parseOptionalJsonObject } from "../http";
import { pgToIso } from "../pytime";
import * as rateLimit from "../rate-limit";
import { resolveEffectiveRegistrationMode } from "../services/system-settings";
import {
  createMcpAccessToken,
  derivePublicOrigin,
  listMcpClientActivity,
  readUserMcpRevokedAt,
  readUserMcpTokenVersion,
  revokeUserMcpTokens,
  type McpScope,
} from "../services/mcp-oauth";
import { requestOrigin, safeEqual } from "../utils/common";
import { oidcEnabled, sanitizeNext } from "./sso";

export const LOGIN_WINDOW = 15 * 60;
export const LOGIN_MAX_PER_ACCOUNT = 10;
export const LOGIN_MAX_PER_IP = 30;
export const REGISTER_WINDOW = 60 * 60;
export const REGISTER_MAX_PER_IP = 10;
export const TOKEN_EXCHANGE_MAX_PER_IP = 30;
export const TOKEN_EXCHANGE_WINDOW = 600;
export const PAIR_CLAIM_MAX_PER_IP = 20;
export const PAIR_CLAIM_WINDOW = 600;
export const PAIR_CODE_TTL_SECONDS = 90;
export const WECHAT_TICKET_MAX_PER_IP = 30;
export const WECHAT_TICKET_WINDOW = 600;
export const WECHAT_POLL_MAX_PER_IP = 600;
export const WECHAT_POLL_WINDOW = 600;
export const WECHAT_CHALLENGE_FAIL_MAX_PER_IP = 20;
export const WECHAT_TICKETS_MAX = 2000;
const FIRST_USER_LOCK_KEY = 728391041;
const WECHAT_MAX_SKEW_SECONDS = 300;
const WECHAT_CHALLENGE_COOKIE = "memento_wx_challenge";

function isHttpsRequest(c: Context<AppEnv>): boolean {
  const proto = (c.req.header("x-forwarded-proto") ?? "").split(",", 1)[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  return c.req.url.startsWith("https://");
}

function setMediaTicketCookie(c: Context<AppEnv>, ticket: string, ttlSeconds: number): void {
  const secureFlag = isHttpsRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${MEDIA_TICKET_COOKIE}=${ticket}; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=${ttlSeconds}${secureFlag}`,
    { append: true },
  );
}

function clearMediaTicketCookie(c: Context<AppEnv>): void {
  const secureFlag = isHttpsRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${MEDIA_TICKET_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/; Max-Age=0${secureFlag}`,
    { append: true },
  );
}

function normalizeTokenVersion(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? raw : 1;
}

const AUTH_RESPONSE_USER_COLUMNS = {
  id: users.id,
  email: users.email,
  name: users.name,
  role: users.role,
  status: users.status,
  collectorToken: users.collectorToken,
  avatarUrl: users.avatarUrl,
} as const;

export function userResponse(u: Pick<UserRow, "id" | "email" | "name" | "role" | "status" | "collectorToken" | "avatarUrl">) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    status: u.status,
    collector_token: u.collectorToken,
    avatar_url: u.avatarUrl,
  };
}

function detectAvatarMime(data: Uint8Array): string | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return "image/png";
  }
  const head6 = Buffer.from(data.subarray(0, 6)).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  if (
    data.length >= 12 &&
    Buffer.from(data.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(data.subarray(8, 12)).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function cleanAvatar(raw: string): string | null {
  const avatar = raw.trim();
  if (!avatar) return null;
  if (avatar.startsWith("data:image/")) {
    if (avatar.length > 2 * 1024 * 1024) throw new HttpError(400, "Avatar image size exceeds 2MB limit");
    return avatar;
  }
  if (avatar.startsWith("http://") || avatar.startsWith("https://")) return avatar.slice(0, 2048);
  throw new HttpError(400, "Invalid avatar URL or data URI format");
}

function githubRedirectUri(c: Context<AppEnv>, settings: Settings): string {
  return `${requestOrigin(c, settings.publicUrl)}/api/auth/github/callback`;
}

function signState(secretKey: string, payloadB64: string): string {
  return createHmac("sha256", secretKey).update(payloadB64, "utf8").digest("hex");
}

function makeGhState(secretKey: string, nextPath: string): string {
  const payload = { n: randomBytes(16).toString("hex"), t: Math.floor(Date.now() / 1000), next: nextPath };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${payloadB64}.${signState(secretKey, payloadB64)}`;
}

function verifyGhState(secretKey: string, state: string): string | null {
  try {
    const dot = state.indexOf(".");
    if (dot < 0) return null;
    const b64 = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    if (!safeEqual(sig, signState(secretKey, b64))) return null;
    const payload = JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as { t: number; next?: string };
    if (Math.abs(Date.now() / 1000 - Number(payload.t)) > 600) return null;
    return sanitizeNext(payload.next);
  } catch {
    return null;
  }
}

// ---- One-Time Mobile Pairing Codes (standalone & cloud QR login) ----
interface PairCodeRecord {
  user_id: string;
  role: string;
  scope?: TokenScope;
  expires_at: number;
}
const pairCodes = new Map<string, PairCodeRecord>();

function cleanExpiredPairCodes(): void {
  const now = Date.now();
  for (const [k, v] of pairCodes) {
    if (v.expires_at <= now) pairCodes.delete(k);
  }
}

async function storePairCode(c: Context<AppEnv>, code: string, rec: PairCodeRecord): Promise<void> {
  cleanExpiredPairCodes();
  if (pairCodes.size > 1000) {
    const oldest = pairCodes.keys().next().value;
    if (oldest) pairCodes.delete(oldest);
  }
  pairCodes.set(code, rec);
  const redis = c.var.deps.redis();
  if (redis) {
    try {
      await redis.set(`memento:pair:${code}`, JSON.stringify(rec), "EX", PAIR_CODE_TTL_SECONDS);
    } catch (err) {
      logServerDiagIfUnexpected("auth.storePairCode.redis", err);
    }
  }
}

async function consumePairCode(c: Context<AppEnv>, code: string): Promise<PairCodeRecord | null> {
  const redis = c.var.deps.redis();
  if (redis) {
    try {
      const key = `memento:pair:${code}`;
      let raw: string | null = null;
      if (typeof (redis as unknown as { getdel?: (k: string) => Promise<string | null> }).getdel === "function") {
        raw = await (redis as unknown as { getdel: (k: string) => Promise<string | null> }).getdel(key);
      } else {
        const res = await redis.multi().get(key).del(key).exec();
        raw = (res?.[0]?.[1] as string | null) ?? null;
      }
      pairCodes.delete(code);
      if (raw) {
        const parsed = JSON.parse(raw) as PairCodeRecord;
        return parsed.expires_at > Date.now() ? parsed : null;
      }
      return null;
    } catch (err) {
      logServerDiagIfUnexpected("auth.consumePairCode.redis", err);
    }
  }
  const local = pairCodes.get(code) ?? null;
  pairCodes.delete(code);
  if (!local || local.expires_at <= Date.now()) return null;
  return local;
}

// ---- WeChat Ticket Store ----
interface WechatTicket {
  status: string;
  openid: string | null;
  created_at: number;
  completed_at?: number;
  challenge?: string;
}
const wechatTickets = new Map<string, WechatTicket>();

function cleanExpiredTickets(): void {
  const now = Date.now() / 1000;
  for (const [k, v] of wechatTickets) if (now - (v.created_at || 0) > 600) wechatTickets.delete(k);
}

export function _wechatTicketsSizeForTests(): number {
  return wechatTickets.size;
}

export function _clearWechatTicketsForTests(): void {
  wechatTickets.clear();
}

async function getTicketData(c: Context<AppEnv>, code: string): Promise<WechatTicket | null> {
  const redis = c.var.deps.redis();
  const cached = await cacheGet(redis, `wechat_ticket:${code}`, 0);
  if (cached && typeof cached === "object") return cached as WechatTicket;
  return wechatTickets.get(code) ?? null;
}

async function setTicketData(c: Context<AppEnv>, code: string, data: WechatTicket, ttlSec = 300): Promise<void> {
  cleanExpiredTickets();
  if (!wechatTickets.has(code)) {
    while (wechatTickets.size >= WECHAT_TICKETS_MAX) {
      const oldest = wechatTickets.keys().next().value;
      if (!oldest) break;
      wechatTickets.delete(oldest);
    }
  }
  wechatTickets.set(code, data);
  await cacheSet(c.var.deps.redis(), `wechat_ticket:${code}`, data, ttlSec, { l1: false });
}

async function consumeSuccessTicket(c: Context<AppEnv>, code: string): Promise<WechatTicket | null> {
  const redis = c.var.deps.redis();
  const key = `wechat_ticket:${code}`;
  if (redis) {
    try {
      let raw: string | null = null;
      if (typeof (redis as unknown as { getdel?: (k: string) => Promise<string | null> }).getdel === "function") {
        raw = await (redis as unknown as { getdel: (k: string) => Promise<string | null> }).getdel(key);
      } else {
        const res = await redis.multi().get(key).del(key).exec();
        raw = (res?.[0]?.[1] as string | null) ?? null;
      }
      wechatTickets.delete(code);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as WechatTicket;
      if (!parsed || parsed.status !== "success" || !parsed.openid) return null;
      if (Date.now() / 1000 - (parsed.created_at || 0) > 300) return null;
      return parsed;
    } catch (err) {
      logServerDiagIfUnexpected("auth.consumeSuccessTicket.redis", err);
    }
  }
  const local = wechatTickets.get(code) ?? null;
  if (!local || local.status !== "success" || !local.openid) return null;
  wechatTickets.delete(code);
  if (Date.now() / 1000 - (local.created_at || 0) > 300) return null;
  return local;
}

function wechatTokenUsed(settings: Settings, signature: string, timestamp: string, nonce: string): "current" | "previous" | null {
  for (const [label, tok] of [
    ["current", settings.wechatToken],
    ["previous", settings.wechatTokenPrevious],
  ] as const) {
    if (tok && signature) {
      const expected = createHash("sha1").update([tok, timestamp, nonce].sort().join(""), "utf8").digest("hex");
      if (safeEqual(expected, signature)) return label;
    }
  }
  return null;
}

function extractXmlTag(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`, "i").exec(xml);
  return (m?.[1] ?? m?.[2] ?? "").trim();
}

function xmlReply(toUser: string, fromUser: string, content: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `<xml>\n  <ToUserName><![CDATA[${toUser}]]></ToUserName>\n  <FromUserName><![CDATA[${fromUser}]]></FromUserName>\n  <CreateTime>${now}</CreateTime>\n  <MsgType><![CDATA[text]]></MsgType>\n  <Content><![CDATA[${content}]]></Content>\n</xml>`;
}

export const authRoutes = new Hono<AppEnv>();

authRoutes.get("/registration-mode", async (c) => {
  const { settings, db, redis } = c.var.deps;
  const [any] = await db.select({ id: users.id }).from(users).limit(1);
  const mode = await resolveEffectiveRegistrationMode(db, settings, redis());
  return c.json({
    mode,
    has_any_user: !!any,
    github_enabled: !!(settings.githubClientId && settings.githubClientSecret),
    wechat_enabled: !!settings.wechatToken,
    sso_enabled: oidcEnabled(settings),
    sso_name: settings.oidcDisplayName || "",
    password_login: settings.passwordLogin,
  });
});

authRoutes.post("/register", async (c) => {
  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();
  const req = await jsonBody(c, ["email", "password"] as const, ["name", "invite_code"] as const);
  const ipKey = `register:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, ipKey, REGISTER_MAX_PER_IP);
  await rateLimit.hit(redis, ipKey, REGISTER_WINDOW);

  const regMode = await resolveEffectiveRegistrationMode(db, settings, redis);
  const hashedPassword = await hashPassword(req.password);

  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${FIRST_USER_LOCK_KEY})`);

    const [dup] = await tx.select({ id: users.id }).from(users).where(eq(users.email, req.email)).limit(1);
    if (dup) throw new HttpError(400, "Email already registered");

    const [anyUser] = await tx.select({ id: users.id }).from(users).limit(1);
    const isFirst = !anyUser;

    let invite: typeof inviteCodes.$inferSelect | null = null;
    if (req.invite_code) {
      const [claimed] = await tx
        .update(inviteCodes)
        .set({ useCount: sql`${inviteCodes.useCount} + 1` })
        .where(
          and(
            eq(inviteCodes.code, req.invite_code),
            sql`(${inviteCodes.expiresAt} IS NULL OR ${inviteCodes.expiresAt} > now())`,
            sql`(${inviteCodes.maxUses} IS NULL OR ${inviteCodes.useCount} < ${inviteCodes.maxUses})`,
          ),
        )
        .returning();
      if (!claimed) {
        const [inv] = await tx.select().from(inviteCodes).where(eq(inviteCodes.code, req.invite_code)).limit(1);
        if (!inv) throw new HttpError(400, "Invalid invite code");
        if (inv.expiresAt && Date.parse(pgToIso(inv.expiresAt) ?? inv.expiresAt) < Date.now()) {
          throw new HttpError(400, "Invite code expired");
        }
        throw new HttpError(400, "Invite code already used up");
      }
      invite = claimed;
    }

    if (!isFirst && !settings.passwordLogin) throw new HttpError(403, "请使用企业账号登录");
    if (!isFirst && !invite) {
      if (regMode === "closed") throw new HttpError(403, "Registration is closed");
      if (regMode === "invite_only") throw new HttpError(403, "invite_code is required");
    }

    let role = "viewer";
    if (isFirst) role = "owner";
    else if (invite) role = invite.roleOnAccept === "admin" || invite.roleOnAccept === "viewer" ? invite.roleOnAccept : "viewer";

    const [row] = await tx
      .insert(users)
      .values(
        withoutNul({
          id: randomUUID(),
          email: req.email,
          name: req.name ?? null,
          hashedPassword,
          role,
          status: "active",
          collectorToken: randomBytes(32).toString("hex"),
        }),
      )
      .returning();
    return row!;
  });
  const tokenVersion = normalizeTokenVersion(created.tokenVersion);
  const [accessToken, refreshToken] = await Promise.all([
    createAccessToken(created.id, created.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
    createRefreshToken(created.id, created.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
  ]);
  return c.json({
    ...userResponse(created),
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: settings.accessTokenExpireMinutes * 60,
  });
});

authRoutes.post("/login", async (c) => {
  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();
  const req = await jsonBody(c, ["email", "password"] as const);
  const accountKey = `login:account:${req.email.trim().toLowerCase()}`;
  const ipKey = `login:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, accountKey, LOGIN_MAX_PER_ACCOUNT);
  await rateLimit.check(redis, ipKey, LOGIN_MAX_PER_IP);

  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      status: users.status,
      hashedPassword: users.hashedPassword,
      tokenVersion: users.tokenVersion,
    })
    .from(users)
    .where(eq(users.email, req.email))
    .limit(1);
  if (!user || !user.hashedPassword || !(await verifyPassword(req.password, user.hashedPassword))) {
    await rateLimit.hit(redis, accountKey, LOGIN_WINDOW);
    await rateLimit.hit(redis, ipKey, LOGIN_WINDOW);
    await record(db, user ?? null, "auth.login_failed", auditRequest(c), { detail: { email: req.email.trim().toLowerCase() } });
    throw new HttpError(401, "Invalid credentials");
  }
  if (user.status !== "active") throw new HttpError(403, "Account not yet approved");
  if (!settings.passwordLogin && user.role !== "owner") throw new HttpError(403, "请使用企业账号登录");

  await rateLimit.reset(redis, accountKey);
  await record(db, user, "auth.login", auditRequest(c));
  const tokenVersion = normalizeTokenVersion(user.tokenVersion);
  const [token, refreshToken] = await Promise.all([
    createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
    createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
  ]);
  const payload: RefreshTokenPayload = {
    access_token: token,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: settings.accessTokenExpireMinutes * 60,
    user_id: user.id,
    role: user.role,
  };
  return c.json(payload);
});

authRoutes.post("/media-ticket", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { settings } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const body = await parseOptionalJsonObject(c);
  let scope: ScopedMediaTokenScope = "media_ticket";
  if (body && body.scope !== undefined && body.scope !== null && body.scope !== "") {
    if (!isScopedMediaTokenScope(body.scope)) {
      throw new HttpError(400, "Invalid media ticket scope");
    }
    scope = body.scope;
  }
  const ttl = settings.mediaTicketTtlSeconds;
  const nowSec = Math.floor(Date.now() / 1000);
  const ticket = await createScopedTicket(
    user.id,
    user.role,
    settings.secretKey,
    ttl,
    scope,
    settings.algorithm,
    { tokenVersion: normalizeTokenVersion(user.tokenVersion) },
  );
  setMediaTicketCookie(c, ticket, ttl);
  const payload: MediaTicketPayload = {
    ticket,
    scope,
    expires_in: ttl,
    expires_at: nowSec + ttl,
  };
  return c.json(payload);
});

authRoutes.post("/mcp-token", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { settings, db } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");

  const body = await parseOptionalJsonObject(c);
  let scope: McpScope = "mcp:full";
  if (body && body.scope !== undefined && body.scope !== null && body.scope !== "") {
    if (body.scope !== "mcp:memory" && body.scope !== "mcp:full") {
      throw new HttpError(400, "Invalid MCP scope (expected mcp:memory or mcp:full)");
    }
    scope = body.scope;
  }

  let expiresDays = 90;
  if (body && body.expires_days !== undefined && body.expires_days !== null) {
    if (typeof body.expires_days !== "number" || !Number.isFinite(body.expires_days)) {
      throw new HttpError(400, "expires_days must be a valid number");
    }
    expiresDays = Math.max(1, Math.min(365, Math.floor(body.expires_days)));
  }

  const [fresh] = await db
    .select({ proactiveSettings: users.proactiveSettings })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const tokenUser = fresh ? { ...user, proactiveSettings: fresh.proactiveSettings } : user;

  const origin = derivePublicOrigin(c);
  const mcpUrl = `${origin}/mcp`;
  const issued = await createMcpAccessToken(tokenUser, settings, {
    scope,
    resource: mcpUrl,
    expiresInSeconds: expiresDays * 86400,
  });

  await record(db, user, "auth.mcp_token_create", auditRequest(c), {
    detail: { scope, expires_days: expiresDays, mcp_token_version: readUserMcpTokenVersion(tokenUser) },
  });

  const payload: McpTokenResponse = {
    access_token: issued.token,
    token_type: "Bearer",
    scope,
    expires_in: issued.expiresIn,
    expires_at: issued.expiresAt,
    mcp_url: mcpUrl,
  };
  return c.json(payload);
});

authRoutes.get("/mcp-status", async (c) => {
  c.header("Cache-Control", "no-store");
  const { db } = c.var.deps;
  const redis = c.var.deps.redis();
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");

  const [fresh] = await db
    .select({ proactiveSettings: users.proactiveSettings })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const settingsSource = fresh ?? user;

  const recentActivity = await listMcpClientActivity(redis, user.id);
  return c.json({
    mcp_url: `${derivePublicOrigin(c)}/mcp`,
    mcp_token_version: readUserMcpTokenVersion(settingsSource),
    revoked_at: readUserMcpRevokedAt(settingsSource),
    recent_activity: recentActivity,
  });
});

authRoutes.post("/mcp-revoke", async (c) => {
  c.header("Cache-Control", "no-store");
  const { db } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");

  const result = await revokeUserMcpTokens(db, user);
  await record(db, user, "auth.mcp_tokens_revoked", auditRequest(c), {
    detail: {
      mcp_token_version: result.mcp_token_version,
      revoked_at: result.revoked_at,
    },
  });
  return c.json({
    ok: true,
    mcp_token_version: result.mcp_token_version,
    revoked_at: result.revoked_at,
  });
});

authRoutes.post("/refresh", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { settings } = c.var.deps;
  const body = await parseOptionalJsonObject(c);
  const rawRefresh = typeof body?.refresh_token === "string" ? body.refresh_token.trim() : "";

  if (rawRefresh) {
    const user = await userFromRefreshToken(c, rawRefresh);
    if (user.status !== "active") throw new HttpError(403, "Account not active");
    const tokenVersion = normalizeTokenVersion(user.tokenVersion);
    const [token, nextRefresh] = await Promise.all([
      createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
        tokenVersion,
        scope: "full",
      }),
      createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
        tokenVersion,
      }),
    ]);
    const payload: RefreshTokenPayload = {
      access_token: token,
      refresh_token: nextRefresh,
      token_type: "bearer",
      expires_in: settings.accessTokenExpireMinutes * 60,
      user_id: user.id,
      role: user.role,
    };
    return c.json(payload);
  }

  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const scope = c.get("tokenScope") ?? "full";
  const tokenVersion = normalizeTokenVersion(user.tokenVersion);
  const token = await createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
    tokenVersion,
    scope,
  });
  const refreshToken =
    scope === "full"
      ? await createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
          tokenVersion,
        })
      : undefined;
  const payload: RefreshTokenPayload = {
    access_token: token,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    token_type: "bearer",
    expires_in: settings.accessTokenExpireMinutes * 60,
    user_id: user.id,
    role: user.role,
  };
  return c.json(payload);
});

authRoutes.post("/logout", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const nextVersion = await bumpUserTokenVersion(db, user.id);
  await record(db, user, "auth.logout", auditRequest(c), { detail: { token_version: nextVersion } });
  clearMediaTicketCookie(c);
  return c.json({ status: "logged_out", token_version: nextVersion });
});

async function handleChangePassword(c: Context<AppEnv>) {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  requireFullAuth(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const req = await jsonBody(c, ["new_password"] as const, ["current_password"] as const);
  if (req.new_password.length < 8 || req.new_password.length > 128) {
    throw new HttpError(400, "Password length must be between 8 and 128 characters");
  }
  const [existing] = await db
    .select({ hashedPassword: users.hashedPassword, tokenVersion: users.tokenVersion })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  if (!existing) throw new HttpError(401, "User not found or inactive");
  if (existing.hashedPassword) {
    if (!req.current_password || !(await verifyPassword(req.current_password, existing.hashedPassword))) {
      throw new HttpError(401, "Invalid current password");
    }
  }
  const nextHash = await hashPassword(req.new_password);
  const [updated] = await db
    .update(users)
    .set({
      hashedPassword: nextHash,
      tokenVersion: sql`COALESCE(${users.tokenVersion}, 1) + 1`,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(users.id, user.id))
    .returning({ tokenVersion: users.tokenVersion });
  const nextVersion = normalizeTokenVersion(updated?.tokenVersion ?? normalizeTokenVersion(existing.tokenVersion) + 1);
  noteTokenVersionBump(user.id, nextVersion);
  await record(db, user, "auth.password_change", auditRequest(c), { detail: { token_version: nextVersion } });
  const [token, refreshToken] = await Promise.all([
    createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
      tokenVersion: nextVersion,
    }),
    createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
      tokenVersion: nextVersion,
    }),
  ]);
  return c.json({
    status: "updated",
    access_token: token,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: settings.accessTokenExpireMinutes * 60,
    token_version: nextVersion,
  });
}

authRoutes.post("/me/password", handleChangePassword);
authRoutes.put("/me/password", handleChangePassword);

authRoutes.post("/token-exchange", async (c) => {
  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();
  const ipKey = `token_exchange:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, ipKey, TOKEN_EXCHANGE_MAX_PER_IP);

  const given = c.req.header("x-collector-token");
  if (!given) {
    await rateLimit.hit(redis, ipKey, TOKEN_EXCHANGE_WINDOW);
    throw new HttpError(401, "X-Collector-Token header required");
  }
  let [user] = await db
    .select({ id: users.id, role: users.role, status: users.status, tokenVersion: users.tokenVersion })
    .from(users)
    .where(eq(users.collectorToken, given))
    .limit(1);
  if (!user && safeEqual(given, settings.collectorToken)) {
    [user] = await db
      .select({ id: users.id, role: users.role, status: users.status, tokenVersion: users.tokenVersion })
      .from(users)
      .where(and(eq(users.role, "owner"), eq(users.status, "active")))
      .limit(1);
  }
  if (!user || user.status !== "active") {
    await rateLimit.hit(redis, ipKey, TOKEN_EXCHANGE_WINDOW);
    throw new HttpError(401, "Invalid collector token");
  }
  // Decouple collector_token from administrative privileges: exchanged JWTs carry explicit `collector_exchange` scope
  // so normal desktop/MCP/daemon APIs work seamlessly while /api/admin/** and sensitive mutations are refused.
  const token = await createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
    tokenVersion: normalizeTokenVersion(user.tokenVersion),
    scope: "collector_exchange",
  });
  return c.json({
    access_token: token,
    token_type: "bearer",
    user_id: user.id,
    role: user.role,
    scope: "collector_exchange",
  });
});

// ---- One-Time QR Pairing (Desktop standalone <-> Mobile App) ----
authRoutes.post("/pair/create", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const code = randomBytes(24).toString("base64url");
  await storePairCode(c, code, {
    user_id: user.id,
    role: user.role,
    scope: c.get("tokenScope") ?? "full",
    expires_at: Date.now() + PAIR_CODE_TTL_SECONDS * 1000,
  });
  return c.json({ code, expires_in: PAIR_CODE_TTL_SECONDS });
});

authRoutes.post("/pair/claim", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();
  const ipKey = `pair_claim:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, ipKey, PAIR_CLAIM_MAX_PER_IP);

  const req = await jsonBody(c, ["code"] as const);
  const code = req.code.trim();
  if (!code || code.length < 16 || code.length > 128) {
    await rateLimit.hit(redis, ipKey, PAIR_CLAIM_WINDOW);
    throw new HttpError(401, "配对码无效或已过期");
  }

  const rec = await consumePairCode(c, code);
  if (!rec) {
    await rateLimit.hit(redis, ipKey, PAIR_CLAIM_WINDOW);
    throw new HttpError(401, "配对码无效或已过期，请在桌面端刷新二维码后重试");
  }

  const [user] = await db
    .select({ ...AUTH_RESPONSE_USER_COLUMNS, tokenVersion: users.tokenVersion })
    .from(users)
    .where(eq(users.id, rec.user_id))
    .limit(1);
  if (!user || user.status !== "active") {
    throw new HttpError(403, "Account not active");
  }

  await record(db, user, "auth.pair_claim", auditRequest(c));
  const claimScope = rec.scope ?? "full";
  const tokenVersion = normalizeTokenVersion(user.tokenVersion);
  const token = await createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
    tokenVersion,
    scope: claimScope,
  });
  const refreshToken =
    claimScope === "full"
      ? await createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
          tokenVersion,
        })
      : undefined;
  return c.json({
    access_token: token,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    token_type: "bearer",
    expires_in: settings.accessTokenExpireMinutes * 60,
    user_id: user.id,
    role: user.role,
    user: userResponse(user),
  });
});

// ---- GitHub OAuth ----
authRoutes.get("/github/authorize", (c) => {
  const { settings } = c.var.deps;
  if (!settings.githubClientId) throw new HttpError(404, "GitHub OAuth not configured");
  const params = new URLSearchParams({
    client_id: settings.githubClientId,
    redirect_uri: githubRedirectUri(c, settings),
    scope: "read:user user:email",
    state: makeGhState(settings.secretKey, sanitizeNext(c.req.query("next"))),
  });
  return c.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`, 302);
});

authRoutes.get("/github/callback", async (c) => {
  const { db, settings } = c.var.deps;
  const frontend = settings.publicUrl ? settings.publicUrl.replace(/\/+$/, "") : "";
  const fail = (errCode: string) => c.redirect(`${frontend}/auth/login?error=${errCode}`, 302);

  const code = c.req.query("code") ?? "";
  const state = c.req.query("state") ?? "";
  const nextPath = verifyGhState(settings.secretKey, state);
  if (nextPath === null || !code) return fail("github_oauth_failed");

  let ghUser: Record<string, unknown>;
  let verifiedEmail: string | null = null;
  try {
    const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        client_id: settings.githubClientId,
        client_secret: settings.githubClientSecret,
        code,
        redirect_uri: githubRedirectUri(c, settings),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenResp.ok) return fail("github_oauth_failed");
    const ghToken = ((await tokenResp.json()) as { access_token?: string }).access_token;
    if (!ghToken) return fail("github_oauth_failed");

    const ghHeaders = { authorization: `Bearer ${ghToken}`, accept: "application/vnd.github+json" };
    const uResp = await fetch("https://api.github.com/user", { headers: ghHeaders, signal: AbortSignal.timeout(15_000) });
    if (!uResp.ok) return fail("github_oauth_failed");
    ghUser = (await uResp.json()) as Record<string, unknown>;

    const eResp = await fetch("https://api.github.com/user/emails", { headers: ghHeaders, signal: AbortSignal.timeout(15_000) });
    if (eResp.ok) {
      const emails = (await eResp.json()) as { email?: string; primary?: boolean; verified?: boolean }[];
      const chosen = emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified);
      if (chosen?.email) verifiedEmail = chosen.email;
    }
  } catch {
    return fail("github_oauth_failed");
  }

  if (!ghUser.id) return fail("github_oauth_failed");
  const ghId = String(ghUser.id);
  const email = verifiedEmail || String(ghUser.email ?? "").trim() || null;
  if (!email) return fail("github_oauth_failed");

  const ghCols = { id: users.id, email: users.email, role: users.role, status: users.status, tokenVersion: users.tokenVersion } as const;
  let [user] = await db.select(ghCols).from(users).where(eq(users.githubId, ghId)).limit(1);
  if (!user && verifiedEmail) {
    const [byEmail] = await db.select(ghCols).from(users).where(eq(users.email, verifiedEmail)).limit(1);
    if (byEmail) {
      const [upd] = await db.update(users).set({ githubId: ghId }).where(eq(users.id, byEmail.id)).returning(ghCols);
      invalidateUserCache(byEmail.id);
      user = upd ?? byEmail;
    }
  }
  if (!user) {
    const regMode = await resolveEffectiveRegistrationMode(db, settings, c.var.deps.redis());
    const ghOutcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${FIRST_USER_LOCK_KEY})`);
      const [existingByGh] = await tx.select(ghCols).from(users).where(eq(users.githubId, ghId)).limit(1);
      if (existingByGh) return { ok: true as const, user: existingByGh };
      const [dup] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (dup) return { ok: false as const, code: "github_oauth_failed" };
      const [anyUser] = await tx.select({ id: users.id }).from(users).limit(1);
      const isFirst = !anyUser;
      if (!isFirst && regMode !== "open") return { ok: false as const, code: "registration_closed" };
      if (!isFirst && !settings.passwordLogin) return { ok: false as const, code: "sso_required" };
      const [created] = await tx
        .insert(users)
        .values({
          id: randomUUID(),
          email,
          name: String(ghUser.name || ghUser.login || ""),
          avatarUrl: typeof ghUser.avatar_url === "string" ? ghUser.avatar_url : null,
          hashedPassword: null,
          role: isFirst ? "owner" : "viewer",
          status: "active",
          collectorToken: randomBytes(32).toString("hex"),
          githubId: ghId,
        })
        .returning(ghCols);
      return { ok: true as const, user: created! };
    });
    if (!ghOutcome.ok) return fail(ghOutcome.code);
    user = ghOutcome.user;
  }

  if (user.status !== "active") return fail("account_disabled");
  if (!settings.passwordLogin && user.role !== "owner") return fail("sso_required");

  await record(db, user, "auth.github.login", auditRequest(c));
  const tokenVersion = normalizeTokenVersion(user.tokenVersion);
  const [token, refreshToken] = await Promise.all([
    createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
    createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
  ]);
  return c.redirect(
    `${frontend}/auth/callback#token=${token}&refresh_token=${encodeURIComponent(refreshToken)}&next=${encodeURIComponent(nextPath)}`,
    302,
  );
});

// ---- Current user profile & avatar ----
authRoutes.get("/me", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  const [extra] = await db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, user.id)).limit(1);
  return c.json(userResponse({ ...user, avatarUrl: extra?.avatarUrl ?? null }));
});

authRoutes.patch("/me", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const req = await jsonBody(c, [] as const, ["name", "avatar_url"] as const);
  const changes: Partial<typeof users.$inferInsert> = {};
  if (req.name != null) {
    const clean = req.name.trim();
    changes.name = clean ? [...clean].slice(0, 255).join("") : null;
  }
  if (req.avatar_url != null) changes.avatarUrl = cleanAvatar(req.avatar_url);
  if (Object.keys(changes).length === 0) {
    const [extra] = await db.select({ avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, user.id)).limit(1);
    return c.json(userResponse({ ...user, avatarUrl: extra?.avatarUrl ?? null }));
  }
  const [updated] = await db
    .update(users)
    .set({ ...withoutNul(changes), updatedAt: sql`now()` as unknown as string })
    .where(eq(users.id, user.id))
    .returning();
  invalidateUserCache(user.id);
  return c.json(userResponse(updated ?? user));
});

authRoutes.post("/me/avatar", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw new HttpError(422, [{ type: "missing", loc: ["body", "file"], msg: "Field required", input: null }]);

  const ct = (file.type || "").toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(ct)) {
    throw new HttpError(400, "Unsupported image format. Please upload JPG, PNG, WebP or GIF.");
  }
  const maxBytes = 2 * 1024 * 1024;
  if (file.size === 0) throw new HttpError(400, "Uploaded file is empty");
  if (file.size > maxBytes) throw new HttpError(400, "Avatar file size exceeds 2MB limit");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) throw new HttpError(400, "Uploaded file is empty");
  if (bytes.length > maxBytes) throw new HttpError(400, "Avatar file size exceeds 2MB limit");
  const realMime = detectAvatarMime(bytes);
  if (!realMime) throw new HttpError(400, "Invalid image signature. Please upload a valid JPG, PNG, WebP or GIF.");

  const dataUri = `data:${realMime};base64,${Buffer.from(bytes).toString("base64")}`;
  const [updated] = await db
    .update(users)
    .set({ avatarUrl: dataUri, updatedAt: sql`now()` as unknown as string })
    .where(eq(users.id, user.id))
    .returning();
  invalidateUserCache(user.id);
  return c.json(userResponse(updated ?? user));
});

authRoutes.delete("/me/avatar", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const [updated] = await db
    .update(users)
    .set({ avatarUrl: null, updatedAt: sql`now()` as unknown as string })
    .where(eq(users.id, user.id))
    .returning();
  invalidateUserCache(user.id);
  return c.json(userResponse(updated ?? user));
});

authRoutes.post("/me/rotate-collector-token", async (c) => {
  const { db } = c.var.deps;
  const user = await currentUser(c);
  if (user.status !== "active") throw new HttpError(403, "Account not active");
  const nextToken = randomBytes(32).toString("hex");
  const [updated] = await db
    .update(users)
    .set({ collectorToken: nextToken, updatedAt: sql`now()` as unknown as string })
    .where(eq(users.id, user.id))
    .returning();
  invalidateUserCache(user.id);
  return c.json(userResponse(updated ?? user));
});

// ---- WeChat Official Account Webhook & QR Login ----
authRoutes.get("/wechat/webhook", (c) => {
  const signature = c.req.query("signature") ?? "";
  const timestamp = c.req.query("timestamp") ?? "";
  const nonce = c.req.query("nonce") ?? "";
  const echostr = c.req.query("echostr") ?? "";
  if (!signature || !echostr) return c.text("Memento WeChat Webhook is active.", 200);
  if (wechatTokenUsed(c.var.deps.settings, signature, timestamp, nonce)) return c.text(echostr, 200);
  logServerDiag("auth.wechat.webhook.verify_rejected", new Error("WeChat webhook GET signature mismatch"), {
    currentConfigured: Boolean(c.var.deps.settings.wechatToken),
    previousConfigured: Boolean(c.var.deps.settings.wechatTokenPrevious),
  });
  return c.text("Invalid signature", 403);
});

authRoutes.post("/wechat/webhook", async (c) => {
  const signature = c.req.query("signature") ?? "";
  const timestamp = c.req.query("timestamp") ?? "";
  const nonce = c.req.query("nonce") ?? "";
  const used = wechatTokenUsed(c.var.deps.settings, signature, timestamp, nonce);
  const validTimestamp = /^\d+$/.test(timestamp);
  const skewSec = validTimestamp ? Math.abs(Date.now() / 1000 - Number(timestamp)) : null;
  if (!used || !validTimestamp || (skewSec !== null && skewSec > WECHAT_MAX_SKEW_SECONDS)) {
    const reason = !used ? "signature_mismatch" : !validTimestamp ? "invalid_timestamp" : "timestamp_skew";
    logServerDiag("auth.wechat.webhook.rejected", new Error(`WeChat webhook POST rejected: ${reason}`), {
      reason,
      currentConfigured: Boolean(c.var.deps.settings.wechatToken),
      previousConfigured: Boolean(c.var.deps.settings.wechatTokenPrevious),
      ...(skewSec !== null ? { skewSec: Math.round(skewSec) } : {}),
    });
    return c.text("forbidden", 403);
  }
  if (used === "previous") {
    logServerDiag("auth.wechat.webhook.previous_token", new Error("WeChat push signed with previous token"), {
      slot: "previous",
    });
  }
  const xml = await c.req.text();
  if (!xml) return c.text("success", 200);

  try {
    const msgType = extractXmlTag(xml, "MsgType").toLowerCase();
    const fromUser = extractXmlTag(xml, "FromUserName");
    const toUser = extractXmlTag(xml, "ToUserName");
    if (msgType === "text") {
      const content = extractXmlTag(xml, "Content");
      if (/^\d{6}$/.test(content)) {
        const ticket = await getTicketData(c, content);
        if (ticket && ticket.status === "pending" && Date.now() / 1000 - (ticket.created_at || 0) <= 300) {
          ticket.status = "success";
          ticket.openid = fromUser;
          ticket.completed_at = Date.now() / 1000;
          await setTicketData(c, content, ticket, 300);
          return c.body(xmlReply(fromUser, toUser, "✅ 登录口令验证成功！请返回网页或桌面端，正在为您自动登录。"), 200, { "content-type": "application/xml" });
        }
        return c.body(xmlReply(fromUser, toUser, "⚠️ 口令已过期或不存在，请在屏幕上点击「刷新」获取新口令。"), 200, { "content-type": "application/xml" });
      }
      if (["登录", "登陆", "验证码", "login"].includes(content)) {
        return c.body(xmlReply(fromUser, toUser, "收到登录请求！请在 Memento 客户端点击「微信登录」，直接发送屏幕上显示的 6 位口令即可自动登录。"), 200, { "content-type": "application/xml" });
      }
      return c.body(xmlReply(fromUser, toUser, "收到您的消息！\n若需登录 Memento，请在网页/客户端点击「微信登录」并发送屏幕上显示的 6 位口令。"), 200, { "content-type": "application/xml" });
    }
    if (msgType === "event" && extractXmlTag(xml, "Event").toLowerCase() === "subscribe") {
      return c.body(xmlReply(fromUser, toUser, "欢迎关注！\n在登录 Memento 时，请直接发送登录屏幕上显示的 6 位数字口令即可自动登录。"), 200, { "content-type": "application/xml" });
    }
  } catch (err) {
    logServerDiagIfUnexpected("auth.wechat.webhook", err);
  }
  return c.text("success", 200);
});

authRoutes.get("/wechat/ticket", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const redis = c.var.deps.redis();
  const ipKey = `wechat_ticket:ip:${requestIp(c) || "unknown"}`;
  await rateLimit.check(redis, ipKey, WECHAT_TICKET_MAX_PER_IP);
  await rateLimit.hit(redis, ipKey, WECHAT_TICKET_WINDOW);

  cleanExpiredTickets();
  let code = "";
  for (let i = 0; i < 20; i++) {
    code = String(randomInt(100000, 1000000));
    if (!(await getTicketData(c, code))) break;
  }
  // Bind every 6-digit login code to a high-entropy 192-bit client challenge/nonce so third-party
  // race-condition pollers guessing a 6-digit code can never hijack the resulting JWT.
  const challenge = randomBytes(24).toString("base64url");
  await setTicketData(c, code, { status: "pending", openid: null, created_at: Date.now() / 1000, challenge }, 300);
  const secureFlag = isHttpsRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${WECHAT_CHALLENGE_COOKIE}=${challenge}; Path=/api/auth/wechat; Max-Age=300; HttpOnly; SameSite=Lax${secureFlag}`,
  );
  return c.json({ ticket: code, challenge, nonce: challenge, expires_in: 300 });
});

authRoutes.get("/wechat/poll", async (c) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  const redis = c.var.deps.redis();
  const ip = requestIp(c) || "unknown";
  const ipKey = `wechat_poll:ip:${ip}`;
  await rateLimit.check(redis, ipKey, WECHAT_POLL_MAX_PER_IP);
  await rateLimit.hit(redis, ipKey, WECHAT_POLL_WINDOW);

  const ticket = c.req.query("ticket");
  if (!ticket) throw new HttpError(422, [{ type: "missing", loc: ["query", "ticket"], msg: "Field required", input: null }]);
  const data = await getTicketData(c, ticket);
  if (!data) return c.json({ status: "not_found" });
  if (Date.now() / 1000 - (data.created_at || 0) > 300) return c.json({ status: "expired" });

  // Require matching client challenge/nonce (via query param, header, or same-origin HttpOnly cookie)
  // BEFORE revealing status or consuming the ticket.
  if (data.challenge) {
    const failKey = `wechat_poll_challenge_fail:ip:${ip}`;
    await rateLimit.check(redis, failKey, WECHAT_CHALLENGE_FAIL_MAX_PER_IP);
    const providedChallenge =
      c.req.query("challenge") ||
      c.req.query("nonce") ||
      c.req.header("x-wechat-challenge") ||
      c.req.header("x-wechat-nonce") ||
      readCookieValue(c.req.header("cookie"), WECHAT_CHALLENGE_COOKIE);
    if (!providedChallenge || !safeEqual(providedChallenge, data.challenge)) {
      await rateLimit.hit(redis, failKey, WECHAT_POLL_WINDOW);
      throw new HttpError(403, "Invalid or missing ticket challenge");
    }
  }

  if (data.status !== "success" || !data.openid) return c.json({ status: "pending" });

  // Atomically consume the completed ticket BEFORE issuing any JWT so concurrent polls cannot mint duplicate tokens.
  const consumed = await consumeSuccessTicket(c, ticket);
  if (!consumed || !consumed.openid) return c.json({ status: "not_found" });

  const { db, settings } = c.var.deps;
  const openid = consumed.openid;
  const wxCols = { id: users.id, role: users.role, status: users.status, tokenVersion: users.tokenVersion } as const;
  let [user] = await db.select(wxCols).from(users).where(eq(users.wechatOpenid, openid)).limit(1);
  if (!user) {
    const regMode = await resolveEffectiveRegistrationMode(db, settings, c.var.deps.redis());
    const wxOutcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${FIRST_USER_LOCK_KEY})`);
      const [existingByWx] = await tx.select(wxCols).from(users).where(eq(users.wechatOpenid, openid)).limit(1);
      if (existingByWx) return { ok: true as const, user: existingByWx };
      const [anyUser] = await tx.select({ id: users.id }).from(users).limit(1);
      const isFirst = !anyUser;
      if (!isFirst && regMode !== "open") {
        return { ok: false as const, status: "registration_closed", detail: "系统注册已关闭" };
      }
      if (!isFirst && !settings.passwordLogin) {
        return { ok: false as const, status: "sso_required", detail: "请使用企业账号登录" };
      }
      let email = `wx_${openid.slice(0, 10).toLowerCase()}@memento.local`;
      const [chk] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (chk) email = `wx_${openid.slice(0, 8).toLowerCase()}_${randomBytes(4).toString("hex")}@memento.local`;
      const [created] = await tx
        .insert(users)
        .values({
          id: randomUUID(),
          email,
          name: `微信用户_${openid.slice(-4)}`,
          role: isFirst ? "owner" : "viewer",
          status: "active",
          collectorToken: randomBytes(32).toString("hex"),
          wechatOpenid: openid,
        })
        .returning(wxCols);
      return { ok: true as const, user: created! };
    });
    if (!wxOutcome.ok) return c.json({ status: wxOutcome.status, detail: wxOutcome.detail });
    user = wxOutcome.user;
  }

  if (user.status !== "active") return c.json({ status: "account_disabled", detail: "账号已被停用" });
  if (!settings.passwordLogin && user.role !== "owner") return c.json({ status: "sso_required", detail: "请使用企业账号登录" });

  const secureFlag = isHttpsRequest(c) ? "; Secure" : "";
  c.header("Set-Cookie", `${WECHAT_CHALLENGE_COOKIE}=; Path=/api/auth/wechat; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag}`);
  const tokenVersion = normalizeTokenVersion(user.tokenVersion);
  const [token, refreshToken] = await Promise.all([
    createAccessToken(user.id, user.role, settings.secretKey, settings.accessTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
    createRefreshToken(user.id, user.role, settings.secretKey, settings.refreshTokenExpireMinutes, settings.algorithm, {
      tokenVersion,
    }),
  ]);
  return c.json({
    status: "success",
    access_token: token,
    refresh_token: refreshToken,
    expires_in: settings.accessTokenExpireMinutes * 60,
    user_id: user.id,
    role: user.role,
  });
});
