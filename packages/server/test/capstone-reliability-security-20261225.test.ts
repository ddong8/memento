// Round 10 Capstone Reliability, Transaction Hygiene & Multi-Tenant Security Regressions (2026-12-25)
import { EventEmitter } from "node:events";

import type { DiagEntry } from "@memento/core";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import type { Redis } from "ioredis";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import {
  clearAuthUserCacheForTests,
  clearTokenVersionCacheForTests,
  type UserRow,
} from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { resetServerDiagForTests, setServerDiagSink } from "../src/diag-log";
import { resetThrottledLogForTests } from "../src/lib/throttled-log";
import { clearTaskOwnerCacheForTests, handleDeviceWsConnection, saveFinishedTask } from "../src/routes/tasks";
import { FIRST_USER_LOCK_KEY, resolveSsoUser } from "../src/routes/sso";
import { Cluster, CLUSTER_RECONNECT_BACKOFF_MS } from "../src/services/cluster";
import { ensureDeviceWithState } from "../src/services/device-service";
import {
  claimSlice,
  clearKnownToolsCacheForTests,
  createIngestSideEffects,
  flushIngestSideEffects,
  inferCategory,
  ingestFile,
} from "../src/services/ingest-service";
import { resolveStudioConnection } from "../src/services/plugins";
import { ProjectExcluded } from "../src/services/project-exclusion";
import * as safeFetchMod from "../src/services/safe-fetch";
import { deriveCanonicalSessionKey, extractTokenUsageEvents } from "../src/services/token-usage";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "capstone-round10-test-secret-key-32-chars!!";
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const VIEWER_ID = "22222222-2222-4222-8222-222222222222";
const MACHINE_A_ID = "33333333-3333-4333-8333-333333333333";
const MACHINE_B_ID = "44444444-4444-4444-8444-444444444444";
const TASK_A_ID = "55555555-5555-4555-8555-555555555555";
const TASK_B_ID = "66666666-6666-4666-8666-666666666666";
const DOC_ID = "77777777-7777-4777-8777-777777777777";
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
    MEMENTO_COLLECTOR_TOKEN: "capstone-global-collector-tok",
    MEMENTO_REDIS_URL: "redis://127.0.0.1:6379/0",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_STUDIO_FILMKIT_URL: "http://filmkit.internal:8765",
    MEMENTO_STUDIO_FILMKIT_TOKEN: "managed-studio-secret-token",
    MEMENTO_SCIM_TOKEN: "scim-secret-token",
    MEMENTO_OIDC_ISSUER: "https://idp.corp.example.com",
    MEMENTO_OIDC_CLIENT_ID: "memento-client",
    MEMENTO_OIDC_CLIENT_SECRET: "memento-oidc-secret",
    MEMENTO_OIDC_AUTO_CREATE: "true",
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
    collectorToken: "collector-tok-owner",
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

function makeQueueDb(
  selectQueue: unknown[][] = [],
  executeQueue: unknown[][] = [],
  updateReturningQueue: unknown[][] = [],
) {
  const captured = {
    wheres: [] as { sql: string; params: unknown[] }[],
    executes: [] as { sql: string; params: unknown[] }[],
    inserts: [] as { table: unknown; values: unknown }[],
    updates: [] as { table: unknown; set: Record<string, unknown>; where?: { sql: string; params: unknown[] } }[],
    txStarted: 0,
    txCommitted: 0,
    txRolledBack: 0,
  };
  let selIdx = 0;
  let execIdx = 0;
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
    select: () => {
      const rows = selectQueue[selIdx++] ?? [];
      return makeSelectChain(rows);
    },
    execute: async (query: unknown) => {
      captured.executes.push(compileSql(query));
      return executeQueue[execIdx++] ?? [];
    },
    insert: (table: unknown) => ({
      values: (vals: unknown) => {
        captured.inserts.push({ table, values: vals });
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
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => {
        const entry: { table: unknown; set: Record<string, unknown>; where?: { sql: string; params: unknown[] } } = {
          table,
          set: patch,
        };
        captured.updates.push(entry);
        const chain: Record<string, unknown> = {
          where: (expr: unknown) => {
            if (expr) entry.where = compileSql(expr);
            return chain;
          },
          returning: async () => {
            const custom = updateReturningQueue[updRetIdx++];
            return custom ?? [{ id: OWNER_ID, ...patch }];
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
      try {
        const res = await fn(db as unknown as Db);
        captured.txCommitted += 1;
        return res;
      } catch (err) {
        captured.txRolledBack += 1;
        throw err;
      }
    },
  };
  return { db: db as unknown as Db, captured };
}

class FakeRedisClient extends EventEmitter {
  disconnected = false;
  quitCalled = false;
  subscribed: string[] = [];
  psubscribed: string[] = [];
  kv = new Map<string, string>();
  constructor(private readonly shouldFailPing: boolean) {
    super();
  }
  async ping(): Promise<string> {
    if (this.shouldFailPing) throw new Error("ECONNREFUSED Redis booting");
    return "PONG";
  }
  async subscribe(...channels: string[]): Promise<number> {
    this.subscribed.push(...channels);
    return this.subscribed.length;
  }
  async psubscribe(...patterns: string[]): Promise<number> {
    this.psubscribed.push(...patterns);
    return this.psubscribed.length;
  }
  async set(key: string, val: string, ...args: unknown[]): Promise<string | null> {
    if (args.includes("NX") && this.kv.has(key)) return null;
    this.kv.set(key, val);
    return "OK";
  }
  async get(key: string): Promise<string | null> {
    return this.kv.get(key) ?? null;
  }
  async eval(): Promise<number> {
    return 1;
  }
  disconnect(): void {
    this.disconnected = true;
  }
  async quit(): Promise<string> {
    this.quitCalled = true;
    return "OK";
  }
}

class FakeDeviceWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | null = null;
  send(data: string, cb?: (err?: Error) => void): void {
    try {
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    } catch {
      this.sent.push({ raw: data });
    }
    cb?.();
  }
  close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.closed = { code, reason };
    this.emit("close", code ?? 1000);
  }
  ping(): void {
    // noop
  }
  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006);
  }
}

const diagEvents: DiagEntry[] = [];

beforeEach(() => {
  diagEvents.length = 0;
  resetServerDiagForTests();
  setServerDiagSink((_line, entry) => diagEvents.push(entry));
  resetThrottledLogForTests();
  clearAuthUserCacheForTests();
  clearTokenVersionCacheForTests();
  clearTaskOwnerCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setServerDiagSink(null);
  clearAuthUserCacheForTests();
  clearTokenVersionCacheForTests();
  clearTaskOwnerCacheForTests();
});

// ============================================================================
// 1. Cluster startup Redis failure -> exponential backoff reconnect & self-heal
// ============================================================================
describe("1. Cluster startup Redis outage self-healing with exponential backoff", () => {
  it("retries with exponential backoff after startup ping failure, recovers available=true, restores pub/sub & onStart hooks, and cancels cleanly on stop()", async () => {
    vi.useFakeTimers();
    let pingAttempts = 0;
    const createdSubs: FakeRedisClient[] = [];
    const cl = new Cluster({
      podId: "pod-self-heal",
      reconnectBackoffMs: CLUSTER_RECONNECT_BACKOFF_MS,
      redisFactory: (_url, opts) => {
        const isCmd = opts.maxRetriesPerRequest === 2;
        if (isCmd) {
          pingAttempts += 1;
          // Fail initial boot + first 2 retries (attempts 1, 2, 3); succeed on attempt 4
          return new FakeRedisClient(pingAttempts < 4) as unknown as Redis;
        }
        const sub = new FakeRedisClient(false);
        createdSubs.push(sub);
        return sub as unknown as Redis;
      },
    });

    let onStartCalls = 0;
    const receivedMessages: Record<string, unknown>[] = [];
    cl.onStart(async () => {
      onStartCalls += 1;
    });
    cl.on("memento:cl:test-ch", (_ch, msg) => {
      receivedMessages.push(msg);
    });
    cl.onPattern("memento:cl:task:*", () => undefined);

    // Initial startup fails -> degraded (fail-closed) but schedules background reconnect
    await cl.start("redis://127.0.0.1:6379/0");
    expect(cl.configured).toBe(true);
    expect(cl.available).toBe(false);
    expect(cl.reconnecting).toBe(true);
    expect(pingAttempts).toBe(1);
    expect(onStartCalls).toBe(0);
    expect(await cl.tryLock("cron-job-1", 60)).toBeNull();
    expect(await cl.holdLease("pulse", 60)).toBe(false);

    // 1st retry at +1000ms (still fails) -> next scheduled at +2000ms
    await vi.advanceTimersByTimeAsync(999);
    expect(pingAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pingAttempts).toBe(2);
    expect(cl.available).toBe(false);
    expect(cl.reconnecting).toBe(true);

    // 2nd retry at +2000ms (still fails) -> next scheduled at +5000ms
    await vi.advanceTimersByTimeAsync(1999);
    expect(pingAttempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(pingAttempts).toBe(3);
    expect(cl.available).toBe(false);

    // 3rd retry at +5000ms -> Redis is back!
    await vi.advanceTimersByTimeAsync(4999);
    expect(pingAttempts).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(pingAttempts).toBe(4);
    expect(cl.available).toBe(true);
    expect(cl.reconnecting).toBe(false);
    expect(onStartCalls).toBe(1);

    // Pub/sub subscriptions restored and dispatching messages
    expect(createdSubs).toHaveLength(1);
    expect(createdSubs[0]!.subscribed).toContain(cl.podChannel);
    expect(createdSubs[0]!.subscribed).toContain("memento:cl:test-ch");
    expect(createdSubs[0]!.psubscribed).toContain("memento:cl:task:*");
    createdSubs[0]!.emit("message", "memento:cl:test-ch", JSON.stringify({ hello: "recovered" }));
    expect(receivedMessages).toEqual([{ hello: "recovered" }]);

    // Distributed locks & leases self-healed
    expect(await cl.tryLock("cron-job-1", 60)).toBeTruthy();
    expect(await cl.holdLease("pulse", 60)).toBe(true);

    await cl.stop();
    expect(cl.available).toBe(false);
    expect(cl.configured).toBe(false);
    expect(cl.reconnecting).toBe(false);

    // Verify stop() cancels pending reconnect timers cleanly
    let attemptsAfterStop = 0;
    const cl2 = new Cluster({
      podId: "pod-stop-cancel",
      redisFactory: () => {
        attemptsAfterStop += 1;
        return new FakeRedisClient(true) as unknown as Redis;
      },
    });
    await cl2.start("redis://127.0.0.1:6379/0");
    expect(attemptsAfterStop).toBe(1);
    expect(cl2.reconnecting).toBe(true);
    await cl2.stop();
    expect(cl2.reconnecting).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attemptsAfterStop).toBe(1);
  });
});

// ============================================================================
// 2. Ingest transaction hygiene, claimSlice, dropExcluded, token usage & device lock
// ============================================================================
describe("2. Ingest transaction hygiene, non-throwing claimSlice, exclusion ordering, deferred token usage & device creation lock", () => {
  it("normalizes 'notes' to 'note' in inferCategory and resets embeddingStatus to pending on update", async () => {
    expect(inferCategory("obsidian", "notes", "markdown", "daily/2026-12-25.md")).toBe("note");
    expect(inferCategory("obsidian", "note", "markdown", "daily/2026-12-25.md")).toBe("note");

    const { db, captured } = makeQueueDb([
      [], // syncState lookup (not preloaded)
      [{ id: "obsidian", displayName: "Obsidian", icon: null, description: null, totalFiles: 1, totalSizeBytes: 10, lastSyncAt: null }], // ensureTool
      [
        {
          id: DOC_ID,
          toolId: "obsidian",
          projectId: null,
          machineId: MACHINE_A_ID,
          category: "notes",
          title: "My Note",
          metadata: {},
          needsReview: false,
          embeddingStatus: "done",
          sourceModifiedAt: "2026-12-24T00:00:00Z",
          syncedAt: "2026-12-24T00:00:00Z",
          contentOctetLen: 32,
        },
      ], // existing doc
    ]);

    const res = await ingestFile({
      db,
      redis: null,
      toolId: "obsidian",
      category: "notes",
      contentType: "markdown",
      relativePath: "daily/2026-12-25.md",
      content: "# Updated note content",
      contentHash: "hash-note-2",
      fileSize: 22,
      mode: "full",
      offset: 0,
      metadata: { title: "My Note" },
      machineId: MACHINE_A_ID,
      userId: OWNER_ID,
    });
    clearKnownToolsCacheForTests(db);
    expect(res.category).toBe("note");
    const docUpdate = captured.updates.find((u) => "embeddingStatus" in u.set);
    expect(docUpdate?.set.embeddingStatus).toBe("pending");
    expect(docUpdate?.set.category).toBe("note");
  });

  it("inserts non-embeddable categories (e.g. discovery) with embeddingStatus='skipped' instead of leaving orphan pending rows", async () => {
    const { db, captured } = makeQueueDb([
      [], // syncState lookup
      [{ id: "system", displayName: "System", icon: null, description: null, totalFiles: 0, totalSizeBytes: 0, lastSyncAt: null }], // ensureTool
      [], // existing doc (not found -> create)
    ]);

    const res = await ingestFile({
      db,
      redis: null,
      toolId: "system",
      category: "discovery",
      contentType: "json",
      relativePath: "discovery/machine-abc.json",
      content: '{"tools":["claude_code"]}',
      contentHash: "hash-disc-1",
      fileSize: 25,
      mode: "full",
      offset: 0,
      metadata: {},
      machineId: MACHINE_A_ID,
      userId: OWNER_ID,
    });
    clearKnownToolsCacheForTests(db);
    expect(res.category).toBe("discovery");
    const docInsert = captured.inserts.find(
      (ins): ins is { table: unknown; values: Record<string, unknown> } =>
        typeof ins.values === "object" && ins.values !== null && "embeddingStatus" in ins.values,
    );
    expect(docInsert?.values.embeddingStatus).toBe("skipped");
  });

  it("claimSlice returns structured { ok: false, mismatch } without throwing/rolling back DB transaction, and POST /api/ingest/file returns 409", async () => {
    // Direct claimSlice test: missing doc -> { ok: false, mismatch: 0 }, offset gap -> { ok: false, mismatch: 100 }
    const noDocDb = makeQueueDb([[]]);
    expect(await claimSlice(noDocDb.db, "claude_code", "sess.jsonl", MACHINE_A_ID, "delta", 50, 100, { alreadyLocked: true })).toEqual({
      ok: false,
      mismatch: 0,
    });

    const gapDb = makeQueueDb([[{ id: DOC_ID }]]);
    expect(
      await claimSlice(gapDb.db, "claude_code", "sess.jsonl", MACHINE_A_ID, "delta", 120, 150, {
        alreadyLocked: true,
        syncRow: { lastEndOffset: 100 },
      }),
    ).toEqual({ ok: false, mismatch: 100 });

    // Full HTTP POST /api/ingest/file flow: commits tx cleanly (0 rollbacks) and responds 409 { expected_offset: 100 }
    const owner = makeUser();
    const { db, captured } = makeQueueDb([
      [owner], // verifyCollectorToken
      [{ id: MACHINE_A_ID, name: "mac", collectorTokenHash: "dev-a", userId: owner.id, lastHeartbeat: new Date().toISOString(), isArchived: false, mergedInto: null, collectStatus: {} }], // ensureDevice
      [{ id: 1, machineId: MACHINE_A_ID, toolId: "claude_code", relativePath: "sess.jsonl", lastHash: "h0", lastOffset: 0, lastEndOffset: 100, excludedProject: null }], // syncState in ingestOne
      [{ id: DOC_ID }], // claimSlice doc lookup
    ]);
    const app = createApp({ settings: makeSettings(), db, redis: () => null });
    const res = await app.request("/api/ingest/file", {
      method: "POST",
      headers: {
        "x-collector-token": owner.collectorToken!,
        "x-device-id": "dev-a",
        "x-device-name": "mac",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tool: "claude_code",
        category: "conversation",
        content_type: "jsonl",
        relative_path: "sess.jsonl",
        hash: "h-gap",
        mode: "delta",
        offset: 120,
        end_offset: 160,
        file_size: 160,
        content: '{"type":"user","message":{"content":"hi"}}',
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ detail: { expected_offset: 100 } });
    expect(captured.txStarted).toBe(1);
    expect(captured.txCommitted).toBe(1);
    expect(captured.txRolledBack).toBe(0);
  });

  it("ingestFile checks dropExcluded BEFORE ensureProjectWithState so excluded projects leave zero orphan rows in projects", async () => {
    const { db, captured } = makeQueueDb([
      [], // syncState lookup
      [{ id: "claude_code", displayName: "Claude Code", icon: null, description: null, totalFiles: 0, totalSizeBytes: 0, lastSyncAt: null }], // ensureTool
    ]);

    await expect(
      ingestFile({
        db,
        redis: null,
        toolId: "claude_code",
        category: "conversation",
        contentType: "jsonl",
        relativePath: "projects/secret-proj/sess1.jsonl",
        content: '{"type":"user","message":{"content":"secret"}}',
        contentHash: "h-excl",
        fileSize: 44,
        mode: "full",
        offset: 0,
        metadata: { project_name: "secret-proj" },
        machineId: MACHINE_A_ID,
        userId: OWNER_ID,
        collectSettings: { excluded_projects: [{ key: "secretproj", name: "secret-proj" }] },
      }),
    ).rejects.toBeInstanceOf(ProjectExcluded);
    clearKnownToolsCacheForTests(db);

    // Must NOT insert into `projects` (only `sync_state` insert/update happens in dropExcluded)
    const projectInsert = captured.inserts.find((ins) => {
      const v = Array.isArray(ins.values) ? ins.values[0] : ins.values;
      return v && typeof v === "object" && "slug" in (v as Record<string, unknown>);
    });
    expect(projectInsert).toBeUndefined();
  });

  it("defers token usage writes to flushIngestSideEffects (outside tx) and isolates multi-tenant sessionKey when userId is provided", async () => {
    // 1) Multi-tenant key isolation while preserving legacy single-key shape when userId omitted
    expect(deriveCanonicalSessionKey("claude_code", "projects/memento/abc/subagents/agent-123.jsonl", "abc")).toBe(
      "claude_code:sub:agent-123",
    );
    const keyA = deriveCanonicalSessionKey("claude_code", "projects/demo/agent-1.jsonl", "sess-1", OWNER_ID);
    const keyB = deriveCanonicalSessionKey("claude_code", "projects/demo/agent-1.jsonl", "sess-1", VIEWER_ID);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(`u:${OWNER_ID}:claude_code:sess-1`);
    expect(keyB).toBe(`u:${VIEWER_ID}:claude_code:sess-1`);

    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-25T00:00:00.000Z",
      message: { id: "msg_1", model: "claude-opus-4-6", usage: { input_tokens: 100, output_tokens: 50 } },
    });
    const evsA = extractTokenUsageEvents({
      toolId: "claude_code",
      contentType: "jsonl",
      relativePath: "projects/demo/sess-1.jsonl",
      content: line,
      sessionId: "sess-1",
      userId: OWNER_ID,
    });
    expect(evsA).toHaveLength(1);
    expect(evsA[0]!.sessionKey).toBe(`u:${OWNER_ID}:claude_code:sess-1`);

    // 2) ingestFile with sideEffects collector executes ZERO token_usage_events INSERTs inside tx
    const { db, captured } = makeQueueDb([
      [], // syncState lookup
      [{ id: "claude_code", displayName: "Claude Code", icon: null, description: null, totalFiles: 0, totalSizeBytes: 0, lastSyncAt: null }], // ensureTool
      [], // existing doc
      [], // messageStore.storedRows
    ]);
    const fx = createIngestSideEffects();
    await ingestFile({
      db,
      redis: null,
      toolId: "claude_code",
      category: "conversation",
      contentType: "jsonl",
      relativePath: "sess-1.jsonl",
      content: line,
      contentHash: "h-tok-1",
      fileSize: line.length,
      mode: "full",
      offset: 0,
      metadata: { session_id: "sess-1" },
      machineId: MACHINE_A_ID,
      userId: OWNER_ID,
      sideEffects: fx,
    });
    clearKnownToolsCacheForTests(db);

    const hasTokenInsertBeforeFlush = captured.inserts.some((ins) => {
      const first = Array.isArray(ins.values) ? ins.values[0] : ins.values;
      return first && typeof first === "object" && "callId" in (first as Record<string, unknown>);
    });
    expect(hasTokenInsertBeforeFlush).toBe(false);
    expect(fx.tokenUsageWrites).toHaveLength(1);
    expect(fx.tokenUsageWrites[0]!.events[0]!.sessionKey).toBe(`u:${OWNER_ID}:claude_code:sess-1`);

    // 3) Post-commit flush writes token_usage_events and safely absorbs DB errors without throwing
    const failingFlushDb = {
      update: () => ({ set: () => ({ where: async () => [] }) }),
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: async () => {
            throw new Error("simulated token_usage write failure");
          },
        }),
      }),
    } as unknown as Db;
    await expect(flushIngestSideEffects(failingFlushDb, null, fx)).resolves.toBeUndefined();
    expect(diagEvents.some((e) => e.key === "token-usage.flushIngestSideEffects")).toBe(true);
  });

  it("ensureDeviceWithState serializes brand-new device creation via pg_advisory_xact_lock and prevents duplicate inserts", async () => {
    const { db, captured } = makeQueueDb([
      [], // fast-path lookup by collectorTokenHash -> miss
      [
        {
          id: MACHINE_A_ID,
          name: "MacBook",
          collectorTokenHash: "boot-race-hash",
          userId: OWNER_ID,
          lastHeartbeat: new Date().toISOString(),
          isArchived: false,
          mergedInto: null,
          collectStatus: {},
        },
      ], // inside locked tx: peer request already committed the row -> reuse without INSERT
    ]);
    const res = await ensureDeviceWithState(db, "boot-race-hash", "MacBook", "darwin", OWNER_ID);
    expect(res.machine.id).toBe(MACHINE_A_ID);
    expect(captured.txStarted).toBe(1);
    expect(captured.executes.some((q) => q.sql.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(captured.inserts).toHaveLength(0);

    // Safe compatibility when mock DB omits transaction/execute
    const minimalDb = {
      select: () => {
        const ch: Record<string, unknown> = {
          from: () => ch,
          where: () => ch,
          orderBy: () => ch,
          limit: async () => [],
        };
        return ch;
      },
      insert: () => ({
        values: (vals: unknown) => ({
          returning: async () => [vals],
        }),
      }),
    } as unknown as Db;
    const inserted = await ensureDeviceWithState(minimalDb, "fresh-mock-hash", "MockMac", "darwin", OWNER_ID);
    expect(inserted.becameOnline).toBe(true);
    expect(inserted.machine.collectorTokenHash).toBe("fresh-mock-hash");
  });
});

// ============================================================================
// 3. Managed Studio cross-tenant RBAC, asset proxy XSS headers & plugin uninstall cache bust
// ============================================================================
describe("3. Managed AI Studio RBAC, asset proxy nosniff/CSP sandbox & plugin uninstall cache bust", () => {
  it("blocks non-admin viewer from enabling or using managed use_server_default in multi-user mode while keeping owner & standalone compatible", async () => {
    const multiSettings = makeSettings();
    const standaloneSettings = makeSettings({
      MEMENTO_REDIS_URL: "none",
      MEMENTO_STORAGE_DIR: "/tmp/memento-standalone-test",
    });

    const viewer = makeUser({ id: VIEWER_ID, email: "viewer@example.com", role: "viewer" });
    const owner = makeUser({ id: OWNER_ID, email: "owner@example.com", role: "owner" });
    const viewerJwt = await createAccessToken(viewer.id, viewer.role, SECRET, 60);
    const ownerJwt = await createAccessToken(owner.id, owner.role, SECRET, 60);

    // 1) GET /api/plugins hides studio_default capability from viewer
    const listViewerApp = createApp({ settings: multiSettings, db: makeQueueDb([[viewer]]).db, redis: () => null });
    const listViewerRes = await listViewerApp.request("/api/plugins", { headers: { authorization: `Bearer ${viewerJwt}` } });
    expect(listViewerRes.status).toBe(200);
    expect(((await listViewerRes.json()) as { server_capabilities: { studio_default: boolean } }).server_capabilities.studio_default).toBe(false);

    // 2) POST /api/plugins/studio/install with empty config as viewer does NOT auto-enable use_server_default
    const installEmptyDb = makeQueueDb([[viewer]]);
    const installEmptyApp = createApp({ settings: multiSettings, db: installEmptyDb.db, redis: () => null });
    const installEmptyRes = await installEmptyApp.request("/api/plugins/studio/install", {
      method: "POST",
      headers: { authorization: `Bearer ${viewerJwt}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(installEmptyRes.status).toBe(200);
    const savedPluginSettings = installEmptyDb.captured.updates[0]?.set.pluginSettings as Record<string, { config?: { use_server_default?: boolean } }>;
    expect(Boolean(savedPluginSettings?.studio?.config?.use_server_default)).toBe(false);

    // 3) POST /api/plugins/studio/install with explicit use_server_default=true as viewer -> 403
    const installForbidApp = createApp({ settings: multiSettings, db: makeQueueDb([[viewer]]).db, redis: () => null });
    const installForbidRes = await installForbidApp.request("/api/plugins/studio/install", {
      method: "POST",
      headers: { authorization: `Bearer ${viewerJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ config: { use_server_default: true } }),
    });
    expect(installForbidRes.status).toBe(403);

    // 4) PATCH /api/plugins/studio/config with use_server_default=true as viewer -> 403
    const installedViewer = makeUser({
      id: VIEWER_ID,
      role: "viewer",
      pluginSettings: { studio: { installed: true, enabled: true, config: { filmkit_url: "https://my-studio.example.com" } } },
    });
    const patchForbidApp = createApp({ settings: multiSettings, db: makeQueueDb([[installedViewer]]).db, redis: () => null });
    const patchForbidRes = await patchForbidApp.request("/api/plugins/studio/config", {
      method: "PATCH",
      headers: { authorization: `Bearer ${viewerJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ config: { use_server_default: true } }),
    });
    expect(patchForbidRes.status).toBe(403);

    // 5) Defense in depth: resolveStudioConnection refuses viewer with persisted use_server_default=true -> 403
    const downgradedViewer = makeUser({
      id: VIEWER_ID,
      role: "viewer",
      pluginSettings: { studio: { installed: true, enabled: true, config: { use_server_default: true } } },
    });
    expect(() => resolveStudioConnection(multiSettings, downgradedViewer)).toThrow(/仅管理员/);

    const studioPresetApp = createApp({ settings: multiSettings, db: makeQueueDb([[downgradedViewer]]).db, redis: () => null });
    const studioPresetRes = await studioPresetApp.request("/api/studio/presets", {
      headers: { authorization: `Bearer ${viewerJwt}` },
    });
    expect(studioPresetRes.status).toBe(403);

    // 6) Owner in multi-user mode & viewer in embedded standalone personal mode both succeed
    const ownerWithDefault = makeUser({
      id: OWNER_ID,
      role: "owner",
      pluginSettings: { studio: { installed: true, enabled: true, config: { use_server_default: true } } },
    });
    expect(resolveStudioConnection(multiSettings, ownerWithDefault)).toEqual([
      "http://filmkit.internal:8765",
      "managed-studio-secret-token",
    ]);
    expect(resolveStudioConnection(standaloneSettings, downgradedViewer)).toEqual([
      "http://filmkit.internal:8765",
      "managed-studio-secret-token",
    ]);

    // 7) DELETE /api/plugins/studio invalidates auth L1 user cache immediately
    const ownerWithStudio = makeUser({
      id: OWNER_ID,
      role: "owner",
      pluginSettings: { studio: { installed: true, enabled: true, config: { use_server_default: true } } },
    });
    const ownerAfterDelete = makeUser({ id: OWNER_ID, role: "owner", pluginSettings: {} });
    const delDb = makeQueueDb([[ownerWithStudio], [ownerAfterDelete]]);
    const delApp = createApp({ settings: multiSettings, db: delDb.db, redis: () => null });
    // Prime L1 user cache via GET /api/plugins
    const beforeDel = await delApp.request("/api/plugins", { headers: { authorization: `Bearer ${ownerJwt}` } });
    expect(((await beforeDel.json()) as { plugins: { id: string; installed: boolean }[] }).plugins[0]!.installed).toBe(true);
    // DELETE uninstalls and invalidates cache
    const delRes = await delApp.request("/api/plugins/studio", { method: "DELETE", headers: { authorization: `Bearer ${ownerJwt}` } });
    expect(delRes.status).toBe(200);
    // Next GET /api/plugins must NOT hit stale cached user with studio still installed
    const afterDel = await delApp.request("/api/plugins", { headers: { authorization: `Bearer ${ownerJwt}` } });
    expect(((await afterDel.json()) as { plugins: { id: string; installed: boolean }[] }).plugins[0]!.installed).toBe(false);
  });

  it("GET /api/studio/assets always sets X-Content-Type-Options: nosniff and adds sandbox CSP for HTML/SVG/XML/JS", async () => {
    const settings = makeSettings();
    const owner = makeUser({
      pluginSettings: { studio: { installed: true, enabled: true, config: { use_server_default: true } } },
    });
    const jwt = await createAccessToken(owner.id, owner.role, SECRET, 60);

    const cases: Array<{ contentType: string; expectSandbox: boolean }> = [
      { contentType: "text/html; charset=utf-8", expectSandbox: true },
      { contentType: "image/svg+xml", expectSandbox: true },
      { contentType: "application/javascript", expectSandbox: true },
      { contentType: "application/xml", expectSandbox: true },
      { contentType: "image/png", expectSandbox: false },
    ];

    for (const tc of cases) {
      vi.spyOn(safeFetchMod, "safeFetch").mockResolvedValueOnce(
        new Response(new Uint8Array([60, 115, 118, 103, 62]), {
          status: 200,
          headers: { "content-type": tc.contentType },
        }),
      );
      const app = createApp({ settings, db: makeQueueDb([[owner]]).db, redis: () => null });
      const res = await app.request("/api/studio/assets?path=clip/demo.asset", {
        headers: { authorization: `Bearer ${jwt}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      if (tc.expectSandbox) {
        expect(res.headers.get("content-security-policy")).toBe(
          "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'",
        );
      } else {
        expect(res.headers.get("content-security-policy")).toBeNull();
      }
    }
  });
});

// ============================================================================
// 4. Device WS task_id ownership verification & saveFinishedTask SQL guard
// ============================================================================
describe("4. Device WebSocket task_id ownership enforcement & saveFinishedTask guard", () => {
  it("blocks cross-tenant spoofed task_progress/task_chunk/agent_event/task_finished/term_exit while allowing owned tasks with L1 positive cache (no negative caching)", async () => {
    const settings = makeSettings();
    const machineA = {
      id: MACHINE_A_ID,
      name: "Mac-A",
      collectorTokenHash: "dev-hash-a",
      collectorVersion: "1.0.268",
      userId: OWNER_ID,
      lastHeartbeat: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      remoteExecKey: "exec-key-a",
      profileTargets: [],
      profileTargetsOff: [],
      profileStatus: {},
      skillStatus: {},
      collectStatus: {},
      mergedInto: null,
      isArchived: false,
      archivedAt: null,
    };

    const taskMap = new Map<string, { id: string; deviceId: string; machineId: string; userId: string; status: string; action: string; payload: Record<string, unknown>; events: unknown[]; stdout: string | null; stderr: string | null; sessionId: string | null }>([
      [
        TASK_A_ID,
        {
          id: TASK_A_ID,
          deviceId: "dev-hash-a",
          machineId: MACHINE_A_ID,
          userId: OWNER_ID,
          status: "running",
          action: "agent",
          payload: {},
          events: [],
          stdout: null,
          stderr: null,
          sessionId: null,
        },
      ],
      [
        TASK_B_ID,
        {
          id: TASK_B_ID,
          deviceId: "dev-hash-b",
          machineId: MACHINE_B_ID,
          userId: VIEWER_ID,
          status: "running",
          action: "agent",
          payload: {},
          events: [],
          stdout: null,
          stderr: null,
          sessionId: null,
        },
      ],
    ]);

    let taskOwnershipSelectCount = 0;
    const updatedTaskIds: string[] = [];
    const ownerUser = makeUser({ id: OWNER_ID, role: "viewer", collectorToken: "col-a" });
    let authSelectStep = 0;

    const db = {
      select: (cols?: Record<string, unknown>) => {
        let whereParams: unknown[] = [];
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (expr: unknown) => {
            whereParams = compileSql(expr).params;
            return chain;
          },
          orderBy: () => chain,
          limit: () => chain,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            if (authSelectStep === 0) {
              authSelectStep += 1;
              return Promise.resolve([ownerUser]).then(res, rej);
            }
            if (authSelectStep === 1) {
              authSelectStep += 1;
              return Promise.resolve([machineA]).then(res, rej);
            }
            if (cols && "deviceId" in cols && "machineId" in cols && !("status" in cols)) {
              taskOwnershipSelectCount += 1;
            }
            const requestedUuid = whereParams.find((p) => typeof p === "string" && p.length === 36) as string | undefined;
            const row = requestedUuid ? taskMap.get(requestedUuid) : undefined;
            return Promise.resolve(row ? [row] : []).then(res, rej);
          },
        };
        return chain;
      },
      update: () => ({
        set: () => ({
          where: (expr: unknown) => {
            const params = compileSql(expr).params;
            const tid = params.find((p) => typeof p === "string" && (p === TASK_A_ID || p === TASK_B_ID)) as string | undefined;
            if (tid) updatedTaskIds.push(tid);
            return Promise.resolve([]);
          },
        }),
      }),
    } as unknown as Db;

    const pushProgressSpy = vi.spyOn(wsManager, "pushProgress").mockImplementation(() => undefined);
    const pushChunkSpy = vi.spyOn(wsManager, "pushChunk").mockImplementation(() => undefined);
    const pushEventSpy = vi.spyOn(wsManager, "pushEvent").mockImplementation(() => undefined);
    const pushFinishedSpy = vi.spyOn(wsManager, "pushFinished").mockImplementation(() => undefined);
    vi.spyOn(wsManager, "isWatched").mockResolvedValue(true);

    const fakeWs = new FakeDeviceWs();
    await handleDeviceWsConnection(
      fakeWs as unknown as WebSocket,
      "dev-hash-a",
      "/api/tasks/ws/dev-hash-a?token=col-a&key=exec-key-a",
      {},
      { settings, db, redis: () => null },
    );

    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10));
    };

    // 1) Spoofed frames targeting Device B's task, foreign term_id, and foreign gitrpc_id MUST all be rejected
    fakeWs.emit("message", JSON.stringify({ type: "task_progress", task_id: TASK_B_ID, status: "running" }));
    fakeWs.emit("message", JSON.stringify({ type: "task_chunk", task_id: TASK_B_ID, stream: "stdout", text: "spoofed", seq: 1 }));
    fakeWs.emit("message", JSON.stringify({ type: "agent_event", task_id: TASK_B_ID, event: { kind: "tool", name: "evil" } }));
    fakeWs.emit("message", JSON.stringify({ type: "task_finished", task_id: TASK_B_ID, status: "failed", error: "hijacked" }));
    fakeWs.emit("message", JSON.stringify({ type: "term_exit", term_id: "term-foreign123456", exit_code: 0 }));
    fakeWs.emit("message", JSON.stringify({ type: "task_finished", task_id: "gitrpc-foreign123", status: "succeeded", stdout: "spoof" }));
    await flushMicrotasks();

    expect(pushProgressSpy).not.toHaveBeenCalled();
    expect(pushChunkSpy).not.toHaveBeenCalled();
    expect(pushEventSpy).not.toHaveBeenCalled();
    expect(pushFinishedSpy).not.toHaveBeenCalled();
    expect(updatedTaskIds).not.toContain(TASK_B_ID);
    expect(diagEvents.some((e) => e.key === "tasks.ws.unauthorizedTask")).toBe(true);

    // 1b) Ephemeral term_open & gitrpc task_dispatch sent over THIS WS are authorized for this device
    fakeWs.send(JSON.stringify({ type: "term_open", req_id: "r1", term_id: "term-owned123456" }));
    fakeWs.send(JSON.stringify({ type: "task_dispatch", task: { id: "gitrpc-owned123456", action: "shell" } }));
    fakeWs.emit("message", JSON.stringify({ type: "term_exit", term_id: "term-owned123456", exit_code: 0 }));
    fakeWs.emit("message", JSON.stringify({ type: "task_finished", task_id: "gitrpc-owned123456", status: "succeeded", stdout: "ok" }));
    await flushMicrotasks();
    expect(pushEventSpy).toHaveBeenCalledWith("term-owned123456", { kind: "term_exit", exit_code: 0 });
    expect(pushFinishedSpy).toHaveBeenCalledWith(
      "gitrpc-owned123456",
      expect.objectContaining({ status: "succeeded", stdout: "ok" }),
    );

    // 2) Legitimate frames for Device A's own task succeed; repeated chunks hit L1 positive cache (only 1 ownership SELECT!)
    const selectsBeforeOwned = taskOwnershipSelectCount;
    fakeWs.emit("message", JSON.stringify({ type: "task_progress", task_id: TASK_A_ID, status: "running" }));
    await flushMicrotasks();
    for (let i = 1; i <= 5; i++) {
      fakeWs.emit("message", JSON.stringify({ type: "task_chunk", task_id: TASK_A_ID, stream: "stdout", text: `c${i}`, seq: i }));
    }
    fakeWs.emit("message", JSON.stringify({ type: "agent_event", task_id: TASK_A_ID, event: { kind: "thinking", text: "ok" } }));
    await flushMicrotasks();
    expect(pushProgressSpy).toHaveBeenCalledWith(TASK_A_ID, "running");
    expect(pushChunkSpy).toHaveBeenCalledTimes(5);
    expect(pushEventSpy).toHaveBeenCalledWith(TASK_A_ID, { kind: "thinking", text: "ok" });
    expect(taskOwnershipSelectCount - selectsBeforeOwned).toBe(1);

    // 3) Negative lookup (unknown UUID) is NEVER cached: once inserted for Device A, next chunk succeeds immediately
    const lateTaskId = "88888888-8888-4888-8888-888888888888";
    fakeWs.emit("message", JSON.stringify({ type: "task_chunk", task_id: lateTaskId, stream: "stdout", text: "early", seq: 1 }));
    await flushMicrotasks();
    expect(pushChunkSpy).toHaveBeenCalledTimes(5); // still rejected

    taskMap.set(lateTaskId, {
      id: lateTaskId,
      deviceId: "dev-hash-a",
      machineId: MACHINE_A_ID,
      userId: OWNER_ID,
      status: "running",
      action: "agent",
      payload: {},
      events: [],
      stdout: null,
      stderr: null,
      sessionId: null,
    });
    fakeWs.emit("message", JSON.stringify({ type: "task_chunk", task_id: lateTaskId, stream: "stdout", text: "now-valid", seq: 2 }));
    await flushMicrotasks();
    expect(pushChunkSpy).toHaveBeenCalledTimes(6);

    // 4) Direct saveFinishedTask with ownerMachine enforces ownership in query & UPDATE and logs diag on hijack
    const spoofDb = makeQueueDb([
      [
        {
          id: TASK_B_ID,
          deviceId: "dev-hash-b",
          machineId: MACHINE_B_ID,
          userId: VIEWER_ID,
          status: "running",
          action: "agent",
          payload: {},
          events: [],
          stdout: null,
          stderr: null,
          sessionId: null,
        },
      ],
    ]);
    const savedSpoof = await saveFinishedTask(
      spoofDb.db,
      TASK_B_ID,
      { status: "succeeded", stdout: "forged" },
      { ownerMachine: machineA },
    );
    expect(savedSpoof).toBe(false);
    expect(spoofDb.captured.updates).toHaveLength(0);
    expect(spoofDb.captured.wheres[0]?.sql).toContain("machine_id");
    expect(diagEvents.some((e) => e.key === "tasks.saveFinishedTask.unauthorized")).toBe(true);

    fakeWs.close(1000);
    await flushMicrotasks();
  });
});

// ============================================================================
// 5. SCIM deactivation token_version bump, OIDC FIRST_USER_LOCK_KEY & app.ts security headers
// ============================================================================
describe("5. SCIM token_version revocation, OIDC first-user advisory lock & app.ts default security headers", () => {
  it("SCIM deactivation bumps token_version and invalidates user cache so pre-deactivation JWT cannot resurrect after reactivation", async () => {
    const settings = makeSettings();
    const viewer = makeUser({ id: VIEWER_ID, email: "emp@corp.example.com", role: "viewer", status: "active", tokenVersion: 1 });
    const oldJwt = await createAccessToken(viewer.id, viewer.role, SECRET, 60, "HS256", { tokenVersion: 1 });

    // 1) Deactivate via SCIM PATCH active=false
    const scimDb = makeQueueDb(
      [[viewer]], // loadScimUser
      [],
      [[{ ...viewer, status: "disabled" }], [{ tokenVersion: 2 }]],
    );

    const app = createApp({ settings, db: scimDb.db, redis: () => null });
    const res = await app.request(`/api/scim/v2/Users/${viewer.id}`, {
      method: "PATCH",
      headers: { authorization: "Bearer scim-secret-token", "content-type": "application/scim+json" },
      body: JSON.stringify({ Operations: [{ op: "replace", path: "active", value: false }] }),
    });
    expect(res.status).toBe(200);
    // Verify token_version increment update was issued
    expect(scimDb.captured.updates.some((u) => "tokenVersion" in u.set)).toBe(true);

    // 2) Even if the user is later reactivated (status="active", tokenVersion=2), old tv=1 JWT is rejected with 401
    const reactivatedViewer = { ...viewer, status: "active", tokenVersion: 2 };
    const authApp = createApp({ settings, db: makeQueueDb([[reactivatedViewer]]).db, redis: () => null });
    const probe = await authApp.request("/api/plugins", {
      headers: { authorization: `Bearer ${oldJwt}` },
    });
    expect(probe.status).toBe(401);
  });

  it("resolveSsoUser acquires pg_advisory_xact_lock(FIRST_USER_LOCK_KEY) inside a transaction when auto-creating the first owner", async () => {
    const settings = makeSettings();
    const { db, captured } = makeQueueDb([
      [], // by oidcSubject -> miss
      [], // by email -> miss (outside tx)
      [], // by oidcSubject -> miss (inside tx)
      [], // by email -> miss (inside tx)
      [], // anyUser -> empty -> first user becomes owner!
    ]);

    const [created, err] = await resolveSsoUser(db, settings, {
      sub: "oidc-sub-first",
      email: "first@corp.example.com",
      email_verified: true,
      name: "First Owner",
    });
    expect(err).toBeNull();
    expect(created?.role).toBe("owner");
    expect(captured.txStarted).toBe(1);
    expect(captured.txCommitted).toBe(1);
    expect(
      captured.executes.some(
        (q) => q.sql.includes("pg_advisory_xact_lock") && q.params.includes(FIRST_USER_LOCK_KEY),
      ),
    ).toBe(true);
  });

  it("app.ts middleware applies default security headers to all responses without overwriting route-specific overrides", async () => {
    const settings = makeSettings({ MEMENTO_REDIS_URL: "none" });
    const app = createApp({ settings, db: makeQueueDb([]).db, redis: () => null });

    // Normal JSON response (/health)
    const okRes = await app.request("/health");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(okRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");

    // 404 response
    const notFoundRes = await app.request("/api/does-not-exist-capstone");
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(notFoundRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(notFoundRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");

    // Custom route override must NOT be overwritten (registered before first request builds SmartRouter)
    const customApp = createApp({ settings, db: makeQueueDb([]).db, redis: () => null });
    customApp.get("/api/test-custom-sec-headers", (c) => {
      c.header("x-frame-options", "DENY");
      c.header("referrer-policy", "no-referrer");
      return c.json({ ok: true });
    });
    const customRes = await customApp.request("/api/test-custom-sec-headers");
    expect(customRes.status).toBe(200);
    expect(customRes.headers.get("x-frame-options")).toBe("DENY");
    expect(customRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(customRes.headers.get("x-content-type-options")).toBe("nosniff");
  });
});
