// Round 11 Ingest Hot-Path L1 Machine Cache & Modularization Regressions (2026-12-26)
import { readFile } from "node:fs/promises";

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearAuthUserCacheForTests, type UserRow } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { enqueueCommand } from "../src/routes/devices";
import {
  clearMachineLookupCacheForTests,
  getCachedMachine,
  invalidateMachineLookupCache,
  isCacheableMachine,
  MACHINE_LOOKUP_CACHE_MAX,
  MACHINE_LOOKUP_CACHE_TTL_MS,
  machineScopedLookupKey,
  machineTokenLookupKey,
  setCachedMachine,
} from "../src/services/device-cache";
import { mergeDuplicateMachines, type MachineRow } from "../src/services/device-merge";
import { clearDeviceReportsForTests, recordOwner, setCachedDeviceQuotas } from "../src/services/device-reports";
import { ensureDeviceWithState, HEARTBEAT_WRITE_EVERY_MS } from "../src/services/device-service";
import * as ingestService from "../src/services/ingest-service";
import { clearUserMachineIdsCacheForTests } from "../src/services/visibility";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "perf-round11-ingest-secret-key-32-chars!!";
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_A_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_B_ID = "33333333-3333-4333-8333-333333333333";
const MACH_A_ID = "44444444-4444-4444-8444-444444444444";
const MACH_B_ID = "55555555-5555-4555-8555-555555555555";
const DOC_ID = "66666666-6666-4666-8666-666666666666";
const pg = new PgDialect();

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  try {
    return pg.sqlToQuery(expr as SQL);
  } catch {
    return { sql: "", params: [] };
  }
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "r11-global-collector-token",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Partial<UserRow> = {}): UserRow {
  const now = new Date().toISOString();
  return {
    id: OWNER_ID,
    email: "owner@example.com",
    name: "Owner",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: null,
    collectorToken: "tok-owner-r11",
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
    id: MACH_A_ID,
    name: "MacBook (Darwin)",
    collectorTokenHash: "dev-hash-a",
    collectorVersion: "1.0.200",
    userId: OWNER_ID,
    lastHeartbeat: now,
    createdAt: now,
    remoteExecKey: "exec-key-a",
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

function makeQueueDb(
  selectQueue: unknown[][] = [],
  updateReturningQueue: unknown[][] = [],
) {
  const captured = {
    selectCols: [] as (Record<string, unknown> | undefined)[],
    wheres: [] as { sql: string; params: unknown[] }[],
    executes: [] as { sql: string; params: unknown[] }[],
    updates: [] as { set: Record<string, unknown>; where?: { sql: string; params: unknown[] } }[],
    inserts: [] as { values: unknown }[],
    txStarted: 0,
  };
  let selIdx = 0;
  let updRetIdx = 0;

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
      return [];
    },
    insert: () => ({
      values: (vals: unknown) => {
        captured.inserts.push({ values: vals });
        const rows = Array.isArray(vals) ? vals : [vals];
        const chain: Record<string, unknown> = {
          onConflictDoNothing: () => chain,
          onConflictDoUpdate: () => chain,
          returning: async () => rows,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
        };
        return chain;
      },
    }),
    update: () => ({
      set: (patch: Record<string, unknown>) => {
        const entry: { set: Record<string, unknown>; where?: { sql: string; params: unknown[] } } = { set: patch };
        captured.updates.push(entry);
        const chain: Record<string, unknown> = {
          where: (expr: unknown) => {
            if (expr) entry.where = compileSql(expr);
            return chain;
          },
          returning: async () => {
            const custom = updateReturningQueue[updRetIdx++];
            return custom ?? [{ ...makeMachine(), ...patch }];
          },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return chain;
      },
    }),
    delete: () => ({
      where: async () => [],
    }),
    transaction: async <T>(fn: (tx: Db) => Promise<T>): Promise<T> => {
      captured.txStarted += 1;
      return fn(db as unknown as Db);
    },
  };
  return { db: db as unknown as Db, captured };
}

beforeEach(() => {
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearUserMachineIdsCacheForTests();
  clearMachineLookupCacheForTests();
  clearDeviceReportsForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  l1ClearForTests();
  clearAuthUserCacheForTests();
  clearUserMachineIdsCacheForTests();
  clearMachineLookupCacheForTests();
  clearDeviceReportsForTests();
});

describe("Round 11 Task 1: Machine Lookup L1 Cache (device-cache, device-service, quotas, devices, device-merge)", () => {
  it("ensureDeviceWithState caches active unmerged devices per-Db, preserves heartbeat throttling, and refreshes on updates", async () => {
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 11, 26, 12, 0, 0);
    vi.setSystemTime(baseMs);

    const activeMachine = makeMachine({
      lastHeartbeat: new Date(baseMs - 5_000).toISOString(),
      collectStatus: { scanned: 10, reported_at: new Date(baseMs - 5_000).toISOString() },
    });
    const q1 = makeQueueDb(
      [[activeMachine], [activeMachine]],
      [[{ ...activeMachine, collectStatus: { scanned: 15, reported_at: new Date(baseMs + 2_000).toISOString() } }]],
    );

    // 1st call: misses cache -> 1 SELECT, 0 UPDATEs -> caches active machine
    const r1 = await ensureDeviceWithState(q1.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID, {
      collectStatus: { scanned: 10 },
    });
    expect(r1.machine.id).toBe(MACH_A_ID);
    expect(q1.captured.selectCols).toHaveLength(1);
    expect(q1.captured.updates).toHaveLength(0);

    // 2nd & 3rd calls within 30s TTL: hit L1 cache -> 0 additional SELECTs, 0 UPDATEs
    vi.setSystemTime(baseMs + 1_000);
    await ensureDeviceWithState(q1.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID, {
      collectStatus: { scanned: 10 },
    });
    await ensureDeviceWithState(q1.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID);
    expect(q1.captured.selectCols).toHaveLength(1);
    expect(q1.captured.updates).toHaveLength(0);

    // Changed collectStatus still writes DB on cache hit and refreshes cache in-place
    vi.setSystemTime(baseMs + 2_000);
    await ensureDeviceWithState(q1.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID, {
      collectStatus: { scanned: 15 },
    });
    expect(q1.captured.selectCols).toHaveLength(1);
    expect(q1.captured.updates).toHaveLength(1);

    // Subsequent call with same scanned=15 sees refreshed cached collectStatus -> 0 SELECTs, 0 UPDATEs
    vi.setSystemTime(baseMs + 3_000);
    await ensureDeviceWithState(q1.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID, {
      collectStatus: { scanned: 15 },
    });
    expect(q1.captured.selectCols).toHaveLength(1);
    expect(q1.captured.updates).toHaveLength(1);

    // Separate Db instance is isolated via WeakMap (must hit its own DB)
    const qOther = makeQueueDb([[activeMachine]]);
    await ensureDeviceWithState(qOther.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID);
    expect(qOther.captured.selectCols).toHaveLength(1);

    // After 30s TTL expires -> misses cache and queries DB again; > 60s triggers throttled heartbeat write
    vi.setSystemTime(baseMs + MACHINE_LOOKUP_CACHE_TTL_MS + HEARTBEAT_WRITE_EVERY_MS);
    await ensureDeviceWithState(q1.db, "dev-hash-a", "MacBook (Darwin)", "darwin", OWNER_ID);
    expect(q1.captured.selectCols).toHaveLength(2);
    expect(q1.captured.updates).toHaveLength(2);
    expect(q1.captured.updates[1]!.set).toHaveProperty("lastHeartbeat");
  });

  it("never caches null, archived, or merged machines, and enforces the 256-entry per-Db LRU cap", async () => {
    const { db } = makeQueueDb([]);
    const archived = makeMachine({ isArchived: true, archivedAt: new Date().toISOString() });
    const merged = makeMachine({ mergedInto: MACH_B_ID, collectorTokenHash: "old-merged-tok" });

    expect(isCacheableMachine(null)).toBe(false);
    expect(isCacheableMachine(archived)).toBe(false);
    expect(isCacheableMachine(merged)).toBe(false);
    expect(isCacheableMachine(makeMachine())).toBe(true);

    setCachedMachine(db, machineTokenLookupKey(archived.collectorTokenHash), archived);
    setCachedMachine(db, machineTokenLookupKey(merged.collectorTokenHash), merged);
    expect(getCachedMachine(db, machineTokenLookupKey(archived.collectorTokenHash))).toBeNull();
    expect(getCachedMachine(db, machineTokenLookupKey(merged.collectorTokenHash))).toBeNull();

    // Ensure merged machine lookup in ensureDeviceWithState never caches the old merged token
    const target = makeMachine({ id: MACH_B_ID, collectorTokenHash: "new-active-tok" });
    const mergedDb = makeQueueDb([
      [merged], // 1st ensureDeviceWithState lookup
      [target], // resolveMerged
      [merged], // 2nd ensureDeviceWithState lookup (must NOT have been cached!)
      [target], // resolveMerged
    ]);
    const m1 = await ensureDeviceWithState(mergedDb.db, "old-merged-tok", "MacBook (Darwin)", "darwin", OWNER_ID);
    const m2 = await ensureDeviceWithState(mergedDb.db, "old-merged-tok", "MacBook (Darwin)", "darwin", OWNER_ID);
    expect(m1.machine.id).toBe(MACH_B_ID);
    expect(m2.machine.id).toBe(MACH_B_ID);
    expect(mergedDb.captured.selectCols).toHaveLength(4);
    expect(getCachedMachine(mergedDb.db, machineTokenLookupKey("old-merged-tok"))).toBeNull();

    // Bounded capacity: inserting MACHINE_LOOKUP_CACHE_MAX + 20 distinct keys evicts oldest entries
    const capDb = makeQueueDb([]).db;
    const total = MACHINE_LOOKUP_CACHE_MAX + 20;
    for (let i = 0; i < total; i++) {
      const m = makeMachine({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        collectorTokenHash: `tok-${i}`,
      });
      setCachedMachine(capDb, machineTokenLookupKey(m.collectorTokenHash), m);
    }
    expect(getCachedMachine(capDb, machineTokenLookupKey("tok-0"))).toBeNull();
    expect(getCachedMachine(capDb, machineTokenLookupKey("tok-19"))).toBeNull();
    expect(getCachedMachine(capDb, machineTokenLookupKey("tok-20"))?.collectorTokenHash).toBe("tok-20");
    expect(getCachedMachine(capDb, machineTokenLookupKey(`tok-${total - 1}`))?.collectorTokenHash).toBe(`tok-${total - 1}`);
  });

  it("caches GET /api/agent/quotas findMachine per tenant scope, never caches archived/null, and invalidates on archive/unarchive/rename/merge", async () => {
    const settings = makeSettings();
    const memberA = makeUser({ id: MEMBER_A_ID, role: "member", email: "a@example.com" });
    const memberB = makeUser({ id: MEMBER_B_ID, role: "member", email: "b@example.com" });
    const jwtA = await createAccessToken(memberA.id, memberA.role, SECRET, 60);
    const jwtB = await createAccessToken(memberB.id, memberB.role, SECRET, 60);

    const machA = makeMachine({ id: MACH_A_ID, name: "MacBook (Darwin)", collectorTokenHash: "tok-mac-a", userId: memberA.id });
    recordOwner(["tok-mac-a", "MacBook (Darwin)", "MacBook", MACH_A_ID], memberA.id);
    setCachedDeviceQuotas(
      "tok-mac-a",
      { tools: { claude_code: { available: true, remaining_percent: 80 } } },
      "MacBook (Darwin)",
      MACH_A_ID,
    );
    vi.spyOn(wsManager, "hasDevice").mockImplementation((id) => id === "tok-mac-a");

    // 1) Repeated GET /api/agent/quotas?device_id=MacBook for memberA hits L1 cache (1 machines SELECT total)
    const quotaQ = makeQueueDb([
      [memberA], // currentUser #1 (cached in auth L1)
      [machA], // findMachine #1 -> cached under q:<memberA.id>:MacBook
      [memberB], // currentUser for memberB
      [], // findMachine for memberB -> miss (NOT shared with memberA, NOT cached!)
      [], // hasAnyOnlineUserDevice / or fallback
      [machA], // findMachine for memberA after archive invalidation
    ]);
    const app = createApp({ settings, db: quotaQ.db, redis: () => null });

    const r1 = await app.request("/api/agent/quotas?device_id=MacBook", { headers: { authorization: `Bearer ${jwtA}` } });
    const r2 = await app.request("/api/agent/quotas?device_id=MacBook", { headers: { authorization: `Bearer ${jwtA}` } });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(quotaQ.captured.selectCols).toHaveLength(2); // 1 user + 1 machine; 2nd request did 0 DB selects!

    // Member B querying same device name does NOT get Member A's cached machine
    const rB = await app.request("/api/agent/quotas?device_id=MacBook", { headers: { authorization: `Bearer ${jwtB}` } });
    expect(rB.status).toBe(200);
    const bodyB = (await rB.json()) as Record<string, unknown>;
    expect(bodyB.is_fallback).toBe(true);

    // Invalidating by machine.id evicts the q:<memberA.id>:MacBook alias immediately
    invalidateMachineLookupCache(quotaQ.db, MACH_A_ID, { broadcast: false });
    expect(getCachedMachine(quotaQ.db, machineScopedLookupKey(memberA.id, "MacBook"))).toBeNull();

    // 2) Archive route invalidates L1 lookup cache for the archived machine
    const archQ = makeQueueDb([[memberA], [machA]]);
    setCachedMachine(archQ.db, machineTokenLookupKey(machA.collectorTokenHash), machA);
    setCachedMachine(archQ.db, machineScopedLookupKey(memberA.id, "MacBook"), machA);
    const archApp = createApp({ settings, db: archQ.db, redis: () => null });
    const archRes = await archApp.request(`/api/devices/${MACH_A_ID}/archive`, {
      method: "POST",
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(archRes.status).toBe(200);
    expect(getCachedMachine(archQ.db, machineTokenLookupKey(machA.collectorTokenHash))).toBeNull();
    expect(getCachedMachine(archQ.db, machineScopedLookupKey(memberA.id, "MacBook"))).toBeNull();

    // 3) Rename via ensureDeviceWithState invalidates old scoped alias and refreshes token entry
    const renameDb = makeQueueDb(
      [],
      [[{ ...machA, name: "MacBook-Pro (Darwin)" }]],
    );
    setCachedMachine(renameDb.db, machineTokenLookupKey(machA.collectorTokenHash), machA);
    setCachedMachine(renameDb.db, machineScopedLookupKey(memberA.id, "MacBook"), machA);
    await ensureDeviceWithState(renameDb.db, machA.collectorTokenHash, "MacBook-Pro (Darwin)", "darwin", memberA.id);
    expect(getCachedMachine(renameDb.db, machineScopedLookupKey(memberA.id, "MacBook"))).toBeNull();
    expect(getCachedMachine(renameDb.db, machineTokenLookupKey(machA.collectorTokenHash))?.name).toBe("MacBook-Pro (Darwin)");

    // 4) mergeDuplicateMachines invalidates L1 lookup cache after merge commit
    const oldDup = makeMachine({
      id: MACH_A_ID,
      name: "mini.local (Darwin)",
      collectorTokenHash: "dup-old",
      userId: memberA.id,
      lastHeartbeat: "2026-12-01T00:00:00Z",
    });
    const curDup = makeMachine({
      id: MACH_B_ID,
      name: "mini.local (Darwin)",
      collectorTokenHash: "dup-cur",
      userId: memberA.id,
      lastHeartbeat: "2026-12-26T00:00:00Z",
    });
    const mergeQ = makeQueueDb([
      [oldDup, curDup], // select all machines
      [], // documents target
      [], // documents source
      [], // syncState target
      [], // syncState source
      [], // deviceTasks
    ]);
    setCachedMachine(mergeQ.db, machineTokenLookupKey("dup-old"), oldDup);
    setCachedMachine(mergeQ.db, machineTokenLookupKey("dup-cur"), curDup);
    const merged = await mergeDuplicateMachines(mergeQ.db);
    expect(merged).toHaveLength(1);
    expect(getCachedMachine(mergeQ.db, machineTokenLookupKey("dup-old"))).toBeNull();
    expect(getCachedMachine(mergeQ.db, machineTokenLookupKey("dup-cur"))).toBeNull();
  });

  it("caches GET /api/devices/commands + POST /ack machine lookup and invalidates on heartbeat remoteExecKey write", async () => {
    const settings = makeSettings({ MEMENTO_REMOTE_EXEC: "1" });
    const owner = makeUser();
    const mach = makeMachine({ userId: owner.id, remoteExecKey: null });

    // /api/devices/commands + /ack: 1 machine SELECT shared across both calls
    const cmdId = await enqueueCommand(mach.collectorTokenHash, "resync");
    const cmdQ = makeQueueDb([[owner], [mach]]);
    const cmdApp = createApp({ settings, db: cmdQ.db, redis: () => null });
    const pollRes = await cmdApp.request("/api/devices/commands", {
      headers: { "x-collector-token": owner.collectorToken!, "x-device-id": mach.collectorTokenHash },
    });
    expect(pollRes.status).toBe(200);
    const ackRes = await cmdApp.request(`/api/devices/commands/${cmdId}/ack`, {
      method: "POST",
      headers: { "x-collector-token": owner.collectorToken!, "x-device-id": mach.collectorTokenHash },
    });
    expect(ackRes.status).toBe(200);
    expect(cmdQ.captured.selectCols).toHaveLength(2); // 1 user + 1 machine total across both requests

    // Heartbeat writing initial remoteExecKey invalidates cached null remoteExecKey
    const hbQ = makeQueueDb([[owner], [mach]]);
    const hbApp = createApp({ settings, db: hbQ.db, redis: () => null });
    const hbRes = await hbApp.request("/api/ingest/heartbeat", {
      method: "POST",
      headers: {
        "x-collector-token": owner.collectorToken!,
        "x-device-id": mach.collectorTokenHash,
        "x-device-name": mach.name,
        "x-device-platform": "darwin",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(hbRes.status).toBe(200);
    const hbJson = (await hbRes.json()) as Record<string, unknown>;
    expect(typeof hbJson.remote_exec_key).toBe("string");
    expect(getCachedMachine(hbQ.db, machineTokenLookupKey(mach.collectorTokenHash))).toBeNull();
  });
});

describe("Round 11 Task 2: ingest-service.ts slimming (< 950 lines), blueprint anchors, export parity & conversations projection", () => {
  it("keeps ingest-service.ts strictly under 950 lines while preserving all required blueprint & test literal anchors", async () => {
    const src = await readFile(new URL("../src/services/ingest-service.ts", import.meta.url), "utf8");
    const lineCount = src.split("\n").length;
    expect(lineCount).toBeLessThan(950);

    const requiredAnchors = [
      "dropExcluded(",
      "scheduleForDocument(",
      "titleFromUserMessages",
      "stripInjectedContext",
      "isJunkOrUuidTitle",
      "ensureProject",
      "cleanSourcePath",
      "await ensureTool(db, toolId)",
      "async function findParentDocTitle(",
    ] as const;
    for (const anchor of requiredAnchors) {
      expect(src, `missing required literal anchor ${anchor}`).toContain(anchor);
    }
    expect(src).not.toContain("totalFiles: Number(cntRow?.c ?? 0)");
  });

  it("preserves 100% of ingest-service.ts exported API surface and core pure behavior", () => {
    const expectedExports = [
      "isAgentInjectedMessage",
      "stripMementoContext",
      "TOOL_DISPLAY_NAMES",
      "isJunkOrUuidTitle",
      "safeDecodePbtxtString",
      "stripInjectedContext",
      "titleFromUserMessages",
      "extractCustomTitle",
      "inferCategory",
      "parentSessionIdFromContent",
      "extractLatestAiTitle",
      "IGNORE_PROJECT_NAMES",
      "isInvalidProjectName",
      "isJunkProject",
      "prettifyProjectName",
      "cleanSourcePath",
      "extractWorkspaceFromContent",
      "markToolKnown",
      "clearKnownToolsCacheForTests",
      "ensureTool",
      "ensureProject",
      "OffsetMismatch",
      "sliceLockKey",
      "lockSlice",
      "claimSlice",
      "latestTime",
      "computeSourceTime",
      "createIngestSideEffects",
      "SYNCED_AT_THROTTLE_MS",
      "DOC_VERSION_THROTTLE_MS",
      "resetDocVersionThrottleForTests",
      "flushIngestSideEffects",
      "ingestFile",
      "invalidateMachineLookupCache",
      "clearMachineLookupCacheForTests",
    ] as const;

    for (const sym of expectedExports) {
      expect((ingestService as Record<string, unknown>)[sym], `missing export ${sym}`).toBeDefined();
    }

    expect(ingestService.isJunkOrUuidTitle("transcript.jsonl")).toBe(true);
    expect(ingestService.isJunkOrUuidTitle("重构采集入库热路径")).toBe(false);
    expect(ingestService.stripInjectedContext("用户：优化设备查询")).toBe("优化设备查询");
    expect(ingestService.titleFromUserMessages(["【前文对话历史】\n用户：重构 ingest"])).toBe("重构 ingest");
    expect(ingestService.cleanSourcePath("file:///Users/dev/memento/")).toBe("/Users/dev/memento");
    expect(ingestService.prettifyProjectName("-Users-alice-dev-memento")).toBe("memento");
    expect(ingestService.inferCategory("obsidian", "notes", "markdown", "a.md")).toBe("note");
    expect(ingestService.sliceLockKey("m1", "claude_code", "a.jsonl")).toBe("slice|m1|claude_code|a.jsonl");
  });

  it("GET /api/conversations/:doc_id/messages uses explicit column projection and preserves paginated API contract", async () => {
    const settings = makeSettings();
    const owner = makeUser();
    const jwt = await createAccessToken(owner.id, owner.role, SECRET, 60);
    const nowIso = "2026-12-26T10:00:00.000Z";
    const convQ = makeQueueDb([
      [owner], // currentUser
      [{ id: DOC_ID, toolId: "claude_code", machineId: MACH_A_ID }], // doc ownership check
      [{ c: 2 }], // count(*)
      [
        {
          id: 101n,
          lineNumber: 1,
          messageType: "user",
          role: "user",
          content: "hello",
          metadata: { status: "ok" },
          timestamp: nowIso,
        },
      ], // paginated projected rows
    ]);
    const app = createApp({ settings, db: convQ.db, redis: () => null });
    const res = await app.request(`/api/conversations/${DOC_ID}/messages?offset=0&limit=1`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; offset: number; limit: number; messages: Record<string, unknown>[] };
    expect(body).toEqual({
      total: 2,
      offset: 0,
      limit: 1,
      messages: [
        {
          id: 101,
          line_number: 1,
          role: "user",
          content: "hello",
          thinking: null,
          tool_name: "",
          tool_input: "",
          status: "ok",
          exit_code: null,
          error: null,
          timestamp: "2026-12-26T10:00:00+00:00",
          raw_type: "user",
        },
      ],
    });
    // Verify the 4th select (messages query) passed an explicit projection object without documentId/createdAt
    const msgCols = convQ.captured.selectCols[3];
    expect(msgCols).toBeDefined();
    expect(Object.keys(msgCols!).sort()).toEqual([
      "content",
      "id",
      "lineNumber",
      "messageType",
      "metadata",
      "role",
      "timestamp",
    ]);
  });
});
