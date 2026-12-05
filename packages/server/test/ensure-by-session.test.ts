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

  it("returns tail-40 pagination metadata and atomic active_run without loading full long turns", async () => {
    const { askRuns } = await import("../src/services/ask-runs");
    const sid = "0198a3b4-0000-7000-8000-000000000006";
    const convId = crypto.randomUUID();
    const turns = Array.from({ length: 55 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn-${i}`,
    }));
    await ctx.db.insert(askConversations).values({
      id: convId,
      userId: user.id,
      title: "long session",
      turns,
      messageCount: turns.length,
      config: { session_id: sid, execution_mode: "claude" },
    });

    // 1) Idle: defaults to tail 40 turns + pagination metadata + active_run: null
    const idleRes = await ctx.app.request("/api/ask/conversations/ensure-by-session", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ session_id: sid, execution_mode: "claude" }),
    });
    expect(idleRes.status).toBe(200);
    const idleBody = (await idleRes.json()) as {
      id: string;
      turns: { content: string }[];
      total_turns: number;
      has_more: boolean;
      offset: number;
      active_run: unknown;
    };
    expect(idleBody.id).toBe(convId);
    expect(idleBody.turns).toHaveLength(40);
    expect(idleBody.total_turns).toBe(55);
    expect(idleBody.has_more).toBe(true);
    expect(idleBody.offset).toBe(15);
    expect(idleBody.turns[0]!.content).toBe("turn-15");
    expect(idleBody.turns.at(-1)!.content).toBe("turn-54");
    expect(idleBody.active_run).toBeNull();

    // 2) Active run: embeds active_run atomically and honors custom limit
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const deps = { settings: ctx.settings, db: ctx.db, redis: () => null } as never;
    const run = await askRuns.start(deps, convId, user, "长会话续接任务", async function* () {
      yield `data: ${JSON.stringify({ type: "task_progress", status: "running" })}\n\n`;
      await hold;
      yield `data: ${JSON.stringify({ type: "done" })}\n\n`;
    });
    try {
      const activeRes = await ctx.app.request("/api/ask/conversations/ensure-by-session", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ session_id: sid, execution_mode: "claude", limit: 12 }),
      });
      expect(activeRes.status).toBe(200);
      const activeBody = (await activeRes.json()) as {
        turns: { content: string }[];
        total_turns: number;
        has_more: boolean;
        offset: number;
        active_run: { done: boolean; question: string } | null;
      };
      expect(activeBody.turns).toHaveLength(12);
      expect(activeBody.total_turns).toBe(55);
      expect(activeBody.has_more).toBe(true);
      expect(activeBody.offset).toBe(43);
      expect(activeBody.active_run).toMatchObject({ done: false, question: "长会话续接任务" });
    } finally {
      release();
      await run.waitDone(2000);
    }
  });
});
