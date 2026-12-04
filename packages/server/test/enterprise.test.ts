import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import { accessLogs, machines, users } from "../src/db/pulled/schema";
import { getAiProviders } from "../src/services/ai-provider";
import { hostAllowed, modelEndpointViolation } from "../src/services/enterprise-policy";
import { reveal, seal } from "../src/services/secret-box";
import { seesAll } from "../src/services/visibility";
import { makeState, readState, resolveSsoUser } from "../src/routes/sso";
import { addUser, json, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_enterprise.py: admin scope, model endpoint policy, encrypted keys, audit, password
// sign-in off, SSO and SCIM. The TS port shipped none of these tests (2026-12-04).
const S = (env: Record<string, string> = {}) => loadSettings({ MEMENTO_SECRET_KEY: "enterprise-test-secret", ...env });

describe("admin scope", () => {
  it("admins and the owner see everyone by default; under 'own' only their own, still admins", () => {
    const all = S({ MEMENTO_ADMIN_SCOPE: "all" });
    const own = S({ MEMENTO_ADMIN_SCOPE: "own" });
    expect([seesAll({ role: "admin" }, all), seesAll({ role: "owner" }, all), seesAll({ role: "viewer" }, all)]).toEqual([true, true, false]);
    expect([seesAll({ role: "admin" }, own), seesAll({ role: "owner" }, own)]).toEqual([false, false]);
  });
});

describe("model endpoint policy", () => {
  it("any endpoint when unrestricted", () => {
    expect(modelEndpointViolation({ base_url: "https://api.x.com/v1" }, S())).toBeNull();
  });

  it("only listed hosts and subdomains of a wildcard; a lookalike isn't a subdomain", () => {
    const s = S({ MEMENTO_ALLOWED_MODEL_HOSTS: "llm.corp.example.com, *.ai.example.com" });
    const ok = (d: Record<string, unknown>) => modelEndpointViolation(d, s);
    expect(ok({ base_url: "https://llm.corp.example.com/v1" })).toBeNull();
    expect(ok({ base_url: "https://gpu1.ai.example.com/v1" })).toBeNull();
    expect(ok({ base_url: "https://ai.example.com" })).toBeNull();
    expect(ok({ base_url: "https://api.openai.com/v1" })).toContain("api.openai.com");
    expect(ok({ base_url: "https://llm.corp.example.com", fallback_base_url: "https://evil.example.net" })).not.toBeNull();
    expect(ok({ base_url: "https://notai.example.com" })).not.toBeNull();
    expect(hostAllowed("https://notai.example.com", s)).toBe(false);
  });

  it("a user's own endpoint outside the allowed ones isn't used", () => {
    const custom = { custom_enabled: true, base_url: "https://api.openai.com/v1", api_key: "sk-x", model: "m" };
    const names = (env: Record<string, string>) => getAiProviders(S(env), { customSettings: custom }, {}).map((p) => p.name);
    expect(names({ MEMENTO_ALLOWED_MODEL_HOSTS: "llm.corp.example.com" })).not.toContain("user_custom");
    expect(names({})).toContain("user_custom");
  });
});

describe("secret box", () => {
  it("seal/reveal round trip, plain text passes through, sealing twice is the same", () => {
    const s = S();
    const sealed = seal("sk-live-123", s);
    expect(sealed.startsWith("enc:v1:")).toBe(true);
    expect(sealed).not.toContain("sk-live-123");
    expect(reveal(sealed, s)).toBe("sk-live-123");
    expect(seal(sealed, s)).toBe(sealed);
    expect(reveal("sk-old-plain", s)).toBe("sk-old-plain");
    expect(seal("", s)).toBe("");
  });

  it("a changed key reads as no key instead of failing", () => {
    const sealed = seal("sk-live-123", S());
    expect(reveal(sealed, S({ MEMENTO_DATA_KEY: "another-key" }))).toBe("");
  });
});

describe("SSO state", () => {
  it("is signed and expires", () => {
    const state = makeState("k", "/x");
    expect(readState("k", state)!.next).toBe("/x");
    const [payload, sig] = state.split(".") as [string, string];
    expect(readState("k", `${payload}.${"0".repeat(sig.length)}`)).toBeNull();
    expect(readState("other-key", state)).toBeNull();
  });
});

describe.skipIf(!TEST_DB)("enterprise routes and SSO accounts (against Postgres)", () => {
  const ISSUER = "https://idp.corp.example.com/realms/corp";
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp({
      MEMENTO_ADMIN_SCOPE: "own",
      MEMENTO_ALLOWED_MODEL_HOSTS: "llm.corp.example.com",
      MEMENTO_SCIM_TOKEN: "scim-tok",
      MEMENTO_PASSWORD_LOGIN: "false",
      MEMENTO_REMOTE_EXEC: "1",
      MEMENTO_OIDC_ISSUER: ISSUER,
      MEMENTO_OIDC_CLIENT_ID: "memento",
      MEMENTO_OIDC_CLIENT_SECRET: "s3cret",
      MEMENTO_OIDC_ALLOWED_DOMAINS: "corp.example.com",
      MEMENTO_OIDC_ADMIN_GROUP: "memento-admins",
      MEMENTO_OIDC_AUTO_CREATE: "true",
    });
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  const bearer = async (u: { id: string; role: string }) => ({ authorization: `Bearer ${await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60)}` });

  it("under 'own' an admin can't send commands to someone else's device", async () => {
    await addUser(ctx.db, { role: "owner" });
    const admin = await addUser(ctx.db, { role: "admin" });
    const other = await addUser(ctx.db);
    const [theirs] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "their-laptop", collectorTokenHash: "their-hash", userId: other.id, lastHeartbeat: new Date().toISOString() }).returning();
    const res = await ctx.app.request(`/api/tasks/dispatch/${theirs!.id}`, json({ action: "shell", payload: { command: "ls" }, timeout_seconds: 60 }, await bearer(admin)));
    expect(res.status).toBe(404);
  });

  it("under 'own' the user list doesn't hand out other people's collector tokens", async () => {
    const admin = await addUser(ctx.db, { role: "admin", collectorToken: "a".repeat(64) });
    const other = await addUser(ctx.db, { collectorToken: "b".repeat(64) });
    const rows = (await (await ctx.app.request("/api/admin/users", { headers: await bearer(admin) })).json()) as { id: string; collector_token: string | null }[];
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[admin.id]!.collector_token).toBe("a".repeat(64));
    expect(byId[other.id]?.collector_token ?? null).toBeNull();
  });

  it("a disabled account's collector token stops working", async () => {
    const u = await addUser(ctx.db, { status: "disabled", collectorToken: "t".repeat(64) });
    const res = await ctx.app.request("/api/ingest/heartbeat", { method: "POST", headers: { "x-collector-token": u.collectorToken!, "x-device-id": "d", "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("saving model settings stores the key encrypted and never returns it; a disallowed endpoint is refused", async () => {
    const u = await addUser(ctx.db);
    const h = { ...(await bearer(u)), "content-type": "application/json" };
    const ok = await ctx.app.request("/api/profile/llm", { method: "PUT", headers: h, body: JSON.stringify({ custom_enabled: true, base_url: "https://llm.corp.example.com/v1", api_key: "sk-secret-value-9999", model: "corp-model" }) });
    expect(ok.status).toBe(200);
    expect(await ok.text()).not.toContain("sk-secret-value-9999");
    const [row] = await ctx.db.select().from(users).where(eq(users.id, u.id));
    const stored = (row!.llmSettings as { api_key: string }).api_key;
    expect(stored.startsWith("enc:v1:")).toBe(true);
    expect(reveal(stored, ctx.settings)).toBe("sk-secret-value-9999");
    const got = await ctx.app.request("/api/profile/llm", { headers: h });
    const gotText = await got.text();
    expect(gotText).not.toContain("sk-secret-value-9999");
    expect(JSON.parse(gotText).settings?.has_api_key ?? JSON.parse(gotText).has_api_key).toBe(true);
    const p = getAiProviders(ctx.settings, { user: row! }, {}).find((x) => x.name === "user_custom");
    expect(p?.apiKey).toBe("sk-secret-value-9999");

    const refused = await ctx.app.request("/api/profile/llm", { method: "PUT", headers: h, body: JSON.stringify({ custom_enabled: true, base_url: "https://api.openai.com/v1", api_key: "k", model: "m" }) });
    expect(refused.status).toBe(403);
    const [after] = await ctx.db.select().from(users).where(eq(users.id, u.id));
    expect((after!.llmSettings as { base_url: string }).base_url).toBe("https://llm.corp.example.com/v1");
  });

  it("changing a role is audited with before and after", async () => {
    const owner = (await ctx.db.select().from(users).where(eq(users.role, "owner")))[0]!;
    const target = await addUser(ctx.db);
    const res = await ctx.app.request(`/api/admin/users/${target.id}`, { method: "PUT", headers: { ...(await bearer(owner)), "content-type": "application/json" }, body: JSON.stringify({ role: "admin" }) });
    expect(res.status).toBe(200);
    const logs = await ctx.db.select().from(accessLogs).where(eq(accessLogs.action, "admin.user.update"));
    const entry = logs.find((l) => (l.metadata as Record<string, unknown>)?.target_user_id === target.id)!;
    const meta = entry.metadata as { before: { role: string }; after: { role: string }; audit: boolean };
    expect([meta.before.role, meta.after.role, meta.audit]).toEqual(["viewer", "admin", true]);
  });

  it("with password sign-in off only the owner still signs in with a password", async () => {
    for (const [role, allowed] of [["viewer", false], ["admin", false], ["owner", true]] as const) {
      const u = await addUser(ctx.db, { role });
      const res = await ctx.app.request("/api/auth/login", json({ email: u.email, password: "pass-123456" }, { "x-real-ip": `10.9.0.${role.length}` }));
      expect(res.status).toBe(allowed ? 200 : 403);
    }
  }, 30_000);

  it("SSO: first sign-in creates the account with its group's role; other domains are turned away", async () => {
    const [user, err] = await resolveSsoUser(ctx.db, ctx.settings, { sub: "u1", email: "Li.Lei@corp.example.com", name: "李雷", groups: ["memento-admins"] });
    expect(err).toBeNull();
    expect([user!.email, user!.role, user!.oidcSubject, user!.status]).toEqual(["li.lei@corp.example.com", "admin", `${ISSUER}|u1`, "active"]);
    expect(await resolveSsoUser(ctx.db, ctx.settings, { sub: "u2", email: "x@gmail.com", email_verified: true })).toEqual([null, "sso_domain_not_allowed"]);
  });

  it("SSO: an existing account is linked by a vouched email and its role follows the groups; disabled can't sign in; the owner stays owner", async () => {
    const existing = await addUser(ctx.db, { role: "admin", email: "han.mei@corp.example.com" });
    const [user] = await resolveSsoUser(ctx.db, ctx.settings, { sub: "u3", email: "han.mei@corp.example.com", groups: [] });
    expect([user!.id, user!.oidcSubject, user!.role]).toEqual([existing.id, `${ISSUER}|u3`, "viewer"]);
    await addUser(ctx.db, { status: "disabled", email: "a@corp.example.com" });
    expect(await resolveSsoUser(ctx.db, ctx.settings, { sub: "u4", email: "a@corp.example.com" })).toEqual([null, "account_disabled"]);
    const owner = await addUser(ctx.db, { role: "owner", email: "boss@corp.example.com" });
    const [o] = await resolveSsoUser(ctx.db, ctx.settings, { sub: "u5", email: owner.email, groups: [] });
    expect(o!.role).toBe("owner");
  });

  describe("SCIM", () => {
    const scim = (path: string, init: RequestInit = {}, token = "scim-tok") =>
      ctx.app.request(`/api/scim/v2${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json", ...(init.headers as Record<string, string>) } });

    it("requests without the token are refused", async () => {
      expect((await scim("/Users", {}, "wrong")).status).toBe(401);
      expect((await scim("/Users")).status).toBe(200);
    });

    it("deactivating disables the account without deleting it, Azure AD's string boolean included; delete only disables", async () => {
      const u = await addUser(ctx.db);
      await scim(`/Users/${u.id}`, { method: "PATCH", body: JSON.stringify({ schemas: [], Operations: [{ op: "replace", path: "active", value: false }] }) });
      expect((await ctx.db.select().from(users).where(eq(users.id, u.id)))[0]!.status).toBe("disabled");
      await scim(`/Users/${u.id}`, { method: "PATCH", body: JSON.stringify({ Operations: [{ op: "Replace", value: { active: "True" } }] }) });
      expect((await ctx.db.select().from(users).where(eq(users.id, u.id)))[0]!.status).toBe("active");
      expect((await scim(`/Users/${u.id}`, { method: "DELETE" })).status).toBe(204);
      const rows = await ctx.db.select().from(users).where(eq(users.id, u.id));
      expect(rows.length).toBe(1);
      expect(rows[0]!.status).toBe("disabled");
    });

    it("the only owner can't be deactivated", async () => {
      // Earlier tests made more owners: leave one
      const owners = await ctx.db.select().from(users).where(eq(users.role, "owner"));
      for (const extra of owners.slice(1)) await ctx.db.update(users).set({ role: "admin" }).where(eq(users.id, extra.id));
      const owner = owners[0]!;
      const res = await scim(`/Users/${owner.id}`, { method: "PATCH", body: JSON.stringify({ Operations: [{ op: "replace", path: "active", value: false }] }) });
      expect(res.status).toBe(400);
      expect((await ctx.db.select().from(users).where(eq(users.id, owner.id)))[0]!.status).toBe("active");
    });

    it("create makes an active viewer and refuses duplicates", async () => {
      const body = JSON.stringify({ userName: "Zhao@Corp.example.com", displayName: "赵六", active: true });
      expect((await scim("/Users", { method: "POST", body })).status).toBe(201);
      const [created] = await ctx.db.select().from(users).where(eq(users.email, "zhao@corp.example.com"));
      expect([created!.role, created!.status]).toEqual(["viewer", "active"]);
      expect((await scim("/Users", { method: "POST", body })).status).toBe(409);
    });
  });
});
