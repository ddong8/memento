import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { documents, knowledgeEntities, knowledgeObservations, knowledgeRelations, tools } from "../src/db/pulled/schema";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_entity_canon.py (the async half, against a real database): one entity per name in the
// knowledge graph — the lookup by normalised name preferring the exact row, a merge moving observations and edges
// before deleting the copies and keeping their summaries as aliases, parallel edges collapsed, an entity said to be
// gone but still used later marked stale, and extraction turning a "gone" summary into an observation (2026-12-04).
const chat = vi.hoisted(() => ({ answer: "" }));
vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  callPlainChat: vi.fn(async () => chat.answer),
  getAiProviders: () => [{ name: "test", baseUrl: "http://x", apiKey: "k", model: "m", timeout: 1 }],
}));
const { findEntity, markStaleEntities, mergeDuplicateEntities } = await import("../src/services/entity-canon");
const { extractKnowledgeFromDocument } = await import("../src/services/graph-service");

const DAY = 86_400_000;

describe.skipIf(!TEST_DB)("one entity per name in the knowledge graph (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  const ent = async (userId: string, name: string, entityType: string, summary: string | null = null, over: Partial<typeof knowledgeEntities.$inferInsert> = {}) => {
    const [e] = await ctx.db.insert(knowledgeEntities).values({ id: crypto.randomUUID(), userId, name, entityType, summary, aliases: [], ...over }).returning();
    return e!;
  };
  const obs = (entityId: string, content: string, at: Date, sourceDocumentId: string | null = null) =>
    ctx.db.insert(knowledgeObservations).values({ id: crypto.randomUUID(), entityId, content, observedAt: at.toISOString(), sourceDocumentId });
  const rel = (sourceId: string, targetId: string, relationType = "uses") =>
    ctx.db.insert(knowledgeRelations).values({ id: crypto.randomUUID(), sourceId, targetId, relationType, strength: 1 });
  const doc = async () => {
    const [d] = await ctx.db
      .insert(documents)
      .values({ id: crypto.randomUUID(), toolId: "claude_code", relativePath: `m/${crypto.randomUUID()}.md`, category: "memory", contentType: "markdown", contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "pending", knowledgeAttempts: 0, content: "Memento 的笔记。".repeat(40) })
      .returning();
    return d!;
  };

  it("the lookup matches case, spaces and hyphens and prefers the exact row; people only match people", async () => {
    const u = await addUser(ctx.db);
    const other = await ent(u.id, "Memento", "project", null, { createdAt: new Date(Date.now() - 2 * DAY).toISOString() });
    const exact = await ent(u.id, "memento", "tool");
    const alice = await ent(u.id, "Alice", "person");
    expect((await findEntity(ctx.db, u.id, "memento", "tool"))!.id).toBe(exact.id);
    expect((await findEntity(ctx.db, u.id, "Memento", "concept"))!.id).toBe(other.id);
    expect((await findEntity(ctx.db, u.id, "me-mento", "tool"))!.id).toBe(other.id); // oldest of the same name
    expect(await findEntity(ctx.db, u.id, " - ", "tool")).toBeNull();
    expect((await findEntity(ctx.db, u.id, "alice", "Person"))!.id).toBe(alice.id);
    expect(await findEntity(ctx.db, u.id, "Alice", "tool")).toBeNull();
  });

  it("a merge moves observations and edges, deletes the copy, keeps its summary as an alias, leaves updated_at", async () => {
    const u = await addUser(ctx.db);
    const project = await ent(u.id, "Memento", "project", "多端 AI 记忆项目", { updatedAt: "2026-11-01T00:00:00Z" });
    const tool = await ent(u.id, "Memento", "tool", "已彻底卸载");
    const fleet = await ent(u.id, "Fleet", "tool");
    for (let i = 0; i < 3; i++) await obs(project.id, `项目 ${i}`, new Date());
    await obs(tool.id, "桌面端", new Date());
    await obs(tool.id, "项目 0", new Date()); // the same note on both: kept once
    await rel(tool.id, fleet.id);
    await rel(project.id, fleet.id);
    await rel(tool.id, project.id); // becomes a loop: dropped
    const stats = await mergeDuplicateEntities(ctx.db, u.id);
    expect([stats.merged_entities, stats.cross_type, stats.merged_observations]).toEqual([1, 1, 2]);
    const left = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.userId, u.id));
    expect(left.map((e) => e.name).sort()).toEqual(["Fleet", "Memento"]);
    const kept = left.find((e) => e.name === "Memento")!;
    expect(kept.id).toBe(project.id);
    expect(kept.summary).toBe("多端 AI 记忆项目");
    expect((kept.aliases as { summary?: string }[])[0]!.summary).toBe("已彻底卸载");
    expect(new Date(kept.updatedAt).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    const contents = (await ctx.db.select().from(knowledgeObservations).where(eq(knowledgeObservations.entityId, project.id))).map((o) => o.content).sort();
    expect(contents).toEqual(["桌面端", "项目 0", "项目 1", "项目 2"]);
    const edges = await ctx.db.select().from(knowledgeRelations).where(eq(knowledgeRelations.sourceId, project.id));
    expect(edges.map((e) => [e.targetId, e.relationType, e.strength])).toEqual([[fleet.id, "uses", 2]]); // the two parallel edges collapsed
    expect(stats.collapsed_edges).toBe(1);
  });

  it("nothing to merge still collapses parallel edges across the user's whole graph", async () => {
    const u = await addUser(ctx.db);
    const a = await ent(u.id, "Fleet", "tool");
    const b = await ent(u.id, "k3s", "tool");
    await rel(a.id, b.id, "deploys");
    await rel(a.id, b.id, "deploys");
    await rel(a.id, b.id, "deploys");
    const stats = await mergeDuplicateEntities(ctx.db, u.id);
    expect([stats.merged_entities, stats.collapsed_edges]).toEqual([0, 2]);
    const [edge] = await ctx.db.select().from(knowledgeRelations).where(eq(knowledgeRelations.sourceId, a.id));
    expect(edge!.strength).toBe(3);
  });

  it("an entity said to be gone but used in two later conversations is marked stale; same-day mentions don't count", async () => {
    const u = await addUser(ctx.db);
    const t0 = new Date(Date.now() - 10 * DAY);
    const [gone, b, c] = [await doc(), await doc(), await doc()];
    const used = await ent(u.id, "Memento", "project", "已彻底卸载", { updatedAt: t0.toISOString() });
    const quiet = await ent(u.id, "eln", "project", "已删除", { updatedAt: t0.toISOString() });
    await obs(used.id, "Memento 已彻底卸载", t0, gone.id);
    await obs(used.id, "Memento 部署到 k3s", new Date(t0.getTime() + 3 * DAY), b.id);
    await obs(used.id, "Memento 桌面端发版", new Date(t0.getTime() + 5 * DAY), c.id);
    await obs(quiet.id, "eln 已删除", t0, gone.id);
    await obs(quiet.id, "eln 当年的表结构", new Date(t0.getTime() + 3 * DAY), b.id);
    await obs(quiet.id, "eln 卸载前备份", new Date(t0.getTime() + 5 * 3600_000), c.id);
    expect(await markStaleEntities(ctx.db, u.id)).toBe(1);
    const [usedNow] = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.id, used.id));
    expect(usedNow!.staleAt).not.toBeNull();
    expect(usedNow!.staleReason).toContain("2 个对话");
    expect(new Date(usedNow!.updatedAt).getTime()).toBe(t0.getTime()); // not bumped
    const [quietNow] = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.id, quiet.id));
    expect(quietNow!.staleAt).toBeNull();
  });

  it("extraction: a 'gone' summary from one conversation becomes an observation there; a current one clears stale", async () => {
    const u = await addUser(ctx.db);
    const memento = await ent(u.id, "Memento", "project", "多端 AI 记忆项目");
    const hermes = await ent(u.id, "Hermes", "tool", "已被取代", { staleAt: new Date().toISOString(), staleReason: "x" });
    const d = await doc();
    chat.answer = JSON.stringify({
      entities: [
        { name: "memento", type: "tool", summary: "本地 AI 记忆桌面应用，已彻底卸载" },
        { name: "Hermes", type: "tool", summary: "调度器" },
      ],
      relations: [],
      observations: [],
    });
    await extractKnowledgeFromDocument(ctx.db, ctx.settings, null, d, u.id);
    const [m] = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.id, memento.id));
    expect(m!.summary).toBe("多端 AI 记忆项目");
    const notes = await ctx.db.select().from(knowledgeObservations).where(eq(knowledgeObservations.entityId, memento.id));
    expect(notes.map((o) => [o.content, o.sourceDocumentId])).toEqual([["本地 AI 记忆桌面应用，已彻底卸载", d.id]]);
    const [h] = await ctx.db.select().from(knowledgeEntities).where(eq(knowledgeEntities.id, hermes.id));
    expect([h!.summary, h!.staleAt, h!.staleReason]).toEqual(["调度器", null, null]);
  });
});
