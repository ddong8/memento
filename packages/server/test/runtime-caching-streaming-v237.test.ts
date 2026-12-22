// Regression & unit tests for Memento v1.0.237 Worker 2:
// 1) P0: plan-service/watch.ts triple rolling-deploy fix (10s DB poll throttle, activity-based deadline, keepClusterClaim on detach)
// 2) P0: /api/public/stats 60s Redis+L1+singleflight+reltuples & /api/system/update/* redirect/YAML Redis+L1+singleflight
// 3) P1: /api/ingest/discovery hash short-circuit, tasks.ts user-scoped capability dedupe, ask-conversations single-read + projIdMap + reconcile TTL + session-timeline LIKE miss negative cache
// 4) P1: SSE cancel abort + backpressure, askRuns.drain() pre-handover cluster.flush() ordering, AsyncQueue control-event protection, orchestrator 10s DB poll cadence
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import { cacheGet, cacheSet, l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { handleAgentCapabilitiesMessage, capabilitiesSignature } from "../src/routes/tasks";
import { PUBLIC_STATS_CACHE_KEY } from "../src/routes/tools";
import {
  computeRedirectCacheTtlSec,
  REDIS_REDIRECT_PREFIX,
  REDIS_YAML_PREFIX,
  resetReleaseCache,
} from "../src/routes/updates";
import { AskRun, AskRunRegistry } from "../src/services/ask-runs";
import * as askRunRemote from "../src/services/ask-run-remote";
import { createSseRunStream, SSE_STREAM_HIGH_WATER_MARK } from "../src/services/ask-stream/persistence";
import {
  clearReconcileCacheForTests,
  reconcileConversationConfigFromBinding,
} from "../src/services/ask-store/config-and-session";
import { cluster } from "../src/services/cluster";
import { DETACH_DEVICE_TASK } from "../src/services/detach";
import { clearDeviceReportsForTests, getCachedDeviceCapabilities } from "../src/services/device-reports";
import { ORCHESTRATOR_DB_POLL_INTERVAL_MS, runOnDevice } from "../src/services/orchestrator";
import * as planStore from "../src/services/plan-service/store";
import { WATCH_DB_POLL_INTERVAL_MS, watchTask } from "../src/services/plan-service/watch";
import {
  clearSessionLikeMissCacheForTests,
  scheduleForDocument,
  syncConversation,
} from "../src/services/session-timeline";
import { AsyncQueue, wsManager } from "../src/services/ws-manager";

const pg = new PgDialect();
const TEST_SECRET = "test-v237-secret-key-placeholder";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const CONV_ID = "33333333-3333-4333-8333-333333333333";
const PROJ_ID = "44444444-4444-4444-8444-444444444444";
const TASK_ID = "55555555-5555-4555-8555-555555555555";
const MACHINE_ID = "66666666-6666-4666-8666-666666666666";
const DOC_ID = "77777777-7777-4777-8777-777777777777";

function compileSql(expr: unknown): { sql: string; params: unknown[] } {
  return pg.sqlToQuery(expr as SQL);
}

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: TEST_SECRET,
    MEMENTO_COLLECTOR_TOKEN: "test-collector-token",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_REMOTE_EXEC: "1",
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
    role: "owner",
    status: "active",
    hashedPassword: "dummy-password-hash",
    collectorToken: "test-user-collector-token",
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

function makeMockRedis() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  const published: { channel: string; message: string }[] = [];
  const counters = new Map<string, number>();

  const redis = {
    store,
    ttls,
    published,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => store.get(k) ?? null)),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      store.set(k, v);
      const exIdx = args.indexOf("EX");
      if (exIdx >= 0 && typeof args[exIdx + 1] === "number") {
        ttls.set(k, args[exIdx + 1] as number);
      }
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    }),
    incr: vi.fn(async (k: string) => {
      const next = (counters.get(k) ?? 0) + 1;
      counters.set(k, next);
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    publish: vi.fn(async (channel: string, message: string) => {
      published.push({ channel, message });
      return 1;
    }),
  };
  return redis as unknown as Redis & {
    store: Map<string, string>;
    ttls: Map<string, number>;
    published: { channel: string; message: string }[];
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    publish: ReturnType<typeof vi.fn>;
  };
}

function makeTrackedDb(
  selectHandler: (info: { table: unknown; cols?: Record<string, unknown>; whereSql: string; callIndex: number }) => unknown[] | Promise<unknown[]>,
  executeHandler?: (sqlInfo: { sql: string; params: unknown[] }) => unknown[] | Promise<unknown[]>,
) {
  let callIndex = 0;
  const selectLog: { table: unknown; cols?: Record<string, unknown>; whereSql: string }[] = [];
  const executeLog: { sql: string; params: unknown[] }[] = [];
  const updateCalls: Record<string, unknown>[] = [];
  const insertCalls: unknown[] = [];

  const makeChain = (cols?: Record<string, unknown>) => {
    let table: unknown = null;
    let whereSql = "";
    const run = () => {
      const idx = callIndex++;
      selectLog.push({ table, cols, whereSql });
      return Promise.resolve(selectHandler({ table, cols, whereSql, callIndex: idx }));
    };
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      leftJoin: () => chain,
      innerJoin: () => chain,
      where: (expr: unknown) => {
        if (expr) whereSql = compileSql(expr).sql;
        return chain;
      },
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: () => chain,
      for: () => chain,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
    };
    return chain;
  };

  const dbObj: Record<string, unknown> = {
    select: (cols?: Record<string, unknown>) => makeChain(cols),
    selectDistinct: (cols?: Record<string, unknown>) => makeChain(cols),
    execute: (expr: unknown) => {
      const compiled = compileSql(expr);
      executeLog.push(compiled);
      return Promise.resolve(executeHandler ? executeHandler(compiled) : []);
    },
    update: () => ({
      set: (patch: Record<string, unknown>) => {
        updateCalls.push(patch);
        const updChain: Record<string, unknown> = {
          where: () => updChain,
          returning: async () => [patch],
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return updChain;
      },
    }),
    insert: () => ({
      values: (vals: unknown) => {
        insertCalls.push(vals);
        const insChain: Record<string, unknown> = {
          onConflictDoUpdate: () => insChain,
          onConflictDoNothing: () => insChain,
          returning: async () => [vals],
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve([]).then(res, rej),
        };
        return insChain;
      },
    }),
    transaction: async (cb: (tx: Db) => Promise<unknown>) => cb(dbObj as unknown as Db),
  };

  return { db: dbObj as unknown as Db, selectLog, executeLog, updateCalls, insertCalls };
}

afterEach(() => {
  vi.restoreAllMocks();
  l1ClearForTests();
  resetReleaseCache();
  clearDeviceReportsForTests();
  clearReconcileCacheForTests();
  clearSessionLikeMissCacheForTests();
});

// ============================================================================
// 1. P0: plan-service/watch.ts triple rolling-deploy bug fixes
// ============================================================================
describe("1. P0 plan-service/watch.ts rolling-deploy & activity-deadline fixes", () => {
  it("throttles DB polling across task_chunk/agent_event/task_progress bursts and immediately re-probes on task_finished", async () => {
    expect(WATCH_DB_POLL_INTERVAL_MS).toBe(10_000);
    let taskFinishedInDb = false;
    const { db, selectLog } = makeTrackedDb(() => {
      if (taskFinishedInDb) {
        return [
          {
            id: TASK_ID,
            action: "agent",
            status: "succeeded",
            finishedAt: new Date().toISOString(),
            createdAt: new Date(Date.now() - 10_000).toISOString(),
            dispatchedAt: new Date(Date.now() - 9_000).toISOString(),
            timeoutSeconds: 600,
            exitCode: 0,
            stdout: "step completed",
            stderr: "",
            error: null,
            events: [],
            sessionId: "sess-1",
          },
        ];
      }
      return [
        {
          id: TASK_ID,
          action: "agent",
          status: "running",
          finishedAt: null,
          createdAt: new Date(Date.now() - 10_000).toISOString(),
          dispatchedAt: new Date(Date.now() - 9_000).toISOString(),
          timeoutSeconds: 600,
        },
      ];
    });

    const finishSpy = vi.spyOn(planStore, "finishStep").mockResolvedValue(undefined as never);
    const ac = new AbortController();
    const deps = { db, settings: makeSettings(), redis: () => null } as never;

    const watchPromise = watchTask(deps, "plan-1", "step-1", 1, TASK_ID, ac.signal, {
      pollIntervalMs: 10_000,
      tickMs: 2_000,
    });

    // Wait for initial probe
    await new Promise((r) => setTimeout(r, 30));
    expect(selectLog).toHaveLength(1);

    // Blast 25 streaming activity events — must NOT trigger any extra DB probes within 10s
    for (let i = 0; i < 15; i++) {
      wsManager.pushChunk(TASK_ID, "stdout", `chunk-${i}\n`);
    }
    for (let i = 0; i < 5; i++) {
      wsManager.pushEvent(TASK_ID, { kind: "tool", name: "Read", status: "running" });
    }
    for (let i = 0; i < 5; i++) {
      wsManager.pushProgress(TASK_ID, "running");
    }
    await new Promise((r) => setTimeout(r, 60));
    expect(selectLog).toHaveLength(1);

    // Emit terminal event -> triggers immediate re-probe after 50ms beat and calls finishStep
    taskFinishedInDb = true;
    wsManager.pushFinished(TASK_ID, { status: "succeeded", exit_code: 0, stdout: "step completed" });

    await watchPromise;
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(finishSpy.mock.calls[0]?.[4]).toMatchObject({ status: "succeeded", stdout: "step completed" });
    // 1 initial probe + 1 terminal lightweight probe + 1 full row fetch = 3 total (not 28!)
    expect(selectLog).toHaveLength(3);
  });

  it("uses activity-based createTaskDeadline so active multi-hour plans survive past initial timeout, while silent ones time out", async () => {
    const oldCreated = new Date(Date.now() - 5 * 3600_000).toISOString(); // 5 hours ago (> 0.15s timeout!)
    const { db } = makeTrackedDb(() => [
      {
        id: TASK_ID,
        action: "agent",
        status: "running",
        finishedAt: null,
        createdAt: oldCreated,
        dispatchedAt: oldCreated,
        timeoutSeconds: 0.14, // 140ms inactivity budget with 0ms grace for fast test
      },
    ]);
    const finishSpy = vi.spyOn(planStore, "finishStep").mockResolvedValue(undefined as never);
    const deps = { db, settings: makeSettings(), redis: () => null } as never;

    // 1) Active stream keeps touching deadline past 280ms (2x inactivity budget + 5h old createdAt)
    const ac1 = new AbortController();
    const p1 = watchTask(deps, "plan-active", "step-1", 1, TASK_ID, ac1.signal, {
      pollIntervalMs: 5_000,
      timeoutGraceMs: 0,
      tickMs: 50,
    });
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 55));
      wsManager.pushChunk(TASK_ID, "stdout", `alive-${i}`);
    }
    expect(finishSpy).not.toHaveBeenCalled();
    ac1.abort(DETACH_DEVICE_TASK);
    await p1;
    expect(finishSpy).not.toHaveBeenCalled();

    // 2) Truly silent task past inactivity budget -> reports timeout
    const ac2 = new AbortController();
    await watchTask(deps, "plan-silent", "step-2", 1, TASK_ID, ac2.signal, {
      pollIntervalMs: 5_000,
      timeoutGraceMs: 0,
      tickMs: 40,
    });
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(finishSpy.mock.calls[0]?.[4]).toMatchObject({ status: "timeout" });
  });

  it("passes keepClusterClaim: true to wsManager.unsubscribeTask on DETACH_DEVICE_TASK and false on normal abort", async () => {
    const { db } = makeTrackedDb(() => [
      {
        id: TASK_ID,
        action: "agent",
        status: "running",
        finishedAt: null,
        createdAt: new Date().toISOString(),
        dispatchedAt: new Date().toISOString(),
        timeoutSeconds: 600,
      },
    ]);
    const unsubSpy = vi.spyOn(wsManager, "unsubscribeTask");
    const deps = { db, settings: makeSettings(), redis: () => null } as never;

    // Rolling deploy detach
    const detachAc = new AbortController();
    const pDetach = watchTask(deps, "plan-1", "s1", 1, TASK_ID, detachAc.signal, { tickMs: 200 });
    await new Promise((r) => setTimeout(r, 30));
    detachAc.abort(DETACH_DEVICE_TASK);
    await pDetach;
    expect(unsubSpy).toHaveBeenLastCalledWith(TASK_ID, { keepClusterClaim: true });

    // Normal cancel
    const cancelAc = new AbortController();
    const pCancel = watchTask(deps, "plan-1", "s1", 1, TASK_ID, cancelAc.signal, { tickMs: 200 });
    await new Promise((r) => setTimeout(r, 30));
    cancelAc.abort();
    await pCancel;
    expect(unsubSpy).toHaveBeenLastCalledWith(TASK_ID, { keepClusterClaim: false });
  });
});

// ============================================================================
// 2. P0: /api/public/stats & /api/system/update/* caching + singleflight
// ============================================================================
describe("2. P0 /api/public/stats & /api/system/update/* caching", () => {
  it("GET /api/public/stats coalesces concurrent requests, combines documents queries, uses reltuples > 10k, and caches 60s in L1+Redis", async () => {
    const redis = makeMockRedis();
    let dbDocCalls = 0;
    let dbMsgCountCalls = 0;

    const { db, selectLog, executeLog } = makeTrackedDb(
      async ({ cols }) => {
        // Introduce slight delay so concurrent callers hit in-flight singleflight
        await new Promise((r) => setTimeout(r, 30));
        if (cols && "totalDocs" in cols && "totalTools" in cols) {
          dbDocCalls++;
          return [{ totalDocs: 4200, totalTools: 7 }];
        }
        if (cols && "n" in cols) {
          // Only machines count should run when reltuples > 10_000 (not conversation_messages)
          return [{ n: 12 }];
        }
        dbMsgCountCalls++;
        return [{ n: 999 }];
      },
      async () => [{ est: 250_000 }],
    );

    const app = createApp({ settings: makeSettings(), db, redis: () => redis });
    const responses = await Promise.all([
      app.request("/api/public/stats"),
      app.request("/api/public/stats"),
      app.request("/api/public/stats"),
      app.request("/api/public/stats"),
    ]);
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({
        total_documents: 4200,
        total_messages: 250_000,
        total_devices: 12,
        total_tools: 7,
      });
    }
    // Singleflight: only 1 combined documents query + 1 machines query + 1 reltuples execute across 4 concurrent requests
    expect(dbDocCalls).toBe(1);
    expect(dbMsgCountCalls).toBe(0);
    expect(selectLog).toHaveLength(2);
    expect(executeLog).toHaveLength(1);
    expect(executeLog[0]!.sql).toContain("pg_class");

    // Subsequent call hits L1 cache directly (0 extra DB selects)
    const rCached = await app.request("/api/public/stats");
    expect(rCached.status).toBe(200);
    expect(selectLog).toHaveLength(2);
    expect(await cacheGet(redis, PUBLIC_STATS_CACHE_KEY, 60)).toEqual({
      total_documents: 4200,
      total_messages: 250_000,
      total_devices: 12,
      total_tools: 7,
    });
  });

  it("GET /api/public/stats falls back to exact COUNT on fresh/tiny DBs where reltuples <= 10,000", async () => {
    const { db, selectLog } = makeTrackedDb(
      ({ table, cols }) => {
        const tblName = String((table as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
        if (cols && "totalDocs" in cols) return [{ totalDocs: 5, totalTools: 2 }];
        if (tblName === "conversation_messages") return [{ n: 42 }];
        if (tblName === "machines") return [{ n: 1 }];
        return [{ n: 0 }];
      },
      () => [{ est: -1 }],
    );
    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const r = await app.request("/api/public/stats");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      total_documents: 5,
      total_messages: 42,
      total_devices: 1,
      total_tools: 2,
    });
    // 1 combined docs + 1 exact conversation_messages COUNT + 1 machines COUNT = 3 selects
    expect(selectLog).toHaveLength(3);
  });

  it("computeRedirectCacheTtlSec parses Azure se, S3 X-Amz-Expires, and epoch Expires with 30s safety buffer & 90s cap", () => {
    const now = Date.UTC(2026, 11, 22, 6, 0, 0);
    // Azure SAS expiring in 300s -> 300 - 30 = 270 -> capped at 90s
    expect(computeRedirectCacheTtlSec("https://objects.githubusercontent.com/a.zip?se=2026-12-22T06%3A05%3A00Z", now)).toBe(90);
    // Azure SAS expiring in 75s -> 75 - 30 = 45s
    expect(computeRedirectCacheTtlSec("https://objects.githubusercontent.com/a.zip?se=2026-12-22T06%3A01%3A15Z", now)).toBe(45);
    // Azure SAS expiring in 20s -> <= 30s buffer -> 0 (do not cache)
    expect(computeRedirectCacheTtlSec("https://objects.githubusercontent.com/a.zip?se=2026-12-22T06%3A00%3A20Z", now)).toBe(0);
    // S3 SigV4 X-Amz-Date + X-Amz-Expires=80s -> 80 - 30 = 50s
    expect(computeRedirectCacheTtlSec("https://s3.example.com/a.zip?X-Amz-Date=20261222T060000Z&X-Amz-Expires=80", now)).toBe(50);
    // Unix epoch Expires=now+70s -> 70 - 30 = 40s
    expect(computeRedirectCacheTtlSec(`https://cdn.example.com/a.zip?Expires=${Math.floor(now / 1000) + 70}`, now)).toBe(40);
    // No expiry param -> default 60s
    expect(computeRedirectCacheTtlSec("https://cdn.example.com/a.zip?foo=bar", now)).toBe(60);
  });

  it("caches GitHub presigned 302 redirects (L1+Redis+singleflight) and shares latest*.yml in Redis across cold replicas", async () => {
    const emptyUpdatesDir = mkdtempSync(join(tmpdir(), "memento-empty-updates-"));
    try {
      const redis = makeMockRedis();
      const assetApiUrl = "https://api.github.com/repos/example/memento/releases/assets/101";
      const yamlApiUrl = "https://api.github.com/repos/example/memento/releases/assets/102";
      const futureSe = new Date(Date.now() + 300_000).toISOString();
      const presignedLoc = `https://objects.githubusercontent.com/file.zip?se=${encodeURIComponent(futureSe)}`;
      const releasePayload = {
        tag_name: "v99.0.0",
        assets: [
          { name: "Memento-99.0.0-arm64-mac.zip", url: assetApiUrl, size: 1000 },
          { name: "latest-mac.yml", url: yamlApiUrl, size: 120 },
        ],
      };

      let redirectFetches = 0;
      let yamlFetches = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/releases/latest")) {
          return new Response(JSON.stringify(releasePayload), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === assetApiUrl) {
          redirectFetches++;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(null, { status: 302, headers: { location: presignedLoc } });
        }
        if (url === yamlApiUrl) {
          yamlFetches++;
          await new Promise((r) => setTimeout(r, 20));
          return new Response("version: 99.0.0\npath: Memento-99.0.0-arm64-mac.zip\n", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const settings = makeSettings({
        MEMENTO_GITHUB_REPO: "example/memento",
        GITHUB_TOKEN: "test-gh-token",
        MEMENTO_UPDATES_DIR: emptyUpdatesDir,
      });
      const { db } = makeTrackedDb(() => []);
      const app = createApp({ settings, db, redis: () => redis });

      // 1) Concurrent HEAD + GET on binary asset coalesce into ONE GitHub API redirect fetch
      const [headRes, getRes] = await Promise.all([
        app.request("/api/system/update/Memento-99.0.0-arm64-mac.zip", { method: "HEAD" }),
        app.request("/api/system/update/Memento-99.0.0-arm64-mac.zip", { method: "GET" }),
      ]);
      expect(headRes.status).toBe(302);
      expect(getRes.status).toBe(302);
      expect(headRes.headers.get("location")).toBe(presignedLoc);
      expect(getRes.headers.get("location")).toBe(presignedLoc);
      expect(redirectFetches).toBe(1);
      expect(redis.store.has(`${REDIS_REDIRECT_PREFIX}example/memento:${assetApiUrl}`)).toBe(true);

      // 2) Cold replica (clear L1 caches while keeping Redis warm) serves redirect & YAML directly from Redis!
      const y1 = await app.request("/api/system/update/latest-mac.yml");
      expect(y1.status).toBe(200);
      expect(await y1.text()).toContain("version: 99.0.0");
      expect(yamlFetches).toBe(1);
      expect(redis.store.has(`${REDIS_YAML_PREFIX}example/memento:v99.0.0:latest-mac.yml`)).toBe(true);

      resetReleaseCache(); // Simulate fresh pod with empty L1 but shared Redis
      const coldRedirect = await app.request("/api/system/update/Memento-99.0.0-arm64-mac.zip");
      const coldYaml = await app.request("/api/system/update/latest-mac.yml");
      expect(coldRedirect.status).toBe(302);
      expect(coldRedirect.headers.get("location")).toBe(presignedLoc);
      expect(coldYaml.status).toBe(200);
      expect(await coldYaml.text()).toContain("version: 99.0.0");
      expect(redirectFetches).toBe(1);
      expect(yamlFetches).toBe(1);
    } finally {
      rmSync(emptyUpdatesDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 3. P1: Discovery short-circuit, scoped capability dedupe, conv single-read & LIKE miss cache
// ============================================================================
describe("3. P1 Discovery short-circuit, scoped capability dedupe & conversation hot-path reads", () => {
  it("POST /api/ingest/discovery short-circuits when normalized payload hash matches stored discovery doc (0 ensureTool/ensureProject/cacheBust)", async () => {
    const user = makeUser();
    const redis = makeMockRedis();
    const toolsPayload = {
      claude_code: {
        root: "/Users/alice/.claude",
        projects: [
          { name: "memento", path: "/Users/alice/dev/memento" },
          { name: "filmkit", path: "/Users/alice/dev/filmkit" },
        ],
      },
    };
    const expectedHash = createHash("sha256").update(JSON.stringify(toolsPayload, null, 2), "utf8").digest("hex");

    const { db, selectLog, insertCalls, updateCalls } = makeTrackedDb(({ callIndex }) => {
      if (callIndex === 0) return [user]; // verifyCollectorToken
      if (callIndex === 1) {
        return [
          {
            id: MACHINE_ID,
            name: "Mac-mini",
            collectorTokenHash: "dev-hash-1",
            userId: USER_ID,
            lastHeartbeat: new Date().toISOString(),
            isArchived: false,
            mergedInto: null,
          },
        ]; // ensureDeviceWithState
      }
      if (callIndex === 2) {
        return [{ id: DOC_ID, contentHash: expectedHash }]; // existing discovery doc hash match!
      }
      return [];
    });

    const app = createApp({ settings: makeSettings(), db, redis: () => redis });
    const res = await app.request("/api/ingest/discovery", {
      method: "POST",
      headers: {
        "x-collector-token": "test-user-collector-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        device_id: "dev-hash-1",
        device_name: "Mac-mini",
        platform: "Darwin",
        tools: toolsPayload,
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", tools_discovered: 1, unchanged: true });
    // Exactly 3 selects (user, machine, discovery hash check) and ZERO inserts/updates/Redis busts!
    expect(selectLog).toHaveLength(3);
    expect(insertCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
    expect(redis.publish).not.toHaveBeenCalled();
  });

  it("tasks.ts handleAgentCapabilitiesMessage deduplicates unchanged capabilities and scopes cache bust strictly to devices:list:<userId>:", async () => {
    const redis = makeMockRedis();
    const deps = { redis: () => redis };
    const machine = { id: MACHINE_ID, name: "Mac-mini (Darwin)", userId: USER_ID };

    // Seed cached device lists for BOTH the machine owner and an unrelated user
    await cacheSet(redis, `devices:list:${USER_ID}:False`, { etag: "e1", data: "[]" }, 30);
    await cacheSet(redis, `devices:list:${OTHER_USER_ID}:False`, { etag: "e2", data: "[]" }, 30);
    redis.publish.mockClear();

    // 1) First capability report writes cache and busts ONLY devices:list:<USER_ID>:
    const changed1 = await handleAgentCapabilitiesMessage(deps, machine, "dev-hash-1", {
      claude: { available: true },
      codex: { available: true },
    });
    expect(changed1).toBe(true);
    expect(getCachedDeviceCapabilities("dev-hash-1")).toEqual({
      claude: { available: true },
      codex: { available: true },
    });
    expect(redis.publish).toHaveBeenCalledTimes(1);
    const bustPayload = JSON.parse(redis.published[redis.published.length - 1]!.message) as { prefix: string };
    expect(bustPayload.prefix).toBe(`devices:list:${USER_ID}:`);
    expect(await cacheGet(redis, `devices:list:${USER_ID}:False`)).toBeNull();
    // Unrelated user's device list cache remains warm and untouched!
    expect(await cacheGet(redis, `devices:list:${OTHER_USER_ID}:False`)).toEqual({ etag: "e2", data: "[]" });

    // 2) Identical payload (even with different key order) is a complete no-op (no bust, no write)
    redis.publish.mockClear();
    expect(
      capabilitiesSignature({ codex: { available: true }, claude: { available: true } }),
    ).toBe(capabilitiesSignature({ claude: { available: true }, codex: { available: true } }));
    const changed2 = await handleAgentCapabilitiesMessage(deps, machine, "dev-hash-1", {
      codex: { available: true },
      claude: { available: true },
    });
    expect(changed2).toBe(false);
    expect(redis.publish).not.toHaveBeenCalled();

    // 3) Actual capability change updates cache and busts ONLY owner's prefix again
    const changed3 = await handleAgentCapabilitiesMessage(deps, machine, "dev-hash-1", {
      claude: { available: true },
      codex: { available: true },
      opencode: { protocol: "acp", available: true },
    });
    expect(changed3).toBe(true);
    expect(redis.publish).toHaveBeenCalledTimes(1);
  });

  it("GET /api/ask/conversations/:id issues only 1 ask_conversations SELECT, reuses projIdMap without lookupProjectTitle, and caches reconcileConversationConfigFromBinding", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(user.id, user.role, TEST_SECRET, 60, settings.algorithm);
    const updatedAt = "2026-12-22T05:00:00.000Z";
    const convRow = {
      id: CONV_ID,
      userId: USER_ID,
      title: "Test Conv",
      turnsStorage: "table",
      deviceId: "dev-hash-1",
      cwd: "/Users/alice/dev/memento",
      config: {
        execution_mode: "claude",
        project_id: PROJ_ID,
        session_id: "sid-bound-1",
        agent_session_id: "sid-bound-1",
        document_id: DOC_ID,
        _timeline_hash: "doc-hash-1",
        _timeline_fmt: 10,
        _checked_task_ids: [],
      },
      messageCount: 2,
      createdAt: updatedAt,
      updatedAt,
    };

    const queriedTables: string[] = [];
    const { db } = makeTrackedDb(({ table, cols, whereSql }) => {
      const tblName = String((table as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
      queriedTables.push(tblName);
      if (tblName === "users") return [user];
      if (tblName === "ask_conversations") return [convRow];
      if (tblName === "documents") {
        // Both syncConversation doc check and reconcile doc lookup
        return [{ id: DOC_ID, title: "Test Conv", contentHash: "doc-hash-1", toolId: "claude_code", projectId: PROJ_ID, machineId: MACHINE_ID }];
      }
      if (tblName === "device_tasks") return [];
      if (tblName === "ask_conversation_turns") {
        return [
          { turnIndex: 0, payload: { role: "user", content: "hi" } },
          { turnIndex: 1, payload: { role: "assistant", content: "hello" } },
        ];
      }
      if (tblName === "machines") {
        return [{ id: MACHINE_ID, name: "Mac-mini (Darwin)", collectorTokenHash: "dev-hash-1", userId: USER_ID, mergedInto: null }];
      }
      if (tblName === "projects") {
        // Only getProjectAndMachineMaps should query projects (never a separate lookupProjectTitle!)
        if (cols && "slug" in cols) {
          return [{ id: PROJ_ID, title: "Memento", slug: "claude_code/memento", sourcePath: "/Users/alice/dev/memento" }];
        }
        throw new Error(`Unexpected standalone lookupProjectTitle query! where=${whereSql}`);
      }
      return [];
    });

    const app = createApp({ settings, db, redis: () => null });

    // First GET: exactly 1 ask_conversations query, 0 standalone lookupProjectTitle queries
    const r1 = await app.request(`/api/ask/conversations/${CONV_ID}`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as Record<string, unknown>;
    expect(body1.project_title).toBe("Memento");
    expect(queriedTables.filter((t) => t === "ask_conversations")).toHaveLength(1);

    // Second GET (same convId:updatedAt): reconcileConversationConfigFromBinding hits short TTL cache -> 0 reconcile doc/machine lookups
    queriedTables.length = 0;
    const r2 = await app.request(`/api/ask/conversations/${CONV_ID}`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(r2.status).toBe(200);
    expect(queriedTables.filter((t) => t === "ask_conversations")).toHaveLength(1);
    // Only syncConversation checks documents once (reconcile is cached, maps are L1-cached)
    expect(queriedTables.filter((t) => t === "documents")).toHaveLength(1);
    expect(queriedTables.filter((t) => t === "projects")).toHaveLength(0);

    // Direct test of reconcileConversationConfigFromBinding cache invalidation when updatedAt changes
    let reconcileDocQueries = 0;
    const { db: recDb } = makeTrackedDb(({ table }) => {
      const tblName = String((table as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
      if (tblName === "documents") {
        reconcileDocQueries++;
        return [{ id: DOC_ID, toolId: "claude_code", projectId: PROJ_ID, machineId: MACHINE_ID }];
      }
      if (tblName === "machines") {
        return [{ id: MACHINE_ID, name: "Mac-mini (Darwin)", collectorTokenHash: "dev-hash-1", mergedInto: null }];
      }
      return [];
    });
    clearReconcileCacheForTests();
    const baseConv = { id: CONV_ID, deviceId: "dev-hash-1", cwd: "/Users/alice/dev/memento", config: convRow.config, updatedAt: "2026-12-22T05:00:00Z" };
    await reconcileConversationConfigFromBinding(recDb, baseConv, convRow.config as Record<string, unknown>);
    expect(reconcileDocQueries).toBe(1);
    await reconcileConversationConfigFromBinding(recDb, baseConv, convRow.config as Record<string, unknown>);
    expect(reconcileDocQueries).toBe(1); // Cache hit!
    await reconcileConversationConfigFromBinding(recDb, { ...baseConv, updatedAt: "2026-12-22T05:01:00Z" }, convRow.config as Record<string, unknown>);
    expect(reconcileDocQueries).toBe(2); // Cache invalidated on updatedAt change!
  });

  it("session-timeline.ts caches unbound session_id LIKE misses for 15s to prevent repeated wildcard scans", async () => {
    const likeQueries: string[] = [];
    const { db } = makeTrackedDb(({ table, whereSql }) => {
      const tblName = String((table as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
      if (tblName === "machines") return [{ id: MACHINE_ID }];
      if (tblName === "documents" && whereSql.includes("LIKE")) {
        likeQueries.push(whereSql);
      }
      return [];
    });

    const preloadedConv = {
      id: CONV_ID,
      title: "Booting session",
      userId: USER_ID,
      config: { session_id: "unbound-sid-999" },
      turnsStorage: "table",
      messageCount: 0,
      updatedAt: new Date().toISOString(),
    };

    // 1st sync: misses exact index -> runs LIKE once and caches negative result
    await syncConversation(db, CONV_ID, { conv: preloadedConv });
    expect(likeQueries).toHaveLength(1);

    // 2nd & 3rd syncs within 15s: skip leading-wildcard LIKE completely!
    await syncConversation(db, CONV_ID, { conv: preloadedConv });
    await syncConversation(db, CONV_ID, { conv: preloadedConv });
    expect(likeQueries).toHaveLength(1);

    // When a document arrives for this sessionId, scheduleForDocument clears the negative cache entry
    scheduleForDocument(db, DOC_ID, "unbound-sid-999", null);
    await syncConversation(db, CONV_ID, { conv: preloadedConv });
    expect(likeQueries).toHaveLength(2);
  });
});

// ============================================================================
// 4. P1: SSE cancel abort, drain() flush ordering, AsyncQueue control protection & orchestrator 10s poll
// ============================================================================
describe("4. P1 SSE cancel abort, drain flush ordering, AsyncQueue control protection & orchestrator 10s poll", () => {
  it("createSseRunStream immediately aborts run.stream signal on reader.cancel() and enforces backpressure highWaterMark", async () => {
    let observedSignal: AbortSignal | undefined;
    let blockingDisconnected = false;
    let streamFinallyRan = false;
    const blockingRun = {
      async *stream(_from?: number, signal?: AbortSignal) {
        observedSignal = signal;
        const onAbort = () => {
          blockingDisconnected = true;
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          yield 'data: {"type":"hello"}\n\n';
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 10_000);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        } finally {
          signal?.removeEventListener("abort", onAbort);
          streamFinallyRan = true;
        }
      },
    };

    const rs = createSseRunStream(blockingRun, 0);
    const reader = rs.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain('"hello"');
    expect(observedSignal?.aborted).toBe(false);

    const t0 = Date.now();
    await reader.cancel("client closed");
    expect(observedSignal?.aborted).toBe(true);
    expect(blockingDisconnected).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(streamFinallyRan).toBe(true);
    expect(Date.now() - t0).toBeLessThan(300);

    // Backpressure: a producer of 200 frames stops pulling once ReadableStream highWaterMark is saturated
    let yieldedCount = 0;
    const fastRun = {
      async *stream() {
        for (let i = 0; i < 200; i++) {
          yieldedCount++;
          yield `data: {"i":${i}}\n\n`;
        }
      },
    };
    const bpStream = createSseRunStream(fastRun, 0);
    await new Promise((r) => setTimeout(r, 40));
    expect(yieldedCount).toBeLessThanOrEqual(SSE_STREAM_HIGH_WATER_MARK + 1);
    await bpStream.cancel();
  });

  it("askRuns.drain() awaits cluster.flush() BEFORE writeHandoverToRedis so adopting replicas never read ahead of trailing frames", async () => {
    const order: string[] = [];
    const mockRedis = makeMockRedis();
    const clusterAny = cluster as unknown as { available: boolean; cmd: unknown };
    const origAvail = clusterAny.available;
    const origCmd = clusterAny.cmd;
    clusterAny.available = true;
    clusterAny.cmd = mockRedis;

    const flushSpy = vi.spyOn(cluster, "flush").mockImplementation(async () => {
      order.push("cluster.flush");
    });
    const writeHandoverSpy = vi.spyOn(askRunRemote, "writeHandoverToRedis").mockImplementation(async () => {
      order.push("writeHandoverToRedis");
    });

    const reg = new AskRunRegistry();
    const deps = { settings: makeSettings(), db: makeTrackedDb(() => []).db, redis: () => mockRedis } as never;
    const user = makeUser() as never;
    const run = new AskRun(deps, reg, {
      runId: "run-drain-order",
      conversationId: CONV_ID,
      userId: USER_ID,
      question: "long task",
      resume: { kind: "direct_agent", kwargs: { conv_id: CONV_ID }, checkpoint: {} },
    });
    (reg as unknown as { byId: Map<string, AskRun> }).byId.set(run.runId, run);
    run.start(async function* (_d, _u, sig) {
      yield 'data: {"type":"task_chunk","text":"trailing"}\n\n';
      await new Promise<void>((res) => sig.addEventListener("abort", () => res(), { once: true }));
    }, user);
    await new Promise((r) => setTimeout(r, 30));

    try {
      await reg.drain();
      expect(flushSpy).toHaveBeenCalled();
      expect(writeHandoverSpy).toHaveBeenCalledTimes(1);
      const firstFlushIdx = order.indexOf("cluster.flush");
      const handoverIdx = order.indexOf("writeHandoverToRedis");
      expect(firstFlushIdx).toBeGreaterThanOrEqual(0);
      expect(handoverIdx).toBeGreaterThan(firstFlushIdx);
    } finally {
      reg.resetDrainingForTests();
      clusterAny.available = origAvail;
      clusterAny.cmd = origCmd;
    }
  });

  it("AsyncQueue evicts oldest task_chunk rather than dropping control/lifecycle events when full", async () => {
    const q = new AsyncQueue<Record<string, unknown>>(5);
    for (let i = 0; i < 5; i++) {
      expect(q.putNowait({ type: "task_chunk", text: `c${i}` })).toBe(true);
    }
    // Additional task_chunk is still dropped at capacity
    expect(q.putNowait({ type: "task_chunk", text: "c-overflow" })).toBe(false);

    // Critical control/lifecycle events evict oldest task_chunk instead of being dropped
    expect(q.putNowait({ type: "task_event", event: { kind: "question", id: "q1" } })).toBe(true);
    expect(q.putNowait({ type: "session", session_id: "s1" })).toBe(true);
    expect(q.putNowait({ type: "approval", id: "a1" })).toBe(true);
    expect(q.putNowait({ type: "task_finished", result: { status: "succeeded" } })).toBe(true);

    const drained: Record<string, unknown>[] = [];
    for (let i = 0; i < 5; i++) {
      const item = await q.get(10);
      if (item) drained.push(item);
    }
    expect(drained).toHaveLength(5);
    // Oldest 4 chunks (c0..c3) were evicted; c4 + all 4 control events preserved in order!
    expect(drained[0]).toEqual({ type: "task_chunk", text: "c4" });
    expect(drained[1]).toEqual({ type: "task_event", event: { kind: "question", id: "q1" } });
    expect(drained[2]).toEqual({ type: "session", session_id: "s1" });
    expect(drained[3]).toEqual({ type: "approval", id: "a1" });
    expect(drained[4]).toEqual({ type: "task_finished", result: { status: "succeeded" } });

    // Non-object generic queue preserves strict capacity semantics
    const numQ = new AsyncQueue<number>(2);
    expect(numQ.putNowait(1)).toBe(true);
    expect(numQ.putNowait(2)).toBe(true);
    expect(numQ.putNowait(3)).toBe(false);
  });

  it("orchestrator.runOnDevice uses 10s DB fallback poll cadence (matching ask-stream.ts) and exits cleanly on abort", async () => {
    expect(ORCHESTRATOR_DB_POLL_INTERVAL_MS).toBe(10_000);
    let fallbackTaskProbes = 0;
    const { db } = makeTrackedDb(({ table, cols }) => {
      const tblName = String((table as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
      if (tblName === "machines") {
        return [{ id: MACHINE_ID, name: "Mac-mini", collectorTokenHash: "dev-orch-1", userId: USER_ID, isArchived: false, lastHeartbeat: new Date().toISOString() }];
      }
      if (tblName === "device_tasks") {
        // Count only fallback lightweight probes (`cols` has `finishedAt`), excluding deliverTask's initial full-row fetch
        if (cols && "finishedAt" in cols) {
          fallbackTaskProbes++;
        }
        return [{ id: TASK_ID, status: "running", finishedAt: null }];
      }
      return [];
    });

    vi.spyOn(wsManager, "sendTask").mockResolvedValue(true);
    vi.spyOn(wsManager, "hasDevice").mockReturnValue(true);
    vi.spyOn(wsManager, "sendCancel").mockResolvedValue(true);

    const ac = new AbortController();
    const runPromise = runOnDevice(
      { db, settings: makeSettings(), redis: () => null } as never,
      makeUser() as never,
      {
        device: "dev-orch-1",
        action: "agent",
        prompt: "hi",
        timeoutSeconds: 60,
        signal: ac.signal,
      },
    );

    // Wait 3.3s (> old 3s poll cadence, < new 10s cadence): must NOT issue any fallback DB probe!
    await new Promise((r) => setTimeout(r, 3_300));
    expect(fallbackTaskProbes).toBe(0);

    ac.abort(DETACH_DEVICE_TASK);
    const res = await runPromise;
    expect(res.status).toBe("detached");
  }, 10_000);
});
