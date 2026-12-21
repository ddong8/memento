import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { machines } from "../src/db/pulled/schema";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_agent_login.py: signing a device's agent CLIs in from the devices page
// (POST /api/devices/:id/agent-login) — forwarded to the device with the envelope stripped from the answer, bad
// requests refused, an offline device or a client too old to do it told apart, a device that doesn't answer a 504
// (2026-12-04).
const feature = vi.hoisted(() => ({ on: true }));
vi.mock("../src/services/device-reports", async (orig) => ({
  ...(await orig<typeof import("../src/services/device-reports")>()),
  deviceHasFeature: (_name: string, f: string) => f === "agent_login" && feature.on,
}));

describe.skipIf(!TEST_DB)("signing agents in on a device (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let auth: Record<string, string>;
  let deviceId: string;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    const u = await addUser(ctx.db);
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "vps3 (Linux)", collectorTokenHash: "tok-vps3", userId: u.id }).returning();
    deviceId = m!.id;
    auth = { authorization: `Bearer ${await createAccessToken(u.id, u.role, ctx.settings.secretKey, 60)}`, "content-type": "application/json" };
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    feature.on = true;
  });
  const call = (body: Record<string, unknown>) => ctx.app.request(`/api/devices/${deviceId}/agent-login`, { method: "POST", headers: auth, body: JSON.stringify(body) });

  it("forwards to the device and strips the envelope from its answer", async () => {
    vi.spyOn(wsManager, "hasDevice").mockImplementation((d: string) => d === "tok-vps3");
    const req = vi.spyOn(wsManager, "requestDevice").mockResolvedValue({ type: "agent_login_resp", req_id: "r1", agent: "codex", state: "waiting", url: "https://auth.openai.com/codex/device", user_code: "ABCD-12345" });
    const res = await call({ action: "start", agent: "codex" });
    expect(res.status).toBe(200);
    expect(req).toHaveBeenCalledWith("tok-vps3", { type: "agent_login_req", action: "start", agent: "codex", code: "" }, 30);
    expect(await res.json()).toEqual({ agent: "codex", state: "waiting", url: "https://auth.openai.com/codex/device", user_code: "ABCD-12345" });
  });

  it.each([
    [{ action: "rm -rf", agent: "codex" }],
    [{ action: "start", agent: "bash" }],
    [{ action: "start", agent: "" }],
    [{ action: "submit", agent: "claude", code: "x".repeat(5000) }],
  ])("refuses a bad request %j", async (body) => {
    const req = vi.spyOn(wsManager, "requestDevice");
    expect((await call(body)).status).toBe(400);
    expect(req).not.toHaveBeenCalled();
  });

  it("an offline device, and a client too old to do it, are told apart (409)", async () => {
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(false);
    const off = await call({ action: "status" });
    expect(off.status).toBe(409);
    expect(await off.text()).toContain("不在线");
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    feature.on = false;
    const old = await call({ action: "status" });
    expect(old.status).toBe(409);
    expect(await old.text()).toContain("1.0.106");
  });

  it("a device that doesn't answer in time is a 504", async () => {
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "requestDevice").mockResolvedValue({ error: "设备 30 秒没有回应", code: "timeout" });
    expect((await call({ action: "start", agent: "claude" })).status).toBe(504);
  });
});
