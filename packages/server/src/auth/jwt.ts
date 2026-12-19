// Access tokens compatible with python-jose (middleware/auth.py): HS256 over {"sub","role","exp"},
// extended with optional revocable `tv` (users.token_version) and `scope` ("collector_exchange") claims.
import { jwtVerify, SignJWT } from "jose";

import { HttpError } from "../http";

export type TokenScope = "full" | "collector_exchange";

export interface TokenClaims {
  sub?: string;
  role?: string;
  exp?: number;
  tv?: number;
  scope?: TokenScope;
}

export interface CreateAccessTokenOptions {
  /** User's current users.token_version; bumped on logout / password change / forced revocation. */
  tokenVersion?: number;
  /** Restrictive scope for collector-token-exchanged JWTs (cannot access /api/admin/**). */
  scope?: TokenScope;
}

const key = (secret: string) => new TextEncoder().encode(secret);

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

export async function decodeToken(token: string, secret: string, algorithm = "HS256"): Promise<TokenClaims> {
  try {
    const { payload } = await jwtVerify(token, key(secret), { algorithms: [algorithm] });
    return payload as TokenClaims;
  } catch {
    throw new HttpError(401, "Invalid token");
  }
}
