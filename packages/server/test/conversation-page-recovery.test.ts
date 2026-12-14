import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { askConversations, deviceTasks } from "../src/db/pulled/schema";
import { appendConversationTurns, loadConversationTurns, recordStoppedOrphans, recoverOrphanedTasksForConv } from "../src/services/ask-store";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_conversation_page_recovery.py: opening a long conversation one page at a time never
// shortens it. bd026047 handed the last 40 turns to the orphaned-task recovery, which wrote page + recovered back as
// the whole conversation (on prod one went from 410 turns to 42). Recovery appends and checks the whole conversation.
const T0 = Date.parse("2026-10-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
let seed = 0;
const taskIdOf = (i: number) => `00000000-0000-4000-${String(8000 + seed).padStart(4, "0")}-${String(i).padStart(12, "0")}`;
const makeTurns = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `turn ${i}`,
    created_at: at(i),
    ...(i % 2 ? { toolCalls: [{ id: `direct_${i}`, name: "run_on_device", result: { task_id: taskIdOf(i) } }] } : {}),
  }));

describe.skipIf(!TEST_DB)("opening a long conversation a page at a time (against Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let owner: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let convId: string;
  let orphanId: string;
  let TURNS = makeTurns(100);
  beforeAll(async () => {
    ctx = await setupApp();
    owner = await addUser(ctx.db, { role: "owner" });
    auth = { authorization: `Bearer ${await createAccessToken(owner.id, owner.role, ctx.settings.secretKey, 60)}` };
  });
  beforeEach(async () => {
    seed += 1;
    TURNS = makeTurns(100);
    convId = crypto.randomUUID();
    await ctx.db.insert(askConversations).values({ id: convId, userId: owner.id, title: "long", turns: TURNS, messageCount: 100, deviceId: "dev-mac", cwd: "/w", config: { execution_mode: "claude" } });
    // Ran while the api restarted: finished after the last turn, recorded nowhere
    orphanId = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({ id: orphanId, userId: owner.id, deviceId: "dev-mac", action: "agent", status: "succeeded", payload: { conversation_id: convId, user_question: "lost question", binary: "claude" }, stdout: "lost answer", timeoutSeconds: 600, createdAt: at(100), finishedAt: at(101) });
    // Recorded by turn 5 (outside the last page) though it finished after the last turn
    await ctx.db.insert(deviceTasks).values({ id: taskIdOf(5), userId: owner.id, deviceId: "dev-mac", action: "agent", status: "succeeded", payload: { conversation_id: convId, user_question: "turn 4" }, stdout: "turn 5", timeoutSeconds: 600, createdAt: at(99), finishedAt: at(102) });
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  const stored = async () => {
    const [c] = await ctx.db.select().from(askConversations).where(eq(askConversations.id, convId));
    const turns = await loadConversationTurns(ctx.db, convId, c!.turnsStorage);
    return { turns: turns as { content: string; toolCalls?: { status?: string; result: Record<string, unknown> }[] }[], count: c!.messageCount, config: c!.config as Record<string, unknown> };
  };
  const open = async (q: string) => (await (await ctx.app.request(`/api/ask/conversations/${convId}?${q}`, { headers: auth })).json()) as { total_turns: number; offset: number; has_more: boolean; turns: { content: string; index?: number }[] };

  it("opening the last page appends the orphan and keeps the rest; opening again adds nothing", async () => {
    const res = await open("limit=40");
    expect(res.total_turns).toBe(102);
    expect(res.turns.at(-1)!.content).toBe("lost answer");
    const s = await stored();
    expect(s.count).toBe(102);
    expect(s.turns.slice(0, 100).map((t) => t.content)).toEqual(TURNS.map((t) => t.content));
    expect(s.turns.slice(100).map((t) => t.content)).toEqual(["lost question", "lost answer"]);
    await open("limit=40");
    const again = await stored();
    expect([again.turns.length, again.count]).toEqual([102, 102]);
  });

  it("two replicas recovering at once append once", async () => {
    await Promise.all([recoverOrphanedTasksForConv(ctx.db, convId), recoverOrphanedTasksForConv(ctx.db, convId)]);
    const s = await stored();
    expect([s.turns.length, s.count]).toEqual([102, 102]);
  });

  it("scrolling up reads the page before and never runs the recovery", async () => {
    const res = await open("limit=40&before=60");
    expect([res.offset, res.has_more]).toEqual([20, true]);
    expect(res.turns[0]!.content).toBe("turn 20");
    expect((await stored()).turns.length).toBe(100);
    const top = await open("limit=40&before=10");
    expect([top.offset, top.has_more]).toEqual([0, false]);
    expect(top.turns.map((t) => t.content)).toEqual(Array.from({ length: 10 }, (_, i) => `turn ${i}`));
  });

  it("a recovered task brings its session and its quota stop", async () => {
    // A daemon before 1.0.90 reported running out of quota with background work open as still_running
    await ctx.db.update(deviceTasks).set({ status: "still_running", sessionId: "0198a3b4-1c2d-7e8f-9a0b-1c2d3e4f5a6b", error: "You've hit your session limit · resets 11:40am (Asia/Shanghai)" }).where(eq(deviceTasks.id, orphanId));
    await open("limit=40");
    const s = await stored();
    const call = s.turns.at(-1)!.toolCalls![0]!;
    expect([call.status, call.result.status, call.result.error_type]).toEqual(["failed", "failed", "usage_limit"]);
    expect([s.config.session_id, s.config.execution_mode]).toEqual(["0198a3b4-1c2d-7e8f-9a0b-1c2d3e4f5a6b", "claude"]);
  });

  it("a task stopped for a new question keeps its question; one a turn already records isn't added again", async () => {
    const stoppedId = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values({ id: stoppedId, userId: owner.id, deviceId: "dev-mac", action: "agent", status: "cancelled", payload: { conversation_id: convId, user_question: "跑一下构建" }, error: "同一对话有了新的提问", timeoutSeconds: 600, createdAt: at(180), finishedAt: at(240) });
    await ctx.db.delete(deviceTasks).where(eq(deviceTasks.id, orphanId));
    await recordStoppedOrphans(ctx.db, convId, [stoppedId, taskIdOf(5)]);
    const s = await stored();
    expect([s.turns.length, s.count]).toEqual([102, 102]);
    expect(s.turns[100]!.content).toBe("跑一下构建");
    expect(s.turns[101]!.toolCalls![0]!.result).toMatchObject({ task_id: stoppedId, status: "cancelled" });
  });

  it("a run without a session id keeps the session; a session gone from the device is forgotten", async () => {
    await ctx.db.update(askConversations).set({ config: { execution_mode: "claude", session_id: "0198a3b4-1c2d-7e8f-9a0b-aaaaaaaaaaaa" } }).where(eq(askConversations.id, convId));
    // A run that reported no session id (TS passes none rather than "") leaves the session as it was
    await appendConversationTurns(ctx.db, convId, { question: "q1", answer: "a1", executionMode: "claude", agentSessionId: null });
    expect((await stored()).config.session_id).toBe("0198a3b4-1c2d-7e8f-9a0b-aaaaaaaaaaaa");
    await appendConversationTurns(ctx.db, convId, { question: "q2", answer: "a2", executionMode: "claude", forgetSession: true });
    expect((await stored()).config.session_id ?? "").toBe("");
  });

  it("an AI-orchestrated answer keeps the conversation in AI mode", async () => {
    await ctx.db.update(askConversations).set({ config: { execution_mode: "ai" } }).where(eq(askConversations.id, convId));
    const dispatched = [{ id: "c1", name: "run_on_device", args: { action: "agent", binary: "claude", prompt: "跑测试" } }];
    await appendConversationTurns(ctx.db, convId, { question: "q", answer: "a", toolCalls: dispatched, executionMode: "ai", configPatch: { execution_mode: "ai" } });
    const s = await stored();
    expect(s.config.execution_mode).toBe("ai");
    expect((s.turns.at(-1) as unknown as { execution_mode: string }).execution_mode).toBe("ai");
  });
});
