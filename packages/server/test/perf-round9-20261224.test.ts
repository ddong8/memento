// Round 9 Performance Optimization regressions (2026-12-24):
// 1) Ingest tx dedup (sync_state single read + upsert, collectSettings passthrough, ensureTool WeakMap cache,
//    shouldStage octet_length fast-path, refined delta cache invalidation, heartbeat without ingest slot + merged collect_status)
// 2) Collector token per-Db WeakMap L1 cache + global token owner short-circuit + invalidation
// 3) project-timeline & ask-retrieval CROSS JOIN LATERAL queries
// 4) tokenize.ts loads only dict.txt directly (no 5.9 MB idf.txt sync read)
// 5) GET /api/tasks SQL projection trimming, project-detail Redis/L1 cache, GET /api/tools categories,
//    userMachineIds WeakMap L1 cache, devices collectMetrics coalescing, single-pass JSONL parse, fire-and-forget accessLogs
// 6) profile /injection/status scoped bust, runTitleBackfill bounded projection, deliverTask RETURNING, runCloseStaleTasks projection
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import {
  clearAuthUserCacheForTests,
  invalidateCollectorTokenCache,
  invalidateUserCache,
  verifyCollectorTokenValue,
  type UserRow,
} from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { cacheGet, cacheSet, l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetServerDiagForTests, setServerDiagSink } from "../src/diag-log";
import {
  dailyDatesPrefix,
  dailyDetailPrefix,
  devicesStatsPrefix,
  memoryStatsPrefix,
  projectBlueprintPrefix,
  projectConvPrefix,
  projectDetailPrefix,
  projectsListPrefix,
} from "../src/services/cache-keys";
import { resetStagingHintForTests, shouldStage, STAGE_MIN_CHARS } from "../src/services/content-staging";
import { countConversationMessages, parseConversation, parseConversationPage } from "../src/services/conversation-parser";
import { deliverTask } from "../src/services/device-dispatch";
import { ensureDeviceWithState, shouldWriteCollectStatus } from "../src/services/device-service";
import {
  clearKnownToolsCacheForTests,
  createIngestSideEffects,
  ensureTool,
  ingestFile,
} from "../src/services/ingest-service";
import { dropExcluded, ProjectExcluded, updateSyncState } from "../src/services/project-exclusion";
import { getProjectDetailData } from "../src/services/project-overview";
import { getProjectConversationsData, getProjectTimelineData } from "../src/services/project-timeline";
import { runTitleBackfill } from "../src/services/scheduler/digest-jobs";
import { queryTerms, segment, tokenizeForIndex, tokenizeForQuery } from "../src/services/tokenize";
import {
  clearUserMachineIdsCacheForTests,
  invalidateUserMachineIdsCache,
  userMachineIds,
} from "../src/services/visibility";
import { wsManager } from "../src/services/ws-manager";

const REPO_ROOT = resolve(__dirname, "../../..");
const SECRET = "perf-round9-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const PROJ_ID = "22222222-2222-4222-8222-222222222222";
const DOC_ID = "33333333-3333-4333-8333-333333333333";
const MACH_ID = "44444444-4444-4444-8444-444444444444";
const pg = new PgDialect();

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "global-collector-secret-token-r9",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Partial<UserRow> = {}): UserRow {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "r9@example.com",
    name: "Round9User",
    avatarUrl: null,
    role: "member",
    status: "active",
    hashedPassword: null,
    collectorToken: "user-collector-token-r9",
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
    executes: [] as { sql: string; params: unknown[] }[],
    updates: [] as { set: Record<string, unknown>; returningCalled: boolean }[],
    inserts: [] as { values: unknown; onConflictUpdate: boolean }[],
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
      limit: () => chain,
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
        const entry = { set: patch, returningCalled: false };
        captured.updates.push(entry);
        const chain: Record<string, unknown> = {
          where: () => chain,
          returning: async () => {
            entry.returningCalled = true;
            return [{ id: MACH_ID, ...patch }];
          },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    insert: () => ({
      values: (vals: unknown) => {
        const entry = { values: vals, onConflictUpdate: false };
        captured.inserts.push(entry);
        const chain: Record<string, unknown> = {
          onConflictDoNothing: () => chain,
          onConflictDoUpdate: () => {
            entry.onConflictUpdate = true;
            return chain;
          },
          returning: async () => (Array.isArray(vals) ? vals : [vals]),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    delete: () => ({
      where: async () => [],
    }),
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => fn(db as unknown as Db),
  };

  return { db: db as unknown as Db, captured };
}

beforeEach(() => {
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearUserMachineIdsCacheForTests();
  resetStagingHintForTests();
  resetServerDiagForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearUserMachineIdsCacheForTests();
  resetStagingHintForTests();
  resetServerDiagForTests();
});

describe("Round 9 performance optimizations (2026-12-24)", () => {
  it("Item 4: tokenize.ts loads only @node-rs/jieba/dict.txt directly without importing @node-rs/jieba/dict.js or idf.txt", () => {
    const src = readFileSync(resolve(REPO_ROOT, "packages/server/src/services/tokenize.ts"), "utf8");
    const codeOnly = src.replace(/\/\/[^\n]*/g, "");
    expect(codeOnly).not.toContain("@node-rs/jieba/dict.js");
    expect(codeOnly).not.toContain("idf.txt");
    expect(codeOnly).toContain("@node-rs/jieba/dict.txt");

    const req = createRequire(import.meta.url);
    const dictPath = req.resolve("@node-rs/jieba/dict.txt");
    expect(existsSync(dictPath)).toBe(true);

    expect(segment("给 Memento 做性能优化")).toContain("性能");
    expect(tokenizeForIndex("给 Memento 搭建 Postgres 索引优化")).toContain("postgres");
    expect(queryTerms("性能优化方案")).toContain("优化");
    expect(tokenizeForQuery("Docker/PVC 备份")).toContain("&");
  });

  it("Item 2: verifyCollectorTokenValue caches active hits per-Db, short-circuits global token owner, never caches negative results, and invalidates cleanly", async () => {
    const settings = makeSettings();
    const alice = makeUser({ id: USER_ID, collectorToken: "tok-alice-r9", role: "member" });
    const owner = makeUser({ id: "99999999-9999-4999-8999-999999999999", role: "owner", collectorToken: "tok-owner-r9" });

    // 1) Per-user collector token positive hit cached on same Db; invalid token NOT cached
    const q1 = makeQueueDb([[alice], [], [alice]]);
    const fakeCtx1 = { var: { deps: { db: q1.db, settings } } } as never;

    const u1 = await verifyCollectorTokenValue(fakeCtx1, "tok-alice-r9");
    const u2 = await verifyCollectorTokenValue(fakeCtx1, "tok-alice-r9");
    expect(u1.id).toBe(alice.id);
    expect(u2.id).toBe(alice.id);
    expect(q1.captured.selectCols).toHaveLength(1); // 2nd call hit L1 cache!

    // Negative lookup is NEVER cached
    await expect(verifyCollectorTokenValue(fakeCtx1, "tok-invalid")).rejects.toThrow(/Invalid collector token/);
    expect(q1.captured.selectCols).toHaveLength(2);
    // Invalidate via invalidateUserCache -> next call hits DB again
    invalidateUserCache(alice.id, { broadcast: false });
    const u3 = await verifyCollectorTokenValue(fakeCtx1, "tok-alice-r9");
    expect(u3.id).toBe(alice.id);
    expect(q1.captured.selectCols).toHaveLength(3);

    // Per-Db WeakMap isolation: fresh Db does NOT share q1's cache
    const qOther = makeQueueDb([[alice]]);
    const uOther = await verifyCollectorTokenValue({ var: { deps: { db: qOther.db, settings } } } as never, "tok-alice-r9");
    expect(uOther.id).toBe(alice.id);
    expect(qOther.captured.selectCols).toHaveLength(1);

    // 2) Global settings.collectorToken short-circuits directly to active owner (1 DB query cold, 0 DB queries warm)
    const qGlobal = makeQueueDb([[owner], [owner]]);
    const fakeCtxGlobal = { var: { deps: { db: qGlobal.db, settings } } } as never;
    const g1 = await verifyCollectorTokenValue(fakeCtxGlobal, settings.collectorToken);
    const g2 = await verifyCollectorTokenValue(fakeCtxGlobal, settings.collectorToken);
    expect(g1.id).toBe(owner.id);
    expect(g2.id).toBe(owner.id);
    expect(qGlobal.captured.selectCols).toHaveLength(1);

    invalidateCollectorTokenCache(owner.id, { broadcast: false });
    await verifyCollectorTokenValue(fakeCtxGlobal, settings.collectorToken);
    expect(qGlobal.captured.selectCols).toHaveLength(2);
  });

  it("Item 5d: userMachineIds caches non-empty arrays per-Db, never caches empty [], and invalidates on device writes", async () => {
    const settings = makeSettings();
    const member = makeUser({ role: "member" });

    // Empty array is NEVER cached
    const emptyQ = makeQueueDb([[], [{ id: MACH_ID }], [{ id: MACH_ID }]]);
    expect(await userMachineIds(emptyQ.db, member, settings)).toEqual([]);
    expect(emptyQ.captured.selectCols).toHaveLength(1);

    // Non-empty result IS cached
    const ids1 = await userMachineIds(emptyQ.db, member, settings);
    expect(ids1).toEqual([MACH_ID]);
    expect(emptyQ.captured.selectCols).toHaveLength(2);

    // Mutating returned array does not poison cache, and 2nd call uses 0 DB queries
    ids1!.push("mutated-id");
    const ids2 = await userMachineIds(emptyQ.db, member, settings);
    expect(ids2).toEqual([MACH_ID]);
    expect(emptyQ.captured.selectCols).toHaveLength(2);

    // Invalidation forces fresh DB lookup
    invalidateUserMachineIdsCache(member.id, { broadcast: false });
    const ids3 = await userMachineIds(emptyQ.db, member, settings);
    expect(ids3).toEqual([MACH_ID]);
    expect(emptyQ.captured.selectCols).toHaveLength(3);

    // ensureDeviceWithState inserting a new machine invalidates userMachineIds cache automatically
    const newMachDb = makeQueueDb([
      [{ id: MACH_ID }], // 1st userMachineIds
      [], // ensureDeviceWithState: by collectorTokenHash -> miss
      [], // ensureDeviceWithState: by name -> miss -> INSERT
      [{ id: MACH_ID }, { id: "55555555-5555-4555-8555-555555555555" }], // 2nd userMachineIds after auto-invalidation
    ]);
    expect(await userMachineIds(newMachDb.db, member, settings)).toEqual([MACH_ID]);
    await ensureDeviceWithState(newMachDb.db, "dev-new-hash", "MacBook-New", "darwin", member.id);
    expect(await userMachineIds(newMachDb.db, member, settings)).toHaveLength(2);
  });

  it("Item 1: ensureTool WeakMap cache, shouldStage octet_length fast-path, updateSyncState upsert, dropExcluded collectSettings passthrough & refined delta cache invalidation", async () => {
    // 1c) ensureTool per-Db WeakMap<object, Set<string>> cache
    const toolQ = makeQueueDb([[{ id: "claude_code", displayName: "Claude Code", icon: null, description: null, totalFiles: 1, totalSizeBytes: 10, lastSyncAt: null }]]);
    await ensureTool(toolQ.db, "claude_code");
    await ensureTool(toolQ.db, "claude_code");
    expect(toolQ.captured.selectCols).toHaveLength(1);
    clearKnownToolsCacheForTests(toolQ.db);

    // 1d) shouldStage octet_length fast-path: >= 64KB -> true with 0 DB queries; < 16KB + no pending -> false with 0 DB queries
    const fastQ = makeQueueDb([[]]);
    expect(await shouldStage(fastQ.db, DOC_ID, null, { contentOctetLen: STAGE_MIN_CHARS * 4 })).toBe(true);
    expect(fastQ.captured.selectCols).toHaveLength(0);
    // Bootstrap empty local staging once (1 query), then < 16KB skips documents query completely
    expect(await shouldStage(fastQ.db, DOC_ID, null, { contentOctetLen: 128 })).toBe(false);
    expect(fastQ.captured.selectCols).toHaveLength(1); // only initial local bootstrap, 0 documents SELECT!
    expect(await shouldStage(fastQ.db, DOC_ID, null, { contentOctetLen: 256 })).toBe(false);
    expect(fastQ.captured.selectCols).toHaveLength(1); // 0 additional queries!

    // 1b) updateSyncState uses single ON CONFLICT DO UPDATE when machineId is non-null (0 SELECTs)
    const upsertQ = makeQueueDb([]);
    await updateSyncState(upsertQ.db, "claude_code", "sessions/a.jsonl", "h1", 0, MACH_ID, 128);
    expect(upsertQ.captured.selectCols).toHaveLength(0);
    expect(upsertQ.captured.inserts).toHaveLength(1);
    expect(upsertQ.captured.inserts[0]!.onConflictUpdate).toBe(true);

    // 1a) dropExcluded with collectSettings passed directly skips SELECT users.collect_settings
    const exclQ = makeQueueDb([]);
    await dropExcluded(exclQ.db, USER_ID, MACH_ID, "claude_code", "p/a.jsonl", "allowed-proj", "h1", 0, 10, {
      collectSettings: { excluded_projects: [{ key: "secretproj", name: "secret-proj" }] },
    });
    expect(exclQ.captured.selectCols).toHaveLength(0);
    await expect(
      dropExcluded(exclQ.db, USER_ID, MACH_ID, "claude_code", "p/a.jsonl", "secret-proj", "h1", 0, 10, {
        collectSettings: { excluded_projects: [{ key: "secretproj", name: "secret-proj" }] },
      }),
    ).rejects.toBeInstanceOf(ProjectExcluded);
    expect(exclQ.captured.selectCols).toHaveLength(0);

    // 1e) ingestFile refined delta cache invalidation:
    // Same-day subsequent delta (syncRow.lastOffset > 0) skips memoryStatsPrefix, dailyDatesPrefix, projectsListPrefix, devicesStatsPrefix, projectBlueprintPrefix
    const nowIso = new Date().toISOString();
    const fxDelta = createIngestSideEffects();
    const preloadedSync = {
      id: 1,
      machineId: MACH_ID,
      toolId: "claude_code",
      relativePath: "conv/chat.md",
      lastHash: "prev-hash",
      lastOffset: 50,
      lastEndOffset: 100,
      lastSyncedAt: nowIso,
      excludedProject: null,
    };
    const deltaQ = makeQueueDb([
      [{ id: "claude_code", displayName: "Claude Code", totalFiles: 1, totalSizeBytes: 10 }], // ensureTool
      [{ id: PROJ_ID, slug: "claude_code/demo", title: "demo", toolId: "claude_code", sourcePath: "/repo/demo", visibility: "private" }], // ensureProject
      [
        {
          id: DOC_ID,
          toolId: "claude_code",
          projectId: PROJ_ID,
          machineId: MACH_ID,
          category: "conversation",
          title: "My Chat",
          metadata: {},
          needsReview: false,
          embeddingStatus: "pending",
          sourceModifiedAt: nowIso,
          syncedAt: nowIso,
          contentOctetLen: 100,
        },
      ], // existing doc lookup (with contentOctetLen!)
      [{ content: "prev line" }], // current content (shouldStage skipped documents query!)
      [{ title: "demo", sourcePath: "/repo/demo" }], // hasRealProject
    ]);
    await ingestFile({
      db: deltaQ.db,
      redis: null,
      toolId: "claude_code",
      category: "conversation",
      contentType: "markdown",
      relativePath: "conv/chat.md",
      content: "next delta line",
      contentHash: "hash-delta-2",
      fileSize: 120,
      mode: "delta",
      offset: 100,
      endOffset: 120,
      metadata: { project_name: "demo" },
      machineId: MACH_ID,
      userId: USER_ID,
      sideEffects: fxDelta,
      collectSettings: {},
      preloadedSyncRow: preloadedSync,
    });
    expect(fxDelta.cachePrefixes.has(dailyDetailPrefix(USER_ID))).toBe(true);
    expect(fxDelta.cachePrefixes.has(projectConvPrefix(USER_ID, PROJ_ID))).toBe(true);
    expect(fxDelta.cachePrefixes.has(projectDetailPrefix(USER_ID, PROJ_ID))).toBe(true);
    expect(fxDelta.cachePrefixes.has(memoryStatsPrefix(USER_ID))).toBe(false);
    expect(fxDelta.cachePrefixes.has(dailyDatesPrefix(USER_ID))).toBe(false);
    expect(fxDelta.cachePrefixes.has(projectsListPrefix(USER_ID))).toBe(false);
    expect(fxDelta.cachePrefixes.has(devicesStatsPrefix(USER_ID))).toBe(false);
    expect(fxDelta.cachePrefixes.has(projectBlueprintPrefix(USER_ID, PROJ_ID))).toBe(false);

    // 1f) Heartbeat merges collectStatus into single UPDATE and throttles unchanged collect status within 60s
    const ingestSrc = readFileSync(resolve(REPO_ROOT, "packages/server/src/routes/ingest.ts"), "utf8");
    const hbSection = ingestSrc.slice(ingestSrc.indexOf('ingestRoutes.post("/heartbeat"'), ingestSrc.indexOf('ingestRoutes.post("/device-log"'));
    expect(hbSection).not.toContain("withIngestSlot");

    const recentIso = new Date(Date.now() - 5_000).toISOString();
    expect(shouldWriteCollectStatus({ scanned: 10, reported_at: recentIso }, { scanned: 10 }, Date.now())).toBe(false);
    expect(shouldWriteCollectStatus({ scanned: 10, reported_at: recentIso }, { scanned: 11 }, Date.now())).toBe(true);
    const oldIso = new Date(Date.now() - 120_000).toISOString();
    expect(shouldWriteCollectStatus({ scanned: 10, reported_at: oldIso }, { scanned: 10 }, Date.now())).toBe(true);

    const hbQ = makeQueueDb([
      [
        {
          id: MACH_ID,
          name: "MacBook",
          collectorTokenHash: "dev-hb-1",
          userId: USER_ID,
          lastHeartbeat: recentIso,
          collectStatus: { scanned: 10, reported_at: recentIso },
          isArchived: false,
          mergedInto: null,
        },
      ],
    ]);
    await ensureDeviceWithState(hbQ.db, "dev-hb-1", "MacBook", "darwin", USER_ID, { collectStatus: { scanned: 10 } });
    expect(hbQ.captured.updates).toHaveLength(0); // Unchanged within 60s -> 0 DB writes!

    const hbChangedQ = makeQueueDb([
      [
        {
          id: MACH_ID,
          name: "MacBook",
          collectorTokenHash: "dev-hb-1",
          userId: USER_ID,
          lastHeartbeat: oldIso,
          collectStatus: { scanned: 10, reported_at: oldIso },
          isArchived: false,
          mergedInto: null,
        },
      ],
    ]);
    await ensureDeviceWithState(hbChangedQ.db, "dev-hb-1", "MacBook", "darwin", USER_ID, { collectStatus: { scanned: 12 } });
    expect(hbChangedQ.captured.updates).toHaveLength(1); // Merged heartbeat + collectStatus into SINGLE UPDATE!
    expect(hbChangedQ.captured.updates[0]!.set).toHaveProperty("lastHeartbeat");
    expect(hbChangedQ.captured.updates[0]!.set).toHaveProperty("collectStatus");
  });

  it("Item 3: project-timeline & ask-retrieval use CROSS JOIN LATERAL instead of window row_number / full GROUP BY", async () => {
    const owner = makeUser({ role: "owner" });
    const settings = makeSettings();
    const projectRow = {
      id: PROJ_ID,
      slug: "claude_code/demo",
      title: "demo",
      toolId: "claude_code",
      sourcePath: "/repo/demo",
      visibility: "private",
      createdAt: "2026-12-24T00:00:00Z",
      updatedAt: "2026-12-24T00:00:00Z",
    };

    // 3a) getProjectTimelineData preview query uses CROSS JOIN LATERAL + left(content, 300)
    const tlQ = makeQueueDb(
      [
        [projectRow],
        [{ id: "claude_code", displayName: "Claude Code", icon: null }],
        [
          {
            id: DOC_ID,
            toolId: "claude_code",
            category: "conversation",
            contentType: "jsonl",
            relativePath: "s.jsonl",
            title: "Chat",
            fileSizeBytes: 100,
            aiSummary: null,
            metadata: { session_id: "sid-1" },
            sourceModifiedAt: "2026-12-24T01:00:00Z",
            syncedAt: "2026-12-24T01:00:00Z",
          },
        ],
        [{ did: DOC_ID, n: 2 }],
      ],
      [[{ document_id: DOC_ID, role: "user", content: "hello", timestamp: "2026-12-24T01:00:00Z", line_number: 1 }]],
    );
    await getProjectTimelineData({ db: tlQ.db, settings, redis: () => null } as never, owner, PROJ_ID, {
      offset: 0,
      limit: 10,
      category: null,
      order: "desc",
    });
    expect(tlQ.captured.executes).toHaveLength(1);
    expect(tlQ.captured.executes[0]!.sql).toContain("CROSS JOIN LATERAL");
    expect(tlQ.captured.executes[0]!.sql).toContain("left(content, 300)");
    expect(tlQ.captured.executes[0]!.sql).not.toContain("row_number()");

    // 3b) getProjectConversationsData timestamp aggregation uses CROSS JOIN LATERAL with timestamp IS NOT NULL
    const convQ = makeQueueDb(
      [
        [projectRow],
        [
          {
            id: DOC_ID,
            relativePath: "s.jsonl",
            machineId: MACH_ID,
            toolId: "claude_code",
            title: "Chat",
            metadata: { session_id: "sid-1", context_tokens: 100 },
            sourceModifiedAt: "2026-12-24T01:00:00Z",
            syncedAt: "2026-12-24T01:00:00Z",
            fileSizeBytes: 100,
            category: "conversation",
            contentType: "jsonl",
          },
        ],
      ],
      [[{ did: DOC_ID, ts: new Date("2026-12-24T02:00:00Z") }]],
    );
    await getProjectConversationsData({ db: convQ.db, settings, redis: () => null } as never, owner, PROJ_ID, {
      order: "desc",
      artifacts: false,
      maxMessagesPerSession: 0,
    });
    const tsExec = convQ.captured.executes.find((e) => e.sql.includes("timestamp IS NOT NULL"));
    expect(tsExec).toBeDefined();
    expect(tsExec!.sql).toContain("CROSS JOIN LATERAL");
    expect(tsExec!.sql).toContain("ORDER BY timestamp DESC");

    const askSrc = readFileSync(resolve(REPO_ROOT, "packages/server/src/services/ask-retrieval.ts"), "utf8");
    expect(askSrc).toContain("CROSS JOIN LATERAL");
    expect(askSrc).toContain("left(content, 300)");
    expect(askSrc).not.toContain("row_number() OVER (PARTITION BY document_id ORDER BY line_number)");
  });

  it("Item 5 & 6: GET /api/tools categories, GET /api/tasks SQL trim, projectDetail cache, devices collectMetrics coalescing, single-pass JSONL, fire-and-forget accessLogs, profile /injection/status scoped bust, deliverTask RETURNING, runTitleBackfill projection", async () => {
    const owner = makeUser({ role: "owner" });
    const settings = makeSettings();
    const token = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const auth = { authorization: `Bearer ${token}` };

    // 5c) GET /api/tools includes categories per tool
    const toolsQ = makeQueueDb([
      [owner],
      [
        { id: "claude_code", displayName: "Claude Code", icon: null, totalFiles: 12, totalSizeBytes: 100, lastSyncAt: null },
        { id: "obsidian", displayName: "Obsidian", icon: null, totalFiles: 8, totalSizeBytes: 80, lastSyncAt: null },
      ],
      [
        { tool: "claude_code", category: "conversation", n: 10 },
        { tool: "claude_code", category: "plan", n: 2 },
        { tool: "obsidian", category: "note", n: 8 },
      ],
    ]);
    const toolsApp = createApp({ settings, db: toolsQ.db, redis: () => null });
    const toolsRes = await toolsApp.request("/api/tools", { headers: auth });
    expect(toolsRes.status).toBe(200);
    const toolsBody = (await toolsRes.json()) as { id: string; categories: Record<string, number> }[];
    expect(toolsBody.find((t) => t.id === "claude_code")?.categories).toEqual({ conversation: 10, plan: 2 });
    expect(toolsBody.find((t) => t.id === "obsidian")?.categories).toEqual({ note: 8 });

    // 5a) GET /api/tasks SQL trims stdout (>2200) and drops payload images/system_prompt_append
    const tasksQ = makeQueueDb([
      [owner],
      [
        {
          id: DOC_ID,
          deviceId: "dev-1",
          machineId: MACH_ID,
          userId: owner.id,
          action: "agent",
          payload: { prompt: "hi" },
          status: "failed",
          exitCode: 1,
          stdout: `${"A".repeat(1000)}\n...\n${"Z".repeat(1000)}`,
          stderr: "You've hit your usage limit",
          error: "limit reached",
          alerts: [],
          sessionId: null,
          timeoutSeconds: 60,
          createdAt: "2026-12-24T00:00:00Z",
          dispatchedAt: "2026-12-24T00:00:01Z",
          finishedAt: "2026-12-24T00:00:02Z",
        },
      ],
    ]);
    const tasksApp = createApp({ settings, db: tasksQ.db, redis: () => null });
    const tasksRes = await tasksApp.request("/api/tasks", { headers: auth });
    expect(tasksRes.status).toBe(200);
    const taskListCols = tasksQ.captured.selectCols[1]!;
    expect(compileSql(taskListCols.stdout).sql).toContain("length(");
    expect(compileSql(taskListCols.stdout).sql).toContain("> 2200");
    expect(compileSql(taskListCols.payload).sql).toContain("- 'images' - 'system_prompt_append'");
    const tasksBody = (await tasksRes.json()) as { stdout: string; error_type?: string }[];
    expect(tasksBody[0]!.stdout).toBe(`${"A".repeat(1000)}\n...[truncated]...\n${"Z".repeat(1000)}`);
    expect(tasksBody[0]!.error_type).toBe("usage_limit");

    // 5b) getProjectDetailData caches under projectDetailPrefix and skips DB on 2nd call
    const projRow = {
      id: PROJ_ID,
      slug: "claude_code/demo",
      title: "demo",
      toolId: "claude_code",
      sourcePath: "/repo/demo",
      visibility: "private",
      createdAt: "2026-12-24T00:00:00Z",
      updatedAt: "2026-12-24T00:00:00Z",
    };
    const detailQ = makeQueueDb([[projRow], [], [], [], []]);
    const detail1 = await getProjectDetailData({ db: detailQ.db, settings, redis: () => null } as never, owner, PROJ_ID, false);
    const callsAfter1 = detailQ.captured.selectCols.length;
    const detail2 = await getProjectDetailData({ db: detailQ.db, settings, redis: () => null } as never, owner, PROJ_ID, false);
    expect(detail2).toEqual(detail1);
    expect(detailQ.captured.selectCols.length).toBe(callsAfter1); // L1 cache hit!

    // 5e-b) GET /api/devices coalesces concurrent collectMetrics misses
    let releaseLag!: () => void;
    let lagStarted!: () => void;
    const lagStartedP = new Promise<void>((r) => {
      lagStarted = r;
    });
    let executeCount = 0;
    const devMachine = {
      id: MACH_ID,
      name: "Mac-Studio",
      collectorTokenHash: "dev-hash-r9",
      collectorVersion: "1.0.265",
      userId: owner.id,
      lastHeartbeat: new Date().toISOString(),
      createdAt: "2026-12-24T00:00:00Z",
      isArchived: false,
      archivedAt: null,
      mergedInto: null,
      profileStatus: {},
      collectStatus: {},
    };
    const coalesceDb = {
      select: () => {
        let tbl = "";
        const chain: Record<string, unknown> = {
          from: (t: unknown) => {
            const sym = Object.getOwnPropertySymbols(t as object).find((s) => s.toString().includes("Name"));
            tbl = sym ? String((t as Record<symbol, unknown>)[sym]) : "";
            return chain;
          },
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            const rows = tbl === "users" ? [owner] : tbl === "machines" ? [devMachine] : [];
            return Promise.resolve(rows).then(res, rej);
          },
        };
        return chain;
      },
      execute: async (q: unknown) => {
        executeCount++;
        const s = compileSql(q).sql;
        if (s.includes("percentile_cont")) {
          lagStarted();
          await new Promise<void>((r) => {
            releaseLag = r;
          });
          return [{ machine_id: MACH_ID, cnt: 5, p50: 1.2, p99: 3.4, mx: 5 }];
        }
        return [{ machine_id: MACH_ID, outcome: "ok", cnt: 2, missing: 0, dups: 0 }];
      },
    } as unknown as Db;
    const devApp = createApp({ settings, db: coalesceDb, redis: () => null });
    const d1 = devApp.request("/api/devices", { headers: auth });
    await lagStartedP;
    const d2 = devApp.request("/api/devices?include_archived=1", { headers: auth });
    await new Promise((r) => setTimeout(r, 15));
    releaseLag();
    const [dr1, dr2] = await Promise.all([d1, d2]);
    expect(dr1.status).toBe(200);
    expect(dr2.status).toBe(200);
    // Only 1 lag + 1 audit query across both concurrent requests!
    expect(executeCount).toBe(2);

    // 5e-c) parseConversationPage matches countConversationMessages + parseConversation in a single pass
    const jsonl = [
      JSON.stringify({ type: "user", message: { role: "user", content: "q1" }, timestamp: "2026-12-24T00:00:01Z" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "a1" }, timestamp: "2026-12-24T00:00:02Z" }),
      JSON.stringify({ type: "user", message: { role: "user", content: "q2" }, timestamp: "2026-12-24T00:00:03Z" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "a2" }, timestamp: "2026-12-24T00:00:04Z" }),
    ].join("\n");
    const singlePass = parseConversationPage(jsonl, "claude_code", 1, 2);
    expect(singlePass.total).toBe(countConversationMessages(jsonl, "claude_code"));
    expect(singlePass.messages).toEqual(parseConversation(jsonl, "claude_code", 1, 2));

    // 5e-d) GET /api/documents/:docId does not block on accessLogs insert failure
    const diagEvents: string[] = [];
    setServerDiagSink((line) => diagEvents.push(line));
    const docDb = {
      select: () => {
        let tbl = "";
        const chain: Record<string, unknown> = {
          from: (t: unknown) => {
            const sym = Object.getOwnPropertySymbols(t as object).find((s) => s.toString().includes("Name"));
            tbl = sym ? String((t as Record<symbol, unknown>)[sym]) : "";
            return chain;
          },
          where: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            const rows =
              tbl === "users"
                ? [owner]
                : [
                    {
                      id: DOC_ID,
                      toolId: "claude_code",
                      projectId: null,
                      machineId: MACH_ID,
                      relativePath: "notes/a.md",
                      category: "note",
                      contentType: "markdown",
                      title: "Note A",
                      fileSizeBytes: 5,
                      visibility: "private",
                      needsReview: false,
                      aiSummary: null,
                      syncedAt: "2026-12-24T00:00:00Z",
                      sourceModifiedAt: "2026-12-24T00:00:00Z",
                      createdAt: "2026-12-24T00:00:00Z",
                      updatedAt: "2026-12-24T00:00:00Z",
                      content: "hello",
                      metadata: {},
                    },
                  ];
            return Promise.resolve(rows).then(res, rej);
          },
        };
        return chain;
      },
      insert: () => ({
        values: () => Promise.reject(new Error("access_logs write failed")),
      }),
    } as unknown as Db;
    const docApp = createApp({ settings, db: docDb, redis: () => null });
    const docRes = await docApp.request(`/api/documents/${DOC_ID}`, { headers: auth });
    expect(docRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 15));
    expect(diagEvents.some((line) => line.includes("documents.view.accessLog"))).toBe(true);

    // 6) POST /api/profile/injection/status only invalidates profile:summary, preserving profile_injection & skills_injection
    const kv = new Map<string, string>();
    const fakeRedis = {
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      },
      del: async (...ks: string[]) => {
        for (const k of ks) kv.delete(k);
        return ks.length;
      },
      scan: async (_cursor: string, _m: string, pat: string) => {
        const prefix = pat.replace(/\*$/, "");
        return ["0", [...kv.keys()].filter((k) => k.startsWith(prefix))];
      },
    } as unknown as Redis;
    await cacheSet(fakeRedis, `profile:summary:${owner.id}`, { v: 1 }, 60);
    await cacheSet(fakeRedis, `profile_injection:${owner.id}:dev-1`, { v: 1 }, 60);
    await cacheSet(fakeRedis, `skills_injection:${owner.id}:dev-1`, { v: 1 }, 60);

    const profQ = makeQueueDb([[owner], [devMachine]]);
    const profApp = createApp({ settings, db: profQ.db, redis: () => fakeRedis });
    const statusRes = await profApp.request("/api/profile/injection/status", {
      method: "POST",
      headers: { "x-collector-token": owner.collectorToken!, "x-device-id": devMachine.collectorTokenHash, "content-type": "application/json" },
      body: JSON.stringify({ version: 2, results: { claude_code: "ok" } }),
    });
    expect(statusRes.status).toBe(200);
    expect(await cacheGet(fakeRedis, `profile:summary:${owner.id}`)).toBeNull();
    expect(await cacheGet(fakeRedis, `profile_injection:${owner.id}:dev-1`)).toEqual({ v: 1 });
    expect(await cacheGet(fakeRedis, `skills_injection:${owner.id}:dev-1`)).toEqual({ v: 1 });

    // 6) deliverTask uses UPDATE ... RETURNING without extra SELECT on normal dispatch
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "sendTask").mockResolvedValue(true);
    const dispatchQ = makeQueueDb([]);
    const delivered = await deliverTask(
      dispatchQ.db,
      {
        id: DOC_ID,
        deviceId: "dev-hash-r9",
        machineId: MACH_ID,
        userId: owner.id,
        action: "shell",
        payload: { command: "pwd" },
        status: "queued",
        exitCode: null,
        stdout: null,
        stderr: null,
        error: null,
        alerts: [],
        events: [],
        sessionId: null,
        timeoutSeconds: 30,
        createdAt: "2026-12-24T00:00:00Z",
        dispatchedAt: null,
        finishedAt: null,
      },
      devMachine as never,
    );
    expect(delivered.sent).toBe(true);
    expect(dispatchQ.captured.updates[0]!.returningCalled).toBe(true);
    expect(dispatchQ.captured.selectCols).toHaveLength(0);

    // 6) runTitleBackfill uses left(..., 4096) for agent- and position('"aiTitle"') for Claude .jsonl
    const recentNow = new Date().toISOString();
    const backfillQ = makeQueueDb([
      [
        { id: DOC_ID, title: "agent-123", metadata: {}, relativePath: "projects/p/subagents/agent-123.jsonl", updatedAt: recentNow },
        { id: PROJ_ID, title: "My Valid Title", metadata: {}, relativePath: "projects/p/main.jsonl", updatedAt: recentNow },
      ],
      [{ content: "" }], // agent- left(4096)
      [], // agent- conversation_messages fallback
      [], // Claude .jsonl position('"aiTitle"') -> 0 rows
    ]);
    await runTitleBackfill({ db: backfillQ.db, settings, redis: () => null } as never);
    const agentCols = backfillQ.captured.selectCols[1]!;
    expect(compileSql(agentCols.content).sql).toContain("left(");
    expect(compileSql(agentCols.content).sql).toContain("4096");
    expect(backfillQ.captured.wheres.some((w) => w.sql.includes("position('\"aiTitle\"'"))).toBe(true);
  });
});
