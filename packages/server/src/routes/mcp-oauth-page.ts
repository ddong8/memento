// Apple-inspired OAuth 2.1 consent & error HTML page rendering for Remote MCP (/oauth/authorize).
import type { Context } from "hono";

import type { UserRow } from "../auth/current-user";
import type { AppEnv } from "../context";
import { createConsentCsrfToken, type McpScope, type VerifiedClientInfo } from "../services/mcp-oauth";

export const CONSENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'";

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function describeRedirectTarget(redirectUri: string): string {
  try {
    const u = new URL(redirectUri);
    return u.protocol === "https:" || u.protocol === "http:" ? u.host : `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return redirectUri;
  }
}

export function htmlResponse(c: Context<AppEnv>, html: string, status: 200 | 400 | 401 | 403 | 429 = 200): Response {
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

export function renderErrorPage(title: string, message: string): string {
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

export interface ConsentPageProps {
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

export function renderConsentPage(props: ConsentPageProps): string {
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

    <p class="footnote">授权后可随时在 Memento 修改密码、退出登录或一键吊销远程 MCP 令牌，所有远程令牌将立即失效。</p>
  </main>
</body>
</html>`;
}

export function buildSwitchAccountUrl(params: {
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

export interface ConsentAuthorizeParams {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: McpScope;
  state: string;
  resource: string;
}

export function renderConsentResponse(
  c: Context<AppEnv>,
  secretKey: string,
  params: ConsentAuthorizeParams,
  client: VerifiedClientInfo,
  opts: {
    status: 200 | 400 | 401 | 403 | 429;
    sessionUser: UserRow | null;
    emailPrefill?: string;
    errorMessage?: string;
  },
): Response {
  const csrfToken = createConsentCsrfToken(secretKey, {
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    state: params.state,
    userId: opts.sessionUser?.id ?? "",
  });
  const html = renderConsentPage({
    clientId: params.clientId,
    clientName: client.clientName,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    scope: params.scope,
    state: params.state,
    resource: params.resource,
    csrfToken,
    sessionUser: opts.sessionUser,
    emailPrefill: opts.emailPrefill,
    errorMessage: opts.errorMessage,
    switchAccountUrl: buildSwitchAccountUrl(params),
  });
  return htmlResponse(c, html, opts.status);
}
