import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { conversationMessages, documents, evalCases, machines, tools } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_eval_grounding.py: retrieval eval questions must quote the document that answers
// them — kept under the document that really holds the quote (not the number the model wrote), a quoted speaker
// label dropped, questions without a real quote dropped; conversations shown as their dialogue (no thinking, no
// what a CLI sends as the user's turn, no message twice in a row); and the weekly-rebuild rule (2026-12-04).
const llm = vi.hoisted(() => ({ answer: "", prompts: [] as string[] }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => (llm.prompts.push(messages[1]!.content), llm.answer)),
}));
const es = await import("../src/services/eval-service");

const PAD = "这是一段用来凑足长度的说明文字，记录当时的背景和其他无关细节。".repeat(30);

describe.skipIf(!TEST_DB)("building a grounded eval set (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    llm.prompts.length = 0;
  });

  const setup = async () => {
    const u = await addUser(ctx.db);
    const [m] = await ctx.db.insert(machines).values({ id: crypto.randomUUID(), name: "mac", collectorTokenHash: `dev-${crypto.randomUUID().slice(0, 6)}`, userId: u.id }).returning();
    const base = { toolId: "claude_code", contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "ok", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0, machineId: m!.id };
    const [note] = await ctx.db.insert(documents).values({ ...base, id: crypto.randomUUID(), relativePath: "notes/deploy.md", category: "note", contentType: "markdown", title: "部署", content: `用户：push 后迟迟不部署怎么办\nAI：把 gitrepo 的 forceSyncGeneration 加一，Fleet 会另起任务重新连接。\n${PAD}` }).returning();
    const [conv] = await ctx.db.insert(documents).values({ ...base, id: crypto.randomUUID(), relativePath: "p/gold.jsonl", category: "conversation", contentType: "jsonl", title: "黄金", content: PAD }).returning();
    const t = new Date().toISOString();
    const rows: [string, string][] = [
      ["user", "# AGENTS.md instructions for C:\\dev\\ray_train\n\nCommit messages use short, present-tense prefixes"],
      ["user", "<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>"],
      ["user", "帮我看看黄金的实时价格<system-reminder>today is 2026-11-09</system-reminder>"],
      ["assistant", "[AI 思考过程]"],
      ["assistant", `国际现货黄金 XAU/USD 约 4,615.40 美元/盎司。${PAD}`],
      ["assistant", `国际现货黄金 XAU/USD 约 4,615.40 美元/盎司。${PAD}`],
    ];
    for (const [i, [role, content]] of rows.entries()) {
      await ctx.db.insert(conversationMessages).values({ documentId: conv!.id, lineNumber: i + 1, messageType: role, role, content, metadata: {}, timestamp: t });
    }
    return { u, note: note!, conv: conv! };
  };

  it("keeps each quoted question under the document holding the quote, without a quoted speaker label", async () => {
    const { u, note, conv } = await setup();
    llm.answer = JSON.stringify({
      questions: [
        { n: 2, q: "推送后 Fleet 一直不部署要怎么强制重新同步", e: "把 gitrepo 的 forceSyncGeneration 加一" }, // numbered after the wrong one
        { n: 1, q: "上次查的国际金价是多少美元一盎司", e: "AI：国际现货黄金 XAU/USD 约 4,615.40 美元/盎司" },
        { n: 1, q: "那次会话用的是什么模型和 CLI 版本", e: "模型是 gpt-5，CLI 版本 0.4" }, // not a real quote
        { n: 2, q: "加一是什么意思呢请问", e: "加一" }, // too short to tell documents apart
        { n: 1, q: null, e: null },
        "not an object",
      ],
    });
    const out = await es.buildSet(ctx.db, ctx.settings, null, u);
    expect(out.cases).toBe(2);
    const cases = await ctx.db.select().from(evalCases).where(eq(evalCases.userId, u.id));
    const byQuery = Object.fromEntries(cases.map((c) => [c.query, [c.expectedDocId, c.evidence]]));
    expect(byQuery["推送后 Fleet 一直不部署要怎么强制重新同步"]).toEqual([note.id, "把 gitrepo 的 forceSyncGeneration 加一"]);
    expect(byQuery["上次查的国际金价是多少美元一盎司"]).toEqual([conv.id, "国际现货黄金 XAU/USD 约 4,615.40 美元/盎司"]);

    // What the writer saw of the conversation: its dialogue only
    const prompt = llm.prompts[0]!;
    expect(prompt).toContain("用户：帮我看看黄金的实时价格");
    expect(prompt).not.toContain("system-reminder");
    expect(prompt).not.toContain("AGENTS.md");
    expect(prompt).not.toContain("environment_context");
    expect(prompt).not.toContain("[AI 思考");
    expect(prompt.split("AI：国际现货黄金").length - 1).toBe(1); // there twice in a row: shown once
    expect(prompt).toContain("原文：\n用户：push 后迟迟不部署怎么办");
  });

  it("no documents to ask about is told apart from a failure", async () => {
    const u = await addUser(ctx.db);
    await expect(es.buildSet(ctx.db, ctx.settings, null, u)).rejects.toBeInstanceOf(es.NoMaterial);
  });

  it("a scheduled run rebuilds sets without quotes or with too many stale cases", () => {
    const run = (cases: number, metrics: Record<string, unknown>) => ({ cases, metrics }) as never;
    expect(es.needsNewSet(run(53, { stale: 0 }))).toBe(true);
    expect(es.needsNewSet(run(50, { grounded: true, stale: 2 }))).toBe(false);
    expect(es.needsNewSet(run(40, { grounded: true, stale: 10 }))).toBe(true);
  });
});
