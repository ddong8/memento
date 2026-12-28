// OAuth 2.1 Authorization Server + RFC 9728 Protected Resource Metadata + RFC 8414 Metadata
// + RFC 7591 Stateless Dynamic Client Registration for Remote Streamable HTTP MCP (/mcp).
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { record } from "../audit";
import {
  AUTH_USER_COLUMNS,
  hydrateAuthUser,
  MEDIA_TICKET_COOKIE,
  readCookieValue,
  userFromToken,
  type UserRow,
} from "../auth/current-user";
import { verifyPassword } from "../auth/password";
import { auditRequest, requestIp, type AppEnv } from "../context";
import { users } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, parseJsonObject } from "../http";
import * as rateLimit from "../rate-limit";
import {
  consumeAuthCode,
  createMcpAccessToken,
  createMcpRefreshToken,
  createOAuthSessionToken,
  DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS,
  derivePublicOrigin,
  formatIpHint,
  issueRegisteredClient,
  isValidPkceChallenge,
  MCP_SCOPES,
  normalizeMcpScope,
  OAUTH_SESSION_COOKIE,
  OAUTH_SESSION_TTL_SECONDS,
  recordMcpClientActivity,
  resolveRegisteredClientName,
  storeAuthCode,
  validateRedirectUri,
  verifyConsentCsrfToken,
  verifyMcpRefreshToken,
  verifyOAuthSessionToken,
  verifyPkceS256,
  verifyRegisteredClient,
  type McpScope,
  type VerifiedClientInfo,
} from "../services/mcp-oauth";
import { safeEqual } from "../utils/common";
import { LOGIN_MAX_PER_ACCOUNT, LOGIN_MAX_PER_IP, LOGIN_WINDOW } from "./auth";
import {
  htmlResponse,
  renderConsentResponse,
  renderErrorPage,
  type ConsentAuthorizeParams,
} from "./mcp-oauth-page";

export const OAUTH_REGISTER_MAX_PER_IP = 30;
export const OAUTH_REGISTER_WINDOW = 600;
export const OAUTH_TOKEN_MAX_PER_IP = 120;
export const OAUTH_TOKEN_WINDOW = 600;

function setPublicCors(c: Context<AppEnv>, methods: string): void {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", methods);
  c.header("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, MCP-Protocol-Version");
  c.header("Access-Control-Max-Age", "600");
}

function isHttpsRequest(c: Context<AppEnv>): boolean {
  const proto = (c.req.header("x-forwarded-proto") ?? "").split(",", 1)[0]?.trim().toLowerCase();
  return proto === "https" || c.req.url.startsWith("https://");
}

function setOAuthSessionCookie(c: Context<AppEnv>, token: string): void {
  const secureFlag = isHttpsRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${OAUTH_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=${OAUTH_SESSION_TTL_SECONDS}${secureFlag}`,
    { append: true },
  );
}

function oauthJsonError(c: Context<AppEnv>, error: string, description: string, status: 400 | 401 | 429 = 400) {
  setPublicCors(c, "POST, OPTIONS");
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({ error, error_description: description }, status);
}

function buildRedirectError(redirectUri: string, error: string, description: string, state: string): string {
  const target = new URL(redirectUri);
  target.searchParams.set("error", error);
  target.searchParams.set("error_description", description);
  if (state) target.searchParams.set("state", state);
  return target.toString();
}

async function enforceOAuthRateLimit(
  c: Context<AppEnv>,
  key: string,
  max: number,
  windowSec: number,
): Promise<Response | null> {
  const redis = c.var.deps.redis();
  try {
    await rateLimit.check(redis, key, max);
    await rateLimit.hit(redis, key, windowSec);
    return null;
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return oauthJsonError(c, "invalid_request", String(err.detail), 429);
    }
    throw err;
  }
}

async function resolveOAuthSessionUser(c: Context<AppEnv>, skipSession = false): Promise<UserRow | null> {
  if (skipSession) return null;
  const cookieHeader = c.req.header("cookie");
  if (!cookieHeader) return null;

  const oauthCookie = readCookieValue(cookieHeader, OAUTH_SESSION_COOKIE);
  if (oauthCookie) {
    const user = await verifyOAuthSessionToken(oauthCookie, c.var.deps);
    if (user) return user;
  }

  for (const name of ["memento_token", "dr_token"] as const) {
    const tok = readCookieValue(cookieHeader, name);
    if (!tok) continue;
    try {
      return await userFromToken(c, tok, { allowedScopes: ["full"] });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 401)) throw err;
    }
  }

  const mediaCookie = readCookieValue(cookieHeader, MEDIA_TICKET_COOKIE);
  if (mediaCookie) {
    try {
      return await userFromToken(c, mediaCookie, { allowedScopes: ["full", "media_ticket", "stream_ticket"] });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 401)) throw err;
    }
  }
  return null;
}

interface AuthorizeParams extends ConsentAuthorizeParams {
  responseType: string;
  codeChallengeMethod: string;
}

function readAuthorizeParams(get: (name: string) => string): AuthorizeParams {
  return {
    responseType: get("response_type").trim(),
    clientId: get("client_id").trim(),
    redirectUri: get("redirect_uri").trim(),
    codeChallenge: get("code_challenge").trim(),
    codeChallengeMethod: get("code_challenge_method").trim(),
    state: get("state").slice(0, 1024),
    resource: get("resource").trim().slice(0, 512),
    scope: normalizeMcpScope(get("scope")),
  };
}

function validateAuthorizeRequest(
  c: Context<AppEnv>,
  secretKey: string,
  params: AuthorizeParams,
): { ok: true; client: VerifiedClientInfo } | { ok: false; response: Response } {
  const client = verifyRegisteredClient(secretKey, params.clientId, params.redirectUri);
  if (!client) {
    return {
      ok: false,
      response: htmlResponse(c, renderErrorPage("无效的授权请求", "客户端标识或回调地址未通过校验。"), 400),
    };
  }
  if (params.responseType !== "code") {
    c.header("Cache-Control", "no-store");
    return {
      ok: false,
      response: c.redirect(
        buildRedirectError(params.redirectUri, "unsupported_response_type", "response_type must be code", params.state),
        302,
      ),
    };
  }
  if (params.codeChallengeMethod !== "S256" || !isValidPkceChallenge(params.codeChallenge)) {
    c.header("Cache-Control", "no-store");
    return {
      ok: false,
      response: c.redirect(
        buildRedirectError(params.redirectUri, "invalid_request", "PKCE S256 code_challenge is required", params.state),
        302,
      ),
    };
  }
  return { ok: true, client };
}

async function parseTokenRequestBody(c: Context<AppEnv>): Promise<Record<string, string>> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const out: Record<string, string> = {};
  if (ct.includes("application/json")) {
    const obj = await parseJsonObject(c, { maxBytes: 64 * 1024 });
    for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out[k] = v;
  } else {
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, "utf8") > 64 * 1024) throw new HttpError(413, "Request body too large");
    for (const [k, v] of new URLSearchParams(raw).entries()) if (!(k in out)) out[k] = v;
  }

  // Optional RFC 6749 §2.3.1 client_id via HTTP Basic header when omitted from body
  if (!out.client_id) {
    const auth = c.req.header("authorization") ?? "";
    if (auth.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon > 0) out.client_id = decodeURIComponent(decoded.slice(0, colon));
      } catch (diagErr) {
        logServerDiagIfUnexpected("mcp_oauth.parseBasicClientId", diagErr);
      }
    }
  }
  return out;
}

async function issueOAuthTokenPair(
  c: Context<AppEnv>,
  user: UserRow,
  opts: { scope: McpScope; clientId: string; resource: string },
) {
  const { settings } = c.var.deps;
  const [access, refreshToken] = await Promise.all([
    createMcpAccessToken(user, settings, {
      scope: opts.scope,
      clientId: opts.clientId,
      resource: opts.resource,
      expiresInSeconds: DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS,
    }),
    createMcpRefreshToken(user, settings, {
      scope: opts.scope,
      clientId: opts.clientId,
      resource: opts.resource,
    }),
  ]);
  return c.json({
    access_token: access.token,
    token_type: "Bearer",
    expires_in: access.expiresIn,
    refresh_token: refreshToken,
    scope: opts.scope,
  });
}

export const mcpOauthRoutes = new Hono<AppEnv>();

const handleGetOptions = (c: Context<AppEnv>) => {
  setPublicCors(c, "GET, OPTIONS");
  return c.body(null, 204);
};

const handlePostOptions = (c: Context<AppEnv>) => {
  setPublicCors(c, "POST, OPTIONS");
  return c.body(null, 204);
};

// ---- RFC 9728 Protected Resource Metadata & RFC 8414 Server Metadata --------

const handleProtectedResource = (c: Context<AppEnv>) => {
  const origin = derivePublicOrigin(c);
  setPublicCors(c, "GET, OPTIONS");
  c.header("Cache-Control", "public, max-age=300");
  return c.json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: [...MCP_SCOPES],
  });
};

mcpOauthRoutes.options("/.well-known/oauth-protected-resource", handleGetOptions);
mcpOauthRoutes.get("/.well-known/oauth-protected-resource", handleProtectedResource);
mcpOauthRoutes.options("/.well-known/oauth-protected-resource/mcp", handleGetOptions);
mcpOauthRoutes.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResource);

mcpOauthRoutes.options("/.well-known/oauth-authorization-server", handleGetOptions);
mcpOauthRoutes.get("/.well-known/oauth-authorization-server", (c) => {
  const origin = derivePublicOrigin(c);
  setPublicCors(c, "GET, OPTIONS");
  c.header("Cache-Control", "public, max-age=300");
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...MCP_SCOPES],
  });
});

// ---- RFC 7591 Stateless Dynamic Client Registration -------------------------

mcpOauthRoutes.options("/oauth/register", handlePostOptions);
mcpOauthRoutes.post("/oauth/register", async (c) => {
  setPublicCors(c, "POST, OPTIONS");
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");

  const limited = await enforceOAuthRateLimit(
    c,
    `mcp_oauth_register:ip:${requestIp(c) || "unknown"}`,
    OAUTH_REGISTER_MAX_PER_IP,
    OAUTH_REGISTER_WINDOW,
  );
  if (limited) return limited;

  let body: Record<string, unknown>;
  try {
    body = await parseJsonObject(c, { maxBytes: 32 * 1024 });
  } catch {
    return oauthJsonError(c, "invalid_client_metadata", "Request body must be a JSON object");
  }

  const rawUris = body.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0) {
    return oauthJsonError(c, "invalid_client_metadata", "redirect_uris must be a non-empty array");
  }
  for (const item of rawUris) {
    if (typeof item !== "string" || !validateRedirectUri(item)) {
      return oauthJsonError(c, "invalid_redirect_uri", "One or more redirect_uris are invalid or unsupported");
    }
  }

  let registered;
  try {
    registered = issueRegisteredClient(c.var.deps.settings.secretKey, {
      client_name: typeof body.client_name === "string" ? body.client_name : undefined,
      redirect_uris: rawUris as string[],
    });
  } catch (err) {
    const msg = err instanceof HttpError ? String(err.detail) : "Invalid client metadata";
    return oauthJsonError(c, "invalid_client_metadata", msg);
  }

  return c.json(
    {
      client_id: registered.client_id,
      client_name: registered.client_name,
      redirect_uris: registered.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: registered.client_id_issued_at,
    },
    201,
  );
});

// ---- OAuth 2.1 Authorization Endpoint (GET & POST /oauth/authorize) ---------

mcpOauthRoutes.get("/oauth/authorize", async (c) => {
  const { settings } = c.var.deps;
  const params = readAuthorizeParams((name) => c.req.query(name) ?? "");
  const checked = validateAuthorizeRequest(c, settings.secretKey, params);
  if (!checked.ok) return checked.response;

  const forceLogin = (c.req.query("prompt") ?? "").trim().toLowerCase() === "login";
  const sessionUser = await resolveOAuthSessionUser(c, forceLogin);
  return renderConsentResponse(c, settings.secretKey, params, checked.client, { status: 200, sessionUser });
});

mcpOauthRoutes.post("/oauth/authorize", async (c) => {
  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();

  let form: Record<string, string | File>;
  try {
    form = (await c.req.parseBody()) as Record<string, string | File>;
  } catch {
    return htmlResponse(c, renderErrorPage("请求格式错误", "无法解析授权表单数据。"), 400);
  }
  const field = (name: string): string => (typeof form[name] === "string" ? (form[name] as string) : "");

  const params = readAuthorizeParams(field);
  const decision = field("decision").trim().toLowerCase() || "approve";
  const csrfToken = field("csrf_token").trim();
  const emailRaw = field("email").trim();
  const password = field("password");

  const checked = validateAuthorizeRequest(c, settings.secretKey, params);
  if (!checked.ok) return checked.response;

  const sessionUser = await resolveOAuthSessionUser(c);
  const usingPasswordForm = emailRaw.length > 0 || password.length > 0 || !sessionUser;
  const rerender = (status: 400 | 401 | 403 | 429, errorMessage: string, activeSessionUser: UserRow | null) =>
    renderConsentResponse(c, settings.secretKey, params, checked.client, {
      status,
      sessionUser: activeSessionUser,
      emailPrefill: emailRaw,
      errorMessage,
    });

  const csrfExpectedUserId = usingPasswordForm ? "" : (sessionUser?.id ?? "");
  const csrfBase = {
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    state: params.state,
  };
  const csrfValid =
    verifyConsentCsrfToken(settings.secretKey, csrfToken, { ...csrfBase, userId: csrfExpectedUserId }) ||
    (decision === "deny" &&
      verifyConsentCsrfToken(settings.secretKey, csrfToken, { ...csrfBase, userId: sessionUser?.id ?? "" }));
  if (!csrfValid) {
    return rerender(400, "授权会话已过期，请重新确认。", usingPasswordForm ? null : sessionUser);
  }

  if (decision === "deny") {
    c.header("Cache-Control", "no-store");
    return c.redirect(
      buildRedirectError(params.redirectUri, "access_denied", "User denied the authorization request", params.state),
      302,
    );
  }

  let authenticatedUser: UserRow;
  if (!usingPasswordForm && sessionUser) {
    authenticatedUser = sessionUser;
  } else {
    if (!emailRaw || !password) return rerender(400, "请输入 Memento 邮箱和密码。", null);
    const accountKey = `login:account:${emailRaw.toLowerCase()}`;
    const ipKey = `login:ip:${requestIp(c) || "unknown"}`;
    try {
      await rateLimit.check(redis, accountKey, LOGIN_MAX_PER_ACCOUNT);
      await rateLimit.check(redis, ipKey, LOGIN_MAX_PER_IP);
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) {
        return rerender(429, "登录尝试过于频繁，请稍后再试。", null);
      }
      throw err;
    }

    const [row] = await db
      .select({ ...AUTH_USER_COLUMNS, hashedPassword: users.hashedPassword })
      .from(users)
      .where(eq(users.email, emailRaw))
      .limit(1);

    if (!row || !row.hashedPassword || !(await verifyPassword(password, row.hashedPassword))) {
      await rateLimit.hit(redis, accountKey, LOGIN_WINDOW);
      await rateLimit.hit(redis, ipKey, LOGIN_WINDOW);
      await record(db, row ?? null, "auth.login_failed", auditRequest(c), {
        detail: { email: emailRaw.toLowerCase(), via: "mcp_oauth" },
      });
      return rerender(401, "邮箱或密码不正确。", null);
    }
    if (row.status !== "active") return rerender(403, "账号尚未启用或已被停用。", null);
    if (!settings.passwordLogin && row.role !== "owner") return rerender(403, "请使用企业账号登录。", null);

    await rateLimit.reset(redis, accountKey);
    await record(db, row, "auth.login", auditRequest(c), { detail: { via: "mcp_oauth" } });
    authenticatedUser = hydrateAuthUser(row);
    const sessionToken = await createOAuthSessionToken(authenticatedUser, settings);
    setOAuthSessionCookie(c, sessionToken);
  }

  const code = await storeAuthCode(redis, {
    userId: authenticatedUser.id,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: "S256",
    scope: params.scope,
    resource: params.resource || undefined,
  });

  await record(db, authenticatedUser, "auth.mcp_oauth_authorize", auditRequest(c), {
    detail: { client_id: params.clientId, scope: params.scope },
  });

  const target = new URL(params.redirectUri);
  target.searchParams.set("code", code);
  if (params.state) target.searchParams.set("state", params.state);
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.redirect(target.toString(), 302);
});

// ---- OAuth 2.1 Token Endpoint (POST /oauth/token) ---------------------------

mcpOauthRoutes.options("/oauth/token", handlePostOptions);
mcpOauthRoutes.post("/oauth/token", async (c) => {
  setPublicCors(c, "POST, OPTIONS");
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");

  const limited = await enforceOAuthRateLimit(
    c,
    `mcp_oauth_token:ip:${requestIp(c) || "unknown"}`,
    OAUTH_TOKEN_MAX_PER_IP,
    OAUTH_TOKEN_WINDOW,
  );
  if (limited) return limited;

  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();

  let body: Record<string, string>;
  try {
    body = await parseTokenRequestBody(c);
  } catch {
    return oauthJsonError(c, "invalid_request", "Malformed token request body");
  }

  const grantType = (body.grant_type ?? "").trim();
  if (!grantType) return oauthJsonError(c, "invalid_request", "grant_type is required");
  const origin = derivePublicOrigin(c);

  if (grantType === "authorization_code") {
    const code = (body.code ?? "").trim();
    const redirectUri = (body.redirect_uri ?? "").trim();
    const codeVerifier = (body.code_verifier ?? "").trim();
    const clientId = (body.client_id ?? "").trim();
    if (!code || !redirectUri || !codeVerifier || !clientId) {
      return oauthJsonError(c, "invalid_request", "code, redirect_uri, client_id, and code_verifier are required");
    }

    const rec = await consumeAuthCode(redis, code);
    if (!rec) return oauthJsonError(c, "invalid_grant", "Authorization code is invalid, expired, or already used");
    if (!safeEqual(rec.clientId, clientId) || !safeEqual(rec.redirectUri, redirectUri)) {
      return oauthJsonError(c, "invalid_grant", "client_id or redirect_uri does not match authorization code");
    }
    if (!verifyPkceS256(codeVerifier, rec.codeChallenge)) {
      return oauthJsonError(c, "invalid_grant", "PKCE code_verifier verification failed");
    }

    const [row] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, rec.userId)).limit(1);
    if (!row || row.status !== "active") return oauthJsonError(c, "invalid_grant", "User account is not active");
    const user = hydrateAuthUser(row);
    const resource = (body.resource ?? "").trim() || rec.resource || `${origin}/mcp`;

    void recordMcpClientActivity(redis, user.id, {
      client_name: resolveRegisteredClientName(settings.secretKey, rec.clientId) ?? "OAuth MCP Client",
      scope: rec.scope,
      auth_method: "oauth",
      last_used_at: new Date().toISOString(),
      ip_hint: formatIpHint(requestIp(c)),
    }).catch((err) => {
      logServerDiagIfUnexpected("mcp-oauth.recordActivity", err);
    });

    return issueOAuthTokenPair(c, user, { scope: rec.scope, clientId: rec.clientId, resource });
  }

  if (grantType === "refresh_token") {
    const refreshToken = (body.refresh_token ?? "").trim();
    if (!refreshToken) return oauthJsonError(c, "invalid_request", "refresh_token is required");

    let verified;
    try {
      verified = await verifyMcpRefreshToken(refreshToken, c.var.deps);
    } catch {
      return oauthJsonError(c, "invalid_grant", "Refresh token is invalid, expired, or revoked");
    }

    const clientId = (body.client_id ?? "").trim();
    if (clientId && !safeEqual(clientId, verified.clientId)) {
      return oauthJsonError(c, "invalid_grant", "client_id does not match refresh token");
    }

    // Permit down-scoping (mcp:full -> mcp:memory) but never privilege escalation
    const requestedScope = body.scope ? normalizeMcpScope(body.scope) : verified.mcpScope;
    const effectiveScope: McpScope = verified.mcpScope === "mcp:memory" ? "mcp:memory" : requestedScope;
    const resource = (body.resource ?? "").trim() || verified.resource || `${origin}/mcp`;
    return issueOAuthTokenPair(c, verified.user, { scope: effectiveScope, clientId: verified.clientId, resource });
  }

  return oauthJsonError(c, "unsupported_grant_type", `Unsupported grant_type: ${grantType}`);
});
