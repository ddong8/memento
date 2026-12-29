// Comprehensive unit & regression tests for 2026-12-21 Round 3 Server Reliability, Redis SWR, ETag & DB Lifecycle:
// 1) device_tasks `still_running` terminal-vs-active consistency across tasks.ts, ask-run-remote.ts,
//    mission-service.ts, agent-limits.ts, plan-service/store.ts, orchestrator/* + sync_state autovacuum tuning
// 2) GET /api/studio/compute/account shared Redis + L1 SWR cache (60s fresh, 45m SWR, cross-pod epoch bust)
//    & POST /api/studio/publish/agent/{heartbeat,claim} graceful 200 on upstream 502/503/504
// 3) Deterministic ETag + If-None-Match 304 Not Modified on GET /api/profile/blueprint, /api/profile/injection, /api/skills/injection
// 4) api-worker cron observability JSON logging (heavy / slow >= 1000ms / error) + bounded pruneOldDocumentVersions (20 versions, 30d, 5000 limit)
// 5) session-timeline.ts modularization export parity
import { readFileSync } from "node:fs";

import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { CURRENT_SCHEMA_VERSION, IDEMPOTENT_ALTERS } from "../src/db/migrate";
import { resetServerDiagForTests } from "../src/diag-log";
import { resetThrottledLogForTests } from "../src/lib/throttled-log";
import {
  clearComputeAccountCacheForTests,
  COMPUTE_ACCOUNT_CACHE_TTL_MS,
  COMPUTE_ACCOUNT_STALE_TTL_MS,
} from "../src/routes/studio";
import { cancelDescendantTasks } from "../src/routes/tasks";
import { classifyAgentFailure } from "../src/services/agent-limits";
import { cancelDeviceTasksInDb } from "../src/services/ask-run-remote";
import { stepMission, type AgentMissionRow } from "../src/services/mission-service";
import { summarizeTaskRow } from "../src/services/orchestrator/device-helpers";
import { executeOrchestratorToolCall } from "../src/services/orchestrator/tool-executor";
import { cancelDeviceTask } from "../src/services/plan-service/store";
import {
  DOC_VERSIONS_KEEP_PER_DOC,
  DOC_VERSIONS_PRUNE_LIMIT,
  DOC_VERSIONS_RETENTION_DAYS,
  executeScheduledJob,
  pruneOldDocumentVersions,
  runDailyTableRetention,
  SCHEDULER_SLOW_JOB_LOG_MS,
  shouldLogScheduledJob,
  type JobSpec,
} from "../src/services/scheduler";
import * as sessionTimeline from "../src/services/session-timeline";
import * as timelineMergeNormalize from "../src/services/session-timeline/merge-normalize";
import * as timelineToolParsing from "../src/services/session-timeline/tool-parsing";
import * as userBlueprintService from "../src/services/user-blueprint-service";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "perf-round3-20261221-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";
const PARENT_TASK_ID = "33333333-3333-4333-8333-333333333333";
const FINISHED_BG_TASK_ID = "44444444-4444-4444-8444-444444444444";
const ACTIVE_BG_TASK_ID = "55555555-5555-4555-8555-555555555555";
const MACHINE_ID = "66666666-6666-4666-8666-666666666666";
const DEVICE_HASH = "dev-hash-round3-001";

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
    MEMENTO_COLLECTOR_TOKEN: "perf-r3-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit.local:8090",
    ...extra,
  });
}

function makeUser(over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: USER_ID,
    email: "perf-r3@example.com",
    name: "PerfR3User",
    avatarUrl: null,
    role: "owner",
    status: "active",
    hashedPassword: "x",
    collectorToken: "col-perf-r3-tok",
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

function makeFakeRedis(nowFn: () => number = () => Date.now()) {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const published: Array<{ channel: string; message: string }> = [];

  const readEntry = (key: string): string | null => {
    const e = store.get(key);
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= nowFn()) {
      store.delete(key);
      return null;
    }
    return e.value;
  };

  const client = {
    store,
    published,
    async get(key: string): Promise<string | null> {
      return readEntry(key);
    },
    async mget(...keys: string[]): Promise<Array<string | null>> {
      return keys.map((k) => readEntry(k));
    },
    async set(key: string, value: string, mode?: string, ttl?: number): Promise<"OK"> {
      const expiresAt = mode === "EX" && typeof ttl === "number" ? nowFn() + ttl * 1000 : null;
      store.set(key, { value, expiresAt });
      return "OK";
    },
    async incr(key: string): Promise<number> {
      const cur = Number(readEntry(key) ?? 0);
      const next = (Number.isFinite(cur) ? Math.floor(cur) : 0) + 1;
      const prev = store.get(key);
      store.set(key, { value: String(next), expiresAt: prev?.expiresAt ?? null });
      return next;
    },
    async expire(key: string, seconds: number): Promise<number> {
      const cur = store.get(key);
      if (!cur) return 0;
      cur.expiresAt = nowFn() + seconds * 1000;
      return 1;
    },
    async del(...keys: string[]): Promise<number> {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
    async publish(channel: string, message: string): Promise<number> {
      published.push({ channel, message });
      return 1;
    },
  };

  return client as unknown as Redis & {
    store: typeof store;
    published: typeof published;
  };
}

beforeEach(() => {
  l1ClearForTests();
  clearComputeAccountCacheForTests();
  clearTokenVersionCacheForTests();
  resetThrottledLogForTests();
  resetServerDiagForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  l1ClearForTests();
  clearComputeAccountCacheForTests();
  clearTokenVersionCacheForTests();
  resetThrottledLogForTests();
  resetServerDiagForTests();
});

// ============================================================================
// 1. device_tasks `still_running` terminal-vs-active consistency + sync_state autovacuum
// ============================================================================
describe("1. device_tasks still_running terminal-vs-active consistency & sync_state autovacuum", () => {
  it("classifyAgentFailure & summarizeTaskRow distinguish finished still_running turns from active in-flight ones", () => {
    const completedWithZero = classifyAgentFailure({
      action: "agent",
      status: "still_running",
      exit_code: 0,
      finished_at: "2026-12-21T03:00:00.000Z",
    });
    expect(completedWithZero).toEqual({
      category: "none",
      retryable: false,
      summary: "任务执行完成（含后台任务）",
      suggested_actions: [],
    });

    const completedWithNullExit = classifyAgentFailure({
      action: "agent",
      status: "still_running",
      exit_code: null,
      finished_at: "2026-12-21T03:00:00.000Z",
    });
    expect(completedWithNullExit.summary).toBe("任务执行完成（含后台任务）");
    expect(completedWithNullExit.retryable).toBe(false);

    const activeUnfinished = classifyAgentFailure({
      action: "agent",
      status: "still_running",
      exit_code: null,
      finished_at: null,
    });
    expect(activeUnfinished).toEqual({
      category: "none",
      retryable: false,
      summary: "任务仍在运行中 (still_running)",
      suggested_actions: [],
    });

    const waitingQuestion = classifyAgentFailure({
      action: "agent",
      status: "still_running",
      finished_at: "2026-12-21T03:00:00.000Z",
      events: [{ kind: "question", id: "q-1", question: "Approve deploy?", status: "waiting" }],
    });
    expect(waitingQuestion.category).toBe("approval_blocked");
    expect(waitingQuestion.retryable).toBe(true);

    const rowSummaryDone = summarizeTaskRow({
      id: FINISHED_BG_TASK_ID,
      deviceId: DEVICE_HASH,
      machineId: MACHINE_ID,
      userId: USER_ID,
      action: "agent",
      payload: { binary: "claude" },
      status: "still_running",
      exitCode: 0,
      stdout: "All done",
      stderr: null,
      error: null,
      alerts: [],
      events: [],
      sessionId: "sess-1",
      timeoutSeconds: 3600,
      createdAt: "2026-12-21T02:50:00.000Z",
      dispatchedAt: "2026-12-21T02:50:01.000Z",
      finishedAt: "2026-12-21T03:00:00.000Z",
    });
    expect(rowSummaryDone.diagnosis.summary).toBe("任务执行完成（含后台任务）");
  });

  it("GET /api/tasks?running_only=1 & orchestrator list_tasks(running_only=true) enforce finished_at IS NULL", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const capturedWheres: string[] = [];

    const allTasks = [
      {
        id: FINISHED_BG_TASK_ID,
        deviceId: DEVICE_HASH,
        machineId: MACHINE_ID,
        userId: USER_ID,
        action: "agent",
        payload: { prompt: "old finished turn with bg child" },
        status: "still_running",
        exitCode: 0,
        stdout: "done",
        stderr: null,
        error: null,
        alerts: [],
        events: [],
        sessionId: "s-old",
        timeoutSeconds: 3600,
        createdAt: "2026-12-20T10:00:00.000Z",
        dispatchedAt: "2026-12-20T10:00:01.000Z",
        finishedAt: "2026-12-20T10:05:00.000Z",
      },
      {
        id: ACTIVE_BG_TASK_ID,
        deviceId: DEVICE_HASH,
        machineId: MACHINE_ID,
        userId: USER_ID,
        action: "agent",
        payload: { prompt: "currently running turn" },
        status: "still_running",
        exitCode: null,
        stdout: null,
        stderr: null,
        error: null,
        alerts: [],
        events: [],
        sessionId: "s-live",
        timeoutSeconds: 3600,
        createdAt: "2026-12-21T03:00:00.000Z",
        dispatchedAt: "2026-12-21T03:00:01.000Z",
        finishedAt: null,
      },
    ];

    let selectIdx = 0;
    const db = {
      select: () => {
        const idx = selectIdx++;
        let requiresNullFinished = false;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            const compiled = compileSql(expr);
            capturedWheres.push(compiled.sql);
            if (/"finished_at"\s+is\s+null/i.test(compiled.sql)) requiresNullFinished = true;
            return chain;
          },
          orderBy: () => chain,
          limit: async () => {
            if (idx === 0) return [user]; // auth lookup
            return requiresNullFinished ? allTasks.filter((t) => t.finishedAt === null) : allTasks;
          },
        };
        return chain;
      },
    } as unknown as Db;

    const app = createApp({ settings, db, redis: () => null });
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const res = await app.request("/api/tasks?running_only=1", {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }>;
    expect(body.map((t) => t.id)).toEqual([ACTIVE_BG_TASK_ID]);
    expect(capturedWheres.some((s) => /"finished_at"\s+is\s+null/i.test(s))).toBe(true);

    // Also verify orchestrator list_tasks(running_only: true)
    const toolWheres: string[] = [];
    const toolDb = {
      select: () => {
        let requiresNullFinished = false;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            const compiled = compileSql(expr);
            toolWheres.push(compiled.sql);
            if (/"finished_at"\s+is\s+null/i.test(compiled.sql)) requiresNullFinished = true;
            return chain;
          },
          orderBy: () => chain,
          limit: async () => (requiresNullFinished ? allTasks.filter((t) => t.finishedAt === null) : allTasks),
        };
        return chain;
      },
    } as unknown as Db;

    const outcome = await executeOrchestratorToolCall(
      { id: "tc-1", name: "list_tasks", args: { running_only: true } },
      {
        deps: { settings, db: toolDb, redis: () => null },
        user,
        question: "list running tasks",
        thinkingParts: [],
        callCounts: new Map(),
        listUserDevices: async () => [],
        runOnDevice: async () => ({ status: "succeeded" }),
      },
    );
    expect((outcome.resultObj as { count: number }).count).toBe(1);
    expect(toolWheres.some((s) => /"finished_at"\s+is\s+null/i.test(s))).toBe(true);
  });

  it("cancelDescendantTasks, cancelDeviceTasksInDb & plan-service cancelDeviceTask never re-cancel finished still_running tasks", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const cancelSpy = vi.spyOn(wsManager, "sendCancel").mockResolvedValue(true);
    vi.spyOn(wsManager, "cancelWhenBack").mockResolvedValue(true);

    const rows = [
      {
        id: FINISHED_BG_TASK_ID,
        deviceId: DEVICE_HASH,
        userId: USER_ID,
        status: "still_running",
        finishedAt: "2026-12-20T09:00:00.000Z",
        payload: { parent_task_id: PARENT_TASK_ID, conversation_id: CONV_ID },
      },
      {
        id: ACTIVE_BG_TASK_ID,
        deviceId: DEVICE_HASH,
        userId: USER_ID,
        status: "still_running",
        finishedAt: null as string | null,
        payload: { parent_task_id: PARENT_TASK_ID, conversation_id: CONV_ID },
      },
    ];

    const selectWheres: string[] = [];
    const updateWheres: string[] = [];
    const updatedIds: string[] = [];

    const makeTaskDb = () =>
      ({
        select: () => {
          let filterNullFinished = false;
          let targetId: string | null = null;
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: (expr: unknown) => {
              const compiled = compileSql(expr);
              selectWheres.push(compiled.sql);
              if (/"finished_at"\s+is\s+null/i.test(compiled.sql)) filterNullFinished = true;
              for (const p of compiled.params) {
                if (p === FINISHED_BG_TASK_ID || p === ACTIVE_BG_TASK_ID) targetId = String(p);
              }
              return chain;
            },
            orderBy: () => chain,
            limit: async () => {
              if (targetId) return rows.filter((r) => r.id === targetId);
              return filterNullFinished ? rows.filter((r) => r.finishedAt === null) : rows;
            },
          };
          return chain;
        },
        update: () => ({
          set: () => ({
            where: async (expr: unknown) => {
              const compiled = compileSql(expr);
              updateWheres.push(compiled.sql);
              for (const p of compiled.params) {
                if (typeof p === "string") updatedIds.push(p);
              }
              return [];
            },
          }),
        }),
      }) as unknown as Db;

    // 1) cancelDescendantTasks
    const cancelledDescendants = await cancelDescendantTasks(makeTaskDb(), user, settings, PARENT_TASK_ID);
    expect(cancelledDescendants).toEqual([ACTIVE_BG_TASK_ID]);
    expect(updatedIds).toEqual([ACTIVE_BG_TASK_ID]);

    // 2) cancelDeviceTasksInDb (ask-run-remote.ts)
    updatedIds.length = 0;
    const cancelledConv = await cancelDeviceTasksInDb(
      { settings, db: makeTaskDb(), redis: () => null },
      CONV_ID,
      USER_ID,
    );
    expect(cancelledConv).toEqual([ACTIVE_BG_TASK_ID]);
    expect(updatedIds).toEqual([ACTIVE_BG_TASK_ID]);

    // 3) plan-service/store.ts cancelDeviceTask
    updatedIds.length = 0;
    cancelSpy.mockClear();
    await cancelDeviceTask(makeTaskDb(), FINISHED_BG_TASK_ID);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(updatedIds).toEqual([]);

    await cancelDeviceTask(makeTaskDb(), ACTIVE_BG_TASK_ID);
    expect(cancelSpy).toHaveBeenCalledWith(DEVICE_HASH, ACTIVE_BG_TASK_ID);
    expect(updatedIds).toContain(ACTIVE_BG_TASK_ID);
    expect(selectWheres.some((s) => /"finished_at"\s+is\s+null/i.test(s))).toBe(true);
    expect(updateWheres.every((s) => /"finished_at"\s+is\s+null/i.test(s))).toBe(true);
  });

  it("stepMission advances when active_device_task_id has status='still_running' & finishedAt != null, and waits when finishedAt == null", async () => {
    const user = makeUser();
    const settings = makeSettings();
    const futureWaitIso = new Date(Date.now() + 300_000).toISOString();

    const runWithTask = async (finishedAt: string | null) => {
      let missionState: AgentMissionRow = {
        id: "77777777-7777-4777-8777-777777777777",
        userId: USER_ID,
        title: "Nightly audit mission",
        goal: "Run repo checks",
        status: "running",
        riskLevel: "low",
        currentStep: 1,
        steps: [],
        context: {
          active_device_task_id: FINISHED_BG_TASK_ID,
          wait_until: futureWaitIso,
        },
        approvalToken: null,
        pendingAction: null,
        summary: null,
        error: null,
        lastHeartbeat: "2026-12-21T02:00:00.000Z",
        createdAt: "2026-12-21T02:00:00.000Z",
        updatedAt: "2026-12-21T02:00:00.000Z",
      };

      const devTask = {
        id: FINISHED_BG_TASK_ID,
        deviceId: DEVICE_HASH,
        machineId: MACHINE_ID,
        userId: USER_ID,
        action: "agent",
        payload: {},
        status: "still_running",
        exitCode: 0,
        stdout: "Mission step agent turn completed cleanly",
        stderr: null,
        error: null,
        alerts: [],
        events: [],
        sessionId: "sess-mission-1",
        timeoutSeconds: 3600,
        createdAt: "2026-12-21T02:01:00.000Z",
        dispatchedAt: "2026-12-21T02:01:01.000Z",
        finishedAt,
      };

      let selectCall = 0;
      const db = {
        select: () => {
          const callNo = selectCall++;
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            limit: async () => (callNo === 0 ? [user] : [devTask]),
          };
          return chain;
        },
        update: () => ({
          set: (patch: Partial<AgentMissionRow>) => ({
            where: () => ({
              returning: async () => {
                missionState = { ...missionState, ...patch };
                return [missionState];
              },
            }),
          }),
        }),
      } as unknown as Db;

      const recorded = await stepMission({ settings, db, redis: () => null }, missionState);
      return { recorded, missionState };
    };

    // Unfinished still_running task -> keeps waiting (returns false, active_device_task_id preserved)
    const pending = await runWithTask(null);
    expect(pending.recorded).toBe(false);
    expect((pending.missionState.context as Record<string, unknown>).active_device_task_id).toBe(FINISHED_BG_TASK_ID);
    expect(pending.missionState.currentStep).toBe(1);

    // Finished still_running task (finishedAt != null) -> records result, clears active_device_task_id & advances step!
    const completed = await runWithTask("2026-12-21T02:05:00.000Z");
    expect(completed.recorded).toBe(true);
    expect((completed.missionState.context as Record<string, unknown>).active_device_task_id).toBeUndefined();
    expect((completed.missionState.context as Record<string, unknown>).agent_session_id).toBe("sess-mission-1");
    expect(completed.missionState.currentStep).toBe(2);
    expect(Array.isArray(completed.missionState.steps) && completed.missionState.steps.length).toBe(1);
  });

  it("includes sync_state autovacuum tuning in migrate.ts & db/schema.sql and bumps CURRENT_SCHEMA_VERSION", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261230_022_pr_watches_and_attention_dismissals");
    expect(IDEMPOTENT_ALTERS).toContain(
      "ALTER TABLE sync_state SET (autovacuum_vacuum_threshold = 50, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_threshold = 50, autovacuum_analyze_scale_factor = 0.05)",
    );
    const schemaSql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toMatch(
      /CREATE TABLE public\.sync_state\s*\([\s\S]*?\)\s*WITH\s*\(autovacuum_vacuum_threshold='50',\s*autovacuum_vacuum_scale_factor='0\.05',\s*autovacuum_analyze_threshold='50',\s*autovacuum_analyze_scale_factor='0\.05'\);/,
    );
  });
});

// ============================================================================
// 2. Shared Redis + L1 SWR Cache on /api/studio/compute/account & filmkit Recreate 503 Resilience
// ============================================================================
describe("2. GET /api/studio/compute/account shared Redis + L1 SWR & publish agent transient 503 resilience", () => {
  function makeStudioApp(user: ReturnType<typeof makeUser>, redis: Redis | null) {
    const settings = makeSettings();
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [user],
          }),
        }),
      }),
    } as unknown as Db;
    return createApp({ settings, db, redis: () => redis });
  }

  it("shares 60s fresh / 45m SWR cache across api-ts pods via Redis, coalesces SWR refresh, and enforces cross-pod invalidation epochs", async () => {
    expect(COMPUTE_ACCOUNT_CACHE_TTL_MS).toBe(60_000);
    expect(COMPUTE_ACCOUNT_STALE_TTL_MS).toBe(45 * 60_000);

    const user = makeUser();
    const jwt = await createAccessToken(user.id, user.role, SECRET, 120, "HS256", { tokenVersion: 1 });
    let fakeNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    const sharedRedis = makeFakeRedis(() => fakeNow);
    const app = makeStudioApp(user, sharedRedis);
    const headers = { Authorization: `Bearer ${jwt}`, "content-type": "application/json" };

    let upstreamAccountCalls = 0;
    let releaseBgRefresh!: (resp: Response) => void;
    let markBgStarted!: () => void;
    let bgStarted = new Promise<void>((r) => {
      markBgStarted = r;
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (!url.includes("/api/studio/compute/account")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      upstreamAccountCalls++;
      if (upstreamAccountCalls === 1) {
        return Promise.resolve(new Response(JSON.stringify({ balance: 120, gen: 1 }), { status: 200 }));
      }
      if (upstreamAccountCalls === 2) {
        markBgStarted();
        return new Promise<Response>((res) => {
          releaseBgRefresh = res;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ balance: 95, gen: upstreamAccountCalls }), { status: 200 }));
    });

    // 1) Pod A cold request fetches upstream once and writes to L1 + shared Redis (TTL 2700s)
    const r1 = await app.request("/api/studio/compute/account", { headers });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ balance: 120, gen: 1 });
    expect(upstreamAccountCalls).toBe(1);

    // 2) Simulate hitting cold Pod B 45s later (within 60s fresh window): L1 cleared, shared Redis still warm -> 0 upstream calls!
    fakeNow += 45_000;
    clearComputeAccountCacheForTests();
    const rPodBFresh = await app.request("/api/studio/compute/account", { headers });
    expect(rPodBFresh.status).toBe(200);
    expect(await rPodBFresh.json()).toEqual({ balance: 120, gen: 1 });
    expect(upstreamAccountCalls).toBe(1);

    // 3) Reopening /studio 15 minutes later on cold Pod C (within 60s..45m SWR window):
    //    serves cached value immediately from Redis and triggers 1 coalesced background refresh updating L1 + Redis
    fakeNow += 15 * 60_000;
    clearComputeAccountCacheForTests();
    const rPodCStale = await app.request("/api/studio/compute/account", { headers });
    expect(rPodCStale.status).toBe(200);
    expect(await rPodCStale.json()).toEqual({ balance: 120, gen: 1 });
    await bgStarted;

    // Concurrent request while SWR refresh is in flight also serves stale immediately without second upstream call
    const rPodCStale2 = await app.request("/api/studio/compute/account", { headers });
    expect(await rPodCStale2.json()).toEqual({ balance: 120, gen: 1 });
    expect(upstreamAccountCalls).toBe(2);

    releaseBgRefresh(new Response(JSON.stringify({ balance: 110, gen: 2 }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));

    // Cold Pod D immediately sees the refreshed Redis entry (gen: 2) with 0 new upstream calls
    clearComputeAccountCacheForTests();
    const rPodDFresh = await app.request("/api/studio/compute/account", { headers });
    expect(await rPodDFresh.json()).toEqual({ balance: 110, gen: 2 });
    expect(upstreamAccountCalls).toBe(2);

    // 4) Cross-pod invalidation epoch race: Pod A starts background SWR refresh, another pod runs mutation ->
    //    epoch bumps in Redis, Redis key deleted, stale background refresh CANNOT poison L1 or Redis!
    fakeNow += COMPUTE_ACCOUNT_CACHE_TTL_MS + 10_000;
    let releaseStaleCrossPodBg!: (resp: Response) => void;
    bgStarted = new Promise<void>((r) => {
      markBgStarted = r;
    });
    fetchSpy.mockImplementation((input) => {
      const url = String(input);
      if (!url.includes("/api/studio/compute/account")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      upstreamAccountCalls++;
      if (upstreamAccountCalls === 3) {
        markBgStarted();
        return new Promise<Response>((res) => {
          releaseStaleCrossPodBg = res;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ balance: 60, gen: upstreamAccountCalls }), { status: 200 }));
    });

    const rTriggerBg = await app.request("/api/studio/compute/account", { headers });
    expect(await rTriggerBg.json()).toEqual({ balance: 110, gen: 2 });
    await bgStarted;

    // Every mutation endpoint invalidates both L1 and shared Redis and bumps epoch
    for (const mutPath of [
      "/api/studio/compute/start",
      "/api/studio/compute/stop",
      "/api/studio/compute/sessions/stop",
      "/api/studio/compute/extend",
      "/api/studio/compute/bind",
    ]) {
      const mutRes = await app.request(mutPath, { method: "POST", headers, body: "{}" });
      expect(mutRes.status).toBe(200);
    }

    // Late arrival of pre-mutation background refresh #3 must be discarded due to bumped epoch
    releaseStaleCrossPodBg(new Response(JSON.stringify({ balance: 110, stale: true }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));

    const rAfterMut = await app.request("/api/studio/compute/account", { headers });
    expect(await rAfterMut.json()).toEqual({ balance: 60, gen: 4 });
    expect(upstreamAccountCalls).toBe(4);
  });

  it("absorbs 502/503/504 ONLY on /publish/agent/heartbeat and /publish/agent/claim while preserving 4xx and /report /login errors", async () => {
    const user = makeUser();
    const app = makeStudioApp(user, null);
    const jwt = await createAccessToken(user.id, user.role, SECRET, 60, "HS256", { tokenVersion: 1 });
    const headers = {
      Authorization: `Bearer ${jwt}`,
      "x-collector-token": user.collectorToken,
      "content-type": "application/json",
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch");

    // 1) Transient 502 / 503 / 504 (and ECONNREFUSED -> 503) on heartbeat & claim return graceful 200
    for (const status of [502, 503, 504]) {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "recreating" }), { status }));
      const hb = await app.request("/api/studio/publish/agent/heartbeat", { method: "POST", headers, body: "{}" });
      expect(hb.status).toBe(200);
      expect(await hb.json()).toEqual({ ok: true, transient_unavailable: true, retry_after_ms: 15000 });

      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "recreating" }), { status }));
      const cl = await app.request("/api/studio/publish/agent/claim", { method: "POST", headers, body: "{}" });
      expect(cl.status).toBe(200);
      expect(await cl.json()).toEqual({ ok: true, task: null, job: null, transient_unavailable: true, retry_after_ms: 15000 });
    }

    fetchSpy.mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED 10.43.1.9:8090"), { cause: { code: "ECONNREFUSED" } }));
    const hbRefused = await app.request("/api/studio/publish/agent/heartbeat", { method: "POST", headers, body: "{}" });
    expect(hbRefused.status).toBe(200);
    expect(await hbRefused.json()).toEqual({ ok: true, transient_unavailable: true, retry_after_ms: 15000 });

    // 2) Upstream 401 / 403 / 404 / 422 on heartbeat & claim are NEVER swallowed
    for (const status of [401, 403, 404, 422]) {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: `err-${status}` }), { status }));
      const hbErr = await app.request("/api/studio/publish/agent/heartbeat", { method: "POST", headers, body: "{}" });
      expect(hbErr.status).toBe(status);

      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: `err-${status}` }), { status }));
      const clErr = await app.request("/api/studio/publish/agent/claim", { method: "POST", headers, body: "{}" });
      expect(clErr.status).toBe(status);
    }

    // 3) /publish/agent/report and /publish/agent/login NEVER swallow 503
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "upstream 503" }), { status: 503 }));
    const repRes = await app.request("/api/studio/publish/agent/report", { method: "POST", headers, body: "{}" });
    expect(repRes.status).toBe(503);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "upstream 503" }), { status: 503 }));
    const loginRes = await app.request("/api/studio/publish/agent/login", { method: "POST", headers, body: "{}" });
    expect(loginRes.status).toBe(503);
  });
});

// ============================================================================
// 3. Deterministic ETag + If-None-Match 304 Not Modified on daemon polling endpoints
// ============================================================================
describe("3. Deterministic ETag + If-None-Match 304 on /api/profile/blueprint, /api/profile/injection, /api/skills/injection", () => {
  function makeDaemonPollingApp() {
    const user = makeUser();
    const settings = makeSettings();
    const redis = makeFakeRedis();
    let profileVersion = 3;
    let skillVersion = 1;

    const machine = {
      id: MACHINE_ID,
      userId: USER_ID,
      name: "MacBook-Pro (Darwin)",
      collectorTokenHash: DEVICE_HASH,
      collectorVersion: "1.0.228",
      profileTargetsOff: [],
      profileTargets: ["claude_code", "codex", "antigravity"],
      profileStatus: {},
      skillStatus: {},
      mergedInto: null,
      isArchived: false,
      lastHeartbeat: new Date().toISOString(),
    };

    const db = {
      select: (fields?: Record<string, unknown>) => {
        let mode: "user" | "machine" | "profile" | "skills" | "other" = "other";
        const chain: Record<string, unknown> = {
          from: (tbl: unknown) => {
            const symName =
              tbl && typeof tbl === "object"
                ? String((tbl as Record<symbol, unknown>)[Symbol.for("drizzle:Name")] ?? "")
                : "";
            if (symName === "users") mode = "user";
            else if (symName === "machines") mode = "machine";
            else if (symName === "user_profiles") mode = "profile";
            else if (symName === "skills") mode = "skills";
            else mode = fields ? "other" : "other";
            return chain;
          },
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          groupBy: () => chain,
          limit: async () => {
            if (mode === "user") return [user];
            if (mode === "machine") return [machine];
            if (mode === "profile") {
              return [
                {
                  id: "88888888-8888-4888-8888-888888888888",
                  userId: USER_ID,
                  status: "published",
                  version: profileVersion,
                  content: "### 铁律\n- 始终用中文回复",
                  stats: {},
                  updatedAt: "2026-12-21T01:00:00.000Z",
                  publishedAt: "2026-12-21T01:00:00.000Z",
                },
              ];
            }
            return [];
          },
          then: (onFulfilled: (val: unknown) => unknown, onRejected?: (err: unknown) => unknown) => {
            const rows =
              mode === "skills"
                ? [
                    {
                      id: "99999999-9999-4999-8999-999999999999",
                      userId: USER_ID,
                      slug: "deploy-check",
                      title: "Deploy Check",
                      description: "Verify k8s pods",
                      body: "1) kubectl get pods",
                      project: null,
                      status: "published",
                      version: skillVersion,
                      timesSeen: 3,
                      editedByUser: false,
                      pendingUpdate: null,
                      createdAt: "2026-12-20T00:00:00.000Z",
                      updatedAt: "2026-12-20T00:00:00.000Z",
                      publishedAt: "2026-12-20T00:00:00.000Z",
                      lastSeenAt: "2026-12-20T00:00:00.000Z",
                    },
                  ]
                : [];
            return Promise.resolve(rows).then(onFulfilled, onRejected);
          },
        };
        return chain;
      },
    } as unknown as Db;

    return {
      user,
      redis,
      app: createApp({ settings, db, redis: () => redis }),
      bumpProfile: () => {
        profileVersion++;
        redis.store.clear();
        l1ClearForTests();
      },
      bumpSkill: () => {
        skillVersion++;
        redis.store.clear();
        l1ClearForTests();
      },
    };
  }

  it("returns ETag and 304 Not Modified on GET /api/profile/blueprint (!refresh) and bypasses 304 when refresh=true", async () => {
    const { user, app } = makeDaemonPollingApp();
    let genCount = 0;
    vi.spyOn(userBlueprintService, "buildUserBlueprint").mockImplementation(async (_db, _redis, _u, refresh) => {
      if (refresh) genCount++;
      return {
        user_name: "PerfR3User",
        hash: `bp-hash-${genCount}`,
        generated_at: "2026-12-21T03:00:00+00:00",
        markdown: `# Blueprint ${genCount}\n`,
      };
    });

    const headers = { "x-collector-token": user.collectorToken };
    const r1 = await app.request("/api/profile/blueprint", { headers });
    expect(r1.status).toBe(200);
    const etag1 = r1.headers.get("etag");
    expect(etag1).toMatch(/^"[0-9a-f]{40}"$/);

    // Exact ETag match -> 304 empty body
    const r304 = await app.request("/api/profile/blueprint", {
      headers: { ...headers, "If-None-Match": etag1! },
    });
    expect(r304.status).toBe(304);
    expect(r304.headers.get("etag")).toBe(etag1);
    expect(await r304.text()).toBe("");

    // Weak ETag (gzip-weakened by reverse proxy) also matches -> 304
    const r304Weak = await app.request("/api/profile/blueprint", {
      headers: { ...headers, "If-None-Match": `W/${etag1!}` },
    });
    expect(r304Weak.status).toBe(304);

    // refresh=true MUST NOT short-circuit to 304 even when If-None-Match matches
    const rRefresh = await app.request("/api/profile/blueprint?refresh=true", {
      headers: { ...headers, "If-None-Match": etag1! },
    });
    expect(rRefresh.status).toBe(200);
    const etag2 = rRefresh.headers.get("etag");
    expect(etag2).toBeTruthy();
    expect(etag2).not.toBe(etag1);
  });

  it("returns deterministic ETag and 304 on GET /api/profile/injection and GET /api/skills/injection across cache hits and cold recomputes", async () => {
    const { user, redis, app, bumpProfile, bumpSkill } = makeDaemonPollingApp();
    const daemonHeaders = {
      "x-collector-token": user.collectorToken,
      "x-device-id": DEVICE_HASH,
      "x-collector-version": "1.0.228",
    };

    // --- /api/profile/injection ---
    const p1 = await app.request("/api/profile/injection", { headers: daemonHeaders });
    expect(p1.status).toBe(200);
    const pEtag1 = p1.headers.get("etag");
    expect(pEtag1).toMatch(/^"[0-9a-f]{40}"$/);
    const pBody1 = (await p1.json()) as { version: number };
    expect(pBody1.version).toBe(3);

    // Warm cache poll -> 304
    const p304Warm = await app.request("/api/profile/injection", {
      headers: { ...daemonHeaders, "If-None-Match": pEtag1! },
    });
    expect(p304Warm.status).toBe(304);
    expect(await p304Warm.text()).toBe("");

    // Even after 60s Redis + L1 cache expiry (cold recompute), unchanged profile yields identical ETag -> 304!
    redis.store.clear();
    l1ClearForTests();
    const p304Cold = await app.request("/api/profile/injection", {
      headers: { ...daemonHeaders, "If-None-Match": `W/${pEtag1!}` },
    });
    expect(p304Cold.status).toBe(304);

    // Profile version bump changes payload -> 200 with new ETag
    bumpProfile();
    const pChanged = await app.request("/api/profile/injection", {
      headers: { ...daemonHeaders, "If-None-Match": pEtag1! },
    });
    expect(pChanged.status).toBe(200);
    expect(pChanged.headers.get("etag")).not.toBe(pEtag1);
    expect(((await pChanged.json()) as { version: number }).version).toBe(4);

    // --- /api/skills/injection ---
    const s1 = await app.request("/api/skills/injection", { headers: daemonHeaders });
    expect(s1.status).toBe(200);
    const sEtag1 = s1.headers.get("etag");
    expect(sEtag1).toMatch(/^"[0-9a-f]{40}"$/);

    const s304 = await app.request("/api/skills/injection", {
      headers: { ...daemonHeaders, "If-None-Match": `"other", ${sEtag1!}` },
    });
    expect(s304.status).toBe(304);
    expect(await s304.text()).toBe("");

    bumpSkill();
    const sChanged = await app.request("/api/skills/injection", {
      headers: { ...daemonHeaders, "If-None-Match": sEtag1! },
    });
    expect(sChanged.status).toBe(200);
    expect(sChanged.headers.get("etag")).not.toBe(sEtag1);
  });
});

// ============================================================================
// 4. api-worker Cron Observability + Bounded document_versions Retention Pruning
// ============================================================================
describe("4. api-worker cron observability & bounded pruneOldDocumentVersions", () => {
  it("logs structured JSON ONLY when heavy === true, duration >= 1000ms, or the job throws an error", async () => {
    expect(SCHEDULER_SLOW_JOB_LOG_MS).toBe(1000);
    expect(shouldLogScheduledJob({ heavy: false }, 12, false)).toBe(false);
    expect(shouldLogScheduledJob({ heavy: undefined }, 999, false)).toBe(false);
    expect(shouldLogScheduledJob({ heavy: true }, 5, false)).toBe(true);
    expect(shouldLogScheduledJob({ heavy: false }, 1000, false)).toBe(true);
    expect(shouldLogScheduledJob({ heavy: false }, 8, true)).toBe(true);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = { settings: makeSettings(), db: {} as unknown as Db, redis: () => null };

    // 1) Fast per-minute no-op job (15ms, non-heavy) -> completely silent
    let clock = 1000;
    const fastJob: JobSpec = {
      name: "embedding-retry",
      cron: "* * * * *",
      leaseSeconds: 55,
      run: async () => {
        clock += 15;
        return { processed: 0 };
      },
    };
    await executeScheduledJob(fastJob, deps, () => clock);
    expect(logSpy).not.toHaveBeenCalled();

    // 2) Heavy job (40ms, heavy: true) -> logged as structured JSON
    const heavyJob: JobSpec = {
      name: "nightly-dreaming",
      cron: "0 3 * * *",
      leaseSeconds: 1800,
      heavy: true,
      run: async () => {
        clock += 40;
        return { users: 2, memories: 9 };
      },
    };
    await executeScheduledJob(heavyJob, deps, () => clock);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const heavyLogged = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(heavyLogged).toMatchObject({
      kind: "cron",
      job: "nightly-dreaming",
      ok: true,
      heavy: true,
      ms: 40,
      result: { users: 2, memories: 9 },
    });

    // 3) Slow non-heavy job (1250ms >= 1000ms) -> logged as structured JSON
    logSpy.mockClear();
    const slowJob: JobSpec = {
      name: "learn-corrections",
      cron: "*/10 * * * *",
      leaseSeconds: 500,
      run: async () => {
        clock += 1250;
        return { scanned: 18 };
      },
    };
    await executeScheduledJob(slowJob, deps, () => clock);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const slowLogged = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(slowLogged).toMatchObject({
      kind: "cron",
      job: "learn-corrections",
      ok: true,
      ms: 1250,
    });

    // 4) Failing fast non-heavy job (20ms, throws) -> logged with ok: false and err
    logSpy.mockClear();
    const failingJob: JobSpec = {
      name: "merge-staged-deltas",
      cron: "* * * * *",
      leaseSeconds: 55,
      run: async () => {
        clock += 20;
        throw new Error("connection reset by peer");
      },
    };
    const failRes = await executeScheduledJob(failingJob, deps, () => clock);
    expect(failRes.ok).toBe(false);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const failLogged = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(failLogged).toMatchObject({
      kind: "cron",
      job: "merge-staged-deltas",
      ok: false,
      ms: 20,
      err: "connection reset by peer",
    });
  });

  it("pruneOldDocumentVersions retains latest 20 versions per doc AND full 30-day history, bounded to 5000 rows/run", async () => {
    expect(DOC_VERSIONS_KEEP_PER_DOC).toBe(20);
    expect(DOC_VERSIONS_RETENTION_DAYS).toBe(30);
    expect(DOC_VERSIONS_PRUNE_LIMIT).toBe(5000);

    const nowMs = Date.parse("2026-12-21T04:35:00.000Z");
    // Construct realistic multi-document version dataset:
    // - docA: 25 versions all within last 10 days -> 0 deleted (all < 30 days old!)
    // - docB: 25 versions where top 15 are < 30d and bottom 10 are 45d old -> only ranks 21..25 (5 rows) deleted!
    // - docC: 18 versions all 90 days old -> 0 deleted (ranked <= 20!)
    interface SimVer {
      id: string;
      documentId: string;
      syncedAtMs: number;
    }
    const dataset: SimVer[] = [];
    for (let i = 0; i < 25; i++) {
      dataset.push({ id: `a-${i}`, documentId: "docA", syncedAtMs: nowMs - i * 3600_000 });
    }
    for (let i = 0; i < 25; i++) {
      const ageDays = i < 15 ? i : 45 + i;
      dataset.push({ id: `b-${i}`, documentId: "docB", syncedAtMs: nowMs - ageDays * 86_400_000 });
    }
    for (let i = 0; i < 18; i++) {
      dataset.push({ id: `c-${i}`, documentId: "docC", syncedAtMs: nowMs - (90 + i) * 86_400_000 });
    }

    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const simDb = {
      execute: async (query: unknown) => {
        const compiled = compileSql(query);
        capturedQueries.push(compiled);
        const [daysParam, keepParam, limitParam] = compiled.params.map(Number);
        const cutoffMs = nowMs - daysParam! * 86_400_000;

        // Emulate exact PostgreSQL window ranking: PARTITION BY document_id ORDER BY synced_at DESC, id DESC
        const byDoc = new Map<string, SimVer[]>();
        for (const row of dataset) {
          const list = byDoc.get(row.documentId) ?? [];
          list.push(row);
          byDoc.set(row.documentId, list);
        }
        const doomed: { id: string }[] = [];
        for (const list of byDoc.values()) {
          list.sort((x, y) => y.syncedAtMs - x.syncedAtMs || y.id.localeCompare(x.id));
          list.forEach((row, idx) => {
            const rn = idx + 1;
            if (rn > keepParam! && row.syncedAtMs < cutoffMs && doomed.length < limitParam!) {
              doomed.push({ id: row.id });
            }
          });
        }
        return doomed;
      },
    } as unknown as Db;

    const res = await pruneOldDocumentVersions({ db: simDb });
    expect(res).toEqual({
      deleted: 5,
      batches: 1,
      keep_per_doc: 20,
      retention_days: 30,
      limit: 5000,
    });
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]!.sql).toContain("candidate_docs AS");
    expect(capturedQueries[0]!.sql).toContain("row_number() OVER (PARTITION BY document_id ORDER BY synced_at DESC");
    expect(capturedQueries[0]!.sql).toContain("DELETE FROM document_versions");
    expect(capturedQueries[0]!.params).toEqual([30, 20, 5000]);

    // Default runDailyTableRetention MUST keep user assets permanent (0 deletes on document_versions, 0 trims on device_tasks)
    const defaultQueries: string[] = [];
    const defaultDb = {
      execute: async (q: unknown) => {
        defaultQueries.push(compileSql(q).sql);
        return [];
      },
    } as unknown as Db;
    const defaultRes = await runDailyTableRetention({ db: defaultDb, settings: makeSettings(), redis: () => null });
    expect(defaultRes).toEqual({ tasks_trimmed: 0, document_versions_deleted: 0, metrics_snapshots_deleted: 0 });
    expect(defaultQueries.some((q) => q.includes("UPDATE device_tasks"))).toBe(false);
    expect(defaultQueries.some((q) => q.includes("DELETE FROM document_versions"))).toBe(false);
    expect(defaultQueries.some((q) => q.includes("DELETE FROM metrics_snapshots"))).toBe(true);

    // Explicit opt-in wires pruneOldDocumentVersions with configured days/keep/limit
    const retentionParams: unknown[][] = [];
    const retentionDb = {
      execute: async (q: unknown) => {
        retentionParams.push(compileSql(q).params);
        return [];
      },
    } as unknown as Db;
    await runDailyTableRetention(
      { db: retentionDb, settings: makeSettings({ MEMENTO_DOC_VERSIONS_RETENTION_DAYS: "30" }), redis: () => null },
    );
    expect(retentionParams[0]).toEqual([30, 20, 5000]);
  });
});

// ============================================================================
// 5. session-timeline.ts modularization export parity
// ============================================================================
describe("5. session-timeline.ts modularization preserves 100% public exports", () => {
  it("re-exports cohesive pure helpers from services/session-timeline/* without breaking callers", () => {
    expect(sessionTimeline.parsePyDict).toBe(timelineToolParsing.parsePyDict);
    expect(sessionTimeline.stepsToToolCalls).toBe(timelineToolParsing.stepsToToolCalls);
    expect(sessionTimeline.dropCopiesOfRun).toBe(timelineMergeNormalize.dropCopiesOfRun);
    expect(sessionTimeline.mergeSession).toBe(timelineMergeNormalize.mergeSession);
    expect(sessionTimeline.normalizeTimeline).toBe(timelineMergeNormalize.normalizeTimeline);
    expect(sessionTimeline.MERGE_MATCH_WINDOW_MS).toBe(timelineMergeNormalize.MERGE_MATCH_WINDOW_MS);
    expect(sessionTimeline.TIMELINE_FMT_VERSION).toBe(10);
    expect(typeof sessionTimeline.foldExchange).toBe("function");
    expect(typeof sessionTimeline.messagesToTurns).toBe("function");
    expect(typeof sessionTimeline.syncConversation).toBe("function");
    expect(typeof sessionTimeline.syncNativeSessionTitle).toBe("function");
    expect(typeof sessionTimeline.syncQuietly).toBe("function");
    expect(typeof sessionTimeline.scheduleForDocument).toBe("function");
  });
});
