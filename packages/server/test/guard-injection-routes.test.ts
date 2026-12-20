import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { machines, users } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_guard_service.py (the async half, through the HTTP routes): what a device's
// injection carries (the completion guard's tools, the blueprint switch) and how the switches reach devices at once
// (the injection cache busted), and the device's reports (injection, blueprint, MCP) each replacing only their own
// part of its status (2026-12-04).
describe.skipIf(!TEST_DB)("the profile injection and device status (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const setup = async (proactiveSettings: Record<string, unknown> = {}, profileStatus: Record<string, unknown> = {}) => {
    const u = await addUser(ctx.db, { proactiveSettings });
    const device = `dev-${crypto.randomUUID().slice(0, 8)}`;
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac", collectorTokenHash: device, userId: u.id, profileTargetsOff: ["gemini", "antigravity", "workbuddy", "openclaw"], profileStatus }).returning();
    const collector = { "x-collector-token": u.collectorToken!, "x-device-id": device, "content-type": "application/json" };
    const jwt = { authorization: `Bearer ${await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60)}`, "content-type": "application/json" };
    const injection = async () => (await (await ctx.app.request("/api/profile/injection", { headers: collector })).json()) as Record<string, unknown>;
    const report = (path: string, body: unknown) => ctx.app.request(path, { method: "POST", headers: collector, body: JSON.stringify(body) });
    const status = async () => (await ctx.db.select().from(machines).where(eq(machines.id, m!.id)))[0]!.profileStatus as Record<string, Record<string, unknown>>;
    const settings = async () => (await ctx.db.select().from(users).where(eq(users.id, u.id)))[0]!.proactiveSettings;
    return { u, collector, jwt, injection, report, status, settings };
  };

  it("the guard is off by default, and toggling it on/off reaches the device at once", async () => {
    const s = await setup({ morning_brief_time: "08:00" });
    expect(((await s.injection()).guards as { completion_evidence: string[] }).completion_evidence).toEqual([]);
    const onRes = await ctx.app.request("/api/learning/guard", { method: "PUT", headers: s.jwt, body: JSON.stringify({ enabled: true }) });
    expect(await onRes.json()).toEqual({ enabled: true });
    expect(((await s.injection()).guards as { completion_evidence: string[] }).completion_evidence).toEqual(["claude_code", "codex"]); // cache busted
    const offRes = await ctx.app.request("/api/learning/guard", { method: "PUT", headers: s.jwt, body: JSON.stringify({ enabled: false }) });
    expect(await offRes.json()).toEqual({ enabled: false });
    expect(await s.settings()).toEqual({ morning_brief_time: "08:00", completion_guard: false }); // other settings kept
    expect(((await s.injection()).guards as { completion_evidence: string[] }).completion_evidence).toEqual([]); // cache busted
  });

  it("the blueprint switch is on unless turned off, and reaches the device at once", async () => {
    const s = await setup({ morning_brief_time: "08:00" });
    expect((await s.injection()).blueprint).toEqual({ auto: true });
    const res = await ctx.app.request("/api/profile/blueprint/settings", { method: "PUT", headers: s.jwt, body: JSON.stringify({ auto: false }) });
    expect(await res.json()).toEqual({ auto: false });
    expect(await s.settings()).toEqual({ morning_brief_time: "08:00", blueprint_auto: false });
    expect((await s.injection()).blueprint).toEqual({ auto: false });
  });

  it("each report replaces only its own part of the device's status", async () => {
    const s = await setup({}, { guards: { results: { codex: "written" } } });
    const failed = Array.from({ length: 25 }, (_, i) => ({ name: `repo${i}`, reason: `exit 1: ${"x".repeat(300)}` }));
    expect((await s.report("/api/profile/blueprint/status", { runtime: "/Applications/Memento.app/x", generator_version: 20261111, ok: 3, no_hooks: 1, failed })).status).toBe(200);
    let st = await s.status();
    expect([st.blueprint!.ok, st.blueprint!.no_hooks, st.blueprint!.failed_total, st.blueprint!.python]).toEqual([3, 1, 25, null]);
    expect(st.blueprint!.runtime).toBe("/Applications/Memento.app/x");
    expect((st.blueprint!.failed as { reason: string }[]).length).toBe(20);
    expect((st.blueprint!.failed as { reason: string }[])[0]!.reason).toHaveLength(200);
    expect(st.guards).toEqual({ results: { codex: "written" } });

    await s.report("/api/profile/mcp/status", { results: { claude_code: "repaired", codex: `error: ${"x".repeat(300)}`, vim: "added" } });
    st = await s.status();
    expect(Object.keys(st.mcp!.results as object).sort()).toEqual(["claude_code", "codex"]); // unknown tools dropped
    expect(((st.mcp!.results as Record<string, string>).codex)).toHaveLength(200);
    expect(st.mcp).toHaveProperty("reported_at");
    expect(st.blueprint!.ok).toBe(3);

    await s.report("/api/profile/injection/status", { version: 4, results: { claude_code: "written" } });
    st = await s.status();
    expect(st.version).toBe(4);
    expect(st.blueprint!.ok).toBe(3);
    expect((st.mcp!.results as Record<string, string>).claude_code).toBe("repaired");
    expect(st.guards).toEqual({ results: { codex: "written" } });
  });

  it("another account's device isn't reported for", async () => {
    const s = await setup();
    const other = await addUser(ctx.db);
    const res = await ctx.app.request("/api/profile/injection/status", { method: "POST", headers: { ...s.collector, "x-collector-token": other.collectorToken! }, body: JSON.stringify({ version: 1, results: {} }) });
    expect(res.status).toBe(404);
  });
});
