import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { deviceTasks } from "../src/db/pulled/schema";
import { addFollowup, peekFollowups, popFollowups, removeFollowup } from "../src/services/ask-followups";
import { wsManager } from "../src/services/ws-manager";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_followups.py: follow-ups sent while an answer runs are kept per conversation
// (without Redis: this process), handed out once in order; one sent to a task that can't take it any more is kept
// for the next message instead of lost (the user's rule: 追问在回答中发送，送不进去就由服务端保管).
describe("the follow-up queue (no Redis)", () => {
  it("adds and pops in order, once; the same text isn't queued twice; blanks aren't queued", async () => {
    const c = crypto.randomUUID();
    expect(await addFollowup("u", c, "先看日志", 2)).toBe(true);
    expect(await addFollowup("u", c, "  再跑测试 ", 3)).toBe(true);
    expect(await addFollowup("u", c, "先看日志")).toBe(false);
    expect(await addFollowup("u", c, "   ")).toBe(false);
    expect((await peekFollowups("u", c)).map((i) => i.text)).toEqual(["先看日志", "再跑测试"]);
    expect((await popFollowups("u", c)).map((i) => i.text)).toEqual(["先看日志", "再跑测试"]);
    expect(await popFollowups("u", c)).toEqual([]);
    expect(await peekFollowups("u", crypto.randomUUID())).toEqual([]);
  });

  it("can be withdrawn; users are separate", async () => {
    const c = crypto.randomUUID();
    await addFollowup("u", c, "撤回这条");
    await addFollowup("u", c, "留着");
    expect(await removeFollowup("u", c, "撤回这条")).toBe(true);
    expect(await removeFollowup("u", c, "没有这条")).toBe(false);
    expect((await popFollowups("u", c)).map((i) => i.text)).toEqual(["留着"]);
    await addFollowup("u1", c, "只给 u1");
    expect(await popFollowups("u2", c)).toEqual([]);
    expect(await popFollowups("u1", c)).toHaveLength(1);
  });
});

describe.skipIf(!TEST_DB)("a follow-up sent to a task (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  beforeAll(async () => {
    ctx = await setupApp({ MEMENTO_REMOTE_EXEC: "1" });
    user = await addUser(ctx.db);
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}`, "content-type": "application/json" };
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  const task = async (status: string) => {
    const id = crypto.randomUUID();
    const conv = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({ id, deviceId: "dev-x", userId: user.id, action: "agent", status, payload: { conversation_id: conv, prompt: "x" }, timeoutSeconds: 600 });
    return { id, conv };
  };
  const send = async (id: string) => (await (await ctx.app.request(`/api/tasks/${id}/input`, { method: "POST", headers: auth, body: JSON.stringify({ input: "补一句" }) })).json()) as Record<string, unknown>;

  it("a finished task keeps it for the conversation's next message", async () => {
    const t = await task("succeeded");
    expect(await send(t.id)).toMatchObject({ ok: false, queued: true });
    expect((await popFollowups(user.id, t.conv)).map((i) => i.text)).toEqual(["补一句"]);
  });

  it("a device that's offline keeps it too", async () => {
    const t = await task("running");
    expect(await send(t.id)).toEqual({ ok: false, queued: true });
    expect((await popFollowups(user.id, t.conv)).map((i) => i.text)).toEqual(["补一句"]);
  });

  it("a running task on a connected device takes it", async () => {
    const t = await task("running");
    const orig = wsManager.sendInput.bind(wsManager);
    wsManager.sendInput = async () => true;
    try {
      expect(await send(t.id)).toEqual({ ok: true });
    } finally {
      wsManager.sendInput = orig;
    }
    expect(await popFollowups(user.id, t.conv)).toEqual([]);
    expect((await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, t.id)))[0]!.status).toBe("running");
  });
});
