// Round 13 Server Hot-Query Acceleration & tasks.ts Modularization tests (2026-12-28):
// 1) project-timeline.ts tighter perDocCap, raw-row truncation accuracy, single-session LATERAL skip,
//    WeakMap<Db> single-flight & bounded 15s/128-entry L1 cache + bustProjectCache / invalidateProjectConvL1
// 2) device-cache.ts listActiveMachinesCached(db) (15s TTL, shallow-copy safety, WeakMap isolation,
//    single-flight, instant invalidation & in-place heartbeat refresh) + devices.ts collectMetrics (60s L1)
//    & devices:stats (30s L1 + single-flight + mutation/prefix invalidation)
// 3) routes/tasks.ts slimmed < 950 lines with 100% export parity & BUSINESS_BLUEPRINT.md anchors intact
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests, type UserRow } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { cacheDeletePrefix, l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetServerDiagForTests } from "../src/diag-log";
import {
  clearDeviceMetricsCachesForTests,
  DEVICES_COLLECT_L1_TTL_MS,
  DEVICES_STATS_L1_TTL_MS,
  invalidateDeviceStatsL1,
} from "../src/routes/devices";
import { bustProjectCache, invalidateProjectConvL1 as reexportedInvalidateProjectConvL1 } from "../src/routes/projects";
import * as tasksRouteMod from "../src/routes/tasks";
import { devicesStatsPrefix, projectConvPrefix } from "../src/services/cache-keys";
import { cluster } from "../src/services/cluster";
import {
  ACTIVE_MACHINES_LIST_CACHE_TTL_MS,
  clearMachineLookupCacheForTests,
  invalidateMachineLookupCache,
  listActiveMachinesCached,
  refreshCachedMachineById,
} from "../src/services/device-cache";
import type { MachineRow } from "../src/services/device-merge";
import {
  clearProjectConversationsInflightForTests,
  computeProjectConvPerDocCap,
  getProjectConversationsData,
  getProjectConvL1SizeForTests,
  invalidateProjectConvL1,
  PROJECT_CONV_L1_MAX,
  PROJECT_CONV_L1_TTL_MS,
} from "../src/services/project-timeline";
import { clearUserMachineIdsCacheForTests } from "../src/services/visibility";

const REPO_ROOT = resolve(__dirname, "../../..");
const SECRET = "perf-round13-server-test-secret-key-at-least-32-chars!!";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const PROJ_A = "33333333-3333-4333-8333-333333333331";
const PROJ_B = "33333333-3333-4333-8333-333333333332";
const DOC_1 = "44444444-4444-4444-8444-444444444441";
const DOC_2 = "44444444-4444-4444-8444-444444444442";
const MACH_A = "55555555-5555-4555-8555-555555555551";
const MACH_B = "55555555-5555-4555-8555-555555555552";

const pgDialect = new PgDialect();

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  try {
    return pgDialect.sqlToQuery(expr as SQL);
  } catch {
    return { sql: "", params: [] };
  }
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "perf-r13-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Partial<UserRow> = {}): UserRow {
  const now = new Date().toISOString();
  return {
    id: USER_A,
    email: "r13@example.com",
    name: "Round13Owner",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: null,
    collectorToken: "tok-r13-owner",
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

function makeMachine(over: Partial<MachineRow> = {}): MachineRow {
  const now = new Date().toISOString();
  return {
    id: MACH_A,
    name: "Mac-Studio (Darwin)",
    collectorTokenHash: "dev-hash-mac-a",
    collectorVersion: "1.0.273",
    userId: USER_A,
    lastHeartbeat: now,
    createdAt: now,
    remoteExecKey: "exec-key-r13",
    profileTargets: [],
    profileTargetsOff: [],
    profileStatus: {},
    skillStatus: {},
    collectStatus: {},
    mergedInto: null,
    isArchived: false,
    archivedAt: null,
    ...over,
  };
}

function tableNameOf(tbl: unknown): string {
  if (!tbl || typeof tbl !== "object") return "";
  const sym = Object.getOwnPropertySymbols(tbl).find((s) => s.toString().includes("Name"));
  return sym ? String((tbl as Record<symbol, unknown>)[sym]) : "";
}

beforeEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearUserMachineIdsCacheForTests();
  clearMachineLookupCacheForTests();
  clearProjectConversationsInflightForTests();
  clearDeviceMetricsCachesForTests();
  resetServerDiagForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearUserMachineIdsCacheForTests();
  clearMachineLookupCacheForTests();
  clearProjectConversationsInflightForTests();
  clearDeviceMetricsCachesForTests();
  resetServerDiagForTests();
});

// ============================================================================
// Task 1: project-timeline.ts perDocCap, single-flight, bounded L1 & busting
// ============================================================================
describe("Round 13 Task 1: project-timeline.ts perDocCap, WeakMap single-flight & bounded L1 cache", () => {
  it("computes tighter dynamic perDocCap across boundary values (max=5 drops from 51 to 14)", () => {
    expect(computeProjectConvPerDocCap(0)).toBe(0);
    expect(computeProjectConvPerDocCap(-5)).toBe(0);
    expect(computeProjectConvPerDocCap(Number.NaN)).toBe(0);
    expect(computeProjectConvPerDocCap(1)).toBe(14);
    expect(computeProjectConvPerDocCap(5)).toBe(14);
    expect(computeProjectConvPerDocCap(10)).toBe(24);
    expect(computeProjectConvPerDocCap(20)).toBe(44);
    expect(computeProjectConvPerDocCap(40)).toBe(84);
    expect(computeProjectConvPerDocCap(100)).toBe(204);
  });

  it("enforces LIMIT 15 for maxMessagesPerSession=5, accurately detects truncation past injected rows, and skips full-project timestamp scan for single conversationId", async () => {
    vi.spyOn(cluster, "spawn").mockImplementation(() => {});
    const owner = makeUser({ role: "owner" });
    const settings = makeSettings();
    const nowIso = "2026-12-28T10:00:00.000Z";
    const projectRow = {
      id: PROJ_A,
      slug: "claude_code/memento",
      title: "memento",
      toolId: "claude_code",
      sourcePath: "/dev/memento",
      visibility: "private",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const convDocs = [
      {
        id: DOC_1,
        relativePath: "sessions/s1.jsonl",
        machineId: MACH_A,
        toolId: "claude_code",
        title: "Round 13 Session",
        metadata: { session_id: "sid-1", context_tokens: 1200 },
        sourceModifiedAt: nowIso,
        syncedAt: nowIso,
        fileSizeBytes: 8000,
        category: "conversation",
        contentType: "jsonl",
      },
      {
        id: DOC_2,
        relativePath: "sessions/s2.jsonl",
        machineId: MACH_A,
        toolId: "claude_code",
        title: "Another Session",
        metadata: { session_id: "sid-2", context_tokens: 800 },
        sourceModifiedAt: nowIso,
        syncedAt: nowIso,
        fileSizeBytes: 4000,
        category: "conversation",
        contentType: "jsonl",
      },
    ];

    // 15 raw rows (perDocCap + 1 = 14 + 1), where the first 2 are agent-injected user rows
    const lateralSampleRows = Array.from({ length: 15 }, (_, idx) => ({
      document_id: DOC_1,
      role: idx % 2 === 0 ? "user" : "assistant",
      content:
        idx < 2
          ? "Base directory for this skill: /Users/dev/.claude/skills/foo"
          : `real message ${idx}`,
      message_type: idx % 2 === 0 ? "user" : "assistant",
      timestamp: `2026-12-28T10:00:${String(idx).padStart(2, "0")}.000Z`,
      line_number: idx + 1,
      metadata: {},
    }));

    const executedSql: Array<{ sql: string; params: unknown[] }> = [];
    const makeConvDb = () =>
      ({
        select: () => {
          let tbl = "";
          let whereParams: unknown[] = [];
          const chain: Record<string, unknown> = {
            from: (t: unknown) => {
              tbl = tableNameOf(t);
              return chain;
            },
            where: (expr: unknown) => {
              whereParams = compileSql(expr).params;
              return chain;
            },
            orderBy: () => chain,
            limit: () => chain,
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
              if (tbl === "projects") return Promise.resolve([projectRow]).then(res, rej);
              if (tbl === "documents" && whereParams.includes("conversation")) return Promise.resolve(convDocs).then(res, rej);
              if (tbl === "machines") return Promise.resolve([makeMachine()]).then(res, rej);
              return Promise.resolve([]).then(res, rej);
            },
          };
          return chain;
        },
        execute: async (query: unknown) => {
          const compiled = compileSql(query);
          executedSql.push(compiled);
          if (compiled.sql.includes("timestamp IS NOT NULL")) {
            return [
              { did: DOC_1, ts: new Date("2026-12-28T10:05:00Z") },
              { did: DOC_2, ts: new Date("2026-12-28T09:00:00Z") },
            ];
          }
          if (compiled.sql.includes("CROSS JOIN LATERAL") && compiled.sql.includes("conversation_messages cm")) {
            return lateralSampleRows;
          }
          if (compiled.sql.includes("count(*)::int AS cnt")) {
            return [{ document_id: DOC_1, cnt: 42 }];
          }
          return [];
        },
      }) as unknown as Db;

    const db1 = makeConvDb();
    const res = (await getProjectConversationsData({ db: db1, settings, redis: () => null }, owner, PROJ_A, {
      sessionLimit: 1,
      maxMessagesPerSession: 5,
      order: "desc",
      artifacts: false,
    })) as { sessions: Array<{ message_count: number; truncated: boolean; messages: Array<{ content: string }> }> };

    const msgLateral = executedSql.find((e) => e.sql.includes("conversation_messages cm") && e.sql.includes("LIMIT"));
    expect(msgLateral).toBeDefined();
    // perDocCap(5) = 14 -> LIMIT 15 (down from 51!)
    expect(msgLateral!.params).toContain(15);
    expect(msgLateral!.params).not.toContain(51);

    // Even with 2 injected rows stripped, 5 real messages are returned and exact COUNT(*) (42) was triggered
    expect(res.sessions).toHaveLength(1);
    expect(res.sessions[0]!.messages).toHaveLength(5);
    expect(res.sessions[0]!.message_count).toBe(42);
    expect(res.sessions[0]!.truncated).toBe(true);

    // Single-session fetch (`conversationId` specified) skips the full-project timestamp LATERAL scan
    executedSql.length = 0;
    const dbSingle = makeConvDb();
    await getProjectConversationsData({ db: dbSingle, settings, redis: () => null }, owner, PROJ_A, {
      conversationId: DOC_1,
      sessionLimit: 1,
      maxMessagesPerSession: 5,
      order: "asc",
      artifacts: false,
    });
    expect(executedSql.some((e) => e.sql.includes("timestamp IS NOT NULL"))).toBe(false);
  });

  it("deduplicates concurrent misses per Db via WeakMap, caches L1 for 15s bounded at 128 entries, and invalidates via invalidateProjectConvL1 / bustProjectCache / cacheDeletePrefix", async () => {
    vi.spyOn(cluster, "spawn").mockImplementation(() => {});
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    vi.setSystemTime(baseMs);

    const owner = makeUser({ role: "owner" });
    const settings = makeSettings();

    let projectQueriesA = 0;
    let projectQueriesB = 0;
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });
    let gateFirst = true;

    const makeSlowDb = (counter: () => void, projectId: string) =>
      ({
        select: () => {
          let tbl = "";
          const chain: Record<string, unknown> = {
            from: (t: unknown) => {
              tbl = tableNameOf(t);
              return chain;
            },
            where: () => chain,
            orderBy: () => chain,
            limit: () => chain,
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
              const run = async () => {
                if (tbl === "projects") {
                  counter();
                  if (gateFirst) {
                    gateFirst = false;
                    markFirstStarted();
                    await new Promise<void>((r) => {
                      releaseFirst = r;
                    });
                  }
                  return [
                    {
                      id: projectId,
                      slug: `claude_code/${projectId}`,
                      title: `Project-${projectId.slice(-1)}`,
                      toolId: "claude_code",
                      sourcePath: "/dev/demo",
                      visibility: "private",
                      createdAt: new Date(baseMs).toISOString(),
                      updatedAt: new Date(baseMs).toISOString(),
                    },
                  ];
                }
                return [];
              };
              return run().then(res, rej);
            },
          };
          return chain;
        },
        execute: async () => [],
      }) as unknown as Db;

    const dbA = makeSlowDb(() => {
      projectQueriesA++;
    }, PROJ_A);
    const dbB = makeSlowDb(() => {
      projectQueriesB++;
    }, PROJ_A);

    // 1) 3 concurrent requests on dbA coalesce into 1 DB query
    const p1 = getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    await firstStarted;
    const p2 = getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    const p3 = getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesA).toBe(1);
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(projectQueriesA).toBe(1);

    // 2) Separate Db instance is strictly isolated via WeakMap (does not read dbA's L1)
    await getProjectConversationsData({ db: dbB, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesB).toBe(1);

    // 3) Warm L1 hit within 15s issues 0 DB queries
    vi.setSystemTime(baseMs + PROJECT_CONV_L1_TTL_MS - 1_000);
    await getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesA).toBe(1);

    // 4) Past 15s TTL -> refreshes from DB
    vi.setSystemTime(baseMs + PROJECT_CONV_L1_TTL_MS + 1_000);
    await getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesA).toBe(2);

    // 5) invalidateProjectConvL1(PROJ_A) busts PROJ_A without touching PROJ_B
    const dbBoth = makeSlowDb(() => {
      projectQueriesA++;
    }, PROJ_B);
    await getProjectConversationsData({ db: dbBoth, settings, redis: () => null }, owner, PROJ_B, { artifacts: false });
    const queriesBeforeBust = projectQueriesA;
    expect(reexportedInvalidateProjectConvL1).toBe(invalidateProjectConvL1);
    invalidateProjectConvL1(PROJ_A, owner.id, dbA);

    // PROJ_B still cached on dbBoth; PROJ_A misses on dbA
    await getProjectConversationsData({ db: dbBoth, settings, redis: () => null }, owner, PROJ_B, { artifacts: false });
    expect(projectQueriesA).toBe(queriesBeforeBust);
    await getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesA).toBe(queriesBeforeBust + 1);

    // 6) bustProjectCache from routes/projects.ts & cacheDeletePrefix both bust L1 immediately
    await bustProjectCache({ db: dbA, settings, redis: () => null } as never, PROJ_A, owner.id);
    await getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesA).toBe(queriesBeforeBust + 2);

    await cacheDeletePrefix(null, projectConvPrefix(owner.id, PROJ_A));
    await getProjectConversationsData({ db: dbA, settings, redis: () => null }, owner, PROJ_A, { artifacts: false });
    expect(projectQueriesA).toBe(queriesBeforeBust + 3);

    // 7) Bounded 128-entry LRU per Db
    const capDb = makeSlowDb(() => {}, PROJ_A);
    for (let i = 0; i < PROJECT_CONV_L1_MAX + 20; i++) {
      await getProjectConversationsData({ db: capDb, settings, redis: () => null }, owner, PROJ_A, {
        sessionOffset: i,
        artifacts: false,
      });
      expect(getProjectConvL1SizeForTests(capDb)).toBeLessThanOrEqual(PROJECT_CONV_L1_MAX);
    }
    expect(getProjectConvL1SizeForTests(capDb)).toBe(PROJECT_CONV_L1_MAX);
  });
});

// ============================================================================
// Task 2: listActiveMachinesCached & devices.ts collectMetrics / stats L1 cache
// ============================================================================
describe("Round 13 Task 2: listActiveMachinesCached & devices.ts L1 + single-flight caches", () => {
  it("listActiveMachinesCached caches 15s per Db, returns shallow copies, coalesces concurrent misses, refreshes in-place, and invalidates immediately", async () => {
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    vi.setSystemTime(baseMs);

    const mA = makeMachine({ id: MACH_A, name: "Mac-A", lastHeartbeat: new Date(baseMs - 10_000).toISOString() });
    const mB = makeMachine({ id: MACH_B, name: "Win-B", collectorTokenHash: "dev-hash-win-b", userId: USER_B, lastHeartbeat: new Date(baseMs - 20_000).toISOString() });

    let queries1 = 0;
    let queries2 = 0;
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });
    let gate = true;

    const makeMachinesDb = (onQuery: () => void, rowsRef: () => MachineRow[]) =>
      ({
        select: () => {
          onQuery();
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            orderBy: () => chain,
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
              const run = async () => {
                if (gate) {
                  gate = false;
                  markFirstStarted();
                  await new Promise<void>((r) => {
                    releaseFirst = r;
                  });
                }
                return rowsRef();
              };
              return run().then(res, rej);
            },
          };
          return chain;
        },
      }) as unknown as Db;

    let currentRows = [mA, mB];
    const db1 = makeMachinesDb(() => {
      queries1++;
    }, () => currentRows);
    const db2 = makeMachinesDb(() => {
      queries2++;
    }, () => [mA]);

    // 1) Concurrent cold misses coalesce into 1 SELECT
    const c1 = listActiveMachinesCached(db1);
    await firstStarted;
    const c2 = listActiveMachinesCached(db1);
    const c3 = listActiveMachinesCached(db1);
    expect(queries1).toBe(1);
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([c1, c2, c3]);
    expect(r1).toHaveLength(2);
    expect(r2).toHaveLength(2);
    expect(r3).toHaveLength(2);

    // 2) Shallow-copy protection: mutating array or row fields must NOT corrupt cached list
    r1[0]!.name = "MUTATED";
    r1.pop();
    const rFresh = await listActiveMachinesCached(db1);
    expect(queries1).toBe(1);
    expect(rFresh).toHaveLength(2);
    expect(rFresh[0]!.name).toBe("Mac-A");

    // 3) Per-Db WeakMap isolation: db2 runs its own independent query
    const rOtherDb = await listActiveMachinesCached(db2);
    expect(queries2).toBe(1);
    expect(rOtherDb).toHaveLength(1);

    // 4) In-place heartbeat refresh updates cached list without extra SELECT and re-sorts descending
    const newerHb = new Date(baseMs + 5_000).toISOString();
    refreshCachedMachineById(db1, { ...mB, lastHeartbeat: newerHb });
    const rAfterRefresh = await listActiveMachinesCached(db1);
    expect(queries1).toBe(1);
    expect(rAfterRefresh[0]!.id).toBe(MACH_B);
    expect(rAfterRefresh[0]!.lastHeartbeat).toBe(newerHb);

    // 5) Any invalidateMachineLookupCache (even single machineId) immediately busts active list
    currentRows = [mA];
    invalidateMachineLookupCache(db1, MACH_B, { broadcast: false });
    const rAfterBust = await listActiveMachinesCached(db1);
    expect(queries1).toBe(2);
    expect(rAfterBust.map((m) => m.id)).toEqual([MACH_A]);

    // 6) Global invalidation (no db) also busts all db caches
    invalidateMachineLookupCache(undefined, MACH_A, { broadcast: false });
    await listActiveMachinesCached(db1);
    await listActiveMachinesCached(db2);
    expect(queries1).toBe(3);
    expect(queries2).toBe(2);

    // 7) TTL expiry after 15s triggers fresh DB fetch
    vi.setSystemTime(baseMs + ACTIVE_MACHINES_LIST_CACHE_TTL_MS + 1_000);
    await listActiveMachinesCached(db1);
    expect(queries1).toBe(4);
  });

  it("caches GET /api/devices collectMetrics for 60s and devices:stats for 30s with single-flight dedup and immediate invalidation on archive/prefix bust", async () => {
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    vi.setSystemTime(baseMs);

    const owner = makeUser({ role: "owner" });
    const settings = makeSettings();
    const jwt = await createAccessToken(owner.id, owner.role, SECRET, 120);
    const auth = { authorization: `Bearer ${jwt}` };
    const mA = makeMachine({ id: MACH_A, userId: owner.id, lastHeartbeat: new Date(baseMs).toISOString() });

    let machineQueries = 0;
    let statsDocQueries = 0;
    let lagExecs = 0;
    let auditExecs = 0;
    let releaseStats!: () => void;
    let markStatsStarted!: () => void;
    const statsStarted = new Promise<void>((r) => {
      markStatsStarted = r;
    });
    let gateStatsOnce = true;

    const devDb = {
      select: () => {
        let tbl = "";
        let isGroupBy = false;
        const chain: Record<string, unknown> = {
          from: (t: unknown) => {
            tbl = tableNameOf(t);
            return chain;
          },
          where: () => chain,
          groupBy: () => {
            isGroupBy = true;
            return chain;
          },
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            const run = async () => {
              if (tbl === "users") return [owner];
              if (tbl === "machines") {
                machineQueries++;
                return [mA];
              }
              if (tbl === "documents" && isGroupBy) {
                statsDocQueries++;
                if (gateStatsOnce) {
                  gateStatsOnce = false;
                  markStatsStarted();
                  await new Promise<void>((r) => {
                    releaseStats = r;
                  });
                }
                return [{ machineId: MACH_A, toolId: "claude_code", cnt: 12 }];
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
          where: () => Promise.resolve([]),
        };
        return chain;
      },
      execute: async (q: unknown) => {
        const s = compileSql(q).sql;
        if (s.includes("percentile_cont")) {
          lagExecs++;
          return [{ machine_id: MACH_A, cnt: 10, p50: 0.5, p99: 1.5, mx: 3 }];
        }
        auditExecs++;
        return [{ machine_id: MACH_A, outcome: "ok", cnt: 4, missing: 0, dups: 0 }];
      },
    } as unknown as Db;

    const app = createApp({ settings, db: devDb, redis: () => null });

    // 1) Two concurrent GET /api/devices requests coalesce machines, devices:stats, and devices:collect!
    const p1 = app.request("/api/devices", { headers: auth });
    await statsStarted;
    const p2 = app.request("/api/devices", { headers: auth });
    releaseStats();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(machineQueries).toBe(1);
    expect(statsDocQueries).toBe(1);
    expect(lagExecs).toBe(1);
    expect(auditExecs).toBe(1);

    // 2) After 6s (> 5s devices:list cache, < 15s active machines, < 30s stats, < 60s collect):
    //    devices:list misses, but active machines + stats + collect ALL hit L1 -> 0 DB queries!
    vi.advanceTimersByTime(6_000);
    const r3 = await app.request("/api/devices", { headers: auth });
    expect(r3.status).toBe(200);
    expect(machineQueries).toBe(1);
    expect(statsDocQueries).toBe(1);
    expect(lagExecs).toBe(1);
    expect(auditExecs).toBe(1);

    // Also verify /api/hierarchy/devices shares the same listActiveMachinesCached(db) entry (0 extra machine SELECT)
    const hRes = await app.request("/api/hierarchy/devices", { headers: auth });
    expect(hRes.status).toBe(200);
    expect(machineQueries).toBe(1);
    const statsAfterHierarchy = statsDocQueries;

    // 3) Busting devices:stats prefix (e.g. new document ingested) invalidates stats L1 immediately,
    //    while devices:collect stays hot for its full 60s window!
    await cacheDeletePrefix(null, `devices:list:${owner.id}:`);
    await cacheDeletePrefix(null, devicesStatsPrefix(owner.id));
    const r4 = await app.request("/api/devices", { headers: auth });
    expect(r4.status).toBe(200);
    expect(statsDocQueries).toBe(statsAfterHierarchy + 1);
    expect(lagExecs).toBe(1);
    expect(auditExecs).toBe(1);

    // 4) Archive mutation invalidates active machines + devices:stats L1 immediately
    const archRes = await app.request(`/api/devices/${MACH_A}/archive`, { method: "POST", headers: auth });
    expect(archRes.status).toBe(200);
    const r5 = await app.request("/api/devices", { headers: auth });
    expect(r5.status).toBe(200);
    expect(statsDocQueries).toBe(statsAfterHierarchy + 2);
    expect(lagExecs).toBe(1);

    // 5) Explicit invalidateDeviceStatsL1 busts stats, and advancing past 30s/60s expires stats & collect
    invalidateDeviceStatsL1(owner.id, devDb);
    await cacheDeletePrefix(null, `devices:list:${owner.id}:`);
    const r6 = await app.request("/api/devices", { headers: auth });
    expect(r6.status).toBe(200);
    expect(statsDocQueries).toBe(statsAfterHierarchy + 3);
    expect(lagExecs).toBe(1);

    vi.advanceTimersByTime(Math.max(DEVICES_COLLECT_L1_TTL_MS, DEVICES_STATS_L1_TTL_MS) + 10_000);
    const r7 = await app.request("/api/devices", { headers: auth });
    expect(r7.status).toBe(200);
    expect(statsDocQueries).toBe(statsAfterHierarchy + 4);
    expect(lagExecs).toBe(2);
    expect(auditExecs).toBe(2);
  });
});

// ============================================================================
// Task 3: routes/tasks.ts slimming (< 950 lines), export parity & blueprint anchors
// ============================================================================
describe("Round 13 Task 3: routes/tasks.ts modular slimming, export parity & BUSINESS_BLUEPRINT anchors", () => {
  it("keeps routes/tasks.ts strictly under 950 lines and preserves every BUSINESS_BLUEPRINT.md literal anchor", () => {
    const src = readFileSync(resolve(REPO_ROOT, "packages/server/src/routes/tasks.ts"), "utf8");
    const lineCount = src.split("\n").length;
    expect(lineCount).toBeLessThan(950);

    const requiredAnchors = [
      "saveFinishedTask",
      "taskRoutes",
      "authorizeDevice",
      "seesAll(user",
      '"device_task.dispatch"',
      "handleDeviceWsConnection",
      "serializeTask",
      "notifyDeviceStatusChange(",
    ] as const;
    for (const anchor of requiredAnchors) {
      expect(src, `missing required blueprint anchor ${anchor}`).toContain(anchor);
    }
  });

  it("preserves 100% of routes/tasks.ts exported symbols and core helper semantics", () => {
    const expectedExports = [
      "EXEC_ACTIONS",
      "MAX_OUTPUT_CHARS",
      "MAX_TASK_EVENTS",
      "MAX_DELEGATION_DEPTH",
      "LOST_TASK_MARGIN_SECONDS",
      "LOST_TASK_ERROR",
      "DEVICE_WS_PING_INTERVAL_MS",
      "DEVICE_WS_IDLE_TIMEOUT_MS",
      "clearTaskOwnerCacheForTests",
      "taskBelongsToMachine",
      "registerTaskFinishedHook",
      "registerMindResonanceInjector",
      "serializeTask",
      "resolveDelegationMeta",
      "cancelDescendantTasks",
      "saveFinishedTask",
      "settleLostTasks",
      "authenticateDeviceWs",
      "capabilitiesSignature",
      "handleAgentCapabilitiesMessage",
      "handleDeviceWsConnection",
      "attachDeviceWebSocket",
      "taskRoutes",
    ] as const;

    for (const sym of expectedExports) {
      expect((tasksRouteMod as Record<string, unknown>)[sym], `missing export ${sym}`).toBeDefined();
    }

    // Smoke-check re-exported helpers
    const m = makeMachine();
    expect(tasksRouteMod.taskBelongsToMachine({ deviceId: m.collectorTokenHash, machineId: m.id, userId: m.userId }, m)).toBe(true);
    expect(tasksRouteMod.taskBelongsToMachine({ deviceId: "other-dev", machineId: MACH_B, userId: USER_B }, m)).toBe(false);
    expect(tasksRouteMod.capabilitiesSignature({ b: 1, a: 2 })).toBe(tasksRouteMod.capabilitiesSignature({ a: 2, b: 1 }));
    const serialized = tasksRouteMod.serializeTask(
      {
        id: DOC_1,
        deviceId: m.collectorTokenHash,
        machineId: m.id,
        userId: USER_A,
        action: "agent",
        payload: { prompt: "hello", system_prompt_append: "secret-long" },
        status: "succeeded",
        exitCode: 0,
        stdout: "ok",
        stderr: null,
        error: null,
        alerts: [],
        events: [],
        sessionId: null,
        timeoutSeconds: 60,
        createdAt: "2026-12-28T00:00:00Z",
        dispatchedAt: "2026-12-28T00:00:01Z",
        finishedAt: "2026-12-28T00:00:02Z",
      },
      { truncateOutput: true, includeEvents: false },
    );
    expect((serialized.payload as Record<string, unknown>).system_prompt_append).toBeUndefined();
    expect(serialized.stdout).toBe("ok");
  });
});
