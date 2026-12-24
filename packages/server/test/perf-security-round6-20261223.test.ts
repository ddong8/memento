// Comprehensive unit & regression tests for Memento Server Perf & Security Optimizations (Round 6):
// 1) [P0] Multi-tenant Rerank & Embedding runtime SSRF / DNS Rebinding marker preservation
// 2) [P1] Redis TCP pipelining in Cluster.write & high-priority overflow protection
// 3) [P1] Embedding & Rerank consecutive circuit breaker, shared inflight timeout isolation & short retry
// 4) [P1] Centralized cache-keys, drifted invalidation fixes, pipelined cacheDeletePrefixes & delta devices:stats skip
// 5) [P1] Non-blocking reconcileProjectDocuments, bulk updates, no TOAST ilike, bounded getProjectTimelineData
// 6) [P1] GET /api/documents/:docId server-side slicing & GET /api/tasks/batch
// 7) [P2] Dashboard 2-stage aggregation, loadRemoteRunsForUser dedup/pipeline, fetchPitfalls projection/limit, userFromToken L1 cache
import { readFile } from "node:fs/promises";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import {
  AUTH_USER_CACHE_TTL_MS,
  clearAuthUserCacheForTests,
  clearTokenVersionCacheForTests,
  invalidateUserCache,
  noteTokenVersionBump,
} from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { cacheGet, cacheSet, l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { HANDING_OVER_STEP, K_HANDOVER, K_META, K_USER, loadRemoteRunsForUser, mirrorRunEnd, RemoteRun } from "../src/services/ask-run-remote";
import {
  CACHE_VERSIONS,
  dailyDatesKey,
  dailyDatesPrefix,
  dailyDetailKey,
  dailyDetailPrefix,
  dashboardKey,
  dashboardPrefix,
  devicesStatsKey,
  devicesStatsPrefix,
  projectBlueprintPrefix,
  projectConvPrefix,
  projectsListKey,
  projectsListPrefix,
  projectTimelineKey,
  projectTimelinePrefix,
  searchKey,
  searchPrefix,
  semanticKey,
  semanticPrefix,
  skillsInjectionKey,
  skillsInjectionPrefix,
  skillsInvalidationPrefixes,
  skillsListKey,
} from "../src/services/cache-keys";
import { Cluster, cluster, MAX_WRITE_CHAIN_PENDING, PREFIX } from "../src/services/cluster";
import { resetStagingHintForTests } from "../src/services/content-staging";
import {
  callEmbeddingServer,
  clearQueryEmbedCacheForTests,
  EMBED_FAILURE_THRESHOLD,
  embedTexts,
  getEmbeddingBreakerStateForTests,
  isUserCustomEmbedding,
  markUserCustomEmbedding,
  resolveUserEmbeddingSettings,
} from "../src/services/embedding";
import { matchPublishedSkills } from "../src/services/guidance-service";
import { createIngestSideEffects, ingestFile } from "../src/services/ingest-service";
import { fetchGraphEntities, fetchPitfalls } from "../src/services/mind-resonance/retrieval";
import { invalidateExclusionCaches } from "../src/services/project-exclusion";
import { reconcileProjectDocuments, resetReconcileCooldownForTests } from "../src/services/project-maintenance";
import {
  clearProjectConversationsInflightForTests,
  getProjectConversationsData,
  getProjectTimelineData,
  PROJECT_TIMELINE_MAX_DOCS,
} from "../src/services/project-timeline";
import {
  getRerankBreakerStateForTests,
  isUserCustomRerank,
  markUserCustomRerank,
  RERANK_FAILURE_THRESHOLD,
  rerankPassages,
  resetRerankState,
  resolveRerankEndpoint,
  resolveUserRerankSettings,
  withRerankTimeout,
} from "../src/services/rerank";
import { runReviewSessions } from "../src/services/scheduler/learning-jobs";

const pg = new PgDialect();
const SECRET = "test-round6-secret-key-for-unit-tests-only";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "99999999-9999-4999-8999-999999999999";
const PROJ_ID = "22222222-2222-4222-8222-222222222222";
const DOC_ID = "33333333-3333-4333-8333-333333333333";
const MACH_ID = "44444444-4444-4444-8444-444444444444";
const TASK_1 = "55555555-5555-4555-8555-555555555551";
const TASK_2 = "55555555-5555-4555-8555-555555555552";
const TASK_3 = "55555555-5555-4555-8555-555555555553";

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "test-collector-token",
    MEMENTO_REDIS_URL: "redis://redis:6379/0",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "alice@example.com",
    name: "Alice",
    avatarUrl: null,
    role: "member",
    status: "active",
    hashedPassword: "dummy",
    collectorToken: "tok-alice",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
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
  const captured = {
    selectCols: [] as (Record<string, unknown> | undefined)[],
    wheres: [] as { sql: string; params: unknown[] }[],
    limits: [] as number[],
    executes: [] as { sql: string; params: unknown[] }[],
    updates: [] as { set: Record<string, unknown>; where?: { sql: string; params: unknown[] } }[],
    inserts: [] as unknown[],
    deletes: 0,
  };
  let selIdx = 0;
  let execIdx = 0;

  const makeSelectChain = (rows: unknown[]) => {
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
      offset: () => chain,
      limit: (n: number) => {
        captured.limits.push(n);
        return chain;
      },
      for: () => chain,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
    };
    return chain;
  };

  const db = {
    select: (cols?: Record<string, unknown>) => {
      captured.selectCols.push(cols);
      const rows = selectQueue[selIdx++] ?? [];
      return makeSelectChain(rows);
    },
    selectDistinct: (cols?: Record<string, unknown>) => {
      captured.selectCols.push(cols);
      const rows = selectQueue[selIdx++] ?? [];
      return makeSelectChain(rows);
    },
    execute: async (query: unknown) => {
      captured.executes.push(compileSql(query));
      return executeQueue[execIdx++] ?? [];
    },
    update: () => ({
      set: (patch: Record<string, unknown>) => {
        const entry: { set: Record<string, unknown>; where?: { sql: string; params: unknown[] } } = { set: patch };
        captured.updates.push(entry);
        const chain: Record<string, unknown> = {
          where: (expr: unknown) => {
            if (expr) entry.where = compileSql(expr);
            return chain;
          },
          returning: () => Promise.resolve([]),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    insert: () => ({
      values: (vals: unknown) => {
        captured.inserts.push(vals);
        const chain: Record<string, unknown> = {
          onConflictDoNothing: () => chain,
          onConflictDoUpdate: () => chain,
          returning: () => Promise.resolve(Array.isArray(vals) ? vals : [vals]),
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
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(db as unknown as Db),
  };

  return { db: db as unknown as Db, captured };
}

function makeFakeRedis() {
  const store = new Map<string, string>();
  const pipelineCalls: string[][] = [];
  const publishCalls: { channel: string; payload: string }[] = [];

  const redis = {
    store,
    pipelineCalls,
    publishCalls,
    get: async (k: string) => store.get(k) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => store.get(k) ?? null),
    set: async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    },
    del: async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
    incr: async (k: string) => {
      const next = Number(store.get(k) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    },
    expire: async () => 1,
    publish: async (channel: string, payload: string) => {
      publishCalls.push({ channel, payload });
      return 1;
    },
    pipeline: () => {
      const cmds: { op: string; args: unknown[] }[] = [];
      const pipe = {
        incr: (k: string) => {
          cmds.push({ op: "incr", args: [k] });
          return pipe;
        },
        expire: (k: string, s: number) => {
          cmds.push({ op: "expire", args: [k, s] });
          return pipe;
        },
        del: (...keys: string[]) => {
          cmds.push({ op: "del", args: keys });
          return pipe;
        },
        exec: async () => {
          pipelineCalls.push(cmds.map((c) => `${c.op}:${c.args.join(",")}`));
          const out: [null, unknown][] = [];
          for (const c of cmds) {
            if (c.op === "incr") {
              const k = String(c.args[0]);
              const next = Number(store.get(k) ?? 0) + 1;
              store.set(k, String(next));
              out.push([null, next]);
            } else if (c.op === "del") {
              let n = 0;
              for (const k of c.args) if (store.delete(String(k))) n++;
              out.push([null, n]);
            } else {
              out.push([null, 1]);
            }
          }
          return out;
        },
      };
      return pipe;
    },
  };
  return redis as unknown as Redis & {
    store: Map<string, string>;
    pipelineCalls: string[][];
    publishCalls: { channel: string; payload: string }[];
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  l1ClearForTests();
  resetRerankState();
  clearQueryEmbedCacheForTests();
  clearTokenVersionCacheForTests();
  clearAuthUserCacheForTests();
  clearProjectConversationsInflightForTests();
  resetReconcileCooldownForTests();
  resetStagingHintForTests();
});

// ============================================================================
// 1. [P0] Multi-tenant Rerank & Embedding runtime SSRF protection
// ============================================================================
describe("Item 1 [P0]: Multi-tenant Rerank & Embedding SSRF marker hardening", () => {
  it("preserves user-custom SSRF protection across opts.timeoutMs, withRerankTimeout, and accidental shallow clones", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), { status: 200 }));
    const cloudSettings = makeSettings({ MEMENTO_ALLOWED_MODEL_HOSTS: "" });
    const user = {
      id: USER_ID,
      llmSettings: {
        rerank: {
          enabled: true,
          api_url: "http://127.0.0.1:18003/rerank",
          api_key: "rk",
          model: "bge",
          timeout_ms: 8000,
          candidates: 10,
        },
        embedding: {
          enabled: true,
          api_mode: "openai",
          api_url: "http://127.0.0.1:18002/v1",
          api_key: "ek",
          model: "bge-m3",
        },
      },
    };

    const rr = resolveUserRerankSettings(cloudSettings, user);
    expect(isUserCustomRerank(rr)).toBe(true);
    // Symbol marker stays invisible to Object.keys / JSON.stringify
    expect(Object.keys(rr)).not.toContain("memento.userCustomRerank");
    expect(() => JSON.stringify(rr)).not.toThrow();

    // Passing opts.timeoutMs directly on original rr blocks private IP before fetch
    const r1 = await rerankPassages(rr, "query", [{ text: "a" }, { text: "b" }], {
      timeoutMs: 1200,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(r1.used).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Even if a future caller shallow-spreads `{ ...rr, rerankTimeoutMs: 1200 }`, Symbol preserves marker!
    const spreadCopy = { ...rr, rerankTimeoutMs: 1200 };
    expect(isUserCustomRerank(spreadCopy)).toBe(true);
    const r2 = await rerankPassages(spreadCopy, "query", [{ text: "a" }, { text: "b" }], {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(r2.used).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // withRerankTimeout helper also preserves marker & clamps timeout
    const wrapped = withRerankTimeout(rr, 1500);
    expect(wrapped.rerankTimeoutMs).toBe(1500);
    expect(isUserCustomRerank(wrapped)).toBe(true);

    // Frozen object still tracked via WeakSet fallback
    const frozen = markUserCustomRerank(Object.freeze({ ...cloudSettings, rerankEnabled: true, rerankApiUrl: "http://127.0.0.1:18003" }));
    expect(isUserCustomRerank(frozen)).toBe(true);

    // Embedding shallow spread & frozen object also retain user-custom SSRF protection
    const emb = resolveUserEmbeddingSettings(cloudSettings, user);
    expect(isUserCustomEmbedding(emb)).toBe(true);
    const embSpread = { ...emb, embeddingModel: "other-model" };
    expect(isUserCustomEmbedding(embSpread)).toBe(true);
    const frozenEmb = markUserCustomEmbedding(Object.freeze({ ...cloudSettings, embeddingApiUrl: "http://127.0.0.1:18002/v1" }));
    expect(isUserCustomEmbedding(frozenEmb)).toBe(true);
    const globalFetchSpy = vi.spyOn(globalThis, "fetch");
    const embRes = await callEmbeddingServer(embSpread, null, ["hello"]);
    expect(embRes).toBeNull();
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it("fetchGraphEntities, fetchPitfalls, and matchPublishedSkills never spread rrSettings and keep SSRF blocked", async () => {
    const retrievalSrc = await readFile(new URL("../src/services/mind-resonance/retrieval.ts", import.meta.url), "utf8");
    const guidanceSrc = await readFile(new URL("../src/services/guidance-service.ts", import.meta.url), "utf8");
    expect(retrievalSrc).not.toContain("{ ...rrSettings");
    expect(guidanceSrc).not.toContain("{ ...rrSettings");

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const cloudSettings = makeSettings({
      MEMENTO_ALLOWED_MODEL_HOSTS: "",
      MEMENTO_EMBEDDING_SERVER_URL: "",
      MEMENTO_EMBEDDING_API_URL: "",
    });
    const maliciousUser = {
      id: USER_ID,
      llmSettings: {
        rerank: {
          enabled: true,
          api_url: "http://169.254.169.254/latest/meta-data",
          api_key: "",
          model: "bge",
          timeout_ms: 5000,
          candidates: 10,
        },
      },
      proactiveSettings: {},
    };

    // fetchPitfalls with 2 matching pitfalls -> attempts rerank -> blocked by SSRF before fetch
    const nowIso = new Date().toISOString();
    const { db: pitfallDb } = makeQueueDb([
      [
        {
          id: "p1",
          key: "deploy_pitfall_1",
          category: "pitfall",
          content: "kubernetes deployment crashloop pod timeout issue",
          treePath: "/pitfall/memento",
          feedbackPos: 1,
          feedbackNeg: 0,
        },
        {
          id: "p2",
          key: "deploy_pitfall_2",
          category: "pitfall",
          content: "kubernetes deployment imagepullbackoff secret issue",
          treePath: "/pitfall/memento",
          feedbackPos: 1,
          feedbackNeg: 0,
        },
      ],
    ]);
    const pitfalls = await fetchPitfalls(pitfallDb, null, maliciousUser, ["kubernetes", "deployment"], 4, "memento", {
      query: "kubernetes deployment issue",
      settings: cloudSettings,
    });
    expect(pitfalls.length).toBeGreaterThanOrEqual(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    // matchPublishedSkills with 2 matching skills -> attempts rerank -> blocked before fetch
    const { db: skillDb } = makeQueueDb([
      [
        { id: "s1", userId: USER_ID, slug: "deploy-k8s", title: "Deploy K8s", description: "deploy kubernetes cluster", project: "memento", status: "published", updatedAt: nowIso },
        { id: "s2", userId: USER_ID, slug: "deploy-fleet", title: "Deploy Fleet", description: "deploy kubernetes via fleet", project: "memento", status: "published", updatedAt: nowIso },
      ],
    ]);
    const matched = await matchPublishedSkills(skillDb, maliciousUser, ["deploy", "kubernetes"], "memento", 3, {
      query: "deploy kubernetes",
      settings: cloudSettings,
    });
    expect(matched.length).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    // fetchGraphEntities with > limitEntities entities -> attempts rerank -> blocked before fetch
    const { db: graphDb } = makeQueueDb(
      [
        [
          { id: "e1", userId: USER_ID, name: "Kubernetes", entityType: "tech", summary: "k8s cluster", aliases: [], staleAt: null, updatedAt: nowIso, createdAt: nowIso },
          { id: "e2", userId: USER_ID, name: "KubernetesFleet", entityType: "tech", summary: "k8s gitops", aliases: [], staleAt: null, updatedAt: nowIso, createdAt: nowIso },
          { id: "e3", userId: USER_ID, name: "KubernetesPod", entityType: "tech", summary: "k8s pod", aliases: [], staleAt: null, updatedAt: nowIso, createdAt: nowIso },
        ],
        [], // relations
      ],
      [
        [{ entity_id: "e1", content: "obs1", observed_at: nowIso }],
      ],
    );
    const ents = await fetchGraphEntities(graphDb, maliciousUser, ["kubernetes"], 2, "memento", ["kubernetes"], {
      query: "kubernetes",
      settings: cloudSettings,
    });
    expect(ents.length).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 2. [P1] Redis TCP pipelining in Cluster.write & overflow priority protection
// ============================================================================
describe("Item 2 [P1]: Cluster.write pipelining, flush(), and high-priority overflow protection", () => {
  it("dispatches writes concurrently without waiting for prior RTTs while preserving FIFO start order and flush()", async () => {
    const cl = new Cluster("pod-pipe-test");
    const started: number[] = [];
    const resolvers: (() => void)[] = [];
    const fakeCmd = {
      publish: vi.fn(async () => 1),
    } as unknown as Redis;
    // Attach fake cmd cleanly for unit test
    (cl as unknown as { cmd: Redis | null; available: boolean }).cmd = fakeCmd;
    (cl as unknown as { cmd: Redis | null; available: boolean }).available = true;

    for (let i = 1; i <= 3; i++) {
      cl.write(() => {
        started.push(i);
        return new Promise<void>((resolve, reject) => {
          if (i === 2) {
            resolvers.push(() => reject(new Error("simulated transient write failure")));
          } else {
            resolvers.push(resolve);
          }
        });
      });
    }

    // All 3 writes started immediately (pipelined!) before write #1 resolved
    expect(started).toEqual([1, 2, 3]);
    expect(cl.pendingWriteCount).toBe(3);

    let flushed = false;
    const flushPromise = cl.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);

    // Resolve all (including #2 rejecting) -> flush resolves cleanly and errors are isolated
    for (const r of resolvers) r();
    await flushPromise;
    expect(flushed).toBe(true);
    expect(cl.pendingWriteCount).toBe(0);
  });

  it("drops normal-priority overflow writes at MAX_WRITE_CHAIN_PENDING but never drops high-priority publish/mirrorRunEnd", async () => {
    const cl = new Cluster("pod-overflow-test");
    const resolvers: (() => void)[] = [];
    const published: string[] = [];
    const fakeCmd = {
      publish: vi.fn(async (ch: string) => {
        published.push(ch);
        return 1;
      }),
    } as unknown as Redis;
    (cl as unknown as { cmd: Redis | null; available: boolean }).cmd = fakeCmd;
    (cl as unknown as { cmd: Redis | null; available: boolean }).available = true;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (let i = 0; i < MAX_WRITE_CHAIN_PENDING; i++) {
      cl.write(
        () =>
          new Promise<void>((resolve) => {
            resolvers.push(resolve);
          }),
      );
    }
    expect(cl.pendingWriteCount).toBe(MAX_WRITE_CHAIN_PENDING);

    // Normal write beyond cap is dropped with accurate message
    let normalRan = false;
    cl.write(async () => {
      normalRan = true;
    });
    expect(normalRan).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
    const logged = String(warnSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).not.toContain("dropping oldest");
    expect(logged).toContain("normal-priority");

    // High-priority write & publish MUST NOT be dropped even when normal queue is full
    let highRan = false;
    cl.write(
      async () => {
        highRan = true;
      },
      { priority: "high" },
    );
    expect(highRan).toBe(true);

    cl.publish(`${PREFIX}auth-token-version`, { user_id: USER_ID, token_version: 2 });
    expect(published).toContain(`${PREFIX}auth-token-version`);

    // Verify mirrorRunEnd calls cluster.write with priority: "high"
    const writeSpy = vi.spyOn(cluster, "write").mockImplementation(() => {});
    mirrorRunEnd("run-critical-end");
    expect(writeSpy).toHaveBeenCalledWith(expect.any(Function), { priority: "high" });

    for (const r of resolvers) r();
    await cl.flush();
    expect(cl.pendingWriteCount).toBe(0);
  });
});

// ============================================================================
// 3. [P1] Embedding & Rerank circuit breaker, shared inflight timeout & retry
// ============================================================================
describe("Item 3 [P1]: Rerank & Embedding circuit breaker, inflight timeout isolation & short retry", () => {
  it("Rerank trips only after >=3 consecutive 5xx/network failures with exponential cooldown (10s->30s->60s->120s), ignores 4xx & short aborts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
    const settings = makeSettings({
      MEMENTO_RERANK_ENABLED: "1",
      MEMENTO_RERANK_API_URL: "https://rerank.example.com/v1/rerank",
      MEMENTO_RERANK_TIMEOUT_MS: "8000",
    });
    const endpoint = resolveRerankEndpoint(settings.rerankApiUrl);
    const items = [{ text: "doc one" }, { text: "doc two" }];

    // 4xx errors NEVER trip cooldown (even 5 consecutive 400s)
    let calls = 0;
    for (let i = 0; i < 5; i++) {
      await rerankPassages(settings, "q", items, {
        respectCooldown: true,
        fetchImpl: async () => {
          calls++;
          return new Response("bad req", { status: 400 });
        },
      });
    }
    expect(calls).toBe(5);
    expect(getRerankBreakerStateForTests(endpoint)).toBeNull();

    // Short-timeout AbortError (< 5000ms) NEVER trips cooldown
    for (let i = 0; i < 4; i++) {
      await rerankPassages(settings, "q", items, {
        respectCooldown: true,
        timeoutMs: 2200,
        fetchImpl: async () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        },
      });
    }
    expect(getRerankBreakerStateForTests(endpoint)).toBeNull();

    // 1st and 2nd 500s do NOT trip cooldown
    let errCalls = 0;
    const fail500: typeof fetch = async () => {
      errCalls++;
      return new Response("err", { status: 500 });
    };
    await rerankPassages(settings, "q", items, { respectCooldown: true, fetchImpl: fail500 });
    await rerankPassages(settings, "q", items, { respectCooldown: true, fetchImpl: fail500 });
    expect(errCalls).toBe(2);
    expect(getRerankBreakerStateForTests(endpoint)?.consecutiveFailures).toBe(2);
    expect(getRerankBreakerStateForTests(endpoint)?.cooldownUntil).toBe(0);

    // 3rd consecutive 500 trips 10s cooldown
    await rerankPassages(settings, "q", items, { respectCooldown: true, fetchImpl: fail500 });
    expect(errCalls).toBe(RERANK_FAILURE_THRESHOLD);
    const st1 = getRerankBreakerStateForTests(endpoint)!;
    expect(st1.cooldownUntil - Date.now()).toBe(10_000);

    // Skipped during 10s cooldown
    await rerankPassages(settings, "q", items, { respectCooldown: true, fetchImpl: fail500 });
    expect(errCalls).toBe(3);

    // Exponential escalation: 30s -> 60s -> 120s -> capped at 120s
    const expectedSteps = [30_000, 60_000, 120_000, 120_000];
    let advanceMs = 10_001;
    for (const expected of expectedSteps) {
      vi.advanceTimersByTime(advanceMs);
      await rerankPassages(settings, "q", items, { respectCooldown: true, fetchImpl: fail500 });
      const st = getRerankBreakerStateForTests(endpoint)!;
      expect(st.cooldownUntil - Date.now()).toBe(expected);
      advanceMs = expected + 1;
    }

    // After cooldown expires, success resets streak completely
    vi.advanceTimersByTime(120_001);
    const okRes = await rerankPassages(settings, "q", items, {
      respectCooldown: true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] }), {
          status: 200,
        }),
    });
    expect(okRes.used).toBe(true);
    expect(getRerankBreakerStateForTests(endpoint)).toBeNull();
  });

  it("Embedding circuit breaker requires >=3 consecutive 5xx/network failures with exponential cooldown and ignores 4xx & short timeouts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
    const settings = makeSettings({
      MEMENTO_EMBEDDING_PROVIDER: "openai",
      MEMENTO_EMBEDDING_API_URL: "https://embed.example.com/v1",
      MEMENTO_EMBEDDING_MODEL: "BAAI/bge-m3",
      MEMENTO_EMBEDDING_DIM: "4",
    });

    // 400 errors never trip breaker
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      return new Response("bad", { status: 400 });
    });
    for (let i = 0; i < 4; i++) {
      const r = await callEmbeddingServer(settings, null, [`q-400-${i}`, "b"], 5, { respectCooldown: true });
      expect(r).toBeNull();
    }
    expect(calls).toBe(4);
    expect(getEmbeddingBreakerStateForTests(settings)).toBeNull();

    // Short-timeout AbortError (< 5000ms) never trips breaker
    fetchSpy.mockImplementation(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    for (let i = 0; i < 4; i++) {
      await callEmbeddingServer(settings, null, [`q-abort-${i}`, "b"], 2, { respectCooldown: true });
    }
    expect(getEmbeddingBreakerStateForTests(settings)).toBeNull();

    // 500 errors (timeoutSec = 5 < 10 -> no retry): 1 & 2 don't trip, 3rd trips 10s, 4th -> 30s, 5th -> 60s, 6th -> 120s
    let errCalls = 0;
    fetchSpy.mockImplementation(async () => {
      errCalls++;
      return new Response("down", { status: 500 });
    });
    await callEmbeddingServer(settings, null, ["a1", "b1"], 5, { respectCooldown: true });
    await callEmbeddingServer(settings, null, ["a2", "b2"], 5, { respectCooldown: true });
    expect(errCalls).toBe(2);
    expect(getEmbeddingBreakerStateForTests(settings)?.cooldownUntil).toBe(0);

    await callEmbeddingServer(settings, null, ["a3", "b3"], 5, { respectCooldown: true });
    expect(errCalls).toBe(EMBED_FAILURE_THRESHOLD);
    expect(getEmbeddingBreakerStateForTests(settings)!.cooldownUntil - Date.now()).toBe(10_000);

    // During cooldown -> skipped
    await callEmbeddingServer(settings, null, ["a4", "b4"], 5, { respectCooldown: true });
    expect(errCalls).toBe(3);

    // Escalate 30s -> 60s -> 120s
    vi.advanceTimersByTime(10_001);
    await callEmbeddingServer(settings, null, ["a5", "b5"], 5, { respectCooldown: true });
    expect(getEmbeddingBreakerStateForTests(settings)!.cooldownUntil - Date.now()).toBe(30_000);

    vi.advanceTimersByTime(30_001);
    await callEmbeddingServer(settings, null, ["a6", "b6"], 5, { respectCooldown: true });
    expect(getEmbeddingBreakerStateForTests(settings)!.cooldownUntil - Date.now()).toBe(60_000);

    vi.advanceTimersByTime(60_001);
    await callEmbeddingServer(settings, null, ["a7", "b7"], 5, { respectCooldown: true });
    expect(getEmbeddingBreakerStateForTests(settings)!.cooldownUntil - Date.now()).toBe(120_000);

    // Recovery resets breaker
    vi.advanceTimersByTime(120_001);
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }, { index: 1, embedding: [0, 1, 0, 0] }] }), {
        status: 200,
      }),
    );
    const recovered = await callEmbeddingServer(settings, null, ["ok1", "ok2"], 5, { respectCooldown: true });
    expect(recovered?.length).toBe(2);
    expect(getEmbeddingBreakerStateForTests(settings)).toBeNull();
  });

  it("queryEmbedInflight isolates caller timeouts so a short caller cannot abort a concurrent long caller", async () => {
    const settings = makeSettings({
      MEMENTO_EMBEDDING_PROVIDER: "openai",
      MEMENTO_EMBEDDING_API_URL: "https://embed-race.example.com/v1",
      MEMENTO_EMBEDDING_MODEL: "BAAI/bge-m3",
      MEMENTO_EMBEDDING_DIM: "4",
    });

    let upstreamCalls = 0;
    let upstreamAborted = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      upstreamCalls++;
      init?.signal?.addEventListener("abort", () => {
        upstreamAborted = true;
      });
      await new Promise((r) => setTimeout(r, 140));
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }), { status: 200 });
    });

    // Short caller (40ms) starts FIRST, long caller (30s) joins immediately after
    const shortP = callEmbeddingServer(settings, null, ["shared query"], 0.04, { respectCooldown: true });
    const longP = callEmbeddingServer(settings, null, ["shared query"], 30, { respectCooldown: true });

    const [shortRes, longRes] = await Promise.all([shortP, longP]);
    expect(upstreamCalls).toBe(1);
    expect(upstreamAborted).toBe(false);
    expect(shortRes).toBeNull();
    expect(longRes).toHaveLength(1);
    expect(longRes![0]).toEqual([1, 0, 0, 0]);
    expect(getEmbeddingBreakerStateForTests(settings)).toBeNull();
  });

  it("long-timeout embedding (>=10s) performs 1 short retry on transient 502/503/network error, while short-timeout (<10s) or 400 does not retry", async () => {
    const settings = makeSettings({
      MEMENTO_EMBEDDING_PROVIDER: "openai",
      MEMENTO_EMBEDDING_API_URL: "https://embed-retry.example.com/v1",
      MEMENTO_EMBEDDING_MODEL: "BAAI/bge-m3",
      MEMENTO_EMBEDDING_DIM: "4",
    });

    // 503 -> 200 succeeds on retry for 30s timeout
    let attempts = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts++;
      if (attempts === 1) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0, 1, 0, 0] }] }), { status: 200 });
    });
    const ok = await embedTexts(settings, ["retry me"], 30);
    expect(attempts).toBe(2);
    expect(ok[0]).toEqual([0, 1, 0, 0]);

    // Network error -> 200 succeeds on retry for 15s timeout
    attempts = 0;
    fetchSpy.mockImplementation(async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }), { status: 200 });
    });
    const okNet = await embedTexts(settings, ["retry net"], 15);
    expect(attempts).toBe(2);
    expect(okNet[0]).toEqual([1, 0, 0, 0]);

    // Short timeout (< 10s) does NOT retry on 503
    attempts = 0;
    fetchSpy.mockImplementation(async () => {
      attempts++;
      return new Response("unavailable", { status: 503 });
    });
    await expect(embedTexts(settings, ["no retry"], 3)).rejects.toThrow("503");
    expect(attempts).toBe(1);

    // 400 does NOT retry even on 30s timeout
    attempts = 0;
    fetchSpy.mockImplementation(async () => {
      attempts++;
      return new Response("bad", { status: 400 });
    });
    await expect(embedTexts(settings, ["bad req"], 30)).rejects.toThrow("400");
    expect(attempts).toBe(1);
  });
});

// ============================================================================
// 4. [P1] Centralized cache keys, drifted invalidations, pipelining & delta skip
// ============================================================================
describe("Item 4 [P1]: Centralized cache-keys, invalidation alignment, pipelining & delta devices:stats skip", () => {
  it("shared cache key builders strictly start with their matching invalidation prefixes", () => {
    expect(dailyDetailKey(USER_ID, "2026-12-23", -480, "live").startsWith(dailyDetailPrefix(USER_ID))).toBe(true);
    expect(dailyDetailKey(USER_ID, "2026-12-23", -480, "live").startsWith(dailyDetailPrefix(USER_ID, "2026-12-23"))).toBe(true);
    expect(dailyDatesKey(USER_ID, 365, -480).startsWith(dailyDatesPrefix(USER_ID))).toBe(true);
    expect(searchKey(USER_ID, "hello", null, null, null, null, 0, 20, true).startsWith(searchPrefix(USER_ID))).toBe(true);
    expect(semanticKey(USER_ID, "hello", 5, null, null, 2400, "off", "off", "1.00_1.00").startsWith(semanticPrefix(USER_ID))).toBe(true);
    expect(skillsListKey(USER_ID)).toBe(`skills:list:${USER_ID}`);
    expect(skillsInjectionKey(USER_ID, "dev-1").startsWith(skillsInjectionPrefix(USER_ID))).toBe(true);
    expect(projectsListKey(USER_ID, null, null).startsWith(projectsListPrefix(USER_ID))).toBe(true);
    expect(projectTimelineKey(USER_ID, PROJ_ID, null, 0, 50, "desc").startsWith(projectTimelinePrefix(USER_ID, PROJ_ID))).toBe(true);
    expect(devicesStatsKey(USER_ID, false).startsWith(devicesStatsPrefix(USER_ID))).toBe(true);
    expect(dashboardKey(USER_ID, null, 0).startsWith(dashboardPrefix(USER_ID))).toBe(true);
    expect(CACHE_VERSIONS.semantic).toBe("v6");
    expect(CACHE_VERSIONS.dailyDetail).toBe("v2");
    expect(CACHE_VERSIONS.search).toBe("v2");
  });

  it("ingestFile invalidates daily:detail:v2, daily:dates:v2, search:v2 and skips devices:stats on pure delta appends", async () => {
    const nowIso = new Date().toISOString();
    // 1) Pure delta append on existing conversation doc with machineId already set
    const fxDelta = createIngestSideEffects();
    const { db: deltaDb } = makeQueueDb([
      [], // syncState lookup
      [{ id: "claude_code", displayName: "Claude Code" }], // ensureTool
      [
        {
          id: DOC_ID,
          toolId: "claude_code",
          projectId: null,
          machineId: MACH_ID,
          category: "conversation",
          title: "My Chat",
          metadata: {},
          needsReview: false,
          sourceModifiedAt: nowIso,
          syncedAt: nowIso,
        },
      ], // existing doc lookup
      [{ pastThreshold: false, hasPending: false }], // shouldStage
      [{ content: "prev line" }], // current content
      [], // messageStore.storedRows (or storeSlice queries)
      [],
      [],
      [],
      [],
    ]);
    await ingestFile({
      db: deltaDb,
      redis: null,
      toolId: "claude_code",
      category: "conversation",
      contentType: "markdown",
      relativePath: "conv/chat.md",
      content: "new delta line",
      contentHash: "hash-delta",
      fileSize: 30,
      mode: "delta",
      offset: 10,
      metadata: {},
      machineId: MACH_ID,
      userId: USER_ID,
      sideEffects: fxDelta,
    });
    expect(fxDelta.cachePrefixes.has(dailyDetailPrefix(USER_ID))).toBe(true);
    expect(fxDelta.cachePrefixes.has(dailyDatesPrefix(USER_ID))).toBe(true);
    expect(fxDelta.cachePrefixes.has(searchPrefix(USER_ID))).toBe(true);
    expect(fxDelta.cachePrefixes.has(devicesStatsPrefix(USER_ID))).toBe(false);

    // 2) Newly created doc DOES invalidate devices:stats
    const fxNew = createIngestSideEffects();
    const { db: newDb } = makeQueueDb([
      [], // syncState lookup
      [{ id: "claude_code", displayName: "Claude Code" }], // ensureTool
      [], // existing doc lookup -> null (created=true)
      [], // updateSyncState lookup
    ]);
    await ingestFile({
      db: newDb,
      redis: null,
      toolId: "claude_code",
      category: "note",
      contentType: "markdown",
      relativePath: "notes/new.md",
      content: "brand new note",
      contentHash: "hash-new",
      fileSize: 14,
      mode: "full",
      offset: 0,
      metadata: {},
      machineId: MACH_ID,
      userId: USER_ID,
      sideEffects: fxNew,
    });
    expect(fxNew.cachePrefixes.has(devicesStatsPrefix(USER_ID))).toBe(true);
    expect(fxNew.cachePrefixes.has(dailyDetailPrefix(USER_ID))).toBe(true);
    expect(fxNew.cachePrefixes.has(searchPrefix(USER_ID))).toBe(true);
  });

  it("PUT /api/profile/llm/retrieval busts semantic:v6, learning-jobs busts skills:list + skills_injection, and batch invalidators use single Redis pipeline", async () => {
    const redis = makeFakeRedis();
    const semKey = semanticKey(USER_ID, "hello", 5, null, null, 2400, "off", "off", "1.00_1.00");
    await cacheSet(redis, semKey, { results: ["cached"] }, 300);
    expect(await cacheGet(redis, semKey)).toEqual({ results: ["cached"] });

    const settings = makeSettings({ MEMENTO_REDIS_URL: "none", MEMENTO_STORAGE_DIR: "/tmp/memento-standalone" });
    const user = makeUser();
    const { db } = makeQueueDb([[user]]);
    const app = createApp({ settings, db, redis: () => redis });
    const tok = await createAccessToken(user.id, user.role, SECRET, 60);

    const res = await app.request("/api/profile/llm/retrieval", {
      method: "PUT",
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
      body: JSON.stringify({ rerank: { enabled: false } }),
    });
    expect(res.status).toBe(200);
    expect(await cacheGet(redis, semKey)).toBeNull();
    expect(redis.pipelineCalls.length).toBe(1);
    expect(redis.publishCalls.length).toBe(1);

    // invalidateExclusionCaches uses 1 pipeline + 1 publish instead of 10 serial calls
    redis.pipelineCalls.length = 0;
    redis.publishCalls.length = 0;
    await invalidateExclusionCaches(redis, USER_ID);
    expect(redis.pipelineCalls.length).toBe(1);
    expect(redis.publishCalls.length).toBe(1);

    // PATCH /api/conversations/:doc_id uses 1 pipeline + 1 publish
    redis.pipelineCalls.length = 0;
    redis.publishCalls.length = 0;
    const owner = makeUser({ role: "owner" });
    const ownerTok = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const { db: convDb } = makeQueueDb([
      [owner], // auth
      [{ id: DOC_ID, machineId: MACH_ID, projectId: PROJ_ID, relativePath: "conv/a.jsonl" }], // doc lookup
    ]);
    const convApp = createApp({ settings: makeSettings(), db: convDb, redis: () => redis });
    const patchConv = await convApp.request(`/api/conversations/${DOC_ID}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${ownerTok}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Renamed Chat" }),
    });
    expect(patchConv.status).toBe(200);
    expect(redis.pipelineCalls.length).toBe(1);
    expect(redis.publishCalls.length).toBe(1);

    // PATCH /api/projects/:project_id uses 1 pipeline + 1 publish
    redis.pipelineCalls.length = 0;
    redis.publishCalls.length = 0;
    const { db: projDb } = makeQueueDb([
      [owner],
      [{ id: PROJ_ID, slug: "claude_code/memento", title: "memento", toolId: "claude_code", sourcePath: "/dev/memento" }],
    ]);
    const projApp = createApp({ settings: makeSettings(), db: projDb, redis: () => redis });
    const patchProj = await projApp.request(`/api/projects/${PROJ_ID}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${ownerTok}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Memento v2" }),
    });
    expect(patchProj.status).toBe(200);
    expect(redis.pipelineCalls.length).toBe(1);
    expect(redis.publishCalls.length).toBe(1);

    // learning-jobs.ts uses skillsInvalidationPrefixes (both skills:list & skills_injection)
    const learningSrc = await readFile(new URL("../src/services/scheduler/learning-jobs.ts", import.meta.url), "utf8");
    expect(learningSrc).toContain("skillsInvalidationPrefixes");
    expect(learningSrc).not.toContain("`skills:${user.id}`");
    expect(typeof runReviewSessions).toBe("function");
    expect(skillsInvalidationPrefixes(USER_ID)).toEqual([`skills:list:${USER_ID}`, `skills_injection:${USER_ID}:`]);

    // routes/devices.ts uses single-pipeline cacheDeletePrefixes
    const devicesSrc = await readFile(new URL("../src/routes/devices.ts", import.meta.url), "utf8");
    expect(devicesSrc).toContain("cacheDeletePrefixes(deps.redis(), deviceInvalidationPrefixes(userId))");
    expect(projectConvPrefix(USER_ID, PROJ_ID)).toBe(`project:conv:v3:${USER_ID}:${PROJ_ID}:`);
    expect(projectBlueprintPrefix(USER_ID, PROJ_ID)).toBe(`project:blueprint:${USER_ID}:${PROJ_ID}:`);
  });
});

// ============================================================================
// 5. [P1] Async reconcileProjectDocuments, bulk updates, no TOAST ilike, bounded timeline
// ============================================================================
describe("Item 5 [P1]: Async reconcileProjectDocuments, bulk updates & bounded getProjectTimelineData", () => {
  it("getProjectConversationsData schedules reconcileProjectDocuments via cluster.spawn without blocking response", async () => {
    const spawnSpy = vi.spyOn(cluster, "spawn").mockImplementation(() => {});
    const owner = makeUser({ role: "owner" });
    const nowIso = new Date().toISOString();
    const { db } = makeQueueDb([
      [{ id: PROJ_ID, slug: "claude_code/memento", title: "memento", toolId: "claude_code", sourcePath: "/dev/memento", visibility: "private", createdAt: nowIso, updatedAt: nowIso }], // project
      [], // allConvs
      [], // deviceIndex -> machines
      [], // resolveCodebaseBlueprint -> documents
      [], // artifacts -> plans
    ]);
    const res = (await getProjectConversationsData(
      { db, settings: makeSettings(), redis: () => null },
      owner,
      PROJ_ID,
      {},
    )) as { total_sessions: number };
    expect(res.total_sessions).toBe(0);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it("reconcileProjectDocuments batches adopted UPDATEs into <=2 ANY() statements and avoids ilike(documents.content, ...)", async () => {
    const nowIso = new Date().toISOString();
    const docA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const docB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const docC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const docD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4";
    const existParentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

    const { db, captured } = makeQueueDb(
      [
        [], // fragRows
        [
          { id: docA, machineId: MACH_ID, metadata: { session_id: "sid-1" } },
          { id: docB, machineId: MACH_ID, metadata: { session_id: "sid-2" } },
          { id: docC, machineId: null, metadata: { session_id: "sid-3" } },
          { id: docD, machineId: null, metadata: { session_id: "sid-4" } },
        ], // docsToAdopt (2 with machineId, 2 without)
        [
          {
            id: "sub-1",
            relativePath: "projects/memento/sess-exist/subagents/agent-1.jsonl",
            title: "sub1",
            machineId: MACH_ID,
            syncedAt: nowIso,
            sourceModifiedAt: nowIso,
          },
          {
            id: "sub-2",
            relativePath: "projects/memento/sess-missing-12345678/subagents/agent-2.jsonl",
            title: "Good Sub Title",
            machineId: MACH_ID,
            syncedAt: nowIso,
            sourceModifiedAt: nowIso,
          },
        ], // subRows
        [
          { id: existParentId, relativePath: "projects/memento/sess-exist.jsonl", projectId: "other-proj" },
        ], // batched inArray(relativePath, parentBases)
        [], // memByMeta (metadata->>'session_id' = ANY(...))
      ],
      [
        [{ sid: "sess-missing-12345678", title: "Memory Resolved Title" }], // document_search LATERAL fallback
      ],
    );

    const project = {
      id: PROJ_ID,
      slug: "claude_code/memento",
      title: "memento",
      toolId: "claude_code",
      sourcePath: "/dev/memento",
      visibility: "private",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const adopted = await reconcileProjectDocuments(db, project, MACH_ID, true);
    expect(adopted).toBe(6); // 4 adopted + 1 re-attached parent + 1 materialized synthetic parent

    // First 2 updates are bulk ANY() for with/without machineId (NOT 4 separate per-doc updates!)
    expect(captured.updates[0]!.where?.sql).toContain("= ANY(");
    expect(captured.updates[0]!.set).toEqual({ projectId: PROJ_ID });
    expect(captured.updates[1]!.where?.sql).toContain("= ANY(");
    expect(captured.updates[1]!.set).toEqual({ projectId: PROJ_ID, machineId: MACH_ID });

    // No TOAST ilike(documents.content, ...) anywhere in captured SQL or source
    for (const w of captured.wheres) {
      expect(w.sql.toLowerCase()).not.toContain('"documents"."content" ilike');
    }
    const maintSrc = await readFile(new URL("../src/services/project-maintenance.ts", import.meta.url), "utf8");
    expect(maintSrc).not.toContain("ilike(documents.content");

    // Batched synthetic parent insert used resolved memory title
    expect(captured.inserts).toHaveLength(1);
    const insertedRows = captured.inserts[0] as { title: string }[];
    expect(insertedRows[0]!.title).toBe("Memory Resolved Title");
  });

  it("getProjectTimelineData applies explicit SQL LIMIT (PROJECT_TIMELINE_MAX_DOCS)", async () => {
    const owner = makeUser({ role: "owner" });
    const { db, captured } = makeQueueDb([
      [{ id: PROJ_ID, slug: "claude_code/memento", title: "memento", toolId: "claude_code", sourcePath: "/dev/memento" }],
      [{ id: "claude_code", displayName: "Claude Code", icon: null }],
      [], // allRows
    ]);
    await getProjectTimelineData({ db, settings: makeSettings(), redis: () => null }, owner, PROJ_ID, {
      offset: 0,
      limit: 50,
      category: null,
      order: "desc",
    });
    expect(captured.limits).toContain(PROJECT_TIMELINE_MAX_DOCS);
  });
});

// ============================================================================
// 6. [P1] GET /api/documents/:docId slicing & GET /api/tasks/batch
// ============================================================================
describe("Item 6 [P1]: Document server-side slicing & GET /api/tasks/batch", () => {
  it("GET /api/documents/:docId supports offset_chars & max_chars via SQL substring, merges pending deltas when present, and keeps backward compat", async () => {
    const owner = makeUser({ role: "owner" });
    const tok = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const nowIso = new Date().toISOString();

    // 1) Sliced read without pending deltas uses SQL substring + char_length
    const { db: sliceDb, captured: sliceCap } = makeQueueDb([
      [owner],
      [
        {
          id: DOC_ID,
          toolId: "claude_code",
          projectId: PROJ_ID,
          machineId: MACH_ID,
          relativePath: "notes/big.md",
          category: "note",
          contentType: "markdown",
          title: "Big Doc",
          contentHash: "h1",
          fileSizeBytes: 100,
          aiSummary: null,
          visibility: "private",
          syncedAt: nowIso,
          sourceModifiedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          metadata: {},
          totalChars: 26,
          content: "fghijklmno",
          hasPending: false,
        },
      ],
    ]);
    const sliceApp = createApp({ settings: makeSettings(), db: sliceDb, redis: () => null });
    const r1 = await sliceApp.request(`/api/documents/${DOC_ID}?offset_chars=5&max_chars=10`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as Record<string, unknown>;
    expect(b1.content).toBe("fghijklmno");
    expect(b1.total_chars).toBe(26);
    expect(b1.offset_chars).toBe(5);
    expect(b1.truncated).toBe(true);
    // Verify SQL projection used substring & char_length rather than raw content column
    const docSel = sliceCap.selectCols[1]!;
    expect(compileSql(docSel.content).sql.toLowerCase()).toContain("substring(");
    expect(compileSql(docSel.totalChars).sql.toLowerCase()).toContain("char_length(");

    // 2) Backward compatible when params are omitted (always includes total_chars)
    const { db: fullDb } = makeQueueDb([
      [owner],
      [
        {
          id: DOC_ID,
          toolId: "claude_code",
          projectId: PROJ_ID,
          machineId: MACH_ID,
          relativePath: "notes/small.md",
          category: "note",
          contentType: "markdown",
          title: "Small Doc",
          contentHash: "h2",
          fileSizeBytes: 11,
          aiSummary: null,
          visibility: "private",
          syncedAt: nowIso,
          sourceModifiedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          metadata: {},
          content: "hello world",
        },
      ],
    ]);
    const fullApp = createApp({ settings: makeSettings(), db: fullDb, redis: () => null });
    const r2 = await fullApp.request(`/api/documents/${DOC_ID}`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as Record<string, unknown>;
    expect(b2.content).toBe("hello world");
    expect(b2.total_chars).toBe(11);
    expect("truncated" in b2).toBe(false);

    // 3) Conversation doc with hasPending=true merges pending deltas and slices cleanly
    const { db: pendDb } = makeQueueDb([
      [owner],
      [
        {
          id: DOC_ID,
          toolId: "claude_code",
          projectId: PROJ_ID,
          machineId: MACH_ID,
          relativePath: "conv/big.jsonl",
          category: "conversation",
          contentType: "jsonl",
          title: "Staged Conv",
          contentHash: "h3",
          fileSizeBytes: 50,
          aiSummary: null,
          visibility: "private",
          syncedAt: nowIso,
          sourceModifiedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          metadata: {},
          totalChars: 5,
          content: "line1",
          hasPending: true,
        },
      ],
      [{ content: "line1" }], // full content fetch
      [{ id: 1n, len: 5 }], // pendingSizes (skipHint=true skips bootstrap query)
      [{ id: 1n, content: "line2" }], // pending delta fetch
    ]);
    const pendApp = createApp({ settings: makeSettings(), db: pendDb, redis: () => null });
    const r3 = await pendApp.request(`/api/documents/${DOC_ID}?offset_chars=6&max_chars=5`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(r3.status).toBe(200);
    const b3 = (await r3.json()) as Record<string, unknown>;
    // Merged string is "line1\nline2" (length 11); slice(6, 11) === "line2" -> truncated=false
    expect(b3.content).toBe("line2");
    expect(b3.total_chars).toBe(11);
    expect(b3.offset_chars).toBe(6);
    expect(b3.truncated).toBe(false);

    // 4) Validation bounds (offset_chars < 0, max_chars = 0 or > 500000 -> 422)
    const { db: valDb } = makeQueueDb([[owner]]);
    const valApp = createApp({ settings: makeSettings(), db: valDb, redis: () => null });
    expect((await valApp.request(`/api/documents/${DOC_ID}?offset_chars=-1`, { headers: { authorization: `Bearer ${tok}` } })).status).toBe(422);
    expect((await valApp.request(`/api/documents/${DOC_ID}?max_chars=0`, { headers: { authorization: `Bearer ${tok}` } })).status).toBe(422);
    expect((await valApp.request(`/api/documents/${DOC_ID}?max_chars=500001`, { headers: { authorization: `Bearer ${tok}` } })).status).toBe(422);
  });

  it("GET /api/tasks/batch resolves before /:task_id, enforces user ownership, reports missing/invalid IDs, and caps at 50", async () => {
    const member = makeUser({ role: "member" });
    const tok = await createAccessToken(member.id, member.role, SECRET, 60);
    const nowIso = new Date().toISOString();

    const taskRow = (id: string, userId: string) => ({
      id,
      deviceId: "dev-hash-1",
      machineId: MACH_ID,
      userId,
      action: "agent",
      payload: { prompt: "hello" },
      status: "succeeded",
      exitCode: 0,
      stdout: "done",
      stderr: null,
      error: null,
      alerts: [],
      events: [{ kind: "text", text: "hi" }],
      sessionId: "sess-1",
      timeoutSeconds: 600,
      createdAt: nowIso,
      dispatchedAt: nowIso,
      finishedAt: nowIso,
    });

    // Empty ids -> 200 empty response (proves /batch matched before /:task_id)
    const { db: emptyDb } = makeQueueDb([[member]]);
    const emptyApp = createApp({ settings: makeSettings(), db: emptyDb, redis: () => null });
    const rEmpty = await emptyApp.request("/api/tasks/batch?ids=", { headers: { authorization: `Bearer ${tok}` } });
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({ tasks: {}, missing: [] });

    // Batch with valid owned task, unauthorized/nonexistent task, and invalid ID string
    const { db: batchDb, captured } = makeQueueDb([
      [member],
      [taskRow(TASK_1, USER_ID)], // DB returns only user's own task due to userId filter
    ]);
    const batchApp = createApp({ settings: makeSettings(), db: batchDb, redis: () => null });
    const rBatch = await batchApp.request(`/api/tasks/batch?ids=${TASK_1},${TASK_2},not-a-uuid`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(rBatch.status).toBe(200);
    const body = (await rBatch.json()) as { tasks: Record<string, Record<string, unknown>>; missing: string[] };
    expect(Object.keys(body.tasks)).toEqual([TASK_1]);
    expect(body.tasks[TASK_1]).toMatchObject({
      id: TASK_1,
      device_id: "dev-hash-1",
      action: "agent",
      status: "succeeded",
      stdout: "done",
      session_id: "sess-1",
    });
    expect(body.missing).toEqual([TASK_2, "not-a-uuid"]);
    // Verify SQL where clause enforced user_id scoping for non-admin member
    const taskWhere = captured.wheres[1]!;
    expect(taskWhere.sql).toContain("user_id");
    expect(taskWhere.params).toContain(USER_ID);
    expect(taskWhere.params).not.toContain("not-a-uuid");

    // > 50 IDs rejected with 400
    const fiftyOne = Array.from({ length: 51 }, (_, i) => `55555555-5555-4555-8555-${String(i).padStart(12, "0")}`).join(",");
    const { db: capDb } = makeQueueDb([[member]]);
    const capApp = createApp({ settings: makeSettings(), db: capDb, redis: () => null });
    const rTooMany = await capApp.request(`/api/tasks/batch?ids=${fiftyOne}`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(rTooMany.status).toBe(400);
    expect(TASK_3).toBeTruthy();
    expect(OTHER_USER_ID).toBeTruthy();
  });
});

// ============================================================================
// 7. [P2] Dashboard 2-stage aggregation, loadRemoteRunsForUser dedup/pipeline,
//         fetchPitfalls projection/limit, userFromToken L1 cache
// ============================================================================
describe("Item 7 [P2]: Read-path aggregation & hot-path micro-optimizations", () => {
  it("GET /api/dashboard eliminates redundant dailyRows & todayAgg queries and accurately aggregates in memory", async () => {
    const owner = makeUser({ role: "owner" });
    const tok = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const nowIso = new Date().toISOString();

    const { db, captured } = makeQueueDb([
      [owner], // auth
      // Stage 1 (7 parallel queries):
      [
        { id: "claude_code", displayName: "Claude Code", totalFiles: 10, lastSyncAt: nowIso },
        { id: "codex", displayName: "Codex", totalFiles: 5, lastSyncAt: nowIso },
      ], // 1. toolRecords
      [
        { toolId: "claude_code", category: "conversation", n: 6 },
        { toolId: "claude_code", category: "note", n: 4 },
        { toolId: "codex", category: "conversation", n: 5 },
      ], // 2. catAggRows
      [
        { toolId: "claude_code", total: 4, conversations: 3 },
        { toolId: "codex", total: 2, conversations: 1 },
      ], // 3. merged todayByToolRows
      [
        { id: DOC_ID, toolId: "claude_code", title: "Recent Chat", syncedAt: nowIso, projectId: PROJ_ID, fileSizeBytes: 100, projectTitle: "memento" },
      ], // 4. convosRows
      [
        { toolId: "claude_code", day: "2026-12-22", n: 3 },
        { toolId: "codex", day: "2026-12-22", n: 2 },
        { toolId: "claude_code", day: "2026-12-23", n: 4 },
      ], // 5. toolDailyRows (daily derived in memory!)
      [
        { id: MACH_ID, collectorTokenHash: "dev-1", name: "Mac", lastHeartbeat: nowIso, collectorVersion: "1.0.0" },
      ], // 6. machineRows
      [{ totalDocs: 15, totalProjects: 3 }], // 7. totalAgg
      // Stage 2 (2 parallel queries):
      [{ docId: DOC_ID, n: 12 }], // 8. msgRows
      [{ machineId: MACH_ID, n: 15 }], // 9. devRows
    ]);

    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const res = await app.request("/api/dashboard?tz_offset=-480", {
      headers: { authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      daily: { date: string; count: number }[];
      tool_daily: Record<string, { date: string; count: number }[]>;
      stats: { today_total: number; today_conversations: number; total_documents: number; total_projects: number };
      recent_conversations: { id: string; message_count: number }[];
      devices: { id: string; total_files: number }[];
    };

    // 1 auth + 7 stage-1 + 2 stage-2 = 10 total selects (down from 12!)
    expect(captured.selectCols).toHaveLength(10);
    expect(body.daily).toEqual([
      { date: "2026-12-22", count: 5 },
      { date: "2026-12-23", count: 4 },
    ]);
    expect(body.tool_daily.claude_code).toEqual([
      { date: "2026-12-22", count: 3 },
      { date: "2026-12-23", count: 4 },
    ]);
    expect(body.stats.today_total).toBe(6);
    expect(body.stats.today_conversations).toBe(4);
    expect(body.stats.total_documents).toBe(15);
    expect(body.stats.total_projects).toBe(3);
    expect(body.recent_conversations[0]!.message_count).toBe(12);
    expect(body.devices[0]!.total_files).toBe(15);
  });

  it("loadRemoteRunsForUser deduplicates isAlive() per unique podId concurrently and pipelines K_HANDOVER checks", async () => {
    const metas: Record<string, Record<string, string>> = {
      r1: { conv: "c1", user_id: USER_ID, pod: "pod-dead", summary: JSON.stringify({ run_id: "r1", conversation_id: "c1", done: false, started_at: 1 }) },
      r2: { conv: "c2", user_id: USER_ID, pod: "pod-dead", summary: JSON.stringify({ run_id: "r2", conversation_id: "c2", done: false, started_at: 2 }) },
      r3: { conv: "c3", user_id: USER_ID, pod: "pod-dead", summary: JSON.stringify({ run_id: "r3", conversation_id: "c3", done: false, started_at: 3 }) },
      r4: { conv: "c4", user_id: USER_ID, pod: "pod-alive", summary: JSON.stringify({ run_id: "r4", conversation_id: "c4", done: false, started_at: 4 }) },
    };
    const handoverExists = new Set<string>([K_HANDOVER + "r2"]);
    let existsPipelines = 0;
    let directExistsCalls = 0;

    const fakeRedis = {
      zrange: async (k: string) => (k === K_USER + USER_ID ? ["r1", "r2", "r3", "r4"] : []),
      zrem: async () => 0,
      exists: async () => {
        directExistsCalls++;
        return 0;
      },
      pipeline: () => {
        const ops: { kind: "hgetall" | "exists"; key: string }[] = [];
        const pipe = {
          hgetall: (key: string) => {
            ops.push({ kind: "hgetall", key });
            return pipe;
          },
          exists: (key: string) => {
            ops.push({ kind: "exists", key });
            return pipe;
          },
          exec: async () => {
            if (ops.some((o) => o.kind === "exists")) existsPipelines++;
            return ops.map((o) => {
              if (o.kind === "hgetall") {
                const id = o.key.slice(K_META.length);
                return [null, metas[id] ?? {}];
              }
              return [null, handoverExists.has(o.key) ? 1 : 0];
            });
          },
        };
        return pipe;
      },
    } as unknown as Redis;

    const probedPods: string[] = [];
    const remotes = await loadRemoteRunsForUser(
      fakeRedis,
      USER_ID,
      () => false,
      (id, rec) => new RemoteRun(id, rec),
      async (rem) => {
        probedPods.push(rem.podId);
        return rem.podId === "pod-alive";
      },
    );

    // 4 active runs on 2 unique pods -> ONLY 2 isAlive() probes!
    expect(probedPods.sort()).toEqual(["pod-alive", "pod-dead"]);
    // All 3 dead runs' K_HANDOVER checks batched into 1 pipeline (zero serial r.exists calls)
    expect(existsPipelines).toBe(1);
    expect(directExistsCalls).toBe(0);

    const byId = new Map(remotes.map((r) => [r.runId, r]));
    expect(byId.get("r1")!.lost).toBe(true);
    expect(byId.get("r1")!.summary().done).toBe(true);
    expect(byId.get("r1")!.summary().step_type).toBe("error");
    expect(byId.get("r2")!.lost).toBe(false);
    expect(byId.get("r2")!.done).toBe(false);
    expect(byId.get("r2")!.summary().current_step).toBe(HANDING_OVER_STEP);
    expect(byId.get("r3")!.lost).toBe(true);
    expect(byId.get("r3")!.summary().done).toBe(true);
    expect(byId.get("r4")!.lost).toBe(false);
    expect(byId.get("r4")!.summary().done).toBe(false); // pod-alive
  });

  it("fetchPitfalls omits embedding column when !hasVec, includes it when hasVec, and enforces LIMIT 300", async () => {
    const { db: dbNoVec, captured: capNoVec } = makeQueueDb([[]]);
    await fetchPitfalls(dbNoVec, null, { id: USER_ID }, ["deploy"], 4, "memento");
    expect(capNoVec.selectCols[0]).toBeDefined();
    expect("embedding" in capNoVec.selectCols[0]!).toBe(false);
    expect(capNoVec.limits).toContain(300);

    const { db: dbWithVec, captured: capWithVec } = makeQueueDb([[]]);
    await fetchPitfalls(dbWithVec, null, { id: USER_ID }, ["deploy"], 4, "memento", {
      queryVector: [1, 0, 0, 0],
    });
    expect("embedding" in capWithVec.selectCols[0]!).toBe(true);
    expect(capWithVec.limits).toContain(300);
  });

  it("userFromToken caches active users in L1 for 10s, invalidates immediately on settings mutation, token revocation, and TTL expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
    const userState = { current: makeUser({ name: "Initial Name", proactiveSettings: { enabled: false } }) };
    let dbSelectCount = 0;

    const db = {
      select: () => {
        dbSelectCount++;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          limit: () => Promise.resolve([userState.current]),
          then: (res: (v: unknown) => unknown) => Promise.resolve([userState.current]).then(res),
        };
        return chain;
      },
      update: () => ({
        set: (patch: Record<string, unknown>) => {
          userState.current = { ...userState.current, ...patch };
          const chain: Record<string, unknown> = {
            where: () => chain,
            returning: () => Promise.resolve([userState.current]),
            then: (res: (v: unknown) => unknown) => Promise.resolve([userState.current]).then(res),
          };
          return chain;
        },
      }),
    } as unknown as Db;

    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const tok = await createAccessToken(USER_ID, "member", SECRET, 60);
    const auth = { authorization: `Bearer ${tok}`, "content-type": "application/json" };

    // 1st request -> DB miss (1 DB query)
    const r1 = await app.request("/api/proactive/settings", { headers: auth });
    expect(r1.status).toBe(200);
    expect(dbSelectCount).toBe(1);

    // 2nd request within 10s -> L1 cache hit (0 additional DB queries!)
    const r2 = await app.request("/api/proactive/settings", { headers: auth });
    expect(r2.status).toBe(200);
    expect(dbSelectCount).toBe(1);

    // Settings mutation via PUT /api/proactive/settings calls invalidateUserCache -> next read hits DB & sees new value
    const rMut = await app.request("/api/proactive/settings", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ enabled: true }),
    });
    expect(rMut.status).toBe(200);

    const r3 = await app.request("/api/proactive/settings", { headers: auth });
    expect(r3.status).toBe(200);
    expect((await r3.json()) as Record<string, unknown>).toMatchObject({ enabled: true });
    expect(dbSelectCount).toBe(2);

    // Explicit invalidateUserCache busts immediately
    invalidateUserCache(USER_ID);
    const r4 = await app.request("/api/proactive/settings", { headers: auth });
    expect(r4.status).toBe(200);
    expect(dbSelectCount).toBe(3);

    // TTL expiration (> AUTH_USER_CACHE_TTL_MS) re-fetches from DB
    vi.advanceTimersByTime(AUTH_USER_CACHE_TTL_MS + 50);
    const r5 = await app.request("/api/proactive/settings", { headers: auth });
    expect(r5.status).toBe(200);
    expect(dbSelectCount).toBe(4);

    // Token revocation immediately rejects old token even while cached
    noteTokenVersionBump(USER_ID, 2);
    const rRevoked = await app.request("/api/proactive/settings", { headers: auth });
    expect(rRevoked.status).toBe(401);
  });
});
