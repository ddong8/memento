import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import { machines, users } from "../src/db/pulled/schema";
import {
  isSealed,
  LLM_NESTED_SECRET_SECTIONS,
  maskSecret,
  PREFIX,
  revealLlmSettings,
  sealLlmSettings,
} from "../src/services/secret-box";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "gemini-cli-key-sync-test-secret-0123456789";

interface TestUser {
  id: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  collectorToken: string;
  tokenVersion: number;
  llmSettings: Record<string, unknown>;
  avatarSettings: Record<string, unknown>;
  notifySettings: Record<string, unknown>;
  proactiveSettings: Record<string, unknown>;
  collectSettings: Record<string, unknown>;
  pluginSettings: Record<string, unknown>;
}

function makeUser(overrides: Partial<TestUser> = {}): TestUser {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "alice@example.com",
    displayName: "Alice",
    role: "member",
    status: "active",
    collectorToken: "ct-alice-secret-token-123456",
    tokenVersion: 1,
    llmSettings: {},
    avatarSettings: {},
    notifySettings: {},
    proactiveSettings: {},
    collectSettings: {},
    pluginSettings: {},
    ...overrides,
  };
}

function collectParamStrings(node: unknown, seen = new WeakSet<object>(), out: string[] = []): string[] {
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectParamStrings(item, seen, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if ("value" in rec && typeof rec.value === "string") {
    out.push(rec.value);
  }
  if (Array.isArray(rec.queryChunks)) {
    for (const chunk of rec.queryChunks) collectParamStrings(chunk, seen, out);
  }
  return out;
}

function makeMockDb(
  usersList: TestUser[],
  deviceList: { userId: string; collectorTokenHash: string; isArchived: boolean }[] = [],
) {
  const auditEntries: Record<string, unknown>[] = [];
  let activeLookupUser: TestUser | undefined = usersList[0];
  let activeDeviceUserId: string | undefined;

  const selectBuilder = () => {
    let targetTable: unknown = users;
    const chain = {
      from: (tbl: unknown) => {
        targetTable = tbl;
        return chain;
      },
      where: (expr: unknown) => {
        const params = collectParamStrings(expr);
        if (targetTable === users) {
          activeLookupUser = usersList.find((u) => params.includes(u.id) || params.includes(u.collectorToken));
        } else if (targetTable === machines) {
          activeDeviceUserId = usersList.find((u) => params.includes(u.id))?.id;
        }
        return chain;
      },
      limit: () => {
        if (targetTable === machines) {
          return Promise.resolve(
            deviceList.filter((d) => !d.isArchived && (!activeDeviceUserId || d.userId === activeDeviceUserId)),
          );
        }
        return Promise.resolve(activeLookupUser ? [activeLookupUser] : []);
      },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
        if (targetTable === machines) {
          return Promise.resolve(
            deviceList.filter((d) => !d.isArchived && (!activeDeviceUserId || d.userId === activeDeviceUserId)),
          ).then(res, rej);
        }
        return Promise.resolve(activeLookupUser ? [activeLookupUser] : []).then(res, rej);
      },
    };
    return chain;
  };

  const updateBuilder = () => {
    let pendingPatch: Record<string, unknown> | null = null;
    const chain = {
      set: (patch: Record<string, unknown>) => {
        pendingPatch = patch;
        return chain;
      },
      where: (expr: unknown) => {
        const params = collectParamStrings(expr);
        const target = usersList.find((u) => params.includes(u.id)) ?? usersList[0];
        if (target && pendingPatch?.llmSettings && typeof pendingPatch.llmSettings === "object") {
          target.llmSettings = pendingPatch.llmSettings as Record<string, unknown>;
        }
        return Promise.resolve([]);
      },
    };
    return chain;
  };

  const insertBuilder = () => ({
    values: (row: Record<string, unknown>) => {
      auditEntries.push(row);
      return Promise.resolve([]);
    },
  });

  return {
    db: {
      select: selectBuilder,
      update: updateBuilder,
      insert: insertBuilder,
    } as unknown as Db,
    auditEntries,
  };
}

describe("Gemini CLI encrypted API key management & collector runtime sync", () => {
  beforeEach(() => {
    clearAuthUserCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearAuthUserCacheForTests();
  });

  it("includes gemini_cli in LLM_NESTED_SECRET_SECTIONS and encrypts/decrypts via secret-box", () => {
    expect(LLM_NESTED_SECRET_SECTIONS).toContain("gemini_cli");
    const settings = loadSettings({ MEMENTO_SECRET_KEY: SECRET });
    const rawKey = "AIzaSySecretGeminiKey_0123456789abcdef";
    const sealed = sealLlmSettings(
      {
        gemini_cli: { api_key: rawKey, updated_at: "2026-12-28T09:00:00.000Z" },
      },
      settings,
    );
    const sealedSub = sealed.gemini_cli as Record<string, unknown>;
    expect(typeof sealedSub.api_key).toBe("string");
    expect(String(sealedSub.api_key).startsWith(PREFIX)).toBe(true);
    expect(isSealed(sealedSub.api_key)).toBe(true);
    expect(sealedSub.api_key).not.toContain(rawKey);

    const revealed = revealLlmSettings(sealed, settings);
    expect((revealed.gemini_cli as Record<string, unknown>).api_key).toBe(rawKey);
    expect((revealed.gemini_cli as Record<string, unknown>).updated_at).toBe("2026-12-28T09:00:00.000Z");
  });

  it("supports masked browser GET, validated PUT (encrypted at rest + audit + device nudge), chat LLM preservation, and DELETE clear", async () => {
    const settings = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_DEBUG: "1",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-standalone",
    });
    const alice = makeUser();
    const { db, auditEntries } = makeMockDb(
      [alice],
      [{ userId: alice.id, collectorTokenHash: "dev-mac-hash", isArchived: false }],
    );
    const sendJsonSpy = vi.spyOn(wsManager, "sendJson").mockResolvedValue(true);
    const app = createApp({ settings, db, redis: () => null });
    const jwt = await createAccessToken(alice.id, alice.role, SECRET, 60);
    const authHeaders = { authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    // 1) Initial GET returns unconfigured with Cache-Control: no-store
    const g0 = await app.request("/api/profile/llm/gemini-cli", { headers: authHeaders });
    expect(g0.status).toBe(200);
    expect(g0.headers.get("cache-control")).toBe("no-store");
    expect(await g0.json()).toEqual({ configured: false, masked_key: "", updated_at: null });

    // 2) PUT rejects invalid keys (empty, whitespace, too short, too long, control chars, masked bullets)
    for (const badKey of [
      "",
      "   ",
      "short",
      "AIzaSy has space 12345",
      "AIzaSyTab\t1234567890",
      "AIzaSyNewline\n1234567890",
      "AIz••••xyz12345",
      "A".repeat(257),
      null,
      123456789012,
    ]) {
      const badRes = await app.request("/api/profile/llm/gemini-cli", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ api_key: badKey }),
      });
      expect(badRes.status, `badKey=${String(badKey)}`).toBe(422);
    }

    // 3) PUT valid key (with surrounding whitespace trimmed) seals at rest, masks response, audits without secret, and nudges device
    const plainKey = "AIzaSyValidTestKey_9876543210xyz";
    const putRes = await app.request("/api/profile/llm/gemini-cli", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ api_key: `  ${plainKey}  ` }),
    });
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get("cache-control")).toBe("no-store");
    const putBody = (await putRes.json()) as {
      ok: boolean;
      configured: boolean;
      masked_key: string;
      updated_at: string;
    };
    expect(putBody.ok).toBe(true);
    expect(putBody.configured).toBe(true);
    expect(putBody.masked_key).toBe(maskSecret(plainKey));
    expect(putBody.masked_key).toBe("AIz••••xyz");
    expect(JSON.stringify(putBody)).not.toContain(plainKey);
    expect(typeof putBody.updated_at).toBe("string");

    // Stored encrypted in DB with enc:v1:
    const storedSub = alice.llmSettings.gemini_cli as Record<string, unknown>;
    expect(isSealed(storedSub.api_key)).toBe(true);
    expect(String(storedSub.api_key).startsWith("enc:v1:")).toBe(true);
    expect(String(storedSub.api_key)).not.toContain(plainKey);

    // Audit log recorded without leaking key
    const updateAudit = auditEntries.find((a) => a.action === "llm.gemini_cli_key_updated");
    expect(updateAudit).toBeDefined();
    expect(JSON.stringify(updateAudit)).not.toContain(plainKey);

    // Online device nudged with commands_pending (no secret in WS message)
    expect(sendJsonSpy).toHaveBeenCalledWith("dev-mac-hash", { type: "commands_pending" });

    // 4) Browser GET returns masked key only, never plaintext
    const g1 = await app.request("/api/profile/llm/gemini-cli", { headers: authHeaders });
    expect(g1.status).toBe(200);
    expect(g1.headers.get("cache-control")).toBe("no-store");
    const g1Body = (await g1.json()) as { configured: boolean; masked_key: string; updated_at: string | null };
    expect(g1Body).toEqual({
      configured: true,
      masked_key: "AIz••••xyz",
      updated_at: putBody.updated_at,
    });
    expect(JSON.stringify(g1Body)).not.toContain(plainKey);

    // 5) Saving main chat LLM settings preserves encrypted gemini_cli and never leaks plaintext in response
    const chatSave = await app.request("/api/profile/llm", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        custom_enabled: true,
        provider: "deepseek",
        base_url: "https://api.deepseek.com/v1",
        api_key: "sk-chat-12345678",
        primary_model: "deepseek-chat",
        background_model: "deepseek-chat",
      }),
    });
    expect(chatSave.status).toBe(200);
    const chatBodyText = await chatSave.text();
    expect(chatBodyText).not.toContain(plainKey);
    expect(isSealed((alice.llmSettings.gemini_cli as Record<string, unknown>).api_key)).toBe(true);
    expect((revealLlmSettings(alice.llmSettings, settings).gemini_cli as Record<string, unknown>).api_key).toBe(plainKey);

    // 6) DELETE clears gemini_cli, writes audit log, and resets browser GET
    const delRes = await app.request("/api/profile/llm/gemini-cli", {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(delRes.headers.get("cache-control")).toBe("no-store");
    expect(await delRes.json()).toEqual({
      ok: true,
      configured: false,
      masked_key: "",
      updated_at: null,
    });
    expect(alice.llmSettings.gemini_cli).toBeUndefined();
    expect(auditEntries.some((a) => a.action === "llm.gemini_cli_key_cleared")).toBe(true);

    const g2 = await app.request("/api/profile/llm/gemini-cli", { headers: authHeaders });
    expect(await g2.json()).toEqual({ configured: false, masked_key: "", updated_at: null });
  });

  it("restricts GET /api/profile/llm/gemini-cli/runtime strictly to collector token and isolates users", async () => {
    const settings = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_REDIS_URL: "none",
    });
    const plainKey = "AIzaSyRuntimeCollectorKey_20261228";
    const updatedAt = "2026-12-28T09:10:00.000Z";
    const alice = makeUser({
      id: "11111111-1111-4111-8111-111111111111",
      collectorToken: "ct-alice-0123456789",
      llmSettings: sealLlmSettings({ gemini_cli: { api_key: plainKey, updated_at: updatedAt } }, settings),
    });
    const bob = makeUser({
      id: "22222222-2222-4222-8222-222222222222",
      email: "bob@example.com",
      collectorToken: "ct-bob-9876543210",
      llmSettings: {},
    });
    const { db } = makeMockDb([alice, bob]);
    const app = createApp({ settings, db, redis: () => null });
    const aliceJwt = await createAccessToken(alice.id, alice.role, SECRET, 60);

    // 1) Unauthenticated (missing x-collector-token) -> rejected (422)
    const rUnauth = await app.request("/api/profile/llm/gemini-cli/runtime");
    expect([401, 422]).toContain(rUnauth.status);
    expect(await rUnauth.text()).not.toContain(plainKey);

    // 2) Normal browser JWT (no collector token) -> rejected (422)
    const rJwt = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { authorization: `Bearer ${aliceJwt}` },
    });
    expect([401, 422]).toContain(rJwt.status);
    expect(await rJwt.text()).not.toContain(plainKey);

    // 3) Invalid collector token -> 401
    const rBadTok = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { "x-collector-token": "wrong-token" },
    });
    expect(rBadTok.status).toBe(401);

    // 4) Owner's collector token -> 200 with decrypted key & Cache-Control: no-store
    const rAlice = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { "x-collector-token": alice.collectorToken },
    });
    expect(rAlice.status).toBe(200);
    expect(rAlice.headers.get("cache-control")).toBe("no-store");
    expect(await rAlice.json()).toEqual({
      configured: true,
      api_key: plainKey,
      updated_at: updatedAt,
    });

    // 5) Another user's collector token -> sees only their own (unconfigured) state, never Alice's key
    const rBob = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { "x-collector-token": bob.collectorToken },
    });
    expect(rBob.status).toBe(200);
    expect(rBob.headers.get("cache-control")).toBe("no-store");
    const bobBody = await rBob.json();
    expect(bobBody).toEqual({
      configured: false,
      api_key: null,
      updated_at: null,
    });
    expect(JSON.stringify(bobBody)).not.toContain(plainKey);
  });

  it("supports ETag / If-None-Match 304 on GET /api/profile/llm/gemini-cli/runtime without decrypting on hit and invalidates on update/delete", async () => {
    const settings = loadSettings({
      MEMENTO_SECRET_KEY: SECRET,
      MEMENTO_DEBUG: "1",
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-standalone",
    });
    const key1 = "AIzaSyRuntimeEtagKeyOne_1234567890";
    const key2 = "AIzaSyRuntimeEtagKeyTwo_0987654321";
    const updatedAt1 = "2026-12-28T10:00:00.000Z";
    const sealed1 = sealLlmSettings(
      { api_key: "sk-chat-key-for-trap", gemini_cli: { api_key: key1, updated_at: updatedAt1 } },
      settings,
    );
    let revealTouchedTopLevelApiKey = 0;
    const sealedChatCipher = sealed1.api_key;
    delete sealed1.api_key;
    Object.defineProperty(sealed1, "api_key", {
      enumerable: true,
      configurable: true,
      get() {
        revealTouchedTopLevelApiKey += 1;
        return sealedChatCipher;
      },
    });

    const alice = makeUser({
      id: "33333333-3333-4333-8333-333333333333",
      collectorToken: "ct-alice-etag-token-0123456789",
      llmSettings: sealed1,
    });
    const { db } = makeMockDb([alice]);
    const app = createApp({ settings, db, redis: () => null });
    const jwt = await createAccessToken(alice.id, alice.role, SECRET, 60);
    const collectorHeaders = { "x-collector-token": alice.collectorToken };
    const authHeaders = { authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    // 1) First call -> 200 with ETag, Cache-Control: no-store, and decrypted payload
    const r1 = await app.request("/api/profile/llm/gemini-cli/runtime", { headers: collectorHeaders });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("no-store");
    const etag1 = r1.headers.get("etag");
    expect(etag1).toMatch(/^"[0-9a-f]{64}"$/);
    expect(await r1.json()).toEqual({
      configured: true,
      api_key: key1,
      updated_at: updatedAt1,
    });
    expect(revealTouchedTopLevelApiKey).toBeGreaterThan(0);

    // 2) Second call with matching If-None-Match -> 304 empty body, skips revealLlmSettings decryption
    const countBefore304 = revealTouchedTopLevelApiKey;
    const r2 = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": etag1! },
    });
    expect(r2.status).toBe(304);
    expect(r2.headers.get("etag")).toBe(etag1);
    expect(r2.headers.get("cache-control")).toBe("no-store");
    expect(await r2.text()).toBe("");
    expect(revealTouchedTopLevelApiKey).toBe(countBefore304);

    // 3) Weak ETag (W/"...") and comma-separated If-None-Match also match and return 304
    const rWeak = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": `"other", W/${etag1!}` },
    });
    expect(rWeak.status).toBe(304);
    expect(rWeak.headers.get("etag")).toBe(etag1);
    expect(rWeak.headers.get("cache-control")).toBe("no-store");
    expect(await rWeak.text()).toBe("");
    expect(revealTouchedTopLevelApiKey).toBe(countBefore304);

    // 4) Non-matching If-None-Match -> 200 with payload
    const rMiss = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": '"deadbeef"' },
    });
    expect(rMiss.status).toBe(200);
    expect(rMiss.headers.get("etag")).toBe(etag1);
    expect(await rMiss.json()).toEqual({
      configured: true,
      api_key: key1,
      updated_at: updatedAt1,
    });

    // 5) Updating key via PUT changes ETag; stale ETag gets 200 with fresh key, new ETag gets 304
    const putRes = await app.request("/api/profile/llm/gemini-cli", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ api_key: key2 }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { updated_at: string };

    const r3 = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": etag1! },
    });
    expect(r3.status).toBe(200);
    expect(r3.headers.get("cache-control")).toBe("no-store");
    const etag2 = r3.headers.get("etag");
    expect(etag2).toMatch(/^"[0-9a-f]{64}"$/);
    expect(etag2).not.toBe(etag1);
    expect(await r3.json()).toEqual({
      configured: true,
      api_key: key2,
      updated_at: putBody.updated_at,
    });

    const r3Hit = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": etag2! },
    });
    expect(r3Hit.status).toBe(304);
    expect(r3Hit.headers.get("etag")).toBe(etag2);
    expect(r3Hit.headers.get("cache-control")).toBe("no-store");
    expect(await r3Hit.text()).toBe("");

    // 6) Deleting key via DELETE changes ETag again; previous ETag gets 200 unconfigured, new ETag gets 304
    const delRes = await app.request("/api/profile/llm/gemini-cli", {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);

    const r4 = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": etag2! },
    });
    expect(r4.status).toBe(200);
    expect(r4.headers.get("cache-control")).toBe("no-store");
    const etag3 = r4.headers.get("etag");
    expect(etag3).toMatch(/^"[0-9a-f]{64}"$/);
    expect(etag3).not.toBe(etag2);
    expect(etag3).not.toBe(etag1);
    expect(await r4.json()).toEqual({
      configured: false,
      api_key: null,
      updated_at: null,
    });

    const r4Hit = await app.request("/api/profile/llm/gemini-cli/runtime", {
      headers: { ...collectorHeaders, "if-none-match": etag3! },
    });
    expect(r4Hit.status).toBe(304);
    expect(r4Hit.headers.get("etag")).toBe(etag3);
    expect(r4Hit.headers.get("cache-control")).toBe("no-store");
    expect(await r4Hit.text()).toBe("");
  });
});
