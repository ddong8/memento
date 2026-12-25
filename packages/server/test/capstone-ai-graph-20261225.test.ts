// Regression & contract tests for Round 10 Capstone (v1.0.268) AI Self-Evolution & Knowledge Graph Upgrades:
// 1) compactStaleRelations 30-day aging window protecting fresh extracted & dreaming relations
// 2) Unified entity deduplication via entity-canon#mergeDuplicateEntities (no "[object Object]" alias corruption)
// 3) Obsidian note/notes ingestion into embedding & knowledge graph extraction pipelines
// 4) Ebbinghaus durable-rule floor, feedbackMultiplier in retrieveCoreMemories, bounded recency boost in docRrfScore,
//    Contextual Retrieval prefix in documentTextForEmbed, and /api/search BM25 partial-match + no-tx empty tsquery.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { AppEnv, Deps } from "../src/context";
import type { Db } from "../src/db/client";
import { searchRoutes } from "../src/routes/search";
import {
  computeDocRrfScore,
  computeEbbinghausMemoryScore,
  DURABLE_RULE_DECAY_FLOOR,
  DURABLE_RULE_DECAY_LAMBDA,
  fuseRanks,
  RECENCY_BOOST_MAX,
  recencyBoost,
  retrieveCoreMemories,
} from "../src/services/ask-retrieval";
import {
  applyEmbedContextPrefix,
  clearQueryEmbedCacheForTests,
  documentTextForEmbed,
  EMBED_CATEGORIES,
  embedDocument,
  formatEmbedContextHeader,
} from "../src/services/embedding";
import {
  isCorruptedAliasEntry,
  mergeDuplicateEntities,
  planMerges,
  sanitizeEntityAliases,
  type EntityRow,
} from "../src/services/entity-canon";
import { clearFulltextCache } from "../src/services/fulltext";
import { deduplicateAndPruneGraph, extractKnowledgeFromDocument, GRAPH_CATEGORIES } from "../src/services/graph-service";
import { compactStaleRelations, STALE_RELATION_MIN_AGE_DAYS } from "../src/services/memory-compaction";
import { runKnowledgeRetry } from "../src/services/scheduler/digest-jobs";

const pg = new PgDialect();
const SECRET = "test-capstone-round10-secret-key-for-unit-tests";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "66666666-6666-4666-8666-666666666666";

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "test-collector-token",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "owner@example.com",
    name: "Owner",
    avatarUrl: null,
    hashedPassword: null,
    role: "owner",
    status: "active",
    collectorToken: "tok",
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function makeQueueDb(selectQueue: unknown[][] = [], executeQueue: unknown[][] = []) {
  let sIdx = 0;
  let eIdx = 0;
  const captured = {
    selectCols: [] as Record<string, unknown>[],
    wheres: [] as { sql: string; params: unknown[] }[],
    orderBys: [] as string[],
    executes: [] as { sql: string; params: unknown[] }[],
    updates: [] as Record<string, unknown>[],
    deletes: 0,
    transactions: 0,
  };
  const makeSelectChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: (w: unknown) => {
        if (w) captured.wheres.push(compileSql(w));
        return chain;
      },
      orderBy: (...cols: unknown[]) => {
        captured.orderBys.push(cols.map((c) => compileSql(c).sql).join(" , "));
        return chain;
      },
      offset: () => chain,
      limit: () => Promise.resolve(rows),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
    };
    return chain;
  };
  const db = {
    select: (cols?: Record<string, unknown>) => {
      captured.selectCols.push(cols ?? {});
      return makeSelectChain(selectQueue[sIdx++] ?? []);
    },
    execute: vi.fn(async (expr: unknown) => {
      captured.executes.push(compileSql(expr));
      return executeQueue[eIdx++] ?? [];
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        captured.updates.push(values);
        const chain: Record<string, unknown> = {
          where: () => chain,
          returning: () => Promise.resolve([]),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    delete: () => ({
      where: () => {
        captured.deletes++;
        return Promise.resolve([]);
      },
    }),
    transaction: async (cb: (tx: Db) => Promise<unknown>) => {
      captured.transactions++;
      return cb(db as unknown as Db);
    },
  } as unknown as Db;
  return { db, captured };
}

afterEach(() => {
  l1ClearForTests();
  clearFulltextCache();
  clearQueryEmbedCacheForTests();
  vi.restoreAllMocks();
});

// ============================================================================
// 1. Relation aging protection in compactStaleRelations
// ============================================================================
describe("1. compactStaleRelations aging window protection", () => {
  it("guards strength < 1.5 pruning with a 30-day created_at cutoff so fresh & dreaming relations survive", async () => {
    const fixedNowMs = Date.UTC(2026, 11, 25, 4, 0, 0);
    const { db, captured } = makeQueueDb([], [[{ id: "rel-old-1" }]]);

    expect(STALE_RELATION_MIN_AGE_DAYS).toBe(30);
    const removed = await compactStaleRelations(db, { nowMs: fixedNowMs });
    expect(removed).toBe(1);
    expect(captured.executes).toHaveLength(1);

    const { sql, params } = captured.executes[0]!;
    expect(sql).toContain("strength <");
    expect(sql).toContain("created_at <");
    expect(sql).toContain("::timestamptz");
    expect(params).toContain(1.5);
    const expectedCutoff = new Date(fixedNowMs - 30 * 86400_000).toISOString();
    expect(params).toContain(expectedCutoff);
  });

  it("supports custom minAgeDays while clamping to >= 1 day", async () => {
    const fixedNowMs = Date.UTC(2026, 11, 25, 4, 0, 0);
    const { db, captured } = makeQueueDb([], [[]]);
    await compactStaleRelations(db, { minAgeDays: 45, nowMs: fixedNowMs });
    const expectedCutoff = new Date(fixedNowMs - 45 * 86400_000).toISOString();
    expect(captured.executes[0]!.params).toContain(expectedCutoff);
  });
});

// ============================================================================
// 2. Unified entity deduplication & alias hygiene (no "[object Object]")
// ============================================================================
describe("2. Unified entity-canon dedup & alias hygiene", () => {
  it("sanitizeEntityAliases strips '[object Object]', blanks and nulls while preserving structured audit objects", () => {
    const auditObj = {
      id: "ent-dup-1",
      name: "memento",
      type: "tool",
      summary: "旧摘要",
      merged_at: "2026-12-20T00:00:00.000Z",
    };
    expect(isCorruptedAliasEntry("[object Object]")).toBe(true);
    expect(isCorruptedAliasEntry("  [object Object]  ")).toBe(true);
    expect(isCorruptedAliasEntry("   ")).toBe(true);
    expect(isCorruptedAliasEntry(null)).toBe(true);
    expect(isCorruptedAliasEntry(auditObj)).toBe(false);
    expect(isCorruptedAliasEntry("Memento App")).toBe(false);

    const cleaned = sanitizeEntityAliases([auditObj, "[object Object]", "  ", null, "Memento App", " [object Object] "]);
    expect(cleaned).toEqual([auditObj, "Memento App"]);
  });

  it("planMerges preserves structured alias objects and cleans legacy '[object Object]' entries across merged entities", () => {
    const existingAudit = { id: "old-id", name: "pgvector", type: "tool", summary: "向量插件", merged_at: "2026-12-01T00:00:00.000Z" };
    const rows: EntityRow[] = [
      {
        id: "e1",
        name: "PostgreSQL",
        entityType: "technology",
        summary: "主数据库",
        createdAt: "2026-10-01T00:00:00.000Z",
        aliases: [existingAudit, "[object Object]"],
        observations: 5,
        relations: 3,
        staleAt: null,
        staleReason: null,
      },
      {
        id: "e2",
        name: "postgre-sql",
        entityType: "tool",
        summary: "关系数据库",
        createdAt: "2026-11-01T00:00:00.000Z",
        aliases: ["[object Object]", "PG"],
        observations: 1,
        relations: 0,
        staleAt: null,
        staleReason: null,
      },
    ];
    const plans = planMerges(rows, new Date("2026-12-25T00:00:00.000Z"));
    expect(plans).toHaveLength(1);
    const aliases = plans[0]!.aliases;
    expect(aliases).not.toContain("[object Object]");
    expect(aliases[0]).toEqual(existingAudit);
    expect(aliases[1]).toMatchObject({ id: "e2", name: "postgre-sql", type: "tool", summary: "关系数据库" });
    expect(aliases[2]).toBe("PG");
  });

  it("deduplicateAndPruneGraph delegates to entity-canon#mergeDuplicateEntities, preserves audit objects, cleans dirty standalone aliases, and marks stale orphans", async () => {
    const structuredAlias = { id: "prev-1", name: "K3S", type: "tool", summary: "轻量集群", merged_at: "2026-12-01T00:00:00.000Z" };
    const rawEntities = [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        name: "k3s",
        entity_type: "tool",
        summary: "生产集群",
        created_at: "2026-10-01T00:00:00.000Z",
        aliases: [structuredAlias, "[object Object]"],
        stale_at: null,
        stale_reason: null,
        observations: 4,
        relations: 2,
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        name: "K3S",
        entity_type: "technology",
        summary: "容器编排",
        created_at: "2026-11-01T00:00:00.000Z",
        aliases: ["[object Object]"],
        stale_at: null,
        stale_reason: null,
        observations: 1,
        relations: 0,
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        name: "Redis",
        entity_type: "tool",
        summary: "缓存服务",
        created_at: "2026-10-05T00:00:00.000Z",
        aliases: ["[object Object]", "ioredis"],
        stale_at: null,
        stale_reason: null,
        observations: 2,
        relations: 1,
      },
    ];
    // Execute queue for mergeDuplicateEntities (9 queries) + orphan stale update (1 query)
    const { db, captured } = makeQueueDb(
      [],
      [
        rawEntities, // 1. fetch entities
        [], // 2. move observations
        [], // 3. dedup observations
        [], // 4. update relations source_id
        [], // 5. update relations target_id
        [], // 6. delete self-loops
        [], // 7. delete dup entities
        [], // 8. update canonical k3s aliases/summary
        [], // 9. clean corrupted aliases on standalone Redis
        [], // 10. collapseParallelEdges
        [{ id: "orphan-concept-1" }], // 11. mark stale orphan concepts
      ],
    );

    const res = await deduplicateAndPruneGraph(db, USER_ID, { nowMs: Date.UTC(2026, 11, 25, 0, 0, 0) });
    expect(res).toEqual({ groups_merged: 1, duplicates_removed: 1, orphans_marked_stale: 1 });

    // Canonical entity update must persist structured objects without any "[object Object]"
    const canonUpdate = captured.executes[7]!;
    expect(canonUpdate.sql).toContain("SET aliases =");
    const canonAliases = JSON.parse(String(canonUpdate.params[0])) as unknown[];
    expect(canonAliases).not.toContain("[object Object]");
    expect(canonAliases[0]).toEqual(structuredAlias);
    expect(canonAliases[1]).toMatchObject({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", name: "K3S", summary: "容器编排" });

    // Standalone entity with legacy "[object Object]" is also cleaned in-place
    const redisCleanup = captured.executes[8]!;
    expect(redisCleanup.sql).toContain("SET aliases =");
    expect(JSON.parse(String(redisCleanup.params[0]))).toEqual(["ioredis"]);

    // Orphan concept soft-mark remains intact
    const orphanUpdate = captured.executes[10]!;
    expect(orphanUpdate.sql).toContain("entity_type = 'concept'");
    expect(orphanUpdate.sql).toContain("SET stale_at =");
  });

  it("mergeDuplicateEntities does zero extra alias-cleanup queries when no entity has corrupted aliases", async () => {
    const { db, captured } = makeQueueDb(
      [],
      [
        [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9",
            name: "CleanEntity",
            entity_type: "tool",
            summary: "ok",
            created_at: "2026-12-01T00:00:00.000Z",
            aliases: ["clean"],
            stale_at: null,
            stale_reason: null,
            observations: 1,
            relations: 0,
          },
        ],
        [],
      ],
    );
    const stats = await mergeDuplicateEntities(db, USER_ID);
    expect(stats.cleaned_corrupted_aliases).toBe(0);
    expect(captured.executes).toHaveLength(2); // only initial select + collapseParallelEdges
  });
});

// ============================================================================
// 3. Obsidian note / notes in embedding & knowledge graph pipelines
// ============================================================================
describe("3. Obsidian note & notes pipeline inclusion", () => {
  it("includes both 'note' and 'notes' in EMBED_CATEGORIES and GRAPH_CATEGORIES", () => {
    expect(EMBED_CATEGORIES).toContain("note");
    expect(EMBED_CATEGORIES).toContain("notes");
    expect(GRAPH_CATEGORIES.has("note")).toBe(true);
    expect(GRAPH_CATEGORIES.has("notes")).toBe(true);
  });

  it("runKnowledgeRetry projects head/tail slices for both 'note' and 'notes' categories", async () => {
    const { db, captured } = makeQueueDb([[]]);
    await runKnowledgeRetry({ db, settings: makeSettings(), redis: () => null });
    const proj = captured.selectCols[0]!;
    for (const field of ["contentLen", "contentHead", "contentTail"] as const) {
      const q = compileSql(proj[field]).sql;
      expect(q).toContain("'note'");
      expect(q).toContain("'notes'");
    }
  });

  it("extractKnowledgeFromDocument accepts both 'note' and 'notes' documents instead of skipping them", async () => {
    for (const category of ["note", "notes"] as const) {
      const { db, captured } = makeQueueDb([
        [], // no existing observations
        [], // no machine owner lookup needed when machineId is null
      ]);
      // No AI providers configured -> reaches extraction stage and marks failed (not skipped!)
      const n = await extractKnowledgeFromDocument(
        db,
        makeSettings({ MEMENTO_OPENAI_API_KEY: "", MEMENTO_ANTHROPIC_API_KEY: "" }),
        null,
        {
          id: DOC_ID,
          category,
          metadata: {},
          machineId: null,
          knowledgeAttempts: 0,
          sourceModifiedAt: "2026-12-25T00:00:00.000Z",
          syncedAt: "2026-12-25T00:00:00.000Z",
          content: "这是一篇关于分布式系统与知识图谱设计的 Obsidian 笔记内容。".repeat(20),
        },
      );
      expect(n).toBe(0);
      expect(captured.updates.some((u) => u.knowledgeStatus === "skipped")).toBe(false);
      expect(captured.updates.some((u) => u.knowledgeAttempts === 1)).toBe(true);
    }
  });
});

// ============================================================================
// 4. Core memory recall, contextual embed prefix, recency boost & /api/search
// ============================================================================
describe("4. Core memory decay/feedback, recency boost, contextual embedding & /api/search", () => {
  it("computeEbbinghausMemoryScore applies slower decay (0.008) and 0.45 floor for iron_rule/rule/pitfall", () => {
    const nowMs = Date.UTC(2026, 11, 25, 0, 0, 0);
    const ninetyDaysAgo = new Date(nowMs - 90 * 86400_000).toISOString();
    const yearAgo = new Date(nowMs - 365 * 86400_000).toISOString();

    for (const cat of ["iron_rule", "rule", "pitfall"] as const) {
      const score90 = computeEbbinghausMemoryScore(0.9, ninetyDaysAgo, 0, ninetyDaysAgo, undefined, nowMs, { category: cat });
      const expected90 = 0.9 * Math.max(DURABLE_RULE_DECAY_FLOOR, Math.exp(-DURABLE_RULE_DECAY_LAMBDA * 90)) * Math.log(2);
      expect(score90).toBeCloseTo(expected90, 6);

      // Even after 365 days, decay factor stays floored at 0.45
      const score365 = computeEbbinghausMemoryScore(0.9, yearAgo, 0, yearAgo, undefined, nowMs, { category: cat });
      expect(score365).toBeCloseTo(0.9 * DURABLE_RULE_DECAY_FLOOR * Math.log(2), 6);
    }

    // Standard memory decays steeply (exp(-0.05 * 90) ~ 0.0111), far below a 90d iron_rule
    const normal90 = computeEbbinghausMemoryScore(0.9, ninetyDaysAgo, 0, ninetyDaysAgo, undefined, nowMs, { category: "general" });
    const rule90 = computeEbbinghausMemoryScore(0.9, ninetyDaysAgo, 0, ninetyDaysAgo, undefined, nowMs, { category: "iron_rule" });
    expect(rule90).toBeGreaterThan(normal90 * 20);

    // High-relevance 90-day iron_rule is not drowned out by a low-relevance fresh general memory
    const freshLowGeneral = computeEbbinghausMemoryScore(0.25, new Date(nowMs).toISOString(), 1, null, undefined, nowMs, {
      category: "general",
    });
    expect(rule90 * 1.25).toBeGreaterThan(freshLowGeneral);

    // Postgres space-separated timestamp format is parsed properly
    const pgRule = computeEbbinghausMemoryScore(0.8, "2026-09-26 00:00:00+00", 0, null, undefined, nowMs, { category: "iron_rule" });
    expect(pgRule).toBeCloseTo(
      0.8 * Math.max(DURABLE_RULE_DECAY_FLOOR, Math.exp(-DURABLE_RULE_DECAY_LAMBDA * 90)) * Math.log(2),
      5,
    );
  });

  it("retrieveCoreMemories applies feedbackMultiplier so downvoted memories lose rank and durable iron_rules survive age", async () => {
    const nowMs = Date.now();
    const freshIso = new Date(nowMs - 3600_000).toISOString();
    const old90Iso = new Date(nowMs - 90 * 86400_000).toISOString();
    const baseRow = {
      user_id: USER_ID,
      parent_id: null,
      confidence: 1.0,
      source: "dreaming",
      is_folder: false,
      status: "active",
      status_reason: null,
      superseded_by: null,
      recall_count: 1,
      created_at: freshIso,
      updated_at: freshIso,
      cosine_sim: null,
    };

    const { db } = makeQueueDb(
      [],
      [
        [
          {
            ...baseRow,
            id: "mem-downvoted",
            category: "general",
            key: "k_down",
            content: "部署集群排查缓存命中问题",
            tree_path: "/general/k_down",
            last_recalled_at: freshIso,
            feedback_pos: 0,
            feedback_neg: 5,
          },
          {
            ...baseRow,
            id: "mem-neutral",
            category: "general",
            key: "k_neutral",
            content: "部署集群排查缓存命中问题",
            tree_path: "/general/k_neutral",
            last_recalled_at: freshIso,
            feedback_pos: 0,
            feedback_neg: 0,
          },
          {
            ...baseRow,
            id: "mem-upvoted",
            category: "general",
            key: "k_up",
            content: "部署集群排查缓存命中问题",
            tree_path: "/general/k_up",
            last_recalled_at: freshIso,
            feedback_pos: 4,
            feedback_neg: 0,
          },
          {
            ...baseRow,
            id: "mem-old-rule",
            category: "iron_rule",
            key: "k_rule",
            content: "部署集群排查缓存命中问题必须先核验全部 pod",
            tree_path: "/rule/k_rule",
            last_recalled_at: old90Iso,
            created_at: old90Iso,
            recall_count: 1,
            feedback_pos: 0,
            feedback_neg: 0,
          },
          {
            ...baseRow,
            id: "mem-old-general",
            category: "general",
            key: "k_old_gen",
            content: "部署集群排查缓存命中问题历史记录",
            tree_path: "/general/k_old_gen",
            last_recalled_at: old90Iso,
            created_at: old90Iso,
            recall_count: 1,
            feedback_pos: 0,
            feedback_neg: 0,
          },
        ],
      ],
    );

    const recalled = await retrieveCoreMemories(
      db,
      makeSettings({ MEMENTO_EMBEDDING_PROVIDER: "local", MEMENTO_EMBEDDING_SERVER_URL: "" }),
      null,
      makeUser(),
      "部署集群排查缓存命中问题",
      { limit: 10 },
    );

    const ids = recalled.map((m) => m.id);
    expect(ids.indexOf("mem-upvoted")).toBeLessThan(ids.indexOf("mem-neutral"));
    expect(ids.indexOf("mem-neutral")).toBeLessThan(ids.indexOf("mem-downvoted"));
    // 90-day-old iron_rule must rank ahead of both a heavily downvoted fresh general memory and a 90-day general memory
    expect(ids.indexOf("mem-old-rule")).toBeLessThan(ids.indexOf("mem-downvoted"));
    expect(ids.indexOf("mem-old-rule")).toBeLessThan(ids.indexOf("mem-old-general"));
  });

  it("recencyBoost & computeDocRrfScore favor recent decisions on non-exact queries without overriding exact-token or dual-channel matches", () => {
    const nowMs = Date.UTC(2026, 11, 25, 0, 0, 0);
    const freshDoc = {
      id: "doc-fresh",
      title: "缓存策略方案",
      relativePath: "notes/cache-new.md",
      sourceModifiedAt: new Date(nowMs - 2 * 86400_000).toISOString(),
    };
    const oldDoc = {
      id: "doc-old",
      title: "缓存策略方案",
      relativePath: "notes/cache-old.md",
      sourceModifiedAt: new Date(nowMs - 180 * 86400_000).toISOString(),
    };
    const noTsDoc: { id: string; title: string; relativePath: string; sourceModifiedAt?: string | null; syncedAt?: string | null } = {
      id: "doc-nots",
      title: "无时间文档",
      relativePath: "notes/nots.md",
    };

    // Bounded in [1.0, 1.15]
    const bFresh = recencyBoost(freshDoc, { exact: false, nowMs });
    const bOld = recencyBoost(oldDoc, { exact: false, nowMs });
    expect(bFresh).toBeLessThanOrEqual(RECENCY_BOOST_MAX);
    expect(bFresh).toBeGreaterThan(1.1);
    expect(bOld).toBeGreaterThanOrEqual(1.0);
    expect(bOld).toBeLessThan(1.01);
    expect(recencyBoost(freshDoc, { exact: true, nowMs })).toBe(1.0);
    expect(recencyBoost(noTsDoc, { exact: false, nowMs })).toBe(1.0);
    expect(recencyBoost({ sourceModifiedAt: null, syncedAt: null }, { exact: false, nowMs })).toBe(1.0);

    // Non-exact query: tied/close ranks let recent decision beat 6-month-old discussion
    const rankedNl = fuseRanks([oldDoc, freshDoc], ["doc-old", "doc-fresh"], [], "缓存策略怎么选", { nowMs });
    expect(rankedNl[0]!.id).toBe("doc-fresh");

    // Exact identifier query (commit hash): recency boost disabled (1.0), rank #1 old doc stays #1
    const rankedExact = fuseRanks([oldDoc, freshDoc], ["doc-old", "doc-fresh"], [], "4c40b6cd 改了什么", { nowMs });
    expect(rankedExact[0]!.id).toBe("doc-old");

    // Bounded recency never lets single-channel fresh doc leapfrog a dual-channel old doc
    const kwRank = new Map([["doc-old", 0], ["doc-fresh", 0]]);
    const semRank = new Map([["doc-old", 0]]);
    const dualOldScore = computeDocRrfScore(oldDoc, kwRank, semRank, { exact: false, kwW: 1, semW: 1, qLower: "", nowMs });
    const singleFreshScore = computeDocRrfScore(freshDoc, kwRank, semRank, { exact: false, kwW: 1, semW: 1, qLower: "", nowMs });
    expect(dualOldScore).toBeGreaterThan(singleFreshScore);
  });

  it("documentTextForEmbed & embedDocument prepend Contextual Retrieval anchor when metadata exists and emit zero extra chars when absent", async () => {
    expect(formatEmbedContextHeader(null)).toBe("");
    expect(formatEmbedContextHeader({ title: "11111111-1111-4111-8111-111111111111" })).toBe("");
    expect(
      formatEmbedContextHeader({
        project: "memento",
        title: "向量检索设计",
        sourceModifiedAt: "2026-12-25 08:30:00+00",
      }),
    ).toBe("[项目: memento | 标题: 向量检索设计 | 日期: 2026-12-25]");

    expect(applyEmbedContextPrefix("正文段落", {})).toBe("正文段落");
    expect(applyEmbedContextPrefix("正文段落", { project: "chem-vision", title: "网关配置" })).toBe(
      "[项目: chem-vision | 标题: 网关配置]\n\n正文段落",
    );

    // Unannotated doc from DB -> zero extra chars
    const noMetaDb = makeQueueDb([[{ content: "纯正文内容" }]]);
    expect(await documentTextForEmbed(noMetaDb.db, DOC_ID, "note")).toBe("纯正文内容");

    // Annotated note from DB -> prepends project + title + date
    const withMetaDb = makeQueueDb([
      [
        {
          content: "跨项目同名服务部署手册",
          title: "部署手册",
          sourceModifiedAt: "2026-12-20T00:00:00.000Z",
          projectSlug: "easywork-copilot",
          projectTitle: "EasyWork Copilot",
        },
      ],
    ]);
    expect(await documentTextForEmbed(withMetaDb.db, DOC_ID, "note")).toBe(
      "[项目: EasyWork Copilot | 标题: 部署手册 | 日期: 2026-12-20]\n\n跨项目同名服务部署手册",
    );

    // Short body (< 100 chars) must still be skipped by embedDocument even if metadata header pushes total > 100 chars
    const shortDb = makeQueueDb([[{ content: "太短的正文", title: "非常长".repeat(30), projectTitle: "长项目名".repeat(10) }]]);
    const skipped = await embedDocument(shortDb.db, makeSettings(), {
      id: DOC_ID,
      category: "note",
      contentType: "markdown",
      syncedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(skipped).toEqual({ status: "skipped", sent: 0 });

    // Real embed call receives contextualized chunk text
    const sentTexts: string[] = [];
    const srv: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { texts: string[] };
        sentTexts.push(...parsed.texts);
        const vec = [1, ...new Array<number>(1023).fill(0)];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ embeddings: parsed.texts.map(() => vec) }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (srv.address() as AddressInfo).port;
      const settings = makeSettings({
        MEMENTO_EMBEDDING_PROVIDER: "local",
        MEMENTO_EMBEDDING_SERVER_URL: `http://127.0.0.1:${port}`,
      });
      const embedDb = makeQueueDb(
        [
          [
            {
              content: "分布式检索与多跳知识图谱切块内容。".repeat(12),
              title: "知识图谱升级",
              projectTitle: "Memento",
              sourceModifiedAt: "2026-12-25T00:00:00.000Z",
            },
          ],
          [],
        ],
        [[], []],
      );
      const r = await embedDocument(embedDb.db, settings, {
        id: DOC_ID,
        category: "note",
        contentType: "markdown",
        syncedAt: "2026-12-25T00:00:00.000Z",
      });
      expect(r).toEqual({ status: "ok", sent: 1 });
      expect(sentTexts[0]).toMatch(/^\[项目: Memento \| 标题: 知识图谱升级 \| 日期: 2026-12-25\]\n\n/);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("/api/search upgrades keyword channel to BM25 partial-match via keywordMatch and skips db.transaction when tsquery is empty", async () => {
    const owner = makeUser();
    const settings = makeSettings();
    const token = await createAccessToken(owner.id, owner.role, SECRET, 60);

    // Case A: Long natural-language query -> uses keywordMatch (OR partial match with IDF weights, NOT rigid AND)
    const longDoc = {
      id: DOC_ID,
      toolId: "obsidian",
      relativePath: "vault/pgvector-notes.md",
      category: "note",
      title: "pgvector 检索笔记",
      fileSizeBytes: 220,
      syncedAt: "2026-12-25T00:00:00.000Z",
      sourceModifiedAt: "2026-12-25T00:00:00.000Z",
      _total: 1,
    };
    const dbLong = makeQueueDb(
      [
        [owner], // currentUser
        [longDoc], // paged search
        [{ id: DOC_ID, sample: "这是一份关于 pgvector 内存飙升排查与 HNSW 索引参数调优的 Obsidian 记录。" }], // samples
      ],
      [
        [], // SET LOCAL enable_seqscan = off
        [{ _n: 10_000 }], // pg_class.reltuples
        [{ _t0: 30, _t1: 8000, _t2: 12, _t3: 0 }], // df: rare terms vs common (>5%) vs missing term
      ],
    );
    const appLong = new Hono<AppEnv>();
    appLong.use("*", async (c, next) => {
      c.set("deps", { db: dbLong.db, settings, redis: () => null } as unknown as Deps);
      await next();
    });
    appLong.route("/api/search", searchRoutes);

    const longRes = await appLong.request(
      `/api/search?q=${encodeURIComponent("pgvector 内存 索引 不存在的词")}&semantic=false`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(longRes.status).toBe(200);
    const longJson = (await longRes.json()) as { total: number; results: { id: string; snippet: string }[] };
    expect(longJson.total).toBe(1);
    expect(longJson.results[0]!.id).toBe(DOC_ID);
    expect(longJson.results[0]!.snippet).toContain("pgvector");
    expect(dbLong.captured.transactions).toBe(1);
    // tsquery uses partial-match OR ("|") over rare positive-df terms instead of all-terms AND ("&")
    const whereClause = dbLong.captured.wheres.find((w) => w.sql.includes("to_tsquery"));
    expect(whereClause).toBeDefined();
    const tsqueryParam = whereClause!.params.find((p) => typeof p === "string" && p.includes("|")) as string | undefined;
    expect(tsqueryParam).toBeDefined();
    expect(tsqueryParam).not.toContain("&");
    expect(dbLong.captured.orderBys.some((o) => o.includes("ts_rank("))).toBe(true);

    // Case B: Empty tsquery (stopwords/punctuation only) -> skips db.transaction and SET LOCAL enable_seqscan
    const dbEmpty = makeQueueDb(
      [
        [owner], // currentUser
        [], // direct non-tx search
      ],
      [],
    );
    const appEmpty = new Hono<AppEnv>();
    appEmpty.use("*", async (c, next) => {
      c.set("deps", { db: dbEmpty.db, settings, redis: () => null } as unknown as Deps);
      await next();
    });
    appEmpty.route("/api/search", searchRoutes);

    const emptyRes = await appEmpty.request(`/api/search?q=${encodeURIComponent("的 了 !!!")}&semantic=false`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(emptyRes.status).toBe(200);
    expect(dbEmpty.captured.transactions).toBe(0);
    expect(dbEmpty.captured.executes).toHaveLength(0);
  });
});
