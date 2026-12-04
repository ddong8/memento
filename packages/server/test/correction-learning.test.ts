import { and, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { askConversations, correctionEvents, correctionTopics, userProfiles } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_corrections.py (the async half): learning from the user's corrections — what the
// model's classification turns into topics and events, requests made up front and "still broken" not counted as the
// AI forgetting a rule, pending topics the profile already says, the cursor staying when no model answers, and the
// stats leaving dismissed topics out. TS does the classifying inside learnFromCorrections, so these go through it
// with the user's words in a real conversation and only the model's answer stubbed (2026-12-04).
const chat = vi.hoisted(() => ({ answer: null as string | null, prompts: [] as string[] }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => {
    chat.prompts.push(messages[1]!.content);
    return chat.answer;
  }),
}));

const cs = await import("../src/services/correction-service");
const REDIS = process.env.MEMENTO_TEST_REDIS_URL;

describe.skipIf(!TEST_DB)("learning from corrections (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let redis: Redis | null = null;
  beforeAll(async () => {
    ctx = await setupApp();
    if (REDIS) redis = new Redis(REDIS);
  });
  afterAll(async () => {
    redis?.disconnect();
    await ctx?.sql.end();
  });
  beforeEach(() => {
    chat.answer = null;
    chat.prompts.length = 0;
  });

  /** The user said these, a minute apart, in a conversation that just changed */
  const said = async (u: { id: string }, texts: string[]) => {
    for (const t of texts) expect(cs.looksLikePushback(t), t).toBe(true); // the prefilter lets each through
    const base = Date.now() - texts.length * 60_000;
    await ctx.db.insert(askConversations).values({
      id: crypto.randomUUID(), userId: u.id, title: "t", config: {},
      turns: texts.flatMap((content, i) => [
        { role: "user", content, created_at: new Date(base + i * 60_000).toISOString() },
        { role: "assistant", content: "好的", created_at: new Date(base + i * 60_000 + 1000).toISOString() },
      ]),
    });
  };
  const topic = async (u: { id: string }, statement: string, over: Partial<typeof correctionTopics.$inferInsert> = {}) => {
    const [t] = await ctx.db
      .insert(correctionTopics)
      .values({ id: crypto.randomUUID(), userId: u.id, statement, category: "communication", status: "accepted", times: 1, acceptedAt: new Date(Date.now() - 3 * 86400_000).toISOString(), ...over })
      .returning();
    return t!;
  };
  const learn = (u: Awaited<ReturnType<typeof addUser>>) => cs.learnFromCorrections(ctx.db, ctx.settings, redis, u);
  const events = async (u: { id: string }) => {
    const rows = await ctx.db.select().from(correctionEvents).where(eq(correctionEvents.userId, u.id));
    return Object.fromEntries(rows.map((e) => [e.quote, { repeat: e.repeat, learned: e.alreadyLearned, topic: e.topicId }]));
  };

  it("parses the model's answer: merges an item's messages, drops numbers out of range, empty statements and junk", async () => {
    const u = await addUser(ctx.db);
    const known = await topic(u, "用中文回复");
    await said(u, ["怎么又变成英文了", "以后不要再用 emoji", "中文回复我，不要英文"]);
    chat.answer =
      '{"items": [{"i": [1, 3, 3], "statement": "- 始终用中文回复", "category": "communication", "match": "t1"},' +
      ' {"i": 5, "statement": "越界", "category": "rule", "match": null},' +
      ' {"i": [2], "statement": "", "category": "rule"},' +
      ' {"i": "x", "statement": "坏编号"}]}';
    const out = await learn(u);
    expect(out.events).toBe(2);
    expect(out.new_topics).toEqual([]);
    const ev = await events(u);
    expect(Object.keys(ev).sort()).toEqual(["中文回复我，不要英文", "怎么又变成英文了"]);
    expect(ev["怎么又变成英文了"]).toMatchObject({ repeat: true, learned: true, topic: known.id }); // learned 3 days ago, said again
    const [t] = await ctx.db.select().from(correctionTopics).where(eq(correctionTopics.id, known.id));
    expect(t!.times).toBe(3);
  });

  it("a request made up front isn't the AI forgetting; a daily report request counts as up front even when the model misses it", async () => {
    const u = await addUser(ctx.db);
    await topic(u, "写日报不要提问题");
    await said(u, ["帮我写今天的日报，不要提问题", "我今天做了什么，我要写日报，尽量通俗，不要提问题", "怎么又提问题了"]);
    chat.answer = '{"items": [{"i": [1, 2, 3], "statement": "写日报不要提问题", "category": "communication", "match": "t1", "upfront": [2, 7, "x"]}]}';
    await learn(u);
    const ev = await events(u);
    expect(ev["帮我写今天的日报，不要提问题"]!.learned).toBe(false); // caught by the daily-report rule, not the model
    expect(ev["我今天做了什么，我要写日报，尽量通俗，不要提问题"]!.learned).toBe(false);
    expect(ev["怎么又提问题了"]!.learned).toBe(true); // pushback
  });

  it("saying a feature is still broken is not the AI forgetting a rule; the prompt asks the model for it", async () => {
    const u = await addUser(ctx.db);
    await topic(u, "交付前先在真实环境验证", { category: "rule" });
    await said(u, ["还是不行啊，还是空白", "怎么又没测试就说修好了"]);
    chat.answer = '{"items": [{"i": [1, 2], "statement": "交付前先在真实环境验证", "category": "rule", "match": "t1", "upfront": [], "unmet": [1, 9, null]}]}';
    await learn(u);
    const ev = await events(u);
    expect(ev["还是不行啊，还是空白"]).toMatchObject({ repeat: true, learned: false });
    expect(ev["怎么又没测试就说修好了"]).toMatchObject({ repeat: true, learned: true });
    expect(chat.prompts[0]).toContain("unmet");
  });

  it("a new rule becomes a pending topic; one index alone works and an unknown category falls back to rule", async () => {
    const u = await addUser(ctx.db);
    await said(u, ["以后不要先写实现，先写测试"]);
    chat.answer = '{"items": [{"i": 1, "statement": "先写测试", "category": "misc"}]}';
    const out = await learn(u);
    expect(out.new_topics).toEqual(["先写测试"]);
    const [t] = await ctx.db.select().from(correctionTopics).where(and(eq(correctionTopics.userId, u.id), eq(correctionTopics.statement, "先写测试")));
    expect([t!.status, t!.category, t!.times]).toEqual(["pending", "rule", 1]);
  });

  it.skipIf(!REDIS)("no answer from any model raises, so the cursor stays where it was", async () => {
    const u = await addUser(ctx.db);
    await said(u, ["别再这样了，不要乱改"]);
    chat.answer = null;
    await expect(learn(u)).rejects.toThrow(/no answer/);
    expect(await redis!.get(`memento:ai_health:corrections_cursor:${u.id}`)).toBeNull();
    expect(Object.keys(await events(u))).toEqual([]);
  });

  it("pending topics the published profile already says are accepted", async () => {
    const u = await addUser(ctx.db);
    await ctx.db.insert(userProfiles).values({ id: crypto.randomUUID(), userId: u.id, status: "published", version: 1, content: "### 沟通\n- 始终用中文回复，长会话中也不得切换为英文。", stats: {} });
    const saidIt = await topic(u, "始终用中文回复", { status: "pending", acceptedAt: null, times: 19 });
    const fresh = await topic(u, "回答先给结论", { status: "pending", acceptedAt: null, times: 2 });
    expect(await cs.acceptCoveredTopics(ctx.db, u)).toEqual(["始终用中文回复"]);
    const st = Object.fromEntries((await ctx.db.select().from(correctionTopics).where(eq(correctionTopics.userId, u.id))).map((t) => [t.id, t.status]));
    expect([st[saidIt.id], st[fresh.id]]).toEqual(["accepted", "pending"]);
  });

  it("dismissed topics (prompts sent to a model, one-off requests) leave the counts", async () => {
    const u = await addUser(ctx.db);
    const rule = await topic(u, "始终用中文回复", { times: 2 });
    const prompt = await topic(u, "面向化学博士回答", { status: "dismissed", times: 3 });
    const pairs: [typeof rule, boolean][] = [[rule, true], [rule, false], [prompt, true], [prompt, true], [prompt, false]];
    for (const [i, [t, learned]] of pairs.entries()) {
      await ctx.db.insert(correctionEvents).values({ userId: u.id, topicId: t.id, quote: `q${i}`, saidAt: new Date(Date.now() - 86400_000 - i * 60_000).toISOString(), repeat: true, alreadyLearned: learned, fingerprint: `fp${i}-${u.id.slice(0, 8)}` });
    }
    const stats = await cs.correctionStats(ctx.db, u);
    expect(stats.total).toBe(2);
    expect(stats.learned_repeat).toBe(1);
    expect(stats.weekly.at(-1)!.total).toBe(2);
    expect(stats.top.map((t: { statement: string }) => t.statement)).toEqual(["始终用中文回复"]);
  });
});
