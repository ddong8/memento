import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { documents, machines, tools } from "../src/db/pulled/schema";
import { documentHappenedAt, fuseRanks, retrieveMemoryPassages } from "../src/services/ask-retrieval";
import {
  chunkCounts,
  chunkTexts,
  EMBEDDING_INDEX_DIM,
  POOL_MAX,
  POOL_MIN,
  POOL_PER_DOC,
  poolSize,
  rankChunkPool,
  semanticDocumentHits,
  toVectorLiteral,
} from "../src/services/embedding";
import { computeSourceTime, latestTime } from "../src/services/ingest-service";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_ask_retrieval_rerank.py, test_semantic_ranking.py, and test_source_time.py.

function unitVec(sim: number): number[] {
  const v = new Array<number>(EMBEDDING_INDEX_DIM).fill(0);
  v[0] = sim;
  v[1] = Math.sqrt(Math.max(0, 1 - sim * sim));
  return v;
}

const QUERY_VEC = unitVec(1.0);

describe("retrieval fusion, semantic chunk pool, and source time (pure)", () => {
  it("fuseRanks is rank-only: dual-channel synergy wins and subagent paths do not leapfrog", () => {
    const doc = (id: string, title: string, relativePath = "notes/x.md") => ({ id, title, relativePath });
    const a = doc("a", "a");
    const b = doc("b", "b");
    const c = doc("c", "c");

    const ranked = fuseRanks([a, b, c], ["a", "b"], ["c", "b"], "怎么配置");
    expect(ranked[0]?.id).toBe("b");

    const answer = doc("ans", "Fleet 卡住时强制重同步", "projects/memento/5f1c.jsonl");
    const sub = doc("sub", "Explore fleet rules", "projects/memento/5f1c/subagents/agent-a4893f4f37a1cd1c5.jsonl");
    const ordered = fuseRanks([sub, answer], ["ans", "sub"], ["ans", "sub"], "fleet 卡住怎么办");
    expect(ordered.map((d) => d.id)).toEqual(["ans", "sub"]);
  });

  it("rankChunkPool picks best chunk per doc and poolSize clamps between POOL_MIN and POOL_MAX", () => {
    const hits = rankChunkPool(
      [
        { documentId: "a", chunkId: "c1", dist: 0.4 },
        { documentId: "a", chunkId: "a-best", dist: 0.1 },
        { documentId: "b", chunkId: "c2", dist: 0.2 },
        { documentId: "a", chunkId: "c3", dist: 0.15 },
        { documentId: "c", chunkId: "c4", dist: 0.5 },
      ],
      new Map(),
      2,
    );
    expect(hits.map((h) => h.documentId)).toEqual(["a", "b"]);
    expect(hits[0]?.chunkId).toBe("a-best");
    expect(hits[0]?.similarity).toBeCloseTo(0.9, 5);

    expect(poolSize(5)).toBe(POOL_MIN);
    expect(poolSize(20)).toBe(20 * POOL_PER_DOC);
    expect(poolSize(500)).toBe(POOL_MAX);
  });

  it("computeSourceTime and documentHappenedAt track when content happened, never in the future", () => {
    const now = new Date("2026-11-11T12:00:00Z");
    const aug = new Date("2026-08-08T10:00:00Z");
    const oct = new Date("2026-10-01T10:00:00Z");

    // First sync of old history uses message time or later of collector mtime & message time
    expect(computeSourceTime(now.toISOString(), "conversation", null, aug, now, true)).toBe(aug.toISOString());
    expect(computeSourceTime(oct.toISOString(), "conversation", oct.getTime() / 1000, aug, now, true)).toBe(oct.toISOString());

    // Subsequent older slice does not move source_modified_at backward; newer slice moves it forward
    expect(computeSourceTime(oct.toISOString(), "conversation", null, aug, now, false)).toBe(oct.toISOString());
    const recent = new Date(now.getTime() - 5 * 60_000);
    expect(computeSourceTime(oct.toISOString(), "conversation", null, recent, now, false)).toBe(recent.toISOString());

    // Future collector timestamps are clamped to now
    const futureTs = (now.getTime() + 3 * 86400_000) / 1000;
    expect(computeSourceTime(null, "conversation", futureTs, null, now, false)).toBe(now.toISOString());

    // Without any time: conversation keeps existing; non-conversation updates to now
    expect(computeSourceTime(oct.toISOString(), "conversation", null, null, now, false)).toBeUndefined();
    expect(computeSourceTime(oct.toISOString(), "memory", null, null, now, false)).toBe(now.toISOString());

    // latestTime picks the latest valid timestamp
    expect(latestTime([])).toBeNull();
    expect(
      latestTime([
        { messageType: "user", role: "user", content: "x", metadata: {}, timestamp: oct, key: "1", loose: null },
        { messageType: "user", role: "user", content: "x", metadata: {}, timestamp: null, key: "2", loose: null },
        { messageType: "user", role: "user", content: "x", metadata: {}, timestamp: aug, key: "3", loose: null },
      ])?.toISOString(),
    ).toBe(oct.toISOString());

    // documentHappenedAt prefers sourceModifiedAt and falls back to syncedAt
    expect(Date.parse(documentHappenedAt({ sourceModifiedAt: aug.toISOString(), syncedAt: now.toISOString() }) ?? "")).toBe(aug.getTime());
    expect(Date.parse(documentHappenedAt({ sourceModifiedAt: null, syncedAt: now.toISOString() }) ?? "")).toBe(now.getTime());
  });
});

describe.skipIf(!TEST_DB)("semanticDocumentHits and source_modified_at filtering (Postgres + pgvector)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let mineId: string;
  let theirsId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db, { role: "viewer" });
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
    mineId = crypto.randomUUID();
    theirsId = crypto.randomUUID();
    const otherUser = await addUser(ctx.db, { role: "viewer" });
    await ctx.db.insert(machines).values([
      { id: mineId, name: "mini", collectorTokenHash: "tok-sem-mine", userId: user.id, lastHeartbeat: new Date().toISOString() },
      { id: theirsId, name: "other", collectorTokenHash: "tok-sem-other", userId: otherUser.id, lastHeartbeat: new Date().toISOString() },
    ]);

    const specs: Array<{ name: string; machineId: string; sims: number[]; sourceMod: Date; synced: Date }> = [
      { name: "hub", machineId: mineId, sims: new Array(30).fill(0.8), sourceMod: new Date(), synced: new Date() },
      { name: "answer", machineId: mineId, sims: [0.79], sourceMod: new Date(), synced: new Date() },
      { name: "far", machineId: mineId, sims: [0.5, 0.4], sourceMod: new Date(), synced: new Date() },
      { name: "elsewhere", machineId: theirsId, sims: [0.95], sourceMod: new Date(), synced: new Date() },
      {
        name: "old_history",
        machineId: mineId,
        sims: [0.75],
        sourceMod: new Date(Date.now() - 40 * 86400_000),
        synced: new Date(), // uploaded today, happened 40 days ago
      },
    ];

    for (const s of specs) {
      const id = crypto.randomUUID();
      ids[s.name] = id;
      await ctx.db.insert(documents).values({
        id,
        toolId: "claude_code",
        machineId: s.machineId,
        relativePath: `p/${s.name}.jsonl`,
        category: "conversation",
        contentType: "jsonl",
        title: `独有词_${s.name} 工作总结`,
        content: `独有词_${s.name} 工作总结`,
        contentHash: s.name,
        fileSizeBytes: 10,
        metadata: {},
        visibility: "private",
        needsReview: false,
        embeddingStatus: "done",
        embeddingAttempts: 0,
        knowledgeStatus: "pending",
        knowledgeAttempts: 0,
        syncedAt: s.synced.toISOString(),
        sourceModifiedAt: s.sourceMod.toISOString(),
      });
      for (let i = 0; i < s.sims.length; i++) {
        const lit = toVectorLiteral(unitVec(s.sims[i]!));
        await ctx.db.execute(sql`
          INSERT INTO document_embeddings (id, document_id, chunk_index, chunk_text, embedding)
          VALUES (${crypto.randomUUID()}::uuid, ${id}::uuid, ${i}, ${`${s.name} ${i}`}, ${lit}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))}))
        `);
      }
    }
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("ranks documents with hub penalty, filters by machine, and returns chunk texts & counts", async () => {
    const hits = await semanticDocumentHits(ctx.db, QUERY_VEC, 3, { mids: [mineId] });
    const byId = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
    expect(hits.map((h) => byId[h.documentId])).toEqual(["answer", "hub", "old_history"]);
    expect(hits[1]?.similarity).toBeCloseTo(0.8, 3);

    const texts = await chunkTexts(ctx.db, hits.map((h) => h.chunkId));
    expect(texts.get(hits[0]!.chunkId)).toBe("answer 0");

    // Without machine filter, the nearest doc across all machines is returned
    const allHits = await semanticDocumentHits(ctx.db, QUERY_VEC, 1);
    expect(allHits[0]?.documentId).toBe(ids.elsewhere);

    const counts = await chunkCounts(ctx.db, Object.values(ids));
    expect(counts.get(ids.hub!)).toBe(30);
    expect(counts.get(ids.answer!)).toBe(1);
    expect(counts.get(ids.far!)).toBe(2);
    expect(counts.get(ids.elsewhere!)).toBe(1);
  });

  it("retrieveMemoryPassages filters days by source_modified_at rather than synced_at", async () => {
    const recent = await retrieveMemoryPassages(ctx.db, ctx.settings, null, user, "工作总结", { days: 7, limit: 10 });
    const recentIds = recent.allDocIds;
    expect(recentIds).toContain(ids.answer);
    // old_history was synced today, but happened 40 days ago -> excluded from last 7 days
    expect(recentIds).not.toContain(ids.old_history);
  });
});
