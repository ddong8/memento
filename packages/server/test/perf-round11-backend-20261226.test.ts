// Round 11 Backend Performance Optimization tests (2026-12-26):
// 1) GET /api/studio/compute/account bounded SWR cache + single-flight dedup + ?fresh=1/?refresh=1
//    + multi-user / multi-base isolation + non-200/error no-cache + mutation & helper invalidation
// 2) mind-resonance/retrieval.ts unified loadActiveUserMemoriesWithEmbeddings(db, userId)
//    eliminating duplicate active user_memories queries & 1024-dim vector deserialization per activation,
//    per-(db, userId) 60s bounded LRU (256 users), shallow-copy mutation safety, & write-path invalidations
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { userMemories, userProfiles } from "../src/db/pulled/schema";
import { resetServerDiagForTests } from "../src/diag-log";
import {
  clearStudioComputeAccountCacheForTests,
  COMPUTE_ACCOUNT_CACHE_MAX,
  COMPUTE_ACCOUNT_CACHE_TTL_MS,
  COMPUTE_ACCOUNT_STALE_TTL_MS,
  getComputeAccountCacheSizeForTests,
  invalidateStudioComputeAccountCache,
} from "../src/routes/studio";
import { recordMemoryFeedback } from "../src/services/guidance-service";
import { sweepDormant } from "../src/services/memory-lifecycle";
import {
  ACTIVE_USER_MEMORIES_L1_MAX_USERS,
  ACTIVE_USER_MEMORIES_L1_TTL_MS,
  clearGraphEntityCacheForTests,
  fetchGraphEntities,
  fetchPitfalls,
  fetchScopedAndGeneralRules,
  getActiveUserMemoriesCacheSizeForTests,
  invalidateActiveUserMemoriesCache,
  invalidateGraphEntityCache,
  loadActiveUserMemoriesWithEmbeddings,
  type ActiveUserMemoryRow,
} from "../src/services/mind-resonance/retrieval";
import { DEFAULT_DOMAIN_SCENARIOS } from "../src/services/mind-resonance/scenarios";

const SECRET = "perf-round11-backend-20261226-secret-key-at-least-32-chars!!";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const REPO_ROOT = resolve(__dirname, "../../..");

const pgDialect = new PgDialect();

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  if (!expr || typeof expr !== "object") return { sql: "", params: [] };
  try {
    return pgDialect.sqlToQuery(expr as SQL);
  } catch {
    return { sql: "", params: [] };
  }
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "perf-r11-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit-a.local:8090",
    ...extra,
  });
}

function makeUser(over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: USER_A,
    email: "perf-r11@example.com",
    name: "PerfR11User",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: "x",
    collectorToken: "col-perf-r11-tok",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {
      studio: { installed: true, enabled: true, config: { use_server_default: true } },
    },
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function makeStudioApp(
  usersById: Record<string, ReturnType<typeof makeUser>>,
  extraSettings: Record<string, string | undefined> = {},
) {
  const settings = makeSettings(extraSettings);
  const db = {
    select: () => {
      let userId = USER_A;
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

beforeEach(() => {
  vi.restoreAllMocks();
  clearStudioComputeAccountCacheForTests();
  clearTokenVersionCacheForTests();
  l1ClearForTests();
  resetServerDiagForTests();
  invalidateActiveUserMemoriesCache();
  clearGraphEntityCacheForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearStudioComputeAccountCacheForTests();
  invalidateActiveUserMemoriesCache();
  clearGraphEntityCacheForTests();
});

// ============================================================================
// Task 1: GET /api/studio/compute/account SWR cache, dedup, ?fresh=1, isolation & invalidation
// ============================================================================
describe("Round 11 Task 1: GET /api/studio/compute/account SWR cache & invalidation", () => {
  it("preserves all BUSINESS_BLUEPRINT.md anchors in studio.ts and raises bounded max to 128", () => {
    const src = readFileSync(resolve(REPO_ROOT, "packages/server/src/routes/studio.ts"), "utf8");
    for (const anchor of [
      "studioRoutes",
      "publicAssetHeaders",
      "requireAgentDevice",
      "requireMediaUser",
      "currentUserOrCollector",
      "resolveStudioConnection(",
    ]) {
      expect(src).toContain(anchor);
    }
    expect(COMPUTE_ACCOUNT_CACHE_MAX).toBe(128);
  });

  it("handles fresh hit, stale-while-revalidate background refresh (including safe error swallowing), single-flight dedup, and ?fresh=1 / ?refresh=1 bypass", async () => {
    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const user = makeUser({ id: USER_A });
    const app = makeStudioApp({ [USER_A]: user });
    const jwt = await createAccessToken(USER_A, user.role, SECRET, 120, "HS256", { tokenVersion: 1 });
    const headers = { Authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    let upstreamCalls = 0;
    let releaseFirst!: (r: Response) => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((res) => {
      markFirstStarted = res;
    });
    let releaseBg!: (r: Response) => void;
    let markBgStarted!: () => void;
    let bgStarted = new Promise<void>((res) => {
      markBgStarted = res;
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      upstreamCalls++;
      if (upstreamCalls === 1) {
        markFirstStarted();
        return new Promise<Response>((res) => {
          releaseFirst = res;
        });
      }
      if (upstreamCalls === 2) {
        markBgStarted();
        return new Promise<Response>((res) => {
          releaseBg = res;
        });
      }
      if (upstreamCalls === 3) {
        return Promise.resolve(new Response(JSON.stringify({ detail: "bg timeout" }), { status: 503 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ balance: 80 + upstreamCalls, seq: upstreamCalls }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });

    // 1) Cold-miss single-flight dedup: 3 concurrent GETs issue only 1 upstream call
    const p1 = app.request("/api/studio/compute/account", { headers });
    await firstStarted;
    const p2 = app.request("/api/studio/compute/account", { headers });
    const p3 = app.request("/api/studio/compute/account?refresh=0", { headers });
    await new Promise((r) => setTimeout(r, 15));
    expect(upstreamCalls).toBe(1);

    releaseFirst(
      new Response(JSON.stringify({ balance: 120, seq: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(await r1.json()).toEqual({ balance: 120, seq: 1 });
    expect(await r2.json()).toEqual({ balance: 120, seq: 1 });
    expect(await r3.json()).toEqual({ balance: 120, seq: 1 });
    expect(upstreamCalls).toBe(1);

    // 2) Fresh hit returns immediately with 0 upstream calls
    fakeNow += Math.floor(COMPUTE_ACCOUNT_CACHE_TTL_MS / 2);
    const rFresh = await app.request("/api/studio/compute/account", { headers });
    expect(rFresh.status).toBe(200);
    expect(await rFresh.json()).toEqual({ balance: 120, seq: 1 });
    expect(upstreamCalls).toBe(1);

    // 3) Stale hit serves stale immediately & triggers 1 coalesced background refresh
    fakeNow += COMPUTE_ACCOUNT_CACHE_TTL_MS;
    const rStale1 = await app.request("/api/studio/compute/account", { headers });
    expect(rStale1.status).toBe(200);
    expect(await rStale1.json()).toEqual({ balance: 120, seq: 1 });
    await bgStarted;

    // Second request while bg refresh is running still gets stale immediately without second upstream call
    const rStale2 = await app.request("/api/studio/compute/account", { headers });
    expect(await rStale2.json()).toEqual({ balance: 120, seq: 1 });
    expect(upstreamCalls).toBe(2);

    releaseBg(
      new Response(JSON.stringify({ balance: 115, seq: 2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));

    const rAfterBg = await app.request("/api/studio/compute/account", { headers });
    expect(await rAfterBg.json()).toEqual({ balance: 115, seq: 2 });
    expect(upstreamCalls).toBe(2);

    // 4) SWR background refresh error is swallowed cleanly and preserves stale entry
    fakeNow += COMPUTE_ACCOUNT_CACHE_TTL_MS + 1000;
    const rStaleWithFailingBg = await app.request("/api/studio/compute/account", { headers });
    expect(rStaleWithFailingBg.status).toBe(200);
    expect(await rStaleWithFailingBg.json()).toEqual({ balance: 115, seq: 2 });
    await new Promise((r) => setTimeout(r, 15));
    expect(upstreamCalls).toBe(3);

    // 5) ?fresh=1 forces bypass & refreshes cached entry
    const rForceFresh = await app.request("/api/studio/compute/account?fresh=1", { headers });
    expect(rForceFresh.status).toBe(200);
    expect(await rForceFresh.json()).toEqual({ balance: 84, seq: 4 });
    expect(upstreamCalls).toBe(4);

    // Subsequent normal request hits the newly refreshed cache (0 new upstream calls)
    const rHitAfterFresh = await app.request("/api/studio/compute/account", { headers });
    expect(await rHitAfterFresh.json()).toEqual({ balance: 84, seq: 4 });
    expect(upstreamCalls).toBe(4);

    // 6) ?refresh=1 also forces bypass & updates cached entry
    const rForceRefresh = await app.request("/api/studio/compute/account?refresh=1", { headers });
    expect(rForceRefresh.status).toBe(200);
    expect(await rForceRefresh.json()).toEqual({ balance: 85, seq: 5 });
    expect(upstreamCalls).toBe(5);

    // Confirm upstream received refresh=true for both ?fresh=1 and ?refresh=1
    const lastUrl = String(fetchSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(lastUrl).toContain("refresh=true");

    // Reset unused promise placeholder cleanly
    bgStarted = Promise.resolve();
    await bgStarted;
  });

  it("never caches upstream errors (500/503) or non-200 responses (e.g., 202/204)", async () => {
    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const user = makeUser({ id: USER_A });
    const app = makeStudioApp({ [USER_A]: user });
    const jwt = await createAccessToken(USER_A, user.role, SECRET, 120, "HS256", { tokenVersion: 1 });
    const headers = { Authorization: `Bearer ${jwt}` };

    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ detail: "boom" }), { status: 500 });
      if (calls === 2) return new Response(JSON.stringify({ queued: true }), { status: 202 });
      if (calls === 3) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ ok: true, balance: 77 }), { status: 200 });
    });

    const e1 = await app.request("/api/studio/compute/account", { headers });
    expect(e1.status).toBe(500);
    expect(getComputeAccountCacheSizeForTests()).toBe(0);

    const r202 = await app.request("/api/studio/compute/account", { headers });
    expect(r202.status).toBe(200);
    expect(getComputeAccountCacheSizeForTests()).toBe(0);

    const r204 = await app.request("/api/studio/compute/account", { headers });
    expect(r204.status).toBe(200);
    expect(getComputeAccountCacheSizeForTests()).toBe(0);

    const r200 = await app.request("/api/studio/compute/account", { headers });
    expect(r200.status).toBe(200);
    expect(await r200.json()).toEqual({ ok: true, balance: 77 });
    expect(getComputeAccountCacheSizeForTests()).toBe(1);
    expect(calls).toBe(4);

    // After stale window expires, another 503 still isn't cached
    fakeNow += COMPUTE_ACCOUNT_STALE_TTL_MS + 1000;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("err", { status: 503 }));
    const eAfter = await app.request("/api/studio/compute/account", { headers });
    expect(eAfter.status).toBe(503);
    expect(getComputeAccountCacheSizeForTests()).toBe(0);
  });

  it("enforces strict multi-user and multi-upstream-base isolation and invalidates on start/stop/extend & helper", async () => {
    const userA = makeUser({ id: USER_A });
    const userB = makeUser({ id: USER_B, email: "b@example.com" });
    const appBaseA = makeStudioApp({ [USER_A]: userA, [USER_B]: userB }, { MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit-a.local:8090" });
    const appBaseB = makeStudioApp({ [USER_A]: userA, [USER_B]: userB }, { MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit-b.local:8090" });
    const jwtA = await createAccessToken(USER_A, userA.role, SECRET, 120, "HS256", { tokenVersion: 1 });
    const jwtB = await createAccessToken(USER_B, userB.role, SECRET, 120, "HS256", { tokenVersion: 1 });
    const headersA = { Authorization: `Bearer ${jwtA}`, "content-type": "application/json" };
    const headersB = { Authorization: `Bearer ${jwtB}`, "content-type": "application/json" };

    let accountCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/studio/compute/account")) {
        accountCalls++;
        const origin = new URL(url).origin;
        return new Response(JSON.stringify({ origin, call: accountCalls }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    // User A on base A vs User B on base A vs User A on base B -> 3 completely isolated entries
    const a1 = await (await appBaseA.request("/api/studio/compute/account", { headers: headersA })).json();
    const b1 = await (await appBaseA.request("/api/studio/compute/account", { headers: headersB })).json();
    const aBaseB1 = await (await appBaseB.request("/api/studio/compute/account", { headers: headersA })).json();
    expect(a1).toEqual({ origin: "http://filmkit-a.local:8090", call: 1 });
    expect(b1).toEqual({ origin: "http://filmkit-a.local:8090", call: 2 });
    expect(aBaseB1).toEqual({ origin: "http://filmkit-b.local:8090", call: 3 });
    expect(getComputeAccountCacheSizeForTests()).toBe(3);

    // Repeating each hits its own cache entry (0 new calls)
    expect(await (await appBaseA.request("/api/studio/compute/account", { headers: headersA })).json()).toEqual(a1);
    expect(await (await appBaseA.request("/api/studio/compute/account", { headers: headersB })).json()).toEqual(b1);
    expect(await (await appBaseB.request("/api/studio/compute/account", { headers: headersA })).json()).toEqual(aBaseB1);
    expect(accountCalls).toBe(3);

    // POST /start, /stop, /extend invalidate User A on base A without touching User B
    for (const mutPath of ["/api/studio/compute/start", "/api/studio/compute/stop", "/api/studio/compute/extend"]) {
      const m = await appBaseA.request(mutPath, { method: "POST", headers: headersA, body: "{}" });
      expect(m.status).toBe(200);
      const nextA = (await (await appBaseA.request("/api/studio/compute/account", { headers: headersA })).json()) as { call: number };
      expect(nextA.call).toBe(accountCalls);
      // User B remains cached at call: 2
      expect(await (await appBaseA.request("/api/studio/compute/account", { headers: headersB })).json()).toEqual(b1);
    }

    // invalidateStudioComputeAccountCache(USER_A) clears all bases for USER_A while keeping USER_B warm
    const callsBeforeUserBust = accountCalls;
    await invalidateStudioComputeAccountCache(USER_A);
    expect(await (await appBaseA.request("/api/studio/compute/account", { headers: headersB })).json()).toEqual(b1);
    expect(accountCalls).toBe(callsBeforeUserBust);
    const aRefetchedA = (await (await appBaseA.request("/api/studio/compute/account", { headers: headersA })).json()) as { call: number };
    const aRefetchedB = (await (await appBaseB.request("/api/studio/compute/account", { headers: headersA })).json()) as { call: number };
    expect(aRefetchedA.call).toBe(callsBeforeUserBust + 1);
    expect(aRefetchedB.call).toBe(callsBeforeUserBust + 2);

    // invalidateStudioComputeAccountCache() without args clears everything
    await invalidateStudioComputeAccountCache();
    expect(getComputeAccountCacheSizeForTests()).toBe(0);
    const bRefetched = (await (await appBaseA.request("/api/studio/compute/account", { headers: headersB })).json()) as { call: number };
    expect(bRefetched.call).toBe(callsBeforeUserBust + 3);
  });
});

// ============================================================================
// Task 2: Mind Resonance unified active user_memories cache & invalidation
// ============================================================================
describe("Round 11 Task 2: mind-resonance/retrieval unified active user_memories cache", () => {
  function makeRetrievalFakeDb(opts: {
    rowsByUser?: Record<string, Array<Record<string, unknown>>>;
    profileContent?: string | null;
    delayMs?: number;
    throwOnMemorySelect?: boolean;
  }) {
    let userMemoryQueries = 0;
    let profileQueries = 0;
    const capturedCols: Array<Record<string, unknown>> = [];

    const db = {
      select: (cols?: Record<string, unknown>) => {
        let targetTable: unknown = null;
        let queryUserId = USER_A;
        const chain: Record<string, unknown> = {
          from: (tbl: unknown) => {
            targetTable = tbl;
            return chain;
          },
          where: (expr: unknown) => {
            const compiled = compileSql(expr);
            for (const p of compiled.params) {
              if (typeof p === "string" && opts.rowsByUser && p in opts.rowsByUser) {
                queryUserId = p;
              }
            }
            return chain;
          },
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            const run = async () => {
              if (targetTable === userProfiles) {
                profileQueries++;
                return opts.profileContent
                  ? [{ id: "prof-1", userId: queryUserId, status: "published", version: 1, content: opts.profileContent }]
                  : [];
              }
              if (targetTable === userMemories) {
                userMemoryQueries++;
                if (cols) capturedCols.push(cols);
                if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
                if (opts.throwOnMemorySelect) throw new Error("db_read_failed");
                const rows = opts.rowsByUser?.[queryUserId] ?? [];
                return rows.map((r) => ({ ...r }));
              }
              return [];
            };
            return run().then(res, rej);
          },
        };
        return chain;
      },
      update: () => {
        const chain: Record<string, unknown> = {
          set: () => chain,
          where: () => chain,
          returning: () => Promise.resolve([{ id: "mem-1" }]),
          then: (res: (v: unknown) => unknown) => Promise.resolve([{ id: "mem-1" }]).then(res),
        };
        return chain;
      },
      execute: async () => [{ id: "mem-dormant-1" }],
    } as unknown as Db;

    return {
      db,
      getUserMemoryQueries: () => userMemoryQueries,
      getProfileQueries: () => profileQueries,
      capturedCols,
    };
  }

  const sampleRowsUserA: Array<Record<string, unknown>> = [
    {
      id: "rule-1",
      key: "rule_no_rollback",
      category: "rule",
      content: "发布失败时禁止回滚，必须排查根因后向前修复",
      source: "correction",
      treePath: "/rule/devops",
      feedbackPos: 2,
      feedbackNeg: 0,
      embedding: "[1,0,0,0]",
    },
    {
      id: "pitfall-1",
      key: "fleet_stalled",
      category: "pitfall",
      content: "Fleet 部署卡住：代理单出口故障导致同步停滞",
      source: "auto",
      treePath: "/pitfall/memento",
      feedbackPos: 1,
      feedbackNeg: 0,
      embedding: [0.95, 0.05, 0, 0],
    },
  ];

  const sampleRowsUserB: Array<Record<string, unknown>> = [
    {
      id: "rule-b1",
      key: "rule_b_only",
      category: "rule",
      content: "租户 B 专属规则：仅限用户 B 可见",
      source: "correction",
      treePath: "/rule/b",
      feedbackPos: 1,
      feedbackNeg: 0,
      embedding: [0, 1, 0, 0],
    },
  ];

  it("coalesces concurrent rule & pitfall retrieval in a single activation into 1 user_memories DB query and serves 2nd activation with 0 queries", async () => {
    let fakeNow = Date.parse("2026-12-26T12:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const fake = makeRetrievalFakeDb({
      rowsByUser: { [USER_A]: sampleRowsUserA },
      profileContent: "## 关于我\n- 始终用中文回复\n",
      delayMs: 15,
    });
    const scenario = DEFAULT_DOMAIN_SCENARIOS[0]!;
    const queryVec = [1, 0, 0, 0];

    // Single activation runs fetchScopedAndGeneralRules & fetchPitfalls concurrently via Promise.all
    const [rulesRes, pitfallsRes] = await Promise.all([
      fetchScopedAndGeneralRules(fake.db, { id: USER_A }, ["fleet", "部署"], scenario, "memento", queryVec),
      fetchPitfalls(fake.db, null, { id: USER_A }, ["fleet", "代理单出口"], 4, "memento", { queryVector: queryVec }),
    ]);

    // Exactly 1 DB query to user_memories across BOTH retrievers in the same activation!
    expect(fake.getUserMemoryQueries()).toBe(1);
    expect(rulesRes.recalledRuleIds).toContain("rule-1");
    expect(rulesRes.generalRules.some((r) => r.includes("发布失败时禁止回滚"))).toBe(true);
    expect(pitfallsRes.map((p) => p.id)).toContain("pitfall-1");

    // Verify string embedding "[1,0,0,0]" was deserialized once into number[] and cached
    const cachedSnapshot = await loadActiveUserMemoriesWithEmbeddings(fake.db, USER_A);
    expect(fake.getUserMemoryQueries()).toBe(1);
    expect(cachedSnapshot[0]!.embedding).toEqual([1, 0, 0, 0]);

    // Shallow-copy protection: mutating returned array MUST NOT corrupt cached array
    cachedSnapshot.pop();
    cachedSnapshot.reverse();
    const cachedAgain = await loadActiveUserMemoriesWithEmbeddings(fake.db, USER_A);
    expect(cachedAgain).toHaveLength(2);
    expect(cachedAgain[0]!.id).toBe("rule-1");

    // Second activation within 60s TTL -> 0 additional user_memories DB queries
    fakeNow += ACTIVE_USER_MEMORIES_L1_TTL_MS - 5_000;
    const [rulesRes2, pitfallsRes2] = await Promise.all([
      fetchScopedAndGeneralRules(fake.db, { id: USER_A }, ["fleet", "部署"], scenario, "memento", queryVec),
      fetchPitfalls(fake.db, null, { id: USER_A }, ["fleet", "代理单出口"], 4, "memento", { queryVector: queryVec }),
    ]);
    expect(fake.getUserMemoryQueries()).toBe(1);
    expect(rulesRes2.recalledRuleIds).toContain("rule-1");
    expect(pitfallsRes2.map((p) => p.id)).toContain("pitfall-1");

    // Past 60s TTL -> refreshes from DB cleanly
    fakeNow += 10_000;
    await loadActiveUserMemoriesWithEmbeddings(fake.db, USER_A);
    expect(fake.getUserMemoryQueries()).toBe(2);
  });

  it("supports invalidateActiveUserMemoriesCache(userId) with or without db, isolates users & dbs, and triggers on feedback/lifecycle write hooks", async () => {
    const fakeDb1 = makeRetrievalFakeDb({
      rowsByUser: { [USER_A]: sampleRowsUserA, [USER_B]: sampleRowsUserB },
    });
    const fakeDb2 = makeRetrievalFakeDb({
      rowsByUser: { [USER_A]: [{ ...sampleRowsUserA[0], id: "db2-rule-1" }] },
    });

    // Warm User A & User B on db1, and User A on db2
    const aDb1 = await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_A);
    const bDb1 = await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_B);
    const aDb2 = await loadActiveUserMemoriesWithEmbeddings(fakeDb2.db, USER_A);
    expect(aDb1.map((r) => r.id)).toEqual(["rule-1", "pitfall-1"]);
    expect(bDb1.map((r) => r.id)).toEqual(["rule-b1"]);
    expect(aDb2.map((r) => r.id)).toEqual(["db2-rule-1"]);
    expect(fakeDb1.getUserMemoryQueries()).toBe(2);
    expect(fakeDb2.getUserMemoryQueries()).toBe(1);

    // invalidateActiveUserMemoriesCache(USER_A) without db busts USER_A across ALL dbs, leaving USER_B intact
    invalidateActiveUserMemoriesCache(USER_A);
    await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_B);
    expect(fakeDb1.getUserMemoryQueries()).toBe(2); // USER_B still cached!
    await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_A);
    expect(fakeDb1.getUserMemoryQueries()).toBe(3); // USER_A reloaded on db1
    await loadActiveUserMemoriesWithEmbeddings(fakeDb2.db, USER_A);
    expect(fakeDb2.getUserMemoryQueries()).toBe(2); // USER_A reloaded on db2

    // invalidateActiveUserMemoriesCache(USER_A, db1) only busts db1, leaving db2 warm
    invalidateActiveUserMemoriesCache(USER_A, fakeDb1.db);
    await loadActiveUserMemoriesWithEmbeddings(fakeDb2.db, USER_A);
    expect(fakeDb2.getUserMemoryQueries()).toBe(2); // db2 untouched
    await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_A);
    expect(fakeDb1.getUserMemoryQueries()).toBe(4); // db1 reloaded

    // Write-path hook 1: guidance-service.recordMemoryFeedback invalidates db1 cache immediately
    const fbCount = await recordMemoryFeedback(fakeDb1.db, ["rule-1"], "pos");
    expect(fbCount).toBe(1);
    await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_A);
    expect(fakeDb1.getUserMemoryQueries()).toBe(5);

    // Write-path hook 2: memory-lifecycle.sweepDormant invalidates USER_A cache when rows are updated
    const swept = await sweepDormant(fakeDb1.db, { id: USER_A });
    expect(swept).toBeGreaterThan(0);
    await loadActiveUserMemoriesWithEmbeddings(fakeDb1.db, USER_A);
    expect(fakeDb1.getUserMemoryQueries()).toBe(6);
  });

  it("enforces bounded 256-user LRU per Db, never caches DB errors, and prevents stale in-flight writeback after invalidation", async () => {
    const rowsByUser: Record<string, Array<Record<string, unknown>>> = {};
    const total = ACTIVE_USER_MEMORIES_L1_MAX_USERS + 10;
    for (let i = 0; i < total; i++) {
      const uid = `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`;
      rowsByUser[uid] = [
        {
          id: `m-${i}`,
          key: `k-${i}`,
          category: "rule",
          content: `content-${i}`,
          source: "manual",
          treePath: `/rule/${i}`,
          feedbackPos: 0,
          feedbackNeg: 0,
          embedding: null,
        } satisfies ActiveUserMemoryRow,
      ];
    }
    const fakeLru = makeRetrievalFakeDb({ rowsByUser });
    for (const uid of Object.keys(rowsByUser)) {
      await loadActiveUserMemoriesWithEmbeddings(fakeLru.db, uid);
      expect(getActiveUserMemoriesCacheSizeForTests(fakeLru.db)).toBeLessThanOrEqual(ACTIVE_USER_MEMORIES_L1_MAX_USERS);
    }
    expect(getActiveUserMemoriesCacheSizeForTests(fakeLru.db)).toBe(ACTIVE_USER_MEMORIES_L1_MAX_USERS);

    // DB error must not be cached
    const errDb = makeRetrievalFakeDb({ rowsByUser: { [USER_A]: sampleRowsUserA }, throwOnMemorySelect: true });
    await expect(loadActiveUserMemoriesWithEmbeddings(errDb.db, USER_A)).rejects.toThrow("db_read_failed");
    expect(getActiveUserMemoriesCacheSizeForTests(errDb.db)).toBe(0);

    // In-flight invalidation race: if invalidated while DB query is still running, stale result MUST NOT enter cache
    let releaseSlowQuery!: () => void;
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((r) => {
      markSlowStarted = r;
    });
    let slowCalls = 0;
    const raceDb = {
      select: () => {
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown) => {
            slowCalls++;
            if (slowCalls === 1) {
              return new Promise<void>((r) => {
                releaseSlowQuery = r;
                markSlowStarted();
              })
                .then(() => [{ ...sampleRowsUserA[0], content: "stale-v1" }])
                .then(res);
            }
            return Promise.resolve([{ ...sampleRowsUserA[0], content: "fresh-v2" }]).then(res);
          },
        };
        return chain;
      },
    } as unknown as Db;

    const pSlow = loadActiveUserMemoriesWithEmbeddings(raceDb, USER_A);
    await slowStarted;
    invalidateActiveUserMemoriesCache(USER_A, raceDb);
    releaseSlowQuery();
    const slowResult = await pSlow;
    expect(slowResult[0]!.content).toBe("stale-v1");

    // Next read MUST miss cache and see fresh-v2
    const freshResult = await loadActiveUserMemoriesWithEmbeddings(raceDb, USER_A);
    expect(freshResult[0]!.content).toBe("fresh-v2");
    expect(slowCalls).toBe(2);
  });

  it("supports per-user invalidateGraphEntityCache without breaking fetchGraphEntities L1 cache", async () => {
    let queries = 0;
    const graphDb = {
      select: () => {
        queries++;
        const chain: Record<string, unknown> = {};
        const ret = () => chain;
        for (const k of ["from", "where", "orderBy", "limit", "innerJoin", "leftJoin"]) chain[k] = ret;
        chain.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
        return chain;
      },
    } as unknown as Db;

    await fetchGraphEntities(graphDb, { id: USER_A }, ["memento", "postgres"], 4, "memento");
    await fetchGraphEntities(graphDb, { id: USER_B }, ["memento", "postgres"], 4, "memento");
    expect(queries).toBe(2);

    // Both cached
    await fetchGraphEntities(graphDb, { id: USER_A }, ["memento", "postgres"], 4, "memento");
    await fetchGraphEntities(graphDb, { id: USER_B }, ["memento", "postgres"], 4, "memento");
    expect(queries).toBe(2);

    // Invalidating USER_A only drops USER_A's cached graph entities
    invalidateGraphEntityCache(USER_A, graphDb);
    await fetchGraphEntities(graphDb, { id: USER_B }, ["memento", "postgres"], 4, "memento");
    expect(queries).toBe(2);
    await fetchGraphEntities(graphDb, { id: USER_A }, ["memento", "postgres"], 4, "memento");
    expect(queries).toBe(3);
  });
});
