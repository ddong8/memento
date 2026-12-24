// Access tokens compatible with python-jose (middleware/auth.py): HS256 over {"sub","role","exp"},
// extended with optional revocable `tv` (users.token_version) and `scope` claims from `@memento/core`.
import { createHash } from "node:crypto";

import {
  isScopedMediaTokenScope,
  isTokenScope,
  SCOPED_MEDIA_TOKEN_SCOPES,
  TOKEN_SCOPES,
  type ScopedMediaTokenScope,
  type TokenScope,
} from "@memento/core";
import { jwtVerify, SignJWT } from "jose";

import { HttpError } from "../http";

export {
  isScopedMediaTokenScope,
  isTokenScope,
  SCOPED_MEDIA_TOKEN_SCOPES,
  TOKEN_SCOPES,
  type ScopedMediaTokenScope,
  type TokenScope,
};

export interface TokenClaims {
  sub?: string;
  role?: string;
  exp?: number;
  tv?: number;
  scope?: TokenScope | string;
}

export interface CreateAccessTokenOptions {
  /** User's current users.token_version; bumped on logout / password change / forced revocation. */
  tokenVersion?: number;
  /** Restrictive scope (e.g. `collector_exchange`, `media_ticket`, `stream_ticket`, `refresh`). */
  scope?: TokenScope;
}

export interface CreateScopedTicketOptions {
  /** User's current users.token_version for immediate revocation on logout / password change. */
  tokenVersion?: number;
}

const key = (secret: string) => new TextEncoder().encode(secret);

/**
 * Domain-separated signing key for refresh tokens so a rolled-back older server that
 * verifies JWTs with raw `secretKey` (without inspecting `scope`) can NEVER accept a
 * long-lived refresh token as a normal access token.
 */
const refreshKey = (secret: string) =>
  new Uint8Array(createHash("sha256").update(`memento:refresh-jwt:v1:${secret}`, "utf8").digest());

export async function createAccessToken(
  userId: string,
  role: string,
  secret: string,
  expireMinutes: number,
  algorithm = "HS256",
  opts?: CreateAccessTokenOptions,
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + expireMinutes * 60;
  const claims: Record<string, unknown> = { sub: userId, role, exp };
  if (typeof opts?.tokenVersion === "number" && Number.isInteger(opts.tokenVersion) && opts.tokenVersion >= 1) {
    claims.tv = opts.tokenVersion;
  }
  if (opts?.scope && opts.scope !== "full") {
    claims.scope = opts.scope;
  }
  return new SignJWT(claims).setProtectedHeader({ alg: algorithm, typ: "JWT" }).sign(key(secret));
}

export async function createScopedTicket(
  userId: string,
  role: string,
  secret: string,
  ttlSeconds: number,
  scope: ScopedMediaTokenScope,
  algorithm = "HS256",
  opts?: CreateScopedTicketOptions,
): Promise<string> {
  if (!isScopedMediaTokenScope(scope)) {
    throw new HttpError(400, `Invalid scoped ticket scope: ${String(scope)}`);
  }
  const safeTtl = Math.max(1, Math.floor(ttlSeconds));
  const exp = Math.floor(Date.now() / 1000) + safeTtl;
  const claims: Record<string, unknown> = { sub: userId, role, exp, scope };
  if (typeof opts?.tokenVersion === "number" && Number.isInteger(opts.tokenVersion) && opts.tokenVersion >= 1) {
    claims.tv = opts.tokenVersion;
  }
  return new SignJWT(claims).setProtectedHeader({ alg: algorithm, typ: "JWT" }).sign(key(secret));
}

export async function createRefreshToken(
  userId: string,
  role: string,
  secret: string,
  expireMinutes: number,
  algorithm = "HS256",
  opts?: CreateScopedTicketOptions,
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + expireMinutes * 60;
  const claims: Record<string, unknown> = { sub: userId, role, exp, scope: "refresh", rtv: 2 };
  if (typeof opts?.tokenVersion === "number" && Number.isInteger(opts.tokenVersion) && opts.tokenVersion >= 1) {
    claims.tv = opts.tokenVersion;
  }
  return new SignJWT(claims).setProtectedHeader({ alg: algorithm, typ: "memento+refresh" }).sign(refreshKey(secret));
}

export async function decodeToken(token: string, secret: string, algorithm = "HS256"): Promise<TokenClaims> {
  try {
    const { payload } = await jwtVerify(token, key(secret), { algorithms: [algorithm] });
    return payload as TokenClaims;
  } catch {
    throw new HttpError(401, "Invalid token");
  }
}

/**
 * Verifies a refresh token: prefers the domain-separated refresh signing key, and transparently
 * accepts legacy same-secret tokens ONLY when they explicitly carry `scope === "refresh"` so
 * already-signed-in clients rotate cleanly on their next refresh with zero forced logouts.
 */
export async function decodeRefreshToken(token: string, secret: string, algorithm = "HS256"): Promise<TokenClaims> {
  try {
    const { payload } = await jwtVerify(token, refreshKey(secret), { algorithms: [algorithm] });
    const claims = payload as TokenClaims;
    if (claims.scope !== "refresh") throw new HttpError(401, "Token scope is not permitted for this endpoint");
    return claims;
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
  try {
    const { payload } = await jwtVerify(token, key(secret), { algorithms: [algorithm] });
    const claims = payload as TokenClaims;
    if (claims.scope !== "refresh") throw new HttpError(401, "Token scope is not permitted for this endpoint");
    return claims;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(401, "Invalid token");
  }
}
