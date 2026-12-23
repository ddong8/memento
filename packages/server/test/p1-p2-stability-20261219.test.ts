// Comprehensive unit tests for Backend P1 & P2 Stability, Database Alignment,
// Multi-Replica Consistency, Observability & Architecture Decomposition (2026-12-19).
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Redis from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import {
  cacheDeletePrefix,
  cacheGet,
  cacheSet,
  getLocalPrefixEpoch,
  handleBustMessage,
  l1ClearForTests,
  l1Get,
  l1Set,
} from "../src/cache";
import { clientIp, isTrustedProxyIp } from "../src/client-ip";
import { buildDefaultCorsOriginRegex, loadSettings, type Settings } from "../src/config";
import { buildDbConnectionParams, type Db } from "../src/db/client";
import { IDEMPOTENT_INDEXES, REDUNDANT_INDEX_DROPS } from "../src/db/migrate";
import { isServerDraining, setServerDraining } from "../src/routes/health";
import { signBlueprintContent } from "../src/routes/profile";
import { replaceConversationTurnsTx, TURNS_STORAGE_TABLE } from "../src/services/ask-store";
import { Cluster, cluster, SharedDict } from "../src/services/cluster";
import { getBackfillStatus, setBackfillStatus } from "../src/services/dreaming-service";
import { formatPrometheusMetrics, metrics } from "../src/services/metrics";
import {
  getAllScenarios,
  handleScenarioCacheBustMessage,
  invalidateScenarioCache,
  registerScenario,
  SCENARIO_CACHE_BUST_CHANNEL,
  unregisterScenario,
} from "../src/services/mind-resonance-service";
import { updateUserNotifySettings } from "../src/services/notify";
import { extractUpgradeIp } from "../src/services/relay-tunnel";
import { isScheduledTaskRunnerActive, startScheduledTaskRunner, stopScheduledTaskRunner } from "../src/services/scheduled-tasks";
import { SCHEDULED_JOBS } from "../src/services/scheduler";
import { syncConversation } from "../src/services/session-timeline";
import * as storage from "../src/services/storage";

const SECRET = "p1-p2-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "test-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeUser(over: Partial<{ id: string; role: string; status: string; collectorToken: string }> = {}) {
  return {
    id: over.id ?? USER_ID,
    email: "tester@example.com",
    name: "Tester",
    role: over.role ?? "owner",
    status: over.status ?? "active",
    hashedPassword: "x",
    collectorToken: over.collectorToken ?? "col-tok-123",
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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function makeQueueDb(queues: unknown[][]): Db {
  let idx = 0;
  const next = () => queues[idx++] ?? [];
  const makeChain = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      leftJoin: () => chain,
      innerJoin: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(next()),
      returning: () => Promise.resolve(next()),
      for: () => chain,
      set: () => chain,
      values: () => chain,
      onConflictDoNothing: () => Promise.resolve(next()),
      onConflictDoUpdate: () => Promise.resolve(next()),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(next()).then(res, rej),
    };
    return chain;
  };
  return {
    select: () => makeChain(),
    insert: () => makeChain(),
    update: () => makeChain(),
    delete: () => makeChain(),
    execute: () => Promise.resolve(next()),
    transaction: async (fn: (tx: Db) => Promise<unknown>) => fn(makeQueueDb(queues.slice(idx))),
  } as unknown as Db;
}

class MockEpochRedis {
  kv = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  published: Array<{ ch: string; msg: string }> = [];
  smembersCalls = 0;
  saddCalls = 0;
  scanCalls = 0;
  incrCalls = 0;

  async get(k: string): Promise<string | null> {
    return this.kv.get(k) ?? null;
  }
  async mget(...keys: string[]): Promise<Array<string | null>> {
    return keys.map((k) => this.kv.get(k) ?? null);
  }
  async set(k: string, v: string): Promise<"OK"> {
    this.kv.set(k, v);
    return "OK";
  }
  async incr(k: string): Promise<number> {
    this.incrCalls++;
    const next = (Number(this.kv.get(k) ?? 0) || 0) + 1;
    this.kv.set(k, String(next));
    return next;
  }
  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) if (this.kv.delete(k)) n++;
    return n;
  }
  async expire(): Promise<number> {
    return 1;
  }
  async publish(ch: string, msg: string): Promise<number> {
    this.published.push({ ch, msg });
    return 1;
  }
  async sadd(): Promise<number> {
    this.saddCalls++;
    return 0;
  }
  async smembers(): Promise<string[]> {
    this.smembersCalls++;
    return [];
  }
  async scan(): Promise<[string, string[]]> {
    this.scanCalls++;
    return ["0", []];
  }
  async hset(key: string, mapping: Record<string, string>): Promise<number> {
    let h = this.hashes.get(key);
    if (!h) {
      h = new Map();
      this.hashes.set(key, h);
    }
    for (const [f, v] of Object.entries(mapping)) h.set(f, v);
    return Object.keys(mapping).length;
  }
  async hdel(key: string, ...fields: string[]): Promise<number> {
    const h = this.hashes.get(key);
    if (!h) return 0;
    let n = 0;
    for (const f of fields) if (h.delete(f)) n++;
    return n;
  }
  async hgetall(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async zadd(key: string, ...args: (string | number)[]): Promise<number> {
    let z = this.zsets.get(key);
    if (!z) {
      z = new Map();
      this.zsets.set(key, z);
    }
    let added = 0;
    for (let i = 0; i < args.length; i += 2) {
      const score = Number(args[i]);
      const member = String(args[i + 1]);
      if (!z.has(member)) added++;
      z.set(member, score);
    }
    return added;
  }
  async zrem(key: string, ...members: string[]): Promise<number> {
    const z = this.zsets.get(key);
    if (!z) return 0;
    let n = 0;
    for (const m of members) if (z.delete(m)) n++;
    return n;
  }
  async zcard(key: string): Promise<number> {
    return this.zsets.get(key)?.size ?? 0;
  }
  async zrangebyscore(key: string, _min: string | number, max: string | number, _lim?: string, _off?: number, count?: number): Promise<string[]> {
    const z = this.zsets.get(key);
    if (!z) return [];
    const maxNum = Number(max);
    const items = [...z.entries()]
      .filter(([, score]) => score <= maxNum)
      .sort((a, b) => a[1] - b[1])
      .map(([m]) => m);
    return typeof count === "number" ? items.slice(0, count) : items;
  }
  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    const z = this.zsets.get(key);
    if (!z) return [];
    const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
    return sorted.slice(start, stop + 1);
  }
  pipeline() {
    const ops: Array<() => Promise<unknown>> = [];
    const p = {
      hset: (k: string, m: Record<string, string>) => {
        ops.push(() => this.hset(k, m));
        return p;
      },
      hdel: (k: string, ...f: string[]) => {
        ops.push(() => this.hdel(k, ...f));
        return p;
      },
      zadd: (k: string, ...a: (string | number)[]) => {
        ops.push(() => this.zadd(k, ...a));
        return p;
      },
      zrem: (k: string, ...m: string[]) => {
        ops.push(() => this.zrem(k, ...m));
        return p;
      },
      expire: () => {
        ops.push(() => this.expire());
        return p;
      },
      exec: async () => {
        const out: Array<[null, unknown]> = [];
        for (const fn of ops) out.push([null, await fn()]);
        return out;
      },
    };
    return p;
  }
}

afterEach(async () => {
  setServerDraining(false);
  l1ClearForTests();
  metrics.resetForTests();
  await stopScheduledTaskRunner();
  vi.restoreAllMocks();
});

// ============================================================================
// 1. Blueprint OTA Strong Verification Alignment (SHA-256 + Ed25519)
// ============================================================================
describe("1. Blueprint OTA strong integrity & Ed25519 signature alignment", () => {
  it("GET /api/profile/blueprint-generator emits X-Blueprint-SHA256, JSON sha256, and Ed25519 signature when configured", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const settings = makeSettings({ MEMENTO_BLUEPRINT_SIGNING_KEY: privPem });
    const owner = makeUser({ collectorToken: "col-bp-verify" });
    const app = createApp({ settings, db: makeQueueDb([[owner]]), redis: () => null });

    const res = await app.request("/api/profile/blueprint-generator", {
      headers: {
        "x-collector-token": "col-bp-verify",
        "x-collector-version": "1.0.218",
      },
    });
    expect(res.status).toBe(200);
    const hdrSha = res.headers.get("x-blueprint-sha256");
    const hdrSig = res.headers.get("x-blueprint-signature");
    const body = (await res.json()) as {
      version: number;
      hash: string;
      sha256: string;
      signature?: string;
      content: string;
    };

    const expectedSha = createHash("sha256").update(body.content, "utf8").digest("hex");
    expect(hdrSha).toBe(expectedSha);
    expect(body.sha256).toBe(expectedSha);
    expect(body.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(body.hash).toBe(expectedSha.slice(0, 16));
    expect(hdrSig).toBeTruthy();
    expect(body.signature).toBe(hdrSig);

    // End-to-end verify Ed25519 signature exactly as Daemon's applyRemoteBlueprintScript does
    const sigBytes = Buffer.from(body.signature!, "base64");
    expect(sigBytes.length).toBe(64);
    expect(verify(null, Buffer.from(body.content, "utf8"), pubPem, sigBytes)).toBe(true);
    expect(verify(null, Buffer.from(`${body.content}\n// tampered`, "utf8"), pubPem, sigBytes)).toBe(false);
    expect(signBlueprintContent("hello", "")).toBeNull();
  });
});

// ============================================================================
// 2. P1-2 Multi-Replica Consistency & Redis Hazards
// ============================================================================
describe("2. P1-2 Multi-replica consistency, Redis fail-closed locks, O(1) cache epochs & concurrency", () => {
  it("cluster.tryLock/mutex/holdLease fail CLOSED when Redis is configured and errors out (no split-brain)", async () => {
    const cl = new Cluster("pod-split-test");
    const flakyRedis = {
      set: vi.fn(async () => {
        throw new Error("ECONNRESET");
      }),
      eval: vi.fn(async () => {
        throw new Error("ECONNRESET");
      }),
    } as unknown as Redis;
    (cl as unknown as { cmd: Redis; available: boolean; redisConfigured: boolean }).cmd = flakyRedis;
    (cl as unknown as { available: boolean }).available = true;
    (cl as unknown as { redisConfigured: boolean }).redisConfigured = true;

    expect(await cl.tryLock("nightly-job", 60)).toBeNull();
    expect(await cl.mutex("nightly-job", 60)).toBeNull();
    expect(await cl.holdLease("pulse", 60)).toBe(false);

    // Also fail closed when available flips to false during a transient disconnect
    (cl as unknown as { available: boolean }).available = false;
    expect(await cl.tryLock("nightly-job", 60)).toBeNull();
    expect(await cl.mutex("nightly-job", 60)).toBeNull();
    expect(await cl.holdLease("pulse", 60)).toBe(false);
  });

  it("SharedDict bounds Redis Hash capacity and prunes expired fields via companion :ts ZSET", async () => {
    const mockR = new MockEpochRedis();
    const cl = new Cluster("pod-dict-prune");
    (cl as unknown as { cmd: Redis; available: boolean }).cmd = mockR as unknown as Redis;
    (cl as unknown as { available: boolean }).available = true;

    const dict = new SharedDict<number>(cl, "quotas_test", 10, 3); // 10s TTL, max 3 entries
    const t0 = 1_700_000_000_000;
    dict.set(["d1"], 1, t0);
    dict.set(["d2"], 2, t0 + 1000);
    dict.set(["d3"], 3, t0 + 2000);
    dict.set(["d4"], 4, t0 + 3000);
    await cl.flush();

    expect(dict.data.size).toBe(3);
    expect(dict.data.has("d1")).toBe(false);
    const hashMap = mockR.hashes.get("memento:cl:dict:quotas_test")!;
    expect(hashMap.size).toBeLessThanOrEqual(3);
    expect(hashMap.has("d1")).toBe(false);
    expect(hashMap.has("d4")).toBe(true);

    // Advance past 10s TTL and prune expired fields from Redis Hash
    const removed = await dict.pruneRedis(mockR as unknown as Redis, t0 + 20_000);
    expect(removed).toBe(3);
    expect(hashMap.size).toBe(0);
  });

  it("cache.ts uses O(1) prefix epochs without SMEMBERS/SADD/SCAN and syncs peer epochs via handleBustMessage", async () => {
    const r = new MockEpochRedis();
    const redis = r as unknown as Redis;

    await cacheSet(redis, "project:conv:v2:u1:p1:50:0", { ok: 1 }, 60);
    await cacheSet(redis, "project:conv:v2:u1:p2:50:0", { ok: 2 }, 60);
    await cacheSet(redis, "project:conv:v2:u2:p1:50:0", { ok: 3 }, 60);
    expect(r.saddCalls).toBe(0);

    // Narrow prefix bust only invalidates p1 under u1
    await cacheDeletePrefix(redis, "project:conv:v2:u1:p1:");
    expect(r.smembersCalls).toBe(0);
    expect(r.scanCalls).toBe(0);
    expect(r.incrCalls).toBe(1);
    expect(await cacheGet(redis, "project:conv:v2:u1:p1:50:0")).toBeNull();
    expect(await cacheGet(redis, "project:conv:v2:u1:p2:50:0")).toEqual({ ok: 2 });
    expect(await cacheGet(redis, "project:conv:v2:u2:p1:50:0")).toEqual({ ok: 3 });

    // Broader prefix bust invalidates all entries under project:conv:v2:
    await cacheDeletePrefix(redis, "project:conv:v2:");
    expect(await cacheGet(redis, "project:conv:v2:u1:p2:50:0")).toBeNull();
    expect(await cacheGet(redis, "project:conv:v2:u2:p1:50:0")).toBeNull();

    // Peer replica bust via pub/sub drops L1 and advances local epoch
    l1Set("todos:u9:open", ["item"], 15);
    expect(l1Get("todos:u9:open")).toEqual(["item"]);
    const applied = handleBustMessage(
      JSON.stringify({ prefix: "todos:u9:", epochPrefix: "todos:u9", epoch: 7, origin: "peer-pod-xyz" }),
    );
    expect(applied).toBe(true);
    expect(l1Get("todos:u9:open")).toBeUndefined();
    expect(getLocalPrefixEpoch("todos:u9:")).toBe(7);
  });

  it("mind-resonance-service broadcasts register/unregister/invalidate over cluster channel and applies peer busts", () => {
    const pubSpy = vi.spyOn(cluster, "publish").mockImplementation(() => {});
    const uid = "33333333-3333-4333-8333-333333333333";

    registerScenario(
      { id: "scen_cluster_test", name: "Cluster Sync", keywords: ["sync"], mindset: "keep replicas aligned" },
      { userId: uid },
    );
    expect(pubSpy).toHaveBeenCalledWith(
      SCENARIO_CACHE_BUST_CHANNEL,
      expect.objectContaining({ action: "register", userId: uid }),
    );
    expect(getAllScenarios(uid).some((s) => s.id === "scen_cluster_test")).toBe(true);

    // Peer replica receives unregister message
    handleScenarioCacheBustMessage({
      origin: "other-replica",
      action: "unregister",
      userId: uid,
      scenarioId: "scen_cluster_test",
    });
    expect(getAllScenarios(uid).some((s) => s.id === "scen_cluster_test")).toBe(false);

    // Peer replica receives register, then local invalidate broadcasts
    handleScenarioCacheBustMessage({
      origin: "other-replica",
      action: "register",
      userId: uid,
      scenario: { id: "scen_from_peer", name: "From Peer", keywords: ["peer"], mindset: "ok" },
    });
    expect(getAllScenarios(uid).some((s) => s.id === "scen_from_peer")).toBe(true);

    invalidateScenarioCache(uid);
    expect(pubSpy).toHaveBeenCalledWith(
      SCENARIO_CACHE_BUST_CHANNEL,
      expect.objectContaining({ action: "invalidate", userId: uid }),
    );
    expect(getAllScenarios(uid).some((s) => s.id === "scen_from_peer")).toBe(false);
    unregisterScenario("scen_cluster_test", uid, { broadcast: false });
  });

  it("dreaming-service getBackfillStatus self-heals zombie running state past lease timeout without active lock", async () => {
    const uid = "44444444-4444-4444-8444-444444444444";
    const tStart = Date.parse("2026-12-19T00:00:00.000Z");
    setBackfillStatus(uid, { status: "running", current: 1, total: 10, started_at: new Date(tStart).toISOString(), updated_at: new Date(tStart).toISOString() });

    // Within lease -> still running
    const alive = await getBackfillStatus(uid, { nowMs: tStart + 60_000, leaseTimeoutMs: 10 * 60_000 });
    expect(alive.status).toBe("running");

    // Past lease timeout with no active lock -> self-healed to error (stale=true)
    const healed = await getBackfillStatus(uid, { nowMs: tStart + 20 * 60_000, leaseTimeoutMs: 10 * 60_000 });
    expect(healed.status).toBe("error");
    expect(healed.stale).toBe(true);
    expect(String(healed.error)).toContain("租约");
  });

  it("updateUserNotifySettings uses transaction + FOR UPDATE + atomic JSONB merge/unset so concurrent updates never clobber", async () => {
    let lockCalls = 0;
    let txCalls = 0;
    let stored: Record<string, unknown> = { bark_url: "https://api.day.app/old", notify_risky: true };
    const setSqls: unknown[] = [];

    const txDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: (mode: string) => {
              if (mode === "update") lockCalls++;
              return { limit: async () => [{ notifySettings: { ...stored } }] };
            },
          }),
        }),
      }),
      update: () => ({
        set: (vals: { notifySettings?: unknown }) => {
          setSqls.push(vals.notifySettings);
          return { where: async () => [] };
        },
      }),
    };
    const db = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        txCalls++;
        return fn(txDb);
      },
    } as unknown as Db;

    const r1 = await updateUserNotifySettings(db, USER_ID, () => ({ set: { device_tokens: ["tok-1"] } }));
    stored = r1!;
    const r2 = await updateUserNotifySettings(db, USER_ID, () => ({ set: { recent_notifications: [{ id: "n1" }] }, unset: ["bark_url"] }));

    expect(txCalls).toBe(2);
    expect(lockCalls).toBe(2);
    expect(setSqls).toHaveLength(2);
    expect(r2).toMatchObject({
      notify_risky: true,
      device_tokens: ["tok-1"],
      recent_notifications: [{ id: "n1" }],
    });
    expect("bark_url" in r2!).toBe(false);
  });

  it("scheduled-tasks & main.ts strictly gate periodic timers behind enableScheduler", async () => {
    const db = makeQueueDb([]);
    startScheduledTaskRunner(db, { remoteExec: true, enableScheduler: false });
    expect(isScheduledTaskRunnerActive()).toBe(false);

    const mainSrc = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
    const gatedBlock = mainSrc.slice(mainSrc.indexOf("if (settings.enableScheduler)"));
    expect(gatedBlock).toContain("startScheduledTaskRunner(");
    expect(gatedBlock).toContain("startDynamicScenarioReloader(");
    expect(gatedBlock).toContain("scheduler.start(");
    expect(gatedBlock).toContain("startProactivePulse(");
    expect(gatedBlock).toContain("startPlanRunner(");
  });
});

// ============================================================================
// 3. P1-3 Schema Index Drift Guard, Pool Timeouts, Storage/Timeline, Pagination, CORS & Proxy IP
// ============================================================================
describe("3. P1-3 Schema 21-index alignment, pool timeouts, pagination, CORS & proxy IP hardening", () => {
  it("100% of IDEMPOTENT_INDEXES exist in db/schema.sql, 0% of REDUNDANT_INDEX_DROPS exist, and pg_trgm is declared", async () => {
    const schemaSql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toMatch(/CREATE EXTENSION IF NOT EXISTS pg_trgm\b/i);

    const missing: string[] = [];
    for (const stmt of IDEMPOTENT_INDEXES) {
      const m = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)/i.exec(stmt);
      expect(m?.[1]).toBeTruthy();
      const idxName = m![1]!;
      const re = new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+${idxName}\\b`, "i");
      if (!re.test(schemaSql)) missing.push(idxName);
    }
    expect(missing).toEqual([]);

    const presentRedundant: string[] = [];
    for (const dropStmt of REDUNDANT_INDEX_DROPS) {
      const m = /DROP\s+INDEX\s+CONCURRENTLY\s+IF\s+EXISTS\s+([A-Za-z0-9_]+)/i.exec(dropStmt);
      expect(m?.[1]).toBeTruthy();
      const dropName = m![1]!;
      const re = new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+${dropName}\\b`, "i");
      if (re.test(schemaSql)) presentRedundant.push(dropName);
    }
    expect(presentRedundant).toEqual([]);
  });

  it("buildDbConnectionParams sets default 60000ms statement_timeout & idle_in_transaction_session_timeout with env override", () => {
    const defaults = buildDbConnectionParams();
    expect(defaults).toEqual({
      TimeZone: "UTC",
      statement_timeout: "60000",
      idle_in_transaction_session_timeout: "60000",
    });

    const custom = loadSettings({
      MEMENTO_DB_STATEMENT_TIMEOUT_MS: "15000",
      MEMENTO_DB_IDLE_TX_TIMEOUT_MS: "20000",
    });
    expect(custom.dbStatementTimeoutMs).toBe(15_000);
    expect(custom.dbIdleTxTimeoutMs).toBe(20_000);
    expect(
      buildDbConnectionParams({
        statementTimeoutMs: custom.dbStatementTimeoutMs,
        idleInTransactionTimeoutMs: custom.dbIdleTxTimeoutMs,
      }),
    ).toEqual({
      TimeZone: "UTC",
      statement_timeout: "15000",
      idle_in_transaction_session_timeout: "20000",
    });
  });

  it("cleanupConversationMedia avoids O(N) LIKE loop: skips shared images via storage_object_refs PK and batches unresolved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-p13-gc-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
      const urls = await Promise.all(
        [1, 2, 3, 4].map((i) =>
          storage.storeImageB64(settings, `data:image/png;base64,${Buffer.from(`img-batch-${i}`).toString("base64")}`),
        ),
      );
      const keys = urls.map((u) => storage.mediaKey(u.slice(storage.MEDIA_IMAGE_PREFIX.length)));
      const liveConvId = "55555555-5555-4555-8555-555555555555";
      let selectCount = 0;

      // Queue: (1) storage_object_refs finds keys[0] & keys[1] live in liveConvId;
      // (2) ask_conversations confirms liveConvId exists;
      // (3) ONE batched ask_conversation_turns check for keys[2] & keys[3] returns [];
      // (4) ONE batched legacy ask_conversations check returns [].
      const queues: unknown[][] = [
        [
          { objectKey: keys[0], refType: "conversation", refId: liveConvId },
          { objectKey: keys[1], refType: "conversation", refId: liveConvId },
        ],
        [{ id: liveConvId }],
        [],
        [],
      ];
      let qIdx = 0;
      const countingDb = {
        select: () => {
          selectCount++;
          const res = queues[qIdx++] ?? [];
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            limit: () => Promise.resolve(res),
          };
          return chain;
        },
        delete: () => ({ where: async () => [] }),
      } as unknown as Db;

      const removed = await storage.cleanupConversationMedia(
        settings,
        [{ role: "user", content: "4 images", images: urls }],
        USER_ID,
        { db: countingDb },
      );
      expect(removed).toBe(2);
      // Fixed 4 batched queries regardless of N images (NOT N full-table LIKE scans!)
      expect(selectCount).toBe(4);
      expect((await storage.getBytes(settings, keys[0]!))[0]).not.toBeNull();
      expect((await storage.getBytes(settings, keys[1]!))[0]).not.toBeNull();
      expect((await storage.getBytes(settings, keys[2]!))[0]).toBeNull();
      expect((await storage.getBytes(settings, keys[3]!))[0]).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("replaceConversationTurnsTx tail-diff mode writes ONLY newly appended rows without deleting or rewriting untouched prefix", async () => {
    const insertedIndices: number[] = [];
    let deleteCalls = 0;
    const mockTx = {
      delete: () => {
        deleteCalls++;
        return { where: async () => [] };
      },
      insert: () => ({
        values: (rows: Array<{ turnIndex: number }>) => {
          for (const r of rows) insertedIndices.push(r.turnIndex);
          return { onConflictDoUpdate: async () => [] };
        },
      }),
      update: () => ({ set: () => ({ where: async () => [] }) }),
    } as unknown as Db;

    const turns = Array.from({ length: 5 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn-${i}` }));
    await replaceConversationTurnsTx(mockTx, "conv-tail-1", turns, {}, {
      startIndex: 3,
      previousCount: 3,
      alreadyInTable: true,
    });
    expect(deleteCalls).toBe(0);
    expect(insertedIndices).toEqual([3, 4]);
  });

  it("syncConversation computes turn merge outside FOR UPDATE lock and writes only the new tail diff", async () => {
    const convId = "66666666-6666-4666-8666-666666666666";
    const docId = "77777777-7777-4777-8777-777777777777";
    const insertedIndices: number[] = [];
    let insideTx = false;
    let loadTurnsInsideTx = 0;

    const existingTurns = [
      { role: "user", content: "hello", line_number: 1, created_at: "2026-12-19T00:00:00.000Z" },
      { role: "assistant", content: "hi there", line_number: 2, created_at: "2026-12-19T00:00:01.000Z" },
    ];
    const docMsgs = [
      { lineNumber: 1, role: "user", messageType: "text", content: "hello", metadata: null, timestamp: "2026-12-19T00:00:00.000Z" },
      { lineNumber: 2, role: "assistant", messageType: "text", content: "hi there", metadata: null, timestamp: "2026-12-19T00:00:01.000Z" },
      { lineNumber: 3, role: "user", messageType: "text", content: "new question", metadata: null, timestamp: "2026-12-19T00:01:00.000Z" },
    ];
    const convMeta = {
      id: convId,
      title: "My Session",
      userId: USER_ID,
      config: { document_id: docId, _timeline_hash: "old-hash" },
      turnsStorage: TURNS_STORAGE_TABLE,
      messageCount: 2,
      updatedAt: "2026-12-19T00:00:01.000Z",
    };

    const outerSelectResults: unknown[][] = [
      [convMeta], // 1) conv metadata precheck
      [{ id: docId, title: "My Session", contentHash: "new-hash", toolId: "claude_code" }], // 2) doc metadata
      docMsgs, // 3) conversation_messages
      existingTurns.map((t) => ({ payload: t })), // 4) loadConversationTurns OUTSIDE lock!
    ];
    let outerIdx = 0;

    const makeTxDb = (): Db => {
      const txChain = (res: unknown[]) => {
        const c: Record<string, unknown> = {
          from: () => c,
          where: () => c,
          orderBy: () => {
            loadTurnsInsideTx++;
            return Promise.resolve(res);
          },
          for: () => c,
          limit: () => Promise.resolve(res),
        };
        return c;
      };
      return {
        select: () => txChain([convMeta]),
        delete: () => ({ where: async () => [] }),
        insert: () => ({
          values: (rows: Array<{ turnIndex: number }>) => {
            for (const r of rows) insertedIndices.push(r.turnIndex);
            return { onConflictDoUpdate: async () => [] };
          },
        }),
        update: () => ({ set: () => ({ where: async () => [] }) }),
      } as unknown as Db;
    };

    const db = {
      select: () => {
        const res = outerSelectResults[outerIdx++] ?? [];
        const c: Record<string, unknown> = {
          from: () => c,
          where: () => c,
          orderBy: () => Promise.resolve(res),
          limit: () => Promise.resolve(res),
        };
        return c;
      },
      transaction: async <T>(fn: (tx: Db) => Promise<T>) => {
        insideTx = true;
        try {
          return await fn(makeTxDb());
        } finally {
          insideTx = false;
        }
      },
    } as unknown as Db;

    const changed = await syncConversation(db, convId, { docId });
    expect(changed).toBe(true);
    expect(insideTx).toBe(false);
    expect(loadTurnsInsideTx).toBe(0); // Never loaded full turns inside FOR UPDATE lock!
    expect(insertedIndices).toEqual([2]); // Wrote ONLY the 1 newly appended tail turn!
  });

  it("enforces strict pagination bounds on /api/missions, /api/tasks, /api/share/:token/views, /api/projects/:id/timeline", async () => {
    const settings = makeSettings();
    const user = makeUser();
    const token = await createAccessToken(user.id, user.role, settings.secretKey, 60);
    const auth = { authorization: `Bearer ${token}` };
    const pid = "88888888-8888-4888-8888-888888888888";

    const check422 = async (path: string) => {
      const app = createApp({ settings, db: makeQueueDb([[user]]), redis: () => null });
      const res = await app.request(path, { headers: auth });
      expect(res.status, `Expected 422 for ${path}`).toBe(422);
    };

    await check422("/api/missions?limit=-5");
    await check422("/api/missions?limit=0");
    await check422("/api/missions?limit=1000000");
    await check422("/api/tasks?limit=-1");
    await check422("/api/tasks?limit=0");
    await check422("/api/tasks?limit=9999");
    await check422("/api/share/tok123/views?limit=0");
    await check422("/api/share/tok123/views?limit=5000");
    await check422(`/api/projects/${pid}/timeline?offset=-1`);
    await check422(`/api/projects/${pid}/timeline?offset=9999999`);
    await check422(`/api/projects/${pid}/timeline?limit=5000`);
  });

  it("tightens default CORS regex to block arbitrary origins while allowing localhost, mobile, publicUrl, and same-origin", async () => {
    const defRegex = buildDefaultCorsOriginRegex({ publicUrl: "https://app.example.com" });
    expect(defRegex).not.toBe(".*");

    const settings = makeSettings({ MEMENTO_PUBLIC_URL: "https://app.example.com" });
    const app = createApp({ settings, db: makeQueueDb([]), redis: () => null });

    for (const allowed of [
      "http://localhost:3000",
      "http://127.0.0.1:8000",
      "capacitor://localhost",
      "ionic://localhost",
      "file://",
      "https://app.example.com",
    ]) {
      const res = await app.request("/health", { headers: { Origin: allowed } });
      expect(res.headers.get("access-control-allow-origin"), `Expected ${allowed} allowed`).toBe(allowed);
    }

    // Same-origin matches request Host header dynamically
    const sameOriginRes = await app.request("https://selfhosted.corp.example/health", {
      headers: { Origin: "https://selfhosted.corp.example", Host: "selfhosted.corp.example" },
    });
    expect(sameOriginRes.headers.get("access-control-allow-origin")).toBe("https://selfhosted.corp.example");

    // Arbitrary cross-origin rejected
    const evilRes = await app.request("https://app.example.com/health", {
      headers: { Origin: "https://evil-attacker.example", Host: "app.example.com" },
    });
    expect(evilRes.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("clientIp & relay extractUpgradeIp ignore forged proxy headers from untrusted public IPs", () => {
    expect(isTrustedProxyIp("127.0.0.1")).toBe(true);
    expect(isTrustedProxyIp("10.42.0.1")).toBe(true);
    expect(isTrustedProxyIp("172.18.0.5")).toBe(true);
    expect(isTrustedProxyIp("::ffff:10.0.0.2")).toBe(true);
    expect(isTrustedProxyIp("203.0.113.50")).toBe(false);

    // Public peer spoofing X-Forwarded-For / CF-Connecting-IP -> returns real peer IP
    expect(
      clientIp(
        new Headers({ "cf-connecting-ip": "1.1.1.1", "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" }),
        "203.0.113.50",
      ),
    ).toBe("203.0.113.50");

    const fakePublicUpgrade = {
      headers: { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2", "x-real-ip": "3.3.3.3" },
      socket: { remoteAddress: "203.0.113.50" },
    } as unknown as IncomingMessage;
    expect(extractUpgradeIp(fakePublicUpgrade, { trustProxy: false })).toBe("203.0.113.50");
    expect(extractUpgradeIp(fakePublicUpgrade, { trustProxy: true })).toBe("1.1.1.1");

    const fakePrivateUpgrade = {
      headers: { "x-forwarded-for": "198.51.100.77, 10.0.0.2" },
      socket: { remoteAddress: "::ffff:10.42.0.9" },
    } as unknown as IncomingMessage;
    expect(extractUpgradeIp(fakePrivateUpgrade, { trustProxy: false })).toBe("198.51.100.77");
  });
});

// ============================================================================
// 4. P2-3 Observability & Health Checks
// ============================================================================
describe("4. P2-3 /health/ready cluster.available gate & Prometheus /api/metrics/prometheus", () => {
  it("GET / omits nonexistent /docs; /health/ready returns 503 when external Redis cluster is unavailable and 200 in local mode", async () => {
    const localApp = createApp({
      settings: makeSettings({ MEMENTO_REDIS_URL: "none" }),
      db: makeQueueDb([[{ "?column?": 1 }]]),
      redis: () => null,
    });
    const rootRes = await localApp.request("/");
    expect(rootRes.status).toBe(200);
    const rootBody = (await rootRes.json()) as Record<string, unknown>;
    expect(rootBody).toEqual({ name: "Memento", version: "0.1.0" });
    expect("docs" in rootBody).toBe(false);

    const readyLocal = await localApp.request("/health/ready");
    expect(readyLocal.status).toBe(200);
    expect(await readyLocal.json()).toMatchObject({ status: "ok", redis: "local", cluster: "local" });

    // External Redis configured but cluster.available = false -> 503
    const prevAvail = cluster.available;
    cluster.available = false;
    try {
      const okPingRedis = { ping: async () => "PONG" } as unknown as Redis;
      const clusterDownApp = createApp({
        settings: makeSettings({ MEMENTO_REDIS_URL: "redis://redis.internal:6379/0" }),
        db: makeQueueDb([[{ "?column?": 1 }]]),
        redis: () => okPingRedis,
      });
      const r503 = await clusterDownApp.request("/health/ready");
      expect(r503.status).toBe(503);
      expect(await r503.json()).toMatchObject({ status: "not_ready", redis: "ok", cluster: "error: ClusterUnavailable" });

      cluster.available = true;
      const clusterUpApp = createApp({
        settings: makeSettings({ MEMENTO_REDIS_URL: "redis://redis.internal:6379/0" }),
        db: makeQueueDb([[{ "?column?": 1 }]]),
        redis: () => okPingRedis,
      });
      const r200 = await clusterUpApp.request("/health/ready");
      expect(r200.status).toBe(200);
      expect(await r200.json()).toMatchObject({ status: "ok", redis: "ok", cluster: "ok" });
    } finally {
      cluster.available = prevAvail;
    }
    expect(isServerDraining()).toBe(false);
  });

  it("formatPrometheusMetrics & GET /api/metrics/prometheus enforce admin or MEMENTO_METRICS_TOKEN auth and emit full metrics", async () => {
    metrics.recordHttpApi(200, 12.5);
    metrics.recordHttpApi(502, 420);
    metrics.recordDeviceWsConnect(3);

    const prom = formatPrometheusMetrics({
      podId: "pod-obs-1",
      buildSha: "sha-obs",
      activeRuns: 2,
      devicesOnline: 3,
      clusterAvailable: true,
      redisConfigured: true,
    });
    expect(prom).toContain("memento_http_api_requests_total 2");
    expect(prom).toContain("memento_http_api_status_5xx_total 1");
    expect(prom).toContain('memento_http_api_request_duration_ms_bucket{le="25"} 1');
    expect(prom).toContain('memento_http_api_request_duration_ms_bucket{le="500"} 2');
    expect(prom).toContain('memento_http_api_request_duration_ms_bucket{le="+Inf"} 2');
    expect(prom).toContain("memento_active_runs 2");
    expect(prom).toContain("memento_devices_online 3");
    expect(prom).toContain("memento_process_resident_memory_bytes ");
    expect(prom).toContain("memento_process_heap_used_bytes ");
    expect(prom).toContain("memento_cluster_available 1");
    expect(prom).toContain("memento_cluster_redis_configured 1");

    const settings = makeSettings({ MEMENTO_METRICS_TOKEN: "scrape-secret-999" });
    const viewer = makeUser({ id: "99999999-9999-4999-8999-999999999999", role: "viewer" });
    const admin = makeUser({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", role: "admin" });
    const viewerTok = await createAccessToken(viewer.id, viewer.role, settings.secretKey, 60);
    const adminTok = await createAccessToken(admin.id, admin.role, settings.secretKey, 60);

    // 1) Unauthenticated -> 401
    const unauthApp = createApp({ settings, db: makeQueueDb([]), redis: () => null });
    expect((await unauthApp.request("/api/metrics/prometheus")).status).toBe(401);

    // 2) Viewer JWT -> 403
    const viewerApp = createApp({ settings, db: makeQueueDb([[viewer]]), redis: () => null });
    expect((await viewerApp.request("/api/metrics/prometheus", { headers: { Authorization: `Bearer ${viewerTok}` } })).status).toBe(403);

    // 3) Admin JWT -> 200 text/plain
    const adminApp = createApp({ settings, db: makeQueueDb([[admin]]), redis: () => null });
    const adminRes = await adminApp.request("/api/metrics/prometheus", { headers: { Authorization: `Bearer ${adminTok}` } });
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get("content-type")).toContain("text/plain");
    expect(await adminRes.text()).toContain("memento_http_api_request_duration_ms_bucket");

    // 4) Independent MEMENTO_METRICS_TOKEN via Bearer and X-Metrics-Token -> 200 without DB user lookup
    const tokApp = createApp({ settings, db: makeQueueDb([]), redis: () => null });
    const bearerRes = await tokApp.request("/api/metrics/prometheus", {
      headers: { Authorization: "Bearer scrape-secret-999" },
    });
    expect(bearerRes.status).toBe(200);
    const hdrRes = await tokApp.request("/api/metrics/prometheus", {
      headers: { "X-Metrics-Token": "scrape-secret-999" },
    });
    expect(hdrRes.status).toBe(200);
  });
});

// ============================================================================
// 5. P1-1 Decomposition Export Parity Guard
// ============================================================================
describe("5. P1-1 storage.ts & scheduler.ts decomposition preserves 100% exports", () => {
  it("preserves all expected storage exports and all 26 scheduled jobs", () => {
    expect(SCHEDULED_JOBS).toHaveLength(27);
    for (const fn of [
      "signMediaUrl",
      "signVideoUrl",
      "signFileUrl",
      "signVideoLinksInText",
      "ensureBucketLifecycle",
      "uploadBytes",
      "getBytes",
      "deleteObject",
      "storeImageB64",
      "storeVideoBytes",
      "storeVideoStream",
      "openRangeStream",
      "startMultipartUpload",
      "uploadMultipartPart",
      "completeMultipartUpload",
      "abortMultipartUpload",
      "cleanupConversationMedia",
      "backfillStorageObjectRefs",
      "cleanupOrphanUploadedFiles",
    ] as const) {
      expect(typeof storage[fn]).toBe("function");
    }
  });
});
