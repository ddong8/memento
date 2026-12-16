import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { documents, knowledgeEntities, knowledgeObservations, tools } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// The nightly compaction replaced an entity's old observations with summaries dated today and without a source, so a
// fact from months ago became its latest one; and it deleted them even when the model gave nothing in their place.
const llm = vi.hoisted(() => ({ answer: null as string | null, prompts: [] as string[] }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  getAiProviders: () => [{}],
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => (llm.prompts.push(messages[0]!.content), llm.answer)),
}));
const { compactEntity, mergedObservations } = await import("../src/services/memory-compaction");

const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();

describe("mergedObservations", () => {
  const old = [
    { content: "三月用方案甲", observedAt: "2026-03-01 08:00:00+00", sourceDocumentId: "a" },
    { content: "九月改用方案乙", observedAt: "2026-09-01 08:00:00+00", sourceDocumentId: "b" },
    { content: "九月方案乙上线", observedAt: "2026-09-02 08:00:00+00", sourceDocumentId: "b" },
  ];

  it("dates each by the newest one it came from, and keeps the source they share", () => {
    expect(mergedObservations([{ content: " 三月方案甲 ", sources: [1] }, { content: "九月换成方案乙并上线", sources: [3, 2] }, { content: "从甲换到乙", sources: [1, 2] }], old)).toEqual([
      { content: "三月方案甲", observedAt: old[0]!.observedAt, sourceDocumentId: "a" },
      { content: "九月换成方案乙并上线", observedAt: old[2]!.observedAt, sourceDocumentId: "b" },
      { content: "从甲换到乙", observedAt: old[1]!.observedAt, sourceDocumentId: null },
    ]);
  });

  it("falls back to the newest of all without usable numbers, and drops what isn't text", () => {
    const newest = { observedAt: old[2]!.observedAt, sourceDocumentId: null };
    expect(mergedObservations(["只有文字", { content: "编号不对", sources: [0, 9, "x"] }, { content: "  " }, null, 7], old)).toEqual([
      { content: "只有文字", ...newest },
      { content: "编号不对", ...newest },
    ]);
    expect(mergedObservations(undefined, old)).toEqual([]);
    expect(mergedObservations("文字", old)).toEqual([]);
  });
});

describe.skipIf(!TEST_DB)("compactEntity (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let userId: string;
  let docId: string;
  beforeAll(async () => {
    ctx = await setupApp();
    userId = (await addUser(ctx.db)).id;
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    docId = crypto.randomUUID();
    await ctx.db.insert(documents).values({
      id: docId, toolId: "claude_code", relativePath: "n/a.md", category: "note", contentType: "markdown", content: "x", contentHash: "h", fileSizeBytes: 1,
      metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0,
    });
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    llm.prompts.length = 0;
  });

  /** Observations 90, 80, 70, 60 and 50 days old, and one from today. */
  const entityWithHistory = async () => {
    const [entity] = await ctx.db
      .insert(knowledgeEntities)
      .values({ id: crypto.randomUUID(), userId, name: `demo-${crypto.randomUUID().slice(0, 8)}`, entityType: "project", summary: "原摘要" })
      .returning();
    const ages = [90, 80, 70, 60, 50, 0];
    await ctx.db
      .insert(knowledgeObservations)
      .values(ages.map((age) => ({ id: crypto.randomUUID(), entityId: entity!.id, content: `${age} 天前`, observedAt: daysAgo(age), sourceDocumentId: docId })));
    return entity!;
  };
  const observations = (entityId: string) =>
    ctx.db.select().from(knowledgeObservations).where(eq(knowledgeObservations.entityId, entityId)).orderBy(asc(knowledgeObservations.observedAt));
  const ageDays = (iso: string) => Math.round((Date.now() - Date.parse(iso)) / 86400_000);

  it("keeps when the facts were observed and where they came from", async () => {
    const entity = await entityWithHistory();
    llm.answer = JSON.stringify({ summary: "新摘要", compacted_observations: [{ content: "早期情况", sources: [1, 2] }, { content: "后来情况", sources: [3, 4, 5] }] });
    expect(await compactEntity(ctx.db, ctx.settings, null, entity)).toBe(3);

    expect(llm.prompts[0]).toMatch(/1\. \[\d{4}-\d\d-\d\d\] 90 天前/);
    const rows = await observations(entity.id);
    expect(rows.map((o) => [o.content, ageDays(o.observedAt), o.sourceDocumentId])).toEqual([
      ["早期情况", 80, docId],
      ["后来情况", 50, docId],
      ["0 天前", 0, docId],
    ]);
    const [after] = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.id, entity.id));
    expect(after!.summary).toBe("新摘要");
  });

  it.each([
    ["only a summary", '{"summary": "新摘要"}'],
    ["an empty list", '{"summary": "新摘要", "compacted_observations": []}'],
    ["no answer", null],
  ])("deletes nothing when the model gives %s", async (_name, answer) => {
    const entity = await entityWithHistory();
    llm.answer = answer;
    expect(await compactEntity(ctx.db, ctx.settings, null, entity)).toBe(0);
    expect(await observations(entity.id)).toHaveLength(6);
    const [after] = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.id, entity.id));
    expect(after!.summary).toBe("原摘要");
  });
});
