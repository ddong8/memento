// Regression & contract tests for 2026-12-20 P0-P2 Backend & Database Performance Optimizations:
// 1) P0: Idempotent conversation_messages_removed table & index in migrate.ts + checkSchemaReady
// 2) P1: Knowledge Graph trigram-safe split + norm_name lookup, pre-aggregated obs_counts CTE,
//        native halfvec HNSW ordering + stable ANY(uuid[]) queries & single-pass lower()
// 3) P2: Redundant GIN index drops (name_trgm, obs_content_trgm) + autovacuum tuning
// 4) P2: GET /api/studio/compute/account 30s TTL bounded cache + inflight coalescing + invalidation
import { readFile } from "node:fs/promises";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  ALTER_LOCK_TIMEOUT,
  checkSchemaReady,
  CURRENT_SCHEMA_VERSION,
  IDEMPOTENT_ALTERS,
  IDEMPOTENT_INDEXES,
  IDEMPOTENT_TABLES,
  REDUNDANT_INDEX_DROPS,
  runAllMigrations,
} from "../src/db/migrate";
import {
  clearComputeAccountCacheForTests,
  COMPUTE_ACCOUNT_CACHE_MAX,
  COMPUTE_ACCOUNT_STALE_TTL_MS,
  getComputeAccountCacheSizeForTests,
} from "../src/routes/studio";
import { keywordPassagesForDocs, type DocCandidate } from "../src/services/ask-retrieval";
import { bootstrapMemoriesFromKnowledgeGraph, extractCanonicalProjects } from "../src/services/dreaming-service";
import { chunkCounts, semanticChunkHits, semanticDocumentHits } from "../src/services/embedding";
import { fetchGraphEntities, splitGraphSearchTerms } from "../src/services/mind-resonance/retrieval";
import { buildUserBlueprint } from "../src/services/user-blueprint-service";

const pg = new PgDialect();
const SECRET = "perf-20261220-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "perf-test-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit.local:8090",
    ...extra,
  });
}

function makeUser(over: Partial<{ id: string; pluginSettings: Record<string, unknown> }> = {}) {
  const now = new Date().toISOString();
  return {
    id: over.id ?? USER_ID,
    email: "perf@example.com",
    name: "PerfUser",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: "x",
    collectorToken: "col-perf-tok",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: over.pluginSettings ?? {
      studio: { installed: true, enabled: true, config: { use_server_default: true } },
    },
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function makeMockSql(handlers: {
  tag?: (text: string, values: unknown[]) => Promise<unknown[]>;
  unsafe?: (stmt: string) => Promise<unknown[]>;
}): postgres.Sql {
  const fn = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    return handlers.tag ? handlers.tag(text, values) : [];
  }) as unknown as postgres.Sql;
  (fn as unknown as Record<string, unknown>).unsafe = async (stmt: string) =>
    handlers.unsafe ? handlers.unsafe(stmt) : [];
  (fn as unknown as Record<string, unknown>).begin = async (cb: (tx: postgres.Sql) => Promise<unknown>) => cb(fn);
  return fn;
}

function makeSelectDb(
  results: unknown[][],
  captured: { wheres: { sql: string; params: unknown[] }[]; executes: { sql: string; params: unknown[] }[] },
): Db {
  let selIdx = 0;
  let execIdx = 0;
  const makeChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      leftJoin: () => chain,
      innerJoin: () => chain,
      where: (expr: unknown) => {
        if (expr) captured.wheres.push(compileSql(expr));
        return chain;
      },
      groupBy: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(rows),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
    };
    return chain;
  };
  const db: Record<string, unknown> = {
    select: () => makeChain(results[selIdx++] ?? []),
    execute: (expr: unknown) => {
      captured.executes.push(compileSql(expr));
      return Promise.resolve(results[execIdx++] ?? []);
    },
    transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
  };
  return db as unknown as Db;
}

function makeEntityRow(id: string, name: string, summary: string, updatedAt = "2026-12-20T00:00:00Z") {
  return {
    id,
    userId: USER_ID,
    name,
    entityType: "concept",
    summary,
    aliases: [],
    staleAt: null,
    staleReason: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearComputeAccountCacheForTests();
  clearTokenVersionCacheForTests();
});

// ============================================================================
// Task 1 & Task 3: Migration P0 (conversation_messages_removed) + P2 (redundant GIN drops & autovacuum)
// ============================================================================
describe("Task 1 & Task 3: migration P0 conversation_messages_removed, redundant GIN drops, and autovacuum tuning", () => {
  it("creates conversation_messages_removed table + idx_conv_msg_removed_doc idempotently and verifies in checkSchemaReady", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261230_022_pr_watches_and_attention_dismissals");

    const tblSql = IDEMPOTENT_TABLES.find((s) => s.includes("conversation_messages_removed"));
    expect(tblSql).toBeTruthy();
    expect(tblSql).toContain("CREATE TABLE IF NOT EXISTS conversation_messages_removed");
    for (const col of [
      "id BIGINT PRIMARY KEY",
      "document_id UUID NOT NULL",
      "line_number INTEGER NOT NULL",
      "message_type VARCHAR(50)",
      "role VARCHAR(50)",
      "content TEXT NOT NULL",
      "metadata JSONB NOT NULL",
      "TIMESTAMPTZ",
      "created_at TIMESTAMPTZ",
      "removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
      "reason VARCHAR(50) NOT NULL",
    ]) {
      expect(tblSql).toContain(col);
    }

    expect(IDEMPOTENT_INDEXES).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_removed_doc ON conversation_messages_removed (document_id)",
    );

    const checkedTables: string[] = [];
    const readySql = makeMockSql({
      tag: async (text) => {
        checkedTables.push(text);
        return [{ "?column?": 1 }];
      },
    });
    expect(await checkSchemaReady(readySql)).toBe(true);
    expect(checkedTables.some((q) => q.includes("FROM conversation_messages_removed"))).toBe(true);
  });

  it("drops idx_knowledge_obs_content_trgm & idx_knowledge_entities_name_trgm, keeps idx_documents_title_trgm, and tunes autovacuum under lock_timeout", async () => {
    const idxJoined = IDEMPOTENT_INDEXES.join("\n");
    const dropsJoined = REDUNDANT_INDEX_DROPS.join("\n");
    const altersJoined = IDEMPOTENT_ALTERS.join("\n");

    expect(idxJoined).not.toContain("idx_knowledge_obs_content_trgm");
    expect(idxJoined).not.toContain("idx_knowledge_entities_name_trgm");
    expect(idxJoined).toContain("idx_documents_title_trgm");
    expect(idxJoined).toContain("idx_knowledge_entities_search_trgm");
    expect(idxJoined).toContain("idx_knowledge_entities_norm_name");
    expect(idxJoined).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_doc_embedding_hnsw_half ON document_embeddings USING hnsw (embedding halfvec_cosine_ops) WITH (m = 16, ef_construction = 64)",
    );

    expect(dropsJoined).toContain("DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_obs_content_trgm");
    expect(dropsJoined).toContain("DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_entities_name_trgm");

    expect(altersJoined).toContain(
      "ALTER TABLE document_pending_deltas SET (autovacuum_vacuum_threshold = 5, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_threshold = 20, autovacuum_analyze_scale_factor = 0.05)",
    );
    expect(altersJoined).toContain("ALTER TABLE knowledge_entities SET (autovacuum_analyze_scale_factor = 0.02)");

    const schemaSql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toContain("CREATE TABLE public.conversation_messages_removed");
    expect(schemaSql).toContain("CREATE INDEX idx_conv_msg_removed_doc");
    expect(schemaSql).toContain("CREATE INDEX idx_documents_title_trgm");
    expect(schemaSql).not.toContain("CREATE INDEX idx_knowledge_obs_content_trgm");
    expect(schemaSql).not.toContain("CREATE INDEX idx_knowledge_entities_name_trgm");

    // End-to-end mock runAllMigrations against an existing DB verifies all DDL statements execute in order
    const executedUnsafe: string[] = [];
    let recordedVersion = "";
    const mockSql = makeMockSql({
      tag: async (text, values) => {
        if (text.includes("to_regclass('public.schema_migrations')")) return [{ t: "schema_migrations" }];
        if (text.includes("SELECT version FROM schema_migrations")) return [];
        if (text.includes("to_regclass('public.users')")) return [{ t: "users" }];
        if (text.includes("format_type")) return [{ typ: "halfvec(1024)" }];
        if (text.includes("attcompression")) return [{ c: "l" }];
        if (text.includes("FROM users WHERE role = 'owner'")) return [];
        if (text.includes("FROM pg_index")) return [];
        if (text.includes("INSERT INTO schema_migrations")) {
          recordedVersion = String(values[0] ?? "");
          return [];
        }
        return [];
      },
      unsafe: async (stmt) => {
        executedUnsafe.push(stmt);
        return [];
      },
    });
    const ver = await runAllMigrations(mockSql);
    expect(ver).toBe(CURRENT_SCHEMA_VERSION);
    expect(recordedVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(executedUnsafe.some((s) => s.includes("CREATE TABLE IF NOT EXISTS conversation_messages_removed"))).toBe(true);
    expect(
      executedUnsafe.some(
        (s) =>
          s.includes(`SET LOCAL lock_timeout = '${ALTER_LOCK_TIMEOUT}'`) &&
          s.includes("ALTER TABLE document_pending_deltas SET (autovacuum_vacuum_threshold = 5"),
      ),
    ).toBe(true);
    expect(
      executedUnsafe.some(
        (s) =>
          s.includes(`SET LOCAL lock_timeout = '${ALTER_LOCK_TIMEOUT}'`) &&
          s.includes("ALTER TABLE knowledge_entities SET (autovacuum_analyze_scale_factor = 0.02)"),
      ),
    ).toBe(true);
    expect(executedUnsafe).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_removed_doc ON conversation_messages_removed (document_id)",
    );
    expect(executedUnsafe).toContain("DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_obs_content_trgm");
    expect(executedUnsafe).toContain("DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_entities_name_trgm");
  });
});

// ============================================================================
// Task 2a: Knowledge Graph Retrieval trigram-safe split & norm_name lookup
// ============================================================================
describe("Task 2a: fetchGraphEntities splits trigram-safe vs short terms with zero recall loss", () => {
  it("splitGraphSearchTerms isolates >=3 word-char terms from short & punctuation-only terms", () => {
    expect(splitGraphSearchTerms(["性能优化", "性能", "memento", "ai", "c++", "api-v2"])).toEqual({
      trgmTerms: ["性能优化", "memento", "api-v2"],
      shortTerms: ["性能", "ai", "c++"],
    });
    expect(splitGraphSearchTerms([], "memento")).toEqual({
      trgmTerms: ["memento"],
      shortTerms: [],
    });
    expect(splitGraphSearchTerms([], "go")).toEqual({
      trgmTerms: [],
      shortTerms: ["go"],
    });
  });

  it("mixed terms query idx_knowledge_entities_search_trgm without short branches, lookup short terms via idx_knowledge_entities_norm_name, deduplicate, and skip fallback scan", async () => {
    const e1 = makeEntityRow("e1", "memento", "跨设备 AI 记忆平台");
    const e2 = makeEntityRow("e2", "性能", "数据库查询性能优化实践");
    const captured = { wheres: [] as { sql: string; params: unknown[] }[], executes: [] as { sql: string; params: unknown[] }[] };

    // Call order:
    // select 1) trgmQuery -> [e1, e2] (overlapping e2 to test dedup)
    // select 2) shortNormQuery -> [e2]
    // execute 1) LATERAL knowledge_observations -> []
    // select 3) knowledgeRelations -> []
    const db = makeSelectDb([[e1, e2], [e2], []], captured);
    const res = await fetchGraphEntities(db, { id: USER_ID }, ["memento", "性能"], 4);

    // Only 2 entity queries (no 3rd fallback regex query!), plus rel select + LATERAL obs execute
    expect(captured.wheres.length).toBe(3);
    expect(captured.executes.length).toBe(1);
    expect(captured.executes[0]!.sql).toContain("CROSS JOIN LATERAL");
    expect(captured.executes[0]!.sql).toContain("LIMIT 2");
    const trgmWhere = captured.wheres[0]!;
    expect(trgmWhere.sql).toContain("(knowledge_entities.name || ' ' || coalesce(knowledge_entities.summary, '')) ~*");
    expect(trgmWhere.params).toContain("memento");
    expect(trgmWhere.params.join("|")).not.toContain("性能");

    const normWhere = captured.wheres[1]!;
    expect(normWhere.sql).toContain("regexp_replace(lower(\"knowledge_entities\".\"name\"), '[-_\\s]+', '', 'g') = ANY(");
    expect(normWhere.sql).toContain("::text[])");
    expect(normWhere.params).toContain('{"性能"}');

    // Deduplicated: both e1 & e2 appear exactly once
    expect(res.map((r) => r.name).sort()).toEqual(["memento", "性能"]);
  });

  it("short-only terms skip fallback ~* when norm_name already reaches limitEntities, and fall back with stale_at IS NULL bounded to top 500 when under limit", async () => {
    const e1 = makeEntityRow("e1", "性能", "系统性能指标");
    const e2 = makeEntityRow("e2", "AI", "智能体框架");

    // Case A: shortNorm hits >= limitEntities (2 >= 2) -> NO fallback regex scan
    const capA = { wheres: [] as { sql: string; params: unknown[] }[], executes: [] as { sql: string; params: unknown[] }[] };
    const dbA = makeSelectDb([[e1, e2], []], capA);
    const resA = await fetchGraphEntities(dbA, { id: USER_ID }, ["性能", "AI"], 2);
    expect(capA.wheres.length).toBe(2); // norm_name + rel (no fallback)
    expect(capA.executes.length).toBe(1); // LATERAL obs only
    expect(capA.wheres[0]!.sql).toContain("regexp_replace(lower");
    expect(resA.length).toBe(2);

    // Case B: shortNorm hits < limitEntities (0 < 4) -> runs bounded LIMIT 500 fallback ~* WITH stale_at IS NULL
    const capB = { wheres: [] as { sql: string; params: unknown[] }[], executes: [] as { sql: string; params: unknown[] }[] };
    const e3 = makeEntityRow("e3", "pg_trgm 性能指南", "性能调优索引");
    const dbB = makeSelectDb([[], []], capB);
    (dbB as unknown as { execute: (expr: unknown) => Promise<unknown[]> }).execute = (expr: unknown) => {
      const compiled = compileSql(expr);
      capB.executes.push(compiled);
      return Promise.resolve(capB.executes.length === 1 ? [e3] : []);
    };
    const resB = await fetchGraphEntities(dbB, { id: USER_ID }, ["性能"], 4);
    expect(capB.wheres.length).toBe(2); // norm_name + rel
    expect(capB.executes.length).toBe(2); // bounded fallback + LATERAL obs
    expect(capB.wheres[0]!.sql).toContain("regexp_replace(lower");
    expect(capB.executes[0]!.sql).toContain("ORDER BY updated_at DESC");
    expect(capB.executes[0]!.sql).toContain("LIMIT 500");
    expect(capB.executes[0]!.sql).toContain("stale_at IS NULL");
    expect(capB.executes[0]!.sql).toContain("~*");
    expect(capB.executes[0]!.params).toContain("性能");
    expect(resB.map((r) => r.name)).toEqual(["pg_trgm 性能指南"]);

    // Case C: mixed terms where trgmTerms returns 0 rows and shortNorm returns 0 rows (e.g. "memento" + "部署" -> "部署流水线")
    const capC = { wheres: [] as { sql: string; params: unknown[] }[], executes: [] as { sql: string; params: unknown[] }[] };
    const e4 = makeEntityRow("e4", "部署流水线", "GitOps 部署");
    const dbC = makeSelectDb([[], [], []], capC);
    (dbC as unknown as { execute: (expr: unknown) => Promise<unknown[]> }).execute = (expr: unknown) => {
      const compiled = compileSql(expr);
      capC.executes.push(compiled);
      return Promise.resolve(capC.executes.length === 1 ? [e4] : []);
    };
    const resC = await fetchGraphEntities(dbC, { id: USER_ID }, ["memento", "部署"], 4);
    expect(capC.wheres.length).toBe(3); // trgm + norm_name + rel
    expect(capC.executes.length).toBe(2); // bounded fallback + LATERAL obs
    expect(capC.executes[0]!.sql).toContain("LIMIT 500");
    expect(capC.executes[0]!.sql).toContain("stale_at IS NULL");
    expect(capC.executes[0]!.params).toContain("部署");
    expect(resC.map((r) => r.name)).toEqual(["部署流水线"]);
  });
});

// ============================================================================
// Task 2b: Popular Entities direct LEFT JOIN + GROUP BY primary key (user-blueprint-service & dreaming-service)
// ============================================================================
describe("Task 2b: Popular Entities queries use direct LEFT JOIN + GROUP BY te.id without nested-loop CTEs", () => {
  it("extractCanonicalProjects and bootstrapMemoriesFromKnowledgeGraph use direct LEFT JOIN knowledge_observations + GROUP BY te.id", async () => {
    const capturedExec: { sql: string; params: unknown[] }[] = [];
    const responses = [
      // extractCanonicalProjects: docProjects, keProjects
      [{ slug: "memento", title: "memento", cnt: 12 }],
      [{ name: "memento", summary: "跨设备 AI 共享记忆与远程调度平台，涵盖全栈工程与知识图谱核心能力", cnt: 7 }],
    ];
    let idx = 0;
    const db = {
      execute: (expr: unknown) => {
        capturedExec.push(compileSql(expr));
        return Promise.resolve(responses[idx++] ?? []);
      },
    } as unknown as Db;

    const projs = await extractCanonicalProjects(db, { id: USER_ID, name: "tester", email: "t@e.com" });
    expect(projs).toEqual([
      expect.objectContaining({
        slug: "memento",
        doc_count: 12,
        obs_count: 7,
        summary: "跨设备 AI 共享记忆与远程调度平台，涵盖全栈工程与知识图谱核心能力",
      }),
    ]);

    const keSql = capturedExec[1]!.sql;
    expect(keSql).toContain("FROM knowledge_entities te");
    expect(keSql).toContain("LEFT JOIN knowledge_observations ko ON ko.entity_id = te.id");
    expect(keSql).toContain("count(ko.id)::int AS cnt");
    expect(keSql).toContain("GROUP BY te.id");
    expect(keSql).not.toContain("WITH target_entities AS");
    expect(keSql).not.toContain("obs_counts AS");

    // bootstrapMemoriesFromKnowledgeGraph (without AI providers so it finishes cleanly after DB reads)
    const bootExec: { sql: string; params: unknown[] }[] = [];
    const bootResponses = [
      [{ slug: "memento", title: "memento", cnt: 10 }],
      [{ name: "memento", summary: "记忆系统", cnt: 4 }],
      [{ name: "PostgreSQL", entity_type: "technology", summary: "关系数据库", cnt: 18 }],
      [{ content: "PostgreSQL uses idx_observation_entity_observed" }],
    ];
    let bIdx = 0;
    const noopChain = () => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve([]),
        set: () => chain,
        values: () => chain,
        onConflictDoNothing: () => Promise.resolve([]),
        onConflictDoUpdate: () => Promise.resolve([]),
        returning: () => Promise.resolve([{ id: "journal-1" }]),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
      };
      return chain;
    };
    const bootDb = {
      select: () => noopChain(),
      insert: () => noopChain(),
      update: () => noopChain(),
      execute: (expr: unknown) => {
        bootExec.push(compileSql(expr));
        return Promise.resolve(bootResponses[bIdx++] ?? []);
      },
    } as unknown as Db;

    const settings = makeSettings({ MEMENTO_AI_API_KEY: "", MEMENTO_OPENAI_API_KEY: "" });
    const bootRes = await bootstrapMemoriesFromKnowledgeGraph(bootDb, settings, null, makeUser());
    expect(bootRes).toBeDefined();

    const techSql = bootExec[2]!.sql;
    expect(techSql).toContain("FROM knowledge_entities te");
    expect(techSql).toContain("LEFT JOIN knowledge_observations ko ON ko.entity_id = te.id");
    expect(techSql).toContain("count(ko.id)::int AS cnt");
    expect(techSql).toContain("GROUP BY te.id");
    expect(techSql).toContain("ORDER BY count(ko.id) DESC");
    expect(techSql).toContain("LIMIT 20");
    expect(techSql).not.toContain("WITH target_entities AS");
    expect(techSql).not.toContain("obs_counts AS");
  });

  it("buildUserBlueprint fetches popular entities via direct LEFT JOIN knowledge_observations + GROUP BY te.id", async () => {
    const capturedExec: { sql: string; params: unknown[] }[] = [];
    const selectQueues: unknown[][] = [
      [], // machines (none -> skips doc/blueprint queries)
      [{ content: "使用 PostgreSQL 和 TypeScript 构建系统" }], // userMemories
      [], // getPublishedProfile
    ];
    let sIdx = 0;
    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve(rows),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
      };
      return chain;
    };
    const db = {
      select: () => makeChain(selectQueues[sIdx++] ?? []),
      execute: (expr: unknown) => {
        capturedExec.push(compileSql(expr));
        return Promise.resolve([
          { name: "PostgreSQL", entity_type: "technology", summary: "主数据库", n: 42 },
          { name: "memento", entity_type: "project", summary: "跨设备 AI 记忆平台", n: 0 },
        ]);
      },
    } as unknown as Db;

    const bp = await buildUserBlueprint(db, null, makeUser(), true);
    expect(bp.markdown).toContain("Living User Blueprint");
    expect(capturedExec.length).toBe(1);
    const popSql = capturedExec[0]!.sql;
    expect(popSql).toContain("FROM knowledge_entities te");
    expect(popSql).toContain("LEFT JOIN knowledge_observations ko ON ko.entity_id = te.id");
    expect(popSql).toContain("te.stale_at IS NULL");
    expect(popSql).toContain("te.entity_type NOT IN ('file', 'person')");
    expect(popSql).toContain("count(ko.id)::int AS n");
    expect(popSql).toContain("GROUP BY te.id");
    expect(popSql).toContain("ORDER BY count(ko.id) DESC");
    expect(popSql).toContain("LIMIT 150");
    expect(popSql).not.toContain("WITH target_entities AS");
    expect(popSql).not.toContain("obs_counts AS");
  });
});

// ============================================================================
// Task 2c: embedding.ts native halfvec + ANY(uuid[]) & ask-retrieval.ts ANY(uuid[]) + single-pass lower()
// ============================================================================
describe("Task 2c: embedding.ts and ask-retrieval.ts use native halfvec ordering, stable ANY(uuid[]) & single-pass lower()", () => {
  it("semanticDocumentHits, semanticChunkHits, and chunkCounts avoid redundant ::halfvec cast and keep identical SQL shape across varying array sizes", async () => {
    const runSemantic = async (mids: string[]) => {
      const sqls: { sql: string; params: unknown[] }[] = [];
      let execCalls = 0;
      const docId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const chunkId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const db = {
        execute: (expr: unknown) => {
          sqls.push(compileSql(expr));
          execCalls++;
          if (execCalls === 1 || execCalls === 2) return Promise.resolve([]); // SET LOCAL hnsw.*
          if (execCalls === 3) return Promise.resolve([{ document_id: docId, chunk_id: chunkId, chunk_index: 0, dist: 0.12 }]);
          return Promise.resolve([{ id: docId, last_idx: 3 }]);
        },
        transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
      } as unknown as Db;

      const docHits = await semanticDocumentHits(db, [0.1, 0.2], 5, { mids });
      expect(docHits.length).toBe(1);
      return sqls;
    };

    const oneMid = await runSemantic(["10000000-0000-4000-8000-000000000001"]);
    const threeMids = await runSemantic([
      "10000000-0000-4000-8000-000000000001",
      "10000000-0000-4000-8000-000000000002",
      "10000000-0000-4000-8000-000000000003",
    ]);

    const q1 = oneMid[2]!.sql;
    const q3 = threeMids[2]!.sql;
    expect(q1).toBe(q3); // Identical SQL fingerprint regardless of device count!
    expect(q1).toContain("d.machine_id = ANY(");
    expect(q1).toContain("::uuid[])");
    expect(q1).not.toContain("d.machine_id IN (");
    expect(q1).toContain("ORDER BY (de.embedding <=>");
    expect(q1).not.toContain("de.embedding::halfvec");

    const countSql = oneMid[3]!.sql;
    expect(countSql).toContain("WHERE d.id = ANY(");
    expect(countSql).not.toContain("WHERE d.id IN (");

    // Verify semanticChunkHits matches the same contract
    const chunkSqls: { sql: string; params: unknown[] }[] = [];
    let cCalls = 0;
    const cDb = {
      execute: (expr: unknown) => {
        chunkSqls.push(compileSql(expr));
        cCalls++;
        if (cCalls <= 2) return Promise.resolve([]);
        if (cCalls === 3) {
          return Promise.resolve([
            {
              document_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              chunk_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
              chunk_index: 1,
              dist: 0.2,
            },
          ]);
        }
        return Promise.resolve([{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", last_idx: 2 }]);
      },
      transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(cDb as unknown as Db),
    } as unknown as Db;
    const chRes = await semanticChunkHits(cDb, [0.5, 0.5], 4, {
      mids: ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002"],
    });
    expect(chRes.chunks.length).toBe(1);
    expect(chunkSqls[2]!.sql).toContain("d.machine_id = ANY(");
    expect(chunkSqls[2]!.sql).not.toContain("de.embedding::halfvec");

    // Verify chunkCounts directly with multiple document IDs
    const ccSqls: { sql: string; params: unknown[] }[] = [];
    const ccDb = {
      execute: (expr: unknown) => {
        ccSqls.push(compileSql(expr));
        return Promise.resolve([{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", last_idx: 4 }]);
      },
    } as unknown as Db;
    const counts = await chunkCounts(ccDb, [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ]);
    expect(counts.get("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")).toBe(5);
    expect(ccSqls[0]!.sql).toContain("WHERE d.id = ANY(");
    expect(ccSqls[0]!.params).toEqual(["{aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa,bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb}"]);
  });

  it("keywordPassagesForDocs uses stable ANY(uuid[]) across all 3 queries and computes lower() once per row via OFFSET 0", async () => {
    const runPassages = async (docs: DocCandidate[]) => {
      const sqls: { sql: string; params: unknown[] }[] = [];
      let call = 0;
      const db = {
        execute: (expr: unknown) => {
          sqls.push(compileSql(expr));
          call++;
          if (call === 1) return Promise.resolve([]); // document_embeddings -> miss so step 2 runs
          if (call === 2) return Promise.resolve([]); // conversation_messages -> miss so step 4 runs
          return Promise.resolve([{ id: docs[0]!.id, excerpt: "Postgres halfvec HNSW performance guide" }]);
        },
      } as unknown as Db;
      const out = await keywordPassagesForDocs(db, docs, "postgres halfvec hnsw", 2);
      return { sqls, out };
    };

    const mkDoc = (id: string, category: string): DocCandidate => ({
      id,
      title: "Doc",
      relativePath: "doc.md",
      toolId: "claude_code",
      category,
      content: "x".repeat(4000),
      fileSizeBytes: 12000,
      syncedAt: "2026-12-20T00:00:00Z",
      sourceModifiedAt: null,
    });

    const r1 = await runPassages([
      mkDoc("11111111-1111-4111-8111-111111111101", "conversation"),
      mkDoc("11111111-1111-4111-8111-111111111102", "note"),
    ]);
    const r2 = await runPassages([
      mkDoc("11111111-1111-4111-8111-111111111101", "conversation"),
      mkDoc("11111111-1111-4111-8111-111111111102", "conversation"),
      mkDoc("11111111-1111-4111-8111-111111111103", "note"),
      mkDoc("11111111-1111-4111-8111-111111111104", "note"),
    ]);

    expect(r1.sqls.length).toBe(3);
    expect(r2.sqls.length).toBe(3);
    // Identical SQL fingerprints across 2 docs vs 4 docs for all 3 queries!
    expect(r1.sqls[0]!.sql).toBe(r2.sqls[0]!.sql);
    expect(r1.sqls[1]!.sql).toBe(r2.sqls[1]!.sql);
    expect(r1.sqls[2]!.sql).toBe(r2.sqls[2]!.sql);

    // Every query uses = ANY($N::uuid[]), never variable-length IN (...)
    for (const q of r1.sqls) {
      expect(q.sql).toContain("= ANY(");
      expect(q.sql).toContain("::uuid[])");
      expect(q.sql).not.toMatch(/\b(?:document_id|id)\s+IN\s*\(/);
      // lower(...) computed strictly once per query via OFFSET 0 fence
      expect(q.sql).toContain("OFFSET 0");
      expect((q.sql.match(/\blower\(/gi) ?? []).length).toBe(1);
    }

    expect(r1.out.get("11111111-1111-4111-8111-111111111101")?.[0]?.text).toContain("Postgres halfvec HNSW");
  });
});

// ============================================================================
// Task 4: GET /api/studio/compute/account 30s TTL bounded cache + inflight coalescing + invalidation
// ============================================================================
describe("Task 4: GET /api/studio/compute/account bounded 30s cache, inflight coalescing, and mutation invalidation", () => {
  function makeStudioApp(usersById: Record<string, ReturnType<typeof makeUser>>) {
    const settings = makeSettings();
    const db = {
      select: () => {
        let userId = USER_ID;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            const compiled = compileSql(expr);
            for (const p of compiled.params) {
              if (typeof p === "string" && p in usersById) userId = p;
            }
            return chain;
          },
          limit: () => Promise.resolve(usersById[userId] ? [usersById[userId]] : []),
        };
        return chain;
      },
    } as unknown as Db;
    return createApp({ settings, db, redis: () => null });
  }

  it("caches refresh=false for 30s, coalesces concurrent inflight requests, refreshes on refresh=true, and does not cache errors", async () => {
    let fakeNow = Date.parse("2026-12-20T12:00:00Z");
    const user = makeUser();
    const app = makeStudioApp({ [user.id]: user });
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const headers = { Authorization: `Bearer ${jwt}` };

    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    let resolveFirst!: (resp: Response) => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((res) => {
      markFirstStarted = res;
    });
    let fetchCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      fetchCalls++;
      if (fetchCalls === 1) {
        markFirstStarted();
        return new Promise<Response>((res) => {
          resolveFirst = res;
        });
      }
      if (url.includes("refresh=true")) {
        return Promise.resolve(
          new Response(JSON.stringify({ balance: 88, source: "refreshed" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (fetchCalls === 3) {
        return Promise.resolve(new Response(JSON.stringify({ detail: "upstream down" }), { status: 503 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ balance: 99, call: fetchCalls }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    // 1) Two concurrent refresh=false requests coalesce into 1 upstream fetch
    const p1 = app.request("/api/studio/compute/account", { headers });
    await firstStarted;
    const p2 = app.request("/api/studio/compute/account?refresh=false", { headers });
    // Let p2 finish auth and attach to the inflight promise before resolving p1
    await new Promise((res) => setTimeout(res, 20));
    expect(fetchCalls).toBe(1);
    resolveFirst(
      new Response(JSON.stringify({ balance: 100, call: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(await r1.json()).toEqual({ balance: 100, call: 1 });
    expect(await r2.json()).toEqual({ balance: 100, call: 1 });
    expect(fetchCalls).toBe(1);

    // 2) Subsequent call within 30s hits cache without calling upstream
    fakeNow += 10_000;
    const r3 = await app.request("/api/studio/compute/account", { headers });
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ balance: 100, call: 1 });
    expect(fetchCalls).toBe(1);

    // 3) refresh=true bypasses cache AND updates cached entry with fresh result
    const rRefresh = await app.request("/api/studio/compute/account?refresh=true", { headers });
    expect(rRefresh.status).toBe(200);
    expect(await rRefresh.json()).toEqual({ balance: 88, source: "refreshed" });
    expect(fetchCalls).toBe(2);

    const rAfterRefresh = await app.request("/api/studio/compute/account", { headers });
    expect(await rAfterRefresh.json()).toEqual({ balance: 88, source: "refreshed" });
    expect(fetchCalls).toBe(2);

    // 4) After the 5-minute SWR stale window expires, upstream error (503) is NOT cached and next retry succeeds
    fakeNow += COMPUTE_ACCOUNT_STALE_TTL_MS + 100;
    const rErr = await app.request("/api/studio/compute/account", { headers });
    expect(rErr.status).toBe(503);
    expect(fetchCalls).toBe(3);

    const rRecovered = await app.request("/api/studio/compute/account", { headers });
    expect(rRecovered.status).toBe(200);
    expect(await rRecovered.json()).toEqual({ balance: 99, call: 4 });
    expect(fetchCalls).toBe(4);
  });

  it("invalidates cache on /compute/start, /stop, /sessions/stop, /extend, /bind and prevents stale inflight GET from poisoning cache", async () => {
    const user = makeUser();
    const app = makeStudioApp({ [user.id]: user });
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const headers = { Authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    let accountCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/api/studio/compute/account")) {
        accountCalls++;
        return Promise.resolve(
          new Response(JSON.stringify({ version: accountCalls }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      expect(init?.method).toBe("POST");
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    // Warm cache
    const w0 = await app.request("/api/studio/compute/account", { headers });
    expect(await w0.json()).toEqual({ version: 1 });
    expect(accountCalls).toBe(1);

    // Every single mutation route invalidates the cache entry
    for (const [idx, mutPath] of [
      "/api/studio/compute/start",
      "/api/studio/compute/stop",
      "/api/studio/compute/sessions/stop",
      "/api/studio/compute/extend",
      "/api/studio/compute/bind",
    ].entries()) {
      const mRes = await app.request(mutPath, { method: "POST", headers, body: "{}" });
      expect(mRes.status).toBe(200);

      const nextAcc = await app.request("/api/studio/compute/account", { headers });
      expect(await nextAcc.json()).toEqual({ version: idx + 2 });
      expect(accountCalls).toBe(idx + 2);
    }

    // Stale inflight GET race: if /compute/start runs while an older GET is still in flight,
    // the older GET finishing later MUST NOT poison the cache.
    clearComputeAccountCacheForTests();
    let releaseStaleGet!: (resp: Response) => void;
    let markStaleGetStarted!: () => void;
    const staleGetStarted = new Promise<void>((res) => {
      markStaleGetStarted = res;
    });
    let raceAccountCalls = 0;
    fetchSpy.mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/api/studio/compute/account")) {
        raceAccountCalls++;
        if (raceAccountCalls === 1) {
          markStaleGetStarted();
          return new Promise<Response>((res) => {
            releaseStaleGet = res;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ state: "running-after-start" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ started: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    const staleGetPromise = app.request("/api/studio/compute/account", { headers });
    await staleGetStarted;
    const startRes = await app.request("/api/studio/compute/start", { method: "POST", headers, body: "{}" });
    expect(startRes.status).toBe(200);

    releaseStaleGet(
      new Response(JSON.stringify({ state: "stale-before-start" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await (await staleGetPromise).json()).toEqual({ state: "stale-before-start" });

    // Next GET must miss cache and fetch fresh post-start state
    const freshGet = await app.request("/api/studio/compute/account", { headers });
    expect(await freshGet.json()).toEqual({ state: "running-after-start" });
    expect(raceAccountCalls).toBe(2);
  });

  it("isolates cache entries by user and strictly bounds cache size at 64 entries", async () => {
    const usersById: Record<string, ReturnType<typeof makeUser>> = {};
    const totalUsers = COMPUTE_ACCOUNT_CACHE_MAX + 12;
    for (let i = 0; i < totalUsers; i++) {
      const uid = `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`;
      usersById[uid] = makeUser({ id: uid });
    }
    const app = makeStudioApp(usersById);
    let callNum = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      callNum++;
      return new Response(JSON.stringify({ n: callNum }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    for (const uid of Object.keys(usersById)) {
      const jwt = await createAccessToken(uid, "owner", SECRET, 60, "HS256", { tokenVersion: 1 });
      const res = await app.request("/api/studio/compute/account", {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      expect(res.status).toBe(200);
      expect(getComputeAccountCacheSizeForTests()).toBeLessThanOrEqual(COMPUTE_ACCOUNT_CACHE_MAX);
    }
    expect(getComputeAccountCacheSizeForTests()).toBe(COMPUTE_ACCOUNT_CACHE_MAX);
  });
});
