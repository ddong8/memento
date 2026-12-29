// Comprehensive unit & regression tests for 2026-12-21 Round 4 Server & DB Optimizations,
// Security Hardening, Cluster/Redis Efficiency, and Route Coverage (`collect-exclusions`, `health-overview`).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { clearTokenVersionCacheForTests, type UserRow } from "../src/auth/current-user";
import { createAccessToken } from "../src/auth/jwt";
import {
  cacheDeletePrefixes,
  cacheGet,
  cacheSet,
  getLocalPrefixEpoch,
  handleBustMessage,
  l1ClearForTests,
  l1Get,
  l1Set,
} from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import { CURRENT_SCHEMA_VERSION, IDEMPOTENT_INDEXES } from "../src/db/migrate";
import { resetServerDiagForTests } from "../src/diag-log";
import { DEFAULT_JSON_BODY_MAX_BYTES, HttpError, INGEST_JSON_BODY_MAX_BYTES } from "../src/http";
import { resetThrottledLogForTests } from "../src/lib/throttled-log";
import { buildSafeFileWriteCmd, restoreCheckpointOnDevice } from "../src/routes/git-review";
import { Cluster } from "../src/services/cluster";
import * as healthService from "../src/services/health-service";
import * as projectExclusion from "../src/services/project-exclusion";
import { runAuditRetention, runDailyTableRetention } from "../src/services/scheduler/maintenance-jobs";
import {
  _subscriberCountForTests,
  closeAllSseStreams,
  publishEvent,
  subscribeStream,
} from "../src/services/sse";

const SECRET = "perf-round4-20261221-test-secret-key-at-least-32-chars!!";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const DEVICE_ID = "33333333-3333-4333-8333-333333333333";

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
    MEMENTO_COLLECTOR_TOKEN: "perf-r4-collector-tok",
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    MEMENTO_REMOTE_EXEC: "0",
    ...extra,
  });
}

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: USER_ID,
    username: "tester",
    displayName: "Tester",
    email: "tester@example.com",
    passwordHash: "hash",
    role: "member",
    status: "active",
    avatarUrl: null,
    avatarConfig: null,
    preferences: {},
    notifySettings: {},
    llmSettings: {},
    tokenVersion: 1,
    lastLoginAt: null,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  } as UserRow;
}

function makeAuthDb(user: UserRow): Db {
  const selectChain = {
    from: () => ({
      where: () => ({
        limit: async () => [user],
        orderBy: () => ({ limit: async () => [user] }),
      }),
      orderBy: () => ({ limit: async () => [] }),
    }),
  };
  return {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: () => ({ returning: async () => [] }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
    delete: () => ({ where: async () => [] }),
  } as unknown as Db;
}

async function authHeader(userId = USER_ID, settings = makeSettings()): Promise<Record<string, string>> {
  const token = await createAccessToken(userId, "member", settings.secretKey, 60, "HS256", { tokenVersion: 1 });
  return { Authorization: `Bearer ${token}` };
}

beforeEach(() => {
  l1ClearForTests();
  clearTokenVersionCacheForTests();
  resetServerDiagForTests();
  resetThrottledLogForTests();
});

afterEach(() => {
  closeAllSseStreams();
  vi.restoreAllMocks();
});

// ============================================================================
// 1. P0 Retention Jobs: 510 > 500 infinite trim loop fix & bounded audit retention
// ============================================================================
describe("1. P0 Retention jobs: device_tasks trim termination & bounded runAuditRetention", () => {
  it("runDailyTableRetention trims to 500 chars (490 + '…[trimmed]') and excludes already-trimmed rows in WHERE", async () => {
    // Default (taskRetentionDays=0) must NOT trim device_tasks
    const defaultSqlQueries: string[] = [];
    const defaultMockDb = {
      execute: async (expr: unknown) => {
        defaultSqlQueries.push(compileSql(expr).sql);
        return [];
      },
    } as unknown as Db;
    await runDailyTableRetention({
      db: defaultMockDb,
      settings: makeSettings(),
      redis: () => null,
    });
    expect(defaultSqlQueries.some((q) => q.includes("UPDATE device_tasks"))).toBe(false);

    // Explicit opt-in (taskDays=30) trims safely to 500 chars and excludes already-trimmed rows
    const sqlQueries: string[] = [];
    const mockDb = {
      execute: async (expr: unknown) => {
        sqlQueries.push(compileSql(expr).sql);
        return [];
      },
    } as unknown as Db;

    await runDailyTableRetention(
      {
        db: mockDb,
        settings: makeSettings({ MEMENTO_TASK_RETENTION_DAYS: "30" }),
        redis: () => null,
      },
    );

    const trimSql = sqlQueries.find((q) => q.includes("UPDATE device_tasks")) ?? "";
    expect(trimSql).toContain("left(t.stdout, 490) || '…[trimmed]'");
    expect(trimSql).toContain("left(t.stderr, 490) || '…[trimmed]'");
    expect(trimSql).toContain("right(coalesce(stdout, ''), 10) <> '…[trimmed]'");
    expect(trimSql).toContain("right(coalesce(stderr, ''), 10) <> '…[trimmed]'");

    // Verify exact JS-equivalent semantics of the SQL predicate + transform:
    const suffix = "…[trimmed]";
    expect(suffix.length).toBe(10);
    const matchesPredicate = (val: string) => val.length > 500 && val.slice(-10) !== suffix;
    const applyTrim = (val: string) => (matchesPredicate(val) ? val.slice(0, 490) + suffix : val);

    const longRaw = "x".repeat(2000);
    expect(matchesPredicate(longRaw)).toBe(true);
    const trimmed = applyTrim(longRaw);
    expect(trimmed.length).toBe(500);
    expect(trimmed.endsWith(suffix)).toBe(true);
    // Trimmed row MUST NOT match the WHERE predicate again
    expect(matchesPredicate(trimmed)).toBe(false);

    // Legacy 510-char rows previously trimmed by `left(stdout, 500) || '…[trimmed]'` MUST ALSO NOT match
    const legacy510 = "y".repeat(500) + suffix;
    expect(legacy510.length).toBe(510);
    expect(matchesPredicate(legacy510)).toBe(false);
  });

  it("runAuditRetention deletes access_logs in bounded batches with LIMIT instead of unbounded DELETE", async () => {
    const batches: { sql: string; params: unknown[] }[] = [];
    let call = 0;
    const mockDb = {
      execute: async (expr: unknown) => {
        batches.push(compileSql(expr));
        call++;
        // First batch hits batchSize=100 (continues), second batch returns 40 (<100, stops)
        const n = call === 1 ? 100 : 40;
        return Array.from({ length: n }, (_, i) => ({ id: `row-${call}-${i}` }));
      },
    } as unknown as Db;

    const res = await runAuditRetention(
      { db: mockDb, settings: makeSettings({ MEMENTO_AUDIT_RETENTION_DAYS: "30" }), redis: () => null },
      { batchSize: 100, maxBatches: 5 },
    );

    expect(res).toEqual({ removed: 140, days: 30 });
    expect(batches).toHaveLength(2);
    expect(batches[0]!.sql).toContain("WITH doomed AS");
    expect(batches[0]!.sql).toContain("DELETE FROM access_logs");
    expect(batches[0]!.sql).toContain("LIMIT");
    expect(batches[0]!.params).toContain(100);
  });
});

// ============================================================================
// 2. P0 SSE hardening: per-user cap, O(user) delivery, backpressure & closed-stream safety
// ============================================================================
describe("2. P0 SSE service: per-user connection cap (24), O(user) bucketing & safe close/enqueue", () => {
  it("caps subscribers at 24 per user by evicting oldest, delivers only to matching user, and never throws on cancelled streams", async () => {
    const streams: ReadableStream<Uint8Array>[] = [];
    for (let i = 0; i < 26; i++) {
      streams.push(subscribeStream(USER_ID, 0));
    }
    // Capped at 24 for USER_ID
    expect(_subscriberCountForTests()).toBe(24);
    expect(_subscriberCountForTests(USER_ID)).toBe(24);

    // Other user gets their own bucket without affecting USER_ID
    const otherStream = subscribeStream(OTHER_USER_ID, 0);
    expect(_subscriberCountForTests()).toBe(25);
    expect(_subscriberCountForTests(OTHER_USER_ID)).toBe(1);

    // Evicted oldest streams (0 and 1) closed cleanly
    const r0 = streams[0]!.getReader();
    const firstRead = await r0.read();
    // Initial keepalive chunk then EOF (done: true)
    const secondRead = firstRead.done ? firstRead : await r0.read();
    expect(secondRead.done).toBe(true);

    // Publish event targeted strictly to OTHER_USER_ID
    publishEvent("test_ping", { ok: 1 }, OTHER_USER_ID);
    const otherReader = otherStream.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    for (let i = 0; i < 3; i++) {
      const chunk = await otherReader.read();
      if (chunk.done) break;
      seen += decoder.decode(chunk.value);
      if (seen.includes("test_ping")) break;
    }
    expect(seen).toContain("test_ping");

    // Cancel reader mid-flight and publish again — must not throw
    await otherReader.cancel();
    expect(() => publishEvent("after_cancel", { ok: 2 }, OTHER_USER_ID)).not.toThrow();

    closeAllSseStreams();
    expect(_subscriberCountForTests()).toBe(0);
  });
});

// ============================================================================
// 3. P0 Git Review & Device Security: remoteExec gate, symlink-escape protection & PR lock finally
// ============================================================================
describe("3. P0 Git Review & Device security: remoteExec=0 rejection & symlink-escape protection", () => {
  it("rejects /api/git/* routes, restoreCheckpointOnDevice, and POST /api/devices/:id/agent-login with 403 when MEMENTO_REMOTE_EXEC=0", async () => {
    const settings = makeSettings({ MEMENTO_REMOTE_EXEC: "0" });
    const user = makeUser();
    const app = createApp({ db: makeAuthDb(user), settings, redis: () => null });
    const headers = { ...(await authHeader(user.id, settings)), "Content-Type": "application/json" };

    const diffRes = await app.request("/api/git/diff", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: DEVICE_ID, cwd: "/tmp/repo" }),
    });
    expect(diffRes.status).toBe(403);

    const writeRes = await app.request("/api/git/files/write", {
      method: "POST",
      headers,
      body: JSON.stringify({ device_id: DEVICE_ID, cwd: "/tmp/repo", path: "a.txt", content: "hi" }),
    });
    expect(writeRes.status).toBe(403);

    const loginRes = await app.request(`/api/devices/${DEVICE_ID}/agent-login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ binary: "claude" }),
    });
    expect(loginRes.status).toBe(403);

    await expect(
      restoreCheckpointOnDevice(
        { db: makeAuthDb(user), settings, redis: () => null },
        user,
        DEVICE_ID,
        "/tmp/repo",
        "refs/memento/checkpoints/abc",
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("buildSafeFileWriteCmd blocks symlink directory escape BEFORE mkdirSync and blocks symlink file overwrite on real filesystem", () => {
    const base = mkdtempSync(join(tmpdir(), "memento-git-write-test-"));
    const rootDir = join(base, "workspace");
    const outsideDir = join(base, "outside");
    mkdirSync(rootDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "ORIGINAL", "utf8");

    try {
      // (a) Symlink directory pointing outside workspace
      symlinkSync(outsideDir, join(rootDir, "escape-dir"));
      const b64 = Buffer.from("PWNED", "utf8").toString("base64");
      const cmdDirEscape = buildSafeFileWriteCmd("escape-dir/nested/pwn.txt", b64, false);
      let dirErr = "";
      try {
        execFileSync("/bin/sh", ["-c", cmdDirEscape], { cwd: rootDir, stdio: "pipe" });
      } catch (e: unknown) {
        const err = e as { stderr?: Buffer; stdout?: Buffer };
        dirErr = `${err.stderr?.toString("utf8") ?? ""}${err.stdout?.toString("utf8") ?? ""}`;
      }
      expect(dirErr).toMatch(/SYMLINK_FORBIDDEN|OUT_OF_ROOT/);
      // Crucial: nested directory MUST NOT have been created inside outsideDir!
      expect(existsSync(join(outsideDir, "nested"))).toBe(false);
      expect(existsSync(join(outsideDir, "nested", "pwn.txt"))).toBe(false);

      // (b) Symlink target file pointing outside workspace
      symlinkSync(join(outsideDir, "secret.txt"), join(rootDir, "link.txt"));
      const cmdFileEscape = buildSafeFileWriteCmd("link.txt", b64, false);
      let fileErr = "";
      try {
        execFileSync("/bin/sh", ["-c", cmdFileEscape], { cwd: rootDir, stdio: "pipe" });
      } catch (e: unknown) {
        const err = e as { stderr?: Buffer; stdout?: Buffer };
        fileErr = `${err.stderr?.toString("utf8") ?? ""}${err.stdout?.toString("utf8") ?? ""}`;
      }
      expect(fileErr).toMatch(/SYMLINK_FORBIDDEN|OUT_OF_ROOT/);
      expect(readFileSync(join(outsideDir, "secret.txt"), "utf8")).toBe("ORIGINAL");

      // (c) Normal nested file write inside workspace succeeds
      const okB64 = Buffer.from("hello safe world\n", "utf8").toString("base64");
      const cmdOk = buildSafeFileWriteCmd("src/nested/hello.txt", okB64, false);
      execFileSync("/bin/sh", ["-c", cmdOk], { cwd: rootDir, stdio: "pipe" });
      expect(readFileSync(join(rootDir, "src", "nested", "hello.txt"), "utf8")).toBe("hello safe world\n");

      // (d) Windows command guards ReparsePoint before creating directories or writing
      const winCmd = buildSafeFileWriteCmd("src/a.txt", okB64, true);
      expect(winCmd).toContain("ReparsePoint");
      expect(winCmd).toContain("SYMLINK_FORBIDDEN");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("watchPrChecks releases cluster.unlock in a finally block", () => {
    const src = readFileSync(new URL("../src/routes/git-review.ts", import.meta.url), "utf8");
    const fnStart = src.indexOf("async function watchPrChecks(");
    const fnEnd = src.indexOf("export const gitReviewRoutes", fnStart);
    const body = src.slice(fnStart, fnEnd);
    expect(body).toContain("finally {");
    expect(body).toContain("cluster.unlock(key, tok)");
  });
});

// ============================================================================
// 4. P1 Cluster Hash Registry (zero SCAN), Pipelined cacheDeletePrefixes & Input/Body Bounds
// ============================================================================
describe("4. P1 Cluster owners hash registry, pipelined cacheDeletePrefixes & HTTP/input hardening", () => {
  it("cluster.owners('device:') uses dedicated Redis Hash registry with zero SCAN calls and cleans expired entries", async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    let scanCalls = 0;

    const mockRedis = {
      set: async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      },
      get: async (k: string) => kv.get(k) ?? null,
      mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
      hgetall: async (k: string) => Object.fromEntries(hashes.get(k)?.entries() ?? []),
      hdel: async (k: string, ...fields: string[]) => {
        const h = hashes.get(k);
        if (!h) return 0;
        let n = 0;
        for (const f of fields) if (h.delete(f)) n++;
        return n;
      },
      eval: async (_script: string, _n: number, key: string, expected: string) => {
        if (kv.get(key) === expected) {
          kv.delete(key);
          return 1;
        }
        return 0;
      },
      scan: async () => {
        scanCalls++;
        return ["0", []];
      },
      pipeline: () => {
        const ops: (() => void)[] = [];
        const p = {
          hset: (k: string, f: string | Record<string, string>, v?: string) => {
            ops.push(() => {
              let h = hashes.get(k);
              if (!h) {
                h = new Map();
                hashes.set(k, h);
              }
              if (typeof f === "string") h.set(f, v ?? "");
              else for (const [fk, fv] of Object.entries(f)) h.set(fk, fv);
            });
            return p;
          },
          expire: () => p,
          exec: async () => {
            for (const op of ops) op();
            return ops.map(() => [null, 1]);
          },
        };
        return p;
      },
    };

    const cl = new Cluster("pod-owner-test");
    (cl as unknown as { cmd: Redis; available: boolean }).cmd = mockRedis as unknown as Redis;
    (cl as unknown as { available: boolean }).available = true;

    await cl.own("device:dev-1", 60, "pod-a");
    await cl.own("device:dev-2", 60, "pod-b");
    // Simulate stale expired device key directly in hash registry
    hashes.get("memento:cl:own-idx:device:")!.set("device:dead", JSON.stringify({ v: "pod-old", exp: Date.now() - 5000 }));

    const live = await cl.owners("device:");
    expect(scanCalls).toBe(0);
    expect(live).toEqual({ "device:dev-1": "pod-a", "device:dev-2": "pod-b" });

    await cl.disown("device:dev-1", "pod-a");
    const afterDisown = await cl.owners("device:");
    expect(scanCalls).toBe(0);
    expect(afterDisown).toEqual({ "device:dev-2": "pod-b" });
  });

  it("cacheDeletePrefixes bumps all prefix epochs in a single pipeline + single aggregated PUBLISH and syncs via handleBustMessage", async () => {
    const kv = new Map<string, string>();
    const published: string[] = [];
    let pipelineCount = 0;

    const mockRedis = {
      get: async (k: string) => kv.get(k) ?? null,
      mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
      set: async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      },
      incr: async (k: string) => {
        const next = Number(kv.get(k) ?? "0") + 1;
        kv.set(k, String(next));
        return next;
      },
      expire: async () => 1,
      publish: async (_ch: string, payload: string) => {
        published.push(payload);
        return 1;
      },
      pipeline: () => {
        pipelineCount++;
        const ops: (() => unknown)[] = [];
        const p = {
          incr: (k: string) => {
            ops.push(() => {
              const next = Number(kv.get(k) ?? "0") + 1;
              kv.set(k, String(next));
              return next;
            });
            return p;
          },
          expire: () => {
            ops.push(() => 1);
            return p;
          },
          exec: async () => ops.map((fn) => [null, fn()]),
        };
        return p;
      },
    } as unknown as Redis;

    await cacheSet(mockRedis, `dashboard:${USER_ID}:all:0`, { ok: 1 }, 60);
    await cacheSet(mockRedis, `projects:${USER_ID}:list`, { ok: 2 }, 60);
    await cacheDeletePrefixes(mockRedis, [`dashboard:${USER_ID}:`, `projects:${USER_ID}:`, `dashboard:${USER_ID}:`]);

    expect(pipelineCount).toBe(1);
    expect(published).toHaveLength(1);
    expect(await cacheGet(mockRedis, `dashboard:${USER_ID}:all:0`)).toBeNull();
    expect(await cacheGet(mockRedis, `projects:${USER_ID}:list`)).toBeNull();

    // Peer replica receives batched prefixes payload
    l1Set("alpha:u1:k", "v1", 30);
    l1Set("beta:u1:k", "v2", 30);
    const applied = handleBustMessage(
      JSON.stringify({
        origin: "peer-pod-batch",
        prefixes: [
          { prefix: "alpha:u1:", epochPrefix: "alpha:u1", epoch: 9 },
          { prefix: "beta:u1:", epochPrefix: "beta:u1", epoch: 11 },
        ],
      }),
    );
    expect(applied).toBe(true);
    expect(l1Get("alpha:u1:k")).toBeUndefined();
    expect(l1Get("beta:u1:k")).toBeUndefined();
    expect(getLocalPrefixEpoch("alpha:u1:")).toBe(9);
    expect(getLocalPrefixEpoch("beta:u1:")).toBe(11);
  });

  it("enforces bounded JSON body limit (4 MB default -> 413), UUID validation on /followups, & device command action whitelist", async () => {
    expect(DEFAULT_JSON_BODY_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(INGEST_JSON_BODY_MAX_BYTES).toBe(64 * 1024 * 1024);

    const settings = makeSettings({ MEMENTO_REMOTE_EXEC: "1" });
    const user = makeUser();
    const app = createApp({ db: makeAuthDb(user), settings, redis: () => null });
    const headers = { ...(await authHeader(user.id, settings)), "Content-Type": "application/json" };

    // >4MB body on normal route -> 413
    const hugeBody = JSON.stringify({ name: "a".repeat(DEFAULT_JSON_BODY_MAX_BYTES + 1024) });
    const tooLarge = await app.request("/api/collect/exclusions", { method: "POST", headers, body: hugeBody });
    expect(tooLarge.status).toBe(413);

    // Invalid UUID on /api/ask/conversations/:conv_id/followups -> 422
    const badUuid = await app.request("/api/ask/conversations/not-a-uuid/followups", {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "hello" }),
    });
    expect(badUuid.status).toBe(422);

    // Non-whitelisted command action on POST /api/devices/:id/command?action=... -> 400
    const badCmd = await app.request(`/api/devices/${DEVICE_ID}/command?action=rm_rf_everything`, {
      method: "POST",
      headers,
    });
    expect(badCmd.status).toBe(400);

    // Excessively long question (413) & >16 images (400) on POST /api/ask
    const longQuestion = await app.request("/api/ask", {
      method: "POST",
      headers,
      body: JSON.stringify({ question: "q".repeat(200_005) }),
    });
    expect(longQuestion.status).toBe(413);

    const tooManyImages = await app.request("/api/ask", {
      method: "POST",
      headers,
      body: JSON.stringify({ question: "hi", images: Array.from({ length: 17 }, (_, i) => `img-${i}.png`) }),
    });
    expect(tooManyImages.status).toBe(400);
  });
});

// ============================================================================
// 5. Newly Tested Routes: routes/collect-exclusions.ts & routes/health-overview.ts
// ============================================================================
describe("5. Unit tests for routes/collect-exclusions.ts and routes/health-overview.ts", () => {
  it("collect-exclusions handles GET /, GET /preview, POST /, POST /:key/retry (200 & 404), DELETE /:key (200 & 404)", async () => {
    const settings = makeSettings();
    const user = makeUser();
    const app = createApp({ db: makeAuthDb(user), settings, redis: () => null });
    const headers = { ...(await authHeader(user.id, settings)), "Content-Type": "application/json" };

    const sampleEntry: projectExclusion.ExclusionEntry = {
      key: "secret-repo",
      name: "secret-repo",
      added_at: "2026-12-21T00:00:00.000Z",
      state: "purged",
      updated_at: "2026-12-21T00:01:00.000Z",
      purged: { documents: 3 },
      error: null,
    };

    vi.spyOn(projectExclusion, "entriesOf").mockReturnValue([sampleEntry]);
    vi.spyOn(projectExclusion, "previewExclusion").mockResolvedValue({
      key: "secret-repo",
      name: "secret-repo",
      projects: 1,
      documents: 3,
      messages: 10,
    } as never);
    vi.spyOn(projectExclusion, "addExclusion").mockResolvedValue({ ...sampleEntry, state: "purging" });
    vi.spyOn(projectExclusion, "invalidateExclusionCaches").mockResolvedValue(undefined);
    vi.spyOn(projectExclusion, "updateExclusionEntry")
      .mockResolvedValueOnce({ ...sampleEntry, state: "purging" })
      .mockResolvedValueOnce(null);
    vi.spyOn(projectExclusion, "restoreExclusion")
      .mockResolvedValueOnce({ ...sampleEntry, state: "restored" })
      .mockResolvedValueOnce(null);

    // GET /
    const listRes = await app.request("/api/collect/exclusions", { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: { key: string; state: string }[] };
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0]!.key).toBe("secret-repo");

    // GET /preview
    const prevRes = await app.request("/api/collect/exclusions/preview?name=secret-repo", { headers });
    expect(prevRes.status).toBe(200);
    expect(await prevRes.json()).toMatchObject({ key: "secret-repo", documents: 3 });

    // POST / validation failures
    const missingName = await app.request("/api/collect/exclusions", { method: "POST", headers, body: JSON.stringify({}) });
    expect(missingName.status).toBe(422);
    const emptyName = await app.request("/api/collect/exclusions", { method: "POST", headers, body: JSON.stringify({ name: "" }) });
    expect(emptyName.status).toBe(422);

    // POST / success
    const addRes = await app.request("/api/collect/exclusions", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "secret-repo" }),
    });
    expect(addRes.status).toBe(200);
    expect((await addRes.json()) as { item: { key: string } }).toMatchObject({ item: { key: "secret-repo", state: "purging" } });

    // POST /:key/retry (200 then 404)
    const retryOk = await app.request("/api/collect/exclusions/secret-repo/retry", { method: "POST", headers });
    expect(retryOk.status).toBe(200);
    const retry404 = await app.request("/api/collect/exclusions/missing-key/retry", { method: "POST", headers });
    expect(retry404.status).toBe(404);

    // DELETE /:key (200 then 404)
    const delOk = await app.request("/api/collect/exclusions/secret-repo", { method: "DELETE", headers });
    expect(delOk.status).toBe(200);
    const del404 = await app.request("/api/collect/exclusions/missing-key", { method: "DELETE", headers });
    expect(del404.status).toBe(404);
  });

  it("GET /api/health/overview requires authentication and delegates to healthService.buildOverview", async () => {
    const settings = makeSettings();
    const user = makeUser();
    const app = createApp({ db: makeAuthDb(user), settings, redis: () => null });

    const unauth = await app.request("/api/health/overview");
    expect(unauth.status).toBe(401);

    const overviewStub = {
      status: "healthy",
      issues: [],
      ai: { calls: { total: 10, failed: 0 } },
      pipeline: { embedding_failed: 0, knowledge_failed: 0 },
    };
    const spy = vi.spyOn(healthService, "buildOverview").mockResolvedValue(overviewStub as never);

    const res = await app.request("/api/health/overview", { headers: await authHeader(user.id, settings) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(overviewStub);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![2]).toMatchObject({ id: user.id });
  });
});

// ============================================================================
// 6. Schema Indexes, Ask-Stream Projection/Throttle & Dead-Code Guardrails
// ============================================================================
describe("6. Schema partial indexes, ask-stream throttle/projection & dead code cleanup", () => {
  it("declares idx_conv_msg_doc_chat, idx_conv_msg_doc_chat_visible, and idx_documents_blueprint_paths in migrate.ts and db/schema.sql, and deletes dead guard-verify.ts", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe("20261230_022_pr_watches_and_attention_dismissals");

    const migrateJoined = IDEMPOTENT_INDEXES.join("\n");
    expect(migrateJoined).toContain("idx_conv_msg_doc_chat");
    expect(migrateJoined).toContain("idx_conv_msg_doc_chat_visible");
    expect(migrateJoined).toContain("idx_documents_blueprint_paths");

    // Preserve idx_conv_msg_doc_chat intact for callers without the tool_use_id filter
    const chatIdx = IDEMPOTENT_INDEXES.find((s) => s.includes("idx_conv_msg_doc_chat ON ")) ?? "";
    expect(chatIdx).toBe(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_doc_chat ON conversation_messages (document_id, line_number) WHERE role IN ('user', 'assistant') AND content NOT LIKE '[Result]%' AND content NOT LIKE '[Tool:%'",
    );
    expect(chatIdx).not.toContain("tool_use_id");

    // Verify idx_conv_msg_doc_chat_visible matches project-timeline.ts's LATERAL & count(*) predicates 1:1
    const visibleIdx = IDEMPOTENT_INDEXES.find((s) => s.includes("idx_conv_msg_doc_chat_visible ON ")) ?? "";
    expect(visibleIdx).toBe(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_doc_chat_visible ON conversation_messages (document_id, line_number) WHERE role IN ('user', 'assistant') AND content NOT LIKE '[Result]%' AND content NOT LIKE '[Tool:%' AND NOT (role = 'user' AND content LIKE '{\"tool_use_id\"%')",
    );

    const projectTimelineSrc = readFileSync(new URL("../src/services/project-timeline.ts", import.meta.url), "utf8");
    const toolUseMatches = projectTimelineSrc.match(
      /AND NOT \(cm\.role = 'user' AND cm\.content LIKE '\{"tool_use_id"%'/g,
    );
    expect(toolUseMatches?.length).toBeGreaterThanOrEqual(2);

    // Ensure blueprint index does NOT touch synced_at (preserves HOT updates on documents)
    const bpIdx = IDEMPOTENT_INDEXES.find((s) => s.includes("idx_documents_blueprint_paths")) ?? "";
    expect(bpIdx).not.toContain("synced_at");

    const schemaSql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    expect(schemaSql).toContain(
      "CREATE INDEX idx_conv_msg_doc_chat ON public.conversation_messages USING btree (document_id, line_number) WHERE (((role)::text = ANY ((ARRAY['user'::character varying, 'assistant'::character varying])::text[])) AND (content !~~ '[Result]%'::text) AND (content !~~ '[Tool:%'::text));",
    );
    expect(schemaSql).toContain(
      "CREATE INDEX idx_conv_msg_doc_chat_visible ON public.conversation_messages USING btree (document_id, line_number) WHERE (((role)::text = ANY ((ARRAY['user'::character varying, 'assistant'::character varying])::text[])) AND (content !~~ '[Result]%'::text) AND (content !~~ '[Tool:%'::text) AND (NOT (((role)::text = 'user'::text) AND (content ~~ '{\"tool_use_id\"%'::text))));",
    );
    expect(schemaSql).toContain("idx_documents_blueprint_paths");

    const pulledSchemaSrc = readFileSync(new URL("../src/db/pulled/schema.ts", import.meta.url), "utf8");
    expect(pulledSchemaSrc).toContain('index("idx_conv_msg_doc_chat")');
    expect(pulledSchemaSrc).toContain('index("idx_conv_msg_doc_chat_visible")');
    expect(pulledSchemaSrc).toContain(`(NOT (((role)::text = 'user'::text) AND (content ~~ '{"tool_use_id"%'::text)))`);

    // Verify dead guard-verify.ts is gone
    const guardPath = new URL("../src/services/ask-stream/guard-verify.ts", import.meta.url);
    expect(existsSync(guardPath)).toBe(false);

    // Verify ask-stream.ts throttles fallback DB poll >= 10_000ms and projects only finishedAt first
    const askStreamSrc = readFileSync(new URL("../src/services/ask-stream.ts", import.meta.url), "utf8");
    expect(askStreamSrc).toContain("nowMs - lastDbPollAt >= 10_000");
    expect(askStreamSrc).toContain("{ finishedAt: deviceTasks.finishedAt }");
    expect(askStreamSrc).not.toContain("guard-verify");
  });

  it("HttpError preserves status & detail cleanly", () => {
    const err = new HttpError(413, "too large");
    expect(err.status).toBe(413);
    expect(err.detail).toBe("too large");
  });
});
