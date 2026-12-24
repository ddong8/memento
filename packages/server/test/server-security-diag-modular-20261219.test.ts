import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isAskStreamEvent, isMediaTicketPayload, TOKEN_SCOPES, USER_ROLES } from "@memento/core";
import tseslint from "typescript-eslint";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests, MEDIA_TICKET_COOKIE, readCookieValue } from "../src/auth/current-user";
import { createAccessToken, createRefreshToken, createScopedTicket, decodeRefreshToken, decodeToken } from "../src/auth/jwt";
import { hashPassword } from "../src/auth/password";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  logServerDiag,
  logServerDiagIfUnexpected,
  recentServerDiagEntries,
  resetServerDiagForTests,
  setServerDiagSink,
  type DiagEntry,
} from "../src/diag-log";
import { clampPagination } from "../src/http";
import { resetLocalForTests } from "../src/rate-limit";
import * as askStore from "../src/services/ask-store";
import { formatAskSseFrame } from "../src/services/ask-stream";
import * as mindResonance from "../src/services/mind-resonance-service";
import * as safeFetchMod from "../src/services/safe-fetch";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "security-diag-modular-test-secret-0123456789";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "global-collector-token-0123456789",
    MEMENTO_REDIS_URL: "none",
    ...overrides,
  });
}

function makeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "owner@example.com",
    name: "Owner",
    role: "owner",
    status: "active",
    collectorToken: "collector-tok-owner-0123456789",
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    avatarUrl: null,
    hashedPassword: null,
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    avatarSettings: {},
    ...overrides,
  };
}

function makeQueueDb(
  selectResults: unknown[][],
  opts: { updateReturning?: unknown[][]; insertReturning?: unknown[][] } = {},
): Db {
  let selIdx = 0;
  let updIdx = 0;
  let insIdx = 0;

  const makeSelectChain = () => {
    const result = selectResults[selIdx++] ?? [];
    const promise = Promise.resolve(result);
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: () => promise,
      for: () => chain,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
    };
    return chain;
  };

  const makeUpdateChain = () => {
    const result = opts.updateReturning?.[updIdx++] ?? [];
    const promise = Promise.resolve(result);
    const chain: Record<string, unknown> = {
      set: () => chain,
      where: () => chain,
      returning: () => promise,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
    };
    return chain;
  };

  const makeInsertChain = () => {
    const result = opts.insertReturning?.[insIdx++] ?? [];
    const promise = Promise.resolve(result);
    const chain: Record<string, unknown> = {
      values: () => chain,
      onConflictDoNothing: () => chain,
      onConflictDoUpdate: () => chain,
      returning: () => promise,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
    };
    return chain;
  };

  const dbObj: Record<string, unknown> = {
    select: () => makeSelectChain(),
    selectDistinct: () => makeSelectChain(),
    update: () => makeUpdateChain(),
    insert: () => makeInsertChain(),
    delete: () => makeUpdateChain(),
    execute: () => Promise.resolve([]),
  };
  dbObj.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(dbObj);
  return dbObj as unknown as Db;
}

describe("Task 1: Short-lived media tickets, HttpOnly cookie, scope isolation & sliding refresh tokens", () => {
  beforeEach(() => {
    clearTokenVersionCacheForTests();
    resetLocalForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearTokenVersionCacheForTests();
  });

  it("POST /api/auth/media-ticket mints scoped ticket + sets HttpOnly cookie (Secure on HTTPS), and /logout clears it", async () => {
    const owner = makeUser();
    const settings = makeSettings({ MEMENTO_MEDIA_TICKET_TTL_SECONDS: "600" });
    const mainJwt = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    // 1) Unauthenticated rejected
    const unauthApp = createApp({ settings, db: makeQueueDb([]), redis: () => null });
    expect((await unauthApp.request("/api/auth/media-ticket", { method: "POST" })).status).toBe(401);

    // 2) Default media_ticket scope over HTTP
    const app1 = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const res1 = await app1.request("/api/auth/media-ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${mainJwt}` },
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as Record<string, unknown>;
    expect(isMediaTicketPayload(body1)).toBe(true);
    expect(body1.scope).toBe("media_ticket");
    expect(body1.expires_in).toBe(600);
    const setCookie1 = res1.headers.get("set-cookie") ?? "";
    expect(setCookie1).toContain(`${MEDIA_TICKET_COOKIE}=${body1.ticket}`);
    expect(setCookie1).toContain("HttpOnly");
    expect(setCookie1).toContain("SameSite=Lax");
    expect(setCookie1).toContain("Path=/api/");
    expect(setCookie1).toContain("Max-Age=600");
    expect(setCookie1).not.toContain("Secure");

    const decoded1 = await decodeToken(String(body1.ticket), SECRET);
    expect(decoded1.scope).toBe("media_ticket");
    expect(decoded1.tv).toBe(1);

    // 3) stream_ticket over HTTPS adds Secure flag; invalid scope rejected with 400
    const app2 = createApp({ settings, db: makeQueueDb([[owner], [owner]]), redis: () => null });
    const res2 = await app2.request("/api/auth/media-ticket", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mainJwt}`,
        "content-type": "application/json",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ scope: "stream_ticket" }),
    });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as Record<string, unknown>;
    expect(body2.scope).toBe("stream_ticket");
    expect(res2.headers.get("set-cookie") ?? "").toContain("; Secure");

    const badScopeRes = await app2.request("/api/auth/media-ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${mainJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "full" }),
    });
    expect(badScopeRes.status).toBe(400);

    // 4) POST /api/auth/logout clears cookie with Max-Age=0 and bumps token_version
    const appLogout = createApp({
      settings,
      db: makeQueueDb([[owner]], { updateReturning: [[{ tokenVersion: 2 }]] }),
      redis: () => null,
    });
    const logoutRes = await appLogout.request("/api/auth/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${mainJwt}`, "x-forwarded-proto": "https" },
    });
    expect(logoutRes.status).toBe(200);
    const clearCookie = logoutRes.headers.get("set-cookie") ?? "";
    expect(clearCookie).toContain(`${MEDIA_TICKET_COOKIE}=;`);
    expect(clearCookie).toContain("Max-Age=0");
    expect(clearCookie).toContain("HttpOnly");
    expect(clearCookie).toContain("; Secure");
  });

  it("enforces strict scope isolation: media_ticket, stream_ticket & refresh tokens cannot access /api/auth/me or /api/admin/**", async () => {
    const owner = makeUser({ role: "owner" });
    const settings = makeSettings();
    const mediaTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "media_ticket");
    const streamTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "stream_ticket");
    const refreshToken = await createRefreshToken(owner.id, owner.role, SECRET, 60 * 24);
    const collectorJwt = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { scope: "collector_exchange" });

    for (const [label, tok] of [
      ["media_ticket", mediaTicket],
      ["stream_ticket", streamTicket],
      ["refresh", refreshToken],
    ] as const) {
      const app = createApp({ settings, db: makeQueueDb([[owner], [owner]]), redis: () => null });
      const meRes = await app.request("/api/auth/me", { headers: { authorization: `Bearer ${tok}` } });
      expect(meRes.status, `${label} -> /api/auth/me`).toBe(401);
      const adminRes = await app.request("/api/admin/users", { headers: { authorization: `Bearer ${tok}` } });
      expect(adminRes.status, `${label} -> /api/admin/users`).toBe(401);
    }

    // Refresh tokens use a domain-separated signing key so an older rolled-back server
    // verifying with raw SECRET can NEVER mistake a refresh token for a normal access token.
    await expect(decodeToken(refreshToken, SECRET)).rejects.toMatchObject({ status: 401 });
    expect((await decodeRefreshToken(refreshToken, SECRET)).scope).toBe("refresh");

    // Backwards-compat: a legacy same-secret refresh token (scope="refresh") still refreshes cleanly
    // and rotates to a domain-separated refresh token (zero forced logouts on upgrade).
    const legacyRefresh = await createAccessToken(owner.id, owner.role, SECRET, 60 * 24, "HS256", { scope: "refresh" });
    const appLegacyRefresh = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const legacyRes = await appLegacyRefresh.request("/api/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: legacyRefresh }),
    });
    expect(legacyRes.status).toBe(200);
    const legacyBody = (await legacyRes.json()) as { access_token: string; refresh_token: string };
    expect((await decodeToken(legacyBody.access_token, SECRET)).sub).toBe(owner.id);
    await expect(decodeToken(legacyBody.refresh_token, SECRET)).rejects.toMatchObject({ status: 401 });
    expect((await decodeRefreshToken(legacyBody.refresh_token, SECRET)).sub).toBe(owner.id);

    // collector_exchange still blocked on /api/admin/** (403) and never receives a full refresh_token from /refresh
    const appCollector = createApp({ settings, db: makeQueueDb([[owner], [owner]]), redis: () => null });
    expect(
      (await appCollector.request("/api/admin/users", { headers: { authorization: `Bearer ${collectorJwt}` } })).status,
    ).toBe(403);
    const refCollector = await appCollector.request("/api/auth/refresh", {
      method: "POST",
      headers: { authorization: `Bearer ${collectorJwt}` },
    });
    expect(refCollector.status).toBe(200);
    const refCollectorBody = (await refCollector.json()) as { access_token: string; refresh_token?: string };
    expect(refCollectorBody.refresh_token).toBeUndefined();
    expect((await decodeToken(refCollectorBody.access_token, SECRET)).scope).toBe("collector_exchange");
  });

  it("GET /api/events/stream rejects main JWT in ?token= by default, accepts Cookie / ?ticket= / Bearer, and enforces token_version revocation", async () => {
    const owner = makeUser({ tokenVersion: 2 });
    const settings = makeSettings();
    const mainJwt = await createAccessToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 2 });
    const validStreamTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "stream_ticket", "HS256", {
      tokenVersion: 2,
    });
    const revokedStreamTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "stream_ticket", "HS256", {
      tokenVersion: 1,
    });
    const refreshToken = await createRefreshToken(owner.id, owner.role, SECRET, 60, "HS256", { tokenVersion: 2 });

    // 1) Main JWT in ?token= or ?access_token= rejected (401)
    const appReject = createApp({ settings, db: makeQueueDb([]), redis: () => null });
    const rMain = await appReject.request(`/api/events/stream?token=${encodeURIComponent(mainJwt)}`);
    expect(rMain.status).toBe(401);
    expect(((await rMain.json()) as { detail: string }).detail).toContain("Main JWT is not allowed in URL query");
    const rAccess = await appReject.request(`/api/events/stream?access_token=${encodeURIComponent(mainJwt)}`);
    expect(rAccess.status).toBe(401);

    // 2) Revoked stream_ticket (stale token_version=1 vs user.tokenVersion=2) rejected (401)
    const appRevoked = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const rRevoked = await appRevoked.request(`/api/events/stream?ticket=${encodeURIComponent(revokedStreamTicket)}`);
    expect(rRevoked.status).toBe(401);
    expect(((await rRevoked.json()) as { detail: string }).detail).toBe("Token has been revoked");

    // 3) HttpOnly Cookie auth succeeds (200 text/event-stream)
    const ac1 = new AbortController();
    const appCookie = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const rCookie = await appCookie.request("/api/events/stream", {
      headers: { cookie: `other=1; ${MEDIA_TICKET_COOKIE}=${validStreamTicket}` },
      signal: ac1.signal,
    });
    expect(rCookie.status).toBe(200);
    expect(rCookie.headers.get("content-type")).toContain("text/event-stream");
    ac1.abort();

    // 4) ?ticket= auth succeeds
    const ac2 = new AbortController();
    const appTicket = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const rTicket = await appTicket.request(`/api/events/stream?ticket=${encodeURIComponent(validStreamTicket)}`, {
      signal: ac2.signal,
    });
    expect(rTicket.status).toBe(200);
    ac2.abort();

    // 5) Legacy compatibility flag allows ?token=<mainJwt>, while still rejecting ?token=<refreshToken>
    const legacySettings = makeSettings({ MEMENTO_ALLOW_LEGACY_QUERY_JWT: "true" });
    const ac3 = new AbortController();
    const appLegacy = createApp({ settings: legacySettings, db: makeQueueDb([[owner]]), redis: () => null });
    const rLegacy = await appLegacy.request(`/api/events/stream?token=${encodeURIComponent(mainJwt)}`, {
      signal: ac3.signal,
    });
    expect(rLegacy.status).toBe(200);
    ac3.abort();

    const rRefreshQuery = await appLegacy.request(`/api/events/stream?token=${encodeURIComponent(refreshToken)}`);
    expect(rRefreshQuery.status).toBe(401);
  });

  it("GET /api/studio/assets rejects main JWT in ?token= and accepts HttpOnly cookie, ?ticket= & x-collector-token", async () => {
    const owner = makeUser({
      pluginSettings: {
        studio: {
          installed: true,
          enabled: true,
          config: { use_server_default: true },
        },
      },
    });
    const settings = makeSettings({
      MEMENTO_STUDIO_FILMKIT_URL: "http://127.0.0.1:8765",
      MEMENTO_STUDIO_FILMKIT_TOKEN: "studio-engine-token",
    });
    const mainJwt = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const mediaTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "media_ticket");

    vi.spyOn(safeFetchMod, "safeFetch").mockImplementation(async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    // 1) Main JWT in ?token= rejected
    const appReject = createApp({ settings, db: makeQueueDb([]), redis: () => null });
    const rReject = await appReject.request(`/api/studio/assets?path=demo.png&token=${encodeURIComponent(mainJwt)}`);
    expect(rReject.status).toBe(401);

    // 2) HttpOnly Cookie succeeds
    const appCookie = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const rCookie = await appCookie.request("/api/studio/assets?path=demo.png", {
      headers: { cookie: `${MEDIA_TICKET_COOKIE}=${mediaTicket}` },
    });
    expect(rCookie.status).toBe(200);

    // 3) ?ticket= succeeds
    const appTicket = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const rTicket = await appTicket.request(`/api/studio/assets?path=demo.png&ticket=${encodeURIComponent(mediaTicket)}`);
    expect(rTicket.status).toBe(200);

    // 4) x-collector-token succeeds
    const appCollector = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const rCollector = await appCollector.request("/api/studio/assets?path=demo.png", {
      headers: { "x-collector-token": owner.collectorToken! },
    });
    expect(rCollector.status).toBe(200);
  });

  it("GET /api/devices/:id/files/stream rejects main JWT in ?token=, accepts Cookie & ?ticket=, and preserves public share_token", async () => {
    const owner = makeUser();
    const settings = makeSettings();
    const mainJwt = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const mediaTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "media_ticket");
    const machine = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "studio-mac",
      collectorTokenHash: "tok-mac",
      userId: owner.id,
      isArchived: false,
      mergedInto: null,
      lastHeartbeat: new Date().toISOString(),
    };

    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "requestFileStat").mockResolvedValue({ exists: true, size: 5 });
    vi.spyOn(wsManager, "requestFileChunk").mockResolvedValue(Buffer.from("hello"));

    // 1) Main JWT in ?token= (not a share link) -> 401
    const appMainQuery = createApp({ settings, db: makeQueueDb([[]]), redis: () => null });
    const rMain = await appMainQuery.request(
      `/api/devices/tok-mac/files/stream?path=/tmp/hello.txt&token=${encodeURIComponent(mainJwt)}`,
    );
    expect(rMain.status).toBe(401);

    // 2) HttpOnly Cookie -> 200
    const appCookie = createApp({
      settings,
      db: makeQueueDb([[owner], [machine], [machine], [{ id: machine.id }]]),
      redis: () => null,
    });
    const rCookie = await appCookie.request("/api/devices/tok-mac/files/stream?path=/tmp/hello.txt", {
      headers: { cookie: `${MEDIA_TICKET_COOKIE}=${mediaTicket}` },
    });
    expect(rCookie.status).toBe(200);
    expect(await rCookie.text()).toBe("hello");

    // 3) Public share link with unsigned path still hits share validation (403, not 401)
    const appShare = createApp({
      settings,
      db: makeQueueDb([
        [
          {
            id: "33333333-3333-4333-8333-333333333333",
            token: "pub_share_tok",
            ownerUserId: owner.id,
            targetUserId: null,
            expiresAt: null,
            revokedAt: null,
          },
        ],
      ]),
      redis: () => null,
    });
    const rShare = await appShare.request(
      "/api/devices/tok-mac/files/stream?path=/tmp/hello.txt&share_token=pub_share_tok",
    );
    expect(rShare.status).toBe(403);
  });

  it("POST /api/auth/login returns refresh_token, POST /api/auth/refresh exchanges { refresh_token } and enforces token_version revocation", async () => {
    const pwHash = await hashPassword("Passw0rd-test-123");
    const owner = makeUser({ hashedPassword: pwHash, tokenVersion: 1 });
    const settings = makeSettings();

    // 1) Login returns both access_token and refresh_token
    const loginApp = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const loginRes = await loginApp.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: owner.email, password: "Passw0rd-test-123" }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      token_type: string;
    };
    expect(loginBody.token_type).toBe("bearer");
    expect(loginBody.expires_in).toBe(60 * 24 * 7 * 60);
    await expect(decodeToken(loginBody.refresh_token, SECRET)).rejects.toMatchObject({ status: 401 });
    expect((await decodeRefreshToken(loginBody.refresh_token, SECRET)).scope).toBe("refresh");

    // 2) Exchange { refresh_token } -> new access_token (full) + new refresh_token
    const refreshApp = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const refRes = await refreshApp.request("/api/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: loginBody.refresh_token }),
    });
    expect(refRes.status).toBe(200);
    const refBody = (await refRes.json()) as { access_token: string; refresh_token: string };
    expect(refBody.access_token).toBeTruthy();
    expect(refBody.refresh_token).toBeTruthy();
    expect((await decodeToken(refBody.access_token, SECRET)).scope).toBeUndefined();
    await expect(decodeToken(refBody.refresh_token, SECRET)).rejects.toMatchObject({ status: 401 });
    expect((await decodeRefreshToken(refBody.refresh_token, SECRET)).scope).toBe("refresh");

    // 3) Reject non-refresh token (e.g. media_ticket) in { refresh_token }
    const mediaTicket = await createScopedTicket(owner.id, owner.role, SECRET, 900, "media_ticket");
    const badRefApp = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });
    const badRefRes = await badRefApp.request("/api/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: mediaTicket }),
    });
    expect(badRefRes.status).toBe(401);

    // 4) After token_version bumps to 2, old refresh_token is rejected (401 Token has been revoked)
    const bumpedOwner = makeUser({ tokenVersion: 2 });
    const revokedApp = createApp({ settings, db: makeQueueDb([[bumpedOwner]]), redis: () => null });
    const revokedRes = await revokedApp.request("/api/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: loginBody.refresh_token }),
    });
    expect(revokedRes.status).toBe(401);
    expect(((await revokedRes.json()) as { detail: string }).detail).toBe("Token has been revoked");
  });

  it("readCookieValue safely parses multi-cookie headers", () => {
    expect(readCookieValue("a=1; memento_media_ticket=abc.def.ghi; b=2", MEDIA_TICKET_COOKIE)).toBe("abc.def.ghi");
    expect(readCookieValue("other=1", MEDIA_TICKET_COOKIE)).toBeNull();
    expect(readCookieValue(undefined, MEDIA_TICKET_COOKIE)).toBeNull();
  });
});

describe("Task 2: Server diag-log secret redaction, rate limiting & zero empty catch guard", () => {
  beforeEach(() => {
    resetServerDiagForTests();
    setServerDiagSink(null);
  });

  afterEach(() => {
    setServerDiagSink(null);
    resetServerDiagForTests();
  });

  it("redacts secrets in errors and context, throttles repeated keys, and suppresses benign errors", () => {
    const captured: { line: string; entry: DiagEntry }[] = [];
    setServerDiagSink((line, entry) => captured.push({ line, entry }));

    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signatureSecretXYZ123456";
    const err = new Error(`upstream failed Authorization: Bearer secretToken1234567890 ?token=leak123 jwt=${fakeJwt}`);

    // First emit succeeds & redacts all secrets
    expect(
      logServerDiag(
        "test.secretRedaction",
        err,
        { authorization: "Bearer supersecret", cookie: "memento_media_ticket=xyz", path: "/api/events/stream" },
        { now: 1000, windowMs: 60_000 },
      ),
    ).toBe(true);
    expect(captured).toHaveLength(1);
    const first = captured[0]!;
    expect(first.line).not.toContain("secretToken1234567890");
    expect(first.line).not.toContain("leak123");
    expect(first.line).not.toContain("signatureSecretXYZ123456");
    expect(first.line).not.toContain("supersecret");
    expect(first.line).toContain("[REDACTED]");
    expect(first.line).toContain("[REDACTED_JWT]");
    expect(first.entry.context?.authorization).toBe("[REDACTED]");
    expect(first.entry.context?.cookie).toBe("[REDACTED]");
    expect(first.entry.context?.path).toBe("/api/events/stream");

    // Repeated calls inside window are throttled
    expect(logServerDiag("test.secretRedaction", err, undefined, { now: 2000, windowMs: 60_000 })).toBe(false);
    expect(logServerDiag("test.secretRedaction", err, undefined, { now: 3000, windowMs: 60_000 })).toBe(false);
    expect(captured).toHaveLength(1);

    // After window elapses, emits again with suppressed=2
    expect(logServerDiag("test.secretRedaction", err, undefined, { now: 70_000, windowMs: 60_000 })).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured[1]!.entry.suppressed).toBe(2);
    expect(captured[1]!.line).toContain("suppressed=2");

    // Benign errors are silent via logServerDiagIfUnexpected
    const enoent = Object.assign(new Error("no such file"), { code: "ENOENT" });
    const abortErr = new DOMException("aborted", "AbortError");
    expect(logServerDiagIfUnexpected("test.benign.enoent", enoent)).toBe(false);
    expect(logServerDiagIfUnexpected("test.benign.abort", abortErr)).toBe(false);
    expect(logServerDiagIfUnexpected("test.benign.json", new SyntaxError("bad json"), undefined, { ignoreSyntaxError: true })).toBe(false);
    expect(logServerDiagIfUnexpected("test.unexpected", new Error("database deadlocked"))).toBe(true);
    expect(recentServerDiagEntries().length).toBeGreaterThanOrEqual(3);
  });

  it("packages/server/src contains zero empty catch blocks and zero empty .catch(() => {}) handlers", () => {
    const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === "pulled" || ent.name === "node_modules" || ent.name === "dist") continue;
        const p = join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.name.endsWith(".ts")) files.push(p);
      }
    };
    walk(srcRoot);

    const violations: string[] = [];
    const visitAst = (node: unknown, file: string) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visitAst(item, file);
        return;
      }
      const rec = node as Record<string, unknown>;
      if (rec.type === "CatchClause") {
        const body = rec.body as { body?: unknown[] } | undefined;
        const loc = rec.loc as { start?: { line?: number } } | undefined;
        if (!body?.body?.length) {
          violations.push(`empty catch at ${file}:${loc?.start?.line ?? 0}`);
        }
      }
      if (rec.type === "CallExpression") {
        const callee = rec.callee as { type?: string; property?: { type?: string; name?: string } } | undefined;
        const args = Array.isArray(rec.arguments) ? rec.arguments : [];
        if (
          callee?.type === "MemberExpression" &&
          callee.property?.type === "Identifier" &&
          callee.property.name === "catch" &&
          args.length === 1
        ) {
          const arg = args[0] as { type?: string; body?: { type?: string; body?: unknown[] } } | undefined;
          const loc = rec.loc as { start?: { line?: number } } | undefined;
          if (
            (arg?.type === "ArrowFunctionExpression" || arg?.type === "FunctionExpression") &&
            arg.body?.type === "BlockStatement" &&
            !arg.body.body?.length
          ) {
            violations.push(`empty .catch() at ${file}:${loc?.start?.line ?? 0}`);
          }
        }
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === "parent" || k === "loc" || k === "range" || k === "tokens" || k === "comments") continue;
        visitAst(v, file);
      }
    };

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const parsed = tseslint.parser.parseForESLint!(text);
      visitAst(parsed.ast, file);
    }
    expect(violations).toEqual([]);
  }, 30_000); // Parse the entire server tree on shared CI runners.
});

describe("Task 3: @memento/core contracts & modularized mind-resonance-service / ask-store facades", () => {
  it("integrates @memento/core contracts (TOKEN_SCOPES, USER_ROLES, clampPagination, AskStreamEvent)", () => {
    expect(TOKEN_SCOPES).toContain("media_ticket");
    expect(TOKEN_SCOPES).toContain("stream_ticket");
    expect(TOKEN_SCOPES).toContain("refresh");
    expect(USER_ROLES).toContain("owner");
    expect(clampPagination({ limit: "9999", offset: "-5" }, { maxLimit: 200 })).toEqual({ limit: 200, offset: 0 });
    const frame = formatAskSseFrame({ type: "delta", text: "hello" });
    expect(frame).toBe('data: {"type":"delta","text":"hello"}\n\n');
    expect(isAskStreamEvent(JSON.parse(frame.slice(6)))).toBe(true);
  });

  it("mind-resonance-service facade stays < 450 lines, preserves all exports & blueprint anchors, and runs core logic", async () => {
    const src = await readFile(new URL("../src/services/mind-resonance-service.ts", import.meta.url), "utf8");
    expect(src.split("\n").length).toBeLessThan(450);
    expect(src).toContain("isStubbornRuleRelevant(");
    expect(src).toContain("termSpecificity");
    expect(src).toContain("isNonEmptyGraphEntity");

    expect(mindResonance.termSpecificity("kustomization")).toBe(1);
    expect(mindResonance.isNonEmptyGraphEntity({ summary: "ok", observations: [], relations: [] })).toBe(true);
    expect(mindResonance.isNonEmptyGraphEntity({ summary: "", observations: [], relations: [] })).toBe(false);
    expect(
      mindResonance.isStubbornRuleRelevant("写日报用通俗语言", {
        project: "memento",
        query: "修复登录鉴权",
      }),
    ).toBe(false);
    expect(
      mindResonance.isStubbornRuleRelevant("直接给结论，不要反问", {
        project: "memento",
        query: "修复登录鉴权",
      }),
    ).toBe(true);

    const scen = mindResonance.detectScenario(["k8s", "部署"], "发布新版本部署到 k8s");
    expect(scen.id).toBe("devops_release");
    const rendered = mindResonance.renderMindResonanceMarkdown({
      scenario: scen,
      mindset: scen.mindset,
      scoped_rules: ["先过 CI 再发版"],
      general_rules: [],
      entities: [{ name: "Memento", type: "project", summary: "Monorepo", observations: [], relations: [] }],
      pitfalls: [],
      durable_corrections: [],
      blueprint_summary: "",
      user_blueprint_summary: "",
    });
    expect(rendered).toContain("【心领神会·默契前置激活层 (Mind Resonance)】");
    expect(rendered).toContain("先过 CI 再发版");
  });

  it("ask-store facade stays < 450 lines, preserves all exports & blueprint anchors, and runs core helpers", async () => {
    const src = await readFile(new URL("../src/services/ask-store.ts", import.meta.url), "utf8");
    expect(src.split("\n").length).toBeLessThan(450);
    for (const anchor of [
      "appendConversationTurns",
      "inferConversationConfig",
      "inferConversationConfigDetail",
      "fillStoppedTurn",
      "resolveConcreteDeviceForConv",
      "recordStoppedOrphans",
      "reconcileSessionDevice",
      "ensureTurnsInTableTx",
      "tailTurns",
      "backfillAskConversationTurns",
      "truncateConversationTurnsTx",
      "compact_mode: false",
      "signVideoLinksInText(",
    ]) {
      expect(src, `ask-store anchor ${anchor}`).toContain(anchor);
    }

    const sanitized = askStore.sanitizeTurnsForResponse(
      [
        {
          role: "assistant",
          content: "成片：![demo](/api/media/video/u/11111111-1111-4111-8111-111111111111/clip.mp4)",
          toolCalls: [{ name: "run_on_device", args: { images: ["data:image/png;base64,AAA"] } }],
        },
      ],
      SECRET,
    );
    expect(String(sanitized[0]?.content)).toContain("sig=");
    expect(((sanitized[0]?.toolCalls as { args: { images: string[] } }[])[0]!).args.images).toEqual([
      "<image attachment 1>",
    ]);

    const [cfg, inferred] = askStore.inferConversationConfigDetail(
      { deviceId: "auto", cwd: null, config: {} },
      [
        {
          role: "assistant",
          toolCalls: [
            {
              name: "run_on_device",
              args: { binary: "codex", cwd: "/repo/memento", model: "gpt-6-astra" },
              result: { device_id: "dev-mac", session_id: "019a0000-0000-7000-8000-000000000001" },
            },
          ],
        },
      ],
    );
    expect(cfg.execution_mode).toBe("codex");
    expect(cfg.device_id).toBe("dev-mac");
    expect(inferred.cwd).toBe("/repo/memento");
  });
});
