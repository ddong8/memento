// Comprehensive unit & end-to-end tests for Remote Streamable HTTP MCP (/mcp),
// OAuth 2.1 (PKCE S256), RFC 9728 / RFC 8414 discovery, RFC 7591 stateless DCR,
// and personal MCP Bearer tokens (POST /api/auth/mcp-token).
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import {
  bumpUserTokenVersion,
  clearAuthUserCacheForTests,
  clearTokenVersionCacheForTests,
} from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { hashPassword } from "../src/auth/password";
import { l1ClearForTests } from "../src/cache";
import { loadSettings } from "../src/config";
import type { Deps } from "../src/context";
import { todos, users } from "../src/db/pulled/schema";
import { resetLocalForTests } from "../src/rate-limit";
import {
  clearMcpActivityForTests,
  clearOAuthCodesForTests,
  consumeAuthCode,
  issueRegisteredClient,
  listMcpClientActivity,
  readUserMcpRevokedAt,
  readUserMcpTokenVersion,
  recordMcpClientActivity,
  storeAuthCode,
  validateRedirectUri,
  verifyRegisteredClient,
} from "../src/services/mcp-oauth";
import { addUser, setupApp, TEST_DB } from "./helpers";

function makePkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

function extractHiddenInput(html: string, name: string): string {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`, "i");
  const m = re.exec(html);
  if (!m?.[1]) throw new Error(`Missing hidden input ${name}`);
  return m[1]
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

interface MockUserRecord {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  collectorToken: string;
  hashedPassword: string;
  avatarUrl: string | null;
  tokenVersion: number;
  proactiveSettings: Record<string, unknown>;
  llmSettings: Record<string, unknown>;
  collectSettings: Record<string, unknown>;
  pluginSettings: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface MockTodoRecord {
  id: string;
  userId: string;
  title: string;
  detail: string | null;
  project: string | null;
  status: string;
  dueAt: string | null;
  source: string;
  evidence: string | null;
  closeEvidence: string | null;
  sourceDocId: string | null;
  createdAt: string;
  closedAt: string | null;
}

function createMockEnv(user: MockUserRecord, openTodoRows: MockTodoRecord[], envOverrides: Record<string, string> = {}) {
  const settings = loadSettings({
    MEMENTO_DEBUG: "1",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_SECRET_KEY: "remote-mcp-test-secret-key-0123456789abcdef",
    MEMENTO_COLLECTOR_TOKEN: "global-collector-secret",
    MEMENTO_BUILD_SHA: "mcp-test",
    ...envOverrides,
  });

  const auditEvents: { action?: string; detail?: unknown }[] = [];

  const fakeDb = {
    execute: async () => [{ "?column?": 1 }],
    select: (cols?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const isUsers = table === users;
        const isTodos = table === todos;
        const isTodoCounts = isTodos && Boolean(cols && "open" in cols && "overdue" in cols);

        const resolveRows = (limitArg?: number) => {
          if (isUsers) return [user];
          if (isTodoCounts) {
            return [
              {
                open: openTodoRows.length,
                overdue: 0,
                done: 0,
                added: openTodoRows.length,
              },
            ];
          }
          if (isTodos) {
            // openTodos calls limit(200), closedTodos calls limit(50)
            return limitArg === 50 ? [] : openTodoRows;
          }
          return [];
        };

        const chain = {
          where: () => chain,
          orderBy: () => chain,
          limit: async (n?: number) => resolveRows(n),
          then: (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
            Promise.resolve(resolveRows()).then(resolve, reject),
        };
        return chain;
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            if (table === users && values && "proactiveSettings" in values) {
              const prev = readUserMcpTokenVersion(user);
              const revokedAt =
                typeof values.updatedAt === "string" ? values.updatedAt : new Date().toISOString();
              user.proactiveSettings = {
                ...(user.proactiveSettings ?? {}),
                mcp_token_version: prev + 1,
                mcp_revoked_at: revokedAt,
              };
              user.updatedAt = revokedAt;
              return [{ proactiveSettings: user.proactiveSettings }];
            }
            return [];
          },
        }),
      }),
    }),
    insert: () => ({
      values: (row?: Record<string, unknown>) => {
        if (row && typeof row.action === "string") {
          auditEvents.push({ action: row.action, detail: row.detail });
        }
        return {
          returning: async () => [],
          then: (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
            Promise.resolve([]).then(resolve, reject),
        };
      },
    }),
  } as unknown as Deps["db"];

  const app = createApp({ settings, db: fakeDb, redis: () => null });
  return { app, settings, db: fakeDb, auditEvents };
}

describe("Remote Streamable HTTP MCP & OAuth 2.1", () => {
  let user: MockUserRecord;
  let openTodoRows: MockTodoRecord[];
  let app: ReturnType<typeof createApp>;
  let settings: ReturnType<typeof loadSettings>;
  let auditEvents: { action?: string; detail?: unknown }[];
  let passwordHash: string;

  beforeAll(async () => {
    passwordHash = await hashPassword("secret-pass-123");
  });

  beforeEach(() => {
    resetLocalForTests();
    l1ClearForTests();
    clearAuthUserCacheForTests();
    clearTokenVersionCacheForTests();
    clearOAuthCodesForTests();
    clearMcpActivityForTests();

    const nowIso = new Date().toISOString();
    user = {
      id: "11111111-2222-4333-8444-555555555555",
      email: "alice@example.com",
      name: "Alice",
      role: "owner",
      status: "active",
      collectorToken: "collector-token-alice-abcdef0123456789",
      hashedPassword: passwordHash,
      avatarUrl: null,
      tokenVersion: 1,
      proactiveSettings: {},
      llmSettings: {},
      collectSettings: {},
      pluginSettings: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    openTodoRows = [
      {
        id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        userId: user.id,
        title: "Verify remote MCP OAuth deployment",
        detail: "Test Claude & Gemini connectors",
        project: "memento",
        status: "open",
        dueAt: null,
        source: "mcp",
        evidence: null,
        closeEvidence: null,
        sourceDocId: null,
        createdAt: nowIso,
        closedAt: null,
      },
    ];
    ({ app, settings, auditEvents } = createMockEnv(user, openTodoRows));
  });

  // ---- Discovery Metadata (RFC 9728 & RFC 8414) -----------------------------

  it("serves RFC 9728 protected resource metadata and RFC 8414 server metadata with CORS", async () => {
    const r1 = await app.request("http://internal:8000/.well-known/oauth-protected-resource", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mem.ihasy.com",
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("access-control-allow-origin")).toBe("*");
    expect(r1.headers.get("access-control-allow-credentials")).toBeNull();
    expect(await r1.json()).toEqual({
      resource: "https://mem.ihasy.com/mcp",
      authorization_servers: ["https://mem.ihasy.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:memory", "mcp:full"],
    });

    const r2 = await app.request("http://internal:8000/.well-known/oauth-protected-resource/mcp", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mem.ihasy.com",
      },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("access-control-allow-origin")).toBe("*");
    expect(await r2.json()).toEqual({
      resource: "https://mem.ihasy.com/mcp",
      authorization_servers: ["https://mem.ihasy.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:memory", "mcp:full"],
    });

    const r3 = await app.request("http://internal:8000/.well-known/oauth-authorization-server", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mem.ihasy.com",
      },
    });
    expect(r3.status).toBe(200);
    expect(r3.headers.get("access-control-allow-origin")).toBe("*");
    expect(await r3.json()).toEqual({
      issuer: "https://mem.ihasy.com",
      authorization_endpoint: "https://mem.ihasy.com/oauth/authorize",
      token_endpoint: "https://mem.ihasy.com/oauth/token",
      registration_endpoint: "https://mem.ihasy.com/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:memory", "mcp:full"],
    });

    // Rejects spoofed/malformed forwarded headers and falls back cleanly to request URL origin
    const spoofed = await app.request("https://safe.example.com/.well-known/oauth-protected-resource", {
      headers: {
        "x-forwarded-proto": "javascript",
        "x-forwarded-host": "evil.com/path",
      },
    });
    expect((await spoofed.json()) as Record<string, unknown>).toMatchObject({
      resource: "https://safe.example.com/mcp",
      authorization_servers: ["https://safe.example.com"],
    });

    // Configured MEMENTO_PUBLIC_URL takes precedence over forwarded headers
    const pubEnv = createMockEnv(user, openTodoRows, { MEMENTO_PUBLIC_URL: "https://public.memento.test/" });
    const pubRes = await pubEnv.app.request("http://localhost:8000/.well-known/oauth-protected-resource", {
      headers: { "x-forwarded-proto": "http", "x-forwarded-host": "spoof.example" },
    });
    expect((await pubRes.json()) as Record<string, unknown>).toMatchObject({
      resource: "https://public.memento.test/mcp",
      authorization_servers: ["https://public.memento.test"],
    });
  });

  // ---- Dynamic Client Registration (RFC 7591) -------------------------------

  it("registers valid https, loopback, and native desktop redirect URIs and rejects unsafe ones", async () => {
    const validUris = [
      "https://claude.ai/api/mcp/auth_callback",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "http://localhost:3333/callback",
      "http://127.0.0.1:8080/cb",
      "http://[::1]:9000/cb",
      "claude://oauth/callback",
      "chatgpt://oauth/callback",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "vscode://vscode.mcp/auth",
      "gemini://oauth/callback",
    ];
    for (const uri of validUris) {
      expect(validateRedirectUri(uri)).toBe(true);
    }

    const res = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Desktop",
        redirect_uris: validUris,
      }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await res.json()) as {
      client_id: string;
      client_name: string;
      redirect_uris: string[];
      token_endpoint_auth_method: string;
      client_id_issued_at: number;
    };
    expect(body.client_id.startsWith("mcpc_")).toBe(true);
    expect(body.client_name).toBe("Claude Desktop");
    expect(body.redirect_uris).toEqual(validUris);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.client_id_issued_at).toBeGreaterThan(0);

    // Exact redirect_uri match passes; unregistered redirect_uri fails
    expect(verifyRegisteredClient(settings.secretKey, body.client_id, "https://claude.ai/api/mcp/auth_callback")).toBeTruthy();
    expect(verifyRegisteredClient(settings.secretKey, body.client_id, "https://claude.ai/other")).toBeNull();

    // MCP Client ID Metadata Documents: same-origin https:// allowed, cross-origin rejected
    expect(
      verifyRegisteredClient(
        settings.secretKey,
        "https://connector.example.com/oauth/client.json",
        "https://connector.example.com/oauth/callback",
      ),
    ).toMatchObject({ clientName: "connector.example.com", mode: "client_id_metadata" });
    expect(
      verifyRegisteredClient(
        settings.secretKey,
        "https://connector.example.com/oauth/client.json",
        "https://evil.example.com/oauth/callback",
      ),
    ).toBeNull();

    // Unsafe redirect URIs rejected with 400 invalid_redirect_uri
    const invalidUris = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://evil.example.com/callback",
      "http://localhost.evil.com/callback",
      "https://*.example.com/callback",
      "https://example.com/callback#fragment",
      "https://user:pass@example.com/callback",
      "ftp://example.com/cb",
      "claude://",
    ];
    for (const badUri of invalidUris) {
      expect(validateRedirectUri(badUri)).toBe(false);
      const badRes = await app.request("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Bad", redirect_uris: [badUri] }),
      });
      expect(badRes.status).toBe(400);
      const errBody = (await badRes.json()) as { error: string };
      expect(errBody.error).toBe("invalid_redirect_uri");
    }
  });

  // ---- End-to-End OAuth 2.1 Authorization Code + PKCE S256 + Revocation -----

  it("completes full OAuth 2.1 PKCE flow, rejects code replay & bad verifier, refreshes, and revokes on tokenVersion bump", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const regRes = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: 'Claude <script>"Connector"</script>',
        redirect_uris: [redirectUri],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // 1) GET /oauth/authorize renders escaped HTML with strict security headers
    const pkce1 = makePkcePair();
    const state = "state-xyz-123";
    const authorizeUrl = `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: pkce1.challenge,
      code_challenge_method: "S256",
      scope: "mcp:full",
      state,
    }).toString()}`;

    const getRes = await app.request(authorizeUrl);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("x-frame-options")).toBe("DENY");
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(getRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    );
    const html = await getRes.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    const csrf1 = extractHiddenInput(html, "csrf_token");

    // 2) Deny redirects back with error=access_denied
    const denyRes = await app.request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkce1.challenge,
        code_challenge_method: "S256",
        state,
        scope: "mcp:full",
        csrf_token: csrf1,
        decision: "deny",
      }).toString(),
    });
    expect(denyRes.status).toBe(302);
    const denyLoc = new URL(denyRes.headers.get("location")!);
    expect(denyLoc.origin + denyLoc.pathname).toBe(redirectUri);
    expect(denyLoc.searchParams.get("error")).toBe("access_denied");
    expect(denyLoc.searchParams.get("state")).toBe(state);

    // 3) Wrong password returns 401 consent page without redirecting
    const badPwRes = await app.request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkce1.challenge,
        code_challenge_method: "S256",
        state,
        scope: "mcp:full",
        csrf_token: csrf1,
        decision: "approve",
        email: "alice@example.com",
        password: "wrong-password",
      }).toString(),
    });
    expect(badPwRes.status).toBe(401);
    expect(await badPwRes.text()).toContain("邮箱或密码不正确");

    // 4) Correct email + password approves, issues code, and sets OAuth session cookie
    const approveRes = await app.request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkce1.challenge,
        code_challenge_method: "S256",
        state,
        scope: "mcp:full",
        csrf_token: csrf1,
        decision: "approve",
        email: "alice@example.com",
        password: "secret-pass-123",
      }).toString(),
    });
    expect(approveRes.status).toBe(302);
    const approveLoc = new URL(approveRes.headers.get("location")!);
    const authCode1 = approveLoc.searchParams.get("code")!;
    expect(authCode1).toBeTruthy();
    expect(approveLoc.searchParams.get("state")).toBe(state);
    const setCookieHeader = approveRes.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("memento_oauth_session=");
    const sessionCookiePair = setCookieHeader.split(";")[0]!;

    // 5) Bad code_verifier is rejected AND burns the single-use code
    const badVerifierRes = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode1,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: "wrong-verifier-that-is-still-43-characters-long-0000",
      }).toString(),
    });
    expect(badVerifierRes.status).toBe(400);
    expect(badVerifierRes.headers.get("cache-control")).toBe("no-store");
    expect((await badVerifierRes.json()) as Record<string, unknown>).toMatchObject({ error: "invalid_grant" });

    // Replaying authCode1 even with the real verifier now fails (burned on first attempt)
    const replayAfterBad = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode1,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: pkce1.verifier,
      }).toString(),
    });
    expect(replayAfterBad.status).toBe(400);
    expect((await replayAfterBad.json()) as Record<string, unknown>).toMatchObject({ error: "invalid_grant" });

    // 6) One-click approval using the OAuth session cookie (no password needed!)
    const pkce2 = makePkcePair();
    const getWithCookie = await app.request(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkce2.challenge,
        code_challenge_method: "S256",
        scope: "mcp:full",
        state: "st-2",
      }).toString()}`,
      { headers: { cookie: sessionCookiePair } },
    );
    expect(getWithCookie.status).toBe(200);
    const cookieHtml = await getWithCookie.text();
    expect(cookieHtml).toContain("alice@example.com");
    expect(cookieHtml).toContain("授权并连接");
    const csrf2 = extractHiddenInput(cookieHtml, "csrf_token");

    const oneClickApprove = await app.request("/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: sessionCookiePair,
      },
      body: new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkce2.challenge,
        code_challenge_method: "S256",
        state: "st-2",
        scope: "mcp:full",
        csrf_token: csrf2,
        decision: "approve",
      }).toString(),
    });
    expect(oneClickApprove.status).toBe(302);
    const authCode2 = new URL(oneClickApprove.headers.get("location")!).searchParams.get("code")!;
    expect(authCode2).toBeTruthy();

    // 7) Exchange authCode2 with valid PKCE verifier -> access_token + refresh_token
    const tokenRes = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode2,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: pkce2.verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get("cache-control")).toBe("no-store");
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
      scope: string;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toBe("mcp:full");
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    // Replaying authCode2 is rejected
    const replayRes = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: authCode2,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: pkce2.verifier,
      }),
    });
    expect(replayRes.status).toBe(400);
    expect((await replayRes.json()) as Record<string, unknown>).toMatchObject({ error: "invalid_grant" });

    // 8) refresh_token grant works (also supports JSON body & down-scoping)
    const refreshRes = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        scope: "mcp:memory",
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    expect(refreshed.scope).toBe("mcp:memory");
    expect(refreshed.access_token).toBeTruthy();

    // Attempting to escalate mcp:memory refresh token back to mcp:full stays at mcp:memory
    const noEscalation = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshed.refresh_token,
        client_id: clientId,
        scope: "mcp:full",
      }),
    });
    expect(noEscalation.status).toBe(200);
    expect(((await noEscalation.json()) as { scope: string }).scope).toBe("mcp:memory");

    // 9) Bumping user.tokenVersion IMMEDIATELY revokes BOTH access_token and refresh_token!
    user.tokenVersion += 1;

    const revokedMcp = await app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    expect(revokedMcp.status).toBe(401);
    expect(revokedMcp.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp");

    const revokedRefresh = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    expect(revokedRefresh.status).toBe(400);
    expect((await revokedRefresh.json()) as Record<string, unknown>).toMatchObject({ error: "invalid_grant" });
  });

  // ---- Personal MCP Bearer Token (POST /api/auth/mcp-token) -----------------

  it("mints personal MCP Bearer tokens via POST /api/auth/mcp-token that work on /mcp", async () => {
    const unauth = await app.request("/api/auth/mcp-token", { method: "POST" });
    expect(unauth.status).toBe(401);

    const jwt = await createAccessToken(user.id, user.role, settings.secretKey, 60, settings.algorithm, {
      tokenVersion: user.tokenVersion,
    });

    const fullRes = await app.request("https://mem.ihasy.com/api/auth/mcp-token", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "mcp:full", expires_days: 999 }),
    });
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
      expires_in: number;
      expires_at: number;
      mcp_url: string;
    };
    expect(fullBody.token_type).toBe("Bearer");
    expect(fullBody.scope).toBe("mcp:full");
    expect(fullBody.expires_in).toBe(365 * 86400); // clamped to max 365 days
    expect(fullBody.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(fullBody.mcp_url).toBe("https://mem.ihasy.com/mcp");

    // Verify minted token works on POST /mcp
    const initRes = await app.request("https://mem.ihasy.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${fullBody.access_token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "curl-test", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe("Memento");
  });

  // ---- Streamable HTTP /mcp Protocol, Scopes & In-Process Tool Execution ----

  it("returns 401 with RFC 9728 WWW-Authenticate on unauthenticated POST /mcp, 405 on GET, 204 on DELETE/OPTIONS", async () => {
    const unauth = await app.request("https://mem.ihasy.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("access-control-allow-origin")).toBe("*");
    expect(unauth.headers.get("www-authenticate")).toBe(
      'Bearer realm="Memento MCP", resource_metadata="https://mem.ihasy.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"',
    );

    const getRes = await app.request("https://mem.ihasy.com/mcp", { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST, DELETE, OPTIONS");

    const delRes = await app.request("https://mem.ihasy.com/mcp", { method: "DELETE" });
    expect(delRes.status).toBe(204);

    const optRes = await app.request("https://mem.ihasy.com/mcp", {
      method: "OPTIONS",
      headers: { origin: "https://claude.ai" },
    });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(optRes.headers.get("access-control-allow-credentials")).toBeNull();
    expect(optRes.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("enforces mcp:memory vs mcp:full toolsets and executes real in-process Hono tools via POST /mcp", async () => {
    const jwt = await createAccessToken(user.id, user.role, settings.secretKey, 60, settings.algorithm, {
      tokenVersion: user.tokenVersion,
    });

    const mintToken = async (scope: "mcp:memory" | "mcp:full") => {
      const r = await app.request("/api/auth/mcp-token", {
        method: "POST",
        headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
        body: JSON.stringify({ scope }),
      });
      return ((await r.json()) as { access_token: string }).access_token;
    };

    const mcpPost = (token: string, body: Record<string, unknown>, path = "/mcp", accept = "application/json") =>
      app.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept,
        },
        body: JSON.stringify(body),
      });

    const memoryToken = await mintToken("mcp:memory");
    const fullToken = await mintToken("mcp:full");

    // 1) initialize works with both strict Accept and plain Accept: application/json
    const initResp = await mcpPost(
      fullToken,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "claude", version: "1.0.0" },
        },
      },
      "/mcp",
      "application/json, text/event-stream",
    );
    expect(initResp.status).toBe(200);
    expect(initResp.headers.get("content-type")).toContain("application/json");
    const initData = (await initResp.json()) as { result: { serverInfo: { name: string }; capabilities: { tools: unknown } } };
    expect(initData.result.serverInfo.name).toBe("Memento");
    expect(initData.result.capabilities.tools).toBeDefined();

    // 2) tools/list with mcp:memory omits task_start / device_list / plan_create while keeping memory_archive_chat
    const memListRes = await mcpPost(memoryToken, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(memListRes.status).toBe(200);
    const memTools = (((await memListRes.json()) as { result: { tools: { name: string }[] } }).result.tools).map(
      (t) => t.name,
    );
    expect(memTools).toContain("memory_search");
    expect(memTools).toContain("memory_archive_chat");
    expect(memTools).toContain("mind_resonance");
    expect(memTools).toContain("todo_list");
    expect(memTools).not.toContain("task_start");
    expect(memTools).not.toContain("device_list");
    expect(memTools).not.toContain("plan_create");
    expect(memTools).toHaveLength(19);

    // ?toolsets=tasks on mcp:memory MUST NOT escalate
    const noEscRes = await mcpPost(
      memoryToken,
      { jsonrpc: "2.0", id: 21, method: "tools/list", params: {} },
      "/mcp?toolsets=memory,tasks",
    );
    const noEscTools = (((await noEscRes.json()) as { result: { tools: { name: string }[] } }).result.tools).map(
      (t) => t.name,
    );
    expect(noEscTools).toContain("memory_search");
    expect(noEscTools).not.toContain("task_start");

    // 3) tools/list with mcp:full includes all 29 tools including memory_archive_chat, task_start, device_list
    const fullListRes = await mcpPost(fullToken, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    expect(fullListRes.status).toBe(200);
    const fullTools = (((await fullListRes.json()) as { result: { tools: { name: string }[] } }).result.tools).map(
      (t) => t.name,
    );
    expect(fullTools).toHaveLength(29);
    expect(fullTools).toContain("memory_archive_chat");
    expect(fullTools).toContain("task_start");
    expect(fullTools).toContain("device_list");
    expect(fullTools).toContain("plan_create");

    // 4) tools/call executes real in-process Hono route (GET /api/auth/me -> GET /api/todos)
    const callRes = await mcpPost(memoryToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "todo_list", arguments: {} },
    });
    expect(callRes.status).toBe(200);
    const callJson = (await callRes.json()) as {
      result: { isError?: boolean; content: { type: string; text: string }[] };
    };
    expect(callJson.result.isError).not.toBe(true);
    expect(callJson.result.content[0]?.text).toContain("Verify remote MCP OAuth deployment");

    // 5) Fallback auth: collectorToken also works as Bearer token on POST /mcp
    const collectorCall = await mcpPost(user.collectorToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "todo_list", arguments: {} },
    });
    expect(collectorCall.status).toBe(200);
    const collectorJson = (await collectorCall.json()) as {
      result: { isError?: boolean; content: { type: string; text: string }[] };
    };
    expect(collectorJson.result.isError).not.toBe(true);
    expect(collectorJson.result.content[0]?.text).toContain("Verify remote MCP OAuth deployment");
  });

  it("verifies stateless DCR client_id across instances using only secretKey", () => {
    const reg = issueRegisteredClient(settings.secretKey, {
      client_name: "Gemini Web",
      redirect_uris: ["https://gemini.google.com/oauth/callback"],
    });
    expect(reg.client_id.startsWith("mcpc_")).toBe(true);
    expect(
      verifyRegisteredClient(settings.secretKey, reg.client_id, "https://gemini.google.com/oauth/callback"),
    ).toMatchObject({ clientName: "Gemini Web", mode: "dcr" });
    expect(
      verifyRegisteredClient("different-secret", reg.client_id, "https://gemini.google.com/oauth/callback"),
    ).toBeNull();
  });

  it("enforces domain separation, rejects invalid authorize/token params, handles 202 notifications, and uses atomic Redis GETDEL", async () => {
    const jwt = await createAccessToken(user.id, user.role, settings.secretKey, 60, settings.algorithm, {
      tokenVersion: user.tokenVersion,
    });
    const tokRes = await app.request("/api/auth/mcp-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "mcp:full" }),
    });
    const { access_token: mcpToken } = (await tokRes.json()) as { access_token: string };

    // Domain-separated MCP access token MUST be rejected by standard /api/auth/me and /api/admin/*
    const apiMe = await app.request("/api/auth/me", {
      headers: { authorization: `Bearer ${mcpToken}` },
    });
    expect(apiMe.status).toBe(401);

    // JSON-RPC notification (notifications/initialized) returns 202 with CORS headers
    const notifRes = await app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifRes.status).toBe(202);
    expect(notifRes.headers.get("access-control-allow-origin")).toBe("*");

    // Invalid client_id / redirect_uri on /oauth/authorize returns 400 (NEVER redirects!)
    const badClient = await app.request(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: "mcpc_tampered.sig",
        redirect_uri: "https://evil.example.com/cb",
        code_challenge: makePkcePair().challenge,
        code_challenge_method: "S256",
      }).toString()}`,
    );
    expect(badClient.status).toBe(400);
    expect(badClient.headers.get("location")).toBeNull();

    // Valid client with plain PKCE method redirects with invalid_request
    const reg = issueRegisteredClient(settings.secretKey, {
      client_name: "PKCE Test",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    });
    const plainPkce = await app.request(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: reg.client_id,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_challenge: makePkcePair().challenge,
        code_challenge_method: "plain",
        state: "s1",
      }).toString()}`,
    );
    expect(plainPkce.status).toBe(302);
    const plainLoc = new URL(plainPkce.headers.get("location")!);
    expect(plainLoc.searchParams.get("error")).toBe("invalid_request");
    expect(plainLoc.searchParams.get("state")).toBe("s1");

    // Unsupported & missing grant_type on /oauth/token
    const missingGrant = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missingGrant.status).toBe(400);
    expect((await missingGrant.json()) as Record<string, unknown>).toMatchObject({ error: "invalid_request" });

    const badGrant = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    expect(badGrant.status).toBe(400);
    expect((await badGrant.json()) as Record<string, unknown>).toMatchObject({ error: "unsupported_grant_type" });

    // Redis single-use auth code storage with atomic GETDEL
    const kv = new Map<string, string>();
    const fakeRedis = {
      set: async (key: string, val: string) => {
        kv.set(key, val);
        return "OK";
      },
      getdel: async (key: string) => {
        const val = kv.get(key) ?? null;
        kv.delete(key);
        return val;
      },
    } as unknown as NonNullable<ReturnType<Deps["redis"]>>;

    const code = await storeAuthCode(fakeRedis, {
      userId: user.id,
      clientId: reg.client_id,
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      codeChallenge: makePkcePair().challenge,
      codeChallengeMethod: "S256",
      scope: "mcp:memory",
    });
    expect(kv.size).toBe(1);
    const first = await consumeAuthCode(fakeRedis, code);
    expect(first?.userId).toBe(user.id);
    expect(first?.scope).toBe("mcp:memory");
    expect(kv.size).toBe(0);
    const second = await consumeAuthCode(fakeRedis, code);
    expect(second).toBeNull();
  });

  // ---- Independent MCP Revocation, Status, Activity Log & Modularity --------

  it("revokes all OAuth & personal MCP tokens independently without bumping tokenVersion or invalidating session JWTs", async () => {
    // Unauthenticated requests are rejected
    expect((await app.request("/api/auth/mcp-revoke", { method: "POST" })).status).toBe(401);
    expect((await app.request("/api/auth/mcp-status")).status).toBe(401);

    const sessionJwt = await createAccessToken(user.id, user.role, settings.secretKey, 60, settings.algorithm, {
      tokenVersion: user.tokenVersion,
    });

    // 1) Mint a personal MCP Bearer token (v1)
    const personalRes1 = await app.request("https://mem.ihasy.com/api/auth/mcp-token", {
      method: "POST",
      headers: { authorization: `Bearer ${sessionJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "mcp:full" }),
    });
    expect(personalRes1.status).toBe(200);
    const personalToken1 = ((await personalRes1.json()) as { access_token: string }).access_token;

    // 2) Complete OAuth 2.1 flow to get an OAuth access_token + refresh_token (v1)
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const reg = issueRegisteredClient(settings.secretKey, {
      client_name: "Claude Remote",
      redirect_uris: [redirectUri],
    });
    const pkce = makePkcePair();
    const authGet = await app.request(
      `/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        scope: "mcp:full",
        state: "rev-test",
      }).toString()}`,
    );
    const csrf = extractHiddenInput(await authGet.text(), "csrf_token");
    const authPost = await app.request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "rev-test",
        scope: "mcp:full",
        csrf_token: csrf,
        decision: "approve",
        email: "alice@example.com",
        password: "secret-pass-123",
      }).toString(),
    });
    const code = new URL(authPost.headers.get("location")!).searchParams.get("code")!;
    const tokRes = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: reg.client_id,
        code_verifier: pkce.verifier,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const oauthTokens1 = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // OAuth token issuance recorded activity with auth_method="oauth" and registered client name
    const oauthStatusRes = await app.request("https://mem.ihasy.com/api/auth/mcp-status", {
      headers: { authorization: `Bearer ${sessionJwt}` },
    });
    expect(oauthStatusRes.status).toBe(200);
    const oauthStatusBody = (await oauthStatusRes.json()) as {
      recent_activity: { client_name: string; auth_method: string; scope: string }[];
    };
    expect(oauthStatusBody.recent_activity).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          client_name: "Claude Remote",
          auth_method: "oauth",
          scope: "mcp:full",
        }),
      ]),
    );

    // 3) Craft a legacy v1 MCP token WITHOUT `mtv` claim to verify smooth backwards compatibility before revoke
    const legacyKey = new Uint8Array(
      createHash("sha256").update(`memento:mcp-oauth-access:v1:${settings.secretKey}`, "utf8").digest(),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const legacyV1Token = await new SignJWT({
      sub: user.id,
      role: user.role,
      tv: user.tokenVersion,
      mcp_scope: "mcp:memory",
      typ: "mcp_access",
      iat: nowSec,
      exp: nowSec + 3600,
    })
      .setProtectedHeader({ alg: settings.algorithm || "HS256", typ: "at+jwt" })
      .sign(legacyKey);

    const mcpInit = (bearer: string) =>
      app.request("https://mem.ihasy.com/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "RevokeCheckClient", version: "1.0.0" },
          },
        }),
      });

    // All three v1 tokens work before revocation
    expect((await mcpInit(personalToken1)).status).toBe(200);
    expect((await mcpInit(oauthTokens1.access_token)).status).toBe(200);
    expect((await mcpInit(legacyV1Token)).status).toBe(200);

    // 4) POST /api/auth/mcp-revoke bumps mcp_token_version WITHOUT touching users.tokenVersion
    const originalTokenVersion = user.tokenVersion;
    const revokeRes = await app.request("https://mem.ihasy.com/api/auth/mcp-revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${sessionJwt}` },
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.headers.get("cache-control")).toBe("no-store");
    const revokeBody = (await revokeRes.json()) as {
      ok: boolean;
      mcp_token_version: number;
      revoked_at: string;
    };
    expect(revokeBody.ok).toBe(true);
    expect(revokeBody.mcp_token_version).toBe(2);
    expect(revokeBody.revoked_at).toBeTruthy();
    expect(user.tokenVersion).toBe(originalTokenVersion);
    expect(readUserMcpTokenVersion(user)).toBe(2);
    expect(readUserMcpRevokedAt(user)).toBe(revokeBody.revoked_at);
    expect(auditEvents.some((e) => e.action === "auth.mcp_tokens_revoked")).toBe(true);

    // 5) Previously issued OAuth access token, OAuth refresh token, personal token, AND legacy v1 token are ALL rejected!
    expect((await mcpInit(personalToken1)).status).toBe(401);
    expect((await mcpInit(oauthTokens1.access_token)).status).toBe(401);
    expect((await mcpInit(legacyV1Token)).status).toBe(401);

    const revokedRefresh = await app.request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: oauthTokens1.refresh_token,
        client_id: reg.client_id,
      }).toString(),
    });
    expect(revokedRefresh.status).toBe(400);
    expect((await revokedRefresh.json()) as Record<string, unknown>).toMatchObject({ error: "invalid_grant" });

    // 6) Normal Memento session JWT remains 100% valid!
    const meRes = await app.request("/api/auth/me", {
      headers: { authorization: `Bearer ${sessionJwt}` },
    });
    expect(meRes.status).toBe(200);

    // 7) Freshly minted personal token after revocation carries mtv=2 and succeeds immediately!
    const personalRes2 = await app.request("https://mem.ihasy.com/api/auth/mcp-token", {
      method: "POST",
      headers: { authorization: `Bearer ${sessionJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "mcp:full" }),
    });
    expect(personalRes2.status).toBe(200);
    const personalToken2 = ((await personalRes2.json()) as { access_token: string }).access_token;
    expect((await mcpInit(personalToken2)).status).toBe(200);
  });

  it("reports mcp_url, mcp_token_version, revoked_at, and recent_activity via GET /api/auth/mcp-status and throttles/caps activity", async () => {
    const sessionJwt = await createAccessToken(user.id, user.role, settings.secretKey, 60, settings.algorithm, {
      tokenVersion: user.tokenVersion,
    });

    // Initial status before any activity or revocation
    const initialStatus = await app.request("https://mem.ihasy.com/api/auth/mcp-status", {
      headers: { authorization: `Bearer ${sessionJwt}` },
    });
    expect(initialStatus.status).toBe(200);
    expect(initialStatus.headers.get("cache-control")).toBe("no-store");
    expect(await initialStatus.json()).toEqual({
      mcp_url: "https://mem.ihasy.com/mcp",
      mcp_token_version: 1,
      revoked_at: null,
      recent_activity: [],
    });

    // Mint personal token and invoke POST /mcp to record activity
    const tokRes = await app.request("https://mem.ihasy.com/api/auth/mcp-token", {
      method: "POST",
      headers: { authorization: `Bearer ${sessionJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "mcp:memory" }),
    });
    const { access_token: mcpToken } = (await tokRes.json()) as { access_token: string };

    const initRes = await app.request("https://mem.ihasy.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
        accept: "application/json",
        "x-forwarded-for": "203.0.113.42",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "Claude Desktop", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);

    // Status now includes the recorded activity
    const afterCallStatus = await app.request("https://mem.ihasy.com/api/auth/mcp-status", {
      headers: { authorization: `Bearer ${sessionJwt}` },
    });
    expect(afterCallStatus.status).toBe(200);
    const statusBody = (await afterCallStatus.json()) as {
      mcp_url: string;
      mcp_token_version: number;
      revoked_at: string | null;
      recent_activity: {
        client_name: string;
        scope: string;
        auth_method: string;
        last_used_at: string;
        ip_hint?: string;
      }[];
    };
    expect(statusBody.mcp_url).toBe("https://mem.ihasy.com/mcp");
    expect(statusBody.mcp_token_version).toBe(1);
    expect(statusBody.revoked_at).toBeNull();
    expect(statusBody.recent_activity).toHaveLength(1);
    expect(statusBody.recent_activity[0]).toMatchObject({
      client_name: "Claude Desktop",
      scope: "mcp:memory",
      auth_method: "personal_token",
    });
    expect(statusBody.recent_activity[0]?.last_used_at).toBeTruthy();

    // Redis activity tracker: throttling, deduplication, 10-entry cap, and 30-day TTL
    clearMcpActivityForTests();
    const kv = new Map<string, { val: string; ttl: number }>();
    let redisSets = 0;
    const fakeRedis = {
      get: async (key: string) => kv.get(key)?.val ?? null,
      set: async (key: string, val: string, _ex: string, ttl: number) => {
        redisSets += 1;
        kv.set(key, { val, ttl });
        return "OK";
      },
    } as unknown as NonNullable<ReturnType<Deps["redis"]>>;

    // Same (userId, client_name, auth_method, scope) written twice within 60s -> throttled to 1 Redis write
    await recordMcpClientActivity(fakeRedis, user.id, {
      client_name: "Cursor",
      scope: "mcp:full",
      auth_method: "oauth",
      last_used_at: "2026-12-28T09:00:00.000Z",
      ip_hint: "198.51.100.*",
    });
    await recordMcpClientActivity(fakeRedis, user.id, {
      client_name: "Cursor",
      scope: "mcp:full",
      auth_method: "oauth",
      last_used_at: "2026-12-28T09:00:05.000Z",
      ip_hint: "198.51.100.*",
    });
    expect(redisSets).toBe(1);
    expect(kv.get(`memento:mcp_activity:${user.id}`)?.ttl).toBe(30 * 86400);

    // Writing 12 distinct clients caps stored entries to 10 (most recent first)
    for (let i = 1; i <= 12; i += 1) {
      await recordMcpClientActivity(fakeRedis, user.id, {
        client_name: `Client-${i}`,
        scope: "mcp:full",
        auth_method: "personal_token",
        last_used_at: new Date(Date.UTC(2026, 11, 28, 9, 0, i)).toISOString(),
      });
    }
    const stored = await listMcpClientActivity(fakeRedis, user.id);
    expect(stored).toHaveLength(10);
    expect(stored[0]?.client_name).toBe("Client-12");
    expect(stored[9]?.client_name).toBe("Client-3");
  });

  it("keeps modularized routes/mcp-oauth.ts and routes/mcp-oauth-page.ts cleanly under 600 lines each", () => {
    const routesDir = resolve(__dirname, "../src/routes");
    const oauthLines = readFileSync(resolve(routesDir, "mcp-oauth.ts"), "utf8").split("\n").length;
    const pageLines = readFileSync(resolve(routesDir, "mcp-oauth-page.ts"), "utf8").split("\n").length;
    expect(oauthLines).toBeLessThan(600);
    expect(pageLines).toBeLessThan(600);
  });
});

describe.skipIf(!TEST_DB)("Remote Streamable HTTP MCP (Postgres integration)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;

  beforeAll(async () => {
    ctx = await setupApp();
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("executes todo_add + todo_list through /mcp and revokes MCP tokens on bumpUserTokenVersion", async () => {
    const u = await addUser(ctx.db, { email: "pg-mcp@example.com", role: "owner" });
    const jwt = await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60, ctx.settings.algorithm, {
      tokenVersion: u.tokenVersion,
    });
    const tokRes = await ctx.app.request("/api/auth/mcp-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "mcp:memory", expires_days: 7 }),
    });
    expect(tokRes.status).toBe(200);
    const { access_token: token } = (await tokRes.json()) as { access_token: string };

    const addRes = await ctx.app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "todo_add", arguments: { title: "PG remote MCP test item", project: "memento" } },
      }),
    });
    expect(addRes.status).toBe(200);
    const addJson = (await addRes.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(addJson.result.isError).not.toBe(true);
    expect(addJson.result.content[0]?.text).toContain("PG remote MCP test item");

    const listRes = await ctx.app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "todo_list", arguments: { project: "memento" } },
      }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(listJson.result.content[0]?.text).toContain("PG remote MCP test item");

    await bumpUserTokenVersion(ctx.db, u.id);
    const afterRevoke = await ctx.app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("atomically revokes MCP tokens in Postgres via POST /api/auth/mcp-revoke without bumping tokenVersion", async () => {
    const u = await addUser(ctx.db, { email: "pg-mcp-revoke@example.com", role: "owner" });
    const jwt = await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60, ctx.settings.algorithm, {
      tokenVersion: u.tokenVersion,
    });
    const tokRes = await ctx.app.request("/api/auth/mcp-token", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "mcp:memory", expires_days: 7 }),
    });
    const { access_token: oldToken } = (await tokRes.json()) as { access_token: string };

    const revRes = await ctx.app.request("/api/auth/mcp-revoke", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(revRes.status).toBe(200);
    expect((await revRes.json()) as Record<string, unknown>).toMatchObject({ ok: true, mcp_token_version: 2 });

    // Old MCP token fails
    const oldCall = await ctx.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${oldToken}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(oldCall.status).toBe(401);

    // Session JWT still works and status reflects version 2
    const statusRes = await ctx.app.request("/api/auth/mcp-status", {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()) as Record<string, unknown>).toMatchObject({ mcp_token_version: 2 });
  });
});
