import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_ensure_by_session.py: picking a session reuses the conversation it continues in
// (one per session, the user's rule: 续接会话接在原会话上，避免会话数量不断增长). A conversation that let go of the
// session (its session_id cleared) got another empty conversation of the same title on every pick (issue #17).
describe.skipIf(!TEST_DB)("a conversation per agent session (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}`, "content-type": "application/json" };
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  const ensure = async (sessionId: string) => {
    const res = await ctx.app.request("/api/ask/conversations/ensure-by-session", { method: "POST", headers: auth, body: JSON.stringify({ session_id: sessionId, execution_mode: "claude", cwd: "/repo" }) });
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; session_id: string; execution_mode: string };
  };
  const forSession = async (sid: string) => (await ctx.db.select().from(askConversations).where(eq(askConversations.userId, user.id))).filter((c) => (c.config as Record<string, unknown>).origin_session_id === sid || (c.config as Record<string, unknown>).session_id === sid);

  it("makes one remembering the session, and picking it again reuses it", async () => {
    const first = await ensure("0198a3b4-0000-7000-8000-000000000001");
    expect([first.session_id, first.execution_mode]).toEqual(["0198a3b4-0000-7000-8000-000000000001", "claude"]);
    const again = await ensure("0198a3b4-0000-7000-8000-000000000001");
    expect(again.id).toBe(first.id);
    expect(await forSession("0198a3b4-0000-7000-8000-000000000001")).toHaveLength(1);
  });

  it("two picks at the same moment make one conversation (locked per user and session)", async () => {
    const [a, b] = await Promise.all([ensure("0198a3b4-0000-7000-8000-000000000002"), ensure("0198a3b4-0000-7000-8000-000000000002")]);
    expect(a.id).toBe(b.id);
    expect(await forSession("0198a3b4-0000-7000-8000-000000000002")).toHaveLength(1);
  });

  it("the conversation bound to the session comes first; an empty one that let go of it is reused, not duplicated", async () => {
    const sid = "0198a3b4-0000-7000-8000-000000000003";
    const bound = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: bound, userId: user.id, title: "bound", turns: [{ role: "user", content: "hi" }], messageCount: 1, config: { session_id: sid } });
    expect((await ensure(sid)).id).toBe(bound);

    const sid2 = "0198a3b4-0000-7000-8000-000000000004";
    const empty = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: empty, userId: user.id, title: "empty", turns: [], config: { origin_session_id: sid2, session_id: "" } });
    expect((await ensure(sid2)).id).toBe(empty);
    expect((await ensure(sid2)).id).toBe(empty);
  });

  it("someone else's conversation for the same session isn't taken", async () => {
    const other = await addUser(ctx.db);
    const sid = "0198a3b4-0000-7000-8000-000000000005";
    const theirs = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: theirs, userId: other.id, title: "theirs", turns: [], config: { session_id: sid } });
    expect((await ensure(sid)).id).not.toBe(theirs);
  });
});
