import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { documents, machines, tools } from "../src/db/pulled/schema";
import { excerptAround } from "../src/services/ask-retrieval";
import { tokenizeForIndex } from "../src/services/tokenize";
import { addUser, setupApp, TEST_DB } from "./helpers";

// GET /api/memory/semantic is what the MCP memory_search tool calls. It was semantic only, so a commit hash that one
// conversation names came back as five unrelated documents; it now ranks with the fused channels Ask uses.
const embed = vi.hoisted(() => ({ vector: null as number[] | null }));
vi.mock("../src/services/embedding", async (orig) => ({
  ...(await orig<typeof import("../src/services/embedding")>()),
  callEmbeddingServer: vi.fn(async () => (embed.vector ? [embed.vector] : null)),
}));
const { EMBEDDING_INDEX_DIM, toVectorLiteral } = await import("../src/services/embedding");

const unitVec = (sim: number) => {
  const v = new Array<number>(EMBEDDING_INDEX_DIM).fill(0);
  v[0] = sim;
  v[1] = Math.sqrt(1 - sim * sim);
  return v;
};
const HASH = "0a1b2c3d4e5f";

describe("excerptAround", () => {
  it("cuts the text around the longest term it holds, and says when it holds none", () => {
    const text = `${"前".repeat(300)} k8s 镜像 ${HASH} 已上线 ${"后".repeat(600)}`;
    const cut = excerptAround(text, ["k8s", HASH], 400, 100)!;
    expect(cut).toContain(HASH);
    expect(cut.length).toBe(400);
    expect(excerptAround(text, ["redis"])).toBeNull();
    expect(excerptAround("", ["redis"])).toBeNull();
  });
});

describe.skipIf(!TEST_DB)("GET /api/memory/semantic ranks keywords and meaning together (Postgres + pgvector)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let auth: Record<string, string>;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ctx = await setupApp();
    const user = await addUser(ctx.db);
    const other = await addUser(ctx.db);
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    const machine = { mine: crypto.randomUUID(), theirs: crypto.randomUUID() };
    await ctx.db.insert(machines).values([
      { id: machine.mine, name: "mini", collectorTokenHash: "tok-search-mine", userId: user.id },
      { id: machine.theirs, name: "other", collectorTokenHash: "tok-search-theirs", userId: other.id },
    ]);
    const add = async (name: string, content: string, chunks: string[], sim: number, machineId = machine.mine) => {
      const id = (ids[name] = crypto.randomUUID());
      await ctx.db.insert(documents).values({
        id, toolId: "claude_code", machineId, relativePath: `p/${name}.jsonl`, category: "conversation", contentType: "jsonl", title: name,
        content, contentHash: name, fileSizeBytes: 1, metadata: {}, visibility: "private", needsReview: false,
        embeddingStatus: "done", embeddingAttempts: 0, knowledgeStatus: "done", knowledgeAttempts: 0,
      });
      await ctx.db.execute(sql`INSERT INTO document_search (document_id, content_tsv) VALUES (${id}::uuid, to_tsvector('simple', ${tokenizeForIndex(content)}))`);
      for (const [i, chunk] of chunks.entries()) {
        await ctx.db.execute(sql`
          INSERT INTO document_embeddings (id, document_id, chunk_index, chunk_text, embedding)
          VALUES (${crypto.randomUUID()}::uuid, ${id}::uuid, ${i}, ${chunk}, ${toVectorLiteral(unitVec(sim))}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))}))
        `);
      }
    };
    for (let i = 0; i < 12; i++) await add(`noise${i}`, `子任务 ${i} 的元数据`, [`子任务 ${i} 的元数据`], 0.9 - i / 100);
    await add("release", `{"text":"发布记录"} {"text":"线上镜像是 ${HASH}，已切换"}`, ["发布记录", `线上镜像是 ${HASH}，已切换`], 0.1);
    await add("theirs", `别人的 ${HASH}`, [`别人的 ${HASH}`], 0.99, machine.theirs);
  });
  afterAll(async () => {
    await ctx?.sql.end();
  });
  beforeEach(() => {
    embed.vector = unitVec(1);
  });

  type Body = { results: { id: string; snippet: string; score: number | null }[]; semantic_used: boolean };
  const search = async (query: string) => {
    const res = await ctx.app.request(`/api/memory/semantic?${query}`, { headers: auth });
    expect(res.status).toBe(200);
    return (await res.json()) as Body;
  };

  it("finds the one document naming a commit hash, and shows the passage that does", async () => {
    const { results, semantic_used } = await search(`q=${HASH}&limit=5`);
    expect(results[0]!.id).toBe(ids.release);
    expect(results).toHaveLength(5);
    expect(semantic_used).toBe(true);
    expect(results[0]!.snippet).toContain(HASH);
    // Another user's document stays out, however close it is
    expect(results.map((r) => r.id)).not.toContain(ids.theirs);
  });

  it("still answers by meaning when no document has the words", async () => {
    const { results } = await search(`q=${encodeURIComponent("氪星石")}&limit=3`);
    expect(results.map((r) => r.id)).toEqual([ids.noise0, ids.noise1, ids.noise2]);
    expect(results[0]!.score).toBeCloseTo(0.9, 3);
    expect(results[0]!.snippet).toBe("子任务 0 的元数据");
  });

  it("answers from keywords alone while the embedding server is down", async () => {
    embed.vector = null;
    // Other words than above: that ranking is cached
    const { results, semantic_used } = await search(`q=${encodeURIComponent(`${HASH} 镜像`)}`);
    expect(semantic_used).toBe(false);
    expect(results.map((r) => r.id)).toEqual([ids.release]);
    expect(results[0]!.score).toBeNull();
    expect(results[0]!.snippet).toContain(HASH);
  });
});
