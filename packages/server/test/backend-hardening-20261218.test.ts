// Comprehensive verification suite for backend, DB & K8s hardening (Tasks 1–9).
// Runs fully offline without requiring a live Postgres or Redis instance.
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import type { S3Client } from "@aws-sdk/client-s3";
import type Redis from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken } from "../src/auth/jwt";
import { cacheDeletePrefix, cacheGet, cacheSet, l1ClearForTests } from "../src/cache";
import { loadSettings, type Settings } from "../src/config";
import type { Db } from "../src/db/client";
import {
  ALTER_LOCK_TIMEOUT,
  CURRENT_SCHEMA_VERSION,
  IDEMPOTENT_INDEXES,
  IDEMPOTENT_TABLES,
  REDUNDANT_INDEX_DROPS,
} from "../src/db/migrate";
import { readBoundedBody } from "../src/gzip-request";
import { parseByteRangeOrNull, parseByteRangeStrict } from "../src/lib/byte-range";
import { ResilientKv } from "../src/lib/resilient-kv";
import { isServerDraining, setServerDraining } from "../src/routes/health";
import { callChatCompletion } from "../src/services/ai-provider";
import { cluster } from "../src/services/cluster";
import {
  backgroundPrefetchMedia,
  clearSharedMediaHeadCacheForTests,
  DEFAULT_SHARED_CACHE_MAX_BYTES,
  getMediaCacheDir,
  hasSharedMediaCache,
  openSharedMediaCacheStream,
  sharedMediaCacheKey,
  uploadSharedMediaCache,
} from "../src/services/device-media-cache";
import { callEmbeddingServer, markUserCustomEmbedding } from "../src/services/embedding";
import { createIngestSideEffects, flushIngestSideEffects } from "../src/services/ingest-service";
import { PLAN_WAKE_CHANNEL, wakePlanRunner } from "../src/services/plan-service";
import { RelayTunnelManager, type RelayWsLike } from "../src/services/relay-tunnel";
import { markUserCustomRerank, rerankPassages } from "../src/services/rerank";
import { safeFetch, safeUpstreamErrorSummary, SsrfBlockedError } from "../src/services/safe-fetch";
import { runDailyTableRetention, runHealthCheck, runWeeklyBackup, SCHEDULED_JOBS } from "../src/services/scheduler";
import {
  backfillStorageObjectRefs,
  BUCKET_LIFECYCLE_RULES,
  cleanupOrphanUploadedFiles,
  ensureBucketLifecycle,
  extractStorageKeysFromValue,
  MEDIA_URL_PERIOD,
  openRangeStream,
  ORPHAN_GC_PREFIXES,
  signFileUrl,
  signMediaUrl,
  signVideoUrl,
  STORAGE_REFS_BACKFILLED_KEY,
  storeVideoStream,
  uploadBytes,
} from "../src/services/storage";
import {
  getRuntimeSystemSettings,
  handleSystemSettingsBustMessage,
  invalidateSystemSettingsCache,
  SYSTEM_SETTINGS_BUST_CHANNEL,
  SYSTEM_SETTINGS_REDIS_KEY,
  updateSystemSettings,
} from "../src/services/system-settings";
import { wsManager } from "../src/services/ws-manager";

const SECRET = "test-hardening-secret-key-at-least-32-chars!!";
const USER_A = "11111111-1111-4111-8111-111111111111";

function makeSettings(extra: Record<string, string | undefined> = {}): Settings {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_REDIS_URL: "none",
    MEMENTO_ENABLE_SCHEDULER: "false",
    ...extra,
  });
}

function makeFakeUser(id = USER_A, role = "member") {
  return {
    id,
    email: `user-${id.slice(0, 6)}@example.com`,
    name: "Test User",
    role,
    status: "active",
    passwordHash: "x",
    collectorToken: "tok",
    wechatOpenid: null,
    oidcSubject: null,
    githubId: null,
    notifySettings: {},
    proactiveSettings: {},
    llmSettings: {},
    avatarSettings: {},
    collectSettings: {},
    pluginSettings: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function makeQueueDb(queues: unknown[][], opts?: { onExecute?: (sqlObj: unknown) => unknown }): Db {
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
    execute: (q: unknown) => Promise.resolve(opts?.onExecute ? opts.onExecute(q) : next()),
    transaction: async (fn: (tx: Db) => Promise<unknown>) => fn(makeQueueDb(queues.slice(idx), opts)),
  } as unknown as Db;
}

class MemoryRedis {
  kv = new Map<string, string>();
  sets = new Map<string, Set<string>>();
  scanCalls = 0;
  smembersCalls = 0;
  saddCalls = 0;
  incrCalls = 0;
  published: Array<{ ch: string; msg: string }> = [];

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
    for (const k of keys) {
      if (this.kv.delete(k)) n++;
    }
    return n;
  }
  async sadd(k: string, ...members: string[]): Promise<number> {
    this.saddCalls++;
    let s = this.sets.get(k);
    if (!s) {
      s = new Set();
      this.sets.set(k, s);
    }
    let added = 0;
    for (const m of members) {
      if (!s.has(m)) {
        s.add(m);
        added++;
      }
    }
    return added;
  }
  async srem(k: string, ...members: string[]): Promise<number> {
    const s = this.sets.get(k);
    if (!s) return 0;
    let n = 0;
    for (const m of members) if (s.delete(m)) n++;
    return n;
  }
  async smembers(k: string): Promise<string[]> {
    this.smembersCalls++;
    return [...(this.sets.get(k) ?? [])];
  }
  async expire(): Promise<number> {
    return 1;
  }
  async publish(ch: string, msg: string): Promise<number> {
    this.published.push({ ch, msg });
    return 1;
  }
  async scan(): Promise<[string, string[]]> {
    this.scanCalls++;
    return ["0", []];
  }
  pipeline() {
    const ops: Array<() => Promise<unknown>> = [];
    const p = {
      set: (k: string, v: string) => {
        ops.push(() => this.set(k, v));
        return p;
      },
      sadd: (k: string, ...m: string[]) => {
        ops.push(() => this.sadd(k, ...m));
        return p;
      },
      expire: () => {
        ops.push(() => this.expire());
        return p;
      },
      exec: async () => {
        const res: Array<[null, unknown]> = [];
        for (const fn of ops) res.push([null, await fn()]);
        return res;
      },
    };
    return p;
  }
}

afterEach(() => {
  setServerDraining(false);
  l1ClearForTests();
  invalidateSystemSettingsCache();
  clearSharedMediaHeadCacheForTests();
  vi.restoreAllMocks();
});

// ============================================================================
// Task 1: /api/relay & /api/preview security hardening
// ============================================================================
describe("Task 1: /api/relay & /api/preview hardening", () => {
  it("strips set-cookie, forces X-Content-Type-Options: nosniff, and sandboxes HTML/SVG on shared origin while keeping JSON API intact", async () => {
    const mgr = new RelayTunnelManager(
      {
        podId: "pod-test",
        available: false,
        on: () => {},
        op: () => {},
        call: async () => ({}),
        publish: () => {},
        own: async () => {},
        disown: async () => {},
        owner: async () => null,
      },
      { publicOrigin: "", maxTunnels: 2, maxPendingPerTunnel: 2, connectRateLimitPerMin: 5 },
    );

    const makeFakeWs = (): RelayWsLike & { sent: Record<string, unknown>[] } => {
      const sent: Record<string, unknown>[] = [];
      return {
        readyState: 1,
        sent,
        send(raw: string) {
          const msg = JSON.parse(raw) as { type: string; reqId?: string; path?: string };
          sent.push(msg);
          if (msg.type === "req_head" && msg.reqId) {
            const reqId = msg.reqId;
            if (msg.path === "/hang") return; // keep pending open to test maxPendingPerTunnel
            queueMicrotask(() => {
              if (msg.path === "/xss") {
                mgr.handleDesktopFrame(tunnelId, {
                  type: "res_head",
                  reqId,
                  status: 200,
                  headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "session=hijack; Path=/" },
                });
                mgr.handleDesktopFrame(tunnelId, {
                  type: "res_chunk",
                  reqId,
                  b64: Buffer.from("<script>alert(localStorage.dr_token)</script>").toString("base64"),
                });
                mgr.handleDesktopFrame(tunnelId, { type: "res_end", reqId });
              } else if (msg.path === "/svg") {
                mgr.handleDesktopFrame(tunnelId, {
                  type: "res_head",
                  reqId,
                  status: 200,
                  headers: { "content-type": "image/svg+xml" },
                });
                mgr.handleDesktopFrame(tunnelId, {
                  type: "res_chunk",
                  reqId,
                  b64: Buffer.from("<svg onload=alert(1)/>").toString("base64"),
                });
                mgr.handleDesktopFrame(tunnelId, { type: "res_end", reqId });
              } else {
                mgr.handleDesktopFrame(tunnelId, {
                  type: "res_head",
                  reqId,
                  status: 200,
                  headers: { "content-type": "application/json", "set-cookie": "evil=1" },
                });
                mgr.handleDesktopFrame(tunnelId, {
                  type: "res_chunk",
                  reqId,
                  b64: Buffer.from(JSON.stringify({ ok: true })).toString("base64"),
                });
                mgr.handleDesktopFrame(tunnelId, { type: "res_end", reqId });
              }
            });
          }
        },
        close() {},
      };
    };

    const ws1 = makeFakeWs();
    const tunnelId = await mgr.registerTunnel("secret-tunnel-one-0000000000000000", ws1);

    try {
      // HTML response on shared origin must strip set-cookie + add nosniff + sandbox CSP
      const htmlRes = await mgr.forwardHttp(tunnelId, new Request(`http://mem.ihasy.com/api/relay/t/${tunnelId}/xss`), "/xss");
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("set-cookie")).toBeNull();
      expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(htmlRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

      // SVG response must also be sandboxed
      const svgRes = await mgr.forwardHttp(tunnelId, new Request(`http://mem.ihasy.com/api/relay/t/${tunnelId}/svg`), "/svg");
      expect(svgRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

      // Blind tunnel JSON API response stays un-sandboxed while still stripping set-cookie and adding nosniff
      const jsonRes = await mgr.forwardHttp(tunnelId, new Request(`http://mem.ihasy.com/api/relay/t/${tunnelId}/api/health`), "/api/health");
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get("set-cookie")).toBeNull();
      expect(jsonRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(jsonRes.headers.get("content-security-policy")).toBeNull();
      expect(await jsonRes.json()).toEqual({ ok: true });

      // Dedicated publicOrigin skips forced sandbox CSP ONLY when the request actually arrived on that isolated host
      mgr.configure({ publicOrigin: "https://relay.example.com" });
      const isolatedHtml = await mgr.forwardHttp(tunnelId, new Request(`https://relay.example.com/api/relay/t/${tunnelId}/xss`), "/xss");
      expect(isolatedHtml.headers.get("content-security-policy")).toBeNull();
      expect(isolatedHtml.headers.get("x-content-type-options")).toBe("nosniff");

      // Legacy main host MUST remain strictly sandboxed even when publicOrigin is configured
      const legacyHostHtml = await mgr.forwardHttp(
        tunnelId,
        new Request(`https://mem.ihasy.com/api/relay/t/${tunnelId}/xss`, { headers: { host: "mem.ihasy.com" } }),
        "/xss",
      );
      expect(legacyHostHtml.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(legacyHostHtml.headers.get("set-cookie")).toBeNull();

      // IP connect rate limiting
      for (let i = 0; i < 5; i++) expect(mgr.allowConnectFromIp("203.0.113.10")).toBe(true);
      expect(mgr.allowConnectFromIp("203.0.113.10")).toBe(false);
      expect(mgr.allowConnectFromIp("203.0.113.11")).toBe(true);

      // Per-tunnel maxPendingPerTunnel limit (2 allowed, 3rd returns 429)
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = mgr.forwardHttp(tunnelId, new Request(`http://mem.ihasy.com/api/relay/t/${tunnelId}/hang`, { signal: ac1.signal }), "/hang");
      const p2 = mgr.forwardHttp(tunnelId, new Request(`http://mem.ihasy.com/api/relay/t/${tunnelId}/hang`, { signal: ac2.signal }), "/hang");
      const overflowRes = await mgr.forwardHttp(tunnelId, new Request(`http://mem.ihasy.com/api/relay/t/${tunnelId}/api/health`), "/api/health");
      expect(overflowRes.status).toBe(429);
      ac1.abort();
      ac2.abort();
      await Promise.allSettled([p1, p2]);

      // Global maxTunnels limit (2 allowed, 3rd rejected)
      await mgr.registerTunnel("secret-tunnel-two-0000000000000000", makeFakeWs());
      await expect(mgr.registerTunnel("secret-tunnel-three-00000000000000", makeFakeWs())).rejects.toThrow();
    } finally {
      mgr.close();
    }
  });

  it("readBoundedBody returns null when chunked streams exceed maxBytes without buffering unbounded data", async () => {
    const chunks = [new Uint8Array(600), new Uint8Array(600)];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const ch of chunks) controller.enqueue(ch);
        controller.close();
      },
    });
    const req = new Request("http://localhost/upload", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(await readBoundedBody(req, 1000)).toBeNull();
  });
});

// ============================================================================
// Task 2: Custom AI endpoint SSRF protection
// ============================================================================
describe("Task 2: SSRF protection on PUT /api/profile/llm and safeFetch", () => {
  it("PUT /api/profile/llm rejects private base_url and fallback_base_url in non-standalone mode without allowlist", async () => {
    const user = makeFakeUser(USER_A, "member");
    const token = await createAccessToken(user.id, user.role, SECRET, 60);
    const app = createApp({
      settings: makeSettings({ MEMENTO_ALLOWED_MODEL_HOSTS: "" }),
      db: makeQueueDb([[user], [user]]),
      redis: () => null,
    });

    const r1 = await app.request("/api/profile/llm", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ base_url: "http://169.254.169.254/latest/meta-data", api_key: "sk-test", model: "x" }),
    });
    expect(r1.status).toBe(403);

    const r2 = await app.request("/api/profile/llm", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        base_url: "",
        fallback_base_url: "http://127.0.0.1:8000/v1",
        fallback_api_key: "sk-test",
        fallback_model: "x",
      }),
    });
    expect(r2.status).toBe(403);
  });

  it("safeFetch blocks private IPs, blocks redirects without following them, and summarizes upstream error safely", async () => {
    await expect(safeFetch("http://127.0.0.1:9999/secret", {}, { allowPrivate: false })).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(safeFetch("http://169.254.169.254/latest", {}, { allowPrivate: false })).rejects.toBeInstanceOf(SsrfBlockedError);

    // Local redirect server (allowed via allowPrivate so redirect check is exercised)
    const srv = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" });
      res.end("INTERNAL_SECRET_LEAK");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      await expect(
        safeFetch(`http://127.0.0.1:${port}/redir`, {}, { allowPrivate: true, rejectRedirects: true }),
      ).rejects.toBeInstanceOf(SsrfBlockedError);
    } finally {
      srv.close();
    }

    const summary = await safeUpstreamErrorSummary(new Response("secret internal token=abc123456", { status: 502 }), {
      stripBody: true,
    });
    expect(summary).toContain("502");
    expect(summary).not.toContain("abc123456");
  });

  it("ai-provider, rerank, and embedding reject user-custom private endpoints while allowing allowlisted hosts", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const settings = makeSettings({ MEMENTO_ALLOWED_MODEL_HOSTS: "" });

    // Custom private chat endpoint -> blocked before fetch
    await expect(
      callChatCompletion(settings, null, [{ role: "user", content: "hi" }], {
        customSettings: { base_url: "http://127.0.0.1:11434/v1", api_key: "sk-x", model: "m" },
      }),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Custom private rerank endpoint -> blocked before fetch
    const customRerank = markUserCustomRerank({
      ...settings,
      rerankEnabled: true,
      rerankApiUrl: "http://127.0.0.1:18003/rerank",
      rerankModel: "bge",
      rerankApiKey: "k",
    });
    const rr = await rerankPassages(customRerank, "q", [
      { id: "1", text: "doc1" },
      { id: "2", text: "doc2" },
    ]);
    expect(rr.used).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Custom private embedding endpoint -> blocked before fetch
    const customEmb = markUserCustomEmbedding({
      ...settings,
      embeddingApiUrl: "http://127.0.0.1:18002/v1/embeddings",
      embeddingModel: "bge",
      embeddingApiKey: "k",
    });
    const emb = await callEmbeddingServer(customEmb, null, ["hello"]);
    expect(emb).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Task 3: Multi-tenant data isolation
// ============================================================================
describe("Task 3: Multi-tenant isolation on ask-conversations & devices purge", () => {
  it("ask-conversations source contains zero isNull(askConversations.userId) bypasses and returns 404 for foreign conversations", async () => {
    const src = await readFile(new URL("../src/routes/ask-conversations.ts", import.meta.url), "utf8");
    expect(src).not.toContain("isNull(askConversations.userId)");

    const user = makeFakeUser(USER_A, "member");
    const token = await createAccessToken(user.id, user.role, SECRET, 60);
    const app = createApp({
      settings: makeSettings(),
      // auth lookup -> [user]; ask_conversations strict userId query -> [] (not found)
      db: makeQueueDb([[user], []]),
      redis: () => null,
    });
    const res = await app.request("/api/ask/conversations/22222222-2222-4222-8222-222222222222", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });

  it("migrate.ts backfills legacy ask_conversations WHERE user_id IS NULL to active owner", async () => {
    const migSrc = await readFile(new URL("../src/db/migrate.ts", import.meta.url), "utf8");
    expect(migSrc).toContain("UPDATE ask_conversations SET user_id = ${owner.id}::uuid WHERE user_id IS NULL");
  });

  it("devices.ts purgeDeviceData runs inside a single transaction and scopes knowledge_entities by machine.userId", async () => {
    const devSrc = await readFile(new URL("../src/routes/devices.ts", import.meta.url), "utf8");
    expect(devSrc).toContain("async function purgeDeviceData");
    expect(devSrc).toContain("db.transaction(async (tx) =>");
    expect(devSrc).toContain("eq(knowledgeEntities.userId, machine.userId)");
    expect(devSrc).toContain("touchedProjectIds");
  });
});

// ============================================================================
// Task 4: storage_object_refs, MinIO orphan GC cursor & Bucket Lifecycle
// ============================================================================
describe("Task 4: MinIO orphan GC cursor, storage_object_refs & safe bucket lifecycle", () => {
  it("persists S3 ContinuationToken in Redis across GC runs, covers all 5 prefixes, and skips keys present in storage_object_refs without scanning turns", async () => {
    const redis = new MemoryRedis();
    const s3TokensSeen: Array<{ prefix: string; token?: string }> = [];
    const deletedS3Keys: string[] = [];
    const oldDate = new Date(Date.now() - 48 * 3600_000);

    const fakeS3 = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (cmd.constructor.name === "ListObjectsV2Command") {
          const prefix = String(cmd.input.Prefix || "");
          const tok = cmd.input.ContinuationToken as string | undefined;
          s3TokensSeen.push({ prefix, token: tok });
          if (prefix === "files/u/" && !tok) {
            return {
              Contents: [{ Key: `files/u/${USER_A}/keep-me.pdf`, LastModified: oldDate }],
              IsTruncated: true,
              NextContinuationToken: "tok-page-2",
            };
          }
          if (prefix === "files/u/" && tok === "tok-page-2") {
            return {
              Contents: [{ Key: `files/u/${USER_A}/orphan-page2.pdf`, LastModified: oldDate }],
              IsTruncated: false,
            };
          }
          return { Contents: [], IsTruncated: false };
        }
        if (cmd.constructor.name === "DeleteObjectCommand") {
          deletedS3Keys.push(String(cmd.input.Key));
          return {};
        }
        return {};
      },
    } as unknown as S3Client;

    const settings = makeSettings({ MEMENTO_S3_ENDPOINT: "http://minio.local:9000", MEMENTO_S3_BUCKET: "memento" });
    let legacyChecks = 0;

    // Run 1: keep-me.pdf is in storage_object_refs -> 0 legacy scans, cursor saved as "tok-page-2"
    const dbRun1 = {
      select: (cols: Record<string, unknown>) => {
        const isRefQuery = "objectKey" in cols;
        if (!isRefQuery) legacyChecks++;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => chain,
          limit: () => Promise.resolve(isRefQuery ? [{ objectKey: `files/u/${USER_A}/keep-me.pdf` }] : []),
        };
        return chain;
      },
    } as unknown as Db;

    // maxScan=50 -> perPrefixQuota=10, page 1 returns 1 item and IsTruncated=true, page 2 is fetched in same run or cursor persisted.
    // Force per-run cap=1 by setting maxScan=1 so Run 1 stops after page 1 and persists ContinuationToken!
    const r1 = await cleanupOrphanUploadedFiles(dbRun1, settings, 24 * 3600_000, 1, {
      redis: redis as unknown as Redis,
      client: fakeS3,
    });
    expect(r1.scanned).toBe(1);
    expect(r1.skippedByRefTable).toBe(1);
    expect(r1.legacyChecked).toBe(0);
    expect(legacyChecks).toBe(0);
    expect(redis.kv.get("memento:gc:s3_cursor:files/u/")).toBe("tok-page-2");

    // Run 2: resumes from tok-page-2, finds orphan-page2.pdf, clears cursor on end!
    const r2 = await cleanupOrphanUploadedFiles(
      makeQueueDb([[], []]), // storage_object_refs miss, legacy miss
      settings,
      24 * 3600_000,
      10,
      { redis: redis as unknown as Redis, client: fakeS3 },
    );
    expect(r2.scanned).toBe(1);
    expect(s3TokensSeen.some((x) => x.prefix === "files/u/" && x.token === "tok-page-2")).toBe(true);
    expect(redis.kv.has("memento:gc:s3_cursor:files/u/")).toBe(false);
    // All 5 prefixes scanned in Run 2
    for (const p of ORPHAN_GC_PREFIXES) {
      expect(s3TokensSeen.some((x) => x.prefix === p)).toBe(true);
    }
    expect(deletedS3Keys).toEqual([`files/u/${USER_A}/orphan-page2.pdf`]);
  });

  it("ensureBucketLifecycle configures ONLY backups/ (90d) and incomplete multipart (1d) and NEVER touches filmkit-backups/", async () => {
    let putRules: unknown[] | null = null;
    const existingRules = [
      { ID: "custom-rule", Status: "Enabled", Filter: { Prefix: "custom/" }, Expiration: { Days: 365 } },
    ];
    let storedRules = [...existingRules];
    let putCount = 0;

    const fakeS3 = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (cmd.constructor.name === "HeadBucketCommand") return {};
        if (cmd.constructor.name === "GetBucketLifecycleConfigurationCommand") {
          return { Rules: storedRules };
        }
        if (cmd.constructor.name === "PutBucketLifecycleConfigurationCommand") {
          putCount++;
          const cfg = cmd.input.LifecycleConfiguration as { Rules: typeof storedRules };
          putRules = cfg.Rules;
          storedRules = cfg.Rules;
          return {};
        }
        return {};
      },
    } as unknown as S3Client;

    const settings = makeSettings({ MEMENTO_S3_ENDPOINT: "http://minio.local:9000", MEMENTO_S3_BUCKET: "memento" });
    const first = await ensureBucketLifecycle(settings, { client: fakeS3 });
    expect(first.applied).toBe(true);
    expect(putCount).toBe(1);
    expect(putRules).toBeTruthy();

    // Critical safety invariant: NO rule may ever match or expire filmkit-backups/
    const serialized = JSON.stringify(putRules);
    expect(serialized).not.toContain("filmkit-backups");
    expect(JSON.stringify(BUCKET_LIFECYCLE_RULES)).not.toContain("filmkit-backups");
    expect(serialized).toContain("backups/");
    expect(serialized).toContain("cache/");
    expect(serialized).toContain("memento-cache-expire-7d");
    expect(serialized).toContain("custom/");
    expect(serialized).toContain("AbortIncompleteMultipartUpload");

    // Idempotent second call must not issue another PutBucketLifecycleConfiguration
    const second = await ensureBucketLifecycle(settings, { client: fakeS3 });
    expect(second.applied).toBe(false);
    expect(second.skipped).toBe("already_configured");
    expect(putCount).toBe(1);
  });

  it("ensureBucketLifecycle gracefully falls back to expiration-only rules when MinIO rejects AbortIncompleteMultipartUpload XML", async () => {
    let storedRules: Array<Record<string, unknown>> = [];
    const fakeMinio = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (cmd.constructor.name === "HeadBucketCommand") return {};
        if (cmd.constructor.name === "GetBucketLifecycleConfigurationCommand") {
          return { Rules: storedRules };
        }
        if (cmd.constructor.name === "PutBucketLifecycleConfigurationCommand") {
          const cfg = cmd.input.LifecycleConfiguration as { Rules: Array<Record<string, unknown>> };
          if (cfg.Rules.some((r) => r.AbortIncompleteMultipartUpload)) {
            throw new Error("The XML you provided was not well-formed or did not validate against our published schema");
          }
          storedRules = cfg.Rules;
          return {};
        }
        return {};
      },
    } as unknown as S3Client;

    const settings = makeSettings({ MEMENTO_S3_ENDPOINT: "http://minio.local:9000", MEMENTO_S3_BUCKET: "memento" });
    const first = await ensureBucketLifecycle(settings, { client: fakeMinio });
    expect(first.applied).toBe(true);
    expect(storedRules).toHaveLength(2);
    expect(JSON.stringify(storedRules)).toContain("backups/");
    expect(JSON.stringify(storedRules)).toContain("cache/");
    expect(JSON.stringify(storedRules)).not.toContain("filmkit-backups");

    const second = await ensureBucketLifecycle(settings, { client: fakeMinio });
    expect(second.applied).toBe(false);
    expect(second.skipped).toBe("already_configured");
  });
});

// ============================================================================
// Task 5: Daily retention, lock_timeout, CONCURRENTLY & redundant index cleanup
// ============================================================================
describe("Task 5: Table retention, migration lock_timeout, CONCURRENTLY & redundant indexes", () => {
  it("runDailyTableRetention keeps device_tasks and document_versions permanent by default, honors MEMENTO_TABLE_RETENTION_ENABLED=false, and trims/prunes only when explicitly opted in", async () => {
    // 1) Default settings: NEVER trims device_tasks or deletes document_versions; only prunes 30d metrics_snapshots
    const defaultExecuted: string[] = [];
    const defaultDb = makeQueueDb([], {
      onExecute: (q) => {
        defaultExecuted.push(JSON.stringify(q));
        return [{ id: "m1" }];
      },
    });
    const defaultRes = await runDailyTableRetention({ db: defaultDb, settings: makeSettings(), redis: () => null });
    expect(defaultRes).toEqual({ tasks_trimmed: 0, document_versions_deleted: 0, metrics_snapshots_deleted: 1 });
    expect(defaultExecuted).toHaveLength(1);
    expect(defaultExecuted[0]).toContain("metrics_snapshots");

    // 2) Master switch disabled: skips all tables including metrics_snapshots
    const disabledExecuted: string[] = [];
    const disabledDb = makeQueueDb([], {
      onExecute: (q) => {
        disabledExecuted.push(JSON.stringify(q));
        return [];
      },
    });
    const disabledRes = await runDailyTableRetention({
      db: disabledDb,
      settings: makeSettings({ MEMENTO_TABLE_RETENTION_ENABLED: "false" }),
      redis: () => null,
    });
    expect(disabledRes).toEqual({ tasks_trimmed: 0, document_versions_deleted: 0, metrics_snapshots_deleted: 0, skipped: true });
    expect(disabledExecuted).toHaveLength(0);

    // 3) Explicit opt-in via env vars: trims >30d terminal device_tasks and prunes >20 & >30d document_versions
    const executed: string[] = [];
    const fakeDb = makeQueueDb([], {
      onExecute: (q) => {
        const text = JSON.stringify(q);
        executed.push(text);
        return executed.length === 1 ? [{ id: "t1" }, { id: "t2" }] : [{ id: "v1" }];
      },
    });
    const res = await runDailyTableRetention({
      db: fakeDb,
      settings: makeSettings({ MEMENTO_TASK_RETENTION_DAYS: "30", MEMENTO_DOC_VERSIONS_RETENTION_DAYS: "30" }),
      redis: () => null,
    });
    expect(res.tasks_trimmed).toBe(2);
    expect(res.document_versions_deleted).toBe(1);
    expect(res.metrics_snapshots_deleted).toBe(1);
    expect(executed[0]).toContain("device_tasks");
    expect(executed[0]).toContain("system_prompt_append");
    expect(executed[1]).toContain("document_versions");
    expect(executed[1]).toContain("row_number()");
    expect(executed[2]).toContain("metrics_snapshots");
    expect(SCHEDULED_JOBS.some((j) => j.name === "daily-table-retention")).toBe(true);
  });

  it("migrate.ts uses 5s lock_timeout, CONCURRENTLY on all indexes, drops 8 redundant indexes including summary/name/obs_content trgm, and keeps idx_doc_versions_doc_synced & idx_documents_title_trgm", async () => {
    expect(ALTER_LOCK_TIMEOUT).toBe("5s");
    expect(CURRENT_SCHEMA_VERSION).toBe("20261230_022_pr_watches_and_attention_dismissals");
    expect(IDEMPOTENT_TABLES.join("\n")).toContain("conversation_messages_removed");
    expect(IDEMPOTENT_TABLES.join("\n")).toContain("storage_object_refs");
    expect(IDEMPOTENT_TABLES.join("\n")).toContain("system_settings");
    expect(IDEMPOTENT_TABLES.join("\n")).toContain("metrics_snapshots");

    for (const stmt of IDEMPOTENT_INDEXES) {
      expect(stmt).toMatch(/^CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS /);
    }
    const idxJoined = IDEMPOTENT_INDEXES.join("\n");
    expect(idxJoined).toContain("idx_doc_versions_doc_synced");
    expect(idxJoined).toContain("idx_pending_deltas_doc_created");
    expect(idxJoined).toContain("idx_documents_title_trgm");
    expect(idxJoined).toContain("idx_knowledge_entities_search_trgm");
    expect(idxJoined).toContain("idx_conv_msg_removed_doc");
    for (const dropped of [
      "ix_users_wechat_openid",
      "idx_observation_entity",
      "ix_user_memories_parent_id",
      "ix_user_memories_tree_path",
      "idx_user_memories_embedding_hnsw",
      "idx_knowledge_entities_summary_trgm",
      "idx_knowledge_entities_name_trgm",
      "idx_knowledge_obs_content_trgm",
    ]) {
      expect(idxJoined).not.toContain(` ${dropped} `);
      expect(REDUNDANT_INDEX_DROPS.join("\n")).toContain(`DROP INDEX CONCURRENTLY IF EXISTS ${dropped}`);
    }
  });
});

// ============================================================================
// Task 6: Cache invalidation without SCAN & ingest post-commit batch flush
// ============================================================================
describe("Task 6: Redis cacheDeletePrefix without SCAN & post-commit ingest flush", () => {
  it("cacheSet + cacheDeletePrefix invalidates via O(1) prefix epoch INCR and NEVER calls redis.scan/sadd/smembers", async () => {
    const r = new MemoryRedis();
    const redis = r as unknown as Redis;
    await cacheSet(redis, "ask_conv_list:u1:all:500:0", [{ id: 1 }], 60);
    await cacheSet(redis, "ask_conv_list:u1:dev1:500:0", [{ id: 2 }], 60);
    await cacheSet(redis, "ask_conv_list:u2:all:500:0", [{ id: 3 }], 60);

    const removed = await cacheDeletePrefix(redis, "ask_conv_list:u1:");
    expect(removed).toBe(2);
    expect(r.scanCalls).toBe(0);
    expect(r.saddCalls).toBe(0);
    expect(r.smembersCalls).toBe(0);
    expect(r.incrCalls).toBe(1);
    expect(await cacheGet(redis, "ask_conv_list:u1:all:500:0")).toBeNull();
    expect(await cacheGet(redis, "ask_conv_list:u2:all:500:0")).toEqual([{ id: 3 }]);
  });

  it("flushIngestSideEffects deduplicates prefixes across batch files and avoids SELECT COUNT(*) on tools", async () => {
    const r = new MemoryRedis();
    const redis = r as unknown as Redis;
    await cacheSet(redis, "dashboard:u1:home", { a: 1 }, 60);
    const fx = createIngestSideEffects();
    fx.cachePrefixes.add("dashboard:u1:");
    fx.cachePrefixes.add("dashboard:u1:");
    await flushIngestSideEffects(makeQueueDb([]), redis, fx);
    expect(r.published.filter((p) => p.msg.includes("dashboard:u1:"))).toHaveLength(1);
    expect(await cacheGet(redis, "dashboard:u1:home")).toBeNull();

    const ingestSrc = await readFile(new URL("../src/services/ingest-service.ts", import.meta.url), "utf8");
    expect(ingestSrc).not.toContain("totalFiles: Number(cntRow?.c ?? 0)");
  });
});

// ============================================================================
// Task 7: Single-request openRangeStream, storeVideoStream & 24h signed URLs
// ============================================================================
describe("Task 7: openRangeStream, storeVideoStream & 24h media URL signing window", () => {
  it("openRangeStream issues a single S3 GetObjectCommand with Range header and streams directly", async () => {
    let calls = 0;
    let seenRange = "";
    const fakeS3 = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        calls++;
        seenRange = String(cmd.input.Range || "");
        return { Body: Readable.from([Buffer.from("0123456789")]) };
      },
    } as unknown as S3Client;
    const settings = makeSettings({ MEMENTO_S3_ENDPOINT: "http://minio.local:9000", MEMENTO_S3_BUCKET: "memento" });
    const stream = await openRangeStream(settings, `files/u/${USER_A}/doc.bin`, 10, 19, { kind: "file", client: fakeS3 });
    expect(stream).not.toBeNull();
    const text = await new Response(stream).text();
    expect(text).toBe("0123456789");
    expect(calls).toBe(1);
    expect(seenRange).toBe("bytes=10-19");
  });

  it("storeVideoStream writes local streamed MP4 without buffering and honors minBytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-vstream-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
      const small = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(100));
          c.close();
        },
      });
      expect(await storeVideoStream(settings, USER_A, "short.mp4", small, "video/mp4", { minBytes: 4096 })).toBeNull();

      const payload = Buffer.alloc(6000, 0x42);
      const valid = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(payload.subarray(0, 3000));
          c.enqueue(payload.subarray(3000));
          c.close();
        },
      });
      const stored = await storeVideoStream(settings, USER_A, "ep1.mp4", valid, "video/mp4", { minBytes: 4096 });
      expect(stored).not.toBeNull();
      expect(stored!.sizeBytes).toBe(6000);
      expect(stored!.canonicalUrl).toMatch(/^\/api\/media\/video\/videos\/u\//);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("media signed URLs tighten default expiry to 12h..24h smooth dual window", () => {
    expect(MEDIA_URL_PERIOD).toBe(12 * 3600);
    const now = 1_800_000_000;
    for (const url of [
      signMediaUrl("/api/media/image/ab/hash.png", SECRET, now),
      signVideoUrl(`/api/media/video/videos/u/${USER_A}/clip.mp4`, SECRET, now),
      signFileUrl(`/api/media/file/files/u/${USER_A}/doc.pdf`, SECRET, now),
    ]) {
      const exp = Number(new URL(url, "http://localhost").searchParams.get("exp"));
      expect(exp - now).toBeGreaterThanOrEqual(12 * 3600);
      expect(exp - now).toBeLessThanOrEqual(24 * 3600);
    }
  });
});

// ============================================================================
// Task 8: /health/ready, pulse-runner, plan-service pub/sub, K8s hardening
// ============================================================================
describe("Task 8: /health/ready, multi-replica coordination, media cache dir & K8s hardening", () => {
  it("/health/ready returns 200 when healthy and 503 immediately when draining or DB fails", async () => {
    const app = createApp({ settings: makeSettings(), db: makeQueueDb([[{ "?column?": 1 }]]), redis: () => null });
    expect(isServerDraining()).toBe(false);
    const ok = await app.request("/health/ready");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { status: string }).status).toBe("ok");

    setServerDraining(true);
    const draining = await app.request("/health/ready");
    expect(draining.status).toBe(503);
    expect(((await draining.json()) as { status: string }).status).toBe("draining");
    setServerDraining(false);

    const brokenDb = { execute: () => Promise.reject(new Error("db down")) } as unknown as Db;
    const appBroken = createApp({ settings: makeSettings(), db: brokenDb, redis: () => null });
    const bad = await appBroken.request("/health/ready");
    expect(bad.status).toBe(503);
    expect(((await bad.json()) as { status: string }).status).toBe("not_ready");
  });

  it("weekly-db-backup reports kind=weekly-db-stats-snapshot and getMediaCacheDir caches its probe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-backup-snap-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
      const res = await runWeeklyBackup({
        db: makeQueueDb([[{ name: "users", live_rows: 5, dead_rows: 0, total_bytes: 8192 }]]),
        settings,
        redis: () => null,
      });
      expect(res.kind).toBe("weekly-db-stats-snapshot");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const d1 = await getMediaCacheDir();
    const d2 = await getMediaCacheDir();
    expect(d1).toBe(d2);
    expect(d1.length).toBeGreaterThan(0);
  });

  it("wakePlanRunner broadcasts cross-replica wake over Redis Pub/Sub when cluster is available", () => {
    const pubSpy = vi.spyOn(cluster, "publish").mockImplementation(() => {});
    const prevAvail = cluster.available;
    cluster.available = true;
    try {
      wakePlanRunner();
      expect(pubSpy).toHaveBeenCalledWith(PLAN_WAKE_CHANNEL, expect.objectContaining({ kind: "wake" }));
    } finally {
      cluster.available = prevAvail;
    }
  });

  it("K8s manifests and web Dockerfile enforce readiness, memory headroom, and non-root security contexts", async () => {
    const apiYaml = await readFile(new URL("../../../deploy/k8s/api-ts.yaml", import.meta.url), "utf8");
    expect(apiYaml).toContain("path: /health/ready");
    expect(apiYaml).toMatch(/cpu:\s*250m,\s*memory:\s*(?:512Mi|1Gi)/);
    expect(apiYaml).toContain("--max-old-space-size=1536");

    const webYaml = await readFile(new URL("../../../deploy/k8s/web.yaml", import.meta.url), "utf8");
    expect(webYaml).toContain("runAsNonRoot: true");
    expect(webYaml).toContain("runAsUser: 1000");

    const webDocker = await readFile(new URL("../../../apps/web/Dockerfile", import.meta.url), "utf8");
    expect(webDocker).toContain("USER node");
    expect(webDocker).toContain("--chown=node:node");

    const studioYaml = await readFile(new URL("../../../deploy/k8s/studio.yaml", import.meta.url), "utf8");
    expect(studioYaml).toContain("allowPrivilegeEscalation: false");
    expect(studioYaml).toContain("RuntimeDefault");
  });
});

// ============================================================================
// Task 9: Cleanliness, shared libs, pulse active-only, JSON 500 & x-request-id
// ============================================================================
describe("Task 9: Shared libs, no personal hardcodes, active-only pulse & JSON 500 with request_id", () => {
  it("parseByteRangeOrNull and parseByteRangeStrict implement RFC 9110 uniformly", () => {
    expect(parseByteRangeOrNull("bytes=0-9", 100)).toEqual([0, 9]);
    expect(parseByteRangeOrNull("bytes=-10", 100)).toEqual([90, 99]);
    expect(parseByteRangeOrNull("bytes=200-300", 100)).toBeNull();
    expect(parseByteRangeStrict("bytes=10-19", 100)).toEqual([10, 19, 206]);
    expect(parseByteRangeStrict(null, 100)).toEqual([0, 99, 200]);
    expect(() => parseByteRangeStrict("bytes=200-300", 100)).toThrow();
  });

  it("ResilientKv degrades cleanly to bounded local LRU/TTL when Redis is absent or fails", async () => {
    const kv = new ResilientKv({ name: "test-kv", maxEntries: 16, getRedis: () => null });
    for (let i = 0; i < 18; i++) {
      await kv.set(`k${i}`, JSON.stringify({ n: i }), 60);
    }
    // Oldest keys evicted once > maxEntries (16)
    expect(await kv.get("k0")).toBeNull();
    expect(await kv.get("k1")).toBeNull();
    expect(await kv.get("k17")).toBe(JSON.stringify({ n: 17 }));
  });

  it("removes personal username hardcodes and restricts pulse-runner to active users only", async () => {
    const projSrc = await readFile(new URL("../src/routes/projects.ts", import.meta.url), "utf8");
    const dreamSrc = await readFile(new URL("../src/services/dreaming-service.ts", import.meta.url), "utf8");
    expect(projSrc.toLowerCase()).not.toContain("haixingdong");
    expect(projSrc.toLowerCase()).not.toContain("donghaixing");
    expect(dreamSrc.toLowerCase()).not.toContain("haixingdong");
    expect(dreamSrc.toLowerCase()).not.toContain("donghaixing");

    const pulseSrc = await readFile(new URL("../src/services/pulse-runner.ts", import.meta.url), "utf8");
    expect(pulseSrc).toContain('eq(users.status, "active")');
    expect(pulseSrc).not.toContain('["active", "pending"]');
  });

  it("returns structured JSON { detail, request_id } on unhandled 500 and echoes x-request-id on every response", async () => {
    const crashingDb = {
      select: () => {
        throw new Error("boom-unexpected");
      },
      execute: () => Promise.resolve([]),
    } as unknown as Db;
    const app = createApp({ settings: makeSettings(), db: crashingDb, redis: () => null });

    const okRes = await app.request("/health", { headers: { "x-request-id": "req-custom-42" } });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-request-id")).toBe("req-custom-42");

    const errRes = await app.request("/api/public/stats", { headers: { "x-request-id": "req-err-99" } });
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("content-type")).toContain("application/json");
    expect(errRes.headers.get("x-request-id")).toBe("req-err-99");
    const body = (await errRes.json()) as { detail: string; request_id: string };
    expect(body.detail).toBe("Internal Server Error");
    expect(body.request_id).toBe("req-err-99");
  });

  it("local orphan GC scans stale objects under images/ and videos/u/ in addition to files/u/", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-local-gc-5p-"));
    try {
      const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
      const key = `videos/u/${USER_A}/abandoned.mp4`;
      await uploadBytes(settings, key, Buffer.from("fake-video"), "video/mp4");
      const fullPath = join(dir, key);
      const old = new Date(Date.now() - 48 * 3600_000);
      await utimes(fullPath, old, old);

      const res = await cleanupOrphanUploadedFiles(makeQueueDb([[], []]), settings, 24 * 3600_000, 50);
      expect(res.scanned).toBe(1);
      expect(res.deleted).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// Closing gaps (Tasks 1–5): storage_object_refs backfill, trgm dedupe,
// system_settings dynamic config, MinIO shared device media cache & projects split
// ============================================================================
describe("Closing gaps: storage_object_refs backfill, trgm dedupe, system_settings, shared media cache & projects split", () => {
  it("extractStorageKeysFromValue & backfillStorageObjectRefs paginate by cursor, insert all 5 prefixes with ON CONFLICT DO NOTHING, and skip idempotently via Redis", async () => {
    const conv1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const conv2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const sha = "a".repeat(64);
    const extracted = extractStorageKeysFromValue(
      {
        content: [
          `see /api/media/file/files/u/${USER_A}/aa/doc_1.pdf?exp=1&sig=x`,
          `img /api/media/image/aa/${sha}.png?exp=1&sig=y`,
          `vid /api/media/video/videos/u/${USER_A}/clip.mp4`,
          `local /tmp/memento_images/c1/image_01.png`,
        ].join("\n"),
        attachments: [{ local_path: "/data2/memento/attachments/c1/att_01_report.pdf" }],
      },
      USER_A,
    );
    expect(extracted).toEqual(
      expect.arrayContaining([
        `files/u/${USER_A}/aa/doc_1.pdf`,
        `images/aa/${sha}.png`,
        `videos/u/${USER_A}/clip.mp4`,
        `chat-images/${USER_A}/c1/image_01.png`,
        `chat-attachments/${USER_A}/c1/att_01_report.pdf.ref`,
      ]),
    );

    const pages = [
      [
        {
          conversation_id: conv1,
          turn_index: 0,
          user_id: USER_A,
          payload: { content: `/api/media/file/files/u/${USER_A}/aa/a1.pdf`, images: [`/api/media/image/aa/${sha}.png`] },
        },
        {
          conversation_id: conv1,
          turn_index: 1,
          user_id: USER_A,
          payload: { content: `/api/media/video/videos/u/${USER_A}/v1.mp4` },
        },
      ],
      [
        {
          conversation_id: conv2,
          turn_index: 0,
          user_id: USER_A,
          payload: { content: `/tmp/memento_images/c2/image_99.jpg and /tmp/memento_attachments/c2/att_99.txt` },
        },
      ],
    ];
    let execCalls = 0;
    const insertedBatches: Array<Record<string, unknown>> = [];
    const fakeDb = {
      execute: async () => pages[execCalls++] ?? [],
      insert: () => ({
        values: (rows: Array<Record<string, unknown>>) => ({
          onConflictDoNothing: async () => {
            insertedBatches.push(...rows);
            return [];
          },
        }),
      }),
    } as unknown as Db;

    const redis = new MemoryRedis();
    const r1 = await backfillStorageObjectRefs(fakeDb, { redis: redis as unknown as Redis, batchSize: 2 });
    expect(r1.skipped).toBe(false);
    expect(r1.batches).toBe(2);
    expect(r1.scannedTurns).toBe(3);
    expect(r1.insertedRefs).toBe(5);
    expect(insertedBatches.map((r) => r.objectKey)).toEqual(
      expect.arrayContaining([
        `files/u/${USER_A}/aa/a1.pdf`,
        `images/aa/${sha}.png`,
        `videos/u/${USER_A}/v1.mp4`,
        `chat-images/${USER_A}/c2/image_99.jpg`,
        `chat-attachments/${USER_A}/c2/att_99.txt.ref`,
      ]),
    );
    expect(redis.kv.get(STORAGE_REFS_BACKFILLED_KEY)).toBe("1");

    // Second call skips immediately without hitting DB
    const r2 = await backfillStorageObjectRefs(fakeDb, { redis: redis as unknown as Redis, batchSize: 2 });
    expect(r2.skipped).toBe(true);
    expect(r2.scannedTurns).toBe(0);
    expect(execCalls).toBe(2);

    // force: true bypasses the Redis marker
    execCalls = 0;
    const r3 = await backfillStorageObjectRefs(fakeDb, { redis: redis as unknown as Redis, batchSize: 2, force: true });
    expect(r3.skipped).toBe(false);
    expect(r3.scannedTurns).toBe(3);
  });

  it("memory.ts and orchestrator-tools.ts query the unified idx_knowledge_entities_search_trgm expression without separate summary ILIKE", async () => {
    const memSrc = await readFile(new URL("../src/routes/memory.ts", import.meta.url), "utf8");
    const orchSrc = await readFile(new URL("../src/services/orchestrator-tools.ts", import.meta.url), "utf8");
    expect(memSrc).toContain("coalesce(${knowledgeEntities.summary}, '')) ILIKE ${pattern}");
    expect(memSrc).not.toContain("ilike(knowledgeEntities.summary");
    expect(orchSrc).toContain("coalesce(${knowledgeEntities.summary}, '')) ILIKE ${pattern}");
    expect(orchSrc).not.toContain("ilike(knowledgeEntities.summary");
  });

  it("system_settings validates bounds, supports GET/PUT /api/admin/system-settings with audit log, L1/L2 caching, Pub/Sub invalidation & runtime wiring", async () => {
    const store = new Map<string, { key: string; value: unknown; updatedBy: string | null; updatedAt: string }>();
    const audited: Array<Record<string, unknown>> = [];
    const owner = makeFakeUser(USER_A, "owner");
    const viewer = makeFakeUser("22222222-2222-4222-8222-222222222222", "viewer");
    let currentActor = owner;
    let settingsSelects = 0;

    const fakeDb = {
      select: () => {
        let targetTable: unknown = null;
        const chain: Record<string, unknown> = {
          from: (tbl: unknown) => {
            targetTable = tbl;
            return chain;
          },
          where: () => chain,
          limit: async () => {
            const name = String((targetTable as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
            if (name === "users") return [currentActor];
            return [];
          },
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            const name = String((targetTable as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
            if (name === "system_settings") {
              settingsSelects += 1;
              return Promise.resolve([...store.values()]).then(res, rej);
            }
            return Promise.resolve([]).then(res, rej);
          },
        };
        return chain;
      },
      insert: (tbl: unknown) => ({
        values: (vals: Record<string, unknown>) => {
          const name = String((tbl as Record<symbol, unknown> | null)?.[Symbol.for("drizzle:Name")] ?? "");
          if (name === "access_logs") {
            audited.push(vals);
            return Promise.resolve([]);
          }
          return {
            onConflictDoUpdate: async () => {
              const k = String(vals.key);
              store.set(k, {
                key: k,
                value: vals.value,
                updatedBy: (vals.updatedBy as string | null) ?? null,
                updatedAt: String(vals.updatedAt ?? new Date().toISOString()),
              });
              return [];
            },
          };
        },
      }),
      delete: () => ({
        where: async () => {
          // Used when resetting a key to null
          store.delete("max_attachment_mb");
          return [];
        },
      }),
    } as unknown as Db;

    const redis = new MemoryRedis();
    const settings = makeSettings({ MEMENTO_MAX_ATTACHMENT_MB: "500", MEMENTO_AI_BALANCE_ALERT: "10" });
    const app = createApp({ settings, db: fakeDb, redis: () => redis as unknown as Redis });
    const ownerTok = await createAccessToken(owner.id, "owner", SECRET, 60);
    const viewerTok = await createAccessToken(viewer.id, "viewer", SECRET, 60);

    // Non-admin rejected with 403
    currentActor = viewer;
    const denied = await app.request("/api/admin/system-settings", {
      headers: { authorization: `Bearer ${viewerTok}` },
    });
    expect(denied.status).toBe(403);

    // Owner reads defaults matching frontend contract
    currentActor = owner;
    const get1 = await app.request("/api/admin/system-settings", {
      headers: { authorization: `Bearer ${ownerTok}` },
    });
    expect(get1.status).toBe(200);
    const body1 = (await get1.json()) as {
      items: Array<{ key: string; value: unknown; default_value: unknown; source: string; updated_at: string | null }>;
      values: Record<string, unknown>;
    };
    expect(body1.items).toHaveLength(10);
    expect(body1.values.max_attachment_mb).toBe(500);
    expect(body1.values.ai_balance_alert).toBe(10);
    expect(body1.values.task_retention_days).toBe(0);
    expect(body1.values.doc_versions_retention_days).toBe(0);
    expect(body1.values.metrics_retention_days).toBe(30);
    expect(body1.items.find((i) => i.key === "max_attachment_mb")?.source).toBe("default");
    expect(settingsSelects).toBe(1);

    // Validation rejects out-of-range & unknown keys
    const badRange = await app.request("/api/admin/system-settings", {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerTok}`, "content-type": "application/json" },
      body: JSON.stringify({ values: { max_attachment_mb: 5 } }),
    });
    expect(badRange.status).toBe(400);

    const badKey = await app.request("/api/admin/system-settings", {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerTok}`, "content-type": "application/json" },
      body: JSON.stringify({ values: { unknown_knob: 123 } }),
    });
    expect(badKey.status).toBe(400);

    // PUT updates overrides, writes Redis L2, publishes Pub/Sub bust, and records access_logs audit
    const put1 = await app.request("/api/admin/system-settings", {
      method: "PUT",
      headers: { authorization: `Bearer ${ownerTok}`, "content-type": "application/json" },
      body: JSON.stringify({ values: { max_attachment_mb: 1024, ai_balance_alert: 25, allow_public_registration: false } }),
    });
    expect(put1.status).toBe(200);
    const putBody = (await put1.json()) as {
      items: Array<{ key: string; value: unknown; source: string; updated_at: string | null }>;
      values: Record<string, unknown>;
      updated: string[];
    };
    expect(putBody.updated).toEqual(["max_attachment_mb", "ai_balance_alert", "allow_public_registration"]);
    expect(putBody.values.max_attachment_mb).toBe(1024);
    expect(putBody.values.ai_balance_alert).toBe(25);
    expect(putBody.values.allow_public_registration).toBe(false);
    expect(putBody.items.find((i) => i.key === "max_attachment_mb")?.source).toBe("override");
    expect(redis.kv.has(SYSTEM_SETTINGS_REDIS_KEY)).toBe(true);
    expect(redis.published.some((p) => p.ch === SYSTEM_SETTINGS_BUST_CHANNEL)).toBe(true);
    expect(audited.some((a) => a.action === "admin.system_settings.update")).toBe(true);

    // Runtime wiring: /api/media/config immediately reflects hot-updated max_attachment_mb=1024
    const mediaCfgRes = await app.request("/api/media/config", {
      headers: { authorization: `Bearer ${ownerTok}` },
    });
    expect(mediaCfgRes.status).toBe(200);
    expect(((await mediaCfgRes.json()) as { max_attachment_mb: number }).max_attachment_mb).toBe(1024);

    // Cross-replica Pub/Sub invalidation busts L1 so another pod's Redis update is seen immediately
    const selectsBeforeBust = settingsSelects;
    const rtCached = await getRuntimeSystemSettings(fakeDb, settings, redis as unknown as Redis);
    expect(rtCached.max_attachment_mb).toBe(1024);
    expect(settingsSelects).toBe(selectsBeforeBust); // served from L1

    // Simulate another pod updating Redis L2 & broadcasting bust
    redis.kv.set(
      SYSTEM_SETTINGS_REDIS_KEY,
      JSON.stringify({ max_attachment_mb: { value: 256, updatedAt: new Date().toISOString() } }),
    );
    handleSystemSettingsBustMessage({ origin: "other-replica-pod", updated: ["max_attachment_mb"] });
    const rtAfterBust = await getRuntimeSystemSettings(fakeDb, settings, redis as unknown as Redis);
    expect(rtAfterBust.max_attachment_mb).toBe(256);

    // Passing null restores default value (also accepts flat body shape)
    const resetRes = await updateSystemSettings(fakeDb, settings, redis as unknown as Redis, { max_attachment_mb: null }, owner.id);
    expect(resetRes.values.max_attachment_mb).toBe(500);
    expect(resetRes.items.find((i) => i.key === "max_attachment_mb")?.source).toBe("default");

    // Verify runHealthCheck imports & uses dynamic ai_balance_alert (sanity check with threshold=0 disables alert)
    const zeroSettings = makeSettings({
      MEMENTO_AI_BASE_URL: "https://api.deepseek.com/v1",
      MEMENTO_AI_API_KEY: "sk-test",
    });
    await updateSystemSettings(fakeDb, zeroSettings, null, { ai_balance_alert: 0 }, owner.id);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const hc = await runHealthCheck({ db: fakeDb, settings: zeroSettings, redis: () => null });
    expect(hc.balance_alerted).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Verify db/schema.sql defines system_settings & plan-service consumes dynamic plan settings
    const [schemaSql, planSrc, mainSrc] = await Promise.all([
      readFile(new URL("../db/schema.sql", import.meta.url), "utf8"),
      readFile(new URL("../src/services/plan-service.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/main.ts", import.meta.url), "utf8"),
    ]);
    expect(schemaSql).toContain("CREATE TABLE public.system_settings");
    expect(schemaSql).toContain("ADD CONSTRAINT system_settings_pkey PRIMARY KEY (key)");
    expect(planSrc).toContain("runtimeCfg.plan_max_concurrent_steps");
    expect(planSrc).toContain("runtimeCfg.plan_step_timeout_s");
    expect(mainSrc).toContain("backfillStorageObjectRefs");
    expect(mainSrc).toContain("backfill-storage-object-refs");
  });

  it("device-media-cache uses MinIO cache/device-media/<hash> as shared L2 cache, enforces <=100MB cap, streams ranges, and survives upload errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-shared-cache-"));
    const objects = new Map<string, { body: Buffer; contentType: string }>();
    let failPuts = false;
    const fakeS3 = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const name = cmd.constructor.name;
        if (name === "HeadBucketCommand") return {};
        if (name === "PutObjectCommand") {
          if (failPuts) throw new Error("minio transient 503");
          const key = String(cmd.input.Key);
          const rawBody = cmd.input.Body;
          const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody));
          objects.set(key, { body: buf, contentType: String(cmd.input.ContentType || "application/octet-stream") });
          return {};
        }
        if (name === "HeadObjectCommand") {
          const obj = objects.get(String(cmd.input.Key));
          if (!obj) {
            const err = new Error("NotFound");
            err.name = "NotFound";
            throw err;
          }
          return { ContentLength: obj.body.length, ContentType: obj.contentType };
        }
        if (name === "GetObjectCommand") {
          const obj = objects.get(String(cmd.input.Key));
          if (!obj) throw new Error("NoSuchKey");
          const m = /^bytes=(\d+)-(\d+)$/.exec(String(cmd.input.Range || ""));
          const slice = m ? obj.body.subarray(Number(m[1]), Number(m[2]) + 1) : obj.body;
          return { Body: Readable.from([slice]), ContentType: obj.contentType };
        }
        return {};
      },
    } as unknown as S3Client;

    try {
      const settings = makeSettings({ MEMENTO_S3_ENDPOINT: "http://minio.local:9000", MEMENTO_S3_BUCKET: "memento" });
      const hash = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
      expect(sharedMediaCacheKey(hash)).toBe(`cache/device-media/${hash}`);

      const sampleData = Buffer.from("0123456789abcdef-shared-media-payload");
      const localFile = join(dir, `${hash}.mp4`);
      await writeFile(localFile, sampleData);

      // Oversized file (> 100 MB) is skipped by shared cache cap
      expect(
        await uploadSharedMediaCache(settings, hash, localFile, DEFAULT_SHARED_CACHE_MAX_BYTES + 1, "video/mp4", {
          client: fakeS3,
        }),
      ).toBe(false);
      expect(objects.size).toBe(0);

      // Background prefetch downloads from device and mirrors to MinIO cache/device-media/<hash>
      vi.spyOn(wsManager, "requestFileChunk").mockImplementation(async (_dev, _path, offset, len) =>
        sampleData.subarray(offset, offset + len),
      );
      const prefetchedPath = join(dir, `prefetched_${hash}.mp4`);
      await backgroundPrefetchMedia({
        devToken: "dev-tok",
        deviceId: "dev-1",
        targetMachineName: null,
        cleanPath: "/tmp/demo.mp4",
        totalSize: sampleData.length,
        cachedPath: prefetchedPath,
        cacheKey: hash,
        userScope: USER_A,
        settings,
        contentType: "video/mp4",
        s3Client: fakeS3,
        delayMs: 0,
      });
      expect(objects.has(`cache/device-media/${hash}`)).toBe(true);

      // Another replica checks head & streams byte range directly from MinIO shared cache
      clearSharedMediaHeadCacheForTests();
      expect(await hasSharedMediaCache(settings, hash, sampleData.length, { client: fakeS3 })).toBe(true);
      const stream = await openSharedMediaCacheStream(settings, hash, 10, 15, { client: fakeS3 });
      expect(stream).not.toBeNull();
      expect(await new Response(stream).text()).toBe("abcdef");

      // Transient upload error is swallowed silently without throwing
      failPuts = true;
      expect(await uploadSharedMediaCache(settings, `${hash}2`, localFile, sampleData.length, "video/mp4", { client: fakeS3 })).toBe(
        false,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("routes/projects.ts is slimmed under 950 lines, delegates to project-timeline & project-overview, and contains zero personal usernames", async () => {
    const [routeSrc, timelineSrc, overviewSrc] = await Promise.all([
      readFile(new URL("../src/routes/projects.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/services/project-timeline.ts", import.meta.url), "utf8"),
      readFile(new URL("../src/services/project-overview.ts", import.meta.url), "utf8"),
    ]);
    const lineCount = routeSrc.split("\n").length;
    expect(lineCount).toBeLessThan(950);
    expect(routeSrc).toContain("project-timeline");
    expect(routeSrc).toContain("project-overview");
    expect(routeSrc).toContain("getProjectConversationsData");
    expect(routeSrc).toContain("businessBlueprintFields");
    for (const src of [routeSrc, timelineSrc, overviewSrc]) {
      expect(src.toLowerCase()).not.toContain("haixingdong");
      expect(src.toLowerCase()).not.toContain("donghaixing");
    }
  });

  it("draining AskRunRegistry refuses handover adoption even with 0 local runs, and closeAllSseStreams closes active SSE cleanly", async () => {
    const { AskRunRegistry } = await import("../src/services/ask-runs");
    const { setServerDraining } = await import("../src/routes/health");
    const { closeAllSseStreams, subscribeStream } = await import("../src/services/sse");

    // 1) Idle replica calling drain() marks itself draining and refuses tryAdopt()
    const idleReg = new AskRunRegistry();
    expect(idleReg.isDraining()).toBe(false);
    await idleReg.drain();
    expect(idleReg.isDraining()).toBe(true);
    expect(await idleReg.tryAdopt("run-stolen-check")).toBe(false);

    // 2) Global serverDraining flag also blocks adoption on any fresh registry instance
    const otherReg = new AskRunRegistry();
    expect(otherReg.isDraining()).toBe(false);
    setServerDraining(true);
    try {
      expect(otherReg.isDraining()).toBe(true);
      expect(await otherReg.tryAdopt("run-stolen-check-2")).toBe(false);
    } finally {
      setServerDraining(false);
    }
    expect(otherReg.isDraining()).toBe(false);

    // 3) closeAllSseStreams terminates open /api/events/stream readers immediately on shutdown
    const stream = subscribeStream("user-shutdown-test", null);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false); // initial keepalive
    closeAllSseStreams();
    const second = await reader.read();
    expect(second.done).toBe(true);
  });
});

// Keep writeFile import used only if needed by future test cases
void writeFile;
