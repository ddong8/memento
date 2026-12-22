import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { documents, tools } from "../src/db/pulled/schema";
import { clearFulltextCache, keywordMatch } from "../src/services/fulltext";
import { queryTerms } from "../src/services/tokenize";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_keyword_idf.py: the keyword channel picks candidates by a question's rare terms and
// ranks them by every term's idf — the eval question "k8s 仓库里 k8tz 是干什么用的": 仓库/k8s fill long
// conversations, k8tz is in one note; a question of common words keeps plain ts_rank over all of them; a word no
// document has yet is counted again next time (2026-12-04).
describe.skipIf(!TEST_DB)("keyword matching by term rarity (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    await addUser(ctx.db);
    const add = async (text: string) => {
      const id = crypto.randomUUID();
      await ctx.db.insert(documents).values({ id, toolId: "claude_code", relativePath: `n/${id}.md`, category: "note", contentType: "markdown", content: text, contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0 });
      await ctx.db.execute(sql`INSERT INTO document_search (document_id, content_tsv) VALUES (${id}::uuid, to_tsvector('simple', ${text}))`);
      return id;
    };
    for (let i = 0; i < 100; i++) await add(`k8s 仓库 第 ${i} 篇 项目 接口 ${i % 2 ? "部署" : ""}`);
    await add("k8tz 用来给 k8s 的 pod 注入时区");
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("the question's terms leave out its filler", () => {
    expect(queryTerms("k8s 仓库里 k8tz 是干什么用的？")).toEqual(["k8s", "仓库", "k8tz", "干什么"]);
  });

  it("a rare term picks the candidates; every term that some document has weighs in by its rarity", async () => {
    const { tsquery, rankExpr } = await keywordMatch(ctx.db, ["k8s", "仓库", "k8tz", "干什么"]);
    expect(tsquery).toBe("k8tz");
    const ranked = (await ctx.db.execute(sql`
      SELECT d.content, ${rankExpr} AS r FROM document_search JOIN documents d ON d.id = document_search.document_id
      WHERE content_tsv @@ to_tsquery('simple', ${tsquery}) ORDER BY r DESC
    `)) as unknown as { content: string; r: number }[];
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.content).toContain("k8tz");
  });

  it("a question of common words keeps plain ts_rank over all of them", async () => {
    const { tsquery } = await keywordMatch(ctx.db, ["项目", "接口"]);
    expect(tsquery).toBe("项目 | 接口");
  });

  it("a word no document has matches nothing, is negative-cached briefly, and is counted again once cache expires/clears", async () => {
    const word = `氪星石${crypto.randomUUID().slice(0, 4)}`;
    expect((await keywordMatch(ctx.db, [word])).tsquery).toBe(word); // nothing has it: plain over everything
    const id = crypto.randomUUID();
    await ctx.db.insert(documents).values({ id, toolId: "claude_code", relativePath: `n/${id}.md`, category: "note", contentType: "markdown", content: word, contentHash: "h", fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false, embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0 });
    await ctx.db.execute(sql`INSERT INTO document_search (document_id, content_tsv) VALUES (${id}::uuid, to_tsvector('simple', ${word}))`);
    clearFulltextCache();
    const { tsquery, rankExpr } = await keywordMatch(ctx.db, [word, "k8s"]);
    expect(tsquery).toBe(word); // after TTL expiry / cache invalidation, now it's the rare term
    const [row] = (await ctx.db.execute(sql`SELECT ${rankExpr} AS r FROM document_search WHERE document_id = ${id}::uuid`)) as unknown as { r: number }[];
    expect(row!.r).toBeGreaterThan(0);
  });
});
