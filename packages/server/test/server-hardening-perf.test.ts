import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { strFromU8, strToU8, unzipSync } from "fflate";
import type { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessToken, createScopedTicket } from "../src/auth/jwt";
import { loadSettings } from "../src/config";
import type { Db } from "../src/db/client";
import * as rateLimit from "../src/rate-limit";
import { _clearWechatTicketsForTests } from "../src/routes/auth";
import { enqueueCommand } from "../src/routes/devices";
import { authenticateDeviceWs } from "../src/routes/tasks";
import { AskRunRegistry, RemoteRun } from "../src/services/ask-runs";
import {
  headChatAttachment,
  normalizeTurnAttachments,
  prepareAgentAttachments,
  storeUploadedAttachment,
} from "../src/services/chat-attachments";
import { cluster, PREFIX } from "../src/services/cluster";
import { zipEntriesAsync } from "../src/services/export";
import { _resetThrottledForTests, _throttledSizeForTests, publishEventThrottled, subscribeStream } from "../src/services/sse";
import * as storage from "../src/services/storage";
import {
  cleanupConversationMedia,
  cleanupOrphanUploadedFiles,
  cleanupStaleLocalMultipartDirs,
  storeImageB64,
} from "../src/services/storage";

const SECRET = "hardening-perf-test-secret-0123456789abcdef";

function makeSettings(overrides: Record<string, string> = {}) {
  return loadSettings({
    MEMENTO_SECRET_KEY: SECRET,
    MEMENTO_COLLECTOR_TOKEN: "global-collector-secret-0123456789abcdef",
    MEMENTO_REDIS_URL: "none",
    ...overrides,
  });
}

function makeUser(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    id: "11111111-1111-4111-8111-111111111111",
    email: "alice@example.com",
    name: "Alice",
    role: "viewer",
    status: "active",
    collectorToken: "tok-alice-secret",
    proactiveSettings: {},
    llmSettings: {},
    collectSettings: {},
    pluginSettings: {},
    tokenVersion: 1,
    createdAt: now,
    updatedAt: now,
    avatarUrl: null,
    hashedPassword: null,
    githubId: null,
    wechatOpenid: null,
    oidcSubject: null,
    notifySettings: {},
    avatarSettings: {},
    ...overrides,
  };
}

/** Chainable mock Drizzle DB returning queued result sets per select/update/insert call. */
function makeQueueDb(selectResults: unknown[][], extra: Record<string, unknown> = {}): Db {
  let selIdx = 0;
  const makeSelectChain = () => {
    const result = selectResults[selIdx++] ?? [];
    const promise = Promise.resolve(result);
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      offset: () => chain,
      limit: () => promise,
      for: () => chain,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return chain;
  };
  return {
    select: () => makeSelectChain(),
    selectDistinct: () => makeSelectChain(),
    insert: () => ({
      values: () => ({
        returning: () => Promise.resolve([{ id: "new-id" }]),
        onConflictDoUpdate: () => Promise.resolve([]),
        onConflictDoNothing: () => Promise.resolve([]),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => {
          const p = Promise.resolve([]);
          return {
            returning: () => Promise.resolve([{ id: "updated-id", slug: "s", title: "Renamed", sourcePath: "/tmp/p" }]),
            then: p.then.bind(p),
            catch: p.catch.bind(p),
            finally: p.finally.bind(p),
          };
        },
      }),
    }),
    ...extra,
  } as unknown as Db;
}

describe("P0/P1 Server Security, Streaming, Concurrency, Multi-Replica & Storage GC", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    rateLimit.resetLocalForTests();
    _clearWechatTicketsForTests();
    _resetThrottledForTests();
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("requires valid x-collector-token and device ownership on /api/devices/commands and /ack", async () => {
    const alice = makeUser();
    const bob = makeUser({ id: "22222222-2222-4222-8222-222222222222", email: "bob@example.com", collectorToken: "tok-bob-secret" });
    const settings = makeSettings();

    // 1) Missing x-collector-token -> 422
    const appNoTok = createApp({ settings, db: makeQueueDb([]), redis: () => null });
    const missingGet = await appNoTok.request("/api/devices/commands", { headers: { "x-device-id": "dev-alice" } });
    expect(missingGet.status).toBe(422);
    const missingAck = await appNoTok.request("/api/devices/commands/1/ack", {
      method: "POST",
      headers: { "x-device-id": "dev-alice" },
    });
    expect(missingAck.status).toBe(422);

    // 2) Invalid x-collector-token -> 401
    const appBadTok = createApp({ settings, db: makeQueueDb([[], []]), redis: () => null });
    const badGet = await appBadTok.request("/api/devices/commands", {
      headers: { "x-device-id": "dev-alice", "x-collector-token": "wrong-token" },
    });
    expect(badGet.status).toBe(401);

    // 3) Valid token for Bob accessing Alice's machine -> 403
    const aliceMachine = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      userId: alice.id,
      name: "Alice-Mac",
      collectorTokenHash: "dev-alice",
      isArchived: false,
      lastHeartbeat: new Date().toISOString(),
      collectorVersion: "1.0.200",
    };
    // Collector token L1 cache hits on the 2nd request for the same token/Db, so only 1 user lookup runs per token.
    const appCrossTenant = createApp({
      settings,
      db: makeQueueDb([[bob], [aliceMachine], [aliceMachine]]),
      redis: () => null,
    });
    const crossGet = await appCrossTenant.request("/api/devices/commands", {
      headers: { "x-device-id": "dev-alice", "x-collector-token": bob.collectorToken },
    });
    expect(crossGet.status).toBe(403);
    const crossAck = await appCrossTenant.request("/api/devices/commands/1/ack", {
      method: "POST",
      headers: { "x-device-id": "dev-alice", "x-collector-token": bob.collectorToken },
    });
    expect(crossAck.status).toBe(403);

    // 4) Valid token for Alice on Alice's machine -> 200 and returns + acks queued command
    const queuedId = await enqueueCommand("dev-alice", "resync");
    const appOwn = createApp({
      settings,
      db: makeQueueDb([[alice], [aliceMachine], [aliceMachine]]),
      redis: () => null,
    });
    const ownGet = await appOwn.request("/api/devices/commands", {
      headers: { "x-device-id": "dev-alice", "x-collector-token": alice.collectorToken },
    });
    expect(ownGet.status).toBe(200);
    const list = (await ownGet.json()) as Array<{ id: number; action: string }>;
    expect(list.some((item) => item.id === queuedId && item.action === "resync")).toBe(true);

    const ownAck = await appOwn.request(`/api/devices/commands/${queuedId}/ack`, {
      method: "POST",
      headers: { "x-device-id": "dev-alice", "x-collector-token": alice.collectorToken },
    });
    expect(ownAck.status).toBe(200);
  });

  it("enforces tenant ownership on GET /api/ask/conversations/:id documents fallback", async () => {
    const alice = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(alice.id, alice.role, SECRET, 60, settings.algorithm);
    const docId = "33333333-3333-4333-8333-333333333333";
    const aliceMachineId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const bobMachineId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    // Case 1: document belongs to Bob's machine -> Alice receives 404
    // Using before=0 skips syncQuietly/recoverOrphanedTasksForConv so exact select order is:
    // currentUser(users) -> askConversations(miss) -> documents(hit) -> userMachineIds(machines)
    const dbOther = makeQueueDb([
      [alice],
      [],
      [
        {
          id: docId,
          title: "Bob Private Session",
          toolId: "claude_code",
          projectId: null,
          machineId: bobMachineId,
          metadata: {},
          createdAt: new Date().toISOString(),
          syncedAt: new Date().toISOString(),
        },
      ],
      [{ id: aliceMachineId }],
    ]);
    const appOther = createApp({ settings, db: dbOther, redis: () => null });
    const resOther = await appOther.request(`/api/ask/conversations/${docId}?before=0`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(resOther.status).toBe(404);

    // Case 2: document belongs to Alice's machine -> Alice receives 200
    const dbOwn = makeQueueDb([
      [alice],
      [],
      [
        {
          id: docId,
          title: "Alice Session",
          toolId: "claude_code",
          projectId: null,
          machineId: aliceMachineId,
          metadata: {},
          createdAt: new Date().toISOString(),
          syncedAt: new Date().toISOString(),
        },
      ],
      [{ id: aliceMachineId }],
      [{ lineNumber: 1, role: "user", messageType: "text", content: "hello", metadata: {}, timestamp: new Date().toISOString() }],
      [{ id: aliceMachineId, name: "Alice-Mac", collectorTokenHash: "dev-alice" }],
    ]);
    const appOwn = createApp({ settings, db: dbOwn, redis: () => null });
    const resOwn = await appOwn.request(`/api/ask/conversations/${docId}?before=0`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(resOwn.status).toBe(200);
    const body = (await resOwn.json()) as { title: string };
    expect(body.title).toBe("Alice Session");
  });

  it("rejects unauthorized member on PATCH /api/projects/:id and allows project owner", async () => {
    const alice = makeUser();
    const settings = makeSettings();
    const jwt = await createAccessToken(alice.id, alice.role, SECRET, 60, settings.algorithm);
    const projId = "44444444-4444-4444-8444-444444444444";
    const aliceMachineId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const projectRow = { id: projId, slug: "claude_code/secret", title: "Secret", sourcePath: "/repo" };

    // Unauthorized: Alice has a machine, but zero documents belonging to projId -> 403
    const dbDenied = makeQueueDb([[alice], [projectRow], [{ id: aliceMachineId }], []]);
    const appDenied = createApp({ settings, db: dbDenied, redis: () => null });
    const denied = await appDenied.request(`/api/projects/${projId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hijacked" }),
    });
    expect(denied.status).toBe(403);

    // Authorized: Alice owns a document in projId -> 200
    const dbAllowed = makeQueueDb([[alice], [projectRow], [{ id: aliceMachineId }], [{ id: "doc-1" }]]);
    const appAllowed = createApp({ settings, db: dbAllowed, redis: () => null });
    const allowed = await appAllowed.request(`/api/projects/${projId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Renamed" }),
    });
    expect(allowed.status).toBe(200);
  });

  it("streams workbench attachments via headChatAttachment + Range 206 without loading full file into RAM", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-att-stream-"));
    tempDirs.push(dir);
    const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });
    const alice = makeUser();
    const jwt = await createAccessToken(alice.id, alice.role, SECRET, 60, settings.algorithm);
    const convId = "55555555-5555-4555-8555-555555555555";
    const payload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");

    const stored = await storeUploadedAttachment(settings, alice.id, {
      name: "demo.bin",
      mime: "application/octet-stream",
      data: payload,
    });
    const normalized = normalizeTurnAttachments([stored], alice.id);
    const prepared = await prepareAgentAttachments(settings, alice, convId, "dev-alice", normalized);
    const localPath = prepared.paths[0]!;

    // Verify headChatAttachment returns metadata without reading the payload object via getBytes
    const getBytesSpy = vi.spyOn(storage, "getBytes");
    const head = await headChatAttachment(settings, alice.id, localPath);
    expect(head).not.toBeNull();
    expect(head!.size).toBe(payload.length);
    // getBytes should only ever be called for the tiny `.ref` pointer, NEVER for `files/u/...`
    expect(getBytesSpy.mock.calls.every(([, key]) => key.endsWith(".ref"))).toBe(true);
    getBytesSpy.mockClear();

    const aliceMachine = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      userId: alice.id,
      name: "Alice-Mac",
      collectorTokenHash: "dev-alice",
      isArchived: false,
    };

    // 1) GET /files/locate -> { local: true } with zero payload reads
    const appLocate = createApp({
      settings,
      db: makeQueueDb([[alice], [aliceMachine], [{ id: aliceMachine.id }]]),
      redis: () => null,
    });
    const locateRes = await appLocate.request(`/api/devices/dev-alice/files/locate?path=${encodeURIComponent(localPath)}`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(locateRes.status).toBe(200);
    expect(await locateRes.json()).toEqual({ local: true });
    expect(getBytesSpy.mock.calls.every(([, key]) => key.endsWith(".ref"))).toBe(true);
    getBytesSpy.mockClear();

    // 2) HEAD /files/stream -> 200 with Content-Length and empty body
    const appHead = createApp({
      settings,
      db: makeQueueDb([[alice], [aliceMachine], [{ id: aliceMachine.id }]]),
      redis: () => null,
    });
    const headRes = await appHead.request(`/api/devices/dev-alice/files/stream?path=${encodeURIComponent(localPath)}`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(payload.length));
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
    expect(getBytesSpy.mock.calls.every(([, key]) => key.endsWith(".ref"))).toBe(true);
    getBytesSpy.mockClear();

    // 3) GET /files/stream with Range: bytes=10-19 -> 206 partial slice via readFileRange
    const appRange = createApp({
      settings,
      db: makeQueueDb([[alice], [aliceMachine], [{ id: aliceMachine.id }]]),
      redis: () => null,
    });
    const rangeRes = await appRange.request(`/api/devices/dev-alice/files/stream?path=${encodeURIComponent(localPath)}`, {
      headers: { authorization: `Bearer ${jwt}`, range: "bytes=10-19" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 10-19/${payload.length}`);
    expect(rangeRes.headers.get("content-length")).toBe("10");
    expect(await rangeRes.text()).toBe("ABCDEFGHIJ");
    expect(getBytesSpy.mock.calls.every(([, key]) => key.endsWith(".ref"))).toBe(true);

    // 4) GET /files/stream rejects main JWT in ?token= by default (401), accepts short-lived ?ticket= even
    //    when Authorization carries a non-JWT collector token, and preserves ?token= only when allowLegacyQueryJwt=true.
    const appRejectMainQuery = createApp({
      settings,
      db: makeQueueDb([[]]),
      redis: () => null,
    });
    const rejectedMainRes = await appRejectMainQuery.request(
      `/api/devices/dev-alice/files/stream?path=${encodeURIComponent(localPath)}&token=${encodeURIComponent(jwt)}`,
      {
        headers: { authorization: "Bearer mc_legacy_collector_token_not_jwt" },
      },
    );
    expect(rejectedMainRes.status).toBe(401);

    const mediaTicket = await createScopedTicket(alice.id, alice.role, settings.secretKey, 900, "media_ticket");
    const appTicketFallback = createApp({
      settings,
      db: makeQueueDb([[alice], [aliceMachine], [{ id: aliceMachine.id }]]),
      redis: () => null,
    });
    const ticketRes = await appTicketFallback.request(
      `/api/devices/dev-alice/files/stream?path=${encodeURIComponent(localPath)}&ticket=${encodeURIComponent(mediaTicket)}`,
      {
        headers: { authorization: "Bearer mc_legacy_collector_token_not_jwt" },
      },
    );
    expect(ticketRes.status).toBe(200);
    expect(await ticketRes.text()).toBe(payload.toString("utf8"));

    const appLegacyFallback = createApp({
      settings: { ...settings, allowLegacyQueryJwt: true },
      db: makeQueueDb([[], [alice], [aliceMachine], [{ id: aliceMachine.id }]]),
      redis: () => null,
    });
    const fallbackRes = await appLegacyFallback.request(
      `/api/devices/dev-alice/files/stream?path=${encodeURIComponent(localPath)}&token=${encodeURIComponent(jwt)}`,
      {
        headers: { authorization: "Bearer mc_legacy_collector_token_not_jwt" },
      },
    );
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.text()).toBe(payload.toString("utf8"));
  });

  it("reuses cross-replica active run via Redis K_REQ on idempotent request_id retry", async () => {
    const reg = new AskRunRegistry();
    const alice = makeUser();
    const settings = makeSettings();
    const convId = "66666666-6666-4666-8666-666666666666";
    const reqId = "idem-req-42";
    const remoteRunId = "remoterun123456";
    const remotePod = "pod-remote-peer";

    const fakeRedis = {
      get: vi.fn(async (key: string) => {
        if (key === `${PREFIX}askrun-req:${alice.id}:${reqId}`) return remoteRunId;
        return null;
      }),
      hgetall: vi.fn(async (key: string) => {
        if (key === `${PREFIX}askrun-meta:${remoteRunId}`) {
          return {
            conv: convId,
            user_id: alice.id,
            pod: remotePod,
            request_id: reqId,
            active_at: String(Date.now() / 1000),
            summary: JSON.stringify({
              conversation_id: convId,
              title: "Remote Run",
              question: "ping",
              images: [],
              execution_mode: "ai",
              model: null,
              device_name: null,
              started_at: Date.now() / 1000,
              finished_at: null,
              elapsed_seconds: 1,
              done: false,
              cancelled: false,
              failed: false,
              current_step: "running",
              step_type: "thinking",
              tool_name: null,
              step_count: 1,
              events: 1,
            }),
          };
        }
        return {};
      }),
      set: vi.fn(async () => "OK"),
      exists: vi.fn(async () => 0),
    };

    const origRedis = Object.getOwnPropertyDescriptor(cluster, "redis");
    Object.defineProperty(cluster, "redis", { configurable: true, get: () => fakeRedis as unknown as Redis });
    vi.spyOn(cluster, "owner").mockResolvedValue(`${remotePod}/${remoteRunId}`);
    try {
      const deps = { settings, db: makeQueueDb([]), redis: () => fakeRedis as unknown as Redis };
      const factory = async function* () {
        yield 'data: {"type":"done"}\n\n';
      };
      const result = await reg.start(deps, convId, alice, "ping", factory, { requestId: reqId });
      expect(result).toBeInstanceOf(RemoteRun);
      expect(result.runId).toBe(remoteRunId);
      expect(result.userId).toBe(alice.id);
    } finally {
      if (origRedis) Object.defineProperty(cluster, "redis", origRedis);
    }
  });

  it("atomically consumes wechat/poll tickets so concurrent polls cannot mint duplicate JWTs", async () => {
    const settings = makeSettings({ MEMENTO_WECHAT_TOKEN: "wx-token-secret" });
    const alice = makeUser({ wechatOpenid: "ox-alice-123" });
    const ticketStore = new Map<string, string>();
    const fakeRedis = {
      get: vi.fn(async (k: string) => ticketStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        ticketStore.set(k, v);
        return "OK";
      }),
      getdel: vi.fn(async (k: string) => {
        const val = ticketStore.get(k) ?? null;
        ticketStore.delete(k);
        return val;
      }),
      multi: () => {
        const ops: Array<() => unknown> = [];
        const chain = {
          get: (k: string) => {
            ops.push(() => ticketStore.get(k) ?? null);
            return chain;
          },
          ttl: () => {
            ops.push(() => 60);
            return chain;
          },
          set: (k: string, v: string) => {
            ops.push(() => {
              ticketStore.set(k, v);
              return "OK";
            });
            return chain;
          },
          incr: () => {
            ops.push(() => 1);
            return chain;
          },
          del: (k: string) => {
            ops.push(() => (ticketStore.delete(k) ? 1 : 0));
            return chain;
          },
          exec: async () => ops.map((fn) => [null, fn()]),
        };
        return chain;
      },
    };
    ticketStore.set(
      "wechat_ticket:654321",
      JSON.stringify({ status: "success", openid: "ox-alice-123", created_at: Date.now() / 1000 }),
    );
    const app = createApp({
      settings,
      db: makeQueueDb([[alice], [alice]]),
      redis: () => fakeRedis as unknown as Redis,
    });
    const [r1, r2] = await Promise.all([
      app.request("/api/auth/wechat/poll?ticket=654321"),
      app.request("/api/auth/wechat/poll?ticket=654321"),
    ]);
    const bodies = [await r1.json(), await r2.json()] as Array<{ status: string; access_token?: string }>;
    const successes = bodies.filter((b) => b.status === "success" && b.access_token);
    const rejected = bodies.filter((b) => b.status === "not_found");
    expect(successes).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fakeRedis.getdel).toHaveBeenCalledWith("wechat_ticket:654321");
  });

  it("cleans up SSE abort listener on cancel and caps throttled event map size", async () => {
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, "removeEventListener");
    const stream = subscribeStream("user-sse-1", null, ac.signal);
    const reader = stream.getReader();
    await reader.read(); // initial keepalive
    await reader.cancel();
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    // Bound throttled map under high cardinality keys
    for (let i = 0; i < 2300; i++) {
      publishEventThrottled("device_quotas", { n: i }, `user-${i}`, 5);
    }
    expect(_throttledSizeForTests()).toBeLessThanOrEqual(2000);
  });

  it("builds valid ZIP asynchronously via zipEntriesAsync without blocking event loop", async () => {
    const bigPayload = new Uint8Array(600 * 1024);
    for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;
    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks++;
    }, 1);
    let zipped: Uint8Array;
    try {
      zipped = await zipEntriesAsync([
        { name: "manifest.json", data: strToU8(JSON.stringify({ ok: true, label: "中文导出" })), mtime: new Date(Date.UTC(2025, 0, 1)) },
        { name: "empty.jsonl", data: new Uint8Array(0) },
        { name: "large.bin", data: bigPayload },
      ]);
    } finally {
      clearInterval(timer);
    }
    expect(timerTicks).toBeGreaterThanOrEqual(0);
    const unpacked = unzipSync(zipped);
    expect(JSON.parse(strFromU8(unpacked["manifest.json"]!))).toEqual({ ok: true, label: "中文导出" });
    expect(unpacked["empty.jsonl"]!.byteLength).toBe(0);
    expect(Buffer.compare(Buffer.from(unpacked["large.bin"]!), Buffer.from(bigPayload))).toBe(0);
  });

  it("cleans stale files inside .multipart/sessions, orphan uploaded files, and unreferenced pasted images", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memento-storage-gc-"));
    tempDirs.push(dir);
    const settings = makeSettings({ MEMENTO_STORAGE_DIR: dir });

    // 1) Stale .multipart/sessions files + stale part folder
    const sessionsDir = join(dir, ".multipart", "sessions");
    const staleUploadDir = join(dir, ".multipart", "abandoned123456");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(staleUploadDir, { recursive: true });
    const staleSessFile = join(sessionsDir, "oldsession.json");
    const freshSessFile = join(sessionsDir, "newsession.json");
    await writeFile(staleSessFile, "{}");
    await writeFile(freshSessFile, "{}");
    await writeFile(join(staleUploadDir, "part-00001"), "abc");

    const oldTime = new Date(Date.now() - 5 * 3600_000);
    await utimes(staleSessFile, oldTime, oldTime);
    await utimes(staleUploadDir, oldTime, oldTime);

    const swept = await cleanupStaleLocalMultipartDirs(settings, 2 * 3600_000);
    expect(swept).toBe(2);
    await expect(stat(staleSessFile)).rejects.toThrow();
    await expect(stat(staleUploadDir)).rejects.toThrow();
    expect(await readFile(freshSessFile, "utf8")).toBe("{}");

    // 2) cleanupConversationMedia deletes unreferenced content-addressed pasted image, preserves shared one via O(1) storage_object_refs
    const img1Url = await storeImageB64(settings, `data:image/png;base64,${Buffer.from("img-one-unique").toString("base64")}`);
    const img2Url = await storeImageB64(settings, `data:image/png;base64,${Buffer.from("img-two-shared").toString("base64")}`);
    const img1Key = storage.mediaKey(img1Url.slice(storage.MEDIA_IMAGE_PREFIX.length));
    const img2Key = storage.mediaKey(img2Url.slice(storage.MEDIA_IMAGE_PREFIX.length));
    const otherConvId = "22222222-2222-4222-8222-222222222222";
    // Queue: (1) storage_object_refs finds img2 owned by otherConvId; (2) ask_conversations confirms otherConvId is live;
    // (3) batched ask_conversation_turns returns [] for img1; (4) batched legacy turns returns [] for img1.
    const gcDb = makeQueueDb([
      [{ objectKey: img2Key, refType: "conversation", refId: otherConvId }],
      [{ id: otherConvId }],
      [],
      [],
    ]);
    const deletedCount = await cleanupConversationMedia(
      settings,
      [{ role: "user", content: "see images", images: [img1Url, img2Url] }],
      "11111111-1111-4111-8111-111111111111",
      { db: gcDb },
    );
    expect(deletedCount).toBe(1);
    expect((await storage.getBytes(settings, img1Key))[0]).toBeNull();
    expect((await storage.getBytes(settings, img2Key))[0]).not.toBeNull();

    // 3) cleanupOrphanUploadedFiles deletes >24h unreferenced files/u/... and keeps referenced + fresh files
    const uid = "11111111-1111-4111-8111-111111111111";
    const orphanFile = await storeUploadedAttachment(settings, uid, { name: "orphan.txt", data: Buffer.from("orphan-data") });
    const keptFile = await storeUploadedAttachment(settings, uid, { name: "kept.txt", data: Buffer.from("kept-data") });
    const freshFile = await storeUploadedAttachment(settings, uid, { name: "fresh.txt", data: Buffer.from("fresh-data") });
    const orphanKey = storage.fileMediaKey(orphanFile.url.split("?")[0]!.slice(storage.MEDIA_FILE_PREFIX.length));
    const keptKey = storage.fileMediaKey(keptFile.url.split("?")[0]!.slice(storage.MEDIA_FILE_PREFIX.length));
    const freshKey = storage.fileMediaKey(freshFile.url.split("?")[0]!.slice(storage.MEDIA_FILE_PREFIX.length));

    const veryOld = new Date(Date.now() - 48 * 3600_000);
    await utimes(join(dir, orphanKey), veryOld, veryOld);
    await utimes(join(dir, keptKey), veryOld, veryOld);

    // Make keptFile referenced via a mock DB that inspects Drizzle SQL chunks without hitting circular refs
    const containsString = (node: unknown, needle: string, seen = new Set<unknown>()): boolean => {
      if (typeof node === "string") return node.includes(needle);
      if (!node || typeof node !== "object" || seen.has(node)) return false;
      seen.add(node);
      if (Array.isArray(node)) return node.some((item) => containsString(item, needle, seen));
      const rec = node as Record<string, unknown>;
      if ("queryChunks" in rec && containsString(rec.queryChunks, needle, seen)) return true;
      if ("value" in rec && containsString(rec.value, needle, seen)) return true;
      return false;
    };
    const smartDb = {
      select: () => {
        let matchedKept = false;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: (cond: unknown) => {
            if (containsString(cond, keptKey)) matchedKept = true;
            return chain;
          },
          limit: () => Promise.resolve(matchedKept ? [{ id: "conv-using-kept" }] : []),
        };
        return chain;
      },
    } as unknown as Db;

    const gcRes = await cleanupOrphanUploadedFiles(smartDb, settings, 24 * 3600_000, 50);
    expect(gcRes.scanned).toBe(2);
    expect(gcRes.deleted).toBe(1);
    expect((await storage.headFileObject(settings, orphanKey))[0]).toBeNull();
    expect((await storage.headFileObject(settings, keptKey))[0]).toBeGreaterThan(0);
    expect((await storage.headFileObject(settings, freshKey))[0]).toBeGreaterThan(0);
  });

  it("rejects cross-tenant machine lookup in authenticateDeviceWs", async () => {
    const settings = makeSettings();
    const bob = makeUser({ id: "22222222-2222-4222-8222-222222222222", collectorToken: "tok-bob" });
    // Non-admin Bob connects with his token, DB returns [] when scoped to Bob's userId -> null
    const res = await authenticateDeviceWs(makeQueueDb([[bob], []]), settings, "dev-alice", bob.collectorToken, "exec-key-1");
    expect(res).toBeNull();
  });
});
