// Unit & regression tests for Memento v1.0.237 self-evolution, memory quality & search optimizations.
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UserRow } from "../src/auth/current-user";
import { loadSettings, type Settings } from "../src/config";
import type { AppEnv, Deps } from "../src/context";
import type { Db } from "../src/db/client";
import type { CorrectionTopicRow } from "../src/services/correction-service";
import type { UserProfileRow } from "../src/services/profile-read";

const dialect = new PgDialect();
function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(expr as Parameters<typeof dialect.sqlToQuery>[0]);
}

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "dev@example.test",
    name: "Dev User",
    passwordHash: "dummy-hash",
    role: "owner",
    status: "active",
    collectorTokenHash: "dummy-collector-hash",
    llmSettings: {},
    proactiveSettings: {},
    avatarUrl: null,
    avatarSettings: {},
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as UserRow;
}

function makeSettings(overrides: Record<string, string> = {}): Settings {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return loadSettings();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeFakeRedis() {
  const store = new Map<string, string>();
  const getKeys: string[] = [];
  const setKeys: string[] = [];
  const incrKeys: string[] = [];
  const redis = {
    get: vi.fn(async (k: string) => {
      getKeys.push(k);
      return store.get(k) ?? null;
    }),
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
    set: vi.fn(async (k: string, v: string) => {
      setKeys.push(k);
      store.set(k, v);
      return "OK";
    }),
    incr: vi.fn(async (k: string) => {
      incrKeys.push(k);
      const next = Number(store.get(k) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    publish: vi.fn(async () => 1),
    del: vi.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    }),
    pipeline: vi.fn(() => {
      const ops: (() => unknown)[] = [];
      const pipe = {
        incr: (k: string) => {
          ops.push(() => {
            incrKeys.push(k);
            const next = Number(store.get(k) ?? 0) + 1;
            store.set(k, String(next));
            return next;
          });
          return pipe;
        },
        expire: () => {
          ops.push(() => 1);
          return pipe;
        },
        publish: () => {
          ops.push(() => 1);
          return pipe;
        },
        exec: async () => ops.map((fn) => [null, fn()]),
      };
      return pipe;
    }),
  };
  return { redis: redis as unknown as Redis, store, getKeys, setKeys, incrKeys };
}

// Hoisted mocks for external boundaries (LLM, embedding, auth)
const mocks = vi.hoisted(() => ({
  llmAnswer: null as string | null,
  llmCalls: [] as { messages: { role: string; content: string }[]; opts: Record<string, unknown> }[],
  providersEnabled: true,
  embeddingVectors: null as number[][] | null,
  embeddingSettingsSeen: [] as Settings[],
  semChunkHits: [] as { documentId: string; chunkId: string; chunkIndex: number; similarity: number }[],
  semDocHits: [] as { documentId: string; chunkId: string; similarity: number }[],
  semChunkTexts: new Map<string, string>(),
  embedMemoriesCalls: [] as { settings: Settings; count: number }[],
  authUser: null as UserRow | null,
}));

vi.mock("../src/services/ai-provider", async (orig) => {
  const actual = await orig<typeof import("../src/services/ai-provider")>();
  return {
    ...actual,
    getAiProviders: vi.fn((_s?: unknown, _o?: unknown) =>
      mocks.providersEnabled
        ? [{ name: "mock", baseUrl: "http://mock.local", apiKey: "dummy-llm-token", model: "mock-model", timeout: 10 }]
        : [],
    ),
    callPlainChat: vi.fn(async (_s: unknown, _r: unknown, messages: { role: string; content: string }[], opts: Record<string, unknown> = {}) => {
      mocks.llmCalls.push({ messages, opts });
      return mocks.llmAnswer;
    }),
  };
});

vi.mock("../src/services/embedding", async (orig) => {
  const actual = await orig<typeof import("../src/services/embedding")>();
  return {
    ...actual,
    callEmbeddingServer: vi.fn(async (settings: Settings) => {
      mocks.embeddingSettingsSeen.push(settings);
      return mocks.embeddingVectors;
    }),
    semanticChunkHits: vi.fn(async () => ({
      chunks: mocks.semChunkHits,
      docHits: mocks.semDocHits,
    })),
    chunkTexts: vi.fn(async () => mocks.semChunkTexts),
  };
});

vi.mock("../src/services/memory-vectors", async (orig) => {
  const actual = await orig<typeof import("../src/services/memory-vectors")>();
  return {
    ...actual,
    embedMemories: vi.fn(async (_db: Db, settings: Settings, _redis: Redis | null, memories: unknown[]) => {
      mocks.embedMemoriesCalls.push({ settings, count: memories.length });
      return memories.length;
    }),
    nearestMemories: vi.fn(async () => []),
  };
});

vi.mock("../src/auth/current-user", async (orig) => {
  const actual = await orig<typeof import("../src/auth/current-user")>();
  return {
    ...actual,
    currentUser: vi.fn(async () => mocks.authUser ?? makeUser()),
  };
});

const askRetrieval = await import("../src/services/ask-retrieval");
const evalService = await import("../src/services/eval-service");
const fulltext = await import("../src/services/fulltext");
const profileDraft = await import("../src/services/profile-draft");
const memoryLifecycle = await import("../src/services/memory-lifecycle");
const correctionService = await import("../src/services/correction-service");
const dreamingService = await import("../src/services/dreaming-service");
const memoryCompaction = await import("../src/services/memory-compaction");
const learningEvalService = await import("../src/services/learning-eval-service");
const userBlueprintService = await import("../src/services/user-blueprint-service");
const { memoryRoutes } = await import("../src/routes/memory");
const { searchRoutes } = await import("../src/routes/search");

beforeEach(() => {
  mocks.llmAnswer = null;
  mocks.llmCalls.length = 0;
  mocks.providersEnabled = true;
  mocks.embeddingVectors = null;
  mocks.embeddingSettingsSeen.length = 0;
  mocks.semChunkHits = [];
  mocks.semDocHits = [];
  mocks.semChunkTexts = new Map();
  mocks.embedMemoriesCalls.length = 0;
  mocks.authUser = null;
  fulltext.clearFulltextCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ============================================================================
// 1. [P0] Weekly retrieval auto-tuning wired into retrieveMemoryPassages & /api/memory/semantic
// ============================================================================
describe("Area 1 [P0]: retrieval auto-tuning wiring & /api/memory/semantic cache key", () => {
  it("removes dead hybridRank and preserves proportional exact-match boost in effectiveRrfWeights / fuseRanks", () => {
    expect("hybridRank" in askRetrieval).toBe(false);

    // Default weights on exact query keep classic [1.6, 0.7]
    expect(askRetrieval.effectiveRrfWeights("app.ts 报错")).toEqual({ exact: true, kwW: 1.6, semW: 0.7 });
    // Tuned weights on exact query scale proportionally
    const scaled = askRetrieval.effectiveRrfWeights("mem.ihasy.com 证书", { kwWeight: 0.8, semWeight: 1.25 });
    expect(scaled.exact).toBe(true);
    expect(scaled.kwW).toBeCloseTo(1.6 * 0.8, 6);
    expect(scaled.semW).toBeCloseTo(0.7 * 1.25, 6);

    // Natural language query uses tuned weights directly
    expect(askRetrieval.effectiveRrfWeights("如何排查慢查询", { kwWeight: 0.75, semWeight: 1.35 })).toEqual({
      exact: false,
      kwW: 0.75,
      semW: 1.35,
    });

    // resolveUserRetrievalTuning re-exported consistently from eval-service
    const u = makeUser({ proactiveSettings: { retrieval_tuning: { kwWeight: 0.72, semWeight: 1.38 } } });
    expect(evalService.resolveUserRetrievalTuning(u)).toEqual({ kwWeight: 0.72, semWeight: 1.38 });
    expect(askRetrieval.resolveUserRetrievalTuning(u)).toEqual({ kwWeight: 0.72, semWeight: 1.38 });
  });

  it("retrieveMemoryPassages applies user retrieval_tuning weights to fuseRanks & docRrfScore", async () => {
    const kwDocId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const semDocId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    const makeDoc = (id: string, title: string) => ({
      id,
      toolId: "claude_code",
      title,
      relativePath: `notes/${title}.md`,
      category: "note",
      content: `${title} 正文内容足够长用于测试检索重排。`,
      syncedAt: "2026-12-20T00:00:00Z",
      sourceModifiedAt: "2026-12-20T00:00:00Z",
      fileSizeBytes: 120,
    });

    mocks.embeddingVectors = [[0.5, 0.5]];
    mocks.semDocHits = [{ documentId: semDocId, chunkId: "chunk-sem-1", similarity: 0.92 }];
    mocks.semChunkHits = [{ documentId: semDocId, chunkId: "chunk-sem-1", chunkIndex: 0, similarity: 0.92 }];
    mocks.semChunkTexts = new Map([["chunk-sem-1", "语义命中的核心段落内容"]]);

    const buildDb = () => {
      let selectIdx = 0;
      const selectResults: unknown[][] = [
        [], // userMachineIds (owner seesAll -> no machine query needed when adminScope=all, fallback empty)
        [makeDoc(kwDocId, "关键词文档")], // fetchKw
        [makeDoc(semDocId, "语义文档")], // missingDocIds extra fetch
      ];
      const makeChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => Promise.resolve(rows),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
        };
        return chain;
      };
      const db = {
        select: () => makeChain(selectResults[selectIdx++] ?? []),
        execute: vi.fn(async (expr: unknown) => {
          const q = compileSql(expr).sql;
          if (q.includes("pg_class")) return [{ _n: 1000 }];
          if (q.includes("document_search WHERE content_tsv")) return [{ _t0: 2, _t1: 2 }];
          if (q.includes("FROM document_embeddings")) {
            return [{ document_id: kwDocId, chunk_index: 0, chunk_text: "关键词命中的核心段落内容 部署策略" }];
          }
          return [];
        }),
        transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
      } as unknown as Db;
      return db;
    };

    const settings = makeSettings({ MEMENTO_ADMIN_SCOPE: "own" });

    // Semantic-favored tuning puts semDocId first
    const semFavoredUser = makeUser({
      role: "viewer",
      proactiveSettings: { retrieval_tuning: { kwWeight: 0.7, semWeight: 1.4 } },
    });
    const rSem = await askRetrieval.retrieveMemoryPassages(buildDb(), settings, null, semFavoredUser, "部署策略", { limit: 5 });
    expect(rSem.allDocIds[0]).toBe(semDocId);
    expect(rSem.results[0]?.doc.id).toBe(semDocId);

    // Keyword-favored tuning puts kwDocId first
    const kwFavoredUser = makeUser({
      role: "viewer",
      proactiveSettings: { retrieval_tuning: { kwWeight: 1.4, semWeight: 0.7 } },
    });
    const rKw = await askRetrieval.retrieveMemoryPassages(buildDb(), settings, null, kwFavoredUser, "部署策略", { limit: 5 });
    expect(rKw.allDocIds[0]).toBe(kwDocId);
    expect(rKw.results[0]?.doc.id).toBe(kwDocId);
  });

  it("/api/memory/semantic cache key embeds resolved retrieval tuning weights so weight changes take effect immediately", async () => {
    const fake = makeFakeRedis();
    const settings = makeSettings({ MEMENTO_EMBEDDING_PROVIDER: "local", MEMENTO_EMBEDDING_URL: "http://embed.local" });
    mocks.embeddingVectors = [[0.2, 0.8]];

    const makeStubDb = () => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve([]),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
      };
      const db = {
        select: () => chain,
        execute: vi.fn(async (expr: unknown) => {
          const q = compileSql(expr).sql;
          if (q.includes("pg_class")) return [{ _n: 500 }];
          return [];
        }),
        transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
      } as unknown as Db;
      return db;
    };

    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("deps", { db: makeStubDb(), settings, redis: () => fake.redis } as unknown as Deps);
      await next();
    });
    app.route("/api/memory", memoryRoutes);

    mocks.authUser = makeUser({ proactiveSettings: { retrieval_tuning: { kwWeight: 1.0, semWeight: 1.0 } } });
    const res1 = await app.request("/api/memory/semantic?q=部署规范&limit=5");
    expect(res1.status).toBe(200);

    mocks.authUser = makeUser({ proactiveSettings: { retrieval_tuning: { kwWeight: 0.76, semWeight: 1.32 } } });
    const res2 = await app.request("/api/memory/semantic?q=部署规范&limit=5");
    expect(res2.status).toBe(200);

    const semanticGets = fake.getKeys.filter((k) => k.includes("semantic:v6:"));
    expect(semanticGets.some((k) => k.includes(":1.00_1.00"))).toBe(true);
    expect(semanticGets.some((k) => k.includes(":0.76_1.32"))).toBe(true);
  });
});

// ============================================================================
// 2. [P0] Break 24h cooldown deadlock + skip idle nightly LLM rebuilds
// ============================================================================
describe("Area 2 [P0]: profile draft source watermark skip & first_unreviewed_at auto-publish", () => {
  it("resolveDraftFirstUnreviewedAt preserves timestamp across nightly regenerations and resets ONLY on user edit or published change", () => {
    const t0 = "2026-12-20T03:00:00.000Z";
    const t1 = "2026-12-21T03:00:00.000Z";

    // First creation -> nowIso
    expect(profileDraft.resolveDraftFirstUnreviewedAt({ existingDraft: null, published: null, nowIso: t0 })).toBe(t0);

    // Nightly regeneration with same published version -> preserves original first_unreviewed_at!
    expect(
      profileDraft.resolveDraftFirstUnreviewedAt({
        existingDraft: {
          stats: { first_unreviewed_at: t0, based_on_published_version: 5 },
          createdAt: t0,
          updatedAt: t0,
        },
        published: { version: 5, publishedAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" },
        nowIso: t1,
      }),
    ).toBe(t0);

    // Published profile version changed -> resets to nowIso
    expect(
      profileDraft.resolveDraftFirstUnreviewedAt({
        existingDraft: {
          stats: { first_unreviewed_at: t0, based_on_published_version: 5 },
          createdAt: t0,
          updatedAt: t0,
        },
        published: { version: 6, publishedAt: "2026-12-20T12:00:00Z", updatedAt: "2026-12-20T12:00:00Z" },
        nowIso: t1,
      }),
    ).toBe(t1);

    // User manually edited draft -> resets to nowIso
    expect(
      profileDraft.resolveDraftFirstUnreviewedAt({
        existingDraft: {
          stats: { first_unreviewed_at: t0, based_on_published_version: 5, edited_by_user: true },
          createdAt: t0,
          updatedAt: t0,
        },
        published: { version: 5, publishedAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" },
        nowIso: t1,
      }),
    ).toBe(t1);
  });

  it("autoPublishProfileDraft uses first_unreviewed_at so nightly 03:00 refresh no longer causes infinite 1h10m cooling_down", async () => {
    const day1At0300 = Date.parse("2026-12-20T03:00:00Z");
    const day2At0300 = Date.parse("2026-12-21T03:00:00Z");
    const day2At0410 = Date.parse("2026-12-21T04:10:00Z"); // 1h10m after updatedAt, 25h10m after first_unreviewed_at

    const pubContent =
      "### 铁律\n" +
      Array.from({ length: 8 }, (_, i) => `- 既有长期工程规则第 ${i + 1} 条：保持代码可读与测试完整`).join("\n");
    const draftContent = `${pubContent}\n- 新增关键规则：夜间草稿满 24 小时后自动发布不卡死\n`;

    // Pure check: firstUnreviewedMs overrides recent draftUpdatedMs
    expect(
      profileDraft.canAutoPublishDraft(draftContent, pubContent, {
        firstUnreviewedMs: day1At0300,
        draftUpdatedMs: day2At0300,
        nowMs: day2At0410,
      }),
    ).toEqual({ ok: true, reason: "ready" });

    // Older drafts without first_unreviewed_at safely fall back to draftUpdatedMs
    expect(
      profileDraft.canAutoPublishDraft(draftContent, pubContent, {
        draftUpdatedMs: day2At0300,
        nowMs: day2At0410,
      }),
    ).toEqual({ ok: false, reason: "cooling_down" });

    // End-to-end autoPublishProfileDraft against mock DB
    const draftRow = {
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      userId: makeUser().id,
      status: "draft",
      version: null,
      content: draftContent,
      stats: {
        first_unreviewed_at: new Date(day1At0300).toISOString(),
        based_on_published_version: 3,
      },
      createdAt: new Date(day1At0300).toISOString(),
      updatedAt: new Date(day2At0300).toISOString(),
      publishedAt: null,
    } as UserProfileRow;
    const pubRow = {
      id: "pppppppp-pppp-4ppp-8ppp-pppppppppppp",
      userId: makeUser().id,
      status: "published",
      version: 3,
      content: pubContent,
      stats: {},
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
      publishedAt: "2026-12-01T00:00:00Z",
    } as UserProfileRow;

    let selectCall = 0;
    const selectSeq: unknown[][] = [
      [draftRow], // getDraftProfile in autoPublishProfileDraft
      [pubRow], // getPublishedProfile in autoPublishProfileDraft
      [{ v: 3 }], // max(version) in publishProfile
      [draftRow], // getDraftProfile in publishProfile
    ];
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
      select: () => makeChain(selectSeq[selectCall++] ?? []),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => ({
            returning: () => Promise.resolve([{ ...draftRow, ...vals }]),
          }),
        }),
      }),
    } as unknown as Db;

    const fake = makeFakeRedis();
    const res = await profileDraft.autoPublishProfileDraft(db, fake.redis, makeUser(), { nowMs: day2At0410 });
    expect(res).toEqual({ published: true, version: 4, previous_version: 3, reason: "ready" });
  });

  it("buildProfileDraft skips LLM completely when no new utterances/memories arrived since source_watermark_at, and preserves first_unreviewed_at when new input arrives", async () => {
    const t0 = Date.parse("2026-12-20T03:00:00Z");
    const t1 = Date.parse("2026-12-21T03:00:00Z");
    const existingDraft = {
      id: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1",
      userId: makeUser().id,
      status: "draft",
      version: null,
      content: "### 铁律\n- 旧草稿规则：测试必须覆盖完整",
      stats: {
        source_watermark_at: "2026-12-20T02:00:00+00:00",
        first_unreviewed_at: "2026-12-20T03:00:00+00:00",
        based_on_published_version: 2,
      },
      createdAt: "2026-12-20T03:00:00Z",
      updatedAt: "2026-12-20T03:00:00Z",
      publishedAt: null,
    } as UserProfileRow;
    const pubRow = {
      id: "pppppppp-pppp-4ppp-8ppp-ppppppppppp1",
      userId: makeUser().id,
      status: "published",
      version: 2,
      content: "### 铁律\n- 线上已发布规则",
      stats: {},
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      publishedAt: "2026-12-10T00:00:00Z",
    } as UserProfileRow;

    const makeChain = (rows: unknown[]) => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        innerJoin: () => chain,
        where: () => chain,
        groupBy: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve(rows),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
      };
      return chain;
    };

    // Case A: quiet night — all watermarks <= source_watermark_at -> 0 LLM calls!
    let s1 = 0;
    const dbQuiet = {
      select: () => makeChain([[existingDraft], [pubRow]][s1++] ?? []),
      execute: vi.fn(async () => [
        {
          latest_cm_at: "2026-12-20T01:30:00+00:00",
          latest_ask_at: "2026-12-19T23:00:00+00:00",
          latest_mem_at: "2026-12-20T02:00:00+00:00",
        },
      ]),
    } as unknown as Db;

    const [skippedDraft, skippedStatus] = await profileDraft.buildProfileDraft(dbQuiet, makeSettings(), null, makeUser(), { nowMs: t1 });
    expect(skippedStatus).toBe("unchanged_inputs");
    expect(skippedDraft?.id).toBe(existingDraft.id);
    expect(mocks.llmCalls).toHaveLength(0);

    // Case B: new message arrived after watermark -> rebuilds draft, updates watermark, PRESERVES first_unreviewed_at!
    mocks.llmAnswer = "### 铁律\n- 更新后的草稿规则：测试必须覆盖完整且保持高性能";
    let updatedPayload: Record<string, unknown> | null = null;
    let s2 = 0;
    const seq2: unknown[][] = [
      [existingDraft], // getDraftProfile
      [pubRow], // getPublishedProfile
      [
        {
          id: "m1",
          category: "rule",
          content: "新规则内容",
          source: "manual",
          recallCount: 2,
          feedbackPos: 1,
          feedbackNeg: 0,
          confidence: 1,
          updatedAt: "2026-12-20T18:00:00Z",
          createdAt: "2026-12-20T18:00:00Z",
        },
      ], // userMemories
      [], // userScopes -> machines
      [], // learningEvals
    ];
    let execIdx = 0;
    const dbActive = {
      select: () => makeChain(seq2[s2++] ?? []),
      execute: vi.fn(async () => {
        execIdx++;
        if (execIdx === 1) {
          return [
            {
              latest_cm_at: "2026-12-20T19:00:00+00:00",
              latest_ask_at: null,
              latest_mem_at: "2026-12-20T18:00:00+00:00",
            },
          ];
        }
        return [{ content: "以后所有接口都要加缓存保护", timestamp: "2026-12-20T19:00:00+00:00", project: "memento", machine: "mac" }];
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          updatedPayload = vals;
          return {
            where: () => ({
              returning: () => Promise.resolve([{ ...existingDraft, ...vals }]),
            }),
          };
        },
      }),
    } as unknown as Db;

    const [rebuilt, rebuiltStatus] = await profileDraft.buildProfileDraft(dbActive, makeSettings(), null, makeUser(), { nowMs: t1 });
    expect(rebuiltStatus).toBe("updated");
    expect(mocks.llmCalls).toHaveLength(1);
    const savedStats = ((updatedPayload as unknown as Record<string, unknown> | null)?.stats ?? rebuilt?.stats) as Record<string, unknown>;
    expect(savedStats.first_unreviewed_at).toBe(new Date(t0).toISOString().replace("Z", "+00:00"));
    expect(savedStats.source_watermark_at).toBe("2026-12-20T19:00:00.000+00:00");
    expect(savedStats.based_on_published_version).toBe(2);
  });
});

// ============================================================================
// 3. [P1] Embedding config, cache busting, stale vectors & prompt caps
// ============================================================================
describe("Area 3 [P1]: personal embedding config, full cache busting, stale vector clearing & prompt caps", () => {
  it("memory-lifecycle reconcile & reconcileOne resolve user personal embedding settings and bust all profile caches on syncProfile", async () => {
    const personalUser = makeUser({
      llmSettings: {
        embedding: {
          enabled: true,
          api_mode: "openai",
          api_url: "https://personal-embed.example.test/v1",
          api_key: "test-personal-embed-token",
          model: "text-embedding-3-small",
        },
      },
    });
    const fake = makeFakeRedis();
    const memKeep = {
      id: "11111111-1111-4111-8111-111111111101",
      userId: personalUser.id,
      category: "rule",
      key: "r_new",
      content: "新规则：使用 4C24G 集群配置",
      confidence: 1,
      source: "manual",
      treePath: "/rule/r_new",
      isFolder: false,
      status: "active",
      embedding: null,
      createdAt: "2026-12-21T00:00:00Z",
      updatedAt: "2026-12-21T00:00:00Z",
    };
    const memDrop = {
      id: "11111111-1111-4111-8111-111111111102",
      userId: personalUser.id,
      category: "rule",
      key: "r_old",
      content: "旧规则：使用 2C12G 集群配置",
      confidence: 0.9,
      source: "dreaming",
      treePath: "/rule/r_old",
      isFolder: false,
      status: "active",
      embedding: null,
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
    };
    const pubProfile = {
      id: "pppppppp-pppp-4ppp-8ppp-ppppppppppp2",
      userId: personalUser.id,
      status: "published",
      version: 1,
      content: "### 铁律\n- 旧规则：使用 2C12G 集群配置",
      stats: {},
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
      publishedAt: "2026-11-01T00:00:00Z",
    };

    mocks.llmAnswer = JSON.stringify({
      actions: [{ type: "conflict", keep: "N1", drop: ["E1"], reason: "机器配置已升级" }],
    });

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

    let sIdx = 0;
    const seq: unknown[][] = [
      [memKeep, memDrop], // activeMemories in reconcileOne
      [pubProfile], // getPublishedProfile in syncProfile
      [], // getDraftProfile in syncProfile
      [{ v: 1 }], // max(version) in syncProfile
    ];
    const db = {
      select: () => makeChain(seq[sIdx++] ?? []),
      update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
      insert: () => ({ values: () => Promise.resolve([]) }),
    } as unknown as Db;

    await memoryLifecycle.reconcileOne(
      db,
      makeSettings({ MEMENTO_EMBEDDING_PROVIDER: "none" }),
      fake.redis,
      personalUser,
      memKeep as unknown as Parameters<typeof memoryLifecycle.reconcileOne>[4],
    );

    expect(mocks.embedMemoriesCalls).toHaveLength(1);
    expect(mocks.embedMemoriesCalls[0]!.settings.embeddingProvider).toBe("openai");
    expect(mocks.embedMemoriesCalls[0]!.settings.embeddingModel).toBe("text-embedding-3-small");
    expect(mocks.embedMemoriesCalls[0]!.settings.embeddingApiKey).toBe("test-personal-embed-token");

    // All 5+ profile caches must be busted when syncProfile updates profile
    for (const prefix of ["memory:resonance:", "learning:check:", "profile_content:", "profile_injection:", "user:blueprint:v4:"]) {
      expect(fake.incrKeys.some((k) => k.includes(`${prefix}${personalUser.id}`))).toBe(true);
    }

    // Also verify batch `reconcile` passes resolved personal embedding settings
    mocks.embedMemoriesCalls.length = 0;
    mocks.llmAnswer = JSON.stringify({ actions: [] });
    let s2 = 0;
    const db2 = {
      select: () => makeChain([[{ ...memKeep }, { ...memDrop, status: "active" }]][s2++] ?? []),
      update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
      insert: () => ({ values: () => Promise.resolve([]) }),
    } as unknown as Db;
    await memoryLifecycle.reconcile(db2, makeSettings({ MEMENTO_EMBEDDING_PROVIDER: "none" }), fake.redis, personalUser, null);
    expect(mocks.embedMemoriesCalls).toHaveLength(1);
    expect(mocks.embedMemoriesCalls[0]!.settings.embeddingProvider).toBe("openai");
    expect(mocks.embedMemoriesCalls[0]!.settings.embeddingApiKey).toBe("test-personal-embed-token");
  });

  it("correction-service acceptTopic nulls stale embedding on memory content update and busts all profile caches", async () => {
    const user = makeUser();
    const fake = makeFakeRedis();
    const memoryUpdates: Record<string, unknown>[] = [];
    const topic: CorrectionTopicRow = {
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      userId: user.id,
      statement: "部署前必须校验镜像摘要",
      category: "rule",
      scope: "global",
      status: "pending",
      times: 2,
      firstAt: "2026-12-19T00:00:00Z",
      lastAt: "2026-12-20T00:00:00Z",
      acceptedAt: null,
      memoryId: "mmmmmmmm-mmmm-4mmm-8mmm-mmmmmmmmmmmm",
      createdAt: "2026-12-19T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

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

    let sIdx = 0;
    const seq: unknown[][] = [
      [{ id: "pub-1", userId: user.id, status: "published", version: 1, content: "### 铁律\n- 旧规则" }], // getPublishedProfile
      [{ v: 1 }], // max(version)
      [], // getDraftProfile
    ];
    const db = {
      select: () => makeChain(seq[sIdx++] ?? []),
      insert: () => ({ values: () => Promise.resolve([]) }),
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          memoryUpdates.push(vals);
          return {
            where: () => ({
              returning: () => Promise.resolve([{ ...topic, status: "accepted" }]),
              then: (res: (v: unknown) => unknown) => Promise.resolve([]).then(res),
            }),
          };
        },
      }),
    } as unknown as Db;

    await correctionService.acceptTopic(db, user, topic, "部署前必须校验镜像摘要与版本", false, { redis: fake.redis });

    const memUpdate = memoryUpdates.find((u) => "content" in u && u.content === "部署前必须校验镜像摘要与版本");
    expect(memUpdate).toBeDefined();
    expect(memUpdate!.embedding).toBeNull();

    for (const prefix of ["memory:resonance:", "learning:check:", "profile_content:", "profile_injection:", "user:blueprint:v4:"]) {
      expect(fake.incrKeys.some((k) => k.includes(`${prefix}${user.id}`))).toBe(true);
    }
  });

  it("dreaming-service caps DREAM_PROMPT existing memories (<=120 items & <=8000 chars) and clears embedding on content updates", async () => {
    const manyMems = Array.from({ length: 200 }, (_, i) => ({
      category: "rule",
      key: `rule_${i}`,
      confidence: i < 5 ? 0.99 : 0.8,
      content: `规则内容第 ${i} 条：` + "重复说明文本用于测试上下文预算截断保护机制。".repeat(3),
      updatedAt: new Date(Date.parse("2026-12-20T00:00:00Z") - i * 3600_000).toISOString(),
      recallCount: i < 5 ? 10 : 1,
    }));

    const formatted = dreamingService.formatExistingMemoriesForDream(manyMems);
    const lines = formatted.split("\n").filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(dreamingService.DREAM_EXISTING_MEMORIES_LIMIT);
    expect(formatted.length).toBeLessThanOrEqual(dreamingService.DREAM_EXISTING_MEMORIES_MAX_CHARS);
    expect(lines[0]).toContain("rule_0");

    // Verify learning-eval-service remediateStubbornRules also sets embedding: null when updating memory content
    const updates: Record<string, unknown>[] = [];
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
    let sIdx = 0;
    const seq: unknown[][] = [
      [
        {
          id: "eval-1",
          week: "2026-12-14",
          metrics: { stubborn: [{ topic_id: "topic-1", statement: "禁止输出加粗符号", times: 3 }], prompts: 50 },
        },
      ], // recentWeeks
      [{ content: "### 沟通\n- 始终用中文回复" }], // getPublishedProfile
      [{ id: "existing-mem-1" }], // existing userMemories row
    ];
    const db = {
      select: () => makeChain(seq[sIdx++] ?? []),
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          updates.push(vals);
          return { where: () => Promise.resolve([]) };
        },
      }),
    } as unknown as Db;

    mocks.llmAnswer = "回复前必须逐行检查并移除全部 Markdown 加粗符号";
    await learningEvalService.remediateStubbornRules(db, makeSettings(), null, makeUser());
    const memPatch = updates.find((u) => typeof u.content === "string");
    expect(memPatch).toBeDefined();
    expect(memPatch!.embedding).toBeNull();
  });

  it("memory-compaction caps oldObs per compactEntity, uses background: true, and caps runCompaction candidate batch", async () => {
    const capturedExec: string[] = [];
    let observedLimit: number | null = null;
    const fakeObs = Array.from({ length: 6 }, (_, i) => ({
      id: `obs-${i}`,
      entityId: "ent-1",
      content: `观测内容 ${i}: ` + "很长的观测文本".repeat(120),
      observedAt: "2026-10-01T00:00:00Z",
      sourceDocumentId: null,
    }));

    const db = {
      select: () => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: (n: number) => {
            observedLimit = n;
            return Promise.resolve(fakeObs);
          },
        };
        return chain;
      },
      execute: vi.fn(async (expr: unknown) => {
        const q = compileSql(expr).sql;
        capturedExec.push(q);
        return [];
      }),
      transaction: async (cb: (tx: Db) => Promise<unknown>) =>
        cb({
          update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
          delete: () => ({ where: () => Promise.resolve([]) }),
          insert: () => ({ values: () => Promise.resolve([]) }),
        } as unknown as Db),
    } as unknown as Db;

    mocks.llmAnswer = JSON.stringify({
      summary: "压缩摘要",
      compacted_observations: [{ content: "精简事实", sources: [1, 2, 3, 4, 5, 6] }],
    });
    const removed = await memoryCompaction.compactEntity(
      db,
      makeSettings(),
      null,
      { id: "ent-1", name: "memento", entityType: "project", summary: "old" } as Parameters<typeof memoryCompaction.compactEntity>[3],
    );
    expect(removed).toBe(5);
    expect(observedLimit).toBe(memoryCompaction.MAX_OBS_PER_COMPACT);
    expect(mocks.llmCalls[0]?.opts.background).toBe(true);
    // Individual observation content is truncated in prompt
    expect(mocks.llmCalls[0]!.messages[0]!.content.length).toBeLessThan(4000);

    await memoryCompaction.runCompaction(db, makeSettings(), null, { maxEntities: 25 });
    const candSql = capturedExec.find((s) => s.includes("FROM knowledge_observations"));
    expect(candSql).toContain("ORDER BY count(*) DESC");
    expect(candSql).toContain("LIMIT");
  });
});

// ============================================================================
// 4. [P1] /api/search ts_rank ordering, fulltext.ts zero-hit cache & reltuples, ask-retrieval SQL cosine + lazy msgs
// ============================================================================
describe("Area 4 [P1]: /api/search ts_rank, fulltext negative cache & reltuples, SQL cosine & lazy conversation_messages", () => {
  it("fulltext caches zero-hit terms with TTL, bounds cache size, and estimates total count via pg_class.reltuples", async () => {
    const executedSqls: string[] = [];
    const db = {
      execute: vi.fn(async (expr: unknown) => {
        const q = compileSql(expr).sql;
        executedSqls.push(q);
        if (q.includes("pg_class")) return [{ _n: 50000 }];
        if (q.includes("content_tsv @@")) return [{ _t0: 0 }];
        return [];
      }),
    } as unknown as Db;

    const t0 = 1_000_000;
    await fulltext.keywordMatch(db, ["nonexistent_uuid_999"], { nowMs: t0 });
    expect(executedSqls.some((s) => s.includes("pg_class"))).toBe(true);
    expect(executedSqls.some((s) => s.includes("SELECT count(*)::int AS _n FROM document_search"))).toBe(false);
    expect(executedSqls).toHaveLength(2); // 1 reltuples + 1 term count

    // Second search for the SAME zero-hit term within DF_ZERO_TTL_MS triggers ZERO DB queries!
    await fulltext.keywordMatch(db, ["nonexistent_uuid_999"], { nowMs: t0 + 10_000 });
    expect(executedSqls).toHaveLength(2);

    // A different term within N_TTL_MS only queries the new term, NOT total document_search count!
    await fulltext.keywordMatch(db, ["another_typo_888"], { nowMs: t0 + 15_000 });
    expect(executedSqls).toHaveLength(3);
    expect(executedSqls[2]).toContain("content_tsv @@");
    expect(executedSqls[2]).not.toContain("pg_class");

    // After DF_ZERO_TTL_MS expires, zero-hit term is re-queried
    await fulltext.keywordMatch(db, ["nonexistent_uuid_999"], { nowMs: t0 + fulltext.DF_ZERO_TTL_MS + 1000 });
    expect(executedSqls).toHaveLength(4);
  });

  it("/api/search ranks keyword FTS matches by ts_rank with happened_at tie-breaker", async () => {
    let leftJoined = false;
    let orderBySql = "";
    const makeChain = () => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        leftJoin: () => {
          leftJoined = true;
          return chain;
        },
        where: () => chain,
        orderBy: (...cols: unknown[]) => {
          orderBySql = cols.map((c) => compileSql(c).sql).join(" , ");
          return chain;
        },
        offset: () => chain,
        limit: () => Promise.resolve([]),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
      };
      return chain;
    };

    const db = {
      select: () => makeChain(),
      execute: vi.fn(async () => []),
      transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
    } as unknown as Db;

    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("deps", { db, settings: makeSettings(), redis: () => null } as unknown as Deps);
      await next();
    });
    app.route("/api/search", searchRoutes);

    mocks.authUser = makeUser();
    const res = await app.request("/api/search?q=postgres%20索引优化&semantic=false");
    expect(res.status).toBe(200);
    expect(leftJoined).toBe(true);
    expect(orderBySql).toContain("ts_rank(");
    expect(orderBySql).toContain("coalesce(");
  });

  it("retrieveCoreMemories computes cosine_sim in Postgres via single SQL without transferring embedding and fires touchRecalled async", async () => {
    mocks.embeddingVectors = [[1, 0, 0]];
    const executedSqls: string[] = [];
    let touchStarted = false;
    let resolveTouch!: () => void;
    const touchPending = new Promise<void>((r) => {
      resolveTouch = r;
    });

    const db = {
      execute: vi.fn(async (expr: unknown) => {
        const q = compileSql(expr).sql;
        executedSqls.push(q);
        return [
          {
            id: "mem-low",
            user_id: makeUser().id,
            parent_id: null,
            category: "general",
            key: "k1",
            content: "较低相似度记忆",
            confidence: 1,
            source: "dreaming",
            tree_path: "/general/k1",
            is_folder: false,
            status: "active",
            status_reason: null,
            superseded_by: null,
            recall_count: 1,
            last_recalled_at: "2026-12-20T00:00:00Z",
            feedback_pos: 0,
            feedback_neg: 0,
            created_at: "2026-12-20T00:00:00Z",
            updated_at: "2026-12-20T00:00:00Z",
            cosine_sim: 0.25,
          },
          {
            id: "mem-high",
            user_id: makeUser().id,
            parent_id: null,
            category: "general",
            key: "k2",
            content: "高相似度核心记忆",
            confidence: 1,
            source: "dreaming",
            tree_path: "/general/k2",
            is_folder: false,
            status: "active",
            status_reason: null,
            superseded_by: null,
            recall_count: 1,
            last_recalled_at: "2026-12-20T00:00:00Z",
            feedback_pos: 0,
            feedback_neg: 0,
            created_at: "2026-12-20T00:00:00Z",
            updated_at: "2026-12-20T00:00:00Z",
            cosine_sim: 0.96,
          },
        ];
      }),
      update: () => ({
        set: () => ({
          where: () => {
            touchStarted = true;
            return touchPending; // intentionally unresolved while retrieveCoreMemories returns!
          },
        }),
      }),
    } as unknown as Db;

    const recalled = await askRetrieval.retrieveCoreMemories(db, makeSettings(), null, makeUser(), "高相似度查询", { limit: 5 });
    expect(recalled.map((m) => m.id)).toEqual(["mem-high", "mem-low"]);
    expect(executedSqls).toHaveLength(1);
    const selectClause = executedSqls[0]!.slice(executedSqls[0]!.lastIndexOf("SELECT"));
    expect(selectClause).toContain("cosine_sim");
    expect(selectClause).toContain("1.0 - (m.embedding <=>");
    expect(selectClause).not.toMatch(/,\s*m\.embedding\s*,/);
    expect(touchStarted).toBe(true); // fired asynchronously without blocking return!
    resolveTouch();
  });

  it("retrieveDocuments skips fallback conversation_messages when snippets and titles are clean, and fetches ONLY for empty/UUID docs", async () => {
    const cleanConvId = "11111111-1111-4111-8111-11111111111a";
    const uuidConvId = "22222222-2222-4222-8222-22222222222b";

    const runCase = async (docs: Record<string, unknown>[], chunkRows: Record<string, unknown>[]) => {
      const convMsgSqls: { sql: string; params: unknown[] }[] = [];
      const makeChain = (rows: unknown[]) => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => Promise.resolve(rows),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
        };
        return chain;
      };
      const db = {
        select: () => makeChain(docs),
        execute: vi.fn(async (expr: unknown) => {
          const compiled = compileSql(expr);
          if (compiled.sql.includes("pg_class")) return [{ _n: 100 }];
          if (compiled.sql.includes("document_search WHERE content_tsv")) return [{ _t0: 1 }];
          if (compiled.sql.includes("FROM document_embeddings")) return chunkRows;
          if (compiled.sql.includes("FROM conversation_messages")) {
            convMsgSqls.push(compiled);
            return [{ document_id: uuidConvId, role: "user", content: "修复登录过期问题" }];
          }
          return [];
        }),
        transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
      } as unknown as Db;

      const out = await askRetrieval.retrieveDocuments(db, makeSettings(), null, makeUser(), "登录", null, null);
      return { out, convMsgSqls };
    };

    // Case 1: clean title + non-empty snippet -> ZERO conversation_messages queries!
    const rClean = await runCase(
      [
        {
          id: cleanConvId,
          toolId: "claude_code",
          title: "排查登录过期问题",
          relativePath: "p/login.jsonl",
          category: "conversation",
          content: "用户: 排查登录过期问题",
          syncedAt: "2026-12-20T00:00:00Z",
          sourceModifiedAt: "2026-12-20T00:00:00Z",
          fileSizeBytes: 50,
        },
      ],
      [{ document_id: cleanConvId, chunk_index: 0, chunk_text: "用户: 排查登录过期问题并修复 token 刷新" }],
    );
    expect(rClean.convMsgSqls).toHaveLength(0);
    expect(rClean.out[0]?.title).toBe("排查登录过期问题");

    // Case 2: 1 clean doc + 1 UUID-title doc -> conversation_messages queried ONLY for uuidConvId!
    const rMixed = await runCase(
      [
        {
          id: cleanConvId,
          toolId: "claude_code",
          title: "排查登录过期问题",
          relativePath: "p/login.jsonl",
          category: "conversation",
          content: "用户: 排查登录过期问题",
          syncedAt: "2026-12-20T00:00:00Z",
          sourceModifiedAt: "2026-12-20T00:00:00Z",
          fileSizeBytes: 50,
        },
        {
          id: uuidConvId,
          toolId: "claude_code",
          title: "550e8400-e29b-41d4-a716-446655440000",
          relativePath: "p/550e8400-e29b-41d4-a716-446655440000.jsonl",
          category: "conversation",
          content: "用户: 登录",
          syncedAt: "2026-12-20T00:00:00Z",
          sourceModifiedAt: "2026-12-20T00:00:00Z",
          fileSizeBytes: 50,
        },
      ],
      [
        { document_id: cleanConvId, chunk_index: 0, chunk_text: "用户: 排查登录过期问题" },
        { document_id: uuidConvId, chunk_index: 0, chunk_text: "用户: 登录异常排查" },
      ],
    );
    expect(rMixed.convMsgSqls).toHaveLength(1);
    expect(JSON.stringify(rMixed.convMsgSqls[0]!.params)).toContain(uuidConvId);
    expect(JSON.stringify(rMixed.convMsgSqls[0]!.params)).not.toContain(cleanConvId);
  });
});

// ============================================================================
// 5. [P1] /api/profile/blueprint cold build: singleflight, Promise.all, direct LEFT JOIN + GROUP BY te.id
// ============================================================================
describe("Area 5 [P1]: user-blueprint-service singleflight, parallel stages & direct LEFT JOIN observation counts", () => {
  it("coalesces concurrent cold builds per userId, runs independent queries in parallel, and uses direct LEFT JOIN + GROUP BY te.id", async () => {
    const user = makeUser({ id: "99999999-9999-4999-8999-999999999999" });
    let activeQueries = 0;
    let maxConcurrent = 0;
    let executeCount = 0;
    const capturedExecSqls: string[] = [];

    const delayed = async <T,>(rows: T, ms = 15): Promise<T> => {
      activeQueries++;
      maxConcurrent = Math.max(maxConcurrent, activeQueries);
      await new Promise((r) => setTimeout(r, ms));
      activeQueries--;
      return rows;
    };

    const makeChain = (getRows: () => Promise<unknown[]>) => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        innerJoin: () => chain,
        where: () => chain,
        groupBy: () => chain,
        orderBy: () => chain,
        limit: () => getRows(),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => getRows().then(res, rej),
      };
      return chain;
    };

    let selectCount = 0;
    const db = {
      select: () => {
        const idx = selectCount++;
        if (idx === 0) {
          // machines
          return makeChain(() =>
            delayed([{ id: "mach-1", name: "mac (Darwin)", lastHeartbeat: new Date().toISOString(), mergedInto: null, isArchived: false }], 5),
          );
        }
        if (idx === 1) {
          // userMemories
          return makeChain(() => delayed([{ content: "PostgreSQL 与 TypeScript 全栈架构" }], 20));
        }
        if (idx === 2) {
          // getPublishedProfile
          return makeChain(() => delayed([], 20));
        }
        // projRows, bpDocs, bizDocs (parallel after machines)
        return makeChain(() => delayed([], 15));
      },
      execute: vi.fn((expr: unknown) => {
        executeCount++;
        capturedExecSqls.push(compileSql(expr).sql);
        return delayed([{ name: "PostgreSQL", entity_type: "technology", summary: "主库", n: 12 }], 20);
      }),
    } as unknown as Db;

    // Fire 3 concurrent cold builds for the same user
    const [b1, b2, b3] = await Promise.all([
      userBlueprintService.buildUserBlueprint(db, null, user, true),
      userBlueprintService.buildUserBlueprint(db, null, user, true),
      userBlueprintService.buildUserBlueprint(db, null, user, true),
    ]);

    // Singleflight: all 3 callers share one build
    expect(executeCount).toBe(1);
    expect(b1).toBe(b2);
    expect(b2).toBe(b3);
    // Parallelism: independent queries overlapped concurrently (machines + mems + profile + obs query => >= 3)
    expect(maxConcurrent).toBeGreaterThanOrEqual(3);
    // Direct LEFT JOIN + GROUP BY te.id (no nested-loop obs_counts CTE)
    expect(capturedExecSqls[0]).toContain("LEFT JOIN knowledge_observations ko ON ko.entity_id = te.id");
    expect(capturedExecSqls[0]).toContain("GROUP BY te.id");
    expect(capturedExecSqls[0]).toContain("count(ko.id)::int AS n");
    expect(capturedExecSqls[0]).not.toContain("obs_counts");
  });

  it("releases singleflight slot on build error so subsequent retries succeed cleanly", async () => {
    const user = makeUser({ id: "99999999-9999-4999-8999-999999999998" });
    let attempt = 0;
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
      select: () => makeChain([]),
      execute: vi.fn(async () => {
        attempt++;
        if (attempt === 1) throw new Error("transient db failure");
        return [];
      }),
    } as unknown as Db;

    await expect(userBlueprintService.buildUserBlueprint(db, null, user, true)).rejects.toThrow("transient db failure");
    const recovered = await userBlueprintService.buildUserBlueprint(db, null, user, true);
    expect(recovered.markdown).toContain("Living User Blueprint");
    expect(attempt).toBe(2);
  });
});

describe("Area 3 [P1] extra: dreaming-service & routes/memory clear stale embedding on content update", () => {
  it("runDreamingPipeline and bootstrapMemoriesFromKnowledgeGraph explicitly set embedding: null when updating existing memories", async () => {
    const user = makeUser();
    const updatedSets: Record<string, unknown>[] = [];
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

    const existingMem = {
      id: "eeee1111-1111-4111-8111-111111111111",
      userId: user.id,
      category: "project",
      key: "proj_memento_overview",
      content: "旧项目概述",
      confidence: 0.85,
      source: "dreaming",
      status: "active",
      treePath: "/project/memento/overview",
      embedding: [0.1, 0.2],
    };

    const db = {
      select: () => makeChain([existingMem]),
      execute: vi.fn(async (expr: unknown) => {
        const q = compileSql(expr).sql;
        if (q.includes("FROM projects p")) return [{ slug: "memento", title: "Memento", cnt: 12 }];
        if (q.includes("pg_try_advisory_xact_lock")) return [{ ok: false }];
        return [];
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          updatedSets.push(vals);
          return { where: () => Promise.resolve([]) };
        },
      }),
      insert: () => ({
        values: () => ({
          returning: () =>
            Promise.resolve([
              {
                id: "journal-1",
                dreamDate: "2026-12-22",
                stageMetrics: {},
                reportMarkdown: "",
              },
            ]),
        }),
      }),
      transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(db as unknown as Db),
    } as unknown as Db;

    mocks.providersEnabled = false; // triggers heuristic bootstrap path updating existingMem
    await dreamingService.bootstrapMemoriesFromKnowledgeGraph(db, makeSettings(), null, user);
    expect(updatedSets.some((u) => typeof u.content === "string" && u.embedding === null)).toBe(true);
  });
});
