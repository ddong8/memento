import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import { conversationMessages, documents, evalCases, knowledgeObservations, machines, tools } from "../src/db/pulled/schema";
import {
  assemblePassagesWithinBudget,
  type DocCandidate,
  estimateTokens,
  excerptAround,
  excerptTerms,
  looksLikeRawJsonlFragment,
  trimToTokenBudget,
} from "../src/services/ask-retrieval";
import { rankChunkPassages } from "../src/services/embedding";
import { regression, scoreEvidencePassages } from "../src/services/eval-service";
import { assembleGraphConversationText } from "../src/services/graph-service";
import { isRerankConfigured, rerankPassages, resetRerankState, resolveRerankApiKey, resolveRerankEndpoint } from "../src/services/rerank";
import { tokenizeForIndex } from "../src/services/tokenize";
import { addUser, setupApp, TEST_DB } from "./helpers";

const embed = vi.hoisted(() => ({ vector: null as number[] | null }));
const graphLlm = vi.hoisted(() => ({ prompts: [] as string[], answer: "" }));

vi.mock("../src/services/embedding", async (orig) => ({
  ...(await orig<typeof import("../src/services/embedding")>()),
  callEmbeddingServer: vi.fn(async () => (embed.vector ? [embed.vector] : null)),
}));

vi.mock("../src/services/ai-provider", async (orig) => ({
  ...(await orig<typeof import("../src/services/ai-provider")>()),
  getAiProviders: vi.fn(() => [{ name: "mock", model: "mock", baseUrl: "http://mock", apiKey: "k" }]),
  callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { content: string }[]) => {
    graphLlm.prompts.push(messages.map((m) => m.content).join("\n"));
    return graphLlm.answer;
  }),
}));

const { EMBEDDING_INDEX_DIM, toVectorLiteral } = await import("../src/services/embedding");
const { extractKnowledgeFromDocument } = await import("../src/services/graph-service");
const { runEval } = await import("../src/services/eval-service");

const unitVec = (sim: number) => {
  const v = new Array<number>(EMBEDDING_INDEX_DIM).fill(0);
  v[0] = sim;
  v[1] = Math.sqrt(Math.max(0, 1 - sim * sim));
  return v;
};

describe("optional reranker service (pure)", () => {
  beforeEach(() => resetRerankState());

  it("stays disabled by default and normalizes endpoints & same-origin key fallback safely", () => {
    const def = loadSettings({});
    expect(def.rerankEnabled).toBe(false);
    expect(isRerankConfigured(def)).toBe(false);
    expect(resolveRerankEndpoint("https://api.siliconflow.cn/v1")).toBe("https://api.siliconflow.cn/v1/rerank");
    expect(resolveRerankEndpoint("http://127.0.0.1:8003/rerank/")).toBe("http://127.0.0.1:8003/rerank");

    // Reuses embedding key only when origin matches exactly
    const sameOrigin = loadSettings({
      MEMENTO_EMBEDDING_API_URL: "https://api.siliconflow.cn/v1",
      MEMENTO_EMBEDDING_API_KEY: "sf-key",
      MEMENTO_RERANK_ENABLED: "1",
      MEMENTO_RERANK_API_URL: "https://api.siliconflow.cn/v1/rerank",
    });
    expect(resolveRerankApiKey(sameOrigin)).toBe("sf-key");

    const diffOrigin = loadSettings({
      MEMENTO_EMBEDDING_API_URL: "https://api.siliconflow.cn/v1",
      MEMENTO_EMBEDDING_API_KEY: "sf-key",
      MEMENTO_RERANK_ENABLED: "1",
      MEMENTO_RERANK_API_URL: "http://127.0.0.1:8003/rerank",
    });
    expect(resolveRerankApiKey(diffOrigin)).toBe("");
  });

  it("reorders candidates from Cohere/SiliconFlow and raw array payloads, and caps at rerankCandidates", async () => {
    const settings = loadSettings({
      MEMENTO_RERANK_ENABLED: "1",
      MEMENTO_RERANK_API_URL: "https://rerank.example.com/v1",
      MEMENTO_RERANK_API_KEY: "rk-secret",
      MEMENTO_RERANK_MODEL: "BAAI/bge-reranker-v2-m3",
      MEMENTO_RERANK_CANDIDATES: "5",
    });
    const items = [
      { id: "a", text: "alpha" },
      { id: "b", text: "beta" },
      { id: "c", text: "gamma" },
    ];
    let seenBody: Record<string, unknown> | null = null;
    const fakeFetch: typeof fetch = async (_url, init) => {
      seenBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          results: [
            { index: 2, relevance_score: 0.94 },
            { index: 0, relevance_score: 0.41 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const res = await rerankPassages(settings, "gamma query", items, { fetchImpl: fakeFetch });
    expect(res.used).toBe(true);
    expect(res.degraded).toBe(false);
    expect(res.items.map((x) => x.id)).toEqual(["c", "a", "b"]);
    expect(res.scores.get(items[2]!)).toBeCloseTo(0.94, 4);
    expect(seenBody).toMatchObject({ model: "BAAI/bge-reranker-v2-m3", query: "gamma query", top_n: 3 });

    // Also accepts TEI / raw array shape [{ index, score }]
    const arrFetch: typeof fetch = async () =>
      new Response(JSON.stringify([{ index: 1, score: 0.88 }, { index: 0, score: 0.1 }]), { status: 200 });
    const res2 = await rerankPassages(settings, "beta", items.slice(0, 2), { fetchImpl: arrFetch });
    expect(res2.used).toBe(true);
    expect(res2.items.map((x) => x.id)).toEqual(["b", "a"]);
  });

  it("falls back cleanly on 429 rate-limit, 5xx, timeout, and respects cooldown", async () => {
    const settings = loadSettings({
      MEMENTO_RERANK_ENABLED: "1",
      MEMENTO_RERANK_API_URL: "https://rerank.example.com/v1/rerank",
      MEMENTO_RERANK_TIMEOUT_MS: "500",
    });
    const items = [{ text: "one" }, { text: "two" }];
    let calls = 0;

    // 429 triggers cooldown
    const res429 = await rerankPassages(settings, "q", items, {
      respectCooldown: true,
      fetchImpl: async () => {
        calls++;
        return new Response("too many", { status: 429, headers: { "retry-after": "30" } });
      },
    });
    expect(res429.used).toBe(false);
    expect(res429.degraded).toBe(true);
    expect(res429.items).toEqual(items);

    // Subsequent call during cooldown skips network immediately
    const duringCooldown = await rerankPassages(settings, "q", items, {
      respectCooldown: true,
      fetchImpl: async () => {
        calls++;
        return new Response("ok", { status: 200 });
      },
    });
    expect(duringCooldown.used).toBe(false);
    expect(duringCooldown.degraded).toBe(true);
    expect(calls).toBe(1);

    // Network error / throw falls back cleanly
    resetRerankState();
    const resErr = await rerankPassages(settings, "q", items, {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(resErr.used).toBe(false);
    expect(resErr.degraded).toBe(true);
    expect(resErr.items).toEqual(items);
  });
});

describe("multi-chunk passages, token budgeting, graph tail & evidence eval (pure)", () => {
  it("rankChunkPassages preserves multiple top chunks per document while applying hub penalty", () => {
    const hits = rankChunkPassages(
      [
        { documentId: "a", chunkId: "a0", chunkIndex: 0, dist: 0.1 },
        { documentId: "a", chunkId: "a3", chunkIndex: 3, dist: 0.12 },
        { documentId: "a", chunkId: "a7", chunkIndex: 7, dist: 0.14 },
        { documentId: "b", chunkId: "b0", chunkIndex: 0, dist: 0.15 },
      ],
      new Map([["a", 10], ["b", 1]]),
      4,
      2,
    );
    expect(hits.map((h) => h.chunkId)).toEqual(["a0", "a3", "b0"]);
  });

  it("keeps full chunks (>400 chars), groups multiple passages per doc, and respects total token budget", () => {
    const makeDoc = (id: string): DocCandidate => ({
      id,
      toolId: "claude_code",
      title: `Doc ${id}`,
      relativePath: `p/${id}.jsonl`,
      category: "conversation",
      content: "",
      syncedAt: "2026-12-14T00:00:00Z",
      sourceModifiedAt: "2026-12-01T00:00:00Z",
      fileSizeBytes: 5000,
    });
    const docsById = new Map([
      ["d1", makeDoc("d1")],
      ["d2", makeDoc("d2")],
      ["d3", makeDoc("d3")],
    ]);
    const longAnswer = `${"背景说明文字。".repeat(120)} 最终答案在段落后半段：启用 forceSyncGeneration 即可恢复。${"后续说明。".repeat(30)}`;
    expect(longAnswer.length).toBeGreaterThan(900);

    const assembled = assemblePassagesWithinBudget(
      [
        { documentId: "d1", chunkIndex: 4, text: longAnswer, similarity: 0.88, keywordMatch: true, priorScore: 1 },
        { documentId: "d1", chunkIndex: 1, text: "前置背景段落内容，用于补充上下文。".repeat(10), similarity: 0.82, keywordMatch: false, priorScore: 0.9 },
        { documentId: "d2", chunkIndex: 0, text: "第二篇文档的完整内容。".repeat(80), similarity: 0.79, keywordMatch: false, priorScore: 0.8 },
        { documentId: "d3", chunkIndex: 0, text: "第三篇文档应当因为预算已满被截断或省略。".repeat(150), similarity: 0.75, keywordMatch: false, priorScore: 0.7 },
      ],
      docsById,
      { limit: 5, maxTokens: 1800, maxPassagesPerDoc: 2 },
    );

    // Full passage preserved (NOT cut at 400 chars!) and chunks of d1 sorted in chunkIndex order (1 before 4)
    expect(assembled.items[0]!.doc.id).toBe("d1");
    expect(assembled.items[0]!.snippet).toContain("最终答案在段落后半段：启用 forceSyncGeneration 即可恢复。");
    expect(assembled.items[0]!.snippet.indexOf("前置背景段落")).toBeLessThan(assembled.items[0]!.snippet.indexOf("最终答案在段落后半段"));
    expect(assembled.estimatedTokens).toBeLessThanOrEqual(1800);
    expect(trimToTokenBudget(longAnswer, 100).length).toBeLessThan(longAnswer.length);
    expect(estimateTokens(trimToTokenBudget(longAnswer, 100))).toBeLessThanOrEqual(100);

    // Cross-device clones with identical chunk text are deduplicated so unique passages get budget
    const dupDocs = new Map([
      ["dev1", makeDoc("dev1")],
      ["dev2", makeDoc("dev2")],
      ["dev3", makeDoc("dev3")],
    ]);
    const sameIntro = "同一份会话在三台设备上同步产生的完全相同的第 0 段内容。".repeat(35);
    const answerChunk = "第 1 段包含真正的答案：韩国 HY2 证书续期到 2026 年 11 月 13 日。".repeat(15);
    const deduped = assemblePassagesWithinBudget(
      [
        { documentId: "dev1", chunkIndex: 0, text: sameIntro, similarity: 0.7, keywordMatch: false, priorScore: 1.0 },
        { documentId: "dev2", chunkIndex: 0, text: sameIntro, similarity: 0.7, keywordMatch: false, priorScore: 0.99 },
        { documentId: "dev3", chunkIndex: 0, text: sameIntro, similarity: 0.7, keywordMatch: false, priorScore: 0.98 },
        { documentId: "dev1", chunkIndex: 1, text: answerChunk, similarity: 0.68, keywordMatch: false, priorScore: 0.85 },
      ],
      dupDocs,
      { limit: 5, maxTokens: 1500, maxPassagesPerDoc: 2 },
    );
    expect(deduped.items).toHaveLength(1);
    expect(deduped.items[0]!.snippet).toContain("2026 年 11 月 13 日");

    // Raw JSONL fragments are detected so broken mid-line slices never leak into snippets
    expect(looksLikeRawJsonlFragment('nt":"claude-vscode","cwd":"/Users/x","sessionId":"73909885"')).toBe(true);
    expect(looksLikeRawJsonlFragment("助手: 证书已续期到 2026 年 11 月 13 日")).toBe(false);
  });

  it("excerptTerms keeps dotted domains & hashes intact ahead of sub-tokens", () => {
    const terms = excerptTerms("线上入口 mem.ihasy.com 和提交 0a1b2c3d4e5f");
    expect(terms[0]).toBe("mem.ihasy.com");
    expect(terms).toContain("0a1b2c3d4e5f");
    const big = `${"前".repeat(800)} 访问 https://mem.ihasy.com/s/demo 正常 ${"后".repeat(2000)}`;
    const ex = excerptAround(big, terms)!;
    expect(ex).toContain("mem.ihasy.com");
    expect(ex.length).toBe(2000);
  });

  it("assembleGraphConversationText keeps true ending when conversation exceeds 400 messages", () => {
    const head = Array.from({ length: 120 }, (_, i) => ({
      lineNumber: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      content: i === 0 ? "开头需求：排查 k3s 集群代理断开问题" : `中间讨论第 ${i + 1} 轮`,
    }));
    const tail = Array.from({ length: 100 }, (_, i) => ({
      lineNumber: 901 + i,
      role: i % 2 === 0 ? "user" : "assistant",
      content: i === 99 ? "最终结论：已切换为 leastPing 双出口并验证通过" : `后期排查第 ${901 + i} 轮`,
    }));
    const text = assembleGraphConversationText(head, tail);
    expect(text).toContain("开头需求：排查 k3s 集群代理断开问题");
    expect(text).toContain("最终结论：已切换为 leastPing 双出口并验证通过");
    expect(text).toContain("省略部分中间交互");
  });

  it("scoreEvidencePassages catches doc-hit-but-snippet-truncated misses and regression flags drops", () => {
    const scored = scoreEvidencePassages([
      { evidence: "把 forceSyncGeneration 加一", docRank: 1, returnedSnippets: ["前面400字背景，答案被截断了"] },
      { evidence: "国际现货黄金 XAU/USD 约 4,615.40", docRank: 2, returnedSnippets: ["无关段", "回复：国际现货黄金 XAU/USD 约 4,615.40 美元"] },
      { evidence: null, docRank: 1, returnedSnippets: ["ignored"] },
    ]);
    expect(scored).toEqual({
      evidence_hit: 0.5,
      evidence_hit1: 0,
      evidence_cases: 2,
      evidence_hits: 1,
      doc_hit_passage_miss: 1,
    });

    const reg = regression([
      { setVersion: 3, metrics: { hybrid: { hit5: 0.9, mrr: 0.8 }, evidence_hit: 0.65 } } as never,
      { setVersion: 3, metrics: { hybrid: { hit5: 0.9, mrr: 0.8 }, evidence_hit: 0.85 } } as never,
    ]);
    expect(reg).toMatchObject({ metric: "evidence_hit", now: 0.65, was: 0.85 });
  });
});

describe.skipIf(!TEST_DB)("memory search, graph extraction & evidence eval end-to-end (Postgres + pgvector)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;
  let user: Awaited<ReturnType<typeof addUser>>;
  let auth: Record<string, string>;
  let mineMachineId: string;
  let theirsMachineId: string;
  const ids: Record<string, string> = {};
  const HASH = "9f8e7d6c5b4a";
  const DEEP_TOKEN = "x-deep-marker-88421";

  beforeAll(async () => {
    ctx = await setupApp();
    user = await addUser(ctx.db);
    const other = await addUser(ctx.db);
    auth = { authorization: `Bearer ${await createAccessToken(user.id, user.role, ctx.settings.secretKey, 60)}` };
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 }).onConflictDoNothing();
    mineMachineId = crypto.randomUUID();
    theirsMachineId = crypto.randomUUID();
    await ctx.db.insert(machines).values([
      { id: mineMachineId, name: "mini", collectorTokenHash: "tok-msq-mine", userId: user.id },
      { id: theirsMachineId, name: "other", collectorTokenHash: "tok-msq-theirs", userId: other.id },
    ]);

    const pastIso = "2026-08-15T10:00:00.000Z";
    const syncIso = "2026-12-14T00:00:00.000Z";
    const add = async (
      name: string,
      content: string,
      chunks: string[],
      sim: number,
      opts: { machineId?: string; category?: string; sourceModifiedAt?: string; syncedAt?: string } = {},
    ) => {
      const id = (ids[name] = crypto.randomUUID());
      await ctx.db.insert(documents).values({
        id,
        toolId: "claude_code",
        machineId: opts.machineId ?? mineMachineId,
        relativePath: `p/${name}.md`,
        category: opts.category ?? "note",
        contentType: "markdown",
        title: name,
        content,
        contentHash: name,
        fileSizeBytes: content.length,
        metadata: {},
        visibility: "private",
        needsReview: false,
        embeddingStatus: "ok",
        embeddingAttempts: 0,
        knowledgeStatus: "pending",
        knowledgeAttempts: 0,
        sourceModifiedAt: opts.sourceModifiedAt ?? pastIso,
        syncedAt: opts.syncedAt ?? syncIso,
      });
      await ctx.db.execute(
        sql`INSERT INTO document_search (document_id, content_tsv) VALUES (${id}::uuid, to_tsvector('simple', ${tokenizeForIndex(content)}))`,
      );
      for (const [i, chunk] of chunks.entries()) {
        await ctx.db.execute(sql`
          INSERT INTO document_embeddings (id, document_id, chunk_index, chunk_text, embedding)
          VALUES (${crypto.randomUUID()}::uuid, ${id}::uuid, ${i}, ${chunk}, ${toVectorLiteral(unitVec(sim))}::halfvec(${sql.raw(String(EMBEDDING_INDEX_DIM))}))
        `);
      }
    };

    for (let i = 0; i < 8; i++) await add(`noise${i}`, `无关干扰文档 ${i}`, [`无关干扰文档 ${i}`], 0.9 - i / 100);
    const fullChunk = `${"前置说明文字用于拉长段落长度。".repeat(45)} 发布镜像提交号是 ${HASH}，服务已上线 mem.ihasy.com。`;
    await add("release", fullChunk, ["第一段无关摘要", fullChunk], 0.15, { sourceModifiedAt: pastIso, syncedAt: syncIso });
    await add("theirs", `别人的提交号 ${HASH}`, [`别人的提交号 ${HASH}`], 0.99, { machineId: theirsMachineId });
    // Large unembedded doc where the answer appears past char 4000 (tests Postgres substr fallback)
    const deepDoc = `${"填充内容A ".repeat(800)} 关键配置令牌 ${DEEP_TOKEN} 用于验证超 4000 字兜底提取。`;
    await add("deep", deepDoc, [], 0.05);
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  beforeEach(() => {
    embed.vector = unitVec(1);
    graphLlm.prompts.length = 0;
  });

  it("GET /api/memory/semantic fuses keyword+semantic, returns full chunk (>400 chars) + happened_at, and handles deep >4000 fallback", async () => {
    const res = await ctx.app.request(`/api/memory/semantic?q=${HASH}&limit=5`, { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: { id: string; snippet: string; happened_at: string; synced_at: string; score: number | null }[];
      semantic_used: boolean;
      token_budget: number;
    };
    expect(body.semantic_used).toBe(true);
    expect(body.results[0]!.id).toBe(ids.release);
    expect(body.results[0]!.snippet.length).toBeGreaterThan(400);
    expect(body.results[0]!.snippet).toContain(HASH);
    expect(body.results[0]!.happened_at).toContain("2026-08-15");
    expect(body.results[0]!.synced_at).toContain("2026-12-14");
    expect(body.results.map((r) => r.id)).not.toContain(ids.theirs);

    // Match beyond 4000 chars with no embeddings chunks still returns the exact window
    const deepRes = await ctx.app.request(`/api/memory/semantic?q=${DEEP_TOKEN}&limit=3`, { headers: auth });
    expect(deepRes.status).toBe(200);
    const deepBody = (await deepRes.json()) as { results: { id: string; snippet: string }[] };
    expect(deepBody.results[0]!.id).toBe(ids.deep);
    expect(deepBody.results[0]!.snippet).toContain(DEEP_TOKEN);

    // Embedding server down -> keyword fallback still works with semantic_used=false and score=null
    embed.vector = null;
    const downRes = await ctx.app.request(`/api/memory/semantic?q=${encodeURIComponent(`${HASH} 镜像`)}&limit=3`, { headers: auth });
    expect(downRes.status).toBe(200);
    const downBody = (await downRes.json()) as { results: { id: string; snippet: string; score: number | null }[]; semantic_used: boolean };
    expect(downBody.semantic_used).toBe(false);
    expect(downBody.results[0]!.id).toBe(ids.release);
    expect(downBody.results[0]!.score).toBeNull();
    expect(downBody.results[0]!.snippet).toContain(HASH);
  });

  it("extractKnowledgeFromDocument reads true ending past message 400 and records sourceModifiedAt as observedAt", async () => {
    const convId = crypto.randomUUID();
    const happenedIso = "2026-07-20T08:30:00.000Z";
    await ctx.db.insert(documents).values({
      id: convId,
      toolId: "claude_code",
      machineId: mineMachineId,
      relativePath: "p/long-conv.jsonl",
      category: "conversation",
      contentType: "jsonl",
      title: "长会话",
      content: "占位".repeat(200),
      contentHash: "h-long-conv",
      fileSizeBytes: 50000,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "ok",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
      sourceModifiedAt: happenedIso,
      syncedAt: "2026-12-14T00:00:00.000Z",
    });

    const msgRows = Array.from({ length: 450 }, (_, i) => ({
      documentId: convId,
      lineNumber: i + 1,
      messageType: i % 2 === 0 ? "user" : "assistant",
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i === 0
          ? "第 1 条开头意图：优化数据库索引"
          : i === 449
            ? "第 450 条最终结论：改用部分索引后耗时降到 3ms"
            : `第 ${i + 1} 条中间过程`,
      metadata: {},
      timestamp: happenedIso,
    }));
    await ctx.db.insert(conversationMessages).values(msgRows);

    graphLlm.answer = JSON.stringify({
      entities: [{ name: "PartialIndex", type: "concept", summary: "部分索引优化" }],
      relations: [],
      observations: [{ entity: "PartialIndex", content: "改用部分索引后耗时降到 3ms" }],
    });

    const [docRow] = await ctx.db.select().from(documents).where(eq(documents.id, convId)).limit(1);
    const added = await extractKnowledgeFromDocument(ctx.db, ctx.settings, null, docRow!, user.id);
    expect(added).toBeGreaterThanOrEqual(2);
    expect(graphLlm.prompts[0]).toContain("第 1 条开头意图：优化数据库索引");
    expect(graphLlm.prompts[0]).toContain("第 450 条最终结论：改用部分索引后耗时降到 3ms");

    const obs = await ctx.db.select().from(knowledgeObservations).where(eq(knowledgeObservations.sourceDocumentId, convId));
    expect(obs).toHaveLength(1);
    expect(new Date(obs[0]!.observedAt).toISOString()).toBe(happenedIso);
  });

  it("runEval reports evidence_hit on returned full passages without extra LLM calls", async () => {
    await ctx.db.insert(evalCases).values({
      userId: user.id,
      setVersion: 99,
      query: `发布镜像提交号 ${HASH}`,
      expectedDocId: ids.release!,
      evidence: `发布镜像提交号是 ${HASH}，服务已上线 mem.ihasy.com`,
      kind: "doc",
    });

    const run = await runEval(ctx.db, ctx.settings, null, user, "manual", 99);
    const m = run.metrics as Record<string, unknown>;
    expect(m.evidence_cases).toBe(1);
    expect(m.evidence_hits).toBe(1);
    expect(m.evidence_hit).toBe(1);
    expect(m.evidence_hit1).toBe(1);
    expect(m.doc_hit_passage_miss).toBe(0);
  });
});
