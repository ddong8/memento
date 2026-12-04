import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  cacheDeletePrefix,
  cacheGet,
  cacheSet,
  L1_BUST_CHANNEL,
  l1ClearForTests,
  l1Get,
  l1Set,
  listenForBusts,
} from "../src/cache";
import { deviceTasks, documents, machineMerges, machines, syncState, tools } from "../src/db/pulled/schema";
import { mergeDuplicateMachines, planMerges } from "../src/services/device-merge";
import { ensureDevice } from "../src/services/device-service";
import { overdueTaskReason, runCloseStaleTasks } from "../src/services/scheduler";
import { addUser, setupApp, TEST_DB } from "./helpers";

// Ported from server/tests/test_device_merge.py, test_task_reaper.py, and test_cache_l1_bust.py.

const TEST_REDIS = process.env.MEMENTO_TEST_REDIS_URL || "";
const NOW = Date.UTC(2026, 9, 23, 12, 0, 0);

describe("task reaper overdue rules (pure)", () => {
  const mk = (status: string, ageMs: number, timeoutSeconds = 300, dispatchedAfterMs?: number) => {
    const created = NOW - ageMs;
    return {
      status,
      createdAt: new Date(created).toISOString(),
      dispatchedAt: dispatchedAfterMs !== undefined ? new Date(created + dispatchedAfterMs).toISOString() : null,
      timeoutSeconds,
    };
  };

  it("closes a running task only after timeout + 1h grace, counted from dispatched_at", () => {
    expect(overdueTaskReason(mk("running", 50 * 60_000), NOW)).toBeNull();
    expect(overdueTaskReason(mk("running", 70 * 60_000), NOW)).toBeTruthy();
    // Queued 3h, dispatched 40m ago with 5m budget -> still inside grace
    expect(overdueTaskReason(mk("running", 3 * 3600_000, 300, 140 * 60_000), NOW)).toBeNull();
  });

  it("respects long agent timeouts and gives 24h to open-ended, queued, and still_running tasks", () => {
    expect(overdueTaskReason(mk("running", 2 * 3600_000, 7200), NOW)).toBeNull();
    expect(overdueTaskReason(mk("running", 3 * 3600_000 + 60_000, 7200), NOW)).toBeTruthy();

    for (const [status, timeout] of [["running", 0], ["queued", 300], ["still_running", 300]] as const) {
      expect(overdueTaskReason(mk(status, 20 * 3600_000, timeout), NOW)).toBeNull();
      expect(overdueTaskReason(mk(status, 26 * 3600_000, timeout), NOW)).toBeTruthy();
    }
  });

  it("handles Postgres-format timestamps without T/Z as UTC", () => {
    const twoHoursAgo = new Date(NOW - 2 * 3600_000).toISOString().replace("T", " ").replace("Z", "");
    expect(overdueTaskReason({ status: "running", createdAt: twoHoursAgo, dispatchedAt: null, timeoutSeconds: 300 }, NOW)).toBeTruthy();
  });
});

describe.skipIf(!TEST_DB)("device merge & stale task reaper (Postgres)", () => {
  let ctx: Awaited<ReturnType<typeof setupApp>>;

  beforeAll(async () => {
    ctx = await setupApp();
    await ctx.db.insert(tools).values({ id: "claude_code", displayName: "Claude Code", totalFiles: 0, totalSizeBytes: 0 });
  });

  afterAll(async () => {
    await ctx?.sql.end();
  });

  it("planMerges groups same-user same-hostname records, keeping the most recently seen", () => {
    const u1 = crypto.randomUUID();
    const u2 = crypto.randomUUID();
    const base = {
      collectorVersion: null,
      remoteExecKey: null,
      profileTargets: [],
      profileTargetsOff: [],
      profileStatus: {},
      skillStatus: {},
      collectStatus: {},
      isArchived: false,
      archivedAt: null,
      mergedInto: null as string | null,
      createdAt: "2026-10-01T00:00:00Z",
    };
    const old = { ...base, id: "m1", name: "mini.local (Darwin)", collectorTokenHash: "t1", userId: u1, lastHeartbeat: "2026-10-01T00:00:00Z" };
    const cur = { ...base, id: "m2", name: "mini.local", collectorTokenHash: "t2", userId: u1, lastHeartbeat: "2026-10-10T00:00:00Z" };
    const otherUser = { ...base, id: "m3", name: "mini.local (Darwin)", collectorTokenHash: "t3", userId: u2, lastHeartbeat: "2026-10-12T00:00:00Z" };
    const alreadyMerged = { ...base, id: "m4", name: "mini.local", collectorTokenHash: "t4", userId: u1, mergedInto: "m2", lastHeartbeat: "2026-09-01T00:00:00Z" };

    const plans = planMerges([old, cur, otherUser, alreadyMerged]);
    expect(plans).toHaveLength(1);
    expect(plans[0]![0].id).toBe("m2");
    expect(plans[0]![1].map((m) => m.id)).toEqual(["m1"]);

    // A device the user unlinked keeping its data stays apart, even with the same name (code review, 2026-12-04)
    const unlinked = { ...base, id: "m5", name: "mini.local", collectorTokenHash: "t5", userId: u1, isArchived: true, archivedAt: "2026-10-05T00:00:00Z", lastHeartbeat: "2026-10-05T00:00:00Z" };
    const withUnlinked = planMerges([old, cur, unlinked]);
    expect(withUnlinked[0]![1].map((m) => m.id)).toEqual(["m1"]);
    expect(planMerges([cur, unlinked])).toEqual([]);
  });

  it("mergeDuplicateMachines moves rows, keeps conflicts, writes audit row, resolves ensureDevice, and is idempotent", async () => {
    const user = await addUser(ctx.db, { role: "owner" });
    const oldId = crypto.randomUUID();
    const curId = crypto.randomUUID();
    await ctx.db.insert(machines).values([
      { id: oldId, name: "mini.local (Darwin)", collectorTokenHash: "old-id", userId: user.id, lastHeartbeat: new Date(Date.now() - 14 * 86400_000).toISOString() },
      { id: curId, name: "mini.local (Darwin)", collectorTokenHash: "new-id", userId: user.id, lastHeartbeat: new Date().toISOString() },
    ]);

    const doc = (machineId: string, relativePath: string) => ({
      id: crypto.randomUUID(),
      toolId: "claude_code",
      machineId,
      relativePath,
      category: "conversation",
      contentType: "jsonl",
      contentHash: "h",
      fileSizeBytes: 1,
      metadata: {},
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
    });
    await ctx.db.insert(documents).values([
      doc(oldId, "a.jsonl"),
      doc(oldId, "b.jsonl"),
      doc(oldId, "same.jsonl"),
      doc(curId, "same.jsonl"),
      doc(curId, "c.jsonl"),
    ]);
    await ctx.db.insert(syncState).values({ machineId: oldId, toolId: "claude_code", relativePath: "a.jsonl", lastOffset: 0, lastHash: "h" });
    await ctx.db.insert(deviceTasks).values({ id: crypto.randomUUID(), deviceId: "old-id", machineId: oldId, action: "shell", status: "succeeded", payload: {}, timeoutSeconds: 300, alerts: [], events: [] });

    const merged = await mergeDuplicateMachines(ctx.db);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.moved_counts).toEqual({ documents: 2, sync_state: 1, device_tasks: 1 });
    expect(merged[0]?.kept_counts).toEqual({ documents: 1, sync_state: 0 });

    const countDocs = async (mid: string) => {
      const [row] = await ctx.db.select({ c: sql<number>`count(*)::int` }).from(documents).where(eq(documents.machineId, mid));
      return Number(row?.c ?? 0);
    };
    expect(await countDocs(curId)).toBe(4);
    expect(await countDocs(oldId)).toBe(1);

    const [oldRow] = await ctx.db.select().from(machines).where(eq(machines.id, oldId)).limit(1);
    expect(oldRow?.mergedInto).toBe(curId);

    const audits = await ctx.db.select().from(machineMerges);
    expect(audits).toHaveLength(1);
    expect((audits[0]?.moved as { documents: string[] }).documents).toHaveLength(2);
    expect(audits[0]?.collectorTokenHash).toBe("old-id");

    // Old device token reporting in again lands on the current record
    const again = await ensureDevice(ctx.db, "old-id", "mini.local (Darwin)", "Darwin", null);
    expect(again.id).toBe(curId);

    // Idempotent on second run
    expect(await mergeDuplicateMachines(ctx.db)).toEqual([]);
  });

  it("runCloseStaleTasks closes overdue running/queued tasks and leaves fresh ones open", async () => {
    const staleId = crypto.randomUUID();
    const freshId = crypto.randomUUID();
    await ctx.db.insert(deviceTasks).values([
      {
        id: staleId,
        deviceId: "dev-1",
        action: "shell",
        status: "running",
        payload: {},
        alerts: [],
        events: [],
        timeoutSeconds: 60,
        createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
        dispatchedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      },
      {
        id: freshId,
        deviceId: "dev-1",
        action: "agent",
        status: "running",
        payload: {},
        alerts: [],
        events: [],
        timeoutSeconds: 7200,
        createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
        dispatchedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      },
    ]);

    const res = await runCloseStaleTasks({ db: ctx.db, settings: ctx.settings, redis: () => null });
    expect(res.closed).toBeGreaterThanOrEqual(1);

    const [stale] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, staleId)).limit(1);
    const [fresh] = await ctx.db.select().from(deviceTasks).where(eq(deviceTasks.id, freshId)).limit(1);
    expect(stale?.status).toBe("timeout");
    expect(stale?.finishedAt).toBeTruthy();
    expect(fresh?.status).toBe("running");
  });
});

describe.skipIf(!TEST_REDIS)("L1 cache bust across replicas (Redis)", () => {
  let redis: Redis;
  let sub: Redis | null = null;

  beforeAll(async () => {
    redis = new Redis(TEST_REDIS);
    await redis.ping();
  });

  afterEach(() => {
    l1ClearForTests();
  });

  afterAll(async () => {
    await sub?.quit();
    await redis?.quit();
  });

  it("cacheDeletePrefix publishes L1 bust and listenForBusts drops another replica's L1 prefix only", async () => {
    sub = listenForBusts(TEST_REDIS);
    await new Promise((r) => setTimeout(r, 150));

    l1Set("ask_conv_list:u2:all:500:0", [{ id: "gone" }], 15);
    l1Set("ask_conv_list:u3:all:500:0", [{ id: "kept" }], 15);

    // Simulate another pod publishing a bust on L1_BUST_CHANNEL
    await redis.publish(L1_BUST_CHANNEL, JSON.stringify({ prefix: "ask_conv_list:u2", origin: "other-pod" }));
    await new Promise((r) => setTimeout(r, 120));

    expect(l1Get("ask_conv_list:u2:all:500:0")).toBeUndefined();
    expect(l1Get("ask_conv_list:u3:all:500:0")).toEqual([{ id: "kept" }]);

    // cacheDeletePrefix clears local L1 and Redis keys too
    await cacheSet(redis, "ask_conv_list:u1:all:500:0", [{ id: "gone" }], 60);
    await cacheDeletePrefix(redis, "ask_conv_list:u1");
    expect(l1Get("ask_conv_list:u1:all:500:0")).toBeUndefined();
    expect(await redis.get("ask_conv_list:u1:all:500:0")).toBeNull();
  });

  it("l1:false writes (like WeChat login tickets) bypass L1 so updates from another replica are seen immediately", async () => {
    const key = `wechat_ticket:test-${crypto.randomUUID()}`;
    await cacheSet(redis, key, { status: "pending" }, 60, { l1: false });
    expect(await cacheGet(redis, key, 0)).toEqual({ status: "pending" });
    // Another replica updates Redis directly
    await redis.set(key, JSON.stringify({ status: "success" }), "EX", 60);
    expect(await cacheGet(redis, key, 0)).toEqual({ status: "success" });
    expect(l1Get(key)).toBeUndefined();
    await redis.del(key);
  });
});
