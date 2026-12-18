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
import { getMediaCacheDir } from "../src/services/device-media-cache";
import { callEmbeddingServer, markUserCustomEmbedding } from "../src/services/embedding";
import { createIngestSideEffects, flushIngestSideEffects } from "../src/services/ingest-service";
import { PLAN_WAKE_CHANNEL, wakePlanRunner } from "../src/services/plan-service";
import { RelayTunnelManager, type RelayWsLike } from "../src/services/relay-tunnel";
import { markUserCustomRerank, rerankPassages } from "../src/services/rerank";
import { safeFetch, safeUpstreamErrorSummary, SsrfBlockedError } from "../src/services/safe-fetch";
import { runDailyTableRetention, runWeeklyBackup, SCHEDULED_JOBS } from "../src/services/scheduler";
import {
  BUCKET_LIFECYCLE_RULES,
  cleanupOrphanUploadedFiles,
  ensureBucketLifecycle,
  MEDIA_URL_PERIOD,
  openRangeStream,
  ORPHAN_GC_PREFIXES,
  signFileUrl,
  signMediaUrl,
  signVideoUrl,
  storeVideoStream,
  uploadBytes,
} from "../src/services/storage";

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
  published: Array<{ ch: string; msg: string }> = [];

  async get(k: string): Promise<string | null> {
    return this.kv.get(k) ?? null;
  }
  async set(k: string, v: string): Promise<"OK"> {
    this.kv.set(k, v);
    return "OK";
  }
  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) {
      if (this.kv.delete(k)) n++;
    }
    return n;
  }
  async sadd(k: string, ...members: string[]): Promise<number> {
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

      // Dedicated publicOrigin skips forced sandbox CSP
      mgr.configure({ publicOrigin: "https://relay.example.com" });
      const isolatedHtml = await mgr.forwardHttp(tunnelId, new Request(`https://relay.example.com/api/relay/t/${tunnelId}/xss`), "/xss");
      expect(isolatedHtml.headers.get("content-security-policy")).toBeNull();
      expect(isolatedHtml.headers.get("x-content-type-options")).toBe("nosniff");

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
    expect(storedRules).toHaveLength(1);
    expect(JSON.stringify(storedRules)).toContain("backups/");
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
  it("runDailyTableRetention trims >30d terminal device_tasks and prunes >50 & >90d document_versions", async () => {
    const executed: string[] = [];
    const fakeDb = makeQueueDb([], {
      onExecute: (q) => {
        const text = JSON.stringify(q);
        executed.push(text);
        return executed.length === 1 ? [{ id: "t1" }, { id: "t2" }] : [{ id: "v1" }];
      },
    });
    const res = await runDailyTableRetention({ db: fakeDb, settings: makeSettings(), redis: () => null });
    expect(res.tasks_trimmed).toBe(2);
    expect(res.document_versions_deleted).toBe(1);
    expect(executed[0]).toContain("device_tasks");
    expect(executed[0]).toContain("system_prompt_append");
    expect(executed[1]).toContain("document_versions");
    expect(executed[1]).toContain("row_number()");
    expect(SCHEDULED_JOBS.some((j) => j.name === "daily-table-retention")).toBe(true);
  });

  it("migrate.ts uses 5s lock_timeout, CONCURRENTLY on all indexes, drops 5 redundant indexes, and keeps idx_doc_versions_doc_synced", async () => {
    expect(ALTER_LOCK_TIMEOUT).toBe("5s");
    expect(CURRENT_SCHEMA_VERSION).toBe("20261218_009_storage_refs_and_isolation");
    expect(IDEMPOTENT_TABLES.join("\n")).toContain("storage_object_refs");

    for (const stmt of IDEMPOTENT_INDEXES) {
      expect(stmt).toMatch(/^CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS /);
    }
    const idxJoined = IDEMPOTENT_INDEXES.join("\n");
    expect(idxJoined).toContain("idx_doc_versions_doc_synced");
    for (const dropped of [
      "ix_users_wechat_openid",
      "idx_observation_entity",
      "ix_user_memories_parent_id",
      "ix_user_memories_tree_path",
      "idx_user_memories_embedding_hnsw",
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
  it("cacheSet + cacheDeletePrefix clears matching keys via namespace index set and NEVER calls redis.scan", async () => {
    const r = new MemoryRedis();
    const redis = r as unknown as Redis;
    await cacheSet(redis, "ask_conv_list:u1:all:500:0", [{ id: 1 }], 60);
    await cacheSet(redis, "ask_conv_list:u1:dev1:500:0", [{ id: 2 }], 60);
    await cacheSet(redis, "ask_conv_list:u2:all:500:0", [{ id: 3 }], 60);

    const removed = await cacheDeletePrefix(redis, "ask_conv_list:u1:");
    expect(removed).toBe(2);
    expect(r.scanCalls).toBe(0);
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
    expect(apiYaml).toContain("cpu: 250m, memory: 512Mi");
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

// Keep writeFile import used only if needed by future test cases
void writeFile;
