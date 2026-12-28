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
  createConsentCsrfToken,
  createMcpAccessToken,
  createMcpRefreshToken,
  createOAuthSessionToken,
  DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS,
  derivePublicOrigin,
  issueRegisteredClient,
  isValidPkceChallenge,
  MCP_SCOPES,
  normalizeMcpScope,
  OAUTH_SESSION_COOKIE,
  OAUTH_SESSION_TTL_SECONDS,
  storeAuthCode,
  validateRedirectUri,
  verifyConsentCsrfToken,
  verifyMcpRefreshToken,
  verifyOAuthSessionToken,
  verifyPkceS256,
  verifyRegisteredClient,
  type McpScope,
} from "../services/mcp-oauth";
import { safeEqual } from "../utils/common";
import { LOGIN_MAX_PER_ACCOUNT, LOGIN_MAX_PER_IP, LOGIN_WINDOW } from "./auth";

export const OAUTH_REGISTER_MAX_PER_IP = 30;
export const OAUTH_REGISTER_WINDOW = 600;
export const OAUTH_TOKEN_MAX_PER_IP = 120;
export const OAUTH_TOKEN_WINDOW = 600;

const CONSENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'";

function setPublicCors(c: Context<AppEnv>, methods: string): void {
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", methods);
  c.header("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, MCP-Protocol-Version");
  c.header("Access-Control-Max-Age", "600");
}

function isHttpsRequest(c: Context<AppEnv>): boolean {
  const proto = (c.req.header("x-forwarded-proto") ?? "").split(",", 1)[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  return c.req.url.startsWith("https://");
}

function setOAuthSessionCookie(c: Context<AppEnv>, token: string): void {
  const secureFlag = isHttpsRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${OAUTH_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/oauth; Max-Age=${OAUTH_SESSION_TTL_SECONDS}${secureFlag}`,
    { append: true },
  );
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function oauthJsonError(
  c: Context<AppEnv>,
  error: string,
  description: string,
  status: 400 | 401 | 429 = 400,
) {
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

function describeRedirectTarget(redirectUri: string): string {
  try {
    const u = new URL(redirectUri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.host : `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return redirectUri;
  }
}

async function resolveOAuthSessionUser(c: Context<AppEnv>, skipSession = false): Promise<UserRow | null> {
  if (skipSession) return null;
  const cookieHeader = c.req.header("cookie");
  if (!cookieHeader) return null;

  // 1) Dedicated OAuth consent session cookie (Path=/oauth)
  const oauthCookie = readCookieValue(cookieHeader, OAUTH_SESSION_COOKIE);
  if (oauthCookie) {
    const user = await verifyOAuthSessionToken(oauthCookie, c.var.deps);
    if (user) return user;
  }

  // 2) Full-scope Memento session cookie if present
  for (const name of ["memento_token", "dr_token"] as const) {
    const tok = readCookieValue(cookieHeader, name);
    if (!tok) continue;
    try {
      return await userFromToken(c, tok, { allowedScopes: ["full"] });
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 401)) throw err;
    }
  }

  // 3) HttpOnly media ticket cookie if forwarded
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

function htmlResponse(c: Context<AppEnv>, html: string, status: 200 | 400 | 401 | 403 | 429 = 200): Response {
  return c.body(html, status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": CONSENT_CSP,
    "Referrer-Policy": "no-referrer",
  });
}

const BASE_STYLES = `
  :root {
    color-scheme: light dark;
    --bg: #f5f5f7;
    --card: #ffffff;
    --border: rgba(0, 0, 0, 0.08);
    --text: #1d1d1f;
    --muted: #6e6e73;
    --surface: #f5f5f7;
    --accent: #0071e3;
    --accent-hover: #0077ed;
    --danger-bg: rgba(255, 59, 48, 0.1);
    --danger-text: #d70015;
    --shadow: 0 20px 50px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.04);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b0b0d;
      --card: #161618;
      --border: rgba(255, 255, 255, 0.11);
      --text: #f5f5f7;
      --muted: #a1a1a6;
      --surface: #1f1f23;
      --accent: #0a84ff;
      --accent-hover: #409cff;
      --danger-bg: rgba(255, 69, 58, 0.16);
      --danger-text: #ff6961;
      --shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 22px;
    padding: 28px 26px 24px;
    box-shadow: var(--shadow);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 18px;
  }
  .emblem {
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: linear-gradient(135deg, #1d1d1f 0%, #3a3a3c 100%);
    color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 18px;
    letter-spacing: -0.02em;
    flex-shrink: 0;
  }
  @media (prefers-color-scheme: dark) {
    .emblem {
      background: linear-gradient(135deg, #2c2c2e 0%, #48484a 100%);
    }
  }
  h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
  }
  .sub {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--muted);
    line-height: 1.45;
  }
  .client-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 12px 14px;
    margin-bottom: 18px;
  }
  .client-name {
    font-size: 15px;
    font-weight: 600;
    word-break: break-word;
  }
  .client-host {
    margin-top: 3px;
    font-size: 12px;
    color: var(--muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    word-break: break-all;
  }
  .section-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    margin: 0 0 8px;
    letter-spacing: 0.01em;
  }
  .scopes {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 18px;
  }
  .scope-option {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 11px 12px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface);
    cursor: pointer;
  }
  .scope-option input {
    margin-top: 2px;
    accent-color: var(--accent);
  }
  .scope-title {
    font-size: 13.5px;
    font-weight: 600;
    display: block;
  }
  .scope-desc {
    font-size: 12px;
    color: var(--muted);
    display: block;
    margin-top: 2px;
    line-height: 1.4;
  }
  .account-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 11px 14px;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    margin-bottom: 18px;
  }
  .account-info { min-width: 0; }
  .account-name {
    font-size: 13.5px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .account-email {
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .switch-link {
    font-size: 12px;
    color: var(--accent);
    text-decoration: none;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .switch-link:hover { text-decoration: underline; }
  .field { margin-bottom: 12px; }
  .field label {
    display: block;
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    margin-bottom: 5px;
  }
  .field input {
    width: 100%;
    height: 40px;
    padding: 0 12px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 14px;
    outline: none;
  }
  .field input:focus {
    border-color: var(--accent);
  }
  .alert {
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--danger-bg);
    color: var(--danger-text);
    font-size: 13px;
    line-height: 1.4;
    margin-bottom: 14px;
  }
  .actions {
    display: flex;
    gap: 10px;
    margin-top: 20px;
  }
  .btn {
    flex: 1;
    height: 42px;
    border-radius: 12px;
    font-size: 14px;
    font-weight: 600;
    border: none;
    cursor: pointer;
    transition: opacity 0.15s ease, background-color 0.15s ease;
  }
  .btn-primary {
    background: var(--accent);
    color: #ffffff;
  }
  .btn-primary:hover { background: var(--accent-hover); }
  .btn-secondary {
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    flex: 0 0 auto;
    padding: 0 18px;
  }
  .footnote {
    margin-top: 14px;
    font-size: 11.5px;
    color: var(--muted);
    text-align: center;
    line-height: 1.45;
  }
`;

function renderErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} · Memento</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="emblem">M</div>
      <div>
        <h1>${escapeHtml(title)}</h1>
        <p class="sub">Memento Remote MCP OAuth</p>
      </div>
    </div>
    <div class="alert">${escapeHtml(message)}</div>
    <p class="footnote">请返回客户端重试，或检查客户端回调地址配置是否正确。</p>
  </main>
</body>
</html>`;
}

interface ConsentPageProps {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scope: McpScope;
  state: string;
  resource: string;
  csrfToken: string;
  sessionUser: UserRow | null;
  emailPrefill?: string;
  errorMessage?: string;
  switchAccountUrl: string;
}

function renderConsentPage(props: ConsentPageProps): string {
  const fullChecked = props.scope === "mcp:full" ? " checked" : "";
  const memoryChecked = props.scope === "mcp:memory" ? " checked" : "";
  const errorBanner = props.errorMessage
    ? `<div class="alert" role="alert">${escapeHtml(props.errorMessage)}</div>`
    : "";

  const authBlock = props.sessionUser
    ? `<div class="account-pill">
        <div class="account-info">
          <div class="account-name">${escapeHtml(props.sessionUser.name || props.sessionUser.email)}</div>
          <div class="account-email">${escapeHtml(props.sessionUser.email)}</div>
        </div>
        <a class="switch-link" href="${escapeHtml(props.switchAccountUrl)}">切换账号</a>
      </div>`
    : `<div class="field">
        <label for="email">Memento 邮箱</label>
        <input id="email" name="email" type="email" required autocomplete="username" value="${escapeHtml(props.emailPrefill ?? "")}" placeholder="name@example.com" />
      </div>
      <div class="field">
        <label for="password">密码</label>
        <input id="password" name="password" type="password" required autocomplete="current-password" placeholder="请输入 Memento 账号密码" />
      </div>`;

  const submitLabel = props.sessionUser ? "授权并连接" : "登录并授权连接";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权连接 Memento</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <div class="emblem">M</div>
      <div>
        <h1>授权访问 Memento</h1>
        <p class="sub">允许外部 AI 客户端通过 MCP 访问你的个人记忆</p>
      </div>
    </div>

    <div class="client-box">
      <div class="client-name">${escapeHtml(props.clientName)}</div>
      <div class="client-host">回调地址 · ${escapeHtml(describeRedirectTarget(props.redirectUri))}</div>
    </div>

    ${errorBanner}

    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${escapeHtml(props.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(props.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(props.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="state" value="${escapeHtml(props.state)}" />
      <input type="hidden" name="resource" value="${escapeHtml(props.resource)}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(props.csrfToken)}" />

      <p class="section-label">授权权限范围</p>
      <div class="scopes">
        <label class="scope-option">
          <input type="radio" name="scope" value="mcp:full"${fullChecked} />
          <span>
            <span class="scope-title">完整能力（mcp:full）</span>
            <span class="scope-desc">检索与写入记忆、蓝图、知识图谱、待办，以及查看设备状态与调度任务</span>
          </span>
        </label>
        <label class="scope-option">
          <input type="radio" name="scope" value="mcp:memory"${memoryChecked} />
          <span>
            <span class="scope-title">仅记忆（mcp:memory）</span>
            <span class="scope-desc">仅允许检索/写入记忆、归档对话、心领神会与待办，不含远程设备操作</span>
          </span>
        </label>
      </div>

      ${authBlock}

      <div class="actions">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny" formnovalidate>取消</button>
        <button class="btn btn-primary" type="submit" name="decision" value="approve">${submitLabel}</button>
      </div>
    </form>

    <p class="footnote">授权后可随时在 Memento 修改密码或退出登录，所有远程 MCP 令牌将立即失效。</p>
  </main>
</body>
</html>`;
}

function buildSwitchAccountUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: McpScope;
  state: string;
  resource: string;
}): string {
  const qs = new URLSearchParams({
    response_type: "code",
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    code_challenge_method: "S256",
    scope: params.scope,
    prompt: "login",
  });
  if (params.state) qs.set("state", params.state);
  if (params.resource) qs.set("resource", params.resource);
  return `/oauth/authorize?${qs.toString()}`;
}

async function parseTokenRequestBody(c: Context<AppEnv>): Promise<Record<string, string>> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  const out: Record<string, string> = {};
  if (ct.includes("application/json")) {
    const obj = await parseJsonObject(c, { maxBytes: 64 * 1024 });
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") out[k] = v;
    }
  } else {
    const raw = await c.req.text();
    if (Buffer.byteLength(raw, "utf8") > 64 * 1024) {
      throw new HttpError(413, "Request body too large");
    }
    const params = new URLSearchParams(raw);
    for (const [k, v] of params.entries()) {
      if (!(k in out)) out[k] = v;
    }
  }

  // Optional RFC 6749 §2.3.1 client_id via HTTP Basic header when omitted from body
  if (!out.client_id) {
    const auth = c.req.header("authorization") ?? "";
    if (auth.toLowerCase().startsWith("basic ")) {
      try {
        const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon > 0) {
          out.client_id = decodeURIComponent(decoded.slice(0, colon));
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("mcp_oauth.parseBasicClientId", diagErr);
      }
    }
  }
  return out;
}

export const mcpOauthRoutes = new Hono<AppEnv>();

// ---- RFC 9728 Protected Resource Metadata -----------------------------------

const handleProtectedResourceOptions = (c: Context<AppEnv>) => {
  setPublicCors(c, "GET, OPTIONS");
  return c.body(null, 204);
};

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

mcpOauthRoutes.options("/.well-known/oauth-protected-resource", handleProtectedResourceOptions);
mcpOauthRoutes.get("/.well-known/oauth-protected-resource", handleProtectedResource);
mcpOauthRoutes.options("/.well-known/oauth-protected-resource/mcp", handleProtectedResourceOptions);
mcpOauthRoutes.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResource);

// ---- RFC 8414 OAuth Authorization Server Metadata ---------------------------

mcpOauthRoutes.options("/.well-known/oauth-authorization-server", (c) => {
  setPublicCors(c, "GET, OPTIONS");
  return c.body(null, 204);
});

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

mcpOauthRoutes.options("/oauth/register", (c) => {
  setPublicCors(c, "POST, OPTIONS");
  return c.body(null, 204);
});

mcpOauthRoutes.post("/oauth/register", async (c) => {
  setPublicCors(c, "POST, OPTIONS");
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");

  const { settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const ipKey = `mcp_oauth_register:ip:${requestIp(c) || "unknown"}`;
  try {
    await rateLimit.check(redis, ipKey, OAUTH_REGISTER_MAX_PER_IP);
    await rateLimit.hit(redis, ipKey, OAUTH_REGISTER_WINDOW);
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return oauthJsonError(c, "invalid_request", String(err.detail), 429);
    }
    throw err;
  }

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

  const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
  let registered;
  try {
    registered = issueRegisteredClient(settings.secretKey, {
      client_name: clientName,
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
  const responseType = (c.req.query("response_type") ?? "").trim();
  const clientId = (c.req.query("client_id") ?? "").trim();
  const redirectUri = (c.req.query("redirect_uri") ?? "").trim();
  const codeChallenge = (c.req.query("code_challenge") ?? "").trim();
  const codeChallengeMethod = (c.req.query("code_challenge_method") ?? "").trim();
  const state = (c.req.query("state") ?? "").slice(0, 1024);
  const resource = (c.req.query("resource") ?? "").trim().slice(0, 512);
  const scope = normalizeMcpScope(c.req.query("scope"));
  const forceLogin = (c.req.query("prompt") ?? "").trim().toLowerCase() === "login";

  const client = verifyRegisteredClient(settings.secretKey, clientId, redirectUri);
  if (!client) {
    return htmlResponse(c, renderErrorPage("无效的授权请求", "客户端标识或回调地址未通过校验。"), 400);
  }

  if (responseType !== "code") {
    c.header("Cache-Control", "no-store");
    return c.redirect(buildRedirectError(redirectUri, "unsupported_response_type", "response_type must be code", state), 302);
  }

  if (codeChallengeMethod !== "S256" || !isValidPkceChallenge(codeChallenge)) {
    c.header("Cache-Control", "no-store");
    return c.redirect(
      buildRedirectError(redirectUri, "invalid_request", "PKCE S256 code_challenge is required", state),
      302,
    );
  }

  const sessionUser = await resolveOAuthSessionUser(c, forceLogin);
  const csrfToken = createConsentCsrfToken(settings.secretKey, {
    clientId,
    redirectUri,
    codeChallenge,
    state,
    userId: sessionUser?.id ?? "",
  });

  const html = renderConsentPage({
    clientId,
    clientName: client.clientName,
    redirectUri,
    codeChallenge,
    scope,
    state,
    resource,
    csrfToken,
    sessionUser,
    switchAccountUrl: buildSwitchAccountUrl({ clientId, redirectUri, codeChallenge, scope, state, resource }),
  });
  return htmlResponse(c, html, 200);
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

  const field = (name: string): string => {
    const v = form[name];
    return typeof v === "string" ? v : "";
  };

  const responseType = field("response_type").trim();
  const clientId = field("client_id").trim();
  const redirectUri = field("redirect_uri").trim();
  const codeChallenge = field("code_challenge").trim();
  const codeChallengeMethod = field("code_challenge_method").trim();
  const state = field("state").slice(0, 1024);
  const resource = field("resource").trim().slice(0, 512);
  const scope = normalizeMcpScope(field("scope"));
  const decision = field("decision").trim().toLowerCase() || "approve";
  const csrfToken = field("csrf_token").trim();
  const emailRaw = field("email").trim();
  const password = field("password");

  const client = verifyRegisteredClient(settings.secretKey, clientId, redirectUri);
  if (!client) {
    return htmlResponse(c, renderErrorPage("无效的授权请求", "客户端标识或回调地址未通过校验。"), 400);
  }

  if (responseType !== "code") {
    c.header("Cache-Control", "no-store");
    return c.redirect(buildRedirectError(redirectUri, "unsupported_response_type", "response_type must be code", state), 302);
  }

  if (codeChallengeMethod !== "S256" || !isValidPkceChallenge(codeChallenge)) {
    c.header("Cache-Control", "no-store");
    return c.redirect(
      buildRedirectError(redirectUri, "invalid_request", "PKCE S256 code_challenge is required", state),
      302,
    );
  }

  const sessionUser = await resolveOAuthSessionUser(c);
  const usingPasswordForm = emailRaw.length > 0 || password.length > 0 || !sessionUser;

  const rerender = (status: 400 | 401 | 403 | 429, errorMessage: string, activeSessionUser: UserRow | null) => {
    const freshCsrf = createConsentCsrfToken(settings.secretKey, {
      clientId,
      redirectUri,
      codeChallenge,
      state,
      userId: activeSessionUser?.id ?? "",
    });
    return htmlResponse(
      c,
      renderConsentPage({
        clientId,
        clientName: client.clientName,
        redirectUri,
        codeChallenge,
        scope,
        state,
        resource,
        csrfToken: freshCsrf,
        sessionUser: activeSessionUser,
        emailPrefill: emailRaw,
        errorMessage,
        switchAccountUrl: buildSwitchAccountUrl({ clientId, redirectUri, codeChallenge, scope, state, resource }),
      }),
      status,
    );
  };

  const csrfExpectedUserId = usingPasswordForm ? "" : (sessionUser?.id ?? "");
  const csrfValid =
    verifyConsentCsrfToken(settings.secretKey, csrfToken, {
      clientId,
      redirectUri,
      codeChallenge,
      state,
      userId: csrfExpectedUserId,
    }) ||
    (decision === "deny" &&
      verifyConsentCsrfToken(settings.secretKey, csrfToken, {
        clientId,
        redirectUri,
        codeChallenge,
        state,
        userId: sessionUser?.id ?? "",
      }));

  if (!csrfValid) {
    return rerender(400, "授权会话已过期，请重新确认。", usingPasswordForm ? null : sessionUser);
  }

  if (decision === "deny") {
    c.header("Cache-Control", "no-store");
    return c.redirect(buildRedirectError(redirectUri, "access_denied", "User denied the authorization request", state), 302);
  }

  let authenticatedUser: UserRow;
  if (!usingPasswordForm && sessionUser) {
    authenticatedUser = sessionUser;
  } else {
    if (!emailRaw || !password) {
      return rerender(400, "请输入 Memento 邮箱和密码。", null);
    }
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
    if (row.status !== "active") {
      return rerender(403, "账号尚未启用或已被停用。", null);
    }
    if (!settings.passwordLogin && row.role !== "owner") {
      return rerender(403, "请使用企业账号登录。", null);
    }

    await rateLimit.reset(redis, accountKey);
    await record(db, row, "auth.login", auditRequest(c), { detail: { via: "mcp_oauth" } });
    authenticatedUser = hydrateAuthUser(row);
    const sessionToken = await createOAuthSessionToken(authenticatedUser, settings);
    setOAuthSessionCookie(c, sessionToken);
  }

  const code = await storeAuthCode(redis, {
    userId: authenticatedUser.id,
    clientId,
    redirectUri,
    codeChallenge,
    codeChallengeMethod: "S256",
    scope,
    resource: resource || undefined,
  });

  await record(db, authenticatedUser, "auth.mcp_oauth_authorize", auditRequest(c), {
    detail: { client_id: clientId, scope },
  });

  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.redirect(target.toString(), 302);
});

// ---- OAuth 2.1 Token Endpoint (POST /oauth/token) ---------------------------

mcpOauthRoutes.options("/oauth/token", (c) => {
  setPublicCors(c, "POST, OPTIONS");
  return c.body(null, 204);
});

mcpOauthRoutes.post("/oauth/token", async (c) => {
  setPublicCors(c, "POST, OPTIONS");
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");

  const { settings, db } = c.var.deps;
  const redis = c.var.deps.redis();

  const ipKey = `mcp_oauth_token:ip:${requestIp(c) || "unknown"}`;
  try {
    await rateLimit.check(redis, ipKey, OAUTH_TOKEN_MAX_PER_IP);
    await rateLimit.hit(redis, ipKey, OAUTH_TOKEN_WINDOW);
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return oauthJsonError(c, "invalid_request", String(err.detail), 429);
    }
    throw err;
  }

  let body: Record<string, string>;
  try {
    body = await parseTokenRequestBody(c);
  } catch {
    return oauthJsonError(c, "invalid_request", "Malformed token request body");
  }

  const grantType = (body.grant_type ?? "").trim();
  if (!grantType) {
    return oauthJsonError(c, "invalid_request", "grant_type is required");
  }

  const origin = derivePublicOrigin(c);

  if (grantType === "authorization_code") {
    const code = (body.code ?? "").trim();
    const redirectUri = (body.redirect_uri ?? "").trim();
    const codeVerifier = (body.code_verifier ?? "").trim();
    const clientId = (body.client_id ?? "").trim();

    if (!code || !redirectUri || !codeVerifier || !clientId) {
      return oauthJsonError(
        c,
        "invalid_request",
        "code, redirect_uri, client_id, and code_verifier are required",
      );
    }

    const rec = await consumeAuthCode(redis, code);
    if (!rec) {
      return oauthJsonError(c, "invalid_grant", "Authorization code is invalid, expired, or already used");
    }
    if (!safeEqual(rec.clientId, clientId) || !safeEqual(rec.redirectUri, redirectUri)) {
      return oauthJsonError(c, "invalid_grant", "client_id or redirect_uri does not match authorization code");
    }
    if (!verifyPkceS256(codeVerifier, rec.codeChallenge)) {
      return oauthJsonError(c, "invalid_grant", "PKCE code_verifier verification failed");
    }

    const [row] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, rec.userId)).limit(1);
    if (!row || row.status !== "active") {
      return oauthJsonError(c, "invalid_grant", "User account is not active");
    }
    const user = hydrateAuthUser(row);
    const resource = (body.resource ?? "").trim() || rec.resource || `${origin}/mcp`;

    const [access, refreshToken] = await Promise.all([
      createMcpAccessToken(user, settings, {
        scope: rec.scope,
        clientId: rec.clientId,
        resource,
        expiresInSeconds: DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS,
      }),
      createMcpRefreshToken(user, settings, {
        scope: rec.scope,
        clientId: rec.clientId,
        resource,
      }),
    ]);

    return c.json({
      access_token: access.token,
      token_type: "Bearer",
      expires_in: access.expiresIn,
      refresh_token: refreshToken,
      scope: rec.scope,
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = (body.refresh_token ?? "").trim();
    if (!refreshToken) {
      return oauthJsonError(c, "invalid_request", "refresh_token is required");
    }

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

    const [access, nextRefresh] = await Promise.all([
      createMcpAccessToken(verified.user, settings, {
        scope: effectiveScope,
        clientId: verified.clientId,
        resource,
        expiresInSeconds: DEFAULT_MCP_OAUTH_ACCESS_TTL_SECONDS,
      }),
      createMcpRefreshToken(verified.user, settings, {
        scope: effectiveScope,
        clientId: verified.clientId,
        resource,
      }),
    ]);

    return c.json({
      access_token: access.token,
      token_type: "Bearer",
      expires_in: access.expiresIn,
      refresh_token: nextRefresh,
      scope: effectiveScope,
    });
  }

  return oauthJsonError(c, "unsupported_grant_type", `Unsupported grant_type: ${grantType}`);
});
